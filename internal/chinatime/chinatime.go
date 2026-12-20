// Package chinatime 提供面板面向用户的北京时间自然日口径；接口与存储仍使用 UTC 绝对时刻。
package chinatime

import "time"

// Location 是中国标准时间（UTC+8，无夏令时）；固定偏移不依赖运行环境是否安装 tzdata。
var Location = time.FixedZone("CST", 8*60*60)

// Day 返回 t 在 UTC+8 下的自然日，以 UTC 零点表示纯日期，便于按日比较和加减天数。
func Day(t time.Time) time.Time {
	year, month, day := t.In(Location).Date()
	return time.Date(year, month, day, 0, 0, 0, 0, time.UTC)
}

// DateOnly 返回 t 在 UTC+8 下的 YYYY-MM-DD 日期。
func DateOnly(t time.Time) string {
	return Day(t).Format(time.DateOnly)
}
