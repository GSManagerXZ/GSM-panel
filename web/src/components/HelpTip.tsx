import { useState, type ReactNode } from 'react';
import { Popover } from '@douyinfe/semi-ui';
import { IconHelpCircleStroked } from '@douyinfe/semi-icons';
import styles from './HelpTip.module.css';

type Placement = 'top' | 'topLeft' | 'topRight' | 'bottom' | 'bottomLeft' | 'bottomRight' | 'left' | 'right';

export interface HelpTipProps {
  /** 悬停或点击问号时显示的简短说明 */
  content: ReactNode;
  /** 问号按钮的可访问名称，默认「查看说明」 */
  label?: string;
  /** 弹出方向，默认上方 */
  placement?: Placement;
  /** 可选的说明标题 */
  title?: ReactNode;
  /** 深色终端工具栏等暗底环境使用 */
  inverted?: boolean;
}

/**
 * 问号说明：桌面悬停或键盘聚焦即显，触屏点击可固定/关闭。
 * 仅放一两句补充说明；更长内容请使用 NoteBlock（默认折叠、只显示标题）。
 */
export function HelpTip({
  content,
  label = '查看说明',
  placement = 'top',
  title,
  inverted = false,
}: HelpTipProps) {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const visible = pinned || hovered;

  return (
    <span className={styles.wrap}>
      <Popover
        visible={visible}
        trigger="custom"
        showArrow
        position={placement}
        onClickOutSide={() => {
          setPinned(false);
          setHovered(false);
        }}
        content={
          <div
            className={styles.popover}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
          >
            {title === undefined ? null : <div className={styles.popoverTitle}>{title}</div>}
            {content}
          </div>
        }
      >
        <button
          type="button"
          className={inverted ? `${styles.trigger} ${styles.inverted}` : styles.trigger}
          aria-label={label}
          aria-expanded={visible}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onFocus={() => setHovered(true)}
          onBlur={() => setHovered(false)}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setPinned((prev) => !prev);
          }}
        >
          <IconHelpCircleStroked size="small" aria-hidden="true" />
        </button>
      </Popover>
    </span>
  );
}
