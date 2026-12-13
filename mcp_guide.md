# GSManager 面板 MCP 使用指南

面板把 REST 接口原样映射成 MCP 工具：工具名就是 OpenAPI 的 `operationId`，权限、审计和幂等语义与网页一致，写操作会真实执行。每个工具的入参结构就是它对应 REST 接口的契约。本指南讲的是怎么把工具串起来，以及哪些事不要做。

## 1. 先弄清你在和谁说话

1. `get_panel_version`：确认连到了预期的面板。
2. `listNodes`：`body.nodes[]` 里有节点编号 `id` 和 `status`。离线或维护中的节点不要派发操作。
3. 按需读节点的能力自述：`getNodeInstanceOptions`（运行方式、节点本地已有的镜像、目录起点与 Linux 文件授权根/代次、每种方式支持的能力和缺失原因）、`listNodePlugins`（插件、版本、可提交的动作）、`getNodePortPool`（可自动分配的端口范围）。

后面每一步能做什么，都以这些运行时回执为准。

API Key 等同于签发它的账号。超级管理可以调用全部工具；普通用户只能查看和操作分配给自己的实例，管理类调用和不存在的对象一样返回 404。

## 2. 调用约定

入参分三层，工具入参结构里没有列出的那一层不要传：

```json
{"pathParams": {"id": "<实例编号>"}, "query": {"limit": 10}, "body": {"action": "start"}}
```

- `pathParams`：REST 路径里的参数，值必须是字符串。
- `query`：URL 查询参数；数组按重复的查询键发送。
- `body`：JSON 请求对象，必须是一个对象。写操作里的 `requestId` 一律由调用方生成 UUID。

`getOpenAPIDocument` 返回整份接口契约，约二十万字符。字段不确定时先看工具的入参结构，不要把整份文档拉进上下文。

## 3. 读回执

先看 `structuredContent.httpStatus`，它是面板内部那次 REST 调用的真实状态码；MCP 外层成功只表示拿到了回执。

| 形态 | 含义 | 下一步 |
| --- | --- | --- |
| `httpStatus` 200 | 成功，`body` 是结果 | 直接使用 |
| `httpStatus` 202 | **只表示已受理**，不是完成 | 记下操作编号，按第 4 节轮询 |
| `httpStatus` 4xx，`body.error` | 面板拒绝，原因是一句说明 | 读懂原因、改正后再提交 |
| 没有 `structuredContent`，只有 `content[].text` 且 `isError: true` | 入参不合工具契约 | 对照入参结构检查字段名和类型 |
| JSON-RPC `-32602 unknown tool` | 这个操作不在 MCP 里 | 见第 7 节，不要换个名字再试 |

操作编号（`body.id`、`operationId`）和实例编号（`instanceId`）都是 UUID，很容易混用：查询进度用前者，操作实例用后者。

## 4. 受理之后：核对，而不是重发

写操作的回执不明时（超时、断线、拿到 202 之后连接断了），**不要重发**，用原编号查：

| 操作 | 查询工具 | 进行中 | 完成 | 未完成 |
| --- | --- | --- | --- | --- |
| 实例的创建、电源、删除 | `getInstanceOperation`，`pathParams.op` 填操作编号 | `status` 为 `pending` / `running` | `completed` | `failed`，原因在 `body.steps[]` 每一步的 `action` 和 `message` |
| Steam 部署、更新、校验、重装 | `getSteamDeploymentOperation`，`pathParams.operationId` | `phase` 为 `pending` / `running` / `savingInstance` | `succeeded` | `failed`、`cancelled`、`needsReview`，原因在 `body.error` |
| 面板后台任务 | `listTasks`，`query` 可用 `{"scope": "all", "limit": 20}`（`all` 仅超级管理） | — | — | — |

`needsReview` 表示结果需要人工核查，同样不能重发。

轮询间隔取 5 到 10 秒。下载类操作可能持续几分钟到几十分钟，不要紧密循环。

为什么不能重发：面板按 `requestId` 做幂等。同一 `requestId` 加同一份载荷返回原回执；同一 `requestId` 加不同的载荷判为冲突。所以只要改了载荷，就必须换一个新的 UUID。

## 5. 安全规则

违反这些规则会造成真实损害：

- **取消任务**：只允许取消排队中的任务，正在运行的禁止取消。MCP 没有取消任务的工具，需要时请用户在面板界面操作。
- **停止与重启绑定运行代次**：实例没在运行时发 `stop` 会得到 409“无法确认可停止的原运行代次”。这是保护，不是故障；先 `getInstance` 看 `state`。
- **强停插件**：`actOnNodePlugin` 的 `forceStop` 必须带当前的 `bootId` 和 `generation`，从 `listNodePlugins` 的 `body.bootId` 和 `body.capabilities[].generation` 取。旧值会让在途操作的结果变成未知。
- **删除分两步**：先 `previewInstanceDeletion`，等到回执里的 `notBefore`（至少 3 秒后），再 `deleteInstance` 带上同一回执的 `token`。令牌绑定了操作者、版本和清理范围，不能换目标。已经启动过的 Docker 实例只能用 `thorough: true` 的预览令牌删除。
- **重装会清空目录**：`maintainSteamGame` 的 `reinstall` 必须显式带 `confirmReinstall: true`，执行前向用户确认。
- **不把密码、Steam 令牌写进启动命令、环境变量或预设**。
- **不替节点虚构限制**：没有路径白名单、命令白名单。节点做不到的事以回执为准，如实告诉用户。
- 经 MCP 提交的内容会留在对话记录里。Steam 账号认证需要的密码和令牌，优先请用户在面板界面完成。

## 6. 帮我部署一个游戏

面板自带 Steam 一键部署：下载由节点的 Steam 插件完成，安装成功后自动创建实例。不要自己拼“下载加启动”的启动命令。

1. **选节点**：`listNodes`，取在线节点的 `id`。
2. **看清单**：`getSteamDeploymentCatalog`，`query` 传 `{"nodeId": "<节点编号>"}`。
   - `body.ready` 为 `false` 时不要部署，把 `body.blockers[]` 的 `message` 告诉用户。缺少 Linux 镜像时 `body.pullCommand` 是给管理员手动执行的命令。
   - `body.basePath` 是节点核实过的可用目录起点，为空表示节点没能核实，安装目录需要向用户确认。
   - `body.games[]` 每项有 `marketGameId`、`name`、`appId`、`anonymous`、`startCommand`、`ports`、`launchWarning`、`hint`。`startCommand` 为空表示这款游戏没有可确认的启动命令，不要直接部署，先和用户确定启动命令再传。`launchWarning` 和 `hint` 是运行依赖和注意事项，部署前读给用户。
3. **和用户确认三件事**：部署哪一款、实例名称、安装目录。`anonymous` 为 `false` 的游戏需要 Steam 账号，先用 `listSteamAccounts` 看该节点有没有可用账号，没有就请用户先在面板里添加。
4. **提交部署**：`deploySteamGame`，`body` 传 `requestId`、`nodeId`、`marketGameId`、`name`、`directory`，默认匿名登录。返回 202，`body.operationId` 就是你传的 `requestId`。
   - `directory` 默认按节点宿主绝对路径解释（省略 `directoryView`）；目录可以尚不存在，节点会创建它，游戏文件放在其下的 `server` 子目录。
   - **Linux 文件授权根视图**：若 `getNodeInstanceOptions` 返回了 `fileRoot: "/"`、`directoryBinding: true` 与非空 `directoryGeneration`，也可以在授权根内传 `/<子目录>`（如 `suggestedFilePath`），并**成对**带上 `directoryView: "file"` 和该 `directoryGeneration`；不要把 `"/"` 本身作为目录，新目录须是已有父目录下的单级子目录。使用授权根外路径或节点无文件授权时，省略 `directoryView` 并传宿主绝对路径。同样规则也适用于 `createInstance` / `editInstance` 的 `workDir`。
5. **等安装**：`getSteamDeploymentOperation`，`pathParams.operationId` 填操作编号，轮询到终态。
   - Linux 节点的进度依次是“正在连接 Steam”“正在准备游戏文件”“正在下载游戏”（带 `bytes` 和 `totalBytes`）、“正在为校验连接 Steam”“已连接 Steam，等待校验进度”。下载和校验是两次独立运行，所以进度会走两遍，属于正常现象。
   - `succeeded` 时 `body.instanceId` 是新建的实例编号；`failed` 时 `body.error` 是原因。
6. **启动**：`actOnInstancePower`，`pathParams.id` 填实例编号，`body` 传 `{"action": "start"}`。返回 202，用 `getInstanceOperation` 等到 `completed`。
7. **核对**：`getInstance` 看 `body.state` 是否为 `running`，过一会儿再读一次，确认没有启动后立刻退出。把实例编号、`body.config.networkMode` 和 `body.config.ports` 告诉用户：`host` 网络下游戏直接使用宿主机端口，`ports` 为空。`launchWarning` 里的未实测说明也要一并转述。
8. **停止**：`actOnInstancePower` 传 `{"action": "stop"}`。之后更新、校验用 `maintainSteamGame`。

## 7. 这个 MCP 做不到的事

需要这些时直接告诉用户，请他们在面板界面操作：

- **看不到 Docker 和 PTY 实例的运行输出。** `getInstanceLogs` 只适用于运行方式为 `native` 的实例：回执里 `text` 是解码后的日志文本，`body` 是分页信息，用 `body.nextAfterSequence` 配合 `query.runId` 读下一页。Steam 部署出来的实例在 Linux 上是 Docker、Windows 上是 PTY，调用会得到 400。这类实例只能通过 `getInstance` 的 `state` 知道“在运行”，“正在启动”和“已经开服”在状态上没有区别，要确认游戏真的起来了，需要用户在面板终端里看。
- **没有终端输入和实时流。** 终端、资源、任务三个实时流只在面板网页里。
- **不能登录面板，也不能签发或撤销 API Key。**
- **不一定能浏览实例文件。** 文件类工具依赖节点的文件管理插件和目录授权。节点没有配置时 `listInstanceFiles` 返回 409“节点无法确认实例工作目录或文件授权”，`listNodeInstanceDirectories` 也可能失败。不要反复重试，需要看文件时请用户在节点上查看。
- **不一定能在节点上建目录。** 节点没有目录归属绑定时，`createDirectory: true` 会被拒绝，工作目录必须事先存在。需要时请用户建好目录并给出绝对路径。
- **节点不支持的功能不会因为面板有对应工具而变得可用。**

## 8. 常见拒绝

| 提交了什么 | 面板返回 |
| --- | --- |
| `createDirectory: true`，节点没有目录归属绑定 | 400“当前节点无法创建带身份绑定的新目录；可手填已存在的宿主目录” |
| Linux `directoryView: "file"` 直接传 `"/"` | 400“不能直接使用文件授权根作为实例/部署目录，请选择根下的独立子目录” |
| `directoryView: "file"` 缺 `directoryGeneration` 或授权根已换代 | 400“文件视图需要当前授权代次，请重新选择目录”（先重读 `getNodeInstanceOptions`） |
| Docker 运行方式带 `recordLogs` | 400“实例配置字段 recordLogs 无效或当前方式不支持” |
| 对未运行的实例发 `stop` | 409“无法确认可停止的原运行代次” |
| 同一 `requestId` 换了载荷再提交 | 409 冲突，换新的 UUID |
| 对启动过的 Docker 实例用 `thorough: false` 删除 | 操作 `failed`，没有删除任何对象 |

## 9. 汇报

用户会自己去面板核对。结论里分清“已实测”和“未实测”，给出实例编号、操作编号，以及用户在面板里能点开的入口。做不到的事明确说出来，不要用状态推断代替。
