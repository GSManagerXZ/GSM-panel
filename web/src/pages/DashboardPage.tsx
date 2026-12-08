import { useMemo, useRef, useState, version as reactVersion } from 'react';
import { Banner, Button, Card, Empty, Skeleton, Tag, Timeline, Typography } from '@douyinfe/semi-ui';
import { IconCopy, IconRefresh } from '@douyinfe/semi-icons';
import { useSession } from '../auth/SessionProvider';
import { useStatus } from '../status/StatusProvider';
import { roleLabel, statusText, statusTone, timelineTone } from '../status/labels';
import { HOST_PROTOCOL_VERSION, type PanelStatus, type SessionUser } from '../federation/contract';
import { SEMI_UI_VERSION } from '../federation/versions';
import { PageHeader } from '../components/PageHeader';
import { SlotPanel } from '../components/SlotPanel';
import { StatusDot } from '../components/StatusDot';
import { copyWithNotice } from '../lib/clipboard';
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
  const user = sessionState.user;
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const rawPreRef = useRef<HTMLPreElement | null>(null);

  const chain = useMemo(
    () => (status === undefined || user === undefined ? [] : buildChain(status, user)),
    [status, user],
  );

  const componentSummary = useMemo(() => {
    const entries = Object.values(status?.components ?? {}).filter((entry) => entry !== undefined);
    const total = entries.length;
    const healthy = entries.filter((entry) => statusTone(entry?.status) === 'green').length;
    return { total, healthy };
  }, [status]);

  const timelineData = useMemo(
    () =>
      chain.map((node) => {
        const tone = statusTone(node.status);
        return {
          type: timelineTone(node.status),
          content: (
            <div className={styles.node}>
              <div className={styles.nodeHead}>
                <span className={styles.nodeName}>{node.name}</span>
                <span className={styles.statusInline}>
                  <StatusDot tone={tone} pulse={tone === 'green' && node.key === 'panel'} />
                  <Tag size="small" type="light" color={tone}>
                    {node.statusLabel ?? statusText(node.status)}
                  </Tag>
                </span>
              </div>
              {node.text === undefined ? null : <span className={styles.nodeText}>{node.text}</span>}
              {node.details.length === 0 ? null : (
                <div className={styles.nodeMeta}>
                  {node.details.map((detail) => (
                    <span key={detail} className={styles.metaChip}>
                      {detail}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ),
        };
      }),
    [chain],
  );

  const readyTone =
    status?.ready === true ? 'green' : status?.ready === false ? 'amber' : 'grey';
  const readyLabel =
    status?.ready === true ? '就绪' : status?.ready === false ? '未就绪' : '未返回';

  const readyTag = (
    <span className={styles.statusInline}>
      <StatusDot tone={readyTone} pulse={status?.ready === true} />
      <Tag size="small" type="light" color={readyTone}>
        {readyLabel}
      </Tag>
    </span>
  );

  const transportLabel =
    status?.transport?.https === true
      ? 'HTTPS'
      : status?.transport?.https === false
        ? 'HTTP'
        : '未返回';
  const transportTone =
    status?.transport?.https === true
      ? 'green'
      : status?.transport?.warning === true
        ? 'amber'
        : 'grey';

  const rawJson = useMemo(
    () =>
      status === undefined
        ? '尚无成功响应；失败原因见页面上方提示。'
        : JSON.stringify(status, null, 2),
    [status],
  );

  const handleCopyJson = async () => {
    if (status === undefined) {
      return;
    }
    setCopyNotice(await copyWithNotice(rawJson, '原始状态 JSON', rawPreRef.current));
  };

  const loadingFirst = phase === 'loading' && status === undefined;

  return (
    <div className={styles.page}>
      <PageHeader
        title="框架概览"
        badge={loadingFirst ? null : readyTag}
        description={
          <>
            数值直接取自 <span className={styles.mono}>GET /api/v1/status</span> 与会话接口。接口未返回的字段如实显示「未返回」，不使用占位估值填充。
          </>
        }
        actions={
          <Button
            theme="solid"
            type="primary"
            icon={<IconRefresh />}
            loading={phase === 'loading'}
            onClick={reload}
          >
            刷新状态
          </Button>
        }
      />

      {error === undefined ? null : (
        <div className={styles.stack}>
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
              重试读取
            </Button>
          </div>
        </div>
      )}

      {/* 真实数据 KPI 卡片条 */}
      <section className={styles.kpiGrid} aria-label="核心运行状态" aria-busy={loadingFirst}>
        <article className={styles.kpiCard}>
          <div className={styles.kpiLabelRow}>
            <span className={styles.kpiLabel}>面板就绪状态</span>
            <StatusDot tone={readyTone} pulse={status?.ready === true} />
          </div>
          <div className={styles.kpiValue}>{loadingFirst ? '—' : readyLabel}</div>
          <span className={`${styles.kpiSub} ${styles.mono}`}>
            面板版本 {statusText(status?.version)}
          </span>
        </article>

        <article className={styles.kpiCard}>
          <div className={styles.kpiLabelRow}>
            <span className={styles.kpiLabel}>核心组件健康</span>
            <StatusDot
              tone={
                componentSummary.total === 0
                  ? 'grey'
                  : componentSummary.healthy === componentSummary.total
                    ? 'green'
                    : 'amber'
              }
            />
          </div>
          <div className={styles.kpiValue}>
            {loadingFirst || componentSummary.total === 0
              ? '—'
              : `${componentSummary.healthy} / ${componentSummary.total}`}
          </div>
          <span className={styles.kpiSub}>
            {componentSummary.total === 0
              ? '等待 /api/v1/status 返回'
              : componentSummary.healthy === componentSummary.total
                ? '全部已回报组件正常'
                : '存在非正常或未返回状态组件'}
          </span>
        </article>

        <article className={styles.kpiCard}>
          <div className={styles.kpiLabelRow}>
            <span className={styles.kpiLabel}>传输与插槽协议</span>
            <StatusDot tone={transportTone} />
          </div>
          <div className={styles.kpiValue}>{loadingFirst ? '—' : transportLabel}</div>
          <span className={`${styles.kpiSub} ${styles.mono}`}>
            Host Protocol v{HOST_PROTOCOL_VERSION}
          </span>
        </article>

        <article className={styles.kpiCard}>
          <div className={styles.kpiLabelRow}>
            <span className={styles.kpiLabel}>当前会话身份</span>
            <Tag size="small" type="light" color={user?.role === 'admin' ? 'blue' : 'grey'}>
              {user === undefined ? '—' : roleLabel(user.role)}
            </Tag>
          </div>
          <div className={styles.kpiValue}>{user?.username ?? '—'}</div>
          <span className={`${styles.kpiSub} ${styles.mono}`}>
            {updatedAt === undefined ? '尚未读取状态' : `读取于 ${formatTime(updatedAt)}`}
          </span>
        </article>
      </section>

      {status?.transport?.warning === true ? (
        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          description="后端报告当前为明文传输：登录凭据与接口数据在传输中未加密。非回环部署建议改用 HTTPS 或置于反向代理之后。"
        />
      ) : null}

      <div className={styles.grid} aria-busy={loadingFirst}>
        <Card className={styles.card} title="架构接线链" headerExtraContent={readyTag}>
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
          title="运行事实"
          headerExtraContent={
            <Typography.Text type="secondary" size="small" className={styles.mono}>
              {updatedAt === undefined ? '尚未读取' : formatTime(updatedAt)}
            </Typography.Text>
          }
        >
          <Skeleton loading={loadingFirst} active placeholder={<Skeleton.Paragraph rows={7} />}>
            <div className={styles.factGrid}>
              <div className={styles.factCell}>
                <span className={styles.factKey}>面板版本</span>
                <span className={`${styles.factVal} ${styles.mono}`}>{statusText(status?.version)}</span>
              </div>
              <div className={styles.factCell}>
                <span className={styles.factKey}>传输通道</span>
                <span className={styles.factVal}>{transportLabel}</span>
              </div>
              <div className={styles.factCell}>
                <span className={styles.factKey}>宿主插槽协议</span>
                <span className={`${styles.factVal} ${styles.mono}`}>{HOST_PROTOCOL_VERSION}</span>
              </div>
              <div className={styles.factCell}>
                <span className={styles.factKey}>Remote 声明</span>
                <span className={`${styles.factVal} ${styles.mono}`}>
                  {status?.components?.federation?.remoteId ?? '未返回'}
                </span>
              </div>
              <div className={`${styles.factCell} ${styles.factCellWide}`}>
                <span className={styles.factKey}>前端运行时</span>
                <span className={`${styles.factVal} ${styles.mono}`}>
                  {`React ${reactVersion} · Semi Design ${SEMI_UI_VERSION}`}
                </span>
              </div>
              <div className={`${styles.factCell} ${styles.factCellWide}`}>
                <span className={styles.factKey}>Remote 入口</span>
                <span className={`${styles.factVal} ${styles.mono}`}>
                  {status?.components?.federation?.endpoint ?? '未返回'}
                </span>
              </div>
              <div className={`${styles.factCell} ${styles.factCellWide}`}>
                <span className={styles.factKey}>MCP 端点</span>
                <span className={`${styles.factVal} ${styles.mono}`}>
                  {status?.components?.mcp?.endpoint ?? '未返回'}
                </span>
              </div>
            </div>
          </Skeleton>
        </Card>
      </div>

      <SlotPanel slot="dashboard" title="Dashboard 插槽" />

      <details className={styles.details}>
        <summary>原始状态响应 JSON（诊断用）</summary>
        <div className={styles.detailsBody}>
          <div className={styles.detailsToolbar}>
            <span className={styles.metaText} role="status" aria-live="polite">
              {copyNotice ?? '完整保留 GET /api/v1/status 原始返回内容，便于排障核对。'}
            </span>
            <Button
              size="small"
              icon={<IconCopy />}
              disabled={status === undefined}
              onClick={() => void handleCopyJson()}
            >
              复制 JSON
            </Button>
          </div>
          <pre ref={rawPreRef} className={styles.rawPre}>
            {rawJson}
          </pre>
        </div>
      </details>
    </div>
  );
}
