# GSM-panel

**GSManager 4.0 的 Web 管理面板。** 管理员可以在一个界面接入一台或多台游戏服务器，部署和管理游戏实例、查看控制台与任务进度，并把指定实例分配给其他用户。

[安装 GSManager](https://github.com/GSManagerXZ/GSManager4#下载安装) · [本地开发](#本地开发) · [API 规范](api/openapi.json)

## 面板负责什么？

Panel 管理登录、用户权限、节点登记和任务调度。浏览器通过 REST 和 WebSocket 访问面板；后端确认用户权限后，通过 gRPC 把操作发送到目标 [GSM-agent](https://github.com/GSManagerXZ/GSM-agent)。游戏进程和容器在节点上运行，不由面板进程直接启动或持有。

| 目录或文件 | 内容 |
| --- | --- |
| [`internal/`](internal/) | Go 后端的业务逻辑、授权、持久化与节点连接；使用 Gin 和 SQLite。 |
| [`web/`](web/) | React、TypeScript 和 Vite 前端；使用 Semi Design，前端扩展由 Module Federation 接入。 |
| [`api/`](api/) | REST API 的 OpenAPI 规范和生成的 Go 代码。 |

## 本地开发

### 启动开发面板

准备 Git、[当前模块要求的 Go 版本](go.mod)、Node.js 24 和 npm 11.6.1。使用统一开发入口时，还需要 [Agent 工作区要求的 Rust 工具链](https://github.com/GSManagerXZ/GSM-agent/blob/main/Cargo.toml)和对应平台的链接器。

```sh
git clone --recurse-submodules https://github.com/GSManagerXZ/GSManager4.git
cd GSManager4
```

在主仓目录执行对应平台的命令：

| 平台 | 命令 |
| --- | --- |
| Windows | `pwsh -File .\dev.ps1` |
| Linux | `sh ./dev.sh` |

菜单选 `5` 只启动面板，选 `6` 同时启动面板和 Agent。打开菜单打印的 Vite 地址，首次使用按提示初始化管理员。开发模式使用独立的数据目录，不需要改动正式安装。前端 Host 的页面和样式由 Vite 热更新；修改 Go 后端或随包的 Remote 后，重启开发面板使改动生效。

### 单独构建和检查

只修改面板时，也可以独立检出本仓。在本仓根目录运行以下命令。Go 程序会嵌入前端产物，因此在干净检出中先构建 Web，再运行 Go 检查。

```sh
cd web
npm ci
npm run typecheck
npm run build
cd ..
go test ./...
go vet ./...
go build .
```

### 修改面板版本号

在面板仓根目录运行（需要 Node.js）：

```sh
node scripts/set-version.mjs 1.0        # 直接设为指定版本号，省略版本号则打开中文交互菜单
node scripts/set-version.mjs --check    # 只校验两处版本号是否一致
node scripts/set-version.mjs 1.0 --dry-run   # 只预览修改，不写文件
```

脚本会同时更新 `internal/config/config.go` 的 `Version` 和 `api/openapi.json` 的 `info.version`，保留原文件排版并在写入后回读核对。版本号只能包含字母、数字和 `. + _ -`；面板升级预选只识别 `主.次.修订` 三段式版本号。

开始修改前先读[当轮开发入口](docs/development.md)和[项目规则](AGENTS.md)。登录、节点接入及运行参数见[部署与使用公开文档](../GSM-Docs/docs-deploy/)；构建完整安装套件从[主仓发布文档](https://github.com/GSManagerXZ/GSManager4/blob/main/docs/release.md)开始。

## 开源许可

GSM-panel 采用 [Apache License 2.0](LICENSE)。
