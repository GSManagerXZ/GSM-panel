# Agent gRPC 绑定重生成

[gsm/agent/v1/agent.proto](gsm/agent/v1/agent.proto) 是兄弟仓 `GSM-agent` 提交 `567da31b0c66c765e678878eecf381fdf02efbcc` 的完整公开协议，Git blob 为 `c60576865951a52d7c3749f3c654941673575cb1`。不编辑协议内容；仅通过生成参数将 Go import path 指向面板内部，Go 包名保持 `agentv1`，线上协议保持 `gsm.agent.v1`。使用的编译器为 `libprotoc 36.2`（例如本机缓存的 `protoc-bin-vendored-win32 3.3.0`），Go 插件为 `protoc-gen-go v1.36.9` 和 `protoc-gen-go-grpc 1.5.1`。

在面板仓根目录运行 PowerShell（`PROTOCOL_PROTOC` 指向该版本的 `protoc`，`PROTOCOL_INCLUDE` 指向其标准 proto 的 `include` 目录；两个 Go 插件在 PATH 上）：

```powershell
$out = 'internal/agentclient/proto'
$source = 'gsm/agent/v1/agent.proto'
$local = 'github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto'
$revision = '567da31b0c66c765e678878eecf381fdf02efbcc'
# 可选：重新从兄弟仓取回完全一致的源文件（PowerShell 7.4+ 保留原生输出字节）。
git -C ../GSM-agent show "${revision}:proto/$source" > "$out/$source"
if ($LASTEXITCODE -ne 0) { throw '读取固定协议失败' }
if ((git hash-object --no-filters "$out/$source") -ne 'c60576865951a52d7c3749f3c654941673575cb1') {
    throw '协议源文件与固定版本不一致'
}
& $env:PROTOCOL_PROTOC "-I$out" "-I$env:PROTOCOL_INCLUDE" `
    "--go_out=$out" "--go_opt=module=$local" "--go_opt=M$source=$local;agentv1" `
    "--go-grpc_out=$out" "--go-grpc_opt=module=$local" "--go-grpc_opt=M$source=$local;agentv1" $source
if ($LASTEXITCODE -ne 0) { throw '生成 Agent Go 绑定失败' }
go test ./internal/agentclient/...
```
