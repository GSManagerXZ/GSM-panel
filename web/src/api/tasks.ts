/**
 * 异步任务中心的只读接口。
 * 契约：GET /api/v1/tasks?scope=mine|all&before=<id>&limit=50，响应 { items, nextBefore? }。
 * 任务由面板内部功能提交和推进，浏览器端只查询；本轮没有公开的创建接口。
 */
import { requestJson } from './http';

/** 契约里写明的五种状态；未知值由 lib/tasks 原样展示并保持中性色 */
export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted';

/** mine 只看本人；all 只允许超级管理，普通账号请求会被服务端拒绝 */
export type TaskScope = 'mine' | 'all';

export interface TaskSummary {
  id: number;
  ownerId: number;
  username: string;
  type: string;
  title: string;
  status: TaskStatus;
  /** 0-100，由后台推进 */
  progress: number;
  message: string;
  error: string;
  /** RFC 3339 UTC */
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface TaskPage {
  items: TaskSummary[];
  /** 下一页游标；没有更早的任务时不返回 */
  nextBefore?: number;
}

export interface TaskQuery {
  /** 省略等于 mine */
  scope?: TaskScope;
  before?: number;
  limit?: number;
}

/** 与接口默认值一致；界面按此分页，不额外暴露 limit 输入 */
export const TASK_PAGE_LIMIT = 50;

export const taskApi = {
  listTasks: (query: TaskQuery = {}) => {
    const search = new URLSearchParams();
    if (query.scope !== undefined) {
      search.set('scope', query.scope);
    }
    if (query.before !== undefined) {
      search.set('before', String(query.before));
    }
    search.set('limit', String(query.limit ?? TASK_PAGE_LIMIT));
    return requestJson<TaskPage>(`/api/v1/tasks?${search.toString()}`);
  },
};
