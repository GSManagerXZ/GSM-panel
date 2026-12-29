import {
  createContext,
  useContext,
} from 'react';
import type {
  AssistantInteractionAction,
  AssistantProtocol,
  AssistantSettingsView,
} from '../api/assistant';
import type {
  PendingScenario,
  ScenarioRequest,
  ScenarioSendOutcome,
} from './scenario';
import type { InstanceDetailScopeView } from './instanceContext';
import type {
  ConversationState,
  HistoryDetailView,
  HistorySummaryView,
  SettingsDraft,
  SettingsField,
  SettingsFieldErrors,
} from './model';

export type AssistantSettingsPhase = 'idle' | 'loading' | 'ready' | 'error';
export type AssistantViewMode = 'chat' | 'settings' | 'history' | 'historyDetail';

export interface HistoryListState {
  phase: 'idle' | 'loading' | 'ready' | 'error';
  items: HistorySummaryView[];
  error: string | null;
  refreshing: boolean;
  notice: string | null;
}

export interface HistoryDetailState {
  phase: 'idle' | 'loading' | 'ready' | 'error';
  id: string | null;
  detail: HistoryDetailView | null;
  error: string | null;
  refreshing: boolean;
}

export type HistoryDeleteOutcome =
  | { status: 'deleted'; activeCleared: boolean }
  | { status: 'gone'; activeCleared: boolean }
  | { status: 'conflict'; message: string }
  | { status: 'error'; message: string };

export interface AssistantContextValue {
  open: boolean;
  openPanel: () => void;
  closePanel: () => void;
  togglePanel: () => void;

  viewMode: AssistantViewMode;
  settingsPhase: AssistantSettingsPhase;
  settings: AssistantSettingsView | null;
  settingsError: string | null;
  reloadSettings: () => void;

  beginEditSettings: () => void;
  cancelEditSettings: () => void;
  draft: SettingsDraft;
  setDraftField: (field: SettingsField, value: string) => void;
  setProtocol: (protocol: AssistantProtocol) => void;
  resetRequestUrlToDefault: () => void;
  fieldErrors: SettingsFieldErrors;
  savingSettings: boolean;
  saveError: string | null;
  saveSettings: () => void;

  conversation: ConversationState;
  messageDraft: string;
  setMessageDraft: (value: string) => void;
  sendMessage: () => void;
  /** 手动停止当前处理、自动重试或任务等待：结束本轮自动处理并保留已展示记录；不撤回消息、审批或已提交任务 */
  stopConversation: () => void;
  interact: (action: AssistantInteractionAction, payload?: { value?: string; selected?: string[] }) => void;
  resetConversation: () => void;
  openTaskCenter: () => void;
  flowNotice: string | null;
  /** 新消息因上一请求尚未退出而未受理时的输入区提示；消息已回填草稿，可稍后手动再发，不自动重发 */
  sendNotice: string | null;

  canSend: boolean;
  canReset: boolean;
  /** 是否显示可用的「停止」按钮：处理中/等待重试，且没有交互提交在途 */
  canStop: boolean;
  interactionLocked: boolean;

  fullscreen: boolean;
  toggleFullscreen: () => void;
  exitFullscreen: () => void;

  history: HistoryListState;
  historyDetail: HistoryDetailState;
  openHistory: () => void;
  toggleHistory: () => void;
  reloadHistory: () => void;
  openHistoryDetail: (id: string) => void;
  backToHistoryList: () => void;
  reloadHistoryDetail: () => void;
  deleteHistoryItem: (id: string) => Promise<HistoryDeleteOutcome>;

  /** 点击结构化实例入口：复用面板实例详情导航；只由用户点击触发 */
  openInstanceLink: (instanceId: string) => void;

  // ---------------------------------------------------------------------------
  // 场景入口（实例列表询问 / 控制台选区 / 交给 AI 部署）：共用同一条发送路径
  // ---------------------------------------------------------------------------

  /**
   * 发送一条由界面场景生成的完整初始消息：
   * - 可发送时立即派发，不读取也不覆盖聊天输入框草稿；
   * - 设置未就绪、未配置、助手忙、待交互或上次未完成时保留请求（retained），不自动重发；
   * - 空消息或超过 8000 字节直接拒绝（rejected），不截断。
   */
  sendScenarioRequest: (request: ScenarioRequest) => ScenarioSendOutcome;
  /** 手动发送指定的一条保留场景请求（不会自动触发）；仍不可发送时更新保留原因 */
  sendPendingScenario: (index: number) => ScenarioSendOutcome;
  /** 丢弃指定的一条保留场景请求（不发送） */
  discardPendingScenario: (index: number) => void;
  /** 保留的场景请求队列；恢复、新建对话或保存设置后仍在，直到手动发送或丢弃 */
  pendingScenarios: PendingScenario[];

  // ---------------------------------------------------------------------------
  // 实例详情页默认上下文：只由当前仍占用的详情页写入已授权成功的快照
  // ---------------------------------------------------------------------------

  /** 当前实例详情作用域（只读视图）；离开详情页即为 null */
  instanceDetailScope: InstanceDetailScopeView | null;
  /** 详情页占用作用域并取得令牌；后来者占用会让旧令牌失效 */
  openInstanceDetailScope: (instanceId: string) => number;
  /** 用仍持有的令牌写入或清除已核实快照；旧令牌的写入被忽略 */
  updateInstanceDetailScope: (token: number, snapshot: InstanceDetailScopeView['snapshot']) => void;
  /** 释放自己持有的作用域；已被抢占时不影响新作用域 */
  closeInstanceDetailScope: (token: number) => void;
}

export const AssistantContext = createContext<AssistantContextValue | null>(null);

export function useAssistant(): AssistantContextValue {
  const value = useContext(AssistantContext);
  if (value === null) {
    throw new Error('useAssistant 必须在 AssistantProvider 内使用');
  }
  return value;
}
