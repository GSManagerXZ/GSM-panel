import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Spin } from '@douyinfe/semi-ui';
import { SessionProvider, useSession } from './auth/SessionProvider';
import { StatusProvider } from './status/StatusProvider';
import { AsyncTasksProvider } from './tasks/AsyncTasksProvider';
import { AssistantProvider } from './assistant/AssistantProvider';
import { NodeModeProvider } from './state/nodeMode/NodeModeProvider';
import { OnboardingProvider } from './onboarding/OnboardingProvider';
import { InitialSetupWizard } from './onboarding/InitialSetupWizard';
import { ThemeProvider } from './theme/ThemeProvider';
import { UserBackgroundProvider } from './components/userBackground/UserBackgroundContext';
import { DocsGuideProvider } from './components/docsGuide/DocsGuideProvider';
import { TopLoadingBar } from './components/TopLoadingBar';
import { AppShell } from './layout/AppShell';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { TasksPage } from './pages/TasksPage';
import { InstancesPage } from './pages/instances/InstancesPage';
import { InstanceDetailPage } from './pages/instances/detail/InstanceDetailPage';
import { NodesPage } from './pages/nodes/NodesPage';
import { EnvironmentsPage } from './pages/environments/EnvironmentsPage';
import { GameDeployPage } from './pages/deployments/GameDeployPage';
import { InstanceTemplatesPage } from './pages/instanceTemplates/InstanceTemplatesPage';
import { TunnelsPage } from './pages/tunnels/TunnelsPage';
import { ConfigPage } from './pages/ConfigPage';
import { PagePage } from './pages/PagePage';
import { UsersPage } from './pages/users/UsersPage';
import { AuditPage } from './pages/AuditPage';
import { LogsPage } from './pages/LogsPage';
import { SettingsPage } from './pages/SettingsPage';
import { AboutPage } from './pages/AboutPage';
import { UpgradePage } from './pages/system-upgrade/UpgradePage';
import { ProfilePage } from './pages/ProfilePage';
import { ApiDocsPage } from './pages/ApiDocsPage';
import {
  ROUTE_TITLES,
  canAccess,
  environmentHash,
  instanceHash,
  isInstanceDetailLocation,
  locationHash,
  nodeHash,
  templateHash,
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
  onOpenTemplate: (nodeId: string, templateId: string) => void;
  onOpenNode: (nodeId: string) => void;
  onOpenEnvironment: (nodeId: string) => void;
  onSelectNode: (nodeId: string | null) => void;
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
      return (
        <DashboardPage
          onNavigate={callbacks.onNavigate}
          onOpenNode={callbacks.onOpenNode}
          onOpenInstance={callbacks.onOpenInstance}
        />
      );
    case 'tasks':
      return <TasksPage />;
    case 'instances':
      if (location.instanceId !== undefined) {
        return (
          <InstanceDetailPage
            key={location.instanceId}
            instanceId={location.instanceId}
            onBack={() => callbacks.onNavigate('instances')}
            onDeleted={(name) => callbacks.onInstanceDeleted(name)}
            onOpenTunnels={() => callbacks.onNavigate('tunnels')}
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
    case 'instanceTemplates':
      return role === 'admin' ? (
        <InstanceTemplatesPage
          explicitNodeId={location.templateNodeId}
          explicitTemplateId={location.templateId}
          onOpenInstance={callbacks.onOpenInstance}
          onClearFocus={() => callbacks.onNavigate('instanceTemplates')}
          onExitUnavailable={() => callbacks.onNavigate('dashboard')}
        />
      ) : (
        <DashboardPage />
      );
    case 'nodes':
      return role === 'admin' ? (
        <NodesPage
          selectedNodeId={location.nodeId}
          onSelectNode={callbacks.onSelectNode}
          onOpenEnvironment={callbacks.onOpenEnvironment}
        />
      ) : (
        <DashboardPage
          onNavigate={callbacks.onNavigate}
          onOpenInstance={callbacks.onOpenInstance}
        />
      );
    case 'environments':
      return role === 'admin' ? (
        <EnvironmentsPage
          explicitNodeId={location.nodeId}
          onNavigate={callbacks.onNavigate}
          onOpenNode={callbacks.onOpenNode}
        />
      ) : (
        <DashboardPage />
      );
    case 'deployments':
      return role === 'admin' ? (
        <GameDeployPage
          onNavigate={callbacks.onNavigate}
          onOpenInstance={callbacks.onOpenInstance}
          onOpenTemplate={callbacks.onOpenTemplate}
          onOpenEnvironment={callbacks.onOpenEnvironment}
        />
      ) : (
        <DashboardPage />
      );
    case 'tunnels':
      return role === 'admin' ? (
        <TunnelsPage
          onOpenInstance={callbacks.onOpenInstance}
          onNavigate={callbacks.onNavigate}
        />
      ) : (
        <DashboardPage />
      );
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
    case 'about':
      return <AboutPage />;
    case 'upgrade':
      return role === 'admin' ? <UpgradePage /> : <DashboardPage />;
    case 'me':
      return <ProfilePage onNavigate={callbacks.onNavigate} />;
    case 'api':
      return <ApiDocsPage onBack={() => callbacks.onNavigate('me')} />;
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

  const handleOpenNode = useCallback(
    (nodeId: string) => {
      if (role === undefined || !canAccess('nodes', role)) {
        return;
      }
      if (window.location.hash !== nodeHash(nodeId)) {
        window.location.hash = nodeHash(nodeId);
      }
      setLocation({ route: 'nodes', nodeId });
    },
    [role],
  );

  const handleOpenTemplate = useCallback(
    (nodeId: string, templateId: string) => {
      if (role === undefined || !canAccess('instanceTemplates', role) || nodeId.trim() === '' || templateId.trim() === '') {
        return;
      }
      const next = { route: 'instanceTemplates' as const, templateNodeId: nodeId, templateId };
      if (window.location.hash !== locationHash(next)) {
        window.location.hash = templateHash(nodeId, templateId);
      }
      setLocation(next);
    },
    [role],
  );

  const handleSelectNode = useCallback(
    (nodeId: string | null) => {
      if (nodeId === null || nodeId === '') {
        navigate({ route: 'nodes' });
      } else {
        handleOpenNode(nodeId);
      }
    },
    [handleOpenNode, navigate],
  );

  /** 环境管理：带明确节点编号，页面内仍会核对当前登记与在线状态 */
  const handleOpenEnvironment = useCallback(
    (nodeId: string) => {
      if (role === undefined || !canAccess('environments', role) || nodeId.trim() === '') {
        return;
      }
      if (window.location.hash !== environmentHash(nodeId)) {
        window.location.hash = environmentHash(nodeId);
      }
      setLocation({ route: 'environments', nodeId });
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

  const inInstanceDetail =
    state.phase === 'authenticated' &&
    state.user !== undefined &&
    isInstanceDetailLocation(location);

  let content: ReactNode = null;
  if (state.phase === 'loading') {
    content = (
      <div className={styles.loading} role="status" aria-live="polite" aria-busy="true">
        <Spin size="large" />
        <span className={styles.loadingText}>正在校验登录状态</span>
      </div>
    );
  } else if (state.phase === 'anonymous') {
    content = <LoginPage initialError={state.error} />;
  } else if (state.user !== undefined) {
    const user = state.user;
    const title = isInstanceDetailLocation(location) ? '实例详情' : ROUTE_TITLES[location.route];
    const transitionKey = `${location.route}:${location.instanceId ?? ''}`;

    content = (
      <StatusProvider>
        <AsyncTasksProvider onNavigate={handleNavigate}>
          {/* AI 助手只挂在已认证分支：登录前不渲染，退出或切换账号即卸载清空；两种用户组共用 */}
          <AssistantProvider
            key={`${user.username}:${user.role}`}
            dockVisible={user.assistantDockVisible !== false}
            onOpenInstance={handleOpenInstance}
          >
            <NodeModeProvider role={user.role}>
              <OnboardingProvider role={user.role} onNavigate={handleNavigate}>
                <UserBackgroundProvider url={user.pageBackgroundUrl ?? ''}>
                  <AppShell
                    route={location.route}
                    transitionKey={transitionKey}
                    title={title}
                    role={user.role}
                    onNavigate={handleNavigate}
                  >
                    {renderPanelPage(location, user.role, {
                      onOpenInstance: handleOpenInstance,
                      onOpenTemplate: handleOpenTemplate,
                      onOpenNode: handleOpenNode,
                      onOpenEnvironment: handleOpenEnvironment,
                      onSelectNode: handleSelectNode,
                      onInstanceDeleted: (name) => {
                        setInstanceNotice({ tone: 'success', text: `已删除实例「${name}」。` });
                        navigate({ route: 'instances' });
                      },
                      onNavigate: handleNavigate,
                      instanceNotice,
                      onInstanceNoticeHandled: () => setInstanceNotice(null),
                    })}
                  </AppShell>
                </UserBackgroundProvider>
                <InitialSetupWizard
                  onNavigate={handleNavigate}
                  onOpenNode={handleOpenNode}
                  onOpenEnvironment={handleOpenEnvironment}
                />
              </OnboardingProvider>
            </NodeModeProvider>
          </AssistantProvider>
        </AsyncTasksProvider>
      </StatusProvider>
    );
  }

  return (
    <>
      <TopLoadingBar hidden={inInstanceDetail} />
      {content}
    </>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <DocsGuideProvider>
        <SessionProvider>
          <SessionGate />
        </SessionProvider>
      </DocsGuideProvider>
    </ThemeProvider>
  );
}
