# GSManager 面板使用说明

## 配置 SteamCMD 与禁用自身更新

1. 用超级管理打开「节点 → 插件 → Steam 游戏部署 → 配置」。单节点使用已绑定节点；多节点先核对所选节点，逐个保存。Windows 填该节点上的 **SteamCMD 安装目录**（包含 `steamcmd.exe` 的绝对目录，也可使用有效 UNC）；Linux Docker 不填路径，仍使用原 Steam 游戏镜像。
2. **「禁用 SteamCMD 自身更新」默认开启**，适用于 Windows 和 Linux Docker。这只影响该插件启动的 SteamCMD，不会关闭游戏安装、更新、校验，也不会改变自定义开服脚本。Windows 如果只有刚解压的裸 `steamcmd.exe`，请先在插件外初始化工具；也可明确关闭开关，允许私有工具正常初始化。Linux 如果预检报告 Docker 插件过旧，先更新 Steam 部署和 Docker 实例插件。插件不会为了继续任务而临时放开自更。
3. Windows 的旧节点路径未删除：新版插件 JSON 未指定 `steamcmdDirectory` 时才回退到它。可在配置中采用旧值再保存；清空并保存空字符串则不回退。保存后回到「游戏部署」重新核对当前节点预检；Windows 若提示需要探测，等待原探测任务完成。保存冲突或回执未知时先读取配置和状态；已提交任务以原编号查证，不盲目重发。已运行任务不因保存立即切换设置。
4. MCP 超级管理对目标 `steam.deployment` 先 `getNodePluginConfig`，用原 `expectedRevision` 和完整 JSON 调用 `saveNodePluginConfig`，核对 `outcome` 后读回配置和 `getSteamDeploymentCatalog`。JSON 键为 `steamcmdDirectory`（仅 Windows）和 `disableSteamcmdSelfUpdate`（布尔）；缺失的预检策略字段表示插件未报告，并非明确关闭。

**回退。** 回退前先核对在途任务。如需回退到不认识此开关的节点插件，先在新版明确关闭禁自更，并用新版对曾使用禁自更的节点 Steam 账号逐一重新认证，使插件在启动私有 SteamCMD 前撤除自己写入的设置；仅保存开关不会处理闲置缓存。然后使用上一批受信离线包和配套入口，不手动删除不明归属的 `steam.cfg`。旧 Windows 插件继续使用原节点登记值；只在新插件中设置的路径不会反向同步到旧字段。

**更新顺序。** 先备份面板数据并核对在途任务；Windows 节点更新 `steam.deployment 0.1.10`，Linux 节点先更新 `process.docker 0.2.20`，再更新 `steam.deployment 0.1.10`。两平台沿用 Agent `0.8.0`、`process.native 0.3.3` 或兼容新版和原运行环境，不需要更换镜像。使用同一平台的节点增量归档与安装入口，放在同一目录，不解开归档；Windows 双击 EXE，Linux 执行 `bash ./gsm-setup.sh`，从「从离线包安装 / 更新」只选择所需组件。私有 SteamCMD 运行目录须支持硬链接，以识别插件自己的配置并安全撤销；不支持时任务会明确失败，不会绕过禁更。面板独立二进制沿用原数据目录，按[独立运行](#独立运行)启动；不是网页自升级包，不直接覆盖受管服务。

**制品：** 本机构建 `steam-config-20261218`，面板 `0.1.11`／SQLite schema `1`；两平台均为 x86_64。节点增量仅用于更新现有节点上的上述插件，不含 Agent 本体或面板；两份节点归档均用既有所有者信任 `572b5c821632d050485c123ba8deb18d109445d033fb90cc7804e7024b645e64` 验签，并核实载荷与同批入口。

| 平台与文件 | SHA-256 |
| --- | --- |
| [Windows · 独立 Panel](../dist/steam-config-20261218/gsm-panel-windows-x86_64.exe) | `e1788f30cbd4e057336be03cd09bfdf951809837a9d86a10c66e4f965259d45b` |
| [Windows · Steam 插件增量](../../GSM-agent/target/delivery/steam-config-20261218/windows/gsm-agent-windows-x86_64.zip) | `c720f2bd66cbbdd2304b2740d423d9dda4f022a843f8da8e6f8ed7198e5608f6` |
| [Windows · 同批安装入口](../../GSM-agent/target/delivery/steam-config-20261218/windows/gsm-setup.exe) | `f7ec5e4b3601b0dde205b4413283f2b481e1178dbb9da8e2fdeeed51a53e9926` |
| [Linux · 独立 Panel](../dist/steam-config-20261218/gsm-panel-linux-x86_64) | `754a419c11035d9b432b45e87043d4acbeb2239ad96a75f29e219eff93ebec0d` |
| [Linux · Steam 与 Docker 插件增量](../../GSM-agent/target/delivery/steam-config-20261218/linux/gsm-agent-linux-x86_64.tar.gz) | `cd95adf35c87864281c0f1665d2ec84259c08716b11442136008f33017f147d0` |
| [Linux · 同批安装入口](../../GSM-agent/target/delivery/steam-config-20261218/linux/gsm-setup.sh) | `1d7983918340fd32e4b0020a7b508c0b3caa7595d57c036d23754e0b1c925d4a` |

**构建与验证：已构建交付，最终制品未实测。** 面板 Go 全量测试、`go vet`、Web 逻辑测试、类型检查和正式 Host/Remote 构建通过。通过临时 gRPC 节点自动化实际调用 MCP，核对权限、双节点隔离、版本冲突、回读和审计不含配置正文；另有配置保存与派发交错的回归。额外 Go `-race` 检查因本机未配置 CGO 工具链未运行。Windows Agent 局部 94 项通过，忽略 1 项联网用例；Linux 局部测试交叉编译和链接通过，使用实际 helper 引导脚本与假工具验证开关切换及配置归属，未运行 Linux 测试二进制。前期真实 SteamCMD 隔离对照确认两端两行配置均拦自更、Soldat 匿名安装正常（Windows 另一次独立校验，Linux 安装命令带 `validate`），临时对象已清理；该对照不等同于本批安装、浏览器或实际节点全链路验收。未更新在役节点，未触发 CI 或发布。

## PR 检查

向 `main` 提交或更新 PR 时，[Panel 拉取请求检查](../.github/workflows/panel-checks.yml)分别以 Windows（CRLF）和 Linux（LF）检出，执行 Web 逻辑测试、类型检查和构建，然后以本次生成的 Web 资源做 Go 测试及 `go vet`。不发布、不部署，也不连接在役节点。

审查时在 PR 的 **Checks** 查看 Windows 和 Linux 两项；首次确认运行成功后，可设为 `main` 的必需状态检查。若之前已绑定仅执行 Web 测试的 Windows 检查名，需改绑更新后的 Windows 名称 `windows-2022 / Web 测试（CRLF）、构建与 Go 检查`。

## 使用完整发行包升级

1. 先备份面板数据和游戏存档，核对在途任务，下载所需平台的 `gsmanager-<平台>-x86_64.zip` 并核对外层 SHA-256。用 Panel `0.1.9` 或兼容新版时，直接从「设置 → 升级/安装插件」上传此 ZIP，不用解包，也不需要为每个普通插件再找单包。首次从不认识外层 ZIP 的旧面板升级时，先解开外层，上传里面的签名内包，只更新面板；或用同批统一安装入口离线更新面板。
2. 核对每个目标的当前版本、候选版本和是否可选。单节点仍绑定实际节点；多节点先手动选节点，每个节点只默认选已安装、版本更低且预检通过的插件。可信、兼容且更高的面板版本才默认勾选。可只选面板、只选插件或两者同选；勾选本身不会执行。Agent 本体在同页单独确认，不会被联动升级选中。历史独立插件包及裸签名归档仍按原流程使用。
3. 确认后保持页面打开，让浏览器将签名内包的原字节传给节点。选择两者时，所选普通插件和 Linux 文件组合须全部成功或确认已是目标构建，随后面板才会重启。单个节点失败不撤销其他成功项。保留回执页显示的确认编号；关闭或中断后，从同页「按原确认编号查看回执」重新打开。只在仍未领票时，由原浏览器会话重新选择 SHA-256 相同的完整文件继续。已领票、结果待核实或面板暂时断开时不重发；只有原独立更新器的成功回执证明面板已升级。MCP 以同一超级管理身份用 `getReleaseUpgradeOptions`、`getReleaseUpgrade` 只读查询，不能上传、确认或重启。
4. Windows 的 `file.manager` 是普通插件；Linux 更新必须同时应用 `file.manager` 和 `gsm-file-executor`。如果节点不认可这次签名文件组合的整包摘要，先用同批 Linux 安装入口更新远程文件组件维护能力，或直接离线更新；首次宿主目录授权也只能在本机入口完成。历史发行 ZIP 没有嵌入组合时，该组选项不可用，其余组件仍可单独更新。标准离线部署仍遵循本机安装方式。
5. 本机更新和回退都把兼容的签名内包与其同批入口放在同一目录，不解开签名内包。Windows 双击 `gsm-setup.exe`，Linux 先核对摘要再执行 `bash ./gsm-setup.sh`，只勾选要应用的组件。回退前先核对原回执和数据库兼容性，需要时恢复备份；不要通过卸载节点、删除面板数据或再发应用请求来处理待核查状态。

**已构建交付，未实测。** [GitHub Actions #49981860640](https://github.com/GSManagerXZ/GSManager4/actions/runs/49981860640) 使用主仓 `522a71f3a5c77d514cef03e27e66ed8ff61c971f`，锁定 Panel `40ca2fc838f33adb7b4fc7c8f942f258eaa77ba8`（`0.1.9`、SQLite schema `1`）与 Agent `e67d03c09a5223c16a6190df9467cbd52a8c9f84`（`0.8.0`）。只生成 Actions 制品，未打发行标签或发布 GitHub Release。使用 GitHub 链接下载时，从 Actions 制品归档中取出表中同名 ZIP；上传的是该 ZIP，不是 Actions 制品归档。

| 平台与完整套件 | SHA-256 |
| --- | --- |
| [Windows x86_64 · `gsmanager-windows-x86_64.zip`](https://github.com/GSManagerXZ/GSManager4/actions/runs/49981860640/artifacts/17082944212) | `dcfb31a9685ba6291fddfb0cf66f089bb68dbc14afdeae9eb2e1bd16d57cef15` |
| [Linux x86_64 · `gsmanager-linux-x86_64.zip`](https://github.com/GSManagerXZ/GSManager4/actions/runs/49981860640/artifacts/17084215719) | `bac10a5710ec9c160b993653f802e78570aa7a2ddc7b4492dbac00c4b7fe3fc7` |

**原始完整包验证：** 两平台 CI 均通过。下载后用面板正式解析器复核签名、内包边界、分发清单及 SHA-256，并确认 Linux 网页升级用的文件组合与同批安装入口绑定的是同一摘要。历史正式发行的双平台套件也通过兼容校验。Go 全量测试、`go vet`、507 项前端逻辑测试、类型检查及正式 Web 构建通过。自动化覆盖节点选择、旧签名单包、并发占用、撤权、原任务回执及 MCP 只读边界。没有实测浏览器直传、安装/回退或真实服务切换，也没有操作在役节点。

### 完整包上传卡住修订（本机构建）

- 开发面板曾在页面重跑副作用时领到一次性票据，却没开始发送原签名内包。修订后按原确认启动一次上传；关闭升级结果页仍可能中断上传。任务中心的 20% 是等待阶段，不是传输字节百分比，查看进度说明及升级页的原确认回执可区分等待上传、核对或执行。
- 旧任务 `#393` 已按确认编号 `8e45feaaf0924d40a74ff2327778c567` 核对为失败：原上传已失效，未提交节点准备或应用，也未选择升级面板。修订版不会自动重发已领票的阶段；换用修订版后，可重新预检原包并发起一次新确认。
- 完整包候选默认折叠插件版本号一致且预检已确认的节点，可用节点行的「展开」查看；待升级或预检未能确认的节点不按「无需升级」处理。版本号一致不等于构建完全相同，仍可手动核对、选择兼容项。

**本地修订制品：** Panel `0.1.9`、SQLite schema `1`，构建 `release-upload-fix-20261217`。只重编面板，原签名完整 ZIP 仍用上表；它不包含这次面板修订。开发环境按[开发入口](#开发入口)核对在途任务后，用修订后的源码重新启动原工作区的开发面板；独立运行版按[独立运行](#独立运行)备份数据，沿用原数据目录和配置启动新程序，回退时换回原程序。下列独立程序不是受管安装包，勿直接覆盖系统服务，也不要把它作为升级归档上传。

| 独立 Panel | SHA-256 |
| --- | --- |
| [Windows x86_64](../dist/release-upload-fix-20261217/gsm-panel-windows-x86_64.exe) | `4ee07f88d384b5a550e07be38330f0a75db92a136ce586485e063f047368c209` |
| [Linux x86_64](../dist/release-upload-fix-20261217/gsm-panel-linux-x86_64) | `5e5869336db25c558b9a21b001ede2a8b0029819bb45c247ab4b06c426af685a` |

**已构建交付，未实测。** 前端 516 项逻辑测试、类型检查、正式 Host/Remote 构建、Go 全量测试、`go vet`、原签名 ZIP 验包及最终内嵌前端资源检查通过。覆盖开发模式重复挂载、离页不续发、折叠状态和原任务卡上传阶段说明。未实际执行新的上传、安装、回退或服务切换；未运行 CI、未发布。

## 原生实例编辑一直待核查

1. 超级管理先确认原生 Runner 已恢复，再打开原实例详情中的「查看操作步骤」，核对原编辑编号后点击「核对原保存」。单节点、多节点都按原编号绑定的实例及节点查证，不重新选择目标。独立 Panel 需 `0.1.10`，对未应用的旧编辑解锁需节点 `process.native` `0.3.11` 和已换代的 Runner；旧 Runner 忙时等原生运行与在途任务排空后按正常流程重载原生插件，不直接重启一次性 Runner 服务。
2. 如果原配置确已保存，面板按原目标、下一版本及完整配置摘要确认并结束原单。如果节点证明配置未变并已持久阻止同一保存请求迟到，原单结束，保留现有配置、目录及历史记录。此后如需开服，应另行手动启动。未取得可信回执则保留待核查；断线先刷新同一编号，不重复提交编辑，不手工改库。明确还没有发到 Runner 的新保存错误会直接结束，不再占用电源操作。Docker 编辑不使用本恢复入口。
3. MCP 先读同服务器指南，按原 `op` 调 `getInstanceOperation`，仅在 `canReconcileEdit` 为真且获授权时调用 `reconcileInstanceEdit`。`completed` 是原保存已应用；`failed` 并带 `editReconcileResult: notApplied` 才是确认原保存未生效且已解除占用。原编辑终态和执行核对的管理员分别保留审计记录。
4. 独立面板按[独立运行](#独立运行)备份数据、核对在途操作并使用原配置运行新程序；独立可执行文件不是受管安装更新包。节点按原安装/升级入口准备已受信插件包，不为安装测试制品放宽签名。回退前核对所有原号，旧 Runner 不支持旧保存封存，不得用旧版本对账或重发任何历史编辑；未核实运行不要强停。面板单独回退将失去这个核对入口。

本次交付的 `process.native` `0.3.11` 单包仅包含普通原生插件（Agent ≥ `0.8.0`、IPC 1）。两包已由本机所有者离线签名，使用既有发行公钥复验通过；签名前后的清单与载荷逐项一致。允许独立插件升级的部署可在「设置 → 升级/安装插件」上传对应平台的签名单包，核对目标节点和预检结果后更新。本批不附新的安装入口，也不适用于只允许兼容完整离线套件覆盖的标准部署。不更改节点信任策略。

| 节点插件单包 | SHA-256 |
| --- | --- |
| [Linux x86_64 GNU 签名单包](<../../GSM-agent/target/delivery/native-save-0.3.11-signed/gsm-plugin-process.native-0.3.11-linux-x86_64.tar.gz>) | `b4fd87e8cbc59e253abbfb5f860308e230bf856f7160ba5c59ae874d51c28b91` |
| [Windows x86_64 MSVC 签名单包](<../../GSM-agent/target/delivery/native-save-0.3.11-signed/gsm-plugin-process.native-0.3.11-windows-x86_64.zip>) | `3d73a840e23da48d78c6c419adbe6687f630fbaaa75dfb0e8f87824f39630899` |

| 独立 Panel `0.1.10`（schema `1`，构建 `native-edit-recovery-20261217`） | SHA-256 |
| --- | --- |
| [Windows x86_64](<../dist/native-edit-recovery-20261217/gsm-panel-windows-x86_64.exe>) | `97bf1bcef98694026843b6653a3ea7287fc0fc42c19e2588ec3ea383259c035f` |
| [Linux x86_64](<../dist/native-edit-recovery-20261217/gsm-panel-linux-x86_64>) | `dd7a421201bc415eea0e8aa5d68427db982ff286c7d5c1cb2f762001482a5498` |

**已构建交付，未实测。** Panel 正式 Web 构建及资源一致性、Go 全量测试、`go vet`、前端类型检查和相关逻辑用例均通过；Windows 独立面板通过版本自检，Linux 为本机交叉编译。节点插件本机双平台构建及单包清单、载荷校验通过。Windows 原生插件 23 项局部回归覆盖保存与核对竞争、迟到写入、旧 Runner、错对象/版本、磁盘持久化失败及重新打开存储；Linux 未运行实测。未更新报告中的节点或面板，没有手工改数据、重发保存或启动实例。系统自动更新曾直接重启 Runner、面板列表曾报 HTTP 500；本批只处理原生编辑的错误分类与回执核对，不修改系统更新策略，也不声称修复该列表错误。

## 实例秒退后的控制台输出

- 在「实例 → 控制台」查看最近一代。即使进程在网页连上前已经退出，已保留的输出仍可只读回放；支持在同一代次按输出序号接回，不重发输入。收到退出帧后显示退出码（节点未提供时不猜测）。启动操作成功不表示游戏初始化完成，也不保证进程持续运行。普通原生进程继续从原日志视图查看。
- **保留范围：** 原生 PTY 只回放仍在节点 Runner 缓冲中的输出，不找回旧 Runner 已丢失的内容；Docker 只回放同代次已采集的内容。Docker 在开始采集前已退出、监视不连续或缓冲淘汰时可能出现缺口。Minecraft 还可从实例文件查看仍由游戏保存的 `logs/latest.log` 或 `crash-reports/`，具体文件以该次实际生成情况为准。
- **原生 PTY 节点：** 配合 `process.native` 0.3.10 使用。热更新或仅重启 Agent 可能接回旧 Runner。需要换代时，先在维护窗口保存所需输出，正常停止节点上的原生运行与独立终端并核对在途任务；经同平台离线安装入口更新 `process.native` 后，从「启动 / 停止 / 重启」进入 Agent 节点服务管理，成功执行「停止所有 GSM 进程」后再启动 Agent。该操作会短时中断节点管理，不卸载插件或删除实例；有未核实运行或在途任务时先核实，不强停或手删状态。回退使用上一批兼容节点包与配套入口，保留实例和游戏数据，旧缓冲不随 Runner 换代迁移。
- **面板：** 下列为独立 Panel 0.1.8（SQLite schema 1，构建 `terminal-retained-20261215`），不是受管安装的更新包。更新、回退均按[独立运行](#独立运行)核对在途任务、备份数据后替换对应程序并沿用原数据目录和网络配置；本批独立程序不直接覆盖受管服务。

| 独立 Panel 0.1.8 | SHA-256 |
| --- | --- |
| [Windows x86_64](<../dist/terminal-retained-20261215/gsm-panel-windows-amd64.exe>) | `ab22bf04a34e6cf8023b4a8627fe69b20e6ea76834d42f1b87157601f1ce4668` |
| [Linux x86_64](<../dist/terminal-retained-20261215/gsm-panel-linux-amd64>) | `6765d1cddadbb6f63c451c1421af072fa1d71ff1f87fc5619f6059304eddf50c` |

| `process.native` 0.3.10（Agent ≥ 0.8.0，IPC 1） | SHA-256 |
| --- | --- |
| [Windows x86_64 节点签名增量包](<../../GSM-agent/target/delivery/terminal-retained-20261215/windows/gsm-agent-windows-x86_64.zip>) | `58ec0fe416188b886dfaec72da6bf085b6c3186919b3ed7c57ff49e1e5ad0ced` |
| [Windows 同批安装入口](<../../GSM-agent/target/delivery/terminal-retained-20261215/windows/gsm-setup.exe>) | `3e92341eb437ea13d4fd14652f520b4cc68179d6ed438639ba1fd84d7629c371` |
| [Linux x86_64 节点签名增量包](<../../GSM-agent/target/delivery/terminal-retained-20261215/linux/gsm-agent-linux-x86_64.tar.gz>) | `96f0dc7d02d2d3b3ad75ff6df22e2f04cb4d7b662cb25cb86ef7fee5ac839d8f` |
| [Linux 同批安装入口](<../../GSM-agent/target/delivery/terminal-retained-20261215/linux/gsm-setup.sh>) | `5d40b97bce281db92e34a709fa998fd8c2608798bc6142aeed8b1f670234e7d4` |

**节点验证：已构建交付，未实测。** 本机构建并核验双平台签名增量包。Windows 私有 ConPTY 隔离测试覆盖立即退出后首次订阅、运行中并发读至退出、精确代次、拒绝终态控制、游标续读、末尾内容仅一次和退出码；两项新增回归重复 30 轮通过。Windows PTY 运行库、普通原生日志局部测试通过。Linux PTY 相关测试仅编译检查，未运行 Linux 节点、独立 Runner 生产入口或真实游戏。

**面板验证：已构建交付，未实测。** Go 定向用例覆盖单节点及多节点原目标绑定、撤权、只读连接不转发控制、同代次尾部在退出帧之前到达及原 MCP 终端输出回归；定向用例重复 5 轮通过，局部 `go vet` 通过。前端类型检查、473 项纯逻辑用例、正式 Web 构建及嵌入资源核对通过；Windows 独立程序通过 `release-info` 自检，Linux 为本机交叉构建。未部署、未验收浏览器，也未访问用户报告的实例。

### Docker 实例首次打开控制台前已退出（`process.docker` 0.2.18）

- 已更新面板的节点只需更新 Linux `process.docker`，不需要重建容器或重新登记实例。节点在**下一次由 GSManager 发起的启动或重启**时尝试先接好只读输出；退出后从原实例「控制台」查看，或者继续用现有 MCP 工具 `getInstanceTerminalOutput`。需要此项修复时请升级绑定了该实例的节点，多节点无需更新不运行 Docker 实例的节点。
- 把同批签名包和配套脚本放在同一目录，执行 `bash ./gsm-setup.sh`，从离线更新入口只选择 `process.docker`；支持网页升级的环境，也可从「设置 → 升级/安装插件」上传原签名包并选中目标节点。升级或回退前先核对在途任务，不重复发送结果不明的启动。回退使用已信任且与节点兼容的上一版本包及其配套入口，保留容器、实例和数据。
- 只保留经确认属于该次运行的有界尾部，每代最多 128 条、每条最多 8 KiB；这不是节点历史总额，仍沿用既有日志清理策略。Docker 事件无法确认归属、输出超出缓冲、没有可确认的输出或采集因插件重载、断连而中断时，控制台可能提示缺口；这不表示节点重做了原启动，也不能据此判断游戏是否就绪。升级前未采集到的历史不会补回；仍需要排查时，可查看游戏目录实际生成的日志或崩溃报告。

| Linux x86_64（Agent ≥ 0.8.0，IPC 1） | SHA-256 |
| --- | --- |
| [节点签名增量包](<../../GSM-agent/target/delivery/docker-retained-final-20261215/linux/gsm-agent-linux-x86_64.tar.gz>) | `b0c6650d2fc8bb3b846043b9eca1a516bc0f03999908d1ed9a25a2319a014d78` |
| [同批安装入口](<../../GSM-agent/target/delivery/docker-retained-final-20261215/linux/gsm-setup.sh>) | `eef4c442b3bd6005ec754fa551cca5779d6c712be032da20a5e993e36ece00e7` |

**Docker 隔离验收通过。** 以表中同摘要的签名包，经独立 Agent 0.8.0 的正常签名插件应用路径安装，在 Linux x86_64 的独立 Docker 29.9.0、containerd 2.4.1 和 runc 1.5.2 上通过正式 gRPC 测试。同一隔离节点完成了从 0.2.17 更新到 0.2.18，测试结束后回退到 0.2.17 并核对就绪。旧版 0.2.17 在退出后首次订阅只返回缺口；新版同一容器两次运行（立即退出、延迟 4 秒再报错）都在从未订阅的情况下保留了各自的首尾内容，随后回放退出码 17，无缺口、重复或串代。另验证了运行中输入和缩放、按游标续读、尾部淘汰、同容器换代，以及 Worker 重载后接回原运行。用代理让外部在同一测试容器抢先完成一次启动退出，真实事件为 `start → die → start → die`，本方只收到缺口与原退出码，未读到外部字节；注入预附着 HTTP 503 后只见一次 `start → die`，节点未重发启动。已确认各隔离 Engine 的容器列表为空，临时节点、Engine、挂载、进程及专用 cgroup 都已清理。

**其他验证与边界。** Linux Docker 插件回归 91 项通过，既有直接终止竞争用例 `direct_kill_does_not_target_a_replaced_run` 已有失败记录，本轮排除、未验证；Windows 可运行的共享逻辑 8 项通过。面板沿用现有路由，单节点和多节点同远端编号分别绑定原登记节点、授权、只读桥接和终端读取的局部用例通过。核对了最终包签名、载荷及配套入口摘要；配套入口通过脚本语法检查，未在系统服务模式执行安装、升级或回退，未实测浏览器、真实多节点面板或游戏，也未访问或操作报告中的实例。

## Steam 实例目录与 Minecraft 部署停机

- **Steam：** 从「游戏部署 → Steam」选择目标节点和独立宿主目录。新 Linux 部署把服务端文件和 Steam 安装清单直接写进这个目录，不再创建额外的 `server/`；容器内工作目录仍是 `/data/server`，无需更改原有游戏启动预设或镜像。Windows 仍直接部署到选择的目录。已登记的旧 Linux 实例维持原 `server/` 布局，原任务按原编号查证；不要手动移动目录或用重装来迁移存档。两种布局仍受同一重装保护：目录含链接或子挂载时拒绝清空，包括降权启动器可能生成的 Steam SDK 符号链接；这不等于安装位置错误，不要为绕过保护递归删除数据。
- **Minecraft Java：** 选受管 JDK 时，Linux 和 Windows 都固定使用原生 PTY；选 Linux 项目镜像时使用 Docker。节点须支持在对应控制台发送正常停机命令，不满足时先更新相应插件，不降级到普通进程或信号停机。新部署固定保存 `stop`，正常停止（包括计划、重启等共用的正常停机阶段）向当前运行代次发送 `stop` 加一次回车，无需在表单或 MCP 另填。Linux Docker 建议同时更新 `process.docker` 0.2.17：本批节点保留同一终端连接等候原进程退出，不因超时重发命令或自动强停。显式「立即终止」是强制操作；已有实例的配置和在途请求不自动改写。
- **更新与回退：** Linux Steam 新部署需要同时升级 `steam.deployment` 0.1.9 和 `process.docker` 0.2.17；节点安装入口中选择更新这两个插件，确认均就绪后再部署。Windows 本轮不需要节点插件更新。受管面板使用对应平台的 Panel 签名单包，只选择更新面板。每套签名包与它自己的安装入口放在同一目录；Windows 双击入口，Linux 执行 `bash ./gsm-setup.sh`，**不要混放或混用 Linux 节点与面板的两个同名入口**。允许网页升级的部署也可从「设置 → 升级/安装插件」上传对应原签名包。独立面板按[独立运行](#独立运行)保留数据目录和配置后更新，独立文件不用于覆盖受管服务。回退前核对在途操作；已创建根布局 Steam 实例的节点保留兼容面板与插件，不用不支持该布局的旧版本做维护或重建容器。旧游戏目录不会由升级、回退或查询自动迁移。

| Linux x86_64 节点制品 | SHA-256 |
| --- | --- |
| [Steam 与 Docker 签名增量包](<../../GSM-agent/target/delivery/steam-layout-stopfix-20261215/linux/gsm-agent-linux-x86_64.tar.gz>) | `ce093cb37320a98a9739fdb61ecd6e371b3d6a6c20d112357ae127ee46447e8f` |
| [节点同批安装入口](<../../GSM-agent/target/delivery/steam-layout-stopfix-20261215/linux/gsm-setup.sh>) | `eef4c442b3bd6005ec754fa551cca5779d6c712be032da20a5e993e36ece00e7` |

| 受管 Panel 0.1.8（x86_64） | SHA-256 |
| --- | --- |
| [Windows 面板签名单包](<../../GSM-agent/target/delivery/steam-layout-panel-20261215/windows/gsmanager-windows-x86_64.zip>) | `ee5c2522f794f66d686f43bb71900e34abccd9a87f88a1efb63f9dc76709687c` |
| [Windows 面板同批安装入口](<../../GSM-agent/target/delivery/steam-layout-panel-20261215/windows/gsm-setup.exe>) | `e6ef59391a18ac2b96cde0229cd25eea212bd903d807e94e3318c8e6813dfe08` |
| [Linux 面板签名单包](<../../GSM-agent/target/delivery/steam-layout-panel-20261215/linux/gsmanager-linux-x86_64.tar.gz>) | `711c36059ea0d5b3fa4ee6d7133ed11370ccb9f93d2237b53aecf97e0b76cac8` |
| [Linux 面板同批安装入口](<../../GSM-agent/target/delivery/steam-layout-panel-20261215/linux/gsm-setup.sh>) | `518064d09b97162dc31d5c675c7a3b59fa83141c6d65ee7ac28e433c15ba3719` |

| 独立 Panel 0.1.8（schema 1，构建 `steam-root-minecraft-pty-20261215`） | SHA-256 |
| --- | --- |
| [Windows x86_64 独立面板](<../dist/steam-root-minecraft-pty-20261215/gsm-panel-windows-amd64.exe>) | `80f0ce313ae2ded0c7550a5ec1c875c43d7a3e39a6886fb7961950f592f3f1ba` |
| [Linux x86_64 独立面板](<../dist/steam-root-minecraft-pty-20261215/gsm-panel-linux-amd64>) | `0870bff696f189e4aa6fa89277fd97f4784dff9ac1df63fcb1ce3e63cf26412d` |

**隔离验收。** 在独立 Docker 29.9.0、containerd 和 runc 1.5.2 上，以最终签名包中的两个 Worker、真实镜像的降权启动器和离线 SteamCMD／游戏夹具运行两轮：新布局宿主不产生 `server/`，旧布局仍落原子目录；两者下载、校验、实际绑定对象与 UID/GID、单次 `stop` 加回车退出均吻合。错布局、含链接和不可写 `root:root 0755` 目录均拒绝，不误清理；在夹具中核对并移除两条已知测试链接后验证了同布局重装。故意让辅助容器创建后无法启动，按原任务号回收并释放占用，重复查证不重放；隔离 Engine 容器列表为空，临时目录、挂载和 Engine 已清理，在役 Docker 及原镜像未改变。

**其他验证与边界。** 面板 Go 全量、`go vet`、OpenAPI 绑定生成、前端 462 项逻辑测试、类型检查及正式构建通过。节点 Steam 单测 76 项、Docker 专项 26 项和新旧插件混搭桥接用例通过；已知旧用例 `direct_kill_does_not_target_a_replaced_run` 仍失败，未计入专项通过数。未在役升级、未迁移存量实例、未访问 Steam 或实际下载和启动游戏；Minecraft 验证了部署模式与停机载荷，未实际启动 Minecraft 或验收浏览器和受管安装流程。

## 独立 PTY：重载恢复和故障核对

**Windows x86_64：** `terminal.pty` 0.1.2（Agent ≥ 0.4.0、IPC 1）处理旧独立 Runner 已退出却留下记录、导致 Worker 重载无法就绪的情况。仅在原进程确实已退出或不存在、命名管道明确缺失、旧锁可独占且无待确认启动时，归档旧记录并允许启动新 Runner。活动 Runner 照常接回；忙管道、权限拒绝、身份变化或不能确定进程已退出时继续报错。不会恢复已丢失的独立终端会话。实例控制台由实例插件提供，不依赖此项。

**更新与回退：** 将同批 ZIP 和安装入口放在同一目录，双击入口，从「从离线包安装 / 更新」只选 `terminal.pty`；不需更新 Agent 本体、Panel 或实例插件。也可由有权限的管理员在「设置 → 升级/安装插件」上传原 ZIP，通过节点预检后更新同一登记节点。刷新版本与就绪状态，必要时从该节点的插件页重载。回退前先核对独立会话已空闲，再经同一安装入口恢复可信的 0.1.1；旧版可能出现相同故障。不要手删 Runner 状态或按 PID 强杀进程。

| Windows x86_64 配套制品 | SHA-256 |
| --- | --- |
| [独立 PTY 0.1.2 签名增量包](<../../GSM-agent/.gsm-dev/delivery/terminal-pty-0.1.2-windows-x86_64/gsm-agent-windows-x86_64.zip>) | `eab47b25f2f3f9d6101af0109f8c5e63c6a45d09583f94db70e64f262db94705` |
| [同批安装入口](<../../GSM-agent/.gsm-dev/delivery/terminal-pty-0.1.2-windows-x86_64/gsm-setup.exe>) | `25774a86516b69b3f0304a3c6672ccd9afec74f25d1033be2ac7646d811aa223` |

**已构建交付，正式安装及重载待验收。** Windows 局部测试 31 项通过，2 项默认忽略，已核对发行签名、载荷和文件摘要。额外运行的隔离双 Worker 用例在启动独立 Runner 时收到 `os error 5`，未获得新 Worker 就绪回执；临时夹具已清理。未应用到任何在役节点，也未测试正式入口或真实单/多节点面板。

**Linux：** 本次不更新 Linux。`worker exited before shutdown` 只表明 Worker 提前退出，不能单独用来判断是否为关机顺序、开机启动或后续断连所致。重载后恢复不代表第一次失败已查明；若再现，请在重载前记录错误时间和插件代次，保存此启动周期及前一次的 Agent、独立 Runner 的 systemd 日志（含 `.service`、`.path`），以及对应 Worker 的标准错误输出。不要为消除提示而忽略尚未恢复的故障。

## 模组与插件：实例权限、原生方式切换和失败原因

- **入口与权限：** 超级管理分配实例后，仍在有效分配期内的普通用户可从「实例详情 → 模组与插件」查询清单、搜索和安装适用的发行文件，按原编号核对同一实例的脱敏回执；只能取消本人发起且回执标有 `canCancel: true` 的任务。网页和 MCP 使用同一权限，没有额外开关。撤权或到期后不补派，不自动取消已下发的任务；由仍有权限的操作者按原号查证。游戏部署、节点插件管理和任意文件下发不在此权限内。
- **普通原生 ↔ 原生 PTY：** 同一已登记实例、同一原生提供方及原工作目录可以换运行方式后使用模组。安装时仍需停服，节点会核对原程序、参数、JDK、目录身份及独占情况。原生与 Docker 互换、改到其他目录或实际数据挂载不一致不会放行。不需要为安装模组把同目录的 PTY 实例改回普通原生。弹窗打开和关闭有短过渡，尊重系统减弱动态效果设置。
- **原操作查证：** `289e1b11-76d3-4f01-b571-6bb9fe6a497c` 已确认未发布并清理。`32b519da-b2d1-4568-9e43-1ae5fe645655` 是 Fractal Lightning 1.0.1（Minecraft 1.21.1/Fabric），不是原先的 Fairylights；公开发行文件的 SHA-512 与原请求一致，JAR 的 Fabric 描述标明 `environment: client`，不能安装到专用服务端。请选择支持服务端的 Fabric 发行文件，不要重投同一文件。本版给之后的同类失败显示明确原因，不重写保存的历史任务。

**更新和回退。** 本批只更新独立 Panel（`0.1.8`／SQLite schema `1`，构建 `minecraft-mod-access-20261215`），不要求重装 Agent 插件。按[独立运行](#独立运行)保留原数据和配置，核对在途任务并正常停止旧 Panel 后更新；回退时同样保留数据，恢复上一批兼容程序。独立二进制不用于覆盖受管服务。

| 本轮独立 Panel | SHA-256 |
| --- | --- |
| [Windows x86_64](<../dist/minecraft-mod-access-20261215/gsm-panel-windows-amd64.exe>) | `6526b543f901397c02f071972b6ac8f6a2e59f4b91f9e78bdc65023c74900c26` |
| [Linux x86_64](<../dist/minecraft-mod-access-20261215/gsm-panel-linux-amd64>) | `e12fe319a67adc8d004f5efa06b7d6f18da593ce3b1a3334f8d09726855d466c` |

**已构建交付，未做真实安装或浏览器验收。** Go 全量测试、`go vet`、撤权交错／原号恢复／普通原生与 PTY 切换回归 10 轮、前端 462 项逻辑测试、两套类型检查、正式 Host/Remote 构建和产物检查通过。真实环境只读核对原回执、节点实际运行方式及公开发行 JAR 描述，未执行 JAR、重发安装、改实例配置或部署本批 Panel。Windows 已核对 `release-info`，Linux 本机交叉构建并核对目标架构与摘要。

## Linux Docker 模组发布和原任务恢复

这个版本处理旧版在 Docker 辅助容器启动时被拒绝挂载、面板一直显示「原节点仍未能核实成品身份或清理结果」的情况。**要恢复已封存的旧操作，节点和 Panel 都要更新。** 节点使用 Linux x86_64 `minecraft.deployment 0.2.2` 与 `process.docker 0.2.16`，Panel 使用本节对应构建（`0.1.8`／SQLite schema `1`；与旧版本号相同，通过制品摘要区分）。更新前核对其他在途业务，不修改挂载目录权限、旧任务记录或租约，不手工移除辅助容器。

更新就绪后，按原操作编号刷新任务。面板约每分钟检查一次，只对原安装和原查证均确认命中旧版未清理错误的记录发起一次补充查证；不会重新下载或派发安装。只有在原节点核实辅助容器未启动、未批准发布，且已确认清理后，原操作才显示为未发布。此时可在已停服的同一实例显式发起新的安装；结果仍待核实时不要重发。已落盘的其他 JAR 不受影响。挂载或目录身份被替换、文件同名时拒绝发布，不改目录权限。

**更新入口。** Linux x86_64 受管部署将每套归档与各自同批入口放在同一目录，执行 `bash ./gsm-setup.sh`：Agent 选择更新两个插件（保留核心和已有网络/原生插件），Panel 包只更新面板。允许网页升级的受管面板也可通过「设置 → 升级/安装插件」上传同一签名面板包并核对预检。已有独立 Panel 按[独立运行](#独立运行)备份数据、核对在途操作，再以本批程序和原数据目录启动；不要用独立程序覆盖受管服务。

| 本轮制品 | SHA-256 |
| --- | --- |
| [Linux Agent 签名增量](<../../GSM-agent/target/delivery/minecraft-mod-bind-20261215/linux/gsm-agent-linux-x86_64.tar.gz>) | `d373e99e1c4f4f62c4fe2ed138bb22bc7bfd53bbfa9edc13d0af3cfb8f0c0921` |
| [Agent 同批入口](<../../GSM-agent/target/delivery/minecraft-mod-bind-20261215/linux/gsm-setup.sh>) | `eef4c442b3bd6005ec754fa551cca5779d6c712be032da20a5e993e36ece00e7` |
| [Linux 受管 Panel 签名包](<../../GSM-agent/target/delivery/minecraft-mod-panel-recovery-20261215/linux/gsmanager-linux-x86_64.tar.gz>) | `36549ffe710199969ec46a909dc096367017919c37c3df9a609923291797de93` |
| [Panel 同批入口](<../../GSM-agent/target/delivery/minecraft-mod-panel-recovery-20261215/linux/gsm-setup.sh>) | `eef4c442b3bd6005ec754fa551cca5779d6c712be032da20a5e993e36ece00e7` |
| [Windows x86_64 独立 Panel](<../dist/minecraft-mod-docker-recover-20261215/gsm-panel-windows-amd64.exe>) | `564460d6af0cb2dadc5cb8113763871d7657f60ff7f96ccb77b8989d9899932b` |
| [Linux x86_64 独立 Panel](<../dist/minecraft-mod-docker-recover-20261215/gsm-panel-linux-amd64>) | `3d95260412a71c7e9a04653694a47d0e71f80af6906811bd21c5c55d2467909d` |

节点或面板需回退时，先核对原任务和临时容器，不能通过降级绕开仍未完成的发布。不要回退到本节替换的 `0.2.1`／`0.2.15` 组合来处理本故障；如需退回先前版本，应核实所有新路径的在途任务均已查清，以及原生或原本可写路径的适用范围。

**隔离验收。** Linux x86_64 在 `192.168.10.66` 的独立目录，以专用 Docker 29.9.0、containerd 和 runc 1.5.2、与原镜像一致的根文件层运行离线夹具。用上述最终签名包解出的真实插件、UID/GID `65534:65534` 和 `root:root 0755` 的测试目录，复现旧版 runc FD 挂载 `invalid argument` 与 `Created` 零启动时间；切换新版后按原号得到 `notPublished` 并清理，同时验证目录替换被拒绝、同名文件不被覆盖、合法 JAR 落盘及原号摘要读回。用例 31.28 秒通过；独立引擎的容器列表为空，测试引擎、运行时、容器、临时挂载及目录均已清理；在役服务与原辅助容器状态未改。

**其他验证与边界。** 本机 Agent 8 项模组单测、1 项 Worker 桥接测试和 Perl 语法检查通过；Panel 的原号恢复竞争回归连续 12 轮通过，Go 全量与 `go vet` 通过。签名、载荷及入口摘要已核对；受管 Panel 包内同摘要 Linux 二进制在隔离目录验证 `release-info`。离线夹具模拟任务宿主与下载字节，Docker 执行真实；未实际升级在役服务、未重发原操作、未实测浏览器、市场下载或游戏加载。

## Linux Docker Minecraft 模组写入兼容性修复

**历史制品：** 下列 Linux `0.2.1`／`0.2.15` 组合在 Docker 29.9.0 / runc 1.5.2 的真实节点上发现目录描述符源挂载不被接受，可能留下未启动容器和目录占用；处理此错误应使用[新版配套](#linux-docker-模组发布和原任务恢复)，不要重复安装下列历史包。

Panel `0.1.8` / SQLite schema `1`（构建 `minecraft-mods-docker-write-20261215`）把无法写入模组目录、Docker 写入能力不可用与普通下载失败分开提示；已保存的历史任务不重写。**只换 Panel 不会修复节点写入权限。** 安装回执不明确时继续按原编号核对，不要直接重发。

**节点更新。** 适用于已有 Agent ≥0.8.0 的 Linux x86_64 插件模式。先核对在途任务，将签名归档和同批入口置于同一目录，执行 `bash ./gsm-setup.sh`，成对更新 `minecraft.deployment 0.2.1` 和 `process.docker 0.2.15`。保留 Agent 核心、原有 `process.native`、`network.egress` 和 Docker 授权。无需改现有目录属主或权限，也无需迁移实例或换镜像。原生、PTY 和 Agent 本来可写的目录沿用原路径。核对两插件就绪后，保持实例停止，在「模组与插件」重新核对。确认原任务失败且未发布后，可显式发起新的安装；旧任务不自动重跑。

**适用边界。** 仅在已有 Docker `mods/` 或 `plugins/` 目录拒绝 Agent 创建文件时才走替代写入，并再次核对原 Engine 和镜像 ID、现存停止容器及实际 `/data` 绑定。只挂载目标子目录与本任务只读 JAR，无网络、不运行 JAR、不覆盖已有文件。依赖本机 Docker 支持经目录描述符绑定，Linux 内核与目标文件系统支持相关目录核验、匿名暂存和原子硬链接，项目镜像提供 `/usr/bin/perl` 和 `/usr/bin/sha256sum`。无法核实挂载／用户映射或缺运行条件时明确失败，不扩大写入权限；发布结果不明时按原号查证。**回退**前须核对原任务并确认 helper 已清理、目录占用已解除，再用[前一批签名包和同批入口](#minecraft-java-模组与插件agent-交接)恢复这两个插件，不移除已落盘的 JAR。

| Linux x86_64 节点制品（仅两个插件） | SHA-256 |
| --- | --- |
| [所有者签名增量包](<../../GSM-agent/target/delivery/minecraft-mod-writer-20261215/linux/gsm-agent-linux-x86_64.tar.gz>) | `424c0064b99068fa088d50c21ccc4073a84e46f77898c1f0396880556e432884` |
| [同批安装入口](<../../GSM-agent/target/delivery/minecraft-mod-writer-20261215/linux/gsm-setup.sh>) | `eef4c442b3bd6005ec754fa551cca5779d6c712be032da20a5e993e36ece00e7` |

**节点已构建交付，未实测。** 本机交叉构建，核对所有者签名、插件版本、ELF 目标、载荷及安装入口；Windows 本机运行的 8 项模组单测和 1 项 Worker 桥接测试通过，固定 Perl 程序语法检查通过。Linux 两插件单测与桥接测试仅交叉链接，未执行；其中包含用不同 UID 验证 `root:root 0755` 目录拒写后走受管发布的夹具，以及原子发布、不覆盖、取消和断线查证回归。未安装到在役节点，也未实测 Docker 描述符挂载、实际用户映射、真实市场下载或游戏加载。

| 独立 Panel（仅更新失败提示） | SHA-256 |
| --- | --- |
| [Windows x86_64](<../dist/minecraft-mods-docker-write-20261215/gsm-panel-windows-amd64.exe>) | `01607db5b683344b154acca8e46388aa397ec15c3814675270c5f496946fb5a2` |
| [Linux x86_64](<../dist/minecraft-mods-docker-write-20261215/gsm-panel-linux-amd64>) | `658226ae5249468368f87c812ea7076737155ec6196653dde3d967776c5d1888` |

**面板已构建交付，未实测。** 复用上一批正式网页资源；Go 定向和全量测试、`go vet` 通过，回归覆盖新旧权限错误、Docker 写入能力缺失、普通下载失败不误判、原编号不重发和不回传原始错误。Windows 通过 `release-info` 核对，Linux 为本机交叉构建。已有独立部署按[独立运行](#独立运行)备份数据并核对在途任务后，用本批文件和原数据目录启动；回退可恢复上一批独立程序。不要直接覆盖受管服务。本批面板未部署；未启动服务或操作真实浏览器。

## Minecraft Java 模组与插件安装

### 按实例预设安装：配套节点插件增量（构建 `e8308c7`）

- **适用范围。** 仅更新插件，不含 Agent 核心或 Panel。现有 Agent 须为 `0.8.0` 或更高版本；Minecraft 插件还需已启用的 `network.egress ≥ 0.1.1`。Linux x86_64 使用 glibc 2.35 构建基线，Windows x86_64 不安装 Docker 插件。手工创建或导入的实例使用按预设安装时，面板须包含 Panel #15（合并提交 `e392425`）。
- **如何更新。** 先备份、核对在途操作并留存原兼容包。允许单插件升级时，可从「设置 → 升级/安装插件」上传对应平台的签名单包，核对实例所属节点，先更新所需进程插件，再更新 Minecraft 插件。离线更新只解开外层 ZIP，保持签名内包和同批入口在同一目录；Windows 双击 `gsm-setup.exe`，Linux 执行 `bash ./gsm-setup.sh`，从「从离线包安装 / 更新组件」选择要更新的插件，不解内包。只接受含兼容核心的完整包覆盖的标准部署不能用此增量替代整包。
- **使用与回退。** 在「实例详情 → 模组与插件」核对实例所绑定的 Minecraft Java 预设和目标版本；没有默认版本时可先查看已安装清单，停服后按实际版本搜索和安装。原生与 PTY 需 `process.native ≥ 0.3.12`，Linux Docker 需 `process.docker ≥ 0.2.19`；两者都需 `minecraft.deployment ≥ 0.2.3`。原部署绑定的旧路径保持原兼容门槛。只在原安装操作及目录占用已核清后按原渠道回退组件；回退不删除已装 JAR，不重发结果不明的操作。

| 下载 | SHA-256 |
| --- | --- |
| [Windows x86_64 离线增量与入口](<../../GSM-agent/target/delivery/minecraft-mod-presets-e8308c7/gsm-plugins-e8308c7-windows-x86_64-offline.zip>) | `e97bc0c0ba5cd128a3ebeb333a6335d800f5c1bb325de91ffc9b2209e9141123` |
| [Linux x86_64 离线增量与入口](<../../GSM-agent/target/delivery/minecraft-mod-presets-e8308c7/gsm-plugins-e8308c7-linux-x86_64-offline.zip>) | `0c1d76b57b8331a7c0e98bdb4a6cbf830a40d7c3f378c532fbb58d2b874d81f7` |
| [Windows · minecraft.deployment 0.2.3](<../../GSM-agent/target/delivery/minecraft-mod-presets-e8308c7/plugins/gsm-plugin-minecraft.deployment-0.2.3-windows-x86_64.zip>) | `cf95a7467e71735419542f31615e92552dd57b7a499b0b2da480270c33017962` |
| [Windows · process.native 0.3.12](<../../GSM-agent/target/delivery/minecraft-mod-presets-e8308c7/plugins/gsm-plugin-process.native-0.3.12-windows-x86_64.zip>) | `e01e305a1ff8276d218249c58f4fc7284f62354a2f16c3e3ac09510c9e7fa6b9` |
| [Linux · minecraft.deployment 0.2.3](<../../GSM-agent/target/delivery/minecraft-mod-presets-e8308c7/plugins/gsm-plugin-minecraft.deployment-0.2.3-linux-x86_64.tar.gz>) | `5dfd412ea32d48ecee53d90ab3f442ce759a7d11cef40676dc25c9f49e45ac72` |
| [Linux · process.native 0.3.12](<../../GSM-agent/target/delivery/minecraft-mod-presets-e8308c7/plugins/gsm-plugin-process.native-0.3.12-linux-x86_64.tar.gz>) | `bfb24239139455af8537964cd12e759268af2c8e19c4a03627f3891e83bde874` |
| [Linux · process.docker 0.2.19](<../../GSM-agent/target/delivery/minecraft-mod-presets-e8308c7/plugins/gsm-plugin-process.docker-0.2.19-linux-x86_64.tar.gz>) | `a4681c9bc91cecf3ccd71f2c61bf5a031dbcb061568aa7ffea9a4886d1415633` |

**已构建交付，未实测。** 双平台共五个签名单包和两个签名增量内包均使用既有发行公钥验签，核对归档载荷、版本和二进制架构，并逐字节核对下载 ZIP 中的签名原件与入口。Windows 局部测试 64 项通过；Linux 从本机交叉编译，测试二进制仅完成链接，未运行。未执行真实安装、更新、回退或 Docker Engine 验收，未触发 Actions 或发布。

### 历史交付：原部署绑定版

1. 核对目标节点已更新并启用[本轮兼容插件](#minecraft-java-模组与插件agent-交接)。超级管理或有效受配用户打开「实例列表 → Minecraft Java 实例详情 → 模组与插件」；普通用户请使用[支持实例分配权限的 Panel](#模组与插件实例权限原生方式切换和失败原因)。单节点使用面板当前唯一登记；多节点使用实例原所属节点，不另选安装节点。支持本面板部署且能核实原任务与当前启动产物的 Fabric、Forge 服务端模组和 Paper 插件；原版、Bedrock、未核实的手工导入实例不开放安装。
2. 核对节点、游戏版本、核心构建、运行状态和已安装清单。停服后点击「重新核对」，在 Modrinth 搜索并选中明确的项目、版本和单个 JAR。缺必需依赖时先逐个安装；已有冲突或同名文件不会覆盖。项目和发行元数据不是第三方代码安全证明，确认信任后才提交。配置授权官方 `GSM_PANEL_CURSEFORGE_API_KEY` 可查询 CurseForge；官方接口缺单个 JAR 的服务端兼容证据，本批不允许从该源安装，不使用代理或猜测下载地址。
3. 在原实例内或任务中心保留操作编号，按原号查证。收到 202、进入队列或请求取消都不是终态；`installed` 和成品 SHA-256 只确认文件已落盘。Fabric/Forge 写入 `mods/`，Paper 写入 `plugins/`；不会执行 JAR 或自动开服。刷新、断开重连或回执未知时不要换号再发；`notPublished` 确认未发布后，可在排除原因后显式发起新操作。重新登记不会迁移原任务。存档备份和恢复不在本轮范围内。
4. MCP 客户端先加载更新后的 `gsm-manager-mcp`，再读同一个面板的 `readMCPGuide` 第 5.1 节。用 `getMinecraftMaintenance`、`searchMinecraftMods`、`getMinecraftModVersions` 核对，确认后通过 `installMinecraftMod` 只提交一次；用 `getMinecraftMaintenanceOperation` 查询原 `requestId`。只有用户要求取消时才调用 `cancelMinecraftMaintenanceOperation`，继续以原号终态为准。

**更新与回退。** Panel `0.1.8`、SQLite schema `1`、构建标识 `minecraft-mods-20261215`。独立面板以[独立运行](#独立运行)方式使用；已有独立部署先核对在途安装，再正常停止旧进程，用本批对应程序、原数据目录和原配置启动，不重新初始化。回退前核对原任务，再用上一批兼容面板程序；回退不会撤销节点已装的 JAR 或已提交的节点任务。本轮交付独立面板，不用它直接覆盖受管服务。节点按下节用已有原平台签名增量包和同批安装入口；本轮接入未重编 Agent。

| 独立制品 | SHA-256 |
| --- | --- |
| [Windows x86_64 Panel](<../dist/minecraft-mods-20261215/gsm-panel-windows-amd64.exe>) | `e61d83f1535d7e7224bbd6aa13cc55ed03cd65ca4a38bf95dffb6f884d0d047f` |
| [Linux x86_64 Panel](<../dist/minecraft-mods-20261215/gsm-panel-linux-amd64>) | `8eff05e3787fea3f491c9b8252f667955c3403831c858873eeb6de3dab8919ef` |
| [DSH MCP 技能](<../dist/minecraft-mods-20261215/gsm-manager-mcp.skill>) | `9aa641cbbad7e996dff4f03ad63d4e906958190478cfffb9819ed7548d936596` |

**已构建交付，未实测。** Windows 本机构建并核对制品版本和 schema，Linux 由本机交叉构建并核对目标元数据。全量 Go 测试与 `go vet`、前端 456 项逻辑测试、类型检查和正式 Host/Remote 构建通过。自动化夹具覆盖 Paper/PTY、Fabric/原生和 Forge/Docker 的原号查证、单/多节点绑定、旧插件降级、换登记不转交、权限、依赖与同名保护、取消、并发认领、一条任务卡和真实 MCP JSON-RPC 权限与回执。未访问真实市场、下载 JAR、连接在役节点、安装制品或打开真实浏览器运行流程；最终 Windows/Linux 的浏览器、节点下载和游戏加载验收由负责人安排。

## Minecraft Java 模组与插件：Agent 交接

本节为兼容节点制品与内部契约。本批 `minecraft-mods-20261215` 适用于已有 Agent ≥0.8.0 的 Windows/Linux x86_64 插件模式。归档和入口同目录，Windows 双击 `gsm-setup.exe`，Linux 执行 `bash ./gsm-setup.sh`。先结束在途部署和维护，用现有安装的离线组件更新/补装并启用 `network.egress 0.1.1`、`process.native 0.3.9`、Linux 的 `process.docker 0.2.14` 和 `minecraft.deployment 0.2.0`。Minecraft 仍为选装。核对实际就绪版本；旧 Runner 正持有游戏时不要强停，待排空后重载。Linux 的安装任务需两种提供方都能排除目录重叠；仅原生目标不要求手动创建 Docker 容器。此插件增量包不含核心，不用于首装或标准部署模式的离线整套覆盖。回退前先核清原任务及占用，再回退 Minecraft、最后按依赖关系回退其余插件；不删除游戏、已装 JAR、部署及查证记录。

**交接给 Panel 后端的节点动作（不是浏览器或 MCP 参数）。** 用 `ListCapabilities` 确认上述版本和动作，`PluginService/Invoke` 调用 `minecraft.deployment`。单节点锁定唯一登记，多节点锁定实例原登记。Panel 负责超级管理授权、成功部署操作和已创建实例 ID 的归属、当前 `instance.get` 状态、上游授权与兼容元数据；不把任意导入的定义、同名实例或预设当部署证据。换登记不移交任务。以下异步动作分别用独立 `request_id`，返回任务号后由 `TaskService/GetTask` 查终态，不能当作业务成功。

1. **异步 `mods.list {target}`**。`target` 为 `{instanceId,revision,deploymentTaskId,mode,directory,core,minecraftVersion,build}`；两个 ID 是节点实例及原成功 `deployment.run` 的 UUID，`revision` 为当前正整数十进制字符串，`mode` 为 `native/pty/docker`，目录为原宿主绝对路径，`core` 为 `paper/fabric/forge`，版本和构建用原回执非空字符串。该动作核对节点部署记录、原任务与启动产物摘要，返回 `{target,folder,snapshot,entries}`；它不证明实例已停止。`entries[]` 包含 `name,sha256,installed`，非受管或身份、摘要未匹配时 `installed:null`，链接或超限文件不跟随、摘要为空。清单不截断，超过 1024 个 JAR 或任务回执上限时明确失败。
2. **同步 `mods.prepare {target,snapshot,requestId,file,url}`**。提交前由后端重新查官方 API，确认允许下载、依赖和已知冲突；只交付最终 HTTPS 文件地址，不带供应商 API Key、Cookie 或额外请求头，含临时凭据的地址仅经已核验 TLS 发送。`requestId` 是稍后安装的节点请求号；`file` 必填 `source`（`modrinth/curseforge`）、`projectId,versionId,fileId`（1–128 位字母数字或 `._+-`；无独立上游文件 ID 可用该文件 SHA-512 十六进制）、`name`（单个 JAR 文件名）、`size`（字节，1–268435456）、`algorithm`（按上游最强可用选 `sha512/sha256/sha1`）、`digest`（十六进制）、`minecraftVersion,loader`（与目标版本和核心一致）、`serverSide:true`、`required,conflicts`（同源 `[{projectId,versionId?}]`，各至多 128，空也要传）。不清楚兼容性时不能填 true；必需依赖按已核实项目及可选版本匹配，未知文件不能充当满足证据。地址只在 Worker 内存中使用，返回 `{ticketId,expiresInSeconds:120}`；过期、已消费或 Worker 换代后不可用。
3. **异步 `mods.install {ticketId}`**，外层 `request_id` 必须等于准备时的 `requestId`，持久入参不传 URL。面板先记原操作与请求键，再派发一次。阶段 `checking/downloading/verifying/publishing`。在本节点部署锁及跨进程实例/目录占用下，核对原修订、停止态、实际启动定义、受管 JDK 或 Engine、`/data` 绑定与现有容器 Inspect；不能核实与部署启动定义一致的自定义命令不安装。安装期间不要用外部工具改目录或启动容器。出站按每跳公网 HTTPS 实际拨号核对，超时 180 秒；检查大小、上游摘要、JAR 结构与加载器描述。仅同目录暂存、硬链接原子不覆盖发布并读回，要求文件系统支持硬链接；Linux 需要通常的 `/proc/self/fd`。Paper 写 `plugins`，Fabric/Forge 写 `mods`。同名同实体复用，不覆盖或升级。成功回执 `status:installed,taskId,requestId,target,folder,installed,alreadyInstalled,restartRequired`；`installed` 为 `{taskId,source,projectId,versionId,fileId,name,sha256,identity}`，复用时内层任务号可为原安装号。核对外层原号、实例、文件与本地 SHA-256；**只证明文件已落盘**，不会执行 JAR 或自动开服。摘要不代表第三方代码可信。
4. **取消与恢复**。`CancelTask` 仅为请求，提交前确认未发布且清理完成才算取消。断线先按原 `(minecraft.deployment,mods.install,request_id)` 或 `taskId` 查询，不重发安装。原任务已终态但丢失回执、结果未知或需核对成品时，另起异步 `mods.reconcile {taskId,requestId}`，两个字段均指原安装。只查原节点私有日志、目录与成品身份和摘要，清理可证明归属的暂存并释放原占用，不下载、不补写、不改框架原任务。核实 `installed` 才确认落盘，`notPublished` 且清理完成才允许显式新操作；`needsReview`、`[MC_MOD_REVIEW]` 或无法核对时保留待查。`[MC_MOD_INPUT]` 是准备参数错误，`[MC_MOD_CHECK]` 需核实原任务及具体检查原因后再操作。任务查询、清单和普通回执不需要 URL，禁止把原始地址记入日志、审计或任务卡。

**节点制品 `minecraft-mods-20261215`（x86_64，仅插件增量）。**

| 制品 | SHA-256 |
| --- | --- |
| [Windows 签名增量包](<../../GSM-agent/target/delivery/minecraft-mods-20261215/windows/gsm-agent-windows-x86_64.zip>) | `b92cef9b277263bc2e62bf2495254a035ecb95f83a8d81da3e6a656ad6a86dce` |
| [Windows 同批入口](<../../GSM-agent/target/delivery/minecraft-mods-20261215/windows/gsm-setup.exe>) | `5238ea31ebbb2fbf100b86c25b26b2f2182114b1f2bb191f4dbbd50bdf7a9cea` |
| [Linux 签名增量包](<../../GSM-agent/target/delivery/minecraft-mods-20261215/linux/gsm-agent-linux-x86_64.tar.gz>) | `9c57489c998720b012c94a6791425949b42c79c313ee9c9c0573ca63cae5b7e9` |
| [Linux 同批入口](<../../GSM-agent/target/delivery/minecraft-mods-20261215/linux/gsm-setup.sh>) | `5d40b97bce281db92e34a709fa998fd8c2608798bc6142aeed8b1f670234e7d4` |

**节点交接已构建交付，未实测。** 交接时已在本机核对两包的所有者签名、组件版本、载荷、PE/ELF 架构及入口内的安装程序；本次 Panel 接入复核了四个交接文件的 SHA-256。交接时 Windows 受影响的 Rust 测试 194 项通过、7 项原标记忽略，含 SDK 帧隔离 Worker 安装、再装不重下、丢失回执后原号核对、三种核心文件发布、目录替换与链接、摘要与依赖、写入失败、提交前取消、原生及 PTY 启动与维护争用。出站插件 Go 测试和 `go vet` 通过。Linux 插件及 Docker Engine 夹具已交叉编译链接，未运行。未连接在役节点、实装更新、访问真实市场、运行游戏或做实际单/多节点与浏览器验收。

## MCP 部署原生 Minecraft Java

1. 超级管理从 DSH 加载 `gsm-manager-mcp`，调用同一个 GSManager MCP 连接的 `readMCPGuide`。技能可从下表下载，将其中的 `gsm-manager-mcp` 目录放到 DSH 用户技能目录 `~/.dsh/skills/`；指南随面板提供，覆盖此构建的全部 100 个 MCP 工具。每个新会话或切换面板时先读目标版本的指南。
2. 核对部署节点、核心版本要求的 Java 主版本与已安装的受管 JDK。缺少匹配版本时，通过 MCP 查询并安装，按原节点与原请求 UUID 调用 `getNodeJavaInstallOperation` 查证；不依赖最近任务列表，不重复派发。节点须已有兼容 Minecraft 部署、Java、联网插件和原生 Runner，本包不会安装这些插件。
3. 管理员明确同意 [Minecraft EULA](https://aka.ms/MinecraftEULA) 后，使用 `deployMinecraftGame`，选 `managedJdk` 和 `native` 或 `pty`。按原号用 `getMinecraftOperation` 核实停止态实例已经登记；仅在要求启动时另发电源操作，完成后读取同代次的日志或终端输出确认游戏就绪。原生路径不安装镜像或运行容器。

**更新与回退。** Panel `0.1.8`、SQLite schema `1`，构建标识 `mcp-minecraft-20261214`。更新前核对面板在途任务并备份原数据目录。Linux x86_64 启用网页升级的受管面板，从「设置 → 升级/安装插件」上传签名归档，核对预检和可信发行者后选择升级面板。标准部署或本机离线升级：将同栏归档和配套入口原样放在同一目录，执行 `bash ./gsm-setup.sh`，从离线包仅选择 `gsm-panel` 更新。回退用上一批兼容签名包，保留数据库和节点数据；独立程序只用于[独立运行](#独立运行)，不直接覆盖受管安装。升级并重新连接 MCP 后再检查新工具是否可见。

| 制品 | SHA-256 |
| --- | --- |
| [Linux x86_64 签名面板升级包](<../../dist/mcp-minecraft-20261214/linux-x86_64/gsmanager-linux-x86_64.tar.gz>) | `e7d27573e80cd749aee5947d0894c27c3cc66f8eac68343e337f1c364309819c` |
| [Linux 配套离线安装入口](<../../dist/mcp-minecraft-20261214/linux-x86_64/gsm-setup.sh>) | `ee00d106192d49a06730231b95ab3e3a45c4fd4ef6558d9928ceb8b74ddf097f` |
| [DSH MCP 技能](<../../dist/mcp-minecraft-20261214/gsm-manager-mcp.skill>) | `e41d2ad3b6f382bfe94b04a13c3121ad339beeb1ab0e8a2835633aad8c190678` |
| [Linux x86_64 独立 Panel](<../dist/mcp-minecraft-20261214/gsm-panel-linux-amd64>) | `724614368bc795db1e097191d2cd07bed8faedd36177a249ed1ee3fa5ec709e7` |
| [Windows x86_64 独立 Panel](<../dist/mcp-minecraft-20261214/gsm-panel-windows-amd64.exe>) | `3e5a89654d33616571ddcff67b8a8e416cb68c10bee2c0404fbdcb447f511332` |

**已构建交付，未实测。** MCP JSON-RPC 权限、EULA、指南与工具清单一致、原编号查询的测试及受影响 Go 包测试和静态检查通过；自动化覆盖原请求断线、节点重新登记及 MCP 终态审计。DSH 已发现并成功加载本技能。签名工具和面板预检均核对归档；Linux 包只含同平台、同 schema 的面板程序，不含 Agent 或插件。没有升级在役面板、连接节点执行新流程、实际下载或启动游戏。

## 环境管理按节点默认配置拉取 Docker 镜像

- 单节点从顶栏「环境管理」、多节点从「节点管理 → 所选节点 → 环境管理」打开目标节点。安装或更新 Steam Games、Minecraft Java 镜像时，面板只传 `xiaozhu674/game_container:steam-games-latest` 或 `xiaozhu674/game_container:minecraft-java-latest`，不加 `docker.io/`。仓库解析和拉取由目标节点 Docker Engine 按自身配置执行；未配置镜像加速时，标准 Docker 默认仍解析至 Docker Hub。
- 不改已有镜像标签、容器、实例配置或节点 Docker 设置。旧任务继续按原编号查询，不要为切换拉取方式重发待核查的任务。只更新 Panel，不需更新 Agent 或 Docker 插件。
- Panel `0.1.8`、SQLite schema `1`，构建标识 `environment-docker-default-20261214`。更新或回退前核对在途任务、备份数据目录，保留原数据目录和网络配置，不重新初始化。独立面板按[独立运行](#独立运行)换用对应程序，不用独立程序直接覆盖受管服务。
- **Linux x86_64 受管升级：** 在「设置 → 升级/安装插件」上传下列签名归档，确认预检后选择升级面板。标准部署或需要本机更新时，将归档与配套入口放在同一目录，不解压，运行 `bash ./gsm-setup.sh`，选择「从离线包安装 / 更新」中的 `gsm-panel`。本包仅更新面板，不含 Agent 或插件；回退使用上一批兼容签名包。

| Linux x86_64 受管升级制品 | SHA-256 |
| --- | --- |
| [所有者签名面板升级包](<../../dist/environment-docker-default-20261214/linux-x86_64/gsmanager-linux-x86_64.tar.gz>) | `dc37bcfe8c5d67a29b634826eb0e224bbdb7bd443d9b5515ea7024f39b4767e5` |
| [配套离线安装入口](<../../dist/environment-docker-default-20261214/linux-x86_64/gsm-setup.sh>) | `ee00d106192d49a06730231b95ab3e3a45c4fd4ef6558d9928ceb8b74ddf097f` |

升级包使用与[前一批 Linux 离线包](#节点升级包经面板代理上传)相同的发行身份和安装入口，归档内面板 SHA-256 为 `81f0ea9a78926ab7568b2ed99f93a49c6c8292897de7b0415014ab18069308fd`。签名工具和面板预检分别验证签名及载荷，并确认仅含同平台、同 schema 面板组件；未实际应用升级。

| 平台 | 独立 Panel | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Windows 面板](<../dist/environment-docker-default-20261214/gsm-panel-windows-amd64.exe>) | `8b19fb06ebc457382ff8cb2e902121d561ece6229eed19995247df58bb4fddc0` |
| Linux x86_64 | [Linux 面板](<../dist/environment-docker-default-20261214/gsm-panel-linux-amd64>) | `0fc7b4ef3f669b91bec6240e810897cffa38d0867a16462d4c7f9f7fa7d264e0` |

**已构建交付，未实测。** Go 环境管理定向测试通过三轮，覆盖安装与更新下发无域名引用、旧回执兼容和不同仓库拒绝；REST 权限与 Minecraft Docker 部署定向测试、42 项环境页面逻辑测试及正式网页构建通过。Windows 核对版本，Linux 核对交叉构建元数据。未安装制品，未在真实节点上拉取镜像。

## 节点升级包经面板代理上传

- **公网单机部署：** 浏览器通过面板 HTTPS 地址访问；Agent 可以继续使用服务器上的 `http://127.0.0.1:4941`，不开放 `4941` 公网入站。面板「节点设置 → 文件传输设置 → 启用面板代理」同时适用于实例文件和节点升级包。回环与内网地址默认启用；若曾显式关闭，手动开启。多节点逐台使用各自的代理设置；未开启的节点仍由浏览器直传，HTTPS 面板不会直接上传到 HTTP 节点。
- **网页更新：** 由超级管理从「设置 → 升级/安装插件」上传预检、选包内组件和节点，确认后按各节点显示的传输方式上传。代理只改变包的传输路径，不改变签名和节点维护策略，不套用普通用户下载限速。自建反向代理须保留原始 Host，允许所需请求体大小、上传时长及 PUT 方法；使用 HTTP 节点时，面板与 Agent 之间仍为明文。公网页面应使用 HTTPS。
- **断线与旧任务：** 已签发票据的目标只核对原上传号；面板重启或浏览器断线不会重签、重传或改走另一条链路。看到「原上传不存在或已过期，未提交应用」等明确未提交终态后，可以重新预检确认。原任务仍保留；无需重启 Agent 或删除节点。标准部署模式仍只允许离线覆盖更新。
- **安装与回退：** 备份面板数据并核对在途操作，将下列两件文件放在同一目录，执行 `bash ./gsm-setup.sh`。现有服务器只需更新面板时，在「从离线包安装 / 更新」只选 `gsm-panel`；首装可使用同包的 Agent、面板和适配插件。回退使用前一批兼容的签名完整包及对应入口，不重新登记节点。

| Linux x86_64 制品 | SHA-256 |
| --- | --- |
| [所有者签名完整离线包](<../../dist/agent-package-upload-proxy-20261214/linux-x86_64/gsmanager-linux-x86_64.tar.gz>) | `4e0fcae944e55a600742fd9915046b96f85c250388e27eccbd3a5e93b453cec1` |
| [配套安装入口](<../../dist/agent-package-upload-proxy-20261214/linux-x86_64/gsm-setup.sh>) | `ee00d106192d49a06730231b95ab3e3a45c4fd4ef6558d9928ceb8b74ddf097f` |

**已构建交付，未实测。** Panel `0.1.8`、SQLite schema `1`，新 Linux Panel 载荷 SHA-256 为 `069f484c51a4f93828eca0c4e62d20519c9a512b3cb65d0af6c6bb9cd5dd28ea`；Agent `0.8.0`、配套入口和其余载荷沿用[签名构建 49260466286](https://github.com/GSManagerXZ/GSManager4/actions/runs/49260466286)。本机以同一所有者身份签署新完整包，Rust 打包器及 Go 预检分别验签并核对 15 个组件、31 项载荷；入口语法和摘要已核对。Go 全量、`go vet`、代理并发/断线定向重复回归、前端 452 项测试、类型检查及正式 Host/Remote 构建通过。只交付 Linux 完整包与入口；没有推送、发布 GitHub Release 或连接在役 ECS 做安装验证，真实公网反代与浏览器待验收。

## Steam 公开分支：查询、部署与维护

### 本次更新：分支快速查询与节点依赖检查

- **查询和切换是两种能力。** 超级管理仍从「游戏部署」或实例详情的「游戏维护」操作；单节点沿用已核实的唯一目标，多节点重新选择并核对目标。Panel 优先通过 Steam CM 匿名读取按 AppID 缓存的公开分支，不发送节点或 Steam 账号凭据；无可用结果时按目标节点的能力回退到 SteamCMD。节点重新登记或进入维护时复核原目标，不将原任务交给新登记。MCP `getSteamBranches` 保持只读，查到分支不代表节点能切换。
- **旧节点与安装依赖。** 界面会提示缺少指定分支所需的插件能力，不阻断默认流程；节点支持指定分支但列表不可用时可手填已知公开分支。首次部署留空走默认流程，维护留空保留当前分支，维护显式 `public` 切回主线。Linux 安装处于启用态的 `steam.deployment` 时，新入口会核对 `process.docker >= 0.2.13` 且同样启用；若已装 Docker 插件被禁用，先用「管理插件」核对授权并启用，再重开更新菜单。Windows 不要求 Docker 插件。安装清单关键键不可信时只报告结果未知，核对原任务，不重发。
- **安装、更新与回退。** 本批 Panel `0.1.8`／SQLite schema `1`、Agent `0.8.0`，组件版本未提升，按构建提交与摘要区分。安装或升级受管服务前备份面板数据并核对在途任务；把同平台离线归档原样与同批安装入口放在同一目录，Windows 双击 `gsm-setup.exe`，Linux 执行 `bash ./gsm-setup.sh`，在「从离线包安装 / 更新」选择目标组件，Linux 节点同时核对 Steam 与 Docker 插件。需要关闭 Panel 快速查询时，在正式启动环境设置 `GSM_STEAM_CM_DISABLE=1` 后按原入口重启面板，仅保留现有节点查询。需要回退程序时用上一批受信且兼容的离线包和配套入口；保留原数据目录，并先核对原任务，回退不会撤销已下载文件或分支切换。独立 Panel 按[独立运行](#独立运行)更新，不直接覆盖受管安装。从源码构建先在 Web 目录执行完整 `npm run build`，通过嵌入资源指纹测试再发布。

独立 Panel 构建标识 `steam-pr8-10-20261214`（Panel `9cbd744`）；[签名离线套件构建 49314124133](https://github.com/GSManagerXZ/GSManager4/actions/runs/49314124133) 锁定主仓 `cedebfe`、Panel `9cbd744`、Agent `ce795d3`。可登录 GitHub 下载 [Windows 套件](https://github.com/GSManagerXZ/GSManager4/actions/runs/49314124133/artifacts/16766702462) 或 [Linux 套件](https://github.com/GSManagerXZ/GSManager4/actions/runs/49314124133/artifacts/16765168609) 的外层制品；解开外层后不要再解内部离线安装归档。各平台另有独立插件包和完整摘要清单：[Windows SHA-256](<../../dist/steam-pr8-10-20261214/gsmanager-windows-x86_64/SHA256SUMS-windows-x86_64.txt>)、[Linux SHA-256](<../../dist/steam-pr8-10-20261214/gsmanager-linux-x86_64/SHA256SUMS-linux-x86_64.txt>)。独立 Panel 不等于 CI 套件内的可执行文件，不混用摘要。

| 制品（x86_64） | SHA-256 |
| --- | --- |
| [Windows 签名完整离线包](<../../dist/steam-pr8-10-20261214/gsmanager-windows-x86_64/gsmanager-windows-x86_64.zip>) | `d540c2eff0c89ec6de8698506fcdfc40e5f5eafcc757c71f4d5d13d1ba1825d9` |
| [Windows 同批安装入口](<../../dist/steam-pr8-10-20261214/gsmanager-windows-x86_64/gsm-setup.exe>) | `65c0885719f299986a88c6d2044ac4e4eba5240b543694ca90477e1e6b20575a` |
| [Linux 签名完整离线包](<../../dist/steam-pr8-10-20261214/gsmanager-linux-x86_64/gsmanager-linux-x86_64.tar.gz>) | `47faf050a70b087073893c05afadedbffc6124c2e2fd6d96cc2a9c867cd51d5c` |
| [Linux 同批安装入口](<../../dist/steam-pr8-10-20261214/gsmanager-linux-x86_64/gsm-setup.sh>) | `a5aaef4bb799d06f999020469fb50476fce4a98a1061c7e0f5273f52fdef1bc8` |
| [Windows 独立 Panel](<../dist/steam-pr8-10-20261214/gsm-panel-windows-amd64.exe>) | `a8eee53d287edd4766cf46fd87084f84422af5c8ee753b370f4126d7083a32ac` |
| [Linux 独立 Panel](<../dist/steam-pr8-10-20261214/gsm-panel-linux-amd64>) | `54777de44b25303d488c64ae031581c78d63a969eb2941ca2e16ff1a4823d38d` |

**已构建交付，未实测。** 双平台 23 份归档用既有所有者公钥独立验签并核对全部载荷；25 项文件摘要、同批安装入口架构和包内的平台依赖均核对通过。独立 Panel 的 `release-info` 和摘要已核对。Panel 的 Go 全量测试、`go vet`、OpenAPI 再生成、452 项前端测试及 Host/Remote 正式构建通过。Linux 的公开分支查询和 Steam CM 专项竞态检测通过；扩大范围后，既有目录占用测试夹具的通道变量竞态在合并前基线也能复现，不属于本次改动。Agent 在 Windows 的定向测试 174 项通过、3 项既有忽略；Linux 交叉编译通过，在隔离环境实际执行 6 项离线新增回归并通过。未实测浏览器、真实部署或 Steam 网络；未安装到节点，未发布 GitHub Release。

### 初版交付记录

- **首次部署：** 超级管理打开「游戏部署」，选择目标节点（单节点自动绑定已登记目标）与 Steam 游戏。支持查询的节点会自动加载公开分支，可手动刷新。首次部署留空沿用原默认流程；如果列表没有 `public`，不会自动选中测试分支。若节点支持部署分支但查询不可用，可手动输入公开分支名；不支持分支部署的旧节点仍可按原方式部署。
- **已有实例：** 从实例详情打开「游戏维护」，留空保留当前分支；要明确切回默认分支，选择或输入 `public`。切换分支时，「更新」会执行完整性校验；不会自动启动游戏或清除实例数据。仅超级管理可查看已确认的分支和使用 MCP 只读查询 `getSteamBranches`。不支持私有分支或分支密码。
- **升级与回退：** Panel `0.1.8`（数据库 schema `1`），Agent `0.8.0`，节点需要 `steam.deployment 0.1.8`，Linux 还需要 `process.docker 0.2.13`。备份面板数据并核对在途操作；Windows x86_64 将签名 ZIP 与同批 `gsm-setup.exe` 放在同目录双击入口，Linux x86_64 将签名 TAR.GZ 与同批 `gsm-setup.sh` 放在同目录并运行 `bash gsm-setup.sh`，从「安装/更新组件」选择相应核心与插件。标准部署沿用原有可信签名及兼容核心要求。回退前先核实原任务终态，通过同一入口使用上一批兼容签名包；回退程序不会恢复已经写入的游戏文件或切回分支。结果未知时查原任务，不重复提交。
- **下载与校验：** [签名构建 49242012542](https://github.com/GSManagerXZ/GSManager4/actions/runs/49242012542) 锁定主仓 `a0d5ac6`，产出 Windows、Linux 两平台 x86_64 完整套件和各自插件包。分别下载 `gsmanager-windows-x86_64` 或 `gsmanager-linux-x86_64` 并按附带的 SHA-256 清单核对。独立 Panel 的构建标识为 `steam-public-branches-20261214`，仅用于[独立运行](#独立运行)；不要直接替换受管服务。

| 制品（x86_64） | SHA-256 |
| --- | --- |
| [Windows 签名 ZIP](../../GSM-agent/target/delivery/steam-public-branches-20261214/gsmanager-windows-x86_64/gsmanager-windows-x86_64.zip) | `381c20339323381a1318a26d0d9d2bf6eee9dcb72a5daf79dbf7a526daa380fb` |
| [Windows 同批安装入口](../../GSM-agent/target/delivery/steam-public-branches-20261214/gsmanager-windows-x86_64/gsm-setup.exe) | `d6fd9039f1523f6107bcd1197ff97d7b03a2a1a73316af9c034e2f7ce783037d` |
| [Linux 签名 TAR.GZ](../../GSM-agent/target/delivery/steam-public-branches-20261214/gsmanager-linux-x86_64/gsmanager-linux-x86_64.tar.gz) | `53007cbfe39861d439cf4d864940e9e9f2920ca5385c6b26eba7abe61be8b5c6` |
| [Linux 同批安装入口](../../GSM-agent/target/delivery/steam-public-branches-20261214/gsmanager-linux-x86_64/gsm-setup.sh) | `ee00d106192d49a06730231b95ab3e3a45c4fd4ef6558d9928ceb8b74ddf097f` |
| [Windows 独立 Panel EXE](../dist/steam-public-branches-20261214/gsm-panel-windows-amd64.exe) | `66db496cb97e5f4bef4e21ba347bcfc7794372308353ea2b1fc34198adfdcf9b` |
| [Linux 独立 Panel ELF](../dist/steam-public-branches-20261214/gsm-panel-linux-amd64) | `8063b2d5a79e47169d93913e49b25bcaeddb23aa0e8f4ccc76484e103adf053e` |

**已构建交付，未实测。** 双平台签名构建成功，下载后重核全部文件 SHA-256，并用发行公钥独立验证 23 份归档的签名和目标组件版本。Go 全量、OpenAPI 绑定再生成、`go vet`、Linux 分支专项 `-race` 三轮、448 项前端逻辑测试、类型检查及正式 Host/Remote 构建均通过；Steam 节点相关 Rust 测试和 Linux Docker helper 专项通过。未实际安装、连接节点或使用真实 SteamCMD、Docker 与浏览器实测；本次未发布 GitHub Release。

## 标准部署模式：只允许离线覆盖更新

1. 将本平台的**已签名离线套件**与**同批安装入口**放在同一目录，不必解压。Windows 在该目录运行 `.\gsm-setup.exe --disable-plugin-mode`；Linux 运行 `bash ./gsm-setup.sh --disable-plugin-mode`。
2. 首装时仍按正常流程选择 Agent、Panel 或两者，并勾选需要的兼容插件。旧版可以在本次离线覆盖时切换；已经运行支持本模式的版本，也可以用同一个参数打开安装入口，在「更新运行环境」选择 Agent、Panel 或两者。按提示确认和授予宿主权限。只切换模式时，Agent 和已运行插件不重启；所选面板若在运行会短暂重启，原已停止则保持停止。标准模式只对明确选择的组件生效，独立于未签名插件锁。
3. 后续更新把新签名压缩包与它自己的安装入口放在同一目录，打开安装入口选择「安装/更新组件」。必须保留本次要更新的 Agent 或 Panel 核心勾选，即使版本号没变；可以明确选择包内所需的新插件。未选择或包内未提供的组件保持原状，已装插件的启用状态和配置按存量规则保留。不再传该参数也不会取消标准模式；程序内无解锁开关。

网页仍可查看原更新回执及已装插件，已装插件可以启用、禁用和按原权限管理配置；插件、前端 Remote 和游戏功能不因此停止。标准部署不接收新的网页升级包、产品更新/升级或独立插件安装、替换和卸载。只有个别 Agent 使用标准模式时，普通面板仍可更新其他合格节点。发生断连先按原编号核对，不重传；如果覆盖中断、提示无法核实部署策略，用同一安装入口检查或恢复。要回退时使用受信且支持本模式的离线制品，不用旧入口手工覆写，不把数据恢复当作解锁。

该模式不自动检测 Docker，不改变 Docker、系统服务或游戏进程的既有部署要求。它限制 GSManager 产品载荷的受支持更新入口，不是宿主机或容器权限隔离机制。

### 本批制品与验证

构建标识 `standard-deployment-20261214`：Agent `0.8.0`、Panel `0.1.8`、数据库 schema `1`、标准部署协议 `1`，沿用既有所有者发行身份。下面两个独立 Panel 与各自套件内的 Panel 完全相同；受管安装只用套件和配套入口，不直接用独立程序覆写。

| 制品 | 平台 / 架构 | SHA-256 |
| --- | --- | --- |
| [签名离线套件 ZIP](<../../GSM-agent/target/delivery/standard-deployment-20261214/windows/gsmanager-windows-x86_64.zip>) | Windows x86_64 | `f73925d8324865576cfbe3bdba7970f5634eb409bf88775db2bdc8e9144b55b5` |
| [配套安装入口 EXE](<../../GSM-agent/target/delivery/standard-deployment-20261214/windows/gsm-setup.exe>) | Windows x86_64 | `9559f54ba09844a705686a8342a225eb787ec3048996f98d8523ee40d30bdf79` |
| [签名离线套件 TAR.GZ](<../../GSM-agent/target/delivery/standard-deployment-20261214/linux/gsmanager-linux-x86_64.tar.gz>) | Linux x86_64 / glibc ≥ 2.28 | `87c55d5e041f376bad8e55498611b367314483460a6022be901d0ed7598ca640` |
| [配套安装入口 SH](<../../GSM-agent/target/delivery/standard-deployment-20261214/linux/gsm-setup.sh>) | Linux x86_64 / glibc ≥ 2.28 | `d4b362697b19f82d458020b5d3cac2510236601cd1b868e3189867e195a8c100` |
| [独立 Panel EXE](<../dist/standard-deployment-20261214/gsm-panel-windows-amd64.exe>) | Windows x86_64 | `e274c34abd27fa208b141bff2085152853de173c38a19ebfdab264a3e12ebdaa` |
| [独立 Panel ELF](<../dist/standard-deployment-20261214/gsm-panel-linux-amd64>) | Linux x86_64 | `fdb240896c04a3091b2e7aaf0930d4e581f8f6b680736f6b774f03444f7eceb8` |

- **构建核对：** 双平台归档通过所有者签名、清单和载荷摘要核对。安装入口帮助、Agent 与 Panel 静态协议元数据核对通过；Linux 另核对脚本语法、ELF 的 glibc 符号版本上限和特权文件执行器的静态链接。本机离线签署 Linux 制品，未把私钥发送至 Linux 构建机。
- **自动化：** Windows Rust 126 项通过、3 项既有用例忽略；Linux Rust 定向覆盖文件锁交错、可信签名及核心必选、启用状态和授权保留。Go 全量测试、`go vet`、Linux 受影响路径的 `-race`、443 项前端逻辑测试、类型检查及双平台前端构建通过。覆盖标准/普通/未知模式、单/多节点、旧批次只按原请求对账以及切换期间不放行新写入。
- **已构建交付，未做部署实测。** 未在现有节点安装、更新或启停服务。Windows UAC/HKLM、Linux systemd 与文件授权保留、实际中断恢复、真实网页和 Docker 部署未验收。

## Agent 插件签名与部署锁定

- **正常安装。** 超级管理打开「设置 → 升级/安装插件」，选择目标平台的发行归档。单节点仍绑定已核实的唯一目标；多节点须逐个选择，不能把一个节点的安装资格用于另一个节点。面板预检显示节点组件的发行来源；最终由目标 Agent 用同一发布者公钥重新校验签名、清单和实际载荷。未签名、其他作者的签名、损坏的签名或被改动的载荷默认不安装。节点详情的本地候选仍可查看，网页安装统一从升级页发起。已有插件不会仅因加入验签就自动停用或重签。
- **仅在确有需要时允许无签名。** 用超级管理浏览器会话开启面板开关，读完风险说明，等待至少 10 秒再主动确认。在每台需要放行的节点本机，用统一安装入口的「更新运行环境」独立开启该节点例外，同样先等待再主动确认。网页安装普通未签名插件要求两边都已开启；直连及本机安装仅使用节点自己的授权。开启后保持到明确关闭或部署锁定，不逐包追加风险确认，仍须确认组件与实际目标。例外无法分辨「原本没签」和「签名已被移除」；只应用于自己完全信任的字节。坏签名、未知作者和载荷损坏始终拒绝，Agent 本体、面板本体、Linux 特权文件组件不能使用该例外。
- **禁止开启。** 将同平台离线包和安装入口放在同一目录。Windows 运行 `gsm-setup.exe --disable-unsigned-plugins`，Linux 运行 `bash gsm-setup.sh --disable-unsigned-plugins`。新部署在所选组件上配置；现有部署用「更新运行环境」选择 Panel、Agent 或两者。Windows 写入系统保护记录时按统一入口的管理员授权提示操作。锁定立即压过以前开启的开关，不因重启、无参数更新或恢复面板业务数据库而解除，不提供程序内解锁。仅锁一个 Agent 不会禁用其他节点；锁住 Panel 后网页开关灰显，并提示「由于环境安全因素，此部署已禁用未签名插件安装。」仍可安装通过验证的发行包。
- **迁移与回退。** 先核对在途任务、备份面板数据，再用同批可信安装入口更新所选 Panel、Agent 与受管执行器。节点还不报告强制验签能力时，先从节点本机更新，不在面板上尝试旧接口。升版前已受理而结果不明的操作只查原编号；不自动补发。普通插件回退使用通过验签的兼容发行包与受管事务恢复；不降级到不执行签名锁的旧核心、旧面板或旧执行器。独立面板按[独立运行](#独立运行)沿用现有数据与网络配置，不直接覆盖受管安装。
- **作者密钥和备份。** 所有者身份为 Ed25519；公钥指纹是原始 32 字节公钥的 SHA-256。本机交付的 `owner-release.pk8` 是可移植的 PKCS#8 DER 私钥，`trust.hex` 为原始公钥十六进制编码。把两者另备份到加密离线介质或受保护的密码库，空白机器恢复时导入原文件并核对公开指纹；不再生成一把新钥冒充原作者。谁拿到私钥都能发行同一身份的软件；禁止上传聊天、仓库、节点、构建日志或公开制品。私钥丢失且无备份不能恢复；疑似泄露应停止以旧钥发布，从可信渠道给整套平台部署新公钥。
- **正式出包。** `GSM_RELEASE_PUBLIC_KEY_HEX` 是编译时的公开信任根，Panel、Agent、安装器与执行器使用同一个值；独立 Go Panel 构建使用链接参数 `-X github.com/GSManagerXZ/GSM-panel/internal/systemupgrade.ReleasePublicKeyHex=<64 位十六进制公钥>`。`GSM_RELEASE_SIGNING_KEY` 只指向私钥文件，不把密钥明文写入变量或参数。受保护 CI 可挂载 Secret File，运行 `gsm-dev-run --workspace <Agent 源码目录> --with-panel --package-only <输出目录> both --require-signature`，无私钥、密钥不匹配或归档自验失败都不会发布。构建本批前端使用 npm 11.6.1 和原锁文件；不因其他 npm 版本重算依赖。
- **无私钥构建机。** 仅传公开公钥，使用相同出包命令但不传 `--require-signature` 和 `GSM_RELEASE_SIGNING_KEY`，保存构建回执的原压缩包 SHA-256。将待签 ZIP/TAR.GZ 下载到可信的所有者电脑，设置两个变量，执行 `gsm-dev-run --sign-package <原归档> <新归档> <构建回执的原归档 SHA-256>`；工具拒绝覆盖或为已签名的包换签，验证清单和全部载荷，不运行包内程序。正式发布用新归档与同批安装入口，归档保持统一安装器识别的原文件名，不发布待签中间件。

本批为 `plugin-signing-20261214`（Agent `0.8.0`、Panel `0.1.8`、SQLite schema `1`、插件签名协议 `1`）。完整套件从同批统一入口安装；网页更新普通插件时请选择相应组件的独立已签发行包。本批未预先登记 Linux 远程特权文件组合包的摘要；该远程入口仍要求既有宿主目录授权，并用 `GSM_TRUSTED_FILE_BUNDLE_SHA256` 在受管更新器构建中登记**签完之后**的精确组合归档摘要。通用本机 CLI 恢复允许由已提交、摘要可核实的受管版本组成的历史快照，不接受未登记载荷；正式安装器和特权更新器按各自原事务盘据恢复。

发行者公钥指纹（SHA-256）：`572b5c821632d050485c123ba8deb18d109445d033fb90cc7804e7024b645e64`。实际私钥保存在本机 `%LOCALAPPDATA%\GSManager-Owner-Signing\owner-release.pk8`，目录及文件访问控制已核对，仅当前 Windows 用户有访问规则；没有作为附件、源码、构建输入上传到 Linux 或写入制品。下面的公开文件和工具**不含私钥**。Linux 直接运行签名工具前按需要以 `chmod +x` 赋予执行权限。

| 制品 | 平台 / 架构 | SHA-256 |
| --- | --- | --- |
| [签名离线套件 ZIP](<../../GSM-agent/target/delivery/plugin-signing-20261214/windows-release/gsmanager-windows-x86_64.zip>) | Windows x86_64 | `99716af535383a1640247b5bea1207ef148ddf256aff31c67b6f69deb15de8a9` |
| [配套安装入口 EXE](<../../GSM-agent/target/delivery/plugin-signing-20261214/windows-release/gsm-setup.exe>) | Windows x86_64 | `dcd46bfd1c7aef574df6e20d554b716a42a5274e6626331d5210102d7b80fbc1` |
| [签名离线套件 TAR.GZ](<../../GSM-agent/target/delivery/plugin-signing-20261214/linux-release/gsmanager-linux-x86_64.tar.gz>) | Linux x86_64 / glibc ≥ 2.28 | `e6bd4dcb2c2c4ddfccc603b1af93cf157670d94a0ed236fd61fddb50f78aa832` |
| [配套安装入口 SH](<../../GSM-agent/target/delivery/plugin-signing-20261214/linux-release/gsm-setup.sh>) | Linux x86_64 / glibc ≥ 2.28 | `2002253a94161a374e5b09809c4b1f1b9f0aa40e32085e0bd994eaec288d844a` |
| [独立 Panel EXE](<../dist/plugin-signing-20261214-release/gsm-panel-windows-amd64.exe>) | Windows x86_64 | `991f6ceb1d286b1223c9bdb332705f5c3e082212098bec0c61a10acfe774b909` |
| [独立 Panel ELF](<../dist/plugin-signing-20261214-release/gsm-panel-linux-amd64>) | Linux x86_64 | `ebb2595c78f030d3e609f55c53540e79bb916ee025cc7b0a6b1cff3754ed240b` |
| [离线签名工具 EXE](<../../GSM-agent/target/delivery/plugin-signing-20261214/signing-tools/gsm-dev-run-windows-x86_64.exe>) | Windows x86_64 | `3d41204c27d793da1a1530e67bf2d908f67754b0ee0d83789f7dc0135285f51c` |
| [离线签名工具 ELF](<../../GSM-agent/target/delivery/plugin-signing-20261214/signing-tools/gsm-dev-run-linux-x86_64>) | Linux x86_64 / glibc ≥ 2.28 | `04fb672f1a2807ec75d5b4e824c149d1df01dc7799128c187aa6665394e4a116` |
| [公开发行公钥](<../../GSM-agent/target/delivery/plugin-signing-20261214/signing-tools/trust.hex>) | 跨平台 | `c3087519928f144a2f75a973d56d656231beea0819f7411e1da7a971928e3f7f` |

**已构建交付，未做部署实测。** 两个平台的最终归档由 Rust 和 Go 独立核对发行者签名、清单和全部载荷；Windows 核对 x86_64 PE、同批入口帮助和面板元数据，Linux 核对 x86_64 ELF、特权执行器静态链接、脚本语法及内嵌 ELF 与同批编译文件一致。同一个**公开测试密钥**在 Windows/Linux 对同一清单产生了完全相同的签名封套；真实密钥只用于最终出包。

- **Agent 自动化：** Windows Rust 124 项通过、10 项既有隔离或真节点用例忽略；调试客户端 JS 7 项通过，包括旧预览任务仍可按原编号查看、但不能使用缺失签名判定的回执应用归档。Linux Rust 相关测试目标交叉链接通过，未运行这些 Linux Rust 测试二进制。
- **面板自动化：** Go 全量测试、`go vet`、Linux 授权与派发 `-race`、前端逻辑测试、类型检查和 Host/Remote 构建通过。覆盖错误作者、损坏或篡改、未签名授权、跨会话与 10 秒边界、关闭时阻止新派发、旧批次只对账、单/多节点的目标资格。
- **未实测：** 没有安装到现有环境或启停服务，未做真实网页/节点端到端、Windows UAC/HKLM、Linux systemd 首装或存量环境锁定验收。请在隔离节点验证后再部署到在役环境。

## 节点文件传输代理与两段下载限速

- **入口：** 用超级管理账号打开顶栏「设置」。单节点选「插件 → 节点设置」；多节点选「节点管理 → 目标节点详情」。在「文件传输设置」中保存「启用面板代理」和「面板下载限速」；原「节点下载限速」独立保存。两种模式都只修改当前节点。保存结果不明时点「刷新核对」，不自动重复提交。
- **默认值：** 存量和新登记节点均按登记地址判断。私有 IP、回环、链路本地、局域网短主机名及 `.local`、`.lan`、`.home.arpa` 等本地名称默认开启；公网地址及一般域名默认直连。如果内网节点用普通域名登记，请手动开启，不以 DNS 解析结果覆盖设置。显式保存后以所选开关为准。新设的面板下载限速默认 `0`，原节点限速保留不变。
- **开启时：** 用户浏览器上传和下载实例文件均只访问面板；面板与 Agent 使用节点已登记的 HTTP(S) 接入地址流式传输，不需要对公网开放 Agent。面板必须能够访问节点的文件端点，且会占用面板带宽。面板外层如果还有反向代理，大文件仍受其请求大小、缓冲及超时设置影响。Agent 配置为明确的 HTTP 时，面板与 Agent 之间仍是明文，面板外层 HTTPS 不会加密这段链路。

| 普通用户每笔实例文件下载 | 节点下载限速 | 面板下载限速 |
| --- | --- | --- |
| 代理开启 | Agent → 面板 | 面板 → 用户 |
| 代理关闭 | Agent → 用户 | 保留设置，不生效 |

两项限速的单位都是 `KiB/s`，支持 `0` 至 `2147483647` 的整数，`0` 表示不限速，不是整节点带宽配额。两段都配置时，持续下载速度还会受较慢一段和实际网络限制。超级管理下载、上传、文本预览、节点升级归档与 Steam 等离线下载不受这两项限速影响。设置只影响新签发票据。传输中断先在文件窗口或任务中心按原编号核对，不会自动改走直连或重传；节点显示已发送不代表浏览器已保存。面板重启后未使用的代理票据不能继续使用，先核对原状态再决定是否重新申请。

**升级与回退。** 仅更新面板，不改 Agent、文件插件或接入端口。下列为[独立程序](#独立运行)，不是受管安装更新包。核对在途传输、备份数据目录并停止旧独立面板，再用本批同平台程序沿用原数据和网络配置启动，不重新初始化，不直接覆盖受管安装。回退时按同样步骤换回旧独立程序；旧版忽略面板代理和面板限速设置，用户会重新直连节点。Linux 如无执行权限，先为下载的程序增加执行权限。

Panel `0.1.8`、SQLite schema `1`、升级协议 `1`，构建标识 `node-file-transfer-proxy-20261214`。

| 平台 / 架构 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Windows EXE](<../dist/node-file-transfer-proxy-20261214/gsm-panel-windows-amd64.exe>) | `bff40a889127f7a220db891788a778737fcd5f3cdc3cb19dcf8281207a870c03` |
| Linux x86_64 | [Linux ELF](<../dist/node-file-transfer-proxy-20261214/gsm-panel-linux-amd64>) | `11ee321e45b3605734706d96cd517305c729d160eff6724bf330026b7b94f80d` |

**已构建交付，未实测。** Go 全量测试、`go vet`、并发消费及流式代理定向回归、前端 427 项逻辑测试、类型检查及 Host／Remote 正式构建通过。自动化验证分别检查传给 Agent 的节点限速值和面板实际写出节流，以及同会话单次票据、错误 TLS 指纹、上游重定向和断连。Windows `release-info` 自检通过，Linux 为交叉构建。Windows 环境缺少 GCC，未运行 Go `-race` 检测（普通并发回归已执行）。未部署、未连接真实节点，未做公网浏览器、真实大文件或实际带宽验收。

## Minecraft Java：受管 JDK 与 Docker 部署

此节保留早期双环境交付记录。新部署的运行方式和停机行为以[Steam 实例目录与 Minecraft 部署停机](#steam-实例目录与-minecraft-部署停机)为准。

- **先准备节点环境。** Windows/Linux x86_64 节点需要 Agent ≥ `0.8.0`，启用 `network.egress ≥ 0.1.0` 和 `minecraft.deployment 0.1.1`。受管 JDK 路径要求 `java.runtime ≥ 0.1.2`、`process.native ≥ 0.3.8` 及兼容的原生 Runner 就绪，并已在目标节点「环境管理」安装匹配主版本的 JDK。Linux x86_64 的 Docker 路径要求 `process.docker ≥ 0.2.12`，用本机安装入口准备 Engine，再到「环境管理」安装 `docker.io/xiaozhu674/game_container:minecraft-java-latest`。镜像提供 Java 8、11、16、17、21、25；Docker 部署不需要宿主 JDK 或原生 Runner。检查和部署都不会自动安装 JDK 或拉取镜像。
- **在第 3 步选择环境。** 超级管理打开「游戏部署 → Minecraft Java」；单节点直接使用当前绑定目标，多节点先选择节点。选原版、Paper、Fabric 或 Forge 后选择版本与构建。只有能核实该构建所需 Java 主版本时才能提交，缺确切上游元数据的构建不会猜测兼容性。与所需 Java 匹配且只有一个环境时可自动选中；有多个时须明确选择。受管 JDK 在 Windows 默认原生 PTY，Linux 默认普通原生；节点同时支持两种方式时可改选。镜像只对应 Docker。
- **按现有实例方式填写配置。** 使用独立部署目录，保留节点、JVM 内存、服务端选项和 [Minecraft EULA](https://aka.ms/MinecraftEULA)。推荐启动命令根据实际产物生成；选择自定义时只影响实例之后启动，不改变安装器命令，命令中写的 JVM 参数优先。Docker Bridge 默认将服务端 TCP 端口映射到同号宿主端口，可用节点端口池；切到 Host 前必须移除映射。部署目录固定可写挂到 `/data`，额外挂载不能覆盖它。节点和面板核实名字、停止状态及配置后才发布实例，部署不会启动服务器。如果任务提示保留了 `server.properties`，请在启动前核对实际监听端口以及其他配置。
- **失败、升级和回退。** 「待核查」时在部署页或任务中心按原编号查，不另发请求。Linux 历史失败 `c76ba5ec-fdc7-4d62-af79-093d1f5b0f04` 是旧插件解压 Temurin JRE TAR 时拒绝合法归档内相对链接，未发出实例保存；新插件修复旧归档路径，但不重试原任务或清理原目录。升级时先核对在途操作并备份面板数据。节点用同平台增量包和同批入口，在「安装 / 更新组件」选择对应插件；独立 Panel 按[独立运行](#独立运行)替换同平台程序，保留数据目录和网络配置，不直接覆盖受管服务。确认本批任务终结后才考虑回退，旧 Panel 无法核对本批新版在途收据。回退不会撤销既有文件、实例或镜像更新。

### 选版本时的页面崩溃修复

- 从「游戏部署 → Minecraft Java」重开向导。单节点沿用自动绑定的目标，多节点先选择节点。版本详情返回并自动选中唯一 Docker 镜像时，运行参数、端口预览和提交立即使用同一份 Docker 配置，不再把原生配置交给 Docker 表单。默认桥接 TCP 端口和显式空映射的语义不变；同时修复共享部署步骤条给 Fragment 注入 `stepNumber` 的警告。
- 修复仅需更新 Panel，不需要更新 Agent、插件、JDK 或镜像。开发模式刷新原 Vite 页面并重开向导。独立版先核对在途任务、正常停止旧 Panel 并备份数据目录，再按[独立运行](#独立运行)使用同平台新版和原数据目录、原网络配置，不重新初始化。需回退时按同样方式恢复上一批兼容 Panel；独立程序不是受管离线更新包，不直接覆盖系统服务。

构建标识 `minecraft-version-render-20261215`，Panel `0.1.8`、SQLite schema `1`。

| 平台 | 独立 Panel | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Panel EXE](<../dist/minecraft-version-render-20261215/gsm-panel-windows-amd64.exe>) | `cdcfef2dfca960539b538d016a0f98e42f67d4d704b514cf6bda4f15a73bc322` |
| Linux x86_64 | [Panel ELF](<../dist/minecraft-version-render-20261215/gsm-panel-linux-amd64>) | `a02db89d30bbbed83c99b5b5a6e2c60ada009c33830eeb7987c198a55597b408` |

**已构建交付，未实测。** 前端 167 项定向测试、类型检查和 Host/Remote 正式构建通过。夹具在不等待副作用的首帧复现旧错误并核对修复，覆盖版本详情未就绪、无候选、唯一 Docker 镜像与对应的默认端口。后端目录与环境既有契约回归、嵌入资源源码指纹检查通过；核对了两平台构建元数据、SHA-256 和 Windows `release-info`。未启动面板或浏览器、未连接节点部署；任务中心 WebSocket 清理逻辑未改动。

### 本批节点增量包与安装入口

构建标识 `minecraft-runtime-20261213`。Windows 含 `minecraft.deployment 0.1.1`；Linux 同时含 `minecraft.deployment 0.1.1` 与 `process.docker 0.2.12`。原生 Runner、Java 和出站联网插件是所选路径的既有前置，不在本批包中。把目标平台的增量包与入口放在同一目录，不手工解包；Windows 双击入口，Linux 执行 `bash gsm-setup.sh`，选「安装 / 更新组件」。Linux 用镜像部署时选择两个新版插件，不要求补装宿主 Java。回退前先核对原任务，按同一入口恢复以前的插件制品并刷新能力。

| 平台 | 本批制品 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [节点增量包](<../../GSM-agent/target/delivery/minecraft-runtime-20261213/windows/gsm-plugins-windows-x86_64.zip>) | `dd8d8daa32edca179607c7fcab7e3cbb9dd4b78237472b9964fae360d8e75105` |
| Windows x86_64 | [同批安装入口](<../../GSM-agent/target/delivery/minecraft-runtime-20261213/windows/gsm-setup.exe>) | `2f84a20eacc7c60fb5880b6cb19c1eca0d026735bf22fbf7f28d4f394c202768` |
| Linux x86_64 | [节点增量包](<../../GSM-agent/target/delivery/minecraft-runtime-20261213/linux/gsm-plugins-linux-x86_64.tar.gz>) | `593c3b4d395b6297a0d6eb11dda6c65f7764f16fd4d187f4b2073b0490d7e4f2` |
| Linux x86_64 | [同批安装入口](<../../GSM-agent/target/delivery/minecraft-runtime-20261213/linux/gsm-setup.sh>) | `be09f3fe6c608ee9fb5be3e15b065c4eb088b899e2c7406458618db4b670a196` |

### 本批独立 Panel 与验证

构建标识 `minecraft-runtime-20261213`，Panel `0.1.8`、SQLite schema `1`、面板升级协议 `1`。

| 平台 | 独立 Panel | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Panel EXE](<../dist/minecraft-runtime-20261213/gsm-panel-windows-amd64.exe>) | `29da078c0a8c359ca76f77d3edd3fca962d749007832fd263a60235459621d68` |
| Linux x86_64 | [Panel ELF](<../dist/minecraft-runtime-20261213/gsm-panel-linux-amd64>) | `bcb2973a3367b499de937135f72142b48997990001eb43836e60133448b69074` |

**已构建交付，未实测。**

- **节点自动化：** Windows 上 Minecraft 30 项、Docker 共享逻辑 6 项通过。安装器子进程与受管 JDK 维护锁实际交错，取消并确认退出后才重新取得锁；安全链接、越界和不可信回执有局部回归。Linux 两插件编译、定向 Clippy 和测试交叉链接通过，未运行 Linux 测试二进制。核对了包格式、清单、载荷摘要、amd64 架构和配套安装入口；Clippy 仍有既有警告。
- **面板自动化：** Minecraft 后端定向回归连续 5 轮通过，覆盖原任务对账、旧回执、端口事务竞争、镜像身份变化与实例读回。OpenAPI 检查和 `go vet` 通过。Go 全量中既有单次计划任务时序用例 `TestInstanceScheduleDueRunConsumesOnceAndCompletesOneShot` 失败，排除该用例后其余通过。Web 418 项逻辑测试、类型检查及 Host／Remote 正式构建通过。两个独立程序均逐字节核对了 49 个嵌入资源，Windows `release-info` 自检通过。
- **未验收：** 未运行真实浏览器、单节点／多节点端到端、Docker Engine、游戏安装与启动，也未替换在役服务。强制终止 Windows Worker 不等同于任务取消；若在安装器运行时强停，先核对原任务和宿主进程，再维护 JDK，不要默认子进程已经回收。

## Minecraft Java 服务端部署

> 以下是首批 `minecraft.deployment 0.1.0` 的历史说明与交付记录；新版按上节使用。

- **节点准备。** Windows/Linux x86_64 节点使用 Agent ≥ `0.8.0`，安装并启用 `minecraft.deployment 0.1.0`，同时要求 `network.egress ≥ 0.1.0`、`process.native ≥ 0.3.5` 且原生 Runner 能创建实例和接管输入。节点增量包不包含这些既有依赖。把同平台增量包和安装入口放在同一目录；Windows 双击配套程序，Linux 执行 `bash gsm-setup.sh`，从「安装 / 更新组件」明确选中 Minecraft 插件。只升级插件，无需改系统 Java 或部署 Docker。
- **部署入口。** 超级管理打开「游戏部署 → Minecraft Java」。单节点模式直接使用当前绑定节点；多节点先明确选定目标。确认节点检测通过后选择原版、Paper、Fabric 或 Forge 和 Minecraft 版本，可为后三者指定构建或加载器版本。不填构建时由节点选择上游推荐项。使用空的独立目录，不能选现有世界目录；Linux 默认使用节点文件授权根视图，也可明确选择节点可写的宿主绝对路径。选择内存和服务器配置，阅读并主动同意 [Minecraft EULA](https://aka.ms/MinecraftEULA) 后才提交。
- **Java 与实例。** 空的 Java 路径使用该插件配置的 Java 或下载、校验并复用插件私有 Temurin JRE；不是「环境管理」的受管 JDK，也不会自动选系统 Java。手填时使用节点上的 Java 可执行文件绝对路径，节点检查主版本。部署完成后由面板登记普通原生实例，保持停止，需管理员自行启动。如果节点复用了已有 `server.properties`，表单参数未覆盖原文件。版本清单可使用 [MSL 开服器](https://www.mslmc.cn) 提供的服务，节点按实际可用性回退官方来源。
- **异常及回退。** 连接中断或任务待核查时，从本页或任务中心按原操作编号查询；受理、下载完成都不是实例已登记。确认失败后先查原任务及目录，再决定使用新的空目录，不清理存档或重发结果未知的操作。只在所有原操作核清、任务卡与终态一致后回退面板，并先备份数据目录。旧面板不能继续核对 Minecraft 部署。回退节点插件或面板不会恢复、清除或重新部署已写入的文件与实例；不要用卸载插件代替实例或目录管理。

### 节点制品

构建标识 `minecraft-deployment-20261213`，Agent main `6adc7704`（[PR #3](https://github.com/GSManagerXZ/GSM-agent/pull/3)，合并提交 `882d2622`），两平台均含 `minecraft.deployment 0.1.0` 以及同批 `gsm-setup 0.1.0` 安装入口。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [节点增量包](<../../GSM-agent/target/delivery/minecraft-deployment-20261213/windows/gsm-plugins-windows-x86_64.zip>) | `3615006dda152db9055a2ecb78ac9a38dad192dc042a9b3e66377b9f3e7a6aa8` |
| Windows x86_64 | [同批安装入口](<../../GSM-agent/target/delivery/minecraft-deployment-20261213/windows/gsm-setup.exe>) | `e22fb866cc943e8eab40594902e0696535046989581351651e7f6e2fee7293ff` |
| Linux x86_64 | [节点增量包](<../../GSM-agent/target/delivery/minecraft-deployment-20261213/linux/gsm-plugins-linux-x86_64.tar.gz>) | `609a54c8d259f06eec19d6dc6240fb6dc76cca8a82606b3c1a8f311f6d541e80` |
| Linux x86_64 | [同批安装入口](<../../GSM-agent/target/delivery/minecraft-deployment-20261213/linux/gsm-setup.sh>) | `d4beac8c240da1e0e9109e707498082298aa2932d395471c5c4bd0fbf4b229cc` |

**已构建交付，未实测。** Windows 插件 27 项测试及原生参数边界 1 项通过；Linux 交叉检查及双平台发行编译通过。已核对包清单、插件依赖、载荷架构与摘要、Linux Worker 可执行权限和同批入口。没有安装节点、访问真实游戏下载源、运行安装器或启动实例。

### 独立 Panel 制品与验证

构建标识 `minecraft-deployment-20261213`，Panel `0.1.8`、SQLite schema `1`、面板升级协议 `1`。更新独立程序前核对在途操作，停止旧独立 Panel 并备份完整数据目录，按[独立运行](#独立运行)选择同平台新版并保留原 `GSM_PANEL_DATA_DIR` 和网络配置。回退时保留数据和原任务，不要重新初始化；本批独立程序不是受管离线包，不直接覆盖已安装的系统服务。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立 Panel](<../dist/minecraft-deployment-20261213/gsm-panel-windows-amd64.exe>) | `c2149af7308f840bdc4faf1c5a530222e34765842b91ecfb1c77be069669ce82` |
| Linux x86_64 | [独立 Panel](<../dist/minecraft-deployment-20261213/gsm-panel-linux-amd64>) | `2983438388c5255a46f39280358beeb1c623b67b98c620ec12e8830fb740ca63` |

**已构建交付，未实测。** Go 全量、`go vet`、OpenAPI 路由/字段校验通过，Minecraft 定向回归连续五轮通过，覆盖权限、目录视图、原任务键、跨连接目录竞争和实例保存回执丢失。Web 410 项逻辑测试（新增 25 项）、类型检查及 Host/Remote 正式构建通过；已逐字节核对两平台程序内嵌的最终 Web 入口，并确认 Windows `release-info`。Web 构建仍有既有大分块、第三方 `eval` 与 MDX 警告。未启动面板服务、未用真实浏览器操作、未更新任何真实节点；真实单/多节点、下载、实例创建及启动待验收。

## 节点环境：卸载 Java JDK 与 Docker 项目镜像

以下入口要求支持卸载的新版 Panel 和对应节点插件。超级管理在单节点模式打开顶栏「环境管理」，或在多节点模式打开「节点管理 → 所选节点 → 环境管理」，确认页面显示的是目标节点。旧节点只保留已有的安装、核验与更新功能。

- **卸载 Java JDK（Windows/Linux x86_64）。** 在已安装 JDK 中选择要卸载的受管版本，核对名称和环境编号后确认。节点不改系统 Java、不动实例配置或游戏数据。若有实例绑定，先到实例编辑把运行环境改为其他版本或「不指定」，再确认仍使用旧 JDK 的运行代次已停止。仅更新 Worker 并不保证旧 Runner 已切换；核对旧代运行与在途任务后按正常入口重载，直到卸载探测就绪。Linux 对升级前已安装的 JDK，或曾由未受完整隔离的脚本／PTY 使用的 JDK，可能无法证明退出；在解绑、停服后若仍提示无法核实，安排一次节点宿主重启后刷新再试，不会自动重启。重装得到新的受管编号，需要显式重新绑定。
- **卸载 Docker 项目镜像（Linux x86_64）。** 对已存在标签选择「卸载镜像」，核对完整镜像 ID 后确认。节点只移除指定标签，不强制删除，不清理其他标签、容器、卷或游戏数据，也不卸载 Docker Engine。若标签已改指其他镜像，刷新后重新确认；若仍有容器或实例引用，先按正常入口处理引用，不要用强制删除绕过。维护期间不要与外部 Docker CLI 或其他管理程序并发改写同一标签。恢复时用「安装镜像」重新拉取同一标签；仓库的这次标签可能已指向不同镜像。
- **待核查。** 两类卸载均在节点上作为任务执行。受理不是成功；在本页的近期操作和任务中心查原操作，回执未知时刷新、核对原任务与清单，不提交新的请求号。

### 节点增量包与验证

构建标识 `environment-uninstall-20261213`。Windows x86_64：`process.native 0.3.8` 与 `java.runtime 0.1.2`；Linux x86_64：同两项及可单独更新的 `process.docker 0.2.11`。要求 Agent ≥ `0.8.0`；Java 保留已安装并启用的 `network.egress` ≥ `0.1.0`，本批不含 Agent 本体或联网插件。把同平台增量包和入口放在同一目录，Linux 执行 `bash gsm-setup.sh`、Windows 双击配套程序，从「安装 / 更新组件」选择需要的版本。启用 Java 卸载先更新原生插件，待旧 Runner 排空并完成接管后刷新探测，再更新或启用 Java 插件。Docker 镜像卸载只需更新 Linux Docker 插件。失败或回退前先核对在途任务；通过同一入口恢复上一批兼容插件，回退插件不会自动找回已移除的 JDK 或镜像。

| 平台 | 本批文件 | SHA-256 |
| --- | --- | --- |
| Linux x86_64 | [节点增量包](<../../GSM-agent/target/delivery/environment-uninstall-20261213/linux/gsm-plugins-linux-x86_64.tar.gz>) | `f9e27e3460ebeecb96f8ff6f31bb14b21759b7e96eadf5722b55b3e1bab69d45` |
| Linux x86_64 | [同批安装入口](<../../GSM-agent/target/delivery/environment-uninstall-20261213/linux/gsm-setup.sh>) | `db2190129cc82356f6c6a179407043e2b976be588e78273dbea75d82f7a716c9` |
| Windows x86_64 | [节点增量包](<../../GSM-agent/target/delivery/environment-uninstall-20261213/windows/gsm-plugins-windows-x86_64.zip>) | `aaf861212dc1d31338fd00f19af10ae05675bd1b61a406137a4f8d5f6a90e7b2` |
| Windows x86_64 | [同批安装入口](<../../GSM-agent/target/delivery/environment-uninstall-20261213/windows/gsm-setup.exe>) | `3dc33fba09508bf8cc67e5d5cc0dd3401fabe60d4f9e750b85efd669b853f405` |

**已构建交付，未实测。** 双平台 v2 包、插件元信息、PE／ELF 架构、载荷摘要和配套入口已核验。Windows 三个相关组件串行复跑 82 项通过、6 项既有忽略；首次并行的既有 Ctrl+C 时序用例偶发失败，串行通过。Linux 以 glibc 2.28 目标交叉编译并链接测试二进制，未运行 Linux 测试二进制。未安装真实节点、未重启宿主、未执行真实卸载。

### 本批独立 Panel 制品与验证

独立 Panel `0.1.8`、schema `1`、面板升级协议 `1`，构建标识 `environment-uninstall-20261213`。先备份原数据目录、核对在途操作，停止旧独立 Panel 后沿用原配置和数据目录启动同平台新版；回退时恢复旧程序，已有卸载结果不会回滚。详见[独立运行](#独立运行)，此独立程序不直接覆盖受管服务。

| 平台 | 独立 Panel | SHA-256 |
| --- | --- | --- |
| Linux x86_64 | [Linux Panel](<../dist/environment-uninstall-20261213/gsm-panel-linux-amd64>) | `f3145efdba4631af68099846eb4e7589b69023642cb5b9324525944e1161e6b5` |
| Windows x86_64 | [Windows Panel](<../dist/environment-uninstall-20261213/gsm-panel-windows-amd64.exe>) | `7f9f2b13dc0a067c82e164f5eb8a264f096c48ede9596833e497842918bb0013` |

**已构建交付，未实测。** Go 卸载回归、跨连接目标互斥及 REST 权限连续 10 轮通过，`go vet`、OpenAPI 生成一致和最终内嵌资源校验通过。Go 全量中 `TestInstanceScheduleDueRunConsumesOnceAndCompletesOneShot` 复现既有的计划任务时序失败；未改计划任务，排除该用例后其余测试通过。Web 385 项逻辑测试通过（环境管理 42 项）、类型检查及 Host／Remote 正式构建通过。双平台制品核对了最终前端字节和两个卸载入口。仅做 Windows `release-info` 自检，未启动面板实例、未打开真实浏览器，也未在实际单节点／多节点执行卸载。前端构建仍有既有大分块、第三方 `eval` 与 MDX 警告。

## 节点环境维护：Linux JDK 修复与 Docker 镜像更新

- **JDK 安装失败。** 原操作 `de827092-ba85-44d2-a407-14ae5e31986a` 已确认失败，不重放。当前星辰 JDK 25 GA Linux 公开归档（SHA-256 `59cdcaf255add4721de38eb411d4ecfe779356b61fb671aee63c7dec78054c2b`，与官方同版摘要一致）包含没有目录条目的纯符号链接目录；旧插件不能解包这一布局，产生与原任务相同的文件不存在错误。原任务未保留归档摘要或失败阶段，不能证明当时唯一根因。升级 Java 插件后，可按已失败任务重新发起新操作；有新失败时，核对页面显示的资产解析、下载、解包、验证或发布阶段，不把待核查当作失败重试。
- **更新镜像。** 超级管理在单节点「环境管理」或多节点「节点管理 → 所选节点 → 环境管理」，确认目标节点和项目镜像，点击「更新镜像」并确认。仅在 Linux x86_64、Docker Engine 就绪、标签已存在且节点支持显式更新时提供入口。Engine 通过已配置的镜像源重新拉取同一标签；核验镜像 ID 是否变化。**不会停止、启动或重建现有容器，不清理旧镜像。** 如果标签缺失，先选「安装镜像」；旧节点仍可安装和核验，不用旧安装代替更新。断连或结果未知时通过原操作和镜像清单核对，不提交新请求。
- **获取星辰加速 Key。** 从「设置 → 星辰加速源」打开[获取星辰加速 Key](https://afdian.com/item/cb614b5abd6811f189d95254001e7c00?utm_source=copylink&utm_medium=link)。外链不会带上面板保存的 Key；获取后仍由管理员回到该设置手动填写。
- **上一批不含卸载能力。** Java JDK 和 Docker 镜像的卸载另见[新版卸载入口](#节点环境卸载-java-jdk-与-docker-项目镜像)。现有安装器的「撤销 Docker 授权」只撤销 Agent 权限，**不是**卸载 Docker Engine。

### 本批 Panel 制品与验证

构建标识 `env-maintenance-20261213`，独立 Panel `0.1.8`、SQLite schema `1`、升级协议 `1`，Windows/Linux x86_64 使用同一份正式 Web 产物。先核对在途操作、停旧独立 Panel 并备份原数据目录，再按[独立运行](#独立运行)用同平台程序和原数据目录启动。回退时先核对所有在途更新，再停独立 Panel、换回保留的旧二进制；不要直接覆盖受管服务，也不要重发旧请求。回退节点插件需通过同一离线安装入口恢复上一批兼容包，先核对原任务、本地镜像与 JDK 清单；组件回退不会还原已经更新的镜像标签。

| 平台 | 独立 Panel | SHA-256 |
| --- | --- | --- |
| Linux x86_64 | [Linux Panel](<../dist/env-maintenance-20261213/gsm-panel-linux-amd64>) | `ad2426758cf00d593d0c3c77925ba4d074addfb13e5a1f80a20aa7f10fb50f64` |
| Windows x86_64 | [Windows Panel](<../dist/env-maintenance-20261213/gsm-panel-windows-amd64.exe>) | `a41c64d75dce4c692579a4272621b973127718d2a9cc35c310b6e15166edeb26` |

**已构建交付，未实测。** Go 全量与静态检查通过，镜像安装/更新的跨连接交错、阶段错误脱敏和 REST 权限回归重复通过 10 次；Web 378 项逻辑测试（含环境管理 35 项）、类型检查、Host/Remote 构建与产物检查通过。核对 OpenAPI 生成一致及双平台内嵌网页入口和星辰链接；仅运行 Windows 的 `release-info` 自检，Linux 为交叉构建。未部署制品、未在真实浏览器/节点测试单节点与多节点、未重试原 JDK 安装、未拉取真实 Docker 镜像。前端仍有既有大分块、第三方 `eval` 和 MDX 警告。

### 本批节点增量包与安装入口

要求已有 Agent ≥ `0.8.0`；Java 还需已安装并启用 `network.egress` ≥ `0.1.0`，不含在本批。Linux 交付 `java.runtime 0.1.1` 和 `process.docker 0.2.10`，Windows 仅交付 `java.runtime 0.1.1`。下表同平台两件放在同一目录，Linux 执行 `bash gsm-setup.sh`，Windows 双击入口；选择「安装 / 更新组件」，明确勾选所需组件（Java 不预选）。不升级 Agent 内核或 Runner，不需要重新登记节点。在环境页重新探测，确认版本和能力后再发新任务；不要重复派发待核查操作。

| 平台 | 本批文件 | SHA-256 |
| --- | --- | --- |
| Linux x86_64 | [节点增量包](<../../GSM-agent/target/delivery/env-maintenance-20261213/linux/gsm-plugins-linux-x86_64.tar.gz>) | `ab30df494eb85182954a7bb71951f643ea146ab2969ba9d28b35a866914c17a8` |
| Linux x86_64 | [同批安装入口](<../../GSM-agent/target/delivery/env-maintenance-20261213/linux/gsm-setup.sh>) | `be09f3fe6c608ee9fb5be3e15b065c4eb088b899e2c7406458618db4b670a196` |
| Windows x86_64 | [节点增量包](<../../GSM-agent/target/delivery/env-maintenance-20261213/windows/gsm-plugins-windows-x86_64.zip>) | `6e9141ea6cc5d8c8c677aec20dd88bd8080bf01cadb299f5bf3b21f79253dcc3` |
| Windows x86_64 | [同批安装入口](<../../GSM-agent/target/delivery/env-maintenance-20261213/windows/gsm-setup.exe>) | `2b1339a3940a72e860d7e2c3d3341fbc977fff9ac6031090dfb7b4bad0993a0c` |

**已构建交付，未实测。** 核验了 v2 包清单、载荷架构与摘要、安装入口。Windows 节点侧定向自动化 Java 9 项、Docker 5 项通过（包括跨进程同标签竞争、归档链接越界拒绝、旧拉取模式及更新回执异常）；Linux 通过测试目标交叉检查和发行构建。修正后的解包路径使用当前实际 JDK 25 归档核对了 205 个符号链接、GZip CRC 和必要文件；Windows 测试中以复制代替最后的符号链接创建，不等同于真实 Linux 安装。没有更新在役服务、执行 Java 工具或实际拉取镜像。

## 节点环境管理：Panel（上一批发行记录）

- **入口。** 超级管理在单节点模式从顶部「环境管理」打开唯一登记目标；多节点从「节点管理 → 所选节点 → 环境管理」进入。先确认页面显示的是要操作的节点。普通用户不能进入或修改实例运行环境，仍可按原授权启动自己的实例。
- **安装 Java JDK。** 选择星辰全球下载源、Eclipse Temurin 或 Azul Zulu，再选择版本及其支持的发布通道，点击查询资产，确认匹配后提交安装。预设不代表发行包可用。下载、校验和解包在节点执行；节点确认后的 JDK 才显示为已就绪。任务可在本页「近期操作」与「任务中心」核对。收到待核查或连接中断提示时，用原节点刷新操作和安装清单，不要用新请求重发。已明确失败后可按提示处理并重新提交。
- **星辰加速源。** 在「设置 → 星辰加速源」保存、替换或清除面板级 Key。不会回显，保存不在线验证。Key 只在已核验身份的 TLS 节点连接上交给本次星辰任务；节点用明文、没有可用 Key 或加速不可用时，使用同源公开通道，结果会显示实际通道。公开通道也失败不会切换发行源。通过 HTTP 使用面板时，浏览器提交给面板仍是明文；建议通过 HTTPS 或本机回环配置。
- **原生实例绑定。** 创建或编辑「普通进程」或「通用控制台（PTY）」时，从该节点的就绪 JDK 选择「运行环境」。选择后可直接填写 `java -jar server.jar`；在下次启动时，Runner 设置该进程的 `JAVA_HOME`，并把 JDK 的 `bin` 放在原 `PATH` 前，不改系统默认 Java。编辑未改选时保留原绑定，显式选择「不指定」可清除。若新版 Runner 尚未接管或绑定已失效，先检查节点状态；预检失败的「保存并重启」不会停掉原运行。Docker 实例只使用镜像里的 Java，不绑定宿主 JDK。
- **Linux Docker。** 安装 Docker 或添加镜像加速器仍在节点本机通过统一安装入口「更新运行环境 → Docker 运行环境」进行，可能影响运行中的容器，见下文 Agent 交接。回到面板刷新，Engine 与插件就绪后可安装 **Steam Games** 或 **Minecraft Java**（仅 `linux/amd64`）。镜像已存在同名标签但未核验平台时，点击核验；不会替换已有标签、自动更新 `latest`、下载游戏、启动或重建容器。成功后重新打开或刷新实例配置即可读到节点本地镜像。仓库标签是否已发布由 Engine 实际拉取结果确认。

**更新与回退。** 按下文的 [Agent 交接](#节点环境管理agent-交接2026-12-13)准备节点组件。Panel 按[独立运行](#独立运行)更新：先核对在途操作并停止旧面板，备份完整数据目录并保留旧程序，再启动对应平台的新程序，保持原 `GSM_PANEL_DATA_DIR` 和网络设置；已有数据不要重新初始化。备份含星辰凭据时须继续限制访问。以下程序不是受管离线包，不用于直接覆盖已安装的服务。回退旧 Panel 或旧 Runner 前，先在新版清除相关绑定、核对在途任务和运行代次；停止独立面板后换回旧程序，Runner 回退按下文 Agent 步骤。不要为回退重放未知任务，也不会自动卸载 JDK、Docker 或镜像。

### Panel 制品与验证

**已构建交付，未实测。** 独立 Panel `0.1.8`，数据库 schema `1`、升级协议 `1`；构建标识 `node-environment-panel-20261213`。Windows 和 Linux x86_64 均以 Go 1.27.4 从同一份正式 Web 产物构建。

| 平台 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [下载 Windows Panel](../dist/node-environment-panel-20261213/gsm-panel-windows-amd64.exe) | `57f60b5ed2f076b255288b05ef8701a68c47faee6c30b4ae5b291eba92da4fdd` |
| Linux x86_64 | [下载 Linux Panel](../dist/node-environment-panel-20261213/gsm-panel-linux-amd64) | `fca806c63372b28253118ff085a7d262c067786e43f8eb880b8dc11627ce0749` |

- **自动化。** Go 环境管理定向测试、串行全量测试及 `go vet ./...` 通过，环境任务的并发提交和跨连接回执竞争各重复 10 轮通过。Web 371 项逻辑测试（其中环境管理 28 项）、类型检查、Host/Remote 正式构建和 Remote 产物检查通过。Windows 仅执行 `release-info` 核对版本和内嵌资源；Linux 仅核对 `linux/amd64` 构建元数据，未执行程序。
- **已知提示。** 原有计划任务单测偶发先读到已完成的执行记录、后读到计划终态，未改动的基线也可复现；本轮串行全量通过。Web 构建仍有大体积分块、第三方 `lottie-web` 的 `eval` 和 MDX 模块指令警告，未改变依赖。
- **待实测。** 未安装制品、启动面板服务、连接实际节点或使用浏览器。单／多节点真实入口、星辰凭据和 JDK 实际下载、普通进程／PTY 使用所选 JDK 启动，以及 Linux Docker 本机安装／换源、镜像标签发布与拉取，留待负责人隔离验收。

## 节点环境管理：Agent 交接（2026-12-13）

本批 `node-environment-20261213` 只涉及 Agent 侧。下面的动作是节点 gRPC 契约；网页入口见[节点环境管理：Panel](#节点环境管理panel)。两平台 x86_64 均提供 `gsm-agent 0.8.0`、`process.native 0.3.7`（含独立 Runner）、`java.runtime 0.1.0`、`network.egress 0.1.0`；Linux 另含 `process.docker 0.2.9`。这是本轮组件集，不含其余插件、Panel、JDK 安装包、Docker 软件包或游戏镜像。内核、公共 SDK、Protobuf 和任务库不变。

### 安装、升级与回退

- Windows 双击同目录 `gsm-setup.exe`，Linux 执行 `bash gsm-setup.sh`，无需解压。新节点选择 Agent；存量节点在「安装 / 更新组件」按需更新，不重装、不重登节点。使用 Agent ≥0.8.0，**明确选中并启用 `network.egress` 和 `java.runtime`**（两者不预选，Java 依赖联网插件 ≥0.1.0），再更新原生进程插件；Linux 按需选 Docker 插件。以实际能力表和运行探测为准。先收尾在途任务，保留原配置、节点状态目录和实例数据备份。
- 原生 Runner 随 `process.native` 发布，已有运行不会因换 Worker 被终止。旧 Runner 忙时先接回，`instance.controlCapabilities {}` 返回 `javaHome:false`，不能保存绑定或执行 JDK 预检；待实例与在途操作排空后重载原生插件，确认 `javaHome:true`。回退先在新版显式清除绑定并核对实例定义，再排空运行、退役新版 Runner，恢复兼容旧包；不能让不识别字段的旧 Runner 直接读有绑定的定义。先停用 Java 插件再停用其联网依赖，保留节点 `java-v1` 及任务状态，不用切换系统 Java 代替回退。
- Linux 首装明确选择启用 Docker 运行环境并确认组权限后可选联网操作，默认仍为离线。已装节点在「更新运行环境 → Docker 运行环境」选择「安装 Docker」或「添加镜像加速器」，分别填可信的 CE 源（如 `download.docker.com`）与 HTTPS 加速器域名，或只填加速器；回车取消。**会以本机管理员身份联网，可能重启 Docker、中断容器**。先安排停机，不要并发修改配置。只有标准 systemd、可核实包信息的 Debian/Ubuntu 或支持的 RPM 系统可执行；已有 Docker 仅对标准运行中 Docker CE + CLI 使用 `--only-registry`，不升级。自定义服务、改写了配置路径、无法无损传递的加速器或冲突容器包会停止操作，不接管。
- 本机入口通过 curl 或 wget 下载 [LinuxMirrors 固定源码](https://github.com/SuperManito/LinuxMirrors/blob/e98843111b6ceddc36a809b4a5d7737f7d59c6c2/DockerInstallation.sh)（2026-12-07，SHA-256 `21a38215a3fbc0a2236bac837ddbe96a8cb3059310761c0ec8fe961b02425881`），核验后仅对临时副本关闭卸包、自动清理、删除原源和旧密钥、防火墙及直接重启步骤；使用参数数组和关闭的标准输入，镜像设置先输出到暂存目录。入口合并去重、保留其他 daemon 设置，验证候选后再切换，核对运行中 Engine 的实际源。记录和原配置备份在 `/etc/gsm-agent-setup/`（`docker-maintenance.log`、`daemon-backup-*`）；失败仅在现场仍为本次提交时还原镜像配置，不覆盖后续编辑。系统包和 CE 软件源变更不随 Agent 事务回滚，失败先核实本机状态。使用同一菜单单独授权或撤销 Agent 的 `docker` 附加组；授权通常相当于宿主管理权限，生效可能短暂重启 Agent，不把 Agent 改为 root。未启用插件再从「管理插件」启用并重新探测。撤销不卸载 Docker、不删除容器或数据。

### 节点动作与断连处理

单节点选已核实的唯一目标，多节点选指定登记，均按目标的 `node_id`、`boot_id` 和 `ListCapabilities` 调 `gsm.agent.v1.PluginService/Invoke`。所有安装任务只提交一次；异步受理不表示已安装。用 `TaskService/GetTask` 查原 `task_id` 或 `(plugin_id,action,request_id)`；同键不同输入冲突，断线、重载或结果未知先查原任务和实际清单，**不要自动补发**。可取消排队任务，不承诺运行中撤销。进度为非持久快照，未给总量时不算百分比。

| 插件及动作 | 参数、回执与使用边界 |
| --- | --- |
| `java.runtime` · `java.catalog`（同步） | `{}` 返回 `os,arch,presets,providers`；预设不是可用性承诺。传 `{"provider":"adoptium","major":21,"channel":"ga"}` 查单项 `available,archive`。`adoptium`、`azul` 按实际平台资产解析 GA/EA 和自定义正整数主版本；`sponsor` 只提供维护的 GA 目录，Windows 8 的 i586 不在其中。星辰目录匹配不保证外站在线。 |
| `java.install`（持久异步） | `{"target":{"provider":"sponsor","major":21,"channel":"ga"},"keyMode":"public"}`。不接收 URL 或密钥。阶段含 `resolving`、可选 `awaitingKey`、下载、`extracting`、`verifying`。Temurin、Zulu 核对上游 SHA-256；星辰固定 HTTPS 资源没有预置摘要，记录实收摘要，不能当作上游签名。临时解包、核验 java/javac、版本和 x86_64 成功后才发布。成功返回 `installation` 与 `downloadChannel`（`public`、`accelerated`、`existing`）；公开降级原因见 `fallbackReason`。例如「JDK 长度或摘要与上游不符」时未安装，核对来源后显式重试。 |
| `java.challenge`、`java.respond`（同步） | 仅当持有 Key 且 **Panel 已验明目标 TLS 身份**，星辰任务才用 `keyMode:"challenge"`。用 `{"taskId":"…"}` 查询 `challenge`（可为 null）；核对 `bootId`、节点与原任务后在 30 秒内仅一次发送 `{taskId,bootId,challengeId,value}`，`value` 为只写 Key。`accepted:true` 不代表会话成功。Worker 内存挑战过期、换代或被消费后不可重用。**调用方负责 TLS 判断**，明文只传 `keyMode:"plaintext"`，无 Key 用 `public`，都不发送秘密。拒绝、失联超时或加速下载不可用时仅回同源公开通道；`noKey / plaintext / challengeExpired / sessionUnavailable / acceleratorUnavailable` 分别表示无 Key、明文、挑战过期、未获会话和加速下载失败。Cookie 只随星辰 HTTPS 原请求发送，跨源重定向去除；禁止把应答放入任务参数、日志、审计或浏览器。 |
| `java.list`（同步） | `{}` → `installations[]`，含节点本地 UUID `environmentId`、完整 `version`、`major,provider,channel,os,arch,archiveSha256,state`。仅 `ready` 可选；损坏项 `unavailable` 保留编号和原因。每个 UUID 独立目录，`java-v1/<UUID>/gsm-jdk.json` schema 1 由 Java 插件写、Runner 直接读并校验启动文件和 release 指纹；没有跨插件 RPC 依赖。临时目录不列出。 |
| `process.native` · `instance.save/get` | 普通与 PTY 共用 `config.environmentId`。创建省略不绑定，编辑省略保留，显式 JSON `null` 清除；仅保存不影响原代次。保存后在停止前调 `instance.environmentCheck {instanceId}`，核对 `ready,revision,environmentId` 与保存回执，失败保留原运行。`instance.restart` 也在停旧代前核验；启动与监督器拉起均重新解析。只给游戏进程传 `JAVA_HOME` 和前置 `bin` 的 `PATH`；裸 `java` 用选中程序，显式解释器脚本继承环境，显式绝对程序不替换，脚本可自行重设。失效不回退系统 Java。Docker 不注入。 |
| Linux `process.docker` · `engine.probe`、`image.list` | 同步 `{}`。探测 `ready,status`，成功给出 `engineId,version,architecture,linuxAmd64,registryMirrors`；失败 `permissionDenied / notRunning / notDetected / timeout / unavailable` 加 `reason`。`notDetected` 是未发现标准安装证据，不证明不存在自定义安装。若 Worker 本身未就绪，先核对原绑定和插件状态。`image.list` 仍返回 `images[{id,tags}]`，不拉取。 |
| `image.pull`（持久异步） | `{"reference":"docker.io/xiaozhu674/game_container:steam-games-latest"}` 或 `docker.io/xiaozhu674/game_container:minecraft-java-latest`；网页目录由 Panel 限定，节点接受结构化的带标签仓库引用。已匹配则不更新。拉取经本机 Engine 和其镜像源，按层报告下载字节，终态核对准确标签、`linux/amd64`、完整 `id`、`digests` 和 `alreadyInstalled`。缺标签时提示核对发布或代理，不猜测原因。断流查镜像事实；不会自动创建或重建容器。 |


### Agent 交付文件与验证

**Linux x86_64 纯插件增量包 `node-environment-plugins-20261213`**：已有 Agent ≥0.8.0 的节点可用，不含 Agent 主程序和 Panel，不能单独首装。将下列两个文件放在同一目录，执行 `bash gsm-setup.sh`，选择「安装 / 更新组件」。包含 `process.native 0.3.7`、`process.docker 0.2.9`、`java.runtime 0.1.0` 和 `network.egress 0.1.0`；使用 JDK 功能时明确选择并启用后两项。升级与回退顺序见上文。已重新打包并验证四项载荷与下方 Linux 组件包一致，未安装或实测。

| 文件 | SHA-256 |
| --- | --- |
| [Linux 纯插件包](../../GSM-agent/target/delivery/node-environment-plugins-20261213/linux/gsm-plugins-linux-x86_64.tar.gz) | `92b82dfc0ab8a17f2635e37db5bfda1bdf7c22404058963d91524cd7abea8f5a` |
| [同批安装入口](../../GSM-agent/target/delivery/node-environment-plugins-20261213/linux/gsm-setup.sh) | `e7718276d95ac0fe47011894bd0e9f0c91ef39179b9e21c16e270cd9c7e2d6dd` |

**已构建交付，未实测。** 构建标识 `node-environment-20261213`，每个平台下载两件并放在同一目录。随包说明取自本页打包时的版本，最终制品摘要列在此处。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [离线组件包](../../GSM-agent/target/delivery/node-environment-20261213/windows/gsm-agent-windows-x86_64.zip) | `7d6532ae699825437dabd70fae900e206546362a8e38720e730790512c54b62d` |
| Windows x86_64 | [安装与更新入口](../../GSM-agent/target/delivery/node-environment-20261213/windows/gsm-setup.exe) | `b8e3dc901c984b70679cac8ca5ae4c3509815a8fdeb96e9e830d7d7ff3c368a7` |
| Linux x86_64 | [离线组件包](../../GSM-agent/target/delivery/node-environment-20261213/linux/gsm-agent-linux-x86_64.tar.gz) | `22132cee9679791559d969f6905995935f1ef251980744ffa8204b9ee1ed27d5` |
| Linux x86_64 | [安装与更新入口](../../GSM-agent/target/delivery/node-environment-20261213/linux/gsm-setup.sh) | `e7718276d95ac0fe47011894bd0e9f0c91ef39179b9e21c16e270cd9c7e2d6dd` |

- Windows 上本轮相关 Rust 测试 143 项通过（Java 7、清单 1、原生进程 64、PTY 10、镜像纯逻辑 2、安装工具 39、开发打包工具 20），原生插件另有 6 项按原定义忽略。联网插件跨源移除 Cookie 的 Go 回归通过。覆盖实际交错的同目标安装锁、挑战错代/单次消费与断开、会话响应、ZIP 越界、正常 ZIP/TAR、含空格的双版本目录、裸程序/脚本选择与环境块、旧 Runner 拒绝、缺 JDK 保留原运行、标签/平台与中断回执、锁定脚本保护点、参数和镜像源合并。仅核对公开发行元数据和脚本源文件，未向星辰发送真实凭据。
- Linux 通过受影响组件的测试目标交叉检查，未在 Linux 执行测试程序。基于本批发行工具构建并逐平台重开压缩包，核对清单、插件平台及载荷摘要；交叉打包复用同源码 Windows Agent 导出的公共协议描述符。实际首装和存量更新、真实 JDK 下载和普通/PTY 游戏启动、Docker 软件源与镜像加速器生效、服务权限及拉取、单/多节点和浏览器联调仍待负责人隔离验收。未修改在役节点或面板程序。

### Agent 与 Panel 风险依赖升级（2026-12-12）

**已构建交付，未实测。** 按负责人提供的依赖风险列表升级 Agent 与 Panel 的对应依赖，未改通信协议、数据库 schema 或业务能力。

Agent 的 Rust `zip` 从 4.6.1 升至 9.9.0（Cargo 清单最低要求 9.0.5，锁文件固定本次解析版本），覆盖设备管理文件解压、发布包解析和开发打包器。ZIP 解压现显式校验本地头与中央目录一致，并保留现有重复条目、符号链接及特殊文件拒绝；新增本地头名称与中央目录名称不一致的回归。Panel 后端 `google.golang.org/grpc` 从 1.80.0 升至 1.83.2，`quic-go` 从 0.59.0 升至 0.59.1（`qpack` 保持 0.6.0）。前端 Module Federation Vite 插件从 1.25.3 升至 1.25.4，将其声明文件插件同步到 2.9.7 / `ws` 8.23.1；Monaco 所带 DOMPurify 通过针对 Monaco 的 npm override 升至 3.5.1。当前 `npm audit` 报告 0 项漏洞。需要注意：一条 DOMPurify 公告没有发布明确的修复版本；3.5.1 已超出它列出的 `<=3.4.6` 影响范围，但不代表该公告已明确标记为上游修复。

**更新与回退。** Agent 使用对应平台目录中的离线包与同目录安装入口，按通常的统一安装管理入口选择 Agent/插件更新；不要混用平台包。Windows 双击 `gsm-setup.exe`；Linux 执行 `bash gsm-setup.sh`。更新前核对在途 Agent/插件任务，并按面板更新提示处理运行中的组件。回退使用同一安装入口恢复兼容版本。Panel 制品是独立二进制，不是离线更新包：备份面板数据、核对在途操作、停止旧面板后替换为对应平台程序，再指向原数据目录启动；若使用 `GSM_PANEL_DATA_DIR`，保持原值。回退恢复旧二进制，保留数据和 Agent 组件，不盲目重放在途任务。

**构建、验证与制品。** Agent Windows/Linux x86_64 离线套件均用同一源码及 `zip 9.9.0` 构建。Windows 文件管理/发布包测试通过（文件管理单测 6 项、解码集成 5 项、Worker 集成 2 项、发布包 21 项）；Linux 对相同目标运行 `cargo check --tests` 并完成正式离线套件构建，未运行 Linux 测试二进制。Panel Go `go test ./... -count=1` 与 `go vet ./...` 通过；前端类型检查、Host/Remote 正式构建、Remote 产物检查及七组逻辑测试（共 164 项）通过。`npm audit` 与依赖树核验报告 0 项风险，锁定 `dompurify@3.5.1`、`@module-federation/vite@1.25.4`、`ws@8.23.1`。Panel Windows/Linux x86_64 均以 Go 1.27.4 构建，Windows `release-info` 为 `0.1.8` / schema `1` / upgrade protocol `1`。未安装制品、未运行服务、未连接 Agent 节点或实测浏览器。构建仍显示既有的大体积前端分块、第三方 `lottie-web` `eval` 及 MDX 模块指令警告。

**本地制品状态。** 按负责人要求，本次 Agent / Panel 的 Windows 和 Linux 交付文件及历史本地发布副本已清理。下表保留原文件名和 SHA-256 作为构建记录；后文指向本地交付目录的历史链接不代表文件仍可下载。

| 平台 / 架构 | 原交付文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | Agent 离线包 `gsm-agent-windows-x86_64.zip` | `37cb4892f2bc88bf345a1320d231e0323135af2f5bd19fb47cca90e7895bcc12` |
| Windows x86_64 | Agent 安装入口 `gsm-setup.exe` | `a6e34b3ab3c0da2eb018602c4db10166e190b1c676e5ed418e636236c956c140` |
| Linux x86_64 | Agent 离线包 `gsm-agent-linux-x86_64.tar.gz` | `45320c97f447dcf20d869b66058e0c9547bbd3a5a75f07274f9d4277007e2342` |
| Linux x86_64 | Agent 安装入口 `gsm-setup.sh` | `c978323cab67e9efb93606043f610a8cc17b9f4d006e0dab42bec50a4f76e697` |
| Windows x86_64 | 独立 Panel `gsm-panel-windows-amd64.exe` | `51a50a48ba855bba53b05df091b21243df6281427b1c74d11dfefb1db550202d` |
| Linux x86_64 | 独立 Panel `gsm-panel-linux-amd64` | `1623593ed45ef64ed3da29a23a35e0958c35716e4661f447f10dbbc314549468` |

Panel 二进制保持 `0.1.8` / schema `1`；不是受管离线包。旧版兼容性及具体入口见相邻历史使用记录。

## 当前交付状态

### Linux 实例与部署使用授权根路径

**已构建交付，未实测。** Panel `0.1.8` / SQLite schema `1` / 升级协议 `1`，构建标识 `linux-authorized-directory-20261213`。

- **默认用法：** 在「实例 → 创建实例」、实例「编辑」或「游戏部署 → Steam」选择「授权根内（/）」。如果 Linux 安装器授权的是 `/srv/games`，面板和节点文件管理中的 `/minecraft` 都指向宿主 `/srv/games/minecraft`。新实例默认建议独立子目录；可手填或浏览选取，不要把 `/` 本身作为实例或部署目录。单节点自动绑定已核实的节点，多节点以当前明确选择的节点为准。
- **保留兼容：** 需要使用授权根外目录时，显式选择「宿主绝对路径（高级）」。它不扩大节点文件管理的访问范围；Docker 容器内路径和手填额外挂载来源仍按原语义处理。已有实例不迁移数据、不自动重写运行配置；Windows 和现有 REST 宿主路径请求保持原语义。
- **失败处理：** 若授权根更换，刷新节点能力后重新选目录，或显式切到宿主路径并核对实际目标。旧文件视图输入不会自动指向新根。首次 Steam 部署可填一个已存在的父目录下尚未创建的子目录，节点在原部署任务内创建，不会在浏览或提交核对时提前创建。
- **更新与回退：** 本轮只更新 Panel，复用 Agent 已有目录绑定能力，无需重跑 Linux 安装器或更换授权。对[独立运行](#独立运行)的面板，先核对在途操作并备份面板数据，停止旧面板，再沿用原数据目录与配置启动同平台新程序；回退时恢复原二进制。独立制品不是受管离线更新包，不直接覆盖受管安装。

| 平台 / 架构 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [下载 Windows 面板](<../dist/linux-authorized-directory-20261213/gsm-panel-windows-amd64.exe>) | `e9bb06312a3ae68c92ad9a9ad602d9926caa5577ceaced008246efe00b611a36` |
| Linux x86_64 | [下载 Linux 面板](<../dist/linux-authorized-directory-20261213/gsm-panel-linux-amd64>) | `2baa33997491dec62a43cb1954493da9efa3c68d087df948b688e2dc7e06de2f` |

**验证边界。** Go 面板全量测试、`go vet`、OpenAPI 生成与最终内嵌资源检查通过；前端 343 项逻辑测试、TypeScript 检查和 Host / Remote 构建及 Remote 产物检查通过。回归覆盖授权根切换、两节点隔离、根内新目录、Steam 首装、原生和 Docker 实际宿主配置、旧宿主路径及仅修改游戏预设不重启。双平台使用 Go `1.27.4`、`CGO_ENABLED=0` 构建，Windows 通过 `release-info`，Linux 为交叉构建。未安装、未启停服务，未进行浏览器、真实节点或 Docker / Steam 运行实测。

### 节点级普通用户下载限速

> 以下是节点级限速首次交付的历史说明。新版界面称为「节点下载限速」，与新增「面板下载限速」的区别见[节点文件传输代理与两段下载限速](#节点文件传输代理与两段下载限速)。

**已构建交付，未实测。** Panel `0.1.8` / SQLite schema `1` / 升级协议 `1`，构建标识 `node-file-download-limit-20261213`。本轮仅更新面板，不需要更新 Agent 或文件管理插件。

- **设置入口：** 超级管理在单节点模式打开「设置 → 插件 → 节点设置」；多节点模式打开「设置 → 节点管理 → 目标节点详情」。在「普通用户文件下载限速」填写 `KiB/s`，接受 `0` 至 `2147483647` 的整数，`0` 表示不限速；节点离线或维护时也可保存。回执不明时用「刷新核对」查看原节点当前值，不自动重发。
- **生效范围：** 每个节点独立配置，只限制普通用户在浏览器或 MCP 新发起的实例文件下载，按每笔下载计算。填 `100` 会按票据下发 `102400 B/s` 的上限，不是节点总带宽。超级管理始终不限速，已经签发的票据、上传、文本预览、离线下载与 Steam 下载不受影响。面板无法读取策略或无法核实节点支持既有限速能力时，不签发绕过限速的票据。
- **升级与回退：** 从含全局限速的版本升级时，原值一次性迁入升级时已登记的各节点；以后新登记或重新登记的节点默认不限速。两份制品都是[独立程序](#独立运行)，不是受管安装更新包。先核对在途任务、备份数据目录并停止旧独立面板，再按相同数据目录和配置启动同平台新程序，不要重新初始化或直接覆盖受管安装。若回退，恢复原先的独立程序并保留数据：含全局限速的旧版只读原全局值（不会读到后来单独设置的节点值）。

| 平台 / 架构 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [下载 Windows 面板](<../dist/node-file-download-limit-20261213/gsm-panel-windows-amd64.exe>) | `1cea49beb1d9670dbf7982e93c2b8c100caf133ecfc7f1967be7bd29ef59756c` |
| Linux x86_64 | [下载 Linux 面板](<../dist/node-file-download-limit-20261213/gsm-panel-linux-amd64>) | `2903ad71a529122ea390588c5f10d66ef8925b17c0cf7b8f51a95e5bfdd27e38` |

**验证边界。** Go 全量测试、`go vet`、OpenAPI 重生成一致性通过；并发写入与签票交错各重复通过 20 次。覆盖不同节点独立保存、旧值迁移、浏览器与 MCP 签票换算、管理员与上传不受限。前端 325 项逻辑测试、TypeScript、Host／Remote 正式构建与产物检查通过。双平台用 Go `1.27.4`、`CGO_ENABLED=0` 构建，核对架构和 SHA-256；Windows 通过 `release-info` 及最终嵌入资源测试，Linux 为交叉构建。未安装或启动服务，未连接真实节点，未实测浏览器或下载带宽。

### 普通用户下载限速与节点资源监控（Panel）

**历史交付：以下全局限速入口仅适用于当时制品，当前入口见[节点级普通用户下载限速](#节点级普通用户下载限速)。** 已构建交付，未实测。Panel `0.1.8` / SQLite schema `1` / 升级协议 `1`，构建标识 `node-resources-download-limit-20261213`。

- **下载限速：** 超级管理打开「设置 → 面板设置 → 普通用户文件下载限速」，保存每笔上限（`KiB/s`，`0` 至 `2147483647` 的整数）。新装和未配置旧库均默认 `0`（不限速）。仅普通用户在浏览器或 MCP 新签发的实例文件下载票据适用；不是账号或全站总带宽，已发票据、超级管理下载、上传、文本预览、离线下载和 Steam 下载不变。若保存回执丢失，先用「刷新核对」读取当前值，不自动重发。节点无法确认兼容或面板无法读取策略时，不签发绕过限速的票据；请按提示检查连接或更新文件管理组件。
- **资源监控：** 单节点及单节点临时预览在「概览」查看目标节点；多节点在「设置 → 节点管理 → 所选节点详情」查看。悬停 CPU 卡片显示各逻辑核心的占用率，也可用键盘聚焦或触屏点按。实时查看 CPU、内存、网络收发、磁盘读写、CPU 型号及系统可提供的内存条料号和规格。面板后台每约 5 秒采样，每 UTC 分钟至多保留一个历史点，滚动保留 24 小时；首次启用不会补录过去数据。离线、维护、重置或未采到的区间留空，不按零绘制；普通用户看不到宿主监控。
- **兼容性：** 节点资源监控需启用 `node.monitor 0.1.0` 或兼容版本，要求 Agent ≥ `0.8.0`；安装、平台统计口径和节点制品见[已有 Agent 插件与安装入口](#节点资源监控与下载限速仅-agent-端2026-12-13)。下载限速复用节点已有文件直传，要求就绪的实例传输能力和具备实例契约的 `file.manager 0.2.0` 或兼容构建，不需要安装监控插件。此次复用已交付的节点制品，未重编 Agent 或文件插件。

**更新与回退。** 两份 Panel 文件均为[独立程序](#独立运行)，不是受管安装更新包。核对在途任务，备份数据目录并停止旧的独立面板，再用对应平台的新程序沿用原数据目录及配置启动；已初始化数据不再执行 `init-admin`。不要用独立程序直接覆盖受管安装。回退可按同样步骤恢复旧版独立程序，保留数据；旧版不会执行这项面板限速策略，也不会继续采集历史。如要在现有版本取消限速，保存 `0` 即可。节点插件的回退独立于 Panel。

| 平台 / 架构 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [下载 Windows 面板](<../dist/node-resources-download-limit-20261213/gsm-panel-windows-amd64.exe>) | `303027f4fab0599c217a5ce7964cc8cf3093e6d698baa55351bb383ce95963c1` |
| Linux x86_64 | [下载 Linux 面板](<../dist/node-resources-download-limit-20261213/gsm-panel-linux-amd64>) | `1bb22ea25d53a2f8872bab5e7ad641c78ce53c11e5b02167e67f06c09c4babdb` |

**验证边界。** Go 全量测试、`go vet`、OpenAPI 生成一致性与最终内嵌资源检查通过；设置写入、设置和票据交错、节点解除登记及同 ID 重登的并发回归各重复通过 20 次。前端 324 项逻辑测试、TypeScript 检查、Host／Remote 正式构建及 Remote 产物检查通过。双平台使用 Go `1.27.4`、`CGO_ENABLED=0` 构建并核对架构和摘要；Windows 通过 `release-info`，Linux 为交叉构建。Vite 仍报告既有的大分块、第三方 `lottie-web` 的 `eval` 与 MDX 模块指令警告。未安装、未启动服务、未连接真实节点，也未实测浏览器中的单／多节点入口、逐核交互、真实带宽或连续 24 小时采集。

### 节点资源监控与下载限速：仅 Agent 端（2026-12-13）

**以下为此前交付的独立 `node.monitor 0.1.0` 插件包，需要已有 Agent ≥0.8.0，Windows/Linux x86_64。** 它不包含 Agent 本体、文件插件或 Panel。安装后可通过节点接口查询；限速配置、图表和 24 小时历史由上方本轮 Panel 制品提供。

**安装与回退。** 把对应平台的离线包和入口放在同一目录，不解压。Windows 双击 `gsm-setup.exe`，Linux 执行 `bash gsm-setup.sh`，在「安装 / 更新组件」只选「节点资源监控」，确认节点和版本。新装默认启用，更新保留原启停选择；在「管理插件」核对就绪状态。首次补装要回退时停用或卸载这一项，更新回退用原兼容包。不改系统权限或服务，其他插件不必重装。这里提供的是本地离线包，不是已签名的 Web 升级包。开发环境从开发菜单 `2 → 指定插件` 选 `node.monitor`，明确确认应用；已装未启用可从 `3 → 4` 启用。

**只读查询。** 单节点使用已核实的唯一节点，多节点逐个使用所选节点的管理连接。通过 `ListCapabilities` 确认 `node.monitor` 及同步动作 `node.resources.get`，用 `PluginService.Invoke` 传空对象 `{}`，不传节点 ID。缺能力先核对安装、启用、版本与就绪情况；只读断线可重新查询，不补录。Worker 每约 2 秒更新内存快照，不因查询次数增加而重复采样。

- `state=waiting` 表示尚无样本，`sequence="0"`、`ageMs=null`；`sampled` 表示已完成一次采集尝试，不保证所有指标均有值。`sampleGeneration` 为每次 Worker 启动新建的 UUID；`sequence` 是同代递增的十进制整数字符串，按数值比较。`ageMs` 为查询时距采样开始的单调毫秒数。接入方应关联目标节点、启动标识与插件代次，放弃迟到、重复或过期数据；换代后重新预热。
- `cpu.model` 取处理器品牌串，`cpu.usagePercent` 为整机 0–100%，`cores[]` 含 `id` 和 `usagePercent`。Windows 取 Processor Information 各逻辑核的反向时间计数，Linux 取 `/proc/stat` 各 CPU 前八项，空闲含 iowait、不重复计算 guest；按各核总时间加权。
- `memory.totalBytes`、`availableBytes`、`usedBytes` 为物理总量、可用量和两者之差。Windows 用 GlobalMemoryStatusEx，Linux 用 MemTotal/MemAvailable。`memory.modules[]` 取 SMBIOS Type 17 的 `partNumber`、`capacityBytes`、`type`、`speedMTs` 和 `configuredSpeedMTs`，不返回序列号。固件、虚拟机或 Linux 服务身份可能不提供 DMI；`modules` 或 `partNumber` 为 `null` 时按「未提供型号」显示，不提权。硬件信息在插件重载后刷新。
- `network.receiveBytesPerSecond` / `sendBytesPerSecond`、`disk.readBytesPerSecond` / `writeBytesPerSecond` 均为 B/s。Windows 只计非回环硬件接口与 PhysicalDisk 编号实例，不叠加汇总项；Linux 只计带设备链接的非回环接口和无下层的整盘，按 512 字节扇区换算。没有可识别设备时不拿虚拟层凑数。字节和速率均为十进制整数字符串。首次、计数回退、设备集合变化或相邻采样缺失时，受影响的差分项为 `null`，不是零；后续有效样本自动恢复。`issues[]` 提供采集诊断，部分缺失不代表节点离线。

**下载限速兼容性。** 通用下载自 Agent 0.7.0 / API 1.6 / `file.manager 0.1.0` 支持 `CreateTransferRequest.max_bytes_per_second`（B/s），省略或零不限，上传不能传。每笔票据各自节流，不能替代账号总带宽限制，也不延长票据期限。实例直传需含实例契约的 `file.manager 0.2.0` 构建（自 Agent 仓提交 `9f7d5b3` 起），同版本号不足以证明支持。签发前还要核对就绪的唯一文件传输能力、实例续租与撤销动作、`file.instanceCapabilities` 版本 1、目标身份和授权代次；Linux 需匹配且已授权的执行器。不能确认时不降级为不限速票据。回执不回显限额，结果未知不要自动重发。用户角色与是否下发限速仍由 Panel 决定。

**交付与验证。** 已构建交付，未实测节点部署。Windows 本机构建，Linux 以 GNU x86_64 / glibc 2.28 为交叉编译目标。两包使用相同插件清单和本节说明，发行库逐包验证目标、插件元数据和全部载荷，核对 PE/ELF 架构及配套入口。Windows 监控 10 项通过（含本机进程内连续两轮只读采样、双 Worker IPC 夹具、Linux proc/sysfs 夹具），开发打包工具 20 项及既有下载/票据 4 项通过；格式与双平台插件 Clippy（含测试目标）通过。未安装、未连真实节点、未做 Linux 运行实测、服务账户权限验证、浏览器或端到端限速验收。安装器及 Agent 原有未使用方法、废弃字段警告不影响构建。

| 平台 x86_64 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows | [插件增量包](../../GSM-agent/dist/node-monitor-0.1.0/windows/gsm-agent-windows-x86_64.zip) | `117ef675d0baf6cc7ed69bbfd384c48416145affc44a5d7f5df1394cfda163d9` |
| Windows | [安装入口](../../GSM-agent/dist/node-monitor-0.1.0/windows/gsm-setup.exe) | `cfa44f506cdbf7f2f44d0ef2fd905f8e57237b8301ce319c7cdf51d0fcaf34b4` |
| Linux | [插件增量包](../../GSM-agent/dist/node-monitor-0.1.0/linux/gsm-agent-linux-x86_64.tar.gz) | `bf2360e21006779b4b5a85ca19310916f5de966604b650943466a51b0ca49700` |
| Linux | [安装入口](../../GSM-agent/dist/node-monitor-0.1.0/linux/gsm-setup.sh) | `6dab6f63a8d7ae17c2f30fba5b08267bd1373b44c4bca4243d2d9f80b224da8c` |

### 单节点、多节点与临时预览

- **正式模式。** 首次只登记一个节点时默认单节点；节点离线或维护不算减少节点。登记第二个节点后自动切到多节点，即使再次减到一个也不会自动切回。超级管理可在顶栏「设置 → 插件／节点管理 → 节点模式」手动切换；只有恰好一个已登记节点时能切为单节点。零节点保留登记入口。切换不迁移实例，也不会取消或重发已受理操作。
- **单节点入口。** 「节点管理」改为「插件」，打开唯一节点的插件区；同页切到「节点设置」可管理连接、端口池和目录起点。创建实例从「运行方式」开始；「升级／安装插件」和 Steam「游戏部署」不再要求重复选目标，但仍要核对目标、环境和配置并明确确认。多节点保留原有目标选择，即便当前只剩一台。纯面板升级不需要节点。
- **Docker 网络。** Linux 上新部署的 Steam 游戏实例，单节点（含预览）默认 Host，多节点默认桥接，可在部署确认窗改选。Host 不生成 Docker 端口映射，游戏直接监听宿主机端口，需自行核对端口占用和防火墙；桥接沿用游戏预设的 TCP／UDP 映射。旧插件不支持 Host 时提示并用可用的桥接。多节点下若桥接不可用，则需显式选择支持的方式。Windows 原生、SteamCMD helper、手工创建、已有实例及维护操作不变；本轮不新增 Minecraft 一键部署。

**在浏览器预览单节点。** 用超级管理账号打开面板，按 F12 进入 Console，执行：

```javascript
await window.gsmNodePreview.enter()
```

它默认使用安装器核实的面板宿主机节点，不是当前浏览器所在电脑。旧库或手工登记若无可信本机记录，可从节点名册取得稳定编号，用 `await window.gsmNodePreview.enter('节点ID')` 显式指定本次目标；不需要重装，也不会把它标为本机。离线的目标不会自动换成其它节点；目标解除登记后需退出预览或重新核对登记。

预览只在当前标签页生效，不保存正式模式，**不会自动提交，但在预览里确认的操作会真实执行并按正常权限审计**。用页面上的退出按钮或 `window.gsmNodePreview.exit()` 退出；刷新、关闭、登出或失去超级管理权限也会退出。已受理的任务仍按原编号查看，不因退出预览而停止。

**更新与回退。** 只更新 Panel，不需更新 Agent、插件或镜像。独立运行时，先核对在途任务、备份面板数据目录并停止旧程序，再按[独立运行](#独立运行)用新制品启动，沿用原 `GSM_PANEL_DATA_DIR` 和配置；已有数据不再运行 `init-admin`。回退用相同流程恢复旧二进制，旧版不呈现模式和预览，不会撤销已经保存的实例配置。独立程序不是受管离线包，不要直接覆盖服务安装；受管安装继续从统一安装入口使用相应 Panel 离线包。

**制品：** Panel `0.1.8` / SQLite schema `1` / 升级协议 `1`，本地构建 `panel-node-mode-20261213`。

| 平台 / 架构 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [下载 Windows 面板](<../dist/panel-node-mode-20261213/gsm-panel-windows-amd64.exe>) | `61d2bb9cf3cef3f5f47b51ded6913f96abda214fa9171afc82b800968615727e` |
| Linux x86_64 | [下载 Linux 面板](<../dist/panel-node-mode-20261213/gsm-panel-linux-amd64>) | `00865f0de5502ab9971b158480ce82f823a8b4625f4e2ff1cb41e5f5c609c772` |

**已构建交付，未实测。** Go 全量测试及 `go vet`、前端 310 项逻辑测试及类型检查、Host／Remote 构建和内嵌资源检查通过。节点登记与模式切换的跨连接竞争回归连续通过 25 次。双平台以 Go 1.27.4、`CGO_ENABLED=0` 编译并核对目标架构；Windows 核对 `release-info`，Linux 为交叉构建。Vite 仍报告原有的大分块、第三方 `eval` 和 MDX 模块指令警告。未安装、未启动服务、未做浏览器实测，也未连接真实节点或执行真实部署。

### 普通进程：资源限额、日志与正常停止

- 在「实例详情 → 编辑实例」选择「普通进程」。节点确认支持限额后，可以修改或清空 CPU 毫核、内存、任务数限额；CPU 核心绑定仍是单独选项。仅保存不改变当前进程，下次启动生效。节点最终校验宿主限制是否可用；保存或启动失败时按节点回执检查设置，不使用假限额。
- 在实例详情的终端区域查看普通进程记录的标准输出和标准错误。这里是只读日志，不接收键盘输入，也不会启动 PTY。运行时继续读取本代次，退出后仍可查看节点保留的日志；未开启记录、已被回收的部分和节点读取失败会分别提示。「记录进程日志」开关从下次启动生效，无法补录过去未记录的输出。
- 更新后的原生 Runner 在普通进程正常停止时默认发送 Ctrl+C（Linux：SIGINT；Windows：专属控制台的 Ctrl+C 事件）。Windows 显式配置为 stdin EOF 停止的实例继续使用 EOF。若程序未退出或节点不能安全送达控制事件，先核对原停机结果；正常停止不会自动强杀，可按页面给出的独立强停操作处理。原生 PTY 和 Docker 的停机方式不变。

**更新与回退。** 本次 `process.native 0.3.6` 需要 Agent ≥ `0.8.0`。Windows 双击同目录 `gsm-setup.exe`，Linux 执行 `bash gsm-setup.sh`，选择更新原生进程插件。先核对在途操作，建议安排停机窗口，排空原生运行（含 PTY）；更新不会强停旧 Runner 持有的实例。若更新时它仍持有运行，则保留原停机行为，全部退出后再重载插件才能切换。Panel 为独立二进制，不直接覆盖受管安装；备份并核对在途操作后停止旧独立程序，用新程序指向原数据目录启动。回退先排空新 Runner 的活动代次，再由同一安装入口恢复兼容插件，Panel 恢复对应旧二进制；不删除实例、目录和日志。

**节点制品（`process.native 0.3.6`，同批安装入口 `0.1.0`）。** 同一平台两件文件放在一起，不需要手工解包。节点增量包不内含 Agent 本体，未配置发行签名。包内使用说明是封包前的快照，SHA-256 为 `8e9acd67b1cd4a855d02abcc6decd78a4174e6ab761b370240c2215ee292d9be`。

| 平台 / 架构 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [原生进程插件包](../../GSM-agent/target/delivery/native-process-controls-20261213/windows/gsm-agent-windows-x86_64.zip) | `49d37e79f43531db02a0b8f5c8fc231827baea0ec0ec6e9cef09c99652c422b7` |
| Windows x86_64 | [安装入口](../../GSM-agent/target/delivery/native-process-controls-20261213/windows/gsm-setup.exe) | `879e97056e072b60b538fdbec03d4cfb9635e0110ebbe5daa83672412e2e5407` |
| Linux x86_64 | [原生进程插件包](../../GSM-agent/target/delivery/native-process-controls-20261213/linux/gsm-agent-linux-x86_64.tar.gz) | `c136de627c77fcb543004bc150614ac8f3c0120d8a250c1350d0f6a598a61142` |
| Linux x86_64 | [安装入口](../../GSM-agent/target/delivery/native-process-controls-20261213/linux/gsm-setup.sh) | `3423e800b43488d8f15b1679bc886e580ab983339837e0b45fc461b895fb5e8b` |

**节点验证与边界。** Windows 隔离自动化 62 项通过、6 项忽略（含父用例运行的子进程夹具）；覆盖真实 `CTRL_C_EVENT`、并发通知、外部 Job 成员拒绝、邻接运行不受影响、EOF 及强停。Linux 完成编译及 `cargo check --tests`，未运行测试二进制；SIGINT 发给已核实的首进程，若后代仍然存活，就继续等待进程树。Windows 只广播至该运行的专属控制台，核对成员和 Job 后才发送；系统没有原子「核对后发送」接口，不能排除同权限外部进程恰好在最后核对后主动附加的情况。程序可以忽略 Ctrl+C，送出通知不等于退出成功。双平台核对清单、载荷、目标架构、入口及摘要；未安装到节点或操作真实游戏。

**面板制品（`0.1.8` / SQLite schema `1`，构建 `native-process-controls-20261213`）。**

| 平台 / 架构 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [下载 Windows 面板](../dist/native-process-controls-20261213/gsm-panel-windows-amd64.exe) | `d32c1c9b1d5d8aae1ca5dff3cbc31f38389eae188add0db0bf6ef91c654bc473` |
| Linux x86_64 | [下载 Linux 面板](../dist/native-process-controls-20261213/gsm-panel-linux-amd64) | `c65527456e7c63e6b7e79692b34ef88fe0c3b874314444e1c5389736603b9d2c` |

**已构建交付，未实测。** Panel 的 Go 全量测试和 `go vet`、前端 283 项自动化测试及 TypeScript 检查通过。最终 Host/Remote 构建、产物检查、Go 内嵌资源及 REST 契约复核通过。核对双平台目标架构和摘要，Windows `release-info` 返回 `0.1.8` / schema `1` / 升级协议 `1`。保留 Vite 原有大分块、第三方 `eval` 和 MDX 模块指令警告；未启动服务、走真实浏览器或连接在役节点。

### 实例编辑切换进程类型（2026-12-12）

超级管理从「实例详情 → 编辑实例 → 运行方式」可在「普通进程」和「通用控制台（PTY）」之间切换，目标类型须由当前节点确认支持。Docker 不参与互转。切换本身保留实例编号、工作目录、启动命令、成员分配、到期策略和已有文件，不迁移节点或重新创建实例。

- **仅保存**：当前运行仍使用原方式，终端、资源和停机行为不变；下次启动使用新方式。**保存并重启**：先核实保存成功，再正常停止原运行；原运行未确认退出则不启动新代次。保存结果不明时先核查原操作，不重复提交。
- 改为 PTY 后，普通进程专用的 CPU 绑定、资源限额和受管 stdin 等设置不再生效；后续切回需重新配置。改为普通进程后，已保存的 PTY 停止命令仍可用于停止还在运行的原 PTY，不会发给普通进程。

**更新与回退。** Panel `0.1.8` / SQLite schema `1`，构建标识 `instance-mode-switch-20261212`；只更新面板，无需更新 Agent 或插件。两份制品均为[独立程序](#独立运行)，不是受管安装包。核对在途任务、备份面板数据并停止旧独立程序后，使用对应平台的新程序沿用原数据目录启动。二进制回退使用同样步骤；回退不会撤销节点上已保存的类型，若要恢复原类型，可在新版编辑中切回并重新配置不兼容的字段。

| 平台 / 架构 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [下载 Windows 面板](../dist/instance-mode-switch-20261212/gsm-panel-windows-amd64.exe) | `51bd13590a93560618d1f4b6e3ba1bc5b3275c2af660350f6a1b85900f521e80` |
| Linux x86_64 | [下载 Linux 面板](../dist/instance-mode-switch-20261212/gsm-panel-linux-amd64) | `433780a8b21ae236220f8ea75b7486568ae9069ccbd2c409671911c5c9b6a649` |

**已构建交付，未实测。** Go 全量测试、受影响包静态检查、前端 265 项逻辑测试、TypeScript 检查和正式 Host/Remote 构建均通过。Windows `release-info` 核实 `0.1.8` / schema `1` / 升级协议 `1`；Linux 为交叉构建，两平台均核对目标架构和 SHA-256。未安装、未在真实浏览器、节点或实例执行保存与重启。

### Steam Linux 游戏非 root 启动与宿主写入（2026-12-12）

**唯一标签：** 镜像构建、归档、SteamCMD 和 Linux 游戏运行均使用 `docker.io/xiaozhu674/game_container:steam-games-latest`。除非负责人明确要求改版本，不再为非 root 或其他运行方式创建标签；用镜像 ID 或归档 SHA-256 区分构建。

新部署的 **幻兽帕鲁、幸福工厂、灵魂面甲 Linux、静脉、小小世界：原野求生、符文世界：龙之荒野、夜莺传说、盖瑞模组** 保存实例时才在原游戏命令前加 `/usr/local/bin/gsm-run-game`，表单仍只填游戏命令。其他游戏不加启动器；启动游戏不运行 SteamCMD，Windows 与 SteamCMD 维护链路不变，无需升级 Agent。

**部署。** 更新运行面板的独立程序（先核对在途操作、备份、停止旧程序，沿用原数据目录）。未更新镜像的 Linux x86_64 节点先导入下方归档，再在「游戏部署」重新校验：

```sh
docker load -i steam-games-latest-linux-amd64.tar.gz
```

归档自身携带唯一标签，不需要再打标签。节点若已装同名旧镜像，仍需导入含降权启动器的新版；预检只能确认同名标签，不能辨认旧构建。若启动时提示找不到 `gsm-run-game`，请核对镜像 ID 并重新导入，不要改回 root 绕过。镜像未推送 Docker Hub。已确认的 `192.168.10.66` 节点已导入新版并清理两个无人引用的别名，无需再导入；本次未替换正在使用的 Panel 程序。

**数据与权限。** 宿主实例目录照常读写挂载到 `/data`；游戏进程使用镜像内 `gsm-game` 账号，UID/GID 与挂载内 `/data/server` 的非零属主一致。游戏工作目录及 HOME 分别写入宿主 `server/`、`server/.gsm-game-home/`，容器重建会保留。启动器不创建宿主用户、不递归修改属主或放宽权限。遇到只读挂载、root 属主或目录不可写会报错。排查时用 `stat -c '%u:%g %a %n'` 核对宿主目录和文件的权限，和节点 SteamCMD 运行身份比较；先备份，只处理确认有问题的实例文件。游戏自行指定到其他未挂载路径的存档不在此持久化范围内。

**已有实例与回退。** 不自动更改已有实例或在途操作；清理旧别名前先核对在途任务和已保存的实例配置。已有实例如果曾选用旧别名，停止并备份后在编辑页选择 `steam-games-latest`，保留已设的启动器、`/data` 读写挂载及 `/data/server` 工作目录。若给原先未降权的实例切换，还须核对旧存档权限，并在原游戏命令前加 `/usr/local/bin/gsm-run-game `。回退时使用与单标签镜像兼容的 Panel 构建；若必须切回不含降权启动器的旧镜像，先核对受影响实例的启动命令和存档位置。

**验证。** 单标签归档在 Linux x86_64 Docker 29.9.0 重新载入，镜像 ID 与此前实测的镜像一致。[挂载回归](<../../Game_container/tests/steam-nonroot.sh>) 已验证非 root 主进程和参数、配置/HOME 写回宿主及容器重建后持久、保留 0700 目录权限、拒绝异常挂载；SteamCMD helper `+quit` 通过，未登录或下载。本轮 Go 定向及全量测试、`go vet`、Web 类型检查和 Host/Remote 正式构建均通过；两平台独立 Panel 的 `release-info` 为 `0.1.8` / schema `1` / upgrade protocol `1`，不是离线安装包。未实测七款游戏本体、实际 Panel→Agent 部署、浏览器或 rootless/userns-remap 环境。

| 交付物 | SHA-256 |
| --- | --- |
| [Linux x86_64 游戏镜像归档](<../dist/steam-latest-20261212/steam-games-latest-linux-amd64.tar.gz>) | `80b85eb6ee9b2e7d582416b081d1726f2000c75292062886e5ce49c4fd1282ee` |
| [Windows x86_64 独立 Panel](<../dist/steam-latest-20261212/gsm-panel-windows-amd64.exe>) | `8c7007681c6108d63be0df4ca328df1b0caa9c8d762b56270a4d868989a899f9` |
| [Linux x86_64 独立 Panel](<../dist/steam-latest-20261212/gsm-panel-linux-amd64>) | `b63ef337cc3814aadc43a300298559f088f4af615517ce20fc0c91cd72524c84` |

加载后的镜像 ID：`sha256:81501a902f485a851ae7bd84dfe472ab950be5456c7b007661b92cf69818a722`。

### 更新 Steam 部署清单

超级管理在「游戏部署 → Steam」选择「更新部署清单」，核对说明并确认。单节点和多节点使用同一份面板清单，无需选择或连接节点才能更新。面板只在你确认后读取[官方清单地址](https://web.files.xiaozhuhouses.asia/files/%E5%BC%80%E6%BA%90%E9%A1%B9%E7%9B%AE/GSManager4/steam-deployment-catalog.json)，成功后刷新游戏列表；当前清单有效且内容相同时不会覆盖，下载、校验或写入失败保留原清单。更新会替换本地清单内的自定义默认命令，但不会改动已有实例、下载游戏、启动服务或重新提交在途任务。标准离线部署不联网；使用内置或本地清单。

[统一 Steam 清单](../internal/gamedeployments/steam-deployment-catalog.json)内含 74 款游戏；Windows/Linux 各收录 72/46 款，其中各有 25/28 套默认启动命令。`games[].launchPresets` 的 `program` 和 `args` 用于部署表单；`sourceCommands` 和 `commandSnapshot` 仅用于核对来源，不执行。没有可靠默认命令时仍必须手填；启动命令不用于 SteamCMD。面板初次使用内置清单；若原数据目录仍有旧的 `steam-launch-presets.json`，新版首次启动将其启动命令迁入统一 JSON，保留原件，不再读取旧文件。不要发布含私人配置、密码或令牌的本地版本。

**更新、覆盖与回退。** 在线更新后的有效清单保存至 `GSM_PANEL_DATA_DIR`（或现有面板数据目录）的 `steam-deployment-catalog.json`，上一份有效清单保存在同目录的 `steam-deployment-catalog.json.bak`。手工更新或回退时先停面板、备份现有文件，再将核对过的官方 JSON 或上一份有效备份复制为 `steam-deployment-catalog.json`；不同面板进程请使用独立数据目录。启动后核对游戏清单及启动命令。旧部署草稿应刷新后重新选游戏；已经提交但未取得回执时先查原部署操作。已建实例的启动命令在实例详情编辑。标准离线部署也可按上述步骤手工更新清单，不改安装器或节点。

**MCP。** 先调用 `getSteamDeploymentCatalogStatus` 得到 `sha256`，经用户确认后用 `updateSteamDeploymentCatalog` 的 `body.expectedSha256` 提交。成功回执为当前摘要和条数；断线或冲突先查询当前摘要与 `updateSteamDeploymentCatalog` 审计记录，不自动重发。首次部署传节点清单中的 `catalogSha256`，旧部署及维护仍按原实例与操作核对。

**发布清单。** 静态站目录中已放置同一份 JSON，本批清单 SHA-256 为 `1cdd35dc46402bf8c932dc92df1b1038b6aecc2b803fc2af271af1ff9d9b53f1`。本轮未向静态站推送或部署，公开地址检查返回 HTTP 404；发布后应核对公开文件的 SHA-256，再验证面板在线更新。

**独立面板更新。** 按[独立运行](#独立运行)使用对应平台的独立程序，先核对在途任务、备份数据目录，再停止原独立面板并用新程序指向原数据目录。回退使用上一兼容程序和数据备份，不重新部署游戏。独立程序未注入发行公钥，不直接覆盖受管安装；受管部署仍通过同批签名包与安装入口更新，本轮没有生成该套件。

**已构建交付，未实测。** Panel `0.1.8` / SQLite schema `1`，构建标识 `steam-catalog-20261216`。Windows x86_64 本机构建并核对 `release-info`；Linux x86_64 在本机交叉构建并核对目标架构。Go 全量测试与静态检查、前端类型检查与 480 项逻辑测试、正式 Web Host/Remote 构建通过。验证包含旧预设迁移、内容校验、失败保留、并发更新、单/多节点清单共享、部署草稿校验及 REST/MCP 权限。未运行浏览器、游戏或真实节点，未验证发布后的在线更新。

| 平台 | 独立面板 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立面板 EXE](../dist/steam-catalog-20261216/gsm-panel-windows-amd64.exe) | `58733001c2d048c991669f71af3e571354b7e16f0b36c7c06b981b2627234f33` |
| Linux x86_64 | [独立面板](../dist/steam-catalog-20261216/gsm-panel-linux-amd64) | `2b2952d8888b2cfb8343eaf34855c65a37d85a555ff1baca82f42d3c427c49e4` |

### 历史：Steam 游戏清单、启动命令与预置文件（2026-12-12）

**2026-12-15 商店和封面修正。** 在「游戏部署 → Steam」中，地狱已满指向初代，叛乱2指向 2014 年版，半条命2对应死亡竞赛版，SCP 使用多人版封面。原来与伤害世界重名的 `steam:Outworlder` 显示为 Farworld Pioneers。通用 HLDS 工具没有独立商店页，隐藏商店按钮并显示默认占位图。半条命游戏卡片仍可打开商店。

本次仅更新面板展示资料，保留原市场键、SteamCMD 下载编号、启动命令和实例绑定。升级或回退独立面板请按下方说明操作，无需重装游戏、改写预置文件或升级节点。

本地构建 `steam-metadata-20261215`（Panel 0.1.8）已核对 74 条记录的商店、封面和服务端编号，未进行浏览器或实服验收。独立开发版未注入发行公钥，仅供[隔离运行](#独立运行)，不要覆盖受管安装。

| 平台 | 本地文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立面板](../dist/steam-metadata-20261215/gsm-panel-windows-amd64.exe) | `cbfb6f982425705b91d99abd93a4eac5f4851b568a5412b162b9b9af272405e0` |
| Linux x86_64 | [独立面板](../dist/steam-metadata-20261215/gsm-panel-linux-amd64) | `027e3ad6196407250a59ce9ac9cb1a983b44c604b1a65a58ba61c5ae9ffdb7d5` |

当时的 Steam 部署清单和命令来源分别保存在两份 JSON 中，现已归入上文的[统一 Steam 清单](../internal/gamedeployments/steam-deployment-catalog.json)。以下预置文件操作适用于对应的旧构建，新版按上文更新。

共收录 74 款游戏，Windows 清单有 72 款、Linux 有 46 款，分别内置 25 份和 28 份启动命令。进入「游戏部署」→ 选择节点 → Steam → 选择游戏，部署弹窗会显示当前平台的启动命令，可直接编辑。没有可靠默认命令时留空，由管理员填写后再提交。启动命令只用于最终实例，不改变 SteamCMD 安装或认证参数。部署完成后实例保持停止。命令按空白及单双引号拆分，不隐式经过 Shell。使用管道、重定向或 `&&` 时请显式写 `bash -lc`、`cmd.exe /c` 等解释器。不要将密码或令牌写入预设命令。

**盖瑞模组（Garry's Mod）。** 新部署和分支查询使用服务端 AppID `4020`，商店编号为 `4000`。Windows 使用 `srcds.exe`，Linux 使用 `./srcds_run` 和上文的非 root 启动器。默认使用沙盒模式、地图 `gm_construct`、20 人和 UDP 27015。开服前请按 [Facepunch 指南](https://wiki.facepunch.com/gmod/Steam_Game_Server_Accounts) 为每个服务器单独配置 GSLT。双平台预设尚未实服验证。

升级后若仍显示空命令或旧的 `DedicatedServer`，先备份下方预置文件，再移除 `games` 中 `steam:Garry's Mod` 对应平台的覆盖项，重新进入部署页即可使用内置值。留空字符串仍表示手填。旧实例若绑定了潜渊症的 `1026340`，请保留原目录并备份存档，另选空目录重新部署盖瑞模组。面板不会自动改绑，编号不匹配时会拒绝更新、校验和重装。

**盖瑞模组修正的本地构建（2026-12-15，Panel 0.1.8，未实测）。** 独立开发版未注入发行公钥，仅供隔离验证。按[独立运行](#独立运行)使用单独数据目录，回退时换回原程序和备份。不要用它覆盖受管安装。以下文件仅在本地交付目录中提供。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立面板](../dist/gmod-20261215/gsm-panel-windows-amd64.exe) | `33cb13897eba39b4b239f6d72a1f7ad8de38f3104d7422872238089ac3fe853f` |
| Linux x86_64 | [独立面板](../dist/gmod-20261215/gsm-panel-linux-amd64) | `bec77f51e9096c467ab6a26527200a21232279c499039abf16e6ced62e7efade` |

已验证两端的服务端编号、启动预设和原始快照，使用模拟节点验证分支查询编号、下载请求及旧实例维护拒绝。未连接真实节点、下载游戏或验证玩家连接。

**预置文件位置。** 新版 Panel 启动时在数据目录创建 `steam-launch-presets.json`，已有同名文件不会覆盖。若设置 `GSM_PANEL_DATA_DIR`，文件就在该目录；独立运行未指定数据目录时，Windows 通常为 `%APPDATA%\GSManager\panel\steam-launch-presets.json`，Linux 通常为 `${XDG_CONFIG_HOME:-$HOME/.config}/GSManager/panel/steam-launch-presets.json`。示例：

```json
{
  "version": 1,
  "games": {
    "steam:Terraria": {
      "windows": ".\\TerrariaServer.exe -config serverconfig.txt",
      "linux": "/bin/bash -lc 'exec ./TerrariaServer.bin.x86_64 -config serverconfig.txt'"
    }
  }
}
```

保存有效 JSON 后重新进入部署页或切换节点，预设即重新读取，无需重启。未写的游戏或平台沿用内置值；空字符串表示部署时手填。配置有误时，修正后刷新即可，不影响面板启动、既有实例或已提交的任务。已经创建的实例请在实例详情直接编辑。

**更新与回退。** 本轮仅更新 Panel，不要求更新 Agent。独立运行版先备份数据目录、核对在途任务、停止旧程序，再换用对应平台制品继续使用原数据目录。回退时恢复兼容的旧程序，保留数据库、预设文件和已下载游戏；不要重复派发回执未知的任务。下列制品不属于受管安装升级包。

**构建与验证：已构建交付，未实测。** Panel `0.1.8` / SQLite schema `1`，构建标识 `steam-local-presets-20261212`。Windows x86_64 本机构建，Linux x86_64 交叉构建。Go 全量测试及静态检查、前端类型检查、逻辑测试和正式 Host/Remote 构建通过；未连接真实节点、未运行 SteamCMD、未做浏览器或游戏安装/启动测试。

| 平台 / 用途 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立面板 EXE](<../dist/steam-local-presets-20261212/gsm-panel-windows-amd64.exe>) | `8b4a5338f34980b9f547cefefc87f924a941596486b42c36910a878c5c594879` |
| Linux x86_64 | [独立面板](<../dist/steam-local-presets-20261212/gsm-panel-linux-amd64>) | `55fc4501359595a2a3980b587cf2b9e7a07cd0a1332ca05469e820ee7fd7d614` |
| 预置格式参考 | [启动预设 JSON 样例](<../dist/steam-local-presets-20261212/steam-launch-presets.example.json>) | `de211f79821f096305768a0eb13958a37be0522f5d0965ae35211171207fec0c` |

### 实例 CPU 绑定、Docker 网络与 Ctrl+C 停止（2026-12-12）

**功能说明。** 普通原生进程和 Docker 实例可选填写 CPU 核心序号，多个编号用空格分隔，例如 `0 2 4`；只影响下一次启动，核心是否存在及可用范围由节点校验。PTY 不支持此字段。Docker 实例可选 bridge 桥接或 host 主机网络；需节点插件声明 `networkMode` 能力。host 模式下容器使用宿主网络，不支持 Docker 端口映射；切换前请显式移除所有映射，面板不会静默丢弃。正常停止命令中，单独一行精确写 `^C` 可发送 Ctrl+C（字节 `0x03`），不会附加回车；含 `^C` 的普通文本不会被替换。停止仍绑定原运行代次；未知回执请核对原操作，不要盲目重复。

**更新步骤。** 更新 Panel 及节点插件前检查并核对在途实例操作。先使用同平台 Agent 安装入口安装/更新 `process.native 0.3.5` 和 `process.docker 0.2.7`。普通进程若旧 Runner 仍持有活动实例，插件 Worker 更新不会强制替换它；安排业务停机窗口，等待这些运行实例退出后再重载原生插件，并在实例能力中确认 CPU 绑定可用。桥接网络与 Docker 创建仍兼容旧插件；选择 Host 或使用 CPU 绑定须更新 Docker 插件，并确认节点能力中已报告网络模式。CPU 绑定及网络模式在实例保存后供后续启动读取，不改当前运行代次。Panel 此次交付为独立二进制（非离线安装包）：备份面板数据并核对在途操作，停止旧面板后，使用新程序指向原数据目录启动；若设置了 `GSM_PANEL_DATA_DIR`，沿用原值。

**回退。** 先停止新建或编辑含 CPU 绑定/host 网络的操作，确认所有受影响实例的配置、在途任务和运行状态；通过同一 Agent 安装入口恢复兼容插件版本前，先用新版解除 CPU 绑定并将网络恢复为 bridge，确认实例已保存后再回退，避免旧插件遇到不识别的配置。Panel 回退时先核对在途任务、停止新程序，再恢复旧独立二进制并指向原数据目录；旧面板不提供本轮表单和 `^C` 转换。回退不会自行停止实例或清理数据。

**构建与验证。** Panel 0.1.8 / SQLite schema 1；Windows x86_64 本机构建、Linux x86_64 交叉构建，Windows `release-info` 返回 `0.1.8` / schema `1` / Panel upgrade protocol `1`。Go 配置/能力/停止定向测试通过；前端实例、详情、端口、OpenAPI 测试共 76 项通过，TypeScript 检查及 Remote/Host 构建通过。Panel 正式离线包未生成：此前 `npm ci` 在移除被正在运行的 Vite 使用的 Rolldown `.node` 文件时返回 EPERM；未停止该既有进程或重试破坏性安装，本轮交付双平台独立二进制而非离线安装包/入口。未实测浏览器或真实节点；CPU 调度、旧 Runner 换代及 PTY/容器对 Ctrl+C 的实际响应仍待负责人验收。

| 平台 / 架构 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立面板 EXE](../dist/docker-host-network-20261212/gsm-panel-windows-amd64.exe) | `33b7347f19fdc84cdcd92eac9fed65a5e2aa1bcf88c7a5992077cde38ad3ea9c` |
| Linux x86_64 | [独立面板 ELF](../dist/docker-host-network-20261212/gsm-panel-linux-amd64) | `1466bc8a70c0225e48a0b068d4f9eb9601be76474687ae4d57be8492597eb10c` |
| Windows x86_64 | [Agent 增量插件包](../../GSM-agent/dist/instance-cpu-035-final/windows/gsm-agent-windows-x86_64.zip) | `6b602bf1b45ea7515486efd53042a13f796333ed59ede06e4537bbcdb04a87f7` |
| Windows x86_64 | [Agent 安装入口](../../GSM-agent/dist/instance-cpu-035-final/windows/gsm-setup.exe) | `66710885cf20e39564ac68ed98b1ac4ed0c3e6d93ee028c1e0750a34247aca25` |
| Linux x86_64 | [Agent 增量插件包](../../GSM-agent/dist/instance-cpu-035-final/linux/gsm-agent-linux-x86_64.tar.gz) | `7afbc066cfb575d16bdd61e403b4fe77cdbeac43efa769eadd41d9775c8d0be9` |
| Linux x86_64 | [Agent 安装入口](../../GSM-agent/dist/instance-cpu-035-final/linux/gsm-setup.sh) | `5d47891db8da441f2ce179c0e9371806a4af0b52e7b156e373f205fece3d662e` |

Agent 插件包适用于 Agent ≥ 0.8.0，同平台插件包与 `gsm-setup` 安装入口需置于同一目录；Panel 独立程序不是受管离线安装包，不能用其覆盖受管安装路径。

### Steam 游戏部署

#### Linux SteamCMD：下载前预取应用配置（2026-12-13）

Linux 首次部署仍先下载、再独立校验。参照 Windows 的冷缓存修复，每次执行 `app_update` 前，SteamCMD 先在同一会话登录，再刷新索引并读取本次目标 AppID 的配置；认证和环境探测的 SteamCMD 命令不增加预取。应用元数据不作为安装终态或下载进度，仍以目标 AppID 的真实成功回执和退出状态为准。无需更换 Steam 镜像或更新 Panel。

**升级与回退（Linux x86_64）。** 将[节点插件增量包](<../../GSM-agent/dist/steam-linux-017/linux/gsm-agent-linux-x86_64.tar.gz>)和[同批安装入口](<../../GSM-agent/dist/steam-linux-017/linux/gsm-setup.sh>)放在同一目录，不手工解包。先核对在途 Steam 与 Docker 管理任务均已结束，再运行 `bash gsm-setup.sh`，从「从离线包安装 / 更新」先更新 `process.docker 0.2.8`，确认就绪后再更新 `steam.deployment 0.1.7`。需要 Agent ≥ `0.8.0`、`process.native` ≥ `0.3.3` 及已就绪的 Docker 运行环境，不需重装 Agent。若目标节点允许未签名插件包，也可在面板上传同一增量包，从「设置 → 升级/安装插件」预检，在同一目标节点按上述顺序更新。若部署页提示无法确认 Linux 本地镜像和部署环境，先核对 `process.docker` 是否已更新到 `0.2.8` 或更高且就绪，再检查镜像；新版 Steam 插件不会在旧 Docker helper 上静默绕过预取。回退时先恢复原 Steam 插件，再恢复原 Docker 插件；不卸载游戏、不删除账号缓存或游戏数据。Windows 节点不需要更新。

**如何重试。** 先确认原 Steam 任务已失败、对应 helper 已结束，且目标目录没有被其他实例占用。更新目标节点插件后，从「游戏部署」选择同一 Linux 节点和游戏，核对登录方式及原部署目录，再发起一条新部署任务。不需要先删除部分下载，也不要选「重装」代替重试。原任务 #221 保留失败记录；如果再次出现退出码 8，请记录新操作编号和失败时所处的下载或校验阶段。结果未知时只核对原操作，不重复提交。

| Linux x86_64 制品 | SHA-256 |
| --- | --- |
| [节点插件增量包](<../../GSM-agent/dist/steam-linux-017/linux/gsm-agent-linux-x86_64.tar.gz>) | `49f3c7efc7b7f82e90f4008a37285205937654bd854333d47992b5a549bdf736` |
| [节点安装入口（内嵌 `gsm-setup 0.1.0`）](<../../GSM-agent/dist/steam-linux-017/linux/gsm-setup.sh>) | `adc0fe2d6b8c39e9c89bf382ac346e907d8c3d37ce1fae26af4089ee17ae5d91` |

归档为未签名 v2 增量包，仅含两个插件；不含 Agent、Panel 或文件执行器。制品最高 glibc 符号版本为 `2.30`；本机入口另需 Bash、systemd 和管理员权限。包内使用说明是封包前快照，SHA-256 为 `59043a7629ed791375925dbb4d55adf1ff51e8ba0e8a3967124bda3d365a6c10`。

**已构建交付，未实测。** 38 项节点定向测试和两项面板既有错误映射回归通过。Linux 目标测试代码交叉检查与发行构建通过，已核对归档摘要和插件载荷；没有在 Linux 节点运行测试二进制、安装、重新部署幻兽帕鲁或连接真实 Steam。

#### Linux 首次部署：单独显示校验阶段（2026-12-12）

下载完成进入第二段后，任务中心和部署页先显示「正在为校验连接 Steam」；确认登录但尚未收到工作进度时，显示「已连接 Steam，等待校验进度」。收到实际校验或修复输出后展示相应阶段；没有可信字节数和总量时不显示百分比。此次只调整阶段提示，不改变超时、校验、重试、任务终态或已有实例。先前的幻兽帕鲁操作 `58a74ec0-43ab-4bb1-83ad-b413dfd1a613` 已用上一版两段式流程成功创建实例，新提示未在该操作上实测。

**更新与回退。** 将节点同平台包和入口放在同一目录，通过「管理插件 → 从离线包安装 / 更新插件」更新 `steam.deployment 0.1.5`；Windows 双击入口，Linux 执行 `bash gsm-setup.sh`。同时更新独立面板 `0.1.8`（schema `1`），先备份数据、核对在途任务，再停止旧面板并让新版沿用原数据目录。独立面板不是受管离线升级包。不必更换镜像或重新部署已有实例。回退前核对在途任务，通过同一入口恢复 `0.1.4`，再恢复此前面板程序及原数据目录，不删除游戏文件。

| 平台 / 架构 | 文件 | SHA-256 |
| --- | --- | --- |
| Linux x86_64 | [节点插件增量包](<../../GSM-agent/dist/steam-015/linux/gsm-agent-linux-x86_64.tar.gz>) | `637d6126337b1575c8edc3a3e51407af6216665bd2faae9831d355ff96ab928a` |
| Linux x86_64 | [节点安装入口](<../../GSM-agent/dist/steam-015/linux/gsm-setup.sh>) | `74e61714a45a08ab198fdd8d354f8f8c1b0e7812b4164d2df644e3d6f96579d8` |
| Linux x86_64 | [独立面板](<../dist/steam-validation-progress-20261212/gsm-panel-linux-amd64>) | `991111ee5daa507aaeb8ca2467ae72b037d42e4cef88ab88b7a33ee5ccefcfab` |
| Windows x86_64 | [节点插件增量包](<../../GSM-agent/dist/steam-015/windows/gsm-agent-windows-x86_64.zip>) | `59ab8505083e9f559fb6e94e4ec9ce2a8072f3dd6902bdd98cc22af8468fedc9` |
| Windows x86_64 | [节点安装入口](<../../GSM-agent/dist/steam-015/windows/gsm-setup.exe>) | `c61ef360b650cd803145ff139be922655d4f8e500e95d654a273839c92be6838` |
| Windows x86_64 | [独立面板](<../dist/steam-validation-progress-20261212/gsm-panel-windows-amd64.exe>) | `82a88a303d710a0deba440fd143f5d90c9e3d48e80ebef2365fac3ffdb9908d0` |

**已构建交付，未实测。** Windows Agent 局部测试 33 项通过；Linux 完成测试代码检查和交叉构建。Panel 实例、节点接线、HTTP 服务相关 Go 测试及静态检查通过，覆盖下载切换到校验、等待时不沿用下载字节、真实校验进度仍可显示。前端未改，复用已有 Web 产物。已核对两平台归档、载荷和制品摘要；未安装新版或重试实际部署任务。

#### Linux 首次部署：下载后校验与具体错误提示（2026-12-12）

Linux 首次部署在同一任务和原目标目录内先下载，在确认下载成功后再单独运行 SteamCMD 校验；两段都成功才创建实例。任一阶段失败时保留已下载文件，不自动重试；结果未知时先按原编号核对，不另发新任务。Windows 首次部署、所有平台的更新、手动校验和重装参数不变。节点明确报告目标 AppID 的 `Missing configuration` 时，面板在现有任务详情展示该原因和退出码，不回显 SteamCMD 原始输出。历史任务 #181 不会追改；隔离探测复现了该错误，但没确认 Steam 端触发原因，本轮也不把它归咎于网关、权限或 `validate`。

**安装与回退。** 节点使用同平台一对文件，在统一入口「管理插件 → 从离线包安装 / 更新插件」更新 `steam.deployment` 至 `0.1.4`，需要 Agent ≥ 0.8.0、`process.native` ≥ 0.3.3；Linux 继续使用已就绪、兼容的 `process.docker`，不必换镜像。面板用下方对应平台的独立程序（`0.1.8` / schema `1`，不是受管离线包）：备份数据、核对在途操作、停止旧程序后，用新程序沿用原面板数据目录。回退时先核对在途任务和 helper，再从同一安装入口恢复此前兼容插件；独立面板恢复旧程序并沿用数据，保留账号缓存和游戏文件。两端均更新后，从「游戏部署」用新任务发起安装，不需先清理旧任务留下的数据。

| 平台 / 架构 | 文件 | SHA-256 |
| --- | --- | --- |
| Linux x86_64 | [节点插件增量包](<../../GSM-agent/dist/steam-014/linux/gsm-agent-linux-x86_64.tar.gz>) | `dfed2c51023083be02fd2246f3ee996c199a62956f2283cc7967dbc48a2cdac4` |
| Linux x86_64 | [节点安装入口](<../../GSM-agent/dist/steam-014/linux/gsm-setup.sh>) | `74e61714a45a08ab198fdd8d354f8f8c1b0e7812b4164d2df644e3d6f96579d8` |
| Linux x86_64 | [独立面板](<../dist/steam-install-stages-20261212/gsm-panel-linux-amd64>) | `88adabf7f19b6ddd637bb0122f4c9726f85127e948bce16d7007f89e9887ac60` |
| Windows x86_64 | [节点插件增量包](<../../GSM-agent/dist/steam-014/windows/gsm-agent-windows-x86_64.zip>) | `699c96bbf65c843eafeb9a8ef876498f3ba60b7e45c2366ce4f28dc87f30ca57` |
| Windows x86_64 | [节点安装入口](<../../GSM-agent/dist/steam-014/windows/gsm-setup.exe>) | `c61ef360b650cd803145ff139be922655d4f8e500e95d654a273839c92be6838` |
| Windows x86_64 | [独立面板](<../dist/steam-install-stages-20261212/gsm-panel-windows-amd64.exe>) | `5e1f1f4ec4b888eb9b3772faac15711f1daf5a1313a6691571516f1b1dda855c` |

**已构建交付，未实测。** Windows Agent 插件和维护库 30 项局部测试通过；Linux x86_64 完成测试代码检查和交叉构建，未运行 Linux 测试程序。Panel 相关四个 Go 包测试和静态检查通过，补充验证任务详情、任务卡和原始输出脱敏；复用未变更的正式 Web 资源。已核对两个平台的制品摘要、节点包内载荷和架构；未安装制品、重试原任务或用最终制品执行真实 Steam 端到端部署。

#### Linux Steam 实例改为直接启动游戏（2026-12-12）

**已构建交付并按要求完成指定实例实测。** 根因是旧版 Panel 为匿名部署保存了 `steamcmd +app_update validate && exec 游戏` 的容器命令包装；SteamCMD 未能确认校验终态时，游戏脚本不会运行。镜像没有 `ENTRYPOINT`，故问题来自 Panel 保存的配置，不是容器镜像注入。现在匿名与账号部署都直接保存游戏清单中经过核实的平台启动预设。SteamCMD 仍只用于安装、更新及校验维护，不在日常启动时运行；不变更 Agent、gRPC、数据库 schema、市场清单、镜像或 steam 插件。

**目标实例已由原编号实例编辑入口更新**：Project Zomboid AppID 380870，实例 `57890ad8-5c16-41e7-b773-c398beb37a7e`。配置直接运行 `/bin/bash ./start-server.sh -cachedir=/data/server/Zomboid`，工作目录 `/data/server`，保留原读写数据挂载、16261/16262 端口映射、Steam 市场标签与实例 ID。实际通过当前面板编译出的 Windows x86_64 最终 EXE 连接 Linux x86_64 节点 `192.168.10.66`，以正式 REST→gRPC 生命周期入口编辑并启动实例。Docker 检查证实启动命令无 SteamCMD；游戏输出 `*** SERVER STARTED ****` 和两个监听端口日志；进程 `ProjectZomboid6` 持续运行，UDP 16261/16262 已由该进程监听；容器 `OOMKilled=false`，首次启动配置/数据库已创建。最初安装已完整，未重新下载或校验。Panel 操作及实机证据仍在该测试节点上，不代表其他游戏的真实运行验收。

Project Zomboid 首次启动要求设置游戏管理员密码。测试中生成了一次性随机密码，经实测 PTY 首先核对为 `/dev/pts/0` 并关闭 ECHO 后，只在两个首次初始化提示中通过 Panel 真实 WebSocket 输入一次；随后立即恢复 PTY 原始 echo 标志。密码未放进命令、Steam、面板/Agent 任务、终端日志或 Docker 日志，保存在仅当前 Windows 用户有权限读取的本地凭据文件 [本机受限凭据](../../GSM-agent/.gsm-dev/game-credentials/project-zomboid-57890ad8.txt)。请管理员首次使用后修改该服务器密码。游戏实例保持运行；本次验收没有安装节点插件，也未执行 Steam 下载或更新。

**构建与测试：** Panel 保持 `0.1.8` / SQLite schema `1`。受影响 Go 包测试 `./internal/instances ./internal/gamedeployments ./internal/server ./internal/instancewire` 通过，`go vet ./internal/instances ./internal/gamedeployments` 通过；Host/Remote 正式 Web 构建及 Remote 产物检查通过。Vite 仍显示既有大块和第三方 `eval` 警告。Windows x86_64 本机构建，Linux x86_64 使用相同源码和正式嵌入 Web 内容交叉构建；两平台 `release-info`/SHA-256 已核对。构建文件不是安装器离线包；若更新已安装面板，先备份面板数据、核对在途任务并停止旧程序，再用对应二进制指向原数据目录启动；回退恢复原二进制，保留数据库和游戏文件。

| 平台 / 架构 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [最终独立面板 EXE](../dist/steam-direct-launch-20261212/gsm-panel-windows-amd64.exe) | `8e395c9c5f4ebf1fa916a6dd84f6a2e97e2144e9adf7c5a3168e00101a4b7301` |
| Linux x86_64 | [最终独立面板 ELF](../dist/steam-direct-launch-20261212/gsm-panel-linux-amd64) | `6612b389f7cd9a58aa2c6928515bbcf7b439046b64b59dd3c2e929f542baedb2` |

#### Steam 手机批准认证与安装目录顺序修复（2026-12-12）

**已构建交付，未实测，待负责人验收。** Panel 仍为 `0.1.8` / SQLite schema `1`；节点插件为 `steam.deployment 0.1.3`，Linux 还需 `process.docker 0.2.6`。这次修复不改 Panel API 或数据库结构。

**问题一：手机 App 批准后误报认证失败。** SteamCMD 的实际成功行可能是 `Waiting for user info...Waiting for compat in post-logon took: 0.050591sOK`，而旧解析器只接受完整行恰好为 `Waiting for user info...OK` 或 `Logged in OK`，所以没有设置登录成功标志，任务随后将“无成功证据”退回认证拒绝。现在只有格式完整的 compat 耗时成功行/既有成功标记、SteamCMD 退出码为 0、无未完成挑战，并且独立缓存核验成功，才确认账号认证成功。手机批准、单独的 `OK`、未知格式或零退出但缺终态都不能单独判成功；明确认证拒绝继续按拒绝处理，其他非零异常用固定进程错误分类，结果未知保留原操作、不自动重放。面板现在将进程异常与凭据/Guard 拒绝分开提示，不保存原始 SteamCMD 输出或挑战秘密。

**问题二：登录阶段出现 `Please use force_install_dir before logon!`。** 认证和缓存核验阶段原先单独执行 `+login`，没有先设置安装目录。现在先设置账号私有运行目录（Windows 私有 profile；Linux 已挂载的 `/var/lib/gsm-steam`）再登录；不把正式游戏目录用于认证。带 AppID 的安装、更新、校验和重装也先设置目标目录再登录，Linux 游戏目录仍是 `/data/server`。Valve 文档也说明登录前应设置安装目录：[SteamCMD](https://developer.valvesoftware.com/wiki/SteamCMD)。

原任务 #138 的失败状态不会被代码更新追改或自动重放；由于原认证原始输出未留存，不能唯一证明其完整失败轨迹与截图完全相同。新版本覆盖了截图中的输出形态。更新后应先核对该原任务/helper 已终结，再从部署页新建认证操作；手机批准后查询同一新操作，不重发旧密码或验证码。

**节点插件更新与回退：** Windows 将本平台离线包和入口放在同一目录，双击 `gsm-setup.exe`，在「管理插件 → 从离线包安装 / 更新插件」选择 `steam.deployment 0.1.3`。Linux 同样使用一对文件，运行 `bash gsm-setup.sh`，同时选择 `steam.deployment 0.1.3` 与 `process.docker 0.2.6`。更新前核对在途认证/部署任务和 helper，不在运行中替换插件。回退时先确认原任务与 helper 状态，再从同一入口恢复兼容的 `steam.deployment 0.1.2`；Linux 同时恢复 `process.docker 0.2.5`。不删除 Steam 缓存、游戏文件或历史任务。

**独立 Panel 二进制更新：** 以下 Panel 文件是独立运行程序，不是受管离线升级包；更新前备份面板数据库、核对在途操作并停止旧程序，再用对应平台程序指向原数据目录启动。回退也恢复旧二进制并保留数据库和游戏文件。面板版本及 schema 不变。

| 平台 / 架构 | 组件与文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Panel 独立 EXE](<../dist/steam-auth-recognition-20261212/gsm-panel-windows-amd64.exe>) | `61918d4e42680090446bbdaaeff5c3676e43c22ba00d251fa05607eb11877a2b` |
| Linux x86_64 | [Panel 独立 ELF](<../dist/steam-auth-recognition-20261212/gsm-panel-linux-amd64>) | `d90b2820a7f21e24f66ed214a8e4be71e6872c4da0bf9c010352ec59c53766fc` |
| Windows x86_64 | [`steam.deployment 0.1.3` 离线包](<../../GSM-agent/dist/steam-013/windows/gsm-agent-windows-x86_64.zip>) | `fc6ef94ec42596f20c0db8c05da46832074799ed730218f04e37aee7def62bd0` |
| Windows x86_64 | [节点安装入口](<../../GSM-agent/dist/steam-013/windows/gsm-setup.exe>) | `ae094e3b97938fbc0544b42f1eb51bad466d9fe652f0a17b75687dd106542275` |
| Linux x86_64 | [`steam.deployment 0.1.3` + `process.docker 0.2.6` 离线包](<../../GSM-agent/dist/steam-013/linux/gsm-agent-linux-x86_64.tar.gz>) | `2ce0f94a50f8b5f2c7f2aee89723800ccbacef6c4be3179d20a0961940c6251d` |
| Linux x86_64 | [节点安装入口](<../../GSM-agent/dist/steam-013/linux/gsm-setup.sh>) | `43903fdb25bd4e0e33e7f09938309b7fb52c2ceaede0e06b0417a9a98d5d6581` |

**构建及验证：** Windows Steam 局部测试 24 项、维护共享库 2 项通过；Linux 相关 crate 的 `cargo check --tests` 通过，但未执行 Linux 测试二进制。Panel 的 `TestSteamFailureRedaction`、`go vet ./internal/instances` 通过，正式 Host/Remote Web 构建通过；Windows/Linux x86_64 Panel 二进制均构建完成，Windows `release-info` 为 `0.1.8` / schema `1` / upgrade protocol `1`。Linux Agent 与 Panel 均为交叉构建；已核对制品摘要及目标架构信息。Web 构建有现存的大块体积和第三方 `eval` 警告。未进行真实 Steam 登录、缓存复用、节点安装/回退、下载或浏览器验收，仍待负责人隔离验收。

#### Steam 部署进度展示修正（2026-12-12）

任务中心和关联任务卡会把 Steam 正在下载、校验等阶段报告的可信已传/总字节数显示为可读单位，并按该字节对重新计算百分比；不再沿用可能滞后的任务整数百分比。进行中即使字节数达到总量也最高显示 99.9%，只有收到操作成功终态才显示 100%。缺总量、总量为零、数据超范围或格式无法确认时显示不确定进度。部署页操作卡继续使用原操作回执中的结构化字节字段。例：1,037,150,145 / 7,180,013,985 字节显示为 989 MiB / 6.7 GiB、14.4%。

**已构建交付，未实测。** Panel 0.1.8 / SQLite schema 1，Windows x86_64 与 Linux x86_64 独立二进制均以当前 Host/Remote 正式 Web 构建嵌入。任务中心、部署页及实例视图相关四套前端逻辑回归共 86 项通过，web 两套 TypeScript 检查通过，Host/Remote 正式构建和 Remote 产物校验通过；目标运行环境的浏览器界面和真实 Steam 下载未实测。

| 平台 / 架构 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立面板 EXE](../dist/steam-progress-display-20261212/gsm-panel-windows-amd64.exe) | `b20bbbf9ef6b65e85771e1511e2f2585e8ef7bd5c3d9bc2c29bb955539092bb3` |
| Linux x86_64 | [独立面板 ELF](../dist/steam-progress-display-20261212/gsm-panel-linux-amd64) | `6f51ae83fadad8189764d5b00466348f72b78625efebadba036468eae61a3d9c` |

独立面板先备份数据、核对在途任务并停止旧程序，再用相应平台新程序指向原面板数据目录启动；不是受管离线更新包。更新受管安装请使用节点/面板统一管理入口。回退也先核对在途任务并恢复兼容二进制，保留数据库及已下载游戏文件。

#### 原 Steam 操作核查（2026-12-12）

- Linux 认证原操作 `d8974fcc-12e5-4169-a428-012669062be7` 的持久状态为失败，固定分类是 SteamCMD 未确认本次登录成功；该分类不能断言密码错误，也不能证明某一种挑战没有出现。已按同一原操作查询，不重发认证。
- Linux Project Zomboid 部署原操作 `16e58c02-2c3c-44aa-bc25-9ca216d10d37`（任务卡 #132，AppID 380870，匿名）在 Docker bridge 网关恢复后继续推进，并已收到 SteamCMD 成功与实例保存的终态回执；任务卡终态为成功，helper 已清理。期间的进度卡住与节点 Docker bridge 实际缺少 IPv4 地址相符。节点曾报告 Docker bridge 网关 172.17.0.1，但内核 bridge 无该地址和直连路由；恢复临时地址后原作业继续。操作成功、helper 清理且确认 bridge 容器数为 0 后，当前仍将 172.17.0.1/16 临时留在 docker0，以免下一次 bridge 任务马上复发；对应内核路由存在，Docker 服务未重启。该地址未写入持久配置，Docker 服务/网络重建后可能消失；这不是长期修复。节点后续若继续用 bridge 部署，需管理员通过受支持的宿主网络管理方式持久修复 Docker bridge 状态；未擅自写 daemon 配置或重启 Docker。
- Windows 历史操作 `3cb2d730-bc1c-4059-bbfb-df88dcd84a8e` 是 Windows/AppID 380870/匿名部署，最终 SteamCMD 退出码 8，失败时没有原始输出可供分类。Panel 关联 taskId 为 `aee565f6-5382-4474-823b-716d20ed8c56`（4476）。当前目标目录、配置 SteamCMD、ACL 与 C: 空间只读检查未能唯一归因历史失败；当前 Windows DNS/TCP 443 检查成功也不能还原失败时网络。因此原因仍未确认，不能把 8 特判为订阅、磁盘、权限或路径问题。SteamCMD 官方资料说明 `force_install_dir` 在命令中须先于安装动作、正确 AppID 的明确安装成功输出可作为安装证据，但官方页面未提供可据此归因的 Windows 退出码 8 解释；只读项目参数顺序和 UTF-16/CreateProcessW 启动链未发现代码层中文路径降级证据。未运行 SteamCMD、未读取原始输出、凭据、Agent 任务库或缓存，也未重放 Windows 操作。

#### 授权目录与 Steam 诊断（2026-12-12）

面板 `0.1.8`，节点 Steam 插件 `0.1.2`，平台均为 x86_64。Linux 的实例与 Steam 部署默认目录跟随安装入口当前核实的文件授权根；手填其他合法宿主绝对路径仍按系统权限执行，授权根不是其他插件的路径白名单。换根只影响之后重新读取的默认建议，不移动已有实例或已提交任务。无法核实授权根时不沿用旧根，可手填合法路径。

Linux 安装入口为当前授权根管理节点运行账号所需的读写权限；这会让该账号能够访问根目录中受所授权限影响的数据。祖先仍只授予必要的通行权限；不递归修改已有文件或目录，不改属主。安装入口运行期间，管理员不得同时使用其他工具修改同一目录 ACL：Linux ACL 没有条件原子写入接口。安装器校验实际目录、现有 ACL 和自管记录，对无法安全合并或已被外改的条目拒绝继续，不把管理员已有授权认领为自管。撤销或换根只处理能够证实属于脚本且未外改的授权；已有子项仍受各自系统权限约束。

Steam 下载错误只呈现可确定的固定分类及可信退出码，不保存原始输出或认证秘密。Windows 历史任务 116 的退出码为 8，原始错误未保留，原因未知，不能推断为磁盘、权限、路径或网络。`0.1.2` 新增对已核实的无句点手机批准提示的精确兼容，但 Linux 更新到 `0.1.1` 后仍等待的真实认证未能复现，具体原因尚未确认，不能声称已修复。输入密码或验证码仅限本人界面；应答受理不等于 Steam 已消费。查询或取消原任务前不要重新提交同一挑战，取消后确认原任务和 helper 终态再发起新的认证。先更换曾在聊天中暴露的密码。

节点同平台包和安装入口必须放在一起；Windows 双击入口，Linux 使用 `bash gsm-setup.sh`，更新插件前核查原 Steam 任务和 helper，避免中断进行中的操作。Linux 已有节点按「更新运行环境」→ 如同时安装面板则选「Agent 节点运行环境」→「文件管理目录授权」→「修复当前授权根的目录访问权限」，阅读风险并确认。该修复不换根、不重启 Agent、文件执行器或游戏；权限冲突或文件系统不支持 ACL 时请核查实际原因，不强行覆盖。换根或撤销可能排空或停用文件 Worker，按入口提示确认。独立面板更新前备份面板数据、核查在途任务并停止原程序；这不是受管面板升级包。回退前同样核对在途任务和授权记录，不能用回退清除或恢复游戏文件。

**构建及验证：** Windows 安装器 35 项、Steam/PTY/维护 32 项通过；Linux 安装器 63 项及 root 隔离 ACL 生命周期 3 项通过，Steam 21 项、Docker 62 项及维护 1 项通过。Docker 一项既有基线失败用例跳过。前端 256 项测试、类型检查及正式 Host/Remote 构建通过；面板 API、实例、节点通信局部测试和静态检查通过。隔离 Steam Worker 桥接使用合成凭据覆盖密码到手机码，Docker attach 用受控双向流验证；均不代表真实 Steam 成功。未进行真实 Steam 登录、游戏下载、浏览器操作或最终安装升级验收，这些仍待验收。Windows 和 Linux 隔离构建、测试及镜像导出目录已清理，未更改在役授权根、服务或认证任务。Linux 发布构建有一条仅测试使用的代码未使用警告。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立面板](../dist/steam-directory-auth-20261212/gsm-panel-windows-amd64.exe) | `bd8f19e2c1e31c892c443d2214cd7e476acf52fcef4554e94e89580fbeedf983` |
| Linux x86_64 | [独立面板](../dist/steam-directory-auth-20261212/gsm-panel-linux-amd64) | `5dae11574999cb7efb25da8fda20e3c1baba1e24f52938c19258446373db9161` |
| Windows x86_64 | [节点插件包](../../GSM-agent/target/steam-root-access-012/windows/gsm-agent-windows-x86_64.zip) | `734cf9e26c9f292774bbd2e30123f641aa1f062139fcfaa3adf364cff8ae2c40` |
| Windows x86_64 | [安装入口](../../GSM-agent/target/steam-root-access-012/windows/gsm-setup.exe) | `10b22eb17eda156652f6380f4971a96655fffd878d723ac8d1072f253eca1930` |
| Linux x86_64 | [节点插件包](../../GSM-agent/target/steam-root-access-012/linux/gsm-agent-linux-x86_64.tar.gz) | `7d64f4b632e88a5dc1cf41eaa027867a79dd74501c79977b610e4fbf9f3e0647` |
| Linux x86_64 | [安装入口](../../GSM-agent/target/steam-root-access-012/linux/gsm-setup.sh) | `7e5971542e81cd77c75017c1aa63012aced421cabc56ce22374b879a16cb126e` |

两个节点包分别核对 5/5、7/7 项载荷摘要；所带本说明为封包前快照，SHA-256 为 `9d7d674eef4c67b066b49be3bf6ca2c5712fe1ec183b92495f831cda125d0cf9`，上表最终包摘要在封包后补录。

以下为此前 SteamCMD 执行修复的历史交付记录。

#### SteamCMD 执行修复（2026-12-12）

**已构建，待真实业务验收。** 本次面板仍为 `0.1.8`，节点 `steam.deployment` 更新为 `0.1.1`；Windows 搭配 `process.native` 0.3.4，Linux 还搭配 `process.docker` 0.2.5。两个平台均为 x86_64。修复 Windows 开发 Worker 位于 Job 时无法启动私有 SteamCMD，识别当前手机批准和验证码提示；面板持续显示已受理应答及真实阶段，读取失败后继续只读查询原操作，结果未知不重发。探测、工具更新、认证及下载不再设整个任务的执行时限；验证码挑战有效期为 120 秒，清理及单次通信仍有超时。进度无可信字节总量时不显示估算百分比。

**复测前检查：** Linux 节点服务账号需能穿过部署目录的各级父目录，并能在选定的目录起点创建及读写游戏子目录。原任务 #112 所选 `/root/Code/test` 对 `_gsm_agent` 不可写，该任务在运行 SteamCMD 前即失败；选择服务账号实际可写的目录或由管理员自行调整权限，不需要改文件管理服务的授权。Windows 先更新插件，再在节点管理确认 SteamCMD 目录并重新探测；首次会联网下载 SteamCMD 组件。认证仅在自己的界面输入密码和验证码，手机批准在 Steam 官方应用完成，收到未知提示或操作待核查时先查询原编号。已暴露的账号密码请先更换。原任务是历史记录，不会被新版本自动重跑。

**更新与回退：** 节点使用下列同平台离线包及同目录安装入口更新，Windows 双击 `gsm-setup.exe`，Linux 执行 `bash gsm-setup.sh`，菜单 4 选择 `steam.deployment`；按实际依赖和现有版本决定是否同时更新随包实例插件，检查在途任务后再操作。已安装但禁用的 Steam 插件需显式启用。开发环境也可通过主仓 `dev.ps1` 的构建插件菜单更新并显式确认应用；开发面板的 Go 后端需通过开发菜单重启才能采用后端改动。独立面板先备份数据、核对在途任务并停止原程序，再按[独立运行](#独立运行)使用对应平台新程序；它不是受管安装升级包。回退前查明原 Steam 任务及 helper 状态，使用相同入口换回兼容版本，不自动清理部分下载或账号缓存。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立面板](../dist/steamcmd-fix-20261212/gsm-panel-windows-amd64.exe) | `f4cf0ae85a8e0d5bd9ba0c0f67716147b49d2ca21e458560a1ce471b18695776` |
| Linux x86_64 | [独立面板](../dist/steamcmd-fix-20261212/gsm-panel-linux-amd64) | `4b8d23eb974a64225252aa0172b72b00de1a64bddeb61e7a7ca815fec562607a` |
| Windows x86_64 | [节点插件包](../../GSM-agent/target/steam-guard-011-final/windows/gsm-agent-windows-x86_64.zip) | `11140fc5999860bd94b4bd20b17a8aa471c8565ede6a4bedb00192178800f174` |
| Windows x86_64 | [安装入口](../../GSM-agent/target/steam-guard-011-final/windows/gsm-setup.exe) | `7ac5fcc9fcd428cf5907026463e3f400391c499cfab047903f854c334d246976` |
| Linux x86_64 | [节点插件包](../../GSM-agent/target/steam-guard-011-final/linux/gsm-agent-linux-x86_64.tar.gz) | `2fb74f21211e755f5bdc13e57fc586f751fa79bc655cefd12e43ae219e0b1cb6` |
| Linux x86_64 | [安装入口](../../GSM-agent/target/steam-guard-011-final/linux/gsm-setup.sh) | `91378c173ad9752d4123dda7136f49082c04c63fb28a37124b1045c84199bab8` |

两份节点归档包含封包前的本说明快照，整包摘要在封包后补录于上表；Windows 与 Linux 归档分别核对 5 项和 7 项载荷摘要。

**验证：** Windows Steam 插件等局部测试 30 项通过；Linux 相关测试 139 项通过，一项既有 Docker 基线失败用例 `direct_kill_does_not_target_a_replaced_run` 跳过。面板实例、节点通信、部署清单及服务端包测试与 `go vet`、任务存储定向测试通过；前端 255 项测试、类型检查和正式 Host/Remote 构建通过。Windows 本机隔离临时目录仅用已验签 Valve SteamCMD 和私有会话执行无账号 `+quit`，正式解析器确认加载/卸载 Steam API 且退出码为 0，临时目录已清理；该探测不是对最终交付包的安装验收。未登录真实账号、未做 Steam Guard、实际游戏下载、浏览器或最终包安装升级验收，未改正式服务、账号缓存或用户目录，状态仍为待验收。

以下为本轮修复前的历史交付记录。

该历史版本为面板 `0.1.8`，构建标识 `steam-deployment-20261212`，SQLite schema `1`，仅超级管理可部署、认证和维护。部署入口为顶栏「游戏部署」（`#/deployments`）。当时只显示通过静态审核的启动预设，未做真实游戏兼容性验收。当前版本请以 [更新 Steam 部署清单](#更新-steam-部署清单)一节为准。

| 目标节点 | 通过静态审核的预设 |
| --- | --- |
| Windows x86_64，原生 PTY | Palworld、Rust、Satisfactory、Terraria、Project Zomboid、Enshrouded、Sons of the Forest、V Rising、Barotrauma |
| Linux x86_64，Docker | Rust、Project Zomboid |

1. **先更新插件**。已有 Agent ≥ 0.8.0 将同平台的插件包和配套安装入口放在一起，Windows 双击入口，Linux 用 `bash gsm-setup.sh`，菜单 4 选 `steam.deployment` 0.1.0、`process.native` 0.3.4，Linux 还选 `process.docker` 0.2.5。Steam 是可选插件，需明确选择并启用。原生旧 Runner 可能在插件更新后继续持有游戏，请安排停服窗口排空后重载原生插件，勿为热更强停游戏。更新包不含 Agent 主程序。恢复前确认 Docker Engine 权限、磁盘、网络及 DNS。
2. **准备节点**。Windows 在「节点管理」编辑已核实的 Windows 节点，填写包含 `steamcmd.exe` 的工具目录；保存不代表可运行。按部署页提示探测，首次可能联网，结束后重新校验。Linux 仅使用本地 `linux/amd64` 镜像；缺少时管理员在相应宿主手动执行 `docker pull docker.io/xiaozhu674/game_container:steam-games-latest`。镜像可用性取决于发布方，面板不下载工具或拉镜像。
3. **选择节点和游戏**。选定目标，查看 Steam 预检。切换节点会重读目录、环境和账号；已提交的任务仍留在原节点。先保存本节点与「创建实例」共用的目录起点，再确认独立绝对目录。建议优先用新的空目录；手填路径不限于起点下。预览选择已有目录按原授权代次解析，不能直接把 Linux 文件视图根当作宿主根。部署后检查默认端口是否冲突，多开时还要核实各游戏的存档位置。
4. **登录与授权**。默认匿名；需要订阅时选该节点已绑定账号。建议专用 Steam 账号，登录可能使其他客户端离线。添加或重新认证后只回答当前的一次性挑战；邮箱码从本人邮箱获取，动态码从 Steam Guard 获取，设备批准在官方应用完成后刷新。未识别挑战不输入凭据；取消或回执不明时查询原操作，不重复发送密码或验证码。记住设备由 Steam 决定。HTTP 或节点明文连接不加密，请在可信网络使用并优先使用 HTTPS 和节点 TLS。认证成功不保证下载授权。
5. **查看结果**。202 表示受理；任务中心及原操作查询显示进度。确认下载和实例保存均成功后才出现绑定市场 ID 的停止态实例。Linux 将宿主目录挂载为 `/data`，游戏在 `/data/server`。匿名部署的 Linux 启动预设先执行 SteamCMD 校验再运行游戏；使用账号部署时，登录缓存只供节点临时 helper 使用，游戏容器不挂载账号缓存，启动直接运行游戏，需显式停机维护。Windows 仅按对应 PTY 预设启动。市场绑定与配置可视化预设相互独立。
6. **维护与删除账号**。在已停止的市场实例详情选择「更新/校验」后确认具体动作。更新不带 `validate`；校验完整性可能下载更新、覆盖已修改的原版文件。**重装会清空原目录中的存档、配置、日志和其他内容，先备份并核对节点、游戏、实例和完整目录。** 未能证实独占、最初非空、目录身份变化等情况会被拒绝。切换节点当前账号不改旧实例，删除只清节点对应缓存，原实例之后须重新认证或显式选择有权账号。维护不改变成员分配或实例编号，不自动启动。显示「部署失败」时核查原因；「需要人工核查」时禁止重复派发。切换账号后，既有启动命令不会自动改写。

**安装与回退**：本轮提供[独立面板程序](#独立运行)，嵌入正式 Web 构建，非受管网页升级包。独立部署更新前核查所有在途任务，备份面板数据和游戏目录，停止原面板后用新程序指向原数据目录；不直接覆盖受管安装目录。回退前先核对所有原任务及 helper，再恢复原面板程序与相容的数据备份，最后按需用同一安装入口恢复兼容的插件包。旧版可能丢失市场绑定，不要用旧版编辑新实例。回退程序不能恢复重装删除的文件，也不会注销 Steam 授权。

#### 本机开发节点补装 Steam

「构建全部」会打包 Steam，但不会自动把可选插件装到已有开发节点。摘要显示「默认不安装」时，即使确认应用也不会补装。开发菜单更新后，旧窗口仍使用旧程序；主菜单选 `0` 退出并保留开发会话，再从主仓执行 `pwsh -File .\dev.ps1`，无需停止 Agent 或面板。

1. 选 `2 编译打包 → 2 指定插件`，输入列表中 `steam.deployment` 对应的编号，不输入插件名。先确认「是否应用到当前开发环境」，再单独确认「是否补装并启用 steam.deployment」。拒绝第二次确认时只跳过该插件，保留离线包。其他已安装插件保留原启用状态。
2. Agent 正在运行时，确认后会启动该插件的 Worker；Agent 未运行时，下次启动生效。用 `3 → 1` 核对 `steam.deployment 0.1.0，已就绪` 和代次。若原本已安装但禁用，改用 `3 → 4` 输入 ID `steam.deployment` 并确认启用。
3. 回到「游戏部署」选择原节点并重新校验环境。Windows 仍需填写 SteamCMD 目录，插件就绪不表示 SteamCMD 已安装或探测通过。

本次只修复开发菜单：[Windows x86_64 开发工具 0.1.0](../../GSM-agent/target/dev-run-steam-sideload/windows-x86_64/gsm-dev-run.exe)，SHA-256 `f02ee9338d355613b786d6b5cd80068aa44b931b08e836b26d0acea52b77789d`。使用上述脚本加载，无需替换运行中的 Agent。开发工具 20 项测试及宿主依赖预检隔离回归通过，已核对脚本构建与交付副本摘要一致。未实际应用补装或启动插件，安装由开发者自行确认；本次修复不改变下列正式插件包和面板程序。

#### 游戏部署制品与验证

**已构建交付，未实测，待验收。** 面板为独立运行版，节点为已有 Agent 的插件更新包。下载时按各自运行平台选择；同平台的节点包和安装入口必须放在同一目录，不能用下面的安装入口更新面板。下文「实例管理状态」等历史交付中的旧面板包不含本轮功能。

| 平台 / 架构 | 本轮文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立面板 EXE](../dist/steam-deployment-20261212/gsm-panel-windows-amd64.exe) | `b9fa6cd4171858a5f21fbd0c249eef3ebcc42ff98b9c65c96525b03de2b5c064` |
| Windows x86_64 | [节点插件 ZIP](../../GSM-agent/target/steam-create-id-artifacts/windows/gsm-agent-windows-x86_64.zip) | `0060a7ef3ab1d637d3ce29836c85a6df7ed60c0ba659023e4ffbf478ea6073d3` |
| Windows x86_64 | [节点安装入口 EXE](../../GSM-agent/target/steam-create-id-artifacts/windows/gsm-setup.exe) | `07cbb61734f16e17543f205ab1fde5d47b77c6b2f8dfd02a94dfcfd374972a6d` |
| Linux x86_64 | [独立面板 ELF](../dist/steam-deployment-20261212/gsm-panel-linux-amd64) | `bb83f1a285a44829c7cfcc2efc75676c396f06204a4f0b1a3dd4f1286b246d65` |
| Linux x86_64 | [节点插件 TAR.GZ](../../GSM-agent/target/steam-create-id-artifacts/linux/gsm-agent-linux-x86_64.tar.gz) | `f2ad9b7aaf91f676a66ea9828c556618194c302317507101d83ae6d9adac37d9` |
| Linux x86_64 | [节点安装入口 SH](../../GSM-agent/target/steam-create-id-artifacts/linux/gsm-setup.sh) | `91378c173ad9752d4123dda7136f49082c04c63fb28a37124b1045c84199bab8` |

已核对两份面板的 PE / ELF 架构，嵌入的 HTML、主脚本、样式及 Remote 入口与本轮正式 Web 构建逐字节一致。Windows `release-info` 返回 `0.1.8`、schema `1`、升级协议 `1`。Windows 面板 Go 全量测试、`go vet`、OpenAPI 生成一致性、Web 253 项测试、两套 TypeScript 检查和 Host / Remote 构建通过。节点实例插件本轮定向测试 Windows 7/7、Linux 13/13 通过，已核对离线包内插件摘要；不是 Agent 全量回归。

未执行安装、升级、回退、浏览器或真实节点联调。Steam 登录与各类挑战、节点缓存隔离与清除、实际下载、Docker helper、各游戏启动、断线恢复及破坏性重装仍需在隔离环境验收。没有操作在役节点。Linux 使用账号部署的实例启动时不会自动校验；在维护中更换账号只更新绑定，不改写原启动命令。

#### 部署页接口对接

以 [OpenAPI](../api/openapi.json) 和 [Go 生成类型](../api/generated.gen.go)、[前端部署类型](../web/src/api/gameDeployments.ts)、[账号接口](../web/src/api/steamAuth.ts) 为准。以下路径相对 `/api/v1`，仅同一面板浏览器超级管理会话，写请求校验同源。浏览器不持有节点令牌、不直连 Agent。HTTP 下复制不可用时可手选命令。

- `GET /nodes` 选择节点；`GET /game-deployments/types` 仅 `steam`。切换时丢弃旧节点响应和草稿；`GET /game-deployments/steam/catalog?nodeId=...` 返回 `SteamDeploymentCatalog`。`ready=false` 时 `games=[]`；`blockers[].code` 区分 `nodeOffline`、`identityMismatch`、`capability`、`platform`、`architecture`、`steamPlugin`、`native`、`docker`、`createId`、`steamcmdDirectory`、`steamcmdInvalid`、`probeRequired`、`imageMissing`、`environment`，显示对应 `message`。Windows 通过 `PATCH /nodes/{nodeId}` 保存目录；按需 `POST /game-deployments/steam/probe` 传 `nodeId,requestId`，成功后重新预检。`SteamMarketGame` 的 `appId` 与 `storeAppId` 分开，以 `marketGameId` 选择，不自行组织命令、资源限额或端口。
- `GET/PUT /nodes/{nodeId}/instance-options` 读取或写入 `basePath`，用 `suggestedPath` 建议目录。`POST /game-deployments` 传 `requestId,nodeId,marketGameId,name,directory,login`；若通过 `instance-directories` 选择已有目录，同时传 `directoryView=file,directoryGeneration`，手填不传。登录方式 `anonymous` 或 `account` 加 `accountId`。`POST /instances/{id}/game-deployment` 传 `requestId,action`（`update/validate/reinstall`），重装必须 `confirmReinstall=true`；可显式带 `steamAccountId`，成功后才更新绑定。
- `GET /nodes/{nodeId}/steam-auth` 读取 `accounts` 与 `activeAccountId`，页面展示对应 `loginName`；以下账号路径相对此前缀。`POST /accounts` 传 `requestId,loginName`，重认证加 `accountId`。`GET /operations/{operationId}` 读取原任务挑战 `id,kind,expiresInMs`。仅 `password/emailCode/guardCode` 使用 `POST /operations/{operationId}/response` 提交 `accountId,challengeId,value`，204 只表示已消费；`deviceApproval` 只查原状态，`unknown` 不收输入。`POST /operations/{operationId}/cancel` 请求取消。`PUT /accounts/{accountId}/active` 返回 204 后刷新账号；`DELETE /accounts/{accountId}?requestId=...` 返回异步删除操作。查询不返回缓存、密钥或挑战值。
- `SteamOperation.operationId` 即原请求 UUID。`GET /game-deployment-operations/{operationId}` 由发起人查询，`taskId` 是节点 UUID，不是任务中心数字 ID。`pending/running/savingInstance` 等待，`needsReview` 核查原操作，`succeeded/failed/cancelled` 是终态。首次安装 `succeeded` 才返回 `instanceId`。`GET /tasks` 和 `gsm-tasks-v1` 使用原任务中心订阅，仅在阶段字节总量可信时计算进度。400 检查输入和环境、401 重新登录、403 核查角色或来源、404 核查原对象与发起人、409 核查目标占用或同编号异参；超时或 5xx 先按原编号查，不能自动重发。节点恢复后只对账原任务和已派发的原 `createId`，未提交的保存步骤在权限与环境重新核实后继续。

认证与删除账号均可用节点级 `GET /nodes/{nodeId}/steam-auth/operations/{operationId}` 查询。只有进行中的认证可应答挑战。离开页面后，可从任务中心的「操作编号」找回原操作；请勿把任务卡数字 ID 当作操作编号。

### 实例管理状态

顶栏「实例列表」显示**正常**（默认）、**创建中**、**删除中**和**节点离线**；市场实例另有**部署中**和**部署失败**。正常不等于运行中；启动、运行、停止等进程状态仍独立显示。节点失联或被管理员设为维护下线时，所属实例仍留在有权访问的列表里，但节点离线状态优先，不会把之前运行的实例误判为已停止。

打开离线实例时，详情内容只显示「节点离线，请联系管理员核实」，不提供该实例的操作、终端和资源。已打开的详情在前台空闲时每 30 秒核对一次，列表可手动刷新。节点恢复后，面板按最新连接和原创建、删除记录恢复显示，不自动启动实例或重放请求。对接方使用 [REST 契约](../api/openapi.json)中的 `status` 读取管理状态，使用 `state` 读取运行状态；节点在线但插件无法确认实例时，仍按原规则返回未知运行状态。

**安装、更新和回退。** 面板 `0.1.8`，构建 `instance-status-20261211`，SQLite schema `1`。仅更新面板，不需要更新节点或迁移实例数据。把同平台离线包和安装入口放在一个目录，Windows 双击安装入口，Linux 执行 `bash gsm-setup.sh`（systemd，glibc ≥ 2.39），从「从离线包安装 / 更新」只选择 `gsm-panel`。本地包未签名，不用于要求发行签名的网页升级。更新前核对在途操作并备份面板数据；回退时用相同入口选择上一兼容离线包，旧版恢复原界面和接口，不提供这四种状态。

**已构建交付，未实测。** Windows 与 Linux 的正式 Host/Remote 构建、面板版本和离线归档预检通过。Windows Go 全量测试、`go vet`、OpenAPI 重生成一致性与两套 TypeScript 检查通过；Linux 的实例和 REST 局部回归通过。网页测试通过 224/225 项，本次状态相关用例均通过；剩余一项是 [旧的侧栏源码断言](../web/tests/async-tasks.test.mjs#L342-L344)，已在未修改的 Panel `f1aa8f7` 基线复现。未执行实际安装、回退、浏览器或真实节点切换验收。Linux `npm ci` 报告现有依赖 5 项审计告警（1 中、4 高）；未变更依赖或评估告警的可达性。

| 平台 / 架构 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [面板离线 ZIP](../dist/instance-status-20261211/windows-x86_64/releases/release-3bb60b94b295cb80b226aeeacf90112b8a4d5d34af1da97168d21e3fdc88de26/gsmanager-windows-x86_64.zip) | `86f4a8a227ce055efc2c05b7bfae4ab5e5c35d1d227aa83fbe3a7bbe802e543d` |
| Windows x86_64 | [同目录安装入口 EXE](../dist/instance-status-20261211/windows-x86_64/releases/release-3bb60b94b295cb80b226aeeacf90112b8a4d5d34af1da97168d21e3fdc88de26/gsm-setup.exe) | `bea09478791ec31ae4445c4d177a19adb2621853888dd551978a2dcdbf5fe2ca` |
| Linux x86_64 | [面板离线 TAR.GZ](../dist/instance-status-20261211/linux-x86_64/releases/release-4b083f9044ee13a9b4a2cb8f43c461edfdffa5fc976cd046ed64c9ae2b558d8f/gsmanager-linux-x86_64.tar.gz) | `d9feea59997215a6f7b1e25be121a7c4aa8fa978b001d7272210443067a5e59c` |
| Linux x86_64 | [同目录安装入口 SH](../dist/instance-status-20261211/linux-x86_64/releases/release-4b083f9044ee13a9b4a2cb8f43c461edfdffa5fc976cd046ed64c9ae2b558d8f/gsm-setup.sh) | `0f65edea124cb772acc22a3431ec33a044497550f51342ce96c8657496d516d6` |

归档所带使用说明取自封包前，验证记录与最终摘要在封包后补录。

### 游戏预设与配置文件可视化

1. 超级管理在「实例列表 → 创建实例 → 实例内容与运行参数」或「实例详情 → 编辑实例」选择可选的「游戏预设」。可搜索游戏名、核心类型和配置文件名，例如 `Paper` 或 `server.properties`。一个选项包含该类型的全部关联文件；默认「通用」，不会根据启动命令、镜像或系统猜测。只改预设时仅更新面板，不调用节点保存或重启；预设与普通原生、PTY、Docker 无关。
2. 打开已绑定实例的「游戏配置」。超级管理与有效受配用户沿用原实例文件权限；这里只处理工作目录中已存在的文件，不会自动创建文件、补默认键或接受 EULA。现有兼容的文件组件即可使用；Linux 继续使用既有文件授权。缺失、不可读、格式不支持、解析失败和路径冲突分别提示。同一预设下命中的重复路径不允许从预设写回；例如 Minecraft Java 有三条 `config.yml` 映射，请到「文件管理」核对实际文件。
3. 支持 Properties、YAML、TOML、JSON 和 Terraria 行式键值。结构化模式只写选中的字段值，保留其余字节，包括注释、顺序和未知字段；对象和数组可浏览并编辑有控件的现有成员，不增删键或调整数组长度。没有结构化控件、语法歧义或解析失败时，若仍可读到正文，可手动切换至「原始文本」。原文模式保存整份草稿，不提供结构保真保证。每份文件须为 UTF-8 且不超过 256 KiB；单次列表最多带回 2 MiB 原文，其余可用原文件管理器打开。
4. 保存被版本冲突拒绝时，先重新读取预设和文件。回执不明时用「按编号核对回执」查询原请求，再读取文件核对，不直接重发写入；保存不会自动重启游戏，游戏何时加载变化由自身决定。

**本地预设。** 使用账号 API Key 调用 `listGamePresets`、`getGamePreset`、`createLocalGamePreset`、`updateLocalGamePreset`、`archiveLocalGamePreset`（同样有 REST 路由，见 [OpenAPI 契约](../api/openapi.json)）。仅超级管理可维护定义；普通用户可查询。创建提交 UUID `requestId`、`typeName`、`displayName`、`version` 和 `files`；文件定义至少含 `id`、实例内相对 `path` 和 `parser`（`properties`、`yaml`、`toml`、`json`、`line-kv`），可选 `fields` 定义字段名称、帮助、类型及范围。不提交文件正文或可执行代码。服务端分配 `local:` 标识，选择器显示「（本地）」。更新、归档使用读取结果里的 `revision` 作为 `expectedVersion`；冲突时读取新版本再处理。归档不破坏既有绑定，恢复时传 `archived:false`；归档后不再用于新绑定。

#### 从 DSH 绑定独立预设和保存配置

1. 在 DSH 连接目标面板 `/mcp`，使用该账号自己的 API Key。服务器更新后重连刷新工具。先读同一服务器的 `readMCPGuide`，用 `getInstance` 核对实例 ID、节点、`version` 和当前绑定。需要独立维护时，新建一条本地预设，只绑定目标实例，避免修改共享定义。新预设仍在面板目录可选，并非只有这个实例可见或可引用的私有条目。
2. 超级管理员调用 `setInstanceGamePreset`，传 `pathParams: {id}` 和 `body: {version, gamePresetId}`；传空字符串恢复「通用」。它不改启动配置、不调用节点，也不重启。断线或冲突先用 `getInstance` 核对实际版本和绑定；不要改用整实例编辑或重发同一草稿。
3. 「游戏配置」按新绑定呈现。MCP 的 `getInstanceGameConfigs` 返回该实例预设、文件状态和可读的结构与原文；只读已有文件，单节点和多节点都跟随实例所在节点。含密码或其他凭据的文件请在网页处理，不把其原文送入可能记录会话的 MCP 客户端。
4. `saveInstanceGameConfig` 传实例 `id`、预设 `fileId`、新 `requestId`、读取时的 `presetId`、`presetRevision`、`scopeVersion`、`revision`，以及 `changes: [{id: <editId>, value: <新值>}]`。数字使用字符串表达；原文模式用 `text`，不与 `changes` 同传。有效受配的普通用户可按原文件权限读写，但不能维护预设或修改绑定。按 `getInstanceFileOperation` 的 `pathParams: {id, op}` 查询，`op` 用原 `requestId`；确认 `completed` 后读回目标字段。超时或待核查不重发；版本冲突重新读取，文件保存不自动开服或重启。

**本次交付：** Panel `0.1.10`、SQLite schema `1`、构建 `game-config-mcp-20261217`。只更新 Panel，不改 Agent、插件或数据库结构。独立部署按[独立运行](#独立运行)备份面板数据、核对在途操作，再停止旧程序并用新程序沿用原配置启动。回退换回原程序；不会撤销已经写到节点的文件。下列为独立二进制，不是受管安装包，不直接覆盖系统服务或上传到网页升级入口。

| 平台／架构 | SHA-256 |
| --- | --- |
| [Windows x86_64](../dist/game-config-mcp-20261217/gsm-panel-windows-x86_64.exe) | `bb4ee344e6acf5f34e078aab3da14870a111ca852ffce0d11fe9f9e144508bb2` |
| [Linux x86_64](../dist/game-config-mcp-20261217/gsm-panel-linux-x86_64) | `feafe1a0b7e5b585682603f1e1eb10585a21638c88b1456a58943f36303b4d0c` |

**实测通过（Windows x86_64，DSH `0.3.0-rc.3`）。** 以最终面板二进制、两个独立真实 Agent 节点（既有签名发行的 `file.manager`、`process.native`）和 DSH 自带 MCP 客户端、原生工具执行器，通过回环 Streamable HTTP 实测。先完成单节点用例，再登记第二节点验证正式多节点模式。读取在线指南后，超管创建本地定义并只绑定测试实例 `dc9f2187-82da-45e1-8424-7453347f34a3`；受配用户读取真实 Properties 文件的结构、字段及缺失状态后改公告，断开重连凭原回执 `afa2d27f-6218-40f0-90c6-71d194bad86b` 读到 `completed`。多节点下再改数字字段，原号 `121a2834-33ce-49eb-89b6-53ac77fdef7f` 完成；核对原注释、换行和未编辑字段都保留，第二节点的对照实例及文件不变。旧实例版本和旧文件版本被拒绝；普通用户不能建立定义或绑定，越权及撤权后被拒绝；审计不含文件正文。清除绑定后仍是停止态；隔离进程和数据目录已清理，未改当前 DSH 配置或在役服务。

Go 全量测试、`go vet`、OpenAPI 可重复生成、正式 Web 构建及 Remote 产物检查通过。Linux 为本机交叉构建，未做 Linux 节点、浏览器渲染、受管安装或回退实测；未下载或启动游戏，未发布。

#### 原配置可视化功能与历史制品

内置目录按 MCSManager 固定版本覆盖 23 条文件定义和 87 条类别关联，形成 21 个有文件映射的游戏/核心选项。选定的 8 组使用移植的 1,544 条字段说明，其余 15 个文件定义使用通用结构。来源、修改声明及 Apache-2.0 许可证见 [MCSManager 许可证](../web/public/licenses/MCSManager-LICENSE.txt)，正式面板随网页资源提供 `/licenses/MCSManager-LICENSE.txt`。

**安装、升级和回退。** 面板 `0.1.8`，构建 `game-presets-20261211`，SQLite schema `1`；只更新面板，不更新 Agent、Runner 或插件。把同平台离线包和同批入口放在一起，Windows 双击 `gsm-setup.exe`，Linux 执行 `bash gsm-setup.sh`（systemd、glibc ≥ 2.39），从「从离线包安装 / 更新」只选 `gsm-panel`。未签名的包走本机入口，不用于需要可信签名的网页自升级。更新前核对在途请求并备份面板数据库和游戏配置；新版启动时建立新增表，旧实例默认通用。回退用同一菜单选原兼容离线包；旧面板不会呈现预设，且编辑实例时可能丢弃旧版不识别的绑定字段。回退期间尽量避免编辑已绑定的实例；二进制回退不恢复已写入的游戏文件，需按实际情况恢复文件备份。

**已构建交付，未实测。** Windows 和 Linux 均通过 Go 全量测试、`go vet`、OpenAPI 重生成一致性、两套 TypeScript 检查、217 项前端逻辑测试及 Host/Remote 正式构建。自动化覆盖五种格式的单字段保真、预设和文件并发版本检查、普通用户撤权、MCP 权限/幂等/审计及按原编号核对回执。两套 v3 归档通过正式解析器校验平台、单一面板组件及全部载荷摘要，并核对了载荷内嵌的完整许可证；两平台面板通过 `release-info`，安装器核对架构，Linux 另核对脚本语法、内嵌程序摘要及 glibc 要求。未执行正式安装、回退、真实浏览器键盘/窄屏/HTTP 与 HTTPS 保存或真实节点验证。Vite 仍有既有依赖和体积提示；Linux `npm ci` 报告现用锁文件有 5 项审计告警（1 中、4 高），本轮未变更依赖或验证可达性。

| 平台 / 架构 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [面板离线 ZIP](../dist/game-presets-20261211/releases/release-44e0f4d9c10f6827bf701e9afaa8b27f130d158f7dacc71e2de037a22e77de98/gsmanager-windows-x86_64.zip) | `00fd4f5bf7c3bbaebdc4c4999c4bbed0ae91ef0f0d5cf02dcf07f1367bdc42a1` |
| Windows x86_64 | [同目录安装入口 EXE](../dist/game-presets-20261211/releases/release-44e0f4d9c10f6827bf701e9afaa8b27f130d158f7dacc71e2de037a22e77de98/gsm-setup.exe) | `bea09478791ec31ae4445c4d177a19adb2621853888dd551978a2dcdbf5fe2ca` |
| Linux x86_64 | [面板离线 TAR.GZ](../dist/game-presets-20261211/linux-x86_64/releases/release-789d82ec234b33ee01b1fa5e6ed0dea45b79bd7b48a66acb82507ef4e077535c/gsmanager-linux-x86_64.tar.gz) | `0bab099a1d2bba5a6a72315c740ee51b84680dad726b501060dd89637527b3e4` |
| Linux x86_64 | [同目录安装入口 SH](../dist/game-presets-20261211/linux-x86_64/releases/release-789d82ec234b33ee01b1fa5e6ed0dea45b79bd7b48a66acb82507ef4e077535c/gsm-setup.sh) | `0f65edea124cb772acc22a3431ec33a044497550f51342ce96c8657496d516d6` |

随包说明使用封包前的本文，验证结果及最终摘要在封包后补录。

### 节点端口池与实例连接地址

- 超级管理打开「节点 → 管理 → 端口池与实例连接地址」，分别填写 TCP、UDP 数字范围（1–65535，同组不能重叠）及可选的对外显示主机。主机只填 IP 或域名，不带协议、路径或端口。端口清单按数字分页，显示待分配、分配中、已分配、待核查；TCP 和 UDP 可以使用不同范围。一个数字只归同一节点上的一个实例，即使两个实例使用不同协议也不能共用。节点端口池不是操作系统端口扫描，也不配置防火墙、路由器或公网映射；设置范围前请核对旧原生实例和未纳管程序。
- 创建实例默认不申请端口。启动命令可写 `server --port {gsm_port1}`，这会申请一个 TCP 和 UDP 同号端口；只需单协议时用 `{gsm_port1_tcp}` 或 `{gsm_port1_udp}`。编号独立于实际端口，允许 1–65535，不带前导零。变量换成数字后再按原引号规则拆为程序及参数，不会自动调用 Shell。相同编号的两个专用变量优先同号，没有共同空闲端口时分开；通用变量必须同号。
- Docker 可在各条映射里开启「自动分配宿主端口」，默认关闭。两条自动映射的容器端口相同而协议不同，才会尝试合用一个宿主数字；不可同号时分别分配并提示。相同编号的启动变量可引用自动宿主端口，例如容器 UDP `25565` 使用 `{gsm_port25565_udp}`。手动填入池内数字会登记占用；池外数字沿用手动配置。预览只显示此刻的可用方案，不锁号；最终以保存回执为准。
- 编辑默认保留原分配；移除变量或映射不等于释放。可在编辑窗口写用途、填写替换端口，或在不再引用后勾选释放。配置保存与实例重启仍分别报告；本轮展示的是**已保存配置**，运行中的旧代次可能尚未加载。更换将被其他实例立即使用的端口前，先停原实例并核对游戏已退出。完成可信的实例删除后才释放端口。关闭页面、节点下线或移除不释放；回执未知只查原操作，不重发。移除后按原节点身份重新登记，可在台账核对原记录；不能凭名称认领未知创建或强制把待核查端口改为空闲。
- 实例详情在终端上方（无终端时在详情主区）展示并可复制连接地址。有效受配普通用户只看本实例的地址、协议和用途，看不到节点端口池或配置。主机优先取节点外显主机；未填时用节点接入主机，不带管理端口；节点接入为 `127.0.0.0/8` 或 `::1` 时，网页改用当前访问面板的主机。节点在线但实例停止时仍可查看已保存地址，不代表现在能连接；节点离线时详情只显示离线提示。

**升级和回退：** 本轮仅更新面板 `0.1.8`（构建 `node-ports-20261211`，SQLite schema 1），不升级 Agent、Runner 或插件。新数据库表在启动时自动建立，不改写已有实例定义。把同平台包和入口放在一个目录，Windows 双击 `gsm-setup.exe`，Linux 运行 `bash gsm-setup.sh`（需要 systemd，安装入口使用 glibc 2.39 或更新版），从「从离线包安装 / 更新」只选择 `gsm-panel`；包未签名，不用于需要可信签名的网页面板自升级。更新前核对在途操作并备份面板数据；必须回退到没有端口台账的旧版时，先停止端口变更并保存当前数据备份。旧版不会维护端口归属，回退期间不要编辑依赖端口池的实例或重新发放已有数字；恢复新版本后先核对在途编号和节点实际配置。

**已构建交付，未实测。** 两平台的面板 Go 全量测试、`go vet`、Host/Remote 正式构建及 Remote 产物检查通过。OpenAPI 重生成摘要一致；两套 TypeScript 类型检查和全部 192 项网页逻辑测试通过。临时 SQLite 双连接竞争与缩池回归连续通过 12 次，另覆盖旧数据库、回执未知不重发、已确认的编辑与删除、Docker 绑定错误、HTTP/HTTPS 权限、MCP 和审计。两份 v3 归档通过面板正式解析器核对目标、唯一面板组件和全部载荷摘要；二进制均通过 `release-info`，同时核对了两平台安装入口的架构和 Linux 入口内嵌摘要。Linux 用 npm 11.6.1 对现有锁文件洁净安装；npm 11.19.0 对同一锁文件报告 WASM 可选依赖缺项，本轮未变更依赖或锁文件。未安装、启停任何服务、打开真实浏览器或连接真实 Agent/Docker；前端存在既有构建体积与依赖提示。随包说明取自封包前的本文，最终摘要在封包后补录。

| 平台 / 架构 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [面板离线 ZIP](../dist/node-ports-20261211/windows-x86_64/releases/release-0259e8cebb75b95d9a23c0557fdfb8d80aceafdb3d6462603889d10229598b19/gsmanager-windows-x86_64.zip) | `8f0d9100bc31177f280fa8d519554ba23d7eb06803ff282c543821ccceb39d5d` |
| Windows x86_64 | [同目录安装入口 EXE](../dist/node-ports-20261211/windows-x86_64/releases/release-0259e8cebb75b95d9a23c0557fdfb8d80aceafdb3d6462603889d10229598b19/gsm-setup.exe) | `bea09478791ec31ae4445c4d177a19adb2621853888dd551978a2dcdbf5fe2ca` |
| Linux x86_64 | [面板离线 TAR.GZ](../dist/node-ports-20261211/linux-x86_64/releases/release-74671588772613930c3c78503798e5cd86ef9367925eef925675e3dde5d8c42b/gsmanager-linux-x86_64.tar.gz) | `145e32fb5ad90a03dfc32a76feee02eca65f9121cc94683231f81d1b5d096429` |
| Linux x86_64 | [同目录安装入口 SH](../dist/node-ports-20261211/linux-x86_64/releases/release-74671588772613930c3c78503798e5cd86ef9367925eef925675e3dde5d8c42b/gsm-setup.sh) | `0f65edea124cb772acc22a3431ec33a044497550f51342ce96c8657496d516d6` |

### 2026-12-10 本机凭据恢复与首装监听（Agent 0.8.0 / 面板 0.1.8）

**双平台联合离线包已构建，未实测。** 在「从离线包安装 / 更新」中选择两端或单独选择组件，均使用同目录离线包及安装入口。Windows 双击 EXE；Linux 运行 `bash gsm-setup.sh`（需要 systemd 和 glibc 2.39 或更新）。此包未签名，使用本机可信安装入口；不经要求受信签名的网页自升级入口应用。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [联合离线 ZIP](../dist/credentials-listen-20261210-final/windows-x86_64/releases/release-964f093e015878c49325c8e848a727b278616f3fdfa155daa554e4c3a40dfbc5/gsmanager-windows-x86_64.zip) | `d89a40b7d4da00cefbd601e85023f4e9cb39933fe20597a771ccef7a7afb7b03` |
| Windows x86_64 | [安装入口 EXE](../dist/credentials-listen-20261210-final/windows-x86_64/releases/release-964f093e015878c49325c8e848a727b278616f3fdfa155daa554e4c3a40dfbc5/gsm-setup.exe) | `2654c992ebb5adc9e1b23c0efd61010fa8dbbf8c714528803f7cd1b16094345e` |
| Linux x86_64 | [联合离线 TAR.GZ](../dist/credentials-listen-20261210-final/linux-x86_64/releases/release-7fed043ee3b3ad607998884caa9bdeb7bf602014a28199715b4becc01fb44b6d/gsmanager-linux-x86_64.tar.gz) | `7c41439951511d99788a62b8e3cd3192193e36f82f98ca8edb240b5a4ab49116` |
| Linux x86_64 | [安装入口脚本](../dist/credentials-listen-20261210-final/linux-x86_64/releases/release-7fed043ee3b3ad607998884caa9bdeb7bf602014a28199715b4becc01fb44b6d/gsm-setup.sh) | `366c64017c07b857388b44631f9e61e90774a231d8881e4ad0bf73d1a4838969` |

使用方式与证书配置见下方[首装监听和本机凭据恢复](#首装监听和本机凭据恢复)。完整离线包 v3 清单经面板正式归档解析器核对，目标系统、x86_64 架构、面板 0.1.8/schema 1、Agent 0.8.0 和各载荷 SHA-256 均匹配。

**验证：** Windows `gsm-node-api` 19 项通过、`gsm-setup` 35 项通过（1 项被既有子进程 fixture 忽略）；Linux `gsm-node-api` 17 项、`gsm-setup` 61 项通过（2 项需要 root 和 POSIX ACL 的既有 fixture 忽略）。两平台 Agent/安装器构建通过，身份目录安全与证书/令牌轮换有局部回归测试；前端 TypeScript 检查、137 项测试及 Host/Remote 构建通过。既有 Rust deprecated 警告与 Vite 依赖/体积提示仍存在。未安装或启动服务，未测试真实监听冲突、浏览器信任、证书实际部署或在役节点，因此不声称运行验收通过。

### 首装监听和本机凭据恢复

- 从统一安装入口选择组件后，为本次新装的 Agent 和面板分别设置监听 IP、TCP 端口。默认使用 IPv6 通配地址 `::`（与 `::0` 相同），在双栈支持的系统上同时接受 IPv4 和 IPv6 连接；可显式选择 IPv4 通配地址 `0.0.0.0`，或任一指定的 IPv4/IPv6 地址。默认端口分别为 `4941` 和 `2080`。确认前会试绑实际地址，检查系统占用和同批组件之间的冲突，按提示修改后重试。更新已安装组件时沿用原监听配置。
- 为每个新装组件单独选择监听协议。Agent 默认用 HTTPS 并自动签发自签证书，面板默认用 HTTP。两端均可选 HTTPS 并使用已有证书，此时填写证书目录，支持 `fullchain.pem` 与 `privkey.pem`，或 `cert.pem` 与 `key.pem`。两对都存在时可选择。安装器引用原文件，Linux 上证书和私钥须可由相应的专用服务账号读取。
- 可选填面板或浏览器实际可访问的 Agent 接入地址，例如 `https://node.example:4941`。通配监听且接入地址留空时，发布本机回环地址。其他机器使用节点的实际 IP 或域名。面板从其他机器访问时使用面板主机的实际 IP 或域名及面板端口。
- 本机管理模式选择「重置本机凭据 → 轮换 Agent 连接令牌」可生成新令牌。「重新签发 Agent TLS 证书」可更新 Agent 自动签发的证书及私钥。两项均保留节点编号，一项更新后另一项继续有效。Agent 使用自备证书时，通过「高级设置」换入外部签发的证书。
- 原先运行的 Agent 会重启并核验接入，原先停止的 Agent 可在下次启动后使用新凭据。从管理入口查看新接入信息，在面板「节点」编辑原登记的令牌或证书指纹。节点若已设为维护下线，先恢复，再更新凭据。浏览器直接访问节点时也需信任当前 TLS 证书。
- 本机管理模式选择「重置本机凭据 → 重置面板管理员密码」。输入所选超级管理账号的编号，两次输入新密码（12–128 个字符，终端隐藏输入），按提示可返回。成功后用新密码登录，所选账号的原浏览器会话失效。其他账号和现有 API Key 保持有效。
- 存量安装先用同批入口和离线包更新对应组件，再打开本机管理入口操作。回退二进制时通过相同入口选择原兼容包，存放在数据目录中的新凭据随数据保留。

### 联合安装与本机节点

1. 将本平台的联合离线包与同批安装入口放在同一目录。Windows 双击 `gsm-setup.exe`。Linux x86_64 使用 `bash gsm-setup.sh`，需要 systemd 和 glibc 2.39 或更新。
2. 从「从离线包安装 / 更新」在同一批选择 `gsm-agent` 和 `gsm-panel`。至少一项为新安装时，安装器在两项提交后核对本机 Agent，并将它登记为「本机节点」。登录面板后可从顶栏「节点」查看或改名。已有同编号的登记保留原设置。
3. 如安装器报告登记未完成，组件安装结果仍有效。先登录面板查看「节点」，确认缺少本机节点后，再使用安装器「高级设置」提供的接入信息手动登记。若 Agent 处于停止状态，先通过安装入口启动 Agent。
4. 已选插件中，示例默认安装但不启用，其余新装插件默认启用；更新保留原启停设置。Linux 文件管理须先授权目录；Agent 首装可在安装时授权，已有 Agent 可通过「更新运行环境」配置后启用。Linux Docker 需要可核实的 Engine 访问权限；若首装需要新增 Docker 组权限，安装器会请求确认。未授权时不会自动扩大宿主权限。
5. 更新或回退时，用目标制品和同批安装入口选中需要切换的组件。原节点登记和插件启停设置保存在各自数据目录中。可从面板「节点」移除登记，或从节点插件管理单独禁用插件。

**2026-12-10 早期双平台完整套件：** Agent `0.8.0`、面板 `0.1.8`（数据库 schema 1）、调试客户端 `0.1.0` 和该平台全部插件；Linux 还含 `process.docker 0.2.1` 及独立文件执行器 `0.1.0`。两套均为 v3 未签名离线包，仅从本机安装入口应用，不用于需要受信签名的面板自升级。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [完整离线 ZIP](../dist/完整包/windows-x86_64/gsmanager-windows-x86_64.zip) | `6a94d4a871c150f5b9129fa6e1372b24021b10293521b3401f03d0f5e359d438` |
| Windows x86_64 | [安装入口](../dist/完整包/windows-x86_64/gsm-setup.exe) | `1de901d5c0c51770292fcb666f1043badb519758c0921c5ab0d0e0a1a95beccf` |
| Linux x86_64 | [完整离线 TAR.GZ](../dist/完整包/linux-x86_64/gsmanager-linux-x86_64.tar.gz) | `39327f0db75dfeb703ac842fe2a331b3345734e4b7b3cdd857973ad8a6768551` |
| Linux x86_64 | [安装入口](../dist/完整包/linux-x86_64/gsm-setup.sh) | `515ebb6a98ba949a9e6ccd070dda72e52c9ac5180912a5501eed2fcd8f1bb757` |

**已构建交付，未实测。** 正式解析器核对两端 v3 清单、Windows 9 项和 Linux 11 项组件及全部载荷摘要。核对插件默认值、Windows x86_64 安装入口、Linux 入口的脚本语法与内嵌程序摘要。面板 Windows Go 全量测试、Linux 定向测试及两端 `go vet` 通过；前端 Host/Remote 构建和类型检查、137 项逻辑测试通过。安装工具 `gsm-setup` Windows 28 项、Linux 55 项通过，另有 1／2 项既有夹具忽略；`gsm-dev-run` 两平台各 19 项通过。本机节点登记通过临时 SQLite 和 TLS gRPC 夹具验证，未运行真实安装、服务、浏览器或改动现有节点。

Docker 实例可[配置停止命令](#docker-实例停止命令)；需要新版面板与节点的 `process.docker` 插件，不需要更新 Agent 本体。下方历史离线套件不包含新的停止命令。实例文件管理仍要求节点启用支持实例作用域的 `file.manager`，Linux 同时需要兼容的文件执行器。

### Docker 实例停止命令

1. 更新面板，以及 Docker 节点上的 `process.docker`；不需要更新 Agent 本体。确认原实例控制任务已收尾再更新或回退插件。
2. 超级管理打开「实例列表 → Docker 实例 → 编辑实例」，填写可选的「停止命令」，例如 Minecraft 填 `stop`；创建 Docker 实例时也能设置。保存后下一次正常停机即可使用，不需要重建容器。需要恢复以前的 Docker 停机方式，清空并保存即可。
3. 面板把命令发给**原容器主进程的终端**，自动用回车提交；它不是宿主 Shell 命令，也不会另外进容器开 Shell。停止、重启、保存并重启、到期及删除前的正常停机均沿用该命令。确认原代次确实退出后才结束停机；超时会报失败，不自动强杀或继续启动、删除；需要强停时，由有权用户在等待期间点「立即终止」。看到回执不明时只查原操作编号，不重复发送命令。
4. 旧插件未声明能力时，现有命令仍可保留或清空，不能新增或修改为另一条命令；配置了命令就不会静默改为发信号。到期操作因旧插件等待时，更新插件可继续原停机；如要取消等待并改命令，先调整到期策略，再编辑。若必须回退到不支持本功能的旧面板，先清空并保存 Docker 停止命令或另行安排按游戏命令停机；旧面板不会执行它。命令只对超级管理回显，不写业务审计。

**面板 `0.1.8` 本次构建：** 把所在平台的面板离线包和同批安装入口放在同一目录；Windows 双击入口，Linux 使用 `bash gsm-setup.sh`（glibc 2.39 或更新）。从「从离线包安装 / 更新」只选 `gsm-panel`，保留现有配置和数据库。已装 `0.1.8` 的机器可按摘要识别「同版本、不同构建」并更新。离线包未用正式发行密钥签名，不通过需要受信签名的面板自升级入口应用。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [面板离线包](../dist/docker-stop-20261209/windows-x86_64/gsmanager-windows-x86_64.zip) | `e7a2025a19e03cb5e69fae6ad165006145d474eb8c54e466a2d22a5be902ac8d` |
| Windows x86_64 | [安装入口](../dist/docker-stop-20261209/windows-x86_64/gsm-setup.exe) | `6be075ccfc047bb24bd558671f755a3940df5f73c62687aeda525cbdf4ab4790` |
| Linux x86_64 | [面板离线包](../dist/docker-stop-20261209/linux-x86_64/gsmanager-linux-x86_64.tar.gz) | `cd95aed2cbdb3ebfc52581b473303c9c94b6f886814ddcec2064e077f64953e8` |
| Linux x86_64 | [安装入口](../dist/docker-stop-20261209/linux-x86_64/gsm-setup.sh) | `65fbcb78557ae8133aea0bb8c79249f5d93a827ef902bbe13f6d8ee893ed671b` |

**Docker 节点 `process.docker 0.2.1`：** Linux x86_64 独立包，要求 Agent `0.8.0` 或更新、IPC 1；Worker 要求 glibc 2.34，随附安装入口要求 glibc 2.39。可从「设置 → 升级/安装插件」上传独立包，选择符合节点维护策略的目标；也可在节点将两件文件放同目录，执行 `bash gsm-setup.sh`，从「从离线包安装 / 更新」只选择 `process.docker`。不含 Agent 本体，不连带更新面板或其他插件。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Linux x86_64 | [Docker 独立插件包](../../GSM-agent/target/delivery/process-docker-0.2.1/linux-x86_64/process-docker-0.2.1-linux-x86_64.tar.gz) | `7b568aead9491806fb011d4ad6a6fd892b93e86d7f82d6ff4d4ad39f947b9756` |
| Linux x86_64 | [插件同目录安装入口](../../GSM-agent/target/delivery/process-docker-0.2.1/linux-x86_64/gsm-setup.sh) | `bfccf619a32ace84403be69d0f3bdbeb94fd0ad0b72e78dec7e0a2c81b913f33` |

**验证：已构建交付，未运行实测。** 三个归档均通过面板正式解析器的清单及载荷核对。两平台面板的 Go 全量测试和静态检查通过；OpenAPI 重生成一致，两套 TypeScript 类型检查、129 项前端逻辑与契约测试通过。Linux Docker 插件 42 项局部自动化测试通过，覆盖模拟 Engine 的命令只写一次、原代次真实状态核对、等待超时、不明回执不重发以及显式强停。未安装、未部署、未在真实浏览器或 Docker Engine 上停机或重启游戏。

### 历史 Linux 完整离线套件（2026-12-09）

Linux x86_64，要求 systemd 和 glibc 2.39 或更新。联合包清单 v3，包含 Agent `0.8.0`（源码 `743ea40`）、调试客户端 `0.1.0`、面板 `0.1.8`（源码 `073b860`，数据库 schema 1）、全部 7 个 Linux x86_64 插件及静态文件执行器 `0.1.0`。

| 文件 | SHA-256 |
| --- | --- |
| [完整离线 TAR.GZ](../dist/linux-full-20261209/linux-x86_64/gsmanager-linux-x86_64.tar.gz) | `52b93d668efb6f8e697bc7b124482a4a4a934b8b0944be39a7d81a4a9e9efca9` |
| [同目录安装入口](../dist/linux-full-20261209/linux-x86_64/gsm-setup.sh) | `11eb82566eabcedb05778f69c9c76d3fa11b79c2b0f4e1dcb43f1b5a6a637f90` |

两件文件放同一个目录，运行 `bash gsm-setup.sh`，不手工解压。首装按需选择 Agent、面板或两者；存量使用菜单 `4. 从离线包安装 / 更新`，只选需要更新的组件。升级前备份面板数据库和业务数据；需回退时先核对在途操作，再通过同批旧入口和原兼容离线包恢复相应组件，不用卸载代替回退。该包未签名，仅用于本机离线入口，不用于需受信签名的网页面板自升级。当前原生 Runner 异常退出后遗留状态可能阻塞全停和 Agent 卸载，本次只打包，不修复该问题。

**已构建交付，未实测。** 核对了 11 个组件、23 个载荷 SHA-256、ELF 架构、glibc 需求和安装脚本内嵌程序，且取回的两件文件与构建端摘要一致。面板 Host、Remote 构建完成；使用开始打包时的已提交快照，不包含并行开发中的工作树改动，构建未修改源码或依赖锁文件。运行依赖审计仍报 `dompurify` 高危和 `monaco-editor` 中危告警，未在本轮升级依赖或验证可达性。未安装、启停服务、走浏览器或改动在役节点。

### 实例文件管理

1. 从「实例列表」打开一个实例，在实例自己的侧栏点 **文件管理 ›**。超级管理和未到期、已分配此实例的普通用户均可用；不会打开新标签页。窗口的「工作目录」是该实例保存的宿主目录，不是节点授权根、Docker 容器内目录或其他挂载。目录不可核实时请检查实例配置、插件状态及 Linux 宿主授权；若目录对象被同名替换，请让管理员核对并重新保存工作目录。与其他无权访问的实例共用或重叠的目录，普通用户不能在这里打开；请分别设置工作目录。
2. 点击目录条目可进入目录；用路径导航返回。右键或条目末尾的操作按钮可复制、剪切、重命名、下载、删除和处理归档。新版节点可使用[多选、批量操作和冲突处理](#多选批量操作和冲突处理)。操作按实例内相对路径执行，不跨实例、不静默覆盖同名目标。删除目录包含其中内容，不进回收站；确认前请核对名称。
3. 文本文件使用随面板本地发布的 VS Code Monaco Editor，不加载 CDN。文本须为 UTF-8，编辑上限 256 KiB；不适合在线编辑的文件请下载。保存会检查读取时的版本；工作目录换代或文件已修改时，不把旧草稿覆盖到新目标。可压缩为 ZIP、7Z、TAR、TAR.GZ；也可解压 TAR.XZ、TAR.BZ2、GZ、RAR。
4. 上传、下载直接连接原节点，不经面板转发。浏览器必须能访问节点；HTTPS 面板不把传输降级为 HTTP，且浏览器须信任节点实际 HTTPS 证书。下载的完成回执只表示节点已发送，是否写入本机请看浏览器。权限撤销后不再新签发或续租直传；失联时节点短租约到期关闭未完成的传输，已经发布的文件不会撤回。操作或传输断开后，按原编号查询或刷新目录核对，不要直接重复提交。本窗口不开放通过节点从任意 URL 离线下载。Windows 文本保存若出现发布结果未知且原路径异常，先停止编辑和重试；管理员可在目标父目录用节点本机工具核对 `.gsm-stage-*` 暂存项以及原文件，不要批量清理暂存项。

文件窗口的目录限制不等同于游戏进程隔离。普通用户可以修改该实例的游戏文件、配置和模组；请只把实例分配给可信用户，不要让不同信任级别共用游戏运行账号的敏感数据。文件操作审计不记录文本、宿主绝对路径或直传票据。

#### 多选、批量操作和冲突处理

- **多选。** 网格和列表都可勾选文件及目录；`Ctrl`（macOS 为 `Cmd`）加点击可追加或取消选中，`Shift` 加点击可按当前可见顺序选中连续范围。全选只作用于当前已加载且可见的条目。选中两项或更多时，右侧的单项预览和操作隐藏。选好后可批量复制、剪切、删除、压缩或解压，单次最多 64 项；压缩按条目生成各自的压缩包。剪切后在同一实例的目标目录粘贴，只有确认已移动的条目才从剪切板移除。
- **解压目标。** 留空时使用去掉归档后缀的包名作为子目录名。填写 `./` 时，内容直接解到文件窗口当前目录。填写 `mods` 或 `data/mods` 时，内容直接解到对应相对目录。使用多级路径时须先建好它的父目录。压缩包本身包含的目录结构照常保留。
- **同名冲突。** 粘贴、解压和上传先核对目标，再对显示的具体路径选择「替换」或「跳过」。勾选「对本批剩余冲突执行相同操作」只在当前批次有效。不自动覆盖；目标变化时需重新核对。同名目录在解压和上传时可合并，保留不冲突的原内容；无法安全替换的目录、类型不匹配或不受支持的条目不得覆盖。跳过移动项不删除源，跳过上传项不签票，解压不删除压缩包。
- **上传。** 可多选文件、选取文件夹或将文件和文件夹拖入窗口。可分多次选入同一份清单，每批最多 100 个文件，超出时先压缩再上传。目录只计入清单的 2,000 项总条目上限。受浏览器支持情况影响，空目录可能只能通过拖放添加。目录被其他类型对象阻挡且选择跳过时，其下文件也会跳过。任务中心为整次上传显示一条「批量上传文件」，上传进度中可核对每个文件的结果。已经确认的成功项会保留。
- **核对与旧节点。** 单节点和多节点均使用实例原登记的节点。连接中断后，按原批次编号和子回执核对，再决定是否需要重传。若并发写入抢占同名路径，原件可能留在节点的隔离目录中，应由管理员按原编号和目标路径核对。旧节点支持将多文件逐个传输归入同一批次，目录上传及冲突预检取决于节点能力。MCP 先读 `readMCPGuide`，用 `listInstanceFiles` 查作用域，`createInstanceFileUploadBatch` 和 `finishInstanceFileUploadBatch` 管理批次提交，`getInstanceFileOperation` 查原批次，`getInstanceFileTransfer` 查原文件传输。

##### 文件管理修订独立程序（2026-12-19）

Panel `0.1.11`，SQLite schema `1`，构建标识 `file-manager-20261219`。独立面板更新前先核对在途批次并备份数据目录。停止旧程序后，用对应平台的新程序沿用原配置和数据目录启动。回退前同样先核对在途批次，再换回上一兼容独立程序。配置入口见[独立运行](#独立运行)。本次交付独立程序，受管安装仍通过兼容的签名更新包更新。

| 平台 | 独立面板 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [面板 EXE](../dist/file-manager-20261219/gsm-panel-windows-amd64.exe) | `0cdac6d68419a4453e5a91f11250885ff503c81bd84e974669853e98818a574d` |
| Linux x86_64 | [面板可执行程序](../dist/file-manager-20261219/gsm-panel-linux-amd64) | `5f6b39a0dcb657455a2a44584c509cc63983f5e8933058b80f42029b42c7b5da` |

**已构建交付，未实测。** 前端类型检查、582 项逻辑测试、Host/Remote 正式构建、Go 全量测试和 `go vet` 通过。并发签票、关闭批次与任务卡同步回归连续通过 20 轮，覆盖单节点转多节点后仍按原实例路由。MCP 夹具验证按原号查询、撤权与审计。Windows 通过 `release-info`，Linux 为本机交叉构建。两份程序均逐字节核对了 50 个内嵌网页资源。浏览器交互和真实节点上传、解压留待验收。

##### 既有文件管理离线交付（2026-12-18）

两平台含 Panel `0.1.11`（SQLite schema `1`）和 `file.manager 0.2.1`，Linux 另含 `gsm-file-executor 0.1.1`。不含 Agent 本体，不更换所有者信任。两平台增量及 Linux 独立文件组合均按既有所有者公钥复验了签名和全部载荷；公钥 SHA-256 指纹为 `572b5c821632d050485c123ba8deb18d109445d033fb90cc7804e7024b645e64`。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [签名增量 ZIP](../../dist/file-batch-20261218/windows/gsmanager-windows-x86_64.zip) | `210593626e727f3b5972eff0420c5291a74d26ad58018d13b435988a959aaba0` |
| Windows x86_64 | [安装入口](../../dist/file-batch-20261218/windows/gsm-setup.exe) | `5465f69c7d515e28e63a9eede334446955a08bb5d26939060d879d09a3ae8e67` |
| Linux x86_64 | [签名增量 TAR.GZ](../../dist/file-batch-20261218/linux/gsmanager-linux-x86_64.tar.gz) | `481318bc2b2b6785d2dd8e95d568f9202ce85066ea9bffb92a2331b6298cc199` |
| Linux x86_64 | [安装入口](../../dist/file-batch-20261218/linux/gsm-setup.sh) | `6ba23e538b7c09cc40c4d10cb63df40dca603d5b2563a5a0087fcfabfdb0cfda` |
| Linux x86_64 | [独立文件组件组合](../../dist/file-batch-20261218/linux/node/file-components-linux-x86_64.tar.gz) | `f08d0e0a3a10b3302f08caf6d8b05bc32232acd134016c2e23fc0fcd2f1c5645` |
| Windows x86_64 | [独立 Panel 程序](../dist/file-batch-20261218/windows/gsm-panel.exe) | `977aa782d5fd4ffe9b37d9ee60d4639d98489be2d8a5d23d98994b4e079ab2a9` |
| Linux x86_64 | [独立 Panel 程序](../dist/file-batch-20261218/linux/gsm-panel) | `11aa6654daeda4cb5fca8f4ef2c311bbdef799df1b24579f39309e95db4286d1` |

1. **更新前**等在途文件任务结束，保留原兼容包并备份面板数据库和业务文件。增量包与同平台入口放在同一目录，不解包；Windows 双击入口，Linux 执行 `bash ./gsm-setup.sh`。
2. **Linux 已授权节点**若尚未使用本批执行器，先走「更新运行环境 → 文件管理目录授权 → 从离线包更新现有文件执行器（保留当前授权）」，选择同一增量包。如果该机器同时安装了 Panel，先选「Agent 节点运行环境」。这一步短暂中断文件执行器，保留授权根和代次。独立组合不需要放进离线更新目录；如另用于网页更新节点，节点必须已信任该归档的精确摘要。
3. **更新组件**从「从离线包安装 / 更新组件」选择相应的面板和节点文件管理组件；分开部署的面板和节点分别更新。只更新面板不会给旧节点开启批量能力。标准部署锁定的 Agent 不接受本批插件或执行器增量，须用含兼容 Agent 本体的完整签名套件；标准部署的 Panel 可独立用同目录的本批签名包离线更新。独立 Panel 程序只用于[独立运行](#独立运行)，不直接覆盖受管安装。
4. **回退**先按原编号核清在途操作，再用上一个兼容签名包及配套入口恢复相应组件；Linux 在原授权下同步回退对应执行器。不要以卸载代替回退。回退不会撤销已经写入的文件。

**已构建交付，未实测。** Web 类型检查、566 项自动化测试、Host/Remote 构建通过。Go 全量测试、`go vet` 通过，含 REST/MCP 权限及原号查证、单/多节点绑定和 SQLite 并发回归。Windows 节点 26 项测试通过，Linux 节点测试代码通过交叉编译检查，未在 Linux 运行。已独立核对最终签名、SHA-256 和归档内 Panel 与独立程序字节一致。未运行真实浏览器、安装入口或在役节点，未发布。

**早期文件窗口验证记录：** Go 全量测试和 `go vet` 通过，核对了 REST/OpenAPI、实例文件归属与撤权、持久操作不重放、直传票据与原节点匹配、同源和业务审计；前端两套类型检查和 57 项相关测试通过（含 6 项文件管理逻辑）。该次未构建面板、未运行真实浏览器或部署；生产环境 Monaco Worker、实际直传、安装和更新流程仍待负责人验收。

#### Agent 文件组件离线包

两平台离线包均已构建、未部署或做正式更新实测。Windows x86_64 包仅含 `file.manager 0.2.0`；Linux x86_64 包另含静态 `gsm-file-executor 0.1.0`。Agent 本体及公共协议不需要升级。节点定向自动化 Windows 20/20、Linux 19/19 通过。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [离线 ZIP](../../GSM-agent/target/delivery/instance-files-20261209/windows/gsm-agent-windows-x86_64.zip) | `9c024e7c54c25e0f72264b08c689611afe5fa5309c10aea237b985384ec5c7c8` |
| Windows x86_64 | [安装入口](../../GSM-agent/target/delivery/instance-files-20261209/windows/gsm-setup.exe) | `1de3dd3c3ec5be05e2459723c98a20507ad1fa270faa8a7e610f33e6c6a6bd6c` |
| Linux x86_64 | [离线 TAR.GZ](../../GSM-agent/target/delivery/instance-files-20261209/linux/gsm-agent-linux-x86_64.tar.gz) | `e8e44589ac1efda4546d48058ee9c5ddcabe0f55b8098d3fd1fd74cccc31e224` |
| Linux x86_64 | [安装入口](../../GSM-agent/target/delivery/instance-files-20261209/linux/gsm-setup.sh) | `f0faef2119962e951a8316fb85363d7533e6c838febf188e747545576e096dc9` |

把对应平台的包和入口放在同一目录。先等在途文件任务结束，再从安装入口选择「从离线包安装 / 更新」，更新并启用 `file.manager`。已授权的 Linux 节点还须在「更新运行环境 → 文件管理授权 → 更新现有文件执行器（保留授权）」选择本次离线包。Windows 双击入口，Linux 运行 `bash gsm-setup.sh`；无需手工解包或更新 Agent 本体。回退时同样先核对在途任务，用原配套离线包恢复文件插件和 Linux 执行器；旧组件恢复后，本轮面板文件窗口会因不兼容而拒绝操作，不会改用旧的绝对路径接口。

### 实例列表与运行管理

- 顶栏「实例列表」对两种角色开放。超级管理可以查看节点实例；普通用户只看到未到期且分给自己的实例。节点离线时，在列表中保留已有的最后观测时间，详情只显示离线提示；不要据此推断进程已停止。实例名称可以重复；核查、授权和调度看编号，不按名称认领。
- 实例列表可按**状态**和**节点**筛选，与关键词搜索叠加（同时满足）。筛选由服务端执行，分页、「匹配 N 个实例」和上方四张统计卡都只算筛选后的结果；改变筛选会回到第 1 页并清空已勾选的实例。状态每个实例只属于一项：运行中、已停止（含已退出）、启动中 / 停止中、未知 / 异常（节点没有给出可识别的进程状态，不当作已停止）、创建中、删除中、节点离线、部署中、部署失败；节点离线优先于创建、删除和部署，离线实例不按之前的运行状态归类。节点下拉只列出你有权访问的实例所在的节点，普通用户看不到未分配给自己的节点；只有一个节点时（单节点部署，或只有一个节点上有实例）不显示节点下拉。节点按稳定编号筛选，不按名称。没有结果时提示当前生效的条件，并可「清除全部条件」。接口为 `GET /api/v1/instances?status=…&nodeId=…`，未知的状态值返回 400，不存在或无权的节点编号返回空列表。
- 超级管理选择「创建实例」，依次选择目标节点、运行方式、工作目录、运行配置和分配策略，最后确认。前四步取消不会创建目录或启动游戏。原生普通进程没有网页终端；原生 PTY 有终端但无资源采样；Docker 使用节点本机镜像，容器内的工作目录另填。节点未提供的方式或字段不能使用。限额可否实际实施由 Runner/Engine 在保存或启动时确认。
- 原生普通进程、PTY 和 Docker 都只填一个「启动命令」，例如 `java -Xms1G -Xmx2G -jar server.jar nogui`。路径或参数包含空格时用单引号或双引号括住，`''` 表示空参数。后端只拆分成程序和参数，不自动解释管道、重定向或变量。需要 Shell 时显式写它，例如 `/bin/sh -c 'cd /data && exec java -jar server.jar nogui'`。原生必须填写；Docker 留空使用镜像默认命令，填写时替换镜像 `CMD`，不替换 `ENTRYPOINT`。已有配置会合成为一条命令回显，无需迁移节点定义；升级请同时更新面板前后端。
- Docker 选好工作目录后，在数据挂载中把工作目录添加为挂载，容器内目标另填。例如 Linux 节点授权 `/root/Code/test` 时，文件视图里的 `/game` 在保存时会由节点核对为宿主绝对路径 `/root/Code/test/game`；挂载目标 `/data` 不变。若需要从该目录启动游戏，单独把容器内工作目录设为 `/data`。其他手填挂载来源仍按宿主绝对路径处理。旧实例若把 `/game` 存成了宿主来源，在「编辑实例 → 浏览远端目录」重新选择已有目录，移除错误挂载、将工作目录挂到原容器目标，再保存，无需删除重建。选择已有目录会取消「提交时创建目录」。旧节点无法核实目录映射时，可直接填写已存在的宿主绝对路径。
- 目录预览是节点的文件视图，不是面板本地目录。超级管理可从「实例列表 → 节点目录起点」为指定节点设置建议值；这与创建草稿独立。节点已生成建议目录时，向导会自动将「起点/唯一子目录」填入工作目录，不依赖节点的文件管理能力，也不会在填入时创建。支持目录绑定时，默认勾选「提交时创建」；不支持时，建议仍会填入，但要改填已存在的宿主绝对路径，或恢复节点的目录能力后再使用建议路径。手填已有绝对路径不使其成为面板可清理的目录。创建成功不会自动开机。创建中断请先查**原操作编号**：目录可能已创建，定义可能已保存；不要按相同名称重新创建或直接删除目录。
- 进入实例详情可操作游戏电源。原生「通用控制台（PTY）」未填写停止命令时，点「停止」会强制结束原运行，可能丢失未保存进度；已填写则发送该命令并按终端的回车方式提交。例如只填 `stop` 即可，已有的行尾换行也会转换，不用重新保存。旧页面若仍提示手动换行，以面板后端行为为准。重启仍走正常停止、核实退出、启动已保存配置，不是重启 Agent。「立即终止」只接受仍在等待正常退出的原代次。管理员可在「编辑实例」选择仅保存或保存并重启。若配置已保存但停机失败，请先核对原操作，不要重复保存。
- PTY 和 Docker 的网页终端按实际容器宽高自动调整，新建和编辑都不需要填写行列。未打开网页时，底层 PTY 仍按节点原有规则启动，不把该启动尺寸当作网页尺寸。停止后，留在当前详情页即可滚动、复制已收到的输出；终端变为只读，开启新一轮运行会清空上一轮屏幕。离开或刷新不会保留该页面的历史，本轮不新增停机日志归档；节点没有采集到的内容也不会补造。连接慢时，长按产生的重复按键不会积压；未发送或未确认的输入不会自动重放。
- PTY 和 Docker 终端接回原运行，不另开宿主 Shell；重连可能提示历史缺口。普通进程与 Docker 的资源订阅只跟随前台详情；首帧缺 CPU 差值不等于零。网络和块 I/O 是累计字节，不是磁盘容量。资源历史不落盘。操作审计不记录按键、终端输出或环境变量值。
- 「分配实例」可选多个普通用户、一个共享截止时刻和可选自动删除延迟。撤销一名用户只关闭其访问。到期后立即拒绝普通用户；面板调度器正常停机，无需浏览器在线。若面板已停或节点失联，不能保证准点物理停机，恢复后按最新策略核对。续期不自动开机。
- 手动删除默认**保留数据**。检查节点、实例、成员及路径清单，等待至少 3 秒后手动确认；勾选「彻底删除」才会追加按原身份清理独占数据。Docker 若无法保证保留已有可写层，会拒绝仅删定义。如果提示节点未提供 `instance.deleteKeepData` 或 `instance.deleteOwned`，在「节点」的插件页核对该 Linux 节点当前加载的 `process.docker`；更新到发布对应能力的插件后关闭弹窗并重新预览。不要为了绕过能力报错而勾选「彻底删除」。到期自动删除默认关闭；勾选后按截止时刻加设定天数（默认 7 天）执行彻底删除。共享挂载、镜像及既有外部目录不删。原任务未知、目录换根或被替换时，请按原操作查看未清对象；并非列表消失就已删完。

#### 实例定时任务（2026-12-11）

**2026-12-15 修正定时任务完成状态。** 单次计划或次数耗尽的计划在最后一次执行结束、没有其他在途执行时，同步释放计划名和配额。列表和详情从同一份数据库快照读取计划状态与最近一次执行。仍在等待回执的任务继续占用配额。跳过不扣次，编辑后的新计划不受旧执行收尾影响。升级前若执行记录已结束但计划尚未标记完成，面板后台会按原规则补齐，无需手动重发。

本地独立面板 `0.1.8`（`schedule-20261215`）无需升级节点或迁移数据库。按[独立运行](#独立运行)在隔离目录验证，回退时换回原程序和备份。开发版未注入发行公钥，不用于覆盖受管安装。双平台自动化检查通过，未做浏览器及真实节点验收。

| 平台 | 本地文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [独立面板](../dist/schedule-20261215/gsm-panel-windows-amd64.exe) | `d07cfe2ce9728fe0b46933f5c2d2f146e6af114ad3e6fbeb0b65e59867ca53ed` |
| Linux x86_64 | [独立面板](../dist/schedule-20261215/gsm-panel-linux-amd64) | `4ffb9b711cf0401d9efa3ff5fd069bd61f863b64c7bea4c6f9e8756f899df077` |

1. 从「实例列表 → 实例详情 → 定时任务」打开列表。超级管理和仍有权访问该实例的普通用户均可新建、编辑、刷新和确认删除。打开「执行记录」可查看每步结果和原任务编号。
2. 新建时填写名称、触发条件和剩余次数。每实例最多 8 个未结束的计划，计划名称在本实例内唯一，每个计划按顺序执行 1–10 步。重复规则可留空表示不限。间隔最短 3 秒，从保存生效后等一个完整间隔。每周可选多天，指定日期可选仅一次或每年。日历规则使用表单显示的 IANA 时区。夏令时跳过不存在的时刻，重复时刻取较早的一次。
3. 动作支持延迟、发送命令、正常停止、开启、重启和终止。「终止」可能丢失未保存进度。「停止 → 延迟 → 终止」只在本轮正常停止仍等待原代次退出时强停。已停止时设置「重启」可直接开启。延迟期间可人工操作，运行代次变化后会结束剩余步骤。
4. PTY 和 Docker 将命令送入当前运行的主终端，单独输入 `^c` 等同 Ctrl+C。普通原生实例需由超级管理在「编辑实例」启用「受管 stdin」，下次启动才生效。节点确认已接受输入或完整写入后，可到游戏查看实际执行结果。部分写入、回执不明时保留原编号，面板不会重发本次输入。
5. 面板后台负责触发，关闭浏览器后计划照常运行。离线、维护、面板停机错过的时点及实例忙导致的跳过会留下记录，次数保留。实际开始一轮后扣一次。授权失效后，由仍有权的用户核对规则并重新保存。编辑或删除后，已派发的步骤仍按原编号核对。每计划保留最近 100 条已结束的记录以及在途、待核查记录。

REST 使用浏览器会话及同源校验。支持 `/api/v1/instances/{id}/schedules` 列表和新建，`/{scheduleId}` 读取、更新和删除，`/{scheduleId}/runs` 查询执行记录。新建按 `requestId` 幂等，更新和删除提交当前 `version`。MCP 使用对应的六个 `operationId` 和所属账号的 API Key。Cron 通过接口保存，支持五或六字段的范围、列表、步长和星期/月别名。五字段在第 0 秒触发，六字段拒绝通配秒，表达式不支持 `L/W/#` 或描述符。界面可查看现有 Cron 规则或换为表单规则。详见 [OpenAPI 契约](../api/openapi.json)。

**面板 `0.1.8`，构建标识 `instance-schedules-20261211`，SQLite schema `1`。** 独立安装按下文首次初始化。已有独立面板先核对在途操作、停旧进程并备份数据，再用新程序启动原数据目录。回退独立程序使用相同流程，回退后旧面板无法执行本轮计划。受管面板使用相应离线包或签名升级包，按原管理入口更新。[独立运行](#独立运行) · [统一离线安装和管理](#统一离线安装和管理)

| 平台 | 面板独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Windows EXE](../dist/instance-schedules-20261211/gsm-panel-windows-amd64.exe) | `a645c66deb66878b4e0add97e26e4dc357c8a311e00b9640d05bc71f5a63bad8` |
| Linux x86_64 | [Linux 可执行文件](../dist/instance-schedules-20261211/gsm-panel-linux-amd64) | `7948a5b96dc0fa8676697179d15604ae3fe726960970c861de745caaed666bf1` |

**节点插件**要求 Agent `0.8.0` 或兼容版本。Windows 和 Linux 都含 `process.native 0.3.2`，Linux 另含 `process.docker 0.2.3`。Linux 按 glibc 2.28 目标交叉构建。归档是无发行签名的插件包，已有 Agent 可从配套入口的「4. 从离线包安装 / 更新组件」选所需插件。每行的归档和入口放在同一目录，Windows 双击入口，Linux 执行 `bash gsm-setup.sh`。节点已有适用的发行信任策略时，也可从「设置 → 升级/安装插件」预检并按页面能力操作。

| 平台 | 离线插件包及 SHA-256 | 同目录安装入口及 SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [ZIP](../../GSM-agent/dist/instance-schedule-agent-20261211/windows-x86_64/gsm-agent-windows-x86_64.zip) `e929943e88aa9935ff1e9ec141fc02a6c02c632ffbbf8e7c584340540ac82f17` | [EXE](../../GSM-agent/dist/instance-schedule-agent-20261211/windows-x86_64/gsm-setup.exe) `666495869d11816f36595d66f5b891738b0811584fa95febcd8a0c4dd3c2e667` |
| Linux x86_64 | [TAR.GZ](../../GSM-agent/dist/instance-schedule-agent-20261211/linux-x86_64/gsm-agent-linux-x86_64.tar.gz) `2cb5191d5558be56e59534de05186612c28740e1bdb2ed51534622d0bb7fd3b2` | [安装脚本](../../GSM-agent/dist/instance-schedule-agent-20261211/linux-x86_64/gsm-setup.sh) `9cd68027fbbfbbc24dbfd7baaccf0d610b5fa5db456865670634fa9e0fa6c231` |

如果面板仍报告旧原生 Runner，先结束该节点的活动原生实例和 PTY 会话，再通过安装入口「2 → 2」退出空闲 Runner，随后用「2 → 1」启动 Agent。原生实例重新开启后核对受管 stdin 能力。回退前核对在途任务和依赖新版能力的计划，使用配套旧包和入口恢复相应插件。旧 Runner 无法提供本轮新增的原生命令输入和直接终止。[节点更新说明](../../GSM-agent/docs/usage.md#update)

**已构建交付，运行待验收。** Go 全量测试和 `go vet`、前端类型检查和 178 项测试通过，Host/Remote 已构建。Windows 面板通过 `release-info`，两平台二进制已核对架构。Windows 原生插件 52 项测试通过，4 项既有测试忽略。Linux 原生和 Docker 插件完成静态检查、测试程序交叉编译链接和离线包校验。Windows/Linux 浏览器、最终制品安装与升级、Linux 插件测试执行及游戏节点实测仍待验证。

#### 实例事件管理（2026-12-11）

在「实例列表 → 实例详情 → 事件管理」配置崩溃重启和随 Agent 自启动，查看最近动作与熔断状态。面板通过节点能力识别旧插件或旧 Runner。对应提交为 [Panel `db9f220`](https://github.com/GSManagerXZ/GSM-panel/commit/db9f22055b84479b195bee68498718fc8a00165b) 和 [Agent `eab3960`](https://github.com/GSManagerXZ/GSM-agent/commit/eab3960321c7a8189ba62467c928367443a17973)。

##### Linux x86_64 事件策略保存修正版

节点加载 `process.docker 0.2.1` 或 `process.native 0.3.0` 后，面板保存事件策略仍可能返回 500。插件收到 Protobuf `Struct` 转换出的浮点表示，例如 `3.0`，旧版会拒绝将它读成整数，策略因此未写入。若之前收到保存失败，先重新打开「事件管理」读回当前配置。

修正版独立插件包含 `process.docker 0.2.2` 和 `process.native 0.3.1`，要求 Agent `>=0.8.0`、IPC 1。配套本机入口要求 glibc `>=2.39`。Docker 实例如 MC Java 只需选择 `process.docker`。

| 文件 | SHA-256 |
| --- | --- |
| [Linux x86_64 插件包](../../GSM-agent/target/delivery/instance-events-save-linux-20261211/gsm-agent-linux-x86_64.tar.gz) | `82f45c4a04e01bc901e49c8bc81b37abdc0bb4c039654c3f2444c3e32ae3cc74` |
| [同批安装脚本](../../GSM-agent/target/delivery/instance-events-save-linux-20261211/gsm-setup.sh) | `ac184567cfad1c58f54f8d659507bb0380db435bd4d4f533bd9a9836681b826f` |

节点允许未签名的独立插件包时，从「设置 → 升级/安装插件」上传并选择插件和节点。本机更新时把两件文件放在同一目录，运行 `bash gsm-setup.sh`，从菜单 **4. 从离线包安装 / 更新组件** 选所需插件。更新成功后重新打开事件管理，保存一次，再打开核对策略。需要回退时，先核对在途操作，再用配套的旧包和安装入口恢复目标插件。回退到旧版会再次出现该保存兼容问题。

**已构建交付，网页和在役节点更新待验收。** Linux 两插件定向测试共 106 项通过。最终载荷在隔离环境验证了 Struct 数值经 Worker IPC 后的策略保存、读回、非法值拒绝，以及旧 Worker 回读新版保存的整数状态。面板正式解析器已核对归档摘要和插件分类。

##### 首次发布的框架与插件制品

初版 Windows 与 Linux 均含 Agent `0.8.0` 和 `process.native` `0.3.0`，其中原生 Worker 和 Runner 共用插件二进制。初版 Linux 另含 `process.docker` `0.2.1`，套件需要 glibc 2.39 或更新版本。

| 平台 | 内容 | 离线包及 SHA-256 | 同目录安装入口及 SHA-256 |
| --- | --- | --- | --- |
| Windows x86_64 | Agent 框架 | [ZIP](../../GSM-agent/.gsm-dev/delivery/instance-events-eab3960/windows/framework/gsm-agent-windows-x86_64.zip) `79f5c8105fb85f51fc3c304db85f02c2050b8233faee0a5af5b46169ce42049b` | [EXE](../../GSM-agent/.gsm-dev/delivery/instance-events-eab3960/windows/framework/gsm-setup.exe) `eaa77602c0a0aa4d394ec377e1afa44fbec7b1c470e1a17ade55b235e05b2df8` |
| Windows x86_64 | 原生进程插件 | [ZIP](../../GSM-agent/.gsm-dev/delivery/instance-events-eab3960/windows/plugins/gsm-agent-windows-x86_64.zip) `f52c3fae650143bc6d35ffbd8d095b4d188c45b06135e6f491f19a697fa32f10` | [EXE](../../GSM-agent/.gsm-dev/delivery/instance-events-eab3960/windows/plugins/gsm-setup.exe) `5533cf21d1418cc9915fe62b828af707f05dc78d11e9ac20e0c10c12da2134b1` |
| Linux x86_64 | Agent 框架 | [TAR.GZ](../../GSM-agent/.gsm-dev/delivery/instance-events-eab3960/linux/framework/gsm-agent-linux-x86_64.tar.gz) `86f99058b38d531419db7d7448e1a71c631c0eaba83ffdb9cd152c11de2485f7` | [安装脚本](../../GSM-agent/.gsm-dev/delivery/instance-events-eab3960/linux/framework/gsm-setup.sh) `8ad5f3637ca50888556c9fc1caa5694767a019f633a799667af4aa660c99e1cd` |
| Linux x86_64 | 原生进程及 Docker 插件 | [TAR.GZ](../../GSM-agent/.gsm-dev/delivery/instance-events-eab3960/linux/plugins/gsm-agent-linux-x86_64.tar.gz) `1f30063657b2243f5ee351d21360c9f3515267f5dac9b3771cd633c2545141e3` | [安装脚本](../../GSM-agent/.gsm-dev/delivery/instance-events-eab3960/linux/plugins/gsm-setup.sh) `453059bafe7a4cf6dfe3dec11e956d13a743bf762fd7afc662171158a7bca420` |

每行的两件文件放在同一目录，框架和插件各用自己的目录。Windows 双击入口，Linux 执行 `bash gsm-setup.sh`。从菜单 **4** 先安装或更新框架，再安装或更新所需插件。若仍提示旧原生 Runner 不支持事件策略，安排维护窗口，结束该节点的活动原生实例和 PTY 会话，再用安装菜单 **2 → 2** 退出空闲旧 Runner，随后用 **2 → 1** 启动 Agent。回退前先关闭要回退实例的事件策略并核对当前运行，再从原配套离线包恢复组件。安装菜单详见[节点更新说明](../../GSM-agent/docs/usage.md#update)。

双平台采用 Rust 1.94.0 和仓库开发菜单构建，共核对 4 个归档、14 项载荷摘要、Windows PE 和 Linux ELF 架构及安装入口内嵌摘要。离线包无发行签名。此次只构建 Agent 侧，未重跑自动化测试、正式安装、升级或实例事件实测。GitHub 合并时两边均无平台 CI 检查记录，PR 描述中的测试结果为作者报告。

#### Linux Docker 停止中立即终止

在实例详情点「停止」后，如果容器仍在等待退出，原按钮会切换成「立即终止」。从实例列表提交的单条或批量操作遵循相同规则。Docker 正在停机时，即使镜像列表暂时读不到，也不会因此把强停按钮置灰。节点必须已加载支持此动作的 `process.docker`；如果容器已退出、运行代次变更或没有可核对的原停止任务，不会派发强停。强停可能丢失未保存的进度；已受理并不等于已退出，以原停止任务为准，不要重复提交。

**面板 `0.1.8` 修正版（构建基线 `1c2655e`，schema 1 不变），已构建交付，未实测。** 节点已有 `instance.forceStop` 时，只需更新面板，不必重装 Agent、重载 Docker 插件或修改游戏配置。以下是独立程序，不是受管安装包；按[独立运行](#独立运行)更新或回退，先核对在途任务、停旧面板、备份数据，再用对应程序启动原数据目录。不要直接覆盖受管安装。

| 平台 / 架构 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Windows EXE](../dist/docker-force-stop-20261210/gsm-panel-windows-amd64.exe) | `42a3fc980302502205e2392f1411bf2f6722849a751a8eb9a6be487614b4a3d5` |
| Linux x86_64 | [Linux 可执行文件](../dist/docker-force-stop-20261210/gsm-panel-linux-amd64) | `224c6589c45bc01610f5a58d8335390a26a0b0029c17c1a33332b949a779ddfa` |

自动化夹具覆盖镜像查询忙时仍能强停、插件缺少兼容动作时不派发、单条和批量不等原任务查询、运行代次不符时拒绝、按原回执确认。Go 全量测试和 `go vet` 通过，Host/Remote 已重建，Windows 通过 `release-info` 自检，Linux 为交叉构建并核对目标架构。未部署，未操作真实 Docker 容器或浏览器。

#### 批量电源操作

1. 在「实例列表」勾选当前页的实例，再选择「批量开启」「批量停止」「批量重启」或「批量立即终止」。每次最多 50 个，可以包含不同节点；翻页或刷新会清空选择。确认对话框列出本批所有目标。「批量立即终止」仅在所选实例均显示可立即终止时可点，可能丢失未保存进度；服务端仍会逐个复核原运行代次。普通用户只能操作分配给自己的未到期实例。
2. 每次提交在任务中心只显示 **一条任务**。结果窗口逐个显示已完成、失败或待核查等状态。关掉窗口只停止本页轮询，不取消后台任务。离开页面后，可从任务详情的「进度说明」取得批次号，再到「实例列表 → 查询已有批次」查回逐项结果。
3. 整批显示失败时，其他实例仍可能已经完成，不会自动回滚。回执不明时先按原批次号查询；不要重新提交整批。仅在已核实某项未执行且处理了失败原因后，再单独操作该实例。

**SQLite 并发修正版，已构建交付、未实测。** 面板 `0.1.8`，数据库 schema 1 不变。同步任务卡片时先等 SQLite 写锁，再读取并更新原任务，避免与实例回执并发写入时触发 `SQLITE_BUSY`。无需更新 Agent 或手工改库；若原批次仍待核查，请用原批次号查询，不要重新提交。

| 平台 / 架构 | 修正版独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Windows EXE](../dist/instance-power-sqlite-fix-20261210/gsm-panel-windows-amd64.exe) | `482017c9b06c084a075ecd792031131d362995213f25a32d469503ac0f0583be` |
| Linux x86_64 | [Linux 可执行文件](../dist/instance-power-sqlite-fix-20261210/gsm-panel-linux-amd64) | `0e316b4181a6187b2c0a434b2eb1dd051e637e6acac86389e34312aa67cccd5e` |

按[独立运行](#独立运行)更新：先核对在途批次、备份面板数据，停止旧面板后，用对应平台的新程序启动原数据目录。回退同样先核对在途批次，再恢复原程序；早于批量功能的面板不读取批次聚合任务。独立程序不是受管安装包，不用于直接覆盖受管安装。并发回归在修正前复现同一条错误，修正后连续通过 10 次；存储、实例、节点升级、HTTP 服务相关测试及静态检查通过。Windows 通过 `release-info` 自检，Linux 为交叉构建，未部署或操作真实节点。

**历史制品（已由上述修正版替代）：** 面板 `0.1.8` 初版批量电源构建（基线 `7f40919`，数据库 schema 1）。

| 平台 / 架构 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Windows EXE](../dist/instance-power-batch-20261210/gsm-panel-windows-amd64.exe) | `8fad2bd2640c4239c4f8817188b02417f9e0d7bb3bca81bc3c9361bd737260a9` |
| Linux x86_64 | [Linux 可执行文件](../dist/instance-power-batch-20261210/gsm-panel-linux-amd64) | `52b6d1b3e7cb8e248d928d0fc4e1fc2a8835cf30afadf8adf7341aace00ba566` |

Go 全量测试、`go vet`、OpenAPI 生成核对、前端两套类型检查及 146 项前端测试通过；Host/Remote 构建成功。夹具覆盖跨节点受理、单任务聚合、部分失败、撤权、原代次、原回执恢复及不重发。Windows 已执行不启动服务器的 `release-info` 自检；Linux 为交叉构建并核对架构，未运行。未部署、未更新安装包，未在实际浏览器或节点执行启停。

**回执不明时怎么处理：** 超级管理先刷新「实例列表」，再从原实例查看操作编号和各步骤。对原生或 Docker 实例的手动停止，面板向原节点重新核实同代次已退出后自动解除「待核查」占用，不补发停止；Docker 仍报告停止中或未知时不解锁；如果原操作是重启且停机回执仍不明，面板取消后续开机，确认已退出后可手动点「开启」。编辑保存超时时，面板可用同一节点、提供方和实例编号，核对下一配置版本、名称、方式和完整配置摘要；完全匹配才确认保存，不会补发保存或自动重启。若操作只到了建目录、尚未发送保存，实例保存标为失败，原目录仍保留。创建已发出却没有可信实例编号时，即使清单中有同名项，也不认领、不发布分配。如果原定义已删除，但下一项清理明确还没派发，恢复原文件授权、原目录对象并消除共享后，调度器会重新核对；原会话或策略仍有效才继续。若定义在面板外消失，或已受理的清理可能只执行了一部分，面板在节点仍登记时保留关联；不要直接改库解锁或另发删除。若显式移除节点，面板不再跟踪旧操作，但不能据此判定节点已清理。

**回退注意：** 升级前备份面板数据和游戏数据。旧面板不执行这些到期策略，也不能接管未完成的实例操作；回退前先核对在途操作并安排到期停机。旧面板可能仍会以实例或待核实任务为由拒绝移除，换回新版处理，不要手工改库。回退面板版本不会恢复已被移除的节点登记或实例分配。不要在节点仍在使用新状态时覆盖为旧快照，也不要在面板之外并发启停同一受管实例。

**本轮源码验证：** 面板 `go test -mod=readonly -count=1 ./...` 和 `go vet -mod=readonly ./...` 均通过。覆盖正式 HTTP 路由、Cookie/Origin 与临时 SQLite 的授权及审计、两种 WebSocket 的协议、可控时钟到期、强停与重启的原代次，以及删除回执丢失、目录被替换或共享时不误删。14 项新增 REST/WS 操作已核对 OpenAPI。前端两套 TypeScript 类型检查通过；全部 96 项前端逻辑与契约测试通过，其中 34 项针对实例列表、向导和详情，含两类保存/重启回执、按运行代次选择终端或资源、删除预览乱序。未部署面板、未启动真实节点或浏览器，也未验证 Windows 游戏、Linux cgroup、Docker Engine 或安装升级流程；这些仍待负责人在隔离环境验收。本次「启动命令」与 Docker 挂载路径修复也仅交源码。Go 全量测试、`go vet`、OpenAPI 重生成、两套 TypeScript 类型检查及全部 98 项前端测试通过，其中 36 项覆盖实例创建、编辑和详情。新增用例核对引号、空参数、旧配置回显、授权代次，以及 `/game` 从面板保存到 Agent 时使用并回显宿主绝对路径；使用的是节点夹具，不代表 Linux Docker Engine 实测。未更新已有制品。

**建议目录排查：** 对本机开发面板登记的 Linux 节点只读查询能力清单，确认 `file.manager 0.2.0` 已启用，但相关动作只有 `file.list`，没有发布目录绑定、建目录和条件清理动作。未安装、重载或修改任何节点。面板同时修正了节点编号的两种 UUID 表示形式导致能力或目录回执被误判的问题；不匹配的节点身份、授权代次或目录对象仍会被拒绝。目录能力与回执的 Go 测试、静态检查及实例接口回归通过；两套 TypeScript 类型检查和 38 项实例向导、详情测试通过，新增用例覆盖无绑定能力也预填、保留手输和预览值，以及不提交尚未创建的建议目录。本次仅交付面板源码，未重新打包、部署、走浏览器或在真实节点创建、清理目录。

**终端修复验证：** 实例、节点契约、实时流相关 Go 包测试与静态检查通过，另核对了实例 API 契约。两套前端 TypeScript 类型检查和 40 项实例详情、终端与向导局部测试通过。未在真实浏览器或节点上操作；停机尾部、窗口缩放和弱连接下的长按键待负责人实测。本轮仍只交面板源码，不重新打包或更新 Agent。

### 节点管理与选点升级

- 超级管理从顶栏进入「节点」，填写名称和节点安装入口提供的 HTTP(S) 地址、令牌及适用的 TLS 指纹。首次连接记录稳定节点 ID；编辑接入参数必须核对同一节点，留空令牌保留原值。令牌不从 API 返回；面板数据目录和备份含可用于登录节点的机密，需以面板服务账户权限保护。HTTP 节点连接需显式选择，不会从 HTTPS 自动降级。
- 「下线」仅断开本面板，重启面板后仍保持下线，不停止 Agent、插件或游戏。恢复后重新核验身份；原凭据失效时，先显式恢复（会显示离线），再修改接入参数。插件按实际清单管理；强停只针对选定 Worker 代次，配置保存遇版本冲突应先读取新版本，不覆盖其他人的修改。
- **移除节点：** 超级管理在「节点」列表或详情点「移除」并确认。节点离线、有实例、操作或升级未结，都不阻止移除。面板清除保存的接入凭据、实例登记与分配、到期策略和目录起点；保留审计及原操作/批次编号，不再继续调度或对账。Agent、插件、游戏及节点数据不受移除操作影响；已派发的远端任务可能继续。重新登记可发现节点上仍存在的实例，普通用户分配和到期策略须重新设置。需要重新提交操作时，先在节点核对原任务，避免重复执行。
- **移除节点修订的验证：** 面板 Go 全量测试、静态检查、前端类型检查和 112 项前端测试通过。只修改面板源码，不发安装包，不需要更新 Agent；未部署或操作现有节点。
- 「设置 → 升级/安装插件」先预检 ZIP 或 TAR.GZ，预检通过不等于已安装或升级。含 `gsm-agent` 的归档可单独选择节点升级 Agent 本体；含 `gsm-panel` 的归档仍独立确认面板自升级。两者不会连带更新插件。
- **安装或升级独立插件。** 上传不含 Agent 本体或 Linux 文件执行器的插件包，勾选需要的插件，或全选可用插件。再逐台勾选目标节点，或全选可用节点。节点默认不选，每台须适用于完整的插件选择，分别显示「安装」「升级」或「安装及升级」。确认后按每台节点的[传输设置](#节点升级包经面板代理上传)上传一次原压缩包，节点一次准备和应用所选插件。发行包中的未选插件不会随装。插件状态与原确认不符时，请刷新节点并重新确认。首装遵循清单默认启用状态，升级保留现有启用状态。
- **Windows x86_64 文件插件：** 原版 Windows ZIP 只有 `file.manager`，从同一页选择 Windows 节点安装或升级。不要求 Linux 文件授权或执行器，也不重启 Agent。其他平台节点不会被选中。Linux 的文件插件与执行器组合只在已有组件且授权有效的节点更新，首次安装走节点本机入口；Linux `process.native` 首次配置 Runner 也走本机入口。
- **Linux x86_64 文件组件组合：** 节点初次启用网页组合更新时，先用本轮节点维护套件从本机菜单 `4. 从离线包安装 / 更新` 只更新 `gsm-agent`，再用同一入口选择 `9. 更新运行环境 → 4. 节点远程更新执行器`，保留已有文件授权。此步骤是存量节点一次性启用维护能力，不是每次网页升插件时更换 Agent。随后上传原版 Linux TAR.GZ，不要拆包或剔除载荷。在「节点文件组件组合升级」勾选具有组合维护能力且已有文件授权的节点。两项都已是目标构建时不重启；实际更新会短暂停止并重启原 Agent 管理服务，文件操作和管理连接短暂中断，不换 Agent 本体，不停游戏、Runner 或容器。不更新面板或其他组件。一台失败不撤销其他节点。若节点提示不具备维护能力或暂时无法核实授权，先从节点本机安装入口检查，不要改用插件单项绕过。其他含执行器的归档继续走 [Agent 文件组件离线步骤](#agent-文件组件离线包)。
- 节点必须符合平台、包维护策略及所选组件的更新条件。使用代理时由面板核实 Agent 的传输配置和证书；使用直连时，HTTPS 面板不能向 HTTP 节点直传，浏览器还须信任 Agent 的 HTTPS 证书。两种方式均不自动切换或降级协议。
- **恢复待上传的批次。** 确认后离开页面或换浏览器，用原发起账号打开「设置 → 升级/安装插件 → 我的在途批次」，点原批次的「继续上传」。浏览器需要时会请你重选原压缩包，校验 SHA-256 后继续尚未领票的目标。已领票的目标按原上传号或任务号核对。尚未领取票据的目标在确认后保留 30 分钟，过期后转为「未提交」并释放节点占用。如需更新该节点，可重新预检和确认。
- **查看结果和回退。** 同一批次按节点列出原回执。首装成功显示「已安装」。Linux 文件组件组合须两项均已应用或同时无需更新才算完成，两项均恢复时显示「已回退」。「待核查」时按原批次查回执。回退面板前先备份数据并等在途批次结束。回退插件前核实原任务已结束，再用兼容的原插件包。Linux 文件执行器从本机入口回退。确认首装任务已结束后，可在「节点」插件管理中按需卸载。

**批量选择与恢复上传 `0.1.8+node-batch.1`（2026-12-11）**

本人节点任务的详情也可点「前往升级页续传」。开发环境按[开发入口](#开发入口)重启面板后端和前端，沿用原工作区数据。若使用独立程序，按[独立运行](#独立运行)操作。替换前停止面板并备份原数据，启动时沿用原配置和数据目录。受管安装继续走统一安装更新入口。本次制品是独立程序。

| 平台 | 独立程序 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [下载](../dist/node-plugin-batch-20261211/gsm-panel-windows-amd64.exe) | `c6de6e1f1b015d816a146354585ccfe8ad7770ae5ef1e1057ff9c8c677ac085e` |
| Linux x86_64 | [下载](../dist/node-plugin-batch-20261211/gsm-panel-linux-amd64) | `e7b121c0caa03be8b1e0879ab70027678d789f4e64d28da8b695299e46c87eef` |

**已构建交付，未实测。** Go 全量测试、静态检查、OpenAPI 重生成一致性、两套前端类型检查、161 项前端测试及 Host/Remote 构建通过。夹具覆盖并发重复确认、两节点部分首装意图、从持久批次恢复、安装状态变化、错包及回执不完整、已领票不重发。Windows 独立程序报告 schema 1、升级协议 1。Linux 程序为交叉构建。浏览器直传、真实节点应用和受管部署待运行验收。

**既有选点安装源码验证：** 面板后端定向测试和静态检查通过，覆盖同一批次的安装与升级、状态变化拒绝、原任务对账、权限与审计。现有 Windows ZIP 和 Linux TAR.GZ 原包的预检分类未变。前端两套 TypeScript 类型检查、50 项升级与 OpenAPI 局部测试通过。该次只交付面板源码，真实浏览器直传和节点首装未实测。

**历史 Linux 节点维护套件（Agent `0.8.0` / API `1.8`，仅 Agent 本体）：** 请把[节点维护离线 TAR.GZ](../../GSM-agent/target/delivery/file-bundle-maintenance-20261209/linux/gsm-agent-linux-x86_64.tar.gz) 与[对应安装入口 SH](../../GSM-agent/target/delivery/file-bundle-maintenance-20261209/linux/gsm-setup.sh) 放在同一目录，SHA-256 分别为 `f3d713628edda6d43b8a91507d76b1e33edb30d335a6c2cd8b5a6cb95029400f` 与 `2ef65c1b895a051172da9c32801f8a748d2594c115e7482d15ba28318413f20b`。该 Linux x86_64 构建要求 glibc 2.39 或更新，不含文件插件、文件执行器或面板。维护器仅认可本次原 Linux 组合包摘要 `e8e44589ac1efda4546d48058ee9c5ddcabe0f55b8098d3fd1fd74cccc31e224`；不要把节点维护套件误当成要在网页上传的文件组件包。出现「待核查」时，先查询原批次；节点确有未完事务时可通过同一入口菜单 `8` 恢复，切勿另发升级或手动解除启动保护。

**本轮面板 `0.1.8+file-bundle.1`（Windows / Linux x86_64，仅面板）：** 将面板所在平台的离线包和同批入口放同目录，运行入口并从菜单 `4. 从离线包安装 / 更新` 只选择 `gsm-panel`；保留现有数据库与配置。Windows 双击 EXE；Linux 运行 `bash gsm-setup.sh`（入口要求 glibc 2.39 或更新）。这批面板包未签名，不走需受信签名的网页「面板自升级」。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [面板离线 ZIP](../dist/file-bundle-20261209/windows-x86_64/gsmanager-windows-x86_64.zip) | `8d683c047a062749eb1f2961972be5d391056b9668aeacb6295b18fed73ea405` |
| Windows x86_64 | [安装入口 EXE](../dist/file-bundle-20261209/windows-x86_64/gsm-setup.exe) | `2f0fe7f831666ca5c7bea23f9ba8e81036b07609801d3ceb6c164169a89ea076` |
| Linux x86_64 | [面板离线 TAR.GZ](../dist/file-bundle-20261209/linux-x86_64/gsmanager-linux-x86_64.tar.gz) | `474504be0adac66aba61ec3d2f6aa4a850f6025fb2f8e813dabb0ff53b79bf41` |
| Linux x86_64 | [安装入口 SH](../dist/file-bundle-20261209/linux-x86_64/gsm-setup.sh) | `dfe7202e627ec1bb928df5e405bad958375f850e1fe9f64f1e3b6b5081a6a227` |

**本轮验证：已构建交付，未实机验收。** 正式解析器用原 Windows ZIP、原 Linux TAR.GZ 校验清单及载荷，面板回归覆盖平台互斥、旧节点和错包拒绝、单插件与组合批次、部分回执及断线不重放；双平台 Go 全量测试和 `go vet`、两份接口绑定重生成、前端类型检查及 112 项测试通过（其中 38 项系统升级），双端 Host/Remote 构建通过。节点相关局部测试 Linux 118 项、Windows 108 项通过；用最终 Agent ELF 在隔离状态目录核对离线预检、文件插件切换和旧条目恢复，未运行 Agent 或 Worker 服务。三个交付包已核对清单、逐项载荷与整包摘要；Linux Panel 与 Agent 入口分别核对自解包摘要和所内置的原组合包信任摘要。尚未实测正式浏览器直传、实际系统服务切换、断电恢复和运行中游戏连续性；未部署或启停在役节点。

**历史面板插件选点构建 `0.1.8+plugin-upgrade.1`：** Windows / Linux x86_64 仅面板离线包，不支持 Linux 文件组件组合升级。将本平台包和安装入口放在同一目录，在面板所在机器运行入口，选「从离线包安装 / 更新」中的 `gsm-panel`，保留面板数据；不更换 Agent。此本地构建未用正式发布私钥签名，不可通过需要可信签名的「面板自升级」直接应用。只用于隔离验证，不代为安装或远程更新节点。现有实例文件编辑器的 `monaco-editor` 间接依赖 `dompurify`；依赖审计报告 1 项高危和 1 项中危运行依赖告警。本轮未改变依赖锁定，也未验证面板调用是否触发受影响路径；正式部署前应单独处理该依赖风险。

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [面板离线 ZIP](../dist/node-plugin-upgrade-20261209/windows-x86_64/gsmanager-windows-x86_64.zip) | `3f129c566905dce0024aeed7b985ab52a9539d9bc0686071c730e02aa41b4de6` |
| Windows x86_64 | [安装入口 EXE](../dist/node-plugin-upgrade-20261209/windows-x86_64/gsm-setup.exe) | `bbc2b70042aa13c3c35bb147ec76ea0fd1d1bff028604be20f55bbd951c344e1` |
| Linux x86_64 | [面板离线 TAR.GZ](../dist/node-plugin-upgrade-20261209/linux-x86_64/gsmanager-linux-x86_64.tar.gz) | `9bdbf1dd4f520b3bf4d861a6e59d7ed98b83cdadc321f1a0df4cf2f44dc7605b` |
| Linux x86_64 | [安装入口 SH](../dist/node-plugin-upgrade-20261209/linux-x86_64/gsm-setup.sh) | `99074f4bf71ef8732951d2575f67c39e8db16598ffd9a12f4278efe274509c8d` |

**插件选点验证：已构建交付，未实测。** 两平台的面板与嵌入前端均已构建，最终包通过正式面板解析器的载荷和清单校验，二进制报告 schema 1、面板升级协议 1。Windows 与 Linux 的 Go 全量测试及 `go vet`、OpenAPI 重生成一致性、两套前端类型检查和 109 项逻辑测试均通过（其中 35 项系统升级、11 项 OpenAPI）。使用夹具验证选点、组件绑定、错误回执和断连不重放；读取用户的 Linux 组合包和同批 Windows 插件包均通过预检。没有启动面板或操作真实节点，浏览器选点、直传、插件切换及安装回退待隔离验收。随包说明取自封包前的本文，最终制品摘要在封包后补录。

**既有 Agent 选点验证：** Go 全量测试与静态检查通过；OpenAPI 连续两次生成一致；前端类型检查与节点、升级、契约测试共 62 项通过。未使用真实节点、安装入口或浏览器做运行验收。真实直传、Agent 构建切换、游戏连续性及混合包的隔离验收仍待负责人执行。

<a id="instance-agent-prerequisites"></a>

### 实例管理的 Agent 接线前提

此前的节点接线轮只交 Agent 能力；本次面板实例管理复用同一契约，不要求为此重编节点。对应[第 5 节接线契约](development.md#5-接线依据与-agent-缺口)；以已核对节点的动态能力为准，不以版本号代替探测。

- 将本平台离线包与同批安装入口放在同一目录。Windows 双击入口，Linux 执行 `bash gsm-setup.sh`。按现有安装入口选 Agent 和所需插件：`process.native`、`file.manager`，Linux 可选 `process.docker`。不要用旧包或仅更新 Agent 本体来验证这批插件能力。
- 更新原生插件不强停运行中的 Runner 或游戏。若 `instance.controlCapabilities` 仍报告不支持新停止控制，先排空原运行，再按安装入口重载 `process.native`；重新查询后才启用新操作。兼容客户端仍可使用原有接口，不把它们当作新停止语义。
- 在「节点」的插件页核对实际加载的 `file.manager`。若只有 `file.list`、没有 `file.directoryCapabilities` 或 `file.createBoundDirectory`，通过同批统一安装入口的「从离线包安装 / 更新」只选择 `file.manager`；仅更新 Agent 本体不会补上这些动作。不要只看版本号，旧构建也可能显示 `0.2.0`。Linux 已授权的节点若仍使用旧执行器，先让文件任务收尾，再在统一入口选「更新运行环境 → 文件管理授权 → 更新现有文件执行器（保留授权）」，选同目录兼容包。切换仅影响文件操作；核验失败尝试还原旧程序和监听状态。重新查询 `file.directoryCapabilities`；没有 `bindingVersion=1` 时不启用向导建目录或按原目录身份自动清理。换根后旧绑定不可重放。
- 核对清理结果时，卷归属不明、已存在的 Docker 可写层无法保留、路径换根或对象被替换都不是成功。先查原任务和未清对象，再决定如何恢复，不重发未知操作。Docker 若出现停止回执不明，不直接用旧插件或启动同一容器来绕过；先核对 Engine、原完整容器 ID 和可能在途的控制。不要在面板使用期间直接从外部同时启停其管理的同一容器。

<a id="linux-file-traversal"></a>

#### Linux：修复实例目录的遍历权限

若节点已有 `bindingVersion=1`，但创建实例目录时仍因无法遍历宿主授权目录而报 `Permission denied`，在节点上执行新版入口 `bash gsm-setup.sh`，选择 **9. 更新运行环境 → 2. 文件管理授权 → 4. 修复当前授权的目录遍历权限**，确认后回面板重试。只修权限不用离线包、重装 Agent 或更新文件插件；不改变授权根与代次，不重启 Agent、文件执行器或游戏。

若上一版修复入口提示「systemd 服务登记不再匹配本次操作参数」，请换用下方修订版脚本，不要改回旧监听地址或重装。上一版误用初装登记核对当前网络配置，报错发生在写权限之前；修订版用已核对的当前 systemd 单元和实际服务账号继续验证。

首装授权、设置或换根时，安装器会自动为 Agent 服务账号补齐授权根及必要上级的遍历权限（`x`），不递归，不额外授予目录列举、写入或其他账号权限。换根、撤销或卸载会清理可核实的安装器自管权限，仍被其他授权使用的共同祖先继续保留。文件系统不支持 ACL、管理员已改动条目或路径已被替换时，按报错路径核对后重试；安装器不会覆盖管理员现有 ACL，也不会用 `chmod` 放宽所有人权限。

**已授权且遍历正常，仍报「目录未创建」时：** 若节点的详细错误为 `file identity or revision changed`，且旧静态文件执行器对同一目录回 `birth: null`，应更换执行器而不是再次放宽权限。先让文件任务收尾；将下方入口和同批新离线包放在同一目录，运行 `bash gsm-setup.sh`，选择 **9. 更新运行环境 → 2. 文件管理授权 → 3. 更新现有文件执行器（保留授权）**。不需要更新 Agent 或已具备目录能力的文件插件，不改变授权根、代次或 ACL；只短暂中断文件执行器。如核验失败，安装器尝试还原旧执行器及监听状态。回面板用新的创建请求重试；Linux 的建议起点应是授权范围内的宿主绝对目录，不要把文件视图 `/` 当成宿主目录。

**当前制品：Linux x86_64，Agent 0.8.0、安装器 0.1.0，基于 `5825457`，构建 `05c81ebe`，替代 `98f8d3a6` 的离线包。** 入口脚本本身没有改动。两端统一从已打开的目录句柄读取创建时间，仍核对设备号、inode、创建时间和授权代次。首装或更新执行器时需同目录离线包；本地套件不用于要求正式发布者验签的远程升级。

| 文件 | SHA-256 |
| --- | --- |
| [Linux 安装入口](../../GSM-agent/target/delivery/directory-proof/linux/gsm-setup.sh) | `09f34c08151c6265a415efd2fe758c3d892d92a265ff636c1822409af6b3392f` |
| [Linux x86_64 离线包](../../GSM-agent/target/delivery/directory-proof/linux/gsm-agent-linux-x86_64.tar.gz) | `ddbdbf118a409601ab76cf01e69339cc93d4bc4e83b34c81c23404036329c5b5` |

**验证：已构建交付，隔离 Linux/systemd 实测通过。** 在一套客体中用早期入口首装，授权根及上级均为 `0700`；从正式菜单切换监听端口和 HTTPS→明文 HTTP 后，`20c509a0` 的菜单 9→2→4 复现原报错，未写权限。用修订脚本在无离线包的目录执行同一菜单并重复一次，服务账号可以遍历而不能列举、写入；Agent、文件执行器和 socket 的运行代次、已登记的授权代次及目录对象均未变。另一套干净客体用最终同批入口和离线包从正式菜单首装，确认授权后无需另选修复，权限已生效。49 项 Linux 安装器测试和 2 项隔离 ACL 回归通过；22 项清单载荷及两个交付文件摘要已核对。两套客体和测试目录已清理；未修改在役节点，未实测面板新建实例。

**目录证明修复验证（`05c81ebe`）：** 用旧套件在隔离 systemd 客体首装并授权，确认 ACL 已生效却仍能复现真实 gRPC 解析和创建的身份冲突。用最终制品经菜单 9→2→3 只更新执行器后，Agent PID、运行代次、授权根及代次、ACL 账本和目录对象不变，旧 Worker 已可解析、创建由服务账号拥有且可写的目录。另一套隔离客体使用最终制品首装，同样通过。两套均验证了拒绝同名覆盖、拒绝错误创建时间的持久清理任务、接受原证明的条件清理。GNU 和 musl 各通过 6 项文件访问测试，文件插件 4 项测试通过，22 项归档载荷及交付文件摘要已核对，隔离客体及构建目录已清理。未在役部署或走面板实例保存流程。

**历史制品：Agent 0.8.0，基于 `567da31` 的节点接线构建；不含安装器自动遍历权限修复。** 以下是可用于面板开发的本机离线制品，未使用正式发布私钥签名，不用于要求正式发布者验签的远程升级。

| 平台 | 同批文件 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Agent 离线 ZIP](../../GSM-agent/target/delivery/instance-agent/windows/gsm-agent-windows-x86_64.zip) | `e127e9d91dd0b5ef38e08eb617f98396fecd38ca69de2d0b0ad0abf0993f9861` |
| Windows x86_64 | [安装入口 EXE](../../GSM-agent/target/delivery/instance-agent/windows/gsm-setup.exe) | `8ce6109b3eb24f635c074043ba4f1d1c6edf16c7ee5b705c13a8800802b0d115` |
| Linux x86_64 | [Agent 离线 TAR.GZ](../../GSM-agent/target/delivery/instance-agent/linux/gsm-agent-linux-x86_64.tar.gz) | `a9dd235d09994b5b037842da428c55e5d1887301a3bd45eb432eae490e70e143` |
| Linux x86_64 | [安装入口 SH](../../GSM-agent/target/delivery/instance-agent/linux/gsm-setup.sh) | `c61a154d91b48eecaad26775c433aa7b2f712808e4b1fe60f5ee1d9338fc564d` |

**验证：已构建交付，未做正式运行实测。** Windows 定向 Rust 测试 85 项通过，5 项既有隔离夹具保持忽略；Linux 134 项通过。覆盖 Windows Worker 接口、跨节点清理拒绝、目录替换不误删、旧 Docker 参数摘要兼容、模拟 Engine 在正常停止等待期间收到强停，以及 Linux 临时原生进程仅在匹配代次被强停。Windows 19 项、Linux 22 项归档清单文件摘要与目标平台已核对。没有执行新安装入口、应用到现有节点或用真实 Docker Engine、浏览器、Windows 游戏做联调；升级回退、环境切换及正式运行留待负责人验收。

### 历史测试包（0.1.8 面板自升级）

本轮每个平台提供一个 `0.1.8` 起始包及同批安装入口，以及一个不同构建的 `0.1.8+upgrade-test.1` 候选包。两者业务源码一致，构建标识不同，分别使用本轮该平台专用测试发行私钥签名；测试公钥不用于正式部署。候选包在单独目录，不与安装入口和起始包混放。下表的外层测试套件用于下载和解压，不是网页要上传的归档；包内说明使用封包前的本文，最终 SHA-256 在封包后补录。

| 测试平台 | 在本机安装入口输入的测试发行公钥 |
| --- | --- |
| Windows x86_64 | `adb4a4ea5dd7048013e3c03979d5089299e8484620a7281d9ee6aaaa7f513964` |
| Linux x86_64 | `77d5cc017b42684bf0a369f8c3482c294cc9ef5265d0f11e1a4396cd554a88b6` |

| 制品 | SHA-256 |
| --- | --- |
| [Windows x86_64 测试套件](../dist/self-upgrade-0.1.8/gsm-panel-self-upgrade-test-windows-x86_64.zip) | `148e7750228f5db7434249282cc891612ca35b3e0a6d48ab32e00c2a38ac1371` |
| [Windows 起始包](../dist/self-upgrade-0.1.8/windows-x86_64/base/gsmanager-windows-x86_64.zip) | `ab7619e9e388153f1c536e7cd34c7513be150117aa8772238302f495a473c1f6` |
| [Windows 安装入口](../dist/self-upgrade-0.1.8/windows-x86_64/base/gsm-setup.exe) | `713eb935b460893e626c4857cab8da1a702688ab6fe335907b1a5e56cf82fddf` |
| [Windows 候选包](../dist/self-upgrade-0.1.8/windows-x86_64/candidate/gsmanager-windows-x86_64.zip) | `10d66be7a1ca5869a99baed0400134982242cfac0253ea0d0ce17d1693bf9603` |
| [Linux x86_64 测试套件](../dist/self-upgrade-0.1.8/gsm-panel-self-upgrade-test-linux-x86_64.zip) | `ef62869b2cbbc3f2b0f76764edbc6cdac5f1e5f3f18a02ea83be9001a73883a6` |
| [Linux 起始包](../dist/self-upgrade-0.1.8/linux-x86_64/base/gsmanager-linux-x86_64.tar.gz) | `96823f3939a1cf942fe5bbefaf3c50a3892e5172760fae9b8d465ceaef6d8e69` |
| [Linux 安装脚本](../dist/self-upgrade-0.1.8/linux-x86_64/base/gsm-setup.sh) | `e5ee1c434aad42ebad0a8c582c8f380a52aea983a9a44dfe2a3128e3a41234f3` |
| [Linux 候选包](../dist/self-upgrade-0.1.8/linux-x86_64/candidate/gsmanager-linux-x86_64.tar.gz) | `cd504788f4b5846108c63918b5cbffdec9a9e5a00cc23dfd9098d2b797b6e0e0` |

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

只解开下载的外层 ZIP，将签名内包与同批安装入口放在同一目录，不解开内包。Windows 双击 `gsm-setup.exe`；Linux 核对摘要后执行 `bash ./gsm-setup.sh`。只对可信的入口授予系统管理权限；系统需要时仍会要求 sudo 认证。

| 首装方式 | 选择和结果 |
| --- | --- |
| **单机（默认推荐）** | 装面板和 Agent。先选面板 HTTP（默认）或 HTTPS，再按空格调整签名包勾选的兼容插件，回车进入下一步。面板监听 `[::]:2080`；HTTPS 需提供已有 PEM 目录，存在两对时优先 `fullchain.pem`／`privkey.pem`。同机 Agent 始终使用回环 `127.0.0.1:4941` 和明文 HTTP/2，安装器自动向面板登记。面板经回环代理传文件，不要求 HTTPS 浏览器直接访问明文 Agent。 |
| **多节点管理节点** | 只装默认 HTTP 面板。初始化管理员并固定为多节点模式，第一次添加远程节点也不会变成单节点。旧面板包不支持此预设时可换用兼容签名包，或用自定义手工配置。 |
| **多节点进程节点** | 只装 Agent 和签名包推荐的兼容插件。填管理节点可访问的 IP 或主机名；Agent 监听 `[::]:4941`，自动签发 HTTPS。成功后用安装器显示的地址、令牌和指纹到面板「节点」手动登记，妥善保管令牌。 |
| **自定义** | 手工选组件、插件、安装目录、监听、协议及证书。面板使用 CDN 或反向代理时，可选传输模式并填写外部访问地址。Linux 可选已有 Docker、保持离线或显式配置 Docker 联网操作。 |

必要输入和预检均在最后一页之前完成。首次安装面板请输入用户名（去除首尾空白后最多 64 个字符）和隐藏的密码（12–128 个字符、最多 512 字节）；摘要只列用户名，密码通过私有标准输入传给面板。使用已有数据重装时不会重置旧管理员，尚未初始化的数据按提示提前提供凭据。Linux 启用文件管理时，快捷模式需要确认摘要中所列的现有宿主授权目录；自定义可留空、暂不启用。快捷模式仅在选中 Docker 插件且已经有运行中、可安全授权的本机 Engine 时复用它；否则摘要说明原因，跳过 Docker 和硬依赖它的插件，不安装、启动或重启 Docker。

最后核对包版本、组件和插件、目录、监听、证书、宿主权限以及可能联网或重启的项目，再选择确认或取消。按 Esc 或结束输入不会安装、初始化管理员或授予宿主权限；不能用非交互程序默认提交。确认后不再补录参数，预检对象发生变化须重新检查。若报告部分成功，先用「查看状态与版本」核对实际安装项并从同一入口补装或恢复；两项都就绪但本机登记失败时，先核对节点名册，再凭 Agent 的本机接入信息手动登记，不必重装两项。

**存量更新和回退：** 备份数据并核对在途任务，保留上一批兼容签名包与配套入口。在统一入口「从离线包安装 / 更新组件」只选要变更的组件，最后核对摘要确认；原网络、管理员和数据保留，不套用首装预设。中断按原安装入口恢复，不通过卸载代替回退。监听、证书和[外部访问地址](#cdn-或反向代理改写-host-导致登录-403)可在「高级设置 → 面板监听与 HTTPS 设置」修改。证书和私钥须可由面板实际运行账号读取。HTTP 不加密面板登录和会话，请只通过可信网络访问。

缺包时仍可管理已装项。Windows 使用当前用户后台托管；Linux 通过 `gsm-panel.service` 运行，使用 `_gsm_panel` 专用账号，不授予 Agent、Docker 或游戏进程权限。退出菜单不停止面板。Windows 日志在 `%LocalAppData%\GSManager Panel\logs`，Linux 用系统日志查看 `gsm-panel.service`。

Windows 受管数据默认位于 `%LocalAppData%\GSManager Panel\data`；Linux 位于 `/opt/GSManager-panel/data`。单独卸载面板不影响 Agent；同机两者可分别卸载或明确选择两者全部卸载。面板数据默认保留，只有显式选择并确认才删除。菜单「更新运行环境」可重新核对受管环境，不需要离线包。

### Windows 防火墙自动放通

**Windows 读回误报修订（`windows-firewall-readback-fix`，安装入口 `0.1.0`）：** Windows 可以同时返回 `ProfileInactive` 和 `Enforced`，分别表示有网络配置未激活、规则也已经在适用配置中执行。新版按数组逐项校验，不再把这个组合报成失败；未知或阻止状态，以及程序、端口、地址等不匹配，仍会提示。已放通且访问正常的不需要修改规则。更新只替换 [Windows x86_64 安装入口](<../../dist/windows-firewall-20261219/readback-fix/gsm-setup.exe>)，SHA-256 `cc4ed0eeea02a1b0289a3af54293766f0acdd1d58c8413db9610444848254221`。已安装时不必重装或重启；首装可解开下表的原套件外层，只以这个新版入口替换其中的原入口，保持签名内包不动。

**已构建交付，修正版未在 VMware 重测。** 旧版来宾机的持久和有效策略均显示正确的面板 TCP 2080 入站规则，用户确认能访问，回执给出了两种同时出现的状态。修正版 9 项定向测试通过，夹具覆盖该组合、反序、真实失败和空状态；已核对最终 PE 架构、公钥、内嵌修订及 `--help`。未重建 Agent、Panel 或签名内包。

首次安装时，确认页会列出需要从本机外连接的组件。防火墙启用时，只为这些组件的实际程序与 TCP 监听端口添加入站允许规则：默认单机只放通面板，回环 Agent 不需要规则；多节点分别在管理机放通面板、在进程节点放通 Agent；自定义使用实际配置。不会关闭防火墙、开放游戏端口或修改管理员自建规则。Windows 提示授权时只影响本次防火墙操作，面板和 Agent 仍以原用户运行。

已有安装、后来启用了防火墙，或需要补做因授权取消或系统策略失败的配置时，打开新版入口，走「更新运行环境 → Windows 防火墙」应用或撤销本安装的规则。不需要离线包，不用重新安装、登记节点或重启组件。监听变更时只协调已有受管规则；若从回环改为非回环且没有规则，按提示在此处应用。卸载时清理本安装的规则；回退到旧版安装入口前，如不再需要放通，请先在新版入口撤销。允许范围包含已启用且系统策略允许使用本地规则的网络配置文件（可能包括公用网络）；要限制访问范围，请在安装时选择合适的监听地址并遵守本机防火墙策略。规则读回不等于远程连通，虚拟机网络模式和上层防火墙仍需按部署方式配置。

**本批制品（Windows x86_64，`windows-firewall-20261219`）：** 安装入口 `0.1.0`、Agent `0.8.0`、Panel `0.1.11`（SQLite schema `1`）。首装只解开外层 ZIP，保留同批签名内包与安装入口在同目录。已有安装只更新入口即可维护防火墙，不必重装组件。

| 制品 | SHA-256 |
| --- | --- |
| [Windows 完整离线套件](<../../dist/windows-firewall-20261219/gsmanager-windows-x86_64.zip>) | `cc36abd685087622a8e40a3e3175aece1fb869e8a2aa5c23ec7bfcce6de3bdc7` |
| [原版独立安装入口](<../../dist/windows-firewall-20261219/gsmanager-windows-x86_64/gsm-setup.exe>) | `fce1eb911e552c0689c5dd4c6ee8e0056825c777462fb503335a56132fe7e35e` |

**已构建交付，未实测。** 9 项 Windows 定向自动化通过，覆盖单机／多节点监听、回环、配置文件停用、组策略、同名规则保护、重复协调和撤销；使用内存夹具验证读回时策略变化。核对最终入口为 PE x86_64、受信公钥和内嵌策略代码，入口帮助正常；最终完整套件通过面板正式解析器签名及载荷预检。未操作真实防火墙、未启动虚拟机、未实测 UAC、首次安装、卸载或远程连通；Linux 未改动、未重建。

### 本批离线套件与验证

构建标识 `installer-20261218`，Panel `0.1.10`、SQLite schema `1`、Agent `0.8.0`、安装入口 `0.1.0`。两个外层 ZIP 都包含同批签名内包、安装入口及校验清单；Linux 安装入口已绑定同批签名文件组件组合。

| 平台与制品 | 外层 ZIP 的 SHA-256 |
| --- | --- |
| [Windows x86_64 套件](<../../dist/latest/gsmanager-windows-x86_64.zip>) | `bc6596f96a61cccbcee5597fa43a40317d0f2dfc54efa65644d935860c6a6e84` |
| [Linux x86_64 套件](<../../dist/latest/gsmanager-linux-x86_64.zip>) | `79eb3df7dc465db2dc9bc1be8033cfc0aa02c1377cc815c4d2bd30506d689389` |

[完整 SHA-256 清单](<../../dist/latest/SHA256SUMS.txt>)涵盖双平台套件、配套独立签名插件、许可证和[构建来源](<../../dist/latest/SOURCE.txt>)。所有者公钥指纹为 `572b5c821632d050485c123ba8deb18d109445d033fb90cc7804e7024b645e64`。

**已构建交付，未实测。** 本机构建 Windows x86_64，使用 Zig 交叉构建 Linux x86_64（Rust 安装器与节点目标 glibc 2.28，Linux 文件执行器静态链接）。核对两平台架构、内包及插件所有者签名、载荷摘要、外层套件原字节与 Linux 文件组合绑定；两套通过面板正式解析器预检。Windows 安装工具 49 项测试通过、2 项既有用例忽略；Linux 安装器与测试程序交叉链接、Bash 入口语法检查通过，未在 Linux 执行测试。面板定向用例覆盖旧 CLI、临时数据库初始化、多节点 pin 和账号的并发与事务回滚、首个节点登记和回环传输代理；嵌入资源检查、正式 Web 构建、相关 Go 静态检查通过。未做真实终端交互、安装、服务切换、Docker Engine 或证书权限实测；未部署或发布。

## 管理后台

- **用户管理**位于超级管理的顶栏。可按「超级管理」或「普通用户」筛选，查看账号编号、创建时间和封禁状态。创建账号时可选择这两个固定用户组，默认普通用户；密码为 12–128 个字符。用户组创建后不能通过当前界面修改。重置普通用户的密码会撤销该账号的所有浏览器会话，现有 API Key 继续有效。若响应中断，先刷新并核对结果，再决定是否重试。
- **封禁与解禁**只针对普通用户。封禁阻止登录，并撤销该账号的会话和 API Key。封禁期间可以换密码，账号仍保持封禁。解禁后用当前密码重新登录，旧会话和 Key 不会恢复。
- **个人中心**从顶栏账号入口进入。两种角色都可查看账号、本人操作记录、API Key、REST API 与 MCP 的对接地址。REST 与 MCP 共用同一份 API Key；撤销对两种协议同时生效。Key 正文只在签发成功时显示一次，离开页面前按需妥善保存。HTTP 下仍可选中手动复制。连接示例使用当前访问地址和 `<API_KEY>` 占位。
- **设置 → 操作审计**供超级管理查询明确记录的业务动作。记录包含创建/撤销 API 令牌、创建/管理用户、成功登录/退出、审计导出和面板日志下载；令牌名、用户名等已核实对象显示在中文操作名称中。失败登录作为匿名安全操作记录。普通读取、状态查询、健康检查和 MCP 只读调用不记为操作。按用户和北京时间筛选后，可将符合条件的记录导出为 UTF-8 `.jsonl`，含全部匹配页。开始、结束筛选时间按北京时间（UTC+8）的墙上时刻填写，提交查询和导出时换算为对应的 UTC 时刻；服务端记录与导出文件中的原始时间字段仍为 UTC。起点包含、终点不包含。超过 32 MiB 或准备超时时缩小时间范围再试。导出期间被留存策略清理的记录可能无法取回。
- **设置 → 面板日志**供超级管理按 UTC 日期查看保留档案，包括当天。下载当天文件时以请求开始核验的长度为准。下载进度和传输错误可在浏览器下载记录中查看。
- **设置 → 面板设置**为保留页。运行配置的入口见上文「统一离线安装和管理」。

## 系统升级（Windows/Linux x86_64 受管面板）

1. 在隔离测试环境，将本平台起始包和同批安装入口放在同一目录。打开入口，选菜单 `4` 并选择 `gsm-panel`，完成安装或更新。不要将测试包用于在役实例。
2. 从同一入口选「9. 更新运行环境」；若同时装有两个组件，再选「面板」。输入本平台测试发行公钥（64 个小写十六进制字符）并确认。已接入的面板更换信任无需重启；旧安装首次补接且仍在运行时，入口另询问是否重启加载更新环境。
3. 用超级管理登录，在「设置 → 升级/安装插件」上传候选包。核对目标版本、签名及兼容性，再选「确认应用面板升级」，在弹窗中点「确认应用并重启面板」。面板会暂时断开；等同一编号返回「成功」后，再核对新版本。重新连通不等于升级成功。
4. 失败回退时原面板恢复，继续查询原编号，不自动再次提交。状态为「需本机恢复」或长时间无法确认时，从同批入口选菜单 `8` 恢复并核对；主动退回旧构建时，备份数据后使用保留的同 schema 离线包。测试结束可从菜单 `9` 输入 `-` 撤销测试公钥。

### 归档预检与确认

超级管理从顶栏「设置 → 升级/安装插件」选择单个离线包并点「上传并分析」。页面显示实际上传进度，入队后按预检编号读取后台分析状态；收到成功回执后刷新页面会恢复查询。请求只用浏览器 Cookie 会话并检查同源 Origin，不接受 API Key 或 MCP。服务端会在读取归档前拒绝跨源和非管理员请求，并在完整上传后重新核对会话。

面板按内容识别 Windows ZIP 或 Linux TAR.GZ。预检流式校验根发行清单 v1/v2/v3、依赖、路径和全部载荷 SHA-256，不解出或执行包内程序。旧包仍可预检；只有 Linux/Windows 受管安装的同平台、同架构、同 SQLite schema 面板候选，并且发行清单 Ed25519 签名通过本机受信公钥，才可以应用。应用前独立执行器重新核对签名、归档、候选载荷和原安装构建；即使是混合包也只暂存并更新 `gsm-panel`，不应用其他组件或执行包内脚本。

结果显示目标系统/架构、清单版本、整包 SHA-256，以及面板、节点组件和辅助载荷。面板项只按当前操作系统、架构和 SQLite schema 比较兼容性，版本用于对照，不代表构建相同。Agent 和插件只展示清单声明及依赖，并提示节点兼容性尚未验证。只有辅助载荷的有效包会显示「没有可升级项」，与无效包的分析失败分开。

上传与暂存约束：

- 每个面板同一时间只接收一个包或分析任务。压缩归档最多 1 GiB；解压载荷总量最多 2 GiB、单条目最多 512 MiB；根清单最多 1 MiB，条目最多 4096。上传读取时限为 15 分钟，额外留 15 秒写回结果或超时提示。
- 暂存在面板数据目录下的私有 `system-upgrade` 目录。只保留最新一个可应用的预检包，其它包分析完即删除。后续上传或面板重启会使未确认候选失效；确认后移交独立执行器，归档不再由页面持有。交接有短时空间峰值，请保证暂存和受管安装目录均有额外空间。
- 未确认的预检摘要只保存在内存，最多 100 条、终态最多两小时。确认后，按原编号持久查询，只允许确认者查看；不会因为面板重启或浏览器断开而重复提交。超时结果未知时，先用本机入口恢复或对账。
- 预检审计使用 `submitUpgradeInspection` / `finishUpgradeInspection`，确认和终态使用 `submitPanelUpgrade` / `finishPanelUpgrade`。只读查询不记审计；审计不记录上传文件名、归档正文、Cookie 或宿主路径。
- 若上传连接在回执到达前中断，不要立即重新上传；先到「任务中心」核对任务。SPA 顶栏内切页时上传会继续等待回执；整页刷新或关闭标签仍会由浏览器中止请求，回执未写入 `sessionStorage` 时无法在此页恢复编号。同一标签页刷新后，未收到回执的上传会提示先去任务中心核对，确认后才允许重传；页面不会自动重传。关闭标签或禁用 `sessionStorage` 时，不能跨页面恢复回执或待核对标记。明确返回上传失败时，按错误原因处理后再手动重试。

`0.1.7` 的只读预检已用仓库的 Windows ZIP、Linux TAR.GZ 各核对一份 `0.1.4` 仅面板包和一份 P1 混合包，四份均通过纯读取校验及组件分类。本轮 `0.1.8` 验证新增可信签名、候选归档和原程序摘要绑定、管理员隔离及持久回执对账。Windows/Linux 的 Go 全量测试、`go vet` 和 OpenAPI 契约重生成通过；前端类型检查、16 项升级用例、11 项 OpenAPI 用例及两平台 Host/Remote 构建通过。Windows 安装器 24 项通过、1 项既有用例忽略，Linux 安装器 47 项通过，两平台归档库各 19 项通过。四个最终发行归档通过 Ed25519 验签和逐载荷摘要检查，起始和候选的 Go 程序摘要不同，均报告 schema 1 和面板更新协议 1。Linux 完整 npm 安装报告 3 项高危构建依赖告警，`npm audit --omit=dev` 报告 0 项；未据此进行强制升级或宣称嵌入资源全部无风险。已构建交付，未做受管安装、真实网页切换或失败回退验收；未操作在役服务。

## 面板异步任务

- 在顶栏打开「任务中心」查看当前账号创建的任务。超级管理也默认看本人，可切换到「全部任务」查看所有账号的记录和创建者；普通用户无法查看其他账号的任务。任务按编号从新到旧排列，可刷新状态或翻页。
- 列表展示面板本地任务和已同步到任务中心的业务操作，包括状态、进度及可公开的说明。系统升级包只读预检会在完整归档成功入队后生成一个面板任务。若面板重启时本地任务尚未结束，记录显示「已中断」。请先到原业务核对实际结果，再决定是否重试。
- 后续业务在核对账号及操作权限后调用面板内部 `tasks.Runner.Submit`，用返回的任务编号关联业务回执。执行不依赖浏览器连接；状态说明由业务用 `Report` 提供，不得传入密钥、请求正文或原始错误。面板同一时间最多接收四项未完成任务，繁忙时返回未接收提示。运行中的任务不在重启后自动重放。任务记录使用现有 `panel.sqlite`，仅新增表和索引；回到同 schema 的旧版时记录保留但旧版不显示。
- 浏览器使用会话调用 `GET /api/v1/tasks`，MCP 使用认证账号调用 `listTasks`。默认 `scope=mine`，仅超级管理可用 `scope=all`。分页使用 `limit`、`before` 和 `nextBefore`。任务状态读取不记操作审计。
- `0.1.6` 原轮仅提交了面板异步任务源码，没有运行新增 Go 用例或打包。当前 `0.1.7` 源码整合后，已运行 `go test ./... -count=1` 和 `go vet ./...`；未做浏览器或部署实测。

### 异步任务与操作审计时间按北京时间显示（2026-12-19）

- 顶栏「异步任务」右侧抽屉、完整列表（`#/tasks`）和任务详情中的创建、开始、结束、更新时间均按中国标准时间（UTC+8，北京时间）显示。抽屉在时间前标注「北京时间」，列表列名和详情项写明「北京时间」。单节点和多节点一致；接口、实时消息、权限、审计与存储不变，其它页面的时区口径不变。
- 「设置 → 操作审计」列表（超级管理）和个人中心「我的审计」列表、审计详情、已应用筛选摘要均按北京时间（UTC+8）显示，表头与详情项写明「北京时间」。开始、结束时间筛选器按北京时间的墙上时刻选择，提交查询和导出时换算为对应的 UTC 时刻，不依赖浏览器所在时区；服务端记录与导出 JSONL 中的原始时间字段不变。面板日志、节点观测等其它页面仍沿用原时区口径。
- 独立面板 `0.1.11`、SQLite schema `1`、构建标识 `beijing-time-20261219`，不是受管安装更新包。更新前核对在途任务、备份数据目录并停止旧程序，按[独立运行](#独立运行)用本平台新程序沿用原配置和数据目录启动；回退时同样停机并恢复上一兼容独立程序（此前仅含异步任务的 `task-china-time-20261219` 程序由本批替代）。受管安装继续通过兼容的签名包和统一入口更新。

| 平台 | 独立面板 | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [面板 EXE](../dist/beijing-time-20261219/gsm-panel-windows-amd64.exe) | `b5932743a51f37c4e378c49482d8ffcebfe85f0ddfe1c4911bcdda503e5a4c1e` |
| Linux x86_64 | [面板可执行程序](../dist/beijing-time-20261219/gsm-panel-linux-amd64) | `758a208abc660be279b3707bfaab27004f0e3f66bd3a34097716029ef43e4ce0` |

**已构建交付，未实测。** 前端类型检查、586 项逻辑测试、Host/Remote 正式构建、Go 全量测试及 `go vet` 通过。新增回归覆盖北京时间跨日跨年、带偏移输入、非法值原样返回、任务三处入口，以及审计列表/详情/筛选摘要和筛选墙上时刻换算；审计换算在 UTC、America/New_York 时区复跑通过。Windows 通过 `release-info` 核对 `0.1.11` / schema `1`；Linux 为本机交叉构建，两份程序均核对目标架构并逐字节确认内嵌的 50 个网页资源与最终前端构建一致。未安装、启动服务或做真实浏览器与节点实测。

### 强制取消面板任务

1. 从顶栏打开「任务中心」。点击任务卡，或在任务中心列表点击「详情」，再在详情弹窗中选择「强制取消」。此操作覆盖所有面板任务类型和状态。普通用户只能移除自己的任务，超级管理可以在「全部任务」中移除其他账号的任务。单节点和多节点使用同一入口。
2. 核对任务标题和编号，勾选「我确认这是由 Bug 引起的问题」，再点击确认按钮。此操作会永久移除任务卡。后台原操作可能继续执行，结果仍可按原业务编号到对应业务页面核对。
3. 若确认后断线，先刷新任务中心，并在操作审计中按该次动作和原任务编号核对结果。MCP 中先用 `listTasks` 核对编号，取得用户明确确认后，以原 `taskId` 和 `confirmedBug: true` 调用 `forceCancelTask`。204 表示任务卡已移除。

更新或回退独立面板前先停止面板、备份数据目录。按[独立运行](#独立运行)替换对应平台的程序并沿用原配置和数据目录。回退程序版本无法恢复已移除的任务卡。

**已构建交付，未实测。** Panel `0.1.11` 任务详情入口修订，SQLite schema `1`，构建日期 2026-12-18。独立程序已嵌入最终 Web 资源。Go 集成与任务回归、576 项前端逻辑测试、TypeScript 类型检查及 Host/Remote 正式构建通过。未安装到在役面板，未进行浏览器与真实节点运行验收，Linux 为交叉构建。

| 独立面板（x86_64） | SHA-256 |
| --- | --- |
| [Windows](../dist/task-force-cancel-detail/gsm-panel-windows-amd64.exe) | `D4ACD03DB0D2FD19F989C8706AD02C163A1ECA166FDC44811F42204F8A87FF4A` |
| [Linux](../dist/task-force-cancel-detail/gsm-panel-linux-amd64) | `669606534AD8DA54DF1F81117BF7C7EA9B36894979C0C3F68AB7C2BEC53C3B14` |

### 每个账号保留最近 100 个任务

- 「我的任务」按任务编号从新到旧，最多保留 100 条；「全部任务」合并查看每个账号各自保留的记录，不是全站合计 100 条。升级后启动面板时清理已有的超限历史，以后新任务写入时自动清理。
- 超出范围的排队或运行中任务不再显示在任务中心，但不会被取消；其执行和对账仍继续，终结后才清理任务记录。原业务回执、节点上的任务及操作审计不受影响。重复同步旧任务不会让已清理的卡片重新出现。
- 独立程序沿用[独立运行](#独立运行)入口，不是网页可上传的统一升级包。替换程序前停止面板并备份原数据目录；沿用原配置和数据目录启动新版，既有安装无需再次初始化。回退只替换旧程序不会恢复已清理的历史；如需恢复历史，应在停机后使用升级前的备份，并注意备份之后的面板数据不在其中。
- 已构建交付，未运行实测。Go 全量测试、`go vet`、前端任务与 OpenAPI 共 21 项测试、类型检查及 Host/Remote 构建通过；未部署、未操作现有面板、未做浏览器或真实节点验收。Linux 为交叉构建，未在 Linux 上执行。

| 独立面板（x86_64，0.1.8 · 2026-12-10 任务保留修订） | SHA-256 |
| --- | --- |
| [Windows](../dist/task-retention-20261210/gsm-panel-windows-amd64.exe) | `76DEFF50AA910B2B0AD95468A5223597A6FC7477C33C2CE00E48B42C6229A95A` |
| [Linux](../dist/task-retention-20261210/gsm-panel-linux-amd64) | `F2A0B7657BBEC875A619D1B0340A5031EC9D36AF0AF76A7272097574E439FD97` |

### 文件任务完成后仍显示运行中

- `0.1.8` 的 2026-12-09 修复构建将压缩、解压、复制及删除目录的原回执与任务中心状态一起提交。写入失败时保留原查询计划，只核对原任务，不重发文件操作。旧版遗留的卡片在新面板启动后会按仍然保留的原回执修正；原回执已过期或缺失时，不猜测成功。手动刷新迟到的旧响应也不再覆盖期间收到的终态。
- 本机开发库只读核实了任务 `#29`：节点完成回执已保存，任务中心因 SQLite 写锁停在「运行中 50%」。使用开发入口停止旧开发面板、以新版源码重新启动后，打开「任务中心」核对原编号；无需再次压缩。正式环境此次仅提供独立程序，按[独立运行](#独立运行)使用；不作为可上传的统一升级归档。切换或回退独立程序前先停止面板并备份数据目录，沿用原配置与数据目录；回退不会撤销已核对的文件操作。
- 已构建交付、未运行实测：后端存储、实例与服务接口测试、前端任务 7 项测试及类型检查通过。未重启现有开发面板，未写入其数据库，未验证浏览器或真实节点重新压缩。

| 独立面板（x86_64，0.1.8 · 2026-12-09 修订） | SHA-256 |
| --- | --- |
| [Windows](../dist/task-status-fix-20261209/gsm-panel-windows-amd64.exe) | `CAE0416FA551F82522B75FA39FEC31470D1063F6562C2211F2066E05CE7B677A` |
| [Linux](../dist/task-status-fix-20261209/gsm-panel-linux-amd64) | `56694358841F492668F843B3205E3646448D2407746BCBAFCED52E1BB071F321` |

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
| `GSM_PANEL_EXTERNAL_HTTPS` | `false` | CDN 或反向代理对浏览器提供 HTTPS、用 HTTP 回源时设为 `true`，使面板按 HTTPS 设置安全 Cookie。 |
| `GSM_PANEL_PUBLIC_ORIGIN` | 未设置 | 独立部署可填写一个浏览器实际使用的 HTTP(S) 来源，例如 `https://panel.example.com:8443`。受管安装通过本机安装／管理入口配置。 |
| `GSM_PANEL_TRUSTED_PROXIES` | 未设置 | 逗号分隔的明确代理 IP 或网段，供审计识别请求 IP；不影响登录、同源校验或授权。 |
| `GSM_PANEL_AUDIT_RETENTION_DAYS` | `7` | 操作审计保留期，按连续 24 小时计；接受 1 至 3650 天。 |
| `GSM_PANEL_LOG_RETENTION_DAYS` | `30` | 后端日志保留的 UTC 自然日数量（含当天）；接受 1 至 3650 天。 |
| `GSM_PANEL_CURSEFORGE_API_KEY` | 未设置 | 可选授权官方 Key，仅供面板后端查询 CurseForge；不会发送给节点，本批不支持从该源安装。 |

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

### CDN 或反向代理改写 Host 导致登录 403

代理保留浏览器访问的 `Host` 时，面板可按它校验来源。若代理改写了 `Host`，在本机配置外部访问地址。该地址按协议、主机和端口精确匹配，用于登录、其他浏览器写入和实时连接。浏览器的 `Origin` 需要原样传给面板。实时连接还需要代理转发 WebSocket 升级。

1. 受管部署先备份数据并核对在途任务，从同平台新版安装入口选择「从离线包安装 / 更新组件」，只更新 `gsm-panel`。
2. 进入「高级设置 → 面板监听与 HTTPS 设置」，监听地址按回车保持原值。若浏览器走 HTTPS、CDN 或代理走 HTTP 回源，选择「反向代理终止 HTTPS」；面板本身使用 HTTPS 回源时可保持原生 HTTPS。
3. 在「面板外部访问地址」填写浏览器地址栏中的协议、主机和可选端口，例如 `https://panel.example.com`。只填一个完整地址。确认后，运行中的面板会重启，原来停止的面板仍需手动启动。回到公开地址刷新并重新登录。

自定义首次安装也可填写。要撤销，回到同一菜单输入 `-` 清除，按实际回源方式核对传输模式。如果要回退到旧面板和旧安装入口，先用新版清除外部地址，再使用保留的兼容签名包回退。独立部署设置 `GSM_PANEL_PUBLIC_ORIGIN`，按同样的传输方式核对 `GSM_PANEL_EXTERNAL_HTTPS` 或本机 TLS，并重启独立面板。

**本批制品。** 构建标识 `cdn-origin-20261219`，Panel `0.1.11`，SQLite schema `1`，安装入口 `0.1.0`。解开外层 ZIP 后保留签名面板包与同目录入口。Windows 双击 `gsm-setup.exe`，Linux 执行 `bash ./gsm-setup.sh`。Linux 安装入口按 glibc 2.31 交叉构建。

| 平台与制品 | 外层 ZIP 的 SHA-256 |
| --- | --- |
| [Windows x86_64 面板更新套件](../../dist/cdn-origin-20261219/gsm-panel-windows-x86_64.zip) | `b503bf9d6785aacbb0c379ccc58af9bdac08658a113a9d555f05fb38b9dd08e0` |
| [Linux x86_64 面板更新套件](../../dist/cdn-origin-20261219/gsm-panel-linux-x86_64.zip) | `65f9cc58b4228a92e62553e78c911c72f4ff7a4dbe2774bd655985d3488363cc` |

**已构建交付，未实测。** 面板 Go 测试、`go vet`、正式 Web 构建与嵌入资源检查通过。Windows 安装器测试 53 项通过、2 项既有用例忽略。定向回归覆盖改写回源 Host、来源拒绝、会话 Cookie、WebSocket、旧面板对新预检参数的拒绝和并发修改保护。两平台面板内包已用既有所有者公钥验签，载荷、外层原件和摘要一致。Windows 新面板运行了离线配置预检，Linux 核对了安装脚本语法及其内置 x86_64 程序。真实 CDN 登录、交互安装及服务切换未实测。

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

### MCP 使用方法

1. 在个人中心签发 API Key，MCP 客户端选择 Streamable HTTP，地址为 `https://<面板地址>/mcp`（也支持面板显式配置的 HTTP），请求头为 `Authorization: Bearer <API_KEY>`。只将有写权限的 Key 交给可信客户端；**已有 Key 升级后也按所属账号取得新增工具权限**，无需重新签发。离开可信环境建议 HTTPS，不把真实 Key 写入 URL、命令历史或日志。
2. 用 `tools/list` 查看工具。兼容工具 `get_panel_version` 不变；只读工具 `readMCPGuide` 返回面板自带的使用指南（调用约定、回执核对、安全规则、部署游戏的步骤和常见拒绝），首次使用先读它。其余工具名是 [OpenAPI](../api/openapi.json) 的 `operationId`，每个工具的入参结构就是对应接口的路径参数、查询参数和请求体，按结构传 `pathParams`、`query`、`body`，结构里没有的层不要传。例如 `getInstance` 参数为 `{"pathParams":{"id":"<面板实例编号>"}}`；`listTasks` 可传 `{"query":{"scope":"mine","limit":10}}`；电源工具 `actOnInstancePower` 用 `pathParams.id` 和 `body.action`。只有 `/mcp` 将 Bearer Key 映射为原账号；直接访问旧 REST 地址时，其 Cookie 与同源要求不变。
3. 看 `structuredContent.httpStatus` 与 `body`（JSON）或 `text`（日志、审计导出）。MCP 外层 HTTP 200 仅表示收到工具回执，内部 202 仅表示受理；插件还须看 `applied` / `outcome`，升级与实例写操作按原编号查询。工具不重放写请求；回执不明不要重复提交。`getInstanceLogs` 成功时 `text` 是解码后的日志文本，`body` 是分页信息；它只适用于运行方式为 `native` 的实例。输出超过 4 MiB 标记 `truncated`，用分页、缩小筛选范围或从原入口完整下载。
4. MCP 与面板共用超级管理和普通用户权限、实例归属、删除原预览及等待时间、升级原摘要和选点条件。撤销 Key 或封禁账号会阻止后续调用，已派发的任务仍需核对原回执。文件和升级包字节按短期票据直达原节点，不由 MCP 代理；只使用核实的地址，不跟随重定向或记录票据。实例直传用原节点短租约，MCP Key 还受本次传输最长一小时及更早的实例到期约束，撤权停止续租。

**保留原入口的 9 个 REST 操作**：登录、退出、Key 的列表/签发/撤销、终端 WebSocket、资源 WebSocket、任务 WebSocket、面板归档的 multipart 预检上传。对上传后的升级结果、选点、确认、签票和回执可使用 MCP。节点不支持的功能不会因面板工具存在而变为可用。

### MCP Linux 实测与功能边界（2026-12-10）

- **最终制品**：[Linux x86_64 独立二进制](../dist/mcp-tools-20261210/gsm-panel-linux-amd64)，`release-info` 为 `0.1.8` / schema `1` / Panel upgrade protocol `1`。SHA-256：`c307629ada0900ef26353e9fa1caa9690c74707a79d86c93be7c076de8dfce83`。它不是离线安装包。独立运行遵循[独立运行说明](#独立运行)，更新或回退先停机、备份数据并核对在途任务，使用对应构建启动原数据目录。不用独立二进制直接覆盖受管安装。
- **实测通过**：Ubuntu 24.04 `192.168.10.66` 使用同一 SHA-256 的最终制品，在 HTTP `127.0.0.1:29471` 与原生 HTTPS `127.0.0.1:29472` 上分别完成 173 和 171 项检查；两个入口均逐个成功调用全部 57 个工具（56 个 REST 能力和 1 个兼容版本工具）。使用独立数据库、测试证书、回环 TLS 隔离 Agent 与独立文件执行器；用实际账号、原生进程和临时文件核对了权限、启停、仅删定义、文本读写、直传下载及回执。也实测插件开关与按原版本保存相同配置、独立插件包预检/选点/签票/上传/对账，和签名面板包的升级确认、持久请求及 `pending` 回执。核对了普通用户越权拒绝、撤销或封禁 Key、同账号不同 Key 不可消费原删除确认、审计归属、只读不新增审计、路径及未注册操作拒绝。
- **验收边界**：面板自升级实测到持久交接，没有触发系统服务替换、重启或回退。未测 Windows 运行、公网部署、第三方 MCP 客户端、Docker 容器启停，也未改变保留在原入口的实时流和 multipart 上传方式。最终 Go 全量测试及 `go vet` 通过；未改 Agent 源码或公共协议。结束后临时目录、测试账号、密钥和三处监听均已清理；正式 Agent 同 PID 持续运行，正式面板仍未运行。
- **历史基线（仅版本工具）**：早期 `0.1.8` 二进制 SHA-256 为 `e545bb3ae005cbe90b284e9353e2920dd854dea5857096e3cf0789666272375c`，HTTP 与 HTTPS 各 44 项检查通过。当时修复了 Bearer scheme 大小写，核对了初始化、通知、空资源与提示列表、无效/撤销 Key、坏 JSON、1 MiB 请求限制、只读审计以及无状态 GET/DELETE 返回 405；未知 MCP 方法返回 400 属 [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) 的拒绝路径。该结果不代替本次业务实测。

### MCP Steam 部署工具、入参结构与使用必读（2026-12-13）

- **用法与权限。** [PR #5](https://github.com/GSManagerXZ/GSM-panel/pull/5) 将游戏部署类型、Steam 部署及账号相关的 13 个 REST 操作和 `getInstanceLogs` 加入 MCP。Steam 部署仍仅超级管理可用，实例日志仍核对归属。使用 `readMCPGuide` 查看目标节点选择、Linux 授权根与代次、网络选项和原操作查询。成功部署只登记停止态实例，不自动启动。普通原生实例的日志从 `text` 读，分页将 `body.runId`、`body.nextAfterSequence` 分别传入 `query.runId`、`query.afterSeq`；Docker、PTY 输出仍到面板终端查看。
- **合并适配。** 以 `ff40742` 的 Panel 主线为基线，保留单节点／多节点的 Steam 网络默认与显式 `bridge` / `host`、Linux 授权根视图和目录代次。工具入参继续从最新 OpenAPI 生成，既有实例工具保留受管 JDK UUID、编辑时省略保留及显式 `null` 解绑。Minecraft Java 虽在部署类型清单中，部署本身、节点环境管理、星辰 Key、正式节点模式和节点资源仍在面板原入口，不新增这些 API Key 权限。

#### 本批独立制品

构建标识 `mcp-pr5-20261213`，Panel `0.1.8`、SQLite schema `1`、面板升级协议 `1`。更新前核对在途任务并停止旧独立 Panel、备份数据目录；按[独立运行](#独立运行)使用同平台程序，保留原网络配置和 `GSM_PANEL_DATA_DIR`。回退时按同一流程换回上批程序，不撤销此前已受理的任务。以下不是离线安装包，不直接覆盖受管服务。已有 API Key 不必重新签发；回退后新增工具不再可用，可从原面板入口查任务。

| 平台 | 独立 Panel | SHA-256 |
| --- | --- | --- |
| Windows x86_64 | [Panel EXE](../dist/mcp-pr5-20261213/gsm-panel-windows-amd64.exe) | `1d34504c5afb44beb94f2b22aaa0aa275d5960c49e9bf03bfbe3c21b29c36d8e` |
| Linux x86_64 | [Panel ELF](../dist/mcp-pr5-20261213/gsm-panel-linux-amd64) | `7e14c8b08a18bf1b11428c64b8d6254173acf68e3981d832f81104ff8d274a3e` |

**已构建交付，未实测。** Go 全量、`go vet`、MCP 定向回归通过，覆盖 87 个 REST 工具契约、握手和指南、角色权限、原生实例日志解码及最新版清单。前端 418 项逻辑测试、类型检查和 Host／Remote 正式构建通过。两平台逐字节核对 49 个嵌入 Web 资源及 MCP 指南，Windows `release-info` 核对通过。未启动面板服务、连接真实节点或运行 Steam、浏览器和第三方 MCP 客户端。

#### PR 作者历史证据（非合并版）

- **历史制品。** 基于 `06f1b37` 的 Linux x86_64 独立版 SHA-256 为 `901ce65dcecf9f96ee70ac38d17ba8e3dfcfea4c6305bbd197c007830dd31b36`，贡献者报告 Go 全量、前端 343 项及正式构建通过。
- **作者隔离环境实测（Linux）。** 面板状态显示 89 个 MCP 工具（87 个 REST 能力、`get_panel_version`、`readMCPGuide`）；以下不作为本批合并制品的运行验收。
  - **第一款游戏（潜渊症 Barotrauma，AppID `1026340`，243 MB）**：ZCode 客户端的全新会话只收到“帮我部署个游戏”一句：先加载技能并调用 `readMCPGuide`，读节点能力和 Steam 清单，用 `deploySteamGame` 匿名部署潜渊症（全新缓存），按原编号轮询到 `succeeded`（约 1.5 分钟），`actOnInstancePower` 启动并核对操作完成，4 分钟内 5 次读到 `running`；全程只用面板 MCP 工具，没有重发，业务调用没有失败。同一环境用管理员会话直接走 REST 核对：部署 72 秒到 `succeeded`，实例启动后游戏输出 `Server started`，停止正常。
  - **第二款游戏（雷神之锤 Quake Live，AppID `349090`，1.08 GB）**：基于最新 `origin/main` 合并版面板（`fbf796bb...`）与上游 `GSM-agent` `9c989f7` 构建的 `steam.deployment` 0.1.7 / `process.docker` 0.2.8（实验环境临时适配本机 Docker 20.10），清空实验节点 SteamCMD 缓存后经 `/mcp` 全程匿名部署：依次经过连接、准备、下载（1078681421 字节）、校验至 `succeeded`（242.8 秒，无 `Missing configuration`、无重发），`actOnInstancePower` 启动完成，连续 3 次 `getInstance` 均为 `running`（`networkMode: host`、`ports: []`），`getInstanceLogs` 对 Docker 实例返回 400（与指南一致），`actOnInstancePower` 正常停止并保留实例供核对。
- **未实测。** Windows 运行、HTTPS 入口、ZCode 以外的第三方图形化 MCP 客户端；Steam 账号认证类工具未做真实账号调用；`getInstanceLogs` 的成功回执只由单元测试覆盖，实验节点没有可读日志的普通原生实例。
- **观察到但未处理。** ZCode 不把 MCP 握手说明交给模型，必读实际靠工具描述指引和技能触发。节点没有目录归属绑定时，`listNodeInstanceDirectories` 返回 500 且提示“不要重复提交”。节点未装文件管理插件时，`checkInstanceFileAccess` 报告可用而 `listInstanceFiles` 返回 409。Docker 实例启动后控制台出现“Command "<二进制>" not found”，改动前的容器同样存在。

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

统一安装、浏览器和真实服务仍需负责人按最终制品实测。实例与节点管理现在已有面板源码，但不在上述旧面板包中；实例终端、资源流的局部测试不替代 P1 的实际运行验收。

## 实例定时任务第三方许可

Cron 使用 `github.com/robfig/cron/v3` v3.0.1，随交付保留以下许可声明。 [原许可](https://github.com/robfig/cron/blob/v3.0.1/LICENSE)

```text
Copyright (C) 2012 Rob Figueiredo
All Rights Reserved.

MIT LICENSE

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## 实例实时流第三方许可

网页终端使用 `@xterm/xterm` 6.0.0 和 `@xterm/addon-fit` 0.11.0。两者的 MIT 声明分别保存在前端静态资源的 [xterm 许可证](../web/public/licenses/xterm-LICENSE.txt)和 [fit 扩展许可证](../web/public/licenses/xterm-addon-fit-LICENSE.txt)，正常构建时随前端发布。

面板后端使用 `github.com/coder/websocket` v1.8.15（ISC）。随包保留以下声明：

```text
Copyright (c) 2025 Coder

Permission to use, copy, modify, and distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```
