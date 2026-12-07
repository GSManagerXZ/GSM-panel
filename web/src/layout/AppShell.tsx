import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Banner, Button, Dropdown, Layout, Nav } from '@douyinfe/semi-ui';
import { IconExit, IconHome, IconPuzzle, IconSetting } from '@douyinfe/semi-icons';
import { useSession } from '../auth/SessionProvider';
import { HOST_PROTOCOL_VERSION, REMOTE_ID, SLOT_NAMES, type SlotName } from '../federation/contract';
import { roleLabel } from '../status/labels';
import { ThemeMenu } from '../components/ThemeMenu';
import styles from './AppShell.module.css';

/** 三个插槽页与插槽名一一对应 */
export type PanelPage = SlotName;

const PAGE_TITLE: Record<PanelPage, string> = {
  dashboard: '框架概览',
  config: '配置验证',
  page: '页面渲染',
};

/** 导航项在模块级定义一次，避免每次渲染都把新数组塞给 Nav */
const NAV_ITEMS: { itemKey: PanelPage; text: string; icon: ReactNode }[] = [
  { itemKey: 'dashboard', text: '框架概览', icon: <IconHome /> },
  { itemKey: 'config', text: '配置验证', icon: <IconSetting /> },
  { itemKey: 'page', text: '页面渲染', icon: <IconPuzzle /> },
];

const COMPACT_QUERY = '(max-width: 900px)';

function useCompactLayout(): boolean {
  const [compact, setCompact] = useState(
    () => typeof window.matchMedia === 'function' && window.matchMedia(COMPACT_QUERY).matches,
  );

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia(COMPACT_QUERY);
    const handleChange = (event: MediaQueryListEvent) => setCompact(event.matches);
    setCompact(media.matches);
    media.addEventListener('change', handleChange);
    return () => media.removeEventListener('change', handleChange);
  }, []);

  return compact;
}

function isPanelPage(value: string): value is PanelPage {
  return (SLOT_NAMES as readonly string[]).includes(value);
}

interface AppShellProps {
  page: PanelPage;
  onNavigate: (page: PanelPage) => void;
  children: ReactNode;
}

/** 已登录壳层：顶栏 + 侧栏 + 内容区，只负责导航、主题与账号，不展示业务数据 */
export function AppShell({ page, onNavigate, children }: AppShellProps) {
  const { state, logout } = useSession();
  const compact = useCompactLayout();
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    document.title = `${PAGE_TITLE[page]} · GSManager 面板`;
  }, [page]);

  const handleSelect = useCallback(
    (data: { itemKey: string | number }) => {
      const key = String(data.itemKey);
      if (isPanelPage(key)) {
        onNavigate(key);
      }
    },
    [onNavigate],
  );

  const handleLogout = useCallback(async () => {
    setNotice(null);
    const failure = await logout();
    if (failure !== null) {
      setNotice(failure);
    }
  }, [logout]);

  const user = state.user;
  if (user === undefined) {
    // 壳层只在会话校验通过后挂载；这里只是类型收窄
    return null;
  }

  const nav = (
    <Nav
      mode={compact ? 'horizontal' : 'vertical'}
      className={styles.nav}
      items={NAV_ITEMS}
      selectedKeys={[page]}
      onSelect={handleSelect}
      aria-label="插槽导航"
    />
  );

  const actions = (
    <div className={styles.actions}>
      <ThemeMenu compact={compact} />
      <Dropdown
        trigger="click"
        position="bottomRight"
        closeOnEsc
        render={
          <Dropdown.Menu>
            <Dropdown.Title>{`${user.username} · ${roleLabel(user.role)}`}</Dropdown.Title>
            <Dropdown.Item icon={<IconExit />} onClick={handleLogout}>
              退出登录
            </Dropdown.Item>
          </Dropdown.Menu>
        }
      >
        <Button theme="borderless" aria-label={`账号：${user.username}（${roleLabel(user.role)}），点击打开菜单`}>
          {user.username}
        </Button>
      </Dropdown>
    </div>
  );

  return (
    <Layout className={styles.shell}>
      <a className={styles.skipLink} href="#panel-main">
        跳到主要内容
      </a>
      <Layout.Header className={styles.header}>
        <div className={styles.brand}>
          <span className={styles.brandName}>GSManager</span>
          <span className={styles.brandMeta}>面板 · 框架验证</span>
        </div>
        {compact ? <div className={styles.topNav}>{nav}</div> : null}
        {actions}
      </Layout.Header>
      {notice === null ? null : (
        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          description={notice}
          onClose={() => setNotice(null)}
        />
      )}
      <Layout className={styles.body} hasSider={!compact}>
        {compact ? null : (
          <Layout.Sider className={styles.sider} style={{ width: 224 }}>
            <div className={styles.siderNav}>{nav}</div>
            <div className={styles.siderFoot}>
              <span className={styles.metaLine}>宿主插槽协议 {HOST_PROTOCOL_VERSION}</span>
              <span className={styles.metaLine}>{REMOTE_ID}</span>
            </div>
          </Layout.Sider>
        )}
        <Layout.Content className={styles.content}>
          <div className={styles.inner} id="panel-main" tabIndex={-1}>
            {children}
          </div>
        </Layout.Content>
      </Layout>
    </Layout>
  );
}
