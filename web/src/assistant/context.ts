import { createContext, useContext } from 'react';
import type {
  AssistantInteractionAction,
  AssistantProtocol,
  AssistantSettingsView,
} from '../api/assistant';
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
}

export const AssistantContext = createContext<AssistantContextValue | null>(null);

export function useAssistant(): AssistantContextValue {
  const value = useContext(AssistantContext);
  if (value === null) {
    throw new Error('useAssistant 必须在 AssistantProvider 内使用');
  }
  return value;
}
