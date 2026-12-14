import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, api } from '../api/http';
import type { PanelStatus } from '../federation/contract';
import { upgradeBlockReason } from '../lib/deploymentMode';

export type StatusPhase = 'loading' | 'ready' | 'error';

interface StatusState {
  phase: StatusPhase;
  status?: PanelStatus;
  /** 最近一次失败原因；成功读取后清空 */
  error?: string;
  /** 最近一次成功读取的时间，用于说明数据新鲜度 */
  updatedAt?: number;
}

interface StatusContextValue extends StatusState {
  reload: () => void;
}

const StatusContext = createContext<StatusContextValue | null>(null);

function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * 框架状态的唯一来源：登录壳层挂载时读取一次，之后只在用户主动刷新时重读。
 * 刷新期间保留上一次的成功结果，避免页面塌成骨架再长回来。
 */
export function StatusProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<StatusState>({ phase: 'loading' });
  const generation = useRef(0);

  const load = useCallback(() => {
    const current = ++generation.current;
    setState((previous) => ({ phase: 'loading', status: previous.status, updatedAt: previous.updatedAt }));
    api
      .status()
      .then((status) => {
        if (generation.current !== current) {
          return;
        }
        setState({ phase: 'ready', status, updatedAt: Date.now() });
      })
      .catch((error: unknown) => {
        if (generation.current !== current) {
          return;
        }
        setState((previous) => ({
          phase: 'error',
          status: previous.status,
          updatedAt: previous.updatedAt,
          error: `读取框架状态失败：${messageOf(error)}`,
        }));
      });
  }, []);

  useEffect(() => {
    load();
    return () => {
      generation.current += 1;
    };
  }, [load]);

  const value = useMemo<StatusContextValue>(() => ({ ...state, reload: load }), [state, load]);

  return <StatusContext.Provider value={value}>{children}</StatusContext.Provider>;
}

export function useStatus(): StatusContextValue {
  const context = useContext(StatusContext);
  if (context === null) {
    throw new Error('useStatus 必须在 StatusProvider 内使用');
  }
  return context;
}

export function useUpgradeBlockReason(offlineOnly?: boolean) {
  const { phase, status } = useStatus();
  return upgradeBlockReason(phase, status?.deploymentMode, offlineOnly);
}
