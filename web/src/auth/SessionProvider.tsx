import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { adminApi } from '../api/admin';
import { ApiError, SESSION_EXPIRED_EVENT, api } from '../api/http';
import type { SessionUser } from '../federation/contract';

type SessionPhase = 'loading' | 'anonymous' | 'authenticated';

interface SessionState {
  phase: SessionPhase;
  user?: SessionUser;
  /** 会话校验失败的原因；401 表示未登录，不算错误 */
  error?: string;
}

interface SessionContextValue {
  state: SessionState;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<string | null>;
  clearSession: () => void;
  setAssistantDockVisible: (visible: boolean) => Promise<boolean>;
  setPageBackgroundUrl: (url: string) => Promise<string>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return '未知错误';
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ phase: 'loading' });
  const generation = useRef(0);

  useEffect(() => {
    const current = ++generation.current;
    api
      .session()
      .then((user) => {
        if (generation.current !== current) {
          return;
        }
        setState({ phase: 'authenticated', user });
      })
      .catch((error: unknown) => {
        if (generation.current !== current) {
          return;
        }
        if (error instanceof ApiError && error.status === 401) {
          setState({ phase: 'anonymous' });
          return;
        }
        setState({ phase: 'anonymous', error: `校验登录状态失败：${messageOf(error)}` });
      });
  }, []);

  // 任何已认证请求收到 401 都说明会话已失效：退回登录页，避免页面继续显示过期数据
  useEffect(() => {
    const handleExpired = () => {
      setState((previous) =>
        previous.phase === 'authenticated'
          ? { phase: 'anonymous', error: '登录状态已失效，请重新登录。' }
          : previous,
      );
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, handleExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, handleExpired);
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    generation.current += 1;
    await api.login(username, password);
    const user = await api.session();
    setState({ phase: 'authenticated', user });
  }, []);

  const logout = useCallback(async () => {
    generation.current += 1;
    let failure: string | null = null;
    try {
      await api.logout();
    } catch (error) {
      failure = `已清除本页登录状态，但通知后端退出失败：${messageOf(error)}`;
    }
    setState({ phase: 'anonymous' });
    return failure;
  }, []);

  /** 服务端已撤销当前会话（如本人重置密码成功）时，直接回到登录页，不再请求退出接口 */
  const clearSession = useCallback(() => {
    generation.current += 1;
    setState({ phase: 'anonymous' });
  }, []);

  const setAssistantDockVisible = useCallback(async (visible: boolean) => {
    const saved = await adminApi.setAssistantDockVisible(visible);
    if (typeof saved?.visible !== 'boolean') {
      throw new Error('面板响应缺少入口显示状态，未确认保存结果；请刷新页面核对');
    }
    setState((previous) => {
      if (previous.phase !== 'authenticated' || previous.user === undefined) return previous;
      return { ...previous, user: { ...previous.user, assistantDockVisible: saved.visible } };
    });
    return saved.visible;
  }, []);

  const setPageBackgroundUrl = useCallback(async (url: string) => {
    const saved = await adminApi.setPageBackground(url);
    if (typeof saved?.url !== 'string') {
      throw new Error('面板响应缺少页面背景地址，未确认保存结果；请刷新页面核对');
    }
    setState((previous) => {
      if (previous.phase !== 'authenticated' || previous.user === undefined) return previous;
      return { ...previous, user: { ...previous.user, pageBackgroundUrl: saved.url } };
    });
    return saved.url;
  }, []);

  const value = useMemo<SessionContextValue>(
    () => ({ state, login, logout, clearSession, setAssistantDockVisible, setPageBackgroundUrl }),
    [state, login, logout, clearSession, setAssistantDockVisible, setPageBackgroundUrl],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const context = useContext(SessionContext);
  if (context === null) {
    throw new Error('useSession 必须在 SessionProvider 内使用');
  }
  return context;
}
