/**
 * 模板规格与「从模板创建实例」草稿的纯逻辑，不依赖 React、不发请求。
 *
 * - 模板规格可能以节点形状（program/args）或视图形状（startCommand）保存；读取时统一转成
 *   可编辑的 startCommand 视图，保存时只提交 startCommand，不再与旧 program/args 混写。
 * - 模板中的挂载 source 原本指向模板独占目录；本节点创建实例时，等于模板根的主挂载改为
 *   「使用新工作目录」，模板内子挂载按新工作目录宿主路径重定位（未知时保留模板内路径，
 *   由后端按新工作目录重定位），容器内路径一律原样保留。
 * - 与节点实际运行相关但表单不展示的字段（如 stopOnStdinEof、非整 MiB 的内存限额）在
 *   未改动时原样保留；用户主动清空或修改则按新值提交。
 */
import type {
  InstanceConfig,
  InstanceMode,
  InstanceNodeOptions,
} from '../../api/instances';
import type { InstanceTemplateSpec, TemplateView } from '../../api/instanceTemplates';
import {
  configDraftFromValue,
  configValueFromDraft,
  cpuCoresText,
  emptyConfigDraft,
  memoryMiBText,
  newWizardDraft,
  parseCpuCoresText,
  trimTrailingSeparators,
  type ConfigDraft,
  type MountDraft,
  type WizardDraft,
} from '../instances/model.ts';
import { cloneWorkDirHostDirectory, workDirRelativePart } from '../instances/cloneDraft.ts';
import { ENVIRONMENT_KEEP } from '../instances/environmentBinding.ts';

/** 旧版节点形状的命令字段；只在同一个方式内转换，不同方式之间不互相搬运。 */
interface LegacyCommandFields {
  program?: unknown;
  args?: unknown;
}

/** 与节点视图口径一致：空串、含空白或引号的参数用单引号包裹，单引号按 shell 规则转义。 */
export function quoteTemplateArgument(arg: string): string {
  if (arg !== '' && !/\s/.test(arg) && !arg.includes("'") && !arg.includes('"')) {
    return arg;
  }
  return `'${arg.replaceAll("'", `'"'"'`)}'`;
}

/** 模板配置中的运行环境绑定；Docker 或不支持该字段时视为未绑定。 */
function templateEnvironmentId(config: InstanceConfig): string {
  if (config.mode === 'docker') {
    return '';
  }
  return typeof config.environmentId === 'string' ? config.environmentId : '';
}

/** 模板配置 → 可编辑命令文本：已有 startCommand 原样保留；旧形状按 program/args 还原。 */
export function templateStartCommand(mode: InstanceMode, config: InstanceConfig): string {
  if (typeof config.startCommand === 'string') {
    return config.startCommand;
  }
  const legacy = config as unknown as LegacyCommandFields;
  const parts: string[] = [];
  if (mode !== 'docker' && typeof legacy.program === 'string') {
    parts.push(quoteTemplateArgument(legacy.program));
  }
  if (Array.isArray(legacy.args)) {
    for (const arg of legacy.args) {
      if (typeof arg === 'string') {
        parts.push(quoteTemplateArgument(arg));
      }
    }
  }
  return parts.join(' ');
}

export interface TemplateMountRelocation {
  mounts: MountDraft[];
  /** 等于模板根、改为跟随新工作目录的挂载数 */
  followed: number;
  /** 模板内子路径挂载改为新宿主目录下对应子路径的数量 */
  rebased: number;
  /** 新宿主目录未知、仍保留模板内路径（提交时由后端重定位）的子挂载数 */
  anchored: number;
}

/**
 * 把模板规格中的挂载转换到当前选择的新工作目录：
 * - useWorkDir 与外部路径原样保留；
 * - source 等于模板根（或上一轮新宿主目录）：改为 useWorkDir: true，后续改目录自动跟随；
 * - source 严格位于模板根（或上一轮新宿主目录）之下：新宿主目录可确定时改写为
 *   「新宿主目录 + 相同相对后缀」，否则保留在模板根下的对应路径，交由后端重定位；
 * - 容器内 target 与只读标记不动。
 */
export function relocateTemplateMounts(
  mounts: readonly MountDraft[],
  templateRoot: string,
  previousHostDir: string,
  nextHostDir: string,
): TemplateMountRelocation {
  const root = trimTrailingSeparators(templateRoot);
  const previous = trimTrailingSeparators(previousHostDir);
  const next = trimTrailingSeparators(nextHostDir);
  const canNext = next !== '' && next !== '/';
  const canRoot = root !== '' && root !== '/';
  const canPrevious = previous !== '' && previous !== '/';
  const result: TemplateMountRelocation = { mounts: [], followed: 0, rebased: 0, anchored: 0 };
  for (const mount of mounts) {
    if (mount.useWorkDir === true) {
      result.mounts.push(mount);
      continue;
    }
    const relative =
      (canRoot ? workDirRelativePart(mount.source, root) : undefined) ??
      (canPrevious ? workDirRelativePart(mount.source, previous) : undefined);
    if (relative === undefined) {
      result.mounts.push(mount);
      continue;
    }
    if (relative === '') {
      result.followed += 1;
      result.mounts.push({ ...mount, source: '', useWorkDir: true });
      continue;
    }
    if (canNext) {
      result.rebased += 1;
      result.mounts.push({ ...mount, source: `${next}${relative}` });
      continue;
    }
    result.anchored += 1;
    result.mounts.push({ ...mount, source: `${root}${relative}` });
  }
  return result;
}

/** 模板规格 → 草稿（供模板规格编辑与从模板创建共同使用）。 */
export function templateConfigDraft(spec: InstanceTemplateSpec, templateRoot: string): ConfigDraft {
  const mode = spec.mode;
  const view = {
    ...spec.config,
    mode,
    startCommand: templateStartCommand(mode, spec.config),
  } as InstanceConfig;
  const draft = configDraftFromValue(mode, view, {
    ...emptyConfigDraft(),
    stopInput: spec.stopInput ?? '',
  });
  draft.cpuCores = cpuCoresText(spec.config.cpuCores);
  if (mode !== 'docker') {
    draft.environmentId = templateEnvironmentId(spec.config);
  } else {
    draft.mounts = relocateTemplateMounts(draft.mounts, templateRoot, '', '').mounts;
  }
  return draft;
}

/**
 * 模板中指向模板目录之外的 Docker 挂载数量：这类异常遗留项不会默认带入新实例，
 * 需要在运行规格里由用户主动重新添加。
 */
export function templateExternalMountCount(
  template: Pick<TemplateView, 'spec' | 'workDir'>,
): number {
  const config = template.spec?.config;
  if (template.spec?.mode !== 'docker' || config === undefined || config.mode !== 'docker') {
    return 0;
  }
  return config.mounts.filter(
    (mount) =>
      mount.useWorkDir !== true &&
      workDirRelativePart(mount.source ?? '', template.workDir) === undefined,
  ).length;
}

/** 从模板创建实例的初始草稿：名称全新、节点固定为模板节点、预设与运行规格按模板预填。 */
export function buildTemplateCreateDraft(template: TemplateView): WizardDraft {
  const draft = newWizardDraft();
  draft.nodeId = template.nodeId;
  draft.name = `${template.name} 实例`;
  draft.createDirectory = true;
  if (template.spec !== undefined) {
    draft.mode = template.spec.mode;
    draft.gamePresetId = template.spec.gamePresetId ?? '';
    // 模板挂载先归一到模板目录：主挂载改为跟随工作目录，子挂载待新目录确定后重定位。
    draft.config = templateConfigDraft(template.spec, template.workDir);
    if (draft.mode === 'docker') {
      // 只保留指向模板目录（含工作目录引用）的挂载；异常模板中的外部挂载不默认共享。
      draft.config.mounts = draft.config.mounts.filter(
        (mount) =>
          mount.useWorkDir === true ||
          workDirRelativePart(mount.source, template.workDir) !== undefined,
      );
    }
  }
  return draft;
}

/** 创建向导的工作目录变化：把模板挂载从上一个宿主目录重定位到当前目录。 */
export function applyTemplateWorkDir(
  previous: WizardDraft,
  next: WizardDraft,
  templateRoot: string,
  options: InstanceNodeOptions | undefined,
): WizardDraft {
  if (next.mode !== 'docker' || next.config.mounts.length === 0) {
    return next;
  }
  const adjusted = relocateTemplateMounts(
    next.config.mounts,
    templateRoot,
    cloneWorkDirHostDirectory(previous, options),
    cloneWorkDirHostDirectory(next, options),
  );
  return { ...next, config: { ...next.config, mounts: adjusted.mounts } };
}

/**
 * 保留模板中表单未展示、但节点接受的运行参数：
 * - 内存限额字节数未被用户改写（界面显示文本与模板一致）时，原样保留原始字节串，
 *   避免非整 MiB 的限额只因显示取整而被改写；清空或改动后按新值计算；
 * - stopOnStdinEof、PTY 的 cols/rows 与 recordLogs 在未提供新值时沿用模板原值。
 */
export function preserveTemplateRuntime<T extends InstanceConfig>(
  config: T,
  mode: InstanceMode,
  draft: Pick<ConfigDraft, 'memoryMiB'>,
  original: InstanceTemplateSpec | undefined,
): T {
  if (original === undefined || original.mode !== mode) {
    return config;
  }
  const source = original.config as unknown as Record<string, unknown>;
  const next: Record<string, unknown> = { ...config };
  const savedLimits = source.limits as { memoryBytes?: unknown } | undefined;
  const savedMemory = savedLimits?.memoryBytes;
  const shownMemory = typeof savedMemory === 'string' ? memoryMiBText(savedMemory) : '';
  if (
    typeof savedMemory === 'string' &&
    savedMemory !== '' &&
    shownMemory !== '' &&
    draft.memoryMiB.trim() === shownMemory
  ) {
    const limits = next.limits as Record<string, unknown> | undefined;
    if (limits !== undefined) {
      next.limits = { ...limits, memoryBytes: savedMemory };
    }
  }
  if (mode !== 'docker') {
    // 普通进程的 recordLogs 在表单里可改，已有新值时不覆盖；PTY 表单不展示该项，沿用模板值。
    if (typeof source.recordLogs === 'boolean' && (mode === 'pty' || next.recordLogs === undefined)) {
      next.recordLogs = source.recordLogs;
    }
    if (typeof source.stopOnStdinEof === 'boolean') {
      next.stopOnStdinEof = source.stopOnStdinEof;
    }
    if (mode === 'pty') {
      if (typeof source.cols === 'number' && next.cols === undefined) {
        next.cols = source.cols;
      }
      if (typeof source.rows === 'number' && next.rows === undefined) {
        next.rows = source.rows;
      }
    }
  }
  return next as T;
}

/**
 * 模板规格编辑的提交配置：只从当前草稿重新组装可见字段，再合并未展示的兼容字段。
 * 只提交 startCommand，不再带旧 program/args；CPU 核心清空即省略（解除），
 * 运行环境清空即省略（不指定），选择「保持原绑定」时保留原值。
 */
export function buildTemplateSpecConfig(input: {
  mode: InstanceMode;
  draft: ConfigDraft;
  original?: InstanceTemplateSpec;
}): InstanceConfig {
  const { mode, draft, original } = input;
  const config: Record<string, unknown> = {
    ...(configValueFromDraft(mode, draft) as unknown as Record<string, unknown>),
  };
  if (mode !== 'docker') {
    const selection = draft.environmentId.trim();
    const saved = original === undefined ? '' : templateEnvironmentId(original.config).trim();
    if (selection === ENVIRONMENT_KEEP) {
      if (saved !== '') {
        config.environmentId = saved;
      }
    } else if (selection !== '') {
      config.environmentId = selection;
    }
  }
  const cores = parseCpuCoresText(draft.cpuCores);
  if (cores.ok && cores.cores !== undefined) {
    config.cpuCores = cores.cores;
  }
  return preserveTemplateRuntime(config as unknown as InstanceConfig, mode, draft, original);
}

/** 确认阶段的 Docker 数据挂载摘要；主挂载显示为当前新工作目录，不展示模板目录。 */
export function templateMountSummary(draft: Pick<WizardDraft, 'workDir' | 'config'>): string {
  const mounts = draft.config.mounts;
  if (mounts.length === 0) {
    return '未配置';
  }
  return mounts
    .map((mount) => {
      const source =
        mount.useWorkDir === true
          ? `工作目录（${draft.workDir === '' ? '未填写' : draft.workDir}）`
          : mount.source;
      const target = mount.target.trim() === '' ? '未填写容器路径' : mount.target.trim();
      return `${source} → ${target}${mount.readOnly ? '（只读）' : ''}`;
    })
    .join('；');
}
