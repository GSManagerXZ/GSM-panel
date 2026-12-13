/**
 * 实例列表请求路径的纯函数：不依赖请求层，便于 `node --test` 直接覆盖。
 * 只带非空条件；节点按稳定编号筛选，所有值经 URLSearchParams 编码，不会拼出额外参数。
 */
import type { InstanceListQuery } from './instances';

export const INSTANCES_PATH = '/api/v1/instances';

export function withQuery(path: string, params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      search.set(key, value);
    }
  }
  const text = search.toString();
  return text === '' ? path : `${path}?${text}`;
}

export function instanceListPath(params: InstanceListQuery = {}): string {
  const query = params.query?.trim();
  const nodeId = params.nodeId?.trim();
  return withQuery(INSTANCES_PATH, {
    page: params.page !== undefined ? String(params.page) : undefined,
    pageSize: params.pageSize !== undefined ? String(params.pageSize) : undefined,
    query: query !== undefined && query !== '' ? query : undefined,
    status: params.status !== undefined && params.status !== '' ? params.status : undefined,
    nodeId: nodeId !== undefined && nodeId !== '' ? nodeId : undefined,
  });
}
