/**
 * 登录页背景场景模型：融合 Steam 游戏节点、Minecraft 体素方块岛与游戏服务器互联拓扑。
 * 纯数据与物理计算模块，不直接操作 DOM，便于独立维护与调优。
 */

export type VoxelKind = 'grass' | 'emerald' | 'diamond' | 'redstone' | 'creeper' | 'stone';
export type PacketTheme = 'steam' | 'mc' | 'fusion';

export interface VoxelBlock {
  id: string;
  clusterId: string;
  /** 相对于所属体素岛锚点的等距网格偏移（支持多层堆叠） */
  gx: number;
  gy: number;
  gz: number;
  /** 基准屏幕坐标（由锚点与等距投影计算） */
  baseX: number;
  baseY: number;
  size: number;
  kind: VoxelKind;
  depth: number;
  phase: number;
  /** 当前弹起高度与速度（弹簧物理） */
  lift: number;
  liftVelocity: number;
  /** 鼠标悬停/靠近高亮权重 0..1 */
  highlight: number;
  /** 排序键（画家算法，确保后方与下层方块先绘） */
  sortKey: number;
}

export interface SteamHub {
  id: string;
  baseX: number;
  baseY: number;
  radius: number;
  teeth: number;
  angle: number;
  baseSpeed: number;
  boostSpeed: number;
  hasEmblem: boolean;
  depth: number;
  hover: number;
  pulse: number;
  /** 伴随的小咬合齿轮 */
  satellite?: {
    offsetAngle: number;
    distanceFactor: number;
    radiusFactor: number;
    teeth: number;
    angle: number;
  };
}

export interface ServerRelay {
  id: string;
  baseX: number;
  baseY: number;
  width: number;
  height: number;
  depth: number;
  accent: PacketTheme;
  phase: number;
  hover: number;
  pulse: number;
}

export interface ConduitLink {
  id: string;
  from: { x: number; y: number };
  mid: { x: number; y: number };
  to: { x: number; y: number };
  theme: PacketTheme;
  depth: number;
  energy: number;
}

export interface DataPacket {
  conduitIndex: number;
  progress: number;
  speed: number;
  direction: 1 | -1;
  theme: PacketTheme;
  size: number;
  boosted: boolean;
}

export interface PixelParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  life: number;
  maxLife: number;
  kind: 'steam' | 'mc' | 'amber' | 'diamond';
  gravity: number;
  rotation: number;
  vRot: number;
}

export interface ShockWave {
  x: number;
  y: number;
  bornAt: number;
  maxRadius: number;
  speed: number;
  theme: PacketTheme;
}

export interface AmbientMote {
  x: number;
  y: number;
  size: number;
  speedY: number;
  driftPhase: number;
  driftAmp: number;
  kind: 'steam' | 'mc' | 'diamond';
  alpha: number;
  depth: number;
}

export interface PointerState {
  x: number;
  y: number;
  smoothX: number;
  smoothY: number;
  parallaxX: number;
  parallaxY: number;
  active: boolean;
}

export interface FusionScene {
  width: number;
  height: number;
  voxels: VoxelBlock[];
  steamHubs: SteamHub[];
  relays: ServerRelay[];
  conduits: ConduitLink[];
  packets: DataPacket[];
  particles: PixelParticle[];
  waves: ShockWave[];
  motes: AmbientMote[];
  pointer: PointerState;
}

const ISO_COS = 0.8660254; // cos(30deg)
const ISO_SIN = 0.5; // sin(30deg)

function isoProject(gx: number, gy: number, gz: number, step: number): { dx: number; dy: number } {
  return {
    dx: (gx - gy) * step * ISO_COS,
    dy: (gx + gy) * step * ISO_SIN - gz * step * 0.96,
  };
}

function buildVoxelCluster(
  clusterId: string,
  anchorX: number,
  anchorY: number,
  size: number,
  depth: number,
  spec: Array<{ gx: number; gy: number; gz: number; kind: VoxelKind }>,
): VoxelBlock[] {
  const step = size * 1.04;
  return spec.map((item, idx) => {
    const { dx, dy } = isoProject(item.gx, item.gy, item.gz, step);
    return {
      id: `${clusterId}-${idx}`,
      clusterId,
      gx: item.gx,
      gy: item.gy,
      gz: item.gz,
      baseX: anchorX + dx,
      baseY: anchorY + dy,
      size,
      kind: item.kind,
      depth,
      phase: idx * 0.72 + anchorX * 0.004,
      lift: 0,
      liftVelocity: 0,
      highlight: 0,
      // 精确等距画家顺序：沿视线方向 (gx + gy + gz) 由远及近，同层优先绘制下层再绘制上层
      sortKey: (item.gx + item.gy + item.gz) * 100 + item.gz * 10 + item.gx * 0.1,
    };
  });
}

function makeConduit(
  id: string,
  from: { x: number; y: number },
  to: { x: number; y: number },
  theme: PacketTheme,
  bendSign: 1 | -1,
): ConduitLink {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  // 折线拐点：类似红石线路与服务器拓扑走线
  const mid =
    Math.abs(dx) > Math.abs(dy)
      ? { x: from.x + dx * (bendSign > 0 ? 0.62 : 0.38), y: from.y + dy * (bendSign > 0 ? 0.14 : 0.86) }
      : { x: from.x + dx * (bendSign > 0 ? 0.18 : 0.82), y: from.y + dy * 0.56 };

  return { id, from, mid, to, theme, depth: 0.45, energy: 0 };
}

/**
 * 按当前视口尺寸构造 Steam + Minecraft + 游戏服务器融合拓扑。
 * 中央区域为毛玻璃登录卡片预留呼吸空间，视觉重心分布在四角与两侧并由数据管线贯通。
 */
export function createFusionScene(width: number, height: number): FusionScene {
  const compact = width < 760;
  const scale = Math.max(0.72, Math.min(1.16, Math.min(width / 1380, height / 820)));
  const blockSize = Math.round((compact ? 17 : 22) * scale);

  // 1. Steam 机械核心（左上主枢纽 + 左下轻量融合齿轮 + 右上副齿轮）
  const steamPrimary: SteamHub = {
    id: 'steam-primary',
    baseX: width * (compact ? 0.14 : 0.17),
    baseY: height * (compact ? 0.2 : 0.28),
    radius: Math.round((compact ? 46 : 64) * scale),
    teeth: 12,
    angle: 0.25,
    baseSpeed: 0.16,
    boostSpeed: 0,
    hasEmblem: true,
    depth: 0.72,
    hover: 0,
    pulse: 0,
    satellite: {
      offsetAngle: 0.64,
      distanceFactor: 1.56,
      radiusFactor: 0.44,
      teeth: 8,
      angle: 0.4,
    },
  };

  const steamHybrid: SteamHub = {
    id: 'steam-hybrid',
    baseX: width * (compact ? 0.18 : 0.14),
    baseY: height * (compact ? 0.82 : 0.76),
    radius: Math.round((compact ? 30 : 40) * scale),
    teeth: 10,
    angle: 1.1,
    baseSpeed: -0.21,
    boostSpeed: 0,
    hasEmblem: false,
    depth: 0.55,
    hover: 0,
    pulse: 0,
  };

  const steamSecondary: SteamHub = {
    id: 'steam-top-right',
    baseX: width * (compact ? 0.86 : 0.82),
    baseY: height * (compact ? 0.17 : 0.2),
    radius: Math.round((compact ? 28 : 38) * scale),
    teeth: 10,
    angle: 0.8,
    baseSpeed: 0.18,
    boostSpeed: 0,
    hasEmblem: true,
    depth: 0.6,
    hover: 0,
    pulse: 0,
  };

  const steamHubs = compact ? [steamPrimary, steamSecondary] : [steamPrimary, steamHybrid, steamSecondary];

  // 2. Minecraft 体素方块岛（右下主岛 + 右上漂浮矿石簇 + 左下跨界融合方块底座）
  const mcMainAnchor = {
    x: width * (compact ? 0.83 : 0.82),
    y: height * (compact ? 0.8 : 0.71),
  };

  const mcMainSpec: Array<{ gx: number; gy: number; gz: number; kind: VoxelKind }> = compact
    ? [
        { gx: 0, gy: 0, gz: 0, kind: 'stone' },
        { gx: 1, gy: 0, gz: 0, kind: 'emerald' },
        { gx: 0, gy: 1, gz: 0, kind: 'diamond' },
        { gx: 1, gy: 1, gz: 0, kind: 'grass' },
        { gx: 0, gy: 0, gz: 1, kind: 'creeper' },
        { gx: 1, gy: 0, gz: 1, kind: 'grass' },
        { gx: 0, gy: 1, gz: 1, kind: 'redstone' },
      ]
    : [
        // 底层基岩/石质与矿脉
        { gx: -1, gy: 0, gz: 0, kind: 'stone' },
        { gx: 0, gy: -1, gz: 0, kind: 'emerald' },
        { gx: 0, gy: 0, gz: 0, kind: 'stone' },
        { gx: 1, gy: 0, gz: 0, kind: 'diamond' },
        { gx: 0, gy: 1, gz: 0, kind: 'stone' },
        { gx: 1, gy: 1, gz: 0, kind: 'emerald' },
        { gx: -1, gy: 1, gz: 0, kind: 'redstone' },
        // 中层草方块与核心
        { gx: -1, gy: 0, gz: 1, kind: 'grass' },
        { gx: 0, gy: -1, gz: 1, kind: 'grass' },
        { gx: 0, gy: 0, gz: 1, kind: 'redstone' },
        { gx: 1, gy: 0, gz: 1, kind: 'grass' },
        { gx: 0, gy: 1, gz: 1, kind: 'grass' },
        // 顶层标志性苦力怕与悬浮钻石方块
        { gx: 0, gy: 0, gz: 2, kind: 'creeper' },
        { gx: 1, gy: -1, gz: 2.35, kind: 'diamond' },
      ];

  const mcLeftHybridSpec: Array<{ gx: number; gy: number; gz: number; kind: VoxelKind }> = [
    { gx: 0, gy: 0, gz: 0, kind: 'stone' },
    { gx: 1, gy: 0, gz: 0, kind: 'diamond' },
    { gx: 0, gy: 1, gz: 0, kind: 'grass' },
    { gx: 0, gy: 0, gz: 1, kind: 'emerald' },
    { gx: 1, gy: 0, gz: 1.5, kind: 'redstone' },
  ];

  const mcTopRightSpec: Array<{ gx: number; gy: number; gz: number; kind: VoxelKind }> = [
    { gx: 0, gy: 0, gz: 0, kind: 'emerald' },
    { gx: 1, gy: 0, gz: 0.2, kind: 'grass' },
    { gx: 0, gy: 1, gz: 0.8, kind: 'diamond' },
  ];

  const voxels: VoxelBlock[] = [
    ...buildVoxelCluster('mc-main', mcMainAnchor.x, mcMainAnchor.y, blockSize, 0.85, mcMainSpec),
    ...buildVoxelCluster(
      'mc-top-right',
      width * (compact ? 0.72 : 0.72),
      height * (compact ? 0.25 : 0.29),
      Math.round(blockSize * 0.82),
      0.62,
      mcTopRightSpec,
    ),
    ...(compact
      ? []
      : buildVoxelCluster(
          'mc-left-hybrid',
          width * 0.24,
          height * 0.78,
          Math.round(blockSize * 0.88),
          0.74,
          mcLeftHybridSpec,
        )),
  ];

  // 按体素岛分组 + 等距画家顺序排序，保证堆叠方块遮挡关系严格正确
  voxels.sort((a, b) => {
    if (a.clusterId !== b.clusterId) {
      return a.clusterId.localeCompare(b.clusterId);
    }
    return a.sortKey - b.sortKey;
  });

  // 3. 游戏服务器机架中继节点（连接 Steam 与 MC 两大生态）
  const relays: ServerRelay[] = compact
    ? [
        {
          id: 'relay-top',
          baseX: width * 0.5,
          baseY: height * 0.14,
          width: 40,
          height: 26,
          depth: 0.5,
          accent: 'fusion',
          phase: 0.4,
          hover: 0,
          pulse: 0,
        },
        {
          id: 'relay-bottom',
          baseX: width * 0.24,
          baseY: height * 0.83,
          width: 40,
          height: 26,
          depth: 0.55,
          accent: 'steam',
          phase: 2.1,
          hover: 0,
          pulse: 0,
        },
      ]
    : [
        {
          id: 'relay-left',
          baseX: width * 0.27,
          baseY: height * 0.48,
          width: Math.round(48 * scale),
          height: Math.round(32 * scale),
          depth: 0.65,
          accent: 'steam',
          phase: 0.3,
          hover: 0,
          pulse: 0,
        },
        {
          id: 'relay-right',
          baseX: width * 0.73,
          baseY: height * 0.47,
          width: Math.round(48 * scale),
          height: Math.round(32 * scale),
          depth: 0.65,
          accent: 'mc',
          phase: 1.9,
          hover: 0,
          pulse: 0,
        },
        {
          id: 'relay-top',
          baseX: width * 0.5,
          baseY: height * 0.14,
          width: Math.round(44 * scale),
          height: Math.round(28 * scale),
          depth: 0.48,
          accent: 'fusion',
          phase: 3.4,
          hover: 0,
          pulse: 0,
        },
        {
          id: 'relay-bottom',
          baseX: width * 0.5,
          baseY: height * 0.85,
          width: Math.round(44 * scale),
          height: Math.round(28 * scale),
          depth: 0.48,
          accent: 'fusion',
          phase: 4.8,
          hover: 0,
          pulse: 0,
        },
      ];

  // 4. 跨生态服务器数据管线（Steam <-> 服务器中继 <-> Minecraft 体素岛）
  const conduits: ConduitLink[] = compact
    ? [
        makeConduit(
          'c-steam-top',
          { x: steamPrimary.baseX, y: steamPrimary.baseY },
          { x: relays[0].baseX, y: relays[0].baseY },
          'steam',
          1,
        ),
        makeConduit(
          'c-top-steam2',
          { x: relays[0].baseX, y: relays[0].baseY },
          { x: steamSecondary.baseX, y: steamSecondary.baseY },
          'fusion',
          -1,
        ),
        makeConduit(
          'c-steam-bot',
          { x: steamPrimary.baseX, y: steamPrimary.baseY },
          { x: relays[1].baseX, y: relays[1].baseY },
          'steam',
          -1,
        ),
        makeConduit(
          'c-bot-mc',
          { x: relays[1].baseX, y: relays[1].baseY },
          mcMainAnchor,
          'mc',
          1,
        ),
      ]
    : [
        makeConduit(
          'c-steam-relayL',
          { x: steamPrimary.baseX, y: steamPrimary.baseY },
          { x: relays[0].baseX, y: relays[0].baseY },
          'steam',
          1,
        ),
        makeConduit(
          'c-steam-relayT',
          { x: steamPrimary.baseX, y: steamPrimary.baseY },
          { x: relays[2].baseX, y: relays[2].baseY },
          'steam',
          -1,
        ),
        makeConduit(
          'c-relayT-steam2',
          { x: relays[2].baseX, y: relays[2].baseY },
          { x: steamSecondary.baseX, y: steamSecondary.baseY },
          'fusion',
          1,
        ),
        makeConduit(
          'c-steam2-relayR',
          { x: steamSecondary.baseX, y: steamSecondary.baseY },
          { x: relays[1].baseX, y: relays[1].baseY },
          'fusion',
          -1,
        ),
        makeConduit(
          'c-relayR-mcMain',
          { x: relays[1].baseX, y: relays[1].baseY },
          mcMainAnchor,
          'mc',
          1,
        ),
        makeConduit(
          'c-mcMain-relayB',
          mcMainAnchor,
          { x: relays[3].baseX, y: relays[3].baseY },
          'mc',
          -1,
        ),
        makeConduit(
          'c-relayB-mcLeft',
          { x: relays[3].baseX, y: relays[3].baseY },
          { x: width * 0.24, y: height * 0.78 },
          'fusion',
          1,
        ),
        makeConduit(
          'c-mcLeft-relayL',
          { x: width * 0.24, y: height * 0.78 },
          { x: relays[0].baseX, y: relays[0].baseY },
          'fusion',
          -1,
        ),
        makeConduit(
          'c-relayL-relayR',
          { x: relays[0].baseX, y: relays[0].baseY },
          { x: relays[1].baseX, y: relays[1].baseY },
          'fusion',
          1,
        ),
      ];

  // 5. 初始常驻数据包（让服务器拓扑在静态呼吸时也保持生命力）
  const packets: DataPacket[] = conduits.map((conduit, index) => ({
    conduitIndex: index,
    progress: (index * 0.23) % 1,
    speed: 0.14 + (index % 3) * 0.035,
    direction: index % 2 === 0 ? 1 : -1,
    theme: conduit.theme,
    size: 3.1,
    boosted: false,
  }));

  // 6. 氛围微粒（轻量上升的像素方块光点）
  const moteCount = compact ? 18 : 34;
  const motes: AmbientMote[] = Array.from({ length: moteCount }, (_, idx) => {
    const seed = (idx * 9301 + 49297) % 233280;
    const randA = seed / 233280;
    const randB = ((idx * 4127 + 19381) % 233280) / 233280;
    const kind: AmbientMote['kind'] =
      idx % 3 === 0 ? 'mc' : idx % 3 === 1 ? 'steam' : 'diamond';
    return {
      x: randA * width,
      y: randB * height,
      size: 2.2 + (idx % 4) * 0.9,
      speedY: 7 + (idx % 5) * 3.2,
      driftPhase: idx * 1.37,
      driftAmp: 8 + (idx % 4) * 5,
      kind,
      alpha: 0.2 + (idx % 3) * 0.12,
      depth: 0.35 + (idx % 3) * 0.3,
    };
  });

  return {
    width,
    height,
    voxels,
    steamHubs,
    relays,
    conduits,
    packets,
    particles: [],
    waves: [],
    motes,
    pointer: {
      x: width * 0.5,
      y: height * 0.5,
      smoothX: width * 0.5,
      smoothY: height * 0.5,
      parallaxX: 0,
      parallaxY: 0,
      active: false,
    },
  };
}

export function pointOnConduit(conduit: ConduitLink, t: number): { x: number; y: number } {
  const clamped = Math.max(0, Math.min(1, t));
  if (clamped < 0.5) {
    const local = clamped * 2;
    return {
      x: conduit.from.x + (conduit.mid.x - conduit.from.x) * local,
      y: conduit.from.y + (conduit.mid.y - conduit.from.y) * local,
    };
  }
  const local = (clamped - 0.5) * 2;
  return {
    x: conduit.mid.x + (conduit.to.x - conduit.mid.x) * local,
    y: conduit.mid.y + (conduit.to.y - conduit.mid.y) * local,
  };
}

function particleKindForVoxel(kind: VoxelKind): PixelParticle['kind'] {
  switch (kind) {
    case 'grass':
    case 'emerald':
    case 'creeper':
      return 'mc';
    case 'diamond':
      return 'diamond';
    case 'redstone':
      return 'amber';
    default:
      return 'steam';
  }
}

export function spawnPixelBurst(
  scene: FusionScene,
  x: number,
  y: number,
  count: number,
  kind: PixelParticle['kind'],
  spreadSpeed = 130,
): void {
  for (let i = 0; i < count; i += 1) {
    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.45;
    const speed = spreadSpeed * (0.45 + Math.random() * 0.75);
    scene.particles.push({
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 36,
      size: 3 + Math.random() * 3.8,
      life: 0,
      maxLife: 0.58 + Math.random() * 0.48,
      kind,
      gravity: 210,
      rotation: Math.random() * Math.PI,
      vRot: (Math.random() - 0.5) * 6,
    });
  }
  if (scene.particles.length > 96) {
    scene.particles.splice(0, scene.particles.length - 96);
  }
}

/**
 * 响应背景点击/轻触：
 * - 点击 Steam 齿轮枢纽：齿轮加速旋转 + 发射多路高速数据包 + 声呐脉冲
 * - 点击 Minecraft 方块簇：方块弹跳碎屑特效（模拟敲击方块）+ 驱动红石/绿宝石信号脉冲
 * - 点击空白舞台：释放 Steam+MC 融合雷达波纹，沿途方块波动弹起
 */
export function triggerStageInteraction(
  scene: FusionScene,
  x: number,
  y: number,
  now: number,
  reducedMotion: boolean,
): void {
  if (reducedMotion) {
    return;
  }

  let hitTheme: PacketTheme = x < scene.width * 0.5 ? 'steam' : 'mc';

  // 1. 检查是否命中 Steam 齿轮枢纽
  for (const hub of scene.steamHubs) {
    const hx = hub.baseX + scene.pointer.parallaxX * hub.depth;
    const hy = hub.baseY + scene.pointer.parallaxY * hub.depth;
    const dist = Math.hypot(x - hx, y - hy);
    if (dist <= hub.radius * 1.35) {
      hub.boostSpeed = Math.min(2.6, hub.boostSpeed + 1.85);
      hub.pulse = 1;
      hitTheme = 'steam';
      spawnPixelBurst(scene, hx, hy, 12, 'steam', 150);
    } else if (dist < 280) {
      hub.boostSpeed = Math.min(2.0, hub.boostSpeed + (1 - dist / 280) * 0.9);
      hub.pulse = Math.max(hub.pulse, (1 - dist / 280) * 0.65);
    }
  }

  // 2. 检查附近/命中的 Minecraft 体素方块，施加弹性弹起与像素碎屑
  let hitClusterId: string | null = null;
  for (const voxel of scene.voxels) {
    const vx = voxel.baseX + scene.pointer.parallaxX * voxel.depth;
    const vy = voxel.baseY - voxel.lift + scene.pointer.parallaxY * voxel.depth;
    const dist = Math.hypot(x - vx, y - vy);
    if (dist <= voxel.size * 1.45) {
      voxel.liftVelocity += 155;
      voxel.highlight = 1;
      hitClusterId = voxel.clusterId;
      hitTheme = 'mc';
      spawnPixelBurst(scene, vx, vy - voxel.size * 0.35, 10, particleKindForVoxel(voxel.kind), 145);
    } else if (dist < 260) {
      const impulse = (1 - dist / 260) * 92;
      voxel.liftVelocity += impulse;
    }
  }

  if (hitClusterId !== null) {
    for (const voxel of scene.voxels) {
      if (voxel.clusterId === hitClusterId) {
        voxel.liftVelocity += 58;
      }
    }
  }

  // 3. 检查中继服务器节点
  for (const relay of scene.relays) {
    const rx = relay.baseX + scene.pointer.parallaxX * relay.depth;
    const ry = relay.baseY + scene.pointer.parallaxY * relay.depth;
    const dist = Math.hypot(x - rx, y - ry);
    if (dist < 220) {
      relay.pulse = 1;
      if (dist < 64) {
        hitTheme = 'fusion';
        spawnPixelBurst(scene, rx, ry, 10, 'diamond', 135);
      }
    }
  }

  // 4. 在点击处生成双风格扩散脉冲波与轻量碎屑
  scene.waves.push({
    x,
    y,
    bornAt: now,
    maxRadius: Math.min(Math.max(scene.width, scene.height) * 0.42, 420),
    speed: 0.34,
    theme: hitTheme,
  });
  if (scene.waves.length > 5) {
    scene.waves.shift();
  }

  spawnPixelBurst(
    scene,
    x,
    y,
    8,
    hitTheme === 'steam' ? 'steam' : hitTheme === 'mc' ? 'mc' : 'diamond',
    115,
  );

  // 5. 激活管线并派发高速数据包
  for (let i = 0; i < scene.conduits.length; i += 1) {
    const conduit = scene.conduits[i];
    const dFrom = Math.hypot(x - conduit.from.x, y - conduit.from.y);
    const dTo = Math.hypot(x - conduit.to.x, y - conduit.to.y);
    const dMid = Math.hypot(x - conduit.mid.x, y - conduit.mid.y);
    const minDist = Math.min(dFrom, dTo, dMid);
    if (minDist < 340) {
      conduit.energy = 1;
      if (scene.packets.length < 28) {
        scene.packets.push({
          conduitIndex: i,
          progress: dFrom <= dTo ? 0.02 : 0.98,
          speed: 0.46 + Math.random() * 0.16,
          direction: dFrom <= dTo ? 1 : -1,
          theme: hitTheme === 'fusion' ? conduit.theme : hitTheme,
          size: 4.1,
          boosted: true,
        });
      }
    }
  }
}

/**
 * 推进一帧场景状态（平滑视差、体素弹簧悬浮、齿轮转速、管线数据包与像素粒子）
 */
export function stepFusionScene(
  scene: FusionScene,
  dtSeconds: number,
  now: number,
  reducedMotion: boolean,
): void {
  const dt = Math.min(0.05, Math.max(0.001, dtSeconds));
  const seconds = now * 0.001;

  // 1. 指针平滑追踪与 3D 视差偏移
  const ptr = scene.pointer;
  const follow = 1 - Math.exp(-dt * 9.5);
  ptr.smoothX += (ptr.x - ptr.smoothX) * follow;
  ptr.smoothY += (ptr.y - ptr.smoothY) * follow;

  const targetParallaxX =
    ptr.active && !reducedMotion ? ((ptr.smoothX / Math.max(1, scene.width)) - 0.5) * -28 : 0;
  const targetParallaxY =
    ptr.active && !reducedMotion ? ((ptr.smoothY / Math.max(1, scene.height)) - 0.5) * -20 : 0;
  const parallaxEase = 1 - Math.exp(-dt * 5.2);
  ptr.parallaxX += (targetParallaxX - ptr.parallaxX) * parallaxEase;
  ptr.parallaxY += (targetParallaxY - ptr.parallaxY) * parallaxEase;

  if (reducedMotion) {
    return;
  }

  // 2. 更新扩散脉冲波并清理过期波
  for (let i = scene.waves.length - 1; i >= 0; i -= 1) {
    const wave = scene.waves[i];
    const radius = Math.max(0, (now - wave.bornAt) * wave.speed);
    if (radius > wave.maxRadius + 40) {
      scene.waves.splice(i, 1);
    }
  }

  // 3. 更新 Steam 齿轮枢纽（平滑减速与悬停激励）
  for (const hub of scene.steamHubs) {
    const hx = hub.baseX + ptr.parallaxX * hub.depth;
    const hy = hub.baseY + ptr.parallaxY * hub.depth;
    const hoverTarget = ptr.active
      ? Math.max(0, 1 - Math.hypot(ptr.smoothX - hx, ptr.smoothY - hy) / (hub.radius * 2.5))
      : 0;
    hub.hover += (hoverTarget - hub.hover) * (1 - Math.exp(-dt * 8));
    hub.boostSpeed *= Math.exp(-dt * 2.2);
    hub.pulse = Math.max(0, hub.pulse - dt * 1.4);

    const dir = hub.baseSpeed >= 0 ? 1 : -1;
    const angularSpeed = hub.baseSpeed + dir * (hub.hover * 0.55 + hub.boostSpeed);
    hub.angle += angularSpeed * dt;
    if (hub.satellite !== undefined) {
      // 咬合齿轮反向旋转，按齿数比例啮合
      hub.satellite.angle -= angularSpeed * (hub.teeth / hub.satellite.teeth) * dt;
    }
  }

  // 4. 更新 Minecraft 体素方块（微幅悬浮呼吸 + 鼠标靠近升起 + 脉冲波推动 + 弹簧回弹）
  for (const voxel of scene.voxels) {
    const vx = voxel.baseX + ptr.parallaxX * voxel.depth;
    const vy = voxel.baseY + ptr.parallaxY * voxel.depth;

    let hoverTarget = 0;
    if (ptr.active) {
      const dist = Math.hypot(ptr.smoothX - vx, ptr.smoothY - vy);
      const radius = voxel.size * 5.2;
      if (dist < radius) {
        const t = 1 - dist / radius;
        hoverTarget = t * t * (3 - 2 * t);
      }
    }

    // 脉冲波经过方块时额外激发抬升
    let waveLift = 0;
    for (const wave of scene.waves) {
      const waveR = Math.max(0, (now - wave.bornAt) * wave.speed);
      const dist = Math.hypot(vx - wave.x, vy - wave.y);
      const delta = Math.abs(dist - waveR);
      if (delta < 52) {
        const crest = Math.cos((delta / 52) * Math.PI * 0.5);
        const decay = Math.max(0, 1 - waveR / wave.maxRadius);
        waveLift += crest * crest * decay * 14;
      }
    }

    const idleBob = Math.sin(seconds * 1.35 + voxel.phase) * 2.8;
    const targetLift = idleBob + hoverTarget * 15 + waveLift;

    // 欠阻尼弹簧让体素弹跳有清脆的 MC 手感
    const stiffness = 62;
    const damping = 7.4;
    const force = (targetLift - voxel.lift) * stiffness - voxel.liftVelocity * damping;
    voxel.liftVelocity += force * dt;
    voxel.lift += voxel.liftVelocity * dt;

    voxel.highlight += (hoverTarget - voxel.highlight) * (1 - Math.exp(-dt * 9));

    // 高度聚焦时偶尔冒出一粒上升的 MC 经验/矿石微粒
    if (hoverTarget > 0.72 && Math.random() < dt * 2.2 && scene.particles.length < 70) {
      scene.particles.push({
        x: vx + (Math.random() - 0.5) * voxel.size * 0.8,
        y: vy - voxel.lift - voxel.size * 0.65,
        vx: (Math.random() - 0.5) * 18,
        vy: -32 - Math.random() * 24,
        size: 2.8 + Math.random() * 2.2,
        life: 0,
        maxLife: 0.7 + Math.random() * 0.4,
        kind: particleKindForVoxel(voxel.kind),
        gravity: -12,
        rotation: 0,
        vRot: (Math.random() - 0.5) * 2,
      });
    }
  }

  // 5. 更新服务器中继节点
  for (const relay of scene.relays) {
    const rx = relay.baseX + ptr.parallaxX * relay.depth;
    const ry = relay.baseY + ptr.parallaxY * relay.depth;
    const hoverTarget = ptr.active
      ? Math.max(0, 1 - Math.hypot(ptr.smoothX - rx, ptr.smoothY - ry) / 140)
      : 0;
    relay.hover += (hoverTarget - relay.hover) * (1 - Math.exp(-dt * 8));
    relay.pulse = Math.max(0, relay.pulse - dt * 1.5);
  }

  // 6. 更新数据管线能量与数据包
  for (const conduit of scene.conduits) {
    conduit.energy = Math.max(0, conduit.energy - dt * 0.85);
  }

  for (let i = scene.packets.length - 1; i >= 0; i -= 1) {
    const packet = scene.packets[i];
    packet.progress += packet.speed * packet.direction * dt;
    if (packet.progress > 1 || packet.progress < 0) {
      if (packet.boosted) {
        scene.packets.splice(i, 1);
      } else {
        packet.direction = packet.direction === 1 ? -1 : 1;
        packet.progress = Math.max(0, Math.min(1, packet.progress));
      }
    }
  }

  // 7. 更新像素粒子
  for (let i = scene.particles.length - 1; i >= 0; i -= 1) {
    const p = scene.particles[i];
    p.life += dt;
    if (p.life >= p.maxLife) {
      scene.particles.splice(i, 1);
      continue;
    }
    p.vy += p.gravity * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.rotation += p.vRot * dt;
  }

  // 8. 更新氛围微粒（缓缓上升的像素点）
  for (const mote of scene.motes) {
    mote.y -= mote.speedY * dt;
    if (mote.y < -16) {
      mote.y = scene.height + 16;
    }
  }
}
