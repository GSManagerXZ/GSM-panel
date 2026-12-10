package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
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
func TestRemoveNodeClearsLocalManagementOnExistingDatabase(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	const nodeID = "node-a"
	node := Node{ID: nodeID, Name: "节点", Token: "old-token"}
	if err := s.AddNode(ctx, node, time.Now()); err != nil {
		_ = s.Close()
		t.Fatal(err)
	}
	_, err = s.db.ExecContext(ctx, `CREATE TRIGGER panel_node_pending_instance BEFORE DELETE ON panel_nodes
 WHEN EXISTS(SELECT 1 FROM panel_instance_operations WHERE node_id=OLD.id AND status NOT IN ('completed','failed'))
 BEGIN SELECT RAISE(ABORT,'节点仍有未核实的实例操作'); END;`)
	if closeErr := s.Close(); err != nil || closeErr != nil {
		t.Fatal(err, closeErr)
	}
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var oldTrigger int
	if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name='panel_node_pending_instance'`).Scan(&oldTrigger); err != nil || oldTrigger != 0 {
		t.Fatal("旧库仍保留拦截触发器", oldTrigger, err)
	}
	if err := s.SaveInstance(ctx, "local", nodeID, "process.native", "remote", []byte(`{"MemberIDs":[42]}`)); err != nil {
		t.Fatal(err)
	}
	if err := s.SetInstanceBase(ctx, nodeID, "/srv/game"); err != nil {
		t.Fatal(err)
	}
	const receipt = `{"status":"needsReview","steps":[{"taskId":"remote-task"}]}`
	if err := s.WriteInstanceOperation(ctx, "original", nodeID, "local", "needsReview", []byte(receipt), true); err != nil {
		t.Fatal(err)
	}
	if err := s.RemoveNode(ctx, nodeID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Node(ctx, nodeID); !errors.Is(err, ErrNodeNotFound) {
		t.Fatal("接入凭据仍存在", err)
	}
	if _, err := s.Instance(ctx, "local"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("实例管理关联仍存在", err)
	}
	if got, err := s.InstanceBase(ctx, nodeID); err != nil || got != "" {
		t.Fatal("节点目录起点仍存在", got, err)
	}
	node.Token = "new-token"
	if err := s.AddNode(ctx, node, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got, err := s.InstanceOperations(ctx, "", true); err != nil || len(got) != 0 {
		t.Fatal("重新登记后旧操作不应恢复调度", got, err)
	}
	if got, err := s.InstanceOperation(ctx, "original"); err != nil || !strings.Contains(string(got), `"status":"failed"`) || !strings.Contains(string(got), "未核实远端结果") || !strings.Contains(string(got), "remote-task") {
		t.Fatal("本地跟踪状态和原任务编号不正确", string(got), err)
	}
	if err := s.WriteInstanceOperation(ctx, "original", nodeID, "local", "running", []byte(receipt), false); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("已收到旧回执不应恢复原操作", err)
	}
	data := []byte(`{"MemberIDs":[42]}`)
	if err := s.UpdateInstance(ctx, "local", nodeID, "process.native", "remote", data); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("并发刷新不应恢复原实例管理关联", err)
	}
	if err := s.PublishInstance(ctx, "original", "local", nodeID, "process.native", "remote", data); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("已收到旧保存回执不应恢复原实例管理关联", err)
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
	key, err := s.CreateAPIKey(u.ID, token, "mcp")
	if err != nil {
		t.Fatal(err)
	}
	keyID, err := s.InstanceAPIKeyID(ctx, key.Key, u.ID)
	if err != nil || keyID != "key:"+key.ID {
		t.Fatalf("未取得非凭据密钥引用：%v", err)
	}
	if err := s.RevokeSession(token); err != nil {
		t.Fatal(err)
	}
	if err := s.CheckInstanceSession(ctx, id, u.ID); !errors.Is(err, ErrSessionNotFound) {
		t.Fatal("注销后不应再派发", err)
	}
	if until, err := s.InstanceSessionUntil(ctx, keyID, u.ID); err != nil || !until.IsZero() {
		t.Fatalf("API Key 不应受浏览器登出影响：%v %v", until, err)
	}
	if err := s.CheckInstanceSession(ctx, keyID, u.ID+1); !errors.Is(err, ErrSessionNotFound) {
		t.Fatal("不可借用其他账号的 API Key", err)
	}
	if _, err := s.RevokeAPIKey(u.ID, key.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.CheckInstanceSession(ctx, keyID, u.ID); !errors.Is(err, ErrSessionNotFound) {
		t.Fatal("撤销 API Key 后不应再派发", err)
	}
}
