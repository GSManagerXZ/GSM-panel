import type { PanelRoute } from '../routes';

/** 内嵌使用指南文档站根地址（不含末尾斜杠） */
export const DOCS_GUIDE_BASE_URL = 'https://docs4.gsm.xiaozhuhouses.asia';

export type DocsGuideCategory = 'usage' | 'deploy';

/**
 * 面板内嵌使用指南文章索引。
 * 覆盖 GSM-Docs「使用指南」全部 14 篇文章，以及更新、REST API 与 MCP 对接文档。
 */
export type DocsGuideId =
  | 'deploy-overview'
  | 'add-node'
  | 'node-environment'
  | 'steam-deploy'
  | 'minecraft-deploy'
  | 'minecraft-bedrock-deploy'
  | 'manage-instances'
  | 'instance-files'
  | 'accounts-and-audit'
  | 'tasks'
  | 'automation'
  | 'game-config'
  | 'panel-settings'
  | 'ai-assistant'
  | 'node-maintenance'
  | 'update'
  | 'rest-api'
  | 'mcp-server';

export interface DocsGuideArticle {
  id: DocsGuideId;
  title: string;
  shortTitle: string;
  category: DocsGuideCategory;
  /** 相对于文档站根地址的路径，以 / 开头并以 / 结尾（与 Docusaurus trailingSlash 一致） */
  path: string;
  summary: string;
}

/** 全部「使用指南」14 篇文章与相关部署/接口文档的有序清单 */
export const DOCS_GUIDE_ARTICLES: readonly DocsGuideArticle[] = [
  {
    id: 'add-node',
    title: '添加节点',
    shortTitle: '添加节点',
    category: 'usage',
    path: '/docs/deploy/usage/add-node/',
    summary: '在面板中登记节点、填写地址/令牌/证书指纹及常见连接排查',
  },
  {
    id: 'node-environment',
    title: '安装节点环境',
    shortTitle: '节点环境',
    category: 'usage',
    path: '/docs/deploy/usage/node-environment/',
    summary: '安装受管 Java JDK、Docker 项目镜像与宿主机 Docker 环境说明',
  },
  {
    id: 'steam-deploy',
    title: '部署 Steam 游戏',
    shortTitle: 'Steam 部署',
    category: 'usage',
    path: '/docs/deploy/usage/steam-deploy/',
    summary: '检测节点、选择 Steam 账号与游戏、填写分支和启动参数完成部署',
  },
  {
    id: 'minecraft-deploy',
    title: '部署 Minecraft Java 服务端',
    shortTitle: 'Minecraft 部署',
    category: 'usage',
    path: '/docs/deploy/usage/minecraft-deploy/',
    summary: '选择服务端核心、版本和运行环境，部署 Minecraft 服务端并安装模组或插件',
  },
  {
    id: 'minecraft-bedrock-deploy',
    title: '部署 Minecraft 基岩版服务端',
    shortTitle: 'Minecraft 基岩版',
    category: 'usage',
    path: '/docs/deploy/usage/minecraft-bedrock-deploy/',
    summary: '核对节点与官方当前稳定版，填写目录、实例名和 Bedrock 设置，明确同意 EULA 后部署',
  },
  {
    id: 'manage-instances',
    title: '创建与管理实例',
    shortTitle: '实例管理',
    category: 'usage',
    path: '/docs/deploy/usage/manage-instances/',
    summary: '创建或导入游戏实例，理解运行状态、电源、控制台、端口与分配',
  },
  {
    id: 'instance-files',
    title: '实例文件管理',
    shortTitle: '文件管理',
    category: 'usage',
    path: '/docs/deploy/usage/instance-files/',
    summary: '上传、下载、在线编辑、归档解压、批量操作及代理/直传说明',
  },
  {
    id: 'accounts-and-audit',
    title: '账号、权限与操作记录',
    shortTitle: '账号与审计',
    category: 'usage',
    path: '/docs/deploy/usage/accounts-and-audit/',
    summary: '管理用户与密码、API Key 签发撤销、查询导出操作审计与查看面板日志',
  },
  {
    id: 'tasks',
    title: '任务中心与操作查证',
    shortTitle: '任务中心',
    category: 'usage',
    path: '/docs/deploy/usage/tasks/',
    summary: '查看异步任务进度、理解受理与终态、按原编号查证及强制取消',
  },
  {
    id: 'automation',
    title: '定时任务与事件策略',
    shortTitle: '自动化策略',
    category: 'usage',
    path: '/docs/deploy/usage/automation/',
    summary: '配置计划任务动作编排与 Cron 规则、崩溃重启与自启动事件策略',
  },
  {
    id: 'game-config',
    title: '游戏预设与配置文件',
    shortTitle: '游戏配置',
    category: 'usage',
    path: '/docs/deploy/usage/game-config/',
    summary: '绑定游戏预设并在面板中结构化或文本编辑配置文件',
  },
  {
    id: 'panel-settings',
    title: '面板设置与安全访问',
    shortTitle: '面板设置',
    category: 'usage',
    path: '/docs/deploy/usage/panel-settings/',
    summary: '面板监听、HTTPS、反向代理外部访问地址与安全访问说明',
  },
  {
    id: 'ai-assistant',
    title: '使用内置 AI 助手',
    shortTitle: 'AI 助手',
    category: 'usage',
    path: '/docs/deploy/usage/ai-assistant/',
    summary: '配置个人的 OpenAI 或 Anthropic 模型，通过内置助手查看实例、确认电源操作与核对回执',
  },
  {
    id: 'node-maintenance',
    title: '节点与面板维护',
    shortTitle: '节点维护',
    category: 'usage',
    path: '/docs/deploy/usage/node-maintenance/',
    summary: '节点资源监控、凭据重置、启停组件、修复授权与问题排查',
  },
  {
    id: 'update',
    title: '更新与插件安装',
    shortTitle: '更新指南',
    category: 'deploy',
    path: '/docs/deploy/update/',
    summary: '面板与节点在线/离线包升级、插件安装与签名校验说明',
  },
  {
    id: 'rest-api',
    title: 'REST API 对接',
    shortTitle: 'REST API',
    category: 'deploy',
    path: '/docs/deploy/rest-api/',
    summary: '使用 API Key 调用面板 REST 接口的鉴权与对接说明',
  },
  {
    id: 'mcp-server',
    title: 'MCP Server 对接',
    shortTitle: 'MCP Server',
    category: 'deploy',
    path: '/docs/deploy/mcp-server/',
    summary: '通过 Streamable HTTP 接入面板 MCP 工具与查证流程',
  },
  {
    id: 'deploy-overview',
    title: '部署及使用总览',
    shortTitle: '文档总览',
    category: 'deploy',
    path: '/docs/deploy/',
    summary: 'GSManager 4.0 部署、升级与完整使用指南目录',
  },
] as const;

/** 使用指南分类下的 14 篇核心文章 ID */
export const USAGE_GUIDE_IDS: readonly DocsGuideId[] = DOCS_GUIDE_ARTICLES.filter(
  (item) => item.category === 'usage',
).map((item) => item.id);

const ARTICLE_BY_ID: ReadonlyMap<DocsGuideId, DocsGuideArticle> = new Map(
  DOCS_GUIDE_ARTICLES.map((item) => [item.id, item]),
);

const DEFAULT_ARTICLE: DocsGuideArticle =
  ARTICLE_BY_ID.get('deploy-overview') ?? DOCS_GUIDE_ARTICLES[0];

export function docsGuideArticle(id: DocsGuideId): DocsGuideArticle {
  return ARTICLE_BY_ID.get(id) ?? DEFAULT_ARTICLE;
}

export function docsGuideUrl(id: DocsGuideId): string {
  const article = docsGuideArticle(id);
  const normalizedPath = article.path.startsWith('/') ? article.path : `/${article.path}`;
  return `${DOCS_GUIDE_BASE_URL}${normalizedPath}`;
}

/**
 * 按当前所在路由与账号角色给出最贴合的默认使用指南文章，
 * 供顶栏「使用指南」入口一键打开对应文档。
 */
export function defaultGuideForRoute(route: PanelRoute, role: string): DocsGuideId {
  const isAdmin = role === 'admin';
  switch (route) {
    case 'nodes':
      return isAdmin ? 'add-node' : 'manage-instances';
    case 'environments':
      return isAdmin ? 'node-environment' : 'manage-instances';
    case 'deployments':
      return isAdmin ? 'steam-deploy' : 'manage-instances';
    case 'instances':
      return 'manage-instances';
    case 'tasks':
      return 'tasks';
    case 'users':
    case 'audit':
    case 'logs':
    case 'me':
      return 'accounts-and-audit';
    case 'settings':
      return isAdmin ? 'panel-settings' : 'deploy-overview';
    case 'upgrade':
      return isAdmin ? 'update' : 'deploy-overview';
    case 'api':
      return 'rest-api';
    case 'dashboard':
      return isAdmin ? 'node-maintenance' : 'manage-instances';
    default:
      return 'deploy-overview';
  }
}
