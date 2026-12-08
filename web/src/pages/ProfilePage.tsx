import { useCallback, useMemo, useRef, useState } from 'react';
import {
  Avatar,
  Banner,
  Button,
  Card,
  Empty,
  Input,
  Skeleton,
  Table,
  Tag,
  Toast,
} from '@douyinfe/semi-ui';
import { IconCopy, IconIdCard, IconPlus, IconRefresh } from '@douyinfe/semi-icons';
import { adminApi, PAGE_LIMIT, type APIKeySummary, type CreatedAPIKey } from '../api/admin';
import { PageHeader } from '../components/PageHeader';
import { RestApiPanel } from '../components/RestApiPanel';
import { AuditTable } from '../components/AuditTable';
import { AuditDetailModal } from '../components/AuditDetailModal';
import { useSession } from '../auth/SessionProvider';
import { useApiResource } from '../hooks/useApiResource';
import { copyWithNotice } from '../lib/clipboard';
import { formatUtc, messageOf } from '../lib/format';
import { roleLabel } from '../status/labels';
import styles from './page.module.css';

const KEY_NAME_MAX = 64;
const MCP_HEADER_SAMPLE = 'Authorization: Bearer <API_KEY>';

function initialOf(username: string): string {
  const trimmed = username.trim();
  return trimmed === '' ? 'U' : trimmed.slice(0, 1).toUpperCase();
}

/**
 * 个人中心：本人账号、活动记录、API Key 与 MCP 连接信息。
 * 明文密钥只保存在本组件内存里，离开页面即销毁；不写 localStorage、不放进 URL。
 */
export function ProfilePage() {
  const { state: sessionState } = useSession();
  const user = sessionState.user;

  const [keyName, setKeyName] = useState('');
  const [issuing, setIssuing] = useState(false);
  const [issueFailure, setIssueFailure] = useState<string | null>(null);
  const [issued, setIssued] = useState<CreatedAPIKey | null>(null);
  const [keyNotice, setKeyNotice] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [revokingID, setRevokingID] = useState<string | null>(null);
  const [revokeFailure, setRevokeFailure] = useState<string | null>(null);

  const [auditCursor, setAuditCursor] = useState<number | undefined>(undefined);
  const [detailID, setDetailID] = useState<number | null>(null);

  const [mcpNotice, setMcpNotice] = useState<string | null>(null);
  const endpointRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const keyRef = useRef<HTMLDivElement | null>(null);

  const loadKeys = useCallback(() => adminApi.listKeys(), []);
  const keysResource = useApiResource(loadKeys);
  const keys = keysResource.data?.items ?? [];

  const loadAudit = useCallback(() => adminApi.listMyAudit(auditCursor), [auditCursor]);
  const auditKey = `self|${auditCursor ?? ''}`;
  const auditResource = useApiResource(loadAudit, auditKey);
  const auditPage = auditResource.dataKey === auditKey ? auditResource.data : undefined;
  const auditEntries = auditPage?.items ?? [];
  const auditNextBefore = auditPage?.nextBefore;

  const endpoint = `${window.location.origin}/mcp`;

  const copyWithFallback = async (
    text: string,
    label: string,
    node: HTMLElement | null,
    setNotice: (notice: string) => void,
  ) => {
    setNotice(await copyWithNotice(text, label, node));
  };

  const issueKey = async () => {
    const name = keyName.trim();
    if (name === '') {
      setIssueFailure('请先填写 Key 名称。');
      return;
    }
    if (name.length > KEY_NAME_MAX) {
      setIssueFailure(`Key 名称最多 ${KEY_NAME_MAX} 个字符。`);
      return;
    }

    setIssuing(true);
    setIssueFailure(null);
    setKeyNotice(null);
    try {
      const created = await adminApi.createKey(name);
      setIssued(created);
      setKeyName('');
      Toast.success({ content: `已签发 API Key「${created.name}」，密钥只显示这一次`, duration: 3.5 });
      keysResource.reload();
    } catch (error: unknown) {
      setIssueFailure(
        `签发 Key 失败：${messageOf(error)}。已刷新列表，请核对是否已出现新 Key；若已创建，明文无法再次查看，请撤销后重新签发。没有自动重试。`,
      );
      keysResource.reload();
    } finally {
      setIssuing(false);
    }
  };

  const revokeKey = async (keyID: string) => {
    setRevokingID(keyID);
    setRevokeFailure(null);
    setKeyNotice(null);
    try {
      await adminApi.revokeKey(keyID);
      Toast.success({ content: 'API Key 已撤销', duration: 2.5 });
      setConfirmRevoke(null);
      keysResource.reload();
    } catch (error: unknown) {
      setRevokeFailure(`撤销 Key 失败：${messageOf(error)}。已刷新列表，请核对当前状态；没有自动重试。`);
      setConfirmRevoke(null);
      keysResource.reload();
    } finally {
      setRevokingID(null);
    }
  };

  const keyColumns = useMemo(
    () => [
      {
        title: '名称',
        dataIndex: 'name',
        render: (_value: unknown, record: APIKeySummary) => (
          <span className={styles.cellWrap}>{record.name}</span>
        ),
      },
      {
        title: '创建时间（UTC）',
        dataIndex: 'createdAt',
        width: 210,
        render: (_value: unknown, record: APIKeySummary) => (
          <span className={`${styles.mono} ${styles.nowrap}`}>{formatUtc(record.createdAt)}</span>
        ),
      },
      {
        title: '状态',
        dataIndex: 'revoked',
        width: 110,
        render: (_value: unknown, record: APIKeySummary) =>
          record.revoked ? (
            <Tag size="small" color="grey">
              已撤销
            </Tag>
          ) : (
            <Tag size="small" color="green">
              有效
            </Tag>
          ),
      },
      {
        title: '操作',
        width: 190,
        render: (_value: unknown, record: APIKeySummary) => {
          if (record.revoked) {
            return <span className={styles.metaText}>不可恢复</span>;
          }
          if (confirmRevoke === record.id) {
            return (
              <div className={styles.rowActions}>
                <Button
                  theme="borderless"
                  size="small"
                  type="danger"
                  loading={revokingID === record.id}
                  onClick={() => revokeKey(record.id)}
                  aria-label={`确认撤销 Key ${record.name}`}
                >
                  确认撤销
                </Button>
                <Button
                  theme="borderless"
                  size="small"
                  onClick={() => setConfirmRevoke(null)}
                  aria-label="取消撤销"
                >
                  取消
                </Button>
              </div>
            );
          }
          return (
            <Button
              theme="borderless"
              size="small"
              type="danger"
              onClick={() => setConfirmRevoke(record.id)}
              aria-label={`撤销 Key ${record.name}`}
            >
              撤销
            </Button>
          );
        },
      },
    ],
    [confirmRevoke, revokingID],
  );

  if (user === undefined) {
    return null;
  }

  const keysFirstLoading = keysResource.error === undefined && keysResource.data === undefined;
  const auditFirstLoading = auditResource.error === undefined && auditPage === undefined;
  const keysFirstLoadFailed = keysResource.error !== undefined && keysResource.data === undefined;
  const auditFirstLoadFailed = auditResource.error !== undefined && auditPage === undefined;

  return (
    <div className={styles.page}>
      <PageHeader
        title="个人中心"
        icon={<IconIdCard />}
        badge={
          <Tag size="small" color={user.role === 'admin' ? 'blue' : 'grey'}>
            {roleLabel(user.role)}
          </Tag>
        }
        description="查看本人账号、API Key、MCP / REST 对接凭证与活动记录。明文密钥仅在签发瞬间显示一次，不落盘浏览器存储。"
      />

      <div className={styles.gridTwo}>
        <Card className={styles.card} title="账号身份">
          <div className={styles.profileIdentity}>
            <Avatar size="default" color={user.role === 'admin' ? 'blue' : 'grey'}>
              {initialOf(user.username)}
            </Avatar>
            <div className={styles.profileMeta}>
              <div className={styles.profileNameRow}>
                <span className={styles.profileName}>{user.username}</span>
                <Tag size="small" color={user.role === 'admin' ? 'blue' : 'grey'}>
                  {roleLabel(user.role)}
                </Tag>
              </div>
              <span className={styles.metaText}>浏览器 HttpOnly Cookie 持久会话</span>
            </div>
          </div>

          <div className={styles.factGrid} style={{ marginBottom: 12 }}>
            <div className={styles.factRow}>
              <span className={styles.factKey}>用户名</span>
              <span className={styles.factVal}>{user.username}</span>
            </div>
            <div className={styles.factRow}>
              <span className={styles.factKey}>所属角色</span>
              <span className={styles.factVal}>{roleLabel(user.role)}</span>
            </div>
            <div className={styles.factRow}>
              <span className={styles.factKey}>会话方式</span>
              <span className={styles.factVal}>浏览器 Cookie 会话</span>
            </div>
          </div>

          <p className={styles.note}>
            角色与账号状态由服务端校验；这里不提供改密、改角色或删除账号。退出登录会撤销当前浏览器会话。
          </p>
        </Card>

        <Card
          className={styles.card}
          title="MCP 连接"
          headerExtraContent={
            <Tag size="small" type="ghost" color="grey">
              Streamable HTTP
            </Tag>
          }
        >
          <p className={styles.sectionHint}>
            当前访问：{window.location.protocol === 'https:' ? 'HTTPS' : 'HTTP'} · MCP 传输：Streamable HTTP
          </p>
          <div className={styles.codeGroup}>
            <div className={styles.codeRow}>
              <span className={styles.codeLabel}>地址</span>
              <div className={styles.codeBox} ref={endpointRef}>
                <code>{endpoint}</code>
              </div>
              <Button
                size="small"
                icon={<IconCopy />}
                aria-label="复制 MCP 地址"
                onClick={() => copyWithFallback(endpoint, 'MCP 地址', endpointRef.current, setMcpNotice)}
              >
                复制
              </Button>
            </div>
            <div className={styles.codeRow}>
              <span className={styles.codeLabel}>请求头</span>
              <div className={styles.codeBox} ref={headerRef}>
                <code>{MCP_HEADER_SAMPLE}</code>
              </div>
              <Button
                size="small"
                icon={<IconCopy />}
                aria-label="复制 Authorization 请求头示例"
                onClick={() =>
                  copyWithFallback(MCP_HEADER_SAMPLE, '请求头示例', headerRef.current, setMcpNotice)
                }
              >
                复制
              </Button>
            </div>
          </div>
          <p className={styles.downloadStatus} role="status" aria-live="polite">
            {mcpNotice ?? '请求头里的 <API_KEY> 是占位符，请替换为签发的密钥；不要把密钥粘贴到 URL 或共享给他人。'}
          </p>
          <p className={styles.note} style={{ marginTop: 6 }}>
            面板 MCP 使用 Streamable HTTP，只读工具 get_panel_version；账号、审计和日志端点不注册为 MCP
            工具。MCP 与 REST 对接共用同一把 API Key，撤销后两边立即失效。
          </p>
        </Card>
      </div>

      <RestApiPanel />

      <Card
        className={styles.card}
        title="API Key"
        headerExtraContent={
          <Button
            theme="borderless"
            type="tertiary"
            size="small"
            icon={<IconRefresh />}
            loading={keysResource.phase === 'loading'}
            onClick={keysResource.reload}
          >
            刷新
          </Button>
        }
      >
        <div className={styles.keyIssueRow}>
          <Input
            aria-label="新 API Key 的名称"
            placeholder={`Key 名称（1–${KEY_NAME_MAX} 个字符）`}
            maxLength={KEY_NAME_MAX}
            spellCheck={false}
            value={keyName}
            onChange={setKeyName}
            onEnterPress={issueKey}
          />
          <Button
            theme="solid"
            type="primary"
            icon={<IconPlus />}
            loading={issuing}
            onClick={issueKey}
          >
            签发 Key
          </Button>
        </div>

        {issueFailure === null ? null : (
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            className={styles.dialogBanner}
            description={issueFailure}
          />
        )}

        {issued === null ? null : (
          <section className={styles.oneTimeKey} aria-label="新签发的 API Key">
            <div className={styles.oneTimeHead}>
              <Tag size="small" color="amber">
                仅显示一次
              </Tag>
              <span className={styles.metaText}>{issued.name}</span>
            </div>
            <div className={styles.codeBox} ref={keyRef}>
              <code className={styles.keyCode}>{issued.key}</code>
            </div>
            <div className={styles.actions}>
              <Button
                size="small"
                icon={<IconCopy />}
                onClick={() => copyWithFallback(issued.key, ' API Key', keyRef.current, setKeyNotice)}
              >
                复制密钥
              </Button>
              <span role="status" aria-live="polite" className={styles.metaText}>
                {keyNotice ?? ''}
              </span>
              <Button
                size="small"
                theme="borderless"
                onClick={() => {
                  setIssued(null);
                  setKeyNotice(null);
                }}
              >
                关闭并清除
              </Button>
            </div>
            <p className={styles.note}>
              离开本页或再次签发后会清除这段明文；服务端只保存哈希，之后无法再次查看。
            </p>
          </section>
        )}

        {revokeFailure === null ? null : (
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            className={styles.dialogBanner}
            description={revokeFailure}
          />
        )}

        {keysResource.error === undefined ? null : (
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            title="读取 Key 列表失败"
            description={`${keysResource.error}${keysResource.data === undefined ? '' : '；当前显示上一次成功读取的结果。'}`}
          />
        )}

        {keysFirstLoadFailed ? null : keysFirstLoading ? (
          <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
        ) : (
          <div className={styles.tableWrap}>
            <Table
              className={styles.table}
              dataSource={keys}
              columns={keyColumns}
              rowKey="id"
              loading={keysResource.phase === 'loading'}
              pagination={false}
              empty={
                <Empty
                  title="还没有 API Key"
                  description="签发后可用于 REST 与 MCP；列表只显示编号、名称、创建时间和撤销状态。"
                />
              }
            />
          </div>
        )}
        <p className={styles.note} style={{ marginTop: 10 }}>
          撤销后该 Key 立即失效，不能恢复；浏览器会话不受影响。列表永远不返回明文或哈希。
        </p>
      </Card>

      <Card
        className={styles.card}
        title="我的活动"
        headerExtraContent={
          <Button
            theme="borderless"
            type="tertiary"
            size="small"
            icon={<IconRefresh />}
            loading={auditResource.phase === 'loading'}
            onClick={auditResource.reload}
          >
            刷新
          </Button>
        }
      >
        {auditResource.error === undefined ? null : (
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            title="读取本人活动失败"
            description={`${auditResource.error}${auditPage === undefined ? '' : '；当前显示该页码上一次成功读取的结果，可刷新重试。'}`}
            className={styles.dialogBanner}
          />
        )}

        {auditFirstLoadFailed ? (
          <div className={styles.actions}>
            <Button icon={<IconRefresh />} onClick={auditResource.reload}>
              重试当前读取
            </Button>
            {auditCursor === undefined ? null : (
              <Button theme="borderless" onClick={() => setAuditCursor(undefined)}>
                回到最新
              </Button>
            )}
          </div>
        ) : null}

        {auditFirstLoadFailed ? null : auditFirstLoading ? (
          <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
        ) : (
          <AuditTable
            items={auditEntries}
            loading={auditResource.phase === 'loading'}
            showActor={false}
            emptyText="当前账号还没有审计记录。这里只显示与本人账号关联的操作，未认证请求不归给本人。"
            onOpenDetail={setDetailID}
          />
        )}

        {auditFirstLoadFailed ? null : (
          <div className={styles.pager} style={{ marginTop: 12 }}>
            <span className={styles.metaText}>
              {auditNextBefore === undefined ? '已到末页' : '还有更早的记录'}；每次 {PAGE_LIMIT} 条
            </span>
            <div className={styles.actions}>
              {auditNextBefore === undefined ? null : (
                <Button size="small" onClick={() => setAuditCursor(auditNextBefore)}>
                  下一页
                </Button>
              )}
              {auditCursor === undefined ? null : (
                <Button size="small" theme="borderless" onClick={() => setAuditCursor(undefined)}>
                  回到最新
                </Button>
              )}
            </div>
          </div>
        )}
      </Card>

      <AuditDetailModal auditID={detailID} variant="self" onClose={() => setDetailID(null)} />
    </div>
  );
}
