/**
 * 「交给 AI 部署」的纯逻辑：把用户所选游戏/细项、明确的目标节点、节点模式、
 * 入口时已读到的有限环境结论与运行方式规则拼成 `deployHandoff` 场景数据。
 *
 * 规则（仅 AI 入口，不改变手动向导）：
 * - Windows 节点保持原生：所有游戏（含 Steam）原生 PTY，Docker 规则仅适用于 Linux；
 * - Linux Steam 始终 Docker；Linux 多节点 Minecraft 默认 Docker；Linux 单节点 Minecraft 优先 PTY；
 * - 节点 OS 未核实时不猜默认运行方式，要求助手先核实平台再按同一规则选择。
 * 环境未就绪也能交接；消息只陈述入口时的事实，并要求助手先复核，不跳过硬门槛。
 */
import {
  SCENARIO_SCHEMA,
  composeScenarioMessage,
} from '../../assistant/scenario.ts';
import { minecraftCoreMeta } from './minecraftModel.ts';

export type NodePlatform = 'linux' | 'windows' | 'unknown';

export type DeployGameKind = 'steam' | 'minecraft-java' | 'minecraft-bedrock';

export type PreferredRuntime = 'docker' | 'pty' | 'verify-platform';

export type RuntimeReason =
  | 'steam-linux-docker-only'
  | 'linux-multi-node-default-docker'
  | 'linux-single-node-prefer-pty'
  | 'windows-native-only'
  | 'verify-platform-first';

export interface RuntimePolicy {
  preferred: PreferredRuntime;
  reason: RuntimeReason;
  /** 仅 Linux Steam 为 true；其他情况（含 OS 未核实、Windows）为 false */
  steamDockerOnly: boolean;
  neverSwitchNode: true;
  fallbackNeedsUserChoice: true;
}

export interface DeployEnvironmentInput {
  status: 'idle' | 'loading' | 'ready' | 'notReady' | 'error' | string;
  label: string;
  summary?: string;
  blockers?: string[];
  warnings?: string[];
  /** Steam 预检实际返回的运行方式（原值，不猜测） */
  runtime?: string;
  /** 来自当前节点同一回执的平台信息；与名册 os 一起用于核实平台 */
  platform?: string;
}

export interface DeployHandoffInput {
  nodeMode: 'single' | 'multi';
  node: {
    id: string;
    name?: string;
    os?: string;
    /** 共享目标上下文的阻塞项（如单节点目标已不在名册）；不影响能否交接，原样交给助手 */
    blockers?: string[];
  };
  gameType: string;
  gameLabel: string;
  /** Steam：用户手填的游戏名称或 AppID */
  steamGame?: string;
  /** Minecraft Java：核心标识与手填版本 */
  minecraftCore?: string;
  minecraftVersion?: string;
  environment: DeployEnvironmentInput;
}

export interface DeployHandoffDraft {
  /** 必填项未完成时为 null */
  message: string | null;
  incompleteReason: string | null;
  platform: NodePlatform;
  policy: RuntimePolicy | null;
}

const MAX_ENV_ITEMS = 20;
const MAX_ENV_TEXT = 300;

export function normalizeNodePlatform(value: string | undefined): NodePlatform {
  const raw = (value ?? '').trim().toLowerCase();
  if (raw === '') return 'unknown';
  if (/^linux/.test(raw)) return 'linux';
  if (/^win/.test(raw)) return 'windows';
  return 'unknown';
}

/** 只采信已核实的平台：名册 os 优先，其次是当前节点同一回执给出的 platform；都不认识就是 unknown */
export function resolveNodePlatform(...values: Array<string | undefined>): NodePlatform {
  for (const value of values) {
    const platform = normalizeNodePlatform(value);
    if (platform !== 'unknown') return platform;
  }
  return 'unknown';
}

export function deployGameKind(typeId: string): DeployGameKind | null {
  if (typeId === 'steam') return 'steam';
  if (typeId === 'minecraft') return 'minecraft-java';
  if (typeId === 'minecraft-bedrock') return 'minecraft-bedrock';
  return null;
}

export function deployRuntimePolicy(input: {
  platform: NodePlatform;
  nodeMode: 'single' | 'multi';
  gameKind: DeployGameKind;
}): RuntimePolicy {
  const base = { neverSwitchNode: true as const, fallbackNeedsUserChoice: true as const };
  const { platform, nodeMode, gameKind } = input;
  if (platform === 'windows') {
    return { ...base, preferred: 'pty', reason: 'windows-native-only', steamDockerOnly: false };
  }
  if (platform === 'linux') {
    if (gameKind === 'steam') {
      return { ...base, preferred: 'docker', reason: 'steam-linux-docker-only', steamDockerOnly: true };
    }
    if (nodeMode === 'single') {
      return { ...base, preferred: 'pty', reason: 'linux-single-node-prefer-pty', steamDockerOnly: false };
    }
    return { ...base, preferred: 'docker', reason: 'linux-multi-node-default-docker', steamDockerOnly: false };
  }
  return { ...base, preferred: 'verify-platform', reason: 'verify-platform-first', steamDockerOnly: false };
}

/** 给用户看的运行方式规则摘要（弹窗内展示，与发给助手的策略一致） */
export function deployPolicyText(policy: RuntimePolicy): string {
  switch (policy.reason) {
    case 'windows-native-only':
      return 'Windows 节点：所有游戏保持原生 PTY（Steam 也按 Windows 默认原生方式核实），不使用 Docker。';
    case 'steam-linux-docker-only':
      return 'Linux 节点：Steam 始终使用 Docker，仅接受同一节点 ready=true 且 runtime=docker 的清单。';
    case 'linux-multi-node-default-docker':
      return 'Linux 多节点：Minecraft 默认使用 Docker。';
    case 'linux-single-node-prefer-pty':
      return 'Linux 单节点：Minecraft 优先使用 PTY。';
    default:
      return '节点 OS 尚未核实：助手先向目标节点核实实际平台，再按规则选择（不会凭多节点直接定为 Docker）。';
  }
}

function clipEnvText(value: unknown): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text === '') return '';
  return text.length <= MAX_ENV_TEXT ? text : `${text.slice(0, MAX_ENV_TEXT)}…（原文过长，已省略后续）`;
}

function clipEnvList(list: string[] | undefined): { items: string[]; omitted: number } {
  const cleaned = (list ?? []).map(clipEnvText).filter((item) => item !== '');
  if (cleaned.length <= MAX_ENV_ITEMS) return { items: cleaned, omitted: 0 };
  return { items: cleaned.slice(0, MAX_ENV_ITEMS), omitted: cleaned.length - MAX_ENV_ITEMS };
}

interface EnvironmentSnapshot {
  status: string;
  label: string;
  summary?: string;
  blockers: string[];
  blockersOmitted?: number;
  warnings: string[];
  warningsOmitted?: number;
  runtime?: string;
}

function environmentSnapshot(env: DeployEnvironmentInput, trustedPlatform: NodePlatform): EnvironmentSnapshot {
  const blockers = clipEnvList(env.blockers);
  const warnings = clipEnvList(env.warnings);
  const summary = clipEnvText(env.summary);
  const runtime = clipEnvText(env.runtime);
  const snapshot: EnvironmentSnapshot = {
    status: (env.status ?? '').trim() || 'idle',
    label: clipEnvText(env.label) || '未知',
    blockers: blockers.items,
    warnings: warnings.items,
  };
  if (summary !== '') snapshot.summary = summary;
  if (blockers.omitted > 0) snapshot.blockersOmitted = blockers.omitted;
  if (warnings.omitted > 0) snapshot.warningsOmitted = warnings.omitted;
  // 平台未核实时，环境回执里的 runtime 也不能代表最终规则，仍不作为首选运行方式依据
  if (runtime !== '' && trustedPlatform !== 'unknown') snapshot.runtime = runtime;
  return snapshot;
}

function deployRequirements(input: {
  kind: DeployGameKind;
  platform: NodePlatform;
  policy: RuntimePolicy;
  nodeId: string;
  gameLabel: string;
  steamGame?: string;
}): string[] {
  const { kind, platform, policy, nodeId } = input;
  const requirements: string[] = [
    `仅部署到 node.id（${nodeId}）指定的节点；不要更换节点，也不要建议用更换节点来绕过阻塞或限制。`,
    'environment 只是入口时已读到的界面快照，可能已过期或尚未就绪；部署前先按该节点重新核对平台、环境、版本或 Steam 清单与阻塞项。',
    '环境未就绪时先处理阻塞项并复查，通过后再提交部署；不得跳过权限、节点限制、EULA 等硬门槛。',
    '用户只指定了 game 中的游戏与细项，其余必要参数按现有默认与审批流程处理；需要用户决定的先询问，不要自行假设。',
    '部署受理后按原操作编号只读核验，不重放提交。',
  ];

  if (kind === 'steam') {
    const game = (input.steamGame ?? '').trim();
    if (game !== '') {
      requirements.push(`用户给出的 Steam 游戏名称或 AppID 为「${game}」；按同节点清单匹配，匹配不到或多条匹配时请用户确认，不要自行换成别的游戏。`);
    }
  } else if (kind === 'minecraft-java') {
    requirements.push('Minecraft Java 已由用户指定核心与版本，不要擅自更换核心或版本。');
  } else {
    requirements.push('Minecraft Bedrock 使用目标节点查询到的官方当前稳定版，不要指定其他版本。');
  }

  if (platform === 'windows') {
    requirements.push('节点为 Windows：所有游戏保持原生方式（Windows 原生 PTY）；Docker 规则仅适用于 Linux。');
    if (kind === 'steam') {
      requirements.push(
        "Steam 清单应为 platform:'windows'、runtime:'native'（Windows 默认原生）；提交时不传 runtime，也不传 networkMode；不要传 runtime:'native'，该字段仅支持 Linux。若清单或回执不是这个原生形态，不要声称可以部署，先向用户说明并请其选择其他方式。",
      );
    } else {
      requirements.push('若该 Windows 节点不支持原生方式，不要声称可以部署，也不要自动改用其他运行方式或更换节点；先向用户说明并请其选择替代方式。');
    }
    return requirements;
  }

  if (platform === 'linux') {
    if (kind === 'steam') {
      requirements.push(
        "Linux 下 Steam 始终使用 Docker：只接受同一节点 getSteamDeploymentCatalog 返回 ready=true 且 runtime:'docker' 的清单条目；不要传 runtime:'native'；部署提交时显式传清单支持的 networkMode。若该节点没有可用的 Docker 环境或只提供原生方式，明确说明当前 AI 部署路径在该节点不支持，请用户选择手动向导或其他方式，不得声称可以部署。",
      );
    } else if (policy.reason === 'linux-multi-node-default-docker') {
      requirements.push('Linux 多节点：Minecraft 默认使用 Docker；若该节点平台或能力不支持 Docker，不要声称可以部署，也不要自动改用其他运行方式或更换节点；先向用户说明并请其选择替代方式。');
    } else {
      requirements.push('Linux 单节点：Minecraft 优先使用 PTY；若该节点平台或能力不支持 PTY，不要声称可以部署，也不要自动改用其他运行方式或更换节点；先向用户说明并请其选择替代方式。');
    }
    return requirements;
  }

  requirements.push(
    '节点 OS 尚未核实：不要凭节点模式或游戏类型假定 Docker；先向目标节点查询实际平台，再按规则选择：Windows 所有游戏保持原生 PTY；Linux Steam 始终 Docker；Linux 多节点 Minecraft 默认 Docker；Linux 单节点 Minecraft 优先 PTY。核实前不要声称可以部署；若平台不支持首选方式，明确说明并请用户选择替代方式，不要更换节点。',
  );
  if (kind === 'steam') {
    requirements.push("Steam 若最终核实为 Linux：仅接受同节点 ready=true 且 runtime:'docker' 的清单，不要传 runtime:'native'；若为 Windows：清单应为 platform:'windows'、runtime:'native'，提交时不传 runtime 或 networkMode。");
  }
  return requirements;
}

function userRequestOf(input: {
  kind: DeployGameKind;
  steamGame: string;
  coreLabel: string;
  version: string;
}): string {
  if (input.kind === 'steam') {
    return `请在这台节点上帮我部署 Steam 游戏「${input.steamGame}」。`;
  }
  if (input.kind === 'minecraft-java') {
    return `请在这台节点上用 ${input.coreLabel} 核心、Minecraft ${input.version} 版本部署 Minecraft Java 服务端。`;
  }
  return '请在这台节点上部署 Minecraft Bedrock 服务端（官方当前稳定版）。';
}

/**
 * 生成「交给 AI 部署」草稿：必填项缺失时给出具体提示，不产生消息。
 * nodeId 为空时同样视为未完成（多节点必须先明确选择目标节点）。
 */
export function deployHandoffDraft(input: DeployHandoffInput): DeployHandoffDraft {
  const nodeId = (input.node.id ?? '').trim();
  const kind = deployGameKind(input.gameType);
  const base: DeployHandoffDraft = {
    message: null,
    incompleteReason: null,
    platform: 'unknown',
    policy: null,
  };
  if (nodeId === '') {
    return { ...base, incompleteReason: '缺少明确的目标节点，请先选择节点后再交给 AI 部署。' };
  }
  if (kind === null) {
    return { ...base, incompleteReason: '当前部署类型暂不支持交给 AI 部署。' };
  }
  const steamGame = (input.steamGame ?? '').trim();
  if (kind === 'steam' && steamGame === '') {
    return { ...base, incompleteReason: '请填写 Steam 游戏名称或 AppID。' };
  }
  const coreMeta = kind === 'minecraft-java' ? minecraftCoreMeta(input.minecraftCore) : undefined;
  const version = (input.minecraftVersion ?? '').trim();
  if (kind === 'minecraft-java') {
    if (coreMeta === undefined || coreMeta.id !== input.minecraftCore) {
      return { ...base, incompleteReason: '请选择 Minecraft 核心（原版 / Paper / Fabric / Forge）。' };
    }
    if (version === '') {
      return { ...base, incompleteReason: '请填写 Minecraft 版本。' };
    }
  }

  const platform = resolveNodePlatform(input.node.os, input.environment.platform);
  const policy = deployRuntimePolicy({ platform, nodeMode: input.nodeMode, gameKind: kind });
  const gameLabel = (input.gameLabel ?? '').trim() || kind;
  const game =
    kind === 'steam'
      ? { type: 'steam', label: gameLabel, steamGame }
      : kind === 'minecraft-java'
        ? {
            type: 'minecraft-java',
            label: gameLabel,
            minecraft: { core: coreMeta!.id, coreLabel: coreMeta!.label, version },
          }
        : { type: 'minecraft-bedrock', label: gameLabel };

  const nodeName = (input.node.name ?? '').trim();
  const data = {
    schema: SCENARIO_SCHEMA,
    kind: 'deployHandoff',
    node: {
      id: nodeId,
      ...(nodeName === '' ? {} : { name: nodeName }),
      mode: input.nodeMode,
      platform,
      blockers: clipEnvList(input.node.blockers).items,
    },
    game,
    runtimePolicy: policy,
    environment: environmentSnapshot(input.environment, platform),
    requirements: deployRequirements({ kind, platform, policy, nodeId, gameLabel, steamGame }),
  };
  const request = userRequestOf({
    kind,
    steamGame,
    coreLabel: coreMeta?.label ?? '',
    version,
  });
  return {
    message: composeScenarioMessage(data, request),
    incompleteReason: null,
    platform,
    policy,
  };
}
