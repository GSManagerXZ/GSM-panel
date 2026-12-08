import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Banner, Button, Input, Tag, Toast } from '@douyinfe/semi-ui';
import { IconLock, IconShield, IconUser } from '@douyinfe/semi-icons';
import { ApiError, api } from '../api/http';
import type { HealthResponse } from '../federation/contract';
import { useSession } from '../auth/SessionProvider';
import { useTheme } from '../theme/ThemeProvider';
import { statusText } from '../status/labels';
import { ThemeMenu } from '../components/ThemeMenu';
import { LoginDotRippleCanvas } from './LoginDotRippleCanvas';
import styles from './LoginPage.module.css';

interface LoginPageProps {
  /** 会话校验失败的说明；401 不算错误，不传 */
  initialError?: string;
}

type HealthState =
  | { phase: 'loading' }
  | { phase: 'ready'; data: HealthResponse }
  | { phase: 'error'; error: string };

type DotTone = 'ok' | 'warn' | 'bad' | 'idle';

const DOT_CLASS: Record<DotTone, string> = {
  ok: styles.dotOk,
  warn: styles.dotWarn,
  bad: styles.dotBad,
  idle: styles.dotIdle,
};

function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * 登录失败的提示文案：401 说明是凭据不对，优先用后端给出的原因；
 * 其他错误保留「哪一步失败、实际原因、能否重试」的完整说明。
 */
function loginFailureText(reason: unknown): string {
  if (reason instanceof ApiError && reason.status === 401) {
    return reason.reason === '' ? '用户名或密码错误，请检查后重试' : reason.reason;
  }
  return messageOf(reason);
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname.endsWith('.localhost');
}

/** 传输方式只描述事实：HTTPS 加密、回环明文、非回环明文 */
function useTransport(): { label: string; color: 'green' | 'amber' | 'grey'; insecure: boolean } {
  return useMemo(() => {
    if (window.location.protocol === 'https:') {
      return { label: 'TLS 加密', color: 'green', insecure: false };
    }
    if (isLoopback(window.location.hostname)) {
      return { label: '本机明文', color: 'grey', insecure: false };
    }
    return { label: '明文传输', color: 'amber', insecure: true };
  }, []);
}

/** 打字机：逐字显示；关闭动效时一次显示完整文本 */
function useTypewriter(text: string, animate: boolean): string {
  const [shown, setShown] = useState(animate ? '' : text);

  useEffect(() => {
    if (!animate) {
      setShown(text);
      return;
    }
    setShown('');
    let index = 0;
    const timer = window.setInterval(() => {
      index += 1;
      setShown(text.slice(0, index));
      if (index >= text.length) {
        window.clearInterval(timer);
      }
    }, 32);
    return () => window.clearInterval(timer);
  }, [text, animate]);

  return shown;
}

function Dot({ tone }: { tone: DotTone }) {
  return <span className={`${styles.dot} ${DOT_CLASS[tone]}`} aria-hidden="true" />;
}

export function LoginPage({ initialError }: LoginPageProps) {
  const { login } = useSession();
  const { resolved } = useTheme();
  const transport = useTransport();
  const [health, setHealth] = useState<HealthState>({ phase: 'loading' });
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [missing, setMissing] = useState<{ username: boolean; password: boolean }>({
    username: false,
    password: false,
  });
  const [submitting, setSubmitting] = useState(false);
  const [reduceMotion] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);

  const loadHealth = useCallback(() => {
    setHealth({ phase: 'loading' });
    api
      .health()
      .then((data) => setHealth({ phase: 'ready', data }))
      .catch((reason: unknown) => setHealth({ phase: 'error', error: messageOf(reason) }));
  }, []);

  useEffect(() => {
    loadHealth();
  }, [loadHealth]);

  useEffect(() => {
    document.title = '登录 · GSM 4.0 面板';
  }, []);

  const version = health.phase === 'ready' ? statusText(health.data.version) : '—';

  const consoleText = useMemo(() => {
    if (health.phase === 'loading') {
      return '正在握手 · 读取面板健康信息';
    }
    if (health.phase === 'error') {
      return `握手失败 · ${health.error}`;
    }
    const initialized = health.data.initialized === true ? '数据库已初始化' : health.data.initialized === false ? '数据库未初始化' : '数据库状态未返回';
    const web = health.data.webReady === true ? '前端资源就绪' : health.data.webReady === false ? '前端资源缺失' : '前端资源状态未返回';
    return `握手完成 · 面板 ${statusText(health.data.version)} · ${initialized} · ${web}`;
  }, [health]);

  const typed = useTypewriter(consoleText, !reduceMotion);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const cleanUsername = username.trim();
    const nextMissing = { username: cleanUsername === '', password: password === '' };
    setMissing(nextMissing);
    if (nextMissing.username || nextMissing.password) {
      Toast.warning({ content: '请先填写用户名和密码', duration: 2.5, stack: true });
      return;
    }

    setSubmitting(true);
    try {
      await login(cleanUsername, password);
      Toast.destroyAll();
      Toast.success({ content: '登录成功，正在进入控制台', duration: 2.2 });
    } catch (reason: unknown) {
      Toast.warning({ content: `登录失败：${loginFailureText(reason)}`, duration: 4, stack: true });
    } finally {
      setSubmitting(false);
    }
  };

  const facts =
    health.phase === 'ready' ? (
      <>
        <span className={styles.fact}>
          <Dot tone="ok" />
          面板
          <b className={styles.mono}>{statusText(health.data.version)}</b>
        </span>
        <span className={styles.fact}>
          <Dot tone={health.data.initialized === true ? 'ok' : health.data.initialized === false ? 'warn' : 'idle'} />
          数据库
          <b>{health.data.initialized === true ? '已初始化' : health.data.initialized === false ? '未初始化' : '未返回'}</b>
        </span>
        <span className={styles.fact}>
          <Dot tone={health.data.webReady === true ? 'ok' : health.data.webReady === false ? 'bad' : 'idle'} />
          前端资源
          <b>{health.data.webReady === true ? '已就绪' : health.data.webReady === false ? '未就绪' : '未返回'}</b>
        </span>
      </>
    ) : health.phase === 'error' ? (
      <span className={styles.factFailed}>
        <Dot tone="bad" />
        健康信息读取失败：{health.error}
        <Button theme="borderless" size="small" onClick={loadHealth}>
          重试
        </Button>
      </span>
    ) : (
      <span className={styles.fact}>
        <Dot tone="idle" />
        正在读取面板健康信息
      </span>
    );

  return (
    <div className={styles.stage}>
      <LoginDotRippleCanvas theme={resolved} className={styles.canvas} />

      <header className={styles.topbar}>
        <div className={styles.brand}>
          <img className={styles.brandMark} src="/logo/logo2.png" alt="" width={28} height={28} />
          <span className={styles.brandName}>GSManager</span>
          <span className={`${styles.versionChip} ${styles.mono}`}>v{version}</span>
        </div>
        <ThemeMenu />
      </header>

      <main className={styles.center}>
        <section className={styles.card} aria-label="面板登录">
          <div className={styles.header}>
            <span className={styles.headerIcon} aria-hidden="true">
              <IconLock />
            </span>
            <div className={styles.headerText}>
              <h1 className={styles.title}>登录面板</h1>
              <p className={`${styles.subtitle} ${styles.mono}`}>
                {window.location.host} · 会话 Cookie
              </p>
            </div>
            <Tag size="small" type="ghost" color={transport.color} className={styles.transportTag}>
              {transport.label}
            </Tag>
          </div>

          {initialError === undefined ? null : (
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              className={styles.banner}
              description={initialError}
            />
          )}

          {transport.insecure ? (
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              className={styles.banner}
              description="当前通过非回环明文 HTTP 访问：登录凭据与接口数据在传输中未加密。公网使用建议改为 HTTPS 或置于反向代理之后。"
            />
          ) : null}

          <form className={styles.form} onSubmit={handleSubmit} noValidate>
            <Input
              size="large"
              prefix={<IconUser />}
              placeholder="用户名"
              aria-label="用户名"
              autoComplete="username"
              autoFocus
              value={username}
              validateStatus={missing.username ? 'error' : 'default'}
              onChange={(value) => {
                setUsername(value);
                setMissing((previous) => ({ ...previous, username: false }));
              }}
            />
            <Input
              size="large"
              mode="password"
              prefix={<IconShield />}
              placeholder="密码"
              aria-label="密码"
              autoComplete="current-password"
              value={password}
              validateStatus={missing.password ? 'error' : 'default'}
              onChange={(value) => {
                setPassword(value);
                setMissing((previous) => ({ ...previous, password: false }));
              }}
            />
            <Button
              htmlType="submit"
              theme="solid"
              type="primary"
              size="large"
              block
              loading={submitting}
              className={styles.submit}
            >
              登录
            </Button>
          </form>

          <div className={styles.statusStrip}>{facts}</div>

          <p className={styles.hint}>首个管理员由安装程序通过安全交互创建，面板不提供默认密码，也不开放远程初始化。</p>
        </section>

        <p className={styles.console}>
          <span className={styles.prompt} aria-hidden="true">
            ›
          </span>
          <span className={styles.srOnly}>{consoleText}</span>
          <span className={styles.typed} aria-hidden="true">
            {typed}
            <span className={styles.caret} />
          </span>
        </p>
      </main>

      <footer className={styles.footer}>GSManager 4.0 · 面板身份验证 · Semi Design</footer>
    </div>
  );
}
