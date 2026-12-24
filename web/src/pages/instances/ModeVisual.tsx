import type { ComponentProps } from 'react';
import { Icon, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconDesktop, IconServer, IconTerminal } from '@douyinfe/semi-icons';
import { instanceModeMeta } from './model';
import styles from './instances.module.css';

type IconSize = ComponentProps<typeof Icon>['size'];

/** Docker 鲸鱼与集装箱矢量标识：使用 currentColor 自动跟随 Semi 语义色与明暗主题 */
function DockerLogoSvg() {
  return (
    <svg
      width="1em"
      height="1em"
      viewBox="0 0 24 24"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path d="M13.98 11.08h2.12v-1.92h-2.12v1.92zm-2.55 0h2.12v-1.92h-2.12v1.92zm-2.54 0h2.12v-1.92H8.89v1.92zm-2.55 0h2.12v-1.92H6.34v1.92zm2.55-2.34h2.12V6.82H8.89v1.92zm2.54 0h2.12V6.82h-2.12v1.92zm2.55 0h2.12V6.82h-2.12v1.92zm-2.55-2.35h2.12V4.47h-2.12v1.92zm10.42 4.95c-.47-.32-1.56-.44-2.4-.28-.1-.77-.52-1.45-1.26-2.02l-.26-.17-.18.26c-.36.54-.54 1.44-.49 2.13.02.25.1.7.36 1.09-.24.13-.73.32-1.36.31H2.07l-.06.33c-.12.71-.12 2.94 1.32 4.65 1.1 1.31 2.75 1.98 4.9 1.98 4.66 0 8.1-2.14 9.71-6.05.63.01 1.99 0 2.68-1.33.04-.07.2-.4.25-.52l.09-.19-.21-.19z" />
    </svg>
  );
}

export function DockerLogoIcon({
  size = 'small',
  className,
}: {
  size?: IconSize;
  className?: string;
}) {
  return <Icon svg={<DockerLogoSvg />} size={size} className={className} aria-hidden="true" />;
}

export function ModeIcon({
  mode,
  size = 'small',
}: {
  mode: string | undefined;
  size?: IconSize;
}) {
  switch ((mode ?? '').trim()) {
    case 'docker':
      return <DockerLogoIcon size={size} className={styles.dockerLogoIcon} />;
    case 'pty':
      return <IconTerminal size={size} aria-hidden="true" />;
    case 'native':
      return <IconDesktop size={size} aria-hidden="true" />;
    default:
      return <IconServer size={size} aria-hidden="true" />;
  }
}

function modeTagColor(mode: string | undefined): ComponentProps<typeof Tag>['color'] {
  switch ((mode ?? '').trim()) {
    case 'docker':
      return 'cyan';
    case 'pty':
      return 'blue';
    case 'native':
      return 'indigo';
    default:
      return 'grey';
  }
}

/**
 * 实例列表「运行方式」单元格：
 * - Docker 展示官方风格 Docker 鲸鱼 Logo；
 * - 若当前活动代次与已保存方式不同，通过轻量悬停提示说明，保持列表单行整洁。
 */
export function InstanceModeCell({
  mode,
  runMode,
}: {
  mode: string | undefined;
  runMode?: string;
}) {
  const meta = instanceModeMeta(mode);
  const runDiffers =
    runMode !== undefined && runMode.trim() !== '' && runMode.trim() !== (mode ?? '').trim();

  const tag = (
    <span className={styles.modeCellWrap}>
      <Tag
        size="small"
        type="light"
        color={modeTagColor(mode)}
        prefixIcon={<ModeIcon mode={mode} size="small" />}
        className={styles.modeTag}
      >
        {meta.label}
      </Tag>
      {runDiffers ? <span className={styles.modeDiffDot} aria-hidden="true" /> : null}
    </span>
  );

  if (!runDiffers) {
    return tag;
  }

  return (
    <Tooltip
      content={`当前运行方式为「${instanceModeMeta(runMode).label}」，已保存的「${meta.label}」将在下次启动生效`}
      trigger="hover"
    >
      {tag}
    </Tooltip>
  );
}
