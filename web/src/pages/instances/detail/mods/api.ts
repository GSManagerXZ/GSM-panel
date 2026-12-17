import { ApiError, requestJson, type RequestOptions } from '../../../../api/http';
import { instancePath } from '../../../../api/instances';
import { withQuery } from '../../../../api/instanceListPath';
import { modAccessDenied, sameTarget, type Install, type Maintenance, type Operation, type Project, type Release, type Target } from './model';

/** 市场查询共用的可选目标版本；空值不传，由后端取原部署或实例记住的版本。 */
export interface ModVersionQuery {
  minecraftVersion?: string;
}

export function modApi(target: Target, onDenied: () => void) {
  const base = `${instancePath(target.instanceId)}/minecraft`;
  const operation = (id: string) => `${base}/operations/${encodeURIComponent(id)}`;
  async function request<T>(path: string, options?: RequestOptions) {
    try {
      return await requestJson<T>(path, { timeoutMs: 60_000, ...options });
    } catch (cause) {
      if (cause instanceof ApiError && modAccessDenied(cause.status, path)) onDenied();
      throw cause;
    }
  }
  return {
    async maintenance() {
      const data = await request<Maintenance>(`${base}/maintenance`);
      if (!sameTarget(target, data)) throw new Error('预检返回的节点或实例不符，请重新读取实例详情。');
      return data;
    },
    search: (source: string, query: string, { minecraftVersion }: ModVersionQuery = {}) =>
      request<{ projects: Project[] }>(withQuery(`${base}/mods/catalog`, { source, query, minecraftVersion })),
    versions: ({ source, projectId }: Project, { minecraftVersion }: ModVersionQuery = {}) =>
      request<{ versions: Release[] }>(withQuery(`${base}/mods/versions`, { source, projectId, minecraftVersion })),
    install: (input: Install) => request<Operation>(`${base}/mods`, {
      method: 'POST', body: JSON.stringify(input),
    }),
    get: (id: string) => request<Operation>(operation(id)),
    cancel: (id: string) => request<Operation>(`${operation(id)}/cancel`, { method: 'POST' }),
  };
}

export type ModApi = ReturnType<typeof modApi>;
