import { useCallback, useMemo, useState } from 'react';
import { Banner, Button, Empty, Radio, RadioGroup, Skeleton, Table, Tag, Typography } from '@douyinfe/semi-ui';
import { IconPlus, IconRefresh } from '@douyinfe/semi-icons';
import { PAGE_LIMIT, adminApi, type UserSummary } from '../../api/admin';
import { PageHeader } from '../../components/PageHeader';
import { useApiResource } from '../../hooks/useApiResource';
import { formatUtc } from '../../lib/format';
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
        <Tag size="small" color="blue">
          {roleLabel(record.role)}
        </Tag>
      ) : record.role === 'user' ? (
        <Tag size="small" color="grey">
          {roleLabel(record.role)}
        </Tag>
      ) : (
        <Tag size="small" color="grey">
          {record.role}
        </Tag>
      ),
  },
  {
    title: '创建时间（UTC）',
    dataIndex: 'createdAt',
    width: 180,
    render: (_value: unknown, record: UserSummary) => (
      <span className={styles.mono} title={record.createdAt}>
        {formatUtc(record.createdAt)}
      </span>
    ),
  },
  {
    title: '状态',
    dataIndex: 'banned',
    width: 96,
    render: (_value: unknown, record: UserSummary) =>
      record.banned ? (
        <Tag size="small" color="red">
          已封禁
        </Tag>
      ) : (
        <Tag size="small" color="green">
          正常
        </Tag>
      ),
  },
];

/** 账号管理：固定两个用户组；只对普通用户开放重置密码、封禁与解禁 */
export function UsersPage() {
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
  // 只有与当前筛选/游标匹配的数据才能展示并继续分页；失败后保留的旧页不冒充新查询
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

  /**
   * 新账号按 ID 降序排在最新一页；当前筛选或页码会把它挡住时，
   * 回到「全部」和第一页，避免创建成功却看不到。切到「全部」而不是新账号所在的组，
   * 是为了连续创建两种用户组时都不再被当前筛选挡住。
   * 筛选或页码变化会换掉查询标识，useApiResource 自行重读，这里不再重复 reload。
   */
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
        width: 240,
        render: (_value: unknown, record: UserSummary) => {
          if (record.role !== 'user') {
            return (
              <Typography.Text type="secondary" size="small">
                仅普通用户可管理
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
    [],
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
        description="账号只分「超级管理」与「普通用户」两个固定组；用户名前的 #编号 可直接填入「操作审计」的用户 ID 筛选。封禁或重置密码只作用于普通用户；封禁会同时撤销该账号的浏览器会话与 API Key，解禁不会恢复旧凭据。"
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
        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          description={notice}
          onClose={() => setNotice(null)}
        />
      )}

      {resource.error === undefined ? null : (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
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

      <div className={styles.toolbar}>
        <div className={styles.filterField}>
          <span className={styles.filterLabel}>用户组</span>
          <RadioGroup
            type="button"
            value={roleFilter}
            aria-label="按固定用户组筛选"
            onChange={(event) => handleRoleChange(event.target.value as RoleFilter)}
          >
            <Radio value="all">全部</Radio>
            <Radio value="admin">超级管理</Radio>
            <Radio value="user">普通用户</Radio>
          </RadioGroup>
        </div>
        <span className={styles.metaText}>按 ID 降序；每次 {PAGE_LIMIT} 条</span>
      </div>

      {firstLoadFailed ? null : firstLoading ? (
        <div className={styles.skeletonBox}>
          <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
        </div>
      ) : (
        <Table
          className={styles.table}
          dataSource={users}
          columns={columns}
          rowKey="id"
          loading={resource.phase === 'loading'}
          pagination={false}
          scroll={{ x: 940 }}
          empty={<Empty title="没有账号" description={emptyText} />}
        />
      )}

      {firstLoadFailed ? null : (
        <div className={styles.pager}>
          <span className={styles.metaText}>
            {nextBefore === undefined ? '已到末页' : '还有更早的账号'}
          </span>
          <div className={styles.actions}>
            {nextBefore === undefined ? null : (
              <Button onClick={() => setCursor(nextBefore)}>下一页</Button>
            )}
            {cursor === undefined ? null : (
              <Button theme="borderless" onClick={() => setCursor(undefined)}>
                回到最新
              </Button>
            )}
          </div>
        </div>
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
