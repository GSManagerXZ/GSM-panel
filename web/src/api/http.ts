import type { HealthResponse, PanelStatus, SessionUser } from '../federation/contract';

export interface ApiErrorDetail {
  status: number;
  path: string;
  retryable: boolean;
  /** 后端在 error/message/detail 字段里给出的原因；没有就不填 */
  reason?: string;
}

/** 统一的接口错误：说明哪一步失败、实际原因、是否可重试 */
export class ApiError extends Error {
  readonly status: number;
  readonly path: string;
  readonly retryable: boolean;
  readonly reason: string;

  constructor(message: string, detail: ApiErrorDetail) {
    super(message);
    this.name = 'ApiError';
    this.status = detail.status;
    this.path = detail.path;
    this.retryable = detail.retryable;
    this.reason = detail.reason ?? '';
  }
}

const REQUEST_TIMEOUT_MS = 15_000;

/** 已登录状态下收到 401 时广播：由会话提供者统一退回登录页 */
export const SESSION_EXPIRED_EVENT = 'gsm:session-expired';

function withTimeout(): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

async function readJson<T>(response: Response, path: string): Promise<T> {
  const text = await response.text();
  if (text.trim() === '') {
    return undefined as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(`接口 ${path} 返回的内容不是合法 JSON，无法解析`, {
      status: response.status,
      path,
      retryable: true,
    });
  }
}

export async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { signal, clear } = withTimeout();
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (init.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers,
      signal,
      credentials: 'same-origin',
    });
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === 'AbortError';
    throw new ApiError(
      aborted
        ? `请求 ${path} 超时（${REQUEST_TIMEOUT_MS / 1000} 秒未收到响应），请检查面板进程是否可用`
        : `无法连接面板后端（${path}），请确认服务已启动且当前地址可访问`,
      { status: 0, path, retryable: true },
    );
  } finally {
    clear();
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const reason = extractErrorReason(body);
    if (response.status === 401) {
      // 登录接口本身返回 401 时页面还处于未登录态，监听方会忽略这次广播
      window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    }
    const hint =
      response.status === 401
        ? '登录状态已失效，请重新登录'
        : response.status >= 500
          ? '后端处理失败'
          : '请求被拒绝';
    throw new ApiError(`${hint}：${path} 返回 ${response.status}${reason ? `（${reason}）` : ''}`, {
      status: response.status,
      path,
      retryable: response.status >= 500 || response.status === 0,
      reason,
    });
  }

  return readJson<T>(response, path);
}

/** 从后端错误响应里取出可直接展示的原因；XHR 上传与 fetch 请求共用同一口径 */
export function extractErrorReason(body: string): string {
  const trimmed = body.trim();
  if (trimmed === '' || trimmed.startsWith('<')) {
    return '';
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      for (const key of ['error', 'message', 'detail']) {
        const value = record[key];
        if (typeof value === 'string' && value.trim() !== '') {
          return value;
        }
      }
    }
  } catch {
    // 非 JSON 的响应只在长度可控时回显，避免把整页 HTML 塞进提示
  }
  return trimmed.length <= 120 ? trimmed : '';
}

export const api = {
  health: () => requestJson<HealthResponse>('/api/v1/health'),
  login: (username: string, password: string) =>
    requestJson<void>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  session: () => requestJson<SessionUser>('/api/v1/auth/session'),
  logout: () => requestJson<void>('/api/v1/auth/logout', { method: 'POST' }),
  status: () => requestJson<PanelStatus>('/api/v1/status'),
};

export type { HealthResponse, PanelStatus, SessionUser };