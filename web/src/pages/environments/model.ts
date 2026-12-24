/**
 * 节点环境管理的纯逻辑：状态口径、发行项选择、可用性查询结论、安装门禁、
 * 原操作阶段与字节进度、镜像状态与安装/核验/更新/卸载、受管 JDK 卸载、提交结果是否已知。
 * 不依赖 React、不发请求，便于 `node --test` 直接覆盖。
 *
 * 关键约束：预设不是可用性承诺，所选发行项必须先查询实际可用才允许安装；
 * 没有可靠总量不显示百分比；只有 installed 才算已安装，tagPresent 需要显式核验。
 */
import type {
  DockerEnvironment,
  EnvironmentOperation,
  JavaEnvironment,
  JavaInstallation,
  JavaProvider,
  NodeEnvironments,
  ProjectDockerImage,
  SteamcmdEnvironment,
} from '../../api/environments';
import { formatBytes } from '../../lib/format.ts';

/** 仍在节点上进行的阶段；与 api/environments 的 ACTIVE_ENVIRONMENT_PHASES 同义（纯模块不引入请求层） */
const ACTIVE_PHASES = ['pending', 'running'];

function isActivePhase(phase: string | undefined): boolean {
  return ACTIVE_PHASES.includes((phase ?? '').trim());
}

export type Tone = 'green' | 'amber' | 'grey' | 'blue' | 'red';

export interface StatusMeta {
  tone: Tone;
  label: string;
  /** 只有 ready 才允许依赖该状态的写入 */
  ready: boolean;
  hint: string;
}

const JAVA_STATUS: Readonly<Record<string, Omit<StatusMeta, 'tone' | 'ready'> & { tone: Tone; ready: boolean }>> = {
  ready: { tone: 'green', label: '就绪', ready: true, hint: '该节点已声明可安装 JDK，并返回了当前安装清单。' },
  offline: { tone: 'red', label: '节点离线', ready: false, hint: '节点当前离线或维护下线；恢复连接并重新读取后再安装。' },
  maintenance: { tone: 'amber', label: '维护下线', ready: false, hint: '本面板已将该节点下线；恢复连接后再安装。' },
  notInstalled: {
    tone: 'amber',
    label: '未安装 Java 运行环境插件',
    ready: false,
    hint: '在节点插件或「升级/安装插件」中安装并启用 java.runtime，同时启用其联网依赖 network.egress。',
  },
  disabled: { tone: 'amber', label: '插件已停用', ready: false, hint: 'Java 运行环境插件当前未启用；启用并重新读取后再安装。' },
  incompatible: {
    tone: 'red',
    label: '插件版本不兼容',
    ready: false,
    hint: '节点插件版本不满足当前面板契约；更新节点插件后重新读取。',
  },
  notApplicable: { tone: 'grey', label: '该平台不适用', ready: false, hint: '该节点平台不提供 Java 运行环境管理。' },
  unavailable: { tone: 'amber', label: '暂不可用', ready: false, hint: '节点没有给出可用的 Java 运行环境；刷新后重试。' },
};

/** Java 环境状态：未识别的值原样展示且一律按不可写处理 */
export function javaStatusMeta(java: JavaEnvironment | undefined): StatusMeta {
  if (java === undefined) {
    return { tone: 'grey', label: '未读取', ready: false, hint: '环境快照尚未读取成功。' };
  }
  const known = JAVA_STATUS[java.status.trim()];
  if (known !== undefined) {
    return { ...known };
  }
  const raw = java.status.trim();
  return {
    tone: 'grey',
    label: raw === '' ? '未返回状态' : `未识别状态：${raw}`,
    ready: false,
    hint: '页面按节点返回的原值展示，不推测可用性，也不开放安装。',
  };
}

/** 节点由镜像提供内置 JDK；只认节点明确返回 true，缺失或 false 按原有受管下载环境处理 */
export function javaImageManaged(java: JavaEnvironment | undefined): boolean {
  return java?.imageManaged === true;
}

/** Java 区块摘要：镜像内置 JDK 只说明绑定能力，不声称「可安装」 */
export function javaEnvironmentSummary(java: JavaEnvironment | undefined): string {
  if (java === undefined) {
    return javaStatusMeta(undefined).hint;
  }
  if (javaImageManaged(java)) {
    if (java.status.trim() !== 'ready') {
      return '镜像内置 JDK 当前不可用；请按节点状态处理后重新读取';
    }
    return java.bindingReady === true
      ? '镜像内置 JDK，可在实例中按主版本绑定'
      : '镜像内置 JDK；当前 Runner 暂不支持绑定，已保存的绑定保持不变';
  }
  return java.status.trim() === 'ready' && java.bindingReady === true
    ? '可安装并按实例绑定'
    : javaStatusMeta(java).hint;
}

const DOCKER_STATUS: Readonly<Record<string, { tone: Tone; label: string; hint: string }>> = {
  ready: { tone: 'green', label: '就绪', hint: 'Agent 可访问该节点的 Docker Engine，镜像安装由该 Engine 执行。' },
  notDetected: {
    tone: 'amber',
    label: '未检测到 Docker Engine',
    hint: '本机管理员在统一安装入口选择「更新运行环境 → Docker 运行环境」安装 Docker 后可重新探测；网页不远程执行安装脚本。',
  },
  notRunning: {
    tone: 'red',
    label: 'Docker 服务未运行',
    hint: '本机管理员启动 Docker 服务后重新探测；网页不会远程启动系统服务。',
  },
  permissionDenied: {
    tone: 'red',
    label: 'Agent 无权访问 Docker',
    hint: '本机管理员在统一安装入口授权 Docker 附加组后重新探测；面板不放宽套接字权限。',
  },
  timeout: { tone: 'amber', label: '探测超时', hint: 'Engine 在预算内没有应答；稍后重新探测，不据此推断未安装。' },
  unsupportedPlatform: { tone: 'grey', label: '该平台不支持 Docker', hint: '项目镜像只支持 linux/amd64。' },
  notApplicable: { tone: 'grey', label: '该平台不提供 Docker', hint: 'Windows 节点不提供 Docker 运行环境与项目镜像。' },
  offline: { tone: 'red', label: '节点离线', hint: '节点当前离线或维护下线；恢复连接后再探测。' },
  maintenance: { tone: 'amber', label: '维护下线', hint: '本面板已将该节点下线；恢复连接后再探测。' },
  unavailable: { tone: 'amber', label: '暂不可用', hint: '节点没有返回可用的 Engine 状态；刷新后重试。' },
};

/** Docker 环境状态：含 windows 不返回 docker 字段的情况 */
export function dockerStatusMeta(docker: DockerEnvironment | undefined): StatusMeta {
  if (docker === undefined) {
    return {
      tone: 'grey',
      label: '未提供 Docker 信息',
      ready: false,
      hint: '该节点（例如 Windows）不提供 Docker 运行环境与项目镜像，本页不显示镜像安装。',
    };
  }
  const known = DOCKER_STATUS[docker.status.trim()];
  if (known !== undefined) {
    return { ...known, ready: docker.status.trim() === 'ready' };
  }
  const raw = docker.status.trim();
  return {
    tone: 'grey',
    label: raw === '' ? '未返回状态' : `未识别状态：${raw}`,
    ready: false,
    hint: '页面按节点返回的原值展示，不推测 Engine 可用性，也不开放镜像安装。',
  };
}

export function bindingReadyText(java: JavaEnvironment | undefined): { label: string; tone: Tone; hint: string } {
  if (java === undefined) {
    return { label: 'Runner 状态未读取', tone: 'grey', hint: '尚未读到节点环境快照。' };
  }
  if (java.bindingReady) {
    return {
      label: 'Runner 可绑定',
      tone: 'green',
      hint: '实例可以把「运行环境」绑定到本节点已安装且就绪的 JDK，下次启动生效。',
    };
  }
  return {
    label: 'Runner 不可绑定',
    tone: 'amber',
    hint: '当前原生 Runner 不支持绑定 JDK（可能为旧版）；排空运行并重载原生插件后重新读取。已保存的绑定不会被清空。',
  };
}

/* ------------------------------ 发行项与目标 ------------------------------ */

export interface JavaTarget {
  provider: string;
  major: number;
  channel: string;
}

export interface JavaSelection {
  provider: string;
  /** 主版本原文，提交前才解析成正整数 */
  major: string;
  channel: string;
}

export const GA_LABEL = 'GA（正式）';
export const EA_LABEL = 'EA（预览）';

export function channelLabel(channel: string): string {
  const value = channel.trim().toLowerCase();
  if (value === 'ga') {
    return GA_LABEL;
  }
  if (value === 'ea') {
    return EA_LABEL;
  }
  return value === '' ? '未声明通道' : value;
}

export function providerLabelOf(providers: JavaProvider[] | undefined, providerId: string): string {
  const id = providerId.trim();
  if (id === '') {
    return '未选择发行方';
  }
  const found = (providers ?? []).find((item) => item.id === id);
  const label = (found?.label ?? '').trim();
  return label === '' ? id : label;
}

/** 主版本：1–65535 的正整数 */
export function validateJavaMajor(text: string): string | undefined {
  const value = text.trim();
  if (value === '') {
    return '请填写主版本，例如 21';
  }
  if (!/^\d+$/.test(value)) {
    return '主版本必须是 1–65535 的正整数';
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    return '主版本必须是 1–65535 的正整数';
  }
  return undefined;
}

export function javaTargetOf(selection: JavaSelection): JavaTarget | undefined {
  const provider = selection.provider.trim();
  const channel = selection.channel.trim();
  if (provider === '' || channel === '' || validateJavaMajor(selection.major) !== undefined) {
    return undefined;
  }
  return { provider, major: Number(selection.major.trim()), channel };
}

/** 查询与门禁共用的键；同一键的结果才能用于安装 */
export function javaTargetKey(target: JavaTarget | undefined): string {
  return target === undefined ? '' : `${target.provider}:${target.major}:${target.channel}`;
}

/** 操作 target 形如 sponsor:21:ga；不合法时返回 undefined，由界面原样展示 */
export function parseJavaTarget(text: string): JavaTarget | undefined {
  const parts = text.trim().split(':');
  if (parts.length !== 3) {
    return undefined;
  }
  const [provider, major, channel] = parts;
  if (provider.trim() === '' || channel.trim() === '' || validateJavaMajor(major) !== undefined) {
    return undefined;
  }
  return { provider: provider.trim(), major: Number(major.trim()), channel: channel.trim() };
}

export function javaTargetLabel(target: JavaTarget, providers: JavaProvider[] | undefined): string {
  return `${providerLabelOf(providers, target.provider)} · Java ${target.major} · ${channelLabel(target.channel)}`;
}

/** 首次进入：取节点声明的第一个发行方与其首个主版本；没有预设时留空等待手填 */
export function initialJavaSelection(java: JavaEnvironment | undefined): JavaSelection {
  const providers = java?.providers ?? [];
  const provider = providers[0];
  if (provider === undefined) {
    return { provider: '', major: '', channel: '' };
  }
  const major = String(provider.majors?.[0] ?? java?.presets?.[0] ?? '');
  return {
    provider: provider.id,
    major,
    channel: provider.channels.includes('ga') ? 'ga' : (provider.channels[0] ?? ''),
  };
}

/** 换发行方：主版本与通道收敛到新发行方实际声明的值，避免留下对方不支持的组合 */
export function selectionForProvider(
  providers: JavaProvider[] | undefined,
  providerId: string,
  previous: JavaSelection,
): JavaSelection {
  const provider = (providers ?? []).find((item) => item.id === providerId);
  if (provider === undefined) {
    return { provider: providerId, major: previous.major, channel: previous.channel };
  }
  const majors = provider.majors ?? [];
  // 支持自定义主版本的发行方保留手填值；只维护固定目录的发行方收敛到其声明的版本
  const customAllowed = provider.custom === true;
  const major =
    customAllowed || majors.length === 0 || majors.includes(Number(previous.major))
      ? previous.major
      : String(majors[0]);
  const channel = provider.channels.includes(previous.channel)
    ? previous.channel
    : provider.channels.includes('ga')
      ? 'ga'
      : (provider.channels[0] ?? '');
  return { provider: provider.id, major, channel };
}

export function providerChannelOptions(providers: JavaProvider[] | undefined, providerId: string): string[] {
  const provider = (providers ?? []).find((item) => item.id === providerId);
  return provider?.channels ?? [];
}

/** 查询结果必须与当前选择同键；换选项后自动失效，不允许沿用旧结论 */
export interface CatalogCheck {
  key: string;
  available: boolean;
  archive?: string;
  error?: string;
}

export function catalogCheckView(
  check: CatalogCheck | undefined,
  targetKey: string,
): { known: boolean; available: boolean; text: string } {
  if (check === undefined || check.key !== targetKey) {
    return { known: false, available: false, text: '所选条目还没有查询实际可用性。' };
  }
  if (check.error !== undefined) {
    return { known: true, available: false, text: `查询失败：${check.error}` };
  }
  if (!check.available) {
    return {
      known: true,
      available: false,
      text: '当前节点没有匹配的 JDK 资产；请调整主版本、通道或发行方后重新查询。',
    };
  }
  const archive = (check.archive ?? '').trim();
  return {
    known: true,
    available: true,
    text: archive === '' ? '当前节点可以解析该发行项。' : `当前节点可以解析该发行项：${archive}`,
  };
}

export interface JavaInstallGateInput {
  /** java.status === 'ready' */
  statusReady: boolean;
  /** 镜像内置 JDK 不提供在线安装 */
  imageManaged?: boolean;
  bindable: boolean;
  /** 目标节点不可提交（未确定、撤销、离线或维护下线） */
  blocked: boolean;
  selection: JavaSelection;
  check?: CatalogCheck;
  submitting: boolean;
  /** 同一发行源/主版本/通道的已装 JDK 正在卸载；后端与安装共用发行项锁 */
  conflictingUninstall?: EnvironmentOperation;
}

/** 安装门禁：状态、目标、选择与查询结论同时成立才允许提交 */
export function javaInstallGate(input: JavaInstallGateInput): { allowed: boolean; reason?: string } {
  if (input.submitting) {
    return { allowed: false, reason: '正在提交，请等待本次回执。' };
  }
  if (input.blocked) {
    return { allowed: false, reason: '目标节点当前不可提交；请先恢复连接或重新确定目标。' };
  }
  if (input.imageManaged === true) {
    return { allowed: false, reason: '当前节点的 JDK 由镜像提供，不提供在线安装。' };
  }
  if (!input.statusReady) {
    return { allowed: false, reason: 'Java 运行环境未就绪；按上方原因处理后重新读取。' };
  }
  if (!input.bindable) {
    return { allowed: false, reason: '当前 Runner 不支持绑定 JDK；此时安装的 JDK 无法被实例使用，请先更新原生插件。' };
  }
  if (input.conflictingUninstall !== undefined) {
    return {
      allowed: false,
      reason: '同一发行源、主版本与通道的 JDK 正在卸载；后端与安装互斥，请等待卸载终态或改用其他版本。',
    };
  }
  const target = javaTargetOf(input.selection);
  if (target === undefined) {
    return { allowed: false, reason: validateJavaMajor(input.selection.major) ?? '请选择发行方、主版本与通道。' };
  }
  const view = catalogCheckView(input.check, javaTargetKey(target));
  if (!view.known) {
    return { allowed: false, reason: '请先查询所选条目的实际可用性。' };
  }
  if (!view.available) {
    return { allowed: false, reason: '所选条目在当前节点不可用；换一个版本后重新查询。' };
  }
  return { allowed: true };
}

/* ------------------------------ 已安装清单 ------------------------------ */

export interface InstallationView {
  environmentId: string;
  ready: boolean;
  title: string;
  detail: string;
  reason?: string;
}

/**
 * 已安装项展示：就绪项显示版本与来源；损坏项可能只有 UUID，按 UUID 兜底，
 * 不把缺失字段补成猜测值，也不能被实例绑定选用。
 */
export function installationView(
  installation: JavaInstallation,
  providers: JavaProvider[] | undefined,
): InstallationView {
  const ready = installation.state.trim() === 'ready';
  const id = installation.environmentId.trim();
  if (!ready) {
    return {
      environmentId: id,
      ready: false,
      title: `不可用 · ${shortId(id)}`,
      detail: '该项损坏或不可用；保留编号供核对，实例暂不可选用。',
      ...(installation.reason === undefined || installation.reason.trim() === '' ? {} : { reason: installation.reason }),
    };
  }
  const parts: string[] = [];
  const version = (installation.version ?? '').trim();
  if (installation.major !== undefined) {
    parts.push(`Java ${installation.major}`);
  }
  if ((installation.provider ?? '').trim() !== '') {
    parts.push(providerLabelOf(providers, installation.provider ?? ''));
  }
  if ((installation.channel ?? '').trim() !== '') {
    parts.push(channelLabel(installation.channel ?? ''));
  }
  if (version !== '') {
    parts.push(version);
  }
  return {
    environmentId: id,
    ready: true,
    title: parts.length === 0 ? `已就绪 · ${shortId(id)}` : parts.join(' · '),
    detail: '下次启动生效：新运行会把所选 JDK 的 bin 添加在原 PATH 之前，并继承 JAVA_HOME。',
  };
}

/** 只列出 ready 项供实例绑定；损坏项保留编号但不进选项 */
export function readyInstallations(java: JavaEnvironment | undefined): JavaInstallation[] {
  return (java?.installations ?? []).filter((item) => item.state.trim() === 'ready');
}

export function shortId(value: string): string {
  const text = value.trim();
  return text.length <= 8 ? text : text.slice(0, 8);
}

/* ------------------------------ Java 卸载 ------------------------------ */

/** 受管 JDK 的可卸载能力；历史旧节点省略该字段时按不支持处理 */
export function javaUninstallSupported(java: JavaEnvironment | undefined): boolean {
  return java?.imageManaged !== true && java?.uninstallSupported === true;
}

/** 不可卸载时的说明：优先使用节点给出的脱敏原因，不自行推测插件或平台细节 */
export function javaUninstallReason(java: JavaEnvironment | undefined): string {
  if (java?.imageManaged === true) {
    return '镜像内置 JDK 随镜像提供，不提供网页卸载。';
  }
  const reason = (java?.uninstallReason ?? '').trim();
  return reason === ''
    ? '节点未声明卸载能力；更新 java.runtime 插件后重新读取。'
    : reason;
}

/** 同一 JDK（environmentId）上占用目标的操作，含待核对；needsReview 不能按可重发处理 */
export function blockingJavaOperation(
  operations: EnvironmentOperation[] | undefined,
  environmentId: string,
): EnvironmentOperation | undefined {
  const id = environmentId.trim();
  if (id === '') {
    return undefined;
  }
  return (operations ?? []).find(
    (item) =>
      (item.kind ?? '').trim() === 'java' &&
      (item.target ?? '').trim() === id &&
      isBlockingEnvironmentPhase(item.phase),
  );
}

/** 就绪 JDK 对应的安装目标；缺字段时不猜测，视为无法关联安装锁 */
export function installationInstallTarget(installation: JavaInstallation): JavaTarget | undefined {
  const provider = (installation.provider ?? '').trim();
  const channel = (installation.channel ?? '').trim();
  const major = installation.major;
  if (provider === '' || channel === '' || major === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(major) || major < 1 || major > 65535) {
    return undefined;
  }
  return { provider, major, channel };
}

/**
 * 同一发行源/主版本/通道的安装操作：后端会与卸载互斥，
 * 这里提前显示关联原因，避免提交后才得到冲突。
 */
export function conflictingJavaInstall(
  operations: EnvironmentOperation[] | undefined,
  installation: JavaInstallation,
): EnvironmentOperation | undefined {
  const target = installationInstallTarget(installation);
  if (target === undefined) {
    return undefined;
  }
  const key = javaTargetKey(target);
  return (operations ?? []).find(
    (item) =>
      (item.kind ?? '').trim() === 'java' &&
      (item.action ?? '').trim() !== 'remove' &&
      (item.target ?? '').trim() === key &&
      isBlockingEnvironmentPhase(item.phase),
  );
}

/**
 * 反方向关联：所选安装目标对应的已装 JDK 正在卸载（同发行源/主版本/通道）。
 * 后端与安装共用同一发行项锁，这里提前说明，避免提交后才冲突。
 */
export function conflictingJavaUninstall(
  operations: EnvironmentOperation[] | undefined,
  installations: JavaInstallation[],
  target: JavaTarget | undefined,
): EnvironmentOperation | undefined {
  if (target === undefined) {
    return undefined;
  }
  const key = javaTargetKey(target);
  const ids = new Set(
    installations
      .filter((item) => {
        const installed = installationInstallTarget(item);
        return installed !== undefined && javaTargetKey(installed) === key;
      })
      .map((item) => item.environmentId.trim())
      .filter((id) => id !== ''),
  );
  if (ids.size === 0) {
    return undefined;
  }
  return (operations ?? []).find(
    (item) =>
      (item.kind ?? '').trim() === 'java' &&
      (item.action ?? '').trim() === 'remove' &&
      ids.has((item.target ?? '').trim()) &&
      isBlockingEnvironmentPhase(item.phase),
  );
}

export interface JavaUninstallGateInput {
  java: JavaEnvironment | undefined;
  installation: JavaInstallation;
  submitting: boolean;
  blocked: boolean;
  /** 同一 JDK UUID 上占用的操作（含待核对） */
  blockingOperation?: EnvironmentOperation;
  /** 同一发行源/主版本/通道的在途安装 */
  conflictingInstall?: EnvironmentOperation;
}

/** 卸载门禁：节点明确支持、条目已就绪、目标可提交且没有同目标/同发行项的在途操作 */
export function javaUninstallGate(input: JavaUninstallGateInput): { allowed: boolean; reason?: string } {
  if (input.submitting) {
    return { allowed: false, reason: '正在提交，请等待本次回执。' };
  }
  if (input.blocked) {
    return { allowed: false, reason: '目标节点当前不可提交；请先恢复连接或重新确定目标。' };
  }
  if (input.java === undefined || input.java.status.trim() !== 'ready') {
    return { allowed: false, reason: 'Java 运行环境未就绪；按上方原因处理后重新读取。' };
  }
  if (!javaUninstallSupported(input.java)) {
    return { allowed: false, reason: javaUninstallReason(input.java) };
  }
  if (input.installation.state.trim() !== 'ready') {
    return { allowed: false, reason: '该条目未就绪，未确认为完整的受管 JDK；不能卸载。' };
  }
  if (input.blockingOperation !== undefined) {
    return {
      allowed: false,
      reason:
        (input.blockingOperation.phase ?? '').trim() === 'needsReview'
          ? '该 JDK 有操作待核对；请重新读取并核对原操作。'
          : '该 JDK 已有进行中的环境操作；等待终态后再卸载。',
    };
  }
  if (input.conflictingInstall !== undefined) {
    return {
      allowed: false,
      reason: '同一发行源、主版本与通道的安装操作进行中；后端会与卸载互斥，请等待安装终态后再试。',
    };
  }
  return { allowed: true };
}

export function javaUninstallRequestKey(nodeId: string, environmentId: string): string {
  return `java-uninstall|${nodeId}|${environmentId.trim()}`;
}

export interface JavaUninstallConfirmState {
  /** 按当前清单重新找到的条目；确认弹窗不得用打开时的旧对象提交 */
  installation?: JavaInstallation;
  stale: boolean;
  reason?: string;
}

/**
 * 卸载确认复核：弹窗打开后清单可能变化（条目被移除或回退为不可用），
 * 只有当前清单里仍是同一 UUID 且状态就绪的条目才能继续提交。
 */
export function javaUninstallConfirmState(
  target: JavaInstallation | undefined,
  installations: JavaInstallation[],
): JavaUninstallConfirmState {
  if (target === undefined) {
    return { stale: false };
  }
  const current = installations.find((item) => item.environmentId === target.environmentId);
  if (current === undefined) {
    return {
      stale: true,
      reason: '该 JDK 已不在节点清单中；请关闭弹窗并重新读取。',
    };
  }
  if (current.state.trim() !== 'ready') {
    return {
      installation: current,
      stale: true,
      reason: '该 JDK 已不是就绪状态；请关闭弹窗并重新读取，不能继续卸载。',
    };
  }
  return { installation: current, stale: false };
}

/* ------------------------------ Docker 镜像 ------------------------------ */

export interface ImageActionMeta {
  label: string;
  kind: 'install' | 'verify' | 'installed' | 'unknown';
  disabled: boolean;
  hint: string;
}

/**
 * 项目镜像动作：缺失才拉取；已有同名标签但未核验平台时只核验、不替换；
 * 已核验后禁用重复安装。无法识别的状态不发起拉取。
 */
export function imageActionMeta(image: ProjectDockerImage): ImageActionMeta {
  switch (image.status) {
    case 'missing':
      return {
        label: '安装镜像',
        kind: 'install',
        disabled: false,
        hint: '经该 Engine 已配置的镜像源拉取准确标签；只支持 linux/amd64，不创建或重建容器。',
      };
    case 'tagPresent':
      return {
        label: '核验镜像',
        kind: 'verify',
        disabled: false,
        hint: '本地已有同名标签，但平台与镜像身份尚未核验；核验只确认 linux/amd64 与实际镜像，不替换本地镜像。',
      };
    case 'installed':
      return {
        label: '已安装',
        kind: 'installed',
        disabled: true,
        hint: '已核验标签与平台；更新标签请手动操作，现有容器保持原状。',
      };
    default: {
      const raw = (image.status ?? '').trim();
      return {
        label: raw === '' ? '状态未返回' : `未识别状态：${raw}`,
        kind: 'unknown',
        disabled: true,
        hint: '页面按节点返回的原值展示，不推测是否可以拉取。',
      };
    }
  }
}

/** 镜像维护意图：普通安装/核验、对已找到的标签做显式更新，或移除当前标签 */
export type DockerImageIntent = 'install' | 'update' | 'remove';

/** 重新拉取/本地核验的意图；卸载另有包含 expectedImageId 的请求键 */
export type DockerImagePullIntent = Exclude<DockerImageIntent, 'remove'>;

export const IMAGE_UPDATE_LABEL = '更新镜像';
export const IMAGE_REMOVE_LABEL = '卸载镜像';

const COMPLETE_IMAGE_ID = /^(sha256:)?[0-9a-f]{64}$/i;

/** 完整镜像 ID：短 ID、标签名或空值不能作为卸载确认目标 */
export function isCompleteImageId(value: string | undefined): boolean {
  return COMPLETE_IMAGE_ID.test((value ?? '').trim());
}

export interface ImageRemoveMeta {
  /** 只有节点声明可移除、本地已找到该标签且取得完整镜像 ID 时才展示入口 */
  visible: boolean;
  hint: string;
}

/**
 * 镜像卸载入口：只移除本地当前标签，不删除其他标签、容器、卷或游戏数据。
 * 没有完整镜像 ID 时不展示入口，避免用短 ID 或猜测目标提交。
 */
export function imageRemoveMeta(image: ProjectDockerImage, removeSupported: boolean | undefined): ImageRemoveMeta {
  const hint = '只移除本地当前标签；其他标签、容器、卷与游戏数据保持不变。执行期间请勿用外部 Docker CLI 修改同一标签。';
  const found = image.status === 'installed' || image.status === 'tagPresent';
  return { visible: removeSupported === true && found && isCompleteImageId(image.imageId), hint };
}

export interface ImageUpdateMeta {
  /** 只有本地已找到该标签且节点声明可更新时才展示入口 */
  visible: boolean;
  hint: string;
}

/**
 * 显式更新入口：只对 installed / tagPresent 且节点声明 updateSupported 时出现；
 * 旧节点或未知状态保持原来的安装/核验，不显示不可用的写动作。
 */
export function imageUpdateMeta(image: ProjectDockerImage, updateSupported: boolean | undefined): ImageUpdateMeta {
  const found = image.status === 'installed' || image.status === 'tagPresent';
  const base =
    '经该 Engine 已配置的镜像源重新拉取同一标签，并核验 linux/amd64 与实际镜像 ID；' +
    '仅拉取同标签镜像，现有容器保持原状，也不清理旧镜像。';
  if (updateSupported !== true || !found) {
    return { visible: false, hint: base };
  }
  return {
    visible: true,
    hint:
      image.status === 'installed'
        ? `${base}标签指向新构建时，本地标签会切换到新镜像；已在运行的容器仍使用原镜像。`
        : `${base}该标签的平台与身份尚未核验，更新成功后会重新核验。`,
  };
}

export function imageStatusTag(image: ProjectDockerImage): { label: string; tone: Tone } {
  switch (image.status) {
    case 'installed':
      return { label: '已安装', tone: 'green' };
    case 'tagPresent':
      return { label: '已有标签，未核验', tone: 'amber' };
    case 'missing':
      return { label: '未安装', tone: 'grey' };
    default:
      return { label: image.status === '' ? '状态未返回' : image.status, tone: 'grey' };
  }
}

export interface DockerGateInput {
  docker: DockerEnvironment | undefined;
  image: ProjectDockerImage;
  submitting: boolean;
  blocked: boolean;
  /**
   * 同一镜像目录 ID 上仍在占用目标的操作：进行中（pending/running）或待核对（needsReview）。
   * 安装、核验、更新与卸载互斥；needsReview 代表结果不确定，不能当作可再次派发。
   */
  blockingOperation?: EnvironmentOperation;
}

/** 占用同一目标的阶段：待核对也占着后端原操作，不能开放新的安装或更新 */
const BLOCKING_PHASES = ['pending', 'running', 'needsReview'];

export function isBlockingEnvironmentPhase(phase: string | undefined): boolean {
  return BLOCKING_PHASES.includes((phase ?? '').trim());
}

/** 已确认的终态；needsReview 是结果未知，不能按终态释放请求号 */
const SETTLED_PHASES = ['succeeded', 'failed', 'cancelled'];

export function isSettledEnvironmentPhase(phase: string | undefined): boolean {
  return SETTLED_PHASES.includes((phase ?? '').trim());
}

/** 同一镜像目录 ID 上正在占用的操作（含待核对）；安装、核验、更新与卸载都占用同一目标 */
export function blockingDockerOperation(
  operations: EnvironmentOperation[] | undefined,
  imageId: string,
): EnvironmentOperation | undefined {
  const id = imageId.trim();
  if (id === '') {
    return undefined;
  }
  return (operations ?? []).find(
    (item) =>
      (item.kind ?? '').trim() === 'docker' &&
      (item.target ?? '').trim() === id &&
      isBlockingEnvironmentPhase(item.phase),
  );
}

/** 占用原因：待核对不能按普通进行中处理，也不提示等待终态（它可能永远停在待核对） */
export function dockerBlockingReason(operation: EnvironmentOperation): string {
  if ((operation.phase ?? '').trim() === 'needsReview') {
    return '该镜像有操作待核对；请先重新探测并核对原操作。';
  }
  return '该镜像已有进行中的操作；等待终态后再提交，避免重复派发。';
}

/** 镜像安装、核验、更新与卸载共用的前置条件：目标可提交且 Engine 就绪 */
function dockerBaseGate(input: DockerGateInput): { allowed: boolean; reason?: string } {
  if (input.submitting) {
    return { allowed: false, reason: '正在提交，请等待本次回执。' };
  }
  if (input.blocked) {
    return { allowed: false, reason: '目标节点当前不可提交；请先恢复连接或重新确定目标。' };
  }
  if (dockerStatusMeta(input.docker).ready !== true) {
    return { allowed: false, reason: 'Docker Engine 未就绪；按上方原因处理后重新探测。' };
  }
  if (input.blockingOperation !== undefined) {
    return { allowed: false, reason: dockerBlockingReason(input.blockingOperation) };
  }
  return { allowed: true };
}

export function dockerInstallGate(input: DockerGateInput): { allowed: boolean; reason?: string } {
  const base = dockerBaseGate(input);
  if (!base.allowed) {
    return base;
  }
  const action = imageActionMeta(input.image);
  if (action.kind === 'installed') {
    return {
      allowed: false,
      reason:
        input.docker?.updateSupported === true
          ? '该镜像已安装；更新标签请使用「更新镜像」。'
          : '该镜像已核验为已安装；安装一次，标签需手动更新。',
    };
  }
  if (action.kind === 'unknown') {
    return { allowed: false, reason: '镜像状态未识别；刷新核对后再操作。' };
  }
  return { allowed: true };
}

/** 显式更新的门禁：Engine 就绪、节点声明可更新，且本地已找到该标签 */
export function dockerUpdateGate(
  input: DockerGateInput & { updateSupported: boolean | undefined },
): { allowed: boolean; reason?: string } {
  const base = dockerBaseGate(input);
  if (!base.allowed) {
    return base;
  }
  if (input.updateSupported !== true) {
    return {
      allowed: false,
      reason: '节点未声明镜像更新能力；更新 Docker 插件后重新探测。',
    };
  }
  if (!imageUpdateMeta(input.image, input.updateSupported).visible) {
    return { allowed: false, reason: '本地还没有该标签，更新只对已找到的标签生效；请先安装镜像。' };
  }
  return { allowed: true };
}

export interface DockerRemoveGateInput extends DockerGateInput {
  removeSupported: boolean | undefined;
  /** 确认弹窗打开时核实的完整镜像 ID；行内入口可省略 */
  expectedImageId?: string;
}

/**
 * 卸载门禁：节点声明可移除、本地已找到该标签、取得完整镜像 ID；
 * 从确认弹窗提交时还要求当前快照的 ID 与打开时核实的 ID 一致，迟到 GET 不能替换确认目标。
 */
export function dockerRemoveGate(input: DockerRemoveGateInput): { allowed: boolean; reason?: string } {
  const base = dockerBaseGate(input);
  if (!base.allowed) {
    return base;
  }
  if (input.removeSupported !== true) {
    return { allowed: false, reason: '节点未声明镜像移除能力；更新 Docker 插件后重新探测。' };
  }
  if (input.image.status !== 'installed' && input.image.status !== 'tagPresent') {
    return { allowed: false, reason: '本地还没有该标签，没有可移除的项目镜像。' };
  }
  if (!isCompleteImageId(input.image.imageId)) {
    return {
      allowed: false,
      reason: '当前条目没有完整的镜像 ID，不能确认要移除的本地标签；重新探测后再试。',
    };
  }
  if (input.expectedImageId !== undefined) {
    if (!isCompleteImageId(input.expectedImageId)) {
      return { allowed: false, reason: '确认的镜像 ID 不完整；关闭弹窗并重新探测后再试。' };
    }
    if ((input.image.imageId ?? '').trim().toLowerCase() !== input.expectedImageId.trim().toLowerCase()) {
      return {
        allowed: false,
        reason: '镜像 ID 已变化；请重新探测确认后再卸载。',
      };
    }
  }
  return { allowed: true };
}

/** 同一镜像上一次的提交尚未得到可核对结论：不能换意图或换目标构建生成新请求号 */
export function dockerPendingConflict(previous: PendingRequest | undefined, key: string): string | undefined {
  if (previous === undefined || previous.key === key) {
    return undefined;
  }
  return '该镜像上一次提交的结果尚未确定；请先用原请求号核对，不能改用另一种操作或不同标签构建重发。';
}

export interface DockerConfirmState {
  /** 按当前快照重新找到的目标；确认弹窗不得用打开时的旧对象提交 */
  image?: ProjectDockerImage;
  stale: boolean;
  reason?: string;
}

/**
 * 确认弹窗的目标复核：弹窗打开后镜像目录可能变化（标签被清理、状态回退或条目移除），
 * 只有当前快照里仍是 installed / tagPresent 的同一目录 ID 才能继续更新。
 */
export function dockerConfirmState(
  target: ProjectDockerImage | undefined,
  images: ProjectDockerImage[],
): DockerConfirmState {
  if (target === undefined) {
    return { stale: false };
  }
  const current = images.find((item) => item.id === target.id);
  if (current === undefined) {
    return {
      stale: true,
      reason: '该镜像已不在当前项目目录中；请关闭弹窗并重新探测。',
    };
  }
  if (current.status !== 'installed' && current.status !== 'tagPresent') {
    return {
      image: current,
      stale: true,
      reason: '该标签已不在本地镜像中；请重新探测后再更新。',
    };
  }
  return { image: current, stale: false };
}

export interface DockerRemoveTarget {
  /** 项目镜像目录 ID */
  imageId: string;
  /** 确认弹窗打开时核实的完整镜像 ID，提交时原样带上 */
  expectedImageId: string;
  name: string;
  reference: string;
}

export interface DockerRemoveConfirmState {
  /** 按当前快照重新找到的目标；确认弹窗不得用打开时的旧对象提交 */
  image?: ProjectDockerImage;
  /** 打开弹窗时核实的完整镜像 ID，原样展示给用户 */
  expectedImageId?: string;
  stale: boolean;
  reason?: string;
}

/**
 * 卸载确认复核：弹窗打开后只允许同一目录 ID 且完整镜像 ID 未变化的条目继续提交；
 * 标签消失、状态回退或 ID 被外部修改都要求重新探测确认，不能用迟到的快照顶替。
 */
export function dockerRemoveConfirmState(
  target: DockerRemoveTarget | undefined,
  images: ProjectDockerImage[],
): DockerRemoveConfirmState {
  if (target === undefined) {
    return { stale: false };
  }
  const expectedImageId = target.expectedImageId.trim();
  const current = images.find((item) => item.id === target.imageId);
  if (current === undefined) {
    return {
      expectedImageId,
      stale: true,
      reason: '该镜像已不在当前项目目录中；请关闭弹窗并重新探测。',
    };
  }
  if (current.status !== 'installed' && current.status !== 'tagPresent') {
    return {
      image: current,
      expectedImageId,
      stale: true,
      reason: '该标签已不在本地镜像中；请关闭弹窗并重新探测。',
    };
  }
  const currentId = (current.imageId ?? '').trim().toLowerCase();
  if (currentId !== expectedImageId.toLowerCase()) {
    return {
      image: current,
      expectedImageId,
      stale: true,
      reason: '镜像 ID 已变化；请重新探测确认后再卸载。',
    };
  }
  return { image: current, expectedImageId, stale: false };
}

/* ------------------------------ 受管 SteamCMD ------------------------------ */

/**
 * 受管 SteamCMD 支持 Windows 与 Linux x86_64（含历史 amd64 写法）节点。
 * 平台未知、其他系统或其他架构一律不展示安装入口，也不从阻塞文案推测平台。
 */
export function steamcmdPlatformSupported(os: string | undefined, arch: string | undefined): boolean {
  const platform = (os ?? '').trim().toLowerCase();
  const architecture = (arch ?? '').trim().toLowerCase();
  const supportedArchitecture = architecture === 'x86_64' || architecture === 'amd64';
  return supportedArchitecture && (platform === 'windows' || platform === 'linux');
}

const STEAMCMD_STATUS: Readonly<Record<string, Omit<StatusMeta, 'tone' | 'ready'> & { tone: Tone; ready: boolean }>> = {
  missing: {
    tone: 'amber',
    label: '未安装',
    ready: false,
    hint: '节点确认受管位置还没有 SteamCMD；仅节点允许时可安装。',
  },
  installed: {
    tone: 'green',
    label: '已安装',
    ready: true,
    hint: '节点确认 SteamCMD 可用；部署前如需首次探测，沿用原流程。',
  },
  unavailable: {
    tone: 'amber',
    label: '暂不可用',
    ready: false,
    hint: '节点暂时无法确认或管理 SteamCMD；请按下方原因处理。',
  },
};

/** 受管 SteamCMD 状态：缺省是旧插件/旧节点未提供，缺状态不等于 missing */
export function steamcmdStatusMeta(steamcmd: SteamcmdEnvironment | undefined): StatusMeta {
  if (steamcmd === undefined) {
    return {
      tone: 'grey',
      label: '未提供受管状态',
      ready: false,
      hint: '节点未返回受管状态；保留原目录配置与部署探测，不推断为缺失。',
    };
  }
  const state = typeof steamcmd.state === 'string' ? steamcmd.state.trim() : '';
  const known = STEAMCMD_STATUS[state];
  if (known !== undefined) {
    return { ...known };
  }
  return {
    tone: 'grey',
    label: state === '' ? '未返回状态' : `未识别状态：${state}`,
    ready: false,
    hint: '按节点原值展示，不推测可用性，也不把未知状态当成缺失。',
  };
}

/** 同一受管 SteamCMD 上正在占用目标的操作；待核对也占用，不能按可重发处理 */
export function blockingSteamcmdOperation(
  operations: EnvironmentOperation[] | undefined,
): EnvironmentOperation | undefined {
  return (operations ?? []).find(
    (item) =>
      (item.kind ?? '').trim() === 'steamcmd' &&
      (item.target ?? '').trim() === 'steamcmd' &&
      isBlockingEnvironmentPhase(item.phase),
  );
}

export function steamcmdBlockingReason(operation: EnvironmentOperation): string {
  if ((operation.phase ?? '').trim() === 'needsReview') {
    return 'SteamCMD 上一次安装待核对；请先刷新并核对原操作。';
  }
  return 'SteamCMD 正在安装，请等待原操作结束。';
}

export interface SteamcmdInstallGateInput {
  steamcmd?: SteamcmdEnvironment;
  submitting: boolean;
  /** 目标节点不可提交（未确定、撤销、离线、维护下线或环境快照读取失败） */
  blocked: boolean;
  /** 同一受管 SteamCMD 上仍在进行的操作（含待核对） */
  blockingOperation?: EnvironmentOperation;
}

/**
 * 安装门禁：目标可提交、节点明确报告 missing、没有同目标在途操作，且节点动作声明 enabled。
 * unavailable、installed、未知状态、旧插件缺省和节点未允许的动作都不得当成缺失提交。
 */
export function steamcmdInstallGate(input: SteamcmdInstallGateInput): { allowed: boolean; reason?: string } {
  if (input.submitting) {
    return { allowed: false, reason: '正在提交，请等待本次回执。' };
  }
  if (input.blocked) {
    return { allowed: false, reason: '目标节点当前不可提交；请先恢复连接或重新确定目标。' };
  }
  if (input.steamcmd === undefined) {
    return {
      allowed: false,
      reason: '当前节点未返回受管 SteamCMD 状态；保留原有目录配置与部署探测。',
    };
  }
  const state = typeof input.steamcmd.state === 'string' ? input.steamcmd.state.trim() : '';
  if (state === 'installed') {
    return { allowed: false, reason: 'SteamCMD 已安装。' };
  }
  if (state === 'unavailable') {
    return {
      allowed: false,
      reason: 'SteamCMD 当前不可用；请按节点原因处理后重新读取。',
    };
  }
  if (state !== 'missing') {
    return { allowed: false, reason: 'SteamCMD 状态未识别；请重新读取并核对，不推测为缺失。' };
  }
  if (input.blockingOperation !== undefined) {
    return { allowed: false, reason: steamcmdBlockingReason(input.blockingOperation) };
  }
  const action = input.steamcmd.actions?.install;
  if (action?.enabled !== true) {
    const reason = (action?.reason ?? '').trim();
    return {
      allowed: false,
      reason: reason === '' ? '当前节点不允许安装 SteamCMD；请重新读取或升级节点插件后再试。' : reason,
    };
  }
  return { allowed: true };
}

export function steamcmdRequestKey(nodeId: string): string {
  return `steamcmd|${nodeId.trim()}`;
}

export interface SteamcmdReceiptNotice {
  tone: 'success' | 'warning' | 'danger' | 'info';
  text: string;
}

/**
 * 202 只表示请求已进入回执流程，回执阶段可能是失败、已取消、已完成或同号重放的终态。
 * 只有待处理阶段才说已受理；终态按实际结果提示，结果不明时保留原操作号继续核对。
 */
export function steamcmdReceiptNotice(
  operation: Pick<EnvironmentOperation, 'operationId' | 'phase' | 'error' | 'message'>,
): SteamcmdReceiptNotice {
  const id = (operation.operationId ?? '').trim() || '未返回操作编号';
  const phase = (operation.phase ?? '').trim();
  const detail = (operation.error ?? '').trim() || (operation.message ?? '').trim();
  switch (phase) {
    case 'pending':
    case 'running':
      return {
        tone: 'info',
        text: `已受理 SteamCMD 安装（操作 ${id}）。本页继续按原编号查询。`,
      };
    case 'succeeded':
      return {
        tone: 'success',
        text: `SteamCMD 安装已完成（操作 ${id}）。`,
      };
    case 'failed':
      return {
        tone: 'danger',
        text: `SteamCMD 安装失败（操作 ${id}）：${detail === '' ? '节点未返回失败原因' : detail}。请核对后重新提交。`,
      };
    case 'cancelled':
      return {
        tone: 'warning',
        text: `SteamCMD 安装已取消（操作 ${id}）。请核对原操作后再决定是否重新提交。`,
      };
    case 'needsReview':
      return {
        tone: 'warning',
        text: `SteamCMD 安装结果待核对（操作 ${id}）。请按原编号查询节点状态。`,
      };
    default:
      return {
        tone: 'warning',
        text: `SteamCMD 安装回执阶段未识别（${phase === '' ? '未返回' : phase}，操作 ${id}）。请核对原操作。`,
      };
  }
}

/* ------------------------------ 原操作 ------------------------------ */

export interface OperationPhaseMeta {
  label: string;
  tone: Tone;
  active: boolean;
  success: boolean;
  failure: boolean;
  needsReview: boolean;
}

export function operationPhaseMeta(phase: string | undefined): OperationPhaseMeta {
  const value = (phase ?? '').trim();
  switch (value) {
    case 'pending':
      return { label: '排队中', tone: 'grey', active: true, success: false, failure: false, needsReview: false };
    case 'running':
      return { label: '进行中', tone: 'blue', active: true, success: false, failure: false, needsReview: false };
    case 'needsReview':
      return { label: '待核查', tone: 'amber', active: false, success: false, failure: false, needsReview: true };
    case 'succeeded':
      return { label: '已完成', tone: 'green', active: false, success: true, failure: false, needsReview: false };
    case 'failed':
      return { label: '失败', tone: 'red', active: false, success: false, failure: true, needsReview: false };
    case 'cancelled':
      return { label: '已取消', tone: 'grey', active: false, success: false, failure: false, needsReview: false };
    default:
      return {
        label: value === '' ? '未返回阶段' : value,
        tone: 'grey',
        active: isActivePhase(value),
        success: false,
        failure: false,
        needsReview: false,
      };
  }
}

const MAX_UINT64 = (1n << 64n) - 1n;

/** 契约里的字节是十进制字符串；超出 uint64 或非法格式一律视为未知 */
export function parseByteCount(value: string | undefined): bigint | undefined {
  const text = (value ?? '').trim();
  if (!/^\d{1,20}$/.test(text)) {
    return undefined;
  }
  const bytes = BigInt(text);
  return bytes <= MAX_UINT64 ? bytes : undefined;
}

function formatByteCount(bytes: bigint): string {
  return bytes > BigInt(Number.MAX_SAFE_INTEGER) ? `${bytes} 字节` : formatBytes(Number(bytes));
}

export interface OperationProgressView {
  /** 没有可靠总量时不给出百分比 */
  percent?: number;
  sizes?: string;
}

/** 只有同时拿到可信已传与总量才给百分比；字节传完也不代表成功，最多 99.9% */
export function operationProgress(operation: EnvironmentOperation): OperationProgressView {
  const bytes = parseByteCount(operation.bytes);
  const total = parseByteCount(operation.totalBytes);
  if (bytes === undefined) {
    return {};
  }
  const sizes =
    total === undefined || total === 0n || bytes > total
      ? `已传输 ${formatByteCount(bytes)}`
      : `${formatByteCount(bytes)} / ${formatByteCount(total)}`;
  if (total === undefined || total === 0n || bytes > total) {
    return { sizes };
  }
  return { percent: Math.min(99.9, Number((bytes * 1000n) / total) / 10), sizes };
}

export const PUBLIC_CHANNEL_LABEL = '同源公开通道';
export const ACCELERATED_CHANNEL_LABEL = '星辰加速通道';
export const EXISTING_CHANNEL_LABEL = '已有本地文件';

export function downloadChannelLabel(channel: string | undefined): string {
  switch ((channel ?? '').trim()) {
    case 'public':
      return PUBLIC_CHANNEL_LABEL;
    case 'accelerated':
      return ACCELERATED_CHANNEL_LABEL;
    case 'existing':
      return EXISTING_CHANNEL_LABEL;
    default:
      return '';
  }
}

export function operationKindLabel(kind: string | undefined, action?: string): string {
  const intent = (action ?? '').trim();
  switch ((kind ?? '').trim()) {
    case 'java':
      return intent === 'remove' ? 'JDK 卸载' : 'JDK 安装';
    case 'docker':
      return intent === 'update' ? '镜像更新' : intent === 'remove' ? '镜像卸载' : '镜像安装';
    case 'steamcmd':
      return 'SteamCMD 安装';
    default: {
      const raw = (kind ?? '').trim();
      return raw === '' ? '环境操作' : raw;
    }
  }
}

export interface OperationTitleInput {
  providers?: JavaProvider[];
  images?: ProjectDockerImage[];
}

/** 操作标题只翻译已知结构（Java target、可选 targetLabel 或镜像目录 ID），未知 target 原样展示 */
export function operationTitle(operation: EnvironmentOperation, input: OperationTitleInput = {}): string {
  const target = (operation.target ?? '').trim();
  const intent = (operation.action ?? '').trim();
  if ((operation.kind ?? '').trim() === 'java') {
    if (intent === 'remove') {
      const label = (operation.targetLabel ?? '').trim();
      return label === ''
        ? `JDK 卸载 · ${target === '' ? '未返回目标' : shortId(target)}`
        : `JDK 卸载 · ${label}`;
    }
    const parsed = parseJavaTarget(target);
    return parsed === undefined
      ? `JDK 安装（${target === '' ? '未返回目标' : target}）`
      : javaTargetLabel(parsed, input.providers);
  }
  if ((operation.kind ?? '').trim() === 'steamcmd') {
    return target === 'steamcmd' || target === ''
      ? 'SteamCMD 安装'
      : `SteamCMD 安装（${target}）`;
  }
  const verb = intent === 'update' ? '镜像更新' : intent === 'remove' ? '镜像卸载' : '镜像安装';
  const image = (input.images ?? []).find((item) => item.id === target);
  if (image !== undefined) {
    return `${image.name}（${image.reference}）`;
  }
  return target === '' ? `${verb}（未返回目标）` : `${verb}（${target}）`;
}

/** 阶段说明：节点给出的固定说明优先，没有时用阶段中文名，不编造进度 */
export function operationMessage(operation: EnvironmentOperation): string {
  const message = (operation.message ?? '').trim();
  return message === '' ? operationPhaseMeta(operation.phase).label : message;
}

export function hasActiveOperations(operations: EnvironmentOperation[] | undefined): boolean {
  return (operations ?? []).some((item) => isActivePhase(item.phase));
}

/**
 * 需要页面继续只读查询的状态：进行中，以及后端仍会按原编号对账的待核查
 * （目前只在结果不明的关键卸载上保留）。待核查不是「完成」，页面不能停止刷新。
 */
const POLLING_PHASES = ['pending', 'running', 'needsReview'];

export function needsEnvironmentPolling(operations: EnvironmentOperation[] | undefined): boolean {
  return (operations ?? []).some((item) => POLLING_PHASES.includes((item.phase ?? '').trim()));
}

export interface RetainedEnvironmentRequest {
  key?: string;
  requestId: string;
  /**
   * 原操作编号。环境 POST 的 requestId 就是服务端持久化的操作编号，
   * 提交回执丢失时也能按 requestId 精确找到同一操作；此处只记录已经从快照核实的编号。
   */
  operationId?: string;
}

/** 按原操作编号查找；回执丢失尚未见到的操作按 requestId（即服务端操作编号）精确匹配。 */
export function retainedEnvironmentOperation(
  pending: Pick<RetainedEnvironmentRequest, 'operationId' | 'requestId'>,
  operations: EnvironmentOperation[] | undefined,
): EnvironmentOperation | undefined {
  const id = ((pending.operationId ?? '').trim() || (pending.requestId ?? '').trim());
  if (id === '') {
    return undefined;
  }
  return (operations ?? []).find((item) => (item.operationId ?? '').trim() === id);
}

/**
 * 本地保留的请求号何时可以释放。
 * - 在快照中看到同一原操作且已到确定终态（succeeded/failed/cancelled）立即释放；
 * - 已确认过原操作编号（提交回执给出，或回执丢失后曾在可信快照中见到同一编号），
 *   之后完成的可信快照里已找不到它，说明不再占用目标，可释放；
 * - 回执丢失且从未见到该编号：即使新快照暂时没有它也不能释放，原 POST 的预检/派发
 *   仍可能随后到达；必须保留原号给同一意图的显式重试。needsReview 代表后端仍会按原编号
 *   对账收口，不能当成终态释放请求号。
 */
export function retainedEnvironmentRequestCleared(input: {
  pending: RetainedEnvironmentRequest;
  operations: EnvironmentOperation[] | undefined;
  /** 是否已拿到这次提交之后完成、属于当前节点与工作区的可信环境快照 */
  snapshotReady: boolean;
}): boolean {
  const found = retainedEnvironmentOperation(input.pending, input.operations);
  if (found !== undefined) {
    return isSettledEnvironmentPhase(found.phase);
  }
  const confirmedId = (input.pending.operationId ?? '').trim();
  return confirmedId !== '' && input.snapshotReady;
}

/**
 * 只有属于当前工作区（节点 + 模式/目标指纹）的那份快照才可用于展示与写入。
 * 同一节点 ID 从显式多节点切到正式单节点/预览的那一帧仍指向旧工作区，
 * 此时不给旧能力与旧错误，按「读取中」呈现。
 */
export function visibleEnvironmentState(input: {
  enabled: boolean;
  nodeId: string;
  workspaceKey: string;
  /** 当前 state 是在哪个工作区下写入的 */
  stateWorkspaceKey: string;
  state: EnvironmentSnapshotState;
}): EnvironmentSnapshotState {
  if (!input.enabled || input.nodeId === '') {
    return { phase: 'idle' };
  }
  if (input.stateWorkspaceKey !== input.workspaceKey) {
    return { phase: 'loading' };
  }
  const data = input.state.data?.nodeId === input.nodeId ? input.state.data : undefined;
  return {
    phase: data === undefined && input.state.phase === 'ready' ? 'loading' : input.state.phase,
    ...(data === undefined ? {} : { data }),
    ...(input.state.error === undefined ? {} : { error: input.state.error }),
  };
}

export interface EnvironmentSnapshotState {
  phase: 'idle' | 'loading' | 'ready' | 'error';
  data?: NodeEnvironments;
  error?: string;
}

/**
 * 把刚受理的操作并进当前快照：只合并同节点的数据，最多保留 20 条。
 * 最近一次读取失败时保持 error（写入继续阻断），不因为本次合并把旧快照恢复成 ready；
 * 操作本身仍然可见，等可信 GET 回来再解除阻断。
 */
export function mergeSubmittedOperation(
  state: EnvironmentSnapshotState,
  operation: EnvironmentOperation,
): EnvironmentSnapshotState | undefined {
  const previous = state.data;
  if (previous === undefined || previous.nodeId !== operation.nodeId) {
    return undefined;
  }
  const operations = [
    operation,
    ...previous.operations.filter((item) => item.operationId !== operation.operationId),
  ].slice(0, 20);
  const next: NodeEnvironments = { ...previous, operations };
  if (state.phase === 'ready') {
    return { phase: 'ready', data: next };
  }
  return {
    phase: state.phase === 'error' ? 'error' : state.phase,
    data: next,
    ...(state.error === undefined ? {} : { error: state.error }),
  };
}

/**
 * 目标是否可提交：未确定唯一目标、共享上下文阻断、节点离线/维护下线，
 * 或环境快照最近一次读取失败（状态未知）都不允许写入；
 * 页面仍可展示上次成功读取的状态，但不开放安装。
 */
export function blockedTarget(input: {
  targetNodeId: string;
  contextBlockers: string[];
  nodeStatusBlocks: boolean;
  staleSnapshot?: boolean;
}): boolean {
  return (
    input.targetNodeId === '' ||
    input.contextBlockers.length > 0 ||
    input.nodeStatusBlocks ||
    input.staleSnapshot === true
  );
}

/**
 * 环境页实际绑定的目标节点：单节点或临时预览使用共享上下文的唯一目标；
 * 多节点才使用路由里显式选择的节点，两者不会互相回退。
 */
export function environmentTargetNodeId(input: {
  bound: boolean;
  boundNodeId?: string;
  explicitNodeId?: string;
}): string {
  return ((input.bound ? input.boundNodeId : input.explicitNodeId) ?? '').trim();
}

/* ------------------------------ 提交与核对 ------------------------------ */

export interface SubmitFailureMeta {
  /** 结果未知：可能已在节点执行，必须先刷新核对原操作 */
  unknown: boolean;
  text: string;
}

/**
 * 提交失败分类：网络、超时、客户端取消与 5xx 都可能已经进入节点，按结果未知处理；
 * 4xx 明确拒绝时只说明原因，不当成已执行。
 */
export function submitFailureMeta(error: unknown): SubmitFailureMeta {
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? (error as { status?: unknown }).status
      : undefined;
  const text = error instanceof Error ? error.message : String(error);
  const code = typeof status === 'number' ? status : undefined;
  // 没有状态码（普通异常、取消、连接失败）同样按结果未知处理，宁可核对一次
  return { unknown: code === undefined || code === 0 || code >= 500, text };
}

export interface PendingRequest {
  /** 请求内容指纹：同指纹才能沿用同一个 requestId */
  key: string;
  requestId: string;
}

/**
 * 手动重试的对账口径：同一目标与参数沿用原提交号，换目标或参数必须换新号。
 * 每次新建时由调用方传入生成器，便于测试与保持 UUID 形状。
 */
export function reuseRequestId(
  pending: PendingRequest | undefined,
  key: string,
  create: () => string,
): { requestId: string; reused: boolean } {
  if (pending !== undefined && pending.key === key && pending.requestId.trim() !== '') {
    return { requestId: pending.requestId, reused: true };
  }
  return { requestId: create(), reused: false };
}

export function javaRequestKey(nodeId: string, target: JavaTarget): string {
  return `java|${nodeId}|${javaTargetKey(target)}`;
}

/**
 * 安装/核验/更新的请求键：同一镜像的安装、核验与更新不能沿用同一个提交号，
 * 否则核对时会混用不同动作的回执。卸载用下面的 dockerRemoveRequestKey。
 */
export function dockerRequestKey(
  nodeId: string,
  imageId: string,
  intent: DockerImagePullIntent = 'install',
): string {
  return `docker|${nodeId}|${intent === 'install' ? '' : `${intent}|`}${imageId}`;
}

/**
 * 卸载请求键包含确认弹窗捕获的完整镜像 ID：同一标签指向新构建时键不同，
 * 未知结果后不能用原号提交不同构建，也不能用新号悄悄重发未确定的卸载。
 */
export function dockerRemoveRequestKey(nodeId: string, imageId: string, expectedImageId: string): string {
  return `docker|${nodeId}|remove|${imageId}|${expectedImageId.trim().toLowerCase()}`;
}
