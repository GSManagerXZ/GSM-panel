package systemupgrade

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func testUpdater(t *testing.T) (*Updater, ed25519.PrivateKey) {
	t.Helper()
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" {
		t.Skip("仅验证 Windows/Linux 执行器交接")
	}
	dir := t.TempDir()
	for _, name := range []string{"inbox", "results"} {
		if err := os.Mkdir(filepath.Join(dir, name), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if runtime.GOOS == "windows" {
		if err := os.WriteFile(filepath.Join(dir, "gsm-panel-updater.exe"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	pub, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "trust.hex"), []byte(hex.EncodeToString(pub)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return &Updater{dir: dir, currentSHA256: digest("原面板")}, private
}

func TestSignedPanelPreviewAndDurableHandoff(t *testing.T) {
	u, private := testUpdater(t)
	p := member{"bin/gsm-panel.exe", "候选面板载荷，不可执行"}
	m := releaseManifest{FormatVersion: 3, OS: "windows", Arch: "x86_64", Components: []releaseComponent{systemComponent("gsm-panel", "panel", "windows", p)}}
	m.Components[0].PanelSchema = ptr(uint32(1))
	entries := releaseEntries(t, m, p)
	manifest := entries[len(entries)-1].data
	pub := private.Public().(ed25519.PublicKey)
	envelope, err := json.Marshal(signatureEnvelope{1, keyID(pub), base64.StdEncoding.EncodeToString(ed25519.Sign(private, []byte(releaseSignatureDomain+manifest)))})
	if err != nil {
		t.Fatal(err)
	}
	a := zipBytes(t, append(entries, member{signaturePath, string(envelope)}))
	target := Target{"windows", "x86_64", "0.1.8", 1}
	r, err := u.Inspect(t.Context(), bytes.NewReader(a), int64(len(a)), target)
	if err != nil || !r.ApplyAvailable || r.SignatureStatus != "verified" || r.componentSHA256 != digest(p.data) {
		t.Fatalf("真签名包不可应用：%+v，%v", r, err)
	}
	tampered := append([]member{}, entries...)
	tampered[len(tampered)-1].data += "\n"
	b := zipBytes(t, append(tampered, member{signaturePath, string(envelope)}))
	bad, err := u.Inspect(t.Context(), bytes.NewReader(b), int64(len(b)), target)
	if err != nil || bad.ApplyAvailable || bad.SignatureStatus != "present_unverified" {
		t.Fatalf("改变已签清单后不应允许应用：%+v，%v", bad, err)
	}
	u.currentSHA256 = digest(p.data)
	same, err := u.Inspect(t.Context(), bytes.NewReader(a), int64(len(a)), target)
	if err != nil || same.ApplyAvailable {
		t.Fatalf("同构建不可重复应用：%+v，%v", same, err)
	}
	u.currentSHA256 = digest("原面板")
	const id = "01111111111111111111111111111111"
	if err := u.Draft(id, r); err != nil {
		t.Fatal(err)
	}
	if unpub, err := u.Unpublished(id); !unpub || err != nil {
		t.Fatalf("未发布标记丢失：%v, %v", unpub, err)
	}
	name := filepath.Join(t.TempDir(), "verified.archive")
	if err := os.WriteFile(name, b, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := u.Stage(t.Context(), id, name, r.ArchiveSHA256); err == nil {
		t.Fatal("归档变化后准备成功")
	}
	if err := os.WriteFile(name, a, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := u.Stage(t.Context(), id, name, r.ArchiveSHA256); err != nil {
		t.Fatal(err)
	}
	if published, err := u.Publish(id); !published || err != nil {
		t.Fatalf("发布请求失败：%v, %v", published, err)
	}
	if published, err := u.Publish(id); published || !errors.Is(err, ErrApplyBusy) {
		t.Fatalf("重复发布不应覆盖请求：%v, %v", published, err)
	}
	if unpub, err := u.Unpublished(id); unpub || err != nil {
		t.Fatalf("已发布请求不应仍有未发布标记：%v, %v", unpub, err)
	}
	data, err := os.ReadFile(filepath.Join(u.inbox(), "request.json"))
	var req upgradeRequest
	if err != nil || !strictJSON(data, &req) || req.ArchiveSHA256 != r.ArchiveSHA256 || req.ComponentSHA256 != r.componentSHA256 || req.ExpectedPanelSHA256 != u.currentSHA256 {
		t.Fatalf("交接未绑定包、候选和原构建：%+v, %v", req, err)
	}
}
