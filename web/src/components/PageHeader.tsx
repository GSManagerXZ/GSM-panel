import type { ReactNode } from 'react';
import { Typography } from '@douyinfe/semi-ui';
import styles from '../pages/page.module.css';

interface PageHeaderProps {
  title: string;
  /** 可选页面图标：与登录页 .headerIcon 同源的语义图标块 */
  icon?: ReactNode;
  /** 可选标题旁状态或版本胶囊 */
  badge?: ReactNode;
  /** 一句话说明本页数据来源、权限或不可逆影响；不写营销文案 */
  description?: ReactNode;
  actions?: ReactNode;
}

/** 已登录页面统一的标题行：图标与标题在左，主操作在右，窄屏换行 */
export function PageHeader({ title, icon, badge, description, actions }: PageHeaderProps) {
  return (
    <header className={styles.head}>
      <div className={styles.headMain}>
        {icon === undefined ? null : (
          <span className={styles.headIcon} aria-hidden="true">
            {icon}
          </span>
        )}
        <div className={styles.headText}>
          <div className={styles.headTitleRow}>
            <Typography.Title heading={3} component="h1" className={styles.title}>
              {title}
            </Typography.Title>
            {badge === undefined ? null : <div className={styles.headBadge}>{badge}</div>}
          </div>
          {description === undefined ? null : <p className={styles.lede}>{description}</p>}
        </div>
      </div>
      {actions === undefined ? null : <div className={styles.actions}>{actions}</div>}
    </header>
  );
}
