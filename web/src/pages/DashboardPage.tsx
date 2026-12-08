import { useMemo, useState, version as reactVersion } from 'react';
import { Banner, Button, Card, Empty, Progress, Skeleton, Tag, Timeline, Typography } from '@douyinfe/semi-ui';
import {
  IconCheckList,
  IconCopy,
  IconHome,
  IconRefresh,
  IconServer,
  IconShield,
  IconTick,
  IconUser,
} from '@douyinfe/semi-icons';
import { useSession } from '../auth/SessionProvider';
import { useStatus } from '../status/StatusProvider';
import { roleLabel, statusText, statusTone, timelineTone } from '../status/labels';
import { HOST_PROTOCOL_VERSION, type PanelStatus, type SessionUser } from '../federation/contract';
import { SEMI_UI_VERSION } from '../federation/versions';
import { copyWithNotice } from '../lib/clipboard';
import { PageHeader } from '../components/PageHeader';
import { SlotPanel } from '../components/SlotPanel';
import styles from './page.module.css';

interface ChainNode {
  key: string;
  name: string;
  /** 后端返回的状态原值；未返回时留空 */
  status?: string;
  /** 宿主自己核实过的状态用的展示文案，缺省时原样显示 status */
  statusLabel?: string;
  /** 普通说明文本 */
  text?: string;
  /** 等宽展示的测量值 */
  details: string[];
}

const CORE_COMPONENT_KEYS = ['panel', 'database', 'rest', 'mcp', 'federation'] as const;

function extractTransportWarning(status: PanelStatus | undefined): string | null {
  const warning = status?.transport?.warning;
  if (typeof warning === 'string' && warning.trim() !== '') {
    return warning.trim();
  }
  if (warning === true) {
    return '后端报告当前为明文传输：登录凭据与接口数据在传输中未加密。非回环部署建议改用 HTTPS 或置于反向代理之后。';
  }
  return null;
}

/** 接线链只消费接口与会话的真实返回值，顺序即框架的依赖顺序 */
function buildChain(status: PanelStatus | undefined, session: SessionUser): ChainNode[] {
  const components = status?.components ?? {};
  const tools = components.mcp?.tools ?? [];

  return [
    {
      key: 'panel',
      name: '面板进程',
      status: components.panel?.status,
      details: [`版本 ${statusText(components.panel?.version ?? status?.version)}`],
    },
    {
      key: 'database',
      name: '数据库',
      status: components.database?.status,
      text: '状态由面板进程自报，浏览器不直连数据库。',
      details: [],
    },
    {
      key: 'session',
      name: '浏览器会话',
      status: 'ok',
      statusLabel: '已登录',
      text: '已通过 /api/v1/auth/session 校验',
      details: [`${session.username} · ${roleLabel(session.role)}`],
    },
    {
      key: 'rest',
      name: 'REST 适配器',
      status: components.rest?.status,
      text: '本页数据即由该接口返回。',
      details: ['GET /api/v1/status'],
    },
    {
      key: 'mcp',
      name: 'MCP 服务',
      status: components.mcp?.status,
      details: [
        components.mcp?.endpoint ?? '端点未返回',
        tools.length > 0 ? `工具 ${tools.join('、')}` : '工具未返回',
      ],
    },
    {
      key: 'federation',
      name: '前端 Remote',
      status: components.federation?.status,
      text: '实际挂载结果见下方 Dashboard 插槽。',
      details: [
        components.federation?.remoteId ?? 'ID 未返回',
        components.federation?.endpoint ?? '入口未返回',
      ],
    },
  ];
}

function formatTime(value: number): string {
  return new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
}

export function DashboardPage() {
  const { state: sessionState } = useSession();
  const { status, phase, error, updatedAt, reload } = useStatus();
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const user = sessionState.user;

  const chain = useMemo(
    () => (status === undefined || user === undefined ? [] : buildChain(status, user)),
    [status, user],
  );

  const readiness = useMemo(() => {
    const components = status?.components;
    if (components === undefined) {
      return { ready: 0, total: CORE_COMPONENT_KEYS.length, percent: 0 };
    }
    const ready = CORE_COMPONENT_KEYS.filter((key) => {
      const value = components[key]?.status?.toLowerCase();
      return value === 'ok' || value === 'ready';
    }).length;
    return {
      ready,
      total: CORE_COMPONENT_KEYS.length,
      percent: Math.round((ready / CORE_COMPONENT_KEYS.length) * 100),
    };
  }, [status]);

  const timelineData = useMemo(
    () =>
      chain.map((node) => ({
        type: timelineTone(node.status),
        content: (
          <div className={styles.node}>
            <div className={styles.nodeHead}>
              <span className={styles.nodeName}>{node.name}</span>
              <Tag size="small" color={statusTone(node.status)}>
                {node.statusLabel ?? statusText(node.status)}
              </Tag>
            </div>
            {node.text === undefined ? null : <span className={styles.nodeText}>{node.text}</span>}
            {node.details.length === 0 ? null : (
              <div className={styles.nodeMeta}>
                {node.details.map((detail) => (
                  <span key={detail} className={`${styles.nodeChip} ${styles.mono}`}>
                    {detail}
                  </span>
                ))}
              </div>
            )}
          </div>
        ),
      })),
    [chain],
  );

  const readyTag =
    status?.ready === true ? (
      <Tag size="small" color="green">
        就绪
      </Tag>
    ) : status?.ready === false ? (
      <Tag size="small" color="amber">
        未就绪
      </Tag>
    ) : (
      <Tag size="small" color="grey">
        未返回
      </Tag>
    );

  const transportWarning = extractTransportWarning(status);
  const httpsState = status?.transport?.https;
  const mcpTools = status?.components?.mcp?.tools ?? [];
  const rawJson = useMemo(
    () => (status === undefined ? '' : JSON.stringify(status, null, 2)),
    [status],
  );

  const facts = [
    { key: '面板版本', value: <span className={styles.mono}>{statusText(status?.version)}</span> },
    { key: '整体就绪', value: readyTag },
    {
      key: '传输协议',
      value:
        httpsState === true ? (
          <Tag size="small" color="green">
            HTTPS
          </Tag>
        ) : httpsState === false ? (
          <Tag size="small" color={transportWarning === null ? 'grey' : 'amber'}>
            HTTP
          </Tag>
        ) : (
          <Tag size="small" color="grey">
            未返回
          </Tag>
        ),
    },
    {
      key: '前端运行时',
      value: <span className={styles.mono}>{`React ${reactVersion} · Semi ${SEMI_UI_VERSION}`}</span>,
    },
    { key: '宿主插槽协议', value: <span className={styles.mono}>{HOST_PROTOCOL_VERSION}</span> },
    {
      key: 'MCP 端点',
      value: <span className={styles.mono}>{status?.components?.mcp?.endpoint ?? '未返回'}</span>,
    },
    {
      key: 'MCP 工具',
      value:
        mcpTools.length > 0 ? (
          mcpTools.map((tool) => (
            <span key={tool} className={`${styles.nodeChip} ${styles.mono}`}>
              {tool}
            </span>
          ))
        ) : (
          <span className={styles.metaText}>未返回</span>
        ),
    },
    {
      key: 'Remote 声明',
      value: <span className={styles.mono}>{status?.components?.federation?.remoteId ?? '未返回'}</span>,
    },
    {
      key: 'Remote 入口',
      value: <span className={styles.mono}>{status?.components?.federation?.endpoint ?? '未返回'}</span>,
    },
  ];

  const loadingFirst = phase === 'loading' && status === undefined;

  const handleCopyJson = async () => {
    if (rawJson === '') {
      return;
    }
    setCopyNotice(await copyWithNotice(rawJson, '原始状态 JSON', null));
  };

  return (
    <div className={styles.page}>
      <PageHeader
        title="框架概览"
        icon={<IconHome />}
        badge={readyTag}
        description={
          <>
            数值直接取自 <span className={styles.mono}>GET /api/v1/status</span>{' '}
            与会话接口。接口未返回的字段如实显示「未返回」，不使用替代值填充。
          </>
        }
        actions={
          <Button icon={<IconRefresh />} loading={phase === 'loading'} onClick={reload}>
            刷新状态
          </Button>
        }
      />

      {error === undefined ? null : (
        <div className={styles.section}>
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title={status === undefined ? '读取框架状态失败' : '刷新框架状态失败'}
            description={`${error}${status === undefined ? '。' : `；当前展示的是 ${updatedAt === undefined ? '上一次' : formatTime(updatedAt)} 读取的结果。`}`}
          />
          <div className={styles.actions}>
            <Button icon={<IconRefresh />} loading={phase === 'loading'} onClick={reload}>
              重试
            </Button>
          </div>
        </div>
      )}

      {transportWarning === null ? null : (
        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="当前连接为明文 HTTP"
          description={transportWarning}
        />
      )}

      <section className={styles.kpiGrid} aria-label="核心运行指标">
        <article className={styles.kpiCard}>
          <div className={styles.kpiHead}>
            <span className={styles.kpiLabel}>面板版本</span>
            <span className={`${styles.kpiIcon} ${styles.kpiIconPrimary}`} aria-hidden="true">
              <IconServer />
            </span>
          </div>
          <div className={styles.kpiValue}>
            <span className={styles.mono}>{status?.version ? `v${status.version}` : '未返回'}</span>
            {readyTag}
          </div>
          <p className={styles.kpiSub}>
            {updatedAt === undefined ? '尚未完成首次同步' : `最后同步于 ${formatTime(updatedAt)}`}
          </p>
        </article>

        <article className={styles.kpiCard}>
          <div className={styles.kpiHead}>
            <span className={styles.kpiLabel}>核心组件就绪</span>
            <span
              className={`${styles.kpiIcon} ${
                readiness.ready === readiness.total ? styles.kpiIconSuccess : styles.kpiIconWarning
              }`}
              aria-hidden="true"
            >
              <IconCheckList />
            </span>
          </div>
          <div className={styles.kpiValue}>
            <span className={styles.mono}>{`${readiness.ready} / ${readiness.total}`}</span>
            <span className={styles.metaText}>{`${readiness.percent}%`}</span>
          </div>
          <Progress
            className={styles.kpiProgress}
            percent={readiness.percent}
            stroke={
              readiness.ready === readiness.total
                ? 'var(--semi-color-success)'
                : 'var(--semi-color-warning)'
            }
            showInfo={false}
            aria-label="核心组件就绪比例"
          />
        </article>

        <article className={styles.kpiCard}>
          <div className={styles.kpiHead}>
            <span className={styles.kpiLabel}>传输安全</span>
            <span
              className={`${styles.kpiIcon} ${
                httpsState === true ? styles.kpiIconSuccess : styles.kpiIconWarning
              }`}
              aria-hidden="true"
            >
              <IconShield />
            </span>
          </div>
          <div className={styles.kpiValue}>
            <span>{httpsState === true ? 'HTTPS' : httpsState === false ? 'HTTP' : '未返回'}</span>
            {httpsState === false ? (
              <Tag size="small" color={transportWarning === null ? 'grey' : 'amber'}>
                {transportWarning === null ? '本机明文' : '明文告警'}
              </Tag>
            ) : httpsState === true ? (
              <Tag size="small" color="green">
                TLS 加密
              </Tag>
            ) : null}
          </div>
          <p className={styles.kpiSub}>
            <span className={styles.mono}>{window.location.host}</span>
          </p>
        </article>

        <article className={styles.kpiCard}>
          <div className={styles.kpiHead}>
            <span className={styles.kpiLabel}>当前会话</span>
            <span className={styles.kpiIcon} aria-hidden="true">
              <IconUser />
            </span>
          </div>
          <div className={styles.kpiValue}>
            <span>{user?.username ?? '—'}</span>
            {user === undefined ? null : (
              <Tag size="small" color={user.role === 'admin' ? 'blue' : 'grey'}>
                {roleLabel(user.role)}
              </Tag>
            )}
          </div>
          <p className={styles.kpiSub}>HttpOnly Cookie 持久会话 · 协议 {HOST_PROTOCOL_VERSION}</p>
        </article>
      </section>

      <div className={styles.grid} aria-busy={loadingFirst}>
        <Card className={styles.card} title="服务接线链" headerExtraContent={readyTag}>
          <Skeleton loading={loadingFirst} active placeholder={<Skeleton.Paragraph rows={8} />}>
            {chain.length === 0 ? (
              <div className={styles.emptyBlock}>
                <Empty
                  title="没有可展示的接线数据"
                  description="接口响应里没有 components 字段。可展开页面底部的原始响应，确认后端实际返回了什么。"
                />
              </div>
            ) : (
              <Timeline className={styles.chain} dataSource={timelineData} aria-label="框架接线链" />
            )}
          </Skeleton>
        </Card>

        <Card
          className={styles.card}
          title="框架运行事实"
          headerExtraContent={
            <Typography.Text type="secondary" size="small" className={styles.mono}>
              {updatedAt === undefined ? '尚未读取' : `读取于 ${formatTime(updatedAt)}`}
            </Typography.Text>
          }
        >
          <Skeleton loading={loadingFirst} active placeholder={<Skeleton.Paragraph rows={8} />}>
            <div className={styles.factGrid}>
              {facts.map((fact) => (
                <div key={fact.key} className={styles.factRow}>
                  <span className={styles.factKey}>{fact.key}</span>
                  <div className={styles.factVal}>{fact.value}</div>
                </div>
              ))}
            </div>
          </Skeleton>
        </Card>
      </div>

      <SlotPanel slot="dashboard" title="Dashboard 插槽" />

      <details className={styles.details}>
        <summary>原始响应 JSON（诊断用）</summary>
        <div className={styles.detailsBody}>
          <div className={styles.detailsBar}>
            <span className={styles.metaText} role="status" aria-live="polite">
              {copyNotice ?? 'GET /api/v1/status 原始返回快照'}
            </span>
            <Button
              size="small"
              theme="borderless"
              icon={copyNotice?.includes('已复制') ? <IconTick /> : <IconCopy />}
              disabled={rawJson === ''}
              onClick={handleCopyJson}
            >
              复制 JSON
            </Button>
          </div>
          <pre className={styles.rawPre}>
            {status === undefined ? '尚无成功响应；失败原因见页面上方提示。' : rawJson}
          </pre>
        </div>
      </details>
    </div>
  );
}
