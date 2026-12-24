/**
 * Steam 斜面热门游戏封面墙轨道数据（复用官网官方视觉阵列）。
 * 图片链接全部源自仓库内 `GSM-panel/internal/gamedeployments/steam-deployment-catalog.json`。
 */
export interface HeroWallGame {
  readonly key: string;
  readonly name: string;
  readonly storeAppId: string;
  readonly imageUrl: string;
  readonly fallbackUrl: string;
}

export interface HeroWallRowConfig {
  readonly id: string;
  readonly direction: 'left' | 'right';
  readonly durationSec: number;
  readonly delaySec: number;
  readonly games: readonly HeroWallGame[];
}

function steamFallback(storeAppId: string, imageUrl: string): string {
  if (imageUrl.includes('shared.fastly.steamstatic.com')) {
    return `https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/${storeAppId}/header.jpg`;
  }
  return `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${storeAppId}/header.jpg`;
}

function game(
  key: string,
  name: string,
  storeAppId: string,
  imageUrl: string,
): HeroWallGame {
  return {
    key,
    name,
    storeAppId,
    imageUrl,
    fallbackUrl: steamFallback(storeAppId, imageUrl),
  };
}

const ROW_A: readonly HeroWallGame[] = [
  game(
    'Palworld',
    '幻兽帕鲁',
    '1623730',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/1623730/44e7cf48b38e3ace008e9f49c316f8cd949f7918/header_schinese.jpg',
  ),
  game(
    'ARK',
    '方舟：生存进化',
    '346110',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/346110/header.jpg',
  ),
  game(
    'Valheim',
    '英灵神殿',
    '892970',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/892970/header_schinese.jpg',
  ),
  game(
    'Terraria',
    '泰拉瑞亚',
    '105600',
    'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/105600/header.jpg',
  ),
  game(
    '7_Days_to_Die',
    '七日杀',
    '251570',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/251570/header.jpg',
  ),
  game(
    'Counter-Strike 2',
    '反恐精英2',
    '730',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/730/header.jpg',
  ),
  game(
    "Garry's Mod",
    '盖瑞模组',
    '4000',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/4000/header.jpg',
  ),
];

const ROW_B: readonly HeroWallGame[] = [
  game(
    'Rust',
    '腐蚀',
    '252490',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/252490/header.jpg',
  ),
  game(
    'Satisfactory',
    '幸福工厂',
    '526870',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/526870/header.jpg',
  ),
  game(
    'Dont_Starve_Together',
    '饥荒联机版',
    '322330',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/322330/22aa99418c3e4337aa023bd43ea3d9fe1cdc34e4/header_schinese.jpg',
  ),
  game(
    'L4D2',
    '求生之路2',
    '550',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/550/header.jpg',
  ),
  game(
    'Enshrouded',
    '雾锁王国',
    '1203620',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/1203620/e67cd0b0a988dd61beaf0c9f0782ba0dcc23e0fa/header.jpg',
  ),
  game(
    'V Rising',
    '夜族崛起',
    '1604030',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/1604030/123091b358ac705c36642df5599d230825ad3cd6/header.jpg',
  ),
  game(
    'Project_Zomboid',
    '僵尸毁灭工程',
    '108600',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/108600/header.jpg',
  ),
];

const ROW_C: readonly HeroWallGame[] = [
  game(
    'Sons Of The Forest',
    '森林之子',
    '1326470',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/1326470/header.jpg',
  ),
  game(
    'ARK: Survival Ascended',
    '方舟：生存飞升',
    '2399830',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/2399830/header.jpg',
  ),
  game(
    'Squad',
    '战术小队',
    '393380',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/393380/header.jpg',
  ),
  game(
    'Euro_Truck_Simulator_2',
    '欧洲卡车模拟2',
    '227300',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/227300/header.jpg',
  ),
  game(
    'SCUM',
    '人渣',
    '513710',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/513710/dc41d8c9bad51f61f618419b8e510f0b4617ad42/header_schinese.jpg',
  ),
  game(
    'Team_Fortress_2',
    '军团要塞2',
    '440',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/440/header.jpg',
  ),
  game(
    'DayZ',
    '僵尸末日',
    '221100',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/221100/header.jpg',
  ),
];

const ROW_D: readonly HeroWallGame[] = [
  game(
    'Soulmask_Linux',
    '灵魂面甲',
    '2646460',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/2646460/header.jpg',
  ),
  game(
    'Barotrauma',
    '潜渊症',
    '602960',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/602960/header_schinese.jpg',
  ),
  game(
    'Core_Keeper',
    '护核纪元',
    '1621690',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/1621690/header_schinese.jpg',
  ),
  game(
    'Arma 3',
    '武装突袭3',
    '107410',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/107410/header_schinese.jpg',
  ),
  game(
    'ASTRONEER Dedicated Server',
    '异星探险家',
    '361420',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/361420/header.jpg',
  ),
  game(
    'Space Engineers',
    '太空工程师',
    '244850',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/244850/8b4024ca64963c836319bb89fab74f308f6ace05/header.jpg',
  ),
  game(
    'Myth of Empires',
    '帝国神话',
    '1371580',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/1371580/header_schinese.jpg',
  ),
];

const ROW_E: readonly HeroWallGame[] = [
  game(
    'Abiotic Factor',
    '非生物因素',
    '427410',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/427410/header.jpg',
  ),
  game(
    'Conan Exiles',
    '流放者柯南',
    '440900',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/440900/header.jpg',
  ),
  game(
    'The Forest',
    '森林',
    '242760',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/242760/header.jpg',
  ),
  game(
    'Unturned',
    '未转变者',
    '304930',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/304930/header.jpg',
  ),
  game(
    'Insurgency_Sandstorm',
    '叛乱：沙漠风暴',
    '581320',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/581320/header_alt_assets_3_schinese.jpg',
  ),
  game(
    'Killing_Floor_2',
    '杀戮空间2',
    '232090',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/232090/header.jpg',
  ),
  game(
    'Icarus',
    '翼星求生',
    '1149460',
    'https://shared.cdn.queniuqe.com/store_item_assets/steam/apps/1149460/header_schinese.jpg',
  ),
];

function rotateRow<T>(items: readonly T[], offset: number): readonly T[] {
  const shift = ((offset % items.length) + items.length) % items.length;
  return [...items.slice(shift), ...items.slice(0, shift)];
}

/**
 * 9 行斜向无边游戏封面轨道：
 * 核心 5 行覆盖 35 款不重复热门大作，上下延展行错位复用已缓存图片，
 * 确保超宽屏旋转后四角全满且零额外图片请求。
 */
export const HERO_WALL_ROWS: readonly HeroWallRowConfig[] = [
  { id: 'row-0', direction: 'right', durationSec: 74, delaySec: -14, games: rotateRow(ROW_E, 3) },
  { id: 'row-1', direction: 'left', durationSec: 64, delaySec: -8, games: ROW_A },
  { id: 'row-2', direction: 'right', durationSec: 70, delaySec: -26, games: ROW_B },
  { id: 'row-3', direction: 'left', durationSec: 60, delaySec: -18, games: ROW_C },
  { id: 'row-4', direction: 'right', durationSec: 68, delaySec: -32, games: ROW_D },
  { id: 'row-5', direction: 'left', durationSec: 62, delaySec: -11, games: ROW_E },
  { id: 'row-6', direction: 'right', durationSec: 72, delaySec: -22, games: rotateRow(ROW_A, 4) },
  { id: 'row-7', direction: 'left', durationSec: 66, delaySec: -35, games: rotateRow(ROW_B, 3) },
  { id: 'row-8', direction: 'right', durationSec: 76, delaySec: -19, games: rotateRow(ROW_C, 4) },
];
