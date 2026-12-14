/**
 * 面板级插件签名策略与节点签名判定的纯逻辑。
 * 页面只使用这里的稳定文案、解析和判定；服务端仍是唯一放行依据。
 */
import type {
  NodeSignatureStatus,
  PluginSigningChallenge,
  PluginSigningDisabledReason,
  PluginSigningPolicy,
} from '../api/systemUpgrade';
import type { UpgradeTone } from './systemUpgrade';
import type { UpgradeComponentItem } from './systemUpgradeFlow';

export const PLUGIN_SIGNING_POLICY_PATH = '/api/v1/system-upgrade/plugin-signing-policy';
export const PLUGIN_SIGNING_CHALLENGE_PATH = `${PLUGIN_SIGNING_POLICY_PATH}/enable-challenge`;

/** 前端对服务端 waitMs 的保守下限；服务端仍会自行核对最早写入时刻。 */
export const PLUGIN_SIGNING_MIN_WAIT_MS = 10_000;

export type PluginSigningPolicyPhase = 'loading' | 'ready' | 'error';

export function pluginSigningChallengeDeletePath(challengeId: string): string {
  return `${PLUGIN_SIGNING_CHALLENGE_PATH}/${encodeURIComponent(challengeId)}`;
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const text = value.trim();
  return text === '' ? undefined : text;
}

export function parsePluginSigningPolicy(value: unknown): PluginSigningPolicy | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.allowUnsigned !== 'boolean' || typeof record.canEnableUnsigned !== 'boolean') {
    return undefined;
  }

  let disabledReason: PluginSigningDisabledReason | undefined;
  if (record.disabledReason !== undefined) {
    const reason = nonEmptyText(record.disabledReason);
    if (
      reason !== 'offlineOnly' &&
      reason !== 'deploymentPolicy' &&
      reason !== 'policyUnavailable' &&
      reason !== 'trustUnavailable'
    ) {
      return undefined;
    }
    disabledReason = reason;
  }

  const trustedKeyId = nonEmptyText(record.trustedKeyId);
  return {
    allowUnsigned: record.allowUnsigned,
    canEnableUnsigned: record.canEnableUnsigned,
    ...(disabledReason === undefined ? {} : { disabledReason }),
    ...(trustedKeyId === undefined ? {} : { trustedKeyId }),
  };
}

export function parsePluginSigningChallenge(value: unknown): PluginSigningChallenge | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const challengeId = nonEmptyText(record.challengeId);
  const expiresAt = nonEmptyText(record.expiresAt);
  const waitMs =
    typeof record.waitMs === 'number' && Number.isFinite(record.waitMs) && record.waitMs >= 0
      ? Math.trunc(record.waitMs)
      : undefined;
  if (challengeId === undefined || expiresAt === undefined || waitMs === undefined) {
    return undefined;
  }
  if (!Number.isFinite(Date.parse(expiresAt))) {
    return undefined;
  }
  return { challengeId, waitMs, expiresAt };
}

/** 前端只按服务端给的等待时间保守倒计时；低于 10 秒按 10 秒处理。 */
export function pluginSigningWaitMs(value: number): number {
  return Number.isFinite(value) && value >= PLUGIN_SIGNING_MIN_WAIT_MS
    ? Math.trunc(value)
    : PLUGIN_SIGNING_MIN_WAIT_MS;
}

export interface PluginSigningCountdown {
  ready: boolean;
  remainingMs: number;
  remainingSeconds: number;
}

export function pluginSigningCountdown(
  deadline: number | undefined,
  now: number,
): PluginSigningCountdown {
  if (deadline === undefined || !Number.isFinite(deadline) || !Number.isFinite(now)) {
    return { ready: false, remainingMs: 0, remainingSeconds: 0 };
  }
  const remainingMs = Math.max(0, deadline - now);
  return {
    ready: remainingMs === 0,
    remainingMs,
    remainingSeconds: Math.ceil(remainingMs / 1000),
  };
}

/**
 * 开关是否可操作：已开启时允许关闭（即使最近一次读取失败），
 * 未开启时只有策略可读且允许开启才可操作；部署锁/不可用一律置灰。
 */
export function pluginSigningPolicyEditable(
  policy: PluginSigningPolicy | undefined,
  phase: PluginSigningPolicyPhase,
  busy: boolean,
): boolean {
  if (policy?.disabledReason === 'offlineOnly') return !busy && phase === 'ready' && policy.allowUnsigned;
  if (busy || policy === undefined || policy.disabledReason !== undefined) {
    return false;
  }
  if (policy.allowUnsigned) {
    return policy.canEnableUnsigned;
  }
  return phase === 'ready' && policy.canEnableUnsigned;
}

export interface PluginSigningPolicyMeta {
  label: string;
  tone: UpgradeTone;
  note: string;
  locked: boolean;
}

const DEPLOYMENT_LOCK_NOTE = '由于环境安全因素，此部署已禁用未签名插件安装。';

export function pluginSigningPolicyMeta(policy: PluginSigningPolicy): PluginSigningPolicyMeta {
  if (policy.disabledReason === 'offlineOnly') {
    return {
      label: policy.allowUnsigned ? '例外未生效' : '仅离线更新',
      tone: 'grey',
      note: policy.allowUnsigned ? '已保存的例外不适用于离线更新，可关闭但不能重新开启。' : '离线更新不支持未签名例外。',
      locked: !policy.allowUnsigned,
    };
  }
  if (policy.disabledReason === 'deploymentPolicy') {
    return {
      label: '部署已锁定',
      tone: 'grey',
      note: DEPLOYMENT_LOCK_NOTE,
      locked: true,
    };
  }
  if (policy.disabledReason === 'trustUnavailable') {
    return {
      label: '受信公钥不可用',
      tone: 'amber',
      note: '受信作者公钥不可用，当前不能开启未签名例外。请通过统一安装入口检查发行信任配置。',
      locked: true,
    };
  }
  if (policy.disabledReason === 'policyUnavailable') {
    return {
      label: '策略不可用',
      tone: 'amber',
      note: '签名策略暂不可用，当前不能开启或关闭未签名例外。请稍后重试读取。',
      locked: true,
    };
  }
  if (policy.allowUnsigned && !policy.canEnableUnsigned) {
    return {
      label: '已开启但不可变更',
      tone: 'amber',
      note: '当前部署不允许变更未签名例外；已开启状态是否生效仍受锁定策略约束。',
      locked: true,
    };
  }
  if (policy.allowUnsigned) {
    return {
      label: '允许未签名',
      tone: 'amber',
      note: '未签名插件已允许，不会逐包再次确认。签名无效或作者不受信仍会拒绝；目标节点本机也必须允许。',
      locked: false,
    };
  }
  if (!policy.canEnableUnsigned) {
    return {
      label: '当前不可开启',
      tone: 'grey',
      note: '当前部署不允许开启未签名例外，开关已置灰。',
      locked: true,
    };
  }
  return {
    label: '仅受信签名',
    tone: 'green',
    note: '默认只接受作者签名已验证的插件；安装未签名包需开启本例外，且目标节点本机允许。',
    locked: false,
  };
}

export interface NodeSignatureMeta {
  label: string;
  tone: UpgradeTone;
  description: string;
  keyId?: string;
}

export function nodeSignatureMeta(
  status: NodeSignatureStatus | undefined,
  keyId?: string,
): NodeSignatureMeta {
  const normalizedKeyId = nonEmptyText(keyId);
  switch (status) {
    case 'verified':
      return {
        label: '节点签名已验证',
        tone: 'green',
        description: '节点签名已由受信作者公钥验证，可以继续判断目标节点资格。',
        ...(normalizedKeyId === undefined ? {} : { keyId: normalizedKeyId }),
      };
    case 'absent':
      return {
        label: '节点未签名',
        tone: 'amber',
        description: '此包没有节点作者签名；面板与目标节点都允许未签名例外时才可安装。',
      };
    case 'untrusted':
      return {
        label: '节点签名作者不受信',
        tone: 'red',
        description: '节点签名作者不在受信名单；即使开启未签名例外也不会安装。',
      };
    case 'invalid':
      return {
        label: '节点签名无效',
        tone: 'red',
        description: '节点签名无效、格式错误或载荷已被改动；不能安装。',
      };
    case 'trust_unavailable':
      return {
        label: '节点信任不可用',
        tone: 'red',
        description: '节点受信公钥不可用，无法完成节点签名校验；当前不能安装。',
      };
    default:
      return {
        label: '节点签名未返回',
        tone: 'grey',
        description: '预检没有返回独立的节点签名状态；以目标节点资格为准。',
      };
  }
}

export interface NodeSigningGate {
  status: NodeSignatureStatus | undefined;
  /** true 表示当前包不能进入节点资格流程。 */
  blocked: boolean;
  /** true 表示未签名包可在面板开启例外后继续（目标节点仍需允许）。 */
  waivable: boolean;
  /** true 表示面板例外已开启，未签名包可继续判断目标节点资格。 */
  allowedUnsigned: boolean;
  policyKnown: boolean;
  reason?: string;
}

/**
 * 节点签名对提交流程的前端提示。服务端仍会在目标和写入处独立复核，
 * 这里只避免把明显不可安装的包送进节点选择。
 */
export function nodeSigningGate(
  status: NodeSignatureStatus | undefined,
  allowUnsigned: boolean,
  canEnableUnsigned: boolean,
  policyKnown = true,
): NodeSigningGate {
  if (status === 'verified') {
    return {
      status,
      blocked: false,
      waivable: false,
      allowedUnsigned: false,
      policyKnown,
    };
  }
  if (status === 'absent') {
    if (!policyKnown) {
      return {
        status,
        blocked: true,
        waivable: false,
        allowedUnsigned: false,
        policyKnown: false,
        reason: '签名策略尚未读取或读取失败；未签名包暂不能提交，请先刷新签名策略。',
      };
    }
    if (!canEnableUnsigned) {
      return {
        status,
        blocked: true,
        waivable: false,
        allowedUnsigned: false,
        policyKnown: true,
        reason: '此包未签名，但当前部署不允许开启未签名例外；不能安装。',
      };
    }
    if (allowUnsigned) {
      return {
        status,
        blocked: false,
        waivable: false,
        allowedUnsigned: true,
        policyKnown,
        reason: '面板已允许未签名；目标节点本机仍需允许未签名例外。',
      };
    }
    return {
      status,
      blocked: false,
      waivable: true,
      allowedUnsigned: false,
      policyKnown: true,
      reason: '此包未签名；请先开启面板未签名例外，目标节点也必须允许。',
    };
  }
  if (status === 'untrusted') {
    return {
      status,
      blocked: true,
      waivable: false,
      allowedUnsigned: false,
      policyKnown,
      reason: '节点签名作者不受信；即使开启未签名例外也不会安装。',
    };
  }
  if (status === 'invalid') {
    return {
      status,
      blocked: true,
      waivable: false,
      allowedUnsigned: false,
      policyKnown,
      reason: '节点签名无效或载荷已被改动；不能安装。',
    };
  }
  if (status === 'trust_unavailable') {
    return {
      status,
      blocked: true,
      waivable: false,
      allowedUnsigned: false,
      policyKnown,
      reason: '节点受信公钥不可用，无法校验节点签名；当前不能安装。',
    };
  }
  return {
    status,
    blocked: false,
    waivable: false,
    allowedUnsigned: false,
    policyKnown,
    reason: policyKnown
      ? '预检未返回节点签名状态；以目标节点资格为准。'
      : '签名策略尚未读取；请稍后核对目标节点资格。',
  };
}

export const NODE_SIGNING_NON_WAIVABLE_REASON =
  'Agent 本体及 Linux 特权文件组件必须有受信发行签名，不适用未签名例外。';

/**
 * 包级不可提交原因。Agent 本体与文件组件组合永远不能享受未签名例外，
 * 即使面板开关已开启；只有普通插件可继续目标资格流程。
 */
export function nodeSigningBlockReason(
  items: UpgradeComponentItem[],
  gate: NodeSigningGate,
): string | undefined {
  if (gate.status === 'absent') {
    const actionable = items.filter(
      (item) => item.actionable && item.selection?.kind === 'node',
    );
    if (actionable.length > 0 && !actionable.some((item) => item.kind === 'plugin')) {
      return NODE_SIGNING_NON_WAIVABLE_REASON;
    }
  }
  if (gate.blocked) {
    return gate.reason ?? '节点签名不可用，不能安装。';
  }
  return undefined;
}

/** 只调整节点组件的可见状态，不改变 Panel 自更新与辅助组件的原判断。 */
export function applyNodeSigningState(
  items: UpgradeComponentItem[],
  gate: NodeSigningGate,
): UpgradeComponentItem[] {
  if (gate.status === undefined || gate.status === 'verified') {
    return items;
  }
  return items.map((item) => {
    if (item.selection?.kind !== 'node' || !item.actionable) {
      return item;
    }
    if (gate.status === 'absent' && (item.kind === 'agent' || item.kind === 'fileComponents')) {
      return {
        ...item,
        actionable: false,
        statusLabel: '不可安装',
        statusTone: 'red',
        reason: NODE_SIGNING_NON_WAIVABLE_REASON,
      };
    }
    if (gate.blocked) {
      return {
        ...item,
        actionable: false,
        statusLabel: '不可安装',
        statusTone: 'red',
        reason: gate.reason ?? '节点签名不可用，不能安装。',
      };
    }
    if (gate.waivable) {
      return {
        ...item,
        statusLabel: '待允许未签名',
        statusTone: 'amber',
        reason: gate.reason ?? '请先开启面板未签名例外。',
      };
    }
    if (gate.allowedUnsigned) {
      return {
        ...item,
        statusLabel: '可安装（未签名）',
        statusTone: 'amber',
        reason: gate.reason ?? '面板已允许；目标节点本机仍需允许。',
      };
    }
    return {
      ...item,
      statusLabel: '待节点核对',
      statusTone: 'grey',
      reason: gate.reason ?? '以目标节点资格为准。',
    };
  });
}
