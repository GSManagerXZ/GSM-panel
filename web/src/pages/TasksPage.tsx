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
import { IconEyeOpened, IconOrderedList, IconRefresh } from '@douyinfe/semi-icons';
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

  const effectiveScope: TaskScope = isAdmin ? scope : 'mine';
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

  const pageCounts = useMemo(() => {
    let active = 0;
    let succeeded = 0;
    let abnormal = 0;
    for (const item of tasks) {
      if (item.status === 'queued' || item.status === 'running') {
        active += 1;
      } else if (item.status === 'succeeded') {
        succeeded += 1;
      } else if (item.status === 'failed' || item.status === 'interrupted') {
        abnormal += 1;
      }
    }
    return { total: tasks.length, active, succeeded, abnormal };
  }, [tasks]);

  const handleScopeChange = (next: TaskScope) => {
    setScope(next);
    setCursor(undefined);
    setDetail(null);
  };

  const showOwner = effectiveScope === 'all';

  const columns = useMemo(
    () => [
      {
        title: '任务',
        dataIndex: 'title',
        render: (_value: unknown, record: TaskSummary) => (
          <div className={styles.stackTight} title={taskTitleText(record)}>
            <Typography.Text strong className={`${styles.cellWrap} ${styles.clampTwo}`}>
              {taskTitleText(record)}
            </Typography.Text>
            <span className={styles.metaText}>
              <span className={`${styles.userIdTag} ${styles.mono}`} title={`任务编号 ${record.id}`}>
                #{record.id}
              </span>
              {' '}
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
        width: 100,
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
        width: 160,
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
                  <span className={`${styles.userIdTag} ${styles.mono}`} title={`账号编号 ${record.ownerId}`}>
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
        width: 190,
        render: (_value: unknown, record: TaskSummary) => (
          <span className={`${styles.mono} ${styles.nowrap}`} title={record.updatedAt}>
            {formatUtc(record.updatedAt)}
          </span>
        ),
      },
      {
        title: '说明',
        dataIndex: 'message',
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
        width: 90,
        render: (_value: unknown, record: TaskSummary) => (
          <Button
            theme="borderless"
            size="small"
            icon={<IconEyeOpened />}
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
    ? '面板异步任务的运行记录，按编号降序、UTC 时间展示。默认仅看本人任务，可切换至全部账号。'
    : '面板异步任务的运行记录，按编号降序、UTC 时间展示。这里仅列出本人创建的任务。';

  return (
    <div className={styles.page}>
      <PageHeader
        title="任务中心"
        icon={<IconOrderedList />}
        badge={
          <Tag size="small" type="ghost" color="grey">
            {effectiveScope === 'all' ? '全部账号' : '本人任务'}
          </Tag>
        }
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

      {firstLoadFailed ? null : (
        <section className={styles.tableCard} aria-label="任务列表">
          <div className={styles.tableCardHead}>
            <div className={styles.toolbarGroup}>
              {isAdmin ? (
                <RadioGroup
                  type="button"
                  value={scope}
                  aria-label="任务查看范围"
                  onChange={(event) => handleScopeChange(event.target.value as TaskScope)}
                >
                  <Radio value="mine">我的任务</Radio>
                  <Radio value="all">全部任务</Radio>
                </RadioGroup>
              ) : (
                <span className={styles.metaText}>仅显示本人任务</span>
              )}
              {page === undefined ? null : (
                <div className={styles.summaryRow}>
                  <span className={styles.summaryChip}>
                    本页 <b>{pageCounts.total}</b> 条
                  </span>
                  {pageCounts.active > 0 ? (
                    <span className={styles.summaryChip}>
                      进行中 <b>{pageCounts.active}</b>
                    </span>
                  ) : null}
                  {pageCounts.abnormal > 0 ? (
                    <span className={styles.summaryChip}>
                      异常 <b>{pageCounts.abnormal}</b>
                    </span>
                  ) : null}
                </div>
              )}
            </div>
            <span className={styles.metaText}>按编号降序 · 每页 {TASK_PAGE_LIMIT} 条</span>
          </div>

          <div className={styles.tableCardBody}>
            {firstLoading ? (
              <div className={styles.skeletonBox} style={{ border: 0, borderRadius: 0 }}>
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
                empty={<Empty title="暂无异步任务" description={emptyText} />}
              />
            )}
          </div>

          {page === undefined ? null : (
            <div className={styles.tableCardFooter}>
              <span className={styles.metaText}>
                {nextBefore === undefined ? '已到末页' : '还有更早的任务记录'}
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
          )}
        </section>
      )}

      <TaskDetailModal task={detail} onClose={() => setDetail(null)} />
    </div>
  );
}
