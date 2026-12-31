/**
 * 管理员后台与个人中心使用的接口。
 * 契约见 api/openapi.json；这里只做薄封装，不复制后端权限判断。
 */
import { requestJson } from './http';

export type Role = 'admin' | 'user';

export interface UserSummary {
  id: number;
  username: string;
  role: Role | string;
  createdAt: string;
  banned: boolean;
  /** 系统首位管理员，具有最高权限，不能被其他管理员管理 */
  primaryAdmin: boolean;
}

export interface UserPage {
  items: UserSummary[];
  nextBefore?: number;
}

export interface APIKeySummary {
  id: string;
  name: string;
  createdAt: string;
  revoked: boolean;
}

export interface APIKeyPage {
  items: APIKeySummary[];
}

export interface AssistantDockVisibility {
  visible: boolean;
}

export interface PageBackgroundPreference {
  url: string;
}

/** 仅签发响应包含明文密钥，列表接口永远不返回 */
export interface CreatedAPIKey {
  id: string;
  name: string;
  key: string;
}

export interface AuditSummary {
  id: number;
  occurredAt: string;
  userId?: number;
  username?: string;
  requesterIp: string;
  operation: string;
  outcome: string;
}

export interface AuditPage {
  items: AuditSummary[];
  nextBefore?: number;
}

export interface AuditDetail {
  request: AuditSummary;
  transport: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
  targetId?: string;
}

export interface PanelLogEntry {
  date: string;
  /** 字节数；当天文件在下载开始时才确定最终大小 */
  size: number;
}

export interface PanelLogPage {
  items: PanelLogEntry[];
}

export interface UserQuery {
  role?: Role;
  before?: number;
  limit?: number;
}

export interface AuditQuery {
  userId?: number;
  /** RFC 3339，包含该时刻 */
  from?: string;
  /** RFC 3339，不包含该时刻 */
  to?: string;
  before?: number;
  limit?: number;
}

/** 与接口默认值一致，界面上按此分页，不额外暴露 limit 输入 */
export const PAGE_LIMIT = 50;

type QueryValue = string | number | undefined;

function toQueryString(params: Record<string, QueryValue>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') {
      continue;
    }
    search.set(key, String(value));
  }
  const text = search.toString();
  return text === '' ? '' : `?${text}`;
}

export const adminApi = {
  listUsers: (query: UserQuery = {}) =>
    requestJson<UserPage>(
      `/api/v1/users${toQueryString({ role: query.role, before: query.before, limit: query.limit ?? PAGE_LIMIT })}`,
    ),

  /** 角色由调用方显式给出：admin 为超级管理，user 为普通用户，只有这两种固定用户组 */
  createUser: (username: string, password: string, role: Role) =>
    requestJson<UserSummary>('/api/v1/users', {
      method: 'POST',
      body: JSON.stringify({ username, password, role }),
    }),

  resetPassword: (userID: number, password: string) =>
    requestJson<void>(`/api/v1/users/${userID}/password`, {
      method: 'PUT',
      body: JSON.stringify({ password }),
    }),

  changeOwnPassword: (currentPassword: string, newPassword: string) =>
    requestJson<void>('/api/v1/me/password', {
      method: 'PUT',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),

  revokeOwnSessions: () => requestJson<void>('/api/v1/me/sessions', { method: 'DELETE' }),

  banUser: (userID: number) =>
    requestJson<void>(`/api/v1/users/${userID}/ban`, { method: 'PUT' }),

  unbanUser: (userID: number) =>
    requestJson<void>(`/api/v1/users/${userID}/ban`, { method: 'DELETE' }),

  listKeys: () => requestJson<APIKeyPage>('/api/v1/keys'),

  setAssistantDockVisible: (visible: boolean) =>
    requestJson<AssistantDockVisibility>('/api/v1/me/assistant-dock', {
      method: 'PUT',
      body: JSON.stringify({ visible }),
    }),

  setPageBackground: (url: string) =>
    requestJson<PageBackgroundPreference>('/api/v1/me/page-background', {
      method: 'PUT',
      body: JSON.stringify({ url }),
    }),

  createKey: (name: string) =>
    requestJson<CreatedAPIKey>('/api/v1/keys', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),

  revokeKey: (keyID: string) =>
    requestJson<void>(`/api/v1/keys/${encodeURIComponent(keyID)}`, { method: 'DELETE' }),

  listMyAudit: (before?: number) =>
    requestJson<AuditPage>(
      `/api/v1/me/audit${toQueryString({ before, limit: PAGE_LIMIT })}`,
    ),

  getMyAudit: (auditID: number) =>
    requestJson<AuditDetail>(`/api/v1/me/audit/${auditID}`),

  listAudit: (query: AuditQuery = {}) =>
    requestJson<AuditPage>(
      `/api/v1/audit${toQueryString({
        userId: query.userId,
        from: query.from,
        to: query.to,
        before: query.before,
        limit: query.limit ?? PAGE_LIMIT,
      })}`,
    ),

  getAudit: (auditID: number) => requestJson<AuditDetail>(`/api/v1/audit/${auditID}`),

  listLogs: () => requestJson<PanelLogPage>('/api/v1/logs'),

  /**
   * 导出与下载都交给浏览器原生流式接收：不带分页参数，带当前已应用的筛选。
   * 失败时由服务器在新标签页写出实际错误，前端不伪造成功。
   */
  auditExportUrl: (query: Pick<AuditQuery, 'userId' | 'from' | 'to'> = {}) =>
    `/api/v1/audit/export${toQueryString({ userId: query.userId, from: query.from, to: query.to })}`,

  logDownloadUrl: (date: string) => `/api/v1/logs/${encodeURIComponent(date)}`,
};
