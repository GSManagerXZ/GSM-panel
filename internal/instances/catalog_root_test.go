package instances

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type catalogRootsWire struct {
	*catalogTestWire
	roots map[string]string
}

func (w *catalogRootsWire) Call(_ context.Context, node, _, action, _ string, in map[string]any) (map[string]any, error) {
	if action != "file.resolveDirectory" || in["path"] != "/" || in["view"] != "file" {
		return nil, errors.New("错误的授权根查询")
	}
	return map[string]any{"nodeId": node, "binding": map[string]any{"filePath": "/", "hostPath": w.roots[node], "generation": w.c.DirectoryGeneration, "proof": map[string]any{"identity": node}, "canRemove": false}}, nil
}

func TestCatalogRootOptionsIsolateNodesAndPreserveWindows(t *testing.T) {
	s, original, actor, in := catalogFixture(t)
	original.c.DirectoryBinding, original.c.DirectoryGeneration, original.c.FileRoot = true, "root-1", "/"
	second := store.Node{ID: uuid.NewString(), Name: "第二节点"}
	if err := s.db.AddNode(t.Context(), second, s.now()); err != nil {
		t.Fatal(err)
	}
	w := &catalogRootsWire{original, map[string]string{in.NodeID: "/srv/one", second.ID: "/srv/two"}}
	s.wire = w
	for _, node := range []string{in.NodeID, second.ID} {
		options, err := s.Options(t.Context(), actor, node)
		if err != nil || options.NodeID != node || options.BasePath != w.roots[node] || options.HostBasePath != w.roots[node] || options.SuggestedPath != w.roots[node]+"/"+options.RequestID || options.SuggestedFilePath != "/"+options.RequestID || options.DirectoryGeneration != "root-1" {
			t.Fatal(options, err)
		}
		body, err := json.Marshal(options)
		if err != nil || !strings.Contains(string(body), `"directoryGeneration":"root-1"`) || !strings.Contains(string(body), `"hostBasePath":"`+w.roots[node]+`"`) || !strings.Contains(string(body), `"suggestedFilePath":"/`+options.RequestID+`"`) {
			t.Fatal(string(body), err)
		}
	}
	original.c.OS = "windows"
	if err := s.db.SetInstanceBase(t.Context(), in.NodeID, `D:\games`); err != nil {
		t.Fatal(err)
	}
	options, err := s.Options(t.Context(), actor, in.NodeID)
	if err != nil || options.BasePath != `D:\games` || options.SuggestedPath != `D:\games\`+options.RequestID || options.HostBasePath != "" || options.SuggestedFilePath != "" || options.DirectoryGeneration != "" {
		t.Fatal("Windows 不应使用 Linux 映射", options, err)
	}
}

func TestCatalogCreateFileViewNewDirectoryUsesHostForExecution(t *testing.T) {
	for _, mode := range []string{"native", "docker"} {
		t.Run(mode, func(t *testing.T) {
			s, w, actor, in := catalogFixture(t)
			w.c.DirectoryBinding, w.c.DirectoryGeneration = true, "root-1"
			in.Mode, in.WorkDir, in.DirectoryView, in.DirectoryGeneration, in.CreateDirectory = mode, "/new", "file", "root-1", true
			if mode == "docker" {
				w.c.Modes, w.c.Images = []string{"docker"}, []string{"local:latest"}
				w.c.ByMode[mode] = instancewire.ModeCaps{WorkingDir: true}
				in.Config = map[string]any{"mode": mode, "image": "local:latest", "workingDir": "/data/server", "mounts": []any{map[string]any{"useWorkDir": true, "target": "/data"}}}
			}
			created, saved := 0, 0
			w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
				switch action {
				case "file.resolveDirectory", "file.createBoundDirectory":
					file, host := "/new", "/srv/grant/new"
					if input["view"] == "file" {
						if input["path"] != "/" || action != "file.resolveDirectory" {
							t.Fatal(input, action)
						}
						file, host = "/", "/srv/grant"
					} else if input["path"] != host {
						t.Fatal("创建或复核未使用真实宿主路径", input)
					}
					if action == "file.createBoundDirectory" {
						created++
					}
					return map[string]any{"nodeId": in.NodeID, "binding": map[string]any{"filePath": file, "hostPath": host, "generation": "root-1", "proof": map[string]any{"identity": host, "birth": "1"}, "canRemove": file != "/"}}, nil
				case "instance.save":
					saved++
					cfg := input["config"].(map[string]any)
					if mode == "native" && cfg["cwd"] != "/srv/grant/new" || mode == "docker" && (cfg["mounts"].([]any)[0].(map[string]any)["source"] != "/srv/grant/new" || cfg["workingDir"] != "/data/server") {
						t.Fatal("执行路径错误", cfg)
					}
					return catalogReply(w.saveID, 1, input), nil
				default:
					t.Fatal(action)
					return nil, nil
				}
			}
			root := in
			root.WorkDir, root.CreateDirectory = "/", false
			if _, err := s.Create(t.Context(), actor, root); !errors.Is(err, ErrInvalid) || created != 0 || saved != 0 {
				t.Fatal("文件授权根不是独立实例目录", err)
			}
			op, err := s.Create(t.Context(), actor, in)
			if err != nil || op.Status != opCompleted || created != 1 || saved != 1 {
				t.Fatal(op, err, created, saved)
			}
			r, err := s.load(t.Context(), op.InstanceID)
			if err != nil || r.WorkDir != "/srv/grant/new" || len(r.Directories) != 1 || !r.Directories[0].Owned {
				t.Fatal(r, err)
			}
		})
	}
}

func TestSteamFileViewNewDirectoryResolvesParentWithoutMutation(t *testing.T) {
	for _, failure := range []codes.Code{codes.NotFound, codes.PermissionDenied, codes.Unavailable} {
		t.Run(failure.String(), func(t *testing.T) {
			s, w, actor, req := steamFixture(t)
			w.c.DirectoryBinding, w.c.DirectoryGeneration = true, "root-1"
			req.Directory, req.DirectoryView, req.DirectoryGeneration = "/new", "file", "root-1"
			previous, parents := w.call, 0
			w.call = func(action, key string, input map[string]any) (map[string]any, error) {
				if action != "file.resolveDirectory" {
					return previous(action, key, input)
				}
				if input["view"] != "file" {
					t.Fatal(input)
				}
				if input["path"] == "/new" {
					return nil, status.Error(failure, "目标未核实")
				}
				if input["path"] != "/" || failure != codes.NotFound {
					t.Fatal("非不存在错误不得退到父目录", input)
				}
				parents++
				return map[string]any{"nodeId": req.NodeID, "binding": map[string]any{"filePath": "/", "hostPath": "/srv/grant", "generation": "root-1", "proof": map[string]any{"identity": "root"}, "canRemove": false}}, nil
			}
			w.submit = func(_, _ string, payload map[string]any) (string, error) {
				if payload["game"].(map[string]any)["directory"] != "/srv/grant/new" {
					t.Fatal(payload)
				}
				return w.task.TaskID, nil
			}
			root := req
			root.Directory = "/"
			if _, err := s.StartSteam(t.Context(), actor, root); !errors.Is(err, ErrInvalid) || w.submits != 0 || parents != 0 {
				t.Fatal("文件授权根不是独立部署目录", err)
			}
			view, err := s.StartSteam(t.Context(), actor, req)
			if failure == codes.NotFound {
				if err != nil || view.Phase != "pending" || w.submits != 1 || parents != 1 {
					t.Fatal(view, err, w.submits, parents)
				}
			} else if status.Code(err) != failure || w.submits != 0 || parents != 0 {
				t.Fatal("原错误必须保留且不得提交", err, w.submits, parents)
			}
		})
	}
}
