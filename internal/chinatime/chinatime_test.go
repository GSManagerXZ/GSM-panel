package chinatime

import (
	"testing"
	"time"
)

func TestDayUsesChinaCalendarDate(t *testing.T) {
	cases := []struct {
		instant time.Time
		want    string
	}{
		{time.Date(2026, 12, 20, 15, 59, 59, 0, time.UTC), "2026-12-20"},
		{time.Date(2026, 12, 20, 16, 0, 0, 0, time.UTC), "2026-12-21"},
		{time.Date(2027, 1, 1, 0, 0, 0, 0, Location), "2027-01-01"},
	}
	for _, tc := range cases {
		if got := DateOnly(tc.instant); got != tc.want {
			t.Fatalf("DateOnly(%s) = %q，期望 %q", tc.instant, got, tc.want)
		}
	}
	day := Day(time.Date(2026, 12, 20, 16, 30, 0, 0, time.UTC))
	if day.Format(time.RFC3339) != "2026-12-21T00:00:00Z" || day.AddDate(0, 0, -1).Format(time.DateOnly) != "2026-12-20" {
		t.Fatalf("自然日纯日期计算异常：%s", day.Format(time.RFC3339))
	}
}
