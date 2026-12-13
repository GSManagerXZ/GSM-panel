/**
 * Minecraft 部署接口路径。
 * 单独成文件，便于纯逻辑测试在不加载浏览器请求层的情况下按契约核对地址；
 * 实际请求仍由 `gameDeployments.ts` 发起，前缀只在这里定义一次。
 */
export const GAME_DEPLOYMENTS_BASE = '/api/v1/game-deployments';

/** Minecraft 部署入口：提交与按原编号查询都只走这里 */
export const MINECRAFT_DEPLOYMENT_PATH = `${GAME_DEPLOYMENTS_BASE}/minecraft`;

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
