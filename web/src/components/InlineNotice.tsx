import type { ReactNode } from 'react';
import { Banner } from '@douyinfe/semi-ui';
import type { NoticeTone } from '../lib/toastLevel';
import { NoteBlock } from './NoteBlock';
import styles from './InlineNotice.module.css';

export interface InlineNoticeProps {
  /** 提示等级：info / success / warning / danger（error 视同 danger） */
  type?: NoticeTone;
  title?: ReactNode;
  description?: ReactNode;
  /** 传入后显示关闭按钮，由调用方清理对应状态；不传则随页面状态常驻 */
  onClose?: () => void;
}

function bannerType(tone: NoticeTone): 'info' | 'success' | 'warning' | 'danger' {
  return tone === 'error' ? 'danger' : tone;
}

/**
 * 页面内联提示：用于说明、限制条件、加载失败与持续状态等常驻信息。
 * 随所在页面或对话框的状态显示或隐藏，不自动消失；一次性的操作结果反馈请用 Toast（ToastNotice / showToastNotice）。
 */
export function InlineNotice({ type = 'info', title, description, onClose }: InlineNoticeProps) {
  const hasTitle = title !== undefined && title !== null && title !== false && title !== '';
  const hasDescription =
    description !== undefined && description !== null && description !== false && description !== '';
  if (!hasTitle && !hasDescription) {
    return null;
  }
  // 较长的信息说明默认折叠为文档式注释，只显示标题；错误与警告保持展开。
  if (
    type === 'info' &&
    hasTitle &&
    hasDescription &&
    typeof description === 'string' &&
    description.length > 48
  ) {
    return <NoteBlock title={title}>{description}</NoteBlock>;
  }
  return (
    <Banner
      className={styles.notice}
      fullMode={false}
      bordered
      type={bannerType(type)}
      title={hasTitle ? <span className={styles.title}>{title}</span> : undefined}
      description={hasDescription ? <div className={styles.description}>{description}</div> : undefined}
      closeIcon={onClose === undefined ? null : undefined}
      onClose={onClose}
    />
  );
}
