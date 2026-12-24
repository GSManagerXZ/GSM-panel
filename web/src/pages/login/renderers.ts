import type { ResolvedTheme } from '../../theme/ThemeProvider';
import {
  pointOnConduit,
  type ConduitLink,
  type FusionScene,
  type PacketTheme,
  type ServerRelay,
  type SteamHub,
  type VoxelBlock,
} from './sceneModel.ts';

/**
 * 登录页 Steam + Minecraft 游戏服务器融合场景渲染器。
 * 所有色彩来自 Semi Design CSS 变量，明暗主题切换自动重新采样，避免硬编码违和色。
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export interface FusionPalette {
  dark: boolean;
  steamPrimary: Rgb;
  steamCyan: Rgb;
  mcGreen: Rgb;
  amber: Rgb;
  slate: Rgb;
  line: Rgb;
  surface: Rgb;
  ink: Rgb;
}

/** 复用项目已有的 Steam 矢量徽标路径（24x24 坐标系，见 deployments/SteamLogo.tsx） */
const STEAM_MARK_PATH_DATA =
  'M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.605 0 11.979 0zM7.54 18.21l-1.473-.61c.262.543.714.999 1.314 1.25 1.297.539 2.793-.076 3.332-1.375.263-.63.264-1.319.005-1.949s-.75-1.121-1.377-1.383c-.624-.26-1.29-.249-1.878-.03l1.523.63c.956.4 1.409 1.5 1.009 2.455-.397.957-1.497 1.41-2.454 1.012H7.54zm11.415-9.303c0-1.662-1.353-3.015-3.015-3.015-1.665 0-3.015 1.353-3.015 3.015 0 1.665 1.35 3.015 3.015 3.015 1.663 0 3.015-1.35 3.015-3.015zm-5.273-.005c0-1.252 1.013-2.266 2.265-2.266 1.249 0 2.266 1.014 2.266 2.266 0 1.251-1.017 2.265-2.266 2.265-1.253 0-2.265-1.014-2.265-2.265z';

let cachedSteamPath: Path2D | null = null;

function getSteamPath(): Path2D | null {
  if (typeof Path2D === 'undefined') {
    return null;
  }
  if (cachedSteamPath === null) {
    cachedSteamPath = new Path2D(STEAM_MARK_PATH_DATA);
  }
  return cachedSteamPath;
}

function parseRgb(raw: string, fallback: Rgb): Rgb {
  const text = raw.trim();
  if (text.startsWith('#')) {
    const hex = text.slice(1);
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
      };
    }
    if (hex.length === 6) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
      };
    }
  }
  const matched = text.match(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/);
  if (matched !== null) {
    return { r: Number(matched[1]), g: Number(matched[2]), b: Number(matched[3]) };
  }
  return fallback;
}

function readTokenColor(host: HTMLElement, token: string, fallback: Rgb): Rgb {
  const probe = document.createElement('span');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.color = `var(${token})`;
  probe.style.display = 'none';
  host.appendChild(probe);
  const resolved = window.getComputedStyle(probe).color;
  probe.remove();
  return parseRgb(resolved, fallback);
}

export function resolveFusionPalette(host: HTMLElement, theme: ResolvedTheme): FusionPalette {
  const dark = theme === 'dark';
  return {
    dark,
    steamPrimary: readTokenColor(
      host,
      '--semi-color-primary',
      dark ? { r: 84, g: 169, b: 255 } : { r: 0, g: 100, b: 250 },
    ),
    steamCyan: readTokenColor(
      host,
      '--semi-color-info',
      dark ? { r: 56, g: 199, b: 245 } : { r: 0, g: 136, b: 224 },
    ),
    mcGreen: readTokenColor(
      host,
      '--semi-color-success',
      dark ? { r: 70, g: 204, b: 122 } : { r: 34, g: 160, b: 92 },
    ),
    amber: readTokenColor(
      host,
      '--semi-color-warning',
      dark ? { r: 247, g: 165, b: 64 } : { r: 224, g: 122, b: 16 },
    ),
    slate: readTokenColor(
      host,
      '--semi-color-text-2',
      dark ? { r: 148, g: 163, b: 184 } : { r: 92, g: 107, b: 128 },
    ),
    line: readTokenColor(
      host,
      '--semi-color-border',
      dark ? { r: 140, g: 160, b: 188 } : { r: 148, g: 163, b: 184 },
    ),
    surface: readTokenColor(
      host,
      '--semi-color-bg-1',
      dark ? { r: 30, g: 34, b: 44 } : { r: 247, g: 249, b: 252 },
    ),
    ink: readTokenColor(
      host,
      '--semi-color-text-0',
      dark ? { r: 241, g: 245, b: 249 } : { r: 28, g: 34, b: 43 },
    ),
  };
}

function rgba(color: Rgb, alpha: number): string {
  return `rgba(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)}, ${alpha.toFixed(3)})`;
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const clamped = Math.max(0, Math.min(1, t));
  return {
    r: a.r + (b.r - a.r) * clamped,
    g: a.g + (b.g - a.g) * clamped,
    b: a.b + (b.b - a.b) * clamped,
  };
}

function shade(color: Rgb, factor: number, dark: boolean): Rgb {
  if (factor >= 1) {
    const target: Rgb = dark ? { r: 255, g: 255, b: 255 } : { r: 255, g: 255, b: 255 };
    return mixRgb(color, target, Math.min(0.65, factor - 1));
  }
  const target: Rgb = dark ? { r: 12, g: 16, b: 24 } : { r: 24, g: 34, b: 48 };
  return mixRgb(color, target, Math.min(0.75, 1 - factor));
}

function themeColor(palette: FusionPalette, theme: PacketTheme): Rgb {
  if (theme === 'steam') {
    return palette.steamPrimary;
  }
  if (theme === 'mc') {
    return palette.mcGreen;
  }
  return mixRgb(palette.steamCyan, palette.mcGreen, 0.45);
}

/** 1. 轻量等距体素区块坐标网格（融合 MC 区块网格与服务器拓扑底图） */
function drawIsometricGrid(
  ctx: CanvasRenderingContext2D,
  scene: FusionScene,
  palette: FusionPalette,
): void {
  const { width, height, pointer } = scene;
  const tileW = 76;
  const tileH = 44;
  const shiftX = ((pointer.parallaxX * 0.22) % tileW + tileW) % tileW;
  const shiftY = ((pointer.parallaxY * 0.22) % tileH + tileH) % tileH;

  ctx.save();
  ctx.lineWidth = 1;
  ctx.strokeStyle = rgba(palette.slate, palette.dark ? 0.085 : 0.075);

  ctx.beginPath();
  // 两组 30° 对角线形成等距菱形网格
  const span = width + height * 2 + tileW * 2;
  for (let x = -height * 1.8 - tileW + shiftX; x < span; x += tileW) {
    ctx.moveTo(x, -tileH + shiftY);
    ctx.lineTo(x + height * 1.732, height + tileH + shiftY);
    ctx.moveTo(x + height * 1.732, -tileH + shiftY);
    ctx.lineTo(x, height + tileH + shiftY);
  }
  ctx.stroke();

  // 鼠标周围局部高亮的菱形区块格，增强沉浸交互反馈
  if (pointer.active) {
    const glow = ctx.createRadialGradient(
      pointer.smoothX,
      pointer.smoothY,
      0,
      pointer.smoothX,
      pointer.smoothY,
      240,
    );
    const localColor =
      pointer.smoothX < width * 0.5
        ? mixRgb(palette.steamPrimary, palette.steamCyan, 0.35)
        : mixRgb(palette.mcGreen, palette.steamCyan, 0.28);
    glow.addColorStop(0, rgba(localColor, palette.dark ? 0.14 : 0.1));
    glow.addColorStop(0.55, rgba(localColor, palette.dark ? 0.045 : 0.03));
    glow.addColorStop(1, rgba(localColor, 0));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.restore();
}

/** 2. 跨生态服务器数据管线与数据包 */
function drawConduitsAndPackets(
  ctx: CanvasRenderingContext2D,
  scene: FusionScene,
  palette: FusionPalette,
): void {
  const { conduits, packets, pointer } = scene;

  ctx.save();
  for (let i = 0; i < conduits.length; i += 1) {
    const c: ConduitLink = conduits[i];
    const px = pointer.parallaxX * c.depth;
    const py = pointer.parallaxY * c.depth;
    const color = themeColor(palette, c.theme);

    const baseAlpha = (palette.dark ? 0.2 : 0.18) + c.energy * 0.35;
    ctx.strokeStyle = rgba(color, baseAlpha);
    ctx.lineWidth = 1.25 + c.energy * 1.1;
    ctx.setLineDash([5, 6]);
    ctx.beginPath();
    ctx.moveTo(c.from.x + px, c.from.y + py);
    ctx.lineTo(c.mid.x + px, c.mid.y + py);
    ctx.lineTo(c.to.x + px, c.to.y + py);
    ctx.stroke();
    ctx.setLineDash([]);

    // 拐点小焊盘（红石中继 / 路由节点视觉）
    ctx.fillStyle = rgba(color, baseAlpha + 0.18);
    ctx.fillRect(c.mid.x + px - 2.5, c.mid.y + py - 2.5, 5, 5);
  }

  // 绘制在线路上流动的数据包（方形 MC 风格 / 菱形融合包）
  for (const packet of packets) {
    const conduit = conduits[packet.conduitIndex];
    if (conduit === undefined) {
      continue;
    }
    const pos = pointOnConduit(conduit, packet.progress);
    const px = pos.x + pointer.parallaxX * conduit.depth;
    const py = pos.y + pointer.parallaxY * conduit.depth;
    const color = themeColor(palette, packet.theme);
    const radius = packet.size;

    // 柔和外光晕
    const halo = ctx.createRadialGradient(px, py, 0, px, py, radius * 4.4);
    halo.addColorStop(0, rgba(color, palette.dark ? 0.58 : 0.42));
    halo.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(px, py, radius * 4.4, 0, Math.PI * 2);
    ctx.fill();

    // 数据包核心：MC 为像素方块，Steam 为亮圆点
    ctx.fillStyle = rgba(shade(color, 1.35, palette.dark), 0.94);
    if (packet.theme === 'mc') {
      ctx.fillRect(px - radius * 0.85, py - radius * 0.85, radius * 1.7, radius * 1.7);
    } else {
      ctx.beginPath();
      ctx.arc(px, py, radius * 0.85, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

/** 绘制精密齿形机械齿轮轮廓 */
function traceGearPath(
  ctx: CanvasRenderingContext2D,
  outerR: number,
  innerR: number,
  teeth: number,
): void {
  const step = (Math.PI * 2) / teeth;
  ctx.beginPath();
  for (let i = 0; i < teeth; i += 1) {
    const a0 = i * step;
    const a1 = a0 + step * 0.18;
    const a2 = a0 + step * 0.42;
    const a3 = a0 + step * 0.6;
    const x0 = Math.cos(a0) * innerR;
    const y0 = Math.sin(a0) * innerR;
    if (i === 0) {
      ctx.moveTo(x0, y0);
    } else {
      ctx.lineTo(x0, y0);
    }
    ctx.lineTo(Math.cos(a1) * outerR, Math.sin(a1) * outerR);
    ctx.lineTo(Math.cos(a2) * outerR, Math.sin(a2) * outerR);
    ctx.lineTo(Math.cos(a3) * innerR, Math.sin(a3) * innerR);
  }
  ctx.closePath();
}

/** 3. Steam 机械齿轮与轨道遥测枢纽 */
function drawSteamHub(
  ctx: CanvasRenderingContext2D,
  hub: SteamHub,
  scene: FusionScene,
  palette: FusionPalette,
  seconds: number,
): void {
  const cx = hub.baseX + scene.pointer.parallaxX * hub.depth;
  const cy = hub.baseY + scene.pointer.parallaxY * hub.depth;
  const energy = Math.min(1, hub.hover * 0.85 + hub.pulse);
  const primary = mixRgb(palette.steamPrimary, palette.steamCyan, energy * 0.45);

  ctx.save();

  // 柔和背光
  const auraR = hub.radius * (1.85 + energy * 0.35);
  const aura = ctx.createRadialGradient(cx, cy, hub.radius * 0.15, cx, cy, auraR);
  aura.addColorStop(0, rgba(primary, (palette.dark ? 0.2 : 0.14) + energy * 0.14));
  aura.addColorStop(1, rgba(primary, 0));
  ctx.fillStyle = aura;
  ctx.beginPath();
  ctx.arc(cx, cy, auraR, 0, Math.PI * 2);
  ctx.fill();

  // 咬合伴生小齿轮
  if (hub.satellite !== undefined) {
    const satDist = hub.radius * hub.satellite.distanceFactor;
    const sx = cx + Math.cos(hub.satellite.offsetAngle) * satDist;
    const sy = cy + Math.sin(hub.satellite.offsetAngle) * satDist;
    const satR = hub.radius * hub.satellite.radiusFactor;

    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(hub.satellite.angle);
    traceGearPath(ctx, satR, satR * 0.8, hub.satellite.teeth);
    ctx.fillStyle = rgba(palette.steamCyan, (palette.dark ? 0.12 : 0.1) + energy * 0.08);
    ctx.strokeStyle = rgba(palette.steamCyan, (palette.dark ? 0.42 : 0.36) + energy * 0.28);
    ctx.lineWidth = 1.25;
    ctx.fill();
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(0, 0, satR * 0.36, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // 外层轨道遥测环（分段虚线弧 + 刻度）
  const orbitR = hub.radius * (1.28 + energy * 0.08);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-seconds * 0.18 - hub.hover * 0.4);
  ctx.strokeStyle = rgba(palette.steamCyan, (palette.dark ? 0.28 : 0.24) + energy * 0.35);
  ctx.lineWidth = 1.25;
  ctx.setLineDash([14, 10, 4, 10]);
  ctx.beginPath();
  ctx.arc(0, 0, orbitR, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);

  // 4 个战术锁定刻度
  for (let k = 0; k < 4; k += 1) {
    const a = (Math.PI / 2) * k + Math.PI / 4;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * (orbitR - 4), Math.sin(a) * (orbitR - 4));
    ctx.lineTo(Math.cos(a) * (orbitR + 5 + energy * 4), Math.sin(a) * (orbitR + 5 + energy * 4));
    ctx.stroke();
  }
  ctx.restore();

  // 主机械齿轮
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(hub.angle);
  traceGearPath(ctx, hub.radius, hub.radius * 0.84, hub.teeth);
  ctx.fillStyle = rgba(primary, (palette.dark ? 0.15 : 0.11) + energy * 0.11);
  ctx.strokeStyle = rgba(primary, (palette.dark ? 0.48 : 0.42) + energy * 0.35);
  ctx.lineWidth = 1.4;
  ctx.fill();
  ctx.stroke();

  // 内轮毂圆环与辐条
  ctx.beginPath();
  ctx.arc(0, 0, hub.radius * 0.64, 0, Math.PI * 2);
  ctx.strokeStyle = rgba(palette.steamCyan, (palette.dark ? 0.3 : 0.26) + energy * 0.25);
  ctx.lineWidth = 1.1;
  ctx.stroke();
  ctx.restore();

  // 中心真实 Steam 徽标（保持直立不随齿轮翻转，视觉辨识度清晰）
  if (hub.hasEmblem) {
    const steamPath = getSteamPath();
    if (steamPath !== null) {
      const emblemSize = hub.radius * 0.88;
      const scale = emblemSize / 24;
      ctx.save();
      ctx.translate(cx - emblemSize * 0.5, cy - emblemSize * 0.5);
      ctx.scale(scale, scale);
      ctx.fillStyle = rgba(
        shade(primary, palette.dark ? 1.25 : 0.88, palette.dark),
        (palette.dark ? 0.68 : 0.58) + energy * 0.28,
      );
      ctx.fill(steamPath);
      ctx.restore();
    }
  } else {
    // 副齿轮中心：蒸汽活塞核心环
    ctx.beginPath();
    ctx.arc(cx, cy, hub.radius * 0.28, 0, Math.PI * 2);
    ctx.fillStyle = rgba(palette.steamCyan, (palette.dark ? 0.35 : 0.28) + energy * 0.3);
    ctx.fill();
  }

  ctx.restore();
}

/** 4. Minecraft 3D 等距体素方块渲染（支持草方块、绿宝石/钻石矿、红石核心、苦力怕与经典选框高亮） */
function drawVoxelBlock(
  ctx: CanvasRenderingContext2D,
  voxel: VoxelBlock,
  scene: FusionScene,
  palette: FusionPalette,
  seconds: number,
): void {
  const cx = voxel.baseX + scene.pointer.parallaxX * voxel.depth;
  const cy = voxel.baseY - voxel.lift + scene.pointer.parallaxY * voxel.depth;
  const s = voxel.size;
  const dx = s * 0.8660254;
  const dy = s * 0.5;
  const h = s * 0.96;
  const hi = voxel.highlight;

  // 等距立方体 7 个关键顶点
  const topN = { x: cx, y: cy - dy };
  const topE = { x: cx + dx, y: cy };
  const topS = { x: cx, y: cy + dy };
  const topW = { x: cx - dx, y: cy };
  const botE = { x: cx + dx, y: cy + h };
  const botS = { x: cx, y: cy + dy + h };
  const botW = { x: cx - dx, y: cy + h };

  // 根据方块类型从 Semi 色盘映射顶/左/右三面基色
  const earth = mixRgb(palette.slate, palette.amber, 0.22);
  let topColor: Rgb;
  let leftColor: Rgb;
  let rightColor: Rgb;
  let oreColor: Rgb | null = null;

  switch (voxel.kind) {
    case 'grass':
      topColor = shade(palette.mcGreen, palette.dark ? 1.08 : 1.04, palette.dark);
      leftColor = shade(earth, palette.dark ? 0.78 : 0.96, palette.dark);
      rightColor = shade(earth, palette.dark ? 0.56 : 0.78, palette.dark);
      break;
    case 'emerald':
      topColor = shade(palette.slate, palette.dark ? 0.95 : 1.12, palette.dark);
      leftColor = shade(palette.slate, palette.dark ? 0.72 : 0.92, palette.dark);
      rightColor = shade(palette.slate, palette.dark ? 0.54 : 0.76, palette.dark);
      oreColor = palette.mcGreen;
      break;
    case 'diamond':
      topColor = shade(palette.slate, palette.dark ? 0.95 : 1.12, palette.dark);
      leftColor = shade(palette.slate, palette.dark ? 0.72 : 0.92, palette.dark);
      rightColor = shade(palette.slate, palette.dark ? 0.54 : 0.76, palette.dark);
      oreColor = palette.steamCyan;
      break;
    case 'redstone':
      topColor = shade(mixRgb(palette.slate, palette.amber, 0.25), palette.dark ? 0.95 : 1.05, palette.dark);
      leftColor = shade(palette.slate, palette.dark ? 0.68 : 0.88, palette.dark);
      rightColor = shade(palette.slate, palette.dark ? 0.5 : 0.74, palette.dark);
      oreColor = palette.amber;
      break;
    case 'creeper':
      topColor = shade(palette.mcGreen, palette.dark ? 1.18 : 1.1, palette.dark);
      leftColor = shade(palette.mcGreen, palette.dark ? 0.88 : 0.92, palette.dark);
      rightColor = shade(palette.mcGreen, palette.dark ? 0.65 : 0.76, palette.dark);
      break;
    default:
      topColor = shade(palette.slate, palette.dark ? 0.96 : 1.14, palette.dark);
      leftColor = shade(palette.slate, palette.dark ? 0.72 : 0.92, palette.dark);
      rightColor = shade(palette.slate, palette.dark ? 0.54 : 0.76, palette.dark);
      break;
  }

  const faceAlpha = (palette.dark ? 0.58 : 0.44) + hi * 0.26;
  const edgeAlpha = (palette.dark ? 0.42 : 0.34) + hi * 0.42;

  ctx.save();

  // 悬停或红石核心发出柔和底光
  if (hi > 0.08 || voxel.kind === 'redstone' || voxel.kind === 'creeper') {
    const glowColor =
      voxel.kind === 'diamond'
        ? palette.steamCyan
        : voxel.kind === 'redstone'
          ? palette.amber
          : palette.mcGreen;
    const pulse = voxel.kind === 'redstone' ? 0.5 + 0.5 * Math.sin(seconds * 3.1 + voxel.phase) : 0.4;
    const glowAlpha = (palette.dark ? 0.16 : 0.11) * (pulse * 0.55 + hi * 1.15);
    const glow = ctx.createRadialGradient(cx, cy + h * 0.4, 2, cx, cy + h * 0.4, s * 2.1);
    glow.addColorStop(0, rgba(glowColor, glowAlpha));
    glow.addColorStop(1, rgba(glowColor, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy + h * 0.4, s * 2.1, 0, Math.PI * 2);
    ctx.fill();
  }

  // 顶面
  ctx.beginPath();
  ctx.moveTo(topN.x, topN.y);
  ctx.lineTo(topE.x, topE.y);
  ctx.lineTo(topS.x, topS.y);
  ctx.lineTo(topW.x, topW.y);
  ctx.closePath();
  ctx.fillStyle = rgba(topColor, faceAlpha + 0.08);
  ctx.fill();

  // 左侧面
  ctx.beginPath();
  ctx.moveTo(topW.x, topW.y);
  ctx.lineTo(topS.x, topS.y);
  ctx.lineTo(botS.x, botS.y);
  ctx.lineTo(botW.x, botW.y);
  ctx.closePath();
  ctx.fillStyle = rgba(leftColor, faceAlpha);
  ctx.fill();

  // 右侧面
  ctx.beginPath();
  ctx.moveTo(topS.x, topS.y);
  ctx.lineTo(topE.x, topE.y);
  ctx.lineTo(botE.x, botE.y);
  ctx.lineTo(botS.x, botS.y);
  ctx.closePath();
  ctx.fillStyle = rgba(rightColor, faceAlpha);
  ctx.fill();

  // 草方块的经典顶部草皮垂边
  if (voxel.kind === 'grass') {
    const turfH = h * 0.26;
    ctx.fillStyle = rgba(shade(palette.mcGreen, 0.9, palette.dark), faceAlpha + 0.12);
    ctx.beginPath();
    ctx.moveTo(topW.x, topW.y);
    ctx.lineTo(topS.x, topS.y);
    ctx.lineTo(topS.x, topS.y + turfH);
    ctx.lineTo(topW.x + dx * 0.5, topW.y + dy * 0.5 + turfH * 1.35);
    ctx.lineTo(topW.x, topW.y + turfH);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = rgba(shade(palette.mcGreen, 0.72, palette.dark), faceAlpha + 0.12);
    ctx.beginPath();
    ctx.moveTo(topS.x, topS.y);
    ctx.lineTo(topE.x, topE.y);
    ctx.lineTo(topE.x, topE.y + turfH);
    ctx.lineTo(topS.x + dx * 0.5, topS.y - dy * 0.5 + turfH * 1.3);
    ctx.lineTo(topS.x, topS.y + turfH);
    ctx.closePath();
    ctx.fill();
  }

  // 矿石方块的像素矿脉点缀（等距贴合侧面）
  if (oreColor !== null) {
    const shimmer = 0.65 + 0.35 * Math.sin(seconds * 2.4 + voxel.phase);
    ctx.fillStyle = rgba(shade(oreColor, 1.25, palette.dark), Math.min(0.95, (0.62 + hi * 0.3) * shimmer));
    const specs: Array<[number, number, number]> = [
      [-0.45, 0.34, 0.17],
      [-0.18, 0.6, 0.14],
      [0.32, 0.42, 0.17],
      [0.54, 0.64, 0.13],
    ];
    for (const [ux, uy, sz] of specs) {
      const px = cx + ux * dx;
      const py = cy + uy * h;
      const side = s * sz;
      ctx.fillRect(px - side * 0.5, py - side * 0.5, side, side);
    }
  }

  // 苦力怕方块：在左侧面按等距投影绘制经典像素五官
  if (voxel.kind === 'creeper') {
    const faceDark = shade(palette.ink, palette.dark ? 0.15 : 0.75, palette.dark);
    ctx.fillStyle = rgba(faceDark, palette.dark ? 0.76 : 0.66);

    const drawLeftFacePixel = (u0: number, v0: number, uw: number, vh: number) => {
      const p = (u: number, v: number) => ({
        x: topW.x + (topS.x - topW.x) * u,
        y: topW.y + (topS.y - topW.y) * u + h * v,
      });
      const a = p(u0, v0);
      const b = p(u0 + uw, v0);
      const c = p(u0 + uw, v0 + vh);
      const d = p(u0, v0 + vh);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.lineTo(c.x, c.y);
      ctx.lineTo(d.x, d.y);
      ctx.closePath();
      ctx.fill();
    };

    // 8x8 经典苦力怕面部网格
    drawLeftFacePixel(1 / 8, 2 / 8, 2 / 8, 2 / 8); // 左眼
    drawLeftFacePixel(5 / 8, 2 / 8, 2 / 8, 2 / 8); // 右眼
    drawLeftFacePixel(3 / 8, 4 / 8, 2 / 8, 2.5 / 8); // 鼻梁与中嘴
    drawLeftFacePixel(2 / 8, 5 / 8, 1 / 8, 2.2 / 8); // 左嘴角
    drawLeftFacePixel(5 / 8, 5 / 8, 1 / 8, 2.2 / 8); // 右嘴角
  }

  // 立方体棱线（悬停时亮起类似 Minecraft 瞄准方块的线框！）
  const strokeColor =
    hi > 0.25
      ? mixRgb(
          voxel.kind === 'diamond'
            ? palette.steamCyan
            : voxel.kind === 'redstone'
              ? palette.amber
              : palette.mcGreen,
          palette.ink,
          0.2,
        )
      : palette.line;

  ctx.strokeStyle = rgba(strokeColor, edgeAlpha);
  ctx.lineWidth = hi > 0.2 ? 1.55 : 1;
  ctx.beginPath();
  ctx.moveTo(topN.x, topN.y);
  ctx.lineTo(topE.x, topE.y);
  ctx.lineTo(botE.x, botE.y);
  ctx.lineTo(botS.x, botS.y);
  ctx.lineTo(botW.x, botW.y);
  ctx.lineTo(topW.x, topW.y);
  ctx.closePath();
  ctx.moveTo(topW.x, topW.y);
  ctx.lineTo(topS.x, topS.y);
  ctx.lineTo(topE.x, topE.y);
  ctx.moveTo(topS.x, topS.y);
  ctx.lineTo(botS.x, botS.y);
  ctx.stroke();

  ctx.restore();
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/** 5. 游戏服务器机架中继模块（三层刀片机箱 + 呼吸状态灯） */
function drawServerRelay(
  ctx: CanvasRenderingContext2D,
  relay: ServerRelay,
  scene: FusionScene,
  palette: FusionPalette,
  seconds: number,
): void {
  const cx = relay.baseX + scene.pointer.parallaxX * relay.depth;
  const cy = relay.baseY + scene.pointer.parallaxY * relay.depth;
  const w = relay.width;
  const h = relay.height;
  const x = cx - w * 0.5;
  const y = cy - h * 0.5;
  const energy = Math.min(1, relay.hover + relay.pulse);
  const accent = themeColor(palette, relay.accent);

  ctx.save();

  // 机架外框
  ctx.fillStyle = rgba(palette.surface, (palette.dark ? 0.65 : 0.78) + energy * 0.12);
  ctx.strokeStyle = rgba(accent, (palette.dark ? 0.44 : 0.36) + energy * 0.45);
  ctx.lineWidth = 1.2 + energy * 0.6;

  traceRoundedRect(ctx, x, y, w, h, 6);
  ctx.fill();
  ctx.stroke();

  // 3 格刀片槽位 + 实时闪烁指示灯
  const blades = 3;
  const padX = 6;
  const padY = 5;
  const slotGap = 3;
  const slotH = (h - padY * 2 - slotGap * (blades - 1)) / blades;

  for (let i = 0; i < blades; i += 1) {
    const sy = y + padY + i * (slotH + slotGap);
    ctx.fillStyle = rgba(palette.slate, palette.dark ? 0.22 : 0.16);
    ctx.fillRect(x + padX, sy, w - padX * 2, slotH);

    const blink = 0.45 + 0.55 * Math.sin(seconds * (2.6 + i * 0.9) + relay.phase + i * 1.4);
    const ledColor = i === 0 ? palette.mcGreen : i === 1 ? palette.steamCyan : palette.steamPrimary;
    ctx.fillStyle = rgba(ledColor, Math.min(1, (0.45 + blink * 0.45) + energy * 0.25));
    ctx.fillRect(x + w - padX - 4.5, sy + slotH * 0.25, 3, Math.max(2, slotH * 0.5));
  }

  ctx.restore();
}

/** 6. 鼠标动态网络连线（指针靠近游戏节点时建立柔和遥测连线） */
function drawPointerTethers(
  ctx: CanvasRenderingContext2D,
  scene: FusionScene,
  palette: FusionPalette,
): void {
  const { pointer } = scene;
  if (!pointer.active) {
    return;
  }

  const maxDist = 230;
  ctx.save();
  ctx.lineWidth = 1;

  // 连向附近 Steam 枢纽
  for (const hub of scene.steamHubs) {
    const hx = hub.baseX + pointer.parallaxX * hub.depth;
    const hy = hub.baseY + pointer.parallaxY * hub.depth;
    const dist = Math.hypot(pointer.smoothX - hx, pointer.smoothY - hy);
    if (dist < maxDist + hub.radius * 0.5) {
      const t = Math.max(0, 1 - dist / (maxDist + hub.radius * 0.5));
      ctx.strokeStyle = rgba(palette.steamCyan, t * (palette.dark ? 0.36 : 0.28));
      ctx.beginPath();
      ctx.moveTo(pointer.smoothX, pointer.smoothY);
      ctx.lineTo(hx, hy);
      ctx.stroke();
    }
  }

  // 连向附近服务器中继
  for (const relay of scene.relays) {
    const rx = relay.baseX + pointer.parallaxX * relay.depth;
    const ry = relay.baseY + pointer.parallaxY * relay.depth;
    const dist = Math.hypot(pointer.smoothX - rx, pointer.smoothY - ry);
    if (dist < maxDist) {
      const t = 1 - dist / maxDist;
      const c = themeColor(palette, relay.accent);
      ctx.strokeStyle = rgba(c, t * (palette.dark ? 0.38 : 0.3));
      ctx.beginPath();
      ctx.moveTo(pointer.smoothX, pointer.smoothY);
      ctx.lineTo(rx, ry);
      ctx.stroke();
    }
  }

  // 连向最近的 2 个高光 Minecraft 方块
  let tetheredVoxels = 0;
  for (const voxel of scene.voxels) {
    if (voxel.highlight < 0.35 || tetheredVoxels >= 2) {
      continue;
    }
    const vx = voxel.baseX + pointer.parallaxX * voxel.depth;
    const vy = voxel.baseY - voxel.lift + pointer.parallaxY * voxel.depth;
    ctx.strokeStyle = rgba(palette.mcGreen, voxel.highlight * (palette.dark ? 0.34 : 0.26));
    ctx.beginPath();
    ctx.moveTo(pointer.smoothX, pointer.smoothY);
    ctx.lineTo(vx, vy);
    ctx.stroke();
    tetheredVoxels += 1;
  }

  ctx.restore();
}

/** 7. 点击扩散波纹（Steam 圆形声呐环 + Minecraft 等距菱形波） */
function drawShockWaves(
  ctx: CanvasRenderingContext2D,
  scene: FusionScene,
  palette: FusionPalette,
  now: number,
): void {
  if (scene.waves.length === 0) {
    return;
  }

  ctx.save();
  for (const wave of scene.waves) {
    // 帧时间可能早于同一帧内创建的波纹时间，负半径会让 arc 抛错并中断整个动画循环。
    const radius = Math.max(0, (now - wave.bornAt) * wave.speed);
    const progress = Math.min(1, radius / wave.maxRadius);
    if (progress >= 1) {
      continue;
    }
    const alpha = (1 - progress) * (1 - progress) * (palette.dark ? 0.52 : 0.42);
    const color = themeColor(palette, wave.theme);

    // 外圈：Steam 风格圆形雷达脉冲
    ctx.strokeStyle = rgba(color, alpha);
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(wave.x, wave.y, radius, 0, Math.PI * 2);
    ctx.stroke();

    // 内圈：Minecraft 等距菱形体素波纹
    const rx = radius * 0.82;
    const ry = radius * 0.47;
    ctx.strokeStyle = rgba(
      wave.theme === 'steam' ? palette.steamCyan : palette.mcGreen,
      alpha * 0.85,
    );
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(wave.x, wave.y - ry);
    ctx.lineTo(wave.x + rx, wave.y);
    ctx.lineTo(wave.x, wave.y + ry);
    ctx.lineTo(wave.x - rx, wave.y);
    ctx.closePath();
    ctx.stroke();
  }
  ctx.restore();
}

/** 8. 漂浮氛围像素微粒 & 交互碎屑粒子 */
function drawParticlesAndMotes(
  ctx: CanvasRenderingContext2D,
  scene: FusionScene,
  palette: FusionPalette,
  seconds: number,
): void {
  ctx.save();

  // 背景氛围像素微粒
  for (const mote of scene.motes) {
    const mx =
      mote.x +
      Math.sin(seconds * 0.75 + mote.driftPhase) * mote.driftAmp +
      scene.pointer.parallaxX * mote.depth;
    const my = mote.y + scene.pointer.parallaxY * mote.depth;
    const color =
      mote.kind === 'mc'
        ? palette.mcGreen
        : mote.kind === 'diamond'
          ? palette.steamCyan
          : palette.steamPrimary;

    ctx.fillStyle = rgba(color, mote.alpha * (palette.dark ? 1 : 0.85));
    ctx.fillRect(mx - mote.size * 0.5, my - mote.size * 0.5, mote.size, mote.size);
  }

  // 交互像素碎屑（带旋转的方形 MC 碎屑）
  for (const p of scene.particles) {
    const t = 1 - p.life / p.maxLife;
    const color =
      p.kind === 'mc'
        ? palette.mcGreen
        : p.kind === 'amber'
          ? palette.amber
          : p.kind === 'diamond'
            ? palette.steamCyan
            : palette.steamPrimary;

    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rotation);
    ctx.fillStyle = rgba(shade(color, 1.2, palette.dark), t * (palette.dark ? 0.92 : 0.82));
    const side = p.size * (0.45 + 0.55 * t);
    ctx.fillRect(-side * 0.5, -side * 0.5, side, side);
    ctx.restore();
  }

  ctx.restore();
}

/** 渲染整帧融合场景 */
export function renderFusionScene(
  ctx: CanvasRenderingContext2D,
  scene: FusionScene,
  palette: FusionPalette,
  now: number,
): void {
  const seconds = now * 0.001;
  ctx.clearRect(0, 0, scene.width, scene.height);

  drawIsometricGrid(ctx, scene, palette);
  drawConduitsAndPackets(ctx, scene, palette);

  for (const hub of scene.steamHubs) {
    drawSteamHub(ctx, hub, scene, palette, seconds);
  }

  for (const relay of scene.relays) {
    drawServerRelay(ctx, relay, scene, palette, seconds);
  }

  for (const voxel of scene.voxels) {
    drawVoxelBlock(ctx, voxel, scene, palette, seconds);
  }

  drawPointerTethers(ctx, scene, palette);
  drawShockWaves(ctx, scene, palette, now);
  drawParticlesAndMotes(ctx, scene, palette, seconds);
}
