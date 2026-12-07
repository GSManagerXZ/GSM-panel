import { useCallback, useEffect, useState } from 'react';
import { Banner, Button, Card, Form, Skeleton, Tag, Typography } from '@douyinfe/semi-ui';
import { ApiError, api } from '../api/http';
import type { HealthResponse } from '../federation/contract';
import { useSession } from '../auth/SessionProvider';
import { statusText } from '../status/labels';
import { ThemeMenu } from '../components/ThemeMenu';
import styles from './LoginPage.module.css';

interface LoginPageProps {
  /** 会话校验失败的说明；401 不算错误，不传 */
  initialError?: string;
}

type HealthState =
  | { phase: 'loading' }
  | { phase: 'ready'; data: HealthResponse }
  | { phase: 'error'; error: string };

function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname.endsWith('.localhost');
}

/** 只对「非回环 + 明文 HTTP」提示风险，不禁用登录 */
function insecureTransport(): boolean {
  return window.location.protocol === 'http:' && !isLoopback(window.location.hostname);
}

export function LoginPage({ initialError }: LoginPageProps) {
  const { login } = useSession();
  const [health, setHealth] = useState<HealthState>({ phase: 'loading' });
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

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
    document.title = '登录 · GSManager 面板';
  }, []);

  const handleSubmit = async (values: Record<string, unknown>): Promise<void> => {
    const username = typeof values.username === 'string' ? values.username.trim() : '';
    const password = typeof values.password === 'string' ? values.password : '';
    setSubmitting(true);
    setError(null);
    try {
      await login(username, password);
    } catch (reason: unknown) {
      setError(`登录失败：${messageOf(reason)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const healthFacts =
    health.phase === 'ready' ? (
      <>
        <div className={styles.fact}>
          <dt>框架版本</dt>
          <dd className={styles.mono}>{statusText(health.data.version)}</dd>
        </div>
        <div className={styles.fact}>
          <dt>初始化</dt>
          <dd>
            {health.data.initialized === true ? (
              <Tag size="small" color="green">
                已完成
              </Tag>
            ) : health.data.initialized === false ? (
              <Tag size="small" color="amber">
                未完成
              </Tag>
            ) : (
              <Tag size="small" color="grey">
                未返回
              </Tag>
            )}
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>前端资源</dt>
          <dd>
            {health.data.webReady === true ? (
              <Tag size="small" color="green">
                已就绪
              </Tag>
            ) : health.data.webReady === false ? (
              <Tag size="small" color="red">
                未就绪
              </Tag>
            ) : (
              <Tag size="small" color="grey">
                未返回
              </Tag>
            )}
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>服务状态</dt>
          <dd>{statusText(health.data.status)}</dd>
        </div>
      </>
    ) : health.phase === 'error' ? (
      <div className={styles.fact}>
        <dt>公开健康信息</dt>
        <dd className={styles.healthError}>
          <span>读取失败：{health.error}</span>
          <Button theme="borderless" size="small" onClick={loadHealth}>
            重试
          </Button>
        </dd>
      </div>
    ) : (
      <div className={styles.fact}>
        <dt>公开健康信息</dt>
        <dd>
          <Skeleton loading active placeholder={<Skeleton.Paragraph rows={2} style={{ width: 220 }} />}>
            <span />
          </Skeleton>
        </dd>
      </div>
    );

  return (
    <div className={styles.page}>
      <header className={styles.top}>
        <div className={styles.brand}>
          <span className={styles.brandName}>GSManager</span>
          <span className={styles.brandMeta}>面板 · 框架验证</span>
        </div>
        <ThemeMenu />
      </header>

      <main className={styles.main}>
        <section className={styles.intro} aria-label="面板登录说明">
          <Typography.Title heading={2} className={styles.introTitle}>
            登录 GSM 4.0 面板
          </Typography.Title>
          <Typography.Paragraph type="secondary" className={styles.introText}>
            本版只交付可部署的框架闭环：登录后可以核对面板版本与就绪状态，以及 REST、MCP 与随包 Remote 的接线。业务页面不在本轮范围。
          </Typography.Paragraph>
          <dl className={styles.facts} aria-label="面板公开健康信息">
            {healthFacts}
          </dl>
        </section>

        <Card className={styles.card} aria-label="登录">
          <Typography.Title heading={4} className={styles.formTitle}>
            使用面板账号登录
          </Typography.Title>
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
          {error === null ? null : (
            <Banner
              type="danger"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              className={styles.banner}
              description={error}
            />
          )}
          <Form
            className={styles.form}
            labelPosition="top"
            onSubmit={handleSubmit}
            initValues={{ username: '', password: '' }}
          >
            <Form.Input
              field="username"
              label="用户名"
              placeholder="面板用户名"
              autoComplete="username"
              autoFocus
              rules={[{ required: true, message: '请填写用户名' }]}
            />
            <Form.Input
              field="password"
              label="密码"
              mode="password"
              placeholder="登录密码"
              autoComplete="current-password"
              rules={[{ required: true, message: '请填写密码' }]}
            />
            <Button
              htmlType="submit"
              theme="solid"
              type="primary"
              block
              loading={submitting}
              className={styles.submit}
            >
              登录
            </Button>
          </Form>
          <p className={styles.hint}>
            首个管理员由安装程序通过安全交互创建，面板不提供默认密码，也不开放远程初始化。
          </p>
          {insecureTransport() ? (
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
        </Card>
      </main>
    </div>
  );
}
