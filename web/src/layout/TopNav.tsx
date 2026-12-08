import type { ReactNode } from 'react';
import { Button, Dropdown } from '@douyinfe/semi-ui';
import {
  IconCheckList,
  IconChevronDown,
  IconCode,
  IconFile,
  IconHistory,
  IconHome,
  IconListView,
  IconOrderedList,
  IconSetting,
  IconUserGroup,
  IconVersionStroked,
} from '@douyinfe/semi-icons';
import type { PanelRoute } from '../routes';
import styles from './TopNav.module.css';

interface NavLeaf {
  key: PanelRoute;
  label: string;
  shortLabel?: string;
  icon: ReactNode;
}

interface NavGroup {
  key: string;
  label: string;
  icon: ReactNode;
  items: NavLeaf[];
}

const DASHBOARD: NavLeaf = { key: 'dashboard', label: '概览', icon: <IconHome /> };

const TASKS: NavLeaf = { key: 'tasks', label: '任务中心', shortLabel: '任务', icon: <IconOrderedList /> };

const USERS: NavLeaf = { key: 'users', label: '用户管理', shortLabel: '用户', icon: <IconUserGroup /> };

const API_DOCS: NavLeaf = { key: 'api', label: 'API 接口', shortLabel: 'API', icon: <IconCode /> };

const VERIFY_GROUP: NavGroup = {
  key: 'verify',
  label: '验证',
  icon: <IconCheckList />,
  items: [
    { key: 'config', label: '配置验证', icon: <IconSetting /> },
    { key: 'page', label: '页面渲染', icon: <IconListView /> },
  ],
};

const SETTINGS_GROUP: NavGroup = {
  key: 'settings',
  label: '设置',
  icon: <IconSetting />,
  items: [
    { key: 'settings', label: '面板设置', icon: <IconSetting /> },
    { key: 'upgrade', label: '系统升级', icon: <IconVersionStroked /> },
    { key: 'audit', label: '操作审计', icon: <IconHistory /> },
    { key: 'logs', label: '面板日志', icon: <IconFile /> },
  ],
};

interface TopNavProps {
  route: PanelRoute;
  role: string;
  onNavigate: (route: PanelRoute) => void;
}

/**
 * 顶栏主导航。桌面与窄屏共用同一组入口，不设侧边栏：
 * 一级入口 + 两个下拉分组（验证、设置），每个入口都带图标与文字，
 * 触屏不需要依赖悬停理解入口；下拉用 click 触发并支持键盘操作。
 */
export function TopNav({ route, role, onNavigate }: TopNavProps) {
  const isAdmin = role === 'admin';

  const renderLeaf = (item: NavLeaf) => {
    const active = route === item.key;
    return (
      <Button
        key={item.key}
        theme="borderless"
        type="tertiary"
        icon={item.icon}
        className={active ? `${styles.navButton} ${styles.navButtonActive}` : styles.navButton}
        aria-current={active ? 'page' : undefined}
        aria-label={item.label}
        onClick={() => onNavigate(item.key)}
      >
        <span className={styles.labelFull}>{item.label}</span>
        {item.shortLabel === undefined ? null : (
          <span className={styles.labelShort} aria-hidden="true">
            {item.shortLabel}
          </span>
        )}
      </Button>
    );
  };

  const renderGroup = (group: NavGroup) => {
    const active = group.items.some((item) => item.key === route);
    return (
      <Dropdown
        key={group.key}
        trigger="click"
        position="bottomLeft"
        closeOnEsc
        clickToHide
        showTick
        render={
          <Dropdown.Menu>
            {group.items.map((item) => (
              <Dropdown.Item
                key={item.key}
                icon={item.icon}
                active={route === item.key}
                onClick={() => onNavigate(item.key)}
              >
                {item.label}
              </Dropdown.Item>
            ))}
          </Dropdown.Menu>
        }
      >
        <Button
          theme="borderless"
          type="tertiary"
          icon={group.icon}
          className={active ? `${styles.navButton} ${styles.navButtonActive}` : styles.navButton}
          aria-label={`${group.label}菜单`}
        >
          <span>{group.label}</span>
          <IconChevronDown className={styles.chevron} aria-hidden="true" />
        </Button>
      </Dropdown>
    );
  };

  return (
    <nav className={styles.nav} aria-label="主导航">
      {renderLeaf(DASHBOARD)}
      {renderLeaf(TASKS)}
      {isAdmin ? renderLeaf(USERS) : null}
      {renderLeaf(API_DOCS)}
      {renderGroup(VERIFY_GROUP)}
      {isAdmin ? renderGroup(SETTINGS_GROUP) : null}
    </nav>
  );
}
