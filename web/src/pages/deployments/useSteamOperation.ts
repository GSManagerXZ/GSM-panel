import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeployOperationView } from '../../api/gameDeployments';
import { messageOf } from '../../lib/format';
import { operationPhaseMeta, pollRetryDelayMs, steamReadApplies } from './model';

export interface SteamOperationTracker<T extends DeployOperationView = DeployOperationView> {
  operation: T | undefined;
  /** 最近一次读取失败原因；不代表操作失败 */
  readError: string | undefined;
  track: (operation: T) => void;
  reset: () => void;
  reload: () => void;
}

/**
 * 按原操作编号只读查询，直到终态或 needsReview。Steam 与 Minecraft 共用同一套回执字段。
 * 页面隐藏时暂停计时；进行中读取失败仍继续重试，只有终态/待核查的显式重读失败才停。
 * 不会因为读取失败重发原任务。
 * active 用于弹窗关闭后停止轮询；重新打开时按原编号继续。
 * reload 立即真实查询一次，即使当前处于 needsReview/终态；若节点已恢复进行中，
 * 则按返回的新阶段继续轮询。
 */
export function useSteamOperation<T extends DeployOperationView>(
  read: (operationId: string) => Promise<T>,
  active: boolean,
): SteamOperationTracker<T> {
  const [operation, setOperation] = useState<T | undefined>(undefined);
  const [readError, setReadError] = useState<string | undefined>(undefined);
  const [seq, setSeq] = useState(0);
  const readRef = useRef(read);
  readRef.current = read;
  /** 读取代次：track/reset/reload 递增，旧请求返回时不得覆盖新状态或新挑战 */
  const generationRef = useRef(0);
  /** 已消费的重读序号；seq 变化即视为显式重读，必须真实查询一次 */
  const consumedSeqRef = useRef(0);

  const operationId = operation?.operationId ?? '';
  const phaseMeta = operationPhaseMeta(operation?.phase);
  const stopPolling = phaseMeta.stopPolling;

  useEffect(() => {
    if (!active || operationId === '') {
      return;
    }
    const manual = seq !== consumedSeqRef.current;
    consumedSeqRef.current = seq;
    if (stopPolling && !manual) {
      return;
    }
    const generation = generationRef.current;
    let cancelled = false;
    let timer = 0;
    const tick = async () => {
      if (cancelled) {
        return;
      }
      if (document.visibilityState === 'hidden') {
        timer = window.setTimeout(tick, 2_000);
        return;
      }
      try {
        const next = await readRef.current(operationId);
        if (cancelled || !steamReadApplies(generation, generationRef.current)) {
          return;
        }
        setOperation(next);
        setReadError(undefined);
        if (!operationPhaseMeta(next.phase).stopPolling) {
          timer = window.setTimeout(tick, 1_500);
        }
      } catch (error: unknown) {
        if (cancelled || !steamReadApplies(generation, generationRef.current)) {
          return;
        }
        setReadError(messageOf(error));
        // 进行中仍继续查询；终态/待核查的显式重读失败保留原结果，等待用户再次重读
        const retryMs = pollRetryDelayMs(stopPolling);
        if (retryMs !== undefined) {
          timer = window.setTimeout(tick, retryMs);
        }
      }
    };
    if (manual) {
      void tick();
    } else {
      timer = window.setTimeout(tick, 1_000);
    }
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active, operationId, stopPolling, seq]);

  const track = useCallback((next: T) => {
    generationRef.current += 1;
    setReadError(undefined);
    setOperation(next);
    setSeq((value) => value + 1);
  }, []);

  const reset = useCallback(() => {
    generationRef.current += 1;
    setOperation(undefined);
    setReadError(undefined);
  }, []);

  const reload = useCallback(() => {
    generationRef.current += 1;
    setReadError(undefined);
    setSeq((value) => value + 1);
  }, []);

  return { operation, readError, track, reset, reload };
}
