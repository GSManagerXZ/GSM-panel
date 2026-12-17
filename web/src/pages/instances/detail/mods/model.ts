import type { InstanceDetail, MinecraftModCore } from '../../../../api/instances';
import type { PanelNodeModeView } from '../../../../api/nodeMode';

type DialogPhase = 'closed' | 'open' | 'closing' | 'reopening';

// 快速重开也先等 Semi 销毁旧工作区并归还焦点，不复用旧的请求和轮询。
export function modDialogPhase(phase: DialogPhase, event: 'open' | 'close' | 'afterClose'): DialogPhase {
  if (event === 'open') return phase === 'closing' || phase === 'reopening' ? 'reopening' : 'open';
  if (event === 'close') return phase === 'open' ? 'closing' : phase;
  if (phase === 'reopening') return 'open';
  return phase === 'closing' ? 'closed' : phase;
}

export interface Target {
  nodeId: string;
  instanceId: string;
}

export interface Selection {
  source: string;
  projectId: string;
  versionId: string;
  fileId: string;
}

export interface Install extends Selection {
  requestId: string;
  /** 目标 Minecraft 版本；实例有原部署或已记住的版本时可省略 */
  minecraftVersion?: string;
}

export interface Project {
  source: string;
  projectId: string;
  title: string;
  description: string;
}

export interface Dependency {
  projectId: string;
  versionId?: string;
}

export interface ModFile {
  fileId: string;
  name: string;
  size: number;
  required?: Dependency[];
  conflicts?: Dependency[];
  blockers?: string[];
}

export interface Release {
  versionId: string;
  name: string;
  files: ModFile[];
}

export const statusText = {
  preparing: '正在准备', queued: '排队中', running: '安装中',
  installed: '已核对文件，下次启动时加载', failed: '安装失败', canceled: '已取消',
  needsReview: '结果待核实，请按原号查证，不要重复安装', notPublished: '已确认未发布',
};

export interface Operation extends Target, Install {
  operationId: string;
  status: keyof typeof statusText;
  phase?: string;
  message?: string;
  taskId?: string;
  installed?: { name: string; sha256: string };
  alreadyInstalled?: boolean;
  canCancel?: boolean;
  cancelRequested?: boolean;
}

export interface Maintenance extends Target {
  eligible: boolean;
  canInstall: boolean;
  reason?: string;
  nodeName?: string;
  instanceName?: string;
  /** 按实例游戏预设匹配的加载器；被阻断时仍可能带回 */
  core?: InstanceDetail['minecraftCore'];
  /** 默认使用的版本：原部署版本或实例最近一次安装所选版本；手工或独立实例可能没有 */
  minecraftVersion?: string;
  /** 沿用的原部署构建；按预设匹配的实例没有，不代表不能安装 */
  build?: string;
  runningState?: string;
  folder?: string;
  sources?: string[];
  entries?: { name: string; sha256: string; installed?: Selection | null }[];
  operations?: Operation[];
}

export function sameTarget(instance: Target, data: Target) {
  return data?.instanceId === instance.instanceId && data.nodeId === instance.nodeId;
}

export function targetProblem(view: PanelNodeModeView | undefined, nodeId: string, bound?: string) {
  if (!view || (view.mode === 'single' && (view.nodeCount !== 1 || view.singleNodeId !== nodeId))) {
    return '无法核实当前模式与实例节点，请刷新节点名册。';
  }
  return bound && bound !== nodeId ? '当前目标与实例所属节点不同，请核对节点模式或退出预览。' : '';
}

/** 按实例预设匹配的全部加载器；安装资格仍由节点预检核实。 */
export const MOD_CORES: readonly MinecraftModCore[] = [
  'paper', 'spigot', 'bukkit', 'purpur', 'folia', 'leaves', 'pufferfish', 'fabric', 'forge', 'neoforge',
];

const MOD_PLUGIN_CORES: readonly string[] = ['paper', 'spigot', 'bukkit', 'purpur', 'folia', 'leaves', 'pufferfish'];

const MOD_CORE_LABELS: Record<MinecraftModCore, string> = {
  paper: 'Paper', spigot: 'Spigot', bukkit: 'Bukkit', purpur: 'Purpur', folia: 'Folia', leaves: 'Leaves', pufferfish: 'Pufferfish',
  fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge',
};

export function supported(core?: string): core is MinecraftModCore {
  return MOD_CORES.includes(core as MinecraftModCore);
}

export function coreLabel(core?: string) {
  return supported(core) ? MOD_CORE_LABELS[core] : '';
}

/** 插件类核心安装到 plugins/，模组类安装到 mods/；未核实核心时为空。 */
export function targetFolder(core?: string) {
  if (MOD_PLUGIN_CORES.includes(core ?? '')) return 'plugins';
  return supported(core) ? 'mods' : '';
}

/** 选择器提供的常用版本；也可手填任意合法版本号，后端按原样匹配市场。 */
export const COMMON_MINECRAFT_VERSIONS: readonly string[] = [
  '1.21.11', '1.21.8', '1.21.5', '1.21.4', '1.21.1', '1.20.6', '1.20.4', '1.20.1', '1.19.4', '1.19.2', '1.18.2', '1.16.5', '1.12.2',
];

export function validMinecraftVersion(value: string) {
  return /^[A-Za-z0-9._+-]{1,128}$/.test(value);
}

/** 预检带回的默认版本：原部署版本或实例最近一次安装所选版本，手工或独立实例可能没有。 */
export function defaultModVersion(data: Maintenance) {
  const version = data.minecraftVersion?.trim() ?? '';
  return validMinecraftVersion(version) ? version : '';
}

export function modVersionProblem(version: string) {
  if (!version) return '请先选择目标 Minecraft 版本，再搜索和安装。';
  if (!validMinecraftVersion(version)) return 'Minecraft 版本格式无效，请填写如 1.21.4 的版本号。';
  return '';
}

/** 预检通过即可按预设安装；不要求原部署记录或加载器构建，目标版本由市场选择器提供。 */
export function installProblem(data: Maintenance, core?: string) {
  if (!supported(core) || data.core !== core || !data.eligible) {
    return data.reason || '未核实实例预设、目标目录或节点能力，请核对实例设置。';
  }
  if (!data.canInstall) {
    return data.reason || '尚未确认可以安装，请在实例停止后重新核对。';
  }
  return '';
}

export function verifyAssignedTarget(previous: Maintenance, current: Maintenance) {
  const reason = installProblem(current, previous.core);
  if (reason) return { ok: false, reason };
  if (!sameTarget(previous, current) || current.minecraftVersion !== previous.minecraftVersion || current.build !== previous.build) {
    return { ok: false, reason: '实例目标、默认游戏版本或原部署构建已变化，请重新核对后选择文件。' };
  }
  return { ok: true };
}

export function canCancelOperation(op: Operation) {
  return op.canCancel === true && (op.status === 'queued' || op.status === 'running') && !op.cancelRequested;
}

export function modAccessDenied(status: number, path: string) {
  // 单个操作或项目不存在，不代表实例权限已失效。
  return status === 401 || status === 403 || (status === 404 && path.endsWith('/minecraft/maintenance'));
}

export function installRejected(status: number) {
  // 派发后也可能撤权，授权错误不能证明节点未受理。
  return status === 400 || status === 409 || status === 422;
}

export function pending(op: Operation) {
  return op.status === 'preparing' || op.status === 'queued' || op.status === 'running';
}

export function validId(value: string) {
  return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
}

export function checkedOperation(target: Target, id: string, op: Operation, expected?: Install) {
  if (!sameTarget(target, op) || !id || op.operationId !== id || op.requestId !== id ||
      !Object.hasOwn(statusText, op.status) || !op.source || !op.projectId || !op.versionId || !op.fileId ||
      (expected && (expected.requestId !== id || expected.source !== op.source ||
        expected.projectId !== op.projectId || expected.versionId !== op.versionId || expected.fileId !== op.fileId ||
        expected.minecraftVersion !== undefined && op.minecraftVersion !== undefined &&
        expected.minecraftVersion !== op.minecraftVersion))) {
    throw new Error('操作回执与原目标、编号或所选文件不符，请核对原操作。');
  }
  if (op.status === 'installed' && (!op.installed?.name || !/^[a-f\d]{64}$/i.test(op.installed.sha256))) {
    throw new Error('缺少已安装文件名或有效的 SHA-256，无法确认安装结果。');
  }
  return op;
}

export function storageKey(username: string, target: Target) {
  return `gsm:mc-mod:v1:${JSON.stringify([username, target.nodeId, target.instanceId])}`;
}

export function recall(key: string): Install | undefined {
  const raw = localStorage.getItem(key);
  if (!raw) return;
  const input: Install = JSON.parse(raw);
  if (!validId(input?.requestId) || ![input?.source, input?.projectId, input?.versionId, input?.fileId]
    .every(value => typeof value === 'string' && value.trim())) {
    throw new Error('浏览器保存的原操作信息不完整，请在任务中心核对。');
  }
  return input;
}

export function release(key: string, id: string) {
  if (recall(key)?.requestId === id) localStorage.removeItem(key);
}

/** 核对期间切走目标或另一提交已认领时，不得再写。先保存原号，断线后只允许查询。 */
export async function claimInstall(key: string, input: Install, verify: () => Promise<{ ok: boolean; reason?: string }>, active: () => boolean) {
  const result = await verify();
  if (!active() || !result.ok) throw new Error(result.reason || '目标已变更，请重新核对。');
  const previous = recall(key);
  if (previous) throw new Error(`请重新打开并先查证原操作 ${previous.requestId}。`);
  localStorage.setItem(key, JSON.stringify(input));
}
