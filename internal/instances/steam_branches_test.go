package instances

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/steampics"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

// branchWire 按任务编号返回结果；taskErr 模拟任务读取失败，read/task 可改写单次读取，cancel 可改写取消回执。
type branchWire struct {
	*steamWire
	mu           sync.Mutex
	byTask       map[string]instancewire.TaskResult
	submitCtx    func(ctx context.Context, action, requestID string, in map[string]any) (string, error)
	submitAction func(ctx context.Context, node, plugin, action, requestID string, in map[string]any) (string, error)
	taskErr      func(call int) error
	read         func(id string, call int) (instancewire.TaskResult, error)
	task         func(ctx context.Context, node, plugin, action, requestID, id string, call int) (instancewire.TaskResult, error)
	cancel       func(ctx context.Context, node, plugin, action, requestID, id string) (instancewire.TaskResult, error)
	calls        atomic.Int32
}

func (b *branchWire) SubmitSteam(ctx context.Context, node, action, requestID string, in map[string]any) (string, error) {
	b.mu.Lock()
	fn := b.submitCtx
	b.mu.Unlock()
	if fn != nil {
		return fn(ctx, action, requestID, in)
	}
	return b.steamWire.SubmitSteam(ctx, node, action, requestID, in)
}

func (b *branchWire) Submit(ctx context.Context, node, plugin, action, requestID string, in map[string]any) (string, error) {
	b.mu.Lock()
	fn := b.submitAction
	b.mu.Unlock()
	if fn != nil {
		return fn(ctx, node, plugin, action, requestID, in)
	}
	return "", status.Errorf(codes.Unimplemented, "unexpected Submit %s/%s", plugin, action)
}

func (b *branchWire) Task(ctx context.Context, node, plugin, action, requestID, id string) (instancewire.TaskResult, error) {
	call := int(b.calls.Add(1))
	b.mu.Lock()
	taskErr, taskFn, read := b.taskErr, b.task, b.read
	b.mu.Unlock()
	if taskErr != nil {
		if err := taskErr(call); err != nil {
			return instancewire.TaskResult{}, err
		}
	}
	if taskFn != nil {
		return taskFn(ctx, node, plugin, action, requestID, id, call)
	}
	if read != nil {
		return read(id, call)
	}
	b.mu.Lock()
	res, ok := b.byTask[id]
	b.mu.Unlock()
	if !ok {
		return instancewire.TaskResult{}, status.Error(codes.NotFound, "task not found")
	}
	return res, nil
}

func (b *branchWire) CancelTask(ctx context.Context, node, plugin, action, requestID, id string) (instancewire.TaskResult, error) {
	b.mu.Lock()
	cancel := b.cancel
	b.mu.Unlock()
	if cancel != nil {
		return cancel(ctx, node, plugin, action, requestID, id)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	cur := b.byTask[id]
	if cur.State == "succeeded" || cur.State == "failed" {
		return cur, nil
	}
	cancelled := instancewire.TaskResult{TaskID: id, State: "failed", Cancelled: true}
	b.byTask[id] = cancelled
	return cancelled, nil
}

func (w *branchWire) serve(appID string) string {
	id := operationID()
	w.mu.Lock()
	w.byTask[id] = steamBranchTask(appID)
	w.mu.Unlock()
	return id
}

func steamBranchCaps(t *testing.T, os string, withReconcile bool) instancewire.Caps {
	t.Helper()
	client := &agentclient.Client{
		Node:    steamBranchWireNodeStub{omitReconcile: !withReconcile},
		Plugins: steamBranchWireInventoryStub{os: os},
	}
	caps, err := instancewire.New(func(_ context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{ID: id}, client)
	}).Capabilities(t.Context(), "fixture")
	if err != nil {
		t.Fatal(err)
	}
	caps.SteamProblem = ""
	caps.SteamCreate = true
	caps.SteamBranch = true
	caps.SteamBranchesQuery = true
	caps.Images = []string{strings.TrimPrefix(steamImage, "docker.io/")}
	caps.Modes = []string{"docker"}
	caps.ByMode = map[string]instancewire.ModeCaps{"docker": {WorkingDir: true, UDP: true}}
	return caps
}

// steamBranchFixture 返回支持分支查询的 Linux 节点，以及只推进缓存时钟的 advance。
func steamBranchFixture(t *testing.T) (*Service, *branchWire, Actor, string, func(time.Duration)) {
	t.Helper()
	s, base, a, req := steamFixture(t)
	w := &branchWire{steamWire: base, byTask: map[string]instancewire.TaskResult{}}
	s.wire = w
	s.steamBranchPoll = 5 * time.Millisecond
	s.steamBranchTimeout = 2 * time.Second
	t.Cleanup(func() { s.steamBranchCleanupWG.Wait() })

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	s.now = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	w.c = steamBranchCaps(t, "linux", true)
	w.call = steamBranchEnvironment(&w.c.OS)
	w.submit = func(action, _ string, in map[string]any) (string, error) {
		if action != "branches.submit" {
			t.Fatalf("期望 branches.submit，实际 %s", action)
		}
		if _, ok := in["environment"].(map[string]any); !ok {
			t.Fatalf("缺少 environment 载荷：%v", in)
		}
		if _, ok := in["appId"].(string); !ok {
			t.Fatalf("缺少 appId 载荷：%v", in)
		}
		return w.serve(in["appId"].(string)), nil
	}
	return s, w, a, req.NodeID, advance
}

func steamBranchTestKey(t *testing.T, s *Service, nodeID, appID string) string {
	t.Helper()
	node, err := s.db.Node(t.Context(), nodeID)
	if err != nil {
		t.Fatal(err)
	}
	return steamBranchKey(node, appID)
}

func steamBranchTestAccess(ctx context.Context, s *Service, id string, run func(store.Node, *agentclient.Client) error, client *agentclient.Client) error {
	node, err := s.db.Node(ctx, id)
	if err != nil {
		return err
	}
	return run(node, client)
}

func steamBranchEnvironment(os *string) func(string, string, map[string]any) (map[string]any, error) {
	return func(action, _ string, in map[string]any) (map[string]any, error) {
		if action != "environment.get" {
			return nil, errors.New("意外的同步调用：" + action)
		}
		if *os == "windows" {
			if _, ok := in["steamcmdDirectory"]; !ok {
				return nil, errors.New("Windows environment 缺少 steamcmdDirectory")
			}
			return map[string]any{"ready": true, "platform": "windows"}, nil
		}
		return map[string]any{"ready": true, "platform": "linux", "imageId": "sha256:local", "rootLayout": true, "betaBranch": true, "inspectAppInfo": true}, nil
	}
}

func steamBranchTask(appID string) instancewire.TaskResult {
	return instancewire.TaskResult{
		TaskID: operationID(),
		State:  "succeeded",
		Result: map[string]any{
			"appId":         appID,
			"available":     true,
			"publicBuildId": "15000001",
			"branches": []any{
				map[string]any{"name": "public", "buildId": "15000001", "description": "", "timeUpdated": float64(1734000000), "licenseRequired": false},
				map[string]any{"name": "staging", "buildId": "15000099", "description": "Next release staging", "timeUpdated": "1734003600", "licenseRequired": true},
				map[string]any{"buildId": "no-name"},
				"not-an-object",
			},
		},
	}
}

func TestSteamBranchesValidationAndPermissions(t *testing.T) {
	s, _, a, nodeID, _ := steamBranchFixture(t)
	ctx := t.Context()

	nonAdmin := a
	nonAdmin.User.Role = "user"
	if _, err := s.SteamBranches(ctx, nonAdmin, nodeID, "258550", "", false); !errors.Is(err, ErrForbidden) {
		t.Fatalf("普通用户必须拒绝：%v", err)
	}
	if _, err := s.SteamBranches(ctx, a, " ", "258550", "", false); !errors.Is(err, ErrInvalid) {
		t.Fatalf("空节点编号必须拒绝：%v", err)
	}
	if _, err := s.SteamBranches(ctx, a, "missing-node", "258550", "", false); !errors.Is(err, store.ErrNodeNotFound) {
		t.Fatalf("未登记节点必须返回不存在：%v", err)
	}
	if _, err := s.SteamBranches(ctx, a, nodeID, "", "", false); !errors.Is(err, ErrInvalid) {
		t.Fatalf("appId 和 marketGameId 均为空必须拒绝：%v", err)
	}
	for _, badApp := range []string{"0", "-1", "0123", "abc", "258550a", " 258550", "99999999999"} {
		if _, err := s.SteamBranches(ctx, a, nodeID, badApp, "", false); !errors.Is(err, ErrInvalid) {
			t.Fatalf("无效 AppID %q 必须拒绝：%v", badApp, err)
		}
	}
	if _, err := s.SteamBranches(ctx, a, nodeID, "", "steam:NotExists", false); !errors.Is(err, ErrInvalid) {
		t.Fatalf("未知市场游戏编号必须拒绝：%v", err)
	}
	if _, err := s.SteamBranches(ctx, a, nodeID, "105600", "steam:Rust", false); !errors.Is(err, ErrInvalid) {
		t.Fatalf("市场游戏与 AppID 不一致必须拒绝：%v", err)
	}
}

func TestSteamBranchesQueryCacheAndRefresh(t *testing.T) {
	s, w, a, nodeID, advance := steamBranchFixture(t)
	ctx := t.Context()

	// 首次读取任务仍在运行，随后一次瞬时读取失败；都不应判定查询失败。
	w.taskErr = func(call int) error {
		if call == 2 {
			return errors.New("transient rpc reset")
		}
		return nil
	}
	w.read = func(id string, call int) (instancewire.TaskResult, error) {
		if call == 1 {
			return instancewire.TaskResult{TaskID: id, State: "running"}, nil
		}
		w.mu.Lock()
		res, ok := w.byTask[id]
		w.mu.Unlock()
		if !ok {
			return instancewire.TaskResult{}, status.Error(codes.NotFound, "task not found")
		}
		return res, nil
	}

	got, err := s.SteamBranches(ctx, a, nodeID, "", "steam:Rust", false)
	if err != nil {
		t.Fatal(err)
	}
	if got.NodeID != nodeID || got.AppID != "258550" || !got.Supported || !got.Available || got.Cached || got.Fallback != "" || got.Reason != "" || got.PublicBuildID != "15000001" || len(got.Branches) != 2 {
		t.Fatalf("首次查询结果异常：%+v", got)
	}
	if got.Branches[0].Name != "public" || got.Branches[0].TimeUpdated == nil || *got.Branches[0].TimeUpdated != 1734000000 {
		t.Fatalf("public 分支解析异常：%+v", got.Branches[0])
	}
	if staging := got.Branches[1]; staging.Name != "staging" || staging.BuildID != "15000099" || staging.Description != "Next release staging" || !staging.LicenseRequired || staging.TimeUpdated == nil || *staging.TimeUpdated != 1734003600 {
		t.Fatalf("staging 分支解析异常：%+v", staging)
	}
	if w.submits != 1 || w.calls.Load() != 3 {
		t.Fatalf("应只派发 1 次任务并轮询到终态：submits=%d reads=%d", w.submits, w.calls.Load())
	}
	if audits, err := s.history.List(ctx, 0, 0, 10); err != nil || len(audits) != 0 {
		t.Fatalf("只读分支查询不得产生审计记录：%v %v", audits, err)
	}

	// 10 分钟内命中缓存，不派发新任务；返回的是副本，调用方改动不会污染缓存。
	advance(9 * time.Minute)
	submits := w.submits
	cached, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false)
	if err != nil || !cached.Cached || w.submits != submits || !reflect.DeepEqual(cached.Branches, got.Branches) {
		t.Fatalf("缓存命中异常：%+v err=%v submits=%d", cached, err, w.submits)
	}
	cached.Branches[0].Name = "mutated"
	again, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false)
	if err != nil || again.Branches[0].Name != "public" {
		t.Fatalf("缓存结果必须是副本：%+v err=%v", again, err)
	}

	// refresh=true 绕过缓存强制重新查询。
	refreshed, err := s.SteamBranches(ctx, a, nodeID, "258550", "steam:Rust", true)
	if err != nil || refreshed.Cached || w.submits != submits+1 || len(refreshed.Branches) != 2 {
		t.Fatalf("强制刷新异常：%+v err=%v submits=%d", refreshed, err, w.submits)
	}

	// 节点临时不可用时，刷新报错但不得覆盖已有的有效缓存。
	w.failCaps = nodes.ErrOffline
	if _, err := s.SteamBranches(ctx, a, nodeID, "258550", "", true); !errors.Is(err, nodes.ErrOffline) {
		t.Fatalf("节点离线刷新应返回错误：%v", err)
	}
	stillCached, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false)
	if err != nil || !stillCached.Cached || len(stillCached.Branches) != 2 {
		t.Fatalf("临时错误不应覆盖已有有效缓存：%+v err=%v", stillCached, err)
	}

	// 缓存过期后遇到临时错误：错误短缓存 30 秒，期间不重复打节点。
	advance(11 * time.Minute)
	s.steamBranchRemoteWindow = 25 * time.Millisecond
	w.failCaps = nil
	w.submit = func(string, string, map[string]any) (string, error) { return "", nodes.ErrOffline }
	submits = w.submits
	if _, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false); !errors.Is(err, nodes.ErrOffline) || w.submits != submits+1 {
		t.Fatalf("缓存失效后临时错误应上报：err=%v submits=%d", err, w.submits)
	}
	advance(15 * time.Second)
	if _, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false); !errors.Is(err, nodes.ErrOffline) || w.submits != submits+1 {
		t.Fatalf("30 秒内应命中错误短缓存：err=%v submits=%d", err, w.submits)
	}
	// refresh=true 允许立即手动重试。
	w.submit = func(_ string, _ string, in map[string]any) (string, error) { return w.serve(in["appId"].(string)), nil }
	recovered, err := s.SteamBranches(ctx, a, nodeID, "258550", "", true)
	if err != nil || !recovered.Available || recovered.Cached || w.submits != submits+2 {
		t.Fatalf("手动刷新应绕过错误短缓存：%v %+v submits=%d", err, recovered, w.submits)
	}
}

func TestSteamBranchesDegradedNodesAndAnonymousDenied(t *testing.T) {
	s, w, a, nodeID, advance := steamBranchFixture(t)
	ctx := t.Context()

	// 旧节点没有分支查询动作：200 降级为手填，且不阻断 SteamCatalog。
	w.c.SteamBranchesQuery = false
	w.c.SteamBranch = false
	degraded, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false)
	if err != nil {
		t.Fatalf("旧节点不得返回错误：%v", err)
	}
	if degraded.NodeID != nodeID || degraded.AppID != "258550" || degraded.Supported || degraded.Available || degraded.Fallback != "manual" || degraded.Reason != "unsupportedNode" || degraded.Branches == nil || len(degraded.Branches) != 0 || degraded.Cached {
		t.Fatalf("旧节点降级字段不符：%+v", degraded)
	}
	if w.submits != 0 {
		t.Fatalf("降级不得派发任务：%d", w.submits)
	}
	catalog, err := s.SteamCatalog(ctx, a, nodeID, "")
	if err != nil || !catalog.Ready || catalog.SupportsBetaBranch || catalog.SupportsBranchLookup || len(catalog.Blockers) != 0 {
		t.Fatalf("旧节点 SteamCatalog 不得被阻断：%+v err=%v", catalog, err)
	}

	if !strings.Contains(catalog.BranchUnavailableReason, "steam.deployment 插件版本较低（需 >= 0.1.8）") {
		t.Fatalf("缺少 Steam 插件升级提示：%+v", catalog)
	}

	// Linux 旧 Docker Helper 没有 inspectAppInfo：200 降级 unsupportedDockerHelper。
	w.c.SteamBranchesQuery = true
	w.c.SteamBranch = true
	w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		if action != "environment.get" {
			return nil, errors.New("意外的同步调用：" + action)
		}
		return map[string]any{"ready": true, "platform": "linux", "imageId": "sha256:old"}, nil
	}
	helper, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false)
	if err != nil || helper.Supported || helper.Available || helper.Fallback != "manual" || helper.Reason != "unsupportedDockerHelper" || helper.Branches == nil || len(helper.Branches) != 0 {
		t.Fatalf("旧 Docker Helper 降级字段不符：%+v err=%v", helper, err)
	}
	catalog, err = s.SteamCatalog(ctx, a, nodeID, "")
	if err != nil || catalog.Ready || catalog.SupportsBetaBranch || catalog.SupportsBranchLookup || len(catalog.Blockers) != 1 || catalog.Blockers[0]["code"] != "steamRootLayout" {
		t.Fatalf("旧 Docker Helper 目录能力位不符：%+v err=%v", catalog, err)
	}

	if !strings.Contains(catalog.BranchUnavailableReason, "process.docker 插件版本较低（需 >= 0.2.13）") {
		t.Fatalf("缺少 Docker 插件升级提示：%+v", catalog)
	}

	// 升级后支持查询，但匿名登录读不到该应用的分支：available=false，并缓存 10 分钟。
	w.call = steamBranchEnvironment(&w.c.OS)
	w.submit = func(_ string, _ string, _ map[string]any) (string, error) {
		id := operationID()
		w.mu.Lock()
		w.byTask[id] = instancewire.TaskResult{TaskID: id, State: "succeeded", Result: map[string]any{"appId": "258550", "available": false, "reason": "anonymousAppInfoDenied"}}
		w.mu.Unlock()
		return id, nil
	}
	denied, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false)
	if err != nil {
		t.Fatal(err)
	}
	if !denied.Supported || denied.Available || denied.Fallback != "manual" || denied.Reason != "anonymousAppInfoDenied" || denied.Branches == nil || len(denied.Branches) != 0 || denied.Cached {
		t.Fatalf("匿名受限结果不符：%+v", denied)
	}
	advance(5 * time.Minute)
	cached, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false)
	if err != nil || !cached.Cached || cached.Reason != "anonymousAppInfoDenied" || w.submits != 1 {
		t.Fatalf("anonymousAppInfoDenied 应缓存 10 分钟：%+v err=%v submits=%d", cached, err, w.submits)
	}
	catalog, err = s.SteamCatalog(ctx, a, nodeID, "")
	if err != nil || !catalog.Ready || !catalog.SupportsBetaBranch || !catalog.SupportsBranchLookup || catalog.BranchUnavailableReason != "" {
		t.Fatalf("新 Linux 节点目录能力位不符：%+v err=%v", catalog, err)
	}

	// Windows 节点不依赖 inspectAppInfo/betaBranch，只看插件动作声明。
	w.c.OS = "windows"
	w.c.Modes = []string{"pty"}
	w.c.ByMode["pty"] = instancewire.ModeCaps{}
	node, err := s.db.Node(ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	node.SteamCMDDirectory = `C:\SteamCMD`
	if err := s.db.UpdateNode(ctx, node); err != nil {
		t.Fatal(err)
	}
	catalog, err = s.SteamCatalog(ctx, a, nodeID, "")
	if err != nil || !catalog.Ready || !catalog.SupportsBetaBranch || !catalog.SupportsBranchLookup {
		t.Fatalf("Windows 目录能力位异常：%+v err=%v", catalog, err)
	}
	w.submit = func(_ string, _ string, in map[string]any) (string, error) { return w.serve(in["appId"].(string)), nil }
	win, err := s.SteamBranches(ctx, a, nodeID, "730", "", true)
	if err != nil || !win.Supported || !win.Available || win.AppID != "730" || len(win.Branches) != 2 {
		t.Fatalf("Windows 分支查询异常：%+v err=%v", win, err)
	}
}

func TestSteamBranchesTaskFailures(t *testing.T) {
	s, w, a, nodeID, _ := steamBranchFixture(t)
	ctx := t.Context()

	// 节点任务失败：只返回映射后的中文原因，不回显原始输出。
	w.read = func(id string, _ int) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{TaskID: id, State: "failed", Message: "[STEAM_CONNECTION_FAILED] private-steamcmd-output"}, nil
	}
	_, err := s.SteamBranches(ctx, a, nodeID, "258550", "", true)
	if err == nil || !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "连接 Steam") || strings.Contains(err.Error(), "private-steamcmd-output") {
		t.Fatalf("任务失败映射不符：%v", err)
	}

	// 总预算耗尽：任务一直 running 时返回超时，而不是无限等待。
	w.read = func(id string, _ int) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{TaskID: id, State: "running"}, nil
	}
	s.steamBranchTimeout = 30 * time.Millisecond
	_, err = s.SteamBranches(ctx, a, nodeID, "258550", "", true)
	if err == nil || !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "超时") {
		t.Fatalf("总预算耗尽应返回超时：%v", err)
	}
	s.steamBranchCleanupWG.Wait()
	s.steamBranchTimeout = 2 * time.Second

	// 连续两次任务读取失败才返回错误。
	var calls atomic.Int32
	w.taskErr = func(int) error {
		if calls.Add(1) <= 2 {
			return errors.New("transient")
		}
		return nil
	}
	w.read = nil
	_, err = s.SteamBranches(ctx, a, nodeID, "730", "", true)
	if err == nil || !strings.Contains(err.Error(), "transient") || calls.Load() != 2 {
		t.Fatalf("连续读取失败应返回错误：err=%v calls=%d", err, calls.Load())
	}
	s.steamBranchCleanupWG.Wait()
	w.taskErr = nil
	if _, err := s.SteamBranches(ctx, a, nodeID, "730", "", true); err != nil {
		t.Fatalf("读取恢复后应能查询成功：%v", err)
	}

	// 回执 AppID 与请求不符时拒绝采信。
	w.read = func(id string, _ int) (instancewire.TaskResult, error) {
		result := steamBranchTask("999999")
		result.TaskID = id
		return result, nil
	}
	if _, err := s.SteamBranches(ctx, a, nodeID, "258550", "", true); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "AppID") {
		t.Fatalf("回执 AppID 不符必须拒绝：%v", err)
	}

	// 节点维护中或环境无法核实时返回错误（可重试），不写入降级缓存。
	w.read = nil
	w.c.OS = "linux"
	if err := s.db.SetNodeMaintenance(ctx, nodeID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SteamBranches(ctx, a, nodeID, "258550", "", true); !errors.Is(err, store.ErrNodeMaintenance) {
		t.Fatalf("维护中的节点必须返回维护错误：%v", err)
	}
	if err := s.db.SetNodeMaintenance(ctx, nodeID, false); err != nil {
		t.Fatal(err)
	}
}

func TestSteamBranchesDoesNotReuseOldRegistration(t *testing.T) {
	s, w, a, nodeID, _ := steamBranchFixture(t)
	ctx := t.Context()
	const appID = "258550"
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	w.read = func(_ string, call int) (instancewire.TaskResult, error) {
		if call == 2 {
			close(entered)
			<-release
		}
		return steamBranchTask(appID), nil
	}
	if _, err := s.SteamBranches(ctx, a, nodeID, appID, "", false); err != nil {
		t.Fatal(err)
	}
	if err := s.db.SetNodeMaintenance(ctx, nodeID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SteamBranches(ctx, a, nodeID, appID, "", false); !errors.Is(err, store.ErrNodeMaintenance) {
		t.Fatalf("维护期间不得返回缓存：%v", err)
	}
	if err := s.db.SetNodeMaintenance(ctx, nodeID, false); err != nil {
		t.Fatal(err)
	}
	old := make(chan error, 1)
	go func() {
		_, err := s.SteamBranches(ctx, a, nodeID, appID, "", true)
		old <- err
	}()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("旧登记未进入刷新任务")
	}
	node, err := s.db.Node(ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.db.RemoveNode(ctx, nodeID); err != nil {
		t.Fatal(err)
	}
	if err := s.db.AddNode(ctx, node, time.Now()); err != nil {
		t.Fatal(err)
	}
	// 旧登记的待核查任务不能转交给重新登记的同名节点。
	s.setSteamBranchPending(nodeID, steamBranchPendingReconcile{registration: node.Registration, taskID: operationID(), terminalUnknown: true})
	unblock()
	if err := <-old; !errors.Is(err, instancewire.ErrRegistrationChanged) {
		t.Fatalf("旧任务回执应拒绝发布：%v", err)
	}
	view, err := s.SteamBranches(ctx, a, nodeID, appID, "", false)
	if err != nil || !view.Available || view.Cached || w.calls.Load() != 3 {
		t.Fatalf("新登记须独立查询且不核对旧任务：%+v，查询数 %d，错误 %v", view, w.calls.Load(), err)
	}
}

func TestSteamBranchesSingleflightAndPerNodeLimit(t *testing.T) {
	s, w, a, nodeID, _ := steamBranchFixture(t)
	ctx := t.Context()

	// 相同 nodeID:appID 的并发请求（含一个 refresh）合并为一次节点任务。
	entered, release := make(chan struct{}), make(chan struct{})
	var submits atomic.Int32
	w.submit = func(_ string, _ string, in map[string]any) (string, error) {
		if submits.Add(1) == 1 {
			close(entered)
		}
		<-release
		return w.serve(in["appId"].(string)), nil
	}
	const callers = 6
	results := make([]SteamBranchesView, callers)
	errs := make([]error, callers)
	var wg sync.WaitGroup
	for i := range callers {
		wg.Go(func() {
			results[i], errs[i] = s.SteamBranches(ctx, a, nodeID, "258550", "", i == 0)
		})
	}
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("singleflight 未派发任务")
	}
	// 等待全部调用方都挂接到同一在途查询，避免 -race 调度慢导致先完成后到。
	flightKey := steamBranchTestKey(t, s, nodeID, "258550")
	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		s.steamBranchMu.Lock()
		f := s.steamBranchFlights[flightKey]
		joined := f != nil && f.waiters == callers
		s.steamBranchMu.Unlock()
		if joined {
			break
		}
		time.Sleep(time.Millisecond)
	}
	close(release)
	wg.Wait()
	if submits.Load() != 1 {
		t.Fatalf("同键并发应合并为 1 次提交，实际 %d", submits.Load())
	}
	for i := range callers {
		if errs[i] != nil || !results[i].Available || len(results[i].Branches) != 2 {
			t.Fatalf("singleflight 调用方 %d 异常：%+v err=%v", i, results[i], errs[i])
		}
	}

	// 同节点不同 AppID：同时最多一个 SteamCMD 查询，其余排队。
	var inFlight, peak atomic.Int32
	firstStarted, firstRelease := make(chan struct{}), make(chan struct{})
	var once sync.Once
	w.submit = func(_ string, _ string, in map[string]any) (string, error) {
		current := inFlight.Add(1)
		for {
			previous := peak.Load()
			if current <= previous || peak.CompareAndSwap(previous, current) {
				break
			}
		}
		id := w.serve(in["appId"].(string))
		if in["appId"] == "105600" {
			once.Do(func() { close(firstStarted) })
			<-firstRelease
		}
		inFlight.Add(-1)
		return id, nil
	}
	first := make(chan error, 1)
	go func() {
		_, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true)
		first <- err
	}()
	select {
	case <-firstStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("首个游戏查询未取得节点名额")
	}
	// 排队期间调用方离开：立即返回，不占住请求。
	queuedCtx, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
	defer cancel()
	if _, err := s.SteamBranches(queuedCtx, a, nodeID, "730", "", true); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("排队等待期间 ctx 结束应立即返回：%v", err)
	}
	third := make(chan error, 1)
	go func() {
		_, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true)
		third <- err
	}()
	time.Sleep(30 * time.Millisecond)
	if peak.Load() != 1 {
		t.Fatalf("同节点并发必须限制为 1，实际峰值 %d", peak.Load())
	}
	close(firstRelease)
	if err := <-first; err != nil {
		t.Fatalf("首个游戏查询失败：%v", err)
	}
	if err := <-third; err != nil {
		t.Fatalf("排队游戏查询失败：%v", err)
	}
	if peak.Load() != 1 {
		t.Fatalf("全过程同节点并发必须始终为 1，实际峰值 %d", peak.Load())
	}

	// 全部等待者离开后，在途查询被取消，不留下错误缓存；同键可以重新发起。
	s.steamBranchRemoteWindow = 30 * time.Millisecond
	blockedEntered, blockedRelease, blockedReturned := make(chan struct{}), make(chan struct{}), make(chan struct{})
	w.submit = func(string, string, map[string]any) (string, error) {
		close(blockedEntered)
		<-blockedRelease
		close(blockedReturned)
		return "", context.Canceled
	}
	goneCtx, cancelGone := context.WithCancel(ctx)
	cancelCh := make(chan error, 1)
	go func() {
		_, err := s.SteamBranches(goneCtx, a, nodeID, "4000", "", true)
		cancelCh <- err
	}()
	<-blockedEntered
	cancelGone()
	select {
	case err := <-cancelCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("调用方取消应返回 ctx 错误：%v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("调用方取消后未及时返回")
	}
	close(blockedRelease)
	<-blockedReturned
	w.submit = func(_ string, _ string, in map[string]any) (string, error) { return w.serve(in["appId"].(string)), nil }
	if _, err := s.SteamBranches(ctx, a, nodeID, "4000", "", false); err != nil {
		t.Fatalf("取消后的查询不得留下错误缓存：%v", err)
	}
}

func TestSteamBranchesCancelAfterRunningHoldsSlotUntilTerminalAndPreservesWaiters(t *testing.T) {
	ctx := t.Context()

	t.Run("singleflight取消单个等待者不影响其余等待者", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		runningSeen := make(chan struct{})
		var runningOnce sync.Once
		var finishTask atomic.Bool
		var cancelCalls atomic.Int32

		w.submit = func(_ string, _ string, in map[string]any) (string, error) {
			id := operationID()
			w.mu.Lock()
			w.byTask[id] = steamBranchTask(in["appId"].(string))
			w.mu.Unlock()
			return id, nil
		}
		w.read = func(id string, _ int) (instancewire.TaskResult, error) {
			if !finishTask.Load() {
				runningOnce.Do(func() { close(runningSeen) })
				return instancewire.TaskResult{TaskID: id, State: "running"}, nil
			}
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.byTask[id], nil
		}
		w.cancel = func(_ context.Context, _, _, _, _, id string) (instancewire.TaskResult, error) {
			cancelCalls.Add(1)
			return instancewire.TaskResult{TaskID: id, State: "failed", Cancelled: true}, nil
		}

		ctx1, cancel1 := context.WithCancel(ctx)
		defer cancel1()
		err1Ch := make(chan error, 1)
		res2Ch := make(chan struct {
			view SteamBranchesView
			err  error
		}, 1)
		go func() {
			_, err := s.SteamBranches(ctx1, a, nodeID, "258550", "", true)
			err1Ch <- err
		}()
		select {
		case <-runningSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("首个任务未进入 running 状态")
		}
		go func() {
			v, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false)
			res2Ch <- struct {
				view SteamBranchesView
				err  error
			}{v, err}
		}()
		flightKey := steamBranchTestKey(t, s, nodeID, "258550")
		waitDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(waitDeadline) {
			s.steamBranchMu.Lock()
			f := s.steamBranchFlights[flightKey]
			joined := f != nil && f.waiters == 2
			s.steamBranchMu.Unlock()
			if joined {
				break
			}
			time.Sleep(time.Millisecond)
		}
		cancel1()
		select {
		case err := <-err1Ch:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("被取消的等待者应及时返回 Canceled：%v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("被取消的等待者未及时退出")
		}
		time.Sleep(25 * time.Millisecond)
		if cancelCalls.Load() != 0 {
			t.Fatalf("仍有其他 singleflight 等待者时不得调用 CancelTask，实际 %d", cancelCalls.Load())
		}
		finishTask.Store(true)
		select {
		case res := <-res2Ch:
			if res.err != nil || !res.view.Available || len(res.view.Branches) != 2 {
				t.Fatalf("其余 singleflight 等待者应收到完整结果：%+v err=%v", res.view, res.err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("其余等待者未收到结果")
		}
		if cancelCalls.Load() != 0 {
			t.Fatalf("正常完成后不得调用 CancelTask，实际 %d", cancelCalls.Load())
		}
	})

	t.Run("running后取消调用独立有界CancelTask并保持同节点切游戏互斥直至终态", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		var (
			stateMu       sync.Mutex
			taskState     = map[string]instancewire.TaskResult{}
			taskApp       = map[string]string{}
			firstTaskID   string
			activeRemote  atomic.Int32
			peakRemote    atomic.Int32
			cancelCalls   atomic.Int32
			app2Submitted atomic.Bool
		)
		runningSeen := make(chan struct{})
		cancelSeen := make(chan struct{})
		var runningOnce, cancelOnce sync.Once

		recordRemoteStart := func() {
			cur := activeRemote.Add(1)
			for {
				prev := peakRemote.Load()
				if cur <= prev || peakRemote.CompareAndSwap(prev, cur) {
					break
				}
			}
		}

		w.submit = func(_ string, _ string, in map[string]any) (string, error) {
			app := in["appId"].(string)
			id := operationID()
			recordRemoteStart()
			stateMu.Lock()
			taskApp[id] = app
			if app == "105600" {
				firstTaskID = id
				taskState[id] = instancewire.TaskResult{TaskID: id, State: "running"}
			} else {
				app2Submitted.Store(true)
				taskState[id] = steamBranchTask(app)
				activeRemote.Add(-1)
			}
			stateMu.Unlock()
			return id, nil
		}
		w.read = func(id string, _ int) (instancewire.TaskResult, error) {
			stateMu.Lock()
			res := taskState[id]
			stateMu.Unlock()
			if res.State == "running" {
				runningOnce.Do(func() { close(runningSeen) })
			}
			return res, nil
		}
		w.cancel = func(cancelCtx context.Context, node, plugin, action, _, id string) (instancewire.TaskResult, error) {
			if cancelCtx.Err() != nil {
				t.Errorf("CancelTask 必须使用独立未取消的上下文：%v", cancelCtx.Err())
			}
			if deadline, ok := cancelCtx.Deadline(); !ok || time.Until(deadline) <= 0 {
				t.Errorf("CancelTask 上下文必须有界：ok=%v deadline=%v", ok, deadline)
			}
			if node != nodeID || plugin != instancewire.Steam || action != "branches.list" {
				t.Errorf("CancelTask 目标不符：node=%s plugin=%s action=%s", node, plugin, action)
			}
			cancelCalls.Add(1)
			cancelOnce.Do(func() { close(cancelSeen) })
			// 协作取消刚受理时远端 SteamCMD 仍在退出，返回 running，不得提前释放名额。
			return instancewire.TaskResult{TaskID: id, State: "running"}, nil
		}

		ctx1, cancel1 := context.WithCancel(ctx)
		err1Ch := make(chan error, 1)
		go func() {
			_, err := s.SteamBranches(ctx1, a, nodeID, "105600", "", true)
			err1Ch <- err
		}()
		select {
		case <-runningSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("首个游戏查询未进入 running")
		}
		cancel1()
		select {
		case err := <-err1Ch:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("HTTP 取消应及时返回 Canceled：%v", err)
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatal("HTTP 取消被后台清理阻塞，未及时返回")
		}
		select {
		case <-cancelSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("提前退出未调用 CancelTask")
		}

		// 同节点切换查询另一游戏：旧任务尚未终态前必须排队互斥，不能并行启动 SteamCMD。
		res2Ch := make(chan struct {
			view SteamBranchesView
			err  error
		}, 1)
		go func() {
			v, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true)
			res2Ch <- struct {
				view SteamBranchesView
				err  error
			}{v, err}
		}()
		time.Sleep(40 * time.Millisecond)
		if app2Submitted.Load() {
			t.Fatal("旧 branches.list 仍未确认终态时，同节点切换游戏不应并行提交 SteamCMD")
		}
		if peakRemote.Load() != 1 {
			t.Fatalf("同节点远端 SteamCMD 并发峰值必须为 1，实际 %d", peakRemote.Load())
		}

		// 远端任务进入取消终态后，后台清理核实并释放名额，新游戏随即提交成功。
		stateMu.Lock()
		taskState[firstTaskID] = instancewire.TaskResult{TaskID: firstTaskID, State: "failed", Cancelled: true}
		activeRemote.Add(-1)
		stateMu.Unlock()

		select {
		case res := <-res2Ch:
			if res.err != nil || res.view.AppID != "2394010" || !res.view.Available || len(res.view.Branches) != 2 {
				t.Fatalf("终态释放后同节点切换游戏查询失败：%+v err=%v", res.view, res.err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("旧任务确认终态后未释放节点名额")
		}
		s.steamBranchCleanupWG.Wait()
		if peakRemote.Load() != 1 {
			t.Fatalf("全过程同节点 SteamCMD 并发峰值必须为 1，实际 %d", peakRemote.Load())
		}
		if cancelCalls.Load() != 1 {
			t.Fatalf("协作取消受理后不应重复调用 CancelTask，实际 %d", cancelCalls.Load())
		}
	})
}

func TestSteamBranchesPollFailureAndTimeoutHoldSlotUntilTerminalOrWindow(t *testing.T) {
	ctx := t.Context()

	t.Run("轮询失败且无法确认终态时覆盖远端剩余窗口后退出并保留待核查直至确认终态", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		s.steamBranchTimeout = 200 * time.Millisecond
		s.steamBranchRemoteWindow = 140 * time.Millisecond
		s.steamBranchPoll = 5 * time.Millisecond

		var (
			mu            sync.Mutex
			firstTaskID   string
			firstSubAt    time.Time
			firstSettled  atomic.Bool
			app2Submitted atomic.Bool
			cancelCalls   atomic.Int32
		)
		cancelSeen := make(chan struct{})
		var cancelOnce sync.Once

		w.submit = func(_ string, _ string, in map[string]any) (string, error) {
			app := in["appId"].(string)
			id := w.serve(app)
			mu.Lock()
			if app == "105600" {
				firstTaskID = id
				firstSubAt = time.Now()
			} else {
				app2Submitted.Store(true)
			}
			mu.Unlock()
			return id, nil
		}
		w.read = func(id string, _ int) (instancewire.TaskResult, error) {
			mu.Lock()
			isFirst := id == firstTaskID
			mu.Unlock()
			if isFirst {
				if !firstSettled.Load() {
					return instancewire.TaskResult{}, errors.New("transient poll error")
				}
				return instancewire.TaskResult{TaskID: id, State: "failed", Cancelled: true}, nil
			}
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.byTask[id], nil
		}
		w.cancel = func(cancelCtx context.Context, _, _, _, _, _ string) (instancewire.TaskResult, error) {
			if cancelCtx.Err() != nil {
				t.Errorf("轮询失败后的 CancelTask 必须使用独立未取消上下文：%v", cancelCtx.Err())
			}
			if _, ok := cancelCtx.Deadline(); !ok {
				t.Error("轮询失败后的 CancelTask 上下文必须有界")
			}
			cancelCalls.Add(1)
			cancelOnce.Do(func() { close(cancelSeen) })
			return instancewire.TaskResult{}, nodes.ErrOffline
		}

		callStart := time.Now()
		_, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true)
		if err == nil || !strings.Contains(err.Error(), "transient poll error") {
			t.Fatalf("连续轮询失败应返回原错误：%v", err)
		}
		if elapsed := time.Since(callStart); elapsed >= 100*time.Millisecond {
			t.Fatalf("轮询失败请求应及时退出而非等待远端窗口，实际耗时 %v", elapsed)
		}
		select {
		case <-cancelSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("轮询失败后未触发独立 CancelTask")
		}

		// 远端未确认终态期间切换游戏必须互斥等待；远端窗口到期后清理协程有界退出，
		// 但因原任务仍无法确认终态，保留待核查并拒绝并行提交新查询。
		res2Ch := make(chan struct {
			view SteamBranchesView
			err  error
			at   time.Time
		}, 1)
		go func() {
			v, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", false)
			res2Ch <- struct {
				view SteamBranchesView
				err  error
				at   time.Time
			}{v, err, time.Now()}
		}()
		time.Sleep(45 * time.Millisecond)
		if app2Submitted.Load() {
			t.Fatal("未确认终态且处于远端剩余执行窗口内时，不应立即放行同节点新游戏")
		}
		var res2At time.Time
		select {
		case res := <-res2Ch:
			res2At = res.at
			if res.err == nil || !errors.Is(res.err, ErrConflict) || status.Code(res.err) != codes.Unavailable {
				t.Fatalf("窗口到期仍无法核实原任务时应拒绝新提交而非放任并行：%+v err=%v", res.view, res.err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("远端执行窗口结束后清理协程仍被永久占用")
		}
		s.steamBranchCleanupWG.Wait()
		if app2Submitted.Load() {
			t.Fatal("原任务未确认终态前不得提交新 branches.submit")
		}
		mu.Lock()
		gap := res2At.Sub(firstSubAt)
		mu.Unlock()
		if gap < 120*time.Millisecond {
			t.Fatalf("未确认终态时应覆盖远端剩余执行窗口（期望 >=120ms），实际间隔 %v", gap)
		}
		if _, ok := s.getSteamBranchPending(nodeID); !ok {
			t.Fatal("未确认终态时必须保留节点待核查记录")
		}
		if cancelCalls.Load() < 1 {
			t.Fatalf("应至少尝试 1 次 CancelTask，实际 %d", cancelCalls.Load())
		}

		// 原任务恢复可读并确认终态后，下次查询（即使 refresh=false）清除待核查并放行新游戏。
		firstSettled.Store(true)
		got, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", false)
		if err != nil || got.AppID != "2394010" || !got.Available {
			t.Fatalf("原任务确认终态后新查询应成功：%+v err=%v", got, err)
		}
		if _, ok := s.getSteamBranchPending(nodeID); ok {
			t.Fatal("原任务确认终态后应清除节点待核查记录")
		}
	})

	t.Run("轮询断连后节点恢复并确认终态时提前释放名额", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		s.steamBranchRemoteWindow = 5 * time.Second
		s.steamBranchPoll = 5 * time.Millisecond

		var (
			mu            sync.Mutex
			firstTaskID   string
			firstState    = "running"
			app2Submitted atomic.Bool
			firstReadDone atomic.Bool
			cancelCalls   atomic.Int32
		)
		cancelSeen := make(chan struct{})
		var cancelOnce sync.Once

		w.submit = func(_ string, _ string, in map[string]any) (string, error) {
			app := in["appId"].(string)
			id := w.serve(app)
			mu.Lock()
			if app == "730" {
				firstTaskID = id
			} else {
				app2Submitted.Store(true)
			}
			mu.Unlock()
			return id, nil
		}
		w.read = func(id string, _ int) (instancewire.TaskResult, error) {
			mu.Lock()
			isFirst := id == firstTaskID
			state := firstState
			mu.Unlock()
			if isFirst {
				if !firstReadDone.Swap(true) {
					return instancewire.TaskResult{}, nodes.ErrOffline
				}
				if state == "running" {
					return instancewire.TaskResult{TaskID: id, State: "running"}, nil
				}
				return steamBranchTask("730"), nil
			}
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.byTask[id], nil
		}
		w.cancel = func(_ context.Context, _, _, _, _, _ string) (instancewire.TaskResult, error) {
			cancelCalls.Add(1)
			cancelOnce.Do(func() { close(cancelSeen) })
			// 模拟节点明确拒绝协作取消，后台清理应停止重复 CancelTask 并继续核实终态。
			return instancewire.TaskResult{}, status.Error(codes.FailedPrecondition, "任务未协商协作取消")
		}

		if _, err := s.SteamBranches(ctx, a, nodeID, "730", "", true); !errors.Is(err, nodes.ErrOffline) {
			t.Fatalf("节点离线轮询失败应返回离线错误：%v", err)
		}
		select {
		case <-cancelSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("未尝试取消原任务")
		}

		res2Ch := make(chan error, 1)
		go func() {
			_, err := s.SteamBranches(ctx, a, nodeID, "4000", "", true)
			res2Ch <- err
		}()
		time.Sleep(35 * time.Millisecond)
		if app2Submitted.Load() {
			t.Fatal("恢复后任务仍为 running 时不应放行同节点新游戏")
		}
		if cancelCalls.Load() != 1 {
			t.Fatalf("明确拒绝 CancelTask 后不应重复调用，实际 %d", cancelCalls.Load())
		}

		mu.Lock()
		firstState = "succeeded"
		mu.Unlock()
		start := time.Now()
		select {
		case err := <-res2Ch:
			if err != nil {
				t.Fatalf("确认终态后同节点新查询应成功：%v", err)
			}
		case <-time.After(1 * time.Second):
			t.Fatal("确认终态后应提前释放名额，不应等到 5 秒远端窗口结束")
		}
		if elapsed := time.Since(start); elapsed >= 1*time.Second {
			t.Fatalf("确认终态后释放过慢：%v", elapsed)
		}
		s.steamBranchCleanupWG.Wait()
	})

	t.Run("查询超时退出后持续保有名额直至取消任务核实终态", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		s.steamBranchTimeout = 30 * time.Millisecond
		s.steamBranchRemoteWindow = 2 * time.Second
		s.steamBranchPoll = 5 * time.Millisecond

		var (
			mu            sync.Mutex
			firstTaskID   string
			firstState    = "running"
			app2Submitted atomic.Bool
		)
		cancelSeen := make(chan struct{})
		var cancelOnce sync.Once

		w.submit = func(_ string, _ string, in map[string]any) (string, error) {
			app := in["appId"].(string)
			id := w.serve(app)
			mu.Lock()
			if app == "258550" {
				firstTaskID = id
			} else {
				app2Submitted.Store(true)
			}
			mu.Unlock()
			return id, nil
		}
		w.read = func(id string, _ int) (instancewire.TaskResult, error) {
			mu.Lock()
			isFirst := id == firstTaskID
			state := firstState
			mu.Unlock()
			if isFirst {
				if state == "running" {
					return instancewire.TaskResult{TaskID: id, State: "running"}, nil
				}
				return instancewire.TaskResult{TaskID: id, State: "failed", Cancelled: true}, nil
			}
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.byTask[id], nil
		}
		w.cancel = func(cancelCtx context.Context, _, _, _, _, id string) (instancewire.TaskResult, error) {
			if cancelCtx.Err() != nil {
				t.Errorf("超时后的 CancelTask 必须使用独立上下文：%v", cancelCtx.Err())
			}
			cancelOnce.Do(func() { close(cancelSeen) })
			return instancewire.TaskResult{TaskID: id, State: "running"}, nil
		}

		_, err := s.SteamBranches(ctx, a, nodeID, "258550", "", true)
		if err == nil || !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "超时") {
			t.Fatalf("超时查询应返回超时错误：%v", err)
		}
		select {
		case <-cancelSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("超时后未调用 CancelTask")
		}

		res2Ch := make(chan error, 1)
		go func() {
			_, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true)
			res2Ch <- err
		}()
		time.Sleep(35 * time.Millisecond)
		if app2Submitted.Load() {
			t.Fatal("超时后原任务仍未确认终态时不应放行新游戏")
		}
		mu.Lock()
		firstState = "cancelled"
		mu.Unlock()
		select {
		case err := <-res2Ch:
			if err != nil {
				t.Fatalf("原任务终态后新游戏查询失败：%v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("原任务终态后未释放节点名额")
		}
		s.steamBranchCleanupWG.Wait()
	})
}

func TestSteamBranchesCachePruneExpiredEntries(t *testing.T) {
	s, w, a, nodeID, advance := steamBranchFixture(t)
	s.steamBranchRemoteWindow = 25 * time.Millisecond
	ctx := t.Context()

	hasKey := func(appID string) bool {
		key := steamBranchTestKey(t, s, nodeID, appID)
		s.steamBranchMu.Lock()
		defer s.steamBranchMu.Unlock()
		_, ok := s.steamBranchCache[key]
		return ok
	}

	// t=0：写入 1 条成功缓存（10 分钟有效）与 1 条错误缓存（30 秒有效）。
	if _, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false); err != nil {
		t.Fatal(err)
	}
	w.submit = func(string, string, map[string]any) (string, error) { return "", nodes.ErrOffline }
	if _, err := s.SteamBranches(ctx, a, nodeID, "730", "", false); !errors.Is(err, nodes.ErrOffline) {
		t.Fatalf("期望离线错误：%v", err)
	}
	w.submit = func(_ string, _ string, in map[string]any) (string, error) { return w.serve(in["appId"].(string)), nil }
	if !hasKey("258550") || !hasKey("730") {
		t.Fatal("初始成功与错误缓存都应写入")
	}

	// t=15s：仍在错误 TTL 与成功 TTL 内，写入新键时两者都必须保留。
	advance(15 * time.Second)
	if _, err := s.SteamBranches(ctx, a, nodeID, "105600", "", false); err != nil {
		t.Fatal(err)
	}
	if !hasKey("258550") || !hasKey("730") || !hasKey("105600") {
		t.Fatal("未过期的成功与错误缓存必须保留")
	}

	// t=31s：730 错误缓存已过 30 秒有效期，258550 与 105600 成功缓存仍有效；写新键应清理 730 并保留有效条目。
	advance(16 * time.Second)
	if _, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", false); err != nil {
		t.Fatal(err)
	}
	if hasKey("730") {
		t.Fatal("错误有效期已过的键 730 应在写缓存定期清理时移除")
	}
	if !hasKey("258550") || !hasKey("105600") || !hasKey("2394010") {
		t.Fatal("仍有效的成功缓存不得被误删")
	}

	// t=10m06s：258550 成功缓存已过 10 分钟有效期，105600（10m15s）与 2394010（10m31s）仍有效；
	// 写新错误缓存 4000（10m36s）应清理已过期成功键 258550，并保留未过期成功键与刚写入的错误键。
	advance(9*time.Minute + 35*time.Second)
	w.submit = func(string, string, map[string]any) (string, error) { return "", nodes.ErrOffline }
	if _, err := s.SteamBranches(ctx, a, nodeID, "4000", "", false); !errors.Is(err, nodes.ErrOffline) {
		t.Fatalf("期望离线错误：%v", err)
	}
	if hasKey("258550") {
		t.Fatal("成功有效期已过的键 258550 应在写缓存定期清理时移除")
	}
	if !hasKey("105600") || !hasKey("2394010") || !hasKey("4000") {
		t.Fatal("仍有效的成功缓存与新写入的错误缓存必须保留")
	}

	// t=10m41s：105600、2394010 成功缓存与 4000 错误缓存均已过期；写新键应一并清理两种过期条目。
	advance(35 * time.Second)
	w.submit = func(_ string, _ string, in map[string]any) (string, error) { return w.serve(in["appId"].(string)), nil }
	if _, err := s.SteamBranches(ctx, a, nodeID, "896660", "", false); err != nil {
		t.Fatal(err)
	}
	for _, expired := range []string{"105600", "2394010", "4000"} {
		if hasKey(expired) {
			t.Fatalf("已过期的缓存键 %s 应被清理", expired)
		}
	}
	if !hasKey("896660") {
		t.Fatal("刚写入的有效缓存键 896660 必须保留")
	}
}

type steamBranchWireNodeStub struct {
	pb.NodeServiceClient
	omitReconcile bool
}

func (n steamBranchWireNodeStub) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	actions := []*pb.Action{
		{Name: "environment.get"},
		{Name: "environment.probe.submit"},
		{Name: "accounts.list"},
		{Name: "accounts.active.set"},
		{Name: "accounts.delete.submit"},
		{Name: "auth.begin"},
		{Name: "auth.status"},
		{Name: "auth.respond"},
		{Name: "deployment.submit"},
		{Name: "auth.run", Asynchronous: true},
		{Name: "environment.probe", Asynchronous: true},
		{Name: "accounts.delete", Asynchronous: true},
		{Name: "deployment.run", Asynchronous: true},
		{Name: "branches.submit", Asynchronous: false},
		{Name: "branches.list", Asynchronous: true},
	}
	if !n.omitReconcile {
		actions = append(actions, &pb.Action{Name: "operation.reconcile", Asynchronous: true})
	}
	return &pb.CapabilityList{Plugins: []*pb.Capability{{
		PluginId: instancewire.Steam,
		Actions:  actions,
	}}}, nil
}

type steamBranchWireInventoryStub struct {
	pb.PluginManagementServiceClient
	os string
}

func (i steamBranchWireInventoryStub) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	os := i.os
	if os == "" {
		os = "linux"
	}
	return &pb.PluginInventory{NodeTarget: &pb.PluginTarget{Os: os, Arch: "x86_64"}}, nil
}

type steamBranchWireInvokeStub func(context.Context, *pb.InvokeRequest) (*pb.InvokeReply, error)

func (fn steamBranchWireInvokeStub) Invoke(ctx context.Context, req *pb.InvokeRequest, _ ...grpc.CallOption) (*pb.InvokeReply, error) {
	return fn(ctx, req)
}

type steamBranchWireTasksStub struct {
	pb.TaskServiceClient
	get    func(context.Context, *pb.GetTaskRequest) (*pb.TaskStatus, error)
	cancel func(context.Context, *pb.CancelTaskRequest) (*pb.TaskStatus, error)
}

func (s steamBranchWireTasksStub) GetTask(ctx context.Context, req *pb.GetTaskRequest, _ ...grpc.CallOption) (*pb.TaskStatus, error) {
	return s.get(ctx, req)
}

func (s steamBranchWireTasksStub) CancelTask(ctx context.Context, req *pb.CancelTaskRequest, _ ...grpc.CallOption) (*pb.TaskStatus, error) {
	return s.cancel(ctx, req)
}

func TestSteamBranchesUnknownSubmitOutcomeHoldsSlotAndRecoversByRequestID(t *testing.T) {
	ctx := t.Context()

	t.Run("已接受但提交回执丢失时保有名额并按原键取回取消直至终态", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		s.steamBranchRemoteWindow = 5 * time.Second
		s.steamBranchPoll = 5 * time.Millisecond

		var (
			stateMu       sync.Mutex
			firstReqID    string
			firstTaskID   string
			firstState    = "running"
			app1Submits   atomic.Int32
			app2Submitted atomic.Bool
			activeRemote  atomic.Int32
			peakRemote    atomic.Int32
			keyLookups    atomic.Int32
			cancelCalls   atomic.Int32
		)
		allowReveal := make(chan struct{})
		lookupTransientSeen := make(chan struct{})
		cancelSeen := make(chan struct{})
		var transientOnce, cancelOnce sync.Once

		recordRemoteStart := func() {
			cur := activeRemote.Add(1)
			for {
				prev := peakRemote.Load()
				if cur <= prev || peakRemote.CompareAndSwap(prev, cur) {
					break
				}
			}
		}

		w.submitCtx = func(_ context.Context, action, requestID string, in map[string]any) (string, error) {
			if action != "branches.submit" {
				t.Errorf("意外提交动作：%s", action)
			}
			app := in["appId"].(string)
			recordRemoteStart()
			id := operationID()
			if app == "105600" {
				app1Submits.Add(1)
				stateMu.Lock()
				firstReqID = requestID
				firstTaskID = id
				stateMu.Unlock()
				// 模拟 Agent 已接受并启动 branches.list，但提交回执丢失/身份不符。
				return "", errors.New("Steam 提交回执身份不符，请按原提交键核查")
			}
			app2Submitted.Store(true)
			w.mu.Lock()
			w.byTask[id] = steamBranchTask(app)
			w.mu.Unlock()
			activeRemote.Add(-1)
			return id, nil
		}
		w.task = func(taskCtx context.Context, node, plugin, action, requestID, id string, _ int) (instancewire.TaskResult, error) {
			if node != nodeID || plugin != instancewire.Steam || action != "branches.list" {
				t.Errorf("Task 目标不符：node=%s plugin=%s action=%s", node, plugin, action)
			}
			stateMu.Lock()
			req1, task1, state1 := firstReqID, firstTaskID, firstState
			stateMu.Unlock()

			if id == "" {
				if taskCtx.Err() != nil {
					t.Errorf("按原键查找必须使用独立未取消上下文：%v", taskCtx.Err())
				}
				if deadline, ok := taskCtx.Deadline(); !ok || time.Until(deadline) <= 0 {
					t.Errorf("按原键查找上下文必须有界：ok=%v deadline=%v", ok, deadline)
				}
				if requestID != req1 {
					t.Errorf("按原键查找必须携带原 requestID：want=%s got=%s", req1, requestID)
				}
				n := keyLookups.Add(1)
				// 先模拟暂时查不到（NotFound）和不可信任务号，两者均不得当作确定未派发或取消不匹配任务。
				if n == 1 {
					return instancewire.TaskResult{}, status.Error(codes.NotFound, "task not visible yet")
				}
				if n == 2 {
					transientOnce.Do(func() { close(lookupTransientSeen) })
					return instancewire.TaskResult{TaskID: "not-a-uuid", State: "failed"}, nil
				}
				select {
				case <-allowReveal:
				default:
					return instancewire.TaskResult{}, status.Error(codes.NotFound, "still syncing")
				}
				return instancewire.TaskResult{TaskID: task1, State: state1}, nil
			}
			if id == task1 {
				if state1 == "running" {
					return instancewire.TaskResult{TaskID: task1, State: "running"}, nil
				}
				return instancewire.TaskResult{TaskID: task1, State: "failed", Cancelled: true}, nil
			}
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.byTask[id], nil
		}
		w.cancel = func(cancelCtx context.Context, node, plugin, action, requestID, id string) (instancewire.TaskResult, error) {
			if cancelCtx.Err() != nil {
				t.Errorf("CancelTask 必须使用独立未取消上下文：%v", cancelCtx.Err())
			}
			if _, ok := cancelCtx.Deadline(); !ok {
				t.Error("CancelTask 上下文必须有界")
			}
			stateMu.Lock()
			req1, task1 := firstReqID, firstTaskID
			stateMu.Unlock()
			if node != nodeID || plugin != instancewire.Steam || action != "branches.list" || requestID != req1 || id != task1 {
				t.Errorf("CancelTask 不得取消不匹配任务：node=%s plugin=%s action=%s req=%s id=%s (want req=%s id=%s)", node, plugin, action, requestID, id, req1, task1)
			}
			cancelCalls.Add(1)
			cancelOnce.Do(func() { close(cancelSeen) })
			return instancewire.TaskResult{TaskID: id, State: "running"}, nil
		}

		callStart := time.Now()
		_, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true)
		if err == nil || !strings.Contains(err.Error(), "身份不符") {
			t.Fatalf("回执丢失/身份不符应返回原错误：%v", err)
		}
		if elapsed := time.Since(callStart); elapsed >= 500*time.Millisecond {
			t.Fatalf("提交结果未知时请求应及时退出而非阻塞清理，实际耗时 %v", elapsed)
		}

		// 同节点切换另一游戏：在暂时查不到、收到不可信任务号、以及取消后未终态期间均不得提前提交。
		res2Ch := make(chan struct {
			view SteamBranchesView
			err  error
		}, 1)
		go func() {
			v, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true)
			res2Ch <- struct {
				view SteamBranchesView
				err  error
			}{v, err}
		}()

		select {
		case <-lookupTransientSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("未按原请求键执行有界重查")
		}
		time.Sleep(35 * time.Millisecond)
		if app2Submitted.Load() {
			t.Fatal("暂时查不到或收到不可信任务号时不得过早释放节点名额")
		}
		if cancelCalls.Load() != 0 {
			t.Fatalf("未核验可信任务号前不得调用 CancelTask，实际 %d", cancelCalls.Load())
		}

		// 放行按原键取回可信任务号：后台清理立即调用 CancelTask，但任务仍 running，仍不得放行新游戏。
		close(allowReveal)
		select {
		case <-cancelSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("按原键取回可信任务号后未调用 CancelTask")
		}
		time.Sleep(35 * time.Millisecond)
		if app2Submitted.Load() {
			t.Fatal("已调用 CancelTask 但未确认终态前，同节点另一游戏不得提前提交")
		}
		if peakRemote.Load() != 1 {
			t.Fatalf("同节点远端 SteamCMD 并发峰值必须为 1，实际 %d", peakRemote.Load())
		}

		// 原任务进入取消终态：清理确认后释放名额，新游戏随即放行并成功。
		stateMu.Lock()
		firstState = "failed"
		activeRemote.Add(-1)
		stateMu.Unlock()

		select {
		case res := <-res2Ch:
			if res.err != nil || res.view.AppID != "2394010" || !res.view.Available || len(res.view.Branches) != 2 {
				t.Fatalf("原任务确认终态后同节点另一游戏应查询成功：%+v err=%v", res.view, res.err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("原任务确认终态后未释放节点名额")
		}
		s.steamBranchCleanupWG.Wait()
		if app1Submits.Load() != 1 {
			t.Fatalf("不得重复提交原分支查询，实际提交 %d 次", app1Submits.Load())
		}
		if cancelCalls.Load() != 1 {
			t.Fatalf("协作取消受理后不应重复调用 CancelTask，实际 %d", cancelCalls.Load())
		}
		if peakRemote.Load() != 1 {
			t.Fatalf("全过程同节点 SteamCMD 并发峰值必须为 1，实际 %d", peakRemote.Load())
		}
	})

	t.Run("已接受但提交返回前最后等待者取消时按原键取回取消并保持同节点互斥", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		s.steamBranchRemoteWindow = 5 * time.Second
		s.steamBranchPoll = 5 * time.Millisecond

		var (
			stateMu       sync.Mutex
			firstReqID    string
			firstTaskID   string
			firstState    = "running"
			app1Submits   atomic.Int32
			app2Submitted atomic.Bool
			activeRemote  atomic.Int32
			peakRemote    atomic.Int32
			cancelCalls   atomic.Int32
		)
		accepted := make(chan struct{})
		cancelSeen := make(chan struct{})
		var cancelOnce sync.Once

		recordRemoteStart := func() {
			cur := activeRemote.Add(1)
			for {
				prev := peakRemote.Load()
				if cur <= prev || peakRemote.CompareAndSwap(prev, cur) {
					break
				}
			}
		}

		w.submitCtx = func(submitCtx context.Context, _ string, requestID string, in map[string]any) (string, error) {
			app := in["appId"].(string)
			recordRemoteStart()
			id := operationID()
			if app == "258550" && app1Submits.Add(1) == 1 {
				stateMu.Lock()
				firstReqID = requestID
				firstTaskID = id
				stateMu.Unlock()
				close(accepted)
				// 模拟 Agent 已接受启动，但在提交回执返回前等待者取消了上下文。
				<-submitCtx.Done()
				return "", submitCtx.Err()
			}
			if app == "730" {
				app2Submitted.Store(true)
			}
			w.mu.Lock()
			w.byTask[id] = steamBranchTask(app)
			w.mu.Unlock()
			activeRemote.Add(-1)
			return id, nil
		}
		w.task = func(taskCtx context.Context, node, plugin, action, requestID, id string, _ int) (instancewire.TaskResult, error) {
			stateMu.Lock()
			req1, task1, state1 := firstReqID, firstTaskID, firstState
			stateMu.Unlock()
			if id == "" {
				if taskCtx.Err() != nil {
					t.Errorf("取消后的按原键查找必须使用独立未取消上下文：%v", taskCtx.Err())
				}
				if node != nodeID || plugin != instancewire.Steam || action != "branches.list" || requestID != req1 {
					t.Errorf("按原键查找参数不符：node=%s plugin=%s action=%s req=%s (want %s)", node, plugin, action, requestID, req1)
				}
				return instancewire.TaskResult{TaskID: task1, State: state1}, nil
			}
			if id == task1 {
				if state1 == "running" {
					return instancewire.TaskResult{TaskID: task1, State: "running"}, nil
				}
				return instancewire.TaskResult{TaskID: task1, State: "failed", Cancelled: true}, nil
			}
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.byTask[id], nil
		}
		w.cancel = func(cancelCtx context.Context, node, plugin, action, requestID, id string) (instancewire.TaskResult, error) {
			if cancelCtx.Err() != nil {
				t.Errorf("取消后的 CancelTask 必须使用独立未取消上下文：%v", cancelCtx.Err())
			}
			stateMu.Lock()
			req1, task1 := firstReqID, firstTaskID
			stateMu.Unlock()
			if node != nodeID || plugin != instancewire.Steam || action != "branches.list" || requestID != req1 || id != task1 {
				t.Errorf("CancelTask 目标不符：req=%s id=%s (want req=%s id=%s)", requestID, id, req1, task1)
			}
			cancelCalls.Add(1)
			cancelOnce.Do(func() { close(cancelSeen) })
			return instancewire.TaskResult{TaskID: id, State: "running"}, nil
		}

		// 两个共享等待者同时进入：先取消第一个等待者，确认不中断共享提交；取消最后等待者才触发清理。
		ctx1, cancel1 := context.WithCancel(ctx)
		ctx2, cancel2 := context.WithCancel(ctx)
		defer cancel1()
		defer cancel2()
		err1Ch := make(chan error, 1)
		err2Ch := make(chan error, 1)
		go func() {
			_, err := s.SteamBranches(ctx1, a, nodeID, "258550", "", true)
			err1Ch <- err
		}()
		select {
		case <-accepted:
		case <-time.After(2 * time.Second):
			t.Fatal("首个分支查询未到达提交阶段")
		}
		go func() {
			_, err := s.SteamBranches(ctx2, a, nodeID, "258550", "", false)
			err2Ch <- err
		}()
		flightKey := steamBranchTestKey(t, s, nodeID, "258550")
		waitDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(waitDeadline) {
			s.steamBranchMu.Lock()
			f := s.steamBranchFlights[flightKey]
			joined := f != nil && f.waiters == 2
			s.steamBranchMu.Unlock()
			if joined {
				break
			}
			time.Sleep(time.Millisecond)
		}

		// 仅取消第一个等待者：第二个等待者仍在等待，不应触发取消或清理。
		cancel1()
		select {
		case err := <-err1Ch:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("首个等待者取消应返回 Canceled：%v", err)
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatal("首个等待者取消未及时退出")
		}
		time.Sleep(25 * time.Millisecond)
		if cancelCalls.Load() != 0 {
			t.Fatalf("仍有其他共享等待者时不得取消原任务，实际 %d", cancelCalls.Load())
		}

		// 取消最后等待者：请求立即返回 Canceled，后台清理按原键取回并取消原任务且保有名额。
		cancel2()
		select {
		case err := <-err2Ch:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("最后等待者取消应及时返回 Canceled：%v", err)
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatal("最后等待者取消未及时退出")
		}
		select {
		case <-cancelSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("提交返回前最后等待者取消后，未按原键取回任务并调用 CancelTask")
		}

		res2Ch := make(chan struct {
			view SteamBranchesView
			err  error
		}, 1)
		go func() {
			v, err := s.SteamBranches(ctx, a, nodeID, "730", "", true)
			res2Ch <- struct {
				view SteamBranchesView
				err  error
			}{v, err}
		}()
		time.Sleep(40 * time.Millisecond)
		if app2Submitted.Load() {
			t.Fatal("提交返回前取消的原任务未确认终态前，同节点另一游戏不得提前提交")
		}
		if peakRemote.Load() != 1 {
			t.Fatalf("同节点远端 SteamCMD 并发峰值必须为 1，实际 %d", peakRemote.Load())
		}

		stateMu.Lock()
		firstState = "failed"
		activeRemote.Add(-1)
		stateMu.Unlock()

		select {
		case res := <-res2Ch:
			if res.err != nil || res.view.AppID != "730" || !res.view.Available {
				t.Fatalf("确认终态后另一游戏查询失败：%+v err=%v", res.view, res.err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("确认终态后未释放节点名额")
		}
		s.steamBranchCleanupWG.Wait()
		if app1Submits.Load() != 1 || cancelCalls.Load() != 1 || peakRemote.Load() != 1 {
			t.Fatalf("计数异常：app1Submits=%d cancelCalls=%d peakRemote=%d", app1Submits.Load(), cancelCalls.Load(), peakRemote.Load())
		}
		// 全部等待者主动取消不应留下错误短缓存，再次查询 258550 应可重新正常查询成功。
		if got, err := s.SteamBranches(ctx, a, nodeID, "258550", "", false); err != nil || !got.Available {
			t.Fatalf("取消后不应留下错误缓存：%+v err=%v", got, err)
		}
	})

	t.Run("提交返回不可信任务号时保有名额并按原键取回可信任务号取消", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		s.steamBranchRemoteWindow = 5 * time.Second
		s.steamBranchPoll = 5 * time.Millisecond

		var (
			stateMu       sync.Mutex
			firstReqID    string
			firstTaskID   string
			firstState    = "running"
			app2Submitted atomic.Bool
			cancelCalls   atomic.Int32
		)
		cancelSeen := make(chan struct{})
		var cancelOnce sync.Once

		w.submitCtx = func(_ context.Context, _ string, requestID string, in map[string]any) (string, error) {
			app := in["appId"].(string)
			id := operationID()
			if app == "105600" {
				stateMu.Lock()
				firstReqID = requestID
				firstTaskID = id
				stateMu.Unlock()
				// 无错误但返回不可信任务号：不得过早释放名额，也不得拿该非法字符串调用 CancelTask。
				return "untrusted-id", nil
			}
			app2Submitted.Store(true)
			w.mu.Lock()
			w.byTask[id] = steamBranchTask(app)
			w.mu.Unlock()
			return id, nil
		}
		w.task = func(_ context.Context, _, _, _, requestID, id string, _ int) (instancewire.TaskResult, error) {
			stateMu.Lock()
			req1, task1, state1 := firstReqID, firstTaskID, firstState
			stateMu.Unlock()
			if id == "" {
				if requestID != req1 {
					t.Errorf("原键不符：%s != %s", requestID, req1)
				}
				return instancewire.TaskResult{TaskID: task1, State: state1}, nil
			}
			if id == task1 {
				if state1 == "running" {
					return instancewire.TaskResult{TaskID: task1, State: "running"}, nil
				}
				return instancewire.TaskResult{TaskID: task1, State: "failed", Cancelled: true}, nil
			}
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.byTask[id], nil
		}
		w.cancel = func(_ context.Context, _, _, _, requestID, id string) (instancewire.TaskResult, error) {
			stateMu.Lock()
			req1, task1 := firstReqID, firstTaskID
			stateMu.Unlock()
			if requestID != req1 || id != task1 {
				t.Errorf("不得拿不可信任务号取消：req=%s id=%s (want req=%s id=%s)", requestID, id, req1, task1)
			}
			cancelCalls.Add(1)
			cancelOnce.Do(func() { close(cancelSeen) })
			return instancewire.TaskResult{TaskID: id, State: "running"}, nil
		}

		_, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true)
		if !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "可信") {
			t.Fatalf("不可信任务号应返回冲突错误：%v", err)
		}
		select {
		case <-cancelSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("未按原键取回可信任务号并取消")
		}
		res2Ch := make(chan error, 1)
		go func() {
			_, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true)
			res2Ch <- err
		}()
		time.Sleep(35 * time.Millisecond)
		if app2Submitted.Load() {
			t.Fatal("原任务未终态前不得放行同节点另一游戏")
		}
		stateMu.Lock()
		firstState = "failed"
		stateMu.Unlock()
		select {
		case err := <-res2Ch:
			if err != nil {
				t.Fatalf("确认终态后另一游戏查询失败：%v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("确认终态后未释放节点名额")
		}
		s.steamBranchCleanupWG.Wait()
		if cancelCalls.Load() != 1 {
			t.Fatalf("应恰好取消可信任务 1 次，实际 %d", cancelCalls.Load())
		}
	})

	t.Run("提交结果未知且按原键始终查不到时覆盖远端执行窗口后有界释放", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		s.steamBranchRemoteWindow = 140 * time.Millisecond
		s.steamBranchPoll = 5 * time.Millisecond

		var (
			mu            sync.Mutex
			firstReqID    string
			firstSubAt    time.Time
			secondSubAt   time.Time
			notFoundCalls atomic.Int32
			cancelCalls   atomic.Int32
			app2Submitted atomic.Bool
		)

		w.submitCtx = func(_ context.Context, _ string, requestID string, in map[string]any) (string, error) {
			app := in["appId"].(string)
			if app == "105600" {
				mu.Lock()
				firstReqID = requestID
				firstSubAt = time.Now()
				mu.Unlock()
				return "", status.Error(codes.DeadlineExceeded, "rpc deadline exceeded")
			}
			mu.Lock()
			secondSubAt = time.Now()
			mu.Unlock()
			app2Submitted.Store(true)
			return w.serve(app), nil
		}
		w.task = func(taskCtx context.Context, node, plugin, action, requestID, id string, _ int) (instancewire.TaskResult, error) {
			if id == "" {
				if taskCtx.Err() != nil {
					t.Errorf("按原键重查必须使用独立未取消上下文：%v", taskCtx.Err())
				}
				mu.Lock()
				req1 := firstReqID
				mu.Unlock()
				if node != nodeID || plugin != instancewire.Steam || action != "branches.list" || requestID != req1 {
					t.Errorf("按原键重查参数不符：node=%s plugin=%s action=%s req=%s (want %s)", node, plugin, action, requestID, req1)
				}
				notFoundCalls.Add(1)
				return instancewire.TaskResult{}, status.Error(codes.NotFound, "not found")
			}
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.byTask[id], nil
		}
		w.cancel = func(_ context.Context, _, _, _, _, _ string) (instancewire.TaskResult, error) {
			cancelCalls.Add(1)
			return instancewire.TaskResult{}, errors.New("unexpected cancel")
		}

		callStart := time.Now()
		_, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true)
		if status.Code(err) != codes.DeadlineExceeded {
			t.Fatalf("RPC 超时应返回原错误：%v", err)
		}
		if elapsed := time.Since(callStart); elapsed >= 100*time.Millisecond {
			t.Fatalf("RPC 超时请求应及时退出而非等待远端窗口，实际耗时 %v", elapsed)
		}

		res2Ch := make(chan struct {
			view SteamBranchesView
			err  error
		}, 1)
		go func() {
			v, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true)
			res2Ch <- struct {
				view SteamBranchesView
				err  error
			}{v, err}
		}()

		time.Sleep(45 * time.Millisecond)
		if app2Submitted.Load() {
			t.Fatal("按原键查不到时不得当作确定未派发而提前释放节点名额")
		}
		if notFoundCalls.Load() < 2 {
			t.Fatalf("应持续有界重查而非查不到一次就放弃，当前查询次数 %d", notFoundCalls.Load())
		}

		select {
		case res := <-res2Ch:
			if res.err != nil || res.view.AppID != "2394010" || !res.view.Available {
				t.Fatalf("远端执行窗口结束后应有界释放名额，新查询应成功：%+v err=%v", res.view, res.err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("远端执行窗口结束后名额仍被永久占用")
		}
		s.steamBranchCleanupWG.Wait()
		mu.Lock()
		gap := secondSubAt.Sub(firstSubAt)
		mu.Unlock()
		if gap < 120*time.Millisecond {
			t.Fatalf("查不到时应保有名额至远端窗口结束（期望 >=120ms），实际间隔 %v", gap)
		}
		if cancelCalls.Load() != 0 {
			t.Fatalf("未核验到可信任务号时不得调用 CancelTask，实际 %d", cancelCalls.Load())
		}
	})

	t.Run("明确未派发或明确拒绝时立即释放名额且不触发后台查找取消", func(t *testing.T) {
		cases := []struct {
			name string
			err  error
		}{
			{name: "InvalidArgument明确拒绝", err: status.Error(codes.InvalidArgument, "appId 无效")},
			{name: "FailedPrecondition明确拒绝", err: status.Error(codes.FailedPrecondition, "环境未就绪")},
			{name: "插件未就绪明确未派发", err: status.Error(codes.Unavailable, "plugin is not ready; call not dispatched")},
			{name: "调用预算耗尽明确未派发", err: status.Error(codes.ResourceExhausted, "worker call budget exhausted; call not dispatched")},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				s, w, a, nodeID, _ := steamBranchFixture(t)
				s.steamBranchRemoteWindow = 5 * time.Second
				s.steamBranchPoll = 5 * time.Millisecond

				var keyLookups, cancelCalls atomic.Int32
				w.submitCtx = func(_ context.Context, _ string, _ string, in map[string]any) (string, error) {
					if in["appId"] == "105600" {
						return "", tc.err
					}
					return w.serve(in["appId"].(string)), nil
				}
				w.task = func(_ context.Context, _, _, _, _, id string, _ int) (instancewire.TaskResult, error) {
					if id == "" {
						keyLookups.Add(1)
					}
					w.mu.Lock()
					defer w.mu.Unlock()
					return w.byTask[id], nil
				}
				w.cancel = func(_ context.Context, _, _, _, _, _ string) (instancewire.TaskResult, error) {
					cancelCalls.Add(1)
					return instancewire.TaskResult{}, errors.New("unexpected cancel")
				}

				if _, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true); !errors.Is(err, tc.err) {
					t.Fatalf("应返回明确拒绝/未派发错误：%v (want %v)", err, tc.err)
				}
				start := time.Now()
				got, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true)
				if err != nil || !got.Available || got.AppID != "2394010" {
					t.Fatalf("明确拒绝/未派发后同节点另一游戏应立即可用：%+v err=%v", got, err)
				}
				if elapsed := time.Since(start); elapsed >= 1*time.Second {
					t.Fatalf("明确拒绝/未派发应立即释放名额而非等待远端窗口，实际耗时 %v", elapsed)
				}
				s.steamBranchCleanupWG.Wait()
				if keyLookups.Load() != 0 || cancelCalls.Load() != 0 {
					t.Fatalf("明确拒绝/未派发不得触发后台查找或取消：lookups=%d cancels=%d", keyLookups.Load(), cancelCalls.Load())
				}
			})
		}
	})

	t.Run("经真实instancewire验证回执身份不符不取消不匹配任务且未派发立即释放", func(t *testing.T) {
		s, _, a, req := steamFixture(t)
		nodeID := req.NodeID
		s.steamBranchPoll = 5 * time.Millisecond
		s.steamBranchTimeout = 2 * time.Second
		s.steamBranchRemoteWindow = 5 * time.Second
		t.Cleanup(func() { s.steamBranchCleanupWG.Wait() })

		var (
			stateMu       sync.Mutex
			firstReqID    string
			firstTaskID   string
			otherTaskID   = operationID()
			firstState    = pb.TaskState_TASK_STATE_RUNNING
			taskReqs      = map[string]string{}
			envGets       atomic.Int32
			keyLookups    atomic.Int32
			cancelCalls   atomic.Int32
			app2Submitted atomic.Bool
		)
		mismatchSeen := make(chan struct{})
		cancelSeen := make(chan struct{})
		allowMatch := make(chan struct{})
		var mismatchOnce, cancelOnce sync.Once

		client := &agentclient.Client{
			Node:    steamBranchWireNodeStub{},
			Plugins: steamBranchWireInventoryStub{},
			Invoke: steamBranchWireInvokeStub(func(_ context.Context, r *pb.InvokeRequest) (*pb.InvokeReply, error) {
				switch r.GetAction() {
				case "environment.get":
					envGets.Add(1)
					out, err := structpb.NewStruct(map[string]any{
						"ready":          true,
						"platform":       "linux",
						"imageId":        "sha256:local",
						"betaBranch":     true,
						"inspectAppInfo": true,
					})
					if err != nil {
						return nil, err
					}
					return &pb.InvokeReply{RequestId: r.GetRequestId(), Output: out}, nil
				case "branches.submit":
					app := r.GetInput().GetFields()["appId"].GetStringValue()
					taskID := operationID()
					stateMu.Lock()
					taskReqs[taskID] = r.GetRequestId()
					if app == "105600" {
						firstReqID = r.GetRequestId()
						firstTaskID = taskID
					}
					stateMu.Unlock()
					replyReqID := r.GetRequestId()
					if app == "105600" {
						// 模拟 Agent 已登记 branches.list，但返回了 requestId 不符的提交回执。
						replyReqID = operationID()
					} else {
						app2Submitted.Store(true)
					}
					out, err := structpb.NewStruct(map[string]any{
						"task": map[string]any{
							"pluginId":  instancewire.Steam,
							"action":    "branches.list",
							"requestId": replyReqID,
							"taskId":    taskID,
						},
					})
					if err != nil {
						return nil, err
					}
					return &pb.InvokeReply{RequestId: r.GetRequestId(), Output: out}, nil
				default:
					return nil, status.Errorf(codes.Unimplemented, "unexpected action %s", r.GetAction())
				}
			}),
			Tasks: steamBranchWireTasksStub{
				get: func(_ context.Context, r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
					stateMu.Lock()
					req1, task1, st1 := firstReqID, firstTaskID, firstState
					reqForID := taskReqs[r.GetTaskId()]
					stateMu.Unlock()
					if key := r.GetSubmissionKey(); key != nil {
						if key.GetPluginId() != instancewire.Steam || key.GetAction() != "branches.list" || key.GetRequestId() != req1 {
							t.Errorf("SubmissionKey 不符：%+v (want req=%s)", key, req1)
						}
						if keyLookups.Add(1) == 1 {
							mismatchOnce.Do(func() { close(mismatchSeen) })
							// 返回动作不匹配的任务：instancewire.Task 必须拒绝，绝不能取消 otherTaskID。
							return &pb.TaskStatus{
								TaskId:    otherTaskID,
								PluginId:  instancewire.Steam,
								Action:    "deployment.run",
								RequestId: req1,
								State:     pb.TaskState_TASK_STATE_RUNNING,
							}, nil
						}
						select {
						case <-allowMatch:
						default:
							return nil, status.Error(codes.NotFound, "pending")
						}
						return &pb.TaskStatus{
							TaskId:    task1,
							PluginId:  instancewire.Steam,
							Action:    "branches.list",
							RequestId: req1,
							State:     st1,
						}, nil
					}
					if r.GetTaskId() == task1 {
						return &pb.TaskStatus{
							TaskId:    task1,
							PluginId:  instancewire.Steam,
							Action:    "branches.list",
							RequestId: req1,
							State:     st1,
						}, nil
					}
					out, err := structpb.NewStruct(map[string]any{
						"appId":         "2394010",
						"available":     true,
						"publicBuildId": "15000001",
						"branches": []any{
							map[string]any{"name": "public", "buildId": "15000001"},
						},
					})
					if err != nil {
						return nil, err
					}
					return &pb.TaskStatus{
						TaskId:    r.GetTaskId(),
						PluginId:  instancewire.Steam,
						Action:    "branches.list",
						RequestId: reqForID,
						State:     pb.TaskState_TASK_STATE_SUCCEEDED,
						Output:    out,
					}, nil
				},
				cancel: func(_ context.Context, r *pb.CancelTaskRequest) (*pb.TaskStatus, error) {
					stateMu.Lock()
					req1, task1 := firstReqID, firstTaskID
					stateMu.Unlock()
					if r.GetTaskId() != task1 {
						t.Errorf("取消了不匹配任务：%s (want %s)", r.GetTaskId(), task1)
					}
					cancelCalls.Add(1)
					cancelOnce.Do(func() { close(cancelSeen) })
					return &pb.TaskStatus{
						TaskId:    task1,
						PluginId:  instancewire.Steam,
						Action:    "branches.list",
						RequestId: req1,
						State:     pb.TaskState_TASK_STATE_RUNNING,
					}, nil
				},
			},
		}

		s.wire = instancewire.New(func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
			return steamBranchTestAccess(ctx, s, id, run, client)
		})

		// 1) 提交回执身份不符：不得过早释放，不匹配动作的任务不得被取消，匹配后取消并确认终态才放行 App2。
		if _, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true); err == nil || !strings.Contains(err.Error(), "身份不符") {
			t.Fatalf("真实 instancewire 应拒绝身份不符的提交回执：%v", err)
		}
		res2Ch := make(chan struct {
			view SteamBranchesView
			err  error
		}, 1)
		go func() {
			v, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true)
			res2Ch <- struct {
				view SteamBranchesView
				err  error
			}{v, err}
		}()
		select {
		case <-mismatchSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("未通过真实 instancewire SubmissionKey 发起重查")
		}
		time.Sleep(35 * time.Millisecond)
		if app2Submitted.Load() || cancelCalls.Load() != 0 {
			t.Fatalf("动作不匹配的任务不得被取消或释放名额：app2=%v cancels=%d", app2Submitted.Load(), cancelCalls.Load())
		}
		close(allowMatch)
		select {
		case <-cancelSeen:
		case <-time.After(2 * time.Second):
			t.Fatal("匹配到原任务后未调用真实 CancelTask")
		}
		time.Sleep(35 * time.Millisecond)
		if app2Submitted.Load() {
			t.Fatal("真实 CancelTask 返回 running 未终态前不得放行 App2")
		}
		stateMu.Lock()
		firstState = pb.TaskState_TASK_STATE_CANCELLED
		stateMu.Unlock()
		select {
		case res := <-res2Ch:
			if res.err != nil || res.view.AppID != "2394010" || !res.view.Available {
				t.Fatalf("终态释放后 App2 应成功：%+v err=%v", res.view, res.err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("终态后未释放节点名额")
		}
		s.steamBranchCleanupWG.Wait()
		if cancelCalls.Load() != 1 {
			t.Fatalf("应仅取消匹配任务 1 次，实际 %d", cancelCalls.Load())
		}

		// 2) 经真实 instancewire.onNode 返回 nodes.ErrOffline（NotDispatched）：提交未派发，必须立即释放名额。
		var accessCalls atomic.Int32
		envBefore := envGets.Load()
		s.wire = instancewire.New(func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
			// 第 1 次 Capabilities、第 2 次 environment.get 成功，第 3 次 SubmitSteam 时节点离线未派发。
			if accessCalls.Add(1) == 3 {
				return nodes.ErrOffline
			}
			return steamBranchTestAccess(ctx, s, id, run, client)
		})
		lookupsBefore := keyLookups.Load()
		cancelsBefore := cancelCalls.Load()
		if _, err := s.SteamBranches(ctx, a, nodeID, "730", "", true); !errors.Is(err, nodes.ErrOffline) {
			t.Fatalf("期望 onNode 离线错误：%v", err)
		}
		if envGets.Load() != envBefore+1 || accessCalls.Load() != 3 {
			t.Fatalf("应已通过 Capabilities 与 environment.get 并在 SubmitSteam 阶段触发 NotDispatched：envGets=%d->%d accessCalls=%d", envBefore, envGets.Load(), accessCalls.Load())
		}
		start := time.Now()
		got, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true)
		if err != nil || !got.Available || got.AppID != "2394010" {
			t.Fatalf("真实 NotDispatched 后同节点应立即可用：%+v err=%v", got, err)
		}
		if elapsed := time.Since(start); elapsed >= 1*time.Second {
			t.Fatalf("真实 NotDispatched 应立即释放名额，实际耗时 %v", elapsed)
		}
		s.steamBranchCleanupWG.Wait()
		if keyLookups.Load() != lookupsBefore || cancelCalls.Load() != cancelsBefore {
			t.Fatalf("真实 NotDispatched 不得触发后台查找或取消：lookups=%d->%d cancels=%d->%d", lookupsBefore, keyLookups.Load(), cancelsBefore, cancelCalls.Load())
		}
	})
}

func TestSteamBranchesQueuedCancelRetriesAfterNotDispatched(t *testing.T) {
	ctx := t.Context()
	s, _, a, req := steamFixture(t)
	nodeID := req.NodeID
	s.steamBranchPoll = 5 * time.Millisecond
	s.steamBranchTimeout = 2 * time.Second
	s.steamBranchRemoteWindow = 5 * time.Second
	t.Cleanup(func() { s.steamBranchCleanupWG.Wait() })

	var (
		stateMu          sync.Mutex
		firstReqID       string
		firstTaskID      string
		firstState       = pb.TaskState_TASK_STATE_QUEUED
		taskReqs         = map[string]string{}
		nodeOffline      atomic.Bool
		offlineHits      atomic.Int32
		pluginNotReady   atomic.Bool
		cancelRPCs       atomic.Int32
		app2Submitted    atomic.Bool
		activeRemote     atomic.Int32
		peakRemote       atomic.Int32
		queuedObserved   = make(chan struct{})
		offlineObserved  = make(chan struct{})
		notReadyObserved = make(chan struct{})
		queuedOnce       sync.Once
		offlineOnce      sync.Once
		notReadyOnce     sync.Once
	)

	recordRemoteStart := func() {
		cur := activeRemote.Add(1)
		for {
			prev := peakRemote.Load()
			if cur <= prev || peakRemote.CompareAndSwap(prev, cur) {
				break
			}
		}
	}

	client := &agentclient.Client{
		Node:    steamBranchWireNodeStub{},
		Plugins: steamBranchWireInventoryStub{os: "linux"},
		Invoke: steamBranchWireInvokeStub(func(_ context.Context, r *pb.InvokeRequest) (*pb.InvokeReply, error) {
			switch r.GetAction() {
			case "environment.get":
				out, err := structpb.NewStruct(map[string]any{
					"ready":          true,
					"platform":       "linux",
					"imageId":        "sha256:local",
					"betaBranch":     true,
					"inspectAppInfo": true,
				})
				if err != nil {
					return nil, err
				}
				return &pb.InvokeReply{RequestId: r.GetRequestId(), Output: out}, nil
			case "branches.submit":
				app := r.GetInput().GetFields()["appId"].GetStringValue()
				taskID := operationID()
				recordRemoteStart()
				stateMu.Lock()
				taskReqs[taskID] = r.GetRequestId()
				if app == "105600" {
					firstReqID = r.GetRequestId()
					firstTaskID = taskID
				} else {
					app2Submitted.Store(true)
					activeRemote.Add(-1)
				}
				stateMu.Unlock()
				out, err := structpb.NewStruct(map[string]any{
					"task": map[string]any{
						"pluginId":  instancewire.Steam,
						"action":    "branches.list",
						"requestId": r.GetRequestId(),
						"taskId":    taskID,
					},
				})
				if err != nil {
					return nil, err
				}
				return &pb.InvokeReply{RequestId: r.GetRequestId(), Output: out}, nil
			default:
				return nil, status.Errorf(codes.Unimplemented, "unexpected action %s", r.GetAction())
			}
		}),
		Tasks: steamBranchWireTasksStub{
			get: func(_ context.Context, r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
				stateMu.Lock()
				req1, task1, st1 := firstReqID, firstTaskID, firstState
				reqForID := taskReqs[r.GetTaskId()]
				stateMu.Unlock()
				if r.GetTaskId() == task1 {
					if st1 == pb.TaskState_TASK_STATE_QUEUED {
						queuedOnce.Do(func() { close(queuedObserved) })
					}
					return &pb.TaskStatus{
						TaskId:    task1,
						PluginId:  instancewire.Steam,
						Action:    "branches.list",
						RequestId: req1,
						State:     st1,
					}, nil
				}
				out, err := structpb.NewStruct(map[string]any{
					"appId":         "2394010",
					"available":     true,
					"publicBuildId": "15000001",
					"branches": []any{
						map[string]any{"name": "public", "buildId": "15000001"},
					},
				})
				if err != nil {
					return nil, err
				}
				return &pb.TaskStatus{
					TaskId:    r.GetTaskId(),
					PluginId:  instancewire.Steam,
					Action:    "branches.list",
					RequestId: reqForID,
					State:     pb.TaskState_TASK_STATE_SUCCEEDED,
					Output:    out,
				}, nil
			},
			cancel: func(_ context.Context, r *pb.CancelTaskRequest) (*pb.TaskStatus, error) {
				stateMu.Lock()
				req1, task1 := firstReqID, firstTaskID
				stateMu.Unlock()
				if r.GetTaskId() != task1 {
					t.Errorf("取消了不匹配任务：%s (want %s)", r.GetTaskId(), task1)
				}
				n := cancelRPCs.Add(1)
				if pluginNotReady.Load() && n == 1 {
					notReadyOnce.Do(func() { close(notReadyObserved) })
					return nil, status.Error(codes.Unavailable, "plugin is not ready; call not dispatched")
				}
				stateMu.Lock()
				firstState = pb.TaskState_TASK_STATE_CANCELLED
				activeRemote.Add(-1)
				stateMu.Unlock()
				return &pb.TaskStatus{
					TaskId:    task1,
					PluginId:  instancewire.Steam,
					Action:    "branches.list",
					RequestId: req1,
					State:     pb.TaskState_TASK_STATE_CANCELLED,
				}, nil
			},
		},
	}

	s.wire = instancewire.New(func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
		if nodeOffline.Load() {
			if offlineHits.Add(1) >= 2 {
				offlineOnce.Do(func() { close(offlineObserved) })
			}
			return nodes.ErrOffline
		}
		return steamBranchTestAccess(ctx, s, id, run, client)
	})

	// 长部署期间分支查询处于 queued，最后等待者离开时节点短暂离线（instancewire.onNode 返回 NotDispatched）。
	ctx1, cancel1 := context.WithCancel(ctx)
	err1Ch := make(chan error, 1)
	go func() {
		_, err := s.SteamBranches(ctx1, a, nodeID, "105600", "", true)
		err1Ch <- err
	}()
	select {
	case <-queuedObserved:
	case <-time.After(2 * time.Second):
		t.Fatal("首个分支查询未进入 queued 状态")
	}

	nodeOffline.Store(true)
	pluginNotReady.Store(true)
	cancel1()
	select {
	case err := <-err1Ch:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("等待者取消应返回 Canceled：%v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("等待者取消未及时返回")
	}

	// 确认后台清理已遇到真实 onNode 离线（NotDispatched），但不能错误将 cancelDone 置为 true。
	select {
	case <-offlineObserved:
	case <-time.After(2 * time.Second):
		t.Fatal("后台清理未在节点离线时尝试取消/查询")
	}
	if cancelRPCs.Load() != 0 {
		t.Fatalf("节点离线期间 CancelTask 尚未派发，RPC 计数应为 0，实际 %d", cancelRPCs.Load())
	}

	// 恢复节点连接，但首个 CancelTask 仍返回插件未就绪（另一种 NotDispatched），随后必须再次重试直至取消终态。
	res2Ch := make(chan struct {
		view SteamBranchesView
		err  error
	}, 1)
	nodeOffline.Store(false)
	go func() {
		v, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true)
		res2Ch <- struct {
			view SteamBranchesView
			err  error
		}{v, err}
	}()

	select {
	case <-notReadyObserved:
	case <-time.After(2 * time.Second):
		t.Fatal("节点恢复后未重新调用 CancelTask（NotDispatched 被误判为 DefiniteRejection）")
	}
	select {
	case res := <-res2Ch:
		if res.err != nil || res.view.AppID != "2394010" || !res.view.Available {
			t.Fatalf("queued 任务重试取消终态后新查询应成功：%+v err=%v", res.view, res.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("CancelTask 在 NotDispatched 后未重试至终态并释放名额")
	}
	s.steamBranchCleanupWG.Wait()
	if cancelRPCs.Load() < 2 {
		t.Fatalf("plugin not ready 未派发后仍须重试 CancelTask，实际 RPC 次数 %d", cancelRPCs.Load())
	}
	if peakRemote.Load() != 1 {
		t.Fatalf("全过程同节点 SteamCMD 并发峰值必须为 1，实际 %d", peakRemote.Load())
	}
	if !app2Submitted.Load() {
		t.Fatal("原任务取消终态后应提交并完成 App2")
	}
	if _, ok := s.getSteamBranchPending(nodeID); ok {
		t.Fatal("原任务确认取消终态后不应残留待核查记录")
	}
}

func TestSteamBranchesTerminalUnknownPendingReconcile(t *testing.T) {
	ctx := t.Context()

	t.Run("TerminalUnknown有界清理未确认helperCleaned时保留待核查并拦截新查询直至reconcile确认", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		s.steamBranchRemoteWindow = 5 * time.Second
		s.steamBranchPoll = 5 * time.Millisecond

		var (
			mu             sync.Mutex
			firstTaskID    string
			reconcileMode  = "failed" // "failed" -> "uncleaned" -> "cleaned"
			reconcileTasks = map[string]instancewire.TaskResult{}
			reconcileCalls atomic.Int32
			app2Submits    atomic.Int32
		)

		w.submit = func(_ string, _ string, in map[string]any) (string, error) {
			app := in["appId"].(string)
			id := w.serve(app)
			mu.Lock()
			if app == "105600" {
				firstTaskID = id
			} else {
				app2Submits.Add(1)
			}
			mu.Unlock()
			return id, nil
		}
		w.submitAction = func(callCtx context.Context, node, plugin, action, requestID string, in map[string]any) (string, error) {
			if callCtx.Err() != nil {
				t.Errorf("operation.reconcile 必须使用未取消上下文：%v", callCtx.Err())
			}
			if _, ok := callCtx.Deadline(); !ok {
				t.Error("operation.reconcile 上下文必须有界")
			}
			mu.Lock()
			wantTaskID := firstTaskID
			mode := reconcileMode
			mu.Unlock()
			if node != nodeID || plugin != instancewire.Steam || action != "operation.reconcile" || !catalogRemoteID(requestID) || in["taskId"] != wantTaskID {
				t.Errorf("operation.reconcile 参数不符：node=%s plugin=%s action=%s req=%s input=%v wantTask=%s", node, plugin, action, requestID, in, wantTaskID)
			}
			reconcileCalls.Add(1)
			recID := operationID()
			var res instancewire.TaskResult
			switch mode {
			case "failed":
				res = instancewire.TaskResult{TaskID: recID, State: "unknown", TerminalUnknown: true, Message: "没有确认原 Steam helper 已清理"}
			case "uncleaned":
				res = instancewire.TaskResult{
					TaskID: recID,
					State:  "succeeded",
					Result: map[string]any{"originalTaskId": wantTaskID, "helperCleaned": false},
				}
			case "cleaned":
				res = instancewire.TaskResult{
					TaskID: recID,
					State:  "succeeded",
					Result: map[string]any{"originalTaskId": wantTaskID, "helperCleaned": true, "leaseReleased": false, "originalOutcome": "outcomeUnknown"},
				}
			}
			mu.Lock()
			reconcileTasks[recID] = res
			mu.Unlock()
			return recID, nil
		}
		w.task = func(_ context.Context, _, _, action, _, id string, _ int) (instancewire.TaskResult, error) {
			if action == "operation.reconcile" {
				mu.Lock()
				res, ok := reconcileTasks[id]
				mu.Unlock()
				if !ok {
					return instancewire.TaskResult{}, status.Error(codes.NotFound, "reconcile task not found")
				}
				return res, nil
			}
			mu.Lock()
			isFirst := id == firstTaskID
			mu.Unlock()
			if isFirst {
				return instancewire.TaskResult{TaskID: id, State: "unknown", TerminalUnknown: true, Message: "helper stop timed out"}, nil
			}
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.byTask[id], nil
		}

		// 1) App1 返回 TerminalUnknown，有界清理期间首次 operation.reconcile 未确认清理：
		//    清理协程必须立即退出（不挂死 5 秒），且登记节点待核查记录。
		start := time.Now()
		if _, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true); err == nil || !errors.Is(err, ErrConflict) {
			t.Fatalf("TerminalUnknown 应返回错误：%v", err)
		}
		s.steamBranchCleanupWG.Wait()
		if elapsed := time.Since(start); elapsed >= 1*time.Second {
			t.Fatalf("operation.reconcile 明确未确认清理时，清理协程应及时退出而非挂死，实际耗时 %v", elapsed)
		}
		if reconcileCalls.Load() != 1 {
			t.Fatalf("有界清理应尝试 1 次 operation.reconcile，实际 %d", reconcileCalls.Load())
		}
		pending, ok := s.getSteamBranchPending(nodeID)
		mu.Lock()
		wantFirst := firstTaskID
		mu.Unlock()
		if !ok || !pending.terminalUnknown || pending.taskID != wantFirst {
			t.Fatalf("清理未确认 helperCleaned 后必须保留待核查标记：ok=%v pending=%+v wantTask=%s", ok, pending, wantFirst)
		}

		// 2) 下次同节点切游戏发起查询（refresh=false），operation.reconcile 返回 helperCleaned=false：
		//    必须拒绝提交新 branches.submit、保留待核查标记，且不污染 App2 错误缓存。
		mu.Lock()
		reconcileMode = "uncleaned"
		mu.Unlock()
		_, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", false)
		if err == nil || !errors.Is(err, ErrConflict) || status.Code(err) != codes.Unavailable {
			t.Fatalf("reconcile 未返回 helperCleaned=true 时应拒绝新查询：%v", err)
		}
		if app2Submits.Load() != 0 {
			t.Fatalf("未确认 helperCleaned 前绝不能提交新 branches.submit，实际 %d", app2Submits.Load())
		}
		if reconcileCalls.Load() != 2 {
			t.Fatalf("下次查询前必须先调用 operation.reconcile，实际累计 %d", reconcileCalls.Load())
		}
		if _, ok := s.getSteamBranchPending(nodeID); !ok {
			t.Fatal("reconcile 未返回 helperCleaned=true 时必须保留待核查标记")
		}

		// 3) 再次切游戏发起查询，operation.reconcile 仍失败：继续拒绝且保留标记。
		mu.Lock()
		reconcileMode = "failed"
		mu.Unlock()
		if _, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", false); err == nil || !errors.Is(err, ErrConflict) || status.Code(err) != codes.Unavailable {
			t.Fatalf("reconcile 失败时应继续拒绝新查询：%v", err)
		}
		if app2Submits.Load() != 0 || reconcileCalls.Load() != 3 {
			t.Fatalf("reconcile 失败时不应提交新任务且必须重试核对：app2Submits=%d reconcileCalls=%d", app2Submits.Load(), reconcileCalls.Load())
		}
		if _, ok := s.getSteamBranchPending(nodeID); !ok {
			t.Fatal("reconcile 失败时必须保留待核查标记")
		}

		// 4) operation.reconcile 返回 helperCleaned=true 后（即使 refresh=false），清除标记并正常提交完成 App2。
		mu.Lock()
		reconcileMode = "cleaned"
		mu.Unlock()
		got, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", false)
		if err != nil || got.AppID != "2394010" || !got.Available || len(got.Branches) != 2 {
			t.Fatalf("reconcile 确认 helperCleaned=true 后应放行并完成新游戏查询：%+v err=%v", got, err)
		}
		if app2Submits.Load() != 1 || reconcileCalls.Load() != 4 {
			t.Fatalf("计数异常：app2Submits=%d reconcileCalls=%d", app2Submits.Load(), reconcileCalls.Load())
		}
		if _, ok := s.getSteamBranchPending(nodeID); ok {
			t.Fatal("reconcile 确认 helperCleaned=true 后必须清除待核查标记")
		}
	})

	t.Run("经真实instancewire验证TerminalUnknown异步operation.reconcile全流程", func(t *testing.T) {
		s, _, a, req := steamFixture(t)
		nodeID := req.NodeID
		s.steamBranchPoll = 5 * time.Millisecond
		s.steamBranchTimeout = 2 * time.Second
		s.steamBranchRemoteWindow = 5 * time.Second
		t.Cleanup(func() { s.steamBranchCleanupWG.Wait() })

		var (
			stateMu          sync.Mutex
			firstTaskID      string
			taskReqs         = map[string]string{}
			taskActions      = map[string]string{}
			reconcileCleaned atomic.Bool
			reconcileSubmits atomic.Int32
			app2Submits      atomic.Int32
			app3TaskID       string
		)

		client := &agentclient.Client{
			Node:    steamBranchWireNodeStub{},
			Plugins: steamBranchWireInventoryStub{os: "linux"},
			Invoke: steamBranchWireInvokeStub(func(_ context.Context, r *pb.InvokeRequest) (*pb.InvokeReply, error) {
				switch r.GetAction() {
				case "environment.get":
					out, err := structpb.NewStruct(map[string]any{
						"ready":          true,
						"platform":       "linux",
						"imageId":        "sha256:local",
						"betaBranch":     true,
						"inspectAppInfo": true,
					})
					if err != nil {
						return nil, err
					}
					return &pb.InvokeReply{RequestId: r.GetRequestId(), Output: out}, nil
				case "branches.submit":
					app := r.GetInput().GetFields()["appId"].GetStringValue()
					taskID := operationID()
					stateMu.Lock()
					taskReqs[taskID] = r.GetRequestId()
					taskActions[taskID] = "branches.list"
					switch app {
					case "105600":
						firstTaskID = taskID
					case "2394010":
						app2Submits.Add(1)
					case "730":
						app3TaskID = taskID
					}
					stateMu.Unlock()
					out, err := structpb.NewStruct(map[string]any{
						"task": map[string]any{
							"pluginId":  instancewire.Steam,
							"action":    "branches.list",
							"requestId": r.GetRequestId(),
							"taskId":    taskID,
						},
					})
					if err != nil {
						return nil, err
					}
					return &pb.InvokeReply{RequestId: r.GetRequestId(), Output: out}, nil
				case "operation.reconcile":
					if !catalogRemoteID(r.GetRequestId()) {
						t.Errorf("operation.reconcile 必须带有效 requestId：%q", r.GetRequestId())
					}
					targetTaskID := r.GetInput().GetFields()["taskId"].GetStringValue()
					stateMu.Lock()
					wantTaskID := firstTaskID
					if app3TaskID != "" {
						wantTaskID = app3TaskID
					}
					stateMu.Unlock()
					if targetTaskID != wantTaskID {
						t.Errorf("operation.reconcile taskId 不符：got=%s want=%s", targetTaskID, wantTaskID)
					}
					recTaskID := operationID()
					reconcileSubmits.Add(1)
					stateMu.Lock()
					taskReqs[recTaskID] = r.GetRequestId()
					taskActions[recTaskID] = "operation.reconcile"
					stateMu.Unlock()
					out, err := structpb.NewStruct(map[string]any{
						"taskId": recTaskID,
						"state":  "queued",
					})
					if err != nil {
						return nil, err
					}
					return &pb.InvokeReply{
						RequestId: r.GetRequestId(),
						Output:    out,
						Task: &pb.TaskStatus{
							TaskId:    recTaskID,
							PluginId:  instancewire.Steam,
							Action:    "operation.reconcile",
							RequestId: r.GetRequestId(),
							State:     pb.TaskState_TASK_STATE_QUEUED,
						},
					}, nil
				default:
					return nil, status.Errorf(codes.Unimplemented, "unexpected action %s", r.GetAction())
				}
			}),
			Tasks: steamBranchWireTasksStub{
				get: func(_ context.Context, r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
					id := r.GetTaskId()
					stateMu.Lock()
					reqID := taskReqs[id]
					action := taskActions[id]
					task1 := firstTaskID
					task3 := app3TaskID
					stateMu.Unlock()
					if action == "operation.reconcile" {
						if !reconcileCleaned.Load() {
							msg := "没有确认原 Steam helper 已清理"
							return &pb.TaskStatus{
								TaskId:    id,
								PluginId:  instancewire.Steam,
								Action:    "operation.reconcile",
								RequestId: reqID,
								State:     pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN,
								Error:     &msg,
							}, nil
						}
						orig := task1
						if task3 != "" {
							orig = task3
						}
						out, err := structpb.NewStruct(map[string]any{
							"originalTaskId":  orig,
							"helperCleaned":   true,
							"leaseReleased":   false,
							"originalOutcome": "outcomeUnknown",
						})
						if err != nil {
							return nil, err
						}
						return &pb.TaskStatus{
							TaskId:    id,
							PluginId:  instancewire.Steam,
							Action:    "operation.reconcile",
							RequestId: reqID,
							State:     pb.TaskState_TASK_STATE_SUCCEEDED,
							Output:    out,
						}, nil
					}
					if id == task1 || (task3 != "" && id == task3) {
						msg := "stop helper timeout"
						return &pb.TaskStatus{
							TaskId:    id,
							PluginId:  instancewire.Steam,
							Action:    "branches.list",
							RequestId: reqID,
							State:     pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN,
							Error:     &msg,
						}, nil
					}
					out, err := structpb.NewStruct(map[string]any{
						"appId":         "2394010",
						"available":     true,
						"publicBuildId": "15000001",
						"branches":      []any{map[string]any{"name": "public", "buildId": "15000001"}},
					})
					if err != nil {
						return nil, err
					}
					return &pb.TaskStatus{
						TaskId:    id,
						PluginId:  instancewire.Steam,
						Action:    "branches.list",
						RequestId: reqID,
						State:     pb.TaskState_TASK_STATE_SUCCEEDED,
						Output:    out,
					}, nil
				},
			},
		}

		s.wire = instancewire.New(func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
			return steamBranchTestAccess(ctx, s, id, run, client)
		})

		// 1) 首次清理期间 operation.reconcile 返回 OutcomeUnknown -> 保留待核查并拦截 App2。
		if _, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true); err == nil || !errors.Is(err, ErrConflict) {
			t.Fatalf("期望 TerminalUnknown 报错：%v", err)
		}
		s.steamBranchCleanupWG.Wait()
		if _, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", false); err == nil || !errors.Is(err, ErrConflict) || status.Code(err) != codes.Unavailable {
			t.Fatalf("真实 instancewire 下未确认 helperCleaned 必须拦截新查询：%v", err)
		}
		if app2Submits.Load() != 0 || reconcileSubmits.Load() != 2 {
			t.Fatalf("计数异常：app2Submits=%d reconcileSubmits=%d", app2Submits.Load(), reconcileSubmits.Load())
		}

		// 2) operation.reconcile 恢复返回 helperCleaned=true -> 清除标记并放行 App2。
		reconcileCleaned.Store(true)
		got, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", false)
		if err != nil || got.AppID != "2394010" || !got.Available {
			t.Fatalf("真实 instancewire 核对成功后 App2 应查询成功：%+v err=%v", got, err)
		}
		if app2Submits.Load() != 1 || reconcileSubmits.Load() != 3 {
			t.Fatalf("计数异常：app2Submits=%d reconcileSubmits=%d", app2Submits.Load(), reconcileSubmits.Load())
		}
		if _, ok := s.getSteamBranchPending(nodeID); ok {
			t.Fatal("核对成功后不应保留待核查记录")
		}

		// 3) 有界清理期间 operation.reconcile 首次即确认 helperCleaned=true -> 干净释放且不留待核查。
		if _, err := s.SteamBranches(ctx, a, nodeID, "730", "", true); err == nil || !errors.Is(err, ErrConflict) {
			t.Fatalf("期望 730 TerminalUnknown 报错：%v", err)
		}
		s.steamBranchCleanupWG.Wait()
		if _, ok := s.getSteamBranchPending(nodeID); ok {
			t.Fatal("有界清理期间 operation.reconcile 已确认 helperCleaned=true 时不得残留待核查")
		}
		if reconcileSubmits.Load() != 4 {
			t.Fatalf("有界清理应发起 1 次 operation.reconcile，实际累计 %d", reconcileSubmits.Load())
		}
	})

	t.Run("清理窗口到期时任务仍running保留待核查并在下次查询先CancelTask拒绝并行提交", func(t *testing.T) {
		s, w, a, nodeID, _ := steamBranchFixture(t)
		s.steamBranchTimeout = 25 * time.Millisecond
		s.steamBranchRemoteWindow = 60 * time.Millisecond
		s.steamBranchPoll = 5 * time.Millisecond

		var (
			mu            sync.Mutex
			firstTaskID   string
			firstState    = "running"
			offline       atomic.Bool
			cancelCalls   atomic.Int32
			app2Submitted atomic.Bool
		)

		w.submit = func(_ string, _ string, in map[string]any) (string, error) {
			app := in["appId"].(string)
			id := w.serve(app)
			mu.Lock()
			if app == "105600" {
				firstTaskID = id
			} else {
				app2Submitted.Store(true)
			}
			mu.Unlock()
			return id, nil
		}
		w.read = func(id string, _ int) (instancewire.TaskResult, error) {
			mu.Lock()
			isFirst := id == firstTaskID
			st := firstState
			mu.Unlock()
			if isFirst {
				if offline.Load() {
					return instancewire.TaskResult{}, nodes.ErrOffline
				}
				if st == "running" {
					return instancewire.TaskResult{TaskID: id, State: "running"}, nil
				}
				return instancewire.TaskResult{TaskID: id, State: "failed", Cancelled: true}, nil
			}
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.byTask[id], nil
		}
		w.cancel = func(_ context.Context, _, _, _, _, id string) (instancewire.TaskResult, error) {
			if offline.Load() {
				return instancewire.TaskResult{}, status.Error(codes.Unavailable, "plugin is not ready; call not dispatched")
			}
			cancelCalls.Add(1)
			return instancewire.TaskResult{TaskID: id, State: "running"}, nil
		}

		// App1 超时退出后，清理期间节点离线导致 cleanupCtx 到期仍未确认终态。
		offline.Store(false)
		_, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true)
		if err == nil || !errors.Is(err, ErrConflict) {
			t.Fatalf("超时查询应返回冲突超时错误：%v", err)
		}
		offline.Store(true)
		s.steamBranchCleanupWG.Wait()
		if _, ok := s.getSteamBranchPending(nodeID); !ok {
			t.Fatal("清理到期未确认终态必须保留待核查记录")
		}

		// 节点恢复但原任务仍在 running：下次查询前必须尝试 CancelTask 且拒绝提交新任务。
		offline.Store(false)
		s.steamBranchTimeout = 2 * time.Second
		beforeCancels := cancelCalls.Load()
		_, err = s.SteamBranches(ctx, a, nodeID, "2394010", "", false)
		if err == nil || !errors.Is(err, ErrConflict) || status.Code(err) != codes.Unavailable || !strings.Contains(err.Error(), "仍在停止中") {
			t.Fatalf("原任务仍 running 时应返回仍在停止中的 Unavailable 错误：%v", err)
		}
		if app2Submitted.Load() {
			t.Fatal("原任务仍在 running 时绝不能提交新 branches.submit")
		}
		if cancelCalls.Load() <= beforeCancels {
			t.Fatalf("下次查询前应对仍 running 的原任务再次调用 CancelTask：before=%d after=%d", beforeCancels, cancelCalls.Load())
		}
		if _, ok := s.getSteamBranchPending(nodeID); !ok {
			t.Fatal("原任务仍 running 时必须保留待核查记录")
		}

		// 原任务进入终态后，下次查询清除待核查并成功完成 App2。
		mu.Lock()
		firstState = "cancelled"
		mu.Unlock()
		got, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", false)
		if err != nil || got.AppID != "2394010" || !got.Available {
			t.Fatalf("原任务确认终态后 App2 应成功：%+v err=%v", got, err)
		}
		if _, ok := s.getSteamBranchPending(nodeID); ok {
			t.Fatal("原任务终态后必须清除待核查记录")
		}
	})

	t.Run("非Linux或不支持operation.reconcile的节点在TerminalUnknown不死锁且running仍需确认停止", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			os   string
		}{
			{name: "Windows节点", os: "windows"},
			{name: "不支持reconcile的旧Linux节点", os: "linux"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				s, w, a, nodeID, _ := steamBranchFixture(t)
				s.steamBranchRemoteWindow = 40 * time.Millisecond
				s.steamBranchPoll = 5 * time.Millisecond
				w.c = steamBranchCaps(t, tc.os, false)
				w.call = steamBranchEnvironment(&w.c.OS)
				if tc.os == "windows" {
					node, err := s.db.Node(ctx, nodeID)
					if err != nil {
						t.Fatal(err)
					}
					node.SteamCMDDirectory = `C:\SteamCMD`
					if err := s.db.UpdateNode(ctx, node); err != nil {
						t.Fatal(err)
					}
				}

				var (
					mu             sync.Mutex
					firstTaskID    string
					reconcileCalls atomic.Int32
				)
				w.submit = func(_ string, _ string, in map[string]any) (string, error) {
					id := w.serve(in["appId"].(string))
					if in["appId"] == "105600" {
						mu.Lock()
						firstTaskID = id
						mu.Unlock()
					}
					return id, nil
				}
				w.submitAction = func(_ context.Context, _, _, action, _ string, _ map[string]any) (string, error) {
					if action == "operation.reconcile" {
						reconcileCalls.Add(1)
					}
					return "", status.Error(codes.Unimplemented, "unsupported")
				}
				w.read = func(id string, _ int) (instancewire.TaskResult, error) {
					mu.Lock()
					isFirst := id == firstTaskID
					mu.Unlock()
					if isFirst {
						return instancewire.TaskResult{TaskID: id, State: "unknown", TerminalUnknown: true}, nil
					}
					w.mu.Lock()
					defer w.mu.Unlock()
					return w.byTask[id], nil
				}

				if _, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true); err == nil || !errors.Is(err, ErrConflict) {
					t.Fatalf("期望 TerminalUnknown 报错：%v", err)
				}
				s.steamBranchCleanupWG.Wait()
				if reconcileCalls.Load() != 0 {
					t.Fatalf("不支持 operation.reconcile 的节点不得调用它，实际 %d", reconcileCalls.Load())
				}
				// 不应死锁：清理窗口结束后可正常查询新游戏。
				got, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true)
				if err != nil || got.AppID != "2394010" || !got.Available {
					t.Fatalf("不支持 operation.reconcile 的节点在 TerminalUnknown 后不得死锁：%+v err=%v", got, err)
				}
			})
		}
	})
}

func TestSteamBranchesStaleRegistrationPreservesNewPending(t *testing.T) {
	s, w, a, nodeID, _ := steamBranchFixture(t)
	ctx := t.Context()
	node, err := s.db.Node(ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}

	// 旧登记已查到环境，在返回结果、申请节点名额前暂停。
	ready, resume := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(resume) })
	defer unblock()
	environment := w.call
	var first atomic.Bool
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		env, err := environment(action, key, in)
		if first.CompareAndSwap(false, true) {
			close(ready)
			<-resume
		}
		return env, err
	}
	taskID := operationID()
	w.submit = func(string, string, map[string]any) (string, error) {
		return taskID, nil
	}
	var reconciles atomic.Int32
	w.submitAction = func(_ context.Context, _, _, action, _ string, in map[string]any) (string, error) {
		if action != "operation.reconcile" || in["taskId"] != taskID {
			t.Errorf("应核查新登记的原任务，实际 %s %v", action, in)
		}
		reconciles.Add(1)
		return operationID(), nil
	}
	w.read = func(id string, _ int) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{TaskID: id, State: "unknown", TerminalUnknown: true}, nil
	}

	old := make(chan error, 1)
	go func() {
		_, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true)
		old <- err
	}()
	select {
	case <-ready:
	case <-time.After(2 * time.Second):
		t.Fatal("旧登记未完成环境查询")
	}
	if err := s.db.RemoveNode(ctx, nodeID); err != nil {
		t.Fatal(err)
	}
	if err := s.db.AddNode(ctx, node, time.Now()); err != nil {
		t.Fatal(err)
	}
	current, err := s.db.Node(ctx, nodeID)
	if err != nil || current.Registration == node.Registration {
		t.Fatalf("重新登记失败：%v", err)
	}
	if _, err := s.SteamBranches(ctx, a, nodeID, "105600", "", true); !errors.Is(err, ErrConflict) {
		t.Fatalf("新登记任务终态未知应返回冲突：%v", err)
	}
	s.steamBranchCleanupWG.Wait()
	pending, ok := s.getSteamBranchPending(nodeID)
	if !ok || pending.registration != current.Registration || pending.taskID != taskID || !pending.terminalUnknown || reconciles.Load() != 1 {
		t.Fatalf("新登记未留下待核查任务：%+v", pending)
	}

	unblock()
	if err := <-old; !errors.Is(err, instancewire.ErrRegistrationChanged) || !errors.Is(err, ErrConflict) {
		t.Fatalf("旧查询应报告登记变化：%v", err)
	}
	if got, ok := s.getSteamBranchPending(nodeID); !ok || got != pending || w.submits != 1 {
		t.Fatalf("旧查询不得提交或修改新登记记录：submits=%d pending=%+v", w.submits, got)
	}
	if _, err := s.SteamBranches(ctx, a, nodeID, "2394010", "", true); !isSteamBranchPendingError(err) {
		t.Fatalf("清理未确认时应拦截新查询：%v", err)
	}
	if reconciles.Load() != 2 || w.submits != 1 {
		t.Fatalf("应重试原任务核查且不提交新任务：reconciles=%d submits=%d", reconciles.Load(), w.submits)
	}
}

type fastFetcherFunc func(context.Context, []uint32) (map[uint32]steampics.AppBranches, error)

func (f fastFetcherFunc) FetchApps(ctx context.Context, ids []uint32) (map[uint32]steampics.AppBranches, error) {
	return f(ctx, ids)
}

func TestSteamCMSharedCacheAndRefresh(t *testing.T) {
	s, w, a, node, advance := steamBranchFixture(t)
	ctx := t.Context()
	other := store.Node{ID: "another", Name: "second", Endpoint: "localhost:14945", Token: "test"}
	if err := s.db.AddNode(ctx, other, time.Now()); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	release := make(chan struct{})
	started := make(chan struct{})
	s.SetSteamBranchFastFetcher(fastFetcherFunc(func(ctx context.Context, ids []uint32) (map[uint32]steampics.AppBranches, error) {
		n := calls.Add(1)
		if n == 2 {
			close(started)
			select {
			case <-release:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		build := []string{"", "old", "new", "forced"}[n]
		return map[uint32]steampics.AppBranches{90: {PublicBuildID: build, Branches: []steampics.Branch{{Name: "public", BuildID: build}}}}, nil
	}))
	check := func(id, build string, refresh, cached bool) {
		t.Helper()
		v, err := s.SteamBranches(ctx, a, id, "90", "", refresh)
		if err != nil || v.NodeID != id || v.Cached != cached || !v.Supported || !v.Available || v.PublicBuildID != build || v.Branches[0].Name != "public" {
			t.Fatalf("%+v %v", v, err)
		}
		v.Branches[0].Name = "changed"
	}
	check(node, "old", false, false)
	check(other.ID, "old", false, true)
	advance(11 * time.Minute)
	check(node, "old", false, true)
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("no SWR")
	}
	check(other.ID, "old", false, true)
	f := s.steamBranchFast
	f.mu.Lock()
	flight := f.flights[90]
	f.mu.Unlock()
	close(release)
	<-flight.done
	check(node, "new", false, true)
	check(node, "forced", true, false)
	if calls.Load() != 3 || w.calls.Load() != 0 {
		t.Fatal("unexpected fetch count")
	}
	if err := s.db.SetNodeMaintenance(ctx, node, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SteamBranches(ctx, a, node, "90", "", false); !errors.Is(err, store.ErrNodeMaintenance) {
		t.Fatal(err)
	}
}

func TestSteamBranchesCMFallback(t *testing.T) {
	for _, mode := range []string{"network", "malformed", "unknown", "denied", "bothDenied"} {
		t.Run(mode, func(t *testing.T) {
			s, w, a, node, advance := steamBranchFixture(t)
			var calls atomic.Int32
			s.SetSteamBranchFastFetcher(fastFetcherFunc(func(context.Context, []uint32) (map[uint32]steampics.AppBranches, error) {
				calls.Add(1)
				if mode == "malformed" {
					return map[uint32]steampics.AppBranches{}, errors.New("invalid Steam CM payload")
				}
				if mode == "network" {
					return nil, errors.New("offline")
				}
				return map[uint32]steampics.AppBranches{90: {Unknown: mode == "unknown", AnonymousDenied: mode == "denied" || mode == "bothDenied"}}, nil
			}))
			if mode == "bothDenied" {
				w.read = func(id string, _ int) (instancewire.TaskResult, error) {
					return instancewire.TaskResult{TaskID: id, State: "succeeded", Result: map[string]any{"appId": "90", "available": false, "reason": "anonymousAppInfoDenied"}}, nil
				}
			}
			for i := range 3 {
				if i == 2 {
					advance(31 * time.Second)
				}
				v, err := s.SteamBranches(t.Context(), a, node, "90", "", false)
				if err != nil {
					t.Fatal(err)
				}
				if mode == "bothDenied" {
					if v.Available || v.Fallback != "manual" || v.Reason != "anonymousAppInfoDenied" || w.calls.Load() != 1 {
						t.Fatal(v)
					}
				} else if !v.Available || v.PublicBuildID != "15000001" || w.calls.Load() != 1 {
					t.Fatal(v)
				}
			}
			if calls.Load() != 2 {
				t.Fatal(calls.Load())
			}
		})
	}
}

func TestSteamCMCatalogPrefetch(t *testing.T) {
	s, w, a, node, _ := steamBranchFixture(t)
	w.c.SteamBranchesQuery = false
	w.c.Architecture = "x86_64"
	var calls atomic.Int32
	started := make(chan []uint32, 1)
	release := make(chan struct{})
	s.SetSteamBranchFastFetcher(fastFetcherFunc(func(ctx context.Context, ids []uint32) (map[uint32]steampics.AppBranches, error) {
		calls.Add(1)
		started <- ids
		select {
		case <-release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		out := map[uint32]steampics.AppBranches{}
		for _, id := range ids {
			out[id] = steampics.AppBranches{PublicBuildID: "warm"}
		}
		return out, nil
	}))
	for range 2 {
		c, err := s.SteamCatalog(t.Context(), a, node, "")
		if err != nil || !c.Ready || !c.SupportsBranchLookup {
			t.Fatalf("%v %+v", err, c.Blockers)
		}
	}
	select {
	case ids := <-started:
		seen := map[uint32]bool{}
		for _, id := range ids {
			if seen[id] {
				t.Fatal("duplicate", id)
			}
			seen[id] = true
		}
		if len(seen) < 2 {
			t.Fatal(ids)
		}
		f := s.steamBranchFast
		f.mu.Lock()
		flight := f.flights[ids[0]]
		f.mu.Unlock()
		close(release)
		<-flight.done
		f.mu.Lock()
		defer f.mu.Unlock()
		if calls.Load() != 1 || len(f.entries) != len(ids) || f.entries[ids[0]].app.PublicBuildID != "warm" {
			t.Fatal("prefetch failed")
		}
	case <-time.After(time.Second):
		t.Fatal("missing prefetch")
	}
}

func TestSteamBranchesCMNodeRefreshInvalidatesOldBuild(t *testing.T) {
	s, w, a, node, _ := steamBranchFixture(t)
	var calls atomic.Int32
	s.SetSteamBranchFastFetcher(fastFetcherFunc(func(context.Context, []uint32) (map[uint32]steampics.AppBranches, error) {
		if calls.Add(1) == 1 {
			return map[uint32]steampics.AppBranches{90: {PublicBuildID: "old"}}, nil
		}
		return nil, context.DeadlineExceeded
	}))
	for i, want := range []string{"old", "15000001", "15000001"} {
		v, err := s.SteamBranches(t.Context(), a, node, "90", "", i == 1)
		if err != nil || v.PublicBuildID != want || v.Cached != (i == 2) {
			t.Fatalf("query %d: %+v err=%v", i, v, err)
		}
	}
	if calls.Load() != 2 || w.calls.Load() != 1 {
		t.Fatalf("CM=%d node=%d", calls.Load(), w.calls.Load())
	}
}

func TestSteamBranchesCMRechecksNode(t *testing.T) {
	for _, mode := range []string{"registration", "maintenance"} {
		for _, hit := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/hit=%t", mode, hit), func(t *testing.T) {
				s, w, a, id, _ := steamBranchFixture(t)
				ctx := t.Context()
				node, err := s.db.Node(ctx, id)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := s.SteamBranches(ctx, a, id, "90", "", false); err != nil {
					t.Fatal(err)
				}
				started, release := make(chan struct{}), make(chan struct{})
				unblock := sync.OnceFunc(func() { close(release) })
				defer unblock()
				s.SetSteamBranchFastFetcher(fastFetcherFunc(func(ctx context.Context, _ []uint32) (map[uint32]steampics.AppBranches, error) {
					close(started)
					select {
					case <-release:
					case <-ctx.Done():
						return nil, ctx.Err()
					}
					return map[uint32]steampics.AppBranches{90: {Unknown: !hit}}, nil
				}))
				result := make(chan error, 1)
				go func() { _, err := s.SteamBranches(ctx, a, id, "90", "", false); result <- err }()
				select {
				case <-started:
				case <-time.After(2 * time.Second):
					t.Fatal("CM did not start")
				}
				if mode == "maintenance" {
					if err := s.db.SetNodeMaintenance(ctx, id, true); err != nil {
						t.Fatal(err)
					}
				} else {
					if err := s.db.RemoveNode(ctx, id); err != nil {
						t.Fatal(err)
					}
					if err := s.db.AddNode(ctx, node, time.Now()); err != nil {
						t.Fatal(err)
					}
				}
				unblock()
				err = <-result
				if mode == "maintenance" {
					if !errors.Is(err, store.ErrNodeMaintenance) {
						t.Fatal(err)
					}
				} else if !errors.Is(err, ErrConflict) || !errors.Is(err, instancewire.ErrRegistrationChanged) {
					t.Fatal(err)
				}
				if w.calls.Load() != 1 {
					t.Fatal(w.calls.Load())
				}
			})
		}
	}
}

func TestSteamBranchesCMLateResponseAfterNodeRefresh(t *testing.T) {
	s, _, _, _, _ := steamBranchFixture(t)
	s.SetSteamBranchFastFetcher(fastFetcherFunc(func(context.Context, []uint32) (map[uint32]steampics.AppBranches, error) {
		return map[uint32]steampics.AppBranches{90: {PublicBuildID: "old"}}, nil
	}))
	f := s.steamBranchFast
	f.mu.Lock()
	flight, _ := f.reserve(90)
	f.mu.Unlock()
	f.invalidate("90", s.now())
	s.fetchFast([]uint32{90}, fastBudget)
	if !flight.app.Unknown || f.entries[90].app.PublicBuildID != "" || !s.now().Before(f.entries[90].retryAfter) {
		t.Fatalf("late CM response: %+v entry=%+v", flight.app, f.entries[90])
	}
}

func TestSteamBranchesCMAnonymousDeniedRefreshInvalidatesOldBuild(t *testing.T) {
	s, w, a, node, _ := steamBranchFixture(t)
	var calls atomic.Int32
	s.SetSteamBranchFastFetcher(fastFetcherFunc(func(context.Context, []uint32) (map[uint32]steampics.AppBranches, error) {
		if calls.Add(1) == 1 {
			return map[uint32]steampics.AppBranches{90: {PublicBuildID: "old"}}, nil
		}
		return map[uint32]steampics.AppBranches{90: {AnonymousDenied: true}}, nil
	}))
	w.read = func(id string, _ int) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{TaskID: id, State: "succeeded", Result: map[string]any{"appId": "90", "available": false, "reason": "anonymousAppInfoDenied"}}, nil
	}
	v, err := s.SteamBranches(t.Context(), a, node, "90", "", false)
	if err != nil || !v.Available || v.PublicBuildID != "old" {
		t.Fatalf("initial CM result: %+v err=%v", v, err)
	}
	for _, refresh := range []bool{true, false} {
		v, err := s.SteamBranches(t.Context(), a, node, "90", "", refresh)
		if err != nil || v.Cached != !refresh || v.Available || v.Fallback != "manual" || v.Reason != "anonymousAppInfoDenied" || v.PublicBuildID != "" {
			t.Fatalf("refresh=%t: %+v err=%v", refresh, v, err)
		}
	}
	if calls.Load() != 2 || w.calls.Load() != 1 {
		t.Fatalf("CM=%d node=%d", calls.Load(), w.calls.Load())
	}
}
