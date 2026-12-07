import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/http';
import { systemUpgradeApi, type Inspection } from '../api/systemUpgrade';
import { messageOf } from '../lib/format';
import { isActiveInspectionStatus } from '../lib/systemUpgrade';

export type InspectionPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface InspectionPolling {
  phase: InspectionPhase;
  data?: Inspection;
  /** 最近一次读取失败的原因；成功后清空 */
  error?: string;
  /** 最近一次成功读取的时间，用于说明数据新鲜度 */
  updatedAt?: number;
  reload: () => void;
}

interface PollState {
  phase: InspectionPhase;
  data?: Inspection;
  error?: string;
  updatedAt?: number;
}

const POLL_INTERVAL_MS = 2_000;
const RETRY_INTERVAL_MS = 5_000;

/**
 * 按预检编号轮询分析状态。
 * 只在排队中/分析中继续；页面隐藏时停表，回到前台立即补读一次。
 * 404 表示记录已过期或面板重启，交给调用方清除本地编号并回到上传页。
 * handleNotFound 必须用 useCallback 固定引用，否则会反复重启轮询。
 */
export function useInspectionPolling(
  inspectionId: string | undefined,
  handleNotFound: (inspectionID: string) => void,
): InspectionPolling {
  const [state, setState] = useState<PollState>({ phase: 'idle' });
  const [reloadToken, setReloadToken] = useState(0);
  const generation = useRef(0);
  const knownId = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (inspectionId === undefined) {
      knownId.current = undefined;
      setState({ phase: 'idle' });
      return;
    }
    if (knownId.current !== inspectionId) {
      knownId.current = inspectionId;
      setState({ phase: 'loading' });
    }

    const current = ++generation.current;
    const activeId = inspectionId;
    let stopped = false;
    let inFlight = false;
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
        .getInspection(activeId)
        .then((data) => {
          if (stopped || generation.current !== current) {
            return;
          }
          setState({ phase: 'ready', data, updatedAt: Date.now() });
          if (isActiveInspectionStatus(data.status)) {
            schedule(POLL_INTERVAL_MS);
          }
        })
        .catch((error: unknown) => {
          if (stopped || generation.current !== current) {
            return;
          }
          if (error instanceof ApiError && error.status === 404) {
            handleNotFound(activeId);
            setState((previous) => ({
              phase: 'error',
              data: previous.data,
              updatedAt: previous.updatedAt,
              error: '预检记录已失效。',
            }));
            return;
          }
          setState((previous) => ({
            phase: 'error',
            data: previous.data,
            updatedAt: previous.updatedAt,
            error: messageOf(error),
          }));
          // 读取失败不代表分析停止：稍后继续补读，用户也可以手动刷新
          schedule(RETRY_INTERVAL_MS);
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
  }, [inspectionId, reloadToken, handleNotFound]);

  const reload = useCallback(() => {
    setReloadToken((value) => value + 1);
  }, []);

  return { ...state, reload };
}
