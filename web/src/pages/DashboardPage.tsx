import { useMemo, version as reactVersion } from 'react';
import { Banner, Button, Card, Descriptions, Empty, Skeleton, Tag, Timeline, Typography } from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import { useSession } from '../auth/SessionProvider';
import { useStatus } from '../status/StatusProvider';
import { roleLabel, statusText, statusTone, timelineTone } from '../status/labels';
import { HOST_PROTOCOL_VERSION, type PanelStatus, type SessionUser } from '../federation/contract';
import { SEMI_UI_VERSION } from '../federation/versions';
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

  const chain = useMemo(
    () => (status === undefined || user === undefined ? [] : buildChain(status, user)),
    [status, user],
  );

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
                  <span key={detail} className={styles.mono}>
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

  const facts = [
    { key: '面板版本', value: <span className={styles.mono}>{statusText(status?.version)}</span> },
    { key: '整体就绪', value: readyTag },
    {
      key: '传输',
      value:
        status?.transport?.https === true ? 'HTTPS' : status?.transport?.https === false ? 'HTTP' : '未返回',
    },
    {
      key: '前端运行时',
      value: <span className={styles.mono}>{`React ${reactVersion} · Semi ${SEMI_UI_VERSION}`}</span>,
    },
    { key: '宿主插槽协议', value: <span className={styles.mono}>{HOST_PROTOCOL_VERSION}</span> },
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

  return (
    <div className={styles.page}>
      <div className={styles.head}>
        <div className={styles.headText}>
          <Typography.Title heading={3} component="h1" className={styles.title}>
            框架概览
          </Typography.Title>
          <p className={styles.lede}>
            数值直接取自 <span className={styles.mono}>GET /api/v1/status</span> 与会话接口。接口没返回的字段显示「未返回」，不用替代值填充。
          </p>
        </div>
        <div className={styles.actions}>
          <Button icon={<IconRefresh />} loading={phase === 'loading'} onClick={reload}>
            刷新状态
          </Button>
        </div>
      </div>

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

      <div className={styles.grid} aria-busy={loadingFirst}>
        <Card className={styles.card} title="接线链" headerExtraContent={readyTag}>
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
          title="框架事实"
          headerExtraContent={
            <Typography.Text type="secondary" size="small" className={styles.mono}>
              {updatedAt === undefined ? '尚未读取' : `读取于 ${formatTime(updatedAt)}`}
            </Typography.Text>
          }
        >
          <Skeleton loading={loadingFirst} active placeholder={<Skeleton.Paragraph rows={7} />}>
            <Descriptions align="left" data={facts} />
          </Skeleton>
        </Card>
      </div>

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

      <SlotPanel slot="dashboard" title="Dashboard 插槽" />

      <details className={styles.details}>
        <summary>原始响应（诊断用）</summary>
        <pre className={styles.rawPre}>
          {status === undefined ? '尚无成功响应；失败原因见页面上方提示。' : JSON.stringify(status, null, 2)}
        </pre>
      </details>
    </div>
  );
}
