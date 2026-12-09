import { useState, type ReactNode } from 'react';
import { Popover } from '@douyinfe/semi-ui';
import { IconHelpCircleStroked } from '@douyinfe/semi-icons';
import styles from './detail.module.css';

interface InfoHintProps {
  /** 说明内容，支持简短段落或列表 */
  content: ReactNode;
  /** 可访问名称 */
  label: string;
  /** 深色终端工具栏等暗底环境使用 */
  inverted?: boolean;
}

/**
 * 问号说明触发器：桌面悬停即显、点击固定/关闭，触屏点击即可查看，减少页面常驻文字。
 */
export function InfoHint({ content, label, inverted = false }: InfoHintProps) {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const visible = pinned || hovered;

  return (
    <Popover
      visible={visible}
      trigger="custom"
      showArrow
      position="top"
      onClickOutSide={() => {
        setPinned(false);
        setHovered(false);
      }}
      content={
        <div
          className={styles.infoPopover}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
        >
          {content}
        </div>
      }
    >
      <button
        type="button"
        className={inverted ? `${styles.infoBtn} ${styles.infoBtnInverted}` : styles.infoBtn}
        aria-label={label}
        aria-expanded={visible}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setHovered(true)}
        onBlur={() => setHovered(false)}
        onClick={(event) => {
          event.stopPropagation();
          setPinned((prev) => !prev);
        }}
      >
        <IconHelpCircleStroked size="small" aria-hidden="true" />
      </button>
    </Popover>
  );
}
