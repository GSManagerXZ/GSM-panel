/**
 * Minecraft Java 部署的纯逻辑：核心/版本清单展示、运行环境筛选、草稿校验、请求载荷与幂等指纹、
 * 默认目录、环境与操作投影。不依赖 React、不发请求，便于 `node --test` 直接覆盖。
 * 未识别的阻塞码、阶段、来源与 Java 版本一律原样展示，不猜测语义。
 */
import type {
  DeployOperationView,
  GameDeploymentType,
  MinecraftBlocker,
  MinecraftCatalog,
  MinecraftCore,
  MinecraftDeploymentInput,
  MinecraftEnvironment,
  MinecraftInstanceInput,
  MinecraftInstanceMode,
  MinecraftRuntime,
  MinecraftServerOptions,
} from '../../api/gameDeployments';
import type {
  InstanceConfig,
  InstanceFeatures,
  InstanceMount,
  InstanceNodeOptions,
  InstancePort,
} from '../../api/instances';
import type { DeployToneMeta } from './model';
import { validateDeploymentDirectory } from './model.ts';
import {
  DOCKER_HOST_PORTS_CONFLICT,
  isAbsoluteUnixPath,
  parseCpuCoresText,
  validateCpuCoresText,
  validateStopInput,
  type FieldErrors,
} from '../instances/model.ts';
import { submissionConfig, validateDockerPorts } from '../instances/portModel.ts';
import {
  directoryRootOf,
  suggestedFilePathOf,
  validateVirtualDirectory,
  type DirectoryViewMode,
} from '../instances/directoryModel.ts';

export const MINECRAFT_TYPE_ID = 'minecraft';

/** EULA 链接只在用户点击时打开；勾选状态默认未选中，必须显式同意后才提交 */
export const MINECRAFT_EULA_URL = 'https://aka.ms/MinecraftEULA';

/** 节点没有返回署名时使用的固定文案与主页，避免页面缺字段时丢掉 MSL 署名 */
export const MINECRAFT_ATTRIBUTION = '本服务由MSL开服器提供';
export const MINECRAFT_HOME = 'https://www.mslmc.cn';

export const MINECRAFT_MEMORY_MIN_MB = 128;
export const MINECRAFT_MEMORY_MAX_MB = 262144;
export const MINECRAFT_DEFAULT_MEMORY_MIN_MB = 1024;
export const MINECRAFT_DEFAULT_MEMORY_MAX_MB = 4096;
export const MINECRAFT_DEFAULT_NAME = 'Minecraft Java';

export const MINECRAFT_DEFAULT_SERVER: MinecraftServerOptions = {
  port: 25565,
  onlineMode: true,
  maxPlayers: 20,
  motd: 'A Minecraft Server',
  levelName: 'world',
};

export interface MinecraftCoreMeta {
  id: MinecraftCore;
  label: string;
  summary: string;
  /** 构建号输入说明；原版不接受构建号 */
  buildHint: string;
  supportsBuild: boolean;
}

export const MINECRAFT_CORES: MinecraftCoreMeta[] = [
  {
    id: 'vanilla',
    label: '原版（Vanilla）',
    summary: 'Mojang 官方服务端，版本来自官方清单；不使用构建号。',
    buildHint: '原版不使用构建号',
    supportsBuild: false,
  },
  {
    id: 'paper',
    label: 'Paper',
    summary: 'Paper 服务端（服务端优化分支），按构建号下载；留空使用上游推荐构建。',
    buildHint: '构建号为 1–9 位数字；留空使用上游推荐',
    supportsBuild: true,
  },
  {
    id: 'fabric',
    label: 'Fabric',
    summary: 'Fabric 模组加载器服务端；可填 loader 版本，留空使用上游推荐。',
    buildHint: '最多 32 个版本字符；留空使用上游推荐',
    supportsBuild: true,
  },
  {
    id: 'forge',
    label: 'Forge',
    summary: 'Forge 模组加载器服务端；可填版本，留空使用上游推荐。',
    buildHint: '最多 32 个版本字符；留空使用上游推荐',
    supportsBuild: true,
  },
];

export function minecraftCoreMeta(core: string | undefined): MinecraftCoreMeta | undefined {
  // 后端核心标识是小写；这里按小写比较，避免大小写差异被当成未知核心
  const value = (core ?? '').trim().toLowerCase();
  return MINECRAFT_CORES.find((item) => item.id === value);
}

/** 只有后端返回了 minecraft 类型才显示；接口报错时不擅自放行新类型 */
export function isMinecraftTypeSupported(
  types: GameDeploymentType[] | undefined,
  typesLoading: boolean,
): boolean {
  if (typesLoading) {
    return false;
  }
  return (types ?? []).some((item) => item.id === MINECRAFT_TYPE_ID);
}

export function minecraftSourceText(source: string | undefined): string {
  switch ((source ?? '').trim()) {
    case 'msl':
      return 'MSL 开服器';
    case 'mojang':
      return 'Mojang 官方';
    case 'papermc':
      return 'PaperMC';
    case 'forge':
      return 'Forge';
    default: {
      const raw = (source ?? '').trim();
      return raw === '' ? '未返回来源' : raw;
    }
  }
}

export function minecraftPlatformText(environment: MinecraftEnvironment | undefined): string {
  if (environment === undefined) {
    return '未读取';
  }
  const platform = (environment.platform ?? '').trim();
  const architecture = (environment.architecture ?? '').trim();
  if (platform === '' && architecture === '') {
    return '未返回平台信息';
  }
  return platform === '' ? architecture : architecture === '' ? platform : `${platform}/${architecture}`;
}

/** 署名与主页优先用节点返回值；缺失时回落到固定文案，不隐藏署名 */
export function minecraftAttributionOf(environment: MinecraftEnvironment | undefined): {
  text: string;
  home: string;
} {
  const text = (environment?.attribution ?? '').trim();
  const home = (environment?.home ?? '').trim();
  return { text: text === '' ? MINECRAFT_ATTRIBUTION : text, home: home === '' ? MINECRAFT_HOME : home };
}

export type MinecraftEnvironmentStatus = 'idle' | 'loading' | 'error' | 'ready' | 'notReady';

export interface MinecraftEnvironmentView extends DeployToneMeta {
  status: MinecraftEnvironmentStatus;
  headline: string;
  description: string;
}

/**
 * 环境检测投影：只依据当前节点的 Minecraft 环境接口与加载状态。
 * 刷新中或读取失败时，即使手里还留着同一节点上一次的成功结果，也只当过期数据展示，
 * 不能用来放行下一步或提交。
 */
export function minecraftEnvironmentView(
  environment: MinecraftEnvironment | undefined,
  phase: 'idle' | 'loading' | 'ready' | 'error',
  error?: string,
): MinecraftEnvironmentView {
  if (phase === 'idle') {
    return {
      status: 'idle',
      label: '待检测',
      headline: 'Minecraft 环境：等待选择节点',
      tone: 'grey',
      description: '选择目标节点后，读取该节点的平台、架构、原生 Runner 与联网状态。',
    };
  }
  if (phase === 'loading') {
    return {
      status: 'loading',
      label: '检测中',
      headline: 'Minecraft 环境：检测中',
      tone: 'blue',
      description:
        environment === undefined
          ? '正在向目标节点核验平台架构、原生 Runner 与联网状态…'
          : '正在重新检测目标节点；上一次检测结果不作为就绪依据，检测完成前不会提交部署。',
    };
  }
  if (phase === 'error' || environment === undefined) {
    return {
      status: 'error',
      label: '读取失败',
      headline: 'Minecraft 环境：读取失败',
      tone: 'red',
      description:
        environment === undefined
          ? error?.trim() || '读取该节点的 Minecraft 部署环境失败；请重试后再继续。'
          : `${error?.trim() || '刷新环境失败'}；上一次检测结果已过期，不作为就绪依据，请重新检测后再继续。`,
    };
  }
  if (environment.ready === true) {
    return {
      status: 'ready',
      label: '就绪',
      headline: 'Minecraft 环境：就绪',
      tone: 'green',
      description: `${minecraftPlatformText(environment)} 已满足部署前置条件，并返回了可用的已装运行环境；下一步按当前版本所需的 Java 选择受管 JDK 或官方 Java 多 JDK 镜像。`,
    };
  }
  const count = (environment.blockers ?? []).length;
  return {
    status: 'notReady',
    label: '未就绪',
    headline: 'Minecraft 环境：未就绪',
    tone: 'amber',
    description:
      count > 0
        ? `检测到 ${count} 项阻塞条件；请先按下方提示处理后再重新检测。`
        : '节点环境未就绪，但没有返回具体阻塞原因；请刷新后核对节点状态与插件。',
  };
}

/**
 * 可信就绪：必须本次读取已成功（phase=ready）、回执编号与目标节点一致、且 ready=true。
 * 刷新中、刷新失败或回执属于别的节点时一律不放行，避免把上一次成功当成实时状态。
 */
export function minecraftEnvironmentTrusted(
  environment: MinecraftEnvironment | undefined,
  phase: 'idle' | 'loading' | 'ready' | 'error',
  nodeId: string,
): boolean {
  if (phase !== 'ready' || environment === undefined) {
    return false;
  }
  const expected = (nodeId ?? '').trim();
  if (expected === '' || (environment.nodeId ?? '').trim() !== expected) {
    return false;
  }
  return environment.ready === true;
}

export function minecraftBlockerText(blocker: MinecraftBlocker): string {
  const code = (blocker.code ?? '').trim();
  const message = (blocker.message ?? '').trim();
  if (message !== '') {
    return message;
  }
  return code === '' ? '节点没有给出阻塞原因' : '节点给出阻塞码，但没有说明原因';
}

/** 版本清单里去空白后的版本号；空清单按“未提供”处理，不伪装成某个版本 */
export function minecraftVersions(catalog: MinecraftCatalog | undefined): string[] {
  return (catalog?.versions ?? []).map((item) => (item ?? '').trim()).filter((item) => item !== '');
}

/** 解析出的构建：节点没给就不猜，说明使用上游推荐 */
export function minecraftBuildSummary(catalog: MinecraftCatalog | undefined): string {
  if (catalog === undefined) {
    return '未读取';
  }
  const resolved = (catalog.resolvedBuild ?? '').trim();
  return resolved === '' ? '使用上游推荐（节点未返回具体构建）' : resolved;
}

export function minecraftJavaMajorText(catalog: MinecraftCatalog | undefined): string {
  if (catalog === undefined) {
    return '未读取';
  }
  const major = catalog.javaMajor;
  return typeof major === 'number' && Number.isInteger(major) && major > 0
    ? `Java ${major}`
    : '节点未返回所需 Java 版本';
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;
const utf8Encoder = new TextEncoder();

/** UTF-8 字节数：契约按字节计，中文名不能按字符数估算 */
export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function validateMinecraftName(name: string): string | undefined {
  const value = name.trim();
  if (value === '') {
    return '请填写实例名称';
  }
  const bytes = utf8ByteLength(value);
  if (bytes > 64) {
    return `实例名称最多 64 个 UTF-8 字节，当前 ${bytes} 字节（中文通常每个字 3 字节）`;
  }
  if (CONTROL_CHARS.test(value)) {
    return '实例名称不能包含控制字符';
  }
  return undefined;
}

function isMiB(value: number | undefined): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MINECRAFT_MEMORY_MIN_MB &&
    value <= MINECRAFT_MEMORY_MAX_MB
  );
}

/** 内存：MiB 整数、128..262144，且最小不能大于最大 */
export function validateMinecraftMemory(
  minMb: number | undefined,
  maxMb: number | undefined,
): string | undefined {
  if (!isMiB(minMb)) {
    return '请填写 JVM 最小内存：只接受 128–262144 之间的 MiB 整数';
  }
  if (!isMiB(maxMb)) {
    return '请填写 JVM 最大内存：只接受 128–262144 之间的 MiB 整数';
  }
  if (minMb > maxMb) {
    return 'JVM 最小内存不能大于最大内存';
  }
  return undefined;
}

/** 服务端选项：提交时五个字段必须齐全；端口、人数、MOTD 字节与世界名分别校验 */
export function validateMinecraftServer(server: MinecraftServerOptions): string | undefined {
  if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) {
    return '服务端端口需为 1–65535 的整数';
  }
  if (!Number.isInteger(server.maxPlayers) || server.maxPlayers < 1 || server.maxPlayers > 1000) {
    return '最大玩家数需为 1–1000 的整数';
  }
  const motd = server.motd ?? '';
  if (CONTROL_CHARS.test(motd)) {
    return '服务器描述（MOTD）不能包含控制字符';
  }
  const motdBytes = utf8ByteLength(motd);
  if (motdBytes > 128) {
    return `服务器描述（MOTD）最多 128 个 UTF-8 字节，当前 ${motdBytes} 字节`;
  }
  const level = server.levelName ?? '';
  if (level === '.' || level === '..') {
    return '世界名不能是 . 或 ..';
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(level)) {
    return '世界名只能使用字母、数字、. _ -，长度 1–64';
  }
  return undefined;
}

/** 构建号：原版不接受；其余留空表示使用上游推荐，填了则按各核心规则校验 */
export function validateMinecraftBuild(core: MinecraftCore, build: string): string | undefined {
  const value = (build ?? '').trim();
  if (core === 'vanilla') {
    return value === ''
      ? undefined
      : '原版（Vanilla）不使用构建号；请清空构建号，或改选 Paper / Fabric / Forge。';
  }
  if (value === '') {
    return undefined;
  }
  if (CONTROL_CHARS.test(value)) {
    return '构建号不能包含控制字符';
  }
  if (core === 'paper') {
    return /^\d{1,9}$/.test(value)
      ? undefined
      : 'Paper 构建号需为 1–9 位数字；留空使用上游推荐构建。';
  }
  return Array.from(value).length <= 32
    ? undefined
    : 'Fabric/Forge 版本最多 32 个版本字符；留空使用上游推荐版本。';
}

function isWindowsPlatform(platform: string | undefined): boolean {
  return /^win/i.test((platform ?? '').trim());
}

export function validateMinecraftDirectory(
  directory: string,
  view: DirectoryViewMode,
  platform: string | undefined,
): string | undefined {
  if (view === 'file') {
    const issue = validateVirtualDirectory(directory);
    return issue === undefined ? undefined : `${issue}；请重新选择授权根内目录，或改为手填宿主绝对路径。`;
  }
  return validateDeploymentDirectory(directory, platform);
}

export interface MinecraftDirectorySuggestion {
  directory: string;
  view: DirectoryViewMode;
  /** 文件视图随首次部署提交的授权代次 */
  generation?: string;
}

/**
 * 默认目录：沿用实例创建页的起点。Linux 授权根已核实时用 / 建议与代次，
 * Windows 用节点宿主起点；起点未配置时留空，由管理员填写，不伪造路径。
 */
export function minecraftDirectorySuggestion(
  options: InstanceNodeOptions | undefined,
): MinecraftDirectorySuggestion {
  const root = directoryRootOf(options);
  if (root !== undefined) {
    return { directory: suggestedFilePathOf(options) ?? '', view: 'file', generation: root.generation };
  }
  const hostSuggested = (options?.suggestedPath ?? '').trim();
  return hostSuggested === '' ? { directory: '', view: 'host' } : { directory: hostSuggested, view: 'host' };
}

/* ------------------------------ 运行环境（受管 JDK / Java 镜像） ------------------------------ */

export const MINECRAFT_INSTANCE_MODES: readonly MinecraftInstanceMode[] = ['native', 'pty', 'docker'];

export const MINECRAFT_MODE_LABEL: Readonly<Record<MinecraftInstanceMode, string>> = {
  native: '普通原生',
  pty: '原生 PTY',
  docker: 'Docker 容器',
};

export function minecraftInstanceModeLabel(mode: MinecraftInstanceMode | string | undefined): string {
  const value = (mode ?? '').trim();
  if (value === 'native' || value === 'pty' || value === 'docker') {
    return MINECRAFT_MODE_LABEL[value];
  }
  return value === '' ? '未确定' : value;
}

function knownMode(value: unknown): MinecraftInstanceMode | undefined {
  return value === 'native' || value === 'pty' || value === 'docker' ? value : undefined;
}

function positiveMajor(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
    ? value
    : undefined;
}

/** 该运行环境实际可用的实例方式；未识别的值忽略，不据此放行 */
export function minecraftRuntimeModes(runtime: MinecraftRuntime): MinecraftInstanceMode[] {
  const modes: MinecraftInstanceMode[] = [];
  for (const item of runtime.modes ?? []) {
    const mode = knownMode(item);
    if (mode !== undefined && !modes.includes(mode)) {
      modes.push(mode);
    }
  }
  return modes;
}

/** 该运行环境声明可直接运行的 Java 主版本 */
export function minecraftRuntimeMajors(runtime: MinecraftRuntime): number[] {
  const majors: number[] = [];
  for (const item of runtime.javaMajors ?? []) {
    const major = positiveMajor(item);
    if (major !== undefined && !majors.includes(major)) {
      majors.push(major);
    }
  }
  return majors;
}

/** 运行环境的稳定选择键：受管 JDK 按 UUID，镜像按目录 ID + 完整镜像 ID */
export function minecraftRuntimeKeyOf(runtime: MinecraftRuntime): string {
  return runtime.kind === 'managedJdk'
    ? `managedJdk:${(runtime.environmentId ?? '').trim()}`
    : `image:${(runtime.engineId ?? '').trim()}:${(runtime.expectedImageId ?? '').trim().toLowerCase()}`;
}

function shortRuntimeId(value: string): string {
  const text = (value ?? '').trim();
  return text.length <= 12 ? text : text.slice(0, 12);
}

export function minecraftRuntimeTitle(runtime: MinecraftRuntime): string {
  const majors = minecraftRuntimeMajors(runtime);
  const java = majors.length === 0 ? 'Java 版本未返回' : `Java ${majors.join(' / ')}`;
  return runtime.kind === 'managedJdk' ? `受管 JDK · ${java}` : `官方 Java 多 JDK 镜像 · ${java}`;
}

/** 卡片明细：受管 JDK 给版本、来源与环境编号；镜像给引用与已核验镜像 ID */
export function minecraftRuntimeDetail(runtime: MinecraftRuntime): string {
  if (runtime.kind === 'managedJdk') {
    const version = (runtime.version ?? '').trim() || '版本未返回';
    const provider = (runtime.provider ?? '').trim() || '来源未返回';
    return `${version} · ${provider} · 环境 ${shortRuntimeId(runtime.environmentId)}`;
  }
  const reference = (runtime.reference ?? '').trim() || '镜像引用未返回';
  return `${reference} · 镜像 ${shortRuntimeId(runtime.expectedImageId)}`;
}

export function minecraftRuntimeModesText(runtime: MinecraftRuntime): string {
  const modes = minecraftRuntimeModes(runtime);
  return modes.length === 0 ? '未声明实例方式' : modes.map(minecraftInstanceModeLabel).join(' / ');
}

/**
 * 按当前版本所需 javaMajor 精确筛选可用运行环境：只认同一声明的具体主版本，
 * 不从别的主版本推断可运行；没有可用实例方式的条目不算可用。
 */
export function minecraftRuntimeCandidates(
  runtimes: readonly MinecraftRuntime[] | undefined,
  javaMajor: number | undefined,
): MinecraftRuntime[] {
  const major = positiveMajor(javaMajor);
  if (major === undefined) {
    return [];
  }
  const result: MinecraftRuntime[] = [];
  const seen = new Set<string>();
  for (const runtime of runtimes ?? []) {
    if (runtime === undefined || runtime === null) {
      continue;
    }
    if (!minecraftRuntimeMajors(runtime).includes(major)) {
      continue;
    }
    if (minecraftRuntimeModes(runtime).length === 0) {
      continue;
    }
    const key = minecraftRuntimeKeyOf(runtime);
    if (key.trim() === '' || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(runtime);
  }
  return result;
}

/** Windows 默认 PTY、其他平台默认普通原生；默认方式未被声明时退回声明里的第一项 */
export function minecraftDefaultMode(
  runtime: MinecraftRuntime,
  platform: string | undefined,
): MinecraftInstanceMode | undefined {
  const modes = minecraftRuntimeModes(runtime);
  if (modes.length === 0) {
    return undefined;
  }
  const preferred: MinecraftInstanceMode = isWindowsPlatform(platform) ? 'pty' : 'native';
  return modes.includes(preferred) ? preferred : modes[0];
}

export interface MinecraftRuntimeState {
  /** 当前版本解析出的 Java 主版本；未读取到时为 undefined */
  javaMajor?: number;
  candidates: MinecraftRuntime[];
  runtime?: MinecraftRuntime;
  mode?: MinecraftInstanceMode;
  /** 已确认的选择键；空串表示还没有可用选择 */
  key: string;
  /** true 表示 key 来自用户显式确认；false 表示只是唯一候选的自动推荐 */
  explicit: boolean;
  /** 不能选择或需要显式选择时的说明；已选定则 undefined */
  requirement?: string;
}

/**
 * 运行环境解析：只按当前版本所需 javaMajor 精确筛选；唯一候选才自动推荐，
 * 多个候选一律要求显式选择。只有 explicit=true 的 key 才算用户确认，
 * 自动推荐写在草稿里也不会在候选变多时被当成用户选择。
 * 运行方式默认按平台（Windows PTY、其余普通原生），用户显式选过的 mode 仍在声明内时优先。
 */
export function resolveMinecraftRuntime(input: {
  runtimes: readonly MinecraftRuntime[] | undefined;
  javaMajor: number | undefined;
  platform?: string;
  key?: string;
  /** key 是否来自用户显式确认 */
  explicit?: boolean;
  /** 用户显式选择的运行方式；未选或不再可用时按平台默认 */
  mode?: MinecraftInstanceMode | '';
}): MinecraftRuntimeState {
  const javaMajor = positiveMajor(input.javaMajor);
  if (javaMajor === undefined) {
    return {
      candidates: [],
      key: '',
      explicit: false,
      requirement: '请先选择 Minecraft 版本：解析出所需 Java 版本后才能挑选运行环境。',
    };
  }
  const candidates = minecraftRuntimeCandidates(input.runtimes, javaMajor);
  if (candidates.length === 0) {
    return {
      javaMajor,
      candidates,
      key: '',
      explicit: false,
      requirement: `该节点没有与 Java ${javaMajor} 匹配的已装运行环境；请先在「环境管理」安装对应 JDK 或官方 Java 多 JDK 镜像，或改选其他版本。`,
    };
  }
  const explicitKey = input.explicit === true ? (input.key ?? '').trim() : '';
  const matched =
    explicitKey === '' ? undefined : candidates.find((item) => minecraftRuntimeKeyOf(item) === explicitKey);
  const chosen = matched ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (chosen === undefined) {
    return {
      javaMajor,
      candidates,
      key: '',
      explicit: false,
      requirement: `该节点有 ${candidates.length} 个可用于 Java ${javaMajor} 的运行环境；请显式选择其中一个，面板不会自动挑选。`,
    };
  }
  const modes = minecraftRuntimeModes(chosen);
  const preferred = knownMode(input.mode);
  const mode =
    preferred !== undefined && modes.includes(preferred)
      ? preferred
      : minecraftDefaultMode(chosen, input.platform);
  const key = minecraftRuntimeKeyOf(chosen);
  if (mode === undefined || key.trim() === '') {
    return {
      javaMajor,
      candidates,
      key: '',
      explicit: false,
      requirement: '所选运行环境没有声明可用的实例方式；请核对节点插件版本后重新检测。',
    };
  }
  return { javaMajor, candidates, runtime: chosen, mode, key, explicit: matched !== undefined };
}

export interface MinecraftRuntimeSummary {
  total: number;
  /** 节点实际声明可用的实例方式（并集，按固定顺序） */
  modes: MinecraftInstanceMode[];
  /** 面板与表单里的一行摘要 */
  text: string;
}

/** 环境面板摘要：只统计后端返回的运行环境，不把缺失项算成可用 */
export function minecraftRuntimeSummary(
  runtimes: readonly MinecraftRuntime[] | undefined,
): MinecraftRuntimeSummary {
  const list = runtimes ?? [];
  const modes: MinecraftInstanceMode[] = [];
  for (const runtime of list) {
    for (const mode of minecraftRuntimeModes(runtime)) {
      if (!modes.includes(mode)) {
        modes.push(mode);
      }
    }
  }
  modes.sort(
    (left, right) => MINECRAFT_INSTANCE_MODES.indexOf(left) - MINECRAFT_INSTANCE_MODES.indexOf(right),
  );
  const managedJdk = list.filter((runtime) => runtime.kind === 'managedJdk').length;
  const text =
    list.length === 0
      ? '未返回可用运行环境'
      : `${list.length} 项（受管 JDK ${managedJdk} · 官方 Java 镜像 ${list.length - managedJdk}）`;
  return { total: list.length, modes, text };
}

/* ------------------------------ 实例运行参数（复用实例表单） ------------------------------ */

/** Minecraft 控制台推荐的正常停止命令；PTY 与支持该能力的 Docker 默认填它 */
export const MINECRAFT_DEFAULT_STOP_INPUT = 'stop';

/** 未被节点确认的实例能力：不显示假字段，也不提交任何可选参数 */
const NO_INSTANCE_FEATURES: InstanceFeatures = {
  limits: false,
  udp: false,
  env: false,
  workingDir: false,
  stopInput: false,
  recordLogs: false,
  managedStdin: false,
  cpuCores: false,
  networkMode: false,
};

/** Docker 默认端口行：与服务端端口同口 TCP，可改可删（删空即显式不发布端口） */
export function minecraftDefaultDockerPort(serverPort: number): InstancePort {
  const port =
    Number.isInteger(serverPort) && serverPort >= 1 && serverPort <= 65535 ? serverPort : 25565;
  return { hostPort: port, containerPort: port, protocol: 'tcp' };
}

/** 新建草稿的默认实例参数；mode 与所选运行方式一致 */
export function minecraftDefaultInstanceConfig(
  mode: MinecraftInstanceMode,
  serverPort: number,
): InstanceConfig {
  if (mode === 'docker') {
    return {
      mode: 'docker',
      image: '',
      startCommand: '',
      ports: [minecraftDefaultDockerPort(serverPort)],
      mounts: [],
      env: {},
      networkMode: 'bridge',
    };
  }
  if (mode === 'pty') {
    return { mode: 'pty', startCommand: '' };
  }
  return { mode: 'native', startCommand: '', recordLogs: true, managedStdin: false };
}

/**
 * 换运行方式时的参数换算：保留跨方式通用的记录开关与限额，丢弃只属于旧方式的字段。
 * Docker 参数（端口、挂载、环境变量、网络）不带到原生，反之亦然。
 */
export function minecraftInstanceConfigForMode(
  config: InstanceConfig,
  mode: MinecraftInstanceMode,
  serverPort: number,
): InstanceConfig {
  if (config.mode === mode) {
    return config;
  }
  if (mode === 'docker') {
    return minecraftDefaultInstanceConfig('docker', serverPort);
  }
  const limits = config.mode === 'native' ? config.limits : undefined;
  if (mode === 'native') {
    return {
      mode: 'native',
      startCommand: '',
      recordLogs: config.mode === 'native' ? config.recordLogs !== false : true,
      managedStdin: false,
      ...(limits === undefined ? {} : { limits }),
    };
  }
  // PTY 不支持普通进程资源限额与受管 stdin
  return { mode: 'pty', startCommand: '' };
}

/**
 * 写入选定运行环境与运行方式后的草稿：换算实例参数；切到 PTY 或 Docker 时若停止输入
 * 仍为空则按控制台惯例填 stop，已填写的内容保持不变。
 */
function withRuntimeAndMode(
  draft: MinecraftDraft,
  runtime: MinecraftRuntime,
  mode: MinecraftInstanceMode,
): MinecraftDraft {
  const nextConfig = minecraftInstanceConfigForMode(draft.config, mode, draft.server.port);
  const changingMode = nextConfig.mode !== draft.config.mode;
  const stopInput =
    changingMode && mode !== 'native' && draft.stopInput.trim() === ''
      ? MINECRAFT_DEFAULT_STOP_INPUT
      : draft.stopInput;
  return { ...draft, runtimeKey: minecraftRuntimeKeyOf(runtime), config: nextConfig, stopInput };
}

/**
 * 解析结果写回草稿：换到另一个运行环境时清掉显式方式，按新环境的平台默认重算。
 * 自动推荐的唯一候选也会写入 key 供确定与提交使用，但 explicit=false，
 * 候选变多时不会被当成用户选择；只有用户确认后 explicit 才为 true。
 */
export function minecraftDraftWithRuntime(
  draft: MinecraftDraft,
  runtime: MinecraftRuntime | undefined,
  mode: MinecraftInstanceMode | undefined,
  explicit = false,
): MinecraftDraft {
  if (runtime === undefined || mode === undefined) {
    return draft;
  }
  const key = minecraftRuntimeKeyOf(runtime);
  const next = withRuntimeAndMode(draft, runtime, mode);
  return {
    ...next,
    runtimeKey: key,
    runtimeExplicit: explicit,
    modeChoice: key === draft.runtimeKey ? draft.modeChoice : '',
  };
}

/**
 * 选定运行环境与运行方式：`confirmRuntime=true` 表示用户点选卡片/确认按钮，算显式确认；
 * 只改 PTY/native 时传 false，保留原有的 explicit 位——换方式不等于确认运行环境。
 */
export function minecraftDraftWithMode(
  draft: MinecraftDraft,
  runtime: MinecraftRuntime | undefined,
  mode: MinecraftInstanceMode | undefined,
  confirmRuntime: boolean,
): MinecraftDraft {
  if (runtime === undefined || mode === undefined) {
    return draft;
  }
  return {
    ...withRuntimeAndMode(draft, runtime, mode),
    runtimeKey: minecraftRuntimeKeyOf(runtime),
    runtimeExplicit: confirmRuntime ? true : draft.runtimeExplicit,
    modeChoice: mode,
  };
}

/**
 * 改服务端监听端口：只有「Bridge 下一条未改动的默认 TCP 映射」才同步宿主与容器端口。
 * 手动配置、自动分配宿主端口、带主机地址、host 网络与显式空映射都保留原样，
 * 由用户自行保持一致；其余运行方式只改端口字段。
 */
export function minecraftDraftWithServerPort(draft: MinecraftDraft, port: number): MinecraftDraft {
  const server = { ...draft.server, port };
  const config = draft.config;
  if (config.mode !== 'docker' || config.networkMode === 'host') {
    return { ...draft, server };
  }
  const previous = draft.server.port;
  const isDefault =
    config.ports.length === 1 &&
    config.ports[0].protocol !== 'udp' &&
    config.ports[0].autoHostPort !== true &&
    (config.ports[0].hostIp ?? '').trim() === '' &&
    config.ports[0].containerPort === previous &&
    config.ports[0].hostPort === previous;
  if (!isDefault) {
    return { ...draft, server };
  }
  return { ...draft, server, config: { ...config, ports: [minecraftDefaultDockerPort(port)] } };
}

/** 后端自动注入的主数据挂载；额外挂载不得覆盖它、它的祖先或子路径 */
export const MINECRAFT_RESERVED_MOUNT_ROOT = '/data';

export function minecraftMountTargetIssue(target: string): string | undefined {
  const value = (target ?? '').trim();
  if (value === '') {
    return '容器内路径不能为空';
  }
  if (!isAbsoluteUnixPath(value)) {
    return '容器内路径必须是绝对 Unix 路径';
  }
  const trimmed = value.replace(/\/+$/, '');
  const normalized = trimmed === '' ? '/' : trimmed;
  if (normalized === '/') {
    return `不能挂载容器根目录；面板会自行挂载 ${MINECRAFT_RESERVED_MOUNT_ROOT} 主数据目录`;
  }
  if (
    normalized === MINECRAFT_RESERVED_MOUNT_ROOT ||
    normalized.startsWith(`${MINECRAFT_RESERVED_MOUNT_ROOT}/`)
  ) {
    return `${MINECRAFT_RESERVED_MOUNT_ROOT} 及其子路径由面板作为主数据挂载，不能再用额外挂载覆盖`;
  }
  return undefined;
}

export interface MinecraftInstanceCheckInput {
  mode: MinecraftInstanceMode;
  config: InstanceConfig;
  features: InstanceFeatures;
  /** CPU 核心绑定原文；沿用实例表单，留空表示不绑定 */
  cpuCoresText: string;
  stopInput: string;
  commandCustom: boolean;
  startCommand: string;
}

/**
 * 可选运行参数的字段级校验：只挡本页独有的产品规则（自定义命令、保留挂载、host 端口、
 * CPU 文本无法解析）与停止输入；端口、挂载、环境变量与限额的取值由后端按实例契约复核。
 */
export function minecraftInstanceFieldErrors(input: MinecraftInstanceCheckInput): FieldErrors {
  const errors: FieldErrors = {};
  const { config, features, mode } = input;
  const command = (input.startCommand ?? '').trim();
  if (input.commandCustom) {
    if (command === '') {
      errors.startCommand = '请填写自定义启动命令，或关闭「自定义启动命令」改用部署推荐的命令。';
    } else if (command.includes('\0')) {
      errors.startCommand = '启动命令不能包含空字符。';
    }
  }
  if (mode === 'docker') {
    if (config.mode !== 'docker') {
      errors.mode = '运行参数与运行方式不一致；请重新选择运行环境。';
      return errors;
    }
    Object.assign(errors, validateDockerPorts(config));
    if (!features.udp) {
      config.ports.forEach((port, index) => {
        if (port.protocol === 'udp') {
          errors[`ports.${index}.protocol`] = '该节点未声明 UDP 端口映射能力';
        }
      });
    }
    config.mounts.forEach((mount, index) => {
      const issue = minecraftMountTargetIssue(mount.target);
      if (issue !== undefined) {
        errors[`mounts.${index}.target`] = issue;
      }
    });
    if (features.networkMode && config.networkMode === 'host' && config.ports.length > 0) {
      errors.networkMode = DOCKER_HOST_PORTS_CONFLICT;
    }
    if (features.cpuCores) {
      const issue = validateCpuCoresText(input.cpuCoresText, true);
      if (issue !== undefined) {
        errors.cpuCores = issue;
      }
    }
    if (features.stopInput) {
      const issue = validateStopInput(input.stopInput);
      if (issue !== undefined) {
        errors.stopInput = issue;
      }
    }
    return errors;
  }
  if (config.mode === 'docker') {
    errors.mode = '运行参数与运行方式不一致；请重新选择运行环境。';
    return errors;
  }
  if (mode === 'native' && features.cpuCores) {
    const issue = validateCpuCoresText(input.cpuCoresText, true);
    if (issue !== undefined) {
      errors.cpuCores = issue;
    }
  }
  if (mode === 'pty' && features.stopInput) {
    const issue = validateStopInput(input.stopInput);
    if (issue !== undefined) {
      errors.stopInput = issue;
    }
  }
  return errors;
}

export function minecraftFirstFieldError(errors: FieldErrors): string | undefined {
  for (const message of Object.values(errors)) {
    if (typeof message === 'string' && message !== '') {
      return message;
    }
  }
  return undefined;
}

export interface MinecraftInstanceBuildResult {
  instance?: MinecraftInstanceInput;
  error?: string;
}

/**
 * 组装 instance 载荷：只装用户可选的运行参数。
 * 程序、参数、cwd、镜像、容器内工作目录、启动命令与 /data 主挂载由后端补，
 * 这里绝不提交这些字段；Docker 端口始终显式提交（空数组表示不发布，不自动补默认）。
 */
export function buildMinecraftInstance(input: MinecraftInstanceCheckInput): MinecraftInstanceBuildResult {
  const error = minecraftFirstFieldError(minecraftInstanceFieldErrors(input));
  if (error !== undefined) {
    return { error };
  }
  const { mode, config, features } = input;
  const instance: MinecraftInstanceInput = { mode };
  if (input.commandCustom) {
    instance.startCommand = (input.startCommand ?? '').trim();
  }
  if (mode !== 'native' && features.stopInput && (input.stopInput ?? '').trim() !== '') {
    // 停止输入按原文提交：单独一行的 ^C 与换行转换由节点按既有语义处理。
    // 普通原生不使用控制台停止输入，一律不传。
    instance.stopInput = input.stopInput;
  }
  const payload: Record<string, unknown> = {};
  if (mode === 'docker' && config.mode === 'docker') {
    if (features.networkMode) {
      payload.networkMode = config.networkMode === 'host' ? 'host' : 'bridge';
    }
    const submitted = submissionConfig(config);
    payload.ports = submitted.mode === 'docker' ? submitted.ports ?? [] : [];
    const mounts: InstanceMount[] = [];
    for (const mount of config.mounts) {
      const target = (mount.target ?? '').trim();
      if (target === '') {
        continue;
      }
      mounts.push({
        ...(mount.useWorkDir === true ? { useWorkDir: true } : { source: (mount.source ?? '').trim() }),
        target,
        ...(mount.readOnly === true ? { readOnly: true } : {}),
      });
    }
    if (mounts.length > 0) {
      payload.mounts = mounts;
    }
    if (features.env) {
      // 键序排序：环境变量的输入顺序不改变载荷与幂等指纹
      const source = config.env ?? {};
      const env: Record<string, string> = {};
      for (const key of Object.keys(source).sort()) {
        const trimmed = key.trim();
        if (trimmed !== '') {
          env[trimmed] = source[key];
        }
      }
      if (Object.keys(env).length > 0) {
        payload.env = env;
      }
    }
    if (features.limits && config.limits !== undefined) {
      payload.limits = config.limits;
    }
    if (features.cpuCores) {
      const parsed = parseCpuCoresText(input.cpuCoresText);
      if (parsed.ok && parsed.cores !== undefined) {
        payload.cpuCores = parsed.cores;
      }
    }
  } else if (mode === 'native' && config.mode === 'native') {
    if (features.recordLogs) {
      payload.recordLogs = config.recordLogs !== false;
    }
    if (features.managedStdin) {
      payload.managedStdin = config.managedStdin === true;
    }
    if (features.limits && config.limits !== undefined) {
      payload.limits = config.limits;
    }
    if (features.cpuCores) {
      const parsed = parseCpuCoresText(input.cpuCoresText);
      if (parsed.ok && parsed.cores !== undefined) {
        payload.cpuCores = parsed.cores;
      }
    }
  }
  if (Object.keys(payload).length > 0) {
    instance.config = payload;
  }
  return { instance };
}

export interface MinecraftDraft {
  nodeId: string;
  instanceName: string;
  core: MinecraftCore;
  minecraftVersion: string;
  build: string;
  directory: string;
  directoryView: DirectoryViewMode;
  directoryGeneration: string;
  memoryMinMb?: number;
  memoryMaxMb?: number;
  server: MinecraftServerOptions;
  acceptEula: boolean;
  /** 已确认的运行环境选择键（minecraftRuntimeKeyOf）；空串表示还没有可用选择 */
  runtimeKey: string;
  /** runtimeKey 是否来自用户显式确认；唯一候选的自动推荐为 false */
  runtimeExplicit: boolean;
  /** 用户显式选择的运行方式；空串表示按平台默认（Windows PTY、其余普通原生） */
  modeChoice: MinecraftInstanceMode | '';
  /** 可选运行参数；mode 始终与解析出的运行方式一致 */
  config: InstanceConfig;
  /** CPU 核心绑定原文：沿用实例表单，文本由页面持有 */
  cpuCoresText: string;
  /** 是否改写启动命令；false 时由部署结果生成推荐命令 */
  commandCustom: boolean;
  startCommand: string;
  /** 停止输入原文；只有 PTY 与声明该能力的 Docker 会提交 */
  stopInput: string;
}

export function defaultMinecraftDraft(): MinecraftDraft {
  return {
    nodeId: '',
    instanceName: MINECRAFT_DEFAULT_NAME,
    core: 'vanilla',
    minecraftVersion: '',
    build: '',
    directory: '',
    directoryView: 'host',
    directoryGeneration: '',
    memoryMinMb: MINECRAFT_DEFAULT_MEMORY_MIN_MB,
    memoryMaxMb: MINECRAFT_DEFAULT_MEMORY_MAX_MB,
    server: { ...MINECRAFT_DEFAULT_SERVER },
    acceptEula: false,
    runtimeKey: '',
    runtimeExplicit: false,
    modeChoice: '',
    config: minecraftDefaultInstanceConfig('native', MINECRAFT_DEFAULT_SERVER.port),
    cpuCoresText: '',
    commandCustom: false,
    startCommand: '',
    stopInput: '',
  };
}

export interface MinecraftBuildInput extends MinecraftDraft {
  requestId: string;
  platform?: string;
  /** 当前版本解析出的 Java 主版本；用于复核所选运行环境仍可用 */
  javaMajor?: number;
  /** 本次 ready 详情解析出的准确构建；非原版提交时用它，而不是让后端重查默认 */
  resolvedBuild?: string;
  /** 已解析的运行环境与运行方式；由 resolveMinecraftRuntime 得出 */
  runtime?: MinecraftRuntime;
  mode?: MinecraftInstanceMode;
  /** 节点实例能力；未读取时按不支持可选参数处理 */
  features?: InstanceFeatures;
}

export interface MinecraftBuildResult {
  input?: MinecraftDeploymentInput;
  error?: string;
}

/**
 * 组请求体：服务端选项五字段始终齐全；EULA 必须显式同意；
 * 文件视图与授权代次成对提交，高级宿主路径省略这两个字段。
 * 运行环境必须显式确定且与草稿里的选择键一致，避免用已变化的环境提交旧草稿。
 */
export function buildMinecraftInput(input: MinecraftBuildInput): MinecraftBuildResult {
  const nodeId = input.nodeId.trim();
  if (nodeId === '') {
    return { error: '缺少目标节点；请回到目标步骤重新选择节点后再提交。' };
  }
  const nameError = validateMinecraftName(input.instanceName);
  if (nameError !== undefined) {
    return { error: nameError };
  }
  const meta = minecraftCoreMeta(input.core);
  if (meta === undefined) {
    return { error: '请选择服务端核心（原版 / Paper / Fabric / Forge）。' };
  }
  const version = (input.minecraftVersion ?? '').trim();
  if (version === '') {
    return { error: '请选择 Minecraft 版本后再提交。' };
  }
  const buildError = validateMinecraftBuild(input.core, input.build);
  if (buildError !== undefined) {
    return { error: buildError };
  }
  const directoryError = validateMinecraftDirectory(input.directory, input.directoryView, input.platform);
  if (directoryError !== undefined) {
    return { error: directoryError };
  }
  const generation = (input.directoryGeneration ?? '').trim();
  if (input.directoryView === 'file' && generation === '') {
    return {
      error: '目录来自授权根文件视图，但缺少授权代次；请重新选择目录，或改为手填宿主绝对路径。',
    };
  }
  const memoryError = validateMinecraftMemory(input.memoryMinMb, input.memoryMaxMb);
  if (memoryError !== undefined) {
    return { error: memoryError };
  }
  const serverError = validateMinecraftServer(input.server);
  if (serverError !== undefined) {
    return { error: serverError };
  }
  if (input.acceptEula !== true) {
    return { error: '请先阅读并同意 Minecraft EULA；未勾选时不会提交部署。' };
  }

  if (input.runtime === undefined || input.mode === undefined) {
    return { error: '请选择运行环境（受管 JDK 或官方 Java 多 JDK 镜像）后再提交。' };
  }
  const runtimeKey = minecraftRuntimeKeyOf(input.runtime);
  if (runtimeKey.trim() === '') {
    return { error: '运行环境缺少可核对的标识；请重新检测节点环境后再提交。' };
  }
  if (input.runtimeExplicit === true && (input.runtimeKey ?? '').trim() !== runtimeKey) {
    return { error: '运行环境选择已变化；请重新确认运行环境后再提交，面板不会沿用旧选择。' };
  }
  const javaMajor = positiveMajor(input.javaMajor);
  if (javaMajor !== undefined && !minecraftRuntimeMajors(input.runtime).includes(javaMajor)) {
    return { error: `所选运行环境不支持该版本所需的 Java ${javaMajor}；请重新选择运行环境。` };
  }
  if (!minecraftRuntimeModes(input.runtime).includes(input.mode)) {
    return { error: '所选运行方式未被该运行环境声明；请重新选择运行环境。' };
  }
  const builtInstance = buildMinecraftInstance({
    mode: input.mode,
    config: input.config,
    features: input.features ?? NO_INSTANCE_FEATURES,
    cpuCoresText: input.cpuCoresText,
    stopInput: input.stopInput,
    commandCustom: input.commandCustom,
    startCommand: input.startCommand,
  });
  if (builtInstance.instance === undefined) {
    return { error: builtInstance.error ?? '运行参数不完整' };
  }

  const fileView = input.directoryView === 'file';
  const typedBuild = (input.build ?? '').trim();
  const resolvedBuild = (input.resolvedBuild ?? '').trim();
  const payload: MinecraftDeploymentInput = {
    requestId: input.requestId,
    nodeId,
    instanceName: input.instanceName.trim(),
    core: input.core,
    minecraftVersion: version,
    directory: fileView ? input.directory : input.directory.trim(),
    acceptEula: true,
    memory: { minMb: input.memoryMinMb as number, maxMb: input.memoryMaxMb as number },
    server: {
      port: input.server.port,
      onlineMode: input.server.onlineMode === true,
      maxPlayers: input.server.maxPlayers,
      motd: input.server.motd ?? '',
      levelName: input.server.levelName ?? '',
    },
    runtime:
      input.runtime.kind === 'managedJdk'
        ? { kind: 'managedJdk', environmentId: input.runtime.environmentId.trim() }
        : {
            kind: 'image',
            engineId: input.runtime.engineId.trim(),
            expectedImageId: input.runtime.expectedImageId.trim(),
          },
    instance: builtInstance.instance,
  };
  if (meta.supportsBuild) {
    if (resolvedBuild !== '') {
      // 提交本次 ready 详情解析出的准确构建，避免后端按上游默认重查成另一个构建
      payload.build = resolvedBuild;
    } else if (typedBuild !== '') {
      return {
        error: '所选版本的构建尚未解析完成；请重新读取版本详情后再提交，不能提交未经解析的构建号。',
      };
    }
  }
  if (fileView) {
    payload.directoryView = 'file';
    payload.directoryGeneration = generation;
  }
  return { input: payload };
}

/** 同一 requestId 只能对应同一输入；运行环境与实例参数变化都必须换新请求号 */
export function minecraftFingerprint(input: MinecraftDeploymentInput): string {
  const runtime =
    input.runtime.kind === 'managedJdk'
      ? ['managedJdk', input.runtime.environmentId.trim()]
      : ['image', input.runtime.engineId.trim(), input.runtime.expectedImageId.trim().toLowerCase()];
  return JSON.stringify([
    input.nodeId,
    input.instanceName,
    input.core,
    input.minecraftVersion,
    input.build ?? '',
    input.directory,
    input.directoryView ?? '',
    input.directoryGeneration ?? '',
    input.acceptEula === true,
    input.memory.minMb,
    input.memory.maxMb,
    input.server.port,
    input.server.onlineMode,
    input.server.maxPlayers,
    input.server.motd,
    input.server.levelName,
    runtime,
    input.instance.mode,
    input.instance.startCommand ?? '',
    input.instance.stopInput ?? '',
    // env 键已排序、其余键按固定顺序组装，直接序列化即可保持幂等
    input.instance.config ?? null,
  ]);
}

/**
 * 成功回执里的保留提示：节点复用了目录里已有的 server.properties，
 * 本次表单里的服务端参数没有覆盖原配置。未识别的阶段不提示。
 */
export function minecraftPreservedNote(
  operation: Pick<DeployOperationView, 'phase' | 'serverPropertiesPreserved'> | undefined,
): string | undefined {
  if (operation === undefined || operation.serverPropertiesPreserved !== true) {
    return undefined;
  }
  return operation.phase === 'succeeded'
    ? '保留已有 server.properties，本次表单参数未覆盖原配置'
    : undefined;
}

export type MinecraftSubmitTone = 'success' | 'info' | 'warning' | 'danger';

export interface MinecraftSubmitNotice {
  /** 提示标题：直接说明回执阶段，不用统一的「已受理」 */
  title: string;
  tone: MinecraftSubmitTone;
  text: string;
}

/**
 * 提交回执的提示：202 只是 HTTP 受理，回执阶段可能是失败、已取消或需人工核查。
 * 明确区分这些情况，不把“HTTP 受理”说成“节点已开始/已完成”；原编号始终保留。
 */
export function minecraftSubmitNotice(
  operation: Pick<DeployOperationView, 'operationId' | 'phase' | 'error' | 'instanceId'>,
  instanceName: string,
): MinecraftSubmitNotice {
  const name = instanceName.trim() === '' ? '本次部署' : `「${instanceName.trim()}」`;
  const id = operation.operationId;
  switch ((operation.phase ?? '').trim()) {
    case 'failed':
      return {
        title: '节点拒绝或执行失败',
        tone: 'danger',
        text: `节点拒绝或执行${name}失败：${operation.error?.trim() || '节点没有给出失败原因'}。原操作编号 ${id} 已保留，请在「已提交操作」核对；不要用新编号重发同一输入。`,
      };
    case 'cancelled':
      return {
        title: '部署已取消',
        tone: 'warning',
        text: `${name}部署已取消（操作编号 ${id}）。原编号已保留，可在「已提交操作」查看；需要重新部署时请重新确认参数后提交。`,
      };
    case 'needsReview':
      return {
        title: '提交结果需要人工核查',
        tone: 'warning',
        text: `提交回执需要人工核查（操作编号 ${id}）：面板不因此认定节点已受理或已开始安装；请按原编号与任务号核对节点实际状态。`,
      };
    case 'succeeded': {
      // 成功但缺实例编号不能声称部署完成：以后端承诺不会发生，但界面不做误报
      const instanceId = (operation.instanceId ?? '').trim();
      return instanceId === ''
        ? {
            title: '回执缺少实例编号',
            tone: 'warning',
            text: `节点回执为成功，但没有返回实例编号（操作编号 ${id}）；请在实例列表核对，不能据此认定${name}部署完成或实例已创建。`,
          }
        : {
            title: '部署已完成',
            tone: 'success',
            text: `${name}部署已按节点回执确认完成（操作编号 ${id}，实例 ${instanceId}）；实例保持停止，不会自动启动。`,
          };
    }
    default:
      return {
        title: '部署已受理，本表单不再重复提交',
        tone: 'info',
        text: `已受理${name}的 Minecraft 部署（操作编号 ${id}）；受理不等于安装完成，请在下方「已提交操作」按原编号查看阶段与结果，关闭页面不会取消节点任务。`,
      };
  }
}

/** 服务端选项说明：值用于全新目录首次启动，已有 server.properties 不会被覆盖 */
export const MINECRAFT_SERVER_PROPERTIES_NOTICE =
  '这些值用于全新目录首次生成 server.properties 时；如果部署目录里已有该文件，节点会保留原文件，本次表单参数不覆盖原配置。';

/** 运行环境说明：只列节点已装且与当前版本所需 Java 匹配的项 */
export const MINECRAFT_RUNTIME_NOTICE =
  '只列出目标节点已安装、且声明可运行当前版本所需 Java 的项：受管 JDK（环境管理的 UUID）或官方 Java 多 JDK 镜像。面板不探测任意镜像或宿主路径，也不在多个可用项之间替你选择。';

/** 启动命令说明：留空=部署结果生成推荐命令，自定义命令不参与安装阶段 */
export const MINECRAFT_COMMAND_NOTICE =
  '留空由部署结果按核心、版本与构建生成推荐启动命令；Forge 也按实际产物生成，面板不写猜测命令，部署完成前显示为「部署后生成」。自定义命令只作为实例启动命令，安装阶段不执行；它会覆盖推荐的 JVM 内存参数，但上面的服务端选项与 EULA 仍然生效。';

/** 停止输入说明：PTY 与声明该能力的 Docker 才提交，普通原生不传 */
export const MINECRAFT_STOP_INPUT_NOTICE =
  '单独一行的 ^C 会转成 Ctrl+C 控制码（不补回车），其余行按回车处理，原文与发送内容都最多 4096 字节。留空表示不设置自定义停止输入：PTY 手动停止会强制结束，Docker 使用镜像原本的停止方式；普通原生不提交该字段。';

/** 端口映射说明：Bridge 默认按服务端端口同口 TCP，删除后即显式不发布 */
export const MINECRAFT_DOCKER_PORT_NOTICE =
  'Bridge 网络默认按服务端端口提供同口 TCP 映射；删除全部端口行表示显式不发布端口，节点不会自动补默认映射。host 主机网络不允许端口映射，切换后必须显式删除端口行才能提交。修改服务端端口时，只有未改动的单条默认 Bridge 映射会自动同步；手动配置、自动分配、带主机地址的映射与 host 网络需要自己保持端口一致。';
