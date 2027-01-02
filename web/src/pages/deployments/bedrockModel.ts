/**
 * Minecraft Bedrock 部署纯逻辑：环境/稳定版可信判断、草稿校验、完整 settings 载荷与幂等指纹。
 * 不依赖 React，不发请求；未识别的后端字符串原样展示，不猜测语义。
 */
import type {
  DeployOperationView,
  GameDeploymentType,
  MinecraftBedrockCatalog,
  MinecraftBedrockDeploymentInput,
  MinecraftBedrockDifficulty,
  MinecraftBedrockDockerImage,
  MinecraftBedrockEnvironment,
  MinecraftBedrockGamemode,
  MinecraftBedrockImageCatalogId,
  MinecraftBedrockMode,
  MinecraftBedrockSettings,
  MinecraftBedrockTransport,
  MinecraftOperation,
} from '../../api/gameDeployments';
import { MINECRAFT_BEDROCK_TYPE_ID } from '../../api/minecraftPaths.ts';
import type { InstanceNodeOptions } from '../../api/instances';
import type { DeployToneMeta } from './model';
import {
  minecraftDirectorySuggestion,
  utf8ByteLength,
  validateMinecraftDirectory,
  validateMinecraftName,
  type MinecraftDirectorySuggestion,
} from './minecraftModel.ts';
import type { DirectoryViewMode } from '../instances/directoryModel.ts';

export { MINECRAFT_BEDROCK_TYPE_ID };

export const MINECRAFT_BEDROCK_DEFAULT_NAME = 'Minecraft Bedrock';
export const MINECRAFT_BEDROCK_EULA_URL = 'https://www.minecraft.net/eula';
export const MINECRAFT_BEDROCK_VERSION_PATTERN = /^[0-9][0-9.]{0,31}$/;
export const MINECRAFT_BEDROCK_MODES: readonly MinecraftBedrockMode[] = ['pty', 'docker'];
export const MINECRAFT_BEDROCK_IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/i;
export const BEDROCK_SETTINGS_NOTICE =
  '以下 12 项会组成完整 settings 提交；节点按本次请求写入 Bedrock 服务端配置，面板不会在提交后逐项回读。';

/** 与后端 DefaultMinecraftBedrockSettings 一致；EULA 始终默认未勾选 */
export const MINECRAFT_BEDROCK_DEFAULT_SETTINGS: MinecraftBedrockSettings = {
  serverName: 'Dedicated Server',
  levelName: 'Bedrock level',
  gamemode: 'survival',
  difficulty: 'easy',
  maxPlayers: 10,
  serverPort: 19132,
  serverPortV6: 19133,
  transport: 'nethernet',
  onlineMode: true,
  allowCheats: false,
  allowList: false,
  enableLanVisibility: false,
};

export interface BedrockChoice<T extends string> {
  value: T;
  label: string;
}

export const BEDROCK_GAMEMODES: readonly BedrockChoice<MinecraftBedrockGamemode>[] = [
  { value: 'survival', label: '生存模式（survival）' },
  { value: 'creative', label: '创造模式（creative）' },
  { value: 'adventure', label: '冒险模式（adventure）' },
];

export const BEDROCK_DIFFICULTIES: readonly BedrockChoice<MinecraftBedrockDifficulty>[] = [
  { value: 'peaceful', label: '和平（peaceful）' },
  { value: 'easy', label: '简单（easy）' },
  { value: 'normal', label: '普通（normal）' },
  { value: 'hard', label: '困难（hard）' },
];

export const BEDROCK_TRANSPORTS: readonly BedrockChoice<MinecraftBedrockTransport>[] = [
  { value: 'nethernet', label: 'NetherNet（nethernet）' },
  { value: 'raknet', label: 'RakNet（raknet）' },
];

/** 只有后端返回 Bedrock 类型才显示；读取中或缺少该类型时不放行 */
export function isBedrockTypeSupported(
  types: GameDeploymentType[] | undefined,
  typesLoading: boolean,
): boolean {
  if (typesLoading) {
    return false;
  }
  return (types ?? []).some((item) => item.id === MINECRAFT_BEDROCK_TYPE_ID);
}

export function bedrockPlatformText(environment: MinecraftBedrockEnvironment | undefined): string {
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

export function bedrockModeLabel(mode: MinecraftBedrockMode | undefined): string {
  return mode === 'docker' ? 'Docker 容器' : '通用控制台（PTY）';
}

/** 旧面板省略 modes；只有字段存在才代表节点声明了运行方式 */
export function bedrockRunModesDeclared(
  environment: MinecraftBedrockEnvironment | undefined,
): boolean {
  return Array.isArray(environment?.modes);
}

/** 只采信节点声明的已知运行方式，去重并按固定顺序返回；缺省或未知值不猜测 */
export function bedrockRunModes(
  environment: MinecraftBedrockEnvironment | undefined,
): MinecraftBedrockMode[] {
  const declared = environment?.modes;
  if (!Array.isArray(declared)) {
    return [];
  }
  const known = new Set<MinecraftBedrockMode>();
  for (const item of declared) {
    if (item === 'pty' || item === 'docker') {
      known.add(item);
    }
  }
  return MINECRAFT_BEDROCK_MODES.filter((mode) => known.has(mode));
}

export function bedrockRunnerModesText(environment: MinecraftBedrockEnvironment | undefined): string {
  if (environment === undefined) {
    return '未读取';
  }
  if (!bedrockRunModesDeclared(environment)) {
    return '未返回运行方式（旧版面板）';
  }
  const modes = bedrockRunModes(environment);
  if (modes.length === 0) {
    return '未声明可用运行方式';
  }
  return modes.map((mode) => bedrockModeLabel(mode)).join(' · ');
}

/** 至少声明了一种已知运行方式，才允许进入填写步骤；旧面板缺少 modes 时不可放行 */
export function bedrockEnvironmentRunnable(
  environment: MinecraftBedrockEnvironment | undefined,
): boolean {
  return bedrockRunModesDeclared(environment) && bedrockRunModes(environment).length > 0;
}

export interface BedrockDockerImageCandidate {
  id: MinecraftBedrockImageCatalogId;
  name: string;
  reference: string;
  /** 完整镜像 ID（SHA-256），提交时作为 expectedImageId */
  imageId: string;
  /** 目录项 ID + 完整镜像 ID 的确认键；同标签换构建后键不同 */
  key: string;
}

function isBedrockImageCatalogId(value: string): value is MinecraftBedrockImageCatalogId {
  return value === 'minecraft-bedrock' || value === 'steam-games';
}

/**
 * 只采纳形状完整、镜像 ID 为完整 SHA-256 的镜像；每个目录项 ID 只保留首条。
 * 节点返回的目录 ID 原样用于提交 imageId，完整 SHA 原样用于 expectedImageId。
 */
export function bedrockDockerImages(
  images: readonly MinecraftBedrockDockerImage[] | undefined,
): BedrockDockerImageCandidate[] {
  if (!Array.isArray(images)) {
    return [];
  }
  const result: BedrockDockerImageCandidate[] = [];
  const seen = new Set<MinecraftBedrockImageCatalogId>();
  for (const raw of images) {
    if (raw === null || typeof raw !== 'object') {
      continue;
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const imageId = typeof raw.imageId === 'string' ? raw.imageId.trim() : '';
    if (!isBedrockImageCatalogId(id) || !MINECRAFT_BEDROCK_IMAGE_ID_PATTERN.test(imageId)) {
      continue;
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const reference = typeof raw.reference === 'string' ? raw.reference.trim() : '';
    result.push({
      id,
      name: name === '' ? id : name,
      reference,
      imageId,
      key: `${id}|${imageId.toLowerCase()}`,
    });
  }
  return result;
}

/** 可用镜像集合的稳定签名：只看目录项 ID 与完整镜像 ID，排序后不受返回顺序影响 */
export function bedrockDockerImageSignature(
  images: readonly MinecraftBedrockDockerImage[] | undefined,
): string {
  return bedrockDockerImages(images)
    .map((image) => image.key)
    .sort()
    .join(',');
}

export interface BedrockDockerSelection {
  candidates: BedrockDockerImageCandidate[];
  /** 本次可提交的镜像；未确认或确认失效时为空 */
  image?: BedrockDockerImageCandidate;
  /** 单选组当前值；空串表示尚未明确确认 */
  key: string;
  /** true 表示来自用户显式确认；唯一候选自动采用时为 false */
  explicit: boolean;
  /** 旧确认已因镜像变化失效 */
  invalidated: boolean;
  /** 需要阻止提交并提示的原因；已选定可提交时为 undefined */
  requirement?: string;
}

/**
 * Docker 镜像确认规则：无镜像指向当前节点环境管理；唯一候选自动采用；
 * 多个候选必须显式选择；同标签换构建后旧确认失效，必须重新确认。
 */
export function resolveBedrockDockerImage(input: {
  images?: readonly MinecraftBedrockDockerImage[];
  dockerReason?: string;
  /** 用户显式确认过的目录项 ID + 完整镜像 ID */
  choiceKey?: string;
  /** 可用镜像集合刚发生变化，即使只剩一个候选也要求重新确认 */
  needsConfirm?: boolean;
}): BedrockDockerSelection {
  const candidates = bedrockDockerImages(input.images);
  if (candidates.length === 0) {
    const reason = (input.dockerReason ?? '').trim();
    const reasonText =
      reason === ''
        ? '当前节点没有已核验可用的基岩版专用镜像或 Steam Games 镜像。'
        : `${reason}${/[。.!！?？]$/.test(reason) ? '' : '。'}`;
    return {
      candidates,
      key: '',
      explicit: false,
      invalidated: false,
      requirement: `${reasonText}请前往当前节点的「环境管理」安装或核验镜像，完成后重新检测。`,
    };
  }
  const choice = (input.choiceKey ?? '').trim().toLowerCase();
  if (choice !== '') {
    const matched = candidates.find((item) => item.key === choice);
    if (matched !== undefined) {
      return {
        candidates,
        image: matched,
        key: matched.key,
        explicit: true,
        invalidated: false,
      };
    }
    return {
      candidates,
      key: '',
      explicit: false,
      invalidated: true,
      requirement:
        '此前确认的镜像已变化或不再可用（同一标签可能已指向新构建）；请重新确认要使用的镜像，需重新确认并生成新的操作编号。',
    };
  }
  if (input.needsConfirm === true) {
    return {
      candidates,
      key: '',
      explicit: false,
      invalidated: true,
      requirement:
        '当前节点的可用镜像已变化（同一标签可能已指向新构建）；请重新确认要使用的镜像，需重新确认并生成新的操作编号。',
    };
  }
  if (candidates.length === 1) {
    return {
      candidates,
      image: candidates[0],
      key: candidates[0].key,
      explicit: false,
      invalidated: false,
    };
  }
  return {
    candidates,
    key: '',
    explicit: false,
    invalidated: false,
    requirement: `当前节点有 ${candidates.length} 个可用镜像；请明确选择其中一个，提交时会绑定该镜像的完整 ID。`,
  };
}

export interface BedrockRunnerState {
  /** modes 字段是否存在；false 表示旧面板，不能声称支持 PTY */
  modesDeclared: boolean;
  modes: MinecraftBedrockMode[];
  /** 当前选择的运行方式；默认 PTY，节点不支持时也不会自动切换 */
  mode: MinecraftBedrockMode;
  modeAvailable: boolean;
  docker?: BedrockDockerSelection;
  /** 阻止提交并需要提示的原因；可提交时为 undefined */
  requirement?: string;
  ready: boolean;
}

/**
 * 解析当前运行方式与镜像选择：默认 PTY；只有显式选择 Docker 才解析镜像。
 * 节点未声明 PTY 时保持 PTY 并提示，不自动切到 Docker；Docker 无镜像可被选择但阻止提交。
 */
export function resolveBedrockRunner(input: {
  environment?: MinecraftBedrockEnvironment;
  mode?: MinecraftBedrockMode;
  dockerChoice?: string;
  dockerNeedsConfirm?: boolean;
}): BedrockRunnerState {
  const environment = input.environment;
  const mode: MinecraftBedrockMode = input.mode === 'docker' ? 'docker' : 'pty';
  const modesDeclared = bedrockRunModesDeclared(environment);
  const modes = bedrockRunModes(environment);
  if (!modesDeclared) {
    return {
      modesDeclared,
      modes,
      mode,
      modeAvailable: false,
      ready: false,
      requirement:
        '当前面板未返回运行方式信息（旧版接口），无法确认是否支持通用控制台（PTY）或 Docker；请更新面板和节点组件后重新检测。页面不会把旧环境当作支持 PTY，本次不会提交部署。',
    };
  }
  if (modes.length === 0) {
    return {
      modesDeclared,
      modes,
      mode,
      modeAvailable: false,
      ready: false,
      requirement:
        '当前节点没有声明可用的运行方式（通用控制台 PTY 或 Docker）；请更新节点组件并重新检测后手动选择。',
    };
  }
  if (mode === 'pty') {
    if (!modes.includes('pty')) {
      return {
        modesDeclared,
        modes,
        mode,
        modeAvailable: false,
        ready: false,
        requirement:
          '当前节点环境未声明支持默认的通用控制台（PTY）；请手动选择运行方式，如需 Docker 请先选择可用镜像。',
      };
    }
    return { modesDeclared, modes, mode, modeAvailable: true, ready: true };
  }
  if (!modes.includes('docker')) {
    return {
      modesDeclared,
      modes,
      mode,
      modeAvailable: false,
      ready: false,
      requirement: '当前节点环境未声明支持 Docker 运行方式；请改选通用控制台（PTY），或更新节点组件后重新检测。',
    };
  }
  const docker = resolveBedrockDockerImage({
    images: environment?.dockerImages,
    dockerReason: environment?.dockerReason,
    choiceKey: input.dockerChoice,
    needsConfirm: input.dockerNeedsConfirm,
  });
  return {
    modesDeclared,
    modes,
    mode,
    modeAvailable: true,
    docker,
    ready: docker.requirement === undefined,
    requirement: docker.requirement,
  };
}

export type BedrockEnvironmentStatus = 'idle' | 'loading' | 'error' | 'ready' | 'notReady';

export interface BedrockEnvironmentView extends DeployToneMeta {
  status: BedrockEnvironmentStatus;
  headline: string;
  description: string;
}

/** 环境提示只看当前节点的 Bedrock 环境与读取阶段；刷新中/失败时旧值只作过期展示 */
export function bedrockEnvironmentView(
  environment: MinecraftBedrockEnvironment | undefined,
  phase: 'idle' | 'loading' | 'ready' | 'error',
  error?: string,
): BedrockEnvironmentView {
  if (phase === 'idle') {
    return {
      status: 'idle',
      label: '待检测',
      headline: 'Minecraft Bedrock 环境：等待选择节点',
      tone: 'grey',
      description: '选择目标节点后，读取该节点的平台、架构、原生 Runner 与联网状态。',
    };
  }
  if (phase === 'loading') {
    return {
      status: 'loading',
      label: '检测中',
      headline: 'Minecraft Bedrock 环境：检测中',
      tone: 'blue',
      description:
        environment === undefined
          ? '正在向目标节点核验平台、原生 Runner 与联网状态…'
          : '正在重新检测目标节点；上一次结果已过期，不能作为就绪或提交依据。',
    };
  }
  if (phase === 'error' || environment === undefined) {
    return {
      status: 'error',
      label: '读取失败',
      headline: 'Minecraft Bedrock 环境：读取失败',
      tone: 'red',
      description:
        environment === undefined
          ? error?.trim() || '读取该节点的 Minecraft Bedrock 部署环境失败；请重试后再继续。'
          : `${error?.trim() || '刷新环境失败'}；上一次结果已过期，不作为就绪依据，请重新检测。`,
    };
  }
  if (environment.ready === true) {
    if (!bedrockRunModesDeclared(environment)) {
      return {
        status: 'notReady',
        label: '需更新面板',
        headline: 'Minecraft Bedrock 环境：面板版本过旧',
        tone: 'amber',
        description:
          '当前面板未返回运行方式信息，无法确认是否支持通用控制台（PTY）或 Docker；请更新面板和节点组件后重新检测，本次不会按旧方式提交。',
      };
    }
    if (bedrockRunModes(environment).length === 0) {
      return {
        status: 'notReady',
        label: '无可用方式',
        headline: 'Minecraft Bedrock 环境：没有可用运行方式',
        tone: 'amber',
        description:
          '节点没有声明支持通用控制台（PTY）或 Docker；请更新节点组件后重新检测。',
      };
    }
    return {
      status: 'ready',
      label: '就绪',
      headline: 'Minecraft Bedrock 环境：就绪',
      tone: 'green',
      description: `${bedrockPlatformText(environment)} 已满足 Bedrock 部署前置条件；可用运行方式：${bedrockRunnerModesText(environment)}。下一步读取同一节点的官方当前稳定版。`,
    };
  }
  const count = (environment.blockers ?? []).length;
  return {
    status: 'notReady',
    label: '未就绪',
    headline: 'Minecraft Bedrock 环境：未就绪',
    tone: 'amber',
    description:
      count > 0
        ? `检测到 ${count} 项阻塞条件；请按下方提示处理后重新检测。`
        : '节点环境未就绪，但没有返回具体阻塞原因；请重新检测并核对节点状态与插件。',
  };
}

/** 只有本次读取成功、回执编号与目标节点一致且 ready=true 才可信 */
export function bedrockEnvironmentTrusted(
  environment: MinecraftBedrockEnvironment | undefined,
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

export interface BedrockEnvironmentLoadState {
  phase: 'idle' | 'loading' | 'ready' | 'error';
  data?: MinecraftBedrockEnvironment;
  /** 该状态所属的目标节点；无数据的加载/失败也必须绑定，否则无法在当前节点下显示 */
  dataKey?: string;
  error?: string;
}

export const IDLE_BEDROCK_ENVIRONMENT_STATE: BedrockEnvironmentLoadState = { phase: 'idle' };

/** 开始读取（或重读）目标节点：保留同一节点的旧结果作过期展示，但不复用其他节点数据 */
export function bedrockEnvironmentLoadingState(
  previous: BedrockEnvironmentLoadState,
  targetNodeId: string,
): BedrockEnvironmentLoadState {
  return previous.dataKey === targetNodeId && previous.data !== undefined
    ? { phase: 'loading', data: previous.data, dataKey: targetNodeId }
    : { phase: 'loading', dataKey: targetNodeId };
}

/** 读取失败或回执节点不符：首次失败也必须保留当前目标 key，供界面显示错误 */
export function bedrockEnvironmentErrorState(
  previous: BedrockEnvironmentLoadState,
  targetNodeId: string,
  error: string,
): BedrockEnvironmentLoadState {
  return previous.dataKey === targetNodeId && previous.data !== undefined
    ? { phase: 'error', data: previous.data, dataKey: targetNodeId, error }
    : { phase: 'error', dataKey: targetNodeId, error };
}

export interface BedrockEnvironmentVisibleState {
  environment: MinecraftBedrockEnvironment | undefined;
  phase: BedrockEnvironmentLoadState['phase'];
  error: string | undefined;
}

/** 只返回属于当前节点的状态；换节点当帧即进入 loading，不显示旧节点数据或错误 */
export function bedrockEnvironmentVisibleState(
  state: BedrockEnvironmentLoadState,
  nodeId: string,
): BedrockEnvironmentVisibleState {
  if (nodeId === '') {
    return { environment: undefined, phase: 'idle', error: undefined };
  }
  if (state.dataKey !== nodeId) {
    return { environment: undefined, phase: 'loading', error: undefined };
  }
  return { environment: state.data, phase: state.phase, error: state.error };
}

export function bedrockBlockerText(code: string | undefined, message: string | undefined): string {
  const trimmedMessage = (message ?? '').trim();
  if (trimmedMessage !== '') {
    return trimmedMessage;
  }
  const trimmedCode = (code ?? '').trim();
  return trimmedCode === '' ? '节点没有给出阻塞原因' : '节点给出阻塞码，但没有说明原因';
}

/**
 * 可信稳定版：读取成功、节点与平台匹配、为 Mojang 官方稳定渠道且版本格式有效。
 * 环境 platform 不带架构，catalog.platform 必须为 `<platform>-x86_64`，两者不能直接互换。
 */
export function bedrockCatalogTrusted(
  catalog: MinecraftBedrockCatalog | undefined,
  phase: 'idle' | 'loading' | 'ready' | 'error',
  nodeId: string,
  platform: string | undefined,
): boolean {
  if (phase !== 'ready' || catalog === undefined) {
    return false;
  }
  const expectedNode = (nodeId ?? '').trim();
  const expectedPlatform = (platform ?? '').trim().toLowerCase();
  if (
    expectedNode === '' ||
    (expectedPlatform !== 'windows' && expectedPlatform !== 'linux') ||
    (catalog.nodeId ?? '').trim() !== expectedNode
  ) {
    return false;
  }
  if (catalog.edition !== 'bedrock' || catalog.channel !== 'stable' || catalog.source !== 'mojang') {
    return false;
  }
  if ((catalog.platform ?? '').trim().toLowerCase() !== `${expectedPlatform}-x86_64`) {
    return false;
  }
  return MINECRAFT_BEDROCK_VERSION_PATTERN.test((catalog.serverVersion ?? '').trim());
}

export function bedrockSourceText(source: string | undefined): string {
  switch ((source ?? '').trim()) {
    case 'mojang':
      return 'Mojang 官方';
    default: {
      const raw = (source ?? '').trim();
      return raw === '' ? '未返回来源' : raw;
    }
  }
}

/** EULA 链接固定使用后端已核实的 Minecraft 官方地址，不采用回执中的任意域名 */
export function bedrockEulaUrl(): string {
  return MINECRAFT_BEDROCK_EULA_URL;
}

export function validateBedrockVersion(version: string | undefined): string | undefined {
  const value = (version ?? '').trim();
  if (value === '') {
    return '尚未读取到目标节点的 Bedrock 当前稳定版；请先读取成功后再提交。';
  }
  return MINECRAFT_BEDROCK_VERSION_PATTERN.test(value)
    ? undefined
    : 'Bedrock 版本号格式无效；请重新读取官方当前稳定版。';
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;
const BEDROCK_LEVEL_PATTERN = /^[0-9A-Za-z ._-]{1,64}$/;

export interface BedrockSettingErrors {
  serverName?: string;
  levelName?: string;
  gamemode?: string;
  difficulty?: string;
  maxPlayers?: string;
  serverPort?: string;
  serverPortV6?: string;
  transport?: string;
}

/** 完整 settings 的字段级校验；错误紧随对应字段展示，提交前仍统一复核 */
export function bedrockSettingErrors(settings: MinecraftBedrockSettings): BedrockSettingErrors {
  const errors: BedrockSettingErrors = {};
  const serverName = settings.serverName ?? '';
  if (CONTROL_CHARS.test(serverName)) {
    errors.serverName = '服务器名称不能包含控制字符';
  } else if (serverName.includes(';')) {
    errors.serverName = '服务器名称不能包含分号（;）';
  } else {
    const bytes = utf8ByteLength(serverName);
    if (bytes > 64) {
      errors.serverName = `服务器名称最多 64 个 UTF-8 字节，当前 ${bytes} 字节`;
    }
  }

  const levelName = settings.levelName ?? '';
  if (levelName === '.' || levelName === '..') {
    errors.levelName = '世界名称不能是 . 或 ..';
  } else if (!BEDROCK_LEVEL_PATTERN.test(levelName)) {
    errors.levelName = '世界名称需为 1–64 个字母、数字、空格或 . _ -';
  }

  if (!BEDROCK_GAMEMODES.some((item) => item.value === settings.gamemode)) {
    errors.gamemode = '请选择 Bedrock 支持的游戏模式（survival / creative / adventure）';
  }
  if (!BEDROCK_DIFFICULTIES.some((item) => item.value === settings.difficulty)) {
    errors.difficulty = '请选择 Bedrock 支持的难度（peaceful / easy / normal / hard）';
  }
  if (!Number.isInteger(settings.maxPlayers) || settings.maxPlayers < 1 || settings.maxPlayers > 1000) {
    errors.maxPlayers = '最大玩家数需为 1–1000 的整数';
  }
  if (!Number.isInteger(settings.serverPort) || settings.serverPort < 1 || settings.serverPort > 65535) {
    errors.serverPort = 'IPv4 端口需为 1–65535 的整数';
  }
  if (!Number.isInteger(settings.serverPortV6) || settings.serverPortV6 < 1 || settings.serverPortV6 > 65535) {
    errors.serverPortV6 = 'IPv6 端口需为 1–65535 的整数';
  }
  if (!BEDROCK_TRANSPORTS.some((item) => item.value === settings.transport)) {
    errors.transport = '请选择 Bedrock 支持的传输协议（nethernet / raknet）';
  }
  return errors;
}

export function validateBedrockSettings(settings: MinecraftBedrockSettings): string | undefined {
  const errors = bedrockSettingErrors(settings);
  return (
    errors.serverName ??
    errors.levelName ??
    errors.gamemode ??
    errors.difficulty ??
    errors.maxPlayers ??
    errors.serverPort ??
    errors.serverPortV6 ??
    errors.transport
  );
}

export function validateBedrockName(name: string): string | undefined {
  return validateMinecraftName(name);
}

export function validateBedrockDirectory(
  directory: string,
  view: DirectoryViewMode,
  platform: string | undefined,
): string | undefined {
  return validateMinecraftDirectory(directory, view, platform);
}

export type BedrockDirectorySuggestion = MinecraftDirectorySuggestion;

/** 与 Minecraft Java 共用节点目录起点：Linux 授权根可用时用 / 路径与代次，否则用宿主路径 */
export function bedrockDirectorySuggestion(
  options: InstanceNodeOptions | undefined,
): BedrockDirectorySuggestion {
  return minecraftDirectorySuggestion(options);
}

export interface BedrockDraft {
  nodeId: string;
  instanceName: string;
  directory: string;
  directoryView: DirectoryViewMode;
  directoryGeneration: string;
  acceptEula: boolean;
  settings: MinecraftBedrockSettings;
  /** 默认通用控制台（PTY）；只有用户显式选择才使用 Docker */
  mode: MinecraftBedrockMode;
  /** 用户显式确认过的镜像键（目录项 ID + 完整镜像 ID）；唯一镜像自动采用时为空 */
  dockerImageKey: string;
  destination?: 'instance' | 'template';
}

export function defaultBedrockDraft(nodeId = ''): BedrockDraft {
  return {
    nodeId,
    instanceName: MINECRAFT_BEDROCK_DEFAULT_NAME,
    directory: '',
    directoryView: 'host',
    directoryGeneration: '',
    acceptEula: false,
    settings: { ...MINECRAFT_BEDROCK_DEFAULT_SETTINGS },
    mode: 'pty',
    dockerImageKey: '',
    destination: 'instance',
  };
}

export interface BedrockBuildInput extends BedrockDraft {
  requestId: string;
  /** 当前节点本次读取并核实的官方当前稳定版 */
  serverVersion: string;
  platform?: string;
  /** 当前解析出的可提交镜像；PTY 时忽略，Docker 时必须存在 */
  dockerImage?: BedrockDockerImageCandidate;
}

export interface BedrockBuildResult {
  input?: MinecraftBedrockDeploymentInput;
  error?: string;
}

export type BedrockSubmissionInput = Omit<BedrockBuildInput, 'requestId'>;

export interface BedrockSubmissionRequest {
  id: string;
  fingerprint: string;
}

export interface BedrockSubmissionResult extends BedrockBuildResult {
  request?: BedrockSubmissionRequest;
}

/**
 * 组装 Bedrock 请求：settings 十二项必须齐全，EULA 仅提交 true；
 * 文件视图与授权代次成对提交，宿主路径省略这两个字段；
 * PTY 只发送 mode，Docker 始终同时发送目录项 ID（imageId）与完整镜像 ID（expectedImageId）。
 */
export function buildBedrockInput(input: BedrockBuildInput): BedrockBuildResult {
  const nodeId = (input.nodeId ?? '').trim();
  if (nodeId === '') {
    return { error: '缺少目标节点；请回到目标步骤重新选择节点后再提交。' };
  }
  if ((input.requestId ?? '').trim() === '') {
    return { error: '缺少本次部署的操作编号；请在当前页面重新提交。' };
  }
  const mode = input.mode === 'pty' || input.mode === 'docker' ? input.mode : undefined;
  if (mode === undefined) {
    return { error: '请选择运行方式（通用控制台 PTY 或 Docker）后再提交。' };
  }
  const nameError = validateBedrockName(input.instanceName);
  if (nameError !== undefined) {
    return { error: nameError };
  }
  const versionError = validateBedrockVersion(input.serverVersion);
  if (versionError !== undefined) {
    return { error: versionError };
  }
  const templateDestination = input.destination === 'template';
  const directoryError = templateDestination ? undefined : validateBedrockDirectory(input.directory, input.directoryView, input.platform);
  if (directoryError !== undefined) {
    return { error: directoryError };
  }
  const generation = (input.directoryGeneration ?? '').trim();
  if (!templateDestination && input.directoryView === 'file' && generation === '') {
    return {
      error: '目录来自授权根文件视图，但缺少授权代次；请重新选择目录，或改为手填宿主绝对路径。',
    };
  }
  const settingsError = validateBedrockSettings(input.settings);
  if (settingsError !== undefined) {
    return { error: settingsError };
  }
  if (input.acceptEula !== true) {
    return { error: '请先阅读并明确勾选同意 Minecraft EULA；未同意时不会提交部署。' };
  }
  let dockerImage: BedrockDockerImageCandidate | undefined;
  if (mode === 'docker') {
    const candidate = input.dockerImage;
    const catalogId = candidate?.id;
    const fullImageId = (candidate?.imageId ?? '').trim();
    if (
      candidate === undefined ||
      (catalogId !== 'minecraft-bedrock' && catalogId !== 'steam-games') ||
      !MINECRAFT_BEDROCK_IMAGE_ID_PATTERN.test(fullImageId)
    ) {
      return {
        error:
          '使用 Docker 前必须确认当前节点已核验可用的镜像；请选择可用镜像或刷新环境后重试。',
      };
    }
    dockerImage = { ...candidate, imageId: fullImageId };
  }

  const fileView = input.directoryView === 'file';
  const settings = input.settings;
  const payload: MinecraftBedrockDeploymentInput = {
    requestId: input.requestId,
    nodeId,
    instanceName: input.instanceName.trim(),
    serverVersion: (input.serverVersion ?? '').trim(),
    mode,
    acceptEula: true,
    ...(input.destination === 'template' ? { destination: 'template' as const } : {}),
    settings: {
      serverName: settings.serverName,
      levelName: settings.levelName,
      gamemode: settings.gamemode,
      difficulty: settings.difficulty,
      maxPlayers: settings.maxPlayers,
      serverPort: settings.serverPort,
      serverPortV6: settings.serverPortV6,
      transport: settings.transport,
      onlineMode: settings.onlineMode === true,
      allowCheats: settings.allowCheats === true,
      allowList: settings.allowList === true,
      enableLanVisibility: settings.enableLanVisibility === true,
    },
  };
  if (!templateDestination) payload.directory = fileView ? input.directory : input.directory.trim();
  if (!templateDestination && fileView) {
    payload.directoryView = 'file';
    payload.directoryGeneration = generation;
  }
  if (mode === 'docker' && dockerImage !== undefined) {
    payload.imageId = dockerImage.id;
    payload.expectedImageId = dockerImage.imageId;
  }
  return { input: payload };
}

/** 同一请求号只能对应同一输入；节点、目录、版本、运行方式、镜像、EULA 或任一设置变化都必须换号 */
export function bedrockFingerprint(input: MinecraftBedrockDeploymentInput): string {
  const settings = input.settings;
  return JSON.stringify([
    input.destination ?? 'instance',
    input.nodeId,
    input.instanceName,
    input.directory,
    input.directoryView ?? '',
    input.directoryGeneration ?? '',
    input.serverVersion,
    input.mode ?? '',
    input.imageId ?? '',
    input.expectedImageId ?? '',
    input.acceptEula === true,
    settings.serverName,
    settings.levelName,
    settings.gamemode,
    settings.difficulty,
    settings.maxPlayers,
    settings.serverPort,
    settings.serverPortV6,
    settings.transport,
    settings.onlineMode === true,
    settings.allowCheats === true,
    settings.allowList === true,
    settings.enableLanVisibility === true,
  ]);
}

/**
 * 组装可提交请求并绑定原操作编号：同一输入沿用原编号，任何输入变化都换新编号。
 * 先取得稳定候选号再组装，避免把空编号交给提交接口；输入校验失败时不生成编号。
 */
export function buildBedrockSubmission(
  input: BedrockSubmissionInput,
  current: BedrockSubmissionRequest | null,
  createId: () => string,
): BedrockSubmissionResult {
  const reusable = current !== null && current.id.trim() !== '' ? current : null;
  const candidateId = reusable !== null ? reusable.id : createId();
  const built = buildBedrockInput({ ...input, requestId: candidateId });
  if (built.input === undefined) {
    return { error: built.error };
  }
  const fingerprint = bedrockFingerprint(built.input);
  const request: BedrockSubmissionRequest =
    reusable !== null && reusable.fingerprint === fingerprint
      ? reusable
      : {
          id: reusable !== null ? createId() : candidateId,
          fingerprint,
        };
  built.input.requestId = request.id;
  return { input: built.input, request };
}

/** Bedrock 受理结果不确定：网络/本地异常与所有 5xx（含 504）都不能放开重提 */
export function bedrockSubmitFailureUncertain(status: number | null): boolean {
  return status === null || status === 0 || status >= 500;
}

/** 首次 POST 回执必须属于本次原操作和目标节点，否则只能按原号只读核查 */
export function bedrockReceiptMatches(
  operation: Pick<MinecraftOperation, 'operationId' | 'nodeId'>,
  requestId: string,
  nodeId: string,
): boolean {
  const expectedRequest = (requestId ?? '').trim();
  const expectedNode = (nodeId ?? '').trim();
  return (
    expectedRequest !== '' &&
    expectedNode !== '' &&
    (operation.operationId ?? '').trim() === expectedRequest &&
    (operation.nodeId ?? '').trim() === expectedNode
  );
}

/** 只有 succeeded 且带非空实例编号才是部署成功；缺实例编号不能显示“已完成” */
export function bedrockAcceptedSucceeded(
  operation: Pick<MinecraftOperation, 'phase' | 'instanceId' | 'templateId' | 'destination'>,
): boolean {
  return (
    (operation.phase ?? '').trim() === 'succeeded' &&
    (operation.destination === 'template'
      ? (operation.templateId ?? '').trim() !== ''
      : (operation.instanceId ?? '').trim() !== '')
  );
}

export type BedrockSubmitTone = 'success' | 'info' | 'warning' | 'danger';

export interface BedrockSubmitNotice {
  title: string;
  tone: BedrockSubmitTone;
  text: string;
}

/** 202 只是 HTTP 受理；按回执阶段提示，未知或缺少实例编号都不能说成部署成功 */
export function bedrockSubmitNotice(
  operation: Pick<DeployOperationView, 'operationId' | 'phase' | 'error' | 'instanceId' | 'templateId' | 'destination'>,
  instanceName: string,
): BedrockSubmitNotice {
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
      if (operation.destination === 'template') {
        const templateId = (operation.templateId ?? '').trim();
        return templateId === ''
          ? { title: '回执缺少模板编号', tone: 'warning', text: `节点回执为成功，但没有返回模板编号（操作编号 ${id}）；不能据此认定模板已创建。` }
          : { title: '模板部署已完成', tone: 'success', text: `${name}已保存为模板 ${templateId}（操作编号 ${id}）；没有创建实例，模板文件在节点独占目录中。` };
      }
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
            text: `${name}部署已按节点回执确认完成（操作编号 ${id}，实例 ${instanceId}）；实例保持停止，需手动启动。`,
          };
    }
    default:
      return {
        title: '部署已受理，本表单不再重复提交',
        tone: 'info',
        text: `已受理${name}的 Minecraft Bedrock 部署（操作编号 ${id}）；请在下方「已提交操作」按原编号查看阶段与结果，关闭页面后节点任务继续运行。`,
      };
  }
}
