/**
 * 游戏部署页与实例详情页动态背景解析回归测试：
 * - 部署页按所选游戏类型切换 Steam 官网斜面游戏墙 / 我的世界洞穴背景；
 * - 实例详情页按所部署游戏展示专属封面（如幻兽帕鲁封面）、我的世界洞穴背景或 Steam 斜面墙兜底。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MINECRAFT_CAVE_BACKGROUND_URL,
  resolveDeploymentBackdrop,
  resolveInstanceBackdrop,
  steamCoverFallbackUrl,
} from '../src/components/gameBackdrop/model.ts';
import { HERO_WALL_ROWS } from '../src/components/gameBackdrop/heroGameWall.ts';
import { STEAM_CATALOG_COVERS } from '../src/components/gameBackdrop/steamCatalogCovers.ts';

test('部署页背景：Steam 显示斜面游戏墙，Minecraft Java/Bedrock 显示我的世界洞穴背景', () => {
  assert.deepEqual(resolveDeploymentBackdrop('steam'), { kind: 'steam-wall' });
  assert.deepEqual(resolveDeploymentBackdrop('minecraft'), {
    kind: 'minecraft-cave',
    imageUrl: MINECRAFT_CAVE_BACKGROUND_URL,
    variant: 'deploy',
  });
  assert.deepEqual(resolveDeploymentBackdrop('minecraft-bedrock'), {
    kind: 'minecraft-cave',
    imageUrl: MINECRAFT_CAVE_BACKGROUND_URL,
    variant: 'deploy',
  });
  assert.deepEqual(resolveDeploymentBackdrop('custom'), { kind: 'none' });
  assert.deepEqual(resolveDeploymentBackdrop(undefined), { kind: 'none' });
});

test('实例详情背景：幻兽帕鲁等 Steam 部署实例优先显示对应游戏封面，支持双 CDN 备援', () => {
  const palworldUrl =
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/1623730/44e7cf48b38e3ace008e9f49c316f8cd949f7918/header_schinese.jpg';

  const withBackendCover = resolveInstanceBackdrop({
    marketGameId: 'steam:palworld',
    marketGameName: '幻兽帕鲁',
    marketGameImageUrl: palworldUrl,
  });
  assert.equal(withBackendCover.kind, 'game-cover');
  assert.equal(withBackendCover.imageUrl, palworldUrl);
  assert.equal(
    withBackendCover.fallbackUrl,
    'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1623730/header.jpg',
  );
  assert.equal(withBackendCover.gameName, '幻兽帕鲁');
  assert.equal(withBackendCover.steamFallbackWall, true);

  // 后端未下发 marketGameImageUrl 时仍按内置清单命中幻兽帕鲁封面
  const withBuiltinFallback = resolveInstanceBackdrop({
    marketGameId: 'steam:Palworld',
    marketGameName: '幻兽帕鲁',
  });
  assert.equal(withBuiltinFallback.kind, 'game-cover');
  assert.equal(withBuiltinFallback.imageUrl, STEAM_CATALOG_COVERS['steam:palworld'].imageUrl);
  assert.equal(withBuiltinFallback.steamFallbackWall, true);

  // 无单独封面的 Steam 实例回退到 Steam 斜面游戏墙
  const coverlessSteam = resolveInstanceBackdrop({
    marketGameId: 'steam:hlds',
    marketGameName: 'HLDS',
  });
  assert.deepEqual(coverlessSteam, { kind: 'steam-wall' });
});

test('实例详情背景：我的世界实例（Java / Bedrock / Paper / Fabric / Forge）显示我的世界洞穴背景', () => {
  for (const subject of [
    { minecraftSaveEdition: 'java' },
    { minecraftSaveEdition: 'bedrock' },
    { gamePresetId: 'builtin:paper' },
    { gamePresetId: 'builtin:fabric' },
    { gamePresetId: 'builtin:forge' },
    { gamePresetId: 'builtin:velocity' },
  ]) {
    assert.deepEqual(resolveInstanceBackdrop(subject), {
      kind: 'minecraft-cave',
      imageUrl: MINECRAFT_CAVE_BACKGROUND_URL,
      variant: 'detail',
    });
  }
});

test('实例详情背景：内置 Terraria 预设显示泰拉瑞亚封面，通用实例保持默认背景', () => {
  const terraria = resolveInstanceBackdrop({ gamePresetId: 'builtin:terraria' });
  assert.equal(terraria.kind, 'game-cover');
  assert.equal(terraria.gameName, '泰拉瑞亚');
  assert.equal(terraria.steamFallbackWall, false);
  assert.equal(
    terraria.fallbackUrl,
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/105600/header.jpg',
  );

  assert.deepEqual(resolveInstanceBackdrop({}), { kind: 'none' });
  assert.deepEqual(resolveInstanceBackdrop(undefined), { kind: 'none' });
});

test('Steam 封面 CDN 备援与斜面游戏墙轨道数据完整', () => {
  assert.equal(
    steamCoverFallbackUrl('https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/252490/header.jpg'),
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/252490/header.jpg',
  );
  assert.equal(
    steamCoverFallbackUrl('https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/252490/header.jpg'),
    'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/252490/header.jpg',
  );
  assert.equal(HERO_WALL_ROWS.length, 9);
  for (const row of HERO_WALL_ROWS) {
    assert.ok(row.games.length >= 6);
    for (const game of row.games) {
      assert.ok(game.imageUrl.startsWith('https://'));
      assert.ok(game.fallbackUrl.startsWith('https://'));
    }
  }
});

test('MC 实例详情页局部主题边界：启用 MC 风格且显式排除文件管理（FilesDialog）', () => {
  const detailSource = readFileSync(
    new URL('../src/pages/instances/detail/InstanceDetailPage.tsx', import.meta.url),
    'utf8',
  );
  assert.match(detailSource, /const isMinecraft = backdropSpec\.kind === 'minecraft-cave'/);
  assert.match(detailSource, /<MinecraftThemeProvider active=\{isMinecraft\}>/);
  assert.match(detailSource, /isMinecraft && mcStyles\.mcDetailScope/);
  assert.match(detailSource, /isMinecraft && styles\.mcDetail/);

  // FilesDialog 必须挂载在 MinecraftThemeProvider 外部，保持默认样式
  const providerCloseIdx = detailSource.indexOf('</MinecraftThemeProvider>');
  const filesDialogIdx = detailSource.indexOf('<FilesDialog');
  assert.ok(providerCloseIdx !== -1 && filesDialogIdx !== -1, '应同时存在 MinecraftThemeProvider 闭合标签与 FilesDialog');
  assert.ok(filesDialogIdx > providerCloseIdx, 'FilesDialog 必须位于 MinecraftThemeProvider 外部以保持默认风格');

  // 文件管理源码不应接入 useMinecraftTheme
  const filesSource = readFileSync(
    new URL('../src/pages/instances/detail/files/FilesDialog.tsx', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(filesSource, /useMinecraftTheme|MinecraftThemeProvider|mcModal|mcDetailScope/);

  // 其余详情功能与弹窗均接入 useMinecraftTheme
  const themedFiles = [
    '../src/pages/instances/gameConfigs/GameConfigDialog.tsx',
    '../src/pages/instances/gameConfigs/StructuredEditor.tsx',
    '../src/pages/instances/gameConfigs/PresetPicker.tsx',
    '../src/pages/instances/detail/saves/SavesDialog.tsx',
    '../src/pages/instances/detail/mods/MinecraftModsAction.tsx',
    '../src/pages/instances/detail/mods/ModMarket.tsx',
    '../src/pages/instances/detail/dialogs/EventsDialog.tsx',
    '../src/pages/instances/detail/schedules/SchedulesDialog.tsx',
    '../src/pages/instances/detail/schedules/ScheduleForm.tsx',
    '../src/pages/instances/detail/schedules/ScheduleRunsDialog.tsx',
    '../src/pages/instances/detail/dialogs/EditInstanceDialog.tsx',
    '../src/pages/instances/detail/dialogs/AssignDialog.tsx',
    '../src/pages/instances/detail/dialogs/DeleteDialog.tsx',
    '../src/pages/instances/detail/dialogs/OperationDialog.tsx',
    '../src/pages/tunnels/InstanceTunnelsDialog.tsx',
    '../src/pages/tunnels/TunnelList.tsx',
    '../src/pages/tunnels/InstanceTunnelCreate.tsx',
  ];
  for (const rel of themedFiles) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.match(src, /useMinecraftTheme/, `${rel} 应接入 useMinecraftTheme`);
  }
});
