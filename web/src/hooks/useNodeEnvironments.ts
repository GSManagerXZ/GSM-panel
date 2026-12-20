import { useCallback, useEffect, useRef, useState } from 'react';
import {
  environmentsApi,
  type EnvironmentOperation,
  type NodeEnvironments,
} from '../api/environments';
import { isAbortError } from '../api/requestAbort';
import { messageOf } from '../lib/format';
import {
  mergeSubmittedOperation,
  needsEnvironmentPolling,
  visibleEnvironmentState,
  type EnvironmentSnapshotState,
} from '../pages/environments/model';

export type EnvironmentPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface NodeEnvironmentsState {
  phase: EnvironmentPhase;
  /** 只保留属于当前节点的那份快照；换节点当帧即不可见，失权当帧即清空 */
  data?: NodeEnvironments;
  error?: string;
  /** 正在刷新（已有数据时不隐藏内容） */
  refreshing: boolean;
  /** 每次成功读取环境快照递增；提交方据此确认某次重读发生在本轮提交之后 */
  snapshotSeq: number;
  reload: () => void;
  /** 把刚受理的操作并入当前快照，等下一次查询覆盖 */
  applyOperation: (operation: EnvironmentOperation) => void;
}

/** 进行中操作的轮询间隔；终态后停止，避免页面长期空转 */
const ACTIVE_POLL_MS = 4_000;

function statusOf(error: unknown): number | undefined {
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? (error as { status?: unknown }).status
      : undefined;
  return typeof status === 'number' ? status : undefined;
}

/**
 * 读取目标节点环境快照。按「节点 + 模式/目标指纹」与请求代次隔离：未选节点时不发请求，
 * 换节点或切换单节点/预览会当帧丢弃旧视图并重读，迟到的旧工作区响应一律不写回；
 * 响应还会再核对 nodeId。正常名册轮询不改指纹，因此不会被反复重建。
 * 仍有进行中或待核查操作时继续只读轮询（待核查可能由后端对账后收口）；页面隐藏时暂停，回到前台再查。
 * 离开页面、换节点或换模式会用 AbortSignal 取消只读请求；已提交的安装任务不受影响。
 */
export function useNodeEnvironments(
  nodeId: string,
  enabled = true,
  /** 共享上下文的模式/目标指纹；同 ID 切换单节点与预览时也要重建工作区 */
  scope = '',
): NodeEnvironmentsState {
  const [state, setState] = useState<EnvironmentSnapshotState>({ phase: 'idle' });
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const generation = useRef(0);
  const dataRef = useRef<NodeEnvironments | undefined>(undefined);
  const snapshotSeqRef = useRef(0);
  const workspaceRef = useRef('');
  /** 当前 state 是在哪个工作区下写入的；换模式当帧据此丢弃旧能力 */
  const stateWorkspace = useRef('');
  const workspaceKey = nodeId === '' ? '' : `${nodeId}|${scope}`;

  const run = useCallback(
    async (targetNodeId: string, generationAtStart: number, signal: AbortSignal, key: string) => {
      try {
        const data = await environmentsApi.get(targetNodeId, signal);
        if (generation.current !== generationAtStart) {
          return;
        }
        stateWorkspace.current = key;
        // 后端已按登记身份返回；仍核对一次，绝不把别的节点快照当成当前目标
        if (data.nodeId !== targetNodeId) {
          dataRef.current = undefined;
          setState({
            phase: 'error',
            error: '环境快照的节点编号与当前目标不一致；已丢弃该结果，请刷新核对。',
          });
          return;
        }
        dataRef.current = data;
        snapshotSeqRef.current += 1;
        setState({ phase: 'ready', data });
      } catch (error: unknown) {
        if (generation.current !== generationAtStart || isAbortError(error)) {
          return;
        }
        stateWorkspace.current = key;
        // 失权：当帧清空旧数据，避免用已无权读取的状态继续显示或派生提交
        if (statusOf(error) === 403) {
          dataRef.current = undefined;
          setState({ phase: 'error', error: messageOf(error) });
          return;
        }
        const previous = dataRef.current;
        setState({
          phase: 'error',
          ...(previous === undefined ? {} : { data: previous }),
          error: messageOf(error),
        });
      }
    },
    [],
  );

  useEffect(() => {
    if (!enabled || nodeId === '') {
      generation.current += 1;
      dataRef.current = undefined;
      workspaceRef.current = '';
      stateWorkspace.current = '';
      setState({ phase: 'idle' });
      setRefreshing(false);
      return;
    }
    // 换节点或换模式：先作废旧代次并清空视图，避免把旧工作区的状态显示成新目标
    if (workspaceRef.current !== workspaceKey) {
      workspaceRef.current = workspaceKey;
      dataRef.current = undefined;
      stateWorkspace.current = workspaceKey;
      setState({ phase: 'loading' });
    }
    const current = ++generation.current;
    const controller = new AbortController();
    setRefreshing(dataRef.current !== undefined);
    void run(nodeId, current, controller.signal, workspaceKey).finally(() => {
      if (generation.current === current) {
        setRefreshing(false);
      }
    });
    return () => {
      generation.current += 1;
      controller.abort();
    };
  }, [enabled, nodeId, run, tick, workspaceKey]);

  // 有进行中或待核查操作时继续只读查询原快照：后端按原编号对账并可能收口 needsReview；
  // 页面只查询，不重发，也不把待核查当成终态。页面隐藏时暂停，回到前台再由可见性事件重查。
  const hasActive = state.data !== undefined && needsEnvironmentPolling(state.data.operations);
  useEffect(() => {
    if (!enabled || nodeId === '' || !hasActive) {
      return;
    }
    let timer = 0;
    const schedule = () => {
      timer = window.setTimeout(() => {
        if (document.visibilityState === 'hidden') {
          schedule();
          return;
        }
        setTick((value) => value + 1);
      }, ACTIVE_POLL_MS);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [enabled, hasActive, nodeId, state.data]);

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible' && enabled && nodeId !== '' && hasActive) {
        setTick((value) => value + 1);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [enabled, hasActive, nodeId]);

  const reload = useCallback(() => setTick((value) => value + 1), []);

  const applyOperation = useCallback((operation: EnvironmentOperation) => {
    const previous = dataRef.current;
    if (previous === undefined || previous.nodeId !== operation.nodeId) {
      return;
    }
    setState((current) => {
      const merged = mergeSubmittedOperation(current, operation);
      if (merged === undefined) {
        return current;
      }
      dataRef.current = merged.data;
      return merged;
    });
  }, []);

  // 只暴露属于当前工作区的快照：同 ID 换模式的那一帧不显示旧能力，也不放行写入
  const visible = visibleEnvironmentState({
    enabled,
    nodeId,
    workspaceKey,
    stateWorkspaceKey: stateWorkspace.current,
    state,
  });
  return {
    phase: visible.phase,
    ...(visible.data === undefined ? {} : { data: visible.data }),
    ...(visible.error === undefined ? {} : { error: visible.error }),
    refreshing: visible.data === undefined ? false : refreshing,
    snapshotSeq: snapshotSeqRef.current,
    reload,
    applyOperation,
  };
}
