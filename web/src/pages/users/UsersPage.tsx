import { useCallback, useMemo, useState } from 'react';
import {
  Button,
  Empty,
  Radio,
  RadioGroup,
  Skeleton,
  Table,
  Tag,
  Typography,
} from '@douyinfe/semi-ui';
import { IconPlus, IconRefresh } from '@douyinfe/semi-icons';
import { PAGE_LIMIT, adminApi, type UserSummary } from '../../api/admin';
import { PageHeader } from '../../components/PageHeader';
import { StatusDot } from '../../components/StatusDot';
import { InlineNotice } from '../../components/InlineNotice';
import { ToastNotice } from '../../components/ToastNotice';
import { useSession } from '../../auth/SessionProvider';
import { useApiResource } from '../../hooks/useApiResource';
import { formatChinaTime } from '../../lib/format';
import { roleLabel } from '../../status/labels';
import { CreateUserDialog } from './CreateUserDialog';
import { ResetPasswordDialog } from './ResetPasswordDialog';
import { BanUserDialog, type BanMode } from './BanUserDialog';
import styles from '../page.module.css';

type RoleFilter = 'all' | 'admin' | 'user';

const ROLE_FILTER_LABEL: Record<RoleFilter, string> = {
  all: '全部',
  admin: '超级管理',
  user: '普通用户',
};

interface BanTarget {
  user: UserSummary;
  mode: BanMode;
}

const columnsBase = [
  {
    title: '用户名',
    dataIndex: 'username',
    width: 280,
    render: (_value: unknown, record: UserSummary) => (
      <span className={styles.userCell}>
        <span className={styles.mono} title={`账号编号 ${record.id}`}>
          #{record.id}
        </span>
        <Typography.Text strong ellipsis={{ showTooltip: true }} style={{ maxWidth: 200 }}>
          {record.username}
        </Typography.Text>
      </span>
    ),
  },
  {
    title: '用户组',
    dataIndex: 'role',
    width: 120,
    render: (_value: unknown, record: UserSummary) =>
      record.role === 'admin' ? (
        <Tag size="small" type="light" color={record.primaryAdmin ? 'amber' : 'blue'}>
          {record.primaryAdmin ? '首位管理员' : roleLabel(record.role)}
        </Tag>
      ) : record.role === 'user' ? (
        <Tag size="small" type="light" color="grey">
          {roleLabel(record.role)}
        </Tag>
      ) : (
        <Tag size="small" type="light" color="grey">
          {record.role}
        </Tag>
      ),
  },
  {
    title: '创建时间（北京时间）',
    dataIndex: 'createdAt',
    width: 190,
    render: (_value: unknown, record: UserSummary) => (
      <span className={styles.monoNowrap} title={record.createdAt}>
        {formatChinaTime(record.createdAt)}
      </span>
    ),
  },
  {
    title: '状态',
    dataIndex: 'banned',
    width: 112,
    render: (_value: unknown, record: UserSummary) =>
      record.banned ? (
        <span className={styles.statusInline}>
          <StatusDot tone="red" />
          <Tag size="small" type="light" color="red">
            已封禁
          </Tag>
        </span>
      ) : (
        <span className={styles.statusInline}>
          <StatusDot tone="green" />
          <Tag size="small" type="light" color="green">
            正常
          </Tag>
        </span>
      ),
  },
];

/** 账号管理：首位管理员可管理其他管理员；后续管理员可管理其他管理员和普通用户；首位管理员与本人不可管理 */
export function UsersPage() {
  const { state: sessionState } = useSession();
  const currentUsername = sessionState.user?.username;
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all');
  const [cursor, setCursor] = useState<number | undefined>(undefined);
  const [createOpen, setCreateOpen] = useState(false);
  const [resetTarget, setResetTarget] = useState<UserSummary | null>(null);
  const [banTarget, setBanTarget] = useState<BanTarget | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const queryKey = `${roleFilter}|${cursor ?? ''}`;
  const load = useCallback(
    () =>
      adminApi.listUsers({
        role: roleFilter === 'all' ? undefined : roleFilter,
        before: cursor,
        limit: PAGE_LIMIT,
      }),
    [roleFilter, cursor],
  );
  const resource = useApiResource(load, queryKey);
  const page = resource.dataKey === queryKey ? resource.data : undefined;
  const users = page?.items ?? [];
  const nextBefore = page?.nextBefore;

  const refresh = useCallback(() => {
    setNotice(null);
    resource.reload();
  }, [resource]);

  const handleRoleChange = (next: RoleFilter) => {
    setRoleFilter(next);
    setCursor(undefined);
  };

  /** 结果不确定或已失败：关闭弹层、刷新列表，让管理员按真实状态核对 */
  const reconcile = (message: string) => {
    setCreateOpen(false);
    setResetTarget(null);
    setBanTarget(null);
    setNotice(message);
    resource.reload();
  };

  const handleCreated = (created: UserSummary) => {
    setCreateOpen(false);
    const hiddenByFilter = roleFilter !== 'all' && roleFilter !== created.role;
    if (hiddenByFilter) {
      setRoleFilter('all');
    }
    if (hiddenByFilter || cursor !== undefined) {
      setCursor(undefined);
      return;
    }
    resource.reload();
  };

  const columns = useMemo(
    () => [
      ...columnsBase,
      {
        title: '操作',
        width: 220,
        render: (_value: unknown, record: UserSummary) => {
          if (record.username === currentUsername) {
            return (
              <Typography.Text type="secondary" size="small">
                当前登录账号，请在个人中心管理
              </Typography.Text>
            );
          }
          if (record.primaryAdmin) {
            return (
              <Typography.Text type="secondary" size="small">
                首位管理员不可被管理
              </Typography.Text>
            );
          }
          return (
            <div className={styles.rowActions}>
              <Button
                theme="borderless"
                size="small"
                onClick={() => setResetTarget(record)}
                aria-label={`重置 ${record.username} 的密码`}
              >
                重置密码
              </Button>
              {record.banned ? (
                <Button
                  theme="borderless"
                  size="small"
                  type="primary"
                  onClick={() => setBanTarget({ user: record, mode: 'unban' })}
                  aria-label={`解除 ${record.username} 的封禁`}
                >
                  解禁
                </Button>
              ) : (
                <Button
                  theme="borderless"
                  size="small"
                  type="danger"
                  onClick={() => setBanTarget({ user: record, mode: 'ban' })}
                  aria-label={`封禁 ${record.username}`}
                >
                  封禁
                </Button>
              )}
            </div>
          );
        },
      },
    ],
    [currentUsername],
  );

  const emptyText =
    roleFilter === 'all'
      ? '还没有可显示的账号；用「创建账号」可新建超级管理或普通用户。'
      : `当前没有「${ROLE_FILTER_LABEL[roleFilter]}」组的账号。`;
  const firstLoadFailed = resource.error !== undefined && page === undefined;
  const firstLoading = !firstLoadFailed && page === undefined;

  return (
    <div className={styles.page}>
      <PageHeader
        title="用户管理"
        guideId="accounts-and-audit"
        badge={page === undefined ? null : <span className={styles.countBadge}>本页 {users.length} 个账号</span>}
        description="管理账号、角色、密码与封禁状态。"
        help="首位管理员具有最高权限，不能被其他管理员封禁、解禁或重置密码；后续管理员可管理其他管理员和普通用户。封禁会撤销该账号的会话与 API Key，解禁后需重新登录并签发。"
        actions={
          <>
            <Button icon={<IconRefresh />} loading={resource.phase === 'loading'} onClick={refresh}>
              刷新
            </Button>
            <Button icon={<IconPlus />} theme="solid" type="primary" onClick={() => setCreateOpen(true)}>
              创建账号
            </Button>
          </>
        }
      />

      {notice === null ? null : (
        <ToastNotice
          type="warning"
          description={notice}
          onClose={() => setNotice(null)}
        />
      )}

      {resource.error === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取账号列表失败"
          description={`${resource.error}${page === undefined ? '' : '；当前显示该筛选与页码上一次成功读取的结果，可刷新重试。'}`}
        />
      )}

      {firstLoadFailed ? (
        <div className={styles.actions}>
          <Button icon={<IconRefresh />} onClick={resource.reload}>
            重试当前读取
          </Button>
          {cursor === undefined ? null : (
            <Button theme="borderless" onClick={() => setCursor(undefined)}>
              回到最新
            </Button>
          )}
        </div>
      ) : null}

      {firstLoadFailed ? null : firstLoading ? (
        <div className={styles.skeletonBox}>
          <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
        </div>
      ) : (
        <section className={styles.tableCard} aria-label="用户账号表">
          <div className={styles.tableCardHeader}>
            <RadioGroup
              type="button"
              buttonSize="small"
              value={roleFilter}
              aria-label="按固定用户组筛选"
              onChange={(event) => handleRoleChange(event.target.value as RoleFilter)}
            >
              <Radio value="all">全部</Radio>
              <Radio value="admin">超级管理</Radio>
              <Radio value="user">普通用户</Radio>
            </RadioGroup>
            <span className={styles.metaText}>按 ID 降序 · 每次 {PAGE_LIMIT} 条</span>
          </div>
          <div className={styles.tableCardBody}>
            <Table
              className={
                users.length > 0 ? `${styles.table} ${styles.tableMin760}` : styles.table
              }
              dataSource={users}
              columns={columns}
              rowKey="id"
              loading={resource.phase === 'loading'}
              pagination={false}
              empty={
                <div className={styles.emptyBlock}>
                  <Empty title="没有账号" description={emptyText} />
                </div>
              }
            />
          </div>
          <div className={styles.tableCardFooter}>
            <span className={styles.metaText}>
              {nextBefore === undefined ? '已到末页' : '还有更早的账号'}
            </span>
            <div className={styles.actions}>
              {nextBefore === undefined ? null : (
                <Button size="small" onClick={() => setCursor(nextBefore)}>
                  下一页
                </Button>
              )}
              {cursor === undefined ? null : (
                <Button size="small" theme="borderless" onClick={() => setCursor(undefined)}>
                  回到最新
                </Button>
              )}
            </div>
          </div>
        </section>
      )}

      <CreateUserDialog
        visible={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={handleCreated}
        onUncertain={reconcile}
      />
      <ResetPasswordDialog
        target={resetTarget}
        onClose={() => setResetTarget(null)}
        onDone={() => {
          setResetTarget(null);
          resource.reload();
        }}
        onUncertain={reconcile}
      />
      <BanUserDialog
        target={banTarget?.user ?? null}
        mode={banTarget?.mode ?? 'ban'}
        onClose={() => setBanTarget(null)}
        onDone={() => {
          setBanTarget(null);
          resource.reload();
        }}
        onUncertain={reconcile}
      />
    </div>
  );
}
