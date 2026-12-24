import type { ComponentProps } from 'react';
import { Icon, Tooltip } from '@douyinfe/semi-ui';
import { IconBox } from '@douyinfe/semi-icons';
import { SteamMarkSvg } from '../deployments/SteamLogo';
import type { InstancePlatformView } from './listModel';
import styles from './instances.module.css';

type IconSize = ComponentProps<typeof Icon>['size'];

/**
 * 我的世界矢量标识（经典苦力怕像素面部几何造型）：
 * 使用 currentColor 与 evenodd 镂空，经 Semi Icon 容器包装，自动跟随 Semi 语义色与明暗主题。
 */
function MinecraftLogoSvg() {
  return (
    <svg
      width="1em"
      height="1em"
      viewBox="0 0 24 24"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M4 1H20A3 3 0 0 1 23 4V20A3 3 0 0 1 20 23H4A3 3 0 0 1 1 20V4A3 3 0 0 1 4 1ZM4.5 4.5H9.5V9.5H4.5ZM14.5 4.5H19.5V9.5H14.5ZM9.5 9.5H14.5V12H17V19.5H14.5V17H9.5V19.5H7V12H9.5Z"
      />
    </svg>
  );
}

export function MinecraftLogoIcon({
  size = 'inherit',
  className,
}: {
  size?: IconSize;
  className?: string;
}) {
  return <Icon svg={<MinecraftLogoSvg />} size={size} className={className} aria-hidden="true" />;
}

export function SteamPlatformIcon({
  size = 'inherit',
  className,
}: {
  size?: IconSize;
  className?: string;
}) {
  return (
    <Icon
      svg={<SteamMarkSvg size="1em" />}
      size={size}
      className={className}
      aria-hidden="true"
    />
  );
}

function platformBadgeClass(platform: InstancePlatformView['platform']): string {
  switch (platform) {
    case 'minecraft':
      return `${styles.platformBadge} ${styles.platformBadgeMinecraft}`;
    case 'steam':
      return `${styles.platformBadge} ${styles.platformBadgeSteam}`;
    default:
      return `${styles.platformBadge} ${styles.platformBadgeGeneric}`;
  }
}

function platformGlyph(platform: InstancePlatformView['platform']) {
  switch (platform) {
    case 'minecraft':
      return <MinecraftLogoIcon className={styles.platformGlyph} />;
    case 'steam':
      return <SteamPlatformIcon className={styles.platformGlyph} />;
    default:
      return <IconBox size="inherit" className={styles.platformGlyph} aria-hidden="true" />;
  }
}

/**
 * 实例列表名称前的平台图标徽章：
 * - 我的世界与 Steam 展示对应内置矢量图标，其余实例展示统一的中性通用图标保持列对齐；
 * - 外层使用原生 span 作为 Semi Tooltip 触发节点（兼容 React 19，悬停与键盘聚焦均可读提示）。
 */
export function InstancePlatformBadge({ view }: { view: InstancePlatformView }) {
  return (
    <Tooltip content={view.tooltip} trigger="hover" position="top">
      <span
        className={platformBadgeClass(view.platform)}
        role="img"
        tabIndex={0}
        aria-label={view.ariaLabel}
      >
        {platformGlyph(view.platform)}
      </span>
    </Tooltip>
  );
}
