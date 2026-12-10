import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Notification } from '@douyinfe/semi-ui';
import {
  parseTaskStreamEvent,
  TASK_PAGE_LIMIT,
  taskApi,
  TASKS_STREAM_SUBPROTOCOL,
  tasksStreamUrl,
  type TaskScope,
  type TaskStatus,
  type TaskSummary,
} from '../api/tasks';
import { useSession } from '../auth/SessionProvider';
import { TaskDetailModal } from '../components/TaskDetailModal';
import { messageOf } from '../lib/format';
import {
  advanceTaskRetention,
  classifyTaskNotification,
  filterRetainedTasks,
  isActiveTaskStatus,
  isRetainedTask,
  mergeConcurrentTaskUpdates,
  mergeTaskPage,
  retainedTaskDetail,
  upsertTaskList,
} from '../lib/tasks';
import { AsyncTasksDrawer } from './AsyncTasksDrawer';

export type TaskStreamState = 'connecting' | 'live' | 'reconnecting' | 'error';

export interface AsyncTasksContextValue {
  tasks: TaskSummary[];
  nextBefore?: number;
  scope: TaskScope;
  canSwitchScope: boolean;
  activeCount: number;
  streamState: TaskStreamState;
  error: string | null;
  refreshing: boolean;
  loadingMore: boolean;
  drawerOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
  toggleDrawer: () => void;
  setScope: (scope: TaskScope) => void;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  openTaskDetail: (task: TaskSummary) => void;
}

const AsyncTasksContext = createContext<AsyncTasksContextValue | null>(null);

let notificationConfigured = false;
function ensureNotificationConfig(): void {
  if (notificationConfigured) {
    return;
  }
  notificationConfigured = true;
  Notification.config({ top: 64, right: 20, zIndex: 2060 });
}

/**
 * 全局异步任务状态中心：
 * - 登录态下自动建立 /api/v1/tasks/stream 实时连接，按需重连与分页加载；
 * - 新任务入队/运行、完成、失败、待核查时自动弹出 Semi Notification 全局通知；
 * - 托管右侧 SideSheet 抽屉与任务详情弹窗，不打断当前页面操作。
 */
export function AsyncTasksProvider({ children }: { children: ReactNode }) {
  const { state: sessionState } = useSession();
  const user = sessionState.user;
  const isAdmin = user?.role === 'admin';
  const authenticated = sessionState.phase === 'authenticated' && user !== undefined;

  const [scope, setScopeState] = useState<TaskScope>('mine');
  const effectiveScope: TaskScope = isAdmin ? scope : 'mine';
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [nextBefore, setNextBefore] = useState<number | undefined>(undefined);
  const [streamState, setStreamState] = useState<TaskStreamState>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<number | null>(null);
  const [selectedTaskFallback, setSelectedTaskFallback] = useState<TaskSummary | null>(null);

  const retentionRef = useRef<Map<number, number>>(new Map());
  const retentionUserRef = useRef<string | undefined>(undefined);
  const knownStatusRef = useRef<Map<number, TaskStatus>>(new Map());
  const initializedRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const refreshUpdatesRef = useRef<Map<number, TaskSummary> | null>(null);
  const loadMoreRequestRef = useRef<object | null>(null);

  const openDrawer = useCallback(() => setDrawerOpen(true), []);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const toggleDrawer = useCallback(() => setDrawerOpen((prev) => !prev), []);

  const openTaskDetail = useCallback((task: TaskSummary) => {
    if (isRetainedTask(task, retentionRef.current)) {
      setSelectedTaskId(task.id);
      setSelectedTaskFallback(task);
    }
  }, []);

  const closeTaskDetail = useCallback(() => {
    setSelectedTaskId(null);
    setSelectedTaskFallback(null);
  }, []);

  const emitNotification = useCallback(
    (task: TaskSummary, prevStatus: TaskStatus | undefined) => {
      const spec = classifyTaskNotification(prevStatus, task);
      if (spec === null) {
        return;
      }
      ensureNotificationConfig();
      const noticeId = Notification[spec.level]({
        title: spec.title,
        position: 'topRight',
        duration: spec.duration,
        theme: 'normal',
        content: (
          <div>
            <div>{spec.detail}</div>
            <button
              type="button"
              style={{
                marginTop: 6,
                padding: 0,
                border: 'none',
                background: 'none',
                color: 'var(--semi-color-primary)',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
              onClick={(event) => {
                event.stopPropagation();
                Notification.close(noticeId);
                setDrawerOpen(true);
                openTaskDetail(task);
              }}
            >
              查看异步任务
            </button>
          </div>
        ),
        onClick: () => {
          Notification.close(noticeId);
          setDrawerOpen(true);
        },
      });
    },
    [openTaskDetail],
  );

  const applyIncomingTask = useCallback(
    (incoming: TaskSummary, retainedFromId?: number) => {
      advanceTaskRetention(retentionRef.current, incoming.ownerId, retainedFromId);
      setTasks((current) => filterRetainedTasks(current, retentionRef.current));
      if (!isRetainedTask(incoming, retentionRef.current)) {
        return;
      }
      refreshUpdatesRef.current?.set(incoming.id, incoming);
      const prev = knownStatusRef.current.get(incoming.id);
      knownStatusRef.current.set(incoming.id, incoming.status);
      setTasks((current) => filterRetainedTasks(upsertTaskList(current, incoming), retentionRef.current));
      if (initializedRef.current) {
        emitNotification(incoming, prev);
      }
    },
    [emitNotification],
  );

  const applySnapshot = useCallback(
    (items: TaskSummary[], cursor: number | undefined) => {
      items = filterRetainedTasks(items, retentionRef.current);
      if (!initializedRef.current) {
        const nextMap = new Map<number, TaskStatus>();
        for (const item of items) {
          nextMap.set(item.id, item.status);
        }
        knownStatusRef.current = nextMap;
        initializedRef.current = true;
      } else {
        // 断线重连后补对账，不漏掉重连窗口内的新增或终态变更
        for (const item of items) {
          const prev = knownStatusRef.current.get(item.id);
          knownStatusRef.current.set(item.id, item.status);
          emitNotification(item, prev);
        }
      }
      setTasks(items);
      setNextBefore(cursor);
      setError(null);
    },
    [emitNotification],
  );

  const setScope = useCallback(
    (next: TaskScope) => {
      if (!isAdmin || next === effectiveScope) {
        return;
      }
      refreshUpdatesRef.current = null;
      loadMoreRequestRef.current = null;
      setRefreshing(false);
      setLoadingMore(false);
      setTasks([]);
      setNextBefore(undefined);
      setScopeState((prev) => {
        if (prev === next) {
          return prev;
        }
        initializedRef.current = false;
        knownStatusRef.current = new Map();
        setSelectedTaskId(null);
        setSelectedTaskFallback(null);
        return next;
      });
    },
    [isAdmin, effectiveScope],
  );

  const refresh = useCallback(async () => {
    if (!authenticated) {
      return;
    }
    const updates = new Map<number, TaskSummary>();
    refreshUpdatesRef.current = updates;
    setRefreshing(true);
    try {
      const page = await taskApi.listTasks({ scope: effectiveScope, limit: TASK_PAGE_LIMIT });
      if (refreshUpdatesRef.current === updates) {
        loadMoreRequestRef.current = null;
        setLoadingMore(false);
        applySnapshot(mergeConcurrentTaskUpdates(page.items, updates), page.nextBefore);
      }
    } catch (err: unknown) {
      if (refreshUpdatesRef.current === updates) {
        setError(`读取异步任务失败：${messageOf(err)}`);
      }
    } finally {
      if (refreshUpdatesRef.current === updates) {
        refreshUpdatesRef.current = null;
        setRefreshing(false);
      }
    }
  }, [authenticated, effectiveScope, applySnapshot]);

  const loadMore = useCallback(async () => {
    if (!authenticated || nextBefore === undefined || loadingMore) {
      return;
    }
    const request = {};
    loadMoreRequestRef.current = request;
    setLoadingMore(true);
    try {
      const page = await taskApi.listTasks({
        scope: effectiveScope,
        before: nextBefore,
        limit: TASK_PAGE_LIMIT,
      });
      if (loadMoreRequestRef.current !== request) {
        return;
      }
      const retainedItems = filterRetainedTasks(page.items, retentionRef.current);
      for (const item of retainedItems) {
        if (!knownStatusRef.current.has(item.id)) {
          knownStatusRef.current.set(item.id, item.status);
        }
      }
      setTasks((prev) => filterRetainedTasks(mergeTaskPage(prev, retainedItems), retentionRef.current));
      setNextBefore(page.nextBefore);
      setError(null);
    } catch (err: unknown) {
      if (loadMoreRequestRef.current === request) {
        setError(`加载更多任务失败：${messageOf(err)}`);
      }
    } finally {
      if (loadMoreRequestRef.current === request) {
        loadMoreRequestRef.current = null;
        setLoadingMore(false);
      }
    }
  }, [authenticated, effectiveScope, loadingMore, nextBefore]);

  // 登录态与范围变更时建立实时 WebSocket 订阅，并在断线后指数退避重连
  useEffect(() => {
    if (!authenticated) {
      retentionRef.current = new Map();
      retentionUserRef.current = undefined;
      setTasks([]);
      setNextBefore(undefined);
      setDrawerOpen(false);
      setSelectedTaskId(null);
      setSelectedTaskFallback(null);
      initializedRef.current = false;
      knownStatusRef.current = new Map();
      return;
    }

    if (retentionUserRef.current !== user?.username) {
      retentionRef.current = new Map();
      retentionUserRef.current = user?.username;
    }
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer = 0;
    let stopReconnect = false;
    initializedRef.current = false;
    knownStatusRef.current = new Map();
    reconnectAttemptRef.current = 0;

    const connect = () => {
      if (disposed || stopReconnect) {
        return;
      }
      setStreamState(reconnectAttemptRef.current === 0 ? 'connecting' : 'reconnecting');
      let ws: WebSocket;
      try {
        ws = new WebSocket(
          tasksStreamUrl(effectiveScope, window.location.href),
          TASKS_STREAM_SUBPROTOCOL,
        );
      } catch (err: unknown) {
        setStreamState('error');
        setError(`无法建立实时任务连接：${messageOf(err)}`);
        scheduleReconnect();
        return;
      }
      socket = ws;
      ws.onopen = () => {
        if (disposed) {
          return;
        }
        reconnectAttemptRef.current = 0;
        setStreamState('live');
        setError(null);
      };
      ws.onmessage = (event: MessageEvent) => {
        if (disposed || typeof event.data !== 'string') {
          return;
        }
        const frame = parseTaskStreamEvent(event.data);
        if (frame === null) {
          return;
        }
        if (frame.type === 'snapshot') {
          refreshUpdatesRef.current = null;
          loadMoreRequestRef.current = null;
          setRefreshing(false);
          setLoadingMore(false);
          applySnapshot(frame.items, frame.nextBefore);
        } else if (frame.type === 'task') {
          applyIncomingTask(frame.task, frame.retainedFromId);
        } else if (frame.type === 'error') {
          setStreamState('error');
          setError(frame.message === '' ? '实时任务连接已中断' : frame.message);
          if (frame.code === 'sessionExpired') {
            stopReconnect = true;
          }
        }
      };
      ws.onerror = () => {
        if (disposed) {
          return;
        }
        setStreamState('reconnecting');
      };
      ws.onclose = () => {
        if (disposed || stopReconnect) {
          return;
        }
        setStreamState('reconnecting');
        scheduleReconnect();
      };
    };

    const scheduleReconnect = () => {
      if (disposed || stopReconnect) {
        return;
      }
      reconnectAttemptRef.current += 1;
      const delay = Math.min(10_000, 1_500 * Math.pow(1.6, reconnectAttemptRef.current - 1));
      window.clearTimeout(reconnectTimer);
      reconnectTimer = window.setTimeout(connect, delay);
    };

    connect();

    return () => {
      disposed = true;
      refreshUpdatesRef.current = null;
      loadMoreRequestRef.current = null;
      setRefreshing(false);
      setLoadingMore(false);
      window.clearTimeout(reconnectTimer);
      if (socket !== null) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        socket.close();
      }
    };
  }, [authenticated, user?.username, effectiveScope, applyIncomingTask, applySnapshot]);

  const activeCount = useMemo(
    () => tasks.reduce((count, item) => count + (isActiveTaskStatus(item.status) ? 1 : 0), 0),
    [tasks],
  );

  const selectedTask = useMemo(
    () => retainedTaskDetail(selectedTaskId, selectedTaskFallback, tasks, retentionRef.current),
    [selectedTaskId, selectedTaskFallback, tasks],
  );

  const value = useMemo<AsyncTasksContextValue>(
    () => ({
      tasks,
      nextBefore,
      scope: effectiveScope,
      canSwitchScope: isAdmin,
      activeCount,
      streamState,
      error,
      refreshing,
      loadingMore,
      drawerOpen,
      openDrawer,
      closeDrawer,
      toggleDrawer,
      setScope,
      refresh,
      loadMore,
      openTaskDetail,
    }),
    [
      tasks,
      nextBefore,
      effectiveScope,
      isAdmin,
      activeCount,
      streamState,
      error,
      refreshing,
      loadingMore,
      drawerOpen,
      openDrawer,
      closeDrawer,
      toggleDrawer,
      setScope,
      refresh,
      loadMore,
      openTaskDetail,
    ],
  );

  return (
    <AsyncTasksContext.Provider value={value}>
      {children}
      <AsyncTasksDrawer />
      <TaskDetailModal task={selectedTask} onClose={closeTaskDetail} />
    </AsyncTasksContext.Provider>
  );
}

export function useAsyncTasks(): AsyncTasksContextValue {
  const ctx = useContext(AsyncTasksContext);
  if (ctx === null) {
    throw new Error('useAsyncTasks 必须在 AsyncTasksProvider 内部使用');
  }
  return ctx;
}
