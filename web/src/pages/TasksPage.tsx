import { useMemo } from 'react';
import {
  Button,
  Empty,
  Progress,
  Radio,
  RadioGroup,
  Table,
  Tag,
  Typography,
} from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import type { TaskScope, TaskSummary } from '../api/tasks';
import { PageHeader } from '../components/PageHeader';
import { StatusDot } from '../components/StatusDot';
import { InlineNotice } from '../components/InlineNotice';
import { formatBytes, formatChinaTime } from '../lib/format';
import {
  isTaskNodeUnresponsive,
  NODE_UNRESPONSIVE_TEXT,
  taskErrorMeta,
  taskProgressIndeterminate,
  taskProgressStroke,
  taskProgressView,
  taskStatusMeta,
  taskTitleText,
  taskTypeLabel,
  taskTypeText,
} from '../lib/tasks';
import { useAsyncTasks } from '../tasks/AsyncTasksProvider';
import styles from './page.module.css';

/**
 * 异步任务完整视图（兼容直接访问 #/tasks）；与左上角右侧边栏抽屉共享同一实时数据源。
 */
export function TasksPage() {
  const {
    tasks,
    nextBefore,
    scope,
    canSwitchScope,
    error,
    refreshing,
    loadingMore,
    setScope,
    refresh,
    loadMore,
    openDrawer,
    openTaskDetail,
  } = useAsyncTasks();

  const showOwner = scope === 'all';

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
              <span title={taskTypeText(record)}>{taskTypeLabel(record.type)}</span>
            </span>
          </div>
        ),
      },
      {
        title: '状态',
        dataIndex: 'status',
        width: 112,
        render: (_value: unknown, record: TaskSummary) => {
          const meta = taskStatusMeta(record.status);
          return (
            <span className={styles.statusInline}>
              <StatusDot tone={meta.tone} pulse={record.status === 'running'} />
              <Tag size="small" type="light" color={meta.tone}>
                {meta.label}
              </Tag>
            </span>
          );
        },
      },
      {
        title: '进度',
        dataIndex: 'progress',
        width: 150,
        render: (_value: unknown, record: TaskSummary) => {
          const { percent } = taskProgressView(record, formatBytes);
          const nodeUnresponsive = isTaskNodeUnresponsive(record);
          const indeterminate = taskProgressIndeterminate(record, percent);
          if (nodeUnresponsive) {
            return (
              <div className={styles.stackTight}>
                <Progress
                  indeterminate
                  stroke={taskProgressStroke(record.status)}
                  aria-label={`任务 #${record.id} 节点无响应，暂时无法取得最新进度`}
                />
                <Typography.Text type="warning" size="small">
                  {NODE_UNRESPONSIVE_TEXT}
                </Typography.Text>
              </div>
            );
          }
          return indeterminate ? (
            <Progress
              indeterminate
              stroke={taskProgressStroke(record.status)}
              aria-label={`任务 #${record.id} 进度（后台未提供可信字节进度）`}
            />
          ) : percent === undefined ? (
            <Typography.Text type="secondary">未提供</Typography.Text>
          ) : (
            <Progress
              percent={percent}
              stroke={taskProgressStroke(record.status)}
              showInfo
              aria-label={`任务 #${record.id} 的进度`}
            />
          );
        },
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
        title: '更新时间（北京时间）',
        dataIndex: 'updatedAt',
        width: 190,
        render: (_value: unknown, record: TaskSummary) => (
          <span className={styles.mono}>{formatChinaTime(record.updatedAt)}</span>
        ),
      },
      {
        title: '说明',
        dataIndex: 'message',
        render: (_value: unknown, record: TaskSummary) => {
          const err = record.error.trim();
          const { message: msg } = taskProgressView(record, formatBytes);
          const errMeta = taskErrorMeta(record.status);
          const nodeUnresponsive = isTaskNodeUnresponsive(record);
          return (
            <div className={styles.stackTight}>
              {err === '' ? null : (
                <Typography.Text
                  type={errMeta.warning ? 'warning' : 'danger'}
                  className={`${styles.cellWrap} ${styles.clampTwo}`}
                >
                  {err}
                </Typography.Text>
              )}
              {msg === '' ? null : (
                <Typography.Text type="secondary" className={`${styles.cellWrap} ${styles.clampTwo}`}>
                  {nodeUnresponsive ? `最后已知：${msg}` : msg}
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
            type="primary"
            aria-label={`查看任务 #${record.id} 的详情`}
            onClick={() => openTaskDetail(record)}
          >
            详情
          </Button>
        ),
      },
    ],
    [showOwner, openTaskDetail],
  );

  return (
    <div className={styles.page}>
      <PageHeader
        title="异步任务"
        guideId="tasks"
        badge={<span className={styles.countBadge}>已加载 {tasks.length} 条</span>}
        description="查看异步任务的进度与结果。"
        actions={
          <div className={styles.actions}>
            <Button theme="light" onClick={openDrawer}>
              右侧边栏查看
            </Button>
            <Button icon={<IconRefresh />} loading={refreshing} onClick={() => void refresh()}>
              刷新
            </Button>
          </div>
        }
      />

      {error === null ? null : (
        <InlineNotice type="danger" title="异步任务状态同步异常" description={error} />
      )}

      <section className={styles.tableCard} aria-label="异步任务列表">
        <div className={styles.tableCardHeader}>
          {canSwitchScope ? (
            <RadioGroup
              type="button"
              buttonSize="small"
              value={scope}
              aria-label="任务查看范围"
              onChange={(event) => setScope(event.target.value as TaskScope)}
            >
              <Radio value="mine">我的任务</Radio>
              <Radio value="all">全部任务</Radio>
            </RadioGroup>
          ) : (
            <span className={styles.metaText}>仅显示本人创建的任务</span>
          )}
          <span className={styles.metaText}>按编号降序 · 实时更新</span>
        </div>
        <div className={styles.tableCardBody}>
          <Table
            className={
              tasks.length > 0
                ? `${styles.table} ${showOwner ? styles.tableMin980 : styles.tableMin880}`
                : styles.table
            }
            dataSource={tasks}
            columns={columns}
            rowKey="id"
            loading={refreshing}
            pagination={false}
            empty={
              <div className={styles.emptyBlock}>
                <Empty
                  title="没有异步任务"
                  description="提交实例操作、文件任务或升级后会自动出现在这里。"
                />
              </div>
            }
          />
        </div>
        <div className={styles.tableCardFooter}>
          <span className={styles.metaText}>
            {nextBefore === undefined ? '已到末页' : '还有更早的任务'}
          </span>
          {nextBefore === undefined ? null : (
            <Button size="small" loading={loadingMore} onClick={() => void loadMore()}>
              加载更多
            </Button>
          )}
        </div>
      </section>
    </div>
  );
}
