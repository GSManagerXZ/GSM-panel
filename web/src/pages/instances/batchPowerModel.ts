import type { PowerAction } from './detail/power';

export type BatchStatus = 'pending' | 'running' | 'needsReview' | 'completed' | 'failed';
export interface PowerBatch {
  id: string;
  action: PowerAction;
  status: BatchStatus;
  items: Array<{ instanceId: string; name: string; status: BatchStatus; message: string }>;
}
export interface BatchRequest {
  requestId: string;
  instanceIds: string[];
  action: PowerAction;
}

const statuses = new Set(['pending', 'running', 'needsReview', 'completed', 'failed']);

export function validBatch(value: unknown, request: BatchRequest): value is PowerBatch {
  if (typeof value !== 'object' || value === null) return false;
  const batch = value as PowerBatch;
  if (batch.id !== request.requestId || batch.action !== request.action || !statuses.has(batch.status) || !Array.isArray(batch.items)) return false;
  const ids = batch.items.map((item) => item?.instanceId);
  return ids.length === request.instanceIds.length && new Set(ids).size === ids.length &&
    request.instanceIds.every((id) => ids.includes(id)) && batch.items.every((item) =>
      typeof item.name === 'string' && typeof item.message === 'string' && statuses.has(item.status));
}

export function validBatchTargets(ids: string[]): boolean {
  return ids.length > 0 && ids.length <= 50 && ids.every((id) => id.trim() !== '') && new Set(ids).size === ids.length;
}

export function validBatchId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

export function recoveredBatch(id: string, value: unknown): { request: BatchRequest; batch: PowerBatch } | null {
  if (!validBatchId(id) || typeof value !== 'object' || value === null) return null;
  const candidate = value as PowerBatch;
  if (!['start', 'stop', 'restart', 'forceStop'].includes(candidate.action) || !Array.isArray(candidate.items)) return null;
  const ids: unknown[] = candidate.items.map((item) => item?.instanceId);
  if (!ids.every((item) => typeof item === 'string' && validBatchId(item))) return null;
  const instanceIds = ids as string[];
  if (!validBatchTargets(instanceIds)) return null;
  const request: BatchRequest = { requestId: id, instanceIds, action: candidate.action };
  return validBatch(value, request) ? { request, batch: candidate } : null;
}

export function batchInFlight(status: BatchStatus): boolean {
  return status === 'pending' || status === 'running';
}

/** 回执丢失或格式不符时只查询原编号，不重发写请求。 */
export async function submitPowerBatch(
  request: BatchRequest,
  post: (request: BatchRequest) => Promise<unknown>,
  get: (id: string) => Promise<unknown>,
  isRejected: (error: unknown) => boolean = () => false,
): Promise<PowerBatch> {
  if (!validBatchTargets(request.instanceIds)) throw new Error('请选择 1–50 个不同实例');
  try {
    const result = await post(request);
    if (validBatch(result, request)) return result;
  } catch (error: unknown) {
    if (isRejected(error)) throw error;
    // 原请求可能已受理，继续查询同一个编号。
  }
  const result = await get(request.requestId);
  if (!validBatch(result, request)) throw new Error('批次回执与原请求不一致');
  return result;
}
