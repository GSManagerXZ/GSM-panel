package store

import (
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestInstanceNodeAndOperationIdentity(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := t.Context()
	for _, id := range []string{"a", "b"} {
		if err := s.AddNode(ctx, Node{ID: id, Name: id}, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SaveInstance(ctx, "i", "a", "process.native", "uuid", []byte("one")); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveInstance(ctx, "i", "b", "process.native", "uuid", []byte("two")); err == nil {
		t.Fatal("不允许同一面板编号换节点")
	}
	if err := s.SaveInstance(ctx, "j", "a", "process.native", "uuid", []byte("two")); err == nil {
		t.Fatal("不允许重复发布同一实例")
	}
	if err := s.RemoveNode(ctx, "b"); err != nil {
		t.Fatal(err)
	}
	if err := s.RemoveNode(ctx, "a"); !errors.Is(err, ErrNodeBusy) {
		t.Fatalf("实例仍存在却可移除节点: %v", err)
	}
	if err := s.WriteInstanceOperation(ctx, "o", "a", "i", "needsReview", []byte("receipt"), true); err != nil {
		t.Fatal(err)
	}
	if err := s.FinishInstanceDeletion(ctx, "o", "i", "a", "process.native", "other", []byte("wrong")); err == nil {
		t.Fatal("不能按另一实例的身份结束删除")
	}
	if b, err := s.InstanceOperation(ctx, "o"); err != nil || string(b) != "receipt" {
		t.Fatal("释放归属失败时须回滚原操作状态", err)
	}
	if err := s.WriteInstanceOperation(ctx, "unpublished", "a", "not-yet-bound", "needsReview", []byte("unknown"), true); err != nil {
		t.Fatal(err)
	}
	if err := s.FinishInstanceDeletion(ctx, "o", "i", "a", "process.native", "uuid", []byte("confirmed")); err != nil {
		t.Fatal(err)
	}
	if err := s.RemoveNode(ctx, "a"); !errors.Is(err, ErrNodeBusy) {
		t.Fatalf("未核查的回执仍应保护节点: %v", err)
	}
	if err := s.WriteInstanceOperation(ctx, "unpublished", "a", "not-yet-bound", "failed", []byte("resolved"), false); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteInstanceOperation(ctx, "o", "a", "i", "running", []byte("outdated"), false); err == nil {
		t.Fatal("终态回执不可退回运行态")
	}
	if err := s.RemoveNode(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	if b, e := s.InstanceOperation(ctx, "o"); e != nil || string(b) != "confirmed" {
		t.Fatal("已结回执不应随节点丢失", e)
	}
	if err := s.WriteInstanceOperation(ctx, "z", "a", "i", "pending", nil, true); err == nil {
		t.Fatal("不能向已移除节点登记新操作")
	}
}
func TestInstanceQueuedDispatchRequiresSameSession(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := t.Context()
	u, err := s.CreateUser("player", "correct horse battery staple", "user")
	if err != nil {
		t.Fatal(err)
	}
	_, token, err := s.Login("player", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	id, err := s.InstanceSessionID(ctx, token, u.ID)
	if err != nil || id == token {
		t.Fatalf("未取得非凭据会话引用: %v", err)
	}
	if err := s.CheckInstanceSession(ctx, id, u.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.CheckInstanceSession(ctx, id, u.ID+1); !errors.Is(err, ErrSessionNotFound) {
		t.Fatal("不可借用其他会话", err)
	}
	if err := s.RevokeSession(token); err != nil {
		t.Fatal(err)
	}
	if err := s.CheckInstanceSession(ctx, id, u.ID); !errors.Is(err, ErrSessionNotFound) {
		t.Fatal("注销后不应再派发", err)
	}
}
