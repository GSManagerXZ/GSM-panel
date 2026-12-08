/**
 * 顶栏路由表。页面状态放在 URL hash 里，刷新和直接打开链接都能落到同一页；
 * 管理页只对超级管理可见，普通用户在路由层就会退回框架概览，不挂载对应页面，也不发管理请求。
 */
export type PanelRoute =
  | 'dashboard'
  | 'tasks'
  | 'nodes'
  | 'config'
  | 'page'
  | 'users'
  | 'audit'
  | 'logs'
  | 'settings'
  | 'upgrade'
  | 'me';

export const ROUTE_TITLES: Record<PanelRoute, string> = {
  dashboard: '框架概览',
  tasks: '任务中心',
  nodes: '节点',
  config: '配置验证',
  page: '页面渲染',
  users: '用户管理',
  audit: '操作审计',
  logs: '面板日志',
  settings: '面板设置',
  upgrade: '系统升级',
  me: '个人中心',
};

export const ROUTE_HASH: Record<PanelRoute, string> = {
  dashboard: '#/dashboard',
  tasks: '#/tasks',
  nodes: '#/nodes',
  config: '#/config',
  page: '#/page',
  users: '#/users',
  audit: '#/audit',
  logs: '#/logs',
  settings: '#/settings',
  upgrade: '#/upgrade',
  me: '#/me',
};

const ADMIN_ROUTES: ReadonlySet<PanelRoute> = new Set<PanelRoute>([
  'nodes',
  'users',
  'audit',
  'logs',
  'settings',
  'upgrade',
]);

export function isAdminRoute(route: PanelRoute): boolean {
  return ADMIN_ROUTES.has(route);
}

export function canAccess(route: PanelRoute, role: string): boolean {
  return role === 'admin' || !isAdminRoute(route);
}

function routeFromHash(hash: string): PanelRoute | null {
  const path = hash.replace(/^#\/?/, '').split('?')[0];
  const match = (Object.keys(ROUTE_HASH) as PanelRoute[]).find((route) => route === path);
  return match ?? null;
}

/** 空 hash、未知路径和越权路径都落到框架概览 */
export function resolveRoute(hash: string, role: string): PanelRoute {
  const parsed = routeFromHash(hash);
  if (parsed === null || !canAccess(parsed, role)) {
    return 'dashboard';
  }
  return parsed;
}
