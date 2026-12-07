import { useState } from 'react';
import { Spin } from '@douyinfe/semi-ui';
import { SessionProvider, useSession } from './auth/SessionProvider';
import { StatusProvider } from './status/StatusProvider';
import { ThemeProvider } from './theme/ThemeProvider';
import { AppShell, type PanelPage } from './layout/AppShell';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { ConfigPage } from './pages/ConfigPage';
import { PagePage } from './pages/PagePage';
import styles from './App.module.css';

function SessionGate() {
  const { state } = useSession();
  const [page, setPage] = useState<PanelPage>('dashboard');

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

  return (
    <StatusProvider>
      <AppShell page={page} onNavigate={setPage}>
        {page === 'dashboard' ? <DashboardPage /> : page === 'config' ? <ConfigPage /> : <PagePage />}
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
