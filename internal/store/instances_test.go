package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/ports"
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
	_, err = s.sql.Exec(ctx, "TestFixture", `CREATE TRIGGER panel_node_pending_instance BEFORE DELETE ON panel_nodes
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

func TestRememberMinecraftModVersionKeepsOtherInstanceFields(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := t.Context()
	if err := s.AddNode(ctx, Node{ID: "a", Name: "a"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	for id, data := range map[string]string{
		"i": `{"ID":"i","Version":3,"Name":"手工实例","GamePresetID":"builtin:paper"}`,
		"j": `{"ID":"j","Version":1,"Name":"另一实例","MinecraftModVersion":"1.20.1"}`,
	} {
		if err := s.SaveInstance(ctx, id, "a", "process.native", "remote-"+id, []byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.RememberMinecraftModVersion(ctx, "i", "1.21.4"); err != nil {
		t.Fatal(err)
	}
	if err := s.RememberMinecraftModVersion(ctx, "missing", "1.21.4"); err != nil {
		t.Fatal("不存在的实例不报错", err)
	}
	type record struct {
		ID, Name, GamePresetID, MinecraftModVersion string
		Version                                     int
	}
	read := func(id string) record {
		t.Helper()
		data, err := s.Instance(ctx, id)
		var r record
		if err != nil || json.Unmarshal(data, &r) != nil {
			t.Fatal(id, err)
		}
		if r.ID != id {
			t.Fatalf("实例编号被改写：%+v", r)
		}
		return r
	}
	if r := read("i"); r.Name != "手工实例" || r.GamePresetID != "builtin:paper" || r.Version != 3 || r.MinecraftModVersion != "1.21.4" {
		t.Fatalf("记住版本不应改写其他字段或策略版本：%+v", r)
	}
	if r := read("j"); r.Name != "另一实例" || r.GamePresetID != "" || r.Version != 1 || r.MinecraftModVersion != "1.20.1" {
		t.Fatalf("相邻实例被改写：%+v", r)
	}
	// 既有整条记录写入（先读后写）继续保留已记住的版本。
	var updated map[string]any
	data, err := s.Instance(ctx, "i")
	if err != nil || json.Unmarshal(data, &updated) != nil {
		t.Fatal(err)
	}
	updated["Version"] = 4
	encoded, _ := json.Marshal(updated)
	if err := s.UpdateInstance(ctx, "i", "a", "process.native", "remote-i", encoded); err != nil {
		t.Fatal(err)
	}
	if r := read("i"); r.Version != 4 || r.MinecraftModVersion != "1.21.4" {
		t.Fatalf("整条记录写入后应保留记住的版本：%+v", r)
	}
}

func TestUpdateInstanceKeepsRememberedMinecraftModVersionFromStaleRecords(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := t.Context()
	if err := s.AddNode(ctx, Node{ID: "a", Name: "a"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	for id, data := range map[string]string{
		"i":   `{"ID":"i","Version":1,"GamePresetID":"builtin:paper"}`,
		"j":   `{"ID":"j","Version":1}`,
		"raw": `not json`,
	} {
		if err := s.SaveInstance(ctx, id, "a", "process.native", "remote-"+id, []byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.RememberMinecraftModVersion(ctx, "i", "1.21.4"); err != nil {
		t.Fatal(err)
	}
	type record struct {
		ID, Name, GamePresetID, MinecraftModVersion string
		Version                                     int
	}
	read := func(id string) record {
		t.Helper()
		data, err := s.Instance(ctx, id)
		var r record
		if err != nil || json.Unmarshal(data, &r) != nil {
			t.Fatalf("%s：%v %s", id, err, data)
		}
		return r
	}
	// 读取节点快照的旧记录没有该字段：整行回写保留数据库里已记住的版本，其余字段按新记录更新。
	if err := s.UpdateInstance(ctx, "i", "a", "process.native", "remote-i", []byte(`{"ID":"i","Version":2,"Name":"改名","GamePresetID":"builtin:paper"}`)); err != nil {
		t.Fatal(err)
	}
	if r := read("i"); r.Name != "改名" || r.Version != 2 || r.MinecraftModVersion != "1.21.4" {
		t.Fatalf("旧记录回写不得丢失已记住的版本：%+v", r)
	}
	// 旧记录带着过期的非空旧版本时，同样不能覆盖或回退库内新记住的版本；其余字段照常更新。
	if err := s.UpdateInstance(ctx, "i", "a", "process.native", "remote-i", []byte(`{"ID":"i","Version":3,"minecraftModVersion":"1.20.1","Name":"再次回写"}`)); err != nil {
		t.Fatal(err)
	}
	if r := read("i"); r.Name != "再次回写" || r.Version != 3 || r.MinecraftModVersion != "1.21.4" {
		t.Fatalf("带着过期旧版本的整行回写不得回退已记住的版本：%+v", r)
	}
	// 该字段只由 RememberMinecraftModVersion 更新。
	if err := s.RememberMinecraftModVersion(ctx, "i", "1.20.1"); err != nil {
		t.Fatal(err)
	}
	if r := read("i"); r.MinecraftModVersion != "1.20.1" || r.Version != 3 {
		t.Fatalf("仅 RememberMinecraftModVersion 更新记住的版本：%+v", r)
	}
	// 库内没有记忆的实例：不会被凭空写入该键，新记录自带的版本原样保存。
	if err := s.UpdateInstance(ctx, "j", "a", "process.native", "remote-j", []byte(`{"ID":"j","Version":2}`)); err != nil {
		t.Fatal(err)
	}
	if data, err := s.Instance(ctx, "j"); err != nil || string(data) != `{"ID":"j","Version":2}` {
		t.Fatalf("没有记忆的实例不应被改写：%s %v", data, err)
	}
	if err := s.UpdateInstance(ctx, "j", "a", "process.native", "remote-j", []byte(`{"ID":"j","Version":3,"minecraftModVersion":"1.21.1"}`)); err != nil {
		t.Fatal(err)
	}
	if data, err := s.Instance(ctx, "j"); err != nil || string(data) != `{"ID":"j","Version":3,"minecraftModVersion":"1.21.1"}` {
		t.Fatalf("库内没有记忆时新记录自带的版本须原样保存：%s %v", data, err)
	}
	// 非 JSON 记录保持原样写入。
	if err := s.UpdateInstance(ctx, "raw", "a", "process.native", "remote-raw", []byte("still not json")); err != nil {
		t.Fatal(err)
	}
	if data, err := s.Instance(ctx, "raw"); err != nil || string(data) != "still not json" {
		t.Fatalf("非 JSON 记录保持原有写入行为：%s %v", data, err)
	}
	if err := s.UpdateInstance(ctx, "i", "a", "process.native", "other-remote", []byte(`{"ID":"i"}`)); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("身份不符仍须报告不存在：%v", err)
	}
}

func TestUpdateInstanceWaitsForConcurrentMinecraftModVersionWrite(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	a, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if err := a.AddNode(ctx, Node{ID: "node"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	// 详情连接早先读到的记录带着当时记住的版本 1.20.1。
	if err := a.SaveInstance(ctx, "instance", "node", "process.native", "uuid", []byte(`{"ID":"instance","Version":1,"minecraftModVersion":"1.20.1"}`)); err != nil {
		t.Fatal(err)
	}
	// 连接 a 模拟安装流程：先取得写锁并把记住的版本更新为 1.21.4，尚未提交。
	tx, err := testWritePool(t, a).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `UPDATE panel_instances SET data=CAST(json_set(CAST(data AS TEXT),'$.minecraftModVersion','1.21.4') AS BLOB) WHERE id=?`, "instance"); err != nil {
		t.Fatal(err)
	}
	started, done := make(chan struct{}), make(chan error, 1)
	go func() {
		close(started)
		// 连接 b 模拟详情整行回写：带着过期的 1.20.1。
		done <- b.UpdateInstance(ctx, "instance", "node", "process.native", "uuid", []byte(`{"ID":"instance","Version":2,"Name":"详情回写","minecraftModVersion":"1.20.1"}`))
	}()
	<-started
	select {
	case err := <-done:
		close(done)
		t.Fatalf("另一写连接不应先于占用事务结束：%v", err)
	case <-time.After(50 * time.Millisecond):
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal("占用释放后整行回写须完成", err)
	}
	data, err := a.Instance(ctx, "instance")
	var record struct {
		Name, MinecraftModVersion string
		Version                   int
	}
	if err != nil || json.Unmarshal(data, &record) != nil || record.MinecraftModVersion != "1.21.4" || record.Name != "详情回写" || record.Version != 2 {
		t.Fatalf("后到且带着过期旧版本的整行回写不得回退另一连接已提交的版本记忆：%s %v", data, err)
	}
}

// 克隆发布在崩溃恢复时重入：同编号同身份的实例行已发布就绝不覆写，
// 管理员并发保存的成员、到期与端口归属必须原样保留；未发布过的编号照常首次落库。
func TestClonePublishKeepsAlreadyPublishedInstanceRow(t *testing.T) {
	a, _ := portTestStores(t)
	ctx := t.Context()
	target := PortTarget{Node: "port-test", ID: "clone-new", Name: "克隆实例", Provider: "process.native"}
	pool := ports.Pool{TCP: []ports.Range{{Start: 80, End: 81}}}
	if _, _, _, err := a.SetPortPool(ctx, target.Node, pool); err != nil {
		t.Fatal(err)
	}
	one := []ports.Assignment{{Port: 80, Protocols: []string{"tcp"}}}
	if err := a.ReserveCatalogOperationOnBehalfOf(ctx, target, "source-inst", "clone-op", "", func(PortSnapshot) ([]byte, []ports.Assignment, error) {
		return []byte("{}"), one, nil
	}); err != nil {
		t.Fatal(err)
	}
	target.Remote = "clone-remote"
	v1 := []byte(`{"Version":1,"Name":"克隆实例"}`)
	if err := a.PublishCloneCatalogPorts(ctx, "clone-op", "source-inst", target, v1, one, map[int]ports.Mask{80: ports.TCP}, nil); err != nil {
		t.Fatal(err)
	}
	// 管理员并发保存：添加成员并设置到期，版本推进到 2。
	v2 := []byte(`{"Version":2,"Name":"克隆实例","MemberIDs":[7,9],"ExpiresAt":"2027-01-01T00:00:00Z"}`)
	if err := a.UpdateInstance(ctx, target.ID, target.Node, target.Provider, target.Remote, v2); err != nil {
		t.Fatal(err)
	}
	// 带端口的重入发布：版本 1 快照不得覆写已发布记录与端口归属。
	if err := a.PublishCloneCatalogPorts(ctx, "clone-op", "source-inst", target, v1, one, map[int]ports.Mask{80: ports.TCP}, nil); err != nil {
		t.Fatal(err)
	}
	if got, err := a.Instance(ctx, target.ID); err != nil || !reflect.DeepEqual(got, v2) {
		t.Fatal("补发布不得覆写已发布实例行", string(got), err)
	}
	snapshot, err := a.PortSnapshot(ctx, target.Node)
	if err != nil {
		t.Fatal(err)
	}
	if claims := snapshot.Claims[80]; len(claims) != 1 || claims[0].ID != target.ID || claims[0].Status != "assigned" {
		t.Fatal("补发布不得改写端口归属", claims)
	}
	if claims := snapshot.Claims[81]; len(claims) != 0 {
		t.Fatal("不得借补发布扩大端口占用", claims)
	}

	// 无端口路径：PublishInstanceOperation 同样保留已发布记录。
	if err := a.PublishInstanceOperation(ctx, "clone-op", "source-inst", "clone-new2", target.Node, "process.native", "remote-2", []byte(`{"Version":1}`), nil); err != nil {
		t.Fatal(err)
	}
	if err := a.UpdateInstance(ctx, "clone-new2", target.Node, "process.native", "remote-2", []byte(`{"Version":2,"MemberIDs":[3]}`)); err != nil {
		t.Fatal(err)
	}
	if err := a.PublishInstanceOperation(ctx, "clone-op", "source-inst", "clone-new2", target.Node, "process.native", "remote-2", []byte(`{"Version":1}`), nil); err != nil {
		t.Fatal(err)
	}
	if got, err := a.Instance(ctx, "clone-new2"); err != nil || !strings.Contains(string(got), `"MemberIDs":[3]`) {
		t.Fatal("无端口补发布不得覆写已发布记录", string(got), err)
	}
	// 首次发布不受影响：未发布过的编号照常落库。
	if err := a.PublishInstanceOperation(ctx, "clone-op", "source-inst", "clone-new3", target.Node, "process.native", "remote-3", []byte(`{"Version":1}`), nil); err != nil {
		t.Fatal(err)
	}
	if got, err := a.Instance(ctx, "clone-new3"); err != nil || !strings.Contains(string(got), `"Version":1`) {
		t.Fatal("首次发布必须正常落库", string(got), err)
	}
}

// 克隆发布的「已发布查验」与「首次插入」必须在同一 BEGIN IMMEDIATE 事务内：
// 另一连接先开启未提交的写锁事务发布同编号同身份的实例行并把成员、到期并发推进到 v2，
// 迟到且带着 v1 快照的补发布必须真正阻塞等待写锁（占用期间不得提前返回），
// 待其提交后不得覆写已发布记录，操作步骤确认照常推进，未发布过的编号首次插入不受影响。
func TestPublishInstanceOperationAtomicCheckAndInsert(t *testing.T) {
	a, b := portTestStores(t)
	ctx := t.Context()
	if err := b.WriteInstanceOperation(ctx, "clone-op", "port-test", "source-inst", "running", []byte("{}"), true); err != nil {
		t.Fatal(err)
	}
	// 连接 b 先开启未提交的 BEGIN IMMEDIATE 事务：发布同编号实例行，
	// 并在同一事务里把成员与到期并发推进到 v2（模拟发布与并发保存的真实写锁窗口）。
	v1 := []byte(`{"Version":1,"Name":"克隆实例"}`)
	v2 := []byte(`{"Version":2,"Name":"克隆实例","MemberIDs":[7,9],"ExpiresAt":"2027-01-01T00:00:00Z"}`)
	tx, err := testWritePool(t, b).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO panel_instances(id,node_id,provider,remote_id,data) VALUES('clone-x','port-test','process.native','remote-x',?)`, v1); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE panel_instances SET data=? WHERE id='clone-x'`, v2); err != nil {
		t.Fatal(err)
	}
	// 连接 a 带着过期的 v1 快照补发布：写锁被 b 占用时必须阻塞等待，不得提前返回。
	done := make(chan error, 1)
	go func() {
		done <- a.PublishInstanceOperation(ctx, "clone-op", "source-inst", "clone-x", "port-test", "process.native", "remote-x", []byte(`{"Version":1}`), nil)
	}()
	select {
	case err := <-done:
		t.Fatal("另一连接的写锁事务尚未提交，补发布却提前返回：未真正进入写锁窗口", err)
	case <-time.After(40 * time.Millisecond):
	}
	// b 提交后 a 才拿到写锁：已发布就跳过实例行，绝不把 v2 覆写回 v1。
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal("写锁占用释放后补发布须成功返回", err)
	}
	if got, err := a.Instance(ctx, "clone-x"); err != nil || !reflect.DeepEqual(got, v2) {
		t.Fatal("迟到补发布不得覆写另一连接并发保存的成员与到期", string(got), err)
	}
	// 跳过覆写后调用方仍要补写操作步骤确认：操作完成更新照常成功。
	if err := a.WriteInstanceOperation(ctx, "clone-op", "port-test", "source-inst", "completed", []byte(`{"Done":true}`), false); err != nil {
		t.Fatal(err)
	}
	if got, err := a.InstanceOperation(ctx, "clone-op"); err != nil || !strings.Contains(string(got), `"Done":true`) {
		t.Fatal("补发布被跳过后操作完成更新仍须成功", string(got), err)
	}
	// 首次插入不受影响：未发布过的编号在另一活跃克隆操作下照常落库。
	if err := a.WriteInstanceOperation(ctx, "clone-op2", "port-test", "source-inst", "running", []byte("{}"), true); err != nil {
		t.Fatal(err)
	}
	if err := a.PublishInstanceOperation(ctx, "clone-op2", "source-inst", "clone-y", "port-test", "process.native", "remote-y", []byte(`{"Version":1}`), nil); err != nil {
		t.Fatal(err)
	}
	if got, err := a.Instance(ctx, "clone-y"); err != nil || !strings.Contains(string(got), `"Version":1`) {
		t.Fatal("首次发布必须正常落库", string(got), err)
	}
}
