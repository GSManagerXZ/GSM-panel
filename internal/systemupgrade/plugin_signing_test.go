package systemupgrade

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const publicFixture = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
const alternatePublicFixture = "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"

func TestPluginSigningPublicKeyValidation(t *testing.T) {
	for _, input := range []string{"", strings.Repeat("0", 64), "01" + strings.Repeat("00", 31), strings.Repeat("f", 64)} {
		if pluginPublicKey(input) != nil {
			t.Fatal("无效发行公钥未被拦截")
		}
	}
	if pluginPublicKey(publicFixture) == nil || pluginPublicKey(alternatePublicFixture) == nil {
		t.Fatal("合法的 Ed25519 公钥无法读取")
	}
}

func TestPluginSigningArchiveVerdicts(t *testing.T) {
	// RFC 8032 的公开测试向量，不是发行私钥。
	seed, _ := hex.DecodeString("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
	private := ed25519.NewKeyFromSeed(seed)
	key := private.Public().(ed25519.PublicKey)
	for _, target := range []string{"windows", "linux"} {
		t.Run(target, func(t *testing.T) {
			binary := member{"bin/gsm-agent", "夹具内容，不可执行"}
			if target == "windows" {
				binary.name += ".exe"
			}
			m := releaseManifest{FormatVersion: 2, OS: target, Arch: "x86_64", Components: []releaseComponent{systemComponent("gsm-agent", "agent", target, binary)}}
			contents := releaseEntries(t, m, binary)
			signature := ed25519.Sign(private, []byte(releaseSignatureDomain+contents[len(contents)-1].data))
			envelope := func(id string, signature []byte) string {
				b, err := json.Marshal(signatureEnvelope{1, id, base64.StdEncoding.EncodeToString(signature)})
				if err != nil {
					t.Fatal(err)
				}
				return string(b)
			}
			for _, sample := range []struct {
				name, envelope string
				key            []byte
				tamper         bool
			}{
				{"verified", envelope(keyID(key), signature), key, false},
				{"absent", "", key, false},
				{"untrusted", envelope(strings.Repeat("0", 64), signature), key, false},
				{"invalid", envelope(keyID(key), append([]byte{signature[0] ^ 1}, signature[1:]...)), key, false},
				{"invalid", `{"formatVersion":1,"formatVersion":1}`, key, false},
				{"trust_unavailable", envelope(keyID(key), signature), nil, false},
				{"trust_unavailable", "", nil, false},
				{"tampered", envelope(keyID(key), signature), key, true},
			} {
				entries := append([]member{}, contents...)
				if sample.envelope != "" {
					entries = append(entries, member{signaturePath, sample.envelope})
				}
				if sample.tamper {
					entries[0].data += "!"
				}
				var archive []byte
				if target == "windows" {
					archive = zipBytes(t, entries)
				} else {
					archive = gzipBytes(t, tarBytes(t, entries))
				}
				out, err := analyzeWithKeys(t.Context(), bytes.NewReader(archive), int64(len(archive)), Target{}, nil, sample.key)
				if sample.tamper {
					if err == nil {
						t.Fatal("原清单签名有效但载荷已变化，必须拒绝")
					}
					continue
				}
				if err != nil || out.NodeSignatureStatus != sample.name || (out.NodeSigningKeyID == keyID(key)) != (sample.name == "verified") || out.ApplyAvailable {
					t.Fatalf("节点验签 %s：%+v %v", sample.name, out, err)
				}
			}
		})
	}
}

func TestOwnerSignedReleaseArtifacts(t *testing.T) {
	for _, target := range []struct{ os, env string }{{"windows", "GSM_VERIFY_SIGNED_WINDOWS"}, {"linux", "GSM_VERIFY_SIGNED_LINUX"}} {
		t.Run(target.os, func(t *testing.T) {
			path := os.Getenv(target.env)
			if path == "" {
				t.Skip("未指定发行归档，仅在交付校验时运行")
			}
			owner := pluginPublicKey(os.Getenv("GSM_RELEASE_PUBLIC_KEY_HEX"))
			if len(owner) == 0 {
				t.Fatal("交付校验仅需要发行公钥")
			}
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				t.Fatal(err)
			}
			r, err := analyzeWithKeys(t.Context(), file, info.Size(), Target{OS: target.os, Arch: "x86_64", Schema: 1}, owner, owner)
			if err != nil || r.SignatureStatus != "verified" || r.VerifiedSigningKeyID() != keyID(owner) || r.TargetOS != target.os || r.TargetArch != "x86_64" {
				t.Fatalf("实际制品的发行签名或目标不匹配：签名 %s，目标 %s/%s，%v", r.SignatureStatus, r.TargetOS, r.TargetArch, err)
			}
			if len(r.NodeComponents) > 0 {
				if r.NodeSignatureStatus != "verified" || r.NodeSigningKeyID != keyID(owner) {
					t.Fatal("节点组件须通过同一发行者的验签")
				}
			} else if r.Panel == nil || r.NodeSignatureStatus != "" {
				t.Fatal("只有面板的归档不得误报节点验签结果")
			}
			if r.Panel != nil && (!r.Panel.Compatible || !r.Upgradeable) {
				t.Fatal("签名面板归档未通过目标平台和数据库版本兼容性检查", r.Panel.Mismatches)
			}
		})
	}
}

func TestPluginChallengeTimeSessionPersistenceAndLock(t *testing.T) {
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const password = "password-for-test-123"
	if err := db.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	login := func() (store.User, string) {
		t.Helper()
		u, cookie, err := db.Login("admin", password, time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		return u, cookie
	}
	u, cookie := login()
	_, other := login()
	ctx, now := t.Context(), time.Now()
	a := NewPluginSigning(db, publicFixture, "")
	a.now = func() time.Time { return now }
	var locked bool
	var lockErr error
	a.lock = func() (bool, error) { return locked, lockErr }
	challenge := func(cookie string) PluginChallenge {
		t.Helper()
		value, err := a.Challenge(ctx, cookie)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	old := challenge(cookie)
	current := challenge(cookie)
	concurrent := challenge(other)
	now = now.Add(9999 * time.Millisecond)
	if _, _, err := a.Set(ctx, u.ID, cookie, true, current.ID); !errors.Is(err, ErrPluginChallenge) {
		t.Fatal("未满 10 秒", err)
	}
	now = now.Add(time.Millisecond)
	for _, bad := range []string{old.ID, concurrent.ID} {
		if _, _, err := a.Set(ctx, u.ID, cookie, true, bad); !errors.Is(err, ErrPluginChallenge) {
			t.Fatal("旧挑战或不同会话挑战被接受", err)
		}
	}
	var group sync.WaitGroup
	result := make(chan error, 2)
	for _, attempt := range []struct{ cookie, id string }{{cookie, current.ID}, {other, concurrent.ID}} {
		group.Go(func() { _, _, err := a.Set(ctx, u.ID, attempt.cookie, true, attempt.id); result <- err })
	}
	group.Wait()
	close(result)
	success := 0
	for err := range result {
		if err == nil {
			success++
		} else if !errors.Is(err, ErrPluginChallenge) {
			t.Fatal(err)
		}
	}
	if success != 1 || !NewPluginSigning(db, publicFixture, "").Policy(ctx).AllowUnsigned {
		t.Fatal("两次并发开启只能成功一次，正常重启应保留授权")
	}
	if p := NewPluginSigning(db, alternatePublicFixture, "").Policy(ctx); !p.CanEnableUnsigned || p.AllowUnsigned {
		t.Fatal("更换受信根后不应继承授权")
	}
	locked = true
	if p := a.Policy(ctx); p.AllowUnsigned || p.CanEnableUnsigned || p.DisabledReason != "deploymentPolicy" {
		t.Fatal(p)
	}
	if _, err := a.Challenge(ctx, cookie); !errors.Is(err, ErrPluginEnableUnavailable) {
		t.Fatal(err)
	}
	if _, _, err := a.Set(ctx, u.ID, cookie, true, current.ID); !errors.Is(err, ErrPluginEnableUnavailable) {
		t.Fatal(err)
	}
	if p, changed, err := a.Set(ctx, u.ID, cookie, false, ""); err != nil || !changed || p.AllowUnsigned {
		t.Fatal(p, changed, err)
	}
	locked, lockErr = false, errors.New("标记不可读")
	if p := a.Policy(ctx); p.CanEnableUnsigned || p.DisabledReason != "policyUnavailable" {
		t.Fatal(p)
	}
	lockErr = nil
	revoked := challenge(other)
	if err := db.RevokeSession(other); err != nil {
		t.Fatal(err)
	}
	now = now.Add(pluginChallengeWait)
	if _, _, err := a.Set(ctx, u.ID, other, true, revoked.ID); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatal(err)
	}
	cancelled := challenge(cookie)
	a.Cancel(cookie, cancelled.ID)
	now = now.Add(pluginChallengeWait)
	if _, _, err := a.Set(ctx, u.ID, cookie, true, cancelled.ID); !errors.Is(err, ErrPluginChallenge) {
		t.Fatal(err)
	}
	expired := challenge(cookie)
	now = now.Add(pluginChallengeTTL)
	if _, _, err := a.Set(ctx, u.ID, cookie, true, expired.ID); !errors.Is(err, ErrPluginChallenge) {
		t.Fatal(err)
	}
	fresh := challenge(cookie)
	if p, changed, err := NewPluginSigning(db, publicFixture, "").Set(ctx, u.ID, cookie, true, fresh.ID); !errors.Is(err, ErrPluginChallenge) || changed || p.AllowUnsigned {
		t.Fatal("重启不能接受旧挑战", p, changed, err)
	}
}
