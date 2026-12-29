import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  assistantApi,
  type AssistantInteractionAction,
  type AssistantProtocol,
  type AssistantSettingsView,
  type AssistantTurnRequest,
} from '../api/assistant';
import { ApiError } from '../api/http';
import { messageOf } from '../lib/format';
import { showToastNotice } from '../lib/notify';
import { useAsyncTasks } from '../tasks/AsyncTasksProvider';
import {
  AssistantContext,
  type AssistantContextValue,
  type AssistantSettingsPhase,
  type AssistantViewMode,
  type HistoryDeleteOutcome,
  type HistoryDetailState,
  type HistoryListState,
} from './context';
import {
  DEFAULT_REQUEST_URLS,
  applyProtocolChange,
  buildInteractionRequest,
  buildMessageRequest,
  canResetConversation,
  canSendMessage,
  canStopConversation,
  conversationReducer,
  draftFromSettings,
  initialConversationState,
  isAssistantBusyConflict,
  isInteractionLocked,
  normalizeHistoryDetail,
  normalizeHistoryList,
  normalizeSettingsView,
  reconcileAfterHistoryDelete,
  runAssistantTurn,
  validateSettingsDraft,
  waitForRetry,
  type ConversationState,
  type ConversationAction,
  type SettingsDraft,
  type SettingsField,
  type SettingsFieldErrors,
} from './model';
import { AssistantDock } from './AssistantDock';
import {
  discardPendingAt,
  enqueuePendingScenario,
  measureScenarioMessage,
  removePendingScenario,
  scenarioByteLength,
  scenarioBlock,
  scenarioBlockNotice,
  type PendingScenario,
  type ScenarioInstanceRef,
  type ScenarioRequest,
  type ScenarioSendOutcome,
} from './scenario';
import {
  activeInstanceDetailMessage,
  closeInstanceDetailScope,
  instanceDetailScopeView,
  openInstanceDetailScope,
  updateInstanceDetailScope,
  type InstanceDetailScope,
} from './instanceContext';

const EMPTY_HISTORY_LIST: HistoryListState = {
  phase: 'idle',
  items: [],
  error: null,
  refreshing: false,
  notice: null,
};

const EMPTY_HISTORY_DETAIL: HistoryDetailState = {
  phase: 'idle',
  id: null,
  detail: null,
  error: null,
  refreshing: false,
};

/**
 * 登录后的 AI 助手状态中心：只存在于已认证分支的内存中。
 * - 页面导航不会卸载本 Provider，因此开关、对话、待处理交互、审批封存、草稿都保留；
 * - 退出登录或切换账号时 SessionGate 卸载本 Provider，所有状态随之丢弃，不写任何浏览器存储；
 * - API 密钥只存在于设置草稿内存，保存成功后立即清空输入；
 * - 历史视图只读取当前账号的归档，与活跃对话状态分开保存；迟到的历史响应按请求票号丢弃。
 */
export function AssistantProvider({
  children,
  dockVisible = true,
  onOpenInstance,
}: {
  children: ReactNode;
  /** 个人中心可关闭右下角常驻入口；关闭不卸载配置、历史与当前对话状态 */
  dockVisible?: boolean;
  /** 复用面板的实例详情导航（与实例列表进入同一入口） */
  onOpenInstance: (instanceId: string) => void;
}) {
  const { openDrawer } = useAsyncTasks();

  const [open, setOpen] = useState(false);
  const [viewMode, setViewMode] = useState<AssistantViewMode>('chat');
  const [fullscreen, setFullscreen] = useState(false);
  const [settingsPhase, setSettingsPhase] = useState<AssistantSettingsPhase>('idle');
  const [settings, setSettings] = useState<AssistantSettingsView | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [draft, setDraft] = useState<SettingsDraft>(() => draftFromSettings(null));
  const [fieldErrors, setFieldErrors] = useState<SettingsFieldErrors>({});
  const [savingSettings, setSavingSettings] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [conversation, setConversation] = useState<ConversationState>(() => initialConversationState());
  const [messageDraft, setMessageDraft] = useState('');
  const [flowNotice, setFlowNotice] = useState<string | null>(null);
  const [sendNotice, setSendNotice] = useState<string | null>(null);
  /** 场景入口未能立即发送的请求队列：手动发送或丢弃前一直保留，不自动重发 */
  const [pendingScenarios, setPendingScenarios] = useState<PendingScenario[]>([]);
  /** 实例详情页的默认上下文作用域；离开详情页或被后来者占用后失效 */
  const [detailScope, setDetailScope] = useState<InstanceDetailScope | null>(null);
  const [history, setHistory] = useState<HistoryListState>(EMPTY_HISTORY_LIST);
  const [historyDetail, setHistoryDetail] = useState<HistoryDetailState>(EMPTY_HISTORY_DETAIL);

  const mountedRef = useRef(true);
  const settingsRef = useRef<AssistantSettingsView | null>(null);
  const settingsPhaseRef = useRef<AssistantSettingsPhase>('idle');
  const conversationRef = useRef(conversation);
  const pendingScenariosRef = useRef<PendingScenario[]>([]);
  const detailScopeRef = useRef<InstanceDetailScope | null>(null);
  const detailScopeTokenRef = useRef(0);
  /** 正在作为初始消息派发的场景请求；用于重复点击去重与失败后放回保留队列 */
  const scenarioInFlightRef = useRef<{ token: number; text: string } | null>(null);
  const scenarioTicketRef = useRef(0);
  /** 对话代次：手动新建、设置保存成功或卸载时递增；迟到的旧响应按代次丢弃 */
  const generationRef = useRef(0);
  /** 同步防重入锁：请求在途时禁止再次派发消息、继续或交互动作 */
  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const settingsLoadRef = useRef(0);
  const settingsSaveRef = useRef(false);
  const historyLoadRef = useRef(0);
  const historyAbortRef = useRef<AbortController | null>(null);
  const historyDetailLoadRef = useRef(0);
  const historyDetailAbortRef = useRef<AbortController | null>(null);
  const detailIdRef = useRef<string | null>(null);
  const deleteInFlightRef = useRef(false);
  /** 用户通过结构化实例入口导航时，关闭助手后不要把焦点从目标页标题抢回 FAB */
  const skipDockFocusRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
      historyLoadRef.current += 1;
      historyAbortRef.current?.abort();
      historyAbortRef.current = null;
      historyDetailLoadRef.current += 1;
      historyDetailAbortRef.current?.abort();
      historyDetailAbortRef.current = null;
      deleteInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!dockVisible) {
      setOpen(false);
      setFullscreen(false);
    }
  }, [dockVisible]);

  const commitConversation = useCallback((next: ConversationState) => {
    conversationRef.current = next;
    setConversation(next);
  }, []);

  const commitPendingScenarios = useCallback((next: PendingScenario[]) => {
    pendingScenariosRef.current = next;
    setPendingScenarios(next);
  }, []);

  const commitDetailScope = useCallback((next: InstanceDetailScope | null) => {
    detailScopeRef.current = next;
    setDetailScope(next);
  }, []);

  const commitSettingsPhase = useCallback((phase: AssistantSettingsPhase) => {
    settingsPhaseRef.current = phase;
    setSettingsPhase(phase);
  }, []);

  const applyConversationAction = useCallback(
    (action: ConversationAction): ConversationState => {
      const next = conversationReducer(conversationRef.current, action);
      if (next !== conversationRef.current) {
        conversationRef.current = next;
        setConversation(next);
      }
      return next;
    },
    [],
  );

  // -------------------------------------------------------------------------
  // 配置读取与保存
  // -------------------------------------------------------------------------

  const loadSettings = useCallback(async () => {
    const ticket = settingsLoadRef.current + 1;
    settingsLoadRef.current = ticket;
    commitSettingsPhase('loading');
    setSettingsError(null);
    try {
      const raw = await assistantApi.getSettings();
      if (!mountedRef.current || settingsLoadRef.current !== ticket) return;
      const view = normalizeSettingsView(raw);
      settingsRef.current = view;
      setSettings(view);
      setDraft(draftFromSettings(view));
      setFieldErrors({});
      setSaveError(null);
      commitSettingsPhase('ready');
      setViewMode(view.configured ? 'chat' : 'settings');
    } catch (error) {
      if (!mountedRef.current || settingsLoadRef.current !== ticket) return;
      setSettingsError(messageOf(error));
      commitSettingsPhase('error');
    }
  }, [commitSettingsPhase]);

  useEffect(() => {
    if (open && settingsPhase === 'idle') {
      void loadSettings();
    }
  }, [open, settingsPhase, loadSettings]);

  const openPanel = useCallback(() => setOpen(true), []);
  const closePanel = useCallback(() => {
    setOpen(false);
    setFullscreen(false);
  }, []);
  const togglePanel = useCallback(() => {
    setOpen((previous) => !previous);
    setFullscreen(false);
  }, []);

  const exitFullscreen = useCallback(() => setFullscreen(false), []);
  const toggleFullscreen = useCallback(() => setFullscreen((previous) => !previous), []);

  const beginEditSettings = useCallback(() => {
    if (settingsPhase !== 'ready') return;
    setDraft(draftFromSettings(settingsRef.current));
    setFieldErrors({});
    setSaveError(null);
    setViewMode('settings');
  }, [settingsPhase]);

  const cancelEditSettings = useCallback(() => {
    const view = settingsRef.current;
    if (view === null || !view.configured) return;
    setDraft(draftFromSettings(view));
    setFieldErrors({});
    setSaveError(null);
    setViewMode('chat');
  }, []);

  const setDraftField = useCallback((field: SettingsField, value: string) => {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setFieldErrors({});
  }, []);

  const setProtocol = useCallback((protocol: AssistantProtocol) => {
    setDraft((previous) => applyProtocolChange(previous, protocol));
    setFieldErrors({});
  }, []);

  const resetRequestUrlToDefault = useCallback(() => {
    setDraft((previous) => ({ ...previous, requestUrl: DEFAULT_REQUEST_URLS[previous.protocol] }));
    setFieldErrors({});
  }, []);

  const resetConversationState = useCallback(() => {
    generationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = false;
    commitConversation(initialConversationState());
    setMessageDraft('');
    setSendNotice(null);
  }, [commitConversation]);

  // -------------------------------------------------------------------------
  // 历史对话：只读列表、详情与逐条删除（与活跃对话状态隔离）
  // -------------------------------------------------------------------------

  const loadHistory = useCallback(async () => {
    const ticket = historyLoadRef.current + 1;
    historyLoadRef.current = ticket;
    historyAbortRef.current?.abort();
    const controller = new AbortController();
    historyAbortRef.current = controller;
    setHistory((previous) => {
      const hasContent = previous.phase === 'ready' || previous.items.length > 0;
      return {
        ...previous,
        phase: hasContent ? previous.phase : 'loading',
        refreshing: hasContent,
        error: null,
        notice: null,
      };
    });
    try {
      const raw = await assistantApi.listHistory(controller.signal);
      if (!mountedRef.current || historyLoadRef.current !== ticket) return;
      setHistory({ phase: 'ready', items: normalizeHistoryList(raw), error: null, refreshing: false, notice: null });
    } catch (error) {
      if (!mountedRef.current || historyLoadRef.current !== ticket) return;
      setHistory((previous) => ({
        ...previous,
        phase: previous.items.length > 0 ? 'ready' : 'error',
        error: messageOf(error),
        refreshing: false,
      }));
    }
  }, []);

  const loadHistoryDetail = useCallback(async (id: string) => {
    detailIdRef.current = id;
    const ticket = historyDetailLoadRef.current + 1;
    historyDetailLoadRef.current = ticket;
    historyDetailAbortRef.current?.abort();
    const controller = new AbortController();
    historyDetailAbortRef.current = controller;
    setHistoryDetail((previous) => {
      const same = previous.id === id && previous.detail !== null;
      return {
        phase: same ? 'ready' : 'loading',
        id,
        detail: same ? previous.detail : null,
        error: null,
        refreshing: same,
      };
    });
    try {
      const raw = await assistantApi.getHistory(id, controller.signal);
      if (!mountedRef.current || historyDetailLoadRef.current !== ticket) return;
      const detail = normalizeHistoryDetail(raw);
      if (detail.id !== id) {
        throw new Error('历史对话响应与请求的编号不一致，请刷新后重试。');
      }
      setHistoryDetail({ phase: 'ready', id, detail, error: null, refreshing: false });
    } catch (error) {
      if (!mountedRef.current || historyDetailLoadRef.current !== ticket) return;
      setHistoryDetail((previous) => {
        if (previous.id !== id) return previous;
        if (previous.detail !== null) {
          // 刷新失败时保留已读取内容，只提示本次刷新失败
          return { ...previous, error: messageOf(error), refreshing: false };
        }
        return { ...previous, phase: 'error', error: messageOf(error), refreshing: false };
      });
    }
  }, []);

  const cancelHistoryDetail = useCallback(() => {
    historyDetailLoadRef.current += 1;
    historyDetailAbortRef.current?.abort();
    historyDetailAbortRef.current = null;
    detailIdRef.current = null;
    setHistoryDetail(EMPTY_HISTORY_DETAIL);
  }, []);

  const openHistory = useCallback(() => {
    setViewMode('history');
    void loadHistory();
  }, [loadHistory]);

  const backToHistoryList = useCallback(() => {
    cancelHistoryDetail();
    setViewMode('history');
  }, [cancelHistoryDetail]);

  const toggleHistory = useCallback(() => {
    if (viewMode === 'history' || viewMode === 'historyDetail') {
      cancelHistoryDetail();
      setViewMode('chat');
      return;
    }
    setViewMode('history');
    void loadHistory();
  }, [cancelHistoryDetail, loadHistory, viewMode]);

  const reloadHistory = useCallback(() => {
    void loadHistory();
  }, [loadHistory]);

  const openHistoryDetail = useCallback(
    (id: string) => {
      const target = id.trim();
      if (target === '') return;
      setViewMode('historyDetail');
      void loadHistoryDetail(target);
    },
    [loadHistoryDetail],
  );

  const reloadHistoryDetail = useCallback(() => {
    const id = detailIdRef.current;
    if (id !== null) void loadHistoryDetail(id);
  }, [loadHistoryDetail]);

  const deleteHistoryItem = useCallback(
    async (id: string): Promise<HistoryDeleteOutcome> => {
      if (deleteInFlightRef.current) {
        return { status: 'conflict', message: '上一次删除仍在处理中，请等待结果后重试。' };
      }
      deleteInFlightRef.current = true;
      const removeLocally = (notice: string): boolean => {
        const reconciled = reconcileAfterHistoryDelete(conversationRef.current, id);
        if (reconciled.activeCleared) {
          // 删除的正是当前对话：立即结束它并关闭待处理交互，界面不可再操作挂起审批
          generationRef.current += 1;
          abortRef.current?.abort();
          abortRef.current = null;
          inFlightRef.current = false;
          commitConversation(reconciled.state);
          setMessageDraft('');
          setSendNotice(null);
          setFlowNotice('当前对话的历史记录已删除，已结束当前对话；待处理的交互不可再操作，已派发的实例操作不会撤回。');
        }
        // 作废进行中的历史读取，防止旧列表把已删项带回来
        historyLoadRef.current += 1;
        historyAbortRef.current?.abort();
        historyAbortRef.current = null;
        historyDetailLoadRef.current += 1;
        historyDetailAbortRef.current?.abort();
        historyDetailAbortRef.current = null;
        setHistory((previous) => ({
          ...previous,
          phase: 'ready',
          items: previous.items.filter((item) => item.id !== id),
          error: null,
          refreshing: false,
          notice,
        }));
        setHistoryDetail(EMPTY_HISTORY_DETAIL);
        if (detailIdRef.current === id) {
          detailIdRef.current = null;
          setViewMode((previous) => (previous === 'historyDetail' ? 'history' : previous));
        }
        return reconciled.activeCleared;
      };
      try {
        await assistantApi.deleteHistory(id);
        if (!mountedRef.current) return { status: 'deleted', activeCleared: false };
        const activeCleared = removeLocally('已删除这条历史对话；已派发的实例操作不会撤回。');
        showToastNotice({
          type: 'success',
          title: '已删除历史对话',
          description: activeCleared ? '当前对话已结束，待处理的交互已关闭；已派发的实例操作不会撤回。' : undefined,
        });
        return { status: 'deleted', activeCleared };
      } catch (error) {
        if (!mountedRef.current) {
          return { status: 'error', message: messageOf(error) };
        }
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 404) {
          const activeCleared = removeLocally('这条历史对话已删除或不存在，已从列表移除。');
          return { status: 'gone', activeCleared };
        }
        if (status === 409) {
          return {
            status: 'conflict',
            message: `${messageOf(error)}。助手仍在处理请求，请等待结束后再重试删除。`,
          };
        }
        return { status: 'error', message: messageOf(error) };
      } finally {
        deleteInFlightRef.current = false;
      }
    },
    [commitConversation],
  );

  const openInstanceLink = useCallback(
    (instanceId: string) => {
      const target = instanceId.trim();
      if (target === '') return;
      skipDockFocusRef.current = true;
      setFullscreen(false);
      setOpen(false);
      onOpenInstance(target);
    },
    [onOpenInstance],
  );

  const saveSettings = useCallback(async () => {
    if (settingsSaveRef.current) return;
    if (conversationRef.current.busy) return;
    const validation = validateSettingsDraft(settingsRef.current, draft);
    if (!validation.ok) {
      setFieldErrors(validation.errors);
      setSaveError(null);
      return;
    }
    settingsSaveRef.current = true;
    setSavingSettings(true);
    setSaveError(null);
    setFieldErrors({});
    try {
      const raw = await assistantApi.saveSettings(validation.payload);
      if (!mountedRef.current) return;
      const view = normalizeSettingsView(raw);
      settingsRef.current = view;
      setSettings(view);
      if (view.configured) {
        // 保存成功后立即清空内存中的密钥草稿；配置已变化，无论此前是否已有对话都丢弃旧对话与待处理交互
        setDraft(draftFromSettings(view));
        generationRef.current += 1;
        abortRef.current?.abort();
        abortRef.current = null;
        inFlightRef.current = false;
        commitConversation(initialConversationState());
        setMessageDraft('');
        setSendNotice(null);
        setFlowNotice('设置已保存，已开始新对话。');
        setViewMode('chat');
        showToastNotice({ type: 'success', title: '助手设置已保存' });
      } else {
        // 返回 200 但配置仍未就绪：保留草稿与密钥输入，留在表单中由用户核对后重试
        setViewMode('settings');
        setSaveError('面板返回的配置仍未就绪，请核对填写内容后重新保存。');
      }
    } catch (error) {
      if (!mountedRef.current) return;
      // 保存失败：保留草稿、密钥输入与旧对话，由用户确认后手动重试
      setSaveError(messageOf(error));
    } finally {
      settingsSaveRef.current = false;
      if (mountedRef.current) setSavingSettings(false);
    }
  }, [commitConversation, draft]);

  // -------------------------------------------------------------------------
  // 对话驱动
  // -------------------------------------------------------------------------

  /**
   * 单线程驱动一次用户动作下的全部网络步骤（发送 → 自动续发/延迟重试 → 结束或遇到 interaction/失败）：
   * 自动续发不设次数上限，每次请求保留 120 秒超时；临时失败只续发 continue:true，不重放原消息或审批。
   * 任何请求失败立即停止且不自动重发；用户停止时中止当前请求与重试等待，之后不再派发后续步骤。
   * 代次变化（新建对话/保存配置/卸载）后丢弃迟到结果。
   * 手动停止也会推进代次：被中止那一轮的迟到响应、定时器与 finally 都不能改写停止后的状态或新一轮。
   */
  const runTurn = useCallback(
    async (initialRequest: AssistantTurnRequest, options?: { recover?: (error: unknown) => boolean }) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      const generation = generationRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      const isCurrent = () => mountedRef.current && generationRef.current === generation;

      try {
        await runAssistantTurn({
          initialRequest,
          signal: controller.signal,
          isActive: isCurrent,
          callTurn: (request, signal) => assistantApi.turn(request, signal),
          wait: waitForRetry,
          dispatch: (action) => {
            applyConversationAction(action);
          },
          recover: options?.recover,
        });
      } finally {
        // 只有仍是当前代次且未被停止/重置/切换的驱动才能收尾；旧驱动不得解锁或结束新一轮
        if (generationRef.current === generation) {
          if (abortRef.current === controller) abortRef.current = null;
          inFlightRef.current = false;
          if (mountedRef.current) {
            applyConversationAction({ type: 'finish' });
          }
        }
      }
    },
    [applyConversationAction],
  );

  /**
   * 手动停止：结束本轮的自动处理、重试与任务等待，保留已展示的文字与工具记录，随后可直接发送新消息。
   * 先推进代次再中止请求并清理引用，使旧驱动的迟到响应、定时器、finally 全部失效；
   * 交互提交（批准/拒绝/回复/跳过）一经派发即封存，此时 canStopConversation 为假：
   * 不中止、不重发，也不把已发送的消息或批准说成已撤销。
   */
  const stopConversation = useCallback(() => {
    const current = conversationRef.current;
    if (!canStopConversation(current)) return;
    generationRef.current += 1;
    const controller = abortRef.current;
    abortRef.current = null;
    inFlightRef.current = false;
    controller?.abort();
    setSendNotice(null);
    applyConversationAction({ type: 'stop' });
  }, [applyConversationAction]);

  /** 场景入口打开助手：不重置任何已有视图；正在编辑设置时不抢走未保存的配置草稿 */
  const openAssistantForScenario = useCallback(() => {
    setFullscreen(false);
    setOpen(true);
    setViewMode((previous) => (previous === 'settings' ? previous : 'chat'));
  }, []);

  /**
   * 保留一条场景请求（忙、未配置、读取失败、待交互或上次未完成）：
   * 同一正文只保留一条并更新原因；不覆盖聊天输入框草稿，也不自动重发。
   */
  const retainScenario = useCallback(
    (request: ScenarioRequest, reason: string, message: string): ScenarioSendOutcome => {
      openAssistantForScenario();
      const existing = pendingScenariosRef.current;
      const entry: PendingScenario = { request, reason: message };
      commitPendingScenarios(enqueuePendingScenario(existing, entry));
      return { status: 'retained', reason, message };
    },
    [commitPendingScenarios, openAssistantForScenario],
  );

  /**
   * 场景请求的唯一发送路径：与普通聊天共用助手轮次驱动，但不读写 messageDraft。
   * 场景消息原样发送（不叠加实例详情默认上下文）；发送前核对 UTF-8 字节上限，超限绝不截断。
   */
  const dispatchScenario = useCallback(
    (request: ScenarioRequest): ScenarioSendOutcome => {
      const text = request.text;
      if (text.trim() === '') {
        return { status: 'rejected', message: '没有可发送的内容。' };
      }
      const budget = measureScenarioMessage(text);
      if (budget.exceeds) {
        return {
          status: 'rejected',
          message: `这条消息共 ${budget.bytes} 字节，超过单条消息 ${budget.limit} 字节上限 ${budget.overBy} 字节；没有发送，也没有截断。请缩短内容后重试。`,
        };
      }
      if (inFlightRef.current && scenarioInFlightRef.current?.text === text) {
        // 同一场景请求的首次发送仍在进行：重复点击按已发送处理，不再次入队或派发
        return { status: 'sent' };
      }
      const current = conversationRef.current;
      const view = settingsRef.current;
      const block = scenarioBlock({
        inFlight: inFlightRef.current,
        settingsPhase: settingsPhaseRef.current,
        configured: view?.configured === true,
        mcpReady: view?.mcpReady === true,
        conversation: current,
      });
      if (block !== null) {
        const notice = scenarioBlockNotice(block);
        return retainScenario(request, notice.reason, notice.message);
      }
      const next = conversationReducer(current, { type: 'message', text });
      if (next === current) {
        return retainScenario(
          request,
          'busy',
          '助手暂时无法受理新消息；请求已保留，没有发送。请在助手里核对当前状态后手动发送。',
        );
      }
      const requestBody = buildMessageRequest(current.conversationId, text, current.stopped);
      const generationBefore = generationRef.current;
      const entriesBefore = current.entries.length;
      const ticket = scenarioTicketRef.current + 1;
      scenarioTicketRef.current = ticket;
      conversationRef.current = next;
      setConversation(next);
      setFlowNotice(null);
      setSendNotice(null);
      openAssistantForScenario();
      commitPendingScenarios(removePendingScenario(pendingScenariosRef.current, text));
      scenarioInFlightRef.current = { token: ticket, text };
      void runTurn(requestBody, {
        recover: (error) => {
          // 服务端说上一条请求未退出：回滚到派发前状态，请求进入保留队列，等用户手动再发
          if (!isAssistantBusyConflict(error)) return false;
          if (generationRef.current !== generationBefore) return true;
          commitConversation(current);
          retainScenario(
            request,
            'busy',
            '上一条处理还没有结束，这条消息没有被受理，已保留；没有自动重发，请稍后手动发送。',
          );
          return true;
        },
      }).then(() => {
        if (scenarioInFlightRef.current?.token === ticket) scenarioInFlightRef.current = null;
        if (!mountedRef.current || generationRef.current !== generationBefore) return;
        const after = conversationRef.current;
        // 仅首个请求就失败（只新增了这条用户消息、没有任何助手回复）时把请求放回保留队列
        if (after.error !== null && after.entries.length === entriesBefore + 1) {
          retainScenario(
            request,
            'error',
            '上次发送未完成，网络结果未明（助手可能已收到，也可能没有）；请求已保留，没有自动重发，请核对后再手动发送。',
          );
        }
      });
      return { status: 'sent' };
    },
    [commitConversation, commitPendingScenarios, openAssistantForScenario, retainScenario, runTurn],
  );

  const sendScenarioRequest = useCallback(
    (request: ScenarioRequest): ScenarioSendOutcome => dispatchScenario(request),
    [dispatchScenario],
  );

  const sendPendingScenario = useCallback(
    (index: number): ScenarioSendOutcome => {
      const pending = pendingScenariosRef.current[index];
      if (pending === undefined) {
        return { status: 'rejected', message: '没有这条保留的请求。' };
      }
      return dispatchScenario(pending.request);
    },
    [dispatchScenario],
  );

  const discardPendingScenario = useCallback(
    (index: number) => {
      const list = pendingScenariosRef.current;
      const next = discardPendingAt(list, index);
      if (next !== list) commitPendingScenarios(next);
    },
    [commitPendingScenarios],
  );

  // -------------------------------------------------------------------------
  // 实例详情页默认上下文：作用域令牌由 Provider 持有，被抢占或离开后旧令牌失效
  // -------------------------------------------------------------------------

  const openDetailScope = useCallback(
    (instanceId: string): number => {
      detailScopeTokenRef.current += 1;
      const token = detailScopeTokenRef.current;
      commitDetailScope(openInstanceDetailScope(detailScopeRef.current, token, instanceId));
      return token;
    },
    [commitDetailScope],
  );

  const updateDetailScope = useCallback(
    (token: number, snapshot: ScenarioInstanceRef | null) => {
      const current = detailScopeRef.current;
      const next = updateInstanceDetailScope(current, token, snapshot);
      if (next !== current) commitDetailScope(next);
    },
    [commitDetailScope],
  );

  const closeDetailScope = useCallback(
    (token: number) => {
      const current = detailScopeRef.current;
      const next = closeInstanceDetailScope(current, token);
      if (next !== current) commitDetailScope(next);
    },
    [commitDetailScope],
  );

  const sendMessage = useCallback(() => {
    if (inFlightRef.current) return;
    const view = settingsRef.current;
    const current = conversationRef.current;
    if (view === null || !view.configured) return;
    if (!canSendMessage(current, view.mcpReady)) return;
    if (messageDraft.trim() === '') return;
    const draft = messageDraft;
    // 普通聊天：仅当当前仍占用已核实的实例详情作用域时，把该实例作为本轮默认目标附带；
    // 离开详情页、权限撤销、加载未成功或作用域已被抢占时 withDetail 为 null，发送原文。
    const withDetail = activeInstanceDetailMessage(detailScopeRef.current, draft);
    const outbound = withDetail ?? messageDraft;
    const budget = measureScenarioMessage(outbound);
    if (budget.exceeds) {
      // 超出服务端单条消息上限：不发送、不截断，保留输入框原文并说明超出量
      const overhead = withDetail === null ? 0 : scenarioByteLength(withDetail) - scenarioByteLength(draft.trim());
      setSendNotice(
        withDetail === null
          ? `这条消息共 ${budget.bytes} 字节，超过单条消息 ${budget.limit} 字节上限 ${budget.overBy} 字节。没有发送，也没有截断；请缩短输入后重试。`
          : `这条消息连同实例详情上下文共 ${budget.bytes} 字节（其中实例上下文约 ${overhead} 字节），超过单条消息 ${budget.limit} 字节上限 ${budget.overBy} 字节。没有发送，也没有截断；请缩短输入后重试。`,
      );
      return;
    }
    // 手动停止后（stopped 仍为真）的首条新消息在原对话内提交 abandonPending；新对话与普通消息不携带
    const request = buildMessageRequest(current.conversationId, outbound, current.stopped);
    const next = conversationReducer(current, { type: 'message', text: messageDraft });
    if (next === current) return;
    conversationRef.current = next;
    setConversation(next);
    setMessageDraft('');
    setFlowNotice(null);
    setSendNotice(null);
    void runTurn(request, {
      recover: (error) => {
        // 只处理“上一条请求尚未退出”导致首条新消息未被受理的 409：回滚到停止后的记录与状态，
        // 原消息放回输入框，等用户稍后手动再发；不自动重发，也不改写旧工具记录与停止意图。
        if (!isAssistantBusyConflict(error)) return false;
        commitConversation(current);
        setMessageDraft((existing) => {
          if (existing.trim() === '') return draft;
          return `${draft}\n${existing}`;
        });
        setSendNotice('上一条处理还没有结束，这条消息没有被受理，也没有自动重发。消息已放回输入框，请稍候手动再次发送。');
        return true;
      },
    });
  }, [commitConversation, messageDraft, runTurn]);

  const interact = useCallback(
    (action: AssistantInteractionAction, payload?: { value?: string; selected?: string[] }) => {
      if (inFlightRef.current) return;
      const value = payload?.value;
      const selected = payload?.selected;
      const current = conversationRef.current;
      // 先按当前交互构造并校验请求体；再让 reducer 在同一同步时刻封存 dispatched
      const request = buildInteractionRequest(current, action, value, selected);
      if (request === null) return;
      const next = conversationReducer(current, { type: 'interact', action, value, selected });
      if (next === current) return;
      conversationRef.current = next;
      setConversation(next);
      void runTurn(request);
    },
    [runTurn],
  );

  const resetConversation = useCallback(() => {
    if (!canResetConversation(conversationRef.current)) return;
    resetConversationState();
    setFlowNotice(null);
  }, [resetConversationState]);

  const openTaskCenter = useCallback(() => {
    openDrawer();
  }, [openDrawer]);

  const canSend =
    settingsPhase === 'ready' &&
    settings !== null &&
    settings.configured &&
    canSendMessage(conversation, settings.mcpReady);
  const canReset = canResetConversation(conversation);
  const canStop = canStopConversation(conversation);
  const interactionLocked = isInteractionLocked(conversation);
  const instanceDetailScope = useMemo(() => instanceDetailScopeView(detailScope), [detailScope]);

  const value = useMemo<AssistantContextValue>(
    () => ({
      open,
      openPanel,
      closePanel,
      togglePanel,
      viewMode,
      settingsPhase,
      settings,
      settingsError,
      reloadSettings: () => {
        void loadSettings();
      },
      beginEditSettings,
      cancelEditSettings,
      draft,
      setDraftField,
      setProtocol,
      resetRequestUrlToDefault,
      fieldErrors,
      savingSettings,
      saveError,
      saveSettings: () => {
        void saveSettings();
      },
      conversation,
      messageDraft,
      setMessageDraft,
      sendMessage,
      stopConversation,
      interact,
      resetConversation,
      openTaskCenter,
      flowNotice,
      sendNotice,
      canSend,
      canReset,
      canStop,
      interactionLocked,
      fullscreen,
      toggleFullscreen,
      exitFullscreen,
      history,
      historyDetail,
      openHistory,
      toggleHistory,
      reloadHistory,
      openHistoryDetail,
      backToHistoryList,
      reloadHistoryDetail,
      deleteHistoryItem,
      openInstanceLink,
      sendScenarioRequest,
      sendPendingScenario,
      discardPendingScenario,
      pendingScenarios,
      instanceDetailScope,
      openInstanceDetailScope: openDetailScope,
      updateInstanceDetailScope: updateDetailScope,
      closeInstanceDetailScope: closeDetailScope,
    }),
    [
      open,
      openPanel,
      closePanel,
      togglePanel,
      viewMode,
      settingsPhase,
      settings,
      settingsError,
      loadSettings,
      beginEditSettings,
      cancelEditSettings,
      draft,
      setDraftField,
      setProtocol,
      resetRequestUrlToDefault,
      fieldErrors,
      savingSettings,
      saveError,
      saveSettings,
      conversation,
      messageDraft,
      sendMessage,
      stopConversation,
      interact,
      resetConversation,
      openTaskCenter,
      flowNotice,
      sendNotice,
      canSend,
      canReset,
      canStop,
      interactionLocked,
      fullscreen,
      toggleFullscreen,
      exitFullscreen,
      history,
      historyDetail,
      openHistory,
      toggleHistory,
      reloadHistory,
      openHistoryDetail,
      backToHistoryList,
      reloadHistoryDetail,
      deleteHistoryItem,
      openInstanceLink,
      sendScenarioRequest,
      sendPendingScenario,
      discardPendingScenario,
      pendingScenarios,
      instanceDetailScope,
      openDetailScope,
      updateDetailScope,
      closeDetailScope,
    ],
  );

  return (
    <AssistantContext.Provider value={value}>
      {children}
      {/* 面板始终可被场景入口打开；关闭右下角常驻入口只隐藏按钮，不卸载面板 */}
      <AssistantDock skipFocusOnCloseRef={skipDockFocusRef} showFab={dockVisible} />
    </AssistantContext.Provider>
  );
}
