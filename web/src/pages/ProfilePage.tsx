import { useCallback, useMemo, useRef, useState } from 'react';
import {
  Button,
  Card,
  Empty,
  Input,
  Skeleton,
  Switch,
  Table,
  Tag,
  Toast,
} from '@douyinfe/semi-ui';
import { IconArrowRight, IconCode, IconCopy, IconPlus, IconRefresh } from '@douyinfe/semi-icons';
import { adminApi, PAGE_LIMIT, type APIKeySummary, type CreatedAPIKey } from '../api/admin';
import { PageHeader } from '../components/PageHeader';
import { StatusDot } from '../components/StatusDot';
import { InlineNotice } from '../components/InlineNotice';
import { ToastNotice } from '../components/ToastNotice';
import { AuditTable } from '../components/AuditTable';
import { AuditDetailModal } from '../components/AuditDetailModal';
import { useSession } from '../auth/SessionProvider';
import { useApiResource } from '../hooks/useApiResource';
import { copyWithNotice } from '../lib/clipboard';
import { formatChinaTime, messageOf } from '../lib/format';
import type { PanelRoute } from '../routes';
import { roleLabel } from '../status/labels';
import { PageBackgroundCard } from './profile/PageBackgroundCard';
import { PasswordCard } from './profile/PasswordCard';
import { RevokeSessionsCard } from './profile/RevokeSessionsCard';
import styles from './page.module.css';

const KEY_NAME_MAX = 64;

interface ProfilePageProps {
  onNavigate: (route: PanelRoute) => void;
}

/**
 * 个人中心：本人账号、AI 助手常驻入口、API 与 MCP 对接快捷卡（一键前往 #/api）、API Key 管理与本人活动记录。
 * 明文密钥只保存在本组件内存里，离开页面即销毁；不写 localStorage、不放进 URL。
 */
export function ProfilePage({ onNavigate }: ProfilePageProps) {
  const { state: sessionState, setAssistantDockVisible } = useSession();
  const user = sessionState.user;

  const [keyName, setKeyName] = useState('');
  const [issuing, setIssuing] = useState(false);
  const [issueFailure, setIssueFailure] = useState<string | null>(null);
  const [issued, setIssued] = useState<CreatedAPIKey | null>(null);
  const [keyNotice, setKeyNotice] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [revokingID, setRevokingID] = useState<string | null>(null);
  const [revokeFailure, setRevokeFailure] = useState<string | null>(null);
  const [assistantDockSaving, setAssistantDockSaving] = useState(false);
  const [assistantDockError, setAssistantDockError] = useState<string | null>(null);

  const [auditCursor, setAuditCursor] = useState<number | undefined>(undefined);
  const [detailID, setDetailID] = useState<number | null>(null);

  const [endpointNotice, setEndpointNotice] = useState<string | null>(null);
  const restEndpointRef = useRef<HTMLDivElement | null>(null);
  const mcpEndpointRef = useRef<HTMLDivElement | null>(null);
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

  const restBaseURL = `${window.location.origin}/api/v1`;
  const mcpEndpoint = `${window.location.origin}/mcp`;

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
        `签发 Key 失败：${messageOf(error)}。已刷新列表；如已创建，请撤销后重新签发。`,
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

  const updateAssistantDockVisibility = async (visible: boolean) => {
    if (assistantDockSaving) return;
    setAssistantDockSaving(true);
    setAssistantDockError(null);
    try {
      const saved = await setAssistantDockVisible(visible);
      Toast.success({
        content: saved ? '已开启右下角 AI 助手入口' : '已关闭右下角 AI 助手入口',
        duration: 2.5,
      });
    } catch (error: unknown) {
      setAssistantDockError(
        `保存 AI 助手入口设置失败：${messageOf(error)}。开关继续显示面板已确认的状态，请刷新后重试。`,
      );
    } finally {
      setAssistantDockSaving(false);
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
        title: '创建时间（北京时间）',
        dataIndex: 'createdAt',
        width: 190,
        render: (_value: unknown, record: APIKeySummary) => (
          <span className={styles.monoNowrap}>{formatChinaTime(record.createdAt)}</span>
        ),
      },
      {
        title: '状态',
        dataIndex: 'revoked',
        width: 112,
        render: (_value: unknown, record: APIKeySummary) =>
          record.revoked ? (
            <span className={styles.statusInline}>
              <StatusDot tone="grey" />
              <Tag size="small" type="light" color="grey">
                已撤销
              </Tag>
            </span>
          ) : (
            <span className={styles.statusInline}>
              <StatusDot tone="green" />
              <Tag size="small" type="light" color="green">
                有效
              </Tag>
            </span>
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
  const assistantDockVisible = user.assistantDockVisible !== false;

  return (
    <div className={styles.page}>
      <PageHeader
        title="个人中心"
        guideId="accounts-and-audit"
        badge={
          <Tag size="small" type="light" color={user.role === 'admin' ? 'blue' : 'grey'}>
            {roleLabel(user.role)}
          </Tag>
        }
        description="账号信息、重置密码、设备会话、页面背景、AI 助手入口、API Key 与对接入口。"
        help="明文密钥仅在签发成功时显示一次。"
      />

      <div className={styles.gridTwo}>
        <Card className={styles.card} title="账号信息">
          <div className={styles.factGrid}>
            <div className={styles.factCell}>
              <span className={styles.factKey}>用户名</span>
              <span className={styles.factVal}>{user.username}</span>
            </div>
            <div className={styles.factCell}>
              <span className={styles.factKey}>用户组</span>
              <span className={styles.factVal}>{roleLabel(user.role)}</span>
            </div>
            <div className={`${styles.factCell} ${styles.factCellWide}`}>
              <span className={styles.factKey}>当前会话方式</span>
              <span className={styles.factVal}>
                浏览器 Cookie 会话 · {window.location.protocol === 'https:' ? 'HTTPS' : 'HTTP'}
              </span>
            </div>
          </div>
          <p className={styles.note} style={{ marginTop: 12 }}>
            角色与账号状态由服务端校验；这里不提供改角色或删除账号。退出登录只撤销当前浏览器会话；重置密码或撤销所有设备会话会退出该账号的全部浏览器会话。
          </p>
        </Card>

        <Card
          className={styles.card}
          title="REST API 与 MCP 对接"
          headerExtraContent={
            <Tag size="small" type="ghost" color="grey">
              OpenAPI 3.1
            </Tag>
          }
        >
          <p className={styles.sectionHint}>
            REST 与 MCP（Streamable HTTP）共用下方签发的同一把 API Key，撤销后两边立即失效。
          </p>
          <div className={styles.codeRow}>
            <span className={styles.codeLabel}>REST</span>
            <div className={styles.codeBox} ref={restEndpointRef}>
              <code translate="no">{restBaseURL}</code>
            </div>
            <Button
              size="small"
              icon={<IconCopy />}
              aria-label="复制 REST 基地址"
              onClick={() =>
                copyWithFallback(restBaseURL, 'REST 基地址', restEndpointRef.current, setEndpointNotice)
              }
            >
              复制
            </Button>
          </div>
          <div className={styles.codeRow}>
            <span className={styles.codeLabel}>MCP</span>
            <div className={styles.codeBox} ref={mcpEndpointRef}>
              <code translate="no">{mcpEndpoint}</code>
            </div>
            <Button
              size="small"
              icon={<IconCopy />}
              aria-label="复制 MCP 端点地址"
              onClick={() =>
                copyWithFallback(mcpEndpoint, 'MCP 端点', mcpEndpointRef.current, setEndpointNotice)
              }
            >
              复制
            </Button>
          </div>
          <p className={styles.downloadStatus} role="status" aria-live="polite">
            {endpointNotice ?? '完整调用示例、鉴权说明与 OpenAPI 3.1 只读文档请在独立 API 接口页查看。'}
          </p>
          <div className={styles.apiCardFooter}>
            <span className={styles.metaText}>包含 curl 示例与可搜索接口文档</span>
            <Button
              type="primary"
              theme="light"
              icon={<IconCode />}
              iconPosition="left"
              onClick={() => onNavigate('api')}
            >
              查看 API 接口与文档
              <IconArrowRight size="small" style={{ marginLeft: 4 }} aria-hidden="true" />
            </Button>
          </div>
        </Card>
      </div>

      <PasswordCard />

      <RevokeSessionsCard />

      <PageBackgroundCard />

      <Card className={styles.card} title="AI 助手">
        <div className={styles.assistantSettingRow}>
          <div className={styles.assistantSettingCopy}>
            <span className={styles.assistantSettingTitle}>右下角常驻入口</span>
            <p className={styles.note}>
              默认开启。关闭后右下角不再显示常驻的 AI 助手；已保存的模型配置、历史对话、专用 MCP Key 和已提交任务不受影响，可随时重新开启。
            </p>
          </div>
          <div className={styles.assistantSettingControl}>
            <span className={styles.metaText} role="status" aria-live="polite">
              {assistantDockVisible ? '已开启' : '已关闭'}
            </span>
            <Switch
              checked={assistantDockVisible}
              loading={assistantDockSaving}
              onChange={(checked) => {
                void updateAssistantDockVisibility(checked);
              }}
              aria-label="显示右下角 AI 助手常驻入口"
            />
          </div>
        </div>
        {assistantDockError === null ? null : (
          <InlineNotice
            type="danger"
            title="保存 AI 助手入口设置失败"
            description={assistantDockError}
            onClose={() => setAssistantDockError(null)}
          />
        )}
      </Card>

      <Card
        className={styles.card}
        title="API Key 管理"
        headerExtraContent={
          <Button
            theme="borderless"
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
            placeholder={`输入 Key 名称（1–${KEY_NAME_MAX} 个字符），例如 CI 同步脚本`}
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
          <ToastNotice
            type="danger"
            description={issueFailure}
            onClose={() => setIssueFailure(null)}
          />
        )}

        {issued === null ? null : (
          <section className={styles.oneTimeKey} aria-label="新签发的 API Key">
            <div className={styles.oneTimeHead}>
              <Tag size="small" type="light" color="amber">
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
                theme="solid"
                type="primary"
                icon={<IconCopy />}
                onClick={() => copyWithFallback(issued.key, 'API Key', keyRef.current, setKeyNotice)}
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
          <ToastNotice
            type="danger"
            description={revokeFailure}
            onClose={() => setRevokeFailure(null)}
          />
        )}

        {keysResource.error === undefined ? null : (
          <InlineNotice
            type="danger"
            title="读取 Key 列表失败"
            description={`${keysResource.error}${keysResource.data === undefined ? '' : '；当前显示上一次成功读取的结果。'}`}
          />
        )}

        {keysFirstLoadFailed ? null : keysFirstLoading ? (
          <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
        ) : (
          <div className={styles.tableStandalone}>
            <div className={styles.tableCardBody}>
              <Table
                className={
                  keys.length > 0 ? `${styles.table} ${styles.tableMin640}` : styles.table
                }
                dataSource={keys}
                columns={keyColumns}
                rowKey="id"
                loading={keysResource.phase === 'loading'}
                pagination={false}
                empty={
                  <div className={styles.emptyBlock}>
                    <Empty
                      title="还没有 API Key"
                      description="签发后可用于 REST 与 MCP；列表只显示编号、名称、创建时间和撤销状态。"
                    />
                  </div>
                }
              />
            </div>
          </div>
        )}
        <p className={styles.note} style={{ marginTop: 12 }}>
          撤销后该 Key 立即失效，不能恢复；浏览器会话不受影响。列表永远不返回明文或哈希。
        </p>
      </Card>

      <Card
        className={styles.card}
        title="我的活动"
        headerExtraContent={
          <Button
            theme="borderless"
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
          <InlineNotice
            type="danger"
            title="读取本人活动失败"
            description={`${auditResource.error}${auditPage === undefined ? '' : '；当前显示该页码上一次成功读取的结果，可刷新重试。'}`}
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
            embedded
            emptyText="当前账号暂无审计记录；仅显示与本人关联的操作。"
            onOpenDetail={setDetailID}
          />
        )}

        {auditFirstLoadFailed ? null : (
          <div className={styles.pager}>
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
