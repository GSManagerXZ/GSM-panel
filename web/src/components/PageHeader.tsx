import type { ReactNode } from 'react';
import { Typography } from '@douyinfe/semi-ui';
import styles from '../pages/page.module.css';

interface PageHeaderProps {
  title: string;
  /** 一句话说明本页数据来源、权限或不可逆影响；不写营销文案 */
  description?: ReactNode;
  actions?: ReactNode;
}

/** 已登录页面统一的标题行：标题在左，主操作在右，窄屏换行 */
export function PageHeader({ title, description, actions }: PageHeaderProps) {
  return (
    <div className={styles.head}>
      <div className={styles.headText}>
        <Typography.Title heading={3} component="h1" className={styles.title}>
          {title}
        </Typography.Title>
        {description === undefined ? null : <p className={styles.lede}>{description}</p>}
      </div>
      {actions === undefined ? null : <div className={styles.actions}>{actions}</div>}
    </div>
  );
}
