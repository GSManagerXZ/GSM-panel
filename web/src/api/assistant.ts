/**
 * 内置 AI 助手接口（仅登录后的浏览器会话可用，同源 Cookie）。
 * - GET  /api/v1/assistant/settings：读取当前账号的助手配置视图（不含密钥明文）
 * - PUT  /api/v1/assistant/settings：保存协议、完整请求地址、模型；apiKey 留空表示保留已保存密钥
 * - POST /api/v1/assistant/turn：发送消息、自动续步，或回复 input / select / risk 交互
 * - GET  /api/v1/assistant/history：当前账号最近保存的历史对话摘要（按最近更新排序）
 * - GET  /api/v1/assistant/history/{id}：一条历史对话的只读内容
 * - DELETE /api/v1/assistant/history/{id}：逐条删除；账号有助手请求在途时返回 409，可稍后重试
 * 通用错误体为 { error: string }，由 requestJson 统一整理为可展示的原因。
 */
import { requestJson } from './http';

export type AssistantProtocol = 'openai' | 'anthropic';

export interface AssistantSettingsView {
  configured: boolean;
  protocol?: AssistantProtocol;
  requestUrl?: string;
  model?: string;
  hasApiKey: boolean;
  mcpReady: boolean;
}

export interface AssistantSettingsInput {
  protocol: AssistantProtocol;
  requestUrl: string;
  model: string;
  /** 仅在用户填写时出现；留空时省略字段，由后端保留原密钥 */
  apiKey?: string;
}

export interface AssistantInteractionOption {
  value: string;
  label: string;
}

export interface AssistantInteraction {
  id: string;
  kind: 'input' | 'select' | 'risk';
  prompt: string;
  options?: AssistantInteractionOption[];
  multiple?: boolean;
  target?: string;
  operation?: string;
  consequence?: string;
  /** 风险交互：面板后端核实并固定的本次操作请求预览（JSON 文本，可能多行），只作纯文本展示 */
  details?: string;
}

export type AssistantToolStatus = 'success' | 'error' | 'waiting' | 'skipped' | 'rejected';

/** 模型调用工具的活动记录；同 ID 为状态更新，不含工具参数原文与回执 */
export interface AssistantToolActivity {
  id: string;
  name: string;
  status: AssistantToolStatus;
  /** 面板后端按实际调用给出的可选中文标题（纯文本）；旧归档没有此字段时由前端工具名回退 */
  title?: string;
}

/** 面板后端从已核实结果生成的结构化入口；仅支持实例详情 */
export interface AssistantPanelLink {
  kind: 'instance';
  instanceId: string;
  label: string;
  nodeName?: string;
}

/** 后端等待已批准异步任务时的活跃会话状态；只在 continue=true 且无交互的响应上出现 */
export interface AssistantTaskWait {
  /** 面板后端按实际已批准操作给出的中文任务标题 */
  title: string;
  /** 原操作编号；前端只用于展示与核对，不据此构造新的写入请求 */
  requestId: string;
  /** 后端当前阶段原始值（如 pending / running） */
  phase: string;
  /** 可用进度（例如当前阶段文本与字节数）；没有可用进度时省略 */
  progress?: string;
  /** 距下次只读核对的毫秒数 */
  pollAfterMs: number;
}

export interface AssistantTurnResponse {
  conversationId: string;
  messages?: string[];
  tools?: AssistantToolActivity[];
  links?: AssistantPanelLink[];
  continue?: boolean;
  /**
   * 上游临时失败：等待 retryAfterMs 后只续发 { conversationId, continue: true }，不重发原消息或审批。
   * 只与 continue=true 同时出现；数值为服务端计算的等待毫秒数，可长于 5 秒。
   */
  retryAfterMs?: number;
  /** 与 retryAfterMs 配套的脱敏阶段/状态/原因，仅在等待重试时作为单一状态显示 */
  retryMessage?: string;
  /**
   * 等待已批准异步任务：只与 continue=true 且无 interaction 的响应同时出现。
   * 等待 pollAfterMs 后只续发原会话的 { conversationId, continue: true }，不重发消息或审批。
   */
  taskWait?: AssistantTaskWait;
  interaction?: AssistantInteraction;
  /** 当步非致命提示 */
  notice?: string;
  /** 归档失败等与业务结果独立的提示；不表示操作失败，也不应因此重发 */
  historyWarning?: string;
}

export interface AssistantHistorySummary {
  id: string;
  title: string;
  updatedAt: string;
}

/** 历史条目按发生顺序增量保存；tools 中同 ID 为状态更新 */
export interface AssistantHistoryEntry {
  userMessage?: string;
  messages?: string[];
  tools?: AssistantToolActivity[];
  links?: AssistantPanelLink[];
  notice?: string;
}

export interface AssistantHistoryDetail extends AssistantHistorySummary {
  entries: AssistantHistoryEntry[];
}

export type AssistantInteractionAction = 'submit' | 'skip' | 'approve' | 'deny';

/** 新对话：省略 conversationId */
export interface AssistantNewMessageTurn {
  message: string;
}

export interface AssistantMessageTurn {
  conversationId: string;
  message: string;
  /**
   * 仅用于手动停止后的首条新消息：在同一会话内结束上一轮尚未完成的助手续步与待处理交互，
   * 不重放旧问题、审批或写入，也不取消已提交任务。新对话首条消息不携带该字段。
   */
  abandonPending?: true;
}

export interface AssistantContinueTurn {
  conversationId: string;
  continue: true;
}

export interface AssistantInteractionTurn {
  conversationId: string;
  interactionId: string;
  action: AssistantInteractionAction;
  value?: string;
  selected?: string[];
}

export type AssistantTurnRequest =
  | AssistantNewMessageTurn
  | AssistantMessageTurn
  | AssistantContinueTurn
  | AssistantInteractionTurn;

const SETTINGS_TIMEOUT_MS = 20_000;
/** 模型与工具多步处理可能较慢；单次请求仍保留 120 秒超时，不设自动续步次数上限 */
const TURN_TIMEOUT_MS = 120_000;
const HISTORY_TIMEOUT_MS = 20_000;

function historyPath(id: string): string {
  return `/api/v1/assistant/history/${encodeURIComponent(id)}`;
}

export const assistantApi = {
  getSettings: (signal?: AbortSignal) =>
    requestJson<unknown>('/api/v1/assistant/settings', {
      silent: true,
      timeoutMs: SETTINGS_TIMEOUT_MS,
      signal,
    }),
  saveSettings: (input: AssistantSettingsInput) =>
    requestJson<unknown>('/api/v1/assistant/settings', {
      method: 'PUT',
      body: JSON.stringify(input),
      silent: true,
      timeoutMs: SETTINGS_TIMEOUT_MS,
    }),
  turn: (body: AssistantTurnRequest, signal?: AbortSignal) =>
    requestJson<unknown>('/api/v1/assistant/turn', {
      method: 'POST',
      body: JSON.stringify(body),
      silent: true,
      timeoutMs: TURN_TIMEOUT_MS,
      signal,
    }),
  listHistory: (signal?: AbortSignal) =>
    requestJson<unknown>('/api/v1/assistant/history', {
      silent: true,
      timeoutMs: HISTORY_TIMEOUT_MS,
      signal,
    }),
  getHistory: (id: string, signal?: AbortSignal) =>
    requestJson<unknown>(historyPath(id), {
      silent: true,
      timeoutMs: HISTORY_TIMEOUT_MS,
      signal,
    }),
  deleteHistory: (id: string) =>
    requestJson<void>(historyPath(id), {
      method: 'DELETE',
      silent: true,
      timeoutMs: HISTORY_TIMEOUT_MS,
    }),
};
