package instances

import (
	"context"
	"errors"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

type templateBootInventory struct {
	pb.PluginManagementServiceClient
	os string
}

func (n templateBootInventory) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	return &pb.PluginInventory{NodeTarget: &pb.PluginTarget{Os: n.os, Arch: "amd64"}}, nil
}

func TestTemplateFirstCreateFromRealNodeID(t *testing.T) {
	for _, tc := range []struct{ os, base string }{{"linux", "/srv/grant"}, {"windows", `D:\games`}} {
		t.Run(tc.os, func(t *testing.T) {
			ctx := t.Context()
			s, _, _, _ := newLifecycle(t)
			a, _ := lifecycleAdmin(t, s)
			reportID := operationID()
			nodeID := strings.ReplaceAll(reportID, "-", "")
			if err := s.db.AddNode(ctx, store.Node{ID: nodeID, Name: "模板节点"}, s.now()); err != nil {
				t.Fatal(err)
			}
			n, err := s.db.Node(ctx, nodeID)
			if err != nil {
				t.Fatal(err)
			}
			in := TemplateNewInput{RequestID: operationID(), Name: "空模板"}
			in2 := TemplateNewInput{RequestID: operationID(), Name: "第二个空模板"}
			space := catalogJoin(tc.os, tc.base, templateNamespace)
			root := catalogJoin(tc.os, space, nodeID)
			leaf := catalogJoin(tc.os, root, in.RequestID)
			leaf2 := catalogJoin(tc.os, root, in2.RequestID)
			fileQueried, created := 0, []string{}
			exists := map[string]bool{tc.base: true}
			enter, release := make(chan struct{}), make(chan struct{})
			blocked := false
			badRootReply := tc.os == "linux"
			probe := cloneProbes(t)
			invoke := cloneCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
				input := req.GetInput().AsMap()
				path, view := str(input, "path"), str(input, "view")
				out := map[string]any{"nodeId": reportID}
				switch req.GetAction() {
				case templateDirectoryCapabilities:
					out["generation"], out["cloneRequireFiles"], out["bindingVersion"] = cloneGeneration, true, 1
				case "file.resolveDirectory", templateCreateDir:
					if view == "file" {
						if tc.os != "linux" || path != "/" || req.GetAction() != "file.resolveDirectory" {
							t.Fatalf("非法文件视图：%s %s", view, path)
						}
						fileQueried++
						path = tc.base
						if badRootReply {
							out["nodeId"] = uuid.NewString()
						}
					}
					if req.GetAction() == templateCreateDir {
						parent, _, ok := catalogSplit(tc.os, path)
						if !ok || exists[path] || !exists[parent] || !reflect.DeepEqual(input["expectedTargetParentProof"], templateTestProof(parent)) {
							t.Fatalf("新目录必须用现存父目录的对象证明且不认领同名对象：%v", input)
						}
						if path == space && !blocked {
							blocked = true
							close(enter)
							select {
							case <-release:
							case <-ctx.Done():
								return nil, ctx.Err()
							}
						}
						exists[path] = true
						created = append(created, path)
					} else if !exists[path] {
						return nil, status.Error(codes.NotFound, "目录不存在")
					}
					file := path
					if tc.os == "linux" {
						file = "/" + strings.TrimPrefix(strings.TrimPrefix(path, tc.base), "/")
					}
					out["binding"] = map[string]any{"hostPath": path, "filePath": file, "generation": cloneGeneration, "proof": templateTestProof(path), "canRemove": path != tc.base}
				default:
					return probe(req)
				}
				output, err := structpb.NewStruct(out)
				return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: output}, err
			})
			s.wire = instancewire.New(func(_ context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
				if id != nodeID {
					t.Fatalf("调用不属于原节点：%s", id)
				}
				return run(n, &agentclient.Client{Node: cloneCapsNode{}, Plugins: templateBootInventory{os: tc.os}, Invoke: invoke})
			})
			_, err = s.CreateEmptyInstanceTemplate(ctx, a, nodeID, in)
			message := "Windows 节点未设置绝对的实例目录起点"
			if tc.os == "linux" {
				message = "节点目录回执的节点、路径、文件授权或对象身份不符"
			}
			if err == nil || !strings.Contains(err.Error(), message) || len(created) != 0 {
				t.Fatalf("配置缺失或授权根回执串号不创建目录：%v %v", err, created)
			}
			if _, err := s.Operation(ctx, a, in.RequestID); !errors.Is(err, ErrNotFound) {
				t.Fatalf("预检拒绝不能留下异步任务：%v", err)
			}
			if tc.os == "windows" {
				if err := s.setBase(ctx, nodeID, tc.base); err != nil {
					t.Fatal(err)
				}
			}
			badRootReply = false
			type result struct {
				view OperationView
				err  error
			}
			first := make(chan result, 1)
			go func() {
				v, err := s.CreateEmptyInstanceTemplate(ctx, a, nodeID, in)
				first <- result{v, err}
			}()
			select {
			case r := <-first:
				t.Fatalf("首次创建未到达节点根初始化：%+v", r)
			case <-enter:
			}
			second := make(chan result, 1)
			go func() {
				v, err := s.CreateEmptyInstanceTemplate(ctx, a, nodeID, in2)
				second <- result{v, err}
			}()
			deadline := time.Now().Add(3 * time.Second)
			for {
				s.lockMu.Lock()
				waiting := s.locks["dirs:"+nodeID].refs == 2
				s.lockMu.Unlock()
				if waiting {
					break
				}
				if time.Now().After(deadline) {
					close(release)
					t.Fatal("第二次创建未与首次初始化竞争同一节点目录锁")
				}
				runtime.Gosched()
			}
			close(release)
			for i, ch := range []chan result{first, second} {
				r, expected := <-ch, []TemplateNewInput{in, in2}[i]
				if r.err != nil || r.view.ID != expected.RequestID || r.view.Status != opPending {
					t.Fatalf("请求未按原号受理：%+v", r)
				}
			}
			for _, req := range []TemplateNewInput{in, in2} {
				row, err := s.readOperation(ctx, req.RequestID)
				if err != nil || row.TemplatePlan.Root.Path != root {
					t.Fatalf("持久计划必须引用同一原节点根：%+v %v", row.TemplatePlan, err)
				}
				if err := s.advanceTemplateOperation(ctx, row); err != nil {
					t.Fatal(err)
				}
				v, err := s.CreateEmptyInstanceTemplate(ctx, a, nodeID, req)
				if err != nil || v.Status != opCompleted || v.TemplateID != req.RequestID {
					t.Fatalf("重复提交同一原请求只读回完成回执：%+v %v", v, err)
				}
			}
			if !reflect.DeepEqual(created, []string{space, root, leaf, leaf2}) || tc.os == "linux" && fileQueried != 2 {
				t.Fatalf("两次创建必须只初始化一次固定根，后续按宿主路径核对：%v（文件根查询 %d 次）", created, fileQueried)
			}
		})
	}
}

func templateTestProof(path string) map[string]any {
	return map[string]any{"identity": "inode:" + path, "birth": "1"}
}
