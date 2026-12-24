import type { CSSProperties } from 'react';
import { Icon } from '@douyinfe/semi-ui';
import type { MinecraftCore } from '../../api/gameDeployments';

interface CoreIconProps {
  /** 像素尺寸，默认 28 */
  size?: number;
  className?: string;
  style?: CSSProperties;
}

/**
 * 原版（Vanilla）图标：经典我的世界等距草方块体素立方体（草顶 + 锯齿草边 + 泥土像素纹理）。
 */
function VanillaGrassBlockSvg({ size = 28 }: { size?: number | string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      {/* 顶部亮翠草坪面 */}
      <polygon points="16,3 28,9.5 16,16 4,9.5" fill="#63B838" />
      <polygon points="16,5.2 21.5,8.2 16,11.2 10.5,8.2" fill="#7AD14B" opacity="0.7" />
      <polygon points="19.5,9.8 24,12.2 19.5,14.5 15,12.2" fill="#4E9E29" opacity="0.55" />

      {/* 左侧泥土面 */}
      <polygon points="4,9.5 16,16 16,29 4,22.5" fill="#8C6240" />
      {/* 左侧泥土像素斑点 */}
      <polygon points="6.5,17.5 9.5,19.1 9.5,22 6.5,20.4" fill="#6E4A2E" />
      <polygon points="11,21.5 14,23.1 14,25.8 11,24.2" fill="#A57751" />
      <polygon points="7,22.2 10,23.8 10,25.6 7,24" fill="#5D3E25" />
      {/* 左侧锯齿垂落草边 */}
      <polygon
        points="4,9.5 16,16 16,19.8 13,18.2 13,20.3 10,18.7 10,16.5 7,14.9 7,17 4,15.4"
        fill="#4D9E2A"
      />

      {/* 右侧阴影泥土面 */}
      <polygon points="28,9.5 16,16 16,29 28,22.5" fill="#6E4B30" />
      {/* 右侧泥土像素斑点 */}
      <polygon points="18.5,19.5 21.5,17.9 21.5,20.8 18.5,22.4" fill="#553722" />
      <polygon points="23,18.5 26,16.9 26,19.6 23,21.2" fill="#845B3B" />
      <polygon points="20.5,23.4 23.5,21.8 23.5,24.2 20.5,25.8" fill="#4B301D" />
      {/* 右侧锯齿垂落草边 */}
      <polygon
        points="28,9.5 16,16 16,19.8 19,18.2 19,16.2 22,14.6 22,17.6 25,16 25,13.8 28,12.2"
        fill="#397D21"
      />

      {/* 清晰体素棱线 */}
      <polygon
        points="16,3 28,9.5 28,22.5 16,29 4,22.5 4,9.5"
        stroke="#1C2419"
        strokeWidth="1.25"
        strokeLinejoin="miter"
      />
      <path d="M4 9.5L16 16L28 9.5M16 16V29" stroke="#1C2419" strokeWidth="1" opacity="0.45" />
    </svg>
  );
}

/**
 * 基岩版（Bedrock）类型图标：经典我的世界深灰斑驳基岩体素方块。
 */
function BedrockBlockSvg({ size = 28 }: { size?: number | string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      {/* 顶面基岩纹理 */}
      <polygon points="16,3 28,9.5 16,16 4,9.5" fill="#7D8085" />
      <polygon points="12,7.3 16,5.2 20,7.3 16,9.5" fill="#4B4E53" />
      <polygon points="17.5,10.2 22.5,7.5 25.5,9.1 20.5,11.8" fill="#A0A4AA" />
      <polygon points="8.5,9.5 13,7.1 16,8.7 11.5,11.1" fill="#32353A" />

      {/* 左侧深灰基岩面 */}
      <polygon points="4,9.5 16,16 16,29 4,22.5" fill="#585B60" />
      <polygon points="5.5,12 9.5,14.2 9.5,17.4 5.5,15.2" fill="#2A2D31" />
      <polygon points="10.5,16 14.5,18.2 14.5,21.5 10.5,19.3" fill="#83878E" />
      <polygon points="6.5,19.2 11,21.6 11,24.8 6.5,22.4" fill="#3A3D42" />
      <polygon points="12,23.2 15,24.8 15,27.5 12,25.9" fill="#24272B" />

      {/* 右侧暗面基岩 */}
      <polygon points="28,9.5 16,16 16,29 28,22.5" fill="#414449" />
      <polygon points="17.5,16.8 21.5,14.6 21.5,17.8 17.5,20" fill="#24262A" />
      <polygon points="22.5,14.4 26.5,12.2 26.5,15.6 22.5,17.8" fill="#6A6E75" />
      <polygon points="19,21.6 24,18.9 24,22.2 19,24.9" fill="#5B5F66" />
      <polygon points="23.5,20.8 27,18.9 27,21.8 23.5,23.7" fill="#232529" />

      {/* 锐利体素描边 */}
      <polygon
        points="16,3 28,9.5 28,22.5 16,29 4,22.5 4,9.5"
        stroke="#18191C"
        strokeWidth="1.25"
        strokeLinejoin="miter"
      />
      <path d="M4 9.5L16 16L28 9.5M16 16V29" stroke="#18191C" strokeWidth="1" opacity="0.55" />
    </svg>
  );
}

/**
 * Paper 核心图标：PaperMC 标志性折纸飞机几何徽标。
 */
function PaperCoreSvg({ size = 28 }: { size?: number | string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      {/* 上翼（亮白折面） */}
      <polygon points="3.5,15.8 28.5,5 12.6,19.4" fill="#F4FAFF" />
      {/* 下外翼（天蓝折面） */}
      <polygon points="28.5,5 21.2,26.8 15.2,21.3" fill="#38A3F1" />
      {/* 机身中心折痕（深蓝阴影） */}
      <polygon points="28.5,5 15.2,21.3 12.6,19.4" fill="#1C77D4" />
      {/* 折纸尾翼内折三角 */}
      <polygon points="12.6,19.4 13.6,27.2 17.5,23.3 15.2,21.3" fill="#15539E" />
      {/* 清晰几何描边 */}
      <path
        d="M3.5 15.8L28.5 5L21.2 26.8L15.2 21.3L13.6 27.2L12.6 19.4L3.5 15.8Z"
        stroke="#0F3C75"
        strokeWidth="1.2"
        strokeLinejoin="miter"
      />
      <path d="M28.5 5L12.6 19.4M28.5 5L15.2 21.3" stroke="#0F3C75" strokeWidth="0.95" opacity="0.55" />
    </svg>
  );
}

/**
 * Fabric 核心图标：FabricMC 标志性羊皮纸卷轴徽标。
 */
function FabricCoreSvg({ size = 28 }: { size?: number | string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      {/* 顶部后卷影 */}
      <path
        d="M14.5 5.5H24.5C26.4 5.5 27.5 6.9 27.5 8.8V11.2H22.5V8.5H14.5V5.5Z"
        fill="#A6936F"
      />
      {/* 主羊皮纸展开斜身 */}
      <polygon points="14.5,5.5 23.5,5.5 18.5,22.5 8.5,22.5" fill="#E9DFC6" />
      {/* 纸面织纹与折光 */}
      <polygon points="13.2,9.8 22.2,9.8 21.3,12.8 12.3,12.8" fill="#F4ECD8" opacity="0.85" />
      <polygon points="10.4,17.2 19.8,17.2 18.8,20.5 9.4,20.5" fill="#D5C5A1" opacity="0.85" />
      {/* 底部卷筒 */}
      <path
        d="M6.5 22.5H18.5V24.6C18.5 26 17.4 27 16 27H7.2C5.6 27 4.5 25.9 4.5 24.4C4.5 23.3 5.4 22.5 6.5 22.5Z"
        fill="#C9B790"
      />
      {/* 卷筒暗腔 */}
      <rect x="6.6" y="24" width="9.2" height="1.5" fill="#7A6849" />
      {/* 右上卷轴端盖 */}
      <rect x="22.8" y="6.8" width="3.5" height="3.2" fill="#8B7755" />
      {/* 清晰复古深棕描边 */}
      <path
        d="M14.5 5.5H24.5C26.3 5.5 27.5 6.8 27.5 8.7V11.2H21.9L18.5 22.5V24.6C18.5 26 17.4 27 16 27H7.2C5.6 27 4.5 25.9 4.5 24.4C4.5 23.2 5.4 22.5 6.6 22.5H8.5L13.5 5.5H14.5Z"
        stroke="#3E3426"
        strokeWidth="1.25"
        strokeLinejoin="miter"
      />
      <line x1="8.5" y1="22.5" x2="18.5" y2="22.5" stroke="#3E3426" strokeWidth="1.15" />
      <line x1="21.9" y1="11.2" x2="23.5" y2="5.5" stroke="#3E3426" strokeWidth="1.05" />
    </svg>
  );
}

/**
 * Forge 核心图标：MinecraftForge 标志性铁匠铁砧徽标（配锻造火星点缀）。
 */
function ForgeCoreSvg({ size = 28 }: { size?: number | string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      {/* 锻造火星（体素小方块） */}
      <rect x="19" y="4" width="2.4" height="2.4" fill="#F59E0B" />
      <rect x="23.5" y="6.2" width="2" height="2" fill="#FBBF24" />
      <rect x="15.2" y="5.8" width="1.8" height="1.8" fill="#FB923C" />

      {/* 铁砧顶面高光棱 */}
      <polygon points="3.5,11 28.5,11 27.5,13.5 5.8,13.5" fill="#94A3B8" />
      {/* 铁砧主体（左尖角 + 右方尾） */}
      <path
        d="M3.5 11H28.5V15.4H24.6C22.4 15.4 21.4 17.1 21.4 19.6V21.5H11.6V19.2C11.6 16.5 9.8 15.4 7.5 15.4L3.5 13.4V11Z"
        fill="#475569"
      />
      {/* 铁砧腰部阴影 */}
      <rect x="11.6" y="16.5" width="9.8" height="5" fill="#334155" />
      {/* 铁砧阶梯底座 */}
      <polygon points="8.5,21.5 24.5,21.5 26,24.5 7,24.5" fill="#64748B" />
      <rect x="6" y="24.5" width="21" height="3.2" fill="#334155" />

      {/* 清晰金属暗边 */}
      <path
        d="M3.5 11H28.5V15.4H24.6C22.4 15.4 21.4 17.1 21.4 19.6V21.5H24.5L26 24.5H27V27.7H6V24.5H7L8.5 21.5H11.6V19.2C11.6 16.5 9.8 15.4 7.5 15.4L3.5 13.4V11Z"
        stroke="#1E293B"
        strokeWidth="1.25"
        strokeLinejoin="miter"
      />
      <line x1="7" y1="24.5" x2="26" y2="24.5" stroke="#1E293B" strokeWidth="1" opacity="0.65" />
    </svg>
  );
}

export function MinecraftJavaTypeIcon({ size = 34, className, style }: CoreIconProps) {
  return (
    <Icon
      aria-label="Minecraft Java"
      className={className}
      style={{ display: 'inline-flex', fontSize: size, lineHeight: 1, ...style }}
      svg={<VanillaGrassBlockSvg size={size} />}
    />
  );
}

export function MinecraftBedrockTypeIcon({ size = 34, className, style }: CoreIconProps) {
  return (
    <Icon
      aria-label="Minecraft Bedrock"
      className={className}
      style={{ display: 'inline-flex', fontSize: size, lineHeight: 1, ...style }}
      svg={<BedrockBlockSvg size={size} />}
    />
  );
}

export function MinecraftCoreIcon({
  core,
  size = 28,
  className,
  style,
}: CoreIconProps & { core: MinecraftCore }) {
  const svg =
    core === 'paper' ? (
      <PaperCoreSvg size={size} />
    ) : core === 'fabric' ? (
      <FabricCoreSvg size={size} />
    ) : core === 'forge' ? (
      <ForgeCoreSvg size={size} />
    ) : (
      <VanillaGrassBlockSvg size={size} />
    );

  const label =
    core === 'paper'
      ? 'Paper 核心图标'
      : core === 'fabric'
        ? 'Fabric 核心图标'
        : core === 'forge'
          ? 'Forge 核心图标'
          : '原版 Vanilla 核心图标';

  return (
    <Icon
      aria-label={label}
      className={className}
      style={{ display: 'inline-flex', fontSize: size, lineHeight: 1, ...style }}
      svg={svg}
    />
  );
}
