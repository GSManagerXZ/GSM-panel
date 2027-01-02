/**
 * 游戏部署页的纯逻辑：预检展示、清单筛选、目录建议与校验、请求载荷与幂等指纹、
 * 操作阶段、认证挑战与实例维护可用性。不依赖 React、不发请求，便于用 `node --test` 覆盖。
 * 未识别阶段、阻塞码与挑战类型一律原样展示，不猜测语义。
 */
import type {
  GameDeploymentType,
  SteamBranchItem,
  SteamBranchesQuery,
  SteamBranchesResponse,
  SteamCatalogBlocker,
  SteamCatalogStatus,
  SteamChallenge,
  SteamDeploymentCatalog,
  SteamDeploymentInput,
  SteamDeploymentLogin,
  SteamLoginMode,
  SteamMarketGame,
  SteamMaintenanceAction,
  SteamMaintenanceInput,
  SteamOperation,
} from '../../api/gameDeployments';
import type { SteamAccount, SteamAccounts } from '../../api/steamAuth';
import type { InstanceNodeOptions, InstanceSummary } from '../../api/instances';
import type { PanelNodeMode } from '../../api/nodeMode';
import {
  directoryRootOf,
  suggestedFilePathOf,
  validateVirtualDirectory,
  type DirectoryViewMode,
} from '../instances/directoryModel.ts';

/*
 * 下面的路径与请求号小工具与 `pages/instances/model.ts` 同源，这里保留本地副本：
 * 本模块必须零运行时依赖，才能被 `node --test` 直接加载；改规则时两处一起核对。
 */
function isWindowsOs(os: string | undefined): boolean {
  return /^win/i.test((os ?? '').trim());
}

function isLinuxOs(os: string | undefined): boolean {
  return /^linux/i.test((os ?? '').trim());
}

function trimTrailingSeparators(path: string): string {
  const value = path.trim();
  if (value === '/' || /^[A-Za-z]:[\\/]$/.test(value)) {
    return value;
  }
  const trimmed = value.replace(/[\\/]+$/, '');
  return trimmed === '' ? value : trimmed;
}

function joinNodePath(base: string, child: string, os: string | undefined): string {
  const root = trimTrailingSeparators(base);
  const name = child.replace(/^[\\/]+/, '');
  if (root === '') {
    return name;
  }
  if (root === '/') {
    return `/${name}`;
  }
  const separator = os !== undefined && isWindowsOs(os) ? '\\' : root.includes('\\') && !root.includes('/') ? '\\' : '/';
  return `${root}${separator}${name}`;
}

function isAbsoluteNodePath(path: string, os?: string): boolean {
  const value = path.trim();
  if (value === '' || value.includes('\0')) {
    return false;
  }
  const windowsStyle = /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);
  if (isWindowsOs(os)) {
    return windowsStyle;
  }
  if (os === undefined || os.trim() === '') {
    return (value.startsWith('/') && !value.includes('\0')) || windowsStyle;
  }
  return value.startsWith('/') && !value.includes('\0');
}

function deploymentNameError(name: string): string | undefined {
  const value = name.trim();
  if (value === '') {
    return '请填写实例名称';
  }
  if (Array.from(value).length > 64) {
    return '实例名称最多 64 个字符';
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(value)) {
    return '实例名称不能包含控制字符';
  }
  return undefined;
}

/** 浏览器 UUID；非安全上下文没有 randomUUID 时按同样格式补齐，仍只作为幂等请求号 */
export function createRequestId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoApi !== undefined && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface DeployToneMeta {
  label: string;
  tone: 'green' | 'amber' | 'red' | 'blue' | 'grey';
}

/** 预检平台行：两项都缺时明确写未读取，不猜成某个平台 */
export function catalogPlatformText(catalog: SteamDeploymentCatalog | undefined): string {
  if (catalog === undefined) {
    return '未读取';
  }
  const platform = (catalog.platform ?? '').trim();
  const architecture = (catalog.architecture ?? '').trim();
  if (platform === '' && architecture === '') {
    return '未返回平台信息';
  }
  return platform === '' ? architecture : architecture === '' ? platform : `${platform}/${architecture}`;
}

export interface CatalogBlockerView {
  code: string;
  text: string;
}

/** 阻塞项：message 优先；只有 code 时也给出可读说明，不隐藏问题 */
export function catalogBlockerViews(blockers: SteamCatalogBlocker[] | undefined): CatalogBlockerView[] {
  return (blockers ?? []).map((blocker) => {
    const code = (blocker.code ?? '').trim();
    const message = (blocker.message ?? '').trim();
    const text = message !== '' ? message : code !== '' ? '节点给出阻塞码，但没有说明原因' : '节点没有给出阻塞原因';
    return { code, text };
  });
}

/** 只认准确阻塞码；中文报错文本不参与判断，避免猜错原因 */
export function imageMissingOf(catalog: SteamDeploymentCatalog | undefined): boolean {
  return (catalog?.blockers ?? []).some(
    (blocker) => (blocker.code ?? '').trim().toLowerCase() === 'imagemissing',
  );
}

/**
 * 仅在目标节点明确报告受管 SteamCMD 缺失时引导安装。
 * 只认精确阻塞码；离线、权限、坏目录、旧插件或仅凭 steamcmdDirectory 为空都不算缺失。
 */
export function steamcmdMissingOf(catalog: SteamDeploymentCatalog | undefined): boolean {
  return (catalog?.blockers ?? []).some(
    (blocker) => (blocker.code ?? '').trim().toLowerCase() === 'steamcmdmissing',
  );
}

/** 警告项与阻塞项同形：保留稳定码与原文说明，不作为下一步阻塞条件 */
export function catalogWarningViews(catalog: SteamDeploymentCatalog | undefined): CatalogBlockerView[] {
  return catalogBlockerViews(catalog?.warnings);
}

/** 只按目标节点已核实的平台判断 Linux；旧响应缺平台时才参考节点记录 */
export function isLinuxSteamEnvironment(
  catalog: SteamDeploymentCatalog | undefined,
  nodeOs?: string,
): boolean {
  const platform = (catalog?.platform ?? '').trim().toLowerCase();
  if (platform !== '') {
    return platform === 'linux';
  }
  return isLinuxOs(nodeOs);
}

/**
 * 仅 Linux 且节点明确返回 runtime=native 时才向后续请求显式传 runtime。
 * Windows 的 runtime=native 是默认语义，不发送该字段，避免改变既有 Windows 流程。
 */
export function explicitNativeRuntimeOf(
  catalog: SteamDeploymentCatalog | undefined,
  nodeOs?: string,
): 'native' | undefined {
  return catalog?.runtime === 'native' && isLinuxSteamEnvironment(catalog, nodeOs)
    ? 'native'
    : undefined;
}

/**
 * 当前实际生效的 Linux 原生模式：本次已确认原生回落，或节点预检本身只返回原生。
 * 只认节点返回的 runtime 与 Linux 平台，不凭 OS、同机、地址或标签推断其他节点能力。
 */
export function effectiveSteamNativeRuntime(
  catalog: SteamDeploymentCatalog | undefined,
  confirmedNative: boolean,
): 'native' | undefined {
  if (confirmedNative) {
    return 'native';
  }
  return explicitNativeRuntimeOf(catalog);
}

/**
 * Linux 缺少 Docker 游戏环境时只告警：允许下一步，但点击前必须确认并做原生复查。
 * 只有 blockers 为空时才允许进入确认；任何真实阻塞项仍须先处理。
 */
export function nativeFallbackConfirmRequired(
  catalog: SteamDeploymentCatalog | undefined,
  runtime: string | undefined,
  nodeOs?: string,
): boolean {
  if (catalog === undefined || catalog.ready === true || runtime === 'native') {
    return false;
  }
  if (catalog.nativeConfirmationRequired !== true) {
    return false;
  }
  if (!isLinuxSteamEnvironment(catalog, nodeOs)) {
    return false;
  }
  return (catalog.blockers ?? []).length === 0;
}

/** 目录起点：未配置时明确写未配置，不回退到别的节点或浏览器本地路径 */
export function basePathText(catalog: SteamDeploymentCatalog | undefined): string {
  if (catalog === undefined) {
    return '未读取';
  }
  const value = (catalog.basePath ?? '').trim();
  return value === '' ? '未配置' : value;
}

export function filterMarketGames(
  games: SteamMarketGame[] | undefined,
  query: string,
): SteamMarketGame[] {
  const list = games ?? [];
  const keyword = query.trim().toLowerCase();
  if (keyword === '') {
    return list;
  }
  return list.filter((game) => {
    const haystack = `${game.name} ${game.marketGameId} ${game.appId}`.toLowerCase();
    return haystack.includes(keyword);
  });
}

export function gamePortsText(ports: SteamMarketGame['ports']): string {
  const list = ports ?? [];
  if (list.length === 0) {
    return '未提供端口';
  }
  return list
    .map((entry) => `${entry.port}/${(entry.protocol ?? '').trim() === '' ? 'tcp' : entry.protocol}`)
    .join('、');
}

export function gamePlatformsText(platforms: string[] | undefined): string {
  const list = (platforms ?? []).map((item) => item.trim()).filter((item) => item !== '');
  return list.length === 0 ? '未声明平台' : list.join('、');
}

export function gameLoginText(game: Pick<SteamMarketGame, 'anonymous'>): string {
  return game.anonymous ? '默认匿名登录' : '需要 Steam 账号登录';
}

export function gameModeText(mode: string | undefined): string {
  const value = (mode ?? '').trim();
  if (value === 'docker') {
    return 'Docker';
  }
  if (value === 'pty') {
    return '通用控制台（PTY）';
  }
  if (value === 'native') {
    return '普通进程';
  }
  return value === '' ? '未返回运行方式' : value;
}

/* ------------------------------------------------------------------ *
 * Docker 网络类型（仅 Steam 首次部署，仅 Docker 条目）
 * ------------------------------------------------------------------ */

export type DeployNetworkMode = 'bridge' | 'host';

export interface DeployNetworkModeDecision {
  /** 当前条目可提交的网络类型；非 Docker 或 Windows 为空 */
  options: DeployNetworkMode[];
  /** 确认窗默认选中的网络；空表示必须由用户显式选择 */
  defaultMode?: DeployNetworkMode;
  /** 正式多节点只有 Host 时没有可用桥接，不自动替用户选 */
  requiresExplicitChoice: boolean;
  /** 旧节点插件未声明网络能力：按可用桥接处理并明确提示 */
  legacyBridgeOnly: boolean;
}

type NetworkGameInput = Pick<SteamMarketGame, 'mode'> &
  Partial<Pick<SteamMarketGame, 'networkModes' | 'defaultNetworkMode'>>;

function normalizeNetworkMode(value: unknown): DeployNetworkMode | undefined {
  return value === 'bridge' || value === 'host' ? value : undefined;
}

/** 条目可用网络类型：非 Docker 为空；旧插件缺省按 bridge 兼容，并标记 legacy */
export function gameNetworkModes(game: NetworkGameInput): DeployNetworkMode[] {
  if (game.mode !== 'docker') {
    return [];
  }
  const raw = Array.isArray(game.networkModes) ? game.networkModes : [];
  const list: DeployNetworkMode[] = [];
  for (const item of raw) {
    const mode = normalizeNetworkMode(item);
    if (mode !== undefined && !list.includes(mode)) {
      list.push(mode);
    }
  }
  return list.length === 0 ? ['bridge'] : list;
}

export function isLegacyBridgeNetwork(game: NetworkGameInput): boolean {
  if (game.mode !== 'docker') {
    return false;
  }
  return !Array.isArray(game.networkModes) || game.networkModes.length === 0;
}

/**
 * 确认窗的默认网络：
 * - 预览（含目标撤销前打开）首选 Host，其次 bridge；
 * - 已知正式单节点同样优先 Host（不信任清单读取时的旧 default）；
 * - 已知正式多节点只用可用桥接（旧清单的 Host 默认不能把多节点自动带成 Host）；
 * - 只有正式模式未知时才使用服务端 default 或安全回退桥接；
 * - 只有 Host 且没有可用默认时不自动选，要求用户明确选择。
 */
export function deployNetworkModeDecision(
  game: NetworkGameInput,
  context: { mode?: PanelNodeMode; preview: boolean },
): DeployNetworkModeDecision {
  const options = gameNetworkModes(game);
  if (options.length === 0) {
    return { options, requiresExplicitChoice: false, legacyBridgeOnly: false };
  }
  const legacyBridgeOnly = isLegacyBridgeNetwork(game);
  const host = options.includes('host');
  const bridge = options.includes('bridge');
  const serverDefault = normalizeNetworkMode(game.defaultNetworkMode);
  let defaultMode: DeployNetworkMode | undefined;
  if (context.preview) {
    defaultMode = host ? 'host' : bridge ? 'bridge' : options[0];
  } else if (context.mode === 'single') {
    // 正式单节点：按最新正式模式推导，忽略清单读取时的旧 default
    defaultMode = host ? 'host' : bridge ? 'bridge' : options[0];
  } else if (context.mode === 'multi') {
    // 正式多节点：只有桥接可作为默认，避免旧清单的 Host 默认自动选中
    defaultMode = bridge ? 'bridge' : undefined;
  } else {
    // 正式模式尚未读取：只有此时才使用服务端清单默认，否则安全回退桥接
    defaultMode =
      serverDefault !== undefined && options.includes(serverDefault)
        ? serverDefault
        : bridge
          ? 'bridge'
          : undefined;
  }
  return {
    options,
    ...(defaultMode === undefined ? {} : { defaultMode }),
    requiresExplicitChoice: defaultMode === undefined,
    legacyBridgeOnly,
  };
}

export function networkModeLabel(mode: DeployNetworkMode | '' | undefined): string {
  if (mode === 'host') {
    return '主机网络（host）';
  }
  if (mode === 'bridge') {
    return '桥接网络（bridge）';
  }
  return '未选择网络类型';
}

export const HOST_NETWORK_NOTICE =
  '容器直接使用宿主网络，不生成端口映射。请确认端口未冲突并在防火墙放通。';

export const BRIDGE_NETWORK_NOTICE =
  '按端口列表生成宿主到容器的 TCP/UDP 映射。';

export const LEGACY_BRIDGE_NOTICE =
  '节点未声明 Host 网络能力，本次按桥接网络提交。';

export const NO_BRIDGE_NOTICE =
  '当前没有可用的桥接网络，请选择 Host 主机网络或恢复桥接能力。';

/** 网络选择校验：非 Docker 或无选项不校验；有服务端/语境默认时允许省略，否则必须显式选择 */
export function validateNetworkMode(
  decision: DeployNetworkModeDecision,
  selected: DeployNetworkMode | '' | undefined,
): string | undefined {
  if (decision.options.length === 0) {
    return undefined;
  }
  if (selected === undefined || selected === '') {
    return decision.defaultMode === undefined
      ? '请选择网络类型：没有可用桥接时请手动选择 Host。'
      : undefined;
  }
  return decision.options.includes(selected)
    ? undefined
    : `当前节点不支持 ${networkModeLabel(selected)}，请选择可用类型。`;
}

/* ------------------------------------------------------------------ *
 * Steam 公开分支：名称校验、选项格式化、降级文案与切换自动校验判定
 * ------------------------------------------------------------------ */

/** 与后端 validSteamBranch 完全一致：1–64 字节 ASCII [A-Za-z0-9._-]，不以 - 开头 */
export const STEAM_BRANCH_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;

export const BRANCH_SWITCH_VALIDATE_NOTICE =
  '切换分支将自动执行文件校验以清理旧分支残留。';

export function isValidSteamBranch(branch: string): boolean {
  return STEAM_BRANCH_PATTERN.test(branch);
}

/** 校验可选 Steam 分支名称；空串表示默认/保持当前，非空时须满足字符与长度规则 */
export function validateSteamBranch(branch: string | undefined): string | undefined {
  const value = (branch ?? '').trim();
  if (value === '') {
    return undefined;
  }
  return isValidSteamBranch(value)
    ? undefined
    : 'Steam 分支名称无效：仅支持 1–64 个 ASCII 字母、数字、点、下划线或连字符，且不能以 - 开头。';
}

export function normalizeSteamBranch(branch: string | undefined): string {
  const value = (branch ?? '').trim();
  return value === '' ? 'public' : value;
}

export function steamBranchDisplayLabel(branch: string | undefined): string {
  const value = (branch ?? '').trim();
  return value === '' || value === 'public' ? '默认（public）' : value;
}

/**
 * 首次部署自动加载公开分支后的默认选项：
 * 列表含 public 时选中 public；缺 public 时留空（提交时省略 branch，沿用 Steam 默认主线），
 * 绝不把首个非 public 分支当成默认目标。
 */
export function defaultDeploySteamBranch(
  branches: readonly Pick<SteamBranchItem, 'name'>[],
): string {
  return branches.find((item) => item.name === 'public')?.name ?? '';
}

/**
 * 首次部署从手填切回公开分支列表时解析目标分支：
 * 当前输入已在列表中则保留用户主动选择；否则仅在列表含 public 时选中 public，缺 public 时留空。
 */
export function resolveDeploySteamBranchForSelect(
  branches: readonly Pick<SteamBranchItem, 'name'>[],
  currentBranch: string | undefined,
): string {
  const trimmed = (currentBranch ?? '').trim();
  if (trimmed !== '' && branches.some((item) => item.name === trimmed)) {
    return trimmed;
  }
  return defaultDeploySteamBranch(branches);
}

export interface SteamBranchSelectOption {
  value: string;
  label: string;
  meta: string;
}

/** 将后端返回的公开分支格式化为下拉选项：public 标为「默认（public）」，附 buildId 与 description */
export function formatSteamBranchOption(item: SteamBranchItem): SteamBranchSelectOption {
  const name = item.name === 'public' ? '默认（public）' : item.name;
  const details: string[] = [];
  if ((item.buildId ?? '').trim() !== '') {
    details.push(`Build ${item.buildId.trim()}`);
  }
  if ((item.description ?? '').trim() !== '') {
    details.push(item.description.trim());
  }
  if (item.licenseRequired) {
    details.push('需账号许可');
  }
  const meta = details.join(' · ');
  return {
    value: item.name,
    label: meta === '' ? name : `${name} · ${meta}`,
    meta,
  };
}

/** 公开分支自动查询降级或失败时的友好提示；正常拿到列表时返回 undefined */
export function steamBranchFallbackNotice(
  response: Pick<SteamBranchesResponse, 'supported' | 'available' | 'reason' | 'branches'> | undefined,
  error?: string | null,
): string | undefined {
  const failure = (error ?? '').trim();
  if (failure !== '') {
    return `自动获取公开分支失败（${failure}），可刷新重试或手动输入分支名称。`;
  }
  if (response === undefined) {
    return undefined;
  }
  if (!response.supported) {
    if (response.reason === 'unsupportedDockerHelper') {
      return '当前节点 Linux Docker Helper 镜像暂不支持自动查询公开分支，已降级为手动输入；更新镜像后可自动读取。';
    }
    return '当前节点插件暂不支持自动查询公开分支，已降级为手动输入；升级节点 steam.deployment 插件后可自动读取。';
  }
  if (!response.available) {
    if (response.reason === 'anonymousAppInfoDenied') {
      return '该游戏限制匿名读取公开分支信息，可手动输入分支名称。';
    }
    return '未能自动获取公开分支列表，可刷新重试或手动输入分支名称。';
  }
  if ((response.branches ?? []).length === 0) {
    return '节点未返回可选的公开分支条目，可手动输入分支名称。';
  }
  return undefined;
}

/** 仅当维护动作为 update 且显式切换到了不同分支时，后端会自动升级为 validate 校验 */
export function branchSwitchTriggersValidate(
  action: SteamMaintenanceAction,
  currentBranch: string | undefined,
  targetBranch: string | undefined,
): boolean {
  if (action !== 'update') {
    return false;
  }
  const target = (targetBranch ?? '').trim();
  if (target === '') {
    return false;
  }
  return normalizeSteamBranch(target) !== normalizeSteamBranch(currentBranch);
}

/** 清单里的节点默认启动命令；兼容旧后端时可能为空，空值不能自动补齐 */
export function launchDefaultCommandOf(
  game: Pick<SteamMarketGame, 'startCommand'>,
): string {
  return (game.startCommand ?? '').trim();
}

/* ------------------------------------------------------------------ *
 * 面板级 Steam 部署清单：状态展示、手动更新结果与草稿绑定摘要
 * ------------------------------------------------------------------ */

/** 节点预检给出的面板级清单摘要；旧后端或未就绪时为空串 */
export function catalogShaOf(
  catalog: Pick<SteamDeploymentCatalog, 'catalogSha256'> | undefined,
): string {
  return (catalog?.catalogSha256 ?? '').trim();
}

/** 清单来源文案：builtin/local 译成中文，未识别值原样展示，不猜语义 */
export function steamCatalogSourceText(source: string | undefined): string {
  const value = (source ?? '').trim();
  if (value === 'builtin') {
    return '内置清单';
  }
  if (value === 'local') {
    return '本地清单';
  }
  return value === '' ? '未返回来源' : value;
}

/** 摘要缩写：完整值放进 title，长摘要不在窄屏撑破布局 */
export function shortShaText(sha256: string | undefined): string {
  const value = (sha256 ?? '').trim();
  if (value === '') {
    return '未返回摘要';
  }
  return value.length <= 16 ? value : `${value.slice(0, 12)}…`;
}

/** 不允许在线更新时的原因；允许或尚未读取时返回 undefined */
export function steamCatalogUpdateBlockReason(
  status: Pick<SteamCatalogStatus, 'onlineAllowed' | 'onlineBlockedReason'> | undefined,
): string | undefined {
  if (status === undefined) {
    return '尚未读取清单状态，请先刷新状态。';
  }
  if (status.onlineAllowed === true) {
    return undefined;
  }
  const reason = (status.onlineBlockedReason ?? '').trim();
  return reason === '' ? '面板当前不允许在线更新部署清单。' : reason;
}

/**
 * 清单更新接口的争用：读取状态之后清单已被改，或另一个更新仍在进行。
 * 与部署提交的 409 不同义，须重新读取状态后再手动决定。
 */
export function isCatalogConflictStatus(status: number): boolean {
  return status === 409;
}

/**
 * 部署提交时草稿依据的清单摘要已过期：后端单列 412，与原有的 409（重复请求、目录被占用、
 * 节点模式冲突等）分开。只有 412 说明草稿要按新清单重新选择，不能改写后自动重发。
 */
export function isCatalogMismatchStatus(status: number): boolean {
  return status === 412;
}

export type SteamCatalogUpdateOutcome = 'updated' | 'latest' | 'repaired';

/**
 * 更新结果的分类：
 * - `latest`：摘要与来源都没变，也没有修复提示 → 官方内容与本地一致，后端没有写入；
 * - `repaired`：摘要没变，但来源变化或后端给出 warning（例如旧预设迁移失败后的修复）
 *   → 确实写入了一份有效本地清单，不能宣称「没有写入」；
 * - `updated`：摘要变化 → 已用官方清单替换本地清单。
 */
export function steamCatalogUpdateOutcome(
  previous: Pick<SteamCatalogStatus, 'sha256' | 'source'>,
  next: Pick<SteamCatalogStatus, 'sha256' | 'source' | 'warning'>,
): SteamCatalogUpdateOutcome {
  const beforeSha = (previous.sha256 ?? '').trim();
  const afterSha = (next?.sha256 ?? '').trim();
  const sourceChanged =
    (previous.source ?? '').trim() !== (next?.source ?? '').trim();
  const hasWarning = (next?.warning ?? '').trim() !== '';
  if (beforeSha !== '' && beforeSha === afterSha) {
    return sourceChanged || hasWarning ? 'repaired' : 'latest';
  }
  return 'updated';
}

/** 读回状态后是否需要刷新当前节点清单：摘要确实变了（旧的为空也算学到了新事实） */
export function steamCatalogShaChanged(
  before: string | undefined,
  after: string | undefined,
): boolean {
  const from = (before ?? '').trim();
  const to = (after ?? '').trim();
  return to !== '' && from !== to;
}

/**
 * 草稿所依据的清单摘要是否已被当前读取结果取代。
 * 只用于提示，不改写草稿；是否接受仍由后端按随请求回送的摘要判定。
 */
export function deploymentCatalogStale(draftSha256: string, liveSha256: string): boolean {
  const draft = (draftSha256 ?? '').trim();
  const live = (liveSha256 ?? '').trim();
  return draft !== '' && live !== '' && draft !== live;
}

/**
 * 实例维护的公开分支查询参数：优先用已登记的真实 Steam AppID（不带 marketGameId），
 * 避免清单更新后 marketGameId 指向别的 AppID；旧后端没有该字段时沿用 marketGameId。
 */
export function instanceBranchQuery(
  instance: { steamAppId?: string; marketGameId?: string },
): SteamBranchesQuery | undefined {
  const appId = (instance.steamAppId ?? '').trim();
  if (appId !== '') {
    return { appId };
  }
  const marketGameId = (instance.marketGameId ?? '').trim();
  return marketGameId === '' ? undefined : { marketGameId };
}

export type LaunchCommandState = 'default' | 'edited' | 'empty';

/**
 * 编辑框相对节点默认启动命令的状态：
 * - default：与后端提供的默认值一致（真实预设或命令行回退）；
 * - edited：非空且已由用户改写；
 * - empty：留空，提交时省略字段，由后端使用节点默认值（旧后端无默认时仍需手填）。
 * 只比较去掉首尾空白后的文本，不判断命令本身能否运行。
 */
export function launchCommandState(defaultCommand: string, draft: string): LaunchCommandState {
  const current = draft.trim();
  if (current === '') {
    return 'empty';
  }
  return current === (defaultCommand ?? '').trim() ? 'default' : 'edited';
}

/** 清单卡片的一行预览：多行折叠成单行，过长交给 CSS 省略；旧后端的空默认仍明确写要手填 */
export function launchCommandPreview(defaultCommand: string): string {
  const single = (defaultCommand ?? '').replace(/\s+/g, ' ').trim();
  return single === '' ? '未提供，部署时填写' : single;
}

/**
 * 启动命令校验：节点有默认命令（真实预设或命令行回退）时允许留空，提交时省略字段；
 * 旧后端没有默认命令时仍要求手填；非空值保留 NUL 校验。
 */
export function validateLaunchCommand(command: string, hasDefault = false): string | undefined {
  const value = (command ?? '').trim();
  if (value === '') {
    return hasDefault
      ? undefined
      : '请填写启动命令：当前节点没有可用的默认启动命令，部署完成后游戏实例需要用它启动。';
  }
  if (value.includes('\0')) {
    return '启动命令不能包含空字符。';
  }
  return undefined;
}

/** 子目录名只由稳定市场键推导，替换路径分隔符与 Windows 保留字符 */
export function sanitizeDirectoryName(value: string): string {
  const cleaned = value
    .replace(/^steam:/i, '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48);
  return cleaned === '' ? 'steam-game' : cleaned;
}

/** 部署目录建议：节点起点 + 稳定市场键；起点为空时返回空串，由管理员先配置 */
export function suggestGameDirectory(
  basePath: string,
  marketGameId: string,
  os: string | undefined,
): string {
  const base = trimTrailingSeparators(basePath ?? '');
  if (base === '') {
    return '';
  }
  return joinNodePath(base, sanitizeDirectoryName(marketGameId), os);
}

export interface DeploymentDirectorySuggestion {
  directory: string;
  /** file=授权根内 / 路径；host=节点宿主绝对路径 */
  view: DirectoryViewMode;
  /** 文件视图随首次部署提交的授权代次 */
  generation?: string;
}

/**
 * 首次部署的默认目录。Linux 授权根已核实时只用 suggestedFilePath 作为 / 建议并带代次；
 * 旧字段 suggestedPath 与 SteamCatalog.basePath 始终是宿主路径，Windows/旧后端行为不变。
 * 建议目录本身不创建，由后端在提交前核实或交由原 Steam 持久任务创建。
 */
export function deploymentDirectorySuggestion(
  options: InstanceNodeOptions | undefined,
  catalog: SteamDeploymentCatalog | undefined,
  game: Pick<SteamMarketGame, 'marketGameId'>,
  nodeOs: string | undefined,
): DeploymentDirectorySuggestion {
  const root = directoryRootOf(options);
  if (root !== undefined) {
    return {
      directory: suggestedFilePathOf(options) ?? '',
      view: 'file',
      generation: root.generation,
    };
  }
  const hostSuggested = options?.suggestedPath ?? '';
  if (hostSuggested !== '') {
    return { directory: hostSuggested, view: 'host' };
  }
  return {
    directory: suggestGameDirectory(catalog?.basePath ?? '', game.marketGameId, nodeOs),
    view: 'host',
  };
}

/** 文件视图代次与 Options 当前代次不一致时不得提交；宿主路径不比较。 */
export function deploymentGenerationStale(
  view: DirectoryViewMode | undefined,
  generation: string | undefined,
  options: InstanceNodeOptions | undefined,
): boolean {
  if (view !== 'file') {
    return false;
  }
  const current = (options?.directoryGeneration ?? '').trim();
  return current !== '' && (generation ?? '').trim() !== current;
}

export function validateDeploymentDirectory(directory: string, os: string | undefined): string | undefined {
  const value = directory.trim();
  if (value === '') {
    return '请填写游戏部署目录';
  }
  if (!isAbsoluteNodePath(value, os)) {
    return isWindowsOs(os)
      ? '请填写 Windows 绝对路径，例如 D:\\GSM\\terraria'
      : '请填写绝对路径，例如 /srv/gsm/terraria';
  }
  if (value === '/' || /^[A-Za-z]:[\\/]$/.test(value)) {
    return '不要把文件系统根目录作为部署目录';
  }
  if (value.split(/[\\/]+/).some((segment) => segment === '..')) {
    return '部署目录不能包含上级目录（..）';
  }
  return undefined;
}

export interface DeploymentDraftInput {
  nodeId: string;
  /** 仅 Linux 原生部署传递；省略沿用既有 Docker / Windows 行为 */
  runtime?: 'native';
  game: Pick<
    SteamMarketGame,
    | 'marketGameId'
    | 'name'
    | 'anonymous'
    | 'mode'
    | 'networkModes'
    | 'defaultNetworkMode'
    | 'startCommand'
  >;
  name: string;
  directory: string;
  /** file=授权根内 / 路径；host 或省略=节点宿主绝对路径 */
  directoryView?: DirectoryViewMode;
  /** 文件视图授权代次；与 directoryView=file 成对提交 */
  directoryGeneration?: string;
  /** 节点实例目录起点；未配置时不能提交初装 */
  basePath?: string;
  loginMode: 'anonymous' | 'account';
  accountId: string;
  /** Docker 确认窗选择的网络类型；Windows/非 Docker 省略 */
  networkMode?: DeployNetworkMode | '';
  /** 提交时的正式模式与预览语境，只用于网络默认与校验 */
  deploymentMode?: PanelNodeMode;
  preview?: boolean;
  /** 用户当前编辑的启动命令；留空时若节点有默认命令则省略提交，旧后端无默认时仍需填写 */
  startCommand: string;
  /** 可选 Steam 公开分支名称；省略表示默认主线并兼容旧节点 */
  branch?: string;
  /** 草稿打开时读到的面板级清单摘要；随请求原样回送，旧摘要由后端以 409 拒绝 */
  catalogSha256?: string;
  /** 节点平台，仅用于目录路径规则 */
  nodeOs?: string;
  destination?: 'instance' | 'template';
}

export function validateDeploymentDraft(input: DeploymentDraftInput): string | undefined {
  if (input.runtime === 'native' && !isLinuxOs(input.nodeOs)) {
    return 'Linux 原生运行方式仅适用于 Linux 节点。';
  }
  const nameError = deploymentNameError(input.name);
  if (nameError !== undefined) {
    return nameError;
  }
  // Linux 默认起点由节点脚本授权根提供；未核实到起点时仍允许手填合法绝对路径
  if (input.destination !== 'template' && input.basePath !== undefined && input.basePath.trim() === '' && !isLinuxOs(input.nodeOs)) {
    return '请先在「环境与目录」保存该节点的实例目录起点；未配置起点时不能提交首次部署。';
  }
  const fileView = input.directoryView === 'file';
  const directoryError = input.destination === 'template' ? undefined :
    fileView && isLinuxOs(input.nodeOs)
      ? validateVirtualDirectory(input.directory)
      : validateDeploymentDirectory(input.directory, input.nodeOs);
  if (directoryError !== undefined) {
    return fileView && isLinuxOs(input.nodeOs)
      ? `${directoryError}；请重新选择授权根内目录，或改为手填宿主绝对路径。`
      : directoryError;
  }
  if (fileView && (input.directoryGeneration ?? '').trim() === '') {
    return '目录来自授权根文件视图，但缺少授权代次；请重新选择目录，或改为手填宿主绝对路径。';
  }
  if (input.loginMode === 'account' && input.accountId.trim() === '') {
    return '已选择使用节点 Steam 账号，请选择一个账号，或改为匿名登录';
  }
  if (input.game.mode === 'docker') {
    const decision = deployNetworkModeDecision(input.game, {
      mode: input.deploymentMode,
      preview: input.preview === true,
    });
    const networkError = validateNetworkMode(decision, input.networkMode);
    if (networkError !== undefined) {
      return networkError;
    }
  }
  const branchError = validateSteamBranch(input.branch);
  if (branchError !== undefined) {
    return branchError;
  }
  return validateLaunchCommand(
    input.startCommand,
    launchDefaultCommandOf(input.game) !== '',
  );
}

export interface DeploymentBuildResult {
  payload?: SteamDeploymentInput;
  error?: string;
}

/** 组请求体：匿名也显式带上 mode，避免后端把缺省解释成另一种登录 */
export function buildDeploymentInput(
  input: DeploymentDraftInput & { requestId: string },
): DeploymentBuildResult {
  const error = validateDeploymentDraft(input);
  if (error !== undefined) {
    return { error };
  }
  const login: SteamDeploymentLogin =
    input.loginMode === 'account'
      ? { mode: 'account', accountId: input.accountId.trim() }
      : { mode: 'anonymous' };
  const fileView = input.directoryView === 'file';
  // 授权根内路径按严格规范原样提交；不 trim、不折叠；显式宿主路径保持既有 trim。
  const directory =
    fileView && isLinuxOs(input.nodeOs) ? input.directory : input.directory.trim();
  const payload: SteamDeploymentInput = {
    requestId: input.requestId,
    nodeId: input.nodeId,
    marketGameId: input.game.marketGameId,
    name: input.name.trim(),
    login,
  };
  if (input.destination !== 'template') {
    payload.directory = directory;
  } else {
    payload.destination = 'template';
  }
  if (input.runtime === 'native') {
    payload.runtime = 'native';
  }
  // 改写后的非空命令显式提交；留空时省略字段，由后端按目标节点的默认命令处理
  const startCommand = input.startCommand.trim();
  if (startCommand !== '') {
    payload.startCommand = startCommand;
  }
  // Docker 必须显式提交网络类型：优先用户选择，其次该语境默认；旧节点提交 bridge 由后端转为隐式桥接
  if (input.game.mode === 'docker') {
    const decision = deployNetworkModeDecision(input.game, {
      mode: input.deploymentMode,
      preview: input.preview === true,
    });
    const chosen =
      input.networkMode === 'bridge' || input.networkMode === 'host'
        ? input.networkMode
        : decision.defaultMode;
    if (chosen !== undefined) {
      payload.networkMode = chosen;
    }
  }
  // 文件视图选择必须成对提交，由后端解析为真实宿主目录；手填路径不携带
  if (input.destination !== 'template' && input.directoryView === 'file' && (input.directoryGeneration ?? '').trim() !== '') {
    payload.directoryView = 'file';
    payload.directoryGeneration = (input.directoryGeneration ?? '').trim();
  }
  const branch = (input.branch ?? '').trim();
  if (branch !== '') {
    payload.branch = branch;
  }
  // 草稿依据的清单摘要原样回送：后端据此拒绝跨清单的旧草稿，前端不自行判断是否最新
  const catalogSha256 = (input.catalogSha256 ?? '').trim();
  if (catalogSha256 !== '') {
    payload.catalogSha256 = catalogSha256;
  }
  if (input.destination === 'instance') payload.destination = 'instance';
  return { payload };
}

/** 同一 requestId 只能对应同一输入；指纹用于在输入变化时换新请求号 */
export function deploymentFingerprint(payload: SteamDeploymentInput): string {
  return JSON.stringify([
    payload.nodeId,
    payload.runtime ?? '',
    payload.marketGameId,
    payload.name,
    payload.directory,
    payload.directoryView ?? '',
    payload.directoryGeneration ?? '',
    payload.login?.mode ?? 'anonymous',
    payload.login?.accountId ?? '',
    payload.startCommand ?? '',
    // 网络类型与分支参与指纹：重试必须沿用同一原配置，修改时刷新 requestId
    payload.networkMode ?? '',
    payload.branch ?? '',
    payload.destination ?? '',
    // 清单摘要参与指纹：同一草稿重试沿用原摘要，换清单后必须重新选择而不是沿用旧请求号
    payload.catalogSha256 ?? '',
  ]);
}

/** 仅更新与校验允许删除 Steam 游戏文件清单；重装等其它动作一律不提供、不提交 */
export function deleteAppManifestActionSupported(action: SteamMaintenanceAction): boolean {
  return action === 'update' || action === 'validate';
}

/** 只认预检返回的严格 true；缺省、false 与非布尔值都按不支持处理 */
export function catalogSupportsDeleteAppManifest(
  catalog: Pick<SteamDeploymentCatalog, 'supportsDeleteAppManifest'> | undefined,
): boolean {
  return catalog?.supportsDeleteAppManifest === true;
}

export interface MaintenanceDraftInput {
  requestId: string;
  action: SteamMaintenanceAction;
  /** 重装确认已通过 maintenanceConfirmError 校验后原样发送 */
  confirmReinstall?: boolean;
  steamAccountId?: string;
  branch?: string;
  /** 用户本次是否勾选删除 Steam 游戏文件清单 */
  deleteAppManifest?: boolean;
  /** 当前实例绑定节点的预检是否严格支持该选项 */
  supportsDeleteAppManifest?: boolean;
}

/**
 * 组维护请求体：默认省略删除清单字段；仅更新/校验、用户明确勾选且节点严格支持时发送 true。
 * 不向重装或其它动作透传该字段，由后端继续按同一规则校验。
 */
export function buildMaintenanceInput(input: MaintenanceDraftInput): SteamMaintenanceInput {
  const payload: SteamMaintenanceInput = { requestId: input.requestId, action: input.action };
  if (input.action === 'reinstall' && input.confirmReinstall === true) {
    payload.confirmReinstall = true;
  }
  const accountId = (input.steamAccountId ?? '').trim();
  if (accountId !== '') {
    payload.steamAccountId = accountId;
  }
  const branch = (input.branch ?? '').trim();
  if (branch !== '') {
    payload.branch = branch;
  }
  if (
    deleteAppManifestActionSupported(input.action) &&
    input.deleteAppManifest === true &&
    input.supportsDeleteAppManifest === true
  ) {
    payload.deleteAppManifest = true;
  }
  return payload;
}

/** 实例维护载荷指纹：动作、重装确认、账号、分支与删除清单选项都参与比较 */
export function maintenanceFingerprint(input: SteamMaintenanceInput): string {
  return JSON.stringify([
    input.action,
    input.confirmReinstall === true,
    input.steamAccountId ?? '',
    input.branch ?? '',
    deleteAppManifestActionSupported(input.action) && input.deleteAppManifest === true,
  ]);
}

/**
 * 实例维护对话框的公开分支查询：仅在已知实例为 Linux PTY 时显式传 runtime=native。
 * 维护提交本体不传 runtime，由后端按实例原提供方推导。
 */
export function maintenanceExplicitNativeRuntime(
  mode: string | undefined,
  nodeOs: string | undefined,
): 'native' | undefined {
  return (mode ?? '').trim() === 'pty' && isLinuxOs(nodeOs) ? 'native' : undefined;
}

export interface OperationPhaseMeta extends DeployToneMeta {
  known: boolean;
  /** 不再需要轮询：终态或必须人工核查 */
  stopPolling: boolean;
  success: boolean;
  failure: boolean;
  needsReview: boolean;
}

/** 阶段词来自 SteamOperation.phase；未识别值原样展示并继续查询 */
export function operationPhaseMeta(phase: string | undefined): OperationPhaseMeta {
  switch ((phase ?? '').trim()) {
    case 'pending':
      return { label: '等待执行', tone: 'blue', known: true, stopPolling: false, success: false, failure: false, needsReview: false };
    case 'running':
      return { label: '执行中', tone: 'blue', known: true, stopPolling: false, success: false, failure: false, needsReview: false };
    case 'savingInstance':
      return { label: '正在保存实例', tone: 'blue', known: true, stopPolling: false, success: false, failure: false, needsReview: false };
    case 'needsReview':
      return { label: '需要人工核查', tone: 'amber', known: true, stopPolling: true, success: false, failure: false, needsReview: true };
    case 'succeeded':
      return { label: '已完成', tone: 'green', known: true, stopPolling: true, success: true, failure: false, needsReview: false };
    case 'failed':
      return { label: '失败', tone: 'red', known: true, stopPolling: true, success: false, failure: true, needsReview: false };
    case 'cancelled':
      return { label: '已取消', tone: 'grey', known: true, stopPolling: true, success: false, failure: false, needsReview: false };
    default: {
      const raw = (phase ?? '').trim();
      return {
        label: raw === '' ? '未返回阶段' : raw,
        tone: 'grey',
        known: false,
        stopPolling: false,
        success: false,
        failure: false,
        needsReview: false,
      };
    }
  }
}

/**
 * 原操作仍在途且后端实测节点传输无响应时显示连接提示；
 * 成功、失败、取消、待核查等停止轮询的阶段残留旧标记时一律不沿用。
 */
export function isOperationNodeUnresponsive(
  operation: Pick<SteamOperation, 'phase' | 'nodeUnresponsive'> | undefined,
): boolean {
  return operation?.nodeUnresponsive === true && !operationPhaseMeta(operation.phase).stopPolling;
}

/**
 * 仅活动阶段的无百分比回执或节点无响应提示显示不确定进度；
 * 节点无响应优先于最后已知百分比，终态/待核查不再显示为进行中。
 */
export function operationProgressIndeterminate(
  operation: Pick<SteamOperation, 'phase' | 'nodeUnresponsive'> | undefined,
  percent: number | undefined,
): boolean {
  if (operation === undefined) {
    return false;
  }
  return (
    isOperationNodeUnresponsive(operation) ||
    (percent === undefined && !operationPhaseMeta(operation.phase).stopPolling)
  );
}

export function operationActionLabel(action: string | undefined): string {
  switch ((action ?? '').trim()) {
    case 'probe':
      return '环境探测';
    case 'auth':
      return '账号认证';
    case 'deleteAccount':
      return '删除账号缓存';
    case 'install':
      return '首次部署';
    case 'update':
      return '更新';
    case 'validate':
      return '校验完整性';
    case 'reinstall':
      return '重装';
    default: {
      const raw = (action ?? '').trim();
      return raw === '' ? '未返回动作' : raw;
    }
  }
}

/** 回执不明的提交状态：内容可能已受理，界面不得自动重发 */
export function isUncertainSubmitStatus(status: number): boolean {
  return status === 0 || status === 500 || status === 502;
}

/**
 * 提交失败是否属于“结果不确定”：底层抛出非 ApiError（没有 HTTP 状态，例如本地异常或响应解析失败）
 * 与 0/500/502 一致处理——冻结表单、只按原编号核对；只有确定的 4xx 拒绝才允许修正后重新提交。
 */
export function submitFailureUncertain(status: number | null): boolean {
  return status === null || isUncertainSubmitStatus(status);
}

/** 非终态操作可在任务中心按 taskId 关联；这里给出可直接展示的说明 */
export function operationTaskNote(operation: Pick<SteamOperation, 'phase' | 'taskId'>): string {
  const meta = operationPhaseMeta(operation.phase);
  const taskId = (operation.taskId ?? '').trim();
  if (meta.stopPolling) {
    return '';
  }
  return taskId === ''
    ? '操作仍在进行；关闭页面后节点任务继续运行，重新打开后可按操作编号继续查询。'
    : `操作仍在进行；可在「异步任务」按任务号 ${taskId} 查看。关闭页面后节点任务继续运行。`;
}

export function activeAccountOf(accounts: SteamAccounts | undefined): SteamAccount | undefined {
  if (accounts === undefined) {
    return undefined;
  }
  const activeId = (accounts.activeAccountId ?? '').trim();
  if (activeId === '') {
    return undefined;
  }
  return accounts.accounts.find((account) => account.accountId === activeId);
}

export function activeAccountText(accounts: SteamAccounts | undefined): string {
  const active = activeAccountOf(accounts);
  if (active !== undefined) {
    return active.loginName;
  }
  const raw = (accounts?.activeAccountId ?? '').trim();
  if (raw !== '') {
    return `${raw}（不在账号列表中）`;
  }
  return accounts === undefined ? '未读取' : '尚未认证账号';
}

export interface ChallengeKindMeta {
  label: string;
  description: string;
  /** 只有需要用户输入秘密的挑战才显示输入框 */
  secret: boolean;
  /** 无法安全识别时拒绝在此输入，避免把秘密交给未知提示 */
  blocked: boolean;
  placeholder: string;
}

export function challengeKindMeta(kind: string | undefined): ChallengeKindMeta {
  switch ((kind ?? '').trim()) {
    case 'password':
      return {
        label: 'Steam 密码',
        description: '只随本次应答提交，面板与任务记录都不保存；登录可能使该账号在其它 Steam 客户端的会话失效。',
        secret: true,
        blocked: false,
        placeholder: '输入该 Steam 账号的密码',
      };
    case 'emailCode':
      return {
        label: '邮箱验证码',
        description: '在 Steam 发给该账号的邮箱里读取访问码并填入。',
        secret: true,
        blocked: false,
        placeholder: '输入邮件中的验证码',
      };
    case 'guardCode':
      return {
        label: 'Steam Guard 验证码',
        description: 'Steam Guard 验证码，请按 Steam 本次提示，从邮箱或手机令牌中获取。',
        secret: true,
        blocked: false,
        placeholder: '输入 Steam Guard 验证码',
      };
    case 'deviceApproval':
      return {
        label: '等待手机批准',
        description: '请在 Steam 手机应用中确认本次登录；这里不需要填写任何内容，页面会继续查询原操作。',
        secret: false,
        blocked: false,
        placeholder: '',
      };
    case 'unknown':
      return {
        label: '未识别的认证提示',
        description:
          '面板无法安全识别 SteamCMD 这次的提示，因此不在此收集密码或验证码。请按 Agent 文档在节点本机用受控方式完成认证，或取消本次操作。',
        secret: false,
        blocked: true,
        placeholder: '',
      };
    default: {
      const raw = (kind ?? '').trim();
      return {
        label: raw === '' ? '未返回挑战类型' : raw,
        description: '未识别的挑战类型；为避免把秘密交给未知提示，这里不收集输入。',
        secret: false,
        blocked: true,
        placeholder: '',
      };
    }
  }
}

/** 挑战有效期以收到回执的时刻为起点，不用本地缓存的旧值推算 */
export function challengeDeadline(
  expiresInMs: number | undefined,
  receivedAtMs: number,
): number | undefined {
  if (typeof expiresInMs !== 'number' || !Number.isFinite(expiresInMs) || expiresInMs <= 0) {
    return undefined;
  }
  return receivedAtMs + expiresInMs;
}

/**
 * 每次有效读取都按“收到时刻 + 该次剩余值”重算截止点；同一挑战的快照应给出接近不变的结果，
 * 不再用首次起点叠加后续递减的剩余时间，避免倒计时按双倍速度走。
 */
export function challengeDeadlineAt(
  challenge: Pick<SteamChallenge, 'id' | 'expiresInMs'> | undefined,
  receivedAtMs: number,
): { id: string; at: number } | undefined {
  if (challenge === undefined || !(challenge.expiresInMs > 0)) {
    return undefined;
  }
  return { id: challenge.id, at: receivedAtMs + challenge.expiresInMs };
}

/** 轮询失败后的重试间隔：只有终态/待核查才停一次，进行中始终继续查询 */
export function pollRetryDelayMs(stopPolling: boolean): number | undefined {
  return stopPolling ? undefined : 4_000;
}

/** 交错的读取只有在读取代次未变化时才能写回；track/reset/reload 都会换代 */
export function steamReadApplies(readGeneration: number, currentGeneration: number): boolean {
  return readGeneration === currentGeneration;
}

export interface SteamAnswerSnapshot {
  operationId: string;
  phase: string;
  challengeId: string;
}

/**
 * 迟到的应答回执只有在仍处于同一进行中操作、且没有换成新挑战时才允许写回。
 * 终态/待核查（stopPolling）与换了 operationId 一律拒绝，避免旧的“已提交/失败”反馈盖住新结果。
 */
export function steamAnswerStillApplies(
  latest: SteamAnswerSnapshot,
  submitted: { operationId: string; challengeId: string },
): boolean {
  if (latest.operationId !== submitted.operationId) {
    return false;
  }
  if (operationPhaseMeta(latest.phase).stopPolling) {
    return false;
  }
  return latest.challengeId === '' || latest.challengeId === submitted.challengeId;
}

export function challengeRemainingText(deadline: number | undefined, nowMs: number): string {
  if (deadline === undefined) {
    return '未返回有效期';
  }
  const remaining = Math.floor((deadline - nowMs) / 1000);
  if (remaining <= 0) {
    return '可能已过期；等待新提示或取消本次认证';
  }
  const minutes = Math.floor(remaining / 60);
  return minutes > 0 ? `约 ${minutes} 分 ${remaining % 60} 秒后过期` : `约 ${remaining} 秒后过期`;
}

export function challengeExpired(deadline: number | undefined, nowMs: number): boolean {
  return deadline !== undefined && deadline <= nowMs;
}

/**
 * 实例的市场游戏标签；手动创建或旧实例没有该字段。
 * 模板派生的存量实例也会继承展示标识，调用方不能据此判断 Steam 部署绑定或维护资格。
 */
export function instanceMarketTag(
  instance: Pick<InstanceSummary, 'marketGameId' | 'marketGameName'>,
): { id: string; label: string } | undefined {
  const id = (instance.marketGameId ?? '').trim();
  if (id === '') {
    return undefined;
  }
  const name = (instance.marketGameName ?? '').trim();
  return { id, label: name === '' ? id : name };
}

export interface MaintenanceActionMeta extends DeployToneMeta {
  description: string;
  danger: boolean;
}

export function maintenanceActionMeta(action: SteamMaintenanceAction): MaintenanceActionMeta {
  switch (action) {
    case 'update':
      return {
        label: '更新',
        tone: 'blue',
        danger: false,
        description: '只运行 +app_update 下载更新，不做完整性校验；直接写入现有安装目录，保留存档与配置。',
      };
    case 'validate':
      return {
        label: '校验完整性',
        tone: 'blue',
        danger: false,
        description:
          '运行 +app_update validate：检查并重新下载缺失或损坏的 Steam 管理文件，也可能取得更新内容、覆盖已修改的原版文件。',
      };
    case 'reinstall':
      return {
        label: '重装',
        tone: 'red',
        danger: true,
        description:
          '会删除该实例部署目录的全部内容（含存档、配置和日志），再重新下载；实例 ID、市场标签与用户分配保留，实例保持停止。',
      };
  }
}

export interface MaintenanceContext {
  status?: string;
  state?: string;
  marketGameId?: string;
  /** 后端明确给出时优先于市场标识：false 表示模板派生等没有 Steam 部署绑定的实例 */
  steamMaintenanceAvailable?: boolean;
  memberIds?: number[];
  workDir?: string;
}

/**
 * 更新/校验/重装的可用性：只允许绑定可直接维护的 Steam 部署且运行事实为已停止的实例。
 * 新后端以 steamMaintenanceAvailable 明确判定；缺省表示旧后端，仍按市场游戏 ID 兼容。
 * 未知状态不能被当成已停止；部署中、删除中、离线都给出具体原因。
 */
export function maintenanceBlockers(instance: MaintenanceContext | undefined): string[] {
  if (instance === undefined) {
    return ['实例详情尚未读取'];
  }
  const blockers: string[] = [];
  if (instance.steamMaintenanceAvailable === false) {
    blockers.push(
      '该实例未绑定可直接维护的 Steam 部署（模板派生的实例请在实例侧栏用「更新/重装」按模板维护），不能使用 Steam 更新、校验或重装。',
    );
  } else if ((instance.marketGameId ?? '').trim() === '') {
    blockers.push('该实例没有市场游戏 ID（手动创建或旧实例），不能使用更新、校验或重装。');
  }
  const status = (instance.status ?? '').trim();
  if (status === 'nodeOffline') {
    blockers.push('节点离线；无法派发 Steam 任务，恢复连接后再试。');
  } else if (status === 'deleting') {
    blockers.push('实例正在删除流程中，不再接受 Steam 维护操作。');
  } else if (status === 'creating') {
    blockers.push('实例仍在创建中，完成后再维护。');
  } else if (status === 'deploying') {
    blockers.push('已有 Steam 部署/维护操作在进行中；先按原操作编号核对结果。');
  }
  const state = (instance.state ?? '').trim().toLowerCase();
  if (state === 'running' || state === 'starting' || state === 'stopping') {
    blockers.push('实例正在运行或切换运行状态；更新、校验与重装都要求实例已停止。');
  } else if (state !== 'stopped' && state !== 'exited') {
    blockers.push('实例运行状态不是已停止（或状态未知）；请先核对实际状态，不能当作已停止。');
  }
  return blockers;
}

/** 重装必须显式勾选二次确认；取消勾选则不提交 */
export function maintenanceConfirmError(
  action: SteamMaintenanceAction,
  confirmed: boolean,
): string | undefined {
  return action === 'reinstall' && !confirmed
    ? '重装会清空该部署目录；请先勾选确认，确认节点、游戏、实例和目录都正确。'
    : undefined;
}

/** 目录所属节点地址，供部署与维护确认文案复用 */
export function directoryOwnerText(displayName: string, directory: string): string {
  const name = displayName.trim() === '' ? '未命名实例' : displayName.trim();
  const path = directory.trim() === '' ? '（目录未读取）' : directory.trim();
  return `${name} · ${path}`;
}

/**
 * 认证状态文案：优先已提交应答与当前挑战，其次区分已受理/等待下一步。
 * 读取可能落后实时挑战，这里只描述界面已知事实，不推断登录成功，也不建议重发。
 */
export function authOperationNote(operation: SteamOperation | undefined, answered = false): string {
  if (operation === undefined) {
    return '';
  }
  const meta = operationPhaseMeta(operation.phase);
  if (meta.success) {
    return '认证已完成；可刷新账号列表核对当前账号。';
  }
  if (meta.failure) {
    return `${operation.error?.trim() || '认证未完成，节点没有给出原因'}。可重新发起一次认证，但不能重放上一次的密码或验证码。`;
  }
  if (meta.needsReview) {
    return '认证结果需人工核对：请按原操作编号查询节点状态，再点「重新读取操作状态」。';
  }
  const privacy = '密码与验证码仅用于本次应答。';
  if (answered) {
    return `本次应答已提交，等待节点返回结果或下一个挑战。${privacy}页面会继续查询原操作，同一挑战只提交一次。`;
  }
  if (operation.challenge !== undefined) {
    return `认证进行中；${privacy}请按上方提示完成本次挑战，只提交一次；页面会继续查询原操作。`;
  }
  const phase = (operation.phase ?? '').trim();
  if (!meta.known) {
    return `原操作返回了未识别的阶段「${phase === '' ? '空' : phase}」；${privacy}页面会继续查询，请按操作编号核对。`;
  }
  if (phase === 'pending') {
    return `认证已受理，等待节点开始执行。${privacy}关闭窗口后节点任务继续运行，可按操作编号继续查询。`;
  }
  return `认证进行中，等待认证输出或在手机上批准登录。${privacy}页面会继续查询原操作。`;
}

/** 四步引导向导步骤：0 部署类型 -> 1 目标节点与环境检测 -> 2 Steam 账户 -> 3 可部署游戏 */
export type DeployWizardStep = 0 | 1 | 2 | 3;

export type GameLoginFilter = 'all' | 'anonymous' | 'account';

export type EnvironmentCheckStatus = 'idle' | 'loading' | 'error' | 'ready' | 'notReady';

export interface EnvironmentCheckView extends DeployToneMeta {
  status: EnvironmentCheckStatus;
  /** 醒目的检测状态标签，例如「环境检测：就绪」 */
  headline: string;
  description: string;
}

/**
 * 节点环境检测的纯状态投影：只根据当前节点的预检接口与加载状态给出结论，
 * 未拿到当前节点最新结果前不判定为就绪。
 */
export function environmentCheckView(
  catalog: SteamDeploymentCatalog | undefined,
  phase: 'idle' | 'loading' | 'ready' | 'error',
  error?: string,
): EnvironmentCheckView {
  if (phase === 'idle') {
    return {
      status: 'idle',
      label: '待检测',
      headline: '环境检测：等待选择节点',
      tone: 'grey',
      description: '选择在线节点后检测平台架构、运行环境与 Steam 部署能力。',
    };
  }
  if (phase === 'loading' && catalog === undefined) {
    return {
      status: 'loading',
      label: '检测中',
      headline: '环境检测：检测中',
      tone: 'blue',
      description: '正在向目标节点核验平台架构、运行环境、目录起点与可部署清单…',
    };
  }
  if (phase === 'error' && catalog === undefined) {
    return {
      status: 'error',
      label: '读取失败',
      headline: '环境检测：读取失败',
      tone: 'red',
      description: error?.trim() || '读取该节点预检失败；请重试后再继续。',
    };
  }
  if (catalog !== undefined && catalog.ready === true) {
    const count = (catalog.games ?? []).length;
    return {
      status: 'ready',
      label: '就绪',
      headline: '环境检测：就绪',
      tone: 'green',
      description:
        count > 0
          ? `环境就绪，当前平台可部署 ${count} 款游戏。`
          : '环境就绪，可进入下一步。',
    };
  }
  const blockerCount = (catalog?.blockers ?? []).length;
  const warnings = catalog?.warnings ?? [];
  if (blockerCount === 0 && (catalog?.nativeConfirmationRequired === true || warnings.length > 0)) {
    return {
      status: 'notReady',
      label: '有警告',
      headline: '环境检测：有警告，可继续',
      tone: 'amber',
      description:
        catalog?.nativeConfirmationRequired === true
          ? '未找到可用的 Docker 或 Steam Games 镜像；仅作告警。可继续下一步，并在确认后复查 Linux 原生 SteamCMD 环境。'
          : `检测到 ${warnings.length} 项环境提醒，不阻塞下一步；请留意下方说明。`,
    };
  }
  return {
    status: 'notReady',
    label: '未就绪',
    headline: '环境检测：未就绪',
    tone: 'amber',
    description:
      blockerCount > 0
        ? `检测到 ${blockerCount} 项阻塞条件；请先按下方提示处理后再重新检测。`
        : '节点预检未通过；请先确认节点插件与运行环境，再重新检测。',
  };
}

/**
 * 是否启用了 Steam 部署类型：
 * 后端明确返回空数组时视为未启用；接口暂时报错时沿用默认 Steam 允许进入选节点阶段（最终仍由后端校验）。
 */
export function isSteamTypeSupported(
  types: GameDeploymentType[] | undefined,
  typesLoading: boolean,
  typesError?: string,
): boolean {
  if (typesLoading) {
    return false;
  }
  if ((types ?? []).some((item) => item.id === 'steam')) {
    return true;
  }
  return types === undefined && typesError !== undefined;
}

/** 节点内有效的 Steam 账号选择：当前所选仍在列表时保留，否则回退到当前默认账号或首个账号 */
export function resolveSelectedAccountId(
  accounts: SteamAccounts | undefined,
  currentId: string,
): string {
  const list = accounts?.accounts ?? [];
  if (list.length === 0) {
    return '';
  }
  const trimmed = currentId.trim();
  if (trimmed !== '' && list.some((item) => item.accountId === trimmed)) {
    return trimmed;
  }
  const activeId = (accounts?.activeAccountId ?? '').trim();
  if (activeId !== '' && list.some((item) => item.accountId === activeId)) {
    return activeId;
  }
  return list[0].accountId;
}

export interface DeployWizardGateInput {
  typeId: string;
  steamSupported: boolean;
  typesLoading: boolean;
  nodeSelected: boolean;
  catalogReady: boolean;
  loginMode: SteamLoginMode;
  accounts: SteamAccounts | undefined;
  selectedAccountId: string;
}

export function canProceedFromTypeStep(
  typeId: string,
  steamSupported: boolean,
  typesLoading: boolean,
): boolean {
  return !typesLoading && steamSupported && typeId === 'steam';
}

export function canProceedFromNodeStep(input: Pick<
  DeployWizardGateInput,
  'typeId' | 'steamSupported' | 'typesLoading' | 'nodeSelected' | 'catalogReady'
>): boolean {
  return (
    canProceedFromTypeStep(input.typeId, input.steamSupported, input.typesLoading) &&
    input.nodeSelected &&
    input.catalogReady
  );
}

export function canProceedFromAccountStep(
  loginMode: SteamLoginMode,
  accounts: SteamAccounts | undefined,
  selectedAccountId: string,
): boolean {
  if (loginMode === 'anonymous') {
    return true;
  }
  const id = selectedAccountId.trim();
  if (id === '') {
    return false;
  }
  return (accounts?.accounts ?? []).some((item) => item.accountId === id);
}

/** 计算当前向导最高可直达的步骤索引（用于顶部 Steps 点击门控） */
export function maxReachableDeployStep(input: DeployWizardGateInput): DeployWizardStep {
  if (!canProceedFromTypeStep(input.typeId, input.steamSupported, input.typesLoading)) {
    return 0;
  }
  if (!canProceedFromNodeStep(input)) {
    return 1;
  }
  if (!canProceedFromAccountStep(input.loginMode, input.accounts, input.selectedAccountId)) {
    return 2;
  }
  return 3;
}

/** 组合关键词与登录要求筛选可部署游戏 */
export function filterMarketGamesByLogin(
  games: SteamMarketGame[] | undefined,
  query: string,
  loginFilter: GameLoginFilter,
): SteamMarketGame[] {
  const matched = filterMarketGames(games, query);
  if (loginFilter === 'anonymous') {
    return matched.filter((game) => game.anonymous);
  }
  if (loginFilter === 'account') {
    return matched.filter((game) => !game.anonymous);
  }
  return matched;
}
