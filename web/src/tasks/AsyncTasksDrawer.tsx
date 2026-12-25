import { useMemo, useState, type ReactNode } from 'react';
import {
  Button,
  Empty,
  Progress,
  Radio,
  RadioGroup,
  SideSheet,
  Tag,
  Tooltip,
  Typography,
} from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconHourglass,
  IconRefresh,
  IconSpin,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import type { TaskScope, TaskSummary } from '../api/tasks';
import { StatusDot } from '../components/StatusDot';
import { DocsGuideButton } from '../components/docsGuide/DocsGuideButton';
import { formatBytes, formatChinaTime } from '../lib/format';
import {
  isActiveTaskStatus,
  isTaskNodeUnresponsive,
  NODE_UNRESPONSIVE_TEXT,
  taskProgressIndeterminate,
  taskProgressStroke,
  taskProgressView,
  taskStatusMeta,
  taskTitleText,
  taskTypeLabel,
} from '../lib/tasks';
import { useAsyncTasks, type TaskStreamState } from './AsyncTasksProvider';
import styles from './AsyncTasksDrawer.module.css';

type StatusFilter = 'all' | 'active' | 'failed';

function statusIcon(status: string): ReactNode {
  switch (status) {
    case 'running':
      return <IconSpin spin className={styles.iconRunning} aria-hidden="true" />;
    case 'queued':
      return <IconHourglass className={styles.iconQueued} aria-hidden="true" />;
    case 'succeeded':
      return <IconTickCircle className={styles.iconSuccess} aria-hidden="true" />;
    case 'failed':
      return <IconAlertCircle className={styles.iconDanger} aria-hidden="true" />;
    case 'interrupted':
      return <IconAlertTriangle className={styles.iconWarning} aria-hidden="true" />;
    default:
      return <IconHourglass className={styles.iconQueued} aria-hidden="true" />;
  }
}

function streamBadge(state: TaskStreamState): { tone: 'green' | 'amber' | 'red' | 'grey'; label: string } {
  switch (state) {
    case 'live':
      return { tone: 'green', label: '实时同步' };
    case 'connecting':
      return { tone: 'grey', label: '连接中' };
    case 'reconnecting':
      return { tone: 'amber', label: '重连中' };
    case 'error':
      return { tone: 'red', label: '已断开' };
  }
}

/**
 * 异步任务右侧抽屉：点击顶栏左上角「异步任务」打开，实时展示任务进度与终态。
 */
export function AsyncTasksDrawer() {
  const {
    tasks,
    nextBefore,
    scope,
    canSwitchScope,
    activeCount,
    streamState,
    error,
    refreshing,
    loadingMore,
    drawerOpen,
    closeDrawer,
    setScope,
    refresh,
    loadMore,
    openTaskDetail,
  } = useAsyncTasks();

  const [filter, setFilter] = useState<StatusFilter>('all');

  const visibleTasks = useMemo(() => {
    if (filter === 'active') {
      return tasks.filter((item) => isActiveTaskStatus(item.status));
    }
    if (filter === 'failed') {
      return tasks.filter((item) => item.status === 'failed' || item.status === 'interrupted');
    }
    return tasks;
  }, [tasks, filter]);

  const live = streamBadge(streamState);
  const showOwner = scope === 'all';

  return (
    <SideSheet
      placement="right"
      visible={drawerOpen}
      onCancel={closeDrawer}
      closeOnEsc
      mask
      maskClosable
      width="min(460px, 100vw)"
      className={styles.sheet}
      headerStyle={{ padding: '14px 18px', borderBottom: '1px solid var(--semi-color-border)' }}
      bodyStyle={{ padding: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
      title={
        <div className={styles.headerTitle}>
          <span className={styles.titleText}>异步任务</span>
          <DocsGuideButton articleId="tasks" variant="icon" tooltipZIndex={1100} />
          {activeCount > 0 ? (
            <Tag size="small" type="light" color="blue">
              {activeCount} 进行中
            </Tag>
          ) : null}
          <Tooltip content={`状态推送：${live.label}`} trigger="hover">
            <span className={styles.liveChip}>
              <StatusDot tone={live.tone} pulse={streamState === 'live' && activeCount > 0} />
              <span>{live.label}</span>
            </span>
          </Tooltip>
        </div>
      }
      footer={
        <div className={styles.footer}>
          <span className={styles.footerCount}>
            已加载 {tasks.length} 条
            {visibleTasks.length !== tasks.length ? ` · 筛选显示 ${visibleTasks.length} 条` : ''}
          </span>
          {nextBefore !== undefined ? (
            <Button size="small" loading={loadingMore} onClick={() => void loadMore()}>
              加载更多
            </Button>
          ) : null}
        </div>
      }
    >
      <div className={styles.toolbar}>
        <RadioGroup
          type="button"
          buttonSize="small"
          value={filter}
          aria-label="按任务状态筛选"
          onChange={(event) => setFilter(event.target.value as StatusFilter)}
        >
          <Radio value="all">全部</Radio>
          <Radio value="active">进行中{activeCount > 0 ? ` (${activeCount})` : ''}</Radio>
          <Radio value="failed">异常</Radio>
        </RadioGroup>

        <div className={styles.toolbarRight}>
          {canSwitchScope ? (
            <RadioGroup
              type="button"
              buttonSize="small"
              value={scope}
              aria-label="任务范围"
              onChange={(event) => setScope(event.target.value as TaskScope)}
            >
              <Radio value="mine">我的</Radio>
              <Radio value="all">全部</Radio>
            </RadioGroup>
          ) : null}
          <Tooltip content="手动刷新异步任务" trigger="hover">
            <Button
              size="small"
              theme="borderless"
              icon={<IconRefresh />}
              aria-label="刷新异步任务"
              loading={refreshing}
              onClick={() => void refresh()}
            />
          </Tooltip>
        </div>
      </div>

      {error === null ? null : (
        <div className={styles.errorStrip} role="alert">
          <IconAlertCircle aria-hidden="true" />
          <span className={styles.errorText}>{error}</span>
          <Button size="small" theme="borderless" onClick={() => void refresh()}>
            重试
          </Button>
        </div>
      )}

      <div className={styles.listBody} role="list" aria-label="异步任务列表">
        {visibleTasks.length === 0 ? (
          <div className={styles.emptyWrap}>
            <Empty
              title={filter === 'all' ? '暂无异步任务' : '当前筛选下没有任务'}
              description={
                filter === 'all'
                  ? '面板内提交实例操作、文件任务或升级后将实时显示在这里。'
                  : '切换状态筛选或等待新任务提交。'
              }
            />
          </div>
        ) : (
          visibleTasks.map((task: TaskSummary) => {
            const meta = taskStatusMeta(task.status);
            const active = isActiveTaskStatus(task.status);
            const { message, percent } = taskProgressView(task, formatBytes);
            const nodeUnresponsive = isTaskNodeUnresponsive(task);
            const progressUnknown = taskProgressIndeterminate(task, percent);
            const detailText = task.error.trim() || message;
            const updatedText = formatChinaTime(task.updatedAt);

            return (
              <button
                key={task.id}
                type="button"
                role="listitem"
                className={`${styles.taskCard} ${active ? styles.taskCardActive : ''}`}
                data-status={task.status}
                onClick={() => openTaskDetail(task)}
              >
                <div className={styles.cardTop}>
                  <span className={styles.cardIcon}>{statusIcon(task.status)}</span>
                  <div className={styles.cardTitleWrap}>
                    <Typography.Text strong className={styles.cardTitle} title={taskTitleText(task)}>
                      {taskTitleText(task)}
                    </Typography.Text>
                  </div>
                  <Tag size="small" type="light" color={meta.tone} className={styles.statusTag}>
                    {meta.label}
                  </Tag>
                </div>

                <div className={styles.progressRow}>
                  {progressUnknown ? (
                    <Progress
                      indeterminate
                      stroke={taskProgressStroke(task.status)}
                      size="small"
                      aria-label={
                        nodeUnresponsive
                          ? `任务 #${task.id} 节点无响应，暂时无法取得最新进度`
                          : `任务 #${task.id} 进度（后台未提供可信字节进度）`
                      }
                    />
                  ) : percent === undefined ? (
                    <Typography.Text type="secondary" size="small">
                      未提供可信字节进度
                    </Typography.Text>
                  ) : (
                    <Progress
                      percent={percent}
                      stroke={taskProgressStroke(task.status)}
                      size="small"
                      showInfo
                      aria-label={`任务 #${task.id} 进度 ${percent}%`}
                    />
                  )}
                </div>

                {nodeUnresponsive ? (
                  <p className={`${styles.cardDetail} ${styles.cardDetailWarning}`}>
                    {NODE_UNRESPONSIVE_TEXT}
                  </p>
                ) : null}

                {detailText === '' ? null : (
                  <p
                    className={
                      task.status === 'failed'
                        ? `${styles.cardDetail} ${styles.cardDetailDanger}`
                        : task.status === 'interrupted'
                          ? `${styles.cardDetail} ${styles.cardDetailWarning}`
                          : styles.cardDetail
                    }
                    title={detailText}
                  >
                    {nodeUnresponsive ? `最后已知：${detailText}` : detailText}
                  </p>
                )}

                <div className={styles.cardMeta}>
                  <span className={styles.mono}>#{task.id}</span>
                  <Tag size="small" type="ghost" color="grey" className={styles.typeTag}>
                    {taskTypeLabel(task.type)}
                  </Tag>
                  {showOwner ? (
                    <span className={styles.ownerText}>
                      {task.username.trim() === '' ? `#${task.ownerId}` : task.username}
                    </span>
                  ) : null}
                  <span
                    className={`${styles.timeText} ${styles.mono}`}
                    title={`更新时间（北京时间 UTC+8）：${updatedText}`}
                  >
                    北京时间 {updatedText}
                  </span>
                </div>
              </button>
            );
          })
        )}
      </div>
    </SideSheet>
  );
}
