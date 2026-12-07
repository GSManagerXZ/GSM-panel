# GSM-panel 开发文档

面板及其联动改造的唯一任务入口。执行前读[面板规则](../AGENTS.md)和[主仓规则](../../AGENTS.md)。换轮只替换「本轮」任务区，不另存轮次任务书；长期能力范围、既有证据和待验收事项不因换轮失效。涉及主仓及 Agent 的相对链接，以完整子模块检出为准。

## 长期能力范围

目标是把每项已交付的 Agent 能力变成相应角色可用的面板操作；SDK 内部能力通过依赖它的功能交付，不为凑菜单把内部 IPC 暴露给浏览器。用 Agent 的实际能力表区分未安装、未启用、未就绪、版本不兼容与该平台不适用。正式面板达到对应能力和调试路径前，保留 Agent 的独立调试工具。

以本地 MCSManager 检出的 [`da1cb82`](https://github.com/MCSManager/MCSManager/tree/da1cb82382750bbceed0783e54269cdf994042a6) 为对照。下表是以后逐轮核对的范围，不是本轮施工任务；不移植它的协议、源码、视觉、白名单或多级权限模型。

| 范围 | 后续逐项覆盖 |
| --- | --- |
| 账户与面板 | 两角色、用户和实例分配、账号与会话管理、API Key、普通用户及管理总览、操作日志、统计、面板配置；纳入 TOTP、SSO、用户工作台、多语言、布局自定义、卡片/资产配置、发行与升级管理。 |
| 节点与宿主 | 多节点接入、版本/连接/状态/资源、插件能力发现、安装/启停/重载/卸载、节点包维护与回退；Linux Docker 镜像与容器环境管理、Java/运行环境管理。已有 SDK 网络能力按实际用例呈现。 |
| 实例与控制 | 普通原生、原生 PTY、Linux Docker；创建、导入/迁出、复制、批量管理、启动/停止/重启/强停、更新/重装，命令、终端（输入/输出/缩放/接回）、日志、指标和可选限额，计划任务、事件、快捷操作、游戏状态查询与 RCON。 |
| 文件与游戏生态 | 文件查看/编辑/增删移动、压缩解压、HTTPS 直传、离线下载与任务取消；游戏配置、模组/插件管理、模板、应用市场、一键部署 Minecraft、Steam 等游戏及程序。 |
| 自动化与对接 | REST、MCP、开发者扩展协议、外部集成；纳入 MCSManager 的商业发放、到期和运营对接场景，仍遵守两个角色和每实例一个所有者。若需收费规则、第三方依赖或新 Agent 能力，由负责人另轮确定。 |

参考范围来自 MCSManager 的[中文说明](https://github.com/MCSManager/MCSManager/blob/da1cb82382750bbceed0783e54269cdf994042a6/README_ZH.md#功能特性)、[面板路由](https://github.com/MCSManager/MCSManager/tree/da1cb82382750bbceed0783e54269cdf994042a6/panel/src/app/routers)、[功能规格](https://github.com/MCSManager/MCSManager/tree/da1cb82382750bbceed0783e54269cdf994042a6/openspec/specs)和[前端模块](https://github.com/MCSManager/MCSManager/tree/da1cb82382750bbceed0783e54269cdf994042a6/frontend/src/widgets)。每轮开工从对应项补齐入口、角色、Agent 能力、失败/断线语义，不以出现菜单代替功能完成。

## 本轮：面板操作审计与运行日志

- 仅改 GSM-panel 后端，不改 Agent、前端、主库 schema 或安装器。由面板框架统一采集已注册的 REST 功能及 MCP 请求；单个 MCP 工具实际执行时可辨认工具名。健康探针、静态资源、审计查询本身不写入操作审计。
- 独立 SQLite 保存已核实操作者、请求来源 IP、功能、结果及必要的请求元数据，默认保留 7 天。列表按用户编号过滤、以游标分页；管理员可查看全部，普通浏览器会话仅能读取自己的活动。详情用记录编号读取，不保存原始 URI、头、凭据、正文或响应。IP 默认取 TCP 对端，仅在显式信任反代时读取转发链。运行时审计写入失败不能把已执行的业务伪报为失败，必须留运行诊断。
- 运行日志写入数据目录下独立的纯文本日志目录，按 UTC 日期归档，默认保留 30 天；保留标准输出给既有开发/托管入口。两类保留天数可分别配置，启动及运行期间都清理，不涉安装环境权限变更。
- 验证独立库清理、分页与按用户查询、角色隔离、敏感信息不落盘、来源 IP 取值、日志轮换和归档清理；Windows/Linux x86_64 无 CGO 构建并交付，不安装、不启动正式服务，不做前端或节点实测。

## P1 框架待完成事项与既有证据

**状态：统一部署接线已实现，P1 尚未结项。** 维护版 `0.1.2` 修复 Go 嵌入漏掉的 Remote 运行时分块（`_virtual_*`），不改前端协议或 SQLite schema。开发菜单 `6` 分别跟踪各日志目录的读取位置，不再循环输出旧日志；菜单 `5`、`6` 启动 Go 后端和 Vite 前端，浏览器默认打开 Vite，正式制品仍只需要 Go 二进制。前一版的 SQLite 路径、浏览器打开目标和 Linux 旧 systemd 单元修复保留。不改 Agent 业务内核或节点协议。交付与静态验证见[使用文档](usage.md)；未做服务安装、浏览器和实际更新实测，待负责人验收。驱动注册、Agent Go 客户端和 WebSocket 流契约仍按第 4 节另行完成。规划基线：Agent `054c153`，Panel `6357ccd`。[Agent R5 实测和缺口](../../GSM-agent/docs/usage.md#r5-resources-and-maintenance)及[本机全停验证状态](../../GSM-agent/docs/usage.md#build-cache-verification)原样保留，不是本轮要补测的任务。

**完成后用户能做什么：** 开发入口可启动 Agent、Panel 或两者，并选择编译、打包；正式入口可以离线首装、单独或同时管理两者，从同一菜单选择更新 Agent、Panel 或已选组件。Panel 可以不装 Agent 而独立启动；首装可初始化管理员、登录看到实际框架状态，读到真实版本，验证 REST、MCP 和前端扩展接线。只实现这种可部署的框架闭环。**不做**正式节点管理、用户管理页面、实例/终端/文件/游戏/计划任务等业务，不启用面向真实节点的演示操作，不确定视觉风格、不移除调试客户端。

### 1. 双端分工和工程骨架

- 主代理维护这份计划、Panel 后端和接口契约，负责最终集成与构建。前端 Host、验证 Remote 和所有页面由 `subagent_frontend_dev_session` 交付；Agent 仓的现有脚本、发行器、安装器、更新器改造由一个 `subagent_gsm_agent_refactor_session` 完成。按[面板规则](../AGENTS.md#协作与派工)限定写入范围。主代理可以修改主仓薄入口，不直接改 Agent 仓实现；不安排对这两类子代理的额外代码审查。
- 先对齐 Panel 的构建产物、版本/就绪探测、配置/数据位置、初始化和进程控制契约，再让两侧按各自范围实现；可以独立的前后端工作可并行。若发现须新做 Agent 业务插件、RPC、传输能力、运行后端或大改 Agent 框架，停止相关任务，说明缺口、阻塞和最小接口，请负责人指派专用模型。给现有工具增加 Panel 配套与兼容解析是本轮约定的改造，不扩大到 Agent 业务。
- Go + Gin，单面板进程。入口只装配配置、SQLite、应用服务、REST/MCP/WS 适配器、Agent 客户端与 Web 静态资源；仓储、认证授权、驱动注册、节点连接、发布和平台进程适配按职责拆分。生成代码留在协议适配侧，应用服务不依赖 Gin 请求、MCP 对象或浏览器。运行状态由各自所有者管理：Panel 持有用户/配置/凭据及连接，Agent/Runner/Docker 持有任务、进程、容器和终端。
- 静态 `gsm-panel` 二进制包含正式前端 Host 及随包框架验证 Remote，无 CDN 和常驻 Node 进程。优先 `database/sql` + 无 CGO 的 [modernc.org/sqlite](https://pkg.go.dev/modernc.org/sqlite)，以锁定版本验证 Windows/Linux x86_64 无 CGO 构建。配置、数据库和日志与可执行文件分开，数据目录和监听可配置。就绪检查验证本进程版本、数据库初始化和前端资源，不依赖本机 Agent、不返回秘密。
- **HTTP 与 HTTPS 都是正式部署模式。** 默认可直接打开回环 HTTP；管理员可配置非回环 HTTP 监听，也可选择原生 HTTPS 或由反向代理终止 TLS。不强制证书、反代或跳转 HTTPS。登录与会话、静态资源和随包 Remote、REST、MCP、实时连接均保留相同能力和鉴权；前端同源请求随访问协议连接 `ws` 或 `wss`，不写死 HTTPS。HTTP 非回环提示明文凭据和流量风险，公网推荐 HTTPS；不因提示禁用功能，不在失败时擅自切换协议。
- **仅对浏览器实际限制做降级。** 普通 HTTP 不可用 [Clipboard API](https://developer.mozilla.org/en-US/docs/Web/API/Clipboard/writeText) 时，至少让用户选中文本手动复制；HTTPS 页面访问 HTTP 节点发生[混合内容或下载阻断](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Mixed_content)时，只影响该次浏览器直传，提示使用节点 HTTPS 地址或明确配置可用的 HTTP 面板入口，不禁用节点管理、不隐式中转或关闭浏览器保护。

### 2. 最小认证、SQLite 和授权

- 面板库拥有迁移版本、`users`、`sessions`，以及 API Key 所需数据；后续迁移引入 `nodes`、实例归属、任务引用、插件元数据，首轮不建没有调用方的业务表。`users.role` 约束为 `admin`、`user`。后续实例记录绑定服务端核实的节点身份、提供方和实例 ID，最多一个 `owner_user_id`，未分配只对管理员可用；管理员可以分配，普通用户不能通过请求改归属或读写他人实例。事务、约束和参数化查询同时落实；状态库不直连 Agent 任务库。
- 统一安装入口与开发入口通过本机初始化路径收取首个管理员凭据，不开放远程抢注、不设默认密码。凭据从安全交互/标准输入传递，不放命令行和日志。初始化原子校验仅能创建一次，不重置存量库。密码用带独立盐的 Argon2id；会话令牌由加密随机源生成，只存哈希、用户引用、有效期和撤销状态。浏览器用 HttpOnly、SameSite 会话 Cookie；HTTPS（含已配置的反代 TLS）加 `Secure`，普通 HTTP 不加，不从可伪造的转发头推断外部协议。会话跨面板进程重启，过期、退出和撤销后不能重用。两种模式的 Cookie 写请求均校验同源/CSRF，WebSocket 握手均检查来源和会话。
- API Key 用于脚本和 MCP，独立于登录会话：随机密钥只在签发时显示，SQLite 只存哈希，支持撤销。P1 交付签发/撤销所需的最小认证接口，不做密钥管理页面。密钥作用域只能缩小该用户当前角色和实例归属权限，不放大；不接受在 URL 带浏览器凭据或 API Key。后端每次读真实 `users.role` 并核对有效凭据，REST、MCP、WS 调用同一授权和服务，流建立后在会话撤销、权限变化或实例转移时结束关联流。不要把面板登录凭据和 Agent 连接令牌混用。
- 后续节点维护、插件管理、宿主任意命令/跨实例文件与全局 Docker 等属于管理员的节点级动作；普通用户只使用绑定实例的业务操作。不复制 MCSManager 的路径或命令白名单，不靠关键词过滤假装宿主隔离。每轮新增普通用户实例能力时识别真实目标：遇到未隔离终端、可执行配置、符号链接等可取得宿主或其他实例权限的具体路径时，按项目规则修复或仅拦该情况；没有安全实现时报告缺的宿主能力，不能用隐形目录规则或假成功交付。

### 3. REST 与 MCP 同源生成

1. Panel 保存一份版本化 **OpenAPI 3.1** 契约；稳定 `operationId`，声明输入、输出、错误、鉴权语义。用 `x-mcp-tool` 标识可以作为工具调用的业务操作，名称、描述、输入模式从该契约生成。它定义产品有哪些工具，不是对用户、IP、路径或命令作白名单；不要把登录、发密钥、任意 RPC 转发或所有 REST 路由自动发布成工具。P1 用健康/版本与登录基础契约跑通；MCP 只验证一个受认证的只读版本工具。
2. **首选 [apic（`devnw.dev/apic`）](https://pkg.go.dev/devnw.dev/apic@v0.27.3)** 的 [OpenAPI-first 路径](https://codepros.org/products/apic/generating-servers/)生成 Gin ServerInterface、类型、路由与 MCP 注册。其[默认鉴权](https://codepros.org/products/apic/composite-authentication-and-rbac/)包含 JWT 和多级角色，不采用。先用最小 spec 静态生成、编译和内存夹具验证：REST/MCP 均可接入同一 SQLite 身份和应用服务、不能绕过公共授权，不把无关认证、GraphQL、监听器或额外运行时变成部署前置。`v0.27.3` [最低要求 Go 1.27.4](https://proxy.golang.org/devnw.dev/apic/@v/v0.27.3.mod)。开工时核对各构建环境实际使用的 Go 版本，并固定生成工具链；能否采用仍以本项目的生成、编译和鉴权验证为准。
3. **不满足上述条件即采用备选**：[oapi-codegen v2.9.0](https://github.com/oapi-codegen/oapi-codegen/releases/tag/v2.9.0) 生成 Gin 接口/类型，验证实际用到的 3.1 schema；同一 spec 经小型、确定性生成器生成 [官方 MCP Go SDK](https://github.com/modelcontextprotocol/go-sdk) 的工具定义和注册胶水。MCP 挂在同一 Gin 服务的 Streamable HTTP 入口，不自调用公开 REST、不直连 Agent。两角色共用一个后端授权模块，不另加 JWT、OAuth 服务、Casbin 或第三个角色。最终只保留一种生成路径，记录实际工具版本和取舍。
4. 提供一个跨平台生成命令（例如 `go generate ./...`），固定工具和输入版本，为 CI 提供重生成一致性检查。生成类型、Gin 接口及路由、MCP 注册和模式、Agent Go stub 与 WS 绑定；可直接复用类型生成 Web 客户端时再生成，不写第二份手工 schema。固定排序，无时间戳、远端 `$ref` 或运行时下载；重复 `operationId`/工具名、无对应 handler 和未声明的权限语义在生成或编译阶段报错。认证授权、领域规则、错误映射和发行事务由人写；生成器不填“成功”的空 handler，生成文件不手改。目标机不运行生成器。

### 4. 驱动、gRPC 和实时流

- **驱动**：`GameDriver` 用 Go 接口；驱动包的 `init()` 只注册命名构造函数，配置指定驱动及参数，由入口装配。新增驱动为新增包、一行 `_` 导入、重新 `go build`；不热加载、不用 `.so`。本轮验证空驱动集、合法注册、重复注册和未知配置的明确错误；不加入实际游戏驱动或用 Panel 直接启游戏。
- **Panel → Agent**：从主仓固定版本的[唯一 Agent proto](../../GSM-agent/proto/gsm/agent/v1/agent.proto)生成 grpc-go 客户端绑定，Go 模块映射由生成配置处理，不另维护一份 proto。Panel 主动拨号，节点配置/连接按节点隔离；保留现有 TLS 系统信任或指纹校验 + 节点 Bearer、显式 h2c 和无自动降级的[协议约定](../../GSM-agent/docs/constraints/node-protocol.md)。双向流用于终端，指标/日志使用各自流，单次管理 RPC 保持一元。mTLS 只在 Agent 与面板都支持的部署使用；P1 不改现有 Agent TLS 接入、不要求用户手签证书。先做连接适配及身份/错误契约，自动化用夹具，不做节点接入管理业务。
- **浏览器 ↔ Panel**：`protobridge` 从 proto 描述生成 server-stream 和 bidi stream 的 WS 绑定，底层 [gorilla/websocket](https://pkg.go.dev/github.com/gorilla/websocket#hdr-Concurrency)，浏览器不直接跑原生 gRPC。尚未核实符合该描述的同名第三方组件；默认用 [Go protogen](https://pkg.go.dev/google.golang.org/protobuf/compiler/protogen) 与薄的仓内 `protobridge` 生成器，不引入第二个运行服务。只为已定义的浏览器流契约生成绑定，权限、实例解析与生命周期仍走应用服务，不生成全 RPC 透传。本轮以私有测试夹具覆盖两个流向，不发布终端/日志等业务 WS 路由。
- **流语义**：每个连接单读单写，收发分别用 goroutine，设消息大小、分块/背压、超时和统一取消；不吞错误、不无限排队、不自动重发已发输入。后续流首帧核对节点与实例运行代次，断开仅取消订阅，按原代次/序号接回；写请求回执不明时先对账。文件正文沿用浏览器直连节点的 HTTP(S)，按节点明示的传输方式使用票据，不改写协议；WebSocket 分块不替代直传，短期票据与 Agent 管理凭据分离。
- **进程**：启动、停止、命令、日志与资源在独立 Agent 和已有 Runner/Engine 侧。`os/exec` 是 Go 执行组件需要拉起本机受管程序时的对应机制（参数分开传），不是重写 Rust Agent 或让 Gin 执行游戏命令的理由。现有 Rust 进程适配和运行所有权保持不变；Panel 或 Agent 管理进程重启不能等同于停止游戏。P1 业务进程执行无新增。

### 5. 前端宿主与插件开发协议

- React + Semi Design 2.x；宿主只加载一次全局主题，集中注入 Semi Token 与明暗模式，Remote 消费 `--semi-*`，不修改宿主 Token、主题属性、全局布局或 Semi 全局选择器。参考已核对的 [Semi 暗色规则](https://semi.design/zh-CN/advanced/dark-mode)及[主题文档](https://semi.design/zh-CN/advanced/customize-theme)；不确定色板、字体、布局或页面设计。
- [Module Federation 2.0](https://module-federation.io/guide/start/quick-start) Host 定义 `Dashboard`、`Config`、`Page` 插槽含义和类型；Remote 用稳定 ID、协议版本、兼容范围和导出组件声明挂载，React、ReactDOM、`@douyinfe/semi-ui` 使用 [singleton 共享](https://module-federation.io/configure/shared.html)，不能由 Remote 隐式替换宿主版本。组件级错误隔离，加载失败或版本不兼容应可诊断且不拖垮 Host。P1 验证随包 Remote 能挂载，不做插件市场、远端任意脚本加载或用户业务配置页。
- Remote 自有样式默认强制 CSS Modules，由构建检查捕捉全局选择器、全局 reset 和主题覆盖；样式污染风险较高可选择 Shadow DOM，通过宿主传递 Token、处理 Shadow 内必要样式和 Semi 弹层 Portal 容器（例如经 `getPopupContainer`）。CSS Modules/Shadow DOM 不隔离 JS 权限，Module Federation 同页执行的 Remote 是受信代码；不把它当给任意用户加载第三方脚本的沙盒。
- 前端子代理读项目规则、实际加载所需技能并查 Semi MCP。无负责人设计图或代码时，依需求自行设计并延续项目统一风格；有参考则严格遵循。主代理只交功能、数据/权限、接口、规定的技术协议与验收交付，不指定视觉风格、布局或如何实现页面。出包前仅类型检查、构建和必要的非浏览器检查，UI 实测由负责人执行。

### 6. 开发、编译与安装更新接线

1. **开发入口**：保留主仓 [Windows 入口](../../dev.ps1)、[Linux 入口](../../dev.sh)，复用 [Agent 开发启动器](../../GSM-agent/tools/dev-run/src/main.rs)的菜单、缓存、会话和停机管理。增加仅 Agent（保留调试客户端）、仅 Panel、两者同开的选择；可查看实际地址、状态和日志，停机仅处理选中工作区拥有的进程，任一未启动不得假成功。不默认加载正式配置，不停正式服务。两者同启可分别调试，不把自动注册节点或用户当成依赖。
2. **编译打包**：编译菜单和等价非交互路径都支持仅 Agent（保留原插件选择）、仅 Panel、两者；Agent-only 不依赖前端和 Panel 工具链。Panel 的开发构建与正式包同源，前端产物先构建后嵌入，版本与摘要从实际产物生成；只编译或打包不会默认应用更新。复用 [现有发行器](../../GSM-agent/tools/dev-run/src/release.rs)和 [发行包解析器](../../GSM-agent/crates/release-package/src/lib.rs)，不另造压缩包格式。向清单增 `gsm-panel` 类型及摘要；按需升清单版本，保留 v1/v2 Agent-only 的读取和原输出。若旧入口不认识合包，给出使用同次新版入口的明确说明。目标机不需要 Git、Node、Go、Rust、SQLite 服务或 Docker 才能安装面板。
3. **一个安装程序**：沿用 [gsm-setup](../../GSM-agent/tools/setup/src/main.rs) 和[安装管理约束](../../GSM-agent/docs/constraints/installer.md)的现有离线及安全行为。用户仍只拿同目录的包和入口（Windows 双击 EXE，Linux 执行彩色中文脚本，不手工解压、不联网）；按清单首装 Agent、Panel 或同机两者。无 Agent 记录的 Panel-only 要正常启动、管理和卸载；已有 Agent 安装可原地增装 Panel，不重建 Agent 状态。Windows 延续当前用户后台托管，Linux 由同一程序登记独立低权限 Panel 服务；不加入 Docker 组、不共享 Agent 管理权限。复用清单、选装、安装根归属核验、状态、启停重启、卸载和更新运行环境；无包仍能管理已经安装的组件。卸载保留数据为默认，显式清理也只处理选中组件所拥有的数据。
4. **一个更新程序**：复用 [现有独立更新执行器](../../GSM-agent/tools/setup/src/package_updater.rs)，让统一安装管理入口和现有受支持的更新流程共用组件选择、校验、暂存、切换、回滚与恢复逻辑。用户不另启维护脚本；可只更新 Agent、只更新 Panel、或同时更新，旧插件单项热更保持，不把两个程序硬绑版本。复用 Agent 的原生状态校验、管理 API、现有远程交接与安全边界；远程 Agent 更新不能选择 Panel，不用节点凭据更新面板服务器。旧节点仍可用原 Agent-only 包，P1 不要求它接受新版合包。Panel 更新只通过本机统一菜单，不增网络自更端点。
5. **更新与恢复**：核对归属、版本、平台和摘要，先完整暂存再动正在运行的组件。等被选中进程退出后原子切换二进制/载荷指针；原先运行的才恢复启动并核对实际候选版本、就绪与登记。原先停止的保持停止，仍完成静态兼容核对。异常时按持久记录恢复上个可用版本，保留未选组件、配置、数据库、会话、节点身份、插件选择和业务数据。SQLite 迁移必须事务化，并保障回退兼容；若不能兼容，先做一致性备份并明确恢复策略，不静默覆盖已产生的新数据。并发本地/远程更新不得争抢同一组件，断电/中断重开能核对并恢复；同版同摘要不重启。只允许安全 API 和有明确后果的针对性拦截，不增加发行签名、IP、宿主路径或二次审批的通用门槛。

**共享工具改造决定**：纯插件不能实现未安装 Agent 时的进程托管和离线更新；独立安装器会重复选择、归属核验和恢复。复用发行解析、现有入口与本机安装锁；Panel 用独立记录、载荷与托管，保留旧 Agent 记录及远程 Agent 更新的事务边界。两者同时选择时分别提交、分别报告，先核对所选载荷；中途失败不把另一组件伪报成功，也不无故回退其已完成的独立更新。Panel 用 `release-info` 提供不可由环境变量覆盖的构建版本与 SQLite schema，启动前检查嵌入入口，就绪由本机健康接口验证。P1 对已管理面板仅自动切换兼容同 schema 的构建；不兼容时在停止进程前拒绝并提示备份和人工迁移，不自动覆盖 SQLite 或会话。未改变节点协议、Agent 内核或旧插件的安装和热更新。

### 7. 交付前验证与负责人验收

- **开发者只做逻辑和构建验证**：Panel Go 单测及内存 handler/临时 SQLite，覆盖初始化、会话只存哈希与跨重启读取、过期/撤销、角色和归属、Key 作用域、生成可重现、驱动注册、TLS/h2c 节点选路和两种 WS 流的边界。用 HTTP 与 HTTPS 两组请求夹具验证登录不强制重定向、Cookie 属性正确、REST/MCP 同样鉴权、WS 握手不豁免来源与会话检查；用成对用例核对失败和正常用法。不连接真实节点、不启动对外服务。前端做类型检查和实际构建，核对 Host/Remote 资产与生成接口，不操作浏览器。
- **共享工具逻辑回归**：验证清单 v1/v2、新旧组件记录、仅 Panel、仅 Agent、合包、存量增装、只更新一项、缺包管理、同版无需重启、损坏/错平台、归属不符、原运行/停止状态、候选失败/中断回退和数据保留。夹具不得启动正式服务或更新已有开发节点。核对 Windows x86_64 ZIP/EXE 与 Linux x86_64 TAR.GZ/脚本同次构建、静态载荷和 SHA-256；基线不兼容或缺包须如实披露，不用旧构建充数。
- **由负责人做实机验收**：使用交付的同目录最终入口和包，验证 Windows/Linux 的仅面板、仅 Agent、两者同机首装，以及存量增装、选择性更新和失败恢复；检查取消/重开、无包管理、正式与开发路径、首次登录、实际状态与版本。用非回环 HTTP 验证可登录、加载 Host/Remote 和调用 REST/MCP，再验证 HTTPS 正常；文件直传及终端尚未列入首轮实机用例。核对面板更新不重启 Agent、无关进程或游戏，Agent 更新不动 Panel 数据与会话。未实测标「已构建交付，未实测／待负责人验收」，不宣称生产验收通过。
- **唯一最终使用文档**：实施交付时在本仓新增或原地维护 `docs/usage.md`，只写这一份面向最终用户的文档；同批发行包的说明复用该源，记录实际安装/启动/更新/回退/卸载和最小 REST/MCP 用法、平台版本与产物链接/SHA-256、验证状态和已知缺口。不要先写不存在的菜单步骤，封包后补录整包摘要，不另写阶段教程、报告或第二份用法。Agent 历史说明、验收证据不改写成 P1 结论。
