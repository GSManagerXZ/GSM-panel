package gamedeployments

import "testing"

func TestSteamCatalog(t *testing.T) {
	games, err := Catalog()
	if err != nil {
		t.Fatal(err)
	}
	total := map[string]int{}
	for _, g := range games {
		for os := range g.LaunchPresets {
			total[os]++
		}
	}
	if len(games) != 74 || total["windows"] != 9 || total["linux"] != 2 {
		t.Fatal(len(games), total)
	}
	if _, _, err := Find("steam:Palworld", "linux"); err == nil {
		t.Fatal("不应允许未经验证的平台")
	}
	if _, _, err := Find("steam:Rust", "linux"); err != nil {
		t.Fatal(err)
	}
}
