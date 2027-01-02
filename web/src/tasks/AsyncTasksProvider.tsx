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
  TASKS_RELEASED_EVENT,
  taskApi,
  TASKS_STREAM_SUBPROTOCOL,
  tasksStreamUrl,
  type TaskScope,
  type TaskStatus,
  type TaskSummary,
} from '../api/tasks';
import { useSession } from '../auth/SessionProvider';
import type { PanelRoute } from '../routes';
import { useStatus, useUpgradeBlockReason } from '../status/StatusProvider';
import { TaskDetailModal } from '../components/TaskDetailModal';
import { messageOf } from '../lib/format';
import {
  advanceTaskRetention,
  canResumeNodeUpgradeTask,
  classifyTaskNotification,
  filterRemovedTasks,
  filterRetainedTasks,
  forceCancelProbeQuery,
  interpretForceCancelProbe,
  isActiveTaskStatus,
  isRetainedTask,
  isTaskUpdatedEarlier,
  mergeConcurrentTaskUpdates,
  mergeSnapshotTasks,
  mergeTaskPage,
  releaseOccupancyAllowed,
  releaseReceiptMatches,
  retainedTaskDetail,
  taskStatusMeta,
  taskStreamErrorStopsReconnect,
  upsertTaskList,
} from '../lib/tasks';
import type { ForceCancelCheckResult } from '../lib/tasks';
import { AsyncTasksDrawer } from './AsyncTasksDrawer';
import { ForceCancelTaskModal } from './ForceCancelTaskModal';
import { ReleaseTaskModal } from './ReleaseTaskModal';
import styles from './AsyncTaskNotification.module.css';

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

/**
 * 全局异步任务状态中心：
 * - 登录态下自动建立 /api/v1/tasks/stream 实时连接，按需重连与分页加载；
 * - 新任务入队/运行、完成、失败、已中断时自动弹出 Semi Notification 全局提示（同一任务同一结果只提示一次）；
 * - 托管右侧 SideSheet 抽屉与任务详情弹窗，不打断当前页面操作。
 */
export function AsyncTasksProvider({
  children,
  onNavigate,
}: {
  children: ReactNode;
  /** 任务详情可导航到「升级/安装插件」页继续原批次 */
  onNavigate?: (route: PanelRoute) => void;
}) {
  const { state: sessionState } = useSession();
  const { reload: reloadStatus } = useStatus();
  const user = sessionState.user;
  const isAdmin = user?.role === 'admin';
  const authenticated = sessionState.phase === 'authenticated' && user !== undefined;

  const [scope, setScopeState] = useState<TaskScope>('mine');
  const effectiveScope: TaskScope = isAdmin ? scope : 'mine';
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [nextBefore, setNextBefore] = useState<number | undefined>(undefined);
  const [streamState, setStreamState] = useState<TaskStreamState>('connecting');
  /** 读取/翻页错误与实时连接错误分开持有，连接恢复的清错只能由当前代次的有效快照完成 */
  const [requestError, setRequestError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [forceCancelTarget, setForceCancelTarget] = useState<TaskSummary | null>(null);
  const [releaseTarget, setReleaseTarget] = useState<TaskSummary | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<{
    id: number;
    fallback: TaskSummary;
  } | null>(null);

  const retentionRef = useRef<Map<number, number>>(new Map());
  const retentionUserRef = useRef<string | undefined>(undefined);
  const knownStatusRef = useRef<Map<number, TaskStatus>>(new Map());
  /** 已提示过的「任务编号:等级」，重连对账或重复推送时不再重复弹出 */
  const notifiedRef = useRef<Set<string>>(new Set());
  const initializedRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const refreshUpdatesRef = useRef<Map<number, TaskSummary> | null>(null);
  const loadMoreRequestRef = useRef<object | null>(null);
  /** 已通过强制取消或实时 removed 帧确认移除的任务编号，防止迟到响应重新加回 */
  const removedTaskIdsRef = useRef<Set<number>>(new Set());
  const removingTaskIdRef = useRef<number | null>(null);
  const releasingTaskIdRef = useRef<number | null>(null);
  /** 登录身份、角色或任务范围变化时递增；迟到的取消响应与只读核对不得修改新会话状态 */
  const viewEpochRef = useRef(0);
  /** 同步保存最近一次已应用的任务列表，供同号 updatedAt 比较在更新 knownStatus/通知之前完成 */
  const tasksRef = useRef<TaskSummary[]>([]);
  const commitTasks = useCallback(
    (update: TaskSummary[] | ((current: TaskSummary[]) => TaskSummary[])) => {
      const next = typeof update === 'function' ? update(tasksRef.current) : update;
      tasksRef.current = next;
      setTasks(next);
    },
    [],
  );

  const openDrawer = useCallback(() => setDrawerOpen(true), []);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const toggleDrawer = useCallback(() => setDrawerOpen((prev) => !prev), []);

  const openTaskDetail = useCallback((task: TaskSummary) => {
    if (removedTaskIdsRef.current.has(task.id) || !isRetainedTask(task, retentionRef.current)) {
      return;
    }
    setSelectedDetail({ id: task.id, fallback: task });
  }, []);

  const closeTaskDetail = useCallback(() => {
    setSelectedDetail(null);
  }, []);

  const requestForceCancel = useCallback((task: TaskSummary) => {
    if (removedTaskIdsRef.current.has(task.id) || removingTaskIdRef.current !== null) {
      return;
    }
    setForceCancelTarget(task);
  }, []);

  const closeForceCancel = useCallback(() => {
    if (removingTaskIdRef.current !== null) {
      return;
    }
    setForceCancelTarget(null);
  }, []);

  const requestReleaseOccupancy = useCallback(
    (task: TaskSummary) => {
      if (!releaseOccupancyAllowed(task, isAdmin)) {
        return;
      }
      if (removedTaskIdsRef.current.has(task.id) || releasingTaskIdRef.current !== null) {
        return;
      }
      setReleaseTarget(task);
    },
    [isAdmin],
  );

  const closeReleaseOccupancy = useCallback(() => {
    if (releasingTaskIdRef.current !== null) {
      return;
    }
    setReleaseTarget(null);
  }, []);

  const emitNotification = useCallback(
    (task: TaskSummary, prevStatus: TaskStatus | undefined) => {
      const spec = classifyTaskNotification(prevStatus, task);
      if (spec === null) {
        return;
      }
      const key = `${task.id}:${spec.level}`;
      if (notifiedRef.current.has(key)) {
        return;
      }
      notifiedRef.current.add(key);
      const notificationId = `async-task-${key}`;
      Notification[spec.level]({
        id: notificationId,
        theme: 'light',
        duration: spec.duration,
        title: spec.title,
        content:
          spec.detail === '' && spec.actionLabel === undefined ? undefined : (
            <>
              {spec.detail === '' ? null : <span>{spec.detail}</span>}
              {spec.actionLabel === undefined ? null : (
                <button
                  type="button"
                  className={styles.action}
                  onClick={(event) => {
                    event.stopPropagation();
                    Notification.close(notificationId);
                    setDrawerOpen(true);
                    openTaskDetail(task);
                  }}
                >
                  {spec.actionLabel}
                </button>
              )}
            </>
          ),
      });
    },
    [openTaskDetail],
  );

  const applyRemovedTask = useCallback(
    (taskId: number, source: 'self' | 'stream' | 'probe') => {
      if (!Number.isSafeInteger(taskId) || taskId <= 0) {
        return;
      }
      const alreadyRemoved = removedTaskIdsRef.current.has(taskId);
      const selfAction =
        source === 'self' || (source === 'stream' && removingTaskIdRef.current === taskId);
      setSelectedDetail((prev) => (prev !== null && prev.id === taskId ? null : prev));
      setForceCancelTarget((prev) => (prev !== null && prev.id === taskId ? null : prev));
      setReleaseTarget((prev) => (prev !== null && prev.id === taskId ? null : prev));
      if (!alreadyRemoved) {
        removedTaskIdsRef.current.add(taskId);
        refreshUpdatesRef.current?.delete(taskId);
        commitTasks((current) => filterRemovedTasks(current, removedTaskIdsRef.current));
        if (selfAction) {
          Notification.success({
            id: `force-cancel-${taskId}`,
            theme: 'light',
            duration: 5,
            title: `任务 #${taskId} 已从面板移除`,
            content: '已移除面板任务记录；原业务操作可能仍在继续，请到业务页面核对原回执。',
          });
        } else if (source === 'probe') {
          Notification.info({
            id: `task-probe-absent-${taskId}`,
            theme: 'light',
            duration: 6,
            title: `任务 #${taskId} 已不在任务中心`,
            content:
              '只读核对显示该任务已不在当前任务中心（可能已被移除或超出保留范围）；原业务是否继续请到业务页面核对。',
          });
        } else {
          Notification.info({
            id: `task-removed-${taskId}`,
            theme: 'light',
            duration: 5,
            title: `任务 #${taskId} 已从面板移除`,
            content: '只移除了面板任务记录，原业务是否继续请到业务页面核对。',
          });
        }
      }
    },
    [commitTasks],
  );

  const submitForceCancel = useCallback(
    async (task: TaskSummary) => {
      const taskId = task.id;
      if (!Number.isSafeInteger(taskId) || taskId <= 0) {
        throw new Error('任务编号无效，未提交强制取消请求');
      }
      if (removedTaskIdsRef.current.has(taskId)) {
        applyRemovedTask(taskId, 'self');
        return;
      }
      if (removingTaskIdRef.current !== null) {
        throw new Error(
          removingTaskIdRef.current === taskId
            ? '该任务正在移除，请勿重复提交'
            : '另一项任务正在移除，请等待结果后再操作',
        );
      }
      const epoch = viewEpochRef.current;
      removingTaskIdRef.current = taskId;
      try {
        await taskApi.forceCancelTask(taskId);
        if (viewEpochRef.current !== epoch) {
          return;
        }
        applyRemovedTask(taskId, 'self');
      } catch (error: unknown) {
        if (viewEpochRef.current !== epoch) {
          return;
        }
        if (removedTaskIdsRef.current.has(taskId)) {
          // 实时流已经确认移除：迟到的失败回执不覆盖已移除事实
          applyRemovedTask(taskId, 'self');
          return;
        }
        throw error;
      } finally {
        if (viewEpochRef.current === epoch && removingTaskIdRef.current === taskId) {
          removingTaskIdRef.current = null;
        }
      }
    },
    [applyRemovedTask],
  );

  /**
   * 结果未确认时按原编号只读核对：before=id+1&limit=1 只取编号不大于该任务的最新一条，
   * 命中同编号即仍存在；首条编号更小或为空只说明已不在任务中心（可能已移除或超出保留范围），
   * 不表述为本次强制取消成功；不刷新首屏、不重发移除。
   */
  const verifyForceCancel = useCallback(
    async (task: TaskSummary): Promise<ForceCancelCheckResult> => {
      const taskId = task.id;
      const query = forceCancelProbeQuery(taskId, effectiveScope);
      if (!authenticated || query === null) {
        return 'unknown';
      }
      if (removedTaskIdsRef.current.has(taskId)) {
        return 'removed';
      }
      const epoch = viewEpochRef.current;
      try {
        const page = await taskApi.listTasks(query);
        if (viewEpochRef.current !== epoch) {
          return 'unknown';
        }
        const verdict = interpretForceCancelProbe(taskId, page.items);
        if (verdict === 'removed') {
          applyRemovedTask(taskId, 'probe');
        }
        return verdict;
      } catch {
        return 'unknown';
      }
    },
    [applyRemovedTask, authenticated, effectiveScope],
  );

  const applyIncomingTask = useCallback(
    (incoming: TaskSummary, retainedFromId?: number) => {
      if (removedTaskIdsRef.current.has(incoming.id)) {
        refreshUpdatesRef.current?.delete(incoming.id);
        return;
      }
      advanceTaskRetention(retentionRef.current, incoming.ownerId, retainedFromId);
      commitTasks((current) =>
        filterRemovedTasks(filterRetainedTasks(current, retentionRef.current), removedTaskIdsRef.current),
      );
      if (!isRetainedTask(incoming, retentionRef.current)) {
        return;
      }
      const currentTask = tasksRef.current.find((item) => item.id === incoming.id);
      if (currentTask !== undefined && isTaskUpdatedEarlier(incoming, currentTask)) {
        // 同连接更晚快照之后的旧缓冲帧：在更新 knownStatus/刷新合并/通知之前丢弃
        return;
      }
      refreshUpdatesRef.current?.set(incoming.id, incoming);
      const prev = knownStatusRef.current.get(incoming.id);
      knownStatusRef.current.set(incoming.id, incoming.status);
      commitTasks((current) =>
        filterRemovedTasks(
          filterRetainedTasks(upsertTaskList(current, incoming), retentionRef.current),
          removedTaskIdsRef.current,
        ),
      );
      if (initializedRef.current) {
        emitNotification(incoming, prev);
      }
    },
    [commitTasks, emitNotification],
  );

  const applySnapshot = useCallback(
    (items: TaskSummary[], cursor: number | undefined) => {
      items = filterRemovedTasks(filterRetainedTasks(items, retentionRef.current), removedTaskIdsRef.current);
      // 快照决定成员、删除与游标；同号记录保留本地更新时间更晚的版本，避免迟到旧快照回退
      items = mergeSnapshotTasks(items, tasksRef.current);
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
      commitTasks(items);
      setNextBefore(cursor);
    },
    [commitTasks, emitNotification],
  );

  /** 解除占用只更新原任务卡（保留编号/类型/业务目标），不触发「已中断」之外的自动通知或移除 */
  const applyReleasedTask = useCallback((updated: TaskSummary) => {
    const currentTask = tasksRef.current.find((item) => item.id === updated.id);
    if (currentTask !== undefined && isTaskUpdatedEarlier(updated, currentTask)) {
      return;
    }
    knownStatusRef.current.set(updated.id, updated.status);
    refreshUpdatesRef.current?.set(updated.id, updated);
    commitTasks((current) =>
      filterRemovedTasks(
        filterRetainedTasks(upsertTaskList(current, updated), retentionRef.current),
        removedTaskIdsRef.current,
      ),
    );
  }, [commitTasks]);

  const setScope = useCallback(
    (next: TaskScope) => {
      if (!isAdmin || next === effectiveScope) {
        return;
      }
      refreshUpdatesRef.current = null;
      loadMoreRequestRef.current = null;
      setRefreshing(false);
      setLoadingMore(false);
      viewEpochRef.current += 1;
      removingTaskIdRef.current = null;
      releasingTaskIdRef.current = null;
      setReleaseTarget(null);
      commitTasks([]);
      setNextBefore(undefined);
      setSelectedDetail(null);
      setForceCancelTarget(null);
      setScopeState((prev) => {
        if (prev === next) {
          return prev;
        }
        initializedRef.current = false;
        knownStatusRef.current = new Map();
        return next;
      });
    },
    [commitTasks, isAdmin, effectiveScope],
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
        setRequestError(null);
      }
    } catch (err: unknown) {
      if (refreshUpdatesRef.current === updates) {
        setRequestError(`读取异步任务失败：${messageOf(err)}`);
      }
    } finally {
      if (refreshUpdatesRef.current === updates) {
        refreshUpdatesRef.current = null;
        setRefreshing(false);
      }
    }
  }, [authenticated, effectiveScope, applySnapshot]);

  const submitReleaseOccupancy = useCallback(
    async (task: TaskSummary) => {
      const taskId = task.id;
      if (!isAdmin || task.releaseSupported !== true) {
        throw new Error('当前任务不支持解除占用，或当前账号无权执行此操作');
      }
      if (!Number.isSafeInteger(taskId) || taskId <= 0) {
        throw new Error('任务编号无效，未提交解除占用请求');
      }
      if (releasingTaskIdRef.current !== null) {
        throw new Error(
          releasingTaskIdRef.current === taskId
            ? '该任务正在解除占用，请勿重复提交'
            : '另一项任务正在解除占用，请等待结果后再操作',
        );
      }
      const epoch = viewEpochRef.current;
      releasingTaskIdRef.current = taskId;
      try {
        let updated: TaskSummary;
        try {
          updated = await taskApi.releaseTask(taskId);
        } catch (error: unknown) {
          if (viewEpochRef.current === epoch) {
            // 结果未知或失败都只读刷新任务中心核对，重发需手动操作
            void refresh();
          }
          throw error;
        }
        if (viewEpochRef.current !== epoch) {
          return;
        }
        if (!updated || typeof updated !== 'object' || !releaseReceiptMatches(task, updated)) {
          void refresh();
          throw new Error(
            '解除占用回执与原任务不一致；请刷新任务中心核对。',
          );
        }
        applyReleasedTask(updated);
        setReleaseTarget(null);
        const naturallyEnded = updated.status !== 'interrupted';
        Notification.success({
          id: `task-release-${taskId}`,
          theme: 'light',
          duration: 6,
          title: `任务 #${taskId} 的占用已解除`,
          content: naturallyEnded
            ? `任务当前状态为「${taskStatusMeta(updated.status).label}」，面板保留原结果；占用已释放，未重发原操作。`
            : '面板已停止跟踪并释放业务占用；节点上的原操作可能仍在执行。原任务卡与编号保留供核对。',
        });
        // 任务中心与当前可见的领域读模型都只读重读；不重放任何业务写操作
        void refresh();
        reloadStatus();
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event(TASKS_RELEASED_EVENT));
        }
      } finally {
        if (viewEpochRef.current === epoch && releasingTaskIdRef.current === taskId) {
          releasingTaskIdRef.current = null;
        }
      }
    },
    [applyReleasedTask, isAdmin, refresh, reloadStatus],
  );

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
      const merged = filterRemovedTasks(
        filterRetainedTasks(mergeTaskPage(tasksRef.current, retainedItems), retentionRef.current),
        removedTaskIdsRef.current,
      );
      for (const item of retainedItems) {
        if (!knownStatusRef.current.has(item.id)) {
          const chosen = merged.find((entry) => entry.id === item.id);
          if (chosen !== undefined) {
            knownStatusRef.current.set(chosen.id, chosen.status);
          }
        }
      }
      commitTasks(merged);
      setNextBefore(page.nextBefore);
      setRequestError(null);
    } catch (err: unknown) {
      if (loadMoreRequestRef.current === request) {
        setRequestError(`加载更多任务失败：${messageOf(err)}`);
      }
    } finally {
      if (loadMoreRequestRef.current === request) {
        loadMoreRequestRef.current = null;
        setLoadingMore(false);
      }
    }
  }, [authenticated, commitTasks, effectiveScope, loadingMore, nextBefore]);

  // 登录态与范围变更时建立实时 WebSocket 订阅，并在断线后指数退避重连
  useEffect(() => {
    viewEpochRef.current += 1;
    removingTaskIdRef.current = null;
    releasingTaskIdRef.current = null;
    setReleaseTarget(null);
    if (!authenticated) {
      retentionRef.current = new Map();
      retentionUserRef.current = undefined;
      removedTaskIdsRef.current = new Set();
      setForceCancelTarget(null);
      setReleaseTarget(null);
      commitTasks([]);
      setNextBefore(undefined);
      setDrawerOpen(false);
      setSelectedDetail(null);
      initializedRef.current = false;
      knownStatusRef.current = new Map();
      notifiedRef.current = new Set();
      return;
    }

    if (retentionUserRef.current !== user?.username) {
      retentionRef.current = new Map();
      removedTaskIdsRef.current = new Set();
      retentionUserRef.current = user?.username;
    }
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer = 0;
    let stopReconnect = false;
    /** 仅接收当前连接的事件；旧连接迟到的快照或任务帧不能覆盖新连接结果 */
    let connectionSeq = 0;
    initializedRef.current = false;
    knownStatusRef.current = new Map();
    reconnectAttemptRef.current = 0;

    const connect = () => {
      if (disposed || stopReconnect) {
        return;
      }
      const connection = ++connectionSeq;
      setStreamState(reconnectAttemptRef.current === 0 ? 'connecting' : 'reconnecting');
      let ws: WebSocket;
      try {
        ws = new WebSocket(
          tasksStreamUrl(effectiveScope, window.location.href),
          TASKS_STREAM_SUBPROTOCOL,
        );
      } catch (err: unknown) {
        setStreamState('error');
        setStreamError(`无法建立实时任务连接：${messageOf(err)}`);
        scheduleReconnect();
        return;
      }
      socket = ws;
      ws.onmessage = (event: MessageEvent) => {
        if (disposed || connection !== connectionSeq || typeof event.data !== 'string') {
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
          // 只有当前连接收到有效快照才算恢复；半开短命连接不能清零退避
          reconnectAttemptRef.current = 0;
          setStreamState('live');
          setStreamError(null);
          setRequestError(null);
        } else if (frame.type === 'task') {
          applyIncomingTask(frame.task, frame.retainedFromId);
        } else if (frame.type === 'removed') {
          applyRemovedTask(frame.taskId, 'stream');
        } else if (frame.type === 'error') {
          if (taskStreamErrorStopsReconnect(frame.code)) {
            stopReconnect = true;
            setStreamState('error');
            setStreamError(frame.message === '' ? '实时任务连接已中断' : frame.message);
          } else {
            // 面板读会话暂时不可用：保留现有任务，等连接关闭后按退避重连并由新快照恢复
            setStreamState('reconnecting');
            setStreamError(
              frame.message === ''
                ? frame.code === 'sessionUnavailable'
                  ? '面板暂时无法读取会话，正在重新连接'
                  : '实时任务连接已中断，正在重新连接'
                : frame.message,
            );
          }
        }
      };
      ws.onerror = () => {
        if (disposed || connection !== connectionSeq) {
          return;
        }
        setStreamState('reconnecting');
      };
      ws.onclose = () => {
        if (disposed || stopReconnect || connection !== connectionSeq) {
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
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        socket.close();
      }
    };
  }, [
    authenticated,
    user?.username,
    user?.role,
    effectiveScope,
    applyIncomingTask,
    applyRemovedTask,
    applySnapshot,
    commitTasks,
  ]);

  const activeCount = useMemo(
    () => tasks.reduce((count, item) => count + (isActiveTaskStatus(item.status) ? 1 : 0), 0),
    [tasks],
  );

  const selectedTask = useMemo(() => {
    if (selectedDetail === null || removedTaskIdsRef.current.has(selectedDetail.id)) {
      return null;
    }
    return retainedTaskDetail(selectedDetail.id, selectedDetail.fallback, tasks, retentionRef.current);
  }, [selectedDetail, tasks]);

  const upgradeBlockReason = useUpgradeBlockReason();
  const error = streamError ?? requestError;
  const resumeUpgrade =
    isAdmin &&
    onNavigate !== undefined &&
    selectedTask !== null &&
    user !== undefined &&
    canResumeNodeUpgradeTask(selectedTask, user.username)
      ? () => {
          closeTaskDetail();
          setDrawerOpen(false);
          onNavigate('upgrade');
        }
      : undefined;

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
      <TaskDetailModal
        task={selectedTask}
        onClose={closeTaskDetail}
        onForceCancel={requestForceCancel}
        onReleaseOccupancy={
          isAdmin && selectedTask?.releaseSupported === true ? requestReleaseOccupancy : undefined
        }
        onResumeUpgrade={resumeUpgrade}
        upgradeBlockReason={upgradeBlockReason}
      />
      <ForceCancelTaskModal
        task={forceCancelTarget}
        onSubmit={submitForceCancel}
        onClose={closeForceCancel}
        onRecheck={verifyForceCancel}
      />
      <ReleaseTaskModal
        task={releaseTarget}
        onSubmit={submitReleaseOccupancy}
        onClose={closeReleaseOccupancy}
      />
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
