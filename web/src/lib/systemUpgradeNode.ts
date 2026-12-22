/**
 * 节点 Agent 升级的纯逻辑：路径、状态词、契约解析、本地恢复记录、
 * 上传地址检查与失败文案。页面只使用这里翻译过的契约，不在组件里猜状态。
 */
import type {
  InspectionResult,
  NodeApplicationBatch,
  NodeApplicationTarget,
  NodeTarget,
  NodeTargetsResponse,
  NodeUploadTicket,
} from '../api/systemUpgrade';

export type NodeUpgradeTone = 'green' | 'red' | 'grey' | 'blue' | 'amber' | 'violet';

export const NODE_APPLICATIONS_PATH = '/api/v1/system-upgrade/node-applications';

export const AGENT_COMPONENT_ID = 'gsm-agent';
export const FILE_COMPONENTS_ID = 'file.manager+gsm-file-executor';

export function nodeFileComponentsIncluded(result: InspectionResult | undefined): boolean {
  if (result === undefined || result.manifestVersion !== 2 || result.targetOS !== 'linux' || result.targetArch !== 'x86_64' || result.panel != null) {
    return false;
  }
  const nodes = result.nodeComponents ?? [];
  const auxiliary = result.auxiliaryComponents ?? [];
  return nodes.length === 1 && nodes[0].kind === 'plugin' && nodes[0].id === 'file.manager' &&
    auxiliary.length === 1 && auxiliary[0].kind === 'fileExecutor' && auxiliary[0].id === 'gsm-file-executor';
}

export function nodeComponentLabel(componentId: string): string {
  return componentId === FILE_COMPONENTS_ID
    ? '文件组件组合（file.manager + gsm-file-executor）'
    : componentId;
}

/** 组件集合的稳定顺序：去空、去重、排序；请求、回执与本地记录都按它比较 */
export function normalizeComponentIds(componentIds: readonly string[]): string[] {
  const unique: string[] = [];
  for (const value of componentIds) {
    const id = value.trim();
    if (id !== '' && !unique.includes(id)) {
      unique.push(id);
    }
  }
  return unique.sort();
}

export function sameComponentSet(left: readonly string[], right: readonly string[]): boolean {
  const a = normalizeComponentIds(left);
  const b = normalizeComponentIds(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** 批次标题用已核实的组件集合；文件组件组合整体是一个组件，不拆开执行器 */
export function nodeSelectionLabel(componentIds: readonly string[]): string {
  const ids = normalizeComponentIds(componentIds);
  if (ids.length === 0) {
    return '未选择组件';
  }
  if (ids.length === 1) {
    return nodeComponentLabel(ids[0]);
  }
  return ids.map((id) => nodeComponentLabel(id)).join('、');
}

/**
 * 单选仍用原 componentId 查询参数；多选用 componentIds 逗号拼接。
 * Agent 本体包沿用原省略参数的写法。
 */
export function nodeTargetsPath(inspectionID: string, componentIds?: readonly string[]): string {
  const path = `/api/v1/system-upgrade/inspections/${encodeURIComponent(inspectionID)}/node-targets`;
  const ids = normalizeComponentIds(componentIds ?? []);
  if (ids.length === 0 || (ids.length === 1 && ids[0] === AGENT_COMPONENT_ID)) {
    return path;
  }
  if (ids.length === 1) {
    return `${path}?${new URLSearchParams({ componentId: ids[0] })}`;
  }
  return `${path}?${new URLSearchParams({ componentIds: ids.join(',') })}`;
}

export function nodePluginChoices(result: InspectionResult | undefined): string[] {
  if (result === undefined || nodeAgentIncluded(result) || (result.auxiliaryComponents ?? []).some((item) => item.kind === 'fileExecutor')) {
    return [];
  }
  return (result.nodeComponents ?? []).filter((item) => item.kind === 'plugin' && item.id.trim() !== '' && item.id !== FILE_COMPONENTS_ID).map((item) => item.id);
}

function componentField(record: Record<string, unknown>): string | undefined {
  if (record.componentId === undefined) return AGENT_COMPONENT_ID;
  const value = textField(record, 'componentId');
  return value === '' ? undefined : value;
}

/** 组件 ID 列表：undefined=字段缺失，null=格式不合法（缺字段或重复项都按不合法处理） */
function parseOptionalComponentIds(value: unknown): string[] | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      return null;
    }
    const id = item.trim();
    if (id === '' || ids.includes(id)) {
      return null;
    }
    ids.push(id);
  }
  return ids;
}

/**
 * 归一化响应里的组件集合：优先 componentIds 数组；只有单选时回退原 componentId。
 * 同时给出两个字段时必须互相一致（排序后加号拼接），否则不采用该回执。
 */
function resolveComponentIds(record: Record<string, unknown>): string[] | null {
  const explicit = parseOptionalComponentIds(record.componentIds);
  if (explicit === null) {
    return null;
  }
  if (explicit !== undefined) {
    if (explicit.length === 0) {
      return null;
    }
    const sorted = normalizeComponentIds(explicit);
    const joined = textField(record, 'componentId');
    if (joined !== undefined && joined !== '' && joined !== sorted.join('+')) {
      return null;
    }
    return sorted;
  }
  const componentId = componentField(record);
  return componentId === undefined ? null : [componentId];
}

export function nodeApplicationsPath(inspectionID: string): string {
  return `/api/v1/system-upgrade/inspections/${encodeURIComponent(inspectionID)}/node-applications`;
}

export function nodeApplicationPath(batchID: string): string {
  return `${NODE_APPLICATIONS_PATH}/${encodeURIComponent(batchID)}`;
}

export function nodeTicketPath(batchID: string, nodeID: string): string {
  return `${nodeApplicationPath(batchID)}/nodes/${encodeURIComponent(nodeID)}/ticket`;
}

export function nodeUploadedPath(batchID: string, nodeID: string): string {
  return `${nodeApplicationPath(batchID)}/nodes/${encodeURIComponent(nodeID)}/uploaded`;
}

/** 只有包内含 kind=agent、id=gsm-agent 时才开放节点选择 */
export function nodeAgentIncluded(result: InspectionResult | undefined): boolean {
  if (result === undefined) {
    return false;
  }
  return (result.nodeComponents ?? []).some(
    (component) => component.kind === 'agent' && component.id.trim() === 'gsm-agent',
  );
}

export interface NodeTargetStatusMeta {
  label: string;
  tone: NodeUpgradeTone;
  /** 服务端可能还会推进；页面继续轮询 */
  active: boolean;
  /** 不再自动轮询；未知状态也停下，改为手动核对 */
  terminal: boolean;
  description: string;
}

export function nodeTargetStatusMeta(
  status: string,
  operation?: 'install' | 'upgrade' | 'mixed',
): NodeTargetStatusMeta {
  switch (status) {
    case 'pending':
      return {
        label: '等待上传',
        tone: 'grey',
        active: true,
        terminal: false,
        description: '等待浏览器领取票据并上传压缩包。',
      };
    case 'uploading':
      return {
        label: '上传中',
        tone: 'blue',
        active: true,
        terminal: false,
        description: '节点已领票或正在接收文件；页面重传或重新签票需手动操作。',
      };
    case 'preparing':
      return {
        label: '准备中',
        tone: 'blue',
        active: true,
        terminal: false,
        description: operation === 'install' ? '节点正在核对归档并准备安装。' : '节点正在核对归档并准备升级。',
      };
    case 'applying':
      return {
        label: '应用中',
        tone: 'blue',
        active: true,
        terminal: false,
        description: '节点正在应用所选组件。',
      };
    case 'updated':
      return {
        label: operation === 'install' ? '已安装' : '已更新',
        tone: 'green',
        active: false,
        terminal: true,
        description: operation === 'install' ? '节点已按回执完成所选插件安装。' : '节点已按回执完成所选组件更新。',
      };
    case 'alreadyCurrent':
      return {
        label: '无需更新',
        tone: 'green',
        active: false,
        terminal: true,
        description: '节点当前构建与包内一致，无需更新。',
      };
    case 'failed':
      return {
        label: '失败',
        tone: 'red',
        active: false,
        terminal: true,
        description: '该节点失败；其他节点不受影响。',
      };
    case 'rolledBack':
      return {
        label: '已回退',
        tone: 'amber',
        active: false,
        terminal: true,
        description: '该节点已按原事务恢复原构建。',
      };
    case 'needsReview':
      return {
        label: '待核查',
        tone: 'amber',
        active: false,
        // 后端仍会按原应用任务继续核对，因此保留只读轮询；不会重传或重签票
        terminal: false,
        description: '需要核对节点实际状态；页面会继续刷新原批次回执，但重试、重传或重新签票需手动操作。',
      };
    case 'notSubmitted':
      return {
        label: '未提交',
        tone: 'grey',
        active: false,
        terminal: true,
        description: operation === 'install' ? '本次确认没有向该节点提交安装。' : '本次确认没有向该节点提交升级。',
      };
    default: {
      const trimmed = status.trim();
      return {
        label: trimmed === '' ? '未识别状态' : trimmed,
        tone: 'grey',
        active: false,
        terminal: true,
        description: '接口返回了未识别的节点状态，按原值显示，不推测结果，请手动刷新核对。',
      };
    }
  }
}

export function isTerminalNodeApplicationStatus(status: string): boolean {
  return nodeTargetStatusMeta(status).terminal;
}

export function isActiveNodeApplicationTargetStatus(status: string): boolean {
  return nodeTargetStatusMeta(status).active;
}

export interface NodeOperationMeta {
  label: string;
  tone: NodeUpgradeTone;
  description: string;
}

/** 逐节点的安装/升级意图；混合表示该节点只缺失部分组件，首装清单见 installComponentIds */
export function nodeOperationMeta(operation: string | undefined): NodeOperationMeta {
  switch (operation) {
    case 'install':
      return { label: '安装', tone: 'violet', description: '节点上还没有这些组件，本次首次安装。' };
    case 'upgrade':
      return { label: '升级', tone: 'blue', description: '节点已有这些组件，本次更新到包内版本。' };
    case 'mixed':
      return {
        label: '安装 + 升级',
        tone: 'violet',
        description: '节点只缺失部分组件，本次同时安装与更新。',
      };
    default:
      return {
        label: '未返回',
        tone: 'grey',
        description: '后端没有给出安装或升级意图，页面不推测。',
      };
  }
}

export function isNodeBatchTerminal(batch: NodeApplicationBatch): boolean {
  return batch.targets.every((target) => isTerminalNodeApplicationStatus(target.status));
}

const KNOWN_TARGET_STATUSES = [
  'pending',
  'uploading',
  'preparing',
  'applying',
  'updated',
  'alreadyCurrent',
  'failed',
  'rolledBack',
  'needsReview',
  'notSubmitted',
] as const;

const STATUS_COUNT_LABELS: Record<(typeof KNOWN_TARGET_STATUSES)[number], string> = {
  pending: '等待上传',
  uploading: '上传中',
  preparing: '准备中',
  applying: '应用中',
  updated: '已更新',
  alreadyCurrent: '无需更新',
  failed: '失败',
  rolledBack: '已回退',
  needsReview: '待核查',
  notSubmitted: '未提交',
};

export interface NodeBatchSummary {
  label: string;
  tone: NodeUpgradeTone;
  active: boolean;
  attention: boolean;
  good: boolean;
  counts: Record<string, number>;
}

export function nodeBatchSummary(targets: NodeApplicationTarget[]): NodeBatchSummary {
  const counts: Record<string, number> = {};
  for (const target of targets) {
    const key = target.status.trim();
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const active = targets.some((target) => isActiveNodeApplicationTargetStatus(target.status));
  const failed = targets.some((target) => target.status === 'failed' || target.status === 'rolledBack');
  const attention = targets.some((target) =>
    ['failed', 'rolledBack', 'needsReview', 'notSubmitted'].includes(target.status),
  );
  const unknown = targets.some(
    (target) => !(KNOWN_TARGET_STATUSES as readonly string[]).includes(target.status),
  );
  const good =
    targets.length > 0 &&
    targets.every((target) => target.status === 'updated' || target.status === 'alreadyCurrent');

  if (targets.length === 0) {
    return { label: '没有目标', tone: 'grey', active: false, attention: false, good: false, counts };
  }
  if (active) {
    return { label: '进行中', tone: 'blue', active: true, attention: false, good: false, counts };
  }
  if (good) {
    return { label: '已完成', tone: 'green', active: false, attention: false, good: true, counts };
  }
  if (failed) {
    return { label: '有失败', tone: 'red', active: false, attention: true, good: false, counts };
  }
  if (unknown) {
    return { label: '有未识别状态', tone: 'grey', active: false, attention: false, good: false, counts };
  }
  if (attention) {
    return { label: '待核对', tone: 'amber', active: false, attention: true, good: false, counts };
  }
  return { label: '已结束', tone: 'grey', active: false, attention: false, good: false, counts };
}

export function nodeBatchCountsText(targets: NodeApplicationTarget[]): string {
  const counts: Record<string, number> = {};
  let installed = 0;
  for (const target of targets) {
    if (target.status.trim() === 'updated' && target.operation === 'install') {
      installed += 1;
      continue;
    }
    const key = target.status.trim();
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const parts: string[] = [];
  if (installed > 0) parts.push(`已安装 ${installed}`);
  for (const status of KNOWN_TARGET_STATUSES) {
    const count = counts[status] ?? 0;
    if (count > 0) {
      parts.push(`${STATUS_COUNT_LABELS[status]} ${count}`);
    }
  }
  for (const [status, count] of Object.entries(counts)) {
    if (!(KNOWN_TARGET_STATUSES as readonly string[]).includes(status) && count > 0) {
      parts.push(`${status === '' ? '未识别状态' : status} ${count}`);
    }
  }
  return parts.length === 0 ? '没有节点' : parts.join(' · ');
}

/** 批次回执轮询节奏 */
export const NODE_BATCH_POLL_MS = 4_000;

/** 与面板回执使用同一递增退避节奏 */
const NODE_BATCH_RETRY_DELAYS = [2_000, 3_000, 5_000, 8_000, 13_000, 21_000, 30_000];
const NODE_BATCH_RETRY_MAX = 12;

export function nodeBatchRetryDelay(attempt: number): number | undefined {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > NODE_BATCH_RETRY_MAX) {
    return undefined;
  }
  return NODE_BATCH_RETRY_DELAYS[Math.min(attempt - 1, NODE_BATCH_RETRY_DELAYS.length - 1)];
}

export function nodeApplicationSubmitHint(status: number): string {
  switch (status) {
    case 400:
      return '请求参数不符合节点操作契约，未创建批次';
    case 401:
      return '登录状态已失效，请重新登录';
    case 403:
      return '仅允许超级管理使用同源 Cookie 会话确认，API Key 或异源请求不能创建批次';
    case 404:
      return '预检不存在、已过期或不属于当前账号，未创建批次';
    case 405:
      return '该入口不接受此方法';
    case 409:
      return '已有节点操作批次在途，或当前包/目标不可用';
    case 413:
      return '发行包超过节点或面板的限制';
    case 415:
      return '请求格式不符合契约';
    case 422:
      return '请求内容无法处理';
    case 503:
      return '节点连接或执行器暂不可用';
    default:
      return '';
  }
}

export type NodeSubmitOutcome = 'rejected' | 'uncertain';

export function classifyNodeApplicationSubmitStatus(status: number): NodeSubmitOutcome {
  switch (status) {
    case 400:
    case 401:
    case 403:
    case 404:
    case 405:
    case 409:
    case 413:
    case 415:
    case 422:
      return 'rejected';
    default:
      return 'uncertain';
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function textField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value.trim() : undefined;
}

function optionalTextField(record: Record<string, unknown>, key: string): string | undefined {
  const value = textField(record, key);
  return value === undefined || value === '' ? undefined : value;
}

function optionalTaskID(record: Record<string, unknown>, key: string): string | number | undefined {
  const value = record[key];
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return value.trim();
  }
  return undefined;
}

function isSha256(value: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(value);
}

function parseNodeTarget(raw: unknown): NodeTarget | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const nodeId = textField(record, 'nodeId');
  const name = record.name;
  const eligible = record.eligible;
  if (nodeId === undefined || nodeId === '' || typeof name !== 'string' || typeof eligible !== 'boolean') {
    return undefined;
  }
  const operation = record.operation;
  if (
    operation !== undefined &&
    operation !== 'install' &&
    operation !== 'upgrade' &&
    operation !== 'mixed'
  ) {
    return undefined;
  }
  const installComponentIds = parseOptionalComponentIds(record.installComponentIds);
  if (installComponentIds === null) {
    return undefined;
  }
  const { uploadTransport } = record;
  if (uploadTransport !== undefined && uploadTransport !== 'proxy' && uploadTransport !== 'direct') {
    return undefined;
  }
  const reason = optionalTextField(record, 'reason');
  const updateNotice = optionalTextField(record, 'updateNotice');
  const os = optionalTextField(record, 'os');
  const arch = optionalTextField(record, 'arch');
  const agentVersion = optionalTextField(record, 'agentVersion');
  return {
    nodeId,
    name: name.trim(),
    eligible,
    ...(uploadTransport === undefined ? {} : { uploadTransport }),
    ...(operation === undefined ? {} : { operation }),
    ...(installComponentIds === undefined
      ? {}
      : { installComponentIds: normalizeComponentIds(installComponentIds) }),
    ...(reason === undefined ? {} : { reason }),
    ...(updateNotice === undefined ? {} : { updateNotice }),
    ...(os === undefined ? {} : { os }),
    ...(arch === undefined ? {} : { arch }),
    ...(agentVersion === undefined ? {} : { agentVersion }),
  };
}

/** 节点目标必须带服务端记录的整包摘要与大小，否则不能据此确认升级 */
export function parseNodeTargets(raw: unknown): NodeTargetsResponse | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const archiveSha256 = textField(record, 'archiveSha256');
  const componentIds = resolveComponentIds(record);
  const size = record.size;
  const targets = record.targets;
  if (
    componentIds === null ||
    archiveSha256 === undefined ||
    !isSha256(archiveSha256) ||
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size <= 0 ||
    !Array.isArray(targets)
  ) {
    return undefined;
  }
  const parsed: NodeTarget[] = [];
  const seen = new Set<string>();
  for (const item of targets) {
    const target = parseNodeTarget(item);
    if (target === undefined || seen.has(target.nodeId)) {
      return undefined;
    }
    seen.add(target.nodeId);
    parsed.push(target);
  }
  return {
    componentId: componentIds.join('+'),
    componentIds,
    archiveSha256: archiveSha256.toLowerCase(),
    size,
    targets: parsed,
  };
}

function parseNodeApplicationTarget(raw: unknown): NodeApplicationTarget | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const nodeId = textField(record, 'nodeId');
  const name = record.name;
  const status = textField(record, 'status');
  if (nodeId === undefined || nodeId === '' || typeof name !== 'string' || status === undefined || status === '') {
    return undefined;
  }
  const operation = record.operation;
  if (
    operation !== undefined &&
    operation !== 'install' &&
    operation !== 'upgrade' &&
    operation !== 'mixed'
  ) {
    return undefined;
  }
  const installComponentIds = parseOptionalComponentIds(record.installComponentIds);
  if (installComponentIds === null) {
    return undefined;
  }
  const message = optionalTextField(record, 'message');
  const uploadId = optionalTextField(record, 'uploadId');
  const prepareTaskId = optionalTaskID(record, 'prepareTaskId');
  const applyTaskId = optionalTaskID(record, 'applyTaskId');
  return {
    nodeId,
    name: name.trim(),
    status,
    ...(operation === undefined ? {} : { operation }),
    ...(installComponentIds === undefined
      ? {}
      : { installComponentIds: normalizeComponentIds(installComponentIds) }),
    ...(message === undefined ? {} : { message }),
    ...(uploadId === undefined ? {} : { uploadId }),
    ...(prepareTaskId === undefined ? {} : { prepareTaskId }),
    ...(applyTaskId === undefined ? {} : { applyTaskId }),
  };
}

export function parseNodeApplicationBatch(raw: unknown): NodeApplicationBatch | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const id = textField(record, 'id');
  const inspectionId = textField(record, 'inspectionId');
  const componentIds = resolveComponentIds(record);
  const archiveSha256 = textField(record, 'archiveSha256');
  const size = record.size;
  const createdAt = textField(record, 'createdAt');
  const targets = record.targets;
  if (
    id === undefined ||
    id === '' ||
    inspectionId === undefined ||
    inspectionId === '' ||
    componentIds === null ||
    archiveSha256 === undefined ||
    !isSha256(archiveSha256) ||
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size <= 0 ||
    createdAt === undefined ||
    createdAt === '' ||
    !Array.isArray(targets)
  ) {
    return undefined;
  }
  const parsedTargets: NodeApplicationTarget[] = [];
  const seen = new Set<string>();
  for (const item of targets) {
    const target = parseNodeApplicationTarget(item);
    if (target === undefined || seen.has(target.nodeId)) {
      return undefined;
    }
    seen.add(target.nodeId);
    parsedTargets.push(target);
  }
  return {
    id,
    inspectionId,
    componentId: componentIds.join('+'),
    componentIds,
    archiveSha256: archiveSha256.toLowerCase(),
    size,
    createdAt,
    targets: parsedTargets,
  };
}

export function parseNodeApplicationList(raw: unknown): { batches: NodeApplicationBatch[] } | undefined {
  const record = asRecord(raw);
  if (record === undefined || !Array.isArray(record.batches)) {
    return undefined;
  }
  const batches: NodeApplicationBatch[] = [];
  for (const item of record.batches) {
    const batch = parseNodeApplicationBatch(item);
    if (batch === undefined) {
      return undefined;
    }
    batches.push(batch);
  }
  return { batches };
}

export function parseNodeUploadTicket(raw: unknown): NodeUploadTicket | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const { transport } = record;
  if (transport !== undefined && transport !== 'proxy' && transport !== 'direct') {
    return undefined;
  }
  const uploadId = textField(record, 'uploadId');
  const url = textField(record, 'url');
  // 代理路径须逐字匹配，不能先去掉空白再校验。
  if (transport === 'proxy' && (record.url !== url || record.uploadId !== uploadId)) {
    return undefined;
  }
  const expiresAt = textField(record, 'expiresAt');
  if (
    uploadId === undefined ||
    uploadId === '' ||
    url === undefined ||
    url === '' ||
    expiresAt === undefined ||
    expiresAt === ''
  ) {
    return undefined;
  }
  return { uploadId, url, expiresAt, ...(transport === undefined ? {} : { transport }) };
}

export interface NodeSubmissionRecord {
  inspectionId: string;
  componentIds: string[];
  confirmationId: string;
  archiveSha256: string;
  size: number;
  nodeIds: string[];
  /** 每台节点本次首次安装的组件；没有条目的节点表示只升级 */
  installComponentsByNode?: Record<string, string[]>;
  createdAt: number;
}

export interface NodeBatchRecord {
  componentIds: string[];
  inspectionId: string;
  batchId: string;
  archiveSha256: string;
  size: number;
  startedAt: number;
}

export const NODE_SUBMISSION_KEY = 'gsm.system-upgrade.node-submission';
export const NODE_BATCH_KEY = 'gsm.system-upgrade.node-batch';

/** 本地记录里的组件集合：新记录用 componentIds，旧记录只有 componentId 时按单选迁移 */
function storedComponentIds(record: Record<string, unknown>): string[] | undefined {
  const explicit = parseOptionalComponentIds(record.componentIds);
  if (explicit === undefined) {
    const legacy = textField(record, 'componentId');
    return legacy === undefined || legacy === '' ? undefined : [legacy];
  }
  if (explicit === null || explicit.length === 0) {
    return undefined;
  }
  return normalizeComponentIds(explicit);
}

/** 首装意图：键必须是本次节点，值必须是本次组件；格式不对返回 null */
function parseInstallComponentsByNode(
  record: Record<string, unknown>,
  nodeIds: readonly string[],
  componentIds: readonly string[],
): Record<string, string[]> | null | undefined {
  const raw = record.installComponentsByNode;
  if (raw === undefined) {
    return undefined;
  }
  const map = asRecord(raw);
  if (map === undefined) {
    return null;
  }
  const parsed: Record<string, string[]> = {};
  for (const [nodeId, value] of Object.entries(map)) {
    if (!nodeIds.includes(nodeId)) {
      return null;
    }
    const list = parseOptionalComponentIds(value);
    if (list === undefined || list === null || list.length === 0) {
      return null;
    }
    const normalized = normalizeComponentIds(list);
    if (normalized.some((id) => !componentIds.includes(id))) {
      return null;
    }
    parsed[nodeId] = normalized;
  }
  return Object.keys(parsed).length === 0 ? undefined : parsed;
}

function parseNodeSubmission(raw: string): NodeSubmissionRecord | undefined {
  try {
    const record = asRecord(JSON.parse(raw));
    if (record === undefined) {
      return undefined;
    }
    const inspectionId = textField(record, 'inspectionId');
    const componentIds = storedComponentIds(record);
    const confirmationId = textField(record, 'confirmationId');
    const archiveSha256 = textField(record, 'archiveSha256');
    const size = record.size;
    const createdAt = record.createdAt;
    const rawNodeIds = record.nodeIds;
    if (
      inspectionId === undefined ||
      inspectionId === '' ||
      componentIds === undefined ||
      confirmationId === undefined ||
      confirmationId === '' ||
      archiveSha256 === undefined ||
      !isSha256(archiveSha256) ||
      typeof size !== 'number' ||
      !Number.isInteger(size) ||
      size <= 0 ||
      typeof createdAt !== 'number' ||
      !Number.isFinite(createdAt) ||
      !Array.isArray(rawNodeIds)
    ) {
      return undefined;
    }
    const nodeIds: string[] = [];
    for (const value of rawNodeIds) {
      if (typeof value !== 'string' || value.trim() === '') {
        return undefined;
      }
      const nodeId = value.trim();
      if (!nodeIds.includes(nodeId)) {
        nodeIds.push(nodeId);
      }
    }
    if (nodeIds.length === 0) {
      return undefined;
    }
    let installs = parseInstallComponentsByNode(record, nodeIds, componentIds);
    if (installs === null) {
      return undefined;
    }
    if (installs === undefined) {
      const rawInstallIds = record.installNodeIds;
      if (rawInstallIds !== undefined) {
        if (
          !Array.isArray(rawInstallIds) ||
          rawInstallIds.some(
            (value) => typeof value !== 'string' || !nodeIds.includes(value) || value.trim() !== value,
          ) ||
          new Set(rawInstallIds).size !== rawInstallIds.length ||
          componentIds.length !== 1
        ) {
          return undefined;
        }
        if (rawInstallIds.length > 0) {
          const migrated: Record<string, string[]> = {};
          for (const nodeId of rawInstallIds) {
            migrated[nodeId] = [...componentIds];
          }
          installs = migrated;
        }
      }
    }
    return {
      inspectionId,
      componentIds,
      confirmationId,
      archiveSha256: archiveSha256.toLowerCase(),
      size,
      nodeIds,
      ...(installs === undefined ? {} : { installComponentsByNode: installs }),
      createdAt,
    };
  } catch {
    return undefined;
  }
}

function parseNodeBatchRecord(raw: string): NodeBatchRecord | undefined {
  try {
    const record = asRecord(JSON.parse(raw));
    if (record === undefined) {
      return undefined;
    }
    const inspectionId = textField(record, 'inspectionId');
    const componentIds = storedComponentIds(record);
    const batchId = textField(record, 'batchId');
    const archiveSha256 = textField(record, 'archiveSha256');
    const size = record.size;
    const startedAt = record.startedAt;
    if (
      inspectionId === undefined ||
      inspectionId === '' ||
      componentIds === undefined ||
      batchId === undefined ||
      batchId === '' ||
      archiveSha256 === undefined ||
      !isSha256(archiveSha256) ||
      typeof size !== 'number' ||
      !Number.isInteger(size) ||
      size <= 0 ||
      typeof startedAt !== 'number' ||
      !Number.isFinite(startedAt)
    ) {
      return undefined;
    }
    return {
      componentIds,
      inspectionId,
      batchId,
      archiveSha256: archiveSha256.toLowerCase(),
      size,
      startedAt,
    };
  } catch {
    return undefined;
  }
}

export function storeNodeSubmission(record: NodeSubmissionRecord): void {
  try {
    window.sessionStorage.setItem(NODE_SUBMISSION_KEY, JSON.stringify(record));
  } catch {
    // 存储被禁用时仍可在当前实例内重试，只是刷新后无法恢复
  }
}

export function readNodeSubmission(): NodeSubmissionRecord | undefined {
  try {
    const raw = window.sessionStorage.getItem(NODE_SUBMISSION_KEY);
    return raw === null ? undefined : parseNodeSubmission(raw);
  } catch {
    return undefined;
  }
}

export function clearNodeSubmission(): void {
  try {
    window.sessionStorage.removeItem(NODE_SUBMISSION_KEY);
  } catch {
    // 清除失败只会多保留一条本地提示，不影响查批次列表
  }
}

export function storeNodeBatch(record: NodeBatchRecord): void {
  try {
    window.sessionStorage.setItem(NODE_BATCH_KEY, JSON.stringify(record));
  } catch {
    // 存储被禁用时不影响本次会话内的回执，只是刷新后不能自动打开
  }
}

export function readNodeBatch(): NodeBatchRecord | undefined {
  try {
    const raw = window.sessionStorage.getItem(NODE_BATCH_KEY);
    return raw === null ? undefined : parseNodeBatchRecord(raw);
  } catch {
    return undefined;
  }
}

export function clearNodeBatch(): void {
  try {
    window.sessionStorage.removeItem(NODE_BATCH_KEY);
  } catch {
    // 同上：清除失败不影响批次列表
  }
}

/** 单个组件用原 componentId/installNodeIds；多选只提交 componentIds 与逐节点首装组件 */
export interface NodeApplicationPayload {
  confirmationId: string;
  archiveSha256: string;
  nodeIds: string[];
  componentId?: string;
  componentIds?: string[];
  installNodeIds?: string[];
  installComponentsByNode?: Record<string, string[]>;
}

/** 节点实际会执行的意图：全部缺失=安装，全都有=升级，其余=混合 */
export function expectedTargetOperation(
  componentIds: readonly string[],
  installComponents: readonly string[],
): 'install' | 'upgrade' | 'mixed' {
  const ids = normalizeComponentIds(componentIds);
  const installs = normalizeComponentIds(installComponents).filter((id) => ids.includes(id));
  if (installs.length === 0) {
    return 'upgrade';
  }
  return installs.length === ids.length ? 'install' : 'mixed';
}

/** 从初筛结果推导每台节点本次首装组件；意图与清单矛盾时返回 undefined，页面不猜 */
export function installComponentsByNode(
  componentIds: readonly string[],
  targets: readonly {
    nodeId: string;
    operation?: string;
    installComponentIds?: string[];
  }[],
): Record<string, string[]> | undefined {
  const ids = normalizeComponentIds(componentIds);
  if (ids.length === 0) {
    return undefined;
  }
  const installs: Record<string, string[]> = {};
  for (const target of targets) {
    if (target.operation === 'install') {
      installs[target.nodeId] = [...ids];
      continue;
    }
    if (target.operation === 'mixed') {
      const list = normalizeComponentIds(target.installComponentIds ?? []).filter((id) =>
        ids.includes(id),
      );
      if (list.length === 0 || list.length === ids.length) {
        return undefined;
      }
      installs[target.nodeId] = list;
      continue;
    }
    if (target.operation !== undefined && target.operation !== 'upgrade') {
      return undefined;
    }
  }
  return installs;
}

export function nodeApplicationPayload(record: NodeSubmissionRecord): NodeApplicationPayload {
  const componentIds = normalizeComponentIds(record.componentIds);
  const nodeIds: string[] = [];
  for (const value of record.nodeIds) {
    const nodeId = value.trim();
    if (nodeId !== '' && !nodeIds.includes(nodeId)) {
      nodeIds.push(nodeId);
    }
  }
  const payload: NodeApplicationPayload = {
    confirmationId: record.confirmationId,
    archiveSha256: record.archiveSha256.trim().toLowerCase(),
    nodeIds,
  };
  const installs: Record<string, string[]> = {};
  for (const nodeId of nodeIds) {
    const list = normalizeComponentIds(record.installComponentsByNode?.[nodeId] ?? []).filter((id) =>
      componentIds.includes(id),
    );
    if (list.length > 0) {
      installs[nodeId] = list;
    }
  }
  if (componentIds.length === 1) {
    payload.componentId = componentIds[0];
    const installNodeIds = nodeIds.filter((nodeId) => installs[nodeId] !== undefined);
    if (installNodeIds.length > 0) {
      payload.installNodeIds = installNodeIds;
    }
  } else if (componentIds.length > 1) {
    payload.componentIds = componentIds;
    if (Object.keys(installs).length > 0) {
      payload.installComponentsByNode = installs;
    }
  }
  return payload;
}

function sameTargetIntent(left: NodeApplicationTarget, right: NodeApplicationTarget): boolean {
  if ((left.operation ?? 'upgrade') !== (right.operation ?? 'upgrade')) {
    return false;
  }
  if (left.installComponentIds !== undefined && right.installComponentIds !== undefined) {
    return sameComponentSet(left.installComponentIds, right.installComponentIds);
  }
  return true;
}

/** 已解析回执一定有 componentIds；兼容只带 componentId 的旧对象时退回单选集合 */
function batchComponentIds(batch: NodeApplicationBatch): string[] {
  if (Array.isArray(batch.componentIds) && batch.componentIds.length > 0) {
    return batch.componentIds;
  }
  const single = (batch.componentId ?? '').trim();
  return single === '' ? [] : [single];
}

/**
 * 轮询或核对得到的批次必须与原批次记录一致：编号、预检、摘要、大小、
 * 完整组件集合及逐节点安装/升级意图都不能变。
 */
export function sameNodeBatch(left: NodeApplicationBatch, right: NodeApplicationBatch): boolean {
  if (left.id !== right.id || left.inspectionId !== right.inspectionId || left.size !== right.size) {
    return false;
  }
  if (!sameComponentSet(batchComponentIds(left), batchComponentIds(right))) {
    return false;
  }
  if (left.archiveSha256.toLowerCase() !== right.archiveSha256.toLowerCase()) {
    return false;
  }
  return (
    left.targets.length === right.targets.length &&
    left.targets.every((target) =>
      right.targets.some((other) => other.nodeId === target.nodeId && sameTargetIntent(target, other)),
    )
  );
}

/**
 * 确认请求丢回执后，用确认编号（即批次 ID）及组件集合、预检、摘要、大小、
 * 节点集合和逐节点首装组件核对；任何一项不一致都不采用该批次。
 */
export function findBatchForSubmission(
  batches: NodeApplicationBatch[],
  submission: NodeSubmissionRecord,
): NodeApplicationBatch | undefined {
  const componentIds = normalizeComponentIds(submission.componentIds);
  if (componentIds.length === 0) {
    return undefined;
  }
  const wanted = new Set(submission.nodeIds);
  const installs = submission.installComponentsByNode ?? {};
  for (const [nodeId, list] of Object.entries(installs)) {
    if (!wanted.has(nodeId) || normalizeComponentIds(list).some((id) => !componentIds.includes(id))) {
      return undefined;
    }
  }
  const matches = batches.filter((batch) => {
    if (batch.id !== submission.confirmationId) {
      return false;
    }
    if (!sameComponentSet(batchComponentIds(batch), componentIds)) {
      return false;
    }
    if (batch.inspectionId !== submission.inspectionId) {
      return false;
    }
    if (batch.archiveSha256.toLowerCase() !== submission.archiveSha256.toLowerCase()) {
      return false;
    }
    if (batch.size !== submission.size || batch.targets.length !== wanted.size) {
      return false;
    }
    if (new Set(batch.targets.map((target) => target.nodeId)).size !== wanted.size) {
      return false;
    }
    return batch.targets.every((target) => {
      if (!wanted.has(target.nodeId)) {
        return false;
      }
      const installList = normalizeComponentIds(installs[target.nodeId] ?? []);
      if (expectedTargetOperation(componentIds, installList) !== (target.operation ?? 'upgrade')) {
        return false;
      }
      if (target.installComponentIds !== undefined) {
        return sameComponentSet(target.installComponentIds, installList);
      }
      return true;
    });
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** 尚未领票的节点：刷新或换浏览器后需要重新选择原压缩包才能继续 */
export function pendingUploadNodes(batch: NodeApplicationBatch): NodeApplicationTarget[] {
  return batch.targets.filter(
    (target) => target.status === 'pending' && (target.uploadId ?? '').trim() === '',
  );
}

/** 服务端保存的在途批次，最新的在前；不依赖浏览器缓存 */
export function inFlightNodeBatches(batches: readonly NodeApplicationBatch[]): NodeApplicationBatch[] {
  return batches
    .filter((batch) => !isNodeBatchTerminal(batch))
    .sort((left, right) => {
      const a = Date.parse(left.createdAt);
      const b = Date.parse(right.createdAt);
      return (Number.isNaN(b) ? 0 : b) - (Number.isNaN(a) ? 0 : a);
    });
}

export function createConfirmationId(): string {
  const cryptoObject = globalThis.crypto;
  try {
    if (cryptoObject !== undefined && typeof cryptoObject.randomUUID === 'function') {
      return cryptoObject.randomUUID().replace(/-/g, '').toLowerCase();
    }
  } catch {
    // 非安全上下文可能暴露方法但调用被拒绝，继续走 getRandomValues
  }
  const bytes = new Uint8Array(16);
  try {
    if (cryptoObject !== undefined && typeof cryptoObject.getRandomValues === 'function') {
      cryptoObject.getRandomValues(bytes);
    } else {
      throw new Error('没有可用的加密随机源');
    }
  } catch {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  let hex = '';
  for (const value of bytes) {
    hex += value.toString(16).padStart(2, '0');
  }
  return hex;
}

export type TicketTransport =
  | { protocol: 'http:' | 'https:'; mixedContent: boolean; plaintext: boolean }
  | { error: string };

/**
 * 检查票据地址是否可直接 PUT。只接受绝对 HTTP(S) 地址；
 * HTTPS 页面遇 HTTP 票据属于浏览器会拦截的混合内容，页面不降级、不代理。
 */
export function inspectTicketTransport(rawUrl: string, pageProtocol: string): TicketTransport {
  const trimmed = rawUrl.trim();
  if (trimmed === '') {
    return { error: '节点没有返回直传地址，未开始传输。请刷新批次核对，重新签票需手动操作。' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: '节点返回的直传地址不是有效的绝对 URL，未开始传输。请刷新批次核对。' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      error: `节点返回的直传地址协议 ${parsed.protocol} 不受支持，未开始传输。请改用 HTTP(S) 地址。`,
    };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { error: '节点返回的直传地址包含用户名或密码，未开始传输。请刷新批次核对。' };
  }
  if (parsed.hash !== '') {
    return { error: '节点返回的直传地址包含片段，未开始传输。请刷新批次核对。' };
  }
  return {
    protocol: parsed.protocol,
    mixedContent: pageProtocol === 'https:' && parsed.protocol === 'http:',
    plaintext: parsed.protocol === 'http:',
  };
}

export type NodeUploadIssueTone = 'danger' | 'warning';

export interface NodeUploadIssue {
  title: string;
  message: string;
  uncertain: boolean;
  tone: NodeUploadIssueTone;
}

export const NODE_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;

export interface NodeUploadTarget {
  url: string;
  mode: 'proxy' | 'direct';
  plaintext: boolean;
  init: RequestInit;
}

/** 预检只作提示；每台节点按本次签票选择唯一链路，不尝试另一条。 */
export function resolveNodeUpload(
  ticket: NodeUploadTicket,
  batchId: string,
  nodeId: string,
  pageProtocol: string,
): NodeUploadTarget | { issue: NodeUploadIssue } {
  const { url, uploadId, transport = 'direct' } = ticket;
  const reject = (message: string) => ({
    issue: { title: '上传地址不可用', message, uncertain: false, tone: 'danger' as const },
  });
  if (transport === 'proxy') {
    if (
      !/^[A-Za-z0-9_-]{16,128}$/.test(batchId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(nodeId) ||
      !/^[a-f0-9]{32}$/.test(uploadId) ||
      url !== `${NODE_APPLICATIONS_PATH}/${batchId}/nodes/${nodeId}/upload-content/${uploadId}`
    ) {
      return reject('面板代理地址与本次批次、节点或上传编号不符，未上传。请刷新原批次核对。');
    }
    return {
      mode: transport, url, plaintext: pageProtocol === 'http:',
      init: {
        method: 'PUT', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/octet-stream' },
      },
    };
  }
  if (transport !== 'direct') {
    return reject('无法识别上传方式，未上传。请刷新原批次核对。');
  }
  const direct = inspectTicketTransport(url, pageProtocol);
  if ('error' in direct) return reject(direct.error);
  if (direct.mixedContent) return { issue: uploadMixedContentIssue() };
  return {
    mode: transport, url, plaintext: direct.plaintext,
    init: { method: 'PUT', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' },
  };
}

export function proxyUploadIssue(failure: number | 'timeout' | 'aborted' | 'network', reason = ''): NodeUploadIssue {
  const detail = typeof failure === 'number'
    ? `面板返回 HTTP ${failure}${reason ? `（${reason}）` : ''}。`
    : failure === 'timeout'
      ? `上传超过 ${NODE_UPLOAD_TIMEOUT_MS / 60000} 分钟，已超时。`
      : failure === 'aborted'
        ? '浏览器已停止上传。'
        : '浏览器未收到面板响应，请检查面板连接和反向代理设置。';
  return {
    title: '面板代理上传结果待核对',
    message: `${detail}请刷新原批次核对节点接收情况。页面重传、重新签票或改为直连需手动操作。`,
    tone: 'warning',
    uncertain: true,
  };
}

export function uploadMixedContentIssue(): NodeUploadIssue {
  return {
    title: '浏览器会拦截混合内容直传',
    message:
      'HTTPS 面板无法直传到 HTTP 节点（混合内容）。请刷新原批次核对；可在节点文件传输设置中启用面板代理，或配置可访问的 HTTPS 节点地址。',
    uncertain: false,
    tone: 'danger',
  };
}

export function uploadHttpIssue(status: number, reason: string, plaintext: boolean): NodeUploadIssue {
  const detail = reason.trim();
  const suffix = detail === '' ? '' : `节点返回：${detail}。`;
  const plaintextNote = plaintext ? '本次直传使用 HTTP 明文。' : '';
  if (status === 401 || status === 403) {
    return {
      title: '节点拒绝直传',
      message: `${suffix}票据可能已失效，或节点不接受这次请求。请刷新批次核对；重新签票或重传需手动操作。${plaintextNote}`,
      uncertain: false,
      tone: 'danger',
    };
  }
  if (status === 404 || status === 410) {
    return {
      title: '直传票据已失效',
      message: `${suffix}请刷新批次核对；重新签票或重传需手动操作。${plaintextNote}`,
      uncertain: false,
      tone: 'danger',
    };
  }
  if (status === 409) {
    return {
      title: '节点当前不可接收',
      message: `${suffix}请刷新批次核对；重传或重新签票需手动操作。${plaintextNote}`,
      uncertain: false,
      tone: 'warning',
    };
  }
  if (status === 413) {
    return {
      title: '节点拒绝：文件超过上限',
      message: `${suffix}文件超过节点允许的包大小上限；请核对节点包策略。本次没有应用，页面重传需手动操作。${plaintextNote}`,
      uncertain: false,
      tone: 'danger',
    };
  }
  if (status === 429) {
    return {
      title: '节点暂时限流',
      message: `${suffix}请稍后刷新批次核对；页面重传或重新签票需手动操作。${plaintextNote}`,
      uncertain: false,
      tone: 'warning',
    };
  }
  if (status >= 500) {
    return {
      title: '节点处理直传失败',
      message: `${suffix}节点可能只收到部分内容。页面会通知面板核对一次存档，但重传需手动操作；请刷新批次确认结果。${plaintextNote}`,
      uncertain: true,
      tone: 'warning',
    };
  }
  return {
    title: '节点拒绝直传',
    message: `${suffix}请刷新批次核对；页面重传或重新签票需手动操作。${plaintextNote}`,
    uncertain: false,
    tone: 'danger',
  };
}

export function uploadNetworkIssue(plaintext: boolean): NodeUploadIssue {
  return {
    title: '浏览器没有收到节点响应',
    message:
      `常见原因：节点证书不受信任、节点未允许浏览器跨域直传、地址不可达、连接中断，或节点把上传地址重定向到了别处。${plaintext ? '本次直传使用 HTTP 明文，包内容可能在网络中暴露。' : ''}请到节点页核对地址与 TLS 证书；页面会尝试让面板核对一次存档，但重传、重新签票或改走面板代理需手动操作。`,
    uncertain: true,
    tone: 'warning',
  };
}

export function uploadTimeoutIssue(): NodeUploadIssue {
  return {
    title: '直传超时',
    message: `浏览器在 ${Math.round(NODE_UPLOAD_TIMEOUT_MS / 60000)} 分钟内没有完成上传。节点可能只收到部分内容；页面会尝试让面板核对一次存档，但重传或重新签票需手动操作。请刷新批次核对。`,
    uncertain: true,
    tone: 'warning',
  };
}

export function uploadAbortedIssue(sent = true): NodeUploadIssue {
  return {
    title: '已停止本次上传',
    message: sent
      ? '已停止本次上传。本次已经发送过文件时，页面会尝试让面板核对一次已收到的内容，但重传或重新签票需手动操作；请刷新批次查看节点实际状态。'
      : '本次还没有开始发送文件。页面重传或重新签票需手动操作；请刷新批次核对节点状态。',
    uncertain: true,
    tone: 'warning',
  };
}

export function shortId(value: string, length = 12): string {
  const trimmed = value.trim();
  return trimmed.length <= length ? trimmed : `${trimmed.slice(0, length)}…`;
}
