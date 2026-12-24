/**
 * 游戏部署页与实例详情页动态背景解析纯逻辑。
 * 零 React / DOM 依赖，便于直接用 `node --test` 覆盖所有分支。
 */
import type { InstanceSummary } from '../../api/instances.ts';
import { instanceListPlatformView } from '../../pages/instances/listModel.ts';
import { STEAM_CATALOG_COVERS } from './steamCatalogCovers.ts';

export const MINECRAFT_CAVE_BACKGROUND_URL = '/backgrounds/minecraft-cave-bg.jpg';

export type GameBackdropSpec =
  | { readonly kind: 'none' }
  | { readonly kind: 'steam-wall' }
  | {
      readonly kind: 'minecraft-cave';
      readonly imageUrl: string;
      readonly variant: 'deploy' | 'detail';
    }
  | {
      readonly kind: 'game-cover';
      readonly imageUrl: string;
      readonly fallbackUrl?: string;
      readonly gameName?: string;
      /** Steam 实例封面双源失败时，平滑回落到 Steam 斜面游戏墙 */
      readonly steamFallbackWall: boolean;
    };

export type InstanceBackdropSubject = Pick<
  InstanceSummary,
  | 'gamePresetId'
  | 'gamePreset'
  | 'minecraftSaveEdition'
  | 'marketGameId'
  | 'marketGameName'
  | 'marketGameImageUrl'
>;

const STEAM_APP_ID_IN_URL = /\/steam\/apps\/(\d+)\//i;

/**
 * 为 Steam 商店封面构造跨 CDN 兜底链接（国内 queniuqe 与 fastly.steamstatic 互为备援）。
 */
export function steamCoverFallbackUrl(
  imageUrl: string,
  storeAppId?: string,
): string | undefined {
  const trimmed = imageUrl.trim();
  const explicitId = (storeAppId ?? '').trim();
  const matchedId = explicitId !== '' ? explicitId : (trimmed.match(STEAM_APP_ID_IN_URL)?.[1] ?? '');
  if (matchedId === '') {
    return undefined;
  }
  const candidate = trimmed.includes('shared.fastly.steamstatic.com')
    ? `https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/${matchedId}/header.jpg`
    : `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${matchedId}/header.jpg`;
  return candidate === trimmed ? undefined : candidate;
}

/**
 * 部署页动态背景：
 * - 选择 Steam：展示官网同款 3D 斜面热门游戏封面墙；
 * - 选择 Minecraft Java 或 Bedrock：展示我的世界洞穴探险背景；
 * - 其他类型：保持默认背景。
 */
export function resolveDeploymentBackdrop(typeId: string | undefined): GameBackdropSpec {
  const normalized = (typeId ?? '').trim().toLowerCase();
  if (normalized === 'steam') {
    return { kind: 'steam-wall' };
  }
  if (normalized === 'minecraft' || normalized === 'minecraft-bedrock') {
    return {
      kind: 'minecraft-cave',
      imageUrl: MINECRAFT_CAVE_BACKGROUND_URL,
      variant: 'deploy',
    };
  }
  return { kind: 'none' };
}

/**
 * 实例详情页动态背景：
 * - 我的世界实例（Java / Bedrock / 衍生核心与代理预设）：展示我的世界洞穴探险背景；
 * - Steam 部署实例：优先展示该具体部署游戏的封面图（如幻兽帕鲁显示幻兽帕鲁封面），
 *   先读后端实时清单返回的 marketGameImageUrl，旧后端或离线场景回退内置清单索引；
 *   没有单独封面图（例如 HLDS）时回退到 Steam 斜面游戏墙；
 * - 内置 Terraria 预设实例：同样展示 Terraria 游戏封面；
 * - 其他通用实例：保持干净默认背景。
 */
export function resolveInstanceBackdrop(
  instance: InstanceBackdropSubject | undefined,
): GameBackdropSpec {
  if (instance === undefined) {
    return { kind: 'none' };
  }

  const platformView = instanceListPlatformView(instance);
  if (platformView.platform === 'minecraft') {
    return {
      kind: 'minecraft-cave',
      imageUrl: MINECRAFT_CAVE_BACKGROUND_URL,
      variant: 'detail',
    };
  }

  if (platformView.platform === 'steam') {
    const marketKey = (instance.marketGameId ?? '').trim().toLowerCase();
    const builtinEntry = STEAM_CATALOG_COVERS[marketKey];
    const primaryUrl = (instance.marketGameImageUrl ?? '').trim() || builtinEntry?.imageUrl || '';
    const gameName = (instance.marketGameName ?? '').trim() || undefined;
    if (primaryUrl !== '') {
      return {
        kind: 'game-cover',
        imageUrl: primaryUrl,
        fallbackUrl: steamCoverFallbackUrl(primaryUrl, builtinEntry?.storeAppId),
        gameName,
        steamFallbackWall: true,
      };
    }
    return { kind: 'steam-wall' };
  }

  const presetId = (instance.gamePresetId ?? instance.gamePreset?.id ?? '').trim().toLowerCase();
  if (presetId === 'builtin:terraria') {
    const terraria = STEAM_CATALOG_COVERS['steam:terraria'];
    if (terraria !== undefined) {
      return {
        kind: 'game-cover',
        imageUrl: terraria.imageUrl,
        fallbackUrl: steamCoverFallbackUrl(terraria.imageUrl, terraria.storeAppId),
        gameName: '泰拉瑞亚',
        steamFallbackWall: false,
      };
    }
  }

  return { kind: 'none' };
}
