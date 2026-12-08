import type { ReactNode } from 'react';
import { Button, Dropdown } from '@douyinfe/semi-ui';
import {
  IconAppCenter,
  IconCheckList,
  IconChevronDown,
  IconFile,
  IconHistory,
  IconHome,
  IconListView,
  IconOrderedList,
  IconServer,
  IconSetting,
  IconUserGroup,
  IconVersionStroked,
} from '@douyinfe/semi-icons';
import type { PanelRoute } from '../routes';
import styles from './TopNav.module.css';

interface NavLeaf {
  key: PanelRoute;
  label: string;
  icon: ReactNode;
}

interface NavSection {
  title: string;
  items: NavLeaf[];
}

const DASHBOARD: NavLeaf = { key: 'dashboard', label: '概览', icon: <IconHome /> };

const INSTANCES: NavLeaf = { key: 'instances', label: '实例', icon: <IconAppCenter /> };

const USERS: NavLeaf = { key: 'users', label: '用户', icon: <IconUserGroup /> };

const ADMIN_SETTINGS_SECTIONS: NavSection[] = [
  {
    title: '运行管理',
    items: [
      { key: 'nodes', label: '节点管理', icon: <IconServer /> },
      { key: 'tasks', label: '任务中心', icon: <IconOrderedList /> },
    ],
  },
  {
    title: '系统维护',
    items: [
      { key: 'settings', label: '面板设置', icon: <IconSetting /> },
      { key: 'upgrade', label: '系统升级', icon: <IconVersionStroked /> },
      { key: 'audit', label: '操作审计', icon: <IconHistory /> },
      { key: 'logs', label: '面板日志', icon: <IconFile /> },
    ],
  },
  {
    title: '框架验证',
    items: [
      { key: 'config', label: '配置验证', icon: <IconCheckList /> },
      { key: 'page', label: '页面渲染', icon: <IconListView /> },
    ],
  },
];

const USER_SETTINGS_SECTIONS: NavSection[] = [
  {
    title: '任务与验证',
    items: [
      { key: 'tasks', label: '任务中心', icon: <IconOrderedList /> },
      { key: 'config', label: '配置验证', icon: <IconCheckList /> },
      { key: 'page', label: '页面渲染', icon: <IconListView /> },
    ],
  },
];

interface TopNavProps {
  route: PanelRoute;
  role: string;
  onNavigate: (route: PanelRoute) => void;
}

/**
 * 顶栏主导航：固定按「概览 / 实例 / 用户 / 设置」排序，不设侧边栏。
 * API 接口页由「个人中心」内按钮进入，不占用顶栏；
 * 节点管理、任务中心、系统维护与框架验证按角色收纳在「设置」分组菜单中。
 */
export function TopNav({ route, role, onNavigate }: TopNavProps) {
  const isAdmin = role === 'admin';
  const settingsSections = isAdmin ? ADMIN_SETTINGS_SECTIONS : USER_SETTINGS_SECTIONS;
  const settingsActive = settingsSections.some((section) =>
    section.items.some((item) => item.key === route),
  );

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
        {item.label}
      </Button>
    );
  };

  return (
    <nav className={styles.nav} aria-label="主导航">
      {renderLeaf(DASHBOARD)}
      {renderLeaf(INSTANCES)}
      {isAdmin ? renderLeaf(USERS) : null}
      <Dropdown
        trigger="click"
        position="bottomLeft"
        closeOnEsc
        clickToHide
        showTick
        render={
          <Dropdown.Menu>
            {settingsSections.map((section, index) => (
              <div key={section.title}>
                {index > 0 ? <Dropdown.Divider /> : null}
                <Dropdown.Title>{section.title}</Dropdown.Title>
                {section.items.map((item) => (
                  <Dropdown.Item
                    key={item.key}
                    icon={item.icon}
                    active={route === item.key}
                    onClick={() => onNavigate(item.key)}
                  >
                    {item.label}
                  </Dropdown.Item>
                ))}
              </div>
            ))}
          </Dropdown.Menu>
        }
      >
        <Button
          theme="borderless"
          type="tertiary"
          icon={<IconSetting />}
          className={
            settingsActive ? `${styles.navButton} ${styles.navButtonActive}` : styles.navButton
          }
          aria-label="设置菜单"
        >
          <span>设置</span>
          <IconChevronDown className={styles.chevron} aria-hidden="true" />
        </Button>
      </Dropdown>
    </nav>
  );
}
