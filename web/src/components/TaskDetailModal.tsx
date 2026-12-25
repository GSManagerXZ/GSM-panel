import { Button, Descriptions, Modal, Progress, Tag, Typography } from '@douyinfe/semi-ui';
import type { TaskSummary } from '../api/tasks';
import { formatBytes, formatChinaTime } from '../lib/format';
import {
  isTaskNodeUnresponsive,
  NODE_UNRESPONSIVE_TEXT,
  taskErrorMeta,
  taskOwnerLabel,
  taskProgressIndeterminate,
  taskProgressStroke,
  taskProgressView,
  taskStatusMeta,
  taskTitleText,
  taskTypeText,
} from '../lib/tasks';
import { StatusDot } from './StatusDot';
import styles from '../pages/page.module.css';

/** 可选的起止时间在没到时写明「尚未开始／尚未结束」，不显示假日期 */
function timeCell(value: string | undefined, emptyText: string) {
  if (value === undefined || value.trim() === '') {
    return <Typography.Text type="secondary">{emptyText}</Typography.Text>;
  }
  return <span className={styles.mono}>{formatChinaTime(value)}</span>;
}

function TaskDetailFacts({ task }: { task: TaskSummary }) {
  const status = taskStatusMeta(task.status);
  const errorMeta = taskErrorMeta(task.status);
  const { message, percent } = taskProgressView(task, formatBytes);
  const error = task.error.trim();
  const nodeUnresponsive = isTaskNodeUnresponsive(task);
  const progressUnknown = taskProgressIndeterminate(task, percent);
  const facts = [
    { key: '标题', value: <span className={styles.wrapAny}>{taskTitleText(task)}</span> },
    { key: '编号', value: <span className={styles.mono}>{task.id}</span> },
    { key: '类型', value: <span className={`${styles.mono} ${styles.wrapAny}`}>{taskTypeText(task)}</span> },
    {
      key: '状态',
      value: (
        <span className={styles.statusInline}>
          <StatusDot tone={status.tone} pulse={task.status === 'running'} />
          <Tag size="small" type="light" color={status.tone}>
            {status.label}
          </Tag>
        </span>
      ),
    },
    {
      key: '进度',
      value: progressUnknown ? (
        <div className={styles.stackTight}>
          <Progress
            indeterminate
            stroke={taskProgressStroke(task.status)}
            aria-label={
              nodeUnresponsive
                ? `任务 #${task.id} 节点无响应，暂时无法取得最新进度`
                : `任务 #${task.id} 进度（后台未提供可信字节进度）`
            }
            style={{ maxWidth: 240 }}
          />
          {nodeUnresponsive ? (
            <Typography.Text type="warning" size="small">
              {NODE_UNRESPONSIVE_TEXT}
            </Typography.Text>
          ) : (
            <Typography.Text type="secondary" size="small">
              Steam 任务暂无可信的已传/总量，不显示百分比。
            </Typography.Text>
          )}
        </div>
      ) : percent === undefined ? (
        <Typography.Text type="secondary">
          后台未提供可信字节进度，以状态和阶段说明为准。
        </Typography.Text>
      ) : (
        <Progress
          percent={percent}
          stroke={taskProgressStroke(task.status)}
          showInfo
          aria-label={`任务 #${task.id} 的进度`}
          style={{ maxWidth: 240 }}
        />
      ),
    },
    { key: '创建者', value: <span className={styles.wrapAny}>{taskOwnerLabel(task)}</span> },
    { key: '创建时间（北京时间）', value: <span className={styles.mono}>{formatChinaTime(task.createdAt)}</span> },
    { key: '开始时间（北京时间）', value: timeCell(task.startedAt, '尚未开始') },
    { key: '结束时间（北京时间）', value: timeCell(task.finishedAt, '尚未结束') },
    { key: '更新时间（北京时间）', value: <span className={styles.mono}>{formatChinaTime(task.updatedAt)}</span> },
  ];

  return (
    <div className={styles.stack}>
      <Descriptions align="left" data={facts} />

      {error === '' ? null : (
        <section className={styles.detailSection}>
          <Typography.Title heading={6} component="h3" className={styles.sectionTitle}>
            {errorMeta.title}
          </Typography.Title>
          <p
            className={`${styles.detailText} ${errorMeta.warning ? styles.detailWarning : styles.detailDanger}`}
          >
            {error}
          </p>
        </section>
      )}

      {message === '' ? null : (
        <section className={styles.detailSection}>
          <Typography.Title heading={6} component="h3" className={styles.sectionTitle}>
            {nodeUnresponsive ? '最后已知进度说明' : '进度说明'}
          </Typography.Title>
          <p className={styles.detailText}>{message}</p>
        </section>
      )}

      {error === '' && message === '' ? (
        <p className={styles.note}>后台没有返回进度说明或失败原因。</p>
      ) : null}

      <p className={styles.note}>进度与状态由后台任务系统更新。</p>
    </div>
  );
}

interface TaskDetailModalProps {
  upgradeBlockReason?: string;
  task: TaskSummary | null;
  onClose: () => void;
  /** 从详情内打开强制取消确认；取消确认后仍停留在本详情 */
  onForceCancel?: (task: TaskSummary) => void;
  /** 超级管理、且任务声明支持解除占用时显示；只解除面板占用，不移除任务卡 */
  onReleaseOccupancy?: (task: TaskSummary) => void;
  /** 节点升级/插件批次：前往「升级/安装插件」页继续上传或核对原批次 */
  onResumeUpgrade?: () => void;
}

/** 详情直接用列表已经读到的记录渲染，不额外请求接口，也不在弹层里缓存别处数据 */
export function TaskDetailModal({
  task,
  onClose,
  onForceCancel,
  onReleaseOccupancy,
  onResumeUpgrade,
  upgradeBlockReason,
}: TaskDetailModalProps) {
  return (
    <Modal
      visible={task !== null}
      title={task === null ? '任务详情' : `任务详情 #${task.id}`}
      width="min(684px, calc(100vw - 24px))"
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      onCancel={onClose}
      footer={
        <div className={styles.actions}>
          {task !== null && onForceCancel !== undefined ? (
            <Button
              type="danger"
              theme="light"
              aria-label={`强制取消任务 #${task.id}`}
              onClick={() => onForceCancel(task)}
            >
              强制取消
            </Button>
          ) : null}
          {task !== null && task.releaseSupported === true && onReleaseOccupancy !== undefined ? (
            <Button
              type="warning"
              theme="light"
              aria-label={`解除任务 #${task.id} 的占用`}
              onClick={() => onReleaseOccupancy(task)}
            >
              解除占用
            </Button>
          ) : null}
          <Button onClick={onClose}>关闭</Button>
          {task !== null && onResumeUpgrade !== undefined ? (
            <Button type="primary" theme="solid" onClick={onResumeUpgrade}>
              {upgradeBlockReason ? '前往升级页核对' : '前往升级页续传或核对'}
            </Button>
          ) : null}
        </div>
      }
    >
      {task === null ? null : (
        <>
          <TaskDetailFacts task={task} />
          {onResumeUpgrade === undefined ? null : upgradeBlockReason ? (
            <p className={styles.note}>{upgradeBlockReason} 本页仅核对原任务。</p>
          ) : (
            <p className={styles.note}>
              这张卡对应单台节点的一次应用，页面重传需手动操作。尚未上传的节点需要到「设置 →
              升级/安装插件」页重新选择原压缩包校验后继续；已领票或已提交的节点只核对原任务。
            </p>
          )}
        </>
      )}
    </Modal>
  );
}
