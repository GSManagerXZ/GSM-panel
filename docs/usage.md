# GSManager 面板使用说明

## 当前交付状态

面板 `0.1.6` 的 REST 对接与文档、创建用户选择固定用户组功能已完成源码修改。本轮按负责人要求不编译、不打包、不制作单独交付文件；运行制品仍为既有独立程序 `0.1.5` 和统一安装包 `0.1.4`，记录见「构建与验证记录」。

### 上一版统一安装包（0.1.4）

以下安装入口及离线包对应 `0.1.4`。选择性安装或更新时选择 `gsm-panel`。运行该版本不需要另外安装 Go、Node.js、SQLite 服务或 Docker。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [离线 ZIP](../dist/admin-0.1.4/windows-x86_64/gsmanager-windows-x86_64.zip) | `C3479D7F8CD8F37C3AE607C21C7C381BD63FC675443B5C5EF8818E7299D4CEAA` |
| Windows x86_64 | [安装入口](../dist/admin-0.1.4/windows-x86_64/gsm-setup.exe) | `6B74DC10ECDDFC549349184FE42F3260F0EDF00AB551755454272041F0E43251` |
| Linux x86_64 | [离线 TAR.GZ](../dist/admin-0.1.4/linux-x86_64/gsmanager-linux-x86_64.tar.gz) | `0135DA44A17F6599F59364D1C1E51528C3D438A275B6850987C1101ADBD69F5F` |
| Linux x86_64 | [安装脚本](../dist/admin-0.1.4/linux-x86_64/gsm-setup.sh) | `15153E5EB8A7350C92401ED806F35470770DD9ECBA8544CA556C306A3B2E2962` |

离线包使用本地未签名构建，归档内说明取自封包前的本文，整包摘要在封包后补录。

## 统一离线安装和管理

1. Windows 双击同目录 `gsm-setup.exe`；Linux 在同目录执行 `bash gsm-setup.sh`，仅对信任的入口按提示授权系统管理权限。
2. 首装进入「从同目录离线包安装」，核对候选版本和摘要。显式输入 `gsm-panel` 仅安装面板、`gsm-agent` 仅安装 Agent 本体；合装可用逗号分隔选择，也可按提示采用兼容默认项。调试客户端和可选插件遵循清单及菜单展示，不必为面板装 Agent。
3. 首次安装面板时输入本机管理员用户名和密码；用户名最多 64 字符，密码为 12–128 字符。输入不会作为命令行参数传递；已有面板数据的重装不重置管理员。安装时验证启动的 PID、版本、数据库初始化和嵌入资源；默认访问 `http://127.0.0.1:2080/`。
4. 缺包时仍可通过「查看状态与版本」「启动 / 停止 / 重启」「卸载组件」管理已装项。Windows 使用当前用户后台托管；Linux 登记独立 `gsm-panel.service`，使用 `_gsm_panel` 专用账号，不授权 Agent、Docker 或游戏进程权限。退出菜单不停止面板。Windows 日志在 `%LocalAppData%\GSManager Panel\logs`，Linux 用系统日志查看 `gsm-panel.service`。
5. 网络设置在「高级设置 → 面板监听与 HTTPS」。可改监听 IP/端口，选择 HTTP、反代终止 HTTPS 或原生 HTTPS。配置文件只保存监听和证书引用；不覆盖证书文件。原生 HTTPS 的证书和密钥须可由面板的实际运行账号读取。

Windows 受管数据默认位于 `%LocalAppData%\GSManager Panel\data`；Linux 位于 `/opt/GSManager-panel/data`。单独卸载面板不影响 Agent；同机两者可分别卸载或明确选择两者全部卸载。面板数据默认保留，只有显式选择并确认才删除。菜单「更新运行环境」可重新核对受管环境，不需要离线包。

## 管理后台

- **用户管理**位于超级管理的顶栏。可按「超级管理」或「普通用户」筛选，查看账号编号、创建时间和封禁状态。创建账号时可选择这两个固定用户组，默认普通用户；密码为 12–128 个字符。用户组创建后不能通过当前界面修改。重置普通用户的密码会撤销该账号的所有浏览器会话，现有 API Key 继续有效。若响应中断，先刷新并核对结果，再决定是否重试。
- **封禁与解禁**只针对普通用户。封禁阻止登录，并撤销该账号的会话和 API Key。封禁期间可以换密码，账号仍保持封禁。解禁后用当前密码重新登录，旧会话和 Key 不会恢复。
- **个人中心**从顶栏账号入口进入。两种角色都可查看账号、本人操作记录、API Key、REST API 与 MCP 的对接地址。REST 与 MCP 共用同一份 API Key；撤销对两种协议同时生效。Key 正文只在签发成功时显示一次，离开页面前按需妥善保存。HTTP 下仍可选中手动复制。连接示例使用当前访问地址和 `<API_KEY>` 占位。
- **设置 → 操作审计**供超级管理查询明确记录的业务动作。记录包含创建/撤销 API 令牌、创建/管理用户、成功登录/退出、审计导出和面板日志下载；令牌名、用户名等已核实对象显示在中文操作名称中。失败登录作为匿名安全操作记录。普通读取、状态查询、健康检查和 MCP 只读调用不记为操作。按用户和 UTC 时间筛选后，可将符合条件的记录导出为 UTF-8 `.jsonl`，含全部匹配页。起点包含、终点不包含。超过 32 MiB 或准备超时时缩小时间范围再试。导出期间被留存策略清理的记录可能无法取回。
- **设置 → 面板日志**供超级管理按 UTC 日期查看保留档案，包括当天。下载当天文件时以请求开始核验的长度为准。下载进度和传输错误可在浏览器下载记录中查看。
- **设置 → 面板设置**为保留页。运行配置的入口见上文「统一离线安装和管理」。

## 开发入口

从主仓运行 `./dev.ps1`（Windows）或 `sh ./dev.sh`（Linux）。可分别启动 Agent 与调试客户端、仅启动面板或同时启动两者，查看各自地址和日志，并停止当前工作区拥有的进程。面板使用独立开发数据目录和回环临时端口，初次启动按提示初始化。选 `5` 或 `6` 会启动 Go 后端和 Vite 前端，并在桌面终端自动打开 Vite 地址；无桌面的环境可以使用菜单打印的地址。Host 的页面和样式修改由 Vite 热更新；API 和随包验证 Remote 仍由 Go 后端提供，修改后需重启开发面板重新构建。调试客户端地址仅打印，可手动访问。菜单 `6` 分别跟踪 Agent 与面板日志，不再反复打印旧记录；按 Ctrl+C 仅返回菜单，不停止进程。`7 → 2` 同时停止本工作区的 Go 和 Vite 进程。切换到新版时，先用 `7 → 2` 停止旧开发面板，再选 `5` 或 `6` 启动，原数据保留。遇到 SQLite 错误 14 时，保留原开发数据目录，使用更新后的源码重新运行开发入口。

菜单可打包 Agent（保留原有插件选择）、面板或两者。也可运行 `./dev.ps1 --package-only <绝对输出目录> panel` 或 `sh ./dev.sh --package-only <绝对输出目录> both`；可选 `agent`、`panel`、`both`，省略为 `agent`。出包不会应用更新。包含面板的范围需要 Node.js、npm 和 Go；Agent-only 不构建面板前端，但 Agent 自有 Go 插件仍按其工具链要求构建。

## 独立运行

首次运行前，从程序目录打开终端。管理员初始化只允许成功一次；用户名最多 64 个字符，密码为 12 到 128 个字符。密码通过交互提示输入，不会作为命令行参数传递。

Windows PowerShell：

```powershell
.\gsm-panel-windows-amd64.exe init-admin
.\gsm-panel-windows-amd64.exe
```

Linux：

```sh
chmod +x ./gsm-panel-linux-amd64
./gsm-panel-linux-amd64 init-admin
./gsm-panel-linux-amd64
```

默认监听地址为 `127.0.0.1:2080`。启动后访问 `http://127.0.0.1:2080/` 并用刚初始化的管理员账号登录。程序在前台运行，按 Ctrl+C 停止；当前制品不会自行安装或托管系统服务。

## 配置

所有配置都通过环境变量传入：

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `GSM_PANEL_LISTEN` | `127.0.0.1:2080` | HTTP/HTTPS 监听地址。设置非回环 HTTP 会明文传输账号、Cookie 和业务数据；应优先使用 HTTPS。 |
| `GSM_PANEL_DATA_DIR` | Windows `%AppData%\GSManager\panel`；Linux `$XDG_CONFIG_HOME/GSManager/panel`，未设置 `XDG_CONFIG_HOME` 时为 `$HOME/.config/GSManager/panel` | SQLite 数据目录，程序会自动创建；数据库文件名为 `panel.sqlite`。 |
| `GSM_PANEL_TLS_CERT` | 未设置 | 原生 HTTPS 证书文件路径；需与私钥变量同时设置。 |
| `GSM_PANEL_TLS_KEY` | 未设置 | 原生 HTTPS 私钥文件路径；需与证书变量同时设置。 |
| `GSM_PANEL_EXTERNAL_HTTPS` | `false` | 反向代理终止 TLS 时设为 `true`，使面板按 HTTPS 设置安全 Cookie。只接受 `true` 或 `false`。 |
| `GSM_PANEL_TRUSTED_PROXIES` | 未设置 | 逗号分隔的明确代理 IP 或网段，供审计识别请求 IP；不影响登录、同源校验或授权。 |
| `GSM_PANEL_AUDIT_RETENTION_DAYS` | `7` | 操作审计保留期，按连续 24 小时计；接受 1 至 3650 天。 |
| `GSM_PANEL_LOG_RETENTION_DAYS` | `30` | 后端日志保留的 UTC 自然日数量（含当天）；接受 1 至 3650 天。 |

例如在 PowerShell 中指定独立数据目录：

```powershell
$env:GSM_PANEL_DATA_DIR = 'D:\GSManager\panel-data'
$env:GSM_PANEL_LISTEN = '127.0.0.1:2080'
.\gsm-panel-windows-amd64.exe
```

Linux 可在同一条命令前设置变量，例如：

```sh
GSM_PANEL_LISTEN=127.0.0.1:2080 ./gsm-panel-linux-amd64
```

## HTTPS 与反向代理

可用 `GSM_PANEL_TLS_CERT` 和 `GSM_PANEL_TLS_KEY` 配置面板原生 HTTPS。由反向代理终止 HTTPS 时，通常让代理通过回环 HTTP 连接面板，并设置 `GSM_PANEL_EXTERNAL_HTTPS=true`。

反向代理必须保留原始 `Host` 请求头。面板用请求的 `Host` 与浏览器 `Origin` 做同源校验，不信任 `X-Forwarded-Host` 或 `X-Forwarded-Proto` 来推断外部来源。若代理改写了 `Host`，浏览器登录或其它写请求会因来源校验失败而返回 403。不要把未加密的后端监听暴露到不可信网络。

## REST 与 MCP

在「个人中心 → REST API 对接」查看对接地址、Bearer 请求头示例及接口文档。文档从服务端这次编译嵌入的 [OpenAPI 3.1 契约](../api/openapi.json)读取，不另维护接口列表。可按鉴权查看每项操作的用途、方法、参数位置、必填条件、限制和返回状态；用户管理接口在「浏览器会话」分类中。也可下载 OpenAPI JSON 导入接口工具。原始 JSON 路径为 `GET /api/v1/openapi.json`，需要有效的浏览器会话；文档不含密钥或账号数据。

| 鉴权 | 可用接口 |
| --- | --- |
| 无需登录 | `GET /api/v1/health` 查询面板健康。登录虽然无需已有会话，但必须提供用户名和密码并通过同源校验。 |
| API Key | `GET /api/v1/version` 查询面板版本。 |
| 浏览器会话 | 面板状态、本人的密钥与操作记录等；用户列表、创建用户（选择超级管理或普通用户）、重置密码、封禁及解禁仅超级管理可用。已有的管理接口不接受 API Key 代替会话。 |

用个人中心签发的同一把 Key 即可查询 REST 版本或连接 MCP。REST 示例（将地址换成实际面板地址）：

```sh
curl -H 'Authorization: Bearer <API_KEY>' http://127.0.0.1:2080/api/v1/version
```

MCP 使用 Streamable HTTP 端点 `/mcp`，请求头也是 `Authorization: Bearer <API_KEY>`，现有只读工具为 `get_panel_version`。不要把真实 Key 写入 URL、命令历史或日志。非回环场景建议使用 HTTPS。

维护接口时在同一契约登记路由、鉴权、接口及参数说明。若改了接口类型或路由，在面板仓运行 `go generate ./api` 更新 Go 绑定，然后按正常入口构建；说明修改会随下次 Go 编译自动进入文档，无需手工同步列表。契约测试会检查路由一致性及说明是否缺失。

## 操作审计与后端日志

- **操作审计**使用独立的 `audit.sqlite`，默认保留最近 7×24 小时。业务代码只在明确操作节点写入记录，不采集通用 REST 或 `/mcp` 请求。记录含稳定操作码、中文动作及已核实对象名称、操作者、结果和对象编号；详细页还保留该次动作关联的传输、路由模板、状态和耗时。未认证的失败登录不归属到用户名。审计字段不包含 Cookie、密码、Key 正文、原始 URL、请求头或请求与响应正文。
- **列表和详情**使用浏览器会话。`GET /api/v1/audit?limit=50` 返回 `items` 与可选的 `nextBefore`，下一页使用 `before=<nextBefore>`。可用 `userId`、`from`、`to` 筛选，时间使用 RFC 3339。超级管理可查询全局操作及匿名失败登录，普通用户只可查询本人已认证操作。`operation` 是中文动作和对象名称，`operationCode` 是稳定操作码。`GET /api/v1/audit/{auditID}` 返回详情。两种角色也可通过 `/api/v1/me/audit` 及详情路径只查本人操作。过期、不存在或无权查看的详情返回 404。接口以 [OpenAPI 契约](../api/openapi.json) 为准。
- **来源 IP**：默认记录直接连接面板的 IP。确有反向代理时，管理员可以配置 `GSM_PANEL_TRUSTED_PROXIES`（例如仅填代理的 `127.0.0.1`）；不信任其它连接提供的 `X-Forwarded-For`。代理要覆盖客户端提供的转发头，或在转发链末尾追加真实对端地址。不要将普通客户端可直连的地址误设为可信代理。
- **运行日志**：数据目录下 `backend-logs/panel-YYYY-MM-DD.log` 是纯文本，每行一条 JSON，按 UTC 日期追加，换日后旧文件即为历史档，不压缩。默认保留含当天的 30 个 UTC 自然日，清理只作用于该目录内命名匹配的过期普通日志。启动、停止、请求内部错误、审计写入失败等诊断仍可通过既有标准输出途径查看；托管器捕获的 stdout/stderr 或系统日志由其自己的策略保留，不受这 30 天控制。
- **迁移、清理和故障**：升级时为 `entries` 增加 `operation_label` 字段，不删除旧记录；旧请求记录因没有操作中文名而从列表、详情和导出中隐藏，并在原保留策略到期时清理。本机开发审计库 `GSM-agent/.gsm-dev/panel-data/audit.sqlite` 已按本次要求从 94 条清空至 0 条，并在关闭清理连接后重开复核；未改主业务数据库、账号、Key 或运行日志。以后若要清除其他部署的审计记录，需明确指定该部署实际使用的 `GSM_PANEL_DATA_DIR`。启动时和运行中每小时清理，查询会立即滤掉超过保留期的记录。运行中写审计失败会留下运行诊断，已执行的业务不会因此改报失败，也不会自动重放；这段时间可能有审计缺口。日志写入故障另报到标准错误。

## 更新、备份与回退

独立运行升级时，先停机并备份完整数据目录，再沿用原配置与数据目录。保持单实例使用同一数据目录。

回退到主库兼容格式为 schema 1 的旧版后，已封禁的账号继续无法通过密码、会话或 Key 访问。重新切回 `0.1.4` 后可在用户管理中解禁。旧版 `0.1.2` 保留审计库及日志文件，但不会在其运行期间继续采集或清理。

把所需目标版本的离线包与同批新版入口放在一起，从「从离线包安装 / 更新」选择目标组件。只选 `gsm-panel` 不重启 Agent；只选 Agent 或插件不改面板数据。两者都选时先一起校验载荷，再分别提交；菜单分别报告各组件结果，后一个失败不撤销先前已完成的组件。版本和摘要一致不会重启；面板原先停止则保持停止。

候选面板未通过就绪检查时，入口恢复原程序与原运行状态。Linux 旧入口报「面板 systemd 当前加载内容与登记者不符」时，请换用 `0.1.1` 或更新版本随附的入口。看到「上次未收尾」先选 `8` 恢复原事务，再选 `4` 并输入 `gsm-panel`。如果旧事务是首装，恢复后界面会回到待安装状态，这时同样选 `4` 安装。入口会迁移原样保留的旧 systemd 单元，保留数据目录和配置。请保留事务记录和暂存副本供入口核对。已有自定义单元或覆盖时，以菜单给出的具体诊断为准。主动回退时，可用新版入口选择保留的同一 SQLite schema 的旧发行包。

P1 安装器只自动切换相同 SQLite schema 的制品；跨 schema 包会在停机前拒绝，不自动改库或覆盖数据。独立运行做跨 schema 升级或回退时，要在停机后备份整个数据目录，并按实际版本的迁移说明处理。不要把正在写入的 SQLite 文件直接复制作为备份。

## 构建与验证记录

### REST 对接与文档版（`0.1.6`）

- OpenAPI 校验覆盖 22 个 REST 操作与实际注册路由的对应关系、说明、参数和请求字段。内存 HTTP 回归验证两种角色的会话可以读取文档，匿名、仅持 Key 或会话已失效的请求返回 401。同一把 Key 可调用 REST 版本查询和 MCP 版本工具，撤销后两处均返回 401。文档读取不产生操作审计。
- Go 路由重新生成结果一致。Windows 上通过 `go test ./... -count=1` 与 `go vet ./...`。前端类型检查和 11 项 OpenAPI 解析测试通过。浏览器与运行实测待验收。

### 操作审计整改版（`0.1.5`）

- 历史独立程序 SHA-256： [Windows x86_64](../dist/audit-0.1.5/gsm-panel-windows-amd64.exe) `272DC91F51FDBF58F889D0C1BB66FC69B223875E32EF1C0985E4A843EC3E344C`，[Linux x86_64](../dist/audit-0.1.5/gsm-panel-linux-amd64) `B492BE402016B0864A6016C2DA79576DA9BD1E782E690B2EF1F0F250574293B3`。
- 审计回归覆盖新旧数据库字段迁移、旧请求行隐藏但不由迁移删除、令牌动作的对象中文名、用户操作、下载结果、分页/权限隔离，以及普通查询和 MCP 只读调用不入操作记录。
- Windows 上 `go test ./... -count=1` 和 `go vet ./...` 通过。Windows 与 Linux x86_64 分别以 `CGO_ENABLED=0`、`-trimpath` 构建；Windows 二进制 `release-info` 报告 `0.1.5`、schema 1。Linux 二进制未在 Windows 主机执行。当前未重打包含安装入口的离线包，两个独立二进制已构建交付；未启动服务、未做浏览器或真实部署验收。

### 管理后台版（`0.1.4`）

- 临时 SQLite 主库、旧版认证夹具和内存 HTTP 请求验证了账号的创建、重置、封禁、解禁，两角色隔离，Key 失效，旧版回退和重新启用新版后的行为。HTTP、原生 HTTPS 与反代 HTTPS 均覆盖 Cookie 和写请求来源检查。
- 审计与日志测试覆盖筛选、游标、快照导出、日志保留、文件身份核对和传输中断。Linux 通过符号链接拒绝测试。Windows 因创建符号链接权限和系统保护目录句柄，分别跳过符号链接与目录更换用例。
- Windows 与 Linux x86_64 均通过 `go test ./... -count=1`、`go vet ./...`、前端类型检查、Host 和 Remote 构建。`go generate ./api` 重生成一致。开发打包器、归档和安装器相关测试分别通过 Windows 19／19／19 项和 Linux 19／19／41 项。Windows 有 1 项既有子进程夹具标为忽略。
- 统一开发入口分别生成两个平台的离线包。清单仅含面板组件，核对了归档条目、载荷摘要和 `release-info` 返回的 `0.1.4` 与 schema 1。Linux 安装脚本通过语法和内嵌管理器摘要校验。正式安装、回退、浏览器交互及真实网络下载由负责人验收。

### 操作审计版（`0.1.3`）

- Windows 上 `go test ./... -count=1` 与 `go vet ./...` 通过。临时数据库与内存请求验证了记录、分页、角色隔离、代理 IP、MCP 协议层失败、敏感信息不落审计库、审计库不可用时保持业务结果，以及过期数据清理和纯文件轮换。Windows 日志符号链接用例因创建权限不足跳过。
- OpenAPI 重生成摘要一致。Windows/Linux x86_64 均以 `CGO_ENABLED=0` 编译并核对制品摘要，复用未改的前端资源。Windows 制品的 `release-info` 报告 `0.1.3`、schema 1；Linux 为交叉构建，未运行。
- 未安装、未启动服务、未做浏览器或真实节点验证；未生成新版统一离线安装包。

### 修复版（`0.1.2`）

| 平台 | 历史离线包 SHA-256 | 历史入口 SHA-256 |
| --- | --- | --- |
| Windows x86_64 | `8DF9B3562DE8716FA2BBFEF74D7DB7B54B206C90B72CBAC4080A75A9A4D966D0` | `9D3C293D1FB741D326C92F8D919FB8A9A3187888C95B44EC22ACEAB40FEA162F` |
| Linux x86_64 | `08F94A0CE8A2571EF19B3502DB001ED5BDC4B7B4AD43DE8163D8F300C042ACD5` | `E38F880B5CA992DAC140541F03105DB9BE952BB314CF7F05283A116C92045B62` |

- 现场旧版的 `remoteEntry.js` 返回 `200`，其引用的 `_virtual_*.js` 返回 `404`。新增真实产物对照测试在旧规则下发现 6 个漏嵌入分块，修复后通过；Windows、Linux 的 Go 单测、`go vet`、前端构建、类型检查及两平台归档摘要核对通过。
- Windows、Linux 的 `gsm-dev-run` 各通过 19 项测试，覆盖两个目录同时跟随时只输出新日志。两端用隔离源码和数据目录执行开发菜单 `5`、`7 → 2`，通过 HTTP 核对 Vite 首页、同源登录与 Cookie 会话、Remote 分块 `200`、CSS 修改无需重启即可读取和停止后前端端口关闭；隔离目录已清理。未打开浏览器、未连接 Agent 或修改正式服务。
- 正式安装更新和浏览器渲染仍待负责人按最终制品验收；未变动现场安装。

### 修复版（`0.1.1`）

历史制品不可修复 `RUNTIME-015`；保留摘要以便追溯。

| 平台 | 离线包 SHA-256 | 入口 SHA-256 |
| --- | --- | --- |
| Windows x86_64 | `3CE48161D302971DC2C8429B2F4FE42B7E4DD2C76F7CBFC87DB3C13C87DC0E49` | `14681A0978804DF42948359291611B0B742B5ECD20DC2933180BE79C27BEB051` |
| Linux x86_64 | `390422697819BD209DCB655218D79809F8523BAC104C56892701AC7A7104A457` | `6D7DE46278EF29855E87514071EF20D522EE476C2D2E6F4B54E9CB73BC934179` |

- Windows 临时数据库回归在旧实现复现 SQLite 错误 14，修复后通过，数据库位置与指定路径一致。Linux 回归覆盖路径中的空格、中文和 URI 保留字符。
- Linux 对现场旧单元的只读检查确认为 `bad-setting`。修正 `WorkingDirectory` 的临时副本通过 `systemd-analyze verify`。单元回归覆盖旧模板识别、写入后中断、缓存重载和拒绝外部覆盖。
- Windows、Linux 的 Go 单测与 `go vet`、前端类型检查、静态构建及 Remote 产物检查通过。`gsm-dev-run`、`gsm-release-package`、`gsm-setup` 分别通过 Windows 18／19／19 项，Linux 18／19／41 项。Windows 有 1 项既有子进程夹具标记为忽略。
- 最终归档核对 Windows 20 个、Linux 23 个载荷。两端 `release-info` 均报告 `0.1.1`、schema 1。Linux 入口脚本通过语法和内嵌管理器摘要检查。
- 实际服务恢复、更新和自动打开浏览器仍待实机验收。本轮对现场的检查仅涉及 systemd 状态、单元配置、日志和面板事务元数据。

### P1 初版记录（`0.1.0`）

- `go generate ./api` 连续生成两次后文件 SHA-256 相同：`7700F85BDEB0626E1631EF52E6E74F8CF00385AEBD81E89DE3FAC2404B908881`。
- Windows、Linux 的 `go test ./... -count=1` 和 `go vet ./...` 通过；新增嵌入入口和启动确认标记的用例。最终二进制的 `release-info` 静态自检均报告 `0.1.0`、schema 1。
- `npm ci`、`npm run typecheck`、`npm run build` 和 Remote 产物检查通过；Linux 干净副本和 Windows 工作区均已复跑。Host 和 Remote JavaScript 包体较大；构建报告了 `lottie-web` 的 `eval`、MDX 模块指令及大分块警告。
- Linux 完整 npm 审计报告 3 项高危构建依赖告警：`@module-federation/vite`、`@module-federation/dts-plugin`、`ws`；`npm audit --omit=dev` 为 0 项，不等于扫描过所有嵌入资源。本轮未执行强制升级。
- 共享工具 `gsm-dev-run`、`gsm-release-package`、`gsm-setup`：Windows 分别通过 18、19、19 项，另有 1 个既有子进程夹具标为忽略；Linux 分别通过 18、19、39 项。新增归档用例覆盖选中载荷独立暂存及旧格式拒绝 Panel，恢复用例覆盖 schema 不兼容与事务记录不匹配。
- Windows x86_64 与 Linux x86_64 均以 `CGO_ENABLED=0` 构建。最终 Windows 清单核对 20 个载荷；Linux 清单核对 23 个载荷、入口脚本内嵌管理器摘要和 `bash -n`。包内说明使用封包前的同一文档，整包摘要在封包后补录到这里。
- `go test -race` 未运行：当前构建环境 `CGO_ENABLED=0`。
- 既有临时数据目录回环冒烟检查仍保留：反代 HTTPS 模式健康接口返回 200、直连 HTTPS 握手失败符合预期，随后进程和目录已清理。未安装到系统、未做浏览器/界面实测、未连接真实节点；最终制品状态为“已构建交付，待负责人验收”。

## 验收边界

统一安装、浏览器与真实服务尚需负责人按最终制品实测。面板的通用驱动注册、Agent Go 客户端及 WS 双向流验证不在本次部署接线中，仍为开发入口中的未完成项；正式节点管理、游戏等业务未交付。
