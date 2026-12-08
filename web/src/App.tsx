import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Spin } from '@douyinfe/semi-ui';
import { SessionProvider, useSession } from './auth/SessionProvider';
import { StatusProvider } from './status/StatusProvider';
import { ThemeProvider } from './theme/ThemeProvider';
import { AppShell } from './layout/AppShell';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { TasksPage } from './pages/TasksPage';
import { ConfigPage } from './pages/ConfigPage';
import { PagePage } from './pages/PagePage';
import { UsersPage } from './pages/users/UsersPage';
import { AuditPage } from './pages/AuditPage';
import { LogsPage } from './pages/LogsPage';
import { SettingsPage } from './pages/SettingsPage';
import { UpgradePage } from './pages/system-upgrade/UpgradePage';
import { ProfilePage } from './pages/ProfilePage';
import { ApiDocsPage } from './pages/ApiDocsPage';
import { ROUTE_HASH, canAccess, resolveRoute, type PanelRoute } from './routes';
import styles from './App.module.css';

/**
 * 路由只映射到页面组件；管理页在路由解析和渲染处都按角色兜底，
 * 普通用户既看不到入口，也不会挂载管理页面或触发其请求。
 */
function renderPanelPage(
  route: PanelRoute,
  role: string,
  onNavigate: (next: PanelRoute) => void,
): ReactNode {
  switch (route) {
    case 'dashboard':
      return <DashboardPage />;
    case 'tasks':
      // 任务中心对所有账号开放：普通账号只读本人任务，切换全部由接口再校验
      return <TasksPage />;
    case 'config':
      return <ConfigPage />;
    case 'page':
      return <PagePage />;
    case 'users':
      return role === 'admin' ? <UsersPage /> : <DashboardPage />;
    case 'audit':
      return role === 'admin' ? <AuditPage /> : <DashboardPage />;
    case 'logs':
      return role === 'admin' ? <LogsPage /> : <DashboardPage />;
    case 'settings':
      return role === 'admin' ? <SettingsPage onNavigate={onNavigate} /> : <DashboardPage />;
    case 'upgrade':
      return role === 'admin' ? <UpgradePage /> : <DashboardPage />;
    case 'api':
      return <ApiDocsPage onNavigate={onNavigate} />;
    case 'me':
      return <ProfilePage onNavigate={onNavigate} />;
  }
}

function SessionGate() {
  const { state } = useSession();
  const [route, setRoute] = useState<PanelRoute>('dashboard');
  const role = state.user?.role;

  useEffect(() => {
    if (role === undefined) {
      return;
    }
    const syncFromHash = () => {
      const next = resolveRoute(window.location.hash, role);
      setRoute(next);
      if (window.location.hash !== ROUTE_HASH[next]) {
        window.history.replaceState(null, '', ROUTE_HASH[next]);
      }
    };
    syncFromHash();
    window.addEventListener('hashchange', syncFromHash);
    return () => window.removeEventListener('hashchange', syncFromHash);
  }, [role]);

  const handleNavigate = useCallback(
    (next: PanelRoute) => {
      if (role === undefined || !canAccess(next, role)) {
        return;
      }
      window.location.hash = ROUTE_HASH[next];
      setRoute(next);
    },
    [role],
  );

  if (state.phase === 'loading') {
    return (
      <div className={styles.loading} role="status" aria-live="polite" aria-busy="true">
        <Spin size="large" />
        <span className={styles.loadingText}>正在校验登录状态</span>
      </div>
    );
  }

  if (state.phase === 'anonymous') {
    return <LoginPage initialError={state.error} />;
  }

  const user = state.user;
  if (user === undefined) {
    return null;
  }

  return (
    <StatusProvider>
      <AppShell route={route} role={user.role} onNavigate={handleNavigate}>
        {renderPanelPage(route, user.role, handleNavigate)}
      </AppShell>
    </StatusProvider>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <SessionProvider>
        <SessionGate />
      </SessionProvider>
    </ThemeProvider>
  );
}
