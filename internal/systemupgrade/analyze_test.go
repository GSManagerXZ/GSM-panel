package systemupgrade

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"io/fs"
	"slices"
	"strings"
	"testing"
)

type member struct{ name, data string }

func digest(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }

func ptr[T any](x T) *T { return &x }

func systemComponent(id, kind, os string, data member) releaseComponent {
	return releaseComponent{ID: id, Kind: kind, Version: "1.0.0", Path: data.name,
		Dependencies: []Dependency{}, Files: []payload{{data.name, digest(data.data)}}}
}

func releaseEntries(t *testing.T, m releaseManifest, entries ...member) []member {
	t.Helper()
	if m.Files == nil {
		m.Files = []payload{}
	}
	content, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return append(append([]member{}, entries...), member{manifestPath, string(content)})
}

func zipBytes(t *testing.T, entries []member) []byte {
	t.Helper()
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for _, e := range entries {
		var encoded bytes.Buffer
		f, err := flate.NewWriter(&encoded, flate.BestSpeed)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(f, e.data); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		h := &zip.FileHeader{Name: e.name, ReaderVersion: 20, Method: zip.Deflate, CRC32: crc32.ChecksumIEEE([]byte(e.data)),
			CompressedSize64: uint64(encoded.Len()), UncompressedSize64: uint64(len(e.data))}
		if strings.HasSuffix(e.name, "/") {
			h.SetMode(fs.ModeDir | 0o755)
			// Go 的 ZIP 写入器不接受目录的压缩流；构建正常的空 Store 目录。
			h.Method, h.CompressedSize64 = zip.Store, 0
			encoded.Reset()
		} else {
			h.SetMode(0o755)
		}
		w, err := z.CreateRaw(h)
		if err != nil {
			t.Fatal(err)
		}
		if encoded.Len() > 0 {
			if _, err = w.Write(encoded.Bytes()); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func tarBytes(t *testing.T, entries []member) []byte {
	t.Helper()
	var b bytes.Buffer
	w := tar.NewWriter(&b)
	for _, e := range entries {
		h := &tar.Header{Name: e.name, Format: tar.FormatGNU, Mode: 0o755, Size: int64(len(e.data)), Typeflag: tar.TypeReg}
		if strings.HasSuffix(e.name, "/") {
			h.Typeflag = tar.TypeDir
		}
		if err := w.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(w, e.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func gzipBytes(t *testing.T, input []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	if _, err := w.Write(input); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func analyze(t *testing.T, b []byte, current Target) (Result, error) {
	t.Helper()
	return Analyze(t.Context(), bytes.NewReader(b), int64(len(b)), current)
}

func TestAnalyzeWindowsPanel(t *testing.T) {
	panel := member{"bin/gsm-panel.exe", "程序仅作为数据"}
	m := releaseManifest{FormatVersion: 3, OS: "windows", Arch: "x86_64", Components: []releaseComponent{systemComponent("gsm-panel", "panel", "windows", panel)}}
	m.Components[0].PanelSchema = ptr(uint32(1))
	// 无文件名参数，扩展名和浏览器媒体类型不会参与识别。
	b := zipBytes(t, releaseEntries(t, m, member{"bin/", ""}, panel, member{signaturePath, "不是有效签名"}))
	for _, current := range []Target{{"windows", "x86_64", "1.0.0", 1}, {"linux", "aarch64", "0.9.0", 2}} {
		r, err := analyze(t, b, current)
		if err != nil {
			t.Fatal(err)
		}
		if r.TargetOS != "windows" || r.TargetArch != "x86_64" || r.ManifestVersion != 3 || r.ArchiveSHA256 != digest(string(b)) ||
			r.SignatureStatus != "present_unverified" || !r.Upgradeable || r.Panel == nil || r.Panel.CurrentVersion != current.Version ||
			r.Panel.Compatible != (current.OS == "windows") || r.Panel.Compatible && len(r.Panel.Mismatches) != 0 || !r.Panel.Compatible && len(r.Panel.Mismatches) != 3 {
			t.Fatalf("面板预览不符：%+v，%+v", r, r.Panel)
		}
	}
}

func pluginRelease(t *testing.T) (releaseManifest, []member) {
	t.Helper()
	const canonical = "{\"pluginId\":\"demo.echo\",\"version\":\"r1-old\",\"os\":\"linux\",\"arch\":\"x86_64\",\"entry\":\"worker\",\"ipcMajor\":1,\"name\":\"界面<&>\u2028\u2029\",\"description\":\"\\\\u2028\",\"defaultEnabled\":false,\"supportedTargets\":[{\"os\":\"linux\",\"arch\":\"x86_64\"}],\"dependencies\":[{\"id\":\"other.plugin\",\"versionRequirement\":\"1.*\"}],\"agentVersionRequirement\":\">=0.3.0-alpha.1, <0.4.0\"}"
	const inner = `{"defaultEnabled":false,"ipcMajor":1,"arch":"x86_64","entry":"worker","description":"\\u2028","pluginId":"demo.echo","version":"r1-old","os":"linux","name":"界面<&>\u2028\u2029","supportedTargets":[{"arch":"x86_64","os":"linux"}],"dependencies":[{"versionRequirement":"1.*","id":"other.plugin"}],"agentVersionRequirement":">=0.3.0-alpha.1, <0.4.0"}`
	manifest := member{"plugins/demo.echo/plugin.json", inner}
	entry := member{"plugins/demo.echo/worker", "worker 正文"}
	var mirror pluginManifest
	if err := json.Unmarshal([]byte(inner), &mirror); err != nil {
		t.Fatal(err)
	}
	path := "docs/" + strings.Repeat("long", 37) + "/README.md"
	m := releaseManifest{FormatVersion: 2, OS: "linux", Arch: "x86_64", Components: []releaseComponent{{
		ID: "demo.echo", Kind: "plugin", Version: "r1-old", Path: "plugins/demo.echo", PackageDigest: ptr(digest(canonical + digest(entry.data))), DefaultSelected: ptr(false),
		PluginManifest: &mirror, Dependencies: []Dependency{{"gsm-agent", ptr(uint32(1))}},
		Files: []payload{{manifest.name, digest(manifest.data)}, {entry.name, digest(entry.data)}},
	}}, Files: []payload{{path, digest("说明")}}}
	return m, []member{manifest, entry, {"docs/", ""}, {path, "说明"}}
}

func TestAnalyzeLinuxPlugin(t *testing.T) {
	m, entries := pluginRelease(t)
	b := gzipBytes(t, tarBytes(t, releaseEntries(t, m, entries...)))
	r, err := analyze(t, b, Target{OS: "windows"})
	if err != nil {
		t.Fatal(err)
	}
	if r.TargetOS != "linux" || r.ArchiveSHA256 != digest(string(b)) || r.SignatureStatus != "absent" || !r.Upgradeable || r.Panel != nil ||
		len(r.NodeComponents) != 1 || r.NodeComponents[0].ID != "demo.echo" || *r.NodeComponents[0].Dependencies[0].IPCMajor != 1 || len(r.AuxiliaryComponents) != 0 {
		t.Fatalf("节点插件预览不符：%+v", r)
	}
}

func TestAnalyzePluginVersionRequirements(t *testing.T) {
	for _, tc := range []struct {
		name, requirement string
		dependency        bool
		valid             bool
	}{
		{"主版本", "2", false, true},
		{"部分版本比较", " >= 1.2, < 3 ", false, true},
		{"通配符", "1.X, 2.3.*", true, true},
		{"独立通配符", " x ", false, true},
		{"预发布与构建号", "^1.2.3-rc.1+build.003, ~2.0", true, true},
		{"最大整数", "18446744073709551615.0.0", false, true},
		{"最多32个比较器", strings.Repeat("1,", 31) + "1", false, true},
		{"超出比较器上限", strings.Repeat("1,", 32) + "1", true, false},
		{"比较符与次版本通配符", ">=1.*", false, true},
		{"精确符与补丁通配符", "=1.2.X", true, true},
		{"比较符后缺少主版本", ">=*", false, false},
		{"混入独立通配符", "*, 1.2", true, false},
		{"通配符后写明补丁版本", "1.*.2", true, false},
		{"部分版本附带预发布", "1.2-rc.1", false, false},
		{"预发布数字前导零", "1.2.3-rc.01", false, false},
		{"超出整数范围", ">=18446744073709551616.0", false, false},
		{"尾逗号", "1.2,", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, entries := pluginRelease(t)
			component := &m.Components[0]
			p := component.PluginManifest
			if tc.dependency {
				p.Dependencies[0].VersionRequirement = &tc.requirement
			} else {
				p.AgentVersionRequirement = &tc.requirement
			}
			// 重算两层摘要，让拒绝用例只因版本约束无效而失败。
			entries[0].data = string(canonicalPlugin(*p))
			component.Files[0].SHA256 = digest(entries[0].data)
			component.PackageDigest = ptr(digest(entries[0].data + component.Files[1].SHA256))
			b := gzipBytes(t, tarBytes(t, releaseEntries(t, m, entries...)))
			if !tc.valid {
				assertReject(t, b, "插件内层清单 JSON 或元数据无效", tc.requirement)
				return
			}
			result, err := analyze(t, b, Target{})
			if err != nil || len(result.NodeComponents) != 1 {
				t.Fatalf("合法版本约束未通过发行包分析：%+v，%v", result, err)
			}
		})
	}
}

func TestAnalyzeAuxiliaryOnly(t *testing.T) {
	dev := member{"bin/gsm-dev-client.exe", "辅助"}
	m := releaseManifest{FormatVersion: 1, OS: "windows", Arch: "x86_64", Components: []releaseComponent{systemComponent("gsm-dev-client", "devClient", "windows", dev)}}
	r, err := analyze(t, zipBytes(t, releaseEntries(t, m, dev)), Target{})
	if err != nil || r.Upgradeable || len(r.AuxiliaryComponents) != 1 || r.Panel != nil || len(r.NodeComponents) != 0 {
		t.Fatalf("辅助组件预览不符：%+v，%v", r, err)
	}
}

func assertReject(t *testing.T, archive []byte, message, hidden string) {
	t.Helper()
	r, err := analyze(t, archive, Target{})
	if err == nil || !strings.Contains(err.Error(), message) || hidden != "" && strings.Contains(err.Error(), hidden) || r.ArchiveSHA256 != "" {
		t.Fatalf("未安全拒绝归档：%+v，%v；预期原因包含 %q", r, err, message)
	}
}

func TestRejectZIP(t *testing.T) {
	agent := member{"bin/gsm-agent.exe", "agent"}
	m := releaseManifest{FormatVersion: 1, OS: "windows", Arch: "x86_64", Components: []releaseComponent{systemComponent("gsm-agent", "agent", "windows", agent)}}
	valid := releaseEntries(t, m, agent)
	for _, tc := range []struct {
		name string
		swap []member
		why  string
	}{
		{"缺载荷", valid[1:], "缺少"},
		{"摘要错误", append([]member{{agent.name, "变更"}}, valid[1]), "SHA-256"},
		{"遍历", append(slices.Clone(valid), member{"../private-payload", ""}), "路径"},
		{"大小写别名", append(slices.Clone(valid), member{"BIN/private-payload", ""}), "别名"},
		{"重复", append(slices.Clone(valid), agent), "重复"},
		{"文件目录冲突", append(slices.Clone(valid), member{"bin", ""}), "冲突"},
		{"未使用目录", append(slices.Clone(valid), member{"private-payload/", ""}), "目录"},
		{"错误签名别名", append(slices.Clone(valid), member{"Release-Signature.json", "x"}), "签名"},
		{"Windows设备名", append(slices.Clone(valid), member{"private-payload/COM0.ext", ""}), "路径"},
	} {
		t.Run(tc.name, func(t *testing.T) { assertReject(t, zipBytes(t, tc.swap), tc.why, "private-payload") })
	}
	b := zipBytes(t, valid)
	t.Run("CRC", func(t *testing.T) {
		bad := slices.Clone(b)
		central := int(le32(b[len(b)-6:]))
		bad[14] ^= 0xff
		bad[central+16] ^= 0xff
		assertReject(t, bad, "CRC", "")
	})
	t.Run("本地头不同", func(t *testing.T) {
		bad := slices.Clone(b)
		bad[30] ^= 1
		assertReject(t, bad, "条目头", "")
	})
	t.Run("损坏尾记录", func(t *testing.T) { assertReject(t, b[:len(b)-1], "ZIP", "") })
}

func TestRejectTARAndPlugin(t *testing.T) {
	for _, tc := range []struct {
		name, why string
		mutate    func(m *releaseManifest, entries []member)
	}{
		{"错误包摘要", "packageDigest", func(m *releaseManifest, _ []member) { m.Components[0].PackageDigest = ptr(strings.Repeat("0", 64)) }},
		{"镜像不符", "镜像", func(m *releaseManifest, _ []member) { m.Components[0].PluginManifest.Name = ptr("private-payload") }},
		{"错误外层IPC", "内层清单", func(m *releaseManifest, _ []member) { m.Components[0].Dependencies[0].IPCMajor = ptr(uint32(2)) }},
		{"未知内层字段", "内层清单", func(m *releaseManifest, entries []member) {
			entries[0].data = strings.Replace(entries[0].data, "{", `{"private-payload":0,`, 1)
			m.Components[0].Files[0].SHA256 = digest(entries[0].data)
		}},
		{"未知清单字段", "JSON", func(_ *releaseManifest, entries []member) {
			entries[len(entries)-1].data = strings.Replace(entries[len(entries)-1].data, "{", `{"private-payload":0,`, 1)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, entries := pluginRelease(t)
			entries = releaseEntries(t, m, entries...)
			old := entries[len(entries)-1].data
			tc.mutate(&m, entries)
			if entries[len(entries)-1].data == old {
				entries = releaseEntries(t, m, entries[:len(entries)-1]...)
			}
			assertReject(t, gzipBytes(t, tarBytes(t, entries)), tc.why, "private-payload")
		})
	}
	m, entries := pluginRelease(t)
	raw := tarBytes(t, releaseEntries(t, m, entries...))
	t.Run("单个结束块", func(t *testing.T) { assertReject(t, gzipBytes(t, raw[:len(raw)-512]), "结束块", "") })
	t.Run("尾部非零", func(t *testing.T) { assertReject(t, gzipBytes(t, append(slices.Clone(raw), 1)), "尾部", "") })
	t.Run("头校验和", func(t *testing.T) {
		bad := slices.Clone(raw)
		bad[0] ^= 1
		assertReject(t, gzipBytes(t, bad), "校验和", "")
	})
	t.Run("压缩流校验和", func(t *testing.T) {
		bad := gzipBytes(t, raw)
		bad[len(bad)-8] ^= 1
		assertReject(t, bad, "压缩流", "")
	})
}

func TestAnalyzeSizeAndContext(t *testing.T) {
	agent := member{"bin/gsm-agent.exe", "agent"}
	m := releaseManifest{FormatVersion: 1, OS: "windows", Arch: "x86_64", Components: []releaseComponent{systemComponent("gsm-agent", "agent", "windows", agent)}}
	b := zipBytes(t, releaseEntries(t, m, agent))
	if _, err := Analyze(t.Context(), bytes.NewReader(b), int64(len(b)-1), Target{}); err == nil || !strings.Contains(err.Error(), "实际大小") {
		t.Fatalf("未拒绝虚报压缩大小：%v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	r := cancelAfterHeader{bytes.NewReader(b), cancel}
	if _, err := Analyze(ctx, r, int64(len(b)), Target{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("未响应取消：%v", err)
	}
}

type cancelAfterHeader struct {
	io.ReaderAt
	cancel func()
}

func (r cancelAfterHeader) ReadAt(b []byte, off int64) (int, error) {
	if off > 0 {
		r.cancel()
	}
	return r.ReaderAt.ReadAt(b, off)
}
