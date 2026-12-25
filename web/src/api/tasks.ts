/**
 * 异步任务的只读列表与实时推送流接口。
 * - 列表分页：GET /api/v1/tasks?scope=mine|all&before=<id>&limit=50
 * - 实时流：GET /api/v1/tasks/stream?scope=mine|all（WebSocket 子协议 gsm-tasks-v1）
 * - 强制取消：POST /api/v1/tasks/{taskId}/force-cancel（仅移除面板任务记录）
 * - 解除占用：POST /api/v1/tasks/{taskId}/release（无请求体，只解除面板占用并保留原任务卡）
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
  /** 后端声明该业务任务支持超级管理手动解除占用；省略或 false 不显示入口 */
  releaseSupported?: boolean;
  /**
   * 面板仅在原任务仍在途、与节点的传输实测无响应时为 true；
   * 终态或待核查时省略。只作连接展示，不改变 status 或通知分类。
   */
  nodeUnresponsive?: boolean;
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

export {
  parseTaskStreamEvent,
  TASKS_RELEASED_EVENT,
  TASKS_STREAM_SUBPROTOCOL,
  tasksStreamUrl,
  type TaskStreamEvent,
} from '../lib/tasks';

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
  /** 仅在用户明确确认问题由 Bug 引起后提交；成功返回 204 空正文，失败重试需手动操作 */
  forceCancelTask: (taskId: number) => {
    if (!Number.isSafeInteger(taskId) || taskId <= 0) {
      return Promise.reject(new Error('任务编号无效，未提交强制取消请求'));
    }
    return requestJson<void>(`/api/v1/tasks/${taskId}/force-cancel`, {
      method: 'POST',
      body: JSON.stringify({ confirmedBug: true }),
    });
  },
  /**
   * 解除占用：无请求体；返回更新后的原任务条目（实际释放时为 interrupted，
   * 已自然结束时可能返回现状）。只提交一次，失败重发需手动操作。
   */
  releaseTask: (taskId: number) => {
    if (!Number.isSafeInteger(taskId) || taskId <= 0) {
      return Promise.reject(new Error('任务编号无效，未提交解除占用请求'));
    }
    return requestJson<TaskSummary>(`/api/v1/tasks/${taskId}/release`, {
      method: 'POST',
    });
  },
};
