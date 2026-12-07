# GSManager 面板使用说明

## 当前交付状态

面板版本 `0.1.2`（SQLite schema 1），静态包含 Host 和随包验证 Remote。本版修复 `remoteEntry.js` 可访问，但 Go 嵌入丢失下划线开头的分块、导致 `RUNTIME-015` 的问题。本次制品仅包含 `gsm-panel`，更新不影响 Agent 或调试客户端；前一版的 SQLite 和 Linux 旧 systemd 单元修复保留。含 Panel 的包采用 v3，请使用同批安装入口。新入口仍读取 Agent-only 的 v1/v2 包；将合包用于远程 Agent 更新时也不能更新面板。

### 制品

使用下表同批、同目录的离线包和安装入口，只选择 `gsm-panel` 即可修复旧版。程序嵌入前端资源，安装面板无需 Go、Node.js、SQLite 服务或 Docker。归档不需要手工解压。

| 平台 | 制品 | 离线包 SHA-256 | 入口 SHA-256 |
| --- | --- | --- | --- |
| Windows x86_64 | [ZIP](../dist/p1-remote-fix/windows-x86_64-final/releases/release-c27363a96cd4438dd8d9756486052dc77d3228cea4374a1ce56daa17ff174fdf/gsmanager-windows-x86_64.zip) · [EXE](../dist/p1-remote-fix/windows-x86_64-final/releases/release-c27363a96cd4438dd8d9756486052dc77d3228cea4374a1ce56daa17ff174fdf/gsm-setup.exe) | `8DF9B3562DE8716FA2BBFEF74D7DB7B54B206C90B72CBAC4080A75A9A4D966D0` | `9D3C293D1FB741D326C92F8D919FB8A9A3187888C95B44EC22ACEAB40FEA162F` |
| Linux x86_64 | [TAR.GZ](../dist/p1-remote-fix/linux-x86_64/gsmanager-linux-x86_64.tar.gz) · [Shell](../dist/p1-remote-fix/linux-x86_64/gsm-setup.sh) | `08F94A0CE8A2571EF19B3502DB001ED5BDC4B7B4AD43DE8163D8F300C042ACD5` | `E38F880B5CA992DAC140541F03105DB9BE952BB314CF7F05283A116C92045B62` |

## 统一离线安装和管理

1. Windows 双击同目录 `gsm-setup.exe`；Linux 在同目录执行 `bash gsm-setup.sh`，仅对信任的入口按提示授权系统管理权限。
2. 首装进入「从同目录离线包安装」，核对候选版本和摘要。显式输入 `gsm-panel` 仅安装面板、`gsm-agent` 仅安装 Agent 本体；合装可用逗号分隔选择，也可按提示采用兼容默认项。调试客户端和可选插件遵循清单及菜单展示，不必为面板装 Agent。
3. 首次安装面板时输入本机管理员用户名和密码；用户名最多 64 字符，密码为 12–128 字符。输入不会作为命令行参数传递；已有面板数据的重装不重置管理员。安装时验证启动的 PID、版本、数据库初始化和嵌入资源；默认访问 `http://127.0.0.1:2080/`。
4. 缺包时仍可通过「查看状态与版本」「启动 / 停止 / 重启」「卸载组件」管理已装项。Windows 使用当前用户后台托管；Linux 登记独立 `gsm-panel.service`，使用 `_gsm_panel` 专用账号，不授权 Agent、Docker 或游戏进程权限。退出菜单不停止面板。Windows 日志在 `%LocalAppData%\GSManager Panel\logs`，Linux 用系统日志查看 `gsm-panel.service`。
5. 网络设置在「高级设置 → 面板监听与 HTTPS」。可改监听 IP/端口，选择 HTTP、反代终止 HTTPS 或原生 HTTPS。配置文件只保存监听和证书引用；不覆盖证书文件。原生 HTTPS 的证书和密钥须可由面板的实际运行账号读取。

Windows 受管数据默认位于 `%LocalAppData%\GSManager Panel\data`；Linux 位于 `/opt/GSManager-panel/data`。单独卸载面板不影响 Agent；同机两者可分别卸载或明确选择两者全部卸载。面板数据默认保留，只有显式选择并确认才删除。菜单「更新运行环境」可重新核对受管环境，不需要离线包。

## 开发入口

从主仓运行 `./dev.ps1`（Windows）或 `sh ./dev.sh`（Linux）。可分别启动 Agent 与调试客户端、仅启动面板或同时启动两者，查看各自地址和日志，并停止当前工作区拥有的进程。面板使用独立开发数据目录和回环临时端口，初次启动按提示初始化。选 `5` 或 `6` 会启动 Go 后端和 Vite 前端，并在桌面终端自动打开 Vite 地址；无桌面的环境可以使用菜单打印的地址。Host 的页面和样式修改由 Vite 热更新；API 和随包验证 Remote 仍由 Go 后端提供，修改后需重启开发面板重新构建。调试客户端地址仅打印，可手动访问。菜单 `6` 分别跟踪 Agent 与面板日志，不再反复打印旧记录；按 Ctrl+C 仅返回菜单，不停止进程。`7 → 2` 同时停止本工作区的 Go 和 Vite 进程。切换到新版时，先用 `7 → 2` 停止旧开发面板，再选 `5` 或 `6` 启动，原数据保留。遇到 SQLite 错误 14 时，保留原开发数据目录，使用更新后的源码重新运行开发入口。

菜单可打包 Agent（保留原有插件选择）、面板或两者。也可运行 `./dev.ps1 --package-only <绝对输出目录> panel` 或 `sh ./dev.sh --package-only <绝对输出目录> both`；可选 `agent`、`panel`、`both`，省略为 `agent`。出包不会应用更新。包含面板的范围需要 Node.js、npm 和 Go；Agent-only 不构建面板前端，但 Agent 自有 Go 插件仍按其工具链要求构建。

## 独立运行

首次运行前，从程序目录打开终端。管理员初始化只允许成功一次；用户名最多 64 个字符，密码为 12 到 128 个字符。密码通过交互提示输入，不会作为命令行参数传递。

Windows PowerShell：

```powershell
.\gsm-panel.exe init-admin
.\gsm-panel.exe
```

Linux：

```sh
chmod +x ./gsm-panel
./gsm-panel init-admin
./gsm-panel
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

例如在 PowerShell 中指定独立数据目录：

```powershell
$env:GSM_PANEL_DATA_DIR = 'D:\GSManager\panel-data'
$env:GSM_PANEL_LISTEN = '127.0.0.1:2080'
.\gsm-panel.exe
```

Linux 可在同一条命令前设置变量，例如：

```sh
GSM_PANEL_LISTEN=127.0.0.1:2080 ./gsm-panel
```

## HTTPS 与反向代理

可用 `GSM_PANEL_TLS_CERT` 和 `GSM_PANEL_TLS_KEY` 配置面板原生 HTTPS。由反向代理终止 HTTPS 时，通常让代理通过回环 HTTP 连接面板，并设置 `GSM_PANEL_EXTERNAL_HTTPS=true`。

反向代理必须保留原始 `Host` 请求头。面板用请求的 `Host` 与浏览器 `Origin` 做同源校验，不信任 `X-Forwarded-Host` 或 `X-Forwarded-Proto` 来推断外部来源。若代理改写了 `Host`，浏览器登录或其它写请求会因来源校验失败而返回 403。不要把未加密的后端监听暴露到不可信网络。

## REST 与 MCP

健康状态可匿名读取：

```text
GET /api/v1/health
```

浏览器使用面板会话访问 `GET /api/v1/status`；已登录用户可通过 `POST /api/v1/keys` 为自己签发 API Key，并用 `DELETE /api/v1/keys/{keyID}` 撤销自己的 Key。Key 只在签发响应中显示一次，数据库只保存哈希。

使用 API Key 查询版本：

```sh
curl -H 'Authorization: Bearer <API_KEY>' http://127.0.0.1:2080/api/v1/version
```

MCP 使用 Streamable HTTP 端点 `/mcp`，同样通过 `Authorization: Bearer <API_KEY>` 鉴权。本轮只注册只读工具 `get_panel_version`。不要把 API Key 放进 URL、 shell 历史或日志。

## 更新、备份与回退

把所需目标版本的离线包与同批新版入口放在一起，从「从离线包安装 / 更新」选择目标组件。只选 `gsm-panel` 不重启 Agent；只选 Agent 或插件不改面板数据。两者都选时先一起校验载荷，再分别提交；菜单分别报告各组件结果，后一个失败不撤销先前已完成的组件。版本和摘要一致不会重启；面板原先停止则保持停止。

候选面板未通过就绪检查时，入口恢复原程序与原运行状态。Linux 旧入口报「面板 systemd 当前加载内容与登记者不符」时，请换用 `0.1.1` 或更新版本随附的入口。看到「上次未收尾」先选 `8` 恢复原事务，再选 `4` 并输入 `gsm-panel`。如果旧事务是首装，恢复后界面会回到待安装状态，这时同样选 `4` 安装。入口会迁移原样保留的旧 systemd 单元，保留数据目录和配置。请保留事务记录和暂存副本供入口核对。已有自定义单元或覆盖时，以菜单给出的具体诊断为准。主动回退时，可用新版入口选择保留的同一 SQLite schema 的旧发行包。

P1 安装器只自动切换相同 SQLite schema 的制品；跨 schema 包会在停机前拒绝，不自动改库或覆盖数据。独立运行做跨 schema 升级或回退时，要在停机后备份整个数据目录，并按实际版本的迁移说明处理。不要把正在写入的 SQLite 文件直接复制作为备份。

## 构建与验证记录

### 修复版（`0.1.2`）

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
