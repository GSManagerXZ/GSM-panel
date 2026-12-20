# 本轮：Panel 接入 Minecraft Bedrock 部署

## 当前接手状态

- 负责人追加要求：先将现有 Panel 源码提交到 `SuYvHan/GSM-panel` 的 `main`，Agent 暂不合并。本次是未完成对接的源码提交，不是可安装制品或正式发行。
- 已有后端业务、节点协议适配、原号查证和局部回归测试源码；下文是本轮完整目标，尚不代表全部实现。前端、REST/OpenAPI、MCP 注册及公开文档仍待完成，不能在页面使用 Bedrock 部署。
- 节点回执仅提供端口、传输协议及版本/目录/模板等证据，未返回完整 settings 或配置摘要；其余设置绑定原请求并由节点任务执行，不能宣称面板已逐项回读。

## 目标、范围与实现选择

- 对接已完成的 `minecraft.deployment` Bedrock 能力；保留现有 Java 版部署、受管 JDK、Docker 和模组管理行为。不修改 Agent 代码、内核、SDK、公共 Protobuf 或宿主权限。
- 节点端可由现有纯业务插件完成；Panel 负责用户授权、节点选择、回执核对、实例登记和审计。沿用现有 gRPC Invoke / GetTask、持久部署操作及任务中心，不另建队列或管理协议。代价是只支持插件实际提供的 Windows/Linux x86_64 原生模式和当前稳定版；不以 Java/Docker 或面板下载文件模拟缺失能力。

## 用户流程、权限及目标

- 超级管理从现有游戏部署入口选择 Minecraft Bedrock，查询实际目标节点环境和当前稳定版，填写独立部署目录、实例名及 Bedrock 服务器设置，明确同意 EULA 后提交。无外部设计稿，前端由指定专用角色按 Semi Design 2.x 与现有页面风格自行设计。
- 单节点复用已核实的唯一目标；多节点显式选择目标。所有写操作保存节点登记身份；切点清除旧环境/版本，迟到回执不得跨节点使用。普通用户不因此取得游戏部署或节点管理权限。
- Bedrock 不选择 JDK、Java 内存或 Docker 镜像。Windows 直接启动官方二进制，Linux 按节点模板使用 `/usr/bin/env LD_LIBRARY_PATH=.`。固定正常停机 `stop`，沿用一次回车语义，不自动启动游戏。

## 接口、任务、MCP 与审计

- REST 新增 `GET /api/v1/game-deployments/minecraft/bedrock/environment`、`GET .../bedrock/catalog`、`POST .../bedrock`；均走相同内部业务服务，显式注册 MCP `getMinecraftBedrockEnvironment`、`getMinecraftBedrockCatalog`、`deployMinecraftBedrockServer`。查询原操作复用 `getMinecraftOperation`，其编号可查环境、派发和实例保存阶段，不自动重放。
- Agent 同步 `bedrock.catalog {}` 仅返回当前稳定版；同步 `bedrock.submit` 受理框架异步 `bedrock.deploy`，返回原任务 ID。原编号未知时必须以 `(minecraft.deployment, bedrock.deploy, requestId)` 查询，不把同步 submit 作为任务动作查询，不重新提交。
- 提交前认领请求编号、目录和目标登记；复用 SQLite 短写事务与现有任务镜像。节点 RPC 不放在数据库事务内。下载完成仅在核对版本、平台、EULA、目录、端口、二进制及实例模板并读回保存后的实例后报成功；不匹配或丢回执保留 `needsReview` 和原占用。进度卡同步失败不重发节点任务。
- 实际部署记录 `deployMinecraftBedrockServer`，保存认证操作者（Web/MCP）、已核实节点/实例名、原操作号及真实结局；普通环境、目录与状态查询不审计。不保存 URL、凭据、配置正文或底层原始错误。

## 验证与交付

- 局部自动化覆盖双平台配置、仅当前稳定版、旧/缺能力、角色权限、目录/参数校验、合法相邻输入、重复提交真实交错、原号查证不重放、错平台/端口/模板回执、实例保存断连、任务中心/审计以及单/多节点隔离；MCP 经 JSON-RPC 验证。
- 前端仅类型检查、逻辑测试和构建；后端逻辑测试、静态检查和本机编译。交付本次独立 Panel 编译产物并在最终回复提供平台、标识、SHA-256 及正常升级/回退入口。
- 同轮更新 GSM-Docs 对应公开说明，前部写用户操作，末尾默认收起的「技术方案与核对」写契约和限制；不维护已退役 usage.md，不把临时制品信息写入公开步骤。
- 默认未实测：不连接真实节点下载或开服，不操作在役服务，不做浏览器联调，不触发 CI 或正式发行。当前前端专用 Agent 尚待负责人启用；本次按负责人明确要求仅推送上述源码到个人仓库 `main`。
