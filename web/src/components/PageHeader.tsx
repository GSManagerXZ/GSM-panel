import type { ReactNode } from 'react';
import { Typography } from '@douyinfe/semi-ui';
import type { DocsGuideId } from '../lib/docsGuide';
import { DocsGuideButton } from './docsGuide/DocsGuideButton';
import { HelpTip } from './HelpTip';
import styles from '../pages/page.module.css';

interface PageHeaderProps {
  title: string;
  /** 标题旁的轻量标签或状态徽标 */
  badge?: ReactNode;
  /** 本页对应的使用指南文章；传入后在标题旁提供内嵌文档入口 */
  guideId?: DocsGuideId;
  /** 自定义使用指南按钮文案（默认「使用指南」） */
  guideLabel?: string;
  /** 一句话说明本页用途或权限，保持简短 */
  description?: ReactNode;
  /** 标题旁的问号说明，承载简短的补充信息 */
  help?: ReactNode;
  actions?: ReactNode;
}

/** 已登录页面统一的标题行：标题在左，主操作在右，窄屏自然换行 */
export function PageHeader({
  title,
  badge,
  guideId,
  guideLabel,
  description,
  help,
  actions,
}: PageHeaderProps) {
  return (
    <div className={styles.head}>
      <div className={styles.headText}>
        <div className={styles.titleRow}>
          <Typography.Title heading={3} component="h1" className={styles.title}>
            {title}
          </Typography.Title>
          {badge}
          {help === undefined ? null : <HelpTip content={help} label={`${title}说明`} />}
          {guideId === undefined ? null : (
            <DocsGuideButton articleId={guideId} variant="pill" label={guideLabel} />
          )}
        </div>
        {description === undefined ? null : <p className={styles.lede}>{description}</p>}
      </div>
      {actions === undefined ? null : <div className={styles.actions}>{actions}</div>}
    </div>
  );
}
