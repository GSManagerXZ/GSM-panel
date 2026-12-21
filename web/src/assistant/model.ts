/**
 * 内置 AI 助手纯逻辑：设置草稿校验、公网 HTTPS 地址预检、turn 响应运行时校验、
 * 对话/交互状态机与请求体构造。零 React / DOM / Semi 依赖，可用 `node --test` 直接回归。
 *
 * 安全边界：
 * - 审批只认后端返回的 risk 交互及其结构化 target / operation / consequence；
 *   三项缺失时不允许批准。批准/拒绝一旦派发即封存（dispatched），失败也不解锁。
 * - 聊天文本、跳过、普通提交都不能作用于 risk 交互；请求失败后不自动重发。
 */
import type {
  AssistantHistoryEntry,
  AssistantInteraction,
  AssistantInteractionAction,
  AssistantInteractionOption,
  AssistantInteractionTurn,
  AssistantPanelLink,
  AssistantProtocol,
  AssistantSettingsInput,
  AssistantSettingsView,
  AssistantTaskWait,
  AssistantToolActivity,
  AssistantToolStatus,
  AssistantTurnRequest,
  AssistantTurnResponse,
} from '../api/assistant';
import { toolActivityTitle } from './toolLabels.ts';

export interface AssistantProtocolMeta {
  value: AssistantProtocol;
  label: string;
  defaultUrl: string;
}

/** 两种协议与官方默认的完整请求地址；仅作提示与一键填入，用户可改为其他公网 HTTPS 兼容地址 */
export const ASSISTANT_PROTOCOLS: readonly AssistantProtocolMeta[] = [
  {
    value: 'openai',
    label: 'OpenAI Chat Completions',
    defaultUrl: 'https://api.openai.com/v1/chat/completions',
  },
  {
    value: 'anthropic',
    label: 'Anthropic Messages',
    defaultUrl: 'https://api.anthropic.com/v1/messages',
  },
] as const;

export const DEFAULT_REQUEST_URLS: Record<AssistantProtocol, string> = {
  openai: 'https://api.openai.com/v1/chat/completions',
  anthropic: 'https://api.anthropic.com/v1/messages',
};

/** 服务端只给出 retryAfterMs 而未给重试说明时的回退原因（正常会带脱敏的 retryMessage） */
export const DEFAULT_RETRY_MESSAGE = '模型服务暂时不可用。';

/** 单一重试状态：保留脱敏原因与剩余等待毫秒数，界面据此静态给出等待秒数（不做循环倒计时） */
export interface RetryNotice {
  message: string;
  delayMs: number;
}

/** 按 retryAfterMs 上取整为秒，直观显示重试等待；更长的上游等待同样按实际毫秒换算 */
export function retryWaitPhrase(delayMs: number): string {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return '即将自动重试';
  return `约 ${Math.ceil(delayMs / 1000)} 秒后自动重试`;
}

/** 重试等待与脱敏原因合成一行状态，供首步无工具时的状态行和工具进度标题共用 */
export function retryDisplayText(retry: RetryNotice): string {
  return `${retryWaitPhrase(retry.delayMs)} · ${retry.message}`;
}

const TASK_PHASE_LABELS: Record<string, string> = {
  pending: '待执行',
  queued: '待执行',
  running: '执行中',
  savingInstance: '正在登记实例',
};

/** 任务等待阶段的中文标签；后端新增阶段原样显示，不猜测语义 */
export function taskPhaseLabel(phase: string): string {
  return Object.hasOwn(TASK_PHASE_LABELS, phase) ? TASK_PHASE_LABELS[phase] : phase;
}

/** setTimeout 可表示的最大延迟；服务端可能给出长于 5 秒的剩余等待，这里只防止计时器溢出 */
const MAX_RETRY_DELAY_MS = 2_147_483_647;
const MAX_RETRY_MESSAGE_CHARS = 300;
const MAX_TASK_TITLE_CHARS = 160;
const MAX_TASK_PHASE_CHARS = 80;
const MAX_TASK_PROGRESS_CHARS = 300;
const MAX_TASK_ID_CHARS = 128;

export function isAssistantProtocol(value: unknown): value is AssistantProtocol {
  return value === 'openai' || value === 'anthropic';
}

// ---------------------------------------------------------------------------
// 请求地址预检（最终以后端连接时校验为准）
// ---------------------------------------------------------------------------

const PUBLIC_HTTPS_REQUIRED = '请求地址必须是指向公网主机的 https:// 完整地址，不能使用本机、回环或内网地址。';

function normalizeHost(rawHost: string): string {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  return host;
}

function looksLikeIpv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** 非公网 IPv4 字面量：本网、私网、环回、链路本地、CGNAT、文档/基准测试段、组播与保留段 */
function isBlockedIpv4(host: string): boolean {
  const nums = host.split('.').map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (nums.length !== 4 || nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function expandIpv6(host: string): number[] | null {
  if (!host.includes(':')) return null;
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): string[] => (part === '' ? [] : part.split(':'));
  let groups: string[];
  if (halves.length === 1) {
    groups = parse(halves[0]);
    if (groups.length !== 8) return null;
  } else {
    const head = parse(halves[0]);
    const tail = parse(halves[1]);
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
    if (groups.length !== 8) return null;
  }
  const nums = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : Number.NaN));
  return nums.some((n) => Number.isNaN(n)) ? null : nums;
}

/** 非公网 IPv6：未指定、环回、IPv4 映射/兼容、ULA、链路本地、组播、文档段与无法解析的字面量 */
function isBlockedIpv6(host: string): boolean {
  const groups = expandIpv6(host);
  if (groups === null) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (groups.every((g) => g === 0)) return true;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true;
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g6 !== 0)) return true;
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  return false;
}

/** 后端只接受 ASCII 主机名标签（国际化域名须为 Punycode）；这里在提交前先给出同样的提示 */
function isValidDnsName(host: string): boolean {
  if (host === '' || host.length > 253 || host.endsWith('.')) return false;
  for (const label of host.split('.')) {
    if (label.length === 0 || label.length > 63) return false;
    if (label.startsWith('-') || label.endsWith('-')) return false;
    if (!/^[a-z0-9-]+$/.test(label)) return false;
  }
  return true;
}

/**
 * 校验用户填写的请求地址。返回 null 表示通过前端预检。
 * 规则与后端保存配置时的校验对齐：公网 HTTPS、无内嵌凭据、无查询参数或片段、ASCII 主机名；
 * 仅做字面量判断，不解析 DNS，域名最终解析到内网地址的情况由后端在连接时拒绝。
 */
export function validateRequestUrl(raw: string): string | null {
  const value = raw.trim();
  if (value === '') return '请填写请求地址。';
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return '请求地址不能包含空白或控制字符。';
  if (/[^\x20-\x7e]/.test(value)) {
    return '请求地址不能包含中文或其他非 ASCII 字符；国际化域名请使用 Punycode（xn--）形式。';
  }
  if (value.includes('?') || value.includes('#')) return '请求地址不能包含 ? 查询参数或 # 片段。';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return '请求地址不是完整的 URL，请包含 https:// 与主机名。';
  }
  if (url.protocol !== 'https:') return '请求地址必须使用 https://。';
  if (url.username !== '' || url.password !== '') return '请求地址不能包含用户名或密码。';
  if (url.hostname.endsWith('.')) return '请求地址的主机名无效，请去掉末尾的点。';
  const host = normalizeHost(url.hostname);
  if (host === '') return '请求地址缺少主机名。';
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    return PUBLIC_HTTPS_REQUIRED;
  }
  if (host.includes(':')) {
    if (isBlockedIpv6(host)) return PUBLIC_HTTPS_REQUIRED;
    return null;
  }
  if (looksLikeIpv4(host)) {
    if (isBlockedIpv4(host)) return PUBLIC_HTTPS_REQUIRED;
    return null;
  }
  if (!host.includes('.') || !isValidDnsName(host)) {
    return '请求地址的主机名无效；请填写公网域名或公网 IP，国际化域名请使用 Punycode 形式。';
  }
  return null;
}

// ---------------------------------------------------------------------------
// 设置草稿校验
// ---------------------------------------------------------------------------

export interface SettingsDraft {
  protocol: AssistantProtocol;
  requestUrl: string;
  model: string;
  apiKey: string;
}

export type SettingsField = keyof SettingsDraft;
export type SettingsFieldErrors = Partial<Record<SettingsField, string>>;

/** 由已保存视图初始化草稿：密钥永不回填；未配置过的地址给出当前协议官方默认值 */
export function draftFromSettings(view: AssistantSettingsView | null): SettingsDraft {
  const protocol: AssistantProtocol = isAssistantProtocol(view?.protocol) ? view.protocol : 'openai';
  const savedUrl = typeof view?.requestUrl === 'string' ? view.requestUrl.trim() : '';
  return {
    protocol,
    requestUrl: savedUrl !== '' ? (view?.requestUrl ?? savedUrl) : DEFAULT_REQUEST_URLS[protocol],
    model: typeof view?.model === 'string' ? view.model : '',
    apiKey: '',
  };
}

/** 协议或请求地址是否相对已保存配置发生变化（后端要求此时重新填写密钥） */
export function isConnectionChanged(
  saved: AssistantSettingsView | null,
  draft: Pick<SettingsDraft, 'protocol' | 'requestUrl'>,
): boolean {
  if (saved === null || saved.configured !== true) return false;
  if (saved.protocol !== draft.protocol) return true;
  return (saved.requestUrl ?? '').trim() !== draft.requestUrl.trim();
}

/** 本次保存是否必须填写 API 密钥：从未保存过密钥，或协议/地址变化后旧密钥不再适用 */
export function requiresApiKey(
  saved: AssistantSettingsView | null,
  draft: Pick<SettingsDraft, 'protocol' | 'requestUrl'>,
): boolean {
  if (saved === null || saved.hasApiKey !== true) return true;
  if (saved.configured !== true) return false;
  return isConnectionChanged(saved, draft);
}

/** 切换协议时：地址为空或仍为任一官方默认地址就换成新协议的官方默认；自定义地址保留 */
export function applyProtocolChange(draft: SettingsDraft, next: AssistantProtocol): SettingsDraft {
  const current = draft.requestUrl.trim();
  const knownDefaults = Object.values(DEFAULT_REQUEST_URLS);
  const shouldSwapDefault = current === '' || knownDefaults.includes(current);
  return {
    ...draft,
    protocol: next,
    requestUrl: shouldSwapDefault ? DEFAULT_REQUEST_URLS[next] : draft.requestUrl,
  };
}

export type SettingsValidation =
  | { ok: true; payload: AssistantSettingsInput }
  | { ok: false; errors: SettingsFieldErrors };

export function validateSettingsDraft(
  saved: AssistantSettingsView | null,
  draft: SettingsDraft,
): SettingsValidation {
  const errors: SettingsFieldErrors = {};
  if (!isAssistantProtocol(draft.protocol)) {
    errors.protocol = '请选择模型协议。';
  }
  const urlError = validateRequestUrl(draft.requestUrl);
  if (urlError !== null) {
    errors.requestUrl = urlError;
  }
  if (draft.model.trim() === '') {
    errors.model = '请填写模型名称。';
  }
  const apiKey = draft.apiKey.trim();
  if (apiKey === '' && requiresApiKey(saved, draft)) {
    errors.apiKey =
      saved !== null && saved.hasApiKey === true && isConnectionChanged(saved, draft)
        ? '协议或请求地址已变更，请重新填写 API 密钥。'
        : '请填写 API 密钥。';
  }
  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  const payload: AssistantSettingsInput = {
    protocol: draft.protocol,
    requestUrl: draft.requestUrl.trim(),
    model: draft.model.trim(),
  };
  if (apiKey !== '') {
    payload.apiKey = apiKey;
  }
  return { ok: true, payload };
}

/** 设置视图运行时校验：忽略未知字段，只保留契约里写明的类型 */
export function normalizeSettingsView(raw: unknown): AssistantSettingsView {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('助手配置响应格式不正确，无法读取。');
  }
  const record = raw as Record<string, unknown>;
  const view: AssistantSettingsView = {
    configured: record.configured === true,
    hasApiKey: record.hasApiKey === true,
    mcpReady: record.mcpReady === true,
  };
  if (isAssistantProtocol(record.protocol)) view.protocol = record.protocol;
  if (typeof record.requestUrl === 'string') view.requestUrl = record.requestUrl;
  if (typeof record.model === 'string') view.model = record.model;
  return view;
}

// ---------------------------------------------------------------------------
// turn 响应运行时校验
// ---------------------------------------------------------------------------

function normalizeInteraction(raw: unknown): AssistantInteraction | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('助手返回的交互格式不正确，已停止处理，请新建对话。');
  }
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  if (id === '') {
    throw new Error('助手返回的交互缺少编号，已停止处理，请新建对话。');
  }
  const prompt = typeof record.prompt === 'string' ? record.prompt : '';
  if (record.kind === 'input') {
    return { id, kind: 'input', prompt };
  }
  if (record.kind === 'select') {
    const options: AssistantInteractionOption[] = [];
    if (Array.isArray(record.options)) {
      for (const item of record.options) {
        if (typeof item !== 'object' || item === null) continue;
        const entry = item as Record<string, unknown>;
        if (typeof entry.value !== 'string' || entry.value === '') continue;
        const label = typeof entry.label === 'string' && entry.label.trim() !== '' ? entry.label : entry.value;
        options.push({ value: entry.value, label });
      }
    }
    return { id, kind: 'select', prompt, options, multiple: record.multiple === true };
  }
  if (record.kind === 'risk') {
    const interaction: AssistantInteraction = { id, kind: 'risk', prompt };
    if (typeof record.target === 'string') interaction.target = record.target;
    if (typeof record.operation === 'string') interaction.operation = record.operation;
    if (typeof record.consequence === 'string') interaction.consequence = record.consequence;
    if (typeof record.details === 'string' && record.details.trim() !== '') interaction.details = record.details;
    return interaction;
  }
  throw new Error('助手返回了无法识别的交互类型，已停止处理，请新建对话。');
}

const TOOL_STATUSES: ReadonlySet<string> = new Set(['success', 'error', 'waiting', 'skipped', 'rejected']);
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const CONTROL_OR_BIDI_GLOBAL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampText(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : value;
}

function cleanDisplayText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(CONTROL_OR_BIDI_GLOBAL, ' ').replace(/\s+/g, ' ').trim();
  return cleaned === '' ? '' : clampText(cleaned, max);
}

function normalizeToolActivity(raw: unknown): AssistantToolActivity | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string' || typeof raw.status !== 'string') return undefined;
  const id = raw.id.trim();
  const name = raw.name.trim();
  const status = raw.status.trim();
  if (id === '' || name === '' || id.length > 128 || name.length > 128) return undefined;
  if (CONTROL_OR_BIDI.test(id) || CONTROL_OR_BIDI.test(name)) return undefined;
  if (!TOOL_STATUSES.has(status)) return undefined;
  const tool: AssistantToolActivity = { id, name, status: status as AssistantToolStatus };
  // 可选中文标题先清洗再限制长度；为空、非字符串或只有控制字符时省略，由前端回退工具名
  if (typeof raw.title === 'string') {
    const cleaned = raw.title.replace(CONTROL_OR_BIDI_GLOBAL, ' ').replace(/\s+/g, ' ').trim();
    if (cleaned !== '') tool.title = clampText(cleaned, 120);
  }
  return tool;
}

function normalizeToolList(raw: unknown): AssistantToolActivity[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byId = new Map<string, AssistantToolActivity>();
  for (const item of raw) {
    const tool = normalizeToolActivity(item);
    if (tool !== undefined) byId.set(tool.id, tool);
  }
  return byId.size > 0 ? [...byId.values()] : undefined;
}

function normalizePanelLink(raw: unknown): AssistantPanelLink | undefined {
  if (!isRecord(raw) || raw.kind !== 'instance') return undefined;
  if (typeof raw.instanceId !== 'string') return undefined;
  const instanceId = raw.instanceId.trim();
  if (instanceId === '' || instanceId.length > 128 || /[\u0000-\u001f\u007f]/.test(instanceId)) return undefined;
  const rawLabel = typeof raw.label === 'string' ? raw.label.trim() : '';
  const label = clampText(rawLabel === '' ? instanceId : rawLabel, 160);
  const link: AssistantPanelLink = { kind: 'instance', instanceId, label };
  if (typeof raw.nodeName === 'string' && raw.nodeName.trim() !== '') {
    link.nodeName = clampText(raw.nodeName.trim(), 160);
  }
  return link;
}

function linkKey(link: AssistantPanelLink): string {
  return `${link.kind}\u0000${link.instanceId}\u0000${link.nodeName ?? ''}`;
}

function normalizeLinkList(raw: unknown): AssistantPanelLink[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const links: AssistantPanelLink[] = [];
  for (const item of raw) {
    const link = normalizePanelLink(item);
    if (link === undefined) continue;
    const key = linkKey(link);
    if (seen.has(key)) continue;
    seen.add(key);
    links.push(link);
  }
  return links.length > 0 ? links : undefined;
}

/**
 * 等待已批准异步任务的状态：标题、原编号、阶段、可用进度与下次核对间隔缺一不可。
 * 只作为活跃会话的展示状态，不构造任何写入；非法或不完整的 taskWait 直接省略，
 * 不猜测缺失的标题、阶段或核对间隔。
 */
export function normalizeTaskWait(raw: unknown): AssistantTaskWait | undefined {
  if (!isRecord(raw)) return undefined;
  const title = cleanDisplayText(raw.title, MAX_TASK_TITLE_CHARS);
  const phase = cleanDisplayText(raw.phase, MAX_TASK_PHASE_CHARS);
  const requestId = typeof raw.requestId === 'string' ? raw.requestId.trim() : '';
  if (title === '' || phase === '') return undefined;
  if (
    requestId === '' ||
    requestId.length > MAX_TASK_ID_CHARS ||
    CONTROL_OR_BIDI.test(requestId) ||
    /\s/.test(requestId)
  ) {
    return undefined;
  }
  if (typeof raw.pollAfterMs !== 'number' || !Number.isFinite(raw.pollAfterMs) || raw.pollAfterMs < 0) {
    return undefined;
  }
  const task: AssistantTaskWait = {
    title,
    requestId,
    phase,
    pollAfterMs: Math.min(Math.round(raw.pollAfterMs), MAX_RETRY_DELAY_MS),
  };
  const progress = cleanDisplayText(raw.progress, MAX_TASK_PROGRESS_CHARS);
  if (progress !== '') task.progress = progress;
  return task;
}

export function normalizeTurnResponse(raw: unknown): AssistantTurnResponse {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('助手响应不是有效的 JSON 对象，已停止处理，请新建对话。');
  }
  const record = raw as Record<string, unknown>;
  const conversationId = typeof record.conversationId === 'string' ? record.conversationId.trim() : '';
  if (conversationId === '') {
    throw new Error('助手响应缺少对话编号，无法继续本次对话，请新建对话。');
  }
  const response: AssistantTurnResponse = { conversationId };
  if (Array.isArray(record.messages)) {
    const messages = record.messages.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
    if (messages.length > 0) response.messages = messages;
  }
  if (record.continue === true) {
    response.continue = true;
    // 临时失败重试只认 continue=true 响应里的非负有限数值；等待时长按服务端给出的剩余时间遵守
    if (typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs) && record.retryAfterMs >= 0) {
      response.retryAfterMs = Math.min(Math.round(record.retryAfterMs), MAX_RETRY_DELAY_MS);
      if (typeof record.retryMessage === 'string') {
        const cleaned = record.retryMessage.replace(CONTROL_OR_BIDI_GLOBAL, ' ').replace(/\s+/g, ' ').trim();
        if (cleaned !== '') response.retryMessage = clampText(cleaned, MAX_RETRY_MESSAGE_CHARS);
      }
    }
  }
  if (typeof record.notice === 'string' && record.notice.trim() !== '') response.notice = record.notice;
  const tools = normalizeToolList(record.tools);
  if (tools !== undefined) response.tools = tools;
  const links = normalizeLinkList(record.links);
  if (links !== undefined) response.links = links;
  if (typeof record.historyWarning === 'string' && record.historyWarning.trim() !== '') {
    response.historyWarning = record.historyWarning;
  }
  const interaction = normalizeInteraction(record.interaction);
  if (interaction !== undefined) response.interaction = interaction;
  if (response.continue === true && interaction === undefined) {
    const taskWait = normalizeTaskWait(record.taskWait);
    if (taskWait !== undefined) response.taskWait = taskWait;
  }
  return response;
}

/** 是否表示上游临时失败、需要等待后仅续发 continue:true */
export function isRetryResponse(response: AssistantTurnResponse): boolean {
  return response.continue === true && response.retryAfterMs !== undefined;
}

/** 是否表示等待已批准异步任务：必须同时可自动续步且没有待处理交互 */
export function isTaskWaitResponse(response: AssistantTurnResponse): boolean {
  return response.continue === true && response.interaction === undefined && response.taskWait !== undefined;
}

/**
 * 一次响应之后的下一步：
 * - 出现交互立即停下等待用户；
 * - continue=true 且带 retryAfterMs 时先等待服务端给出的时长，再只续发 continue:true；
 * - 否则带 taskWait 时按 pollAfterMs 等待后只续发 continue:true；
 * - 其余 continue=true 立即续发，前端不再设自动续步次数上限；
 * - 否则本轮结束。
 */
export type ContinuePlan =
  | { kind: 'interaction' }
  | { kind: 'retry'; delayMs: number; message: string }
  | { kind: 'taskWait'; delayMs: number; taskWait: AssistantTaskWait }
  | { kind: 'continue' }
  | { kind: 'done' };

export function planAfterResponse(response: AssistantTurnResponse): ContinuePlan {
  if (response.interaction !== undefined) return { kind: 'interaction' };
  if (response.continue !== true) return { kind: 'done' };
  if (response.retryAfterMs !== undefined) {
    return {
      kind: 'retry',
      delayMs: response.retryAfterMs,
      message: response.retryMessage ?? DEFAULT_RETRY_MESSAGE,
    };
  }
  if (response.taskWait !== undefined) {
    return { kind: 'taskWait', delayMs: response.taskWait.pollAfterMs, taskWait: response.taskWait };
  }
  return { kind: 'continue' };
}

/** 高风险审批是否具备可批准的最小信息：编号、对象、操作、影响都非空 */
export function isApprovalReady(interaction: AssistantInteraction): boolean {
  return (
    interaction.kind === 'risk' &&
    interaction.id.trim() !== '' &&
    typeof interaction.target === 'string' &&
    interaction.target.trim() !== '' &&
    typeof interaction.operation === 'string' &&
    interaction.operation.trim() !== '' &&
    typeof interaction.consequence === 'string' &&
    interaction.consequence.trim() !== ''
  );
}

// ---------------------------------------------------------------------------
// 对话状态机
// ---------------------------------------------------------------------------

export type InteractionAction = AssistantInteractionAction;

export interface ChatTextEntry {
  id: number;
  kind: 'user' | 'assistant' | 'notice';
  text: string;
}

/**
 * 一段连续工具调用的可展开组：自动 continue、交互回复后的回执与手动继续中，
 * 没有模型中间文字隔开的新调用并入当前组；同 ID 的 tools 在原位更新，不重复条目。
 */
export interface ChatToolsEntry {
  id: number;
  kind: 'tools';
  tools: AssistantToolActivity[];
}

/** 后端结构化生成的实例入口；只有用户点击才导航 */
export interface ChatLinksEntry {
  id: number;
  kind: 'links';
  links: AssistantPanelLink[];
}

export type ChatEntry = ChatTextEntry | ChatToolsEntry | ChatLinksEntry;

function applyToolUpdate(item: AssistantToolActivity, update: AssistantToolActivity): AssistantToolActivity {
  const next: AssistantToolActivity = { id: item.id, name: update.name, status: update.status };
  const title = update.title ?? item.title;
  if (title !== undefined) next.title = title;
  return next;
}

/**
 * 把一组工具活动合并进对话记录：
 * - 已出现过的工具 ID 一律在原位更新状态/名称/标题，不重复追加；
 * - 新 ID 只在当前连续工具组（toolEntryId）里追加；本轮尚无工具组或刚经过模型中间文字时，
 *   在当前位置新建可展开组，因此连续工具同组、中间文字之后的调用紧随文字。
 */
function mergeToolsIntoTurn(
  entries: ChatEntry[],
  nextEntryId: number,
  toolEntryId: number | null,
  tools: AssistantToolActivity[],
): { entries: ChatEntry[]; nextEntryId: number; toolEntryId: number | null } {
  if (tools.length === 0) return { entries, nextEntryId, toolEntryId };
  let result = entries;
  const fresh: AssistantToolActivity[] = [];
  for (const tool of tools) {
    let updated = false;
    for (let index = 0; index < result.length; index += 1) {
      const entry = result[index];
      if (entry.kind !== 'tools') continue;
      const toolIndex = entry.tools.findIndex((item) => item.id === tool.id);
      if (toolIndex < 0) continue;
      const nextTools = entry.tools.slice();
      nextTools[toolIndex] = applyToolUpdate(entry.tools[toolIndex], tool);
      result = result.slice();
      result[index] = { ...entry, tools: nextTools };
      updated = true;
      break;
    }
    if (updated) continue;
    const freshIndex = fresh.findIndex((item) => item.id === tool.id);
    if (freshIndex >= 0) fresh[freshIndex] = tool;
    else fresh.push(tool);
  }
  if (fresh.length === 0) return { entries: result, nextEntryId, toolEntryId };
  if (toolEntryId !== null) {
    const groupIndex = result.findIndex((entry) => entry.kind === 'tools' && entry.id === toolEntryId);
    if (groupIndex >= 0) {
      const group = result[groupIndex] as ChatToolsEntry;
      const nextEntries = result.slice();
      nextEntries[groupIndex] = { ...group, tools: [...group.tools, ...fresh] };
      return { entries: nextEntries, nextEntryId, toolEntryId };
    }
  }
  const created: ChatToolsEntry = { id: nextEntryId, kind: 'tools', tools: fresh };
  return { entries: [...result, created], nextEntryId: nextEntryId + 1, toolEntryId: created.id };
}

function appendLinks(
  entries: ChatEntry[],
  nextEntryId: number,
  links: AssistantPanelLink[],
): { entries: ChatEntry[]; nextEntryId: number } {
  const known = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== 'links') continue;
    for (const link of entry.links) known.add(linkKey(link));
  }
  const fresh: AssistantPanelLink[] = [];
  for (const link of links) {
    const key = linkKey(link);
    if (known.has(key)) continue;
    known.add(key);
    fresh.push(link);
  }
  if (fresh.length === 0) return { entries, nextEntryId };
  return { entries: [...entries, { id: nextEntryId, kind: 'links', links: fresh }], nextEntryId: nextEntryId + 1 };
}

export interface ConversationState {
  conversationId: string | null;
  entries: ChatEntry[];
  /** 当前待处理的交互；risk 与 input/select 分开呈现 */
  interaction: AssistantInteraction | null;
  /** 已派发的交互动作；成功后随新响应清除，失败时保留以封存该交互 */
  dispatched: { interactionId: string; action: InteractionAction } | null;
  busy: boolean;
  error: string | null;
  nextEntryId: number;
  /** 当前连续工具组编号：同组追加新调用并向界面提供实时状态；新用户消息或模型中间文字后重置 */
  toolEntryId: number | null;
  /** 上游临时失败后正在等待的自动重试说明；非重试等待时为 null，只保留最新一条 */
  retry: RetryNotice | null;
  /** 等待已批准异步任务的状态；只属于当前活跃会话，收到后续不带 taskWait 的响应即清除 */
  taskWait: AssistantTaskWait | null;
  /** 用户手动停止了当前这一轮；保留已展示记录，可直接发送新消息，新响应或新建对话时清除 */
  stopped: boolean;
}

export function initialConversationState(): ConversationState {
  return {
    conversationId: null,
    entries: [],
    interaction: null,
    dispatched: null,
    busy: false,
    error: null,
    nextEntryId: 1,
    toolEntryId: null,
    retry: null,
    taskWait: null,
    stopped: false,
  };
}

export type ConversationAction =
  | { type: 'message'; text: string }
  | { type: 'interact'; action: InteractionAction; value?: string; selected?: string[] }
  | { type: 'response'; response: AssistantTurnResponse }
  | { type: 'fail'; error: string }
  | { type: 'stop' }
  | { type: 'finish' }
  | { type: 'reset' };

export interface InteractionSubmission {
  action: InteractionAction;
  value?: string;
  selected?: string[];
}

/**
 * 核对动作与交互类型是否匹配，并清洗用户输入：
 * - risk 只接受 approve / deny；缺少核实信息的 risk 拒绝 approve；
 * - input 只接受 submit（非空文本）或 skip；select 只接受 submit（选项内的 value）或 skip；
 * - 其它组合（例如对 risk 提交 skip）一律返回 null。
 */
export function resolveInteractionSubmission(
  interaction: AssistantInteraction,
  action: InteractionAction,
  value?: string,
  selected?: string[],
): InteractionSubmission | null {
  if (interaction.kind === 'risk') {
    if (action === 'approve') return isApprovalReady(interaction) ? { action } : null;
    if (action === 'deny') return { action };
    return null;
  }
  if (interaction.kind === 'input') {
    if (action === 'skip') return { action };
    if (action !== 'submit') return null;
    const text = (value ?? '').trim();
    if (text === '') return null;
    return { action, value: text };
  }
  if (action === 'skip') return { action };
  if (action !== 'submit') return null;
  const allowed = new Set((interaction.options ?? []).map((option) => option.value));
  const picked: string[] = [];
  for (const item of Array.isArray(selected) ? selected : []) {
    if (typeof item === 'string' && allowed.has(item) && !picked.includes(item)) {
      picked.push(item);
    }
  }
  const limited = interaction.multiple === true ? picked : picked.slice(0, 1);
  if (limited.length === 0) return null;
  return { action, selected: limited };
}

/** 为当前交互构造 POST /api/v1/assistant/turn 请求体；不可派发时返回 null */
export function buildInteractionRequest(
  state: ConversationState,
  action: InteractionAction,
  value?: string,
  selected?: string[],
): AssistantInteractionTurn | null {
  const interaction = state.interaction;
  if (interaction === null || state.conversationId === null || state.dispatched !== null) {
    return null;
  }
  const submission = resolveInteractionSubmission(interaction, action, value, selected);
  if (submission === null) return null;
  const request: AssistantInteractionTurn = {
    conversationId: state.conversationId,
    interactionId: interaction.id,
    action: submission.action,
  };
  if (submission.value !== undefined) request.value = submission.value;
  if (submission.selected !== undefined) request.selected = submission.selected;
  return request;
}

/**
 * 构造新消息请求：无对话编号时只发 message；同一对话的普通后续消息不带放弃标记；
 * 仅手动停止后的首条新消息带 abandonPending:true，由服务端收束上一轮，不重放旧消息或审批。
 */
export function buildMessageRequest(
  conversationId: string | null,
  text: string,
  abandonPending = false,
): AssistantTurnRequest {
  const message = text.trim();
  if (conversationId === null) return { message };
  return abandonPending ? { conversationId, message, abandonPending: true } : { conversationId, message };
}

export function buildContinueRequest(conversationId: string): AssistantTurnRequest {
  return { conversationId, continue: true };
}

/**
 * 服务端在受理新消息前因上一请求尚未退出而返回的 409：只认「助手仍在处理请求」这一种原因。
 * 其余 409（对话过期、配置或专用凭据失效等）仍按实际原因进入错误恢复流程，不在此重试或回填。
 */
export function isAssistantBusyConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { status?: unknown; reason?: unknown; message?: unknown };
  if (record.status !== 409) return false;
  const detail = `${typeof record.reason === 'string' ? record.reason : ''}\n${typeof record.message === 'string' ? record.message : ''}`;
  return detail.includes('助手仍在处理请求');
}

/** 手动停止时写入对话记录的本地说明：保留原任务编号，明确不取消已提交任务，可直接发送新消息 */
function stopNoticeText(state: {
  conversationId: string | null;
  taskWait: AssistantTaskWait | null;
  retry: RetryNotice | null;
}): string {
  if (state.taskWait !== null) {
    return `已停止自动等待「${state.taskWait.title}」，原操作编号：${state.taskWait.requestId}。助手不会继续自动核对这一轮，也不会取消已提交的任务；可到任务中心按原编号核对，或直接输入新消息。`;
  }
  if (state.retry !== null) {
    return '已停止自动重试。助手不会继续自动处理这一轮，也不会取消已提交的操作或任务；可以直接输入新消息。';
  }
  if (state.conversationId === null) {
    return '已停止等待。首次请求还没有取得对话编号，可以输入新消息开始新对话；服务器可能已经收到原请求并继续处理，停止不会撤回已发送的内容，也不会取消已提交任务。';
  }
  return '已停止当前处理。助手不会继续自动处理这一轮，也不会取消已提交的操作或任务；可以直接输入新消息。';
}

/**
 * 纯状态迁移。每个入口自带守卫：重复点击、错误类型组合、不可用状态都返回原对象。
 * 异步请求的发起与重试不在 reducer 内，由调用方单线程驱动。
 */
export function conversationReducer(state: ConversationState, action: ConversationAction): ConversationState {
  switch (action.type) {
    case 'message': {
      const text = action.text.trim();
      if (text === '' || state.busy || state.interaction !== null || state.error !== null) {
        return state;
      }
      return {
        ...state,
        busy: true,
        dispatched: null,
        toolEntryId: null,
        retry: null,
        taskWait: null,
        stopped: false,
        entries: [...state.entries, { id: state.nextEntryId, kind: 'user', text }],
        nextEntryId: state.nextEntryId + 1,
      };
    }
    case 'interact': {
      if (state.busy || state.interaction === null || state.dispatched !== null) {
        return state;
      }
      const request = buildInteractionRequest(state, action.action, action.value, action.selected);
      if (request === null) return state;
      return {
        ...state,
        busy: true,
        retry: null,
        taskWait: null,
        stopped: false,
        dispatched: { interactionId: request.interactionId, action: request.action },
      };
    }
    case 'response': {
      const { response } = action;
      // 临时失败响应只更新同一个重试状态；不把每次失败堆成 notice / historyWarning 条目
      const retrying = isRetryResponse(response) && response.interaction === undefined;
      let entries = state.entries;
      let nextEntryId = state.nextEntryId;
      let toolEntryId = state.toolEntryId;
      for (const text of response.messages ?? []) {
        entries = [...entries, { id: nextEntryId, kind: 'assistant', text }];
        nextEntryId += 1;
        // 模型中间文字之后的新工具调用另起一组，紧随这段文字的实际时间位置
        toolEntryId = null;
      }
      if (response.tools !== undefined && response.tools.length > 0) {
        const merged = mergeToolsIntoTurn(entries, nextEntryId, toolEntryId, response.tools);
        entries = merged.entries;
        nextEntryId = merged.nextEntryId;
        toolEntryId = merged.toolEntryId;
      }
      if (response.links !== undefined && response.links.length > 0) {
        const merged = appendLinks(entries, nextEntryId, response.links);
        entries = merged.entries;
        nextEntryId = merged.nextEntryId;
      }
      if (!retrying) {
        if (typeof response.notice === 'string' && response.notice.trim() !== '') {
          entries = [...entries, { id: nextEntryId, kind: 'notice', text: response.notice }];
          nextEntryId += 1;
        }
        if (typeof response.historyWarning === 'string' && response.historyWarning.trim() !== '') {
          // 归档失败只作为独立提示，不改变本步业务结果，也不触发重发
          entries = [...entries, { id: nextEntryId, kind: 'notice', text: response.historyWarning }];
          nextEntryId += 1;
        }
      }
      return {
        ...state,
        conversationId: response.conversationId,
        entries,
        nextEntryId,
        toolEntryId,
        interaction: response.interaction ?? null,
        dispatched: null,
        retry: retrying
          ? { message: response.retryMessage ?? DEFAULT_RETRY_MESSAGE, delayMs: response.retryAfterMs ?? 0 }
          : null,
        taskWait: response.taskWait ?? null,
        stopped: false,
        error: null,
      };
    }
    case 'fail': {
      return {
        ...state,
        busy: false,
        retry: null,
        taskWait: null,
        stopped: false,
        error: action.error,
      };
    }
    case 'stop': {
      // 只停止模型/续步请求在途、重试等待或任务等待；交互提交在途（dispatched 非空）时保持原状态，不中断、不重发。
      // 停止只结束本轮浏览器处理：保留已展示的文字与工具组（含各工具状态），清除自动等待，不取消已提交任务。
      if (!canStopConversation(state)) return state;
      const notice: ChatTextEntry = { id: state.nextEntryId, kind: 'notice', text: stopNoticeText(state) };
      return {
        ...state,
        busy: false,
        stopped: true,
        retry: null,
        taskWait: null,
        error: null,
        // 仍保留对话编号；下一条新消息据此在同一对话提交 abandonPending，首次请求未得到编号时只能开始新对话
        entries: [...state.entries, notice],
        nextEntryId: state.nextEntryId + 1,
      };
    }
    case 'finish': {
      if (!state.busy) return state;
      return { ...state, busy: false };
    }
    case 'reset':
      return initialConversationState();
  }
}

/** 当前交互是否已被派发并封存（请求中或失败后都不再允许操作） */
export function isInteractionLocked(state: ConversationState): boolean {
  return (
    state.dispatched !== null &&
    state.interaction !== null &&
    state.dispatched.interactionId === state.interaction.id
  );
}

/** 审批提交在途时禁止重置对话；普通消息/交互请求在途时允许新建对话并丢弃迟到响应 */
export function canResetConversation(state: ConversationState): boolean {
  return !(state.busy && state.dispatched !== null && state.interaction?.kind === 'risk');
}

/**
 * 可否停止当前等待：模型/继续请求在途或重试等待中（busy）且没有交互提交在途。
 * 审批、回复、跳过一旦派发即封存（dispatched 非空），界面不提供停止，避免中断或重复发送。
 */
export function canStopConversation(state: ConversationState): boolean {
  return state.busy && state.dispatched === null && state.interaction === null;
}

/**
 * 是否允许发送新的聊天消息：不代替交互回复，不在处理中、错误或未就绪状态下发送；
 * 手动停止后 busy 为假，可直接在当前对话发送新消息。
 */
export function canSendMessage(state: ConversationState, mcpReady: boolean): boolean {
  return (
    mcpReady &&
    !state.busy &&
    state.interaction === null &&
    state.error === null
  );
}

// ---------------------------------------------------------------------------
// 工具进度展示：一次用户轮次一个标题，状态只反映真实调用与当前等待，不伪报成功
// ---------------------------------------------------------------------------

export type ToolTone = 'green' | 'red' | 'amber' | 'grey' | 'orange' | 'blue';

export interface ToolStatusView {
  label: string;
  tone: ToolTone;
}

const ACTIVE_TOOL_STATUS_VIEWS: Record<AssistantToolStatus, ToolStatusView> = {
  success: { label: '调用成功', tone: 'green' },
  error: { label: '调用未成功', tone: 'red' },
  waiting: { label: '等待你的处理', tone: 'amber' },
  skipped: { label: '已跳过', tone: 'grey' },
  rejected: { label: '已拒绝', tone: 'orange' },
};

/** 历史归档：当时等待处理的工具不可继续操作，不显示成仍在等待；其余状态保持真实结果 */
const UNKNOWN_TOOL_STATUS_VIEW: ToolStatusView = { label: '状态未知', tone: 'grey' };

/**
 * waiting 工具的展示口径：
 * - pending：当前轮次正等待用户处理（amber）；
 * - task：正在等待已批准任务（blue）；
 * - stopped：用户刚手动停止这一轮（grey，等待已停止，不暗示任务被取消）；
 * - static：非当前实时工具组或历史归档（grey，当时等待处理，不再提示待审批或处理中）。
 */
export type ToolWaitingMode = 'pending' | 'task' | 'stopped' | 'static';

const WAITING_VIEWS: Record<ToolWaitingMode, ToolStatusView> = {
  pending: { label: '等待你的处理', tone: 'amber' },
  task: { label: '等待任务', tone: 'blue' },
  stopped: { label: '等待已停止', tone: 'grey' },
  static: { label: '当时等待处理', tone: 'grey' },
};

const WAITING_COUNT_LABELS: Record<ToolWaitingMode, string> = {
  pending: '等待处理',
  task: '等待任务',
  stopped: '等待已停止',
  static: '当时等待处理',
};

/** 由只读与实时状态判断 waiting 的展示口径；活跃对话中 live 为 null 表示该组已不是当前工具组，与归档同样静态展示 */
export function toolWaitingMode(readOnly: boolean, live: ToolProgressLive | null): ToolWaitingMode {
  if (readOnly) return 'static';
  if (live === null) return 'static';
  if (live.interaction !== null) return 'pending';
  if (live.stopped && !live.busy) return 'stopped';
  if (live.busy && live.taskWait != null) return 'task';
  return 'pending';
}

export function toolStatusView(status: string, waiting: ToolWaitingMode = 'pending'): ToolStatusView {
  if (status === 'waiting') return WAITING_VIEWS[waiting];
  return Object.hasOwn(ACTIVE_TOOL_STATUS_VIEWS, status)
    ? ACTIVE_TOOL_STATUS_VIEWS[status as AssistantToolStatus]
    : UNKNOWN_TOOL_STATUS_VIEW;
}

export type ToolProgressIcon =
  | 'running'
  | 'retry'
  | 'taskWait'
  | 'waiting'
  | 'success'
  | 'error'
  | 'rejected'
  | 'stopped'
  | 'skipped';

export interface ToolProgressStatusView extends ToolStatusView {
  icon: ToolProgressIcon;
}

/** 仅活跃对话中当前用户轮次传入的实时状态；历史只读视图不传 */
export interface ToolProgressLive {
  busy: boolean;
  stopped: boolean;
  error: string | null;
  retry: RetryNotice | null;
  interaction: AssistantInteraction | null;
  /** 活跃会话正在等待已批准异步任务时为非空；历史或旧调用可省略 */
  taskWait?: AssistantTaskWait | null;
}

export interface ToolProgressView {
  /** 最近一次真实工具调用的中文标题；全为未执行的 skipped 时取最后一项 */
  title: string;
  status: ToolProgressStatusView;
  /** 数量与各状态分布，例如「共 3 次调用 · 调用成功 2 · 调用未成功 1」 */
  counts: string;
  /** 临时失败正在重试时的脱敏说明；否则为 null */
  retryMessage: string | null;
}

function toolProgressTitle(tools: AssistantToolActivity[]): string {
  for (let index = tools.length - 1; index >= 0; index -= 1) {
    if (tools[index].status !== 'skipped') return toolActivityTitle(tools[index]);
  }
  const last = tools[tools.length - 1];
  return last === undefined ? '工具调用' : toolActivityTitle(last);
}

export function toolProgressView(
  tools: AssistantToolActivity[],
  options: { readOnly?: boolean; live?: ToolProgressLive | null } = {},
): ToolProgressView {
  const readOnly = options.readOnly === true;
  const live = readOnly ? null : (options.live ?? null);
  const waiting = toolWaitingMode(readOnly, live);
  const counts = { success: 0, error: 0, waiting: 0, skipped: 0, rejected: 0 };
  for (const tool of tools) {
    if (Object.hasOwn(counts, tool.status)) counts[tool.status] += 1;
  }
  const total = tools.length;
  let countsText = `共 ${total} 次调用`;
  if (total > 0 && counts.success !== total) {
    const parts: string[] = [];
    if (counts.success > 0) parts.push(`调用成功 ${counts.success}`);
    if (counts.error > 0) parts.push(`调用未成功 ${counts.error}`);
    if (counts.waiting > 0) {
      parts.push(`${WAITING_COUNT_LABELS[waiting]} ${counts.waiting}`);
    }
    if (counts.rejected > 0) parts.push(`已拒绝 ${counts.rejected}`);
    if (counts.skipped > 0) parts.push(`已跳过 ${counts.skipped}`);
    if (parts.length > 0) countsText += ` · ${parts.join(' · ')}`;
  }

  let status: ToolProgressStatusView;
  if (live !== null && live.busy) {
    status =
      live.retry !== null
        ? { icon: 'retry', label: '等待重试', tone: 'amber' }
        : waiting === 'task'
          ? { icon: 'taskWait', label: '等待中', tone: 'blue' }
          : { icon: 'running', label: '处理中', tone: 'blue' };
  } else if (live !== null && live.stopped) {
    // 停止优先于上一次工具结果：即使上一步调用成功，也不能把已取消的等待说成成功
    status = { icon: 'stopped', label: '已停止', tone: 'grey' };
  } else if (live !== null && live.error !== null) {
    status = { icon: 'error', label: '未完成', tone: 'red' };
  } else if (live !== null && live.interaction !== null) {
    status = { icon: 'waiting', label: '等待你的处理', tone: 'amber' };
  } else if (counts.waiting > 0) {
    status =
      waiting === 'static'
        ? { icon: 'waiting', label: '当时等待处理', tone: 'grey' }
        : { icon: 'waiting', label: '等待你的处理', tone: 'amber' };
  } else if (counts.error > 0) {
    status = {
      icon: 'error',
      label: counts.success + counts.rejected > 0 ? '部分调用未成功' : '调用未成功',
      tone: 'red',
    };
  } else if (counts.rejected > 0) {
    status = {
      icon: 'rejected',
      label: counts.success > 0 ? '部分调用被拒绝' : '已拒绝',
      tone: 'orange',
    };
  } else if (counts.success > 0) {
    status = { icon: 'success', label: '调用成功', tone: 'green' };
  } else {
    status = { icon: 'skipped', label: '已跳过', tone: 'grey' };
  }

  return {
    title: toolProgressTitle(tools),
    status,
    counts: countsText,
    retryMessage: live !== null && live.busy && live.retry !== null ? retryDisplayText(live.retry) : null,
  };
}

// ---------------------------------------------------------------------------
// 单线程轮次驱动：自动续发不设上限，临时失败延迟后只续发 continue:true，停止后不再派发
// ---------------------------------------------------------------------------

export interface AssistantTurnRunner {
  initialRequest: AssistantTurnRequest;
  signal: AbortSignal;
  /** 本次运行是否仍属于当前对话代次（新建对话、保存配置或卸载后返回 false） */
  isActive: () => boolean;
  callTurn: (request: AssistantTurnRequest, signal: AbortSignal) => Promise<unknown>;
  wait: (delayMs: number, signal: AbortSignal) => Promise<boolean>;
  dispatch: (action: ConversationAction) => void;
  /**
   * 调用方就地处理请求失败（例如受理竞争 409：回滚并回填草稿、提示稍后手动再发）。
   * 返回 true 表示已处理，不再记为对话失败，也不自动重发；返回 false 或未提供时按原流程进入错误态。
   */
  recover?: (error: unknown) => boolean;
}

/** 等待服务端给出的重试间隔；signal 中止时立即结束并返回 false（取消等待，不再续发） */
export function waitForRetry(delayMs: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      resolve(false);
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, delayMs));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 驱动一次用户动作（新消息、继续或交互回执）下的全部网络步骤：
 * - 响应 continue=true 时继续：有 retryAfterMs 按重试间隔等待，否则有 taskWait 按 pollAfterMs 等待，
 *   随后一律只发送 { conversationId, continue:true }，不重新发送原消息、审批或交互回复；自动续步不设次数上限；
 * - 只有交互出现、本轮正常结束、请求失败或 signal 中止才停下；
 * - signal 中止（用户停止、新建对话、保存配置、卸载）后不再派发任何后续请求，也不把中止记为失败；
 * - 只有首个请求的调用失败可由调用方 recover 就地处理（如受理竞争 409），响应解析错误与后续续步失败仍记为失败；
 * - 临时失败与任务等待各自写入 reducer 的 retry / taskWait 状态，原位更新，不追加堆叠提示。
 */
export async function runAssistantTurn(runner: AssistantTurnRunner): Promise<void> {
  let request = runner.initialRequest;
  try {
    for (;;) {
      if (runner.signal.aborted || !runner.isActive()) return;
      let raw: unknown;
      try {
        raw = await runner.callTurn(request, runner.signal);
      } catch (error) {
        if (runner.signal.aborted || !runner.isActive()) return;
        if (request === runner.initialRequest && runner.recover !== undefined && runner.recover(error) === true) {
          return;
        }
        throw error;
      }
      if (runner.signal.aborted || !runner.isActive()) return;
      const response = normalizeTurnResponse(raw);
      const plan = planAfterResponse(response);
      runner.dispatch({ type: 'response', response });
      if (plan.kind === 'interaction' || plan.kind === 'done') return;
      if (plan.kind === 'retry' || plan.kind === 'taskWait') {
        const waited = await runner.wait(plan.delayMs, runner.signal);
        if (!waited || runner.signal.aborted || !runner.isActive()) return;
      }
      request = buildContinueRequest(response.conversationId);
    }
  } catch (error) {
    if (runner.signal.aborted || !runner.isActive()) return;
    runner.dispatch({ type: 'fail', error: error instanceof Error ? error.message : String(error) });
  }
}

// ---------------------------------------------------------------------------
// 历史对话（只读归档）：响应校验与转换为展示条目
// ---------------------------------------------------------------------------

export interface HistorySummaryView {
  id: string;
  title: string;
  updatedAt: string;
}

export interface HistoryDetailView extends HistorySummaryView {
  entries: AssistantHistoryEntry[];
}

function normalizeHistoryTitle(raw: unknown): string {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : '未命名对话';
}

function normalizeHistoryTime(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

export function normalizeHistoryList(raw: unknown): HistorySummaryView[] {
  if (!isRecord(raw) || !Array.isArray(raw.conversations)) {
    throw new Error('历史对话列表响应格式不正确，无法读取。');
  }
  const seen = new Set<string>();
  const list: HistorySummaryView[] = [];
  for (const item of raw.conversations) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    list.push({ id, title: normalizeHistoryTitle(item.title), updatedAt: normalizeHistoryTime(item.updatedAt) });
  }
  return list;
}

export function normalizeHistoryDetail(raw: unknown): HistoryDetailView {
  if (!isRecord(raw)) {
    throw new Error('历史对话响应格式不正确，无法读取。');
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (id === '') {
    throw new Error('历史对话响应缺少对话编号，无法读取。');
  }
  if (raw.entries !== undefined && !Array.isArray(raw.entries)) {
    throw new Error('历史对话内容格式不正确，无法读取。');
  }
  const entries: AssistantHistoryEntry[] = [];
  for (const item of Array.isArray(raw.entries) ? raw.entries : []) {
    if (!isRecord(item)) continue;
    const entry: AssistantHistoryEntry = {};
    if (typeof item.userMessage === 'string' && item.userMessage.trim() !== '') entry.userMessage = item.userMessage;
    if (Array.isArray(item.messages)) {
      const messages = item.messages.filter((message): message is string => typeof message === 'string' && message.trim() !== '');
      if (messages.length > 0) entry.messages = messages;
    }
    const tools = normalizeToolList(item.tools);
    if (tools !== undefined) entry.tools = tools;
    const links = normalizeLinkList(item.links);
    if (links !== undefined) entry.links = links;
    if (typeof item.notice === 'string' && item.notice.trim() !== '') entry.notice = item.notice;
    if (Object.keys(entry).length > 0) entries.push(entry);
  }
  return { id, title: normalizeHistoryTitle(raw.title), updatedAt: normalizeHistoryTime(raw.updatedAt), entries };
}

/**
 * 把历史的增量条目展开为与活跃对话相同的展示条目：
 * - 每次出现 userMessage 视为新的用户轮次，模型中间文字也结束上一段连续工具；
 *   连续工具收在同一可展开组，中间文字之后的新调用紧随文字条目；
 * - 同 ID 工具在原组原位覆盖状态/标题，旧归档没有 title 时由界面按工具名回退；
 * - 重复链接只保留第一次出现的入口，旧归档与只读视图无需迁移。
 */
export function historyDetailToEntries(detail: HistoryDetailView): ChatEntry[] {
  let entries: ChatEntry[] = [];
  let nextEntryId = 1;
  let toolEntryId: number | null = null;
  for (const item of detail.entries) {
    if (typeof item.userMessage === 'string' && item.userMessage.trim() !== '') {
      toolEntryId = null;
      entries = [...entries, { id: nextEntryId, kind: 'user', text: item.userMessage }];
      nextEntryId += 1;
    }
    for (const text of item.messages ?? []) {
      if (text.trim() === '') continue;
      entries = [...entries, { id: nextEntryId, kind: 'assistant', text }];
      nextEntryId += 1;
      toolEntryId = null;
    }
    if (item.tools !== undefined && item.tools.length > 0) {
      const merged = mergeToolsIntoTurn(entries, nextEntryId, toolEntryId, item.tools);
      entries = merged.entries;
      nextEntryId = merged.nextEntryId;
      toolEntryId = merged.toolEntryId;
    }
    if (item.links !== undefined && item.links.length > 0) {
      const merged = appendLinks(entries, nextEntryId, item.links);
      entries = merged.entries;
      nextEntryId = merged.nextEntryId;
    }
    if (typeof item.notice === 'string' && item.notice.trim() !== '') {
      entries = [...entries, { id: nextEntryId, kind: 'notice', text: item.notice }];
      nextEntryId += 1;
    }
  }
  return entries;
}

/**
 * 删除历史成功后的活跃对话处理：被删的正是当前对话时立即清空（含待处理交互），
 * 使界面不能再对该审批操作；后端归档的删除不撤回已派发的实例操作。
 */
export function reconcileAfterHistoryDelete(
  state: ConversationState,
  deletedId: string,
): { state: ConversationState; activeCleared: boolean } {
  if (state.conversationId === null || state.conversationId !== deletedId) {
    return { state, activeCleared: false };
  }
  return { state: initialConversationState(), activeCleared: true };
}
