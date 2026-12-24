/**
 * 内网穿透前端纯逻辑：状态文案、端口与表单校验、请求体组装、原操作跟踪存取。
 * 不依赖 React、浏览器接口或 Semi 组件，可由 node:test 直接验证。
 */
import type {
  TunnelClient,
  TunnelClientAction,
  TunnelClientActionPayload,
  TunnelCreatePayload,
  TunnelCreateRow,
  TunnelItem,
  TunnelOperation,
  TunnelOperationProgress,
  TunnelPortHint,
  TunnelProvider,
  TunnelTarget,
  TunnelTargetSavePayload,
  TunnelTlsMode,
  TunnelVerifyPayload,
} from '../../api/tunnels';

export type TunnelTone = 'green' | 'amber' | 'grey' | 'blue' | 'red';

export interface TunnelStateMeta {
  label: string;
  tone: TunnelTone;
  known: boolean;
}

export const MAX_PORT = 65535;
export const TUNNEL_PROTOCOLS: readonly string[] = ['tcp', 'udp'];
export const TLS_MODES: readonly TunnelTlsMode[] = ['system', 'customCa', 'encryptionOnly'];

/* ---------- 状态与文案 ---------- */

const TUNNEL_STATES: Record<string, { label: string; tone: TunnelTone }> = {
  pending: { label: '等待核对', tone: 'blue' },
  online: { label: '在线', tone: 'green' },
  disabled: { label: '已停用', tone: 'grey' },
  offline: { label: '离线', tone: 'amber' },
  error: { label: '异常', tone: 'red' },
  unknown: { label: '未知', tone: 'grey' },
};

/** 隧道实际状态：未识别的后端字符串原样显示，语义色用中性灰 */
export function tunnelStateMeta(state: string | undefined): TunnelStateMeta {
  const raw = (state ?? '').trim();
  const hit = TUNNEL_STATES[raw];
  if (hit !== undefined) {
    return { ...hit, known: true };
  }
  return { label: raw === '' ? '状态未返回' : raw, tone: 'grey', known: false };
}

const TARGET_STATES: Record<string, { label: string; tone: TunnelTone }> = {
  pending: { label: '待验证', tone: 'blue' },
  online: { label: '验证通过', tone: 'green' },
  disabled: { label: '已停用', tone: 'grey' },
  offline: { label: '未连通', tone: 'amber' },
  error: { label: '验证失败', tone: 'red' },
  unknown: { label: '未核对', tone: 'grey' },
};

/** Frps 配置的最近验证状态；未识别的值原样展示 */
export function targetStateMeta(state: string | undefined): TunnelStateMeta {
  const raw = (state ?? '').trim();
  const hit = TARGET_STATES[raw];
  if (hit !== undefined) {
    return { ...hit, known: true };
  }
  return { label: raw === '' ? '未核对' : raw, tone: 'grey', known: false };
}

const OPERATION_PHASES: Record<string, { label: string; tone: TunnelTone }> = {
  pending: { label: '已受理，等待执行', tone: 'blue' },
  running: { label: '执行中', tone: 'blue' },
  succeeded: { label: '已完成', tone: 'green' },
  failed: { label: '执行失败', tone: 'red' },
  partial: { label: '部分成功', tone: 'amber' },
  needsReview: { label: '结果待核对', tone: 'amber' },
  cancelled: { label: '已取消', tone: 'grey' },
};

export function operationPhaseMeta(phase: string | undefined): TunnelStateMeta {
  const raw = (phase ?? '').trim();
  const hit = OPERATION_PHASES[raw];
  if (hit !== undefined) {
    return { ...hit, known: true };
  }
  return { label: raw === '' ? '状态未返回' : raw, tone: 'grey', known: false };
}

/** pending/running 才需要继续按原编号轮询；其余（含未知值）停下交由用户核对 */
export function isActiveOperationPhase(phase: string | undefined): boolean {
  const raw = (phase ?? '').trim();
  return raw === 'pending' || raw === 'running';
}

export function isTerminalOperationPhase(phase: string | undefined): boolean {
  const raw = (phase ?? '').trim();
  return (
    raw === 'succeeded' ||
    raw === 'failed' ||
    raw === 'partial' ||
    raw === 'cancelled' ||
    raw === 'needsReview'
  );
}

/** 只有已核实 online 且后端给了非空 endpoint 才展示公网地址，其他状态不拼地址 */
export function tunnelEndpoint(tunnel: TunnelItem): string {
  if (tunnel.state !== 'online') {
    return '';
  }
  const endpoint = (tunnel.endpoint ?? '').trim();
  return endpoint;
}

/** 没有可展示公网地址时的原因说明；不拼接或猜测地址 */
export function tunnelEndpointHint(tunnel: TunnelItem): string {
  if (tunnelEndpoint(tunnel) !== '') {
    return '';
  }
  if (!tunnel.enabled) {
    return '隧道已关闭；启用并核实上线后显示。';
  }
  if (tunnel.state.trim() === 'online') {
    return '节点已在线，但未返回公网地址，请刷新核对。';
  }
  return '核实在线（online）后显示公网地址。';
}

/** 期望开关与实际状态不一致时给出提示标签，避免把期望值当成实际值 */
export function tunnelExpectationNote(tunnel: TunnelItem): string {
  const state = tunnel.state.trim();
  if (tunnel.enabled && state !== 'online') {
    return '期望开启';
  }
  if (!tunnel.enabled && state === 'online') {
    return '期望关闭';
  }
  return '';
}

export function joinHostPort(host: string, port: number): string {
  const trimmed = host.trim();
  if (trimmed === '') {
    return `:${port}`;
  }
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]:${port}`;
  }
  return `${trimmed}:${port}`;
}

export function tunnelLocalText(tunnel: TunnelItem): string {
  return joinHostPort(tunnel.localAddress, tunnel.localPort);
}

export function protocolLabel(protocol: string): string {
  const raw = protocol.trim().toLowerCase();
  if (raw === 'tcp') {
    return 'TCP';
  }
  if (raw === 'udp') {
    return 'UDP';
  }
  return raw === '' ? '协议未给出' : protocol.trim().toUpperCase();
}

export function tlsModeLabel(mode: string | undefined): string {
  switch ((mode ?? '').trim()) {
    case 'system':
      return 'TLS · 系统信任';
    case 'customCa':
      return 'TLS · 自定义 CA';
    case 'encryptionOnly':
      return 'TLS · 仅加密';
    default: {
      const raw = (mode ?? '').trim();
      return raw === '' ? 'TLS 模式未给出' : raw;
    }
  }
}

export function tlsModeWarning(mode: string | undefined): string {
  return (mode ?? '').trim() === 'encryptionOnly' ? '仅加密、未验证服务端身份' : '';
}

export function providerLabel(providerId: string): string {
  const raw = providerId.trim();
  if (raw === '' || raw === 'frp') {
    return 'FRP 内网穿透';
  }
  return raw;
}

export function clientActionLabel(action: TunnelClientAction): string {
  switch (action) {
    case 'install':
      return '安装 Frpc 客户端';
    case 'checkUpdate':
      return '检查客户端更新';
    case 'update':
      return '更新 Frpc 客户端';
    case 'uninstall':
      return '卸载 Frpc 客户端';
  }
}

export function operationTitle(operation: TunnelOperation): string {
  const meta = operationPhaseMeta(operation.phase);
  return meta.label;
}

/** 回执说明行：阶段 + 错误；没有错误就只给阶段 */
export function operationSummary(operation: TunnelOperation): string {
  const meta = operationPhaseMeta(operation.phase);
  const error = (operation.error ?? '').trim();
  return error === '' ? meta.label : `${meta.label}：${error}`;
}

export function operationItemText(item: TunnelOperation['items'][number], index: number): string {
  const meta = operationPhaseMeta(item.phase);
  const parts = [`第 ${index + 1} 项：${meta.label}`];
  if ((item.tunnelId ?? '').trim() !== '') {
    parts.push(`隧道 ${item.tunnelId!.trim()}`);
  }
  if ((item.taskId ?? '').trim() !== '') {
    parts.push(`任务 ${item.taskId!.trim()}`);
  }
  if ((item.error ?? '').trim() !== '') {
    parts.push(`原因：${item.error!.trim()}`);
  }
  return parts.join(' · ');
}

const PROGRESS_PHASE_LABELS: Record<string, string> = {
  pending: '等待开始',
  preparing: '准备中',
  downloading: '下载中',
  verifying: '校验中',
  extracting: '解压中',
  installing: '安装中',
  running: '执行中',
};

export function parseByteCount(value: string | undefined): bigint | null {
  const raw = (value ?? '').trim();
  if (raw === '' || !/^\d+$/.test(raw)) {
    return null;
  }
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;

export function formatByteCount(bytes: bigint): string {
  if (bytes < 0n) {
    return '0 B';
  }
  let unitIndex = 0;
  let unit = 1n;
  while (unitIndex < BYTE_UNITS.length - 1 && bytes >= unit * 1024n) {
    unit *= 1024n;
    unitIndex += 1;
  }
  if (unitIndex === 0) {
    return `${bytes.toString()} B`;
  }
  const tenths = (bytes * 10n) / unit;
  return `${(tenths / 10n).toString()}.${(tenths % 10n).toString()} ${BYTE_UNITS[unitIndex]}`;
}

/** 按实际样本生成进度说明；总量未知或非法时只显示已传输字节，不伪造百分比 */
export function operationProgressText(progress: TunnelOperationProgress): string {
  const rawPhase = (progress.phase ?? '').trim();
  const phaseLabel = rawPhase === '' ? '' : PROGRESS_PHASE_LABELS[rawPhase] ?? rawPhase;
  const transferred = parseByteCount(progress.bytesTransferred);
  const total = parseByteCount(progress.totalBytes);
  const speed = parseByteCount(progress.bytesPerSecond);
  const parts: string[] = [];
  if (phaseLabel !== '') {
    parts.push(phaseLabel);
  }
  if (transferred !== null) {
    if (total !== null && total > 0n) {
      const capped = transferred >= total ? total : transferred;
      const percentTenths = Number((capped * 1000n) / total);
      parts.push(
        `已传输 ${formatByteCount(transferred)} / ${formatByteCount(total)}（${(percentTenths / 10).toFixed(1)}%）`,
      );
    } else {
      parts.push(`已传输 ${formatByteCount(transferred)}（总量未知）`);
    }
  } else if (total !== null) {
    parts.push(`总量 ${formatByteCount(total)}`);
  }
  if (speed !== null) {
    parts.push(`${formatByteCount(speed)}/s`);
  }
  return parts.join(' · ');
}

/* ---------- 客户端 ---------- */

export interface ClientMeta {
  label: string;
  tone: TunnelTone;
}

/**
 * Agent 的 installed 表示目录里有安装登记，available 只表示登记的程序是否仍可用：
 * 从未安装时真实返回 installed=false/available=false，属于正常首装状态，不是平台不支持。
 */
export function clientProgramUnavailable(client: TunnelClient | undefined): boolean {
  return client !== undefined && client.installed === true && client.available === false;
}

/** 已登记程序缺失或摘要不符时的恢复口径：安装不能当修复，先关映射再卸载重装 */
export const CLIENT_PROGRAM_UNAVAILABLE_GUIDE =
  '节点已登记 Frpc，但程序缺失或摘要不符；安装不能当作修复，请先关闭该节点上的映射，再卸载并重新安装 Frpc。';

export function clientTag(client: TunnelClient | undefined): ClientMeta {
  if (client === undefined) {
    return { label: '客户端状态未返回', tone: 'grey' };
  }
  const version = (client.version ?? '').trim();
  if (client.installed) {
    if (client.available === false) {
      return { label: '已登记，程序不可用', tone: 'amber' };
    }
    return {
      label: version === '' ? '已安装（版本未给出）' : `已安装 ${version}`,
      tone: 'green',
    };
  }
  if (client.cleanupPending) {
    return { label: '卸载待清理', tone: 'amber' };
  }
  return { label: '未安装', tone: 'grey' };
}

export function clientCandidateText(client: TunnelClient | undefined): string {
  const last = client?.lastCheck;
  if (last === undefined || last === null) {
    return '尚未检查更新。';
  }
  const checkedAt = (last.checkedAt ?? '').trim() === '' ? '时间未给出' : last.checkedAt.trim();
  const releaseLabel = `${(last.release?.tag ?? '').trim() || (last.release?.version ?? '').trim() || '版本未给出'}`;
  if (last.updateAvailable) {
    const current = (last.currentVersion ?? '').trim() || (client?.version ?? '').trim() || '版本未给出';
    return `发现新版本 ${releaseLabel}（当前 ${current}），检查时间 ${checkedAt}。`;
  }
  return `已是最新，检查时间 ${checkedAt}。`;
}

export function clientLastCheckId(client: TunnelClient | undefined): string {
  return (client?.lastCheck?.candidateId ?? '').trim();
}

export function clientActionBlocker(
  client: TunnelClient | undefined,
  action: TunnelClientAction,
): string {
  if (client === undefined) {
    return '客户端状态未返回，请刷新后重试。';
  }
  const cleanup = '上一次卸载或更新仍有待清理项，请稍后刷新并重新核对客户端状态。';
  if (client.cleanupPending) {
    return cleanup;
  }
  const broken = client.installed && client.available === false;
  switch (action) {
    case 'install':
      if (client.installed) {
        return broken ? CLIENT_PROGRAM_UNAVAILABLE_GUIDE : 'Frpc 已安装，无需重复安装。';
      }
      // installed=false 时 available=false 是 Agent 的正常首装回执，不构成安装门槛
      return '';
    case 'checkUpdate':
      if (!client.installed) {
        return '请先安装 Frpc 客户端。';
      }
      if (broken) {
        return CLIENT_PROGRAM_UNAVAILABLE_GUIDE;
      }
      return '';
    case 'update': {
      if (!client.installed) {
        return '请先安装 Frpc 客户端。';
      }
      if (broken) {
        return CLIENT_PROGRAM_UNAVAILABLE_GUIDE;
      }
      if ((client.version ?? '').trim() === '') {
        return '客户端状态缺少已安装版本号，请刷新核对后再更新。';
      }
      const last = client.lastCheck;
      if (last === undefined || last === null) {
        return '请先检查更新，确认候选版本后再更新。';
      }
      if (!last.updateAvailable) {
        return '当前已是最新版本，无需更新。';
      }
      if ((last.candidateId ?? '').trim() === '') {
        return '检查结果缺少候选编号，请重新检查更新。';
      }
      return '';
    }
    case 'uninstall':
      if (!client.installed) {
        return 'Frpc 尚未安装。';
      }
      if ((client.version ?? '').trim() === '') {
        return '客户端状态缺少已安装版本号，无法提交卸载，请刷新核对。';
      }
      return '';
  }
}

export function buildClientActionPayload(
  providerId: string,
  client: TunnelClient | undefined,
  action: TunnelClientAction,
  requestId: string,
): TunnelClientActionPayload {
  const payload: TunnelClientActionPayload = { requestId, providerId, action };
  if (client === undefined) {
    return payload;
  }
  if (action === 'uninstall') {
    payload.expectedVersion = client.version;
  } else if (action === 'update') {
    payload.expectedVersion = client.version;
    payload.candidateId = (client.lastCheck?.candidateId ?? '').trim();
  }
  return payload;
}

/** 该节点该驱动下的全部隧道，用于更新、卸载确认与阻断说明 */
export function tunnelsOnNode(tunnels: TunnelItem[], nodeId: string, providerId: string): TunnelItem[] {
  return tunnels.filter((tunnel) => tunnel.nodeId === nodeId && tunnel.providerId === providerId);
}

/** 明显仍在工作的隧道：期望开启，或最近核实在线/等待核对 */
export function clientActiveTunnels(tunnels: TunnelItem[]): TunnelItem[] {
  return tunnels.filter(
    (tunnel) => tunnel.enabled || tunnel.state === 'online' || tunnel.state === 'pending',
  );
}

/* ---------- 服务端配置表单 ---------- */

export interface TargetFormDraft {
  name: string;
  serverAddress: string;
  serverPort: string;
  tlsMode: TunnelTlsMode;
  serverName: string;
  caPem: string;
  token: string;
  /** 编辑时显式选择不使用令牌：保存会清除原令牌；新增时忽略 */
  clearToken: boolean;
}

export type TargetField = keyof TargetFormDraft;
export type TargetFormErrors = Partial<Record<TargetField, string>>;

/** 与后端 TargetInput 校验对齐：名称 240 字节、令牌 4096 字节、CA PEM 64 KiB（均按 UTF-8 字节） */
export const TARGET_NAME_MAX_BYTES = 240;
export const TARGET_TOKEN_MAX_BYTES = 4096;
export const TARGET_CA_MAX_BYTES = 64 * 1024;
const TARGET_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function emptyTargetDraft(): TargetFormDraft {
  return {
    name: '',
    serverAddress: '',
    serverPort: '7000',
    tlsMode: 'system',
    serverName: '',
    caPem: '',
    token: '',
    clearToken: false,
  };
}

function isIPv4(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4) {
    return false;
  }
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) {
      return false;
    }
    if (part.length > 1 && part.startsWith('0')) {
      return false;
    }
    return Number(part) <= 255;
  });
}

function isIPv6(value: string): boolean {
  if (!value.includes(':')) {
    return false;
  }
  const double = value.indexOf('::');
  if (double !== -1 && value.indexOf('::', double + 2) !== -1) {
    return false;
  }
  const parts = value.split(':');
  if (parts.length > 8) {
    return false;
  }
  const groups = parts.filter((part) => part !== '');
  if (!groups.every((part) => /^[0-9a-fA-F]{1,4}$/.test(part))) {
    return false;
  }
  if (double === -1) {
    return parts.length === 8 && groups.length === 8;
  }
  return groups.length <= 7;
}

/** 与节点校验同口径的宽松主机判断：IPv4/IPv6 或域名标签（允许下划线与末尾点） */
export function isValidHost(raw: string): boolean {
  const value = raw.trim();
  if (value === '' || value !== raw) {
    return false;
  }
  if (value.includes('://') || /[\s/?#@[\]]/.test(value)) {
    return false;
  }
  if (isIPv4(value) || isIPv6(value)) {
    return true;
  }
  const withoutDot = value.endsWith('.') ? value.slice(0, -1) : value;
  if (withoutDot === '' || withoutDot.length > 253) {
    return false;
  }
  // 纯数字点分但不符合 IPv4：不是合法主机名，避免把 256.1.1.1 当域名放行
  if (withoutDot.split('.').every((label) => /^\d+$/.test(label))) {
    return false;
  }
  return withoutDot.split('.').every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      !label.startsWith('-') &&
      !label.endsWith('-') &&
      /^[A-Za-z0-9_-]+$/.test(label),
  );
}

/** 严格十进制端口：1–65535，不接受前导零、小数、空白或符号 */
export function parsePortText(raw: string): number | null {
  const value = raw.trim();
  if (!/^[1-9]\d{0,4}$/.test(value)) {
    return null;
  }
  const port = Number(value);
  return port >= 1 && port <= MAX_PORT ? port : null;
}

export interface TargetDraftOptions {
  /** 编辑已有配置：令牌、CA 与证书名称不回显，空令牌需显式选择不使用 */
  editing?: boolean;
}

export function validateTargetDraft(
  draft: TargetFormDraft,
  options: TargetDraftOptions = {},
): TargetFormErrors {
  const errors: TargetFormErrors = {};
  const name = draft.name.trim();
  if (name === '') {
    errors.name = '请填写服务端名称。';
  } else if (TARGET_CONTROL_CHARS.test(draft.name)) {
    errors.name = '服务端名称不能包含控制字符。';
  } else if (utf8ByteLength(name) > TARGET_NAME_MAX_BYTES) {
    errors.name = '服务端名称过长：最多 240 字节（UTF-8，中文约 80 个汉字）。';
  }
  if (draft.serverAddress.trim() === '') {
    errors.serverAddress = '请填写服务端地址（主机名或 IP）。';
  } else if (!isValidHost(draft.serverAddress.trim())) {
    errors.serverAddress = '服务端地址格式不正确：请填写主机名或 IP，不要包含协议、端口或路径。';
  }
  if (parsePortText(draft.serverPort) === null) {
    errors.serverPort = '控制端口需为 1–65535 的整数。';
  }
  if (!TLS_MODES.includes(draft.tlsMode)) {
    errors.tlsMode = '请选择 TLS 模式。';
  }
  const serverName = draft.serverName.trim();
  if (serverName !== '' && !isValidHost(serverName)) {
    errors.serverName = '证书名称需为合法主机名或 IP，留空表示使用服务端地址。';
  }
  if (draft.tlsMode === 'customCa') {
    const pem = draft.caPem.trim();
    if (pem === '') {
      errors.caPem = '自定义 CA 模式需要填写受信 CA 公共证书。';
    } else if (utf8ByteLength(pem) > TARGET_CA_MAX_BYTES) {
      errors.caPem = 'CA 证书内容过长（上限 64 KiB）。';
    } else if (pem.includes('PRIVATE KEY')) {
      errors.caPem = '这里只能填写公共证书，不能包含私钥。';
    } else if (!pem.startsWith('-----BEGIN CERTIFICATE-----') || !pem.endsWith('-----END CERTIFICATE-----')) {
      errors.caPem = '请填写 PEM 格式的证书（以 -----BEGIN CERTIFICATE----- 开头并以 END 行结尾）。';
    }
  } else if (draft.caPem.trim() !== '') {
    errors.caPem = '只有自定义 CA 模式需要填写 CA 证书。';
  }
  const editing = options.editing === true;
  if (editing && draft.clearToken && draft.token !== '') {
    errors.token = '已选择不使用令牌，请清空令牌输入或取消勾选。';
  } else if (draft.token !== '') {
    if (utf8ByteLength(draft.token) > TARGET_TOKEN_MAX_BYTES) {
      errors.token = '令牌过长：最多 4096 字节（UTF-8）。';
    } else if (TARGET_CONTROL_CHARS.test(draft.token)) {
      errors.token = '令牌不能包含控制字符。';
    } else if (draft.token !== draft.token.trim()) {
      errors.token = '令牌首尾不能包含空白字符。';
    }
  } else if (editing && !draft.clearToken) {
    errors.token = '已保存的令牌不会回显。请重新填写令牌，或勾选“不使用令牌”以清除原令牌。';
  }
  return errors;
}

export function buildSaveTargetPayload(
  providerId: string,
  draft: TargetFormDraft,
  requestId: string,
  existing?: { targetId?: string; expectedRevision?: string },
): TunnelTargetSavePayload {
  const payload: TunnelTargetSavePayload = {
    requestId,
    providerId,
    name: draft.name.trim(),
    serverAddress: draft.serverAddress.trim(),
    serverPort: parsePortText(draft.serverPort) ?? 0,
    tlsMode: draft.tlsMode,
  };
  const targetId = (existing?.targetId ?? '').trim();
  if (targetId !== '') {
    payload.targetId = targetId;
  }
  const expectedRevision = (existing?.expectedRevision ?? '').trim();
  if (expectedRevision !== '') {
    payload.expectedRevision = expectedRevision;
  }
  const serverName = draft.serverName.trim();
  if (serverName !== '') {
    payload.serverName = serverName;
  }
  if (draft.tlsMode === 'customCa') {
    payload.caPem = draft.caPem.trim();
  }
  // 编辑时勾选「不使用令牌」：全量保存不携带 token，由节点清除原令牌
  if (draft.token !== '' && !(existing !== undefined && draft.clearToken)) {
    payload.token = draft.token;
  }
  return payload;
}

export function targetDraftFingerprint(
  providerId: string,
  draft: TargetFormDraft,
  existing?: { targetId?: string; expectedRevision?: string; nodeId?: string },
): string {
  return JSON.stringify([
    providerId,
    existing?.nodeId ?? '',
    existing?.targetId ?? '',
    existing?.expectedRevision ?? '',
    draft.name.trim(),
    draft.serverAddress.trim(),
    draft.serverPort.trim(),
    draft.tlsMode,
    draft.serverName.trim(),
    draft.tlsMode === 'customCa' ? draft.caPem.trim() : '',
    existing !== undefined && draft.clearToken ? '' : draft.token,
  ]);
}

export function buildVerifyTargetPayload(
  providerId: string,
  targetRevision: string,
  requestId: string,
): TunnelVerifyPayload {
  return { requestId, providerId, targetRevision };
}

export function targetReadyForVerify(target: TunnelTarget | undefined): boolean {
  return target !== undefined && (target.revision ?? '').trim() !== '';
}

/* ---------- 编辑已有服务端配置 ---------- */

export interface TargetEditBinding {
  nodeId: string;
  targetId: string;
  expectedRevision: string;
  /** 打开编辑时的展示名称快照，仅用于表单标题，不随刷新改写 */
  name: string;
}

/** 编辑绑定的原节点、配置编号与修订；缺少任一项时不进入编辑，避免误建或覆写其他配置 */
export function targetEditBinding(
  nodeId: string,
  target: TunnelTarget | undefined,
): TargetEditBinding | null {
  if (target === undefined) {
    return null;
  }
  const boundNode = nodeId.trim();
  const targetId = (target.targetId ?? '').trim();
  const expectedRevision = (target.revision ?? '').trim();
  if (boundNode === '' || targetId === '' || expectedRevision === '') {
    return null;
  }
  return {
    nodeId: boundNode,
    targetId,
    expectedRevision,
    name: (target.name ?? '').trim() || targetId,
  };
}

/** 仅使用面板核实且格式完整的公开主机；脱敏地址（含 *）与缺省值一律留空 */
export function targetVerifiedAddress(target: TunnelTarget): string {
  const raw = typeof target.verifiedServerAddress === 'string' ? target.verifiedServerAddress.trim() : '';
  return raw !== '' && isValidHost(raw) ? raw : '';
}

/** 编辑预填：名称、端口与 TLS 模式沿用；地址只取核实值；凭据和证书名称一律清空重填 */
export function targetEditDraft(target: TunnelTarget): TargetFormDraft {
  const tlsMode = TLS_MODES.find((mode) => mode === target.tlsMode) ?? 'system';
  const serverPort =
    Number.isInteger(target.serverPort) && target.serverPort >= 1 && target.serverPort <= MAX_PORT
      ? String(target.serverPort)
      : '';
  return {
    ...emptyTargetDraft(),
    name: target.name ?? '',
    serverAddress: targetVerifiedAddress(target),
    serverPort,
    tlsMode,
  };
}

export type TargetSaveFailureKind = 'conflict' | 'rejected' | 'uncertain';

/** 4xx 是明确拒绝；409 单列为冲突；网络、超时与 5xx 结果未确认，需沿用原请求编号 */
export function targetSaveFailure(status: number | undefined): TargetSaveFailureKind {
  if (status === 409) {
    return 'conflict';
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return 'rejected';
  }
  return 'uncertain';
}

export function targetSaveFailureText(
  kind: TargetSaveFailureKind,
  reason: string,
  editing: boolean,
): string {
  if (kind === 'conflict') {
    return editing
      ? `服务端配置未保存（冲突）：${reason}。可能是配置修订已变化，或该配置仍被隧道引用（含已关闭的隧道）。请先撤销相关隧道绑定，或另建一条 Frps 配置；修订变化时请取消本次编辑并重新打开最新配置。当前表单仍保留原配置编号与修订。`
      : `服务端配置未保存（冲突）：${reason}。请核对配置后重试。`;
  }
  if (kind === 'rejected') {
    return `服务端配置未保存：${reason}。本次内容未被接受，修正后可重新提交。`;
  }
  return editing
    ? `服务端配置保存结果未确认：${reason}。已重新读取配置列表，请核对本次修改是否已保存；相同内容再次提交会沿用原请求编号。`
    : `服务端配置保存结果未确认：${reason}。已重新读取配置列表，请核对是否已新增该配置；相同内容再次提交会沿用原请求编号。`;
}

/* ---------- 绑定实例的创建表单 ---------- */

export interface PortRowDraft {
  key: string;
  protocol: string;
  localPort: string;
  publicPort: string;
  /** 用户手改过公网端口后保持独立，不再跟随本机端口 */
  publicTouched: boolean;
  /** 用户手改过本机端口；管理员模式下协议切换不再自动替换它 */
  localTouched: boolean;
}

export interface RowOptions {
  provider?: TunnelProvider;
  ports: TunnelPortHint[];
  canUseCustomPort: boolean;
}

export function allowedProtocols(provider: TunnelProvider | undefined): string[] {
  const declared = (provider?.protocols ?? [])
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item === 'tcp' || item === 'udp');
  const unique = Array.from(new Set(declared));
  return unique.length > 0 ? unique : ['tcp', 'udp'];
}

/** 只返回后端标记 verified=true 的端口建议，按端口号升序去重 */
export function verifiedPortsFor(ports: TunnelPortHint[], protocol: string): TunnelPortHint[] {
  const seen = new Set<number>();
  return ports
    .filter(
      (port) =>
        port.protocol.trim().toLowerCase() === protocol && port.verified === true && Number.isInteger(port.localPort),
    )
    .slice()
    .sort((left, right) => left.localPort - right.localPort)
    .filter((port) => {
      if (seen.has(port.localPort)) {
        return false;
      }
      seen.add(port.localPort);
      return true;
    });
}

/** 管理员可用的全部建议端口（含未核实）；普通用户只拿核实端口 */
export function suggestedPortsFor(
  ports: TunnelPortHint[],
  protocol: string,
  canUseCustomPort: boolean,
): TunnelPortHint[] {
  const verified = verifiedPortsFor(ports, protocol);
  if (verified.length > 0 || !canUseCustomPort) {
    return verified;
  }
  const seen = new Set<number>();
  return ports
    .filter(
      (port) =>
        port.protocol.trim().toLowerCase() === protocol && Number.isInteger(port.localPort) && port.localPort >= 1 && port.localPort <= MAX_PORT,
    )
    .slice()
    .sort((left, right) => left.localPort - right.localPort)
    .filter((port) => {
      if (seen.has(port.localPort)) {
        return false;
      }
      seen.add(port.localPort);
      return true;
    });
}

export function protocolChoices(provider: TunnelProvider | undefined, opts: RowOptions): string[] {
  const allowed = allowedProtocols(provider ?? opts.provider);
  if (opts.canUseCustomPort) {
    return allowed;
  }
  const withVerified = allowed.filter((protocol) => verifiedPortsFor(opts.ports, protocol).length > 0);
  return withVerified;
}

function suggestionFor(opts: RowOptions, protocol: string, used?: Set<number>): number | null {
  const candidates = suggestedPortsFor(opts.ports, protocol, opts.canUseCustomPort);
  if (candidates.length === 0) {
    return null;
  }
  if (used !== undefined && used.size > 0) {
    const free = candidates.find((port) => !used.has(port.localPort));
    return free === undefined ? null : free.localPort;
  }
  return candidates[0].localPort;
}

function defaultProtocol(opts: RowOptions): string {
  const choices = protocolChoices(opts.provider, opts);
  const withSuggestion = choices.find((protocol) => suggestionFor(opts, protocol) !== null);
  return withSuggestion ?? choices[0] ?? 'tcp';
}

/** 首次打开创建表单：一行，协议与端口取后端建议，公网端口默认跟随 */
export function initialRows(opts: RowOptions, keySeed = 'row'): PortRowDraft[] {
  const protocol = defaultProtocol(opts);
  const suggested = suggestionFor(opts, protocol);
  const localPort = suggested === null ? '' : String(suggested);
  return [
    {
      key: `${keySeed}-1`,
      protocol,
      localPort,
      publicPort: localPort,
      publicTouched: false,
      localTouched: false,
    },
  ];
}

export function addPortRow(rows: PortRowDraft[], opts: RowOptions, key: string): PortRowDraft[] {
  const choices = protocolChoices(opts.provider, opts);
  const lastProtocol = rows.length > 0 ? rows[rows.length - 1].protocol : undefined;
  const preferred = lastProtocol !== undefined && choices.includes(lastProtocol) ? lastProtocol : defaultProtocol(opts);
  let protocol = preferred;
  let localPort = '';
  for (const candidate of [preferred, ...choices.filter((item) => item !== preferred)]) {
    const used = new Set(
      rows
        .filter((row) => row.protocol === candidate)
        .map((row) => parsePortText(row.localPort))
        .filter((port): port is number => port !== null),
    );
    const suggested = suggestionFor(opts, candidate, used);
    if (suggested !== null) {
      protocol = candidate;
      localPort = String(suggested);
      break;
    }
  }
  if (localPort === '') {
    const fallback = suggestionFor(opts, preferred);
    localPort = fallback === null ? '' : String(fallback);
  }
  return [
    ...rows,
    {
      key,
      protocol,
      localPort,
      publicPort: localPort,
      publicTouched: false,
      localTouched: false,
    },
  ];
}

export function changeRowProtocol(
  rows: PortRowDraft[],
  key: string,
  protocol: string,
  opts: RowOptions,
): PortRowDraft[] {
  return rows.map((row) => {
    if (row.key !== key) {
      return row;
    }
    let localPort = row.localPort;
    const verified = verifiedPortsFor(opts.ports, protocol).map((port) => String(port.localPort));
    if (!opts.canUseCustomPort) {
      if (!verified.includes(localPort)) {
        const suggested = suggestionFor(opts, protocol);
        localPort = suggested === null ? '' : String(suggested);
      }
    } else if (!row.localTouched) {
      const suggested = suggestionFor(opts, protocol);
      localPort = suggested === null ? '' : String(suggested);
    }
    return {
      ...row,
      protocol,
      localPort,
      publicPort: row.publicTouched ? row.publicPort : localPort,
    };
  });
}

export function setRowLocalPort(rows: PortRowDraft[], key: string, value: string): PortRowDraft[] {
  return rows.map((row) =>
    row.key === key
      ? {
          ...row,
          localPort: value,
          localTouched: true,
          publicPort: row.publicTouched ? row.publicPort : value,
        }
      : row,
  );
}

export function setRowPublicPort(rows: PortRowDraft[], key: string, value: string): PortRowDraft[] {
  return rows.map((row) =>
    row.key === key ? { ...row, publicPort: value, publicTouched: true } : row,
  );
}

/** 手动设置公网端口后恢复跟随本机端口 */
export function restorePublicFollow(rows: PortRowDraft[], key: string): PortRowDraft[] {
  return rows.map((row) =>
    row.key === key ? { ...row, publicPort: row.localPort, publicTouched: false } : row,
  );
}

export function removePortRow(rows: PortRowDraft[], key: string): PortRowDraft[] {
  if (rows.length <= 1) {
    return rows;
  }
  return rows.filter((row) => row.key !== key);
}

export interface RowError {
  protocol?: string;
  localPort?: string;
  publicPort?: string;
}

export interface RowFieldIds {
  protocol: string;
  publicPort: string;
  localPort: string;
  publicError: string;
  localError: string;
}

/**
 * 每行端口控件的 DOM id：由组件实例前缀（useId）与永不复用的行 key 组成，
 * 保证同一页面多个实例、增删与切换协议后 label 与控件仍一一对应。
 */
export function rowFieldIds(idPrefix: string, rowKey: string): RowFieldIds {
  const base = `${idPrefix}-${rowKey}`;
  return {
    protocol: `${base}-protocol`,
    publicPort: `${base}-public`,
    localPort: `${base}-local`,
    publicError: `${base}-public-error`,
    localError: `${base}-local-error`,
  };
}

export interface RowsValidation {
  rowErrors: Record<string, RowError>;
  /** 按行汇总的阻断说明，供提交区与无障碍错误摘要显示 */
  summary: string[];
  valid: boolean;
}

export function validateRows(rows: PortRowDraft[], opts: RowOptions): RowsValidation {
  const rowErrors: Record<string, RowError> = {};
  const summary: string[] = [];
  const choices = protocolChoices(opts.provider, opts);
  const seenPublic = new Map<string, number>();
  rows.forEach((row, index) => {
    const errors: RowError = {};
    const label = `第 ${index + 1} 行`;
    if (!choices.includes(row.protocol)) {
      errors.protocol = opts.canUseCustomPort
        ? '当前穿透服务不支持该协议。'
        : '该协议下没有节点已核实的本机端口。';
    }
    const local = parsePortText(row.localPort);
    if (row.localPort.trim() === '') {
      errors.localPort = opts.canUseCustomPort ? '请填写本机端口。' : '请选择已核实的本机端口。';
    } else if (local === null) {
      errors.localPort = '本机端口需为 1–65535 的整数。';
    } else if (!opts.canUseCustomPort) {
      const verified = verifiedPortsFor(opts.ports, row.protocol).map((port) => port.localPort);
      if (!verified.includes(local)) {
        errors.localPort = '该协议下只能选择节点已核实的本机端口。';
      }
    }
    const publicPort = parsePortText(row.publicPort);
    if (row.publicPort.trim() === '') {
      errors.publicPort = '请填写公网端口。';
    } else if (publicPort === null) {
      errors.publicPort = '公网端口需为 1–65535 的整数。';
    } else {
      const conflictKey = `${row.protocol}:${publicPort}`;
      const earlier = seenPublic.get(conflictKey);
      if (earlier !== undefined) {
        errors.publicPort = `与第 ${earlier + 1} 行在同一协议下公网端口重复。`;
      } else {
        seenPublic.set(conflictKey, index);
      }
    }
    if (Object.keys(errors).length > 0) {
      rowErrors[row.key] = errors;
      const parts = [errors.protocol, errors.localPort, errors.publicPort].filter(
        (part): part is string => part !== undefined,
      );
      summary.push(`${label}：${parts.join(' ')}`);
    }
  });
  return { rowErrors, summary, valid: summary.length === 0 };
}

/** 校验通过时转为提交行；端口非法时返回 null，不提交猜测值 */
export function rowsToCreateRows(rows: PortRowDraft[]): TunnelCreateRow[] | null {
  const result: TunnelCreateRow[] = [];
  for (const row of rows) {
    const localPort = parsePortText(row.localPort);
    const publicPort = parsePortText(row.publicPort);
    if (localPort === null || publicPort === null) {
      return null;
    }
    result.push({ protocol: row.protocol, localPort, publicPort });
  }
  return result;
}

export function buildCreatePayload(
  providerId: string,
  targetId: string,
  targetRevision: string,
  rows: TunnelCreateRow[],
  requestId: string,
): TunnelCreatePayload {
  return {
    requestId,
    providerId,
    targetId,
    targetRevision,
    rows: rows.map((row) => ({ ...row })),
  };
}

export function createFingerprint(
  providerId: string,
  targetId: string,
  targetRevision: string,
  rows: TunnelCreateRow[],
): string {
  return JSON.stringify([providerId, targetId, targetRevision, rows]);
}

/* ---------- 原操作跟踪（sessionStorage，仅编号与定位信息，不含凭据） ---------- */

export const TRACKED_OPS_KEY = 'gsm.tunnel.operations.v1';
export const MAX_TRACKED_OPS = 16;

export type TrackedOpOrigin = 'global' | 'instance';
export type TrackedOpKind = 'client' | 'target' | 'create' | 'toggle';

export interface TrackedOpRow {
  protocol: string;
  localPort: number;
  publicPort: number;
}

export interface TrackedOp {
  operationId: string;
  origin: TrackedOpOrigin;
  kind: TrackedOpKind;
  label: string;
  requestId: string;
  startedAt: number;
  nodeId?: string;
  instanceId?: string;
  targetId?: string;
  tunnelId?: string;
  rows?: TrackedOpRow[];
}

export interface TrackedOpStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function sanitizeTrackedOp(value: unknown): TrackedOp | null {
  if (!isRecord(value)) {
    return null;
  }
  const operationId = optionalString(value.operationId);
  const origin = value.origin === 'global' || value.origin === 'instance' ? value.origin : undefined;
  const kind =
    value.kind === 'client' || value.kind === 'target' || value.kind === 'create' || value.kind === 'toggle'
      ? value.kind
      : undefined;
  const requestId = optionalString(value.requestId);
  const startedAt = typeof value.startedAt === 'number' && Number.isFinite(value.startedAt) ? value.startedAt : undefined;
  if (
    operationId === undefined ||
    origin === undefined ||
    kind === undefined ||
    requestId === undefined ||
    startedAt === undefined
  ) {
    return null;
  }
  const record: TrackedOp = {
    operationId,
    origin,
    kind,
    requestId,
    label: typeof value.label === 'string' ? value.label : '',
    startedAt,
  };
  const nodeId = optionalString(value.nodeId);
  if (nodeId !== undefined) record.nodeId = nodeId;
  const instanceId = optionalString(value.instanceId);
  if (instanceId !== undefined) record.instanceId = instanceId;
  const targetId = optionalString(value.targetId);
  if (targetId !== undefined) record.targetId = targetId;
  const tunnelId = optionalString(value.tunnelId);
  if (tunnelId !== undefined) record.tunnelId = tunnelId;
  if (Array.isArray(value.rows)) {
    const rows: TrackedOpRow[] = [];
    for (const row of value.rows) {
      if (
        isRecord(row) &&
        typeof row.protocol === 'string' &&
        typeof row.localPort === 'number' &&
        Number.isInteger(row.localPort) &&
        typeof row.publicPort === 'number' &&
        Number.isInteger(row.publicPort)
      ) {
        rows.push({ protocol: row.protocol, localPort: row.localPort, publicPort: row.publicPort });
      }
    }
    if (rows.length > 0) {
      record.rows = rows;
    }
  }
  return record;
}

export function parseTrackedOps(raw: string | null): TrackedOp[] {
  if (raw === null || raw.trim() === '') {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const result: TrackedOp[] = [];
  for (const item of parsed) {
    const op = sanitizeTrackedOp(item);
    if (op !== null && !result.some((existing) => existing.operationId === op.operationId)) {
      result.push(op);
    }
  }
  return result.slice(-MAX_TRACKED_OPS);
}

export function readTrackedOps(store: TrackedOpStore | undefined): TrackedOp[] {
  if (store === undefined) {
    return [];
  }
  try {
    return parseTrackedOps(store.getItem(TRACKED_OPS_KEY));
  } catch {
    return [];
  }
}

export function writeTrackedOps(store: TrackedOpStore | undefined, ops: TrackedOp[]): void {
  if (store === undefined) {
    return;
  }
  try {
    store.setItem(TRACKED_OPS_KEY, JSON.stringify(ops.slice(-MAX_TRACKED_OPS)));
  } catch {
    // 隐私模式或存储已满：仅在当前页面内保留回执，不阻断操作
  }
}

export function upsertTrackedOp(store: TrackedOpStore | undefined, op: TrackedOp): TrackedOp[] {
  const existing = readTrackedOps(store).filter((item) => item.operationId !== op.operationId);
  const next = [...existing, op].slice(-MAX_TRACKED_OPS);
  writeTrackedOps(store, next);
  return next;
}

export function removeTrackedOp(store: TrackedOpStore | undefined, operationId: string): TrackedOp[] {
  const next = readTrackedOps(store).filter((item) => item.operationId !== operationId);
  writeTrackedOps(store, next);
  return next;
}

/** 浏览器 UUID；非安全上下文没有 randomUUID 时按同格式降级，仅作为幂等请求编号 */
export function newRequestId(): string {
  const cryptoApi = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  const random = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${random()}${random()}-${random()}-4${random().slice(1)}-a${random().slice(1)}-${random()}${random()}${random()}`;
}

/** 父组件按 scope 过滤本页要恢复/展示的原操作 */
export function trackedOpsFor(ops: TrackedOp[], origin: TrackedOpOrigin, instanceId?: string): TrackedOp[] {
  return ops.filter((op) => op.origin === origin && (origin === 'global' || op.instanceId === instanceId));
}
