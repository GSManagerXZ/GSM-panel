/**
 * 普通进程只读日志的分页读取：复用面板现有 REST 客户端与同权限登录态。
 * 路径与查询按 api/openapi.json 的 GetInstanceLogs 契约：runId 与 afterSeq 都可选，
 * 首次不指定代次由后端取最新一代普通进程，之后固定用返回的 runId 续读。
 */
import { requestJson } from '../../../../api/http';
import { instancePath, INSTANCE_READ_TIMEOUT_MS } from '../../../../api/instances';
import { logsQueryString, type LogQuery } from './model';

export function instanceLogsPath(instanceId: string, query: LogQuery = {}): string {
  return `${instancePath(instanceId)}/logs${logsQueryString(query)}`;
}

export const instanceLogsApi = {
  /** 返回原始 JSON；形状由 logs/model.ts 的 parseLogPage 严格校验后再用。signal 用于离开页面时取消在途请求 */
  page: (instanceId: string, query: LogQuery = {}, signal?: AbortSignal) =>
    requestJson<unknown>(instanceLogsPath(instanceId, query), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    }),
};
