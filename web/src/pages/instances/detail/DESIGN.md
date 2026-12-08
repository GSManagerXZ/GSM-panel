# 实例详情（C）设计记录

开发用记录，不随页面加载。面板全局设计记录在 `web/docs/design-principles.md`；本文件只记详情页在本轮的取舍，避免后来者重新发明。

## 依据

- 负责人参考图 `web/参考界面/f0ead1b2-6fe2-45b3-8726-f6da7fb3963f.png`：**只借布局**（左功能侧栏 / 右侧身份行与电源 / 终端或状态区 / 事实卡 / 指标卡），配色、图标与控件全部用本项目 Semi 2.105.2。
- 参考图里没有真实数据的入口一律不做：在线玩家、磁盘容量、RCON、文件、备份、Steam 不出现，也不做占位。
- 开发文档 §2/§3/§4：两种角色权限、终端与资源的事实口径、分配与删除语义。

## 方向契约

**THESIS**：详情页回答「这个实例现在到底在跑什么、我能对它做什么」。首屏是终端/状态主区，不是卡片墙；电源动作永远在身份行右侧同一位置，随状态换形（开启 → 停止 → 立即终止）。

**OWN-WORLD**：Semi 标准控件 + `--semi-*` 变量。中性底（`bg-0` 内容、`bg-1` 侧栏与卡片），`primary` 只用于主操作与当前侧栏项，`success/warning/danger` 只承担运行状态语义。唯一固定色是终端画布：ANSI 输出需要稳定的深底以保证对比度（明暗主题下都是深底，与参考图一致），只在 `.terminal` 作用域内定义 `--gsm-term-*`，不外泄、不覆盖 Semi 变量。

**STORY**：管理员进入后先看终端输出或状态，再读运行事实（节点/类型、状态与代次、工作目录、分配与到期），再看 CPU/内存/任务数（Docker 另有网络累计与速率）。管理动作收在实例侧栏，点开是二级弹窗（`›` 表示还有一层）。普通用户只看到状态、资源、电源与终端，没有编辑、分配、目录与删除。

**FIRST VIEWPORT**：左侧 200px 实例功能侧栏（返回、控制台/资源/已保存配置、编辑/分配/删除），右侧宽列：身份行（图标、名称、状态 Tag、节点 · 类型 · 代次 · 实例 ID、右侧电源组 + 刷新）→ 终端或状态主区（最小 320px，可撑到内容区）→ 事实卡 4 列 → 指标卡 2–3 列。

**FORM**：Operate 界面，code-led（有负责人的布局参考图，无像素级 comp；`seed: none (pinned)`）。签名动作是「状态换形」的电源组与终端里的真实 ANSI 输出，其余克制。

**FINISH**：unreviewed and undocumented is unfinished；本轮按约定只做 typecheck、纯逻辑测试与机械检测，浏览器实测由负责人执行。

## 布局与信息架构

| 区域 | 内容 | 事实来源 |
| --- | --- | --- |
| 侧栏 | 返回实例列表；控制台 / 资源 / 已保存配置（锚点）；编辑实例 › / 分配实例 › / 删除实例（仅管理员） | 角色 + 详情能力 |
| 身份行 | 名称、状态 Tag、节点名、类型、当前代次、实例 ID、终端尺寸 | `GET /instances/{id}` |
| 电源组 | 开启 / 重启 / 停止；停止中同一位置换「立即终止」；未知态全部禁用并说明。正常停止与强停分别以 `gracefulStop`/`forceStop` 为准，旧 Runner 不冒充可用 | `POST /instances/{id}/power` + 操作轮询 |
| 主区 | 终端与资源只认服务器核实的 `terminal`/`resources` 位 === true（后端按实际运行代次计算）；位缺失或 false 时不显示、不订阅，不按已保存配置猜支持 | 终端 WS / 资源 WS / 详情 |
| 在办操作 | 管理员看到 `operationId` 时可按编号只读查看 `steps`（目标、原因、原请求/任务编号，`status='leftUnchanged'` 显示「保留」）；`pending/running/needsReview` 都算在办（后端 opLive），只阻塞 start/stop/restart；completed/failed 是历史结果，不挡电源；停止中的强停仍可独立提交 | `GET /instance-operations/{op}` |
| 编辑保存 | 「仅保存」与「保存并重启」分开；后端 PUT 只回 OperationView（没有「直接返回实例」的旧接口，未核实），以回执 `operation.action` 区分保存阶段与重启阶段：`edit.completed` 不报重启成功，`restart.failed` 不报保存失败，`action=restart` 回执立即关闭弹窗（避免模态层挡住强停）；`id` 为空、缺 `action`/非 edit|restart、`status` 为空都按畸形回执拒绝 | `PUT /instances/{id}` + 操作轮询 |
| 事实卡 | 节点与类型、运行状态与运行时长、工作目录（管理员，可复制）、分配与到期 | 详情（管理员字段） |
| 指标卡 | CPU（100% = 1 核）、内存、任务数；Docker 另加网络（累计+速率）与块 I/O（累计读写）；缺失项不渲染 | 资源 WS |
| 已保存配置 | 程序/镜像、参数、端口、挂载、环境变量数量、启动限额、停止输入；与「当前运行」分开 | 详情 `config`（管理员） |

## 状态矩阵

| 情形 | 表现 |
| --- | --- |
| 详情加载中 | 骨架块 + `aria-busy`，尺寸与最终布局一致，不跳动 |
| 详情读取失败 | `Banner type="danger"`：哪一步失败、实际原因、可重试；返回列表仍可用 |
| 403/404（普通用户越权或实例不存在） | 说明「没有访问权限或实例不存在」，只保留返回，不显示任何业务字段 |
| 状态未知 | Tag 灰色原样显示后端字符串 + 最后观测时间；电源全部禁用，不把未知当已停止 |
| 启动中 / 停止中 | 电源组按位置换形；停止中显示「立即终止」并单独确认 |
| 电源已受理 | 按钮 loading + 状态行「已受理，等待节点结果」；轮询超时改口径「已受理但未拿到终态，请刷新」 |
| 终端未运行 | 不建立连接，写明「程序未运行，没有可附着的终端」 |
| 终端附着中 / 已附着 | 状态行给连接状态、实际 cols×rows、最后已消费序号 |
| 终端缺口 | 顶部 `Banner type="warning"`：「历史输出有缺口，从 #N 起可用」，不跨缺口伪造 |
| 终端退出 | 常驻说明带退出码（节点没给就写未返回）；停止流并刷新详情 |
| 终端失败 | `Banner type="danger"` 给协议码与原因，提供「接回」（重连一次，不重放输入） |
| 资源不可用 | 不显示指标卡，写明原因（能力缺失 / 未运行 / 无委派） |
| 资源缺值 | 单项显示「不可用」；首样本没有差值时速率显示等待第二个样本，不填 0 |
| 标签页隐藏 | 断开资源订阅并说明；回到可见且仍运行再订阅一次 |
| 普通用户 | 无侧栏管理动作、无工作目录/配置/目录信息；到期信息只读 |

## 组件与样式映射

| 需求 | 用法 |
| --- | --- |
| 侧栏 | `Nav`（vertical，`selectedKeys` 受控，键盘可达）+ 管理动作 `Button theme="borderless"` 列表 |
| 弹窗 | `Modal`（`maskClosable={false}`，自带焦点陷阱与 Esc 关闭） |
| 表单 | `Form` + `Form.Input` / `Form.Checkbox`；字段级 `validator`；`Form.useForm()` 取校验 |
| 分配成员 | `Input`（搜索）+ `Checkbox` 列表（自管滚动区），`InputNumber`（天），`DatePicker type="dateTime"` |
| 电源 | `Button`（solid primary=开启，danger=停止/立即终止，`loading` 表示已受理） |
| 图标按钮 | `Tooltip`（`trigger` 含 focus）+ `aria-label` |
| 状态/标签 | `Tag`（沿用 `instanceStateMeta` 的语义色） |
| 指标 | 自绘 SVG 折线（`role="img"` + 文本值同屏），无图表库、无动画 |
| 终端 | `@xterm/xterm` + `@xterm/addon-fit`（MIT）；许可证随构建进入 `dist/licenses/`，源文件在 `web/public/licenses/xterm-LICENSE.txt`、`xterm-addon-fit-LICENSE.txt` |
| 复制 | `lib/clipboard` 的 `copyWithNotice`，HTTP 下退回选中文本 |

## 可访问性

- 页面 `h1` 为实例名并接收焦点；区块标题用 `h2`（`Typography.Title component="h2"`）。
- 电源组有 `role="group" aria-label="电源操作"`；禁用态通过 `disabled` + 可见说明给出原因，不只靠颜色。
- 终端容器带 `aria-label`，状态行 `role="status"`；xterm 关闭 OSC 0/1/2/8/52，远端输出不能改标题、开链接或碰剪贴板。
- 删除倒计时用服务员端 `notBefore`，按钮禁用文本说明剩余秒数；可确认时用隐藏 live region 播报一次。
- 尊重 `prefers-reduced-motion`：本页没有入场动画，进度只用文字与 Semi 自带 loading。

## 响应式

- `>1080px`：侧栏 200px + 主列；事实卡 4 列、指标卡 3 列。
- `≤1080px`：侧栏改横向可滚动条（不折叠成抽屉，顶栏不受影响），事实卡 2 列、指标卡 2 列。
- `≤640px`：全部单列；终端高度降到 300px 并允许内部滚动；弹窗用 `width="100%"` 的 Semi Modal。

## 验证边界

- 本轮执行：`npm run typecheck`、`npm run test:detail`（20 项纯逻辑：WS 帧与资源换算、实际运行代次的终端/资源能力、电源换形与能力位、操作阶段与在办判定、保存并重启的 action 分阶段、畸形保存回执、删除预览乱序与重复确认、int64 写请求、图表）、`impeccable detect`（空结果）。
- 未执行：浏览器实机、真实节点、真实 WS。界面与交互由负责人验收。
