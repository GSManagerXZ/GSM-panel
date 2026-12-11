package instances

import (
	"fmt"
	"strings"
	"time"
	_ "time/tzdata" // 正式制品在未安装时区数据库的主机上也能解析 IANA 时区。

	"github.com/robfig/cron/v3"
)

// ScheduleRule 保存本地日历规则；Weekdays 使用 Go 的星期编号（周日为 0）。
type ScheduleRule struct {
	Type            string `json:"type"`
	TimeZone        string `json:"timeZone,omitempty"`
	IntervalSeconds int64  `json:"intervalSeconds,omitempty"`
	Weekdays        []int  `json:"weekdays,omitempty"`
	Date            string `json:"date,omitempty"`
	Month           int    `json:"month,omitempty"`
	Day             int    `json:"day,omitempty"`
	Time            string `json:"time,omitempty"`
	Expression      string `json:"expression,omitempty"`
}

var (
	lastScheduleInstant = time.Date(9999, 12, 31, 23, 59, 59, 999999999, time.UTC)
	scheduleCronParser  = cron.NewParser(cron.SecondOptional | cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow)
)

// Validate 检查可保存的规则；单次任务必须仍有未来时点。
func (r ScheduleRule) Validate(after time.Time) error {
	next, err := r.Next(after, nil)
	if err != nil {
		return err
	}
	if next.IsZero() {
		if r.Type == "once" {
			return scheduleRuleError("单次任务的日期及时间必须晚于当前时间，请重新选择")
		}
		return scheduleRuleError("规则没有可表示的下一时点，请调整触发条件")
	}
	return nil
}

// Next 返回严格晚于 after 的第一个 UTC 触发点；已结束时返回零时刻。
// intervalAnchor 是间隔规则的生效时间，首个时点为生效时间加一个完整间隔。
// 未提供 anchor 时从 after 起算；调用方继续计算旧序列时应传原 anchor。
func (r ScheduleRule) Next(after time.Time, intervalAnchor *time.Time) (time.Time, error) {
	if after.Year() < 1 || after.Year() > 9999 {
		return time.Time{}, scheduleRuleError("计算基准时间超出可表示范围")
	}
	loc := time.UTC
	if r.Type != "interval" || r.TimeZone != "" {
		var err error
		if r.TimeZone == "" || r.TimeZone == "Local" {
			return time.Time{}, scheduleRuleError("请指定明确的 IANA 时区")
		}
		loc, err = time.LoadLocation(r.TimeZone)
		if err != nil {
			return time.Time{}, scheduleRuleError("IANA 时区无效，请重新选择")
		}
	}

	switch r.Type {
	case "interval":
		if r.IntervalSeconds < 3 {
			return time.Time{}, scheduleRuleError("固定间隔至少为 3 秒")
		}
		anchor := after
		if intervalAnchor != nil {
			anchor = *intervalAnchor
		}
		if anchor.Year() < 1 || anchor.Year() > 9999 {
			return time.Time{}, scheduleRuleError("间隔起点超出可表示范围")
		}
		// 比较整数秒，保留生效时间的小数秒；不使用可能溢出的 time.Duration。
		base := anchor.Unix()
		if !after.Before(anchor) {
			elapsed := after.Unix() - base
			if after.Nanosecond() < anchor.Nanosecond() {
				elapsed--
			}
			base += elapsed - elapsed%r.IntervalSeconds
		}
		if r.IntervalSeconds > lastScheduleInstant.Unix()-base {
			return time.Time{}, nil
		}
		return time.Unix(base+r.IntervalSeconds, int64(anchor.Nanosecond())).UTC(), nil
	case "cron":
		return r.nextCron(after, loc)
	case "weekly", "once", "annual":
		return r.nextCalendar(after, loc)
	default:
		return time.Time{}, scheduleRuleError("定时任务类型无效，请重新选择")
	}
}

func (r ScheduleRule) nextCalendar(after time.Time, loc *time.Location) (time.Time, error) {
	clock, err := time.Parse("15:04:05", r.Time)
	if err != nil || clock.Format("15:04:05") != r.Time {
		return time.Time{}, scheduleRuleError("时间必须使用 HH:mm:ss 格式")
	}
	at := func(year int, month time.Month, day int) time.Time {
		return time.Date(year, month, day, clock.Hour(), clock.Minute(), clock.Second(), 0, time.UTC)
	}

	switch r.Type {
	case "once":
		date, err := time.Parse(time.DateOnly, r.Date)
		if err != nil || date.Year() < 1 || date.Format(time.DateOnly) != r.Date {
			return time.Time{}, scheduleRuleError("日期必须使用有效的 YYYY-MM-DD 格式")
		}
		first := firstScheduleWall(at(date.Year(), date.Month(), date.Day()), loc)
		if first.IsZero() {
			return time.Time{}, scheduleRuleError("指定的当地日期和时间不存在，请重新选择")
		}
		if first.After(after) && !first.After(lastScheduleInstant) {
			return first, nil
		}
	case "annual":
		month := time.Month(r.Month)
		if r.Month < 1 || r.Month > 12 || r.Day < 1 || r.Day > 31 || at(2000, month, r.Day).Day() != r.Day {
			return time.Time{}, scheduleRuleError("每年任务的月日无效，请重新选择")
		}
		return nextScheduleWall(after, loc, func(wall time.Time) time.Time {
			for year := wall.Year(); year <= 9999; year++ {
				next := at(year, month, r.Day)
				if next.Month() == month && next.Day() == r.Day && next.After(wall) {
					return next
				}
			}
			return time.Time{}
		}), nil
	case "weekly":
		var days [7]bool
		if len(r.Weekdays) == 0 {
			return time.Time{}, scheduleRuleError("每周任务至少选择一个星期")
		}
		for _, day := range r.Weekdays {
			if day < 0 || day > 6 {
				return time.Time{}, scheduleRuleError("星期须为 0 至 6（周日为 0）")
			}
			days[day] = true
		}
		return nextScheduleWall(after, loc, func(wall time.Time) time.Time {
			next := at(wall.Year(), wall.Month(), wall.Day())
			if !next.After(wall) {
				next = next.AddDate(0, 0, 1)
			}
			for !days[next.Weekday()] {
				next = next.AddDate(0, 0, 1)
			}
			return next
		}), nil
	}
	return time.Time{}, nil
}

func (r ScheduleRule) nextCron(after time.Time, loc *time.Location) (time.Time, error) {
	if len(r.Expression) > 256 {
		return time.Time{}, scheduleRuleError("Cron 表达式不得超过 256 字节")
	}
	fields := strings.Fields(r.Expression)
	if len(fields) != 5 && len(fields) != 6 {
		return time.Time{}, scheduleRuleError("Cron 表达式须为五字段或六字段")
	}
	if len(fields) == 6 && strings.ContainsAny(fields[0], "*?") {
		return time.Time{}, scheduleRuleError("Cron 秒字段不得使用通配符，可使用数字范围及步长")
	}
	for _, field := range fields {
		for part := range strings.SplitSeq(field, ",") {
			if part == "" || strings.HasPrefix(part, "*-") || strings.HasPrefix(part, "?-") || strings.Contains(part, "=") {
				return time.Time{}, scheduleRuleError("Cron 字段格式无效，请核对列表、范围和步长")
			}
		}
	}
	spec, err := scheduleCronParser.Parse(strings.Join(fields, " "))
	if err != nil {
		return time.Time{}, scheduleRuleError("Cron 表达式无效，请核对字段、范围、列表及步长")
	}
	next := nextScheduleWall(after, loc, func(wall time.Time) time.Time {
		// 固定版本每次最多查到起始搜索年份后的第五年。分窗延续到一个完整的公历周期，涵盖跨非闰世纪的 2 月 29 日。
		limit := min(wall.Year()+400, 9999)
		for wall.Year() <= limit {
			if found := spec.Next(wall); !found.IsZero() && found.Year() <= 9999 {
				return found
			}
			startYear := wall.Add(time.Second).Year()
			wall = time.Date(startYear+6, 1, 1, 0, 0, 0, 0, time.UTC).Add(-time.Second)
		}
		return time.Time{}
	})
	if next.IsZero() {
		return time.Time{}, scheduleRuleError("Cron 表达式没有可计算的下一时点，请调整日期或时区")
	}
	return next, nil
}

// 按 UTC 顺序遍历固定偏移区间，在无 DST 的墙钟上计算候选。跳跃间隙不产生候选。
func nextScheduleWall(after time.Time, loc *time.Location, next func(time.Time) time.Time) time.Time {
	for cursor := after.UTC().Truncate(time.Second).Add(time.Second); !cursor.After(lastScheduleInstant); {
		local := cursor.In(loc)
		_, offset := local.Zone()
		end := scheduleZoneEnd(local)
		shift := time.Duration(offset) * time.Second
		wall := next(cursor.UTC().Add(shift).Add(-time.Second))
		if wall.IsZero() {
			return time.Time{}
		}
		candidate := wall.Add(-shift)
		if end.IsZero() || candidate.Before(end) {
			first := firstScheduleWall(wall, loc)
			if first.Equal(candidate) && !candidate.After(lastScheduleInstant) {
				return candidate
			}
			cursor = candidate.Add(time.Second)
			// 回拨后的重叠区间只认前一偏移下的时刻；无需逐秒试完整个重复区间。
			if !first.IsZero() && first.Before(candidate) {
				firstEnd := scheduleZoneEnd(first.In(loc))
				if resume := firstEnd.Add(candidate.Sub(first)); resume.After(cursor) {
					cursor = resume
				}
				if !end.IsZero() && cursor.After(end) {
					cursor = end
				}
			}
			continue
		}
		cursor = end.UTC()
	}
	return time.Time{}
}

// firstScheduleWall 返回某个当地墙钟时刻对应的最早 UTC；不存在则返回零。
func firstScheduleWall(wall time.Time, loc *time.Location) time.Time {
	// IANA 的历史 UTC 偏移均在 ±26 小时内；按实际偏移边界查找，不假定变更恰好一小时。
	const reach = 26 * time.Hour
	for cursor, limit := wall.Add(-reach), wall.Add(reach); !cursor.After(limit); {
		local := cursor.In(loc)
		_, offset := local.Zone()
		end := scheduleZoneEnd(local)
		candidate := wall.Add(-time.Duration(offset) * time.Second)
		if !candidate.Before(cursor) && (end.IsZero() || candidate.Before(end)) {
			return candidate
		}
		if end.IsZero() {
			break
		}
		cursor = end.UTC()
	}
	return time.Time{}
}

func scheduleZoneEnd(local time.Time) time.Time {
	_, end := local.ZoneBounds()
	if !end.IsZero() && !end.After(local) {
		// POSIX 扩展规则的末段用 365 天估算年末，闰年最后一天须改用真实的 UTC 年末边界。
		return time.Date(local.UTC().Year()+1, 1, 1, 0, 0, 0, 0, time.UTC)
	}
	return end
}

func scheduleRuleError(reason string) error { return fmt.Errorf("%w：%s", ErrInvalid, reason) }
