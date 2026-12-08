# 面板前端设计约束（P1 框架页）

本文件保留 P1 框架页及随后登录页的设计记录，不是对外文档。后续页面的导航与图标按[项目界面规则](../../AGENTS.md#界面与导航)：采用顶部导航，不延用本文件记录的桌面侧栏、窄屏侧栏折叠方案或桌面导航一律同时显示文字的旧约定。主题、Remote 隔离和登录页专项约束不因此变更。

> 关于设计工具产物：本仓写入范围只到 `GSM-panel/web/**`，因此不创建仓库根的 `PRODUCT.md` / `DESIGN.md`，也不生成 `.impeccable/` 工作目录。`impeccable context` 因此报 `NO_PRODUCT_MD`，机械检测器 `detect` 仍可运行并对源码给出结论。本文件代替本轮的设计系统记录；方向契约见文末。

## 场景与界面模式

- 使用者是本轮的首个管理员，在办公机、笔记本或弱光机房旁检查刚部署的 GSM 4.0 面板：登录、确认版本与就绪、确认 REST/MCP/插件接线。典型任务是核对，不是长时间创作。
- 因此本轮界面为 Operate 型工作界面：熟悉的中后台结构（顶栏 + 侧栏 + 内容区）、Semi 标准控件、紧凑密度。表达只出现在四处：字号层级、色盘用法、密度、一个签名动作。

## 主题与色板

- 主题由宿主集中持有，切到暗色只走 Semi 官方机制：`document.body[theme-mode="dark"]`。默认跟随系统 `prefers-color-scheme`，用户可显式选择浅色/暗色/跟随系统。
- 不覆写任何 `--semi-*` 设计变量，不改 Semi 全局选择器。自有样式只用 `--semi-color-*`、`--semi-shadow-*` 等变量取值，因此明暗两套色盘自动跟随。
- 颜色只承担语义：`success` 绿=正常，`warning` 琥珀=降级/提示，`danger` 红=错误，`grey` 中性=未知。不做纯装饰性着色。

## 字体与密度

- 正文与标题沿用 Semi 默认字体栈与字号；页面标题 `Typography.Title heading={3}`，区块标题 `heading={5}`。
- 辅助说明固定 13px，页脚注脚 12px；不覆写 Semi 组件内部字号。版本号、端点、时间戳、协议版本等测量性数据用等宽栈（CSS Modules 内定义 `.mono`），避免与正文混淆。等宽只用于这类数据，不用于装饰。
- 间距节奏：区块之间 32px，卡片内部 16px，行内元素 8px。标题上方留白大于下方。

## 签名动作

- 仪表盘核心是一条「接线链」：用 Semi `Timeline` 的连接线表示框架组件的依赖顺序（面板进程 → 数据库 → 会话 → REST → MCP → 前端 Remote），节点颜色即真实状态，节点内容是该组件真实返回值（版本、端点、工具名、Remote ID）。链不是装饰图，每一环都必须来自 `/api/v1/status` 的实际响应。

## 状态矩阵

| 状态 | 表现 |
| --- | --- |
| 会话加载 | 居中 `Spin`，`aria-busy`，不闪烁布局 |
| 未登录 / 401 | 登录页；不展示任何业务数据 |
| status 请求失败 | `Banner type="danger"` 说明失败步骤与原因，提供「重试」 |
| 组件状态未知字段 | 原样显示后端字符串，Tag 用灰色，不猜测语义 |
| Remote 加载中 | 插槽内 `Spin` + 文案「正在加载随包 Remote」 |
| Remote 加载失败 | `Banner type="danger"` + 可展开诊断（错误信息与入口地址）+「重试」 |
| Remote 协议不兼容 | `Banner type="warning"` 列出期望范围与实际版本，不渲染 Remote 组件 |
| 明文 HTTP | `status.transport.warning` 为真时显示 `Banner type="warning"`，只提示不阻断 |
| 长文本 | 端点、ID 用等宽并可换行；`Typography.Text ellipsis` 仅在有明确宽度时使用 |

## 可访问性

- 所有图标按钮带 `aria-label`；桌面同时显示文字，窄屏只留图标与可读名称。导航用 `Nav` 的键盘行为。
- 焦点可见：全局 `:focus-visible` 用 `--semi-color-focus-border` 描边，不依赖颜色变化。
- 异步状态容器用 `aria-live="polite"`（状态区）与 `aria-busy`（加载区）。
- 尊重 `prefers-reduced-motion: reduce`：关闭自有过渡，仅保留 Semi 组件默认行为。

## 隔离与工程约束

- Host 与 Remote 均使用 CSS Modules（`*.module.css`）；Remote 不引入 Semi 全局 CSS，也不写全局选择器。
- 只允许两条 bundle：宿主 `dist/` 与 Remote `dist/remote/`（`base` 为 `/remote/`），运行时用 `document.baseURI` 解析 Remote 入口，保证同源相对、无 CDN。
- Remote 构建用空的 `rollupOptions.input`：`remoteEntry.js` 与暴露模块由 federation 插件产出，不需要应用入口（不写 input 会回退到宿主 `index.html`，把整个宿主壳层再打包一份）。`dts: false` 关闭 `@mf-types` 声明生成。
- `npm run build` 在 `build:remote` 后运行 `scripts/check-remote-output.mjs`：断言 `dist/remote` 顶层只有 `remoteEntry.js` 与 `assets/`（不含 `.html` 占位或 `@mf-types*`），并检查产物 CSS 无全局选择器、`:global`、Semi 全局类与 `@import`，阻止 Remote 源码写 `theme-mode` 或 `--semi-*`。
- React / ReactDOM / `@douyinfe/semi-ui` / `@douyinfe/semi-icons` 由宿主单例提供；Remote 以 `singleton` 声明，且 `react` 需 `eager`，否则 `jsx-runtime` 在模块求值期不可用。
- 插槽内容按组件级错误边界隔离：任一 Remote 面板抛错或版本不兼容，只降级该插槽，宿主壳层保持可用。

## 方向契约（P1 框架页）

**THESIS**：一个可核对的接线视图。首屏不是「指标卡片墙」，而是一条从面板进程到前端 Remote 的链；链上每一环都带后端真实返回值，异常处就地重试。链不是装饰图，删掉任何一环都会让「框架到底接没接上」无法回答。

**OWN-WORLD**：Semi 2.x 标准控件 + `--semi-*` 变量。中性底（`bg-0` 内容、`bg-1` 侧栏与卡片），单一 `primary` 色只用于主操作、当前导航项和链上的「进行中」节点；`success/warning/danger` 只承担状态语义。等宽字体仅出现在版本号、端点、协议版本、工具名这类测量数据上；不用渐变、不用自绘图标、不给卡片叠阴影。

**STORY**：管理员登录后十秒内回答三个问题——面板版本对不对、库和会话活着吗、REST/MCP/Remote 是否接上。发现不对时能读到失败步骤、原始错误与入口地址，并能重试；即使 Remote 加载失败，后端状态仍然可读。

**FIRST VIEWPORT**：56px 顶栏（品牌、主题、账号），左侧 224px 插槽导航；内容区首屏是标题行（右侧「刷新状态」是唯一主操作）、左 1.4fr 的接线链与右 1fr 的框架事实并列，再往下是 Dashboard 插槽面板。窄屏把侧栏导航折叠进顶栏第二行，链与事实改为单列。

**FORM**：Operate 界面，代码主导（无设计稿、无竞品截图，负责人仅指定 Semi + 克制的工作界面）。签名动作 = Semi `Timeline` 绘制的接线链，节点颜色即真实状态。`seed: none (pinned)`：方向由本轮委派说明与既有 `design-principles.md` 固定，未跑 concept-seed 掷签，也没有可视化 comp。

**FINISH**：unreviewed and undocumented is unfinished；本轮的「review」受写入范围限制，只做类型检查、构建与机械检测，浏览器实测由负责人执行；设计记录只写在本文件。

## 布局与信息架构（本轮落地）

| 区域 | 内容 | 说明 |
| --- | --- | --- |
| 顶栏 | 品牌、主题选择、账号与退出 | 主题选择列出「跟随系统/浅色/深色」，当前项打勾；账号菜单显示真实角色 |
| 侧栏 | 框架概览 / 配置验证 / 页面渲染 | 三个插槽各一页；底部署名宿主插槽协议与 Remote ID，均为契约常量 |
| 框架概览 | 接线链 + 框架事实 + 传输提示 + Dashboard 插槽 + 原始响应 | 数据只来自 `/api/v1/status` 与 `/api/v1/auth/session` |
| 配置验证 | 宿主/Remote 边界说明 + Config 插槽 | Remote 只读 `--semi-*` 采样，证明主题由宿主单点持有 |
| 页面渲染 | 插槽说明 + Page 插槽 | Remote 展示端点复制与浏览器传输事实，验证整页内容与复制降级 |

插槽面板统一为 Semi `Card`：标题、Remote 状态标签（加载中/已挂载/加载失败/协议不兼容）、内容区、页脚的单例核对报告。面板内部不再嵌套卡片。

## 组件与状态映射

| 需求 | 组件与规则 |
| --- | --- |
| 页面标题 / 区块标题 | `Typography.Title heading={3}` / `heading={5}` |
| 链、状态标签 | `Timeline`（`dataSource`）+ `Tag`；未知状态原样显示后端字符串，色只用灰 |
| 键值事实 | `Descriptions`（`align="left"`），测量值套等宽类 |
| 加载 | 首屏会话用居中 `Spin`；状态区用 `Skeleton`；插槽内用 `Spin` +「正在加载随包 Remote」 |
| 失败 / 降级 | `Banner type="danger"` 说明失败步骤、原因、可否重试；协议不兼容用 `type="warning"` |
| 空态 | `Empty`：说明缺哪个字段、去哪里看原始响应 |
| 复制（Remote） | `Button`（`aria-label="复制…"`）+ 自有 `copyText`：先试异步剪贴板，HTTP 或权限被拒时退回隐藏 textarea + `execCommand`，按真实结果提示「已复制」或「手动选中」 |
| 主题/账号菜单 | `Dropdown`（`trigger="click"`、`showTick`） |
| 导航 | `Nav`（桌面竖直、窄屏水平），`items` 在模块级定义一次以保持引用稳定 |

## 验证边界

- 本轮只做 `npm run typecheck`、`npm run build` 与机械检测；不启动正式服务、不做浏览器实机与截图评审。裁决口径：**已构建交付，未实测／待负责人验收**。
- 暗色与窄屏依据 Semi 官方机制与 CSS 断点编写，未经实机截图确认。

## 登录页（按负责人参考界面重做）

负责人提供了参考实现（`web/参考界面/GSM-panel/prototype/src/features/auth/` 与 `styles/global.css` 的登录段），并要求按该样式重做登录页，另外加品牌 logo、标签页图标、游戏风格与打字机效果。该要求优先于上文「不做渐变、等宽只用于测量数据」的默认口径，**只作用于登录这一张页面**，其余页面不改。

- 结构：全屏舞台 = 点阵背景（`pages/LoginDotRippleCanvas.tsx`）+ 56px 透明顶栏（logo、品牌名、版本 chip、主题菜单）+ 居中玻璃卡片 + 卡片下方握手日志 + 40px 页脚。
- 色：只从 `--semi-color-*` 取值，不覆写 Semi 变量。卡片底色 `color-mix(in srgb, var(--semi-color-bg-1) 82%, transparent)`，此前先写一条不透明回退；背景辉光用 `primary-light-default` / `info-light-default`，随 `theme-mode` 自动换成明暗两套。
- 点阵 canvas：颜色从 `--semi-color-text-2 / primary / info / success` 解析。自定义属性在计算值里可能是 `rgba(var(--semi-blue-5), 1)` 这种引用，所以挂一个隐藏探针元素读浏览器解析后的真实颜色；主题切换时整块重建。`prefers-reduced-motion: reduce` 时只画静态点阵，不生成波纹、不跑环境波。
- 游戏化装饰只有两处：卡片四角的 HUD 角标（`::after` 的 8 层背景渐变，零额外 DOM）与等宽的数字/端点。不用霓虹渐变文字、不自绘图标、不给卡片叠加多层阴影。
- 打字机：卡片下方一行握手日志逐字输出（32ms/字），文本来自 `/api/v1/health` 的真实结果（版本、数据库、前端资源），失败时输出失败原因。`prefers-reduced-motion` 时一次显示完整文本；视觉打字部分 `aria-hidden`，同一句话放进 `.srOnly` 给读屏一次读完。
- 反馈：登录成功 `Toast.success`；凭据错误与参数缺失一律 `Toast.warning`（负责人口径：错误用警告）。失败文案优先用后端给出的原因（`ApiError.reason`），网络/5xx 保留「哪一步失败、实际原因、能否重试」的完整说明。登录失败不再用常驻 Banner，表单只保留必填校验（`validateStatus` 标红 + `aria-invalid`）。
- 传输提示按事实显示：HTTPS「TLS 加密」、回环 HTTP「本机明文」、非回环 HTTP「明文传输」并保留风险 Banner；用 `Tag type="ghost"`，避免明暗两套下出现高饱和实心胶囊。
- 品牌资产：`web/public/logo/logo2.png`（与 `GameServerManager-网站/client/public/logo/logo2.png` 同一张图）用于顶栏；`favicon-64.png` 由同一张图缩放生成，供 `index.html` 的 `<link rel="icon">`。
- 工程约束：`vite.remote.config.ts` 增加 `publicDir: false`。宿主的 `public/` 只属于宿主，否则 Remote 构建会把它复制进 `dist/remote`，`check:remote` 会因顶层出现 `logo/` 直接失败。
- 验证：`npm run typecheck`、`npm run build`（含 `check:remote`）与 `impeccable detect --json --changed`（空结果）通过；用构建产物在 1440×900、390×844 核对明暗两套与两种 Toast，实测走本轮临时静态服务 + Playwright，不涉及正式服务与真实节点。

## 个人中心：REST API 对接与接口文档

- **位置**：REST 对接入口是个人中心内的一张「REST API 对接」卡片，位于「账号」「MCP 连接」之后、「API Key」之前；不新增路由、不改顶栏。REST 与 MCP 共用同一把 API Key，撤销后两边立即失效，页面不显示也不保存密钥明文。
- **数据来源**：接口列表只从 `GET /api/v1/openapi.json` 运行时读取（随面板编译嵌入），不维护手写接口清单；页面只读，不发起接口调用，也不请求文档里出现的外部链接。解析只跟随文档内的局部 `$ref`，并按 OpenAPI 3.1 语义保留 `$ref` 同级字段（如具体响应覆盖公共错误结构的说明）。
- **信息架构**：连接段给基地址 `window.location.origin + /api/v1`、`Authorization: Bearer <API_KEY>` 与一条可用的 `GET /api/v1/version` 示例，三者可复制；文档段给来源与版本、文档级说明、鉴权筛选与搜索、按路径资源段分组的折叠列表和原始 JSON 下载。
- **默认视图与归类**：默认只展开「对接接口（API Key）」；公开、浏览器会话、全部按文档 `security` 归类，数量由文档计算，分组名取自路径，均不手写。用户管理等会话接口需切到「浏览器会话」分组（或按路径、说明搜索）查看。
- **每个接口**：标题给出方法、路径、用途与鉴权；展开后依次是说明、鉴权详情、参数（名称、类型、位置、必填、说明、约束）、请求体字段（嵌套用 `.`、数组用 `[]`，如 `items[].id`）、响应（状态、说明、媒体类型、结构名、字段、响应头）。没有参数或请求体时写明空态，不用空白代替。
- **文案口径**：浏览器会话接口需要登录后的会话 Cookie；登录与写操作还要求 Origin 与面板地址同源，`GET` 查询不校验 Origin；请求体上限等全局约定来自文档级 `description`，原样显示在「接口文档」标题下。角色要求以接口说明为准。
- **视觉与状态**：只用 Semi 组件与 `--semi-*` 变量；方法只按只读／写入／删除着色，鉴权标签灰（公开）／琥珀（API Key）／蓝（浏览器会话），状态码 2xx 绿、4xx/5xx 红、`default` 灰；参数与响应共用同一套细边框行，不嵌套卡片、不加装饰性渐变与阴影；长路径与字段名等宽并换行。加载用 `Skeleton`，失败用 `Banner` 说明原因并可重试，筛选无结果用 `Empty` 说明如何恢复；复制统一走 `copyWithNotice`，HTTP 下退回选中文本手动复制。

## 0.1.8 全局页面视觉统一（顶栏壳层与管理页）

- **画布与卡片层级**：在明暗两套色盘下均仅消费 `--semi-color-*` 变量与 `color-mix()`，已登录壳层底色采用 `fill-0` 与 `bg-0` 的轻度混合并叠加顶部极淡 `primary-light` 氛围光晕，使 `bg-1` 圆角卡片（12px + 细边框）在浅色模式下也能与画布清晰分层。
- **吸顶顶栏与窄屏适配**：顶栏采用半透明磨砂吸顶结构与顶部细渐变强调线（与登录页卡片同源），集成品牌点击回概览、实时版本胶囊（`v0.1.8`）、胶囊轨道式 `TopNav`、中性权重 `ThemeMenu` 与头像账号菜单；520px 以下自动切换紧凑短文案（保留完整 `aria-label`），保证全部一级入口在 390px 宽屏不裁切。
- **全宽表格与零截断**：修正 `Table` 传入小于容器宽度的固定 `scroll.x` 导致右侧大片留白的问题，统一收口为带工具栏和分页底栏的 `.tableCard` 全宽容器；UTC 时间戳、文件名、字节大小与 ID 标签保持不换行。
- **独立 API 接口页（`#/api`）**：按负责人要求，将原个人中心内的 REST API 接入地址、MCP Streamable HTTP 端点与 OpenAPI 3.1 只读文档提升为独立页面（`ApiDocsPage`，所有已登录角色均可访问），顶栏主导航与账号下拉菜单均提供直达入口；个人中心（`#/me`）聚焦「账号身份」「API Key 签发/撤销」「我的活动」并提供一键跳转。
- **用户创建与管理表单优化**：`CreateUserDialog` 升级为双栏可视化「用户组」权限选择卡（普通用户 / 超级管理）、实时字符计数、16 位随机强密码生成器（`crypto.getRandomValues` + 一键复制）与实时密码长度/强度及确认一致反馈；`ResetPasswordDialog` 与 `BanUserDialog` 同步统一头像目标卡与语义提示。
- **功能页统一增强**：`PageHeader` 引入与登录页同源的语义图标块与状态胶囊；`DashboardPage` 修复 `transport.warning` 字符串契约并补充 4 张真实数据概览卡；`SettingsPage` 保持严格只读边界，提供真实运行事实、管理快捷入口与 `GSM_PANEL_*` 启动参数说明；`UpgradePage` 增加拖拽/点击选择区（仍须手动点击提交）与卡片化范围/口径说明；`Remote` 保持纯 CSS Modules 且组件列表与宿主接线链同序。
