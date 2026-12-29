import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Button, Dropdown, Layout, Tooltip } from '@douyinfe/semi-ui';
import { IconExit, IconIdCard, IconOrderedList, IconSpin, IconUser } from '@douyinfe/semi-icons';
import { useSession } from '../auth/SessionProvider';
import { showToastNotice } from '../lib/notify';
import { ROUTE_TITLES, type PanelRoute } from '../routes';
import { roleLabel } from '../status/labels';
import { useAsyncTasks } from '../tasks/AsyncTasksProvider';
import { ThemeMenu } from '../components/ThemeMenu';
import { DocsGuideButton } from '../components/docsGuide/DocsGuideButton';
import { defaultGuideForRoute } from '../lib/docsGuide';
import { NodePreviewBanner } from '../components/NodePreviewBanner';
import { CopyrightFooter } from '../components/CopyrightFooter';
import { GlobalSponsorModal } from '../components/GlobalSponsorModal';
import { useUserBackground } from '../components/userBackground/UserBackgroundContext';
import { UserBackgroundLayer } from '../components/userBackground/UserBackgroundLayer';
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
  /** 切页过渡动画标识；路由或子详情变化时更新 */
  transitionKey?: string;
  /** 页面标题；实例详情等子页面可覆盖路由名 */
  title?: string;
  role: string;
  onNavigate: (route: PanelRoute) => void;
  children: ReactNode;
}

/** 已登录壳层：磨砂吸顶顶栏 + 切页淡入上移动效，只负责导航与外壳 */
export function AppShell({
  route,
  transitionKey,
  title,
  role,
  onNavigate,
  children,
}: AppShellProps) {
  const { state, logout } = useSession();
  const { activeCount, drawerOpen, toggleDrawer } = useAsyncTasks();
  const { active: userBackdropActive } = useUserBackground();
  const compact = useCompactLayout();
  const pageTitle = title ?? ROUTE_TITLES[route];

  useEffect(() => {
    document.title = `${pageTitle} · GSManager 面板`;
  }, [pageTitle]);

  const handleLogout = useCallback(async () => {
    const failure = await logout();
    if (failure !== null) {
      showToastNotice({ type: 'warning', description: failure });
    }
  }, [logout]);

  const user = state.user;
  if (user === undefined) {
    return null;
  }

  const accountLabel = `${user.username}（${roleLabel(user.role)}）`;
  const accountActive = route === 'me' || route === 'api';
  const initial = user.username.trim().slice(0, 1).toUpperCase() || 'U';

  return (
    <Layout
      className={styles.shell}
      data-user-backdrop={userBackdropActive ? 'true' : undefined}
    >
      <UserBackgroundLayer />
      <a className={styles.skipLink} href="#panel-main">
        跳到主要内容
      </a>
      <Layout.Header className={styles.header}>
        <div className={styles.headerInner}>
          <div className={styles.brandGroup}>
            <button
              type="button"
              className={styles.brand}
              aria-label="返回概览"
              onClick={() => onNavigate('dashboard')}
            >
              <img className={styles.brandMark} src="/logo/logo2.png" alt="" width={24} height={24} />
              <span className={styles.brandName}>GSManager</span>
              <span className={styles.brandMeta}>4.0</span>
            </button>

            <Tooltip
              content={activeCount > 0 ? `异步任务（${activeCount} 个进行中）` : '打开异步任务侧边栏'}
              trigger="hover"
            >
              <Button
                theme="borderless"
                type="tertiary"
                size="small"
                icon={
                  activeCount > 0 ? (
                    <IconSpin spin className={styles.tasksSpinIcon} aria-hidden="true" />
                  ) : (
                    <IconOrderedList aria-hidden="true" />
                  )
                }
                className={
                  drawerOpen
                    ? `${styles.tasksTrigger} ${styles.tasksTriggerActive}`
                    : activeCount > 0
                      ? `${styles.tasksTrigger} ${styles.tasksTriggerRunning}`
                      : styles.tasksTrigger
                }
                aria-label={activeCount > 0 ? `异步任务，${activeCount} 个进行中` : '异步任务'}
                aria-haspopup="dialog"
                aria-expanded={drawerOpen}
                onClick={toggleDrawer}
              >
                {compact ? null : <span>异步任务</span>}
                {activeCount > 0 ? (
                  <span className={styles.tasksBadge} aria-hidden="true">
                    {activeCount > 99 ? '99+' : activeCount}
                  </span>
                ) : null}
              </Button>
            </Tooltip>
          </div>

          <div className={styles.topNav}>
            <TopNav route={route} role={role} onNavigate={onNavigate} />
          </div>

          <div className={styles.actions}>
            <DocsGuideButton
              articleId={defaultGuideForRoute(route, user.role)}
              variant={compact ? 'icon' : 'text'}
              size="default"
              label="使用指南"
            />
            <ThemeMenu compact={compact} />
            <Dropdown
              trigger="click"
              position="bottomRight"
              closeOnEsc
              clickToHide
              render={
                <Dropdown.Menu>
                  <Dropdown.Title>{`${user.username} · ${roleLabel(user.role)}`}</Dropdown.Title>
                  <Dropdown.Item
                    icon={<IconIdCard />}
                    active={route === 'me'}
                    onClick={() => onNavigate('me')}
                  >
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
                className={accountActive ? `${styles.accountBtn} ${styles.accountBtnActive}` : styles.accountBtn}
                title={`账号：${accountLabel}`}
                aria-label={`账号：${accountLabel}，打开账号菜单`}
              >
                <span className={styles.avatarBadge} aria-hidden="true">
                  {compact ? <IconUser size="small" /> : initial}
                </span>
                {compact ? null : <span className={styles.accountName}>{user.username}</span>}
              </Button>
            </Dropdown>
          </div>
        </div>
      </Layout.Header>

      <Layout.Content className={styles.content}>
        <div className={styles.inner} id="panel-main" tabIndex={-1}>
          <div className={styles.previewSlot}>
            <NodePreviewBanner />
          </div>
          <div key={transitionKey ?? route} className={styles.pageEnter}>
            {children}
          </div>
        </div>
      </Layout.Content>

      <CopyrightFooter onOpenAbout={() => onNavigate('about')} />
      <GlobalSponsorModal role={user.role} />
    </Layout>
  );
}
