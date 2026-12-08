import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/http';
import { systemUpgradeApi, type NodeApplicationBatch } from '../api/systemUpgrade';
import { messageOf } from '../lib/format';
import {
  isNodeBatchTerminal,
  nodeBatchRetryDelay,
  NODE_BATCH_POLL_MS,
} from '../lib/systemUpgradeNode';

export type NodeBatchFailureKind = 'missing' | 'auth' | 'forbidden' | 'transient';

export type NodeBatchPollingPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface NodeBatchPolling {
  phase: NodeBatchPollingPhase;
  data?: NodeApplicationBatch;
  /** 最近一次读取失败的原因；成功后清空 */
  error?: string;
  /** missing=没有该批次，auth/forbidden=权限，transient=可重试 */
  failureKind?: NodeBatchFailureKind;
  failures: number;
  exhausted: boolean;
  updatedAt?: number;
  reload: () => void;
}

interface PollState {
  phase: NodeBatchPollingPhase;
  data?: NodeApplicationBatch;
  error?: string;
  failureKind?: NodeBatchFailureKind;
  failures: number;
  exhausted: boolean;
  updatedAt?: number;
}

const IDLE: PollState = { phase: 'idle', failures: 0, exhausted: false };

/**
 * 按批次编号轮询节点升级回执。只在批次仍有活动节点时继续；
 * 全部终态、404、401、403 停止自动读取。网络/5xx 按递增间隔重试，
 * 达到上限后交给用户手动刷新；页面隐藏时暂停。
 */
export function useNodeApplicationPolling(
  batchID: string | undefined,
  enabled: boolean,
): NodeBatchPolling {
  const [state, setState] = useState<PollState>(IDLE);
  const [reloadToken, setReloadToken] = useState(0);
  const generation = useRef(0);
  const knownId = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!enabled || batchID === undefined) {
      knownId.current = undefined;
      setState(IDLE);
      return;
    }
    if (knownId.current !== batchID) {
      knownId.current = batchID;
      setState({ phase: 'loading', failures: 0, exhausted: false });
    } else {
      setState((previous) => ({
        phase: 'loading',
        data: previous.data,
        updatedAt: previous.updatedAt,
        failures: 0,
        exhausted: false,
      }));
    }

    const current = ++generation.current;
    const activeId = batchID;
    let stopped = false;
    let inFlight = false;
    let failures = 0;
    let timer: number | undefined;

    function clearTimer() {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    }

    function schedule(delay: number) {
      clearTimer();
      if (stopped || document.visibilityState === 'hidden') {
        return;
      }
      timer = window.setTimeout(run, delay);
    }

    function run() {
      clearTimer();
      if (stopped || inFlight || document.visibilityState === 'hidden') {
        return;
      }
      inFlight = true;
      systemUpgradeApi
        .getNodeApplication(activeId)
        .then((data) => {
          if (stopped || generation.current !== current) {
            return;
          }
          failures = 0;
          setState({ phase: 'ready', data, failures: 0, exhausted: false, updatedAt: Date.now() });
          if (!isNodeBatchTerminal(data)) {
            schedule(NODE_BATCH_POLL_MS);
          }
        })
        .catch((error: unknown) => {
          if (stopped || generation.current !== current) {
            return;
          }
          const status = error instanceof ApiError ? error.status : -1;
          if (status === 404) {
            setState((previous) => ({
              ...previous,
              phase: 'error',
              error: messageOf(error),
              failureKind: 'missing',
              exhausted: false,
            }));
            return;
          }
          if (status === 401 || status === 403) {
            setState((previous) => ({
              ...previous,
              phase: 'error',
              error: messageOf(error),
              failureKind: status === 401 ? 'auth' : 'forbidden',
              exhausted: false,
            }));
            return;
          }
          failures += 1;
          const delay = nodeBatchRetryDelay(failures);
          setState((previous) => ({
            phase: 'error',
            data: previous.data,
            error: messageOf(error),
            failureKind: 'transient',
            failures,
            exhausted: delay === undefined,
            updatedAt: previous.updatedAt,
          }));
          if (delay !== undefined) {
            schedule(delay);
          }
        })
        .finally(() => {
          inFlight = false;
        });
    }

    const handleVisibility = () => {
      if (stopped) {
        return;
      }
      if (document.visibilityState === 'visible') {
        run();
      } else {
        clearTimer();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    run();

    return () => {
      stopped = true;
      generation.current += 1;
      clearTimer();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [batchID, enabled, reloadToken]);

  const reload = useCallback(() => {
    setReloadToken((value) => value + 1);
  }, []);

  return { ...state, reload };
}
