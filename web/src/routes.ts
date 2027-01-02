/**
 * 顶栏与子页面路由表。页面状态放在 URL hash 里，刷新和直接打开链接都能落到同一页；
 * 管理页与实例详情只对相应角色可见，普通用户在路由层就不会挂载管理页面，也不发管理请求。
 * API 接口页（#/api）不放入顶栏，仅从个人中心对应卡片一键跳转进入。
 */
export type PanelRoute =
  | 'dashboard'
  | 'tasks'
  | 'instances'
  | 'instanceTemplates'
  | 'deployments'
  | 'tunnels'
  | 'nodes'
  | 'environments'
  | 'config'
  | 'page'
  | 'users'
  | 'audit'
  | 'logs'
  | 'settings'
  | 'about'
  | 'upgrade'
  | 'me'
  | 'api';

export const ROUTE_TITLES: Record<PanelRoute, string> = {
  dashboard: '概览',
  tasks: '异步任务',
  instances: '实例列表',
  instanceTemplates: '实例模板',
  deployments: '游戏部署',
  tunnels: '内网穿透',
  nodes: '节点管理',
  environments: '环境管理',
  config: '配置验证',
  page: '页面渲染',
  users: '用户管理',
  audit: '操作审计',
  logs: '面板日志',
  settings: '面板设置',
  about: '关于项目',
  upgrade: '升级/安装插件',
  me: '个人中心',
  api: 'API 接口',
};

export const ROUTE_HASH: Record<PanelRoute, string> = {
  dashboard: '#/dashboard',
  tasks: '#/tasks',
  instances: '#/instances',
  instanceTemplates: '#/instance-templates',
  deployments: '#/deployments',
  tunnels: '#/tunnels',
  nodes: '#/nodes',
  environments: '#/environments',
  config: '#/config',
  page: '#/page',
  users: '#/users',
  audit: '#/audit',
  logs: '#/logs',
  settings: '#/settings',
  about: '#/about',
  upgrade: '#/upgrade',
  me: '#/me',
  api: '#/api',
};

const ADMIN_ROUTES: ReadonlySet<PanelRoute> = new Set<PanelRoute>([
  'nodes',
  'instanceTemplates',
  'environments',
  'deployments',
  'tunnels',
  'users',
  'audit',
  'logs',
  'settings',
  'upgrade',
]);

/** 实例列表两种角色都有；详情由列表进入，归属由后端校验 */
const INSTANCE_ROUTE: PanelRoute = 'instances';
/** 节点管理仅超级管理可见；允许通过 #/nodes/{nodeId} 直接定位节点详情 */
const NODE_ROUTE: PanelRoute = 'nodes';
/** 环境管理仅超级管理；多节点从节点详情带节点编号进入 #/environments/{nodeId} */
const ENVIRONMENT_ROUTE: PanelRoute = 'environments';

export function isAdminRoute(route: PanelRoute): boolean {
  return ADMIN_ROUTES.has(route);
}

export function canAccess(route: PanelRoute, role: string): boolean {
  return role === 'admin' || !isAdminRoute(route);
}

export interface PanelLocation {
  route: PanelRoute;
  /** 实例详情路径里的实例 ID；仅 route=instances 时出现 */
  instanceId?: string;
  /** 实例模板定位路径里的模板 ID；仅 route=instanceTemplates 时出现，用于列表内定位高亮 */
  templateId?: string;
  /** 实例模板定位路径里的节点 ID；与 templateId 成对出现 */
  templateNodeId?: string;
  /** 节点详情或环境管理路径里的节点 ID；route=nodes/environments 时出现 */
  nodeId?: string;
}

/** 是否处于实例详情页；该页自身已有骨架屏、操作状态与实时流指示，不展示顶部全局加载条 */
export function isInstanceDetailLocation(location: PanelLocation): boolean {
  return (
    location.route === INSTANCE_ROUTE &&
    location.instanceId !== undefined &&
    location.instanceId !== ''
  );
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function locationFromHash(hash: string): PanelLocation | null {
  const path = hash.replace(/^#\/?/, '').split('?')[0];
  if (path === '') {
    return null;
  }
  const [first, second, third] = path.split('/');
  const rawRoute = first === 'instance-templates' ? 'instanceTemplates' : first;
  const route = (Object.keys(ROUTE_HASH) as PanelRoute[]).find((item) => item === rawRoute);
  if (route === undefined) {
    return null;
  }
  if (route === INSTANCE_ROUTE && second !== undefined && second !== '') {
    return { route, instanceId: decodeSegment(second) };
  }
  if (route === 'instanceTemplates' && second !== undefined && second !== '' && third !== undefined && third !== '') {
    return { route, templateNodeId: decodeSegment(second), templateId: decodeSegment(third) };
  }
  if (route === NODE_ROUTE && second !== undefined && second !== '') {
    return { route, nodeId: decodeSegment(second) };
  }
  if (route === ENVIRONMENT_ROUTE && second !== undefined && second !== '') {
    return { route, nodeId: decodeSegment(second) };
  }
  return { route };
}

export function locationHash(location: PanelLocation): string {
  if (location.route === INSTANCE_ROUTE && location.instanceId !== undefined) {
    return `${ROUTE_HASH.instances}/${encodeURIComponent(location.instanceId)}`;
  }
  if (location.route === NODE_ROUTE && location.nodeId !== undefined && location.nodeId !== '') {
    return `${ROUTE_HASH.nodes}/${encodeURIComponent(location.nodeId)}`;
  }
  if (
    location.route === 'instanceTemplates' &&
    location.templateNodeId !== undefined &&
    location.templateNodeId !== '' &&
    location.templateId !== undefined &&
    location.templateId !== ''
  ) {
    return templateHash(location.templateNodeId, location.templateId);
  }
  if (
    location.route === ENVIRONMENT_ROUTE &&
    location.nodeId !== undefined &&
    location.nodeId !== ''
  ) {
    return `${ROUTE_HASH.environments}/${encodeURIComponent(location.nodeId)}`;
  }
  return ROUTE_HASH[location.route];
}

export function instanceHash(instanceId: string): string {
  return `${ROUTE_HASH.instances}/${encodeURIComponent(instanceId)}`;
}

export function nodeHash(nodeId: string): string {
  return `${ROUTE_HASH.nodes}/${encodeURIComponent(nodeId)}`;
}

export function environmentHash(nodeId: string): string {
  return `${ROUTE_HASH.environments}/${encodeURIComponent(nodeId)}`;
}

export function templateHash(nodeId?: string, templateId?: string): string {
  return nodeId === undefined || nodeId === '' || templateId === undefined || templateId === ''
    ? ROUTE_HASH.instanceTemplates
    : `${ROUTE_HASH.instanceTemplates}/${encodeURIComponent(nodeId)}/${encodeURIComponent(templateId)}`;
}

/**
 * 空 hash、未知路径、越权路径和缺少实例 ID 的详情路径都落到对应角色的安全页面。
 * 普通用户直达别人的实例详情不在路由层拦截，由详情接口返回 403/404，页面自行说明。
 */
export function resolveLocation(hash: string, role: string): PanelLocation {
  const parsed = locationFromHash(hash);
  if (parsed === null || !canAccess(parsed.route, role)) {
    return { route: 'dashboard' };
  }
  return parsed;
}

/** 兼容旧调用：只关心页面键时使用 */
export function resolveRoute(hash: string, role: string): PanelRoute {
  return resolveLocation(hash, role).route;
}
