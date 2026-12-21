import type { HealthResponse, PanelStatus, SessionUser } from '../federation/contract';
import { beginRequestProgress } from '../lib/requestProgress';
import {
  composeRequestAbort,
  isAbortError,
  requestFailureText,
  type RequestAbort,
  type RequestFailureKind,
} from './requestAbort';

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

/**
 * 向后兼容的请求选项：原有 RequestInit 字段不变，额外允许按请求放宽等待上限。
 * 只影响浏览器本地等待，不改变后端进入点；超时仍然按「结果不确定」返回 ApiError。
 */
export interface RequestOptions extends RequestInit {
  timeoutMs?: number;
  /** 后台状态采样等不展示全站加载提示的请求 */
  silent?: boolean;
}

/** 已登录状态下收到 401 时广播：由会话提供者统一退回登录页 */
export const SESSION_EXPIRED_EVENT = 'gsm:session-expired';

function effectiveTimeout(timeoutMs: number | undefined): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : REQUEST_TIMEOUT_MS;
}

/** 取消、超时与连接失败统一按 ApiError 上报；只在读正文/解析也结束时才解除取消能力 */
function waitFailure(path: string, timeoutMs: number, wait: RequestAbort): ApiError {
  const kind: RequestFailureKind = wait.cancelled() ? 'cancelled' : 'timeout';
  return new ApiError(requestFailureText(path, kind, timeoutMs), {
    status: 0,
    path,
    retryable: kind !== 'cancelled',
  });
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

export async function requestJson<T>(path: string, init: RequestOptions = {}): Promise<T> {
  if (init.silent === true) {
    return executeRequestJson<T>(path, init);
  }
  const progress = beginRequestProgress();
  try {
    return await executeRequestJson<T>(path, init);
  } finally {
    progress.finish();
  }
}

async function executeRequestJson<T>(path: string, init: RequestOptions = {}): Promise<T> {
  // signal 由本函数按超时与调用方的取消信号合成，不透传原始值
  const { timeoutMs, signal: externalSignal, silent: _silent, ...requestInit } = init;
  const waitMs = effectiveTimeout(timeoutMs);
  const wait = composeRequestAbort(waitMs, externalSignal);
  const headers = new Headers(requestInit.headers);
  headers.set('Accept', 'application/json');
  if (requestInit.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }

  // 取消与超时的生命周期覆盖到正文读完、解析结束：只在 finally 里解除，
  // 否则响应头一到就失去取消能力，读大正文时离开页面仍会白等。
  try {
    let response: Response;
    try {
      response = await fetch(path, {
        ...requestInit,
        headers,
        signal: wait.signal,
        credentials: 'same-origin',
      });
    } catch (error) {
      throw isAbortError(error)
        ? waitFailure(path, waitMs, wait)
        : new ApiError(requestFailureText(path, 'network', waitMs), {
            status: 0,
            path,
            retryable: true,
          });
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      // 读错误正文时被取消或超时：按取消/超时报告，不把空正文当成后端原因
      if (wait.aborted()) {
        throw waitFailure(path, waitMs, wait);
      }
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

    try {
      return await readJson<T>(response, path);
    } catch (error) {
      throw isAbortError(error) ? waitFailure(path, waitMs, wait) : error;
    }
  } finally {
    wait.clear();
  }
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
