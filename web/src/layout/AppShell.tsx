import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Banner, Button, Dropdown, Layout } from '@douyinfe/semi-ui';
import { IconExit, IconIdCard, IconUser } from '@douyinfe/semi-icons';
import { useSession } from '../auth/SessionProvider';
import { ROUTE_TITLES, type PanelRoute } from '../routes';
import { roleLabel } from '../status/labels';
import { ThemeMenu } from '../components/ThemeMenu';
import { TopNav } from './TopNav';
import styles from './AppShell.module.css';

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

interface AppShellProps {
  route: PanelRoute;
  /** 页面标题；实例详情等子页面可覆盖路由名 */
  title?: string;
  role: string;
  onNavigate: (route: PanelRoute) => void;
  children: ReactNode;
}

/** 已登录壳层：顶栏导航 + 主题 + 账号，只负责导航与页面标题，不展示业务数据 */
export function AppShell({ route, title, role, onNavigate, children }: AppShellProps) {
  const { state, logout } = useSession();
  const compact = useCompactLayout();
  const [notice, setNotice] = useState<string | null>(null);
  const pageTitle = title ?? ROUTE_TITLES[route];

  useEffect(() => {
    document.title = `${pageTitle} · GSManager 面板`;
  }, [pageTitle]);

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

  const accountLabel = `${user.username}（${roleLabel(user.role)}）`;

  return (
    <Layout className={styles.shell}>
      <a className={styles.skipLink} href="#panel-main">
        跳到主要内容
      </a>
      <Layout.Header className={styles.header}>
        <div className={styles.brand}>
          <img className={styles.brandMark} src="/logo/logo2.png" alt="" width={24} height={24} />
          <span className={styles.brandName}>GSManager</span>
          <span className={styles.brandMeta}>面板</span>
        </div>
        <div className={styles.topNav}>
          <TopNav route={route} role={role} onNavigate={onNavigate} />
        </div>
        <div className={styles.actions}>
          <ThemeMenu />
          <Dropdown
            trigger="click"
            position="bottomRight"
            closeOnEsc
            clickToHide
            render={
              <Dropdown.Menu>
                <Dropdown.Title>{`${user.username} · ${roleLabel(user.role)}`}</Dropdown.Title>
                <Dropdown.Item icon={<IconIdCard />} onClick={() => onNavigate('me')}>
                  个人中心
                </Dropdown.Item>
                <Dropdown.Divider />
                <Dropdown.Item icon={<IconExit />} onClick={handleLogout}>
                  退出登录
                </Dropdown.Item>
              </Dropdown.Menu>
            }
          >
            <Button
              theme="borderless"
              type="tertiary"
              icon={<IconUser />}
              title={`账号：${accountLabel}`}
              aria-label={`账号：${accountLabel}，打开账号菜单`}
            >
              <span className={styles.accountName}>{compact ? '账号' : user.username}</span>
            </Button>
          </Dropdown>
        </div>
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
      <Layout.Content className={styles.content}>
        <div className={styles.inner} id="panel-main" tabIndex={-1}>
          {children}
        </div>
      </Layout.Content>
    </Layout>
  );
}
