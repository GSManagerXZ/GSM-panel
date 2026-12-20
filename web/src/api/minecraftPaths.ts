/**
 * Minecraft 部署接口路径。
 * 单独成文件，便于纯逻辑测试在不加载浏览器请求层的情况下按契约核对地址；
 * 实际请求仍由 `gameDeployments.ts` 发起，前缀只在这里定义一次。
 */
export const GAME_DEPLOYMENTS_BASE = '/api/v1/game-deployments';

/** Minecraft 部署入口：提交与按原编号查询都只走这里 */
export const MINECRAFT_DEPLOYMENT_PATH = `${GAME_DEPLOYMENTS_BASE}/minecraft`;

/** 后端额外返回的 Bedrock 部署类型；Java 仍使用 minecraft */
export const MINECRAFT_BEDROCK_TYPE_ID = 'minecraft-bedrock';

/** Bedrock 环境、当前稳定版与提交入口；原操作查询复用 Java 的 minecraftOperationPath */
export const MINECRAFT_BEDROCK_DEPLOYMENT_PATH = `${MINECRAFT_DEPLOYMENT_PATH}/bedrock`;

export function minecraftBedrockEnvironmentPath(nodeId: string): string {
  return `${MINECRAFT_BEDROCK_DEPLOYMENT_PATH}/environment?nodeId=${encodeURIComponent(nodeId)}`;
}

/** 只查所选节点的官方当前稳定版；不传版本、频道或下载地址 */
export function minecraftBedrockCatalogPath(nodeId: string): string {
  return `${MINECRAFT_BEDROCK_DEPLOYMENT_PATH}/catalog?nodeId=${encodeURIComponent(nodeId)}`;
}

export function minecraftEnvironmentPath(nodeId: string): string {
  return `${MINECRAFT_DEPLOYMENT_PATH}/environment?nodeId=${encodeURIComponent(nodeId)}`;
}

/**
 * 版本清单查询：不带 minecraftVersion 只读版本列表；带版本才可读解析后的详情。
 * 空 build 表示使用上游推荐，未选择版本时不发送版本与构建参数。
 */
export function minecraftCatalogPath(query: {
  nodeId: string;
  core?: string;
  minecraftVersion?: string;
  build?: string;
}): string {
  const params = [`nodeId=${encodeURIComponent(query.nodeId)}`];
  const core = (query.core ?? '').trim();
  const version = (query.minecraftVersion ?? '').trim();
  const build = (query.build ?? '').trim();
  if (core !== '') {
    params.push(`core=${encodeURIComponent(core)}`);
  }
  if (version !== '') {
    params.push(`minecraftVersion=${encodeURIComponent(version)}`);
    if (build !== '') {
      params.push(`build=${encodeURIComponent(build)}`);
    }
  }
  return `${MINECRAFT_DEPLOYMENT_PATH}/catalog?${params.join('&')}`;
}

/** 只按原提交编号查询；不得为了“重试”换新编号重发 POST */
export function minecraftOperationPath(operationId: string): string {
  return `${MINECRAFT_DEPLOYMENT_PATH}/operations/${encodeURIComponent(operationId)}`;
}
