package systemupgrade

import (
	"archive/zip"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"hash/crc32"
	"io"
	"os"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

func storedDistribution(t *testing.T, entries ...member) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, item := range entries {
		h := &zip.FileHeader{Name: item.name, ReaderVersion: 20, Method: zip.Store, CRC32: crc32.ChecksumIEEE([]byte(item.data)),
			CompressedSize64: uint64(len(item.data)), UncompressedSize64: uint64(len(item.data))}
		h.SetMode(0o644)
		entry, err := w.CreateRaw(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(entry, item.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func signedArchive(t *testing.T, key ed25519.PrivateKey, m releaseManifest, entries ...member) []byte {
	t.Helper()
	entries = releaseEntries(t, m, entries...)
	pub := key.Public().(ed25519.PublicKey)
	manifest := entries[len(entries)-1].data
	envelope, err := json.Marshal(signatureEnvelope{1, keyID(pub), base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(releaseSignatureDomain+manifest)))})
	if err != nil {
		t.Fatal(err)
	}
	entries = append(entries, member{signaturePath, string(envelope)})
	if m.OS == "linux" {
		return gzipBytes(t, tarBytes(t, entries))
	}
	return zipBytes(t, entries)
}

func testFileCombo(pluginContents string) (releaseManifest, []member) {
	p := pluginManifest{PluginID: "file.manager", Version: "0.2.0", OS: "linux", Arch: "x86_64", Entry: "worker", IPCMajor: 1}
	manifest := member{"plugins/file.manager/plugin.json", string(canonicalPlugin(p))}
	entry := member{"plugins/file.manager/worker", pluginContents}
	exec := member{"bin/gsm-file-executor", "执行器夹具"}
	plugin := releaseComponent{ID: p.PluginID, Kind: "plugin", Version: p.Version, Path: "plugins/file.manager",
		PackageDigest: ptr(digest(manifest.data + digest(entry.data))), PluginManifest: &p, Dependencies: []Dependency{{"gsm-agent", ptr(uint32(1))}},
		Files: []payload{{manifest.name, digest(manifest.data)}, {entry.name, digest(entry.data)}}}
	return releaseManifest{FormatVersion: 2, OS: "linux", Arch: "x86_64", Components: []releaseComponent{plugin, systemComponent("gsm-file-executor", "fileExecutor", "linux", exec)}}, []member{manifest, entry, exec}
}

func TestDistributionVerifiesExactSlices(t *testing.T) {
	u, key := testUpdater(t)
	_, other := testUpdater(t)
	combo, comboFiles := testFileCombo("原签名文件插件载荷")
	linuxCombo := signedArchive(t, key, combo, comboFiles...)
	wrong, wrongFiles := testFileCombo("同版不同构建")
	wrongPayload := signedArchive(t, key, wrong, wrongFiles...)
	wrongKey := signedArchive(t, other, combo, comboFiles...)
	for _, platform := range []string{"windows", "linux"} {
		t.Run(platform, func(t *testing.T) {
			target := Target{platform, "x86_64", "0.1.8", 1}
			name, ext := windowsInnerPath, ".exe"
			if platform == "linux" {
				name, ext = linuxInnerPath, ""
			}
			p, a := member{"bin/gsm-panel" + ext, "面板夹具"}, member{"bin/gsm-agent" + ext, "节点夹具"}
			m := releaseManifest{FormatVersion: 3, OS: platform, Arch: "x86_64", Components: []releaseComponent{
				systemComponent("gsm-panel", "panel", platform, p), systemComponent("gsm-agent", "agent", platform, a)}}
			m.Components[0].PanelSchema = ptr(uint32(1))
			files := []member{p, a}
			if platform == "linux" {
				m.Components, files = append(m.Components, combo.Components...), append(files, comboFiles...)
			}
			main := signedArchive(t, key, m, files...)
			legacy := storedDistribution(t, member{name, string(main)}, member{"SOURCE.txt", "说明"})
			verify := func(data []byte) (Result, error) {
				return u.Inspect(t.Context(), bytes.NewReader(data), int64(len(data)), target)
			}
			assertSlice := func(outer []byte, part ArchiveSlice, inner []byte) {
				t.Helper()
				if part.Offset < 1 || part.Size != int64(len(inner)) || !bytes.Equal(outer[part.Offset:part.Offset+part.Size], inner) || part.SHA256 != digest(string(inner)) {
					t.Fatal("签名归档范围不是原件")
				}
			}
			result, err := verify(legacy)
			if err != nil || !result.ApplyAvailable || result.ArchiveSHA256 != digest(string(legacy)) || result.Distribution.FileComponents != nil {
				t.Fatalf("旧外层 ZIP 应兼容且不暴露不存在的文件组合：%+v %v", result, err)
			}
			assertSlice(legacy, result.MainArchive(), main)
			full := storedDistribution(t, member{name, string(main)}, member{fileBundlePath, string(linuxCombo)})
			result, err = verify(full)
			if platform == "windows" {
				if err == nil {
					t.Fatal("Windows 外层 ZIP 不应接受 Linux 组合")
				}
			} else {
				if err != nil || result.Distribution.FileComponents == nil {
					t.Fatalf("同批签名组合不可见：%v", err)
				}
				assertSlice(full, result.MainArchive(), main)
				assertSlice(full, *result.Distribution.FileComponents, linuxCombo)
				mgr, err := OpenManager(t.TempDir())
				if err != nil {
					t.Fatal(err)
				}
				id, file, err := mgr.NewArchive()
				if err != nil {
					t.Fatal(err)
				}
				_, writeErr := file.Write(full)
				if err := file.Close(); err != nil || writeErr != nil {
					t.Fatal(writeErr, err)
				}
				batch := strings.Repeat("c", 32)
				if err := mgr.StageReleaseArchive(t.Context(), batch, id, result.MainArchive()); err != nil {
					t.Fatal(err)
				}
				got, err := os.ReadFile(mgr.ReleaseArchivePath(batch))
				if err != nil || !bytes.Equal(got, main) {
					t.Fatal("暂存交给面板更新器的必须是签名内包", err)
				}
				for _, bad := range [][]byte{wrongPayload, wrongKey, []byte("损坏的压缩归档")} {
					if _, err := verify(storedDistribution(t, member{name, string(main)}, member{fileBundlePath, string(bad)})); err == nil {
						t.Fatal("意外接受串包、错误签名或损坏组合")
					}
				}
			}
			for test, bad := range map[string][]byte{
				"deflate":    zipBytes(t, []member{{name, string(main)}}),
				"duplicate":  storedDistribution(t, member{name, string(main)}, member{name, string(main)}),
				"case alias": storedDistribution(t, member{name, string(main)}, member{strings.ToUpper(name), string(main)}),
			} {
				if _, err := verify(bad); err == nil {
					t.Errorf("接受了不合法的 ZIP：%s", test)
				}
			}
			for _, offset := range []uint32{0, ^uint32(0)} {
				bad := bytes.Clone(legacy)
				eocd := len(bad) - 22
				central := int(le32(bad[eocd+16:]))
				second := central + 46 + int(le16(bad[central+28:]))
				binary.LittleEndian.PutUint32(bad[second+42:], offset)
				if _, err := verify(bad); err == nil {
					t.Errorf("接受了重叠或越界 ZIP 偏移 %d", offset)
				}
			}
		})
	}
}

func TestBuiltDistribution(t *testing.T) {
	name := os.Getenv("GSM_TEST_DISTRIBUTION")
	if name == "" {
		t.Skip("未指定本批完整发行 ZIP")
	}
	key, err := hex.DecodeString(os.Getenv("GSM_RELEASE_PUBLIC_KEY_HEX"))
	if err != nil || len(key) != ed25519.PublicKeySize {
		t.Fatal("本批发行公钥无效")
	}
	f, err := os.Open(name)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	platform := runtime.GOOS
	if requested := os.Getenv("GSM_TEST_DISTRIBUTION_OS"); requested != "" {
		platform = requested
	}
	old := os.Getenv("GSM_TEST_LEGACY_DISTRIBUTION_OS")
	if old != "" {
		platform = old
	}
	r, err := analyzeDistribution(t.Context(), f, info.Size(), Target{platform, "x86_64", "0.1.8", 1}, key, key)
	if err != nil || r.Panel == nil || !r.Panel.Compatible || r.SignatureStatus != "verified" || r.NodeSignatureStatus != "verified" || r.Distribution == nil ||
		(platform == "linux" && old == "") != (r.Distribution.FileComponents != nil) {
		t.Fatalf("最终发行 ZIP 校验失败：平台 %s，错误 %v", platform, err)
	}
	if platform == "linux" && old == "" {
		verifyPackagedSetup(t, f, info.Size(), r.Distribution.FileComponents.SHA256)
	}
}

// 只验安装入口自带的 ELF、其脚本校验值和精确组合摘要，不运行程序或安装。
func verifyPackagedSetup(t *testing.T, f io.ReaderAt, size int64, expectedDigest string) {
	t.Helper()
	entries, err := zipIndex(f, size)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.name != "gsm-setup.sh" {
			continue
		}
		if e.dir || e.method != 0 || e.size > 64<<20 {
			t.Fatal("Linux 安装入口须为 Store 普通文件")
		}
		script := bufio.NewScanner(io.NewSectionReader(f, e.data, e.size))
		script.Buffer(make([]byte, 64<<10), 64<<20)
		payloadLine := 0
		var managerDigest string
		for line := 1; script.Scan(); line++ {
			text := script.Text()
			if line == payloadLine {
				decoded := base64.NewDecoder(base64.StdEncoding, strings.NewReader(text))
				compressed, err := gzip.NewReader(decoded)
				if err != nil {
					t.Fatal(err)
				}
				manager, err := io.ReadAll(io.LimitReader(compressed, 64<<20+1))
				_ = compressed.Close()
				if err != nil || len(manager) < 64 || len(manager) > 64<<20 || !bytes.HasPrefix(manager, []byte("\x7fELF\x02\x01")) ||
					le16(manager[18:]) != 62 || digest(string(manager)) != managerDigest || !bytes.Contains(manager, []byte(expectedDigest)) {
					t.Fatal("Linux 安装入口未携带使用同批精确组合摘要的 x86_64 管理程序")
				}
				return
			}
			if _, rest, ok := strings.Cut(text, "tail -n +"); ok {
				if value, _, ok := strings.Cut(rest, " "); ok {
					payloadLine, _ = strconv.Atoi(value)
				}
			}
			if _, rest, ok := strings.Cut(text, "${digest%% *} != '"); ok {
				managerDigest, _, _ = strings.Cut(rest, "'")
			}
		}
		t.Fatal("无法从安装入口核对完整的自带管理程序", script.Err())
	}
	t.Fatal("完整发行 ZIP 缺少 Linux 安装入口")
}
