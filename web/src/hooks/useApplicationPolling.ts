import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/http';
import { systemUpgradeApi, type PanelUpgradeApplication } from '../api/systemUpgrade';
import { messageOf } from '../lib/format';
import {
  APPLICATION_POLL_MS,
  applicationRetryDelay,
  isTerminalApplicationStatus,
} from '../lib/systemUpgrade';

export type ApplicationFailureKind = 'missing' | 'auth' | 'forbidden' | 'transient';

export type ApplicationPollingPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface ApplicationPolling {
  phase: ApplicationPollingPhase;
  data?: PanelUpgradeApplication;
  /** 最近一次读取失败的原因；成功后清空 */
  error?: string;
  /** 失败分类：missing=没有该编号的记录，auth/forbidden=权限，transient=可重试 */
  failureKind?: ApplicationFailureKind;
  /** 连续读取失败次数 */
  failures: number;
  /** 连续失败达到上限后停止自动重试 */
  exhausted: boolean;
  /** 最近一次成功读取的时间 */
  updatedAt?: number;
  /** 手动重新读取：重置失败计数并立即发起一次请求 */
  reload: () => void;
}

interface PollState {
  phase: ApplicationPollingPhase;
  data?: PanelUpgradeApplication;
  error?: string;
  failureKind?: ApplicationFailureKind;
  failures: number;
  exhausted: boolean;
  updatedAt?: number;
}

const IDLE: PollState = { phase: 'idle', failures: 0, exhausted: false };

/**
 * 按原预检编号轮询面板升级的持久回执。
 * 只在等待回执期间继续；终态、404、401、403 停止自动读取。
 * 网络、502、503 等可重试失败按递增间隔重试，达到上限后交给用户手动核对。
 * 连接恢复不代表升级成功，页面只展示接口返回的 status。
 */
export function useApplicationPolling(
  inspectionID: string | undefined,
  enabled: boolean,
): ApplicationPolling {
  const [state, setState] = useState<PollState>(IDLE);
  const [reloadToken, setReloadToken] = useState(0);
  const generation = useRef(0);
  const knownId = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!enabled || inspectionID === undefined) {
      knownId.current = undefined;
      setState(IDLE);
      return;
    }
    if (knownId.current !== inspectionID) {
      knownId.current = inspectionID;
      setState({ phase: 'loading', failures: 0, exhausted: false });
    } else {
      // 手动重新读取：清掉上一次失败提示，已读到的回执继续显示到新结果返回
      setState((previous) => ({
        phase: 'loading',
        data: previous.data,
        updatedAt: previous.updatedAt,
        failures: 0,
        exhausted: false,
      }));
    }

    const current = ++generation.current;
    const activeId = inspectionID;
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
        .getApplication(activeId)
        .then((data) => {
          if (stopped || generation.current !== current) {
            return;
          }
          failures = 0;
          setState({ phase: 'ready', data, failures: 0, exhausted: false, updatedAt: Date.now() });
          if (!isTerminalApplicationStatus(data.status)) {
            schedule(APPLICATION_POLL_MS);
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
          const delay = applicationRetryDelay(failures);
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
  }, [inspectionID, enabled, reloadToken]);

  const reload = useCallback(() => {
    setReloadToken((value) => value + 1);
  }, []);

  return { ...state, reload };
}
