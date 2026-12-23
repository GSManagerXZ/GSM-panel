/**
 * 隧道异步操作跟踪：提交拿到 202 后按返回的操作编号轮询，直到终态或停止。
 * 只把操作编号与定位信息保存到 sessionStorage；页面刷新或重新打开对话框时按原编号核对，不重发请求。
 * 查询失败时停止自动轮询，保留最后一次回执并交给用户点击「重新核对原编号」。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { tunnelsApi, type TunnelOperation } from '../../api/tunnels';
import { messageOf } from '../../lib/format';
import {
  isActiveOperationPhase,
  readTrackedOps,
  removeTrackedOp,
  trackedOpsFor,
  upsertTrackedOp,
  type TrackedOp,
  type TrackedOpOrigin,
} from './model';

export const OPERATION_POLL_MS = 1200;

export interface OperationEntry {
  record: TrackedOp;
  result?: TunnelOperation;
  /** 最近一次按原编号查询失败的原因；有值时不会自动继续轮询 */
  error?: string;
  /** 正在按原编号查询或轮询中 */
  checking: boolean;
}

interface UseTunnelOperationsOptions {
  origin: TrackedOpOrigin;
  instanceId?: string;
  onSettled: (record: TrackedOp, result: TunnelOperation) => void | Promise<void>;
}

function sessionStore(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function useTunnelOperations({ origin, instanceId, onSettled }: UseTunnelOperationsOptions) {
  const [entries, setEntries] = useState<OperationEntry[]>([]);
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const controllersRef = useRef(new Map<string, AbortController>());

  const alive = useCallback(
    (generation: number) => mountedRef.current && generationRef.current === generation,
    [],
  );

  const patchEntry = useCallback((operationId: string, patch: Partial<OperationEntry>) => {
    if (!mountedRef.current) {
      return;
    }
    setEntries((previous) =>
      previous.map((entry) =>
        entry.record.operationId === operationId ? { ...entry, ...patch } : entry,
      ),
    );
  }, []);

  const settle = useCallback(
    async (record: TrackedOp, result: TunnelOperation, generation: number) => {
      patchEntry(record.operationId, { result, checking: false, error: undefined });
      try {
        await onSettledRef.current(record, result);
      } catch {
        // 权威列表刷新失败由对应读取区自己提示并允许重试；这里不改写操作结果
      }
      // 只有确认成功才清掉原编号记录；其余终态保留回执，刷新后仍可按原编号核对
      if (result.phase === 'succeeded') {
        removeTrackedOp(sessionStore(), record.operationId);
        if (alive(generation)) {
          setEntries((previous) =>
            previous.filter((entry) => entry.record.operationId !== record.operationId),
          );
        }
      }
    },
    [alive, patchEntry],
  );

  const follow = useCallback(
    async (
      record: TrackedOp,
      initial: TunnelOperation,
      generation: number,
    ): Promise<TunnelOperation> => {
      const controller = new AbortController();
      controllersRef.current.get(record.operationId)?.abort();
      controllersRef.current.set(record.operationId, controller);
      let current = initial;
      try {
        while (isActiveOperationPhase(current.phase) && !controller.signal.aborted) {
          await sleep(OPERATION_POLL_MS, controller.signal);
          if (controller.signal.aborted || !alive(generation)) {
            return current;
          }
          current = await tunnelsApi.getOperation(record.operationId);
          if (controller.signal.aborted || !alive(generation)) {
            return current;
          }
          patchEntry(record.operationId, {
            result: current,
            checking: isActiveOperationPhase(current.phase),
            error: undefined,
          });
        }
        if (!controller.signal.aborted && alive(generation)) {
          await settle(record, current, generation);
        }
        return current;
      } catch (error: unknown) {
        if (!controller.signal.aborted && alive(generation)) {
          patchEntry(record.operationId, { checking: false, error: messageOf(error) });
        }
        return current;
      } finally {
        if (controllersRef.current.get(record.operationId) === controller) {
          controllersRef.current.delete(record.operationId);
        }
      }
    },
    [alive, patchEntry, settle],
  );

  const resume = useCallback(
    async (record: TrackedOp, generation: number): Promise<TunnelOperation | undefined> => {
      patchEntry(record.operationId, { checking: true, error: undefined });
      try {
        const result = await tunnelsApi.getOperation(record.operationId);
        if (!alive(generation)) {
          return undefined;
        }
        if (isActiveOperationPhase(result.phase)) {
          patchEntry(record.operationId, {
            result,
            checking: true,
            error: undefined,
          });
          return await follow(record, result, generation);
        }
        await settle(record, result, generation);
        return result;
      } catch (error: unknown) {
        if (alive(generation)) {
          patchEntry(record.operationId, { checking: false, error: messageOf(error) });
        }
        return undefined;
      }
    },
    [alive, follow, patchEntry, settle],
  );

  // 进入页面/打开对话框：按本页范围恢复上次保存的原操作并按原编号核对，绝不重发提交
  useEffect(() => {
    mountedRef.current = true;
    generationRef.current += 1;
    const generation = generationRef.current;
    for (const controller of controllersRef.current.values()) {
      controller.abort();
    }
    controllersRef.current.clear();
    const restored = trackedOpsFor(readTrackedOps(sessionStore()), origin, instanceId);
    setEntries(restored.map((record) => ({ record, checking: true })));
    for (const record of restored) {
      void resume(record, generation);
    }
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      for (const controller of controllersRef.current.values()) {
        controller.abort();
      }
      controllersRef.current.clear();
    };
  }, [origin, instanceId, resume]);

  /**
   * 已生成操作编号（= 请求编号）后调用：持久化原编号并开始按编号跟进。
   * 已有 202 受理回执时传入 initial；受理结果不明（网络/超时/5xx）时省略 initial，直接按原号只读核对。
   * 返回终态结果，轮询中断或查询失败时返回 undefined。
   */
  const start = useCallback(
    async (record: TrackedOp, initial?: TunnelOperation): Promise<TunnelOperation | undefined> => {
      upsertTrackedOp(sessionStore(), record);
      const generation = generationRef.current;
      if (!mountedRef.current) {
        return undefined;
      }
      setEntries((previous) => {
        const rest = previous.filter((entry) => entry.record.operationId !== record.operationId);
        return [
          ...rest,
          {
            record,
            result: initial,
            checking: initial === undefined || isActiveOperationPhase(initial.phase),
          },
        ];
      });
      if (initial === undefined) {
        return await resume(record, generation);
      }
      if (!isActiveOperationPhase(initial.phase)) {
        await settle(record, initial, generation);
        return initial;
      }
      return await follow(record, initial, generation);
    },
    [follow, resume, settle],
  );

  /** 用户显式要求按原编号重新核对（needsReview、轮询失败或页面恢复后仍不确定时） */
  const recheck = useCallback(
    async (operationId: string): Promise<TunnelOperation | undefined> => {
      const record = entries.find((entry) => entry.record.operationId === operationId)?.record;
      if (record === undefined) {
        return undefined;
      }
      controllersRef.current.get(operationId)?.abort();
      controllersRef.current.delete(operationId);
      return await resume(record, generationRef.current);
    },
    [entries, resume],
  );

  /** 关闭回执：只清本地记录，不取消或重发节点任务 */
  const dismiss = useCallback((operationId: string) => {
    controllersRef.current.get(operationId)?.abort();
    controllersRef.current.delete(operationId);
    removeTrackedOp(sessionStore(), operationId);
    if (mountedRef.current) {
      setEntries((previous) =>
        previous.filter((entry) => entry.record.operationId !== operationId),
      );
    }
  }, []);

  const busy = entries.some(
    (entry) =>
      entry.checking ||
      (entry.result !== undefined &&
        isActiveOperationPhase(entry.result.phase) &&
        entry.error === undefined),
  );

  return { entries, busy, start, recheck, dismiss };
}
