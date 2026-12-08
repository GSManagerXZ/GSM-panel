import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Avatar, Banner, Button, Dropdown, Layout, Tag } from '@douyinfe/semi-ui';
import { IconChevronDown, IconExit, IconIdCard } from '@douyinfe/semi-icons';
import { useSession } from '../auth/SessionProvider';
import { useStatus } from '../status/StatusProvider';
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

function accountInitial(username: string): string {
  const trimmed = username.trim();
  return trimmed === '' ? 'U' : trimmed.slice(0, 1).toUpperCase();
}

interface AppShellProps {
  route: PanelRoute;
  /** 可选覆盖标题（如实例详情）；省略时按路由表默认标题 */
  title?: string;
  /** 页面切换过渡动画键；含实例详情 ID，切换不同页面时触发入场动画 */
  transitionKey?: string;
  role: string;
  onNavigate: (route: PanelRoute) => void;
  children: ReactNode;
}

/** 已登录壳层：顶部吸顶导航 + 主题 + 账号 + 页面切换过渡动画 */
export function AppShell({ route, title, transitionKey, role, onNavigate, children }: AppShellProps) {
  const { state, logout } = useSession();
  const { status } = useStatus();
  const compact = useCompactLayout();
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    document.title = `${title ?? ROUTE_TITLES[route]} · GSManager 面板`;
  }, [route, title]);

  const handleLogout = useCallback(async () => {
    setNotice(null);
    const failure = await logout();
    if (failure !== null) {
      setNotice(failure);
    }
  }, [logout]);

  const user = state.user;
  if (user === undefined) {
    return null;
  }

  const version = status?.version?.trim();
  const accountLabel = `${user.username}（${roleLabel(user.role)}）`;

  return (
    <Layout className={styles.shell}>
      <a className={styles.skipLink} href="#panel-main">
        跳到主要内容
      </a>
      <Layout.Header className={styles.header}>
        <div className={styles.headerInner}>
          <button
            type="button"
            className={styles.brandButton}
            onClick={() => onNavigate('dashboard')}
            aria-label="返回框架概览"
          >
            <img className={styles.brandMark} src="/logo/logo2.png" alt="" width={26} height={26} />
            <span className={styles.brandName}>GSManager</span>
            {version !== undefined && version !== '' ? (
              <span className={styles.versionChip}>{`v${version}`}</span>
            ) : (
              <span className={styles.brandMeta}>面板</span>
            )}
          </button>

          <div className={styles.topNav}>
            <TopNav route={route} role={role} onNavigate={onNavigate} />
          </div>

          <div className={styles.actions}>
            <ThemeMenu compact={compact} />
            <span className={styles.actionDivider} aria-hidden="true" />
            <Dropdown
              trigger="click"
              position="bottomRight"
              closeOnEsc
              clickToHide
              render={
                <Dropdown.Menu>
                  <div className={styles.accountCard}>
                    <div className={styles.accountCardName}>{user.username}</div>
                    <Tag size="small" color={user.role === 'admin' ? 'blue' : 'grey'}>
                      {roleLabel(user.role)}
                    </Tag>
                  </div>
                  <Dropdown.Divider />
                  <Dropdown.Item
                    icon={<IconIdCard />}
                    active={route === 'me' || route === 'api'}
                    onClick={() => onNavigate('me')}
                  >
                    个人中心
                  </Dropdown.Item>
                  <Dropdown.Divider />
                  <Dropdown.Item icon={<IconExit />} type="danger" onClick={handleLogout}>
                    退出登录
                  </Dropdown.Item>
                </Dropdown.Menu>
              }
            >
              <Button
                theme="borderless"
                type="tertiary"
                className={styles.accountButton}
                title={`账号：${accountLabel}`}
                aria-label={`账号：${accountLabel}，打开账号菜单`}
              >
                <span className={styles.accountTrigger}>
                  <Avatar
                    size="extra-extra-small"
                    color={user.role === 'admin' ? 'blue' : 'grey'}
                    className={styles.accountAvatar}
                  >
                    {accountInitial(user.username)}
                  </Avatar>
                  <span className={styles.accountName}>{compact ? '账号' : user.username}</span>
                  <IconChevronDown className={styles.accountChevron} aria-hidden="true" />
                </span>
              </Button>
            </Dropdown>
          </div>
        </div>
      </Layout.Header>

      {notice === null ? null : (
        <div className={styles.noticeWrap}>
          <Banner
            type="warning"
            fullMode={false}
            bordered
            icon={null}
            description={notice}
            onClose={() => setNotice(null)}
          />
        </div>
      )}

      <Layout.Content className={styles.content}>
        <div className={styles.inner} id="panel-main" tabIndex={-1}>
          <div key={transitionKey ?? route} className={styles.pageTransition}>
            {children}
          </div>
        </div>
      </Layout.Content>
    </Layout>
  );
}
