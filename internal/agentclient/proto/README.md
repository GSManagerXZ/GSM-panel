# Agent gRPC 绑定重生成

[gsm/agent/v1/agent.proto](gsm/agent/v1/agent.proto) 从兄弟仓 `GSM-agent` 的公开协议同步，本版 Git blob 为 `d7e36bd4c3321e5a6664bc9bb975086239a63d34`，新增包维护策略字段 `trusted_file_bundle_sha256`。清单旧版本和既有字段编号保持不变。不在面板侧单独编辑协议；仅通过生成参数将 Go import path 指向面板内部，Go 包名保持 `agentv1`，线上协议保持 `gsm.agent.v1`。使用的编译器为 `libprotoc 36.2`（例如本机缓存的 `protoc-bin-vendored-win32 3.3.0`），Go 插件为 `protoc-gen-go v1.36.9` 和 `protoc-gen-go-grpc 1.5.1`。

在面板仓根目录运行 PowerShell（`PROTOCOL_PROTOC` 指向该版本的 `protoc`，`PROTOCOL_INCLUDE` 指向其标准 proto 的 `include` 目录；两个 Go 插件在 PATH 上）：

```powershell
$out = 'internal/agentclient/proto'
$source = 'gsm/agent/v1/agent.proto'
$local = 'github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto'
if ((git hash-object --no-filters "$out/$source") -ne 'd7e36bd4c3321e5a6664bc9bb975086239a63d34') {
    throw '面板内协议源文件与本版不一致'
}
& $env:PROTOCOL_PROTOC "-I$out" "-I$env:PROTOCOL_INCLUDE" `
    "--go_out=$out" "--go_opt=module=$local" "--go_opt=M$source=$local;agentv1" `
    "--go-grpc_out=$out" "--go-grpc_opt=module=$local" "--go-grpc_opt=M$source=$local;agentv1" $source
if ($LASTEXITCODE -ne 0) { throw '生成 Agent Go 绑定失败' }
go test ./internal/agentclient/...
```
