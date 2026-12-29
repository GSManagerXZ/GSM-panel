import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Button, Checkbox, Divider, Input, Tag, Toast } from '@douyinfe/semi-ui';
import { IconShield, IconUser } from '@douyinfe/semi-icons';
import { ApiError, api } from '../api/http';
import { useSession } from '../auth/SessionProvider';
import { useTheme } from '../theme/ThemeProvider';
import { statusText } from '../status/labels';
import { PROJECT_LINKS } from '../lib/projectInfo';
import { ThemeMenu } from '../components/ThemeMenu';
import { InlineNotice } from '../components/InlineNotice';
import { CopyrightFooter } from '../components/CopyrightFooter';
import { LoginGameServerCanvas } from './login/LoginGameServerCanvas';
import {
  agreementStorage,
  readAgreementAccepted,
  saveAgreementAccepted,
} from './login/agreement';
import styles from './LoginPage.module.css';

interface LoginPageProps {
  /** 会话校验失败的说明；401 不算错误，不传 */
  initialError?: string;
}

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

export function LoginPage({ initialError }: LoginPageProps) {
  const { login } = useSession();
  const { resolved } = useTheme();
  const transport = useTransport();
  const [version, setVersion] = useState<string>('—');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [missing, setMissing] = useState<{ username: boolean; password: boolean }>({
    username: false,
    password: false,
  });
  const [agreed, setAgreed] = useState<boolean>(() => readAgreementAccepted(agreementStorage()));
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let active = true;
    api
      .health()
      .then((data) => {
        if (active) {
          setVersion(statusText(data.version));
        }
      })
      .catch(() => {
        if (active) {
          setVersion('—');
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    document.title = '登录 · GSM 4.0 面板';
  }, []);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    if (!agreed) {
      Toast.warning({ content: '请先阅读并同意《用户使用协议》', duration: 2.5, stack: true });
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

  return (
    <div className={styles.stage}>
      <LoginGameServerCanvas theme={resolved} className={styles.canvas} />

      <header className={styles.topbar}>
        <div className={styles.themeTrigger} data-login-surface="true">
          <ThemeMenu />
        </div>
      </header>

      <main className={styles.center}>
        <section className={styles.card} data-login-surface="true" aria-label="面板登录">
          <div className={styles.header}>
            <div className={styles.brandBadge}>
              <img className={styles.brandMark} src="/logo/logo2.png" alt="" width={36} height={36} />
            </div>
            <div className={styles.headerText}>
              <div className={styles.brandRow}>
                <h1 className={styles.title}>GSManager</h1>
                <Tag
                  size="small"
                  type="light"
                  color="blue"
                  className={`${styles.versionTag} ${styles.mono}`}
                >
                  v{version}
                </Tag>
              </div>
              <p className={styles.subtitle}>登录面板</p>
            </div>
            <Tag size="small" type="ghost" color={transport.color} className={styles.transportTag}>
              {transport.label}
            </Tag>
          </div>

          <Divider className={styles.headerDivider} />

          {initialError === undefined ? null : (
            <InlineNotice type="warning" description={initialError} />
          )}

          {transport.insecure ? (
            <InlineNotice
              type="warning"
              description="当前为明文 HTTP，登录凭据与数据以明文传输；建议使用 HTTPS 或反向代理。"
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
              disabled={!agreed}
              className={styles.submit}
            >
              登录
            </Button>
            <Checkbox
              checked={agreed}
              onChange={(event) => {
                const next = event.target.checked === true;
                setAgreed(next);
                saveAgreementAccepted(agreementStorage(), next);
              }}
              className={styles.agreement}
            >
              我已阅读并同意
              <a
                className={styles.agreementLink}
                href={PROJECT_LINKS.userAgreement}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => event.stopPropagation()}
              >
                《用户使用协议》
              </a>
            </Checkbox>
          </form>
        </section>
      </main>

      <CopyrightFooter variant="login" />
    </div>
  );
}
