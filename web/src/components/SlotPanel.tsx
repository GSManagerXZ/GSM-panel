import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Banner, Button, Card, Spin, Tag, Typography } from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import { useSession } from '../auth/SessionProvider';
import { useStatus } from '../status/StatusProvider';
import {
  HOST_RUNTIME,
  REMOTE_ENTRY_URL,
  RemoteLoadError,
  loadVerificationRemote,
  type LoadedRemote,
} from '../federation/remoteLoader';
import { REMOTE_ID, type RemoteReport, type SlotName } from '../federation/contract';
import { SlotErrorBoundary } from '../federation/ErrorBoundary';
import { StatusDot } from './StatusDot';
import styles from './SlotPanel.module.css';

interface SlotPanelProps {
  slot: SlotName;
  /** 插槽中文名，用于面板标题与错误文案 */
  title: string;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; remote: LoadedRemote }
  | { kind: 'failed'; error: unknown };

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * 插槽容器：负责加载随包 Remote、校验协议、隔离错误，并把单例核对结果摊在页脚。
 * 加载失败只降级本插槽，宿主页面（含后端状态）继续可用。
 */
export function SlotPanel({ slot, title }: SlotPanelProps) {
  const { state: sessionState } = useSession();
  const { status } = useStatus();
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<LoadState>({ kind: 'loading' });
  const [report, setReport] = useState<RemoteReport | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoad({ kind: 'loading' });
    loadVerificationRemote(attempt > 0)
      .then((remote) => {
        if (!cancelled) {
          setLoad({ kind: 'ready', remote });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoad({ kind: 'failed', error });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const handleRetry = useCallback(() => {
    setReport(null);
    setAttempt((value) => value + 1);
  }, []);

  const handleReport = useCallback((next: RemoteReport) => {
    setReport(next);
  }, []);

  const user = sessionState.user;
  if (user === undefined) {
    return null;
  }

  const failedError = load.kind === 'failed' ? load.error : null;
  const incompatible = failedError instanceof RemoteLoadError && failedError.code === 'compatible';

  const stateTag =
    load.kind === 'loading' ? (
      <span className={styles.statusInline}>
        <StatusDot tone="blue" pulse />
        <Tag size="small" type="light" color="grey">
          加载中
        </Tag>
      </span>
    ) : load.kind === 'ready' ? (
      <span className={styles.statusInline}>
        <StatusDot tone="green" />
        <Tag size="small" type="light" color="green">
          已挂载
        </Tag>
      </span>
    ) : (
      <span className={styles.statusInline}>
        <StatusDot tone={incompatible ? 'amber' : 'red'} />
        <Tag size="small" type="light" color={incompatible ? 'amber' : 'red'}>
          {incompatible ? '协议不兼容' : '加载失败'}
        </Tag>
      </span>
    );

  let body: ReactNode;
  if (load.kind === 'loading') {
    body = (
      <div className={styles.loading} aria-busy="true" aria-live="polite">
        <Spin size="middle" />
        <Typography.Text type="secondary">正在加载随包 Remote</Typography.Text>
        <Typography.Text type="secondary" size="small" className={styles.entryUrl}>
          {REMOTE_ENTRY_URL}
        </Typography.Text>
      </div>
    );
  } else if (load.kind === 'failed') {
    body = (
      <div className={styles.failed}>
        <Banner
          type={incompatible ? 'warning' : 'danger'}
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title={incompatible ? 'Remote 与宿主插槽协议不兼容，已拒绝挂载' : 'Remote 加载失败'}
          description={messageOf(load.error)}
        />
        <div className={styles.actions}>
          <Button icon={<IconRefresh />} onClick={handleRetry}>
            重试加载
          </Button>
          <Typography.Text type="secondary" size="small">
            入口：<code className={styles.mono}>{REMOTE_ENTRY_URL}</code>
          </Typography.Text>
        </div>
        <details className={styles.details}>
          <summary>诊断信息</summary>
          <dl className={styles.diagnosis}>
            <dt>错误类型</dt>
            <dd className={styles.mono}>
              {load.error instanceof RemoteLoadError ? load.error.code : 'unexpected'}
            </dd>
            <dt>Remote 入口</dt>
            <dd className={styles.mono}>{REMOTE_ENTRY_URL}</dd>
            {load.error instanceof RemoteLoadError && load.error.detail !== undefined ? (
              <>
                <dt>原始信息</dt>
                <dd className={styles.mono}>{load.error.detail}</dd>
              </>
            ) : null}
          </dl>
        </details>
      </div>
    );
  } else {
    const RemoteSlot = load.remote.component;
    body = (
      <SlotErrorBoundary key={attempt} slotLabel={title} onRetry={handleRetry}>
        <RemoteSlot
          slot={slot}
          status={status ?? {}}
          session={user}
          host={HOST_RUNTIME}
          report={handleReport}
        />
      </SlotErrorBoundary>
    );
  }

  return (
    <Card
      className={styles.panel}
      aria-label={`${title}插槽`}
      title={
        <div className={styles.title}>
          <span>{title}</span>
          <span className={styles.remoteBadge}>{REMOTE_ID}</span>
        </div>
      }
      headerExtraContent={stateTag}
      footerLine
      footer={
        <div className={styles.footerBlock}>
          <div className={styles.footer}>
            <div className={styles.report}>
              <Typography.Text size="small" type="secondary">
                单例核对
              </Typography.Text>
              {report === null ? (
                <Typography.Text size="small" type="secondary">
                  等待 Remote 回报
                </Typography.Text>
              ) : (
                <>
                  <Tag size="small" type="light" color={report.sameReactInstance ? 'green' : 'red'}>
                    React {report.reactVersion} · {report.sameReactInstance ? '共用同一实例' : '不是同一实例'}
                  </Tag>
                  <Tag size="small" type="light" color={report.sameSemiInstance ? 'green' : 'red'}>
                    Semi {report.semiVersion} · {report.sameSemiInstance ? '共用同一实例' : '不是同一实例'}
                  </Tag>
                  <Tag size="small" type="ghost" color="grey">
                    Remote 协议 {report.protocolVersion}
                  </Tag>
                </>
              )}
            </div>
            {load.kind === 'ready' ? (
              <Button theme="borderless" size="small" icon={<IconRefresh />} onClick={handleRetry}>
                重新加载
              </Button>
            ) : null}
          </div>
          <p className={styles.reportNote}>
            核对方式：Remote 拿自己 import 到的 React 与 Semi，与宿主传入的共享引用逐函数比较；结果只描述本次加载。
          </p>
        </div>
      }
    >
      {body}
    </Card>
  );
}
