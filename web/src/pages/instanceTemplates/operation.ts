/** 模板写操作按原编号查询与创建失败分流：只读查询，未知状态不当作成功。 */
import { instancesApi, type InstanceOperationView } from '../../api/instances';
import { ApiError } from '../../api/http';
import { messageOf } from '../../lib/format';

/** 明确的客户端拒绝（不含超时、限流与网络异常）：本次请求未被受理，可修正后重新提交。 */
export function isDefiniteRejected(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![408, 429].includes(error.status)
  );
}

/**
 * 创建空模板失败提示：只有创建请求明确的 HTTP 400 表示受理前被拒绝，未入库也没有异步任务，
 * 修正原因后可以重新提交；断线、超时、5xx 与其他未知异常按结果未定处理，保留原请求号核对。
 */
export function createEmptyTemplateFailure(error: unknown, requestId: string): string {
  if (error instanceof ApiError && error.status === 400) {
    return `创建空模板未受理：${messageOf(error)}。本次没有创建模板，也不会产生异步任务；请修正后重新提交，原请求编号 ${requestId} 仅保留作诊断。`;
  }
  return `创建空模板未确认完成：${messageOf(error)}。原请求编号 ${requestId}；请到异步任务核对。`;
}

export type TemplateOperationOutcome =
  | { kind: 'success'; operationId: string; instanceId?: string; templateId?: string }
  | { kind: 'failed'; operationId: string; message: string }
  | { kind: 'needsReview'; operationId: string; message: string }
  | { kind: 'running'; operationId: string; message: string };

export function templateOperationOutcome(
  operationId: string,
  status: string,
  message?: string,
  result?: { instanceId?: string; templateId?: string },
): TemplateOperationOutcome {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'completed') {
    return {
      kind: 'success',
      operationId,
      ...(result?.instanceId === undefined ? {} : { instanceId: result.instanceId }),
      ...(result?.templateId === undefined ? {} : { templateId: result.templateId }),
    };
  }
  if (normalized === 'failed') {
    return { kind: 'failed', operationId, message: message ?? '操作没有返回失败原因。' };
  }
  if (normalized === 'needsreview') {
    return {
      kind: 'needsReview',
      operationId,
      message: message ?? '结果待核查，请按原操作编号核对，不要重复提交。',
    };
  }
  return {
    kind: 'running',
    operationId,
    message: message ?? '操作已受理，等待节点返回结果。',
  };
}

export type TemplateOperationViewWait =
  | { kind: 'view'; view: InstanceOperationView; operationId: string }
  | { kind: 'pending'; operationId: string; message: string }
  | { kind: 'unavailable'; operationId: string; message: string }
  | { kind: 'mismatch'; operationId: string; message: string };

/** 每次只读 GET 的独立等待上限；仅作用于本次请求，不修改全局 HTTP 设置。 */
const POLL_GET_ABORT_MS = 15_000;

/**
 * 严格按原请求号只读轮询到离开 pending/running（或超时、被取消、明确不可读、响应编号不符）。
 * 每次 GET 都只用传入的 requestId；响应 id 与它不一致时不使用、不跟随，返回 mismatch 供调用方提示原号核对。
 * 单次 GET 用独立 AbortController 超时，读取异常只重试原编号，不发送任何新的写请求。
 */
export async function waitTemplateOperationView(
  requestId: string,
  cancelled: () => boolean,
  initialView?: InstanceOperationView,
  timeoutMs = 90_000,
): Promise<TemplateOperationViewWait> {
  const originalId = requestId.trim();
  const deadline = Date.now() + timeoutMs;
  let view: InstanceOperationView | undefined = initialView;
  const stop = (): TemplateOperationViewWait => ({
    kind: 'pending',
    operationId: originalId,
    message: `已停止等待；请按原操作编号 ${originalId} 核对结果。`,
  });
  const mismatch = (actualId: string): TemplateOperationViewWait => ({
    kind: 'mismatch',
    operationId: originalId,
    message: `响应操作编号 ${actualId === '' ? '（缺失）' : actualId} 与原请求编号 ${originalId} 不一致；已停止跟随且未使用该回执。请只按原操作编号 ${originalId} 核对，不要重发。`,
  });
  for (;;) {
    if (cancelled()) return stop();
    if (view === undefined) {
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), POLL_GET_ABORT_MS);
      try {
        view = await instancesApi.operation(originalId, { signal: controller.signal });
      } catch (error: unknown) {
        if (cancelled()) return stop();
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          return {
            kind: 'unavailable',
            operationId: originalId,
            message: `无法读取原操作：${messageOf(error)}。已停止自动查询；请核对权限或归属后按原编号查证，不要重发。`,
          };
        }
        // 单次读取超时或临时异常：同一原编号继续查询，绝不跟随其它编号或重发原操作。
      } finally {
        clearTimeout(abortTimer);
      }
    }
    if (cancelled()) return stop();
    if (view !== undefined) {
      const viewId = (view.id ?? '').trim();
      if (viewId !== originalId) return mismatch(viewId);
      const status = (view.status ?? '').trim().toLowerCase();
      if (status !== '' && status !== 'pending' && status !== 'running') {
        return { kind: 'view', view, operationId: originalId };
      }
    }
    if (Date.now() >= deadline) {
      return {
        kind: 'pending',
        operationId: originalId,
        message: `尚未取得终态；请按原操作编号 ${originalId} 核对，不要重发。`,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    view = undefined;
  }
}

export async function waitTemplateOperation(
  operationId: string,
  cancelled: () => boolean,
  timeoutMs = 90_000,
): Promise<TemplateOperationOutcome> {
  const deadline = Date.now() + timeoutMs;
  let lastMessage = '';
  for (;;) {
    if (cancelled()) {
      return {
        kind: 'running',
        operationId,
        message: `已停止等待；请按原操作编号 ${operationId} 核对结果。`,
      };
    }
    try {
      const current = await instancesApi.operation(operationId);
      lastMessage = current.message ?? '';
      const outcome = templateOperationOutcome(operationId, current.status, current.message, current);
      if (outcome.kind !== 'running') {
        return outcome;
      }
    } catch (error: unknown) {
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        return {
          kind: 'running',
          operationId,
          message: `无法读取原操作：${error.message || `HTTP ${error.status}`}。已停止自动查询；请核对权限或实例归属后按原编号查证，不要重发。`,
        };
      }
      lastMessage = '暂时无法读取原操作状态，将按原编号继续查询。';
    }
    if (Date.now() >= deadline) {
      return {
        kind: 'running',
        operationId,
        message: `尚未取得终态；请按原操作编号 ${operationId} 在异步任务或本页重新核对，不要重发。${lastMessage}`,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
}
