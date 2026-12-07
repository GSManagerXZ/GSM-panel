import { useCallback, useMemo, useState } from 'react';
import {
  Banner,
  Button,
  Empty,
  Progress,
  Radio,
  RadioGroup,
  Skeleton,
  Table,
  Tag,
  Typography,
} from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import { TASK_PAGE_LIMIT, taskApi, type TaskScope, type TaskSummary } from '../api/tasks';
import { useSession } from '../auth/SessionProvider';
import { PageHeader } from '../components/PageHeader';
import { TaskDetailModal } from '../components/TaskDetailModal';
import { useApiResource } from '../hooks/useApiResource';
import { formatUtc } from '../lib/format';
import {
  taskErrorMeta,
  taskProgressPercent,
  taskProgressStroke,
  taskStatusMeta,
  taskTitleText,
  taskTypeText,
} from '../lib/tasks';
import styles from './page.module.css';

/**
 * 任务中心：面板异步任务的只读列表。
 * 普通账号只会按 scope=mine 查询；超级管理可在「我的任务」和「全部任务」之间切换，默认看自己。
 * 本轮没有公开的任务创建接口，页面不提供创建、重试或取消。
 */
export function TasksPage() {
  const { state: sessionState } = useSession();
  const isAdmin = sessionState.user?.role === 'admin';
  const [scope, setScope] = useState<TaskScope>('mine');
  const [cursor, setCursor] = useState<number | undefined>(undefined);
  const [detail, setDetail] = useState<TaskSummary | null>(null);

  // 普通账号永远按 mine 查询；切换控件对他们不渲染，服务端仍会再校验一次权限
  const effectiveScope: TaskScope = isAdmin ? scope : 'mine';
  // 查看范围与游标共同构成查询身份：失败后保留的旧页不能冒充新查询，也不能继续旧分页
  const queryKey = `${effectiveScope}|${cursor ?? ''}`;
  const load = useCallback(
    () => taskApi.listTasks({ scope: effectiveScope, before: cursor, limit: TASK_PAGE_LIMIT }),
    [effectiveScope, cursor],
  );
  const resource = useApiResource(load, queryKey);
  const page = resource.dataKey === queryKey ? resource.data : undefined;
  const tasks = page?.items ?? [];
  const nextBefore = page?.nextBefore;
  const firstLoadFailed = resource.error !== undefined && page === undefined;
  const firstLoading = !firstLoadFailed && page === undefined;

  const handleScopeChange = (next: TaskScope) => {
    setScope(next);
    setCursor(undefined);
    // 详情是上一范围里的快照，切换后不再保留
    setDetail(null);
  };

  const showOwner = effectiveScope === 'all';

  const columns = useMemo(
    () => [
      {
        title: '任务',
        dataIndex: 'title',
        width: 280,
        render: (_value: unknown, record: TaskSummary) => (
          <div className={styles.stackTight} title={taskTitleText(record)}>
            <Typography.Text strong className={`${styles.cellWrap} ${styles.clampTwo}`}>
              {taskTitleText(record)}
            </Typography.Text>
            <span className={styles.metaText}>
              <span className={styles.mono} title={`任务编号 ${record.id}`}>
                #{record.id}
              </span>
              {' · '}
              <span className={styles.mono} title="任务类型">
                {taskTypeText(record)}
              </span>
            </span>
          </div>
        ),
      },
      {
        title: '状态',
        dataIndex: 'status',
        width: 96,
        render: (_value: unknown, record: TaskSummary) => {
          const meta = taskStatusMeta(record.status);
          return (
            <Tag size="small" color={meta.tone}>
              {meta.label}
            </Tag>
          );
        },
      },
      {
        title: '进度',
        dataIndex: 'progress',
        width: 150,
        render: (_value: unknown, record: TaskSummary) => (
          <Progress
            percent={taskProgressPercent(record)}
            stroke={taskProgressStroke(record.status)}
            showInfo
            aria-label={`任务 #${record.id} 的进度`}
          />
        ),
      },
      ...(showOwner
        ? [
            {
              title: '创建者',
              dataIndex: 'username',
              width: 170,
              render: (_value: unknown, record: TaskSummary) => (
                <span className={styles.userCell}>
                  <span className={styles.mono} title={`账号编号 ${record.ownerId}`}>
                    #{record.ownerId}
                  </span>
                  <Typography.Text ellipsis={{ showTooltip: true }} style={{ maxWidth: 110 }}>
                    {record.username.trim() === '' ? '未返回用户名' : record.username}
                  </Typography.Text>
                </span>
              ),
            },
          ]
        : []),
      {
        title: '更新时间（UTC）',
        dataIndex: 'updatedAt',
        width: 180,
        render: (_value: unknown, record: TaskSummary) => (
          <span className={styles.mono} title={record.updatedAt}>
            {formatUtc(record.updatedAt)}
          </span>
        ),
      },
      {
        title: '说明',
        dataIndex: 'message',
        width: 240,
        render: (_value: unknown, record: TaskSummary) => {
          const error = record.error.trim();
          const message = record.message.trim();
          if (error === '' && message === '') {
            return (
              <Typography.Text type="secondary" size="small">
                —
              </Typography.Text>
            );
          }
          const errorTone = taskErrorMeta(record.status).warning ? 'warning' : 'danger';
          return (
            <div className={styles.stackTight}>
              {error === '' ? null : (
                <Typography.Text
                  type={errorTone}
                  size="small"
                  className={`${styles.cellWrap} ${styles.clampTwo}`}
                >
                  {error}
                </Typography.Text>
              )}
              {message === '' ? null : (
                <Typography.Text
                  type="secondary"
                  size="small"
                  className={`${styles.cellWrap} ${styles.clampTwo}`}
                >
                  {message}
                </Typography.Text>
              )}
            </div>
          );
        },
      },
      {
        title: '详情',
        width: 76,
        render: (_value: unknown, record: TaskSummary) => (
          <Button
            theme="borderless"
            size="small"
            aria-label={`查看任务 #${record.id} 的详情`}
            onClick={() => setDetail(record)}
          >
            详情
          </Button>
        ),
      },
    ],
    [showOwner],
  );

  const emptyText = showOwner
    ? '所有账号都还没有创建任务。面板功能提交异步任务后会出现在这里。'
    : '还没有你创建的任务。面板功能提交异步任务后会出现在这里。';

  const description = isAdmin
    ? '面板异步任务的记录，按编号降序，时间按 UTC 显示。默认只看你本人创建的任务，可切换到全部账号。'
    : '面板异步任务的记录，按编号降序，时间按 UTC 显示。这里只列出你本人创建的任务。';

  return (
    <div className={styles.page}>
      <PageHeader
        title="任务中心"
        description={description}
        actions={
          <Button icon={<IconRefresh />} loading={resource.phase === 'loading'} onClick={resource.reload}>
            刷新
          </Button>
        }
      />

      {resource.error === undefined ? null : (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          title="读取任务列表失败"
          description={`${resource.error}${page === undefined ? '' : '；当前显示的是这个查询上一次成功读取的结果，可刷新重试。'}`}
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
        {isAdmin ? (
          <div className={styles.filterField}>
            <span className={styles.filterLabel}>查看范围</span>
            <RadioGroup
              type="button"
              value={scope}
              aria-label="任务查看范围"
              onChange={(event) => handleScopeChange(event.target.value as TaskScope)}
            >
              <Radio value="mine">我的任务</Radio>
              <Radio value="all">全部任务</Radio>
            </RadioGroup>
          </div>
        ) : null}
        <span className={styles.metaText}>按编号降序 · 每次 {TASK_PAGE_LIMIT} 条</span>
      </div>

      {firstLoadFailed ? null : firstLoading ? (
        <div className={styles.skeletonBox}>
          <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
        </div>
      ) : (
        <Table
          className={styles.table}
          dataSource={tasks}
          columns={columns}
          rowKey="id"
          loading={resource.phase === 'loading'}
          pagination={false}
          scroll={{ x: showOwner ? 1192 : 1022 }}
          empty={<Empty title="没有任务" description={emptyText} />}
        />
      )}

      {page === undefined ? null : (
        <div className={styles.pager}>
          <span className={styles.metaText}>
            {nextBefore === undefined ? '已到末页' : '还有更早的任务'}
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

      <TaskDetailModal task={detail} onClose={() => setDetail(null)} />
    </div>
  );
}
