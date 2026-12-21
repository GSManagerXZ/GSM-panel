import type { ReactNode } from 'react';
import { Collapse } from '@douyinfe/semi-ui';
import { IconAlertTriangle, IconInfoCircle } from '@douyinfe/semi-icons';
import styles from './NoteBlock.module.css';

export type NoteTone = 'info' | 'warning' | 'danger' | 'neutral';

export interface NoteBlockProps {
  /** 折叠时仅显示的标题 */
  title: ReactNode;
  /** 展开后的说明内容，使用短段落或列表 */
  children: ReactNode;
  tone?: NoteTone;
  /** 默认收起；仅在确有必要时改为展开 */
  defaultOpen?: boolean;
  className?: string;
}

/**
 * 文档式注释块：独立浅底背景，默认折叠只显示标题，点击标题展开详细说明。
 * 适合承载多句限制条件、后果说明与恢复步骤；简短提示优先使用 HelpTip。
 */
export function NoteBlock({
  title,
  children,
  tone = 'info',
  defaultOpen = false,
  className,
}: NoteBlockProps) {
  const toneClass = tone === 'neutral' ? undefined : styles.icon;
  const icon =
    tone === 'warning' || tone === 'danger' ? (
      <IconAlertTriangle size="small" className={toneClass} aria-hidden="true" />
    ) : tone === 'info' ? (
      <IconInfoCircle size="small" className={toneClass} aria-hidden="true" />
    ) : null;

  return (
    <div
      className={className === undefined ? styles.note : `${styles.note} ${className}`}
      data-tone={tone}
    >
      <Collapse
        accordion
        className={styles.collapse}
        defaultActiveKey={defaultOpen ? ['content'] : undefined}
      >
        <Collapse.Panel
          itemKey="content"
          header={
            <span className={styles.header}>
              {icon}
              <span>{title}</span>
            </span>
          }
        >
          <div className={styles.body}>{children}</div>
        </Collapse.Panel>
      </Collapse>
    </div>
  );
}
