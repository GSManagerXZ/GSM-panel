import type { ReactNode } from 'react';
import { Button, Dropdown } from '@douyinfe/semi-ui';
import {
  IconAppCenter,
  IconBookOpenStroked,
  IconBox,
  IconCheckList,
  IconChevronDown,
  IconComponent,
  IconFile,
  IconGlobe,
  IconHistory,
  IconHome,
  IconInfoCircle,
  IconListView,
  IconServer,
  IconSetting,
  IconUserGroup,
  IconVersionStroked,
} from '@douyinfe/semi-icons';
import { defaultGuideForRoute } from '../lib/docsGuide';
import { useDocsGuide } from '../components/docsGuide/DocsGuideProvider';
import type { PanelRoute } from '../routes';
import { useNodeMode } from '../state/nodeMode/NodeModeProvider';
import styles from './TopNav.module.css';

interface NavLeaf {
  key: PanelRoute;
  label: string;
  icon: ReactNode;
}

interface MenuSection {
  title: string;
  items: NavLeaf[];
}

const DASHBOARD: NavLeaf = { key: 'dashboard', label: '概览', icon: <IconHome /> };
const INSTANCES: NavLeaf = { key: 'instances', label: '实例', icon: <IconAppCenter /> };
const DEPLOYMENTS: NavLeaf = { key: 'deployments', label: '游戏部署', icon: <IconBox /> };
const TUNNELS: NavLeaf = { key: 'tunnels', label: '内网穿透', icon: <IconGlobe /> };
const ENVIRONMENTS: NavLeaf = { key: 'environments', label: '环境管理', icon: <IconServer /> };
const USERS: NavLeaf = { key: 'users', label: '用户', icon: <IconUserGroup /> };

const ADMIN_SETTINGS_SECTIONS: MenuSection[] = [
  {
    title: '系统与审计',
    items: [
      { key: 'settings', label: '面板设置', icon: <IconSetting /> },
      { key: 'upgrade', label: '升级/安装插件', icon: <IconVersionStroked /> },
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
  {
    title: '项目信息',
    items: [{ key: 'about', label: '关于项目', icon: <IconInfoCircle /> }],
  },
];

const NODE_SECTION_TITLE = '运维与资源';

const USER_SETTINGS_SECTIONS: MenuSection[] = [
  {
    title: '框架验证',
    items: [
      { key: 'config', label: '配置验证', icon: <IconCheckList /> },
      { key: 'page', label: '页面渲染', icon: <IconListView /> },
    ],
  },
  {
    title: '项目信息',
    items: [{ key: 'about', label: '关于项目', icon: <IconInfoCircle /> }],
  },
];

interface TopNavProps {
  route: PanelRoute;
  role: string;
  onNavigate: (route: PanelRoute) => void;
}

/**
 * 顶栏主导航（无全局侧栏）：
 * 严格按「概览 / 实例 / 游戏部署 / 用户 / 设置 ▾」排序（普通用户隐藏游戏部署与用户）；
 * 游戏部署仅超级管理可见，进入后选择目标节点（单节点模式下由共享上下文自动绑定）；
 * 环境管理只在单节点（含临时预览）时直接进入唯一节点；多节点从「节点管理 → 所选节点」进入同一页面；
 * 节点管理、面板设置、升级/安装插件、操作审计、面板日志及框架验证按角色分组收纳在「设置 ▾」中；
 * 单节点（含临时预览）时「节点管理」改称「插件」，直接落到目标节点的插件区；
 * 异步任务由顶栏左上角按钮打开右侧抽屉，不放在设置下拉内；
 * API 接口页（#/api）不放入顶栏，仅从个人中心对应卡片一键跳转进入。
 */
export function TopNav({ route, role, onNavigate }: TopNavProps) {
  const isAdmin = role === 'admin';
  const { view, preview } = useNodeMode();
  const { openGuide } = useDocsGuide();
  const singleNodeView = isAdmin && (preview.active || view?.mode === 'single');
  const nodeSection: MenuSection = {
    title: NODE_SECTION_TITLE,
    items: [
      singleNodeView
        ? { key: 'nodes', label: '插件', icon: <IconComponent /> }
        : { key: 'nodes', label: '节点管理', icon: <IconServer /> },
    ],
  };
  const sections = isAdmin ? [nodeSection, ...ADMIN_SETTINGS_SECTIONS] : USER_SETTINGS_SECTIONS;
  const settingsActive = sections.some((section) =>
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
      {isAdmin ? renderLeaf(DEPLOYMENTS) : null}
      {isAdmin ? renderLeaf(TUNNELS) : null}
      {isAdmin && singleNodeView ? renderLeaf(ENVIRONMENTS) : null}
      {isAdmin ? renderLeaf(USERS) : null}

      <Dropdown
        trigger="click"
        position="bottomLeft"
        closeOnEsc
        clickToHide
        showTick
        render={
          <Dropdown.Menu className={styles.dropdownMenu}>
            {sections.map((section, index) => (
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
                {section.title === '项目信息' ? (
                  <Dropdown.Item
                    key="__docs_guide__"
                    icon={<IconBookOpenStroked />}
                    onClick={() => openGuide(defaultGuideForRoute(route, role))}
                  >
                    使用指南
                  </Dropdown.Item>
                ) : null}
              </div>
            ))}
          </Dropdown.Menu>
        }
      >
        <Button
          theme="borderless"
          type="tertiary"
          icon={<IconSetting />}
          className={settingsActive ? `${styles.navButton} ${styles.navButtonActive}` : styles.navButton}
          aria-label="设置与更多功能菜单"
        >
          设置
          <IconChevronDown className={styles.chevron} aria-hidden="true" />
        </Button>
      </Dropdown>
    </nav>
  );
}
