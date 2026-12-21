package assistant

import (
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestAssistantConcurrentFirstSaveAndRevocation(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	path := filepath.Join(dir, "panel.sqlite")
	a, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if _, err := a.CreateUser("assistant", "test-password-456", "user"); err != nil {
		t.Fatal(err)
	}
	u, token, err := a.Login("assistant", "test-password-456", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	sid, err := a.InstanceSessionID(ctx, token, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	vaultPath := filepath.Join(dir, "assistant-seal.key")
	va, err := OpenVault(vaultPath)
	if err != nil {
		t.Fatal(err)
	}
	vb, err := OpenVault(vaultPath)
	if err != nil {
		t.Fatal(err)
	}
	s1, s2 := New(a, va, nil, nil, nil, ""), New(b, vb, nil, nil, nil, "")
	owner := Owner{u.ID, sid}
	input := Settings{Protocol: "anthropic", RequestURL: "https://gateway.example/api/messages", Model: "fixture", APIKey: "secret-provider-fixture"}
	ready := sync.WaitGroup{}
	ready.Add(2)
	release := make(chan struct{})
	type result struct {
		id  string
		err error
	}
	results := make(chan result, 2)
	for _, service := range []*Service{s1, s2} {
		go func() {
			ready.Done()
			<-release
			_, id, err := service.SaveSettings(ctx, owner, input)
			results <- result{id, err}
		}()
	}
	ready.Wait()
	close(release)
	x, y := <-results, <-results
	if x.err != nil || y.err != nil || (x.id == "") == (y.id == "") {
		t.Fatalf("两连接并发保存应只签发一次：%+v %+v", x, y)
	}
	keys, err := a.ListAPIKeys(u.ID)
	if err != nil || len(keys) != 1 {
		t.Fatalf("首次配置留下错误数量的密钥：%d %v", len(keys), err)
	}
	old, err := a.AssistantSettings(ctx, u.ID)
	if err != nil || old.Generation != 2 {
		t.Fatalf("未正确提交两笔更新：%v", err)
	}
	key, err := vb.Open(nil, nil, old.MCPSecret, mcpAAD(u.ID))
	if err != nil {
		t.Fatal("重开存储后无法解开专用密钥", err)
	}
	defer clear(key)
	input.APIKey = ""
	input.Model = "different-model"
	if view, id, err := s2.SaveSettings(ctx, owner, input); err != nil || id != "" || !view.HasAPIKey {
		t.Fatalf("换模型应保留两把密钥：%+v %s %v", view, id, err)
	}
	if _, err := a.AssistantMCPUser(ctx, string(key), u.ID, sid, old.Generation); !errors.Is(err, store.ErrKeyNotFound) {
		t.Fatalf("旧对话未失效：%v", err)
	}
	input.RequestURL = "https://other.example/messages"
	if _, _, err := s1.SaveSettings(ctx, owner, input); !errors.Is(err, store.ErrAssistantProviderKey) {
		t.Fatalf("换地址时不能把原密钥发送到新地址：%v", err)
	}
	if _, err := a.RevokeAPIKey(u.ID, old.MCPKeyID); err != nil {
		t.Fatal(err)
	}
	if _, err := a.AssistantMCPUser(ctx, string(key), u.ID, sid, old.Generation+1); !errors.Is(err, store.ErrKeyNotFound) {
		t.Fatalf("撤销密钥后原配置仍可调用：%v", err)
	}
	input.RequestURL = old.RequestURL
	if view, id, err := s2.SaveSettings(ctx, owner, input); err != nil || id == "" || id == old.MCPKeyID || !view.MCPReady {
		t.Fatalf("重新保存时未签发不同密钥：%+v %s %v", view, id, err)
	}
}
