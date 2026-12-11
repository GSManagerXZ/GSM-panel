package instances

import (
	"errors"
	"math"
	"testing"
	"time"
)

func scheduleRuleInstant(t *testing.T, value string) time.Time {
	t.Helper()
	instant, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		t.Fatal(err)
	}
	return instant
}

func requireScheduleRuleNext(t *testing.T, rule ScheduleRule, after, want string) {
	t.Helper()
	start := scheduleRuleInstant(t, after)
	got, err := rule.Next(start, nil)
	expected := scheduleRuleInstant(t, want)
	if err != nil || !got.Equal(expected) || got.Location() != time.UTC {
		t.Fatalf("Next(%+v, %s) = %s, %v；预期 %s UTC", rule, start, got, err, expected)
	}
}

func TestScheduleRuleIntervalAnchor(t *testing.T) {
	anchor := scheduleRuleInstant(t, "2026-12-11T01:00:00.4Z")
	rule := ScheduleRule{Type: "interval", IntervalSeconds: 3}
	for _, tc := range []struct{ after, want string }{
		{"2026-12-11T00:59:15Z", "2026-12-11T01:00:03.4Z"},
		{"2026-12-11T01:00:06.39Z", "2026-12-11T01:00:06.4Z"},
		{"2026-12-11T01:00:06.4Z", "2026-12-11T01:00:09.4Z"},
		{"2026-12-11T01:04:04.8Z", "2026-12-11T01:04:06.4Z"},
	} {
		next, err := rule.Next(scheduleRuleInstant(t, tc.after), &anchor)
		if err != nil || !next.Equal(scheduleRuleInstant(t, tc.want)) {
			t.Fatalf("after %s：得到 %s, %v，预期 %s", tc.after, next, err, tc.want)
		}
	}
	requireScheduleRuleNext(t, rule, "2026-12-11T09:00:00.4+08:00", "2026-12-11T01:00:03.4Z")
}

func TestScheduleRuleCalendar(t *testing.T) {
	weekly := ScheduleRule{Type: "weekly", TimeZone: "Asia/Hong_Kong", Weekdays: []int{0, 3}, Time: "09:15:02"}
	requireScheduleRuleNext(t, weekly, "2026-12-09T01:15:01Z", "2026-12-09T01:15:02Z")
	requireScheduleRuleNext(t, weekly, "2026-12-09T01:15:02Z", "2026-12-13T01:15:02Z")
	weekly.Weekdays = []int{3}
	requireScheduleRuleNext(t, weekly, "2026-12-09T01:15:02Z", "2026-12-16T01:15:02Z")

	once := ScheduleRule{Type: "once", TimeZone: "Asia/Hong_Kong", Date: "2027-01-02", Time: "00:00:01"}
	requireScheduleRuleNext(t, once, "2026-01-02T00:00:00Z", "2027-01-01T16:00:01Z")
	after := scheduleRuleInstant(t, "2027-01-01T16:00:01Z")
	if next, err := once.Next(after, nil); !next.IsZero() || err != nil {
		t.Fatalf("已过的单次任务应无下次：%s, %v", next, err)
	}
	if err := once.Validate(after); !errors.Is(err, ErrInvalid) {
		t.Fatalf("已过的单次任务不应保存：%v", err)
	}

	annual := ScheduleRule{Type: "annual", TimeZone: "UTC", Month: 2, Day: 29, Time: "06:07:08"}
	requireScheduleRuleNext(t, annual, "2096-02-29T06:07:08Z", "2104-02-29T06:07:08Z")
}

func TestScheduleRuleDST(t *testing.T) {
	weekly := ScheduleRule{Type: "weekly", TimeZone: "America/New_York", Weekdays: []int{0}, Time: "02:30:00"}
	cron := ScheduleRule{Type: "cron", TimeZone: weekly.TimeZone, Expression: "30 2 * * SUN"}
	for _, r := range []ScheduleRule{weekly, cron} {
		requireScheduleRuleNext(t, r, "2024-03-10T06:59:59Z", "2024-03-17T06:30:00Z")
	}
	weekly.Time, cron.Expression = "01:30:00", "30 1 * * SUN"
	once := ScheduleRule{Type: "once", TimeZone: weekly.TimeZone, Date: "2024-11-03", Time: weekly.Time}
	annual := ScheduleRule{Type: "annual", TimeZone: weekly.TimeZone, Month: 11, Day: 3, Time: weekly.Time}
	for _, r := range []ScheduleRule{weekly, cron, once, annual} {
		requireScheduleRuleNext(t, r, "2024-11-03T05:29:59Z", "2024-11-03T05:30:00Z")
	}
	for _, after := range []string{"2024-11-03T05:30:00Z", "2024-11-03T06:10:00Z"} {
		for _, r := range []ScheduleRule{weekly, cron} {
			requireScheduleRuleNext(t, r, after, "2024-11-10T06:30:00Z")
		}
		if next, err := once.Next(scheduleRuleInstant(t, after), nil); !next.IsZero() || err != nil {
			t.Fatalf("单次任务不能采用晚一代重复时刻：%s, %v", next, err)
		}
	}
	cron.Expression = "0-59/2 * * * * *"
	requireScheduleRuleNext(t, cron, "2024-11-03T05:59:58Z", "2024-11-03T07:00:00Z")

	// Lord Howe 向前／向后改变半小时，不能假定重复窗口是一小时。
	halfHour := ScheduleRule{Type: "cron", TimeZone: "Australia/Lord_Howe", Expression: "45 1 * * *"}
	requireScheduleRuleNext(t, halfHour, "2024-04-06T14:00:00Z", "2024-04-06T14:45:00Z")
	requireScheduleRuleNext(t, halfHour, "2024-04-06T14:45:00Z", "2024-04-07T15:15:00Z")
	halfHour.Expression = "15 2 * * *"
	requireScheduleRuleNext(t, halfHour, "2024-10-05T14:00:00Z", "2024-10-06T15:15:00Z")

	// 日期线切换使当地整日缺失，且不能把缺失日期当成下一天。
	skippedDay := ScheduleRule{Type: "weekly", TimeZone: "Pacific/Apia", Weekdays: []int{5}, Time: "09:00:00"}
	requireScheduleRuleNext(t, skippedDay, "2011-12-29T20:00:00Z", "2012-01-05T19:00:00Z")
}

func TestScheduleRuleExtrapolatedLeapYearBoundary(t *testing.T) {
	// 该年份超出 New York 的显式转换表；Go 的 POSIX 扩展覆盖闰年最后一天。
	rule := ScheduleRule{Type: "cron", TimeZone: "America/New_York", Expression: "0 8 31 DEC *"}
	requireScheduleRuleNext(t, rule, "2040-12-30T23:59:59Z", "2040-12-31T13:00:00Z")
	once := ScheduleRule{Type: "once", TimeZone: "America/New_York", Date: "2040-12-31", Time: "08:00:00"}
	requireScheduleRuleNext(t, once, "2040-12-30T23:59:59Z", "2040-12-31T13:00:00Z")
}

func TestScheduleRuleCron(t *testing.T) {
	for _, tc := range []struct{ expression, after, want string }{
		{"15,25-35/5 8 * dEc Mon-Fri", "2026-12-11T08:27:40Z", "2026-12-11T08:30:00Z"},
		{"2,5-9/2 */10 18 * * 0", "2026-12-13T18:10:05Z", "2026-12-13T18:10:07Z"},
		{"5 12 1 * MON", "2026-12-01T12:05:00Z", "2026-12-07T12:05:00Z"},
		{"0 0 29 FEB ?", "2096-02-29T00:00:00Z", "2104-02-29T00:00:00Z"},
	} {
		requireScheduleRuleNext(t, ScheduleRule{Type: "cron", TimeZone: "UTC", Expression: tc.expression}, tc.after, tc.want)
	}
}

func TestScheduleRuleValidation(t *testing.T) {
	after := scheduleRuleInstant(t, "2024-01-01T00:00:00Z")
	for _, rule := range []ScheduleRule{
		{Type: "interval", IntervalSeconds: 2},
		{Type: "interval", IntervalSeconds: math.MaxInt64},
		{Type: "weekly", TimeZone: "UTC", Time: "09:00:00"},
		{Type: "weekly", TimeZone: "UTC", Time: "09:00:00", Weekdays: []int{7}},
		{Type: "weekly", TimeZone: "UTC", Time: "09:00:00.5", Weekdays: []int{0}},
		{Type: "once", TimeZone: "America/New_York", Date: "2024-03-10", Time: "02:30:00"},
		{Type: "once", TimeZone: "UTC", Date: "2024-02-30", Time: "02:30:00"},
		{Type: "annual", TimeZone: "UTC", Month: 2, Day: 30, Time: "00:00:00"},
		{Type: "cron", TimeZone: "Local", Expression: "* * * * *"},
		{Type: "cron", Expression: "* * * * *"},
		{Type: "cron", TimeZone: "No/Such_Zone", Expression: "* * * * *"},
	} {
		if err := rule.Validate(after); !errors.Is(err, ErrInvalid) {
			t.Errorf("应拒绝 %+v，得到 %v", rule, err)
		}
	}
	for _, expression := range []string{"* * * * * *", "*/5 * * * * *", "? * * * * *", "0 0 31 FEB *", "0 0 0 * * 7", "0 0 L * *", "0 0 * * MON#2", "1,,2 * * * *", "0 0 * * *-2", "10-1 * * * *", "0-59/0 * * * * *", "TZ=UTC 0 0 * * *", "@daily"} {
		if err := (ScheduleRule{Type: "cron", TimeZone: "UTC", Expression: expression}).Validate(after); !errors.Is(err, ErrInvalid) {
			t.Errorf("应拒绝 %q，得到 %v", expression, err)
		}
	}
}
