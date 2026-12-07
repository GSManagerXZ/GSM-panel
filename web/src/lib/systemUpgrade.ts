/**
 * 系统升级预检的展示规则：状态词、配色、组件类型与本地恢复编号。
 * 只翻译契约里写明的值；其余原样显示并保持中性色，不猜语义。
 */
import type { ComponentDependency, PanelUpgradeApplication } from '../api/systemUpgrade';

/**
 * 系统升级相关路径。放在纯逻辑模块里，测试与页面共用同一份定义；
 * 路径参数一律做 URL 编码，编号来自服务端（32 位十六进制）。
 */
export const INSPECTION_PATH = '/api/v1/system-upgrade/inspections';
export const APPLICATIONS_PATH = '/api/v1/system-upgrade/applications';

export function applyPath(inspectionID: string): string {
  return `${INSPECTION_PATH}/${encodeURIComponent(inspectionID)}/apply`;
}

export function applicationPath(inspectionID: string): string {
  return `${APPLICATIONS_PATH}/${encodeURIComponent(inspectionID)}`;
}

export type UpgradeTone = 'green' | 'red' | 'grey' | 'blue' | 'amber' | 'violet';

export interface InspectionStatusMeta {
  label: string;
  tone: UpgradeTone;
  /** 未结束的状态才继续轮询 */
  active: boolean;
  description: string;
}

export function inspectionStatusMeta(status: string): InspectionStatusMeta {
  switch (status) {
    case 'queued':
      return {
        label: '排队中',
        tone: 'grey',
        active: true,
        description: '面板已接收发行包，等待后台任务开始分析。',
      };
    case 'running':
      return {
        label: '分析中',
        tone: 'blue',
        active: true,
        description: '正在校验包内清单、条目与摘要；不会执行包内程序。',
      };
    case 'succeeded':
      return { label: '已完成', tone: 'green', active: false, description: '分析已完成。' };
    case 'failed':
      return { label: '失败', tone: 'red', active: false, description: '分析失败，原因见下方说明。' };
    case 'interrupted':
      return {
        label: '已中断',
        tone: 'amber',
        active: false,
        description: '面板在分析完成前中断了这次任务。',
      };
    default: {
      const trimmed = status.trim();
      return {
        label: trimmed === '' ? '未识别状态' : trimmed,
        tone: 'grey',
        active: false,
        description: '接口返回了未识别的状态，按原值显示，不推测进度。',
      };
    }
  }
}

export function isActiveInspectionStatus(status: string): boolean {
  return status === 'queued' || status === 'running';
}

/** progress 约定为 0-100；异常值按 0 处理，不替后台补完成度 */
export function progressPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * 上传进度以浏览器实际上送字节为准。
 * 字节发完但还没收到回执时停在 99%，避免把「等待面板接收」显示成已完成。
 */
export function uploadPercent(loaded: number, total: number): number {
  if (!Number.isFinite(loaded) || !Number.isFinite(total) || total <= 0) {
    return 0;
  }
  if (loaded >= total) {
    return 99;
  }
  return Math.min(99, Math.max(0, Math.round((loaded / total) * 100)));
}

export interface SignatureMeta {
  label: string;
  tone: UpgradeTone;
  description: string;
}

export function signatureMeta(value: string): SignatureMeta {
  switch (value) {
    case 'absent':
      return {
        label: '未携带签名',
        tone: 'grey',
        description: '包内没有签名文件。旧的无签名包允许分析；这不表示包可信，也不能据此应用面板升级。',
      };
    case 'present_unverified':
      return {
        label: '携带签名，未验证发布者',
        tone: 'amber',
        description: '包内携带签名文件；本次只标注存在，未验证发布者，也不据此建立信任结论。',
      };
    case 'verified':
      return {
        label: '发行签名已验证',
        tone: 'green',
        description:
          '已用本机配置的发行公钥验证发行清单及其载荷摘要。这只说明包与配置的发行方一致，网页不设置信任，也不执行包内程序。',
      };
    default: {
      const trimmed = value.trim();
      return {
        label: trimmed === '' ? '未返回' : trimmed,
        tone: 'grey',
        description: '接口返回了未识别的签名状态，按原值显示，不推断含义。',
      };
    }
  }
}

export function platformLabel(value: string): string {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'windows') {
    return 'Windows';
  }
  if (lower === 'linux') {
    return 'Linux';
  }
  return trimmed === '' ? '未返回' : trimmed;
}

export function textOr(value: string | undefined, fallback = '未返回'): string {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? fallback : trimmed;
}

export function manifestVersionText(value: number): string {
  return Number.isFinite(value) ? `v${value}` : '未返回';
}

export function schemaText(value: number): string {
  return Number.isFinite(value) ? String(value) : '未返回';
}

export function componentKindLabel(kind: string): string {
  switch (kind) {
    case 'agent':
      return '节点程序';
    case 'plugin':
      return '节点插件';
    case 'devClient':
      return '调试客户端';
    case 'fileExecutor':
      return '文件执行器';
    default: {
      const trimmed = kind.trim();
      return trimmed === '' ? '未识别组件' : trimmed;
    }
  }
}

export function componentKindTone(kind: string): UpgradeTone {
  if (kind === 'agent') {
    return 'blue';
  }
  if (kind === 'plugin') {
    return 'violet';
  }
  return 'grey';
}

export function dependencyText(dependencies: ComponentDependency[] | undefined): string {
  if (dependencies === undefined || dependencies.length === 0) {
    return '未声明';
  }
  return dependencies
    .map((dependency) => {
      const id = textOr(dependency.id);
      if (typeof dependency.ipcMajor === 'number' && Number.isFinite(dependency.ipcMajor)) {
        return `${id}（IPC 主版本 ${dependency.ipcMajor}）`;
      }
      return id;
    })
    .join('、');
}

export function panelCompatibilityMeta(compatible: boolean): { label: string; tone: UpgradeTone } {
  return compatible
    ? { label: '平台与 schema 相容', tone: 'green' }
    : { label: '与当前面板不相容', tone: 'red' };
}

export function upgradeableMeta(upgradeable: boolean): { label: string; tone: UpgradeTone } {
  return upgradeable
    ? { label: '存在可升级候选项', tone: 'green' }
    : { label: '没有可升级项', tone: 'grey' };
}

const STORAGE_KEY = 'gsm.system-upgrade.inspection';
const PENDING_KEY = 'gsm.system-upgrade.upload-pending';

/** 同一文档内通知：后台上传已把回执写入 sessionStorage，挂载中的新页面可立即采用 */
export const INSPECTION_STORED_EVENT = 'gsm:upgrade-inspection-stored';

/** 同一文档内通知：pending 标记已被回执或明确未入队错误清除 */
export const PENDING_CLEARED_EVENT = 'gsm:upgrade-pending-cleared';

function dispatchRecoveryEvent(name: string): void {
  try {
    window.dispatchEvent(new CustomEvent(name));
  } catch {
    // 非浏览器环境或事件不可用时，只影响同页自动恢复
  }
}

/** 刷新后按预检编号恢复查询；隐私模式下不可用，只影响自动恢复 */
export function readStoredInspectionId(): string | undefined {
  try {
    const value = window.sessionStorage.getItem(STORAGE_KEY)?.trim() ?? '';
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

export function storeInspectionId(inspectionID: string): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, inspectionID);
  } catch {
    // 存储被禁用时不影响本次查询，只是刷新后无法自动恢复
  }
  dispatchRecoveryEvent(INSPECTION_STORED_EVENT);
}

export function clearStoredInspectionId(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // 同上：清除失败不阻塞重新选择发行包
  }
}

/**
 * 标记一次正在提交的上传，返回本次尝试的 token。
 * SPA 卸载后请求可能继续，回执也可能丢失；旧尝试完成时不能误清掉新尝试的标记。
 */
export function markUploadPending(): string {
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    window.sessionStorage.setItem(PENDING_KEY, token);
  } catch {
    // 存储被禁用时无法跨页面保留，只能在当前实例内提示
  }
  return token;
}

export function readUploadPending(): boolean {
  try {
    return window.sessionStorage.getItem(PENDING_KEY) !== null;
  } catch {
    return false;
  }
}

/**
 * 仅在收到回执、明确未入队错误或用户明确确认已核对后调用。
 * 带 token 时只清除仍属于该次尝试的标记；不传 token 表示用户确认/已有回执，清除当前标记。
 */
export function clearUploadPending(token?: string): void {
  let removed = false;
  try {
    const current = window.sessionStorage.getItem(PENDING_KEY);
    if (token === undefined || current === null || current === token) {
      window.sessionStorage.removeItem(PENDING_KEY);
      removed = true;
    }
  } catch {
    // 清除失败时保留保守状态，不因此放行重传
    return;
  }
  if (removed) {
    dispatchRecoveryEvent(PENDING_CLEARED_EVENT);
  }
}

/* 面板自升级：确认回执、重试节奏与本地对账记录 */

export interface ApplicationStatusMeta {
  label: string;
  tone: UpgradeTone;
  /** 终态不再轮询；未知状态也停止轮询，改为手动核对 */
  terminal: boolean;
  description: string;
}

/** 回执状态是唯一成功依据：连接恢复、页面能打开都不算结果 */
export function applicationStatusMeta(status: string): ApplicationStatusMeta {
  switch (status) {
    case 'pending':
      return {
        label: '等待执行器回执',
        tone: 'blue',
        terminal: false,
        description: '确认已记录，独立执行器正在切换并重启面板；期间页面可能无法访问。',
      };
    case 'succeeded':
      return {
        label: '升级成功',
        tone: 'green',
        terminal: true,
        description: '新版面板已启动并通过就绪检查。',
      };
    case 'failed':
      return {
        label: '未应用',
        tone: 'red',
        terminal: true,
        description: '本次升级没有应用，原构建保持不变。',
      };
    case 'rolled_back':
      return {
        label: '已回退',
        tone: 'amber',
        terminal: true,
        description: '升级失败，原面板已按原事务恢复。',
      };
    case 'recovery_required':
      return {
        label: '需要本机恢复',
        tone: 'red',
        terminal: true,
        description: '升级结果尚未安全确认，需要在本机安装入口恢复并核对。',
      };
    default: {
      const trimmed = status.trim();
      return {
        label: trimmed === '' ? '未识别状态' : trimmed,
        tone: 'grey',
        terminal: true,
        description: '接口返回了未识别的回执状态，按原值显示，请到本机安装入口核对。',
      };
    }
  }
}

export function isTerminalApplicationStatus(status: string): boolean {
  return applicationStatusMeta(status).terminal;
}

/** 回执轮询节奏：确认后先快读，避免面板重启期间等待过久 */
export const APPLICATION_POLL_MS = 4_000;

/** 连续读取失败的上限；超过后停止自动重试，交给用户手动核对 */
export const APPLICATION_RETRY_MAX = 12;

const APPLICATION_RETRY_DELAYS = [2_000, 3_000, 5_000, 8_000, 13_000, 21_000, 30_000];

/**
 * 第 attempt 次连续失败后等多久再读（从 1 开始）。
 * 返回 undefined 表示已到上限，不再自动重试。
 */
export function applicationRetryDelay(attempt: number): number | undefined {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > APPLICATION_RETRY_MAX) {
    return undefined;
  }
  return APPLICATION_RETRY_DELAYS[Math.min(attempt - 1, APPLICATION_RETRY_DELAYS.length - 1)];
}

export type ApplyFailureOutcome = 'rejected' | 'uncertain';

/**
 * 确认接口的失败分类。只有后端明确未受理的状态才算 rejected；
 * 其余（网络中断、超时、5xx）都可能已经记下确认，必须按原编号核对。
 */
export function classifyApplyStatus(status: number): ApplyFailureOutcome {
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

/** 不可应用时的说明：拒绝原因来自预检 result，不在前端自己推断条件 */
export function applyUnavailableText(reason: string | undefined): string {
  const trimmed = (reason ?? '').trim();
  if (trimmed !== '') {
    return trimmed;
  }
  return '面板没有给出具体原因。可以继续查看预检结果，或重新上传一个通过本机发行公钥验证、且与当前平台和 schema 相符的面板包。';
}

export interface ApplyReconciliation {
  inspectionId: string;
  version: string;
  archiveSha256: string;
  startedAt: number;
}

const APPLY_KEY = 'gsm.system-upgrade.apply';

/**
 * 在发出确认请求之前先写入本次对账记录（同一标签页）。
 * 页面重载或连接中断后，只能按原预检编号读取回执，绝不自动重发确认。
 */
export function storeApplyReconciliation(record: ApplyReconciliation): void {
  try {
    window.sessionStorage.setItem(APPLY_KEY, JSON.stringify(record));
  } catch {
    // 存储被禁用时仍按本次会话内的状态提示，只是重载后无法自动恢复
  }
}

function parseReconciliation(raw: string): ApplyReconciliation | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    const inspectionId = typeof record.inspectionId === 'string' ? record.inspectionId.trim() : '';
    const version = typeof record.version === 'string' ? record.version.trim() : '';
    const archiveSha256 = typeof record.archiveSha256 === 'string' ? record.archiveSha256.trim() : '';
    const startedAt = typeof record.startedAt === 'number' && Number.isFinite(record.startedAt) ? record.startedAt : 0;
    if (inspectionId === '' || archiveSha256 === '') {
      return undefined;
    }
    return { inspectionId, version, archiveSha256, startedAt };
  } catch {
    return undefined;
  }
}

export function readApplyReconciliation(): ApplyReconciliation | undefined {
  try {
    const raw = window.sessionStorage.getItem(APPLY_KEY);
    return raw === null ? undefined : parseReconciliation(raw);
  } catch {
    return undefined;
  }
}

/** 只认与当前预检编号一致的记录，避免把上一次升级当成这次 */
export function readApplyReconciliationFor(inspectionID: string): ApplyReconciliation | undefined {
  const record = readApplyReconciliation();
  return record !== undefined && record.inspectionId === inspectionID ? record : undefined;
}

/** 仅在后端明确没有该编号的确认记录、且用户手动核对过之后才清除 */
export function clearApplyReconciliation(): void {
  try {
    window.sessionStorage.removeItem(APPLY_KEY);
  } catch {
    // 清除失败只会多保留一条本地提示，不影响按编号读取回执
  }
}

/**
 * 校验确认回执的必要字段。缺字段时不能当作成功展示，
 * 也不能据此推断升级结果。
 */
export function parsePanelUpgradeApplication(raw: unknown): PanelUpgradeApplication | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const archiveSha256 = typeof record.archiveSha256 === 'string' ? record.archiveSha256.trim() : '';
  const version = typeof record.version === 'string' ? record.version.trim() : '';
  const status = typeof record.status === 'string' ? record.status.trim() : '';
  if (id === '' || archiveSha256 === '' || status === '') {
    return undefined;
  }
  const message = typeof record.message === 'string' ? record.message : undefined;
  return { id, archiveSha256, version, status, message };
}
