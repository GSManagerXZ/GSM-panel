import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Spin } from '@douyinfe/semi-ui';
import { SessionProvider, useSession } from './auth/SessionProvider';
import { StatusProvider } from './status/StatusProvider';
import { ThemeProvider } from './theme/ThemeProvider';
import { AppShell } from './layout/AppShell';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { TasksPage } from './pages/TasksPage';
import { InstancesPage } from './pages/instances/InstancesPage';
import { InstanceDetailPage } from './pages/instances/detail/InstanceDetailPage';
import { NodesPage } from './pages/nodes/NodesPage';
import { ConfigPage } from './pages/ConfigPage';
import { PagePage } from './pages/PagePage';
import { UsersPage } from './pages/users/UsersPage';
import { AuditPage } from './pages/AuditPage';
import { LogsPage } from './pages/LogsPage';
import { SettingsPage } from './pages/SettingsPage';
import { UpgradePage } from './pages/system-upgrade/UpgradePage';
import { ProfilePage } from './pages/ProfilePage';
import { ApiDocsPage } from './pages/ApiDocsPage';
import {
  ROUTE_TITLES,
  canAccess,
  instanceHash,
  locationHash,
  resolveLocation,
  type PanelLocation,
  type PanelRoute,
} from './routes';
import styles from './App.module.css';

interface InstanceNotice {
  tone: 'success' | 'warning';
  text: string;
}

interface RenderCallbacks {
  onOpenInstance: (instanceId: string) => void;
  onInstanceDeleted: (name: string) => void;
  onNavigate: (route: PanelRoute) => void;
  instanceNotice: InstanceNotice | null;
  onInstanceNoticeHandled: () => void;
}

/**
 * 路由只映射到页面组件；管理页在路由解析和渲染处都按角色兜底，
 * 普通用户既看不到入口，也不会挂载管理页面或触发其请求。
 */
function renderPanelPage(location: PanelLocation, role: string, callbacks: RenderCallbacks): ReactNode {
  switch (location.route) {
    case 'dashboard':
      return <DashboardPage />;
    case 'tasks':
      // 任务中心对所有账号开放：普通账号只读本人任务，切换全部由接口再校验
      return <TasksPage />;
    case 'instances':
      if (location.instanceId !== undefined) {
        return (
          <InstanceDetailPage
            key={location.instanceId}
            instanceId={location.instanceId}
            onBack={() => callbacks.onNavigate('instances')}
            onDeleted={(name) => callbacks.onInstanceDeleted(name)}
          />
        );
      }
      return (
        <InstancesPage
          role={role}
          onOpenInstance={callbacks.onOpenInstance}
          externalNotice={callbacks.instanceNotice}
          onExternalNoticeHandled={callbacks.onInstanceNoticeHandled}
        />
      );
    case 'nodes':
      // 节点名册、接入凭据与插件维护只属于超级管理；普通用户不挂载此页，也不发节点请求
      return role === 'admin' ? <NodesPage /> : <DashboardPage />;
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
      return role === 'admin' ? <SettingsPage onNavigate={callbacks.onNavigate} /> : <DashboardPage />;
    case 'upgrade':
      return role === 'admin' ? <UpgradePage /> : <DashboardPage />;
    case 'api':
      return <ApiDocsPage onNavigate={callbacks.onNavigate} />;
    case 'me':
      return <ProfilePage onNavigate={callbacks.onNavigate} />;
  }
}

function SessionGate() {
  const { state } = useSession();
  const [location, setLocation] = useState<PanelLocation>({ route: 'dashboard' });
  const [instanceNotice, setInstanceNotice] = useState<InstanceNotice | null>(null);
  const role = state.user?.role;

  const navigate = useCallback(
    (next: PanelLocation) => {
      if (role === undefined || !canAccess(next.route, role)) {
        return;
      }
      if (window.location.hash !== locationHash(next)) {
        window.location.hash = locationHash(next);
      }
      setLocation(next);
    },
    [role],
  );

  const handleNavigate = useCallback(
    (route: PanelRoute) => {
      setInstanceNotice(null);
      navigate({ route });
    },
    [navigate],
  );

  const handleOpenInstance = useCallback(
    (instanceId: string) => {
      if (role === undefined || !canAccess('instances', role)) {
        return;
      }
      if (window.location.hash !== instanceHash(instanceId)) {
        window.location.hash = instanceHash(instanceId);
      }
      setLocation({ route: 'instances', instanceId });
    },
    [role],
  );

  useEffect(() => {
    if (role === undefined) {
      return;
    }
    const syncFromHash = () => {
      const next = resolveLocation(window.location.hash, role);
      setLocation(next);
      if (window.location.hash !== locationHash(next)) {
        window.history.replaceState(null, '', locationHash(next));
      }
    };
    syncFromHash();
    window.addEventListener('hashchange', syncFromHash);
    return () => window.removeEventListener('hashchange', syncFromHash);
  }, [role]);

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

  const title =
    location.route === 'instances' && location.instanceId !== undefined
      ? '实例详情'
      : ROUTE_TITLES[location.route];
  const transitionKey =
    location.route === 'instances' && location.instanceId !== undefined
      ? `instances:${location.instanceId}`
      : location.route;

  return (
    <StatusProvider>
      <AppShell
        route={location.route}
        title={title}
        transitionKey={transitionKey}
        role={user.role}
        onNavigate={handleNavigate}
      >
        {renderPanelPage(location, user.role, {
          onOpenInstance: handleOpenInstance,
          onInstanceDeleted: (name) => {
            setInstanceNotice({ tone: 'success', text: `已删除实例「${name}」。` });
            navigate({ route: 'instances' });
          },
          onNavigate: handleNavigate,
          instanceNotice,
          onInstanceNoticeHandled: () => setInstanceNotice(null),
        })}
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
