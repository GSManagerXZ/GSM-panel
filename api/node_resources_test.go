package api

import (
	"encoding/json"
	"testing"
)

func TestPanelResourceOpenAPIContract(t *testing.T) {
	spec, err := GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	if spec.Paths.Find("/api/v1/panel/file-download-settings") != nil {
		t.Fatal("不应再公开全局下载限速接口")
	}
	for _, route := range []struct{ method, path string }{
		{"GET", "/api/v1/nodes/{nodeId}/file-download-settings"}, {"PUT", "/api/v1/nodes/{nodeId}/file-download-settings"},
		{"GET", "/api/v1/nodes/{nodeId}/resources"}, {"GET", "/api/v1/nodes/{nodeId}/resources/history"},
	} {
		item := spec.Paths.Find(route.path)
		if item == nil {
			t.Fatalf("缺少路径 %s", route.path)
		}
		op := item.GetOperation(route.method)
		if op == nil || op.Security == nil || len(*op.Security) != 1 || len((*op.Security)[0]) != 1 {
			t.Fatalf("%s %s 必须只使用面板会话", route.method, route.path)
		}
		if _, ok := (*op.Security)[0]["sessionCookie"]; !ok {
			t.Fatalf("%s %s 缺少会话保护", route.method, route.path)
		}
	}
	for _, sample := range []struct {
		schema, body string
		valid        bool
	}{
		{"NodeFileDownloadSettings", `{"userFileDownloadLimitKiBps":2147483647}`, true},
		{"NodeFileDownloadSettings", `{"userFileDownloadLimitKiBps":2147483648}`, false},
		{"NodeFileDownloadSettings", `{"userFileDownloadLimitKiBps":0.5}`, false},
		{"NodeResourceView", `{"state":"waiting","sampledAt":null,"sample":null}`, true},
		{"NodeResourcePoint", `{"at":"2026-12-13T00:00:00Z","cpuUsagePercent":0,"memoryUsagePercent":null,"receiveBytesPerSecond":"9007199254740993","sendBytesPerSecond":"0","readBytesPerSecond":null,"writeBytesPerSecond":null}`, true},
	} {
		var body any
		if err := json.Unmarshal([]byte(sample.body), &body); err != nil {
			t.Fatal(err)
		}
		if err := spec.Components.Schemas[sample.schema].Value.VisitJSON(body); (err == nil) != sample.valid {
			t.Errorf("%s 接受 %s = %v，期望 %v：%v", sample.schema, sample.body, err == nil, sample.valid, err)
		}
	}
}
