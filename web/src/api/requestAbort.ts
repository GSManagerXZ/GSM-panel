/**
 * 请求的取消与超时合成。
 *
 * 外部 signal（离开日志区域、切换视图等）与本地等待超时合成同一个 AbortSignal；
 * 生命周期由调用方掌握：必须等正文读完、解析完成后再 clear()，否则响应头一到就会
 * 解除取消能力，读大正文时页面离开仍然白等。这里是纯逻辑，`node --test` 可直接跑。
 */

export type RequestFailureKind = 'cancelled' | 'timeout' | 'network';

export interface RequestAbort {
  readonly signal: AbortSignal;
  /** 由调用方传入的外部 signal 取消 */
  cancelled: () => boolean;
  /** 本地等待超时 */
  timedOut: () => boolean;
  /** 任一原因已中止（含上游已中止的外部 signal） */
  aborted: () => boolean;
  /** 请求彻底结束后调用：清定时器并摘掉外部监听；可重复调用 */
  clear: () => void;
}

export function composeRequestAbort(
  timeoutMs: number,
  external?: AbortSignal | null,
): RequestAbort {
  const controller = new AbortController();
  const followed = external ?? null;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (followed !== null) {
    if (followed.aborted) {
      controller.abort();
    } else {
      followed.addEventListener('abort', onAbort);
    }
  }
  return {
    signal: controller.signal,
    cancelled: () => followed !== null && followed.aborted,
    timedOut: () => timedOut,
    aborted: () => controller.signal.aborted,
    clear: () => {
      clearTimeout(timer);
      if (followed !== null) {
        followed.removeEventListener('abort', onAbort);
      }
    },
  };
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/**
 * 取消、超时与连接失败的固定文案：说明哪一步失败、实际原因、能否重试。
 * 其余 HTTP 状态的文案仍在 api/http.ts 里按响应构造。
 */
export function requestFailureText(
  path: string,
  kind: RequestFailureKind,
  timeoutMs: number,
): string {
  switch (kind) {
    case 'cancelled':
      return `请求 ${path} 已取消（页面离开或视图切换）；没有重发`;
    case 'timeout':
      return `请求 ${path} 超时（${timeoutMs / 1000} 秒未完成读取），请检查面板进程与网络是否可用`;
    case 'network':
      return `无法连接面板后端（${path}），请确认服务已启动且当前地址可访问`;
  }
}
