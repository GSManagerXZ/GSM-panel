/**
 * 跨节点克隆的草稿预填与载荷组装纯逻辑（不依赖 React、不发请求）。
 *
 * 目标节点按自身能力独立选择运行方式、目录、镜像与参数；只在新目录里创建，
 * 不复用源目录。同平台时可以源实例的配置作为默认值，但必须按目标能力清洗；
 * 跨平台时不把源启动命令、停止命令、宿主挂载、路径与 JDK 环境 ID 当作已适配值。
 * 成员、到期与自动删除策略默认不继承，只有用户在克隆表单里明确填写才提交。
 */
import type {
  CloneConnectivityResult,
  CloneInstanceInput,
  InstanceDetail,
  InstanceFeatures,
  InstanceMode,
  InstanceNodeOptions,
  InstanceSummary,
} from '../../api/instances';
import { defaultCloneName, suggestedCloneDirectory } from './cloneModel.ts';
import {
  availableModes,
  buildCreatePayload,
  configDraftFromValue,
  cpuCoresText,
  emptyConfigDraft,
  featuresForMode,
  newWizardDraft,
  validateWorkDir,
  type ConfigDraft,
  type FieldErrors,
  type StepContext,
  type WizardDraft,
} from './model.ts';
import {
  defaultDirectoryView,
  editableInstanceDirectory,
  suggestedFilePathOf,
  validateVirtualDirectory,
} from './directoryModel.ts';

export type OsFamily = 'linux' | 'windows' | 'unknown';

/** 操作系统家族只用于判断能否把源参数当同平台默认值；未知按跨平台保守处理 */
export function osFamily(os: string | undefined): OsFamily {
  const value = (os ?? '').trim();
  if (/^linux/i.test(value)) {
    return 'linux';
  }
  if (/^win/i.test(value)) {
    return 'windows';
  }
  return 'unknown';
}

export function samePlatform(sourceOs: string | undefined, targetOs: string | undefined): boolean {
  const source = osFamily(sourceOs);
  const target = osFamily(targetOs);
  return source !== 'unknown' && source === target;
}

export interface ClonePrefillParams {
  source: InstanceSummary;
  /** 源实例详情；不可用时只按列表信息预填名称、预设与目标节点的建议目录 */
  detail?: InstanceDetail;
  targetNodeId: string;
  targetOptions?: InstanceNodeOptions;
  /** 源节点的实例选项，只用于读取源平台；不可用时按跨平台保守处理 */
  sourceOptions?: InstanceNodeOptions;
}

export interface ClonePrefill {
  draft: WizardDraft;
  /** 未预填或已按目标能力调整的说明，供界面逐条展示 */
  notes: string[];
  sameNode: boolean;
  samePlatform: boolean;
}

function hasLimits(config: ConfigDraft): boolean {
  return (
    config.cpuMillicores.trim() !== '' ||
    config.memoryMiB.trim() !== '' ||
    config.taskLimit.trim() !== ''
  );
}

/**
 * 在目标节点上给出一个全新的建议目录：
 * - 同节点：沿用源目录的兄弟目录（追加 -copy），仍是原视图；
 * - 跨节点或同节点无法映射时：使用目标节点自己生成的新目录建议（/ 视图优先，否则宿主路径）；
 * - 目录永远不是源目录本身，且 createDirectory 恒为 true（克隆不接受已有目录）。
 */
function initWithNewWorkDir(
  draft: WizardDraft,
  sourceWorkDir: string,
  targetNodeId: string,
  sourceNodeId: string,
  targetOptions: InstanceNodeOptions | undefined,
): void {
  const sameNode = targetNodeId !== '' && targetNodeId === sourceNodeId;
  let view: 'file' | 'host' = defaultDirectoryView(targetOptions);
  let path = '';
  if (sameNode && sourceWorkDir.trim() !== '') {
    const initial = editableInstanceDirectory(sourceWorkDir, targetOptions);
    const sibling = suggestedCloneDirectory(initial.path);
    if (sibling !== '') {
      if (initial.view === 'file') {
        if (validateVirtualDirectory(sibling) === undefined) {
          path = sibling;
          view = 'file';
        }
      } else if (validateWorkDir(sibling, targetOptions?.os) === undefined) {
        path = sibling;
        view = 'host';
      }
    }
  }
  if (path === '') {
    view = defaultDirectoryView(targetOptions);
    if (view === 'file') {
      const suggested = suggestedFilePathOf(targetOptions) ?? '';
      path = validateVirtualDirectory(suggested) === undefined ? suggested : '';
    } else {
      const suggested = targetOptions?.suggestedPath ?? '';
      path = suggested !== '' && validateWorkDir(suggested, targetOptions?.os) === undefined ? suggested : '';
    }
  }
  draft.workDir = path;
  draft.workDirView = view;
  draft.workDirSource = path === '' ? 'manual' : 'suggested';
  draft.createDirectory = true;
  const generation = (targetOptions?.directoryGeneration ?? '').trim();
  draft.directoryGeneration = view === 'file' && generation !== '' ? generation : undefined;
}

function clearUnsupportedConfig(
  mode: InstanceMode,
  config: ConfigDraft,
  features: InstanceFeatures,
  notes: string[],
): void {
  if (hasLimits(config) && !features.limits) {
    config.cpuMillicores = '';
    config.memoryMiB = '';
    config.taskLimit = '';
    notes.push('目标节点未声明该方式的资源限额能力，CPU、内存与任务数限额未预填。');
  }
  if (mode === 'pty') {
    config.cpuCores = '';
    return;
  }
  if (config.cpuCores.trim() !== '' && features.cpuCores !== true) {
    config.cpuCores = '';
    notes.push('目标节点未声明 CPU 核心绑定能力，CPU 核心未预填。');
  }
  if (mode === 'native') {
    if (config.managedStdin && features.managedStdin !== true) {
      config.managedStdin = false;
      notes.push('目标节点未声明受管 stdin 能力，该开关未预填。');
    }
    if (config.stopInput !== '') {
      config.stopInput = '';
    }
    return;
  }
  // Docker
  if (!features.udp) {
    const before = config.ports.length;
    config.ports = config.ports.filter((port) => port.protocol !== 'udp');
    if (before !== config.ports.length) {
      notes.push('目标节点未声明 UDP 端口能力，UDP 端口映射未预填。');
    }
  }
  if (!features.env && config.env.length > 0) {
    config.env = [];
    notes.push('目标节点未声明环境变量能力，环境变量未预填。');
  }
  if (!features.workingDir && config.workingDir.trim() !== '') {
    config.workingDir = '';
    notes.push('目标节点未声明容器工作目录能力，容器内工作目录未预填。');
  }
  if (!features.networkMode && config.networkMode === 'host') {
    config.networkMode = 'bridge';
    notes.push('目标节点未声明网络类型能力，网络类型按 bridge 预填且不提交该字段。');
  }
  if (!features.stopInput && config.stopInput !== '') {
    config.stopInput = '';
    notes.push('目标节点未声明停止命令能力，停止命令未预填。');
  }
}

/**
 * 生成克隆配置草稿。返回的 draft 已包含目标节点、运行方式、全新目录、可预填参数与空分配；
 * 成员列表为空、不设到期、关闭自动删除（与创建实例默认一致）。
 */
export function buildClonePrefill(params: ClonePrefillParams): ClonePrefill {
  const { source, detail, targetNodeId, targetOptions, sourceOptions } = params;
  const sourceNodeId = source.nodeId;
  const sameNode = targetNodeId !== '' && targetNodeId === sourceNodeId;
  const platform = samePlatform(sourceOptions?.os, targetOptions?.os);
  const notes: string[] = [];
  const draft = newWizardDraft();
  draft.nodeId = targetNodeId;
  draft.name = defaultCloneName(detail?.name ?? source.name ?? '');
  draft.gamePresetId = (detail?.gamePresetId ?? source.gamePresetId ?? '').trim();
  initWithNewWorkDir(
    draft,
    detail?.workDir ?? source.workDir ?? '',
    targetNodeId,
    sourceNodeId,
    targetOptions,
  );

  if (targetOptions === undefined) {
    notes.push('尚未读取目标节点能力，运行方式与参数未预填。');
    return { draft, notes, sameNode, samePlatform: platform };
  }
  const modes = availableModes(targetOptions);
  const rawMode = (detail?.mode ?? source.mode ?? '').trim();
  if (rawMode !== 'native' && rawMode !== 'pty' && rawMode !== 'docker') {
    notes.push(
      rawMode === ''
        ? '未读取到源实例的运行方式，请按目标节点的能力选择运行方式并填写参数。'
        : `源运行方式「${rawMode}」未识别，请按目标节点的能力重新选择运行方式。`,
    );
    return { draft, notes, sameNode, samePlatform: platform };
  }
  if (!modes.includes(rawMode)) {
    notes.push(
      `目标节点不支持源实例的运行方式「${cloneModeLabel(rawMode)}」，未预填运行方式与参数；请重新选择目标节点支持的方式并填写。`,
    );
    return { draft, notes, sameNode, samePlatform: platform };
  }
  draft.mode = rawMode;
  if (detail?.config === undefined || detail.config.mode !== rawMode) {
    return { draft, notes, sameNode, samePlatform: platform };
  }

  const config = configDraftFromValue(rawMode, detail.config, emptyConfigDraft());
  if (rawMode === 'native' || rawMode === 'docker') {
    config.cpuCores = cpuCoresText(detail.config.cpuCores);
  }

  // 运行环境（JDK）绑定属于所在节点；只有同一节点才保留
  const sourceConfig = detail.config;
  const sourceEnvironmentId =
    sourceConfig.mode !== 'docker' && typeof sourceConfig.environmentId === 'string'
      ? sourceConfig.environmentId
      : '';
  config.environmentId = sameNode ? sourceEnvironmentId : '';
  if (!sameNode && sourceEnvironmentId !== '') {
    notes.push('源节点的运行环境（JDK）绑定不适用于目标节点，已留空；请在目标节点重新选择。');
  }
  if (!sameNode && config.cpuCores.trim() !== '') {
    config.cpuCores = '';
    notes.push('CPU 核心绑定与源节点硬件对应，跨节点未预填；如需绑定请在目标节点重新填写核心序号。');
  }
  // 停止命令是目标平台的命令：先取源值，跨平台时再清空并说明；原生普通进程没有停止命令
  config.stopInput = rawMode === 'native' ? '' : (detail.stopInput ?? '');

  // Docker 镜像必须已在目标节点本机存在，才可作为默认值
  if (rawMode === 'docker') {
    const image = config.image.trim();
    const images = Array.isArray(targetOptions.images) ? targetOptions.images : [];
    if (image !== '' && !images.includes(image)) {
      config.image = '';
      notes.push(`目标节点未发现源镜像「${image}」，镜像未预填；请选择或填写目标节点已有镜像。`);
    } else if (image !== '' && !platform) {
      notes.push('镜像已在目标节点存在，但源实例运行于另一系统；请核对目标平台与架构是否适用。');
    }
  }

  if (!platform) {
    // 跨平台（或任一端平台未知）：不把原系统命令、路径、宿主挂载当作已适配值
    if (config.startCommand.trim() !== '') {
      config.startCommand = '';
      notes.push('源启动命令属于另一个操作系统，未预填；请按目标平台重新填写启动命令。');
    }
    if (config.stopInput !== '') {
      config.stopInput = '';
      notes.push('源停止命令属于另一个操作系统，未预填；请按目标平台重新填写或留空。');
    }
    if (rawMode === 'docker') {
      if (config.mounts.length > 0) {
        config.mounts = [];
        notes.push('跨平台未预填挂载；请按目标平台重新添加数据挂载，并确保把新工作目录加入挂载。');
      }
      if (config.workingDir.trim() !== '') {
        config.workingDir = '';
        notes.push('跨平台未预填容器内工作目录；请按目标镜像重新填写或留空。');
      }
    }
    if (config.networkMode === 'host') {
      config.networkMode = 'bridge';
      notes.push('跨平台未沿用 host 网络，按 bridge 预填；请按目标节点能力确认。');
    }
  } else {
    if (!sameNode && rawMode === 'docker') {
      const dropped = config.mounts.filter((mount) => mount.useWorkDir !== true).length;
      config.mounts = config.mounts.filter((mount) => mount.useWorkDir === true);
      if (dropped > 0) {
        notes.push('源宿主绝对路径挂载只在源节点有效，跨节点未预填；请按目标节点路径重新添加（使用目标工作目录的挂载已保留）。');
      }
      if (config.image !== '') {
        notes.push('镜像已在目标节点存在时预填；请核对镜像版本与目标节点架构是否适用。');
      }
    }
  }

  clearUnsupportedConfig(rawMode, config, featuresForMode(targetOptions, rawMode), notes);
  draft.config = config;
  return { draft, notes, sameNode, samePlatform: platform };
}

/**
 * 组装克隆载荷：与创建实例完全同形（复用 buildCreatePayload 的校验与字段换算），
 * 额外携带 excludeMinecraftSaves；createDirectory 恒为 true。
 */
export function buildClonePayload(
  draft: WizardDraft,
  requestId: string,
  excludeMinecraftSaves: boolean,
  context: StepContext = {},
):
  | { ok: true; payload: CloneInstanceInput }
  | { ok: false; errors: FieldErrors } {
  const build = buildCreatePayload({ ...draft, createDirectory: true }, requestId, context);
  if (!build.ok) {
    return build;
  }
  return {
    ok: true,
    payload: {
      ...build.payload,
      createDirectory: true,
      // 后端用指针区分「省略=继承源预设」与「显式空串=通用」；克隆表单清空为通用时必须显式回送空串
      gamePresetId: draft.gamePresetId.trim(),
      excludeMinecraftSaves,
    },
  };
}

/** 预检回执可信校验：必须明确 reachable=true 且源/目标节点与本次请求一致 */
export function isTrustedCloneConnectivity(
  value: unknown,
  sourceNodeId: string,
  targetNodeId: string,
): value is CloneConnectivityResult {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const raw = value as { reachable?: unknown; sourceNodeId?: unknown; targetNodeId?: unknown };
  return (
    raw.reachable === true &&
    typeof raw.sourceNodeId === 'string' &&
    typeof raw.targetNodeId === 'string' &&
    raw.sourceNodeId === sourceNodeId &&
    raw.targetNodeId === targetNodeId
  );
}

/** 同节点不需要跨节点连通性预检；目标缺失或与源不同节点时才需要 */
export function cloneNeedsConnectivity(sourceNodeId: string, targetNodeId: string): boolean {
  return targetNodeId !== '' && targetNodeId !== sourceNodeId;
}

/** 供界面展示的运行方式标签，避免依赖组件内状态 */
export function cloneModeLabel(mode: InstanceMode | ''): string {
  switch (mode) {
    case 'native':
      return '普通进程';
    case 'pty':
      return '通用控制台（PTY）';
    case 'docker':
      return 'Docker';
    default:
      return '未选择';
  }
}
