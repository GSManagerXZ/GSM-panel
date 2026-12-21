import { Tag } from '@douyinfe/semi-ui';
import { IconHourglass } from '@douyinfe/semi-icons';
import type { AssistantTaskWait as TaskWaitState } from '../api/assistant';
import { taskPhaseLabel } from './model';
import styles from './assistant.module.css';

/**
 * 活跃会话的后台任务等待状态：只展示后端核实的任务标题、阶段、原编号与可用进度，
 * 不把每次只读核对写入时间线，也不提供再次批准或重复提交入口。
 */
export function AssistantTaskWait({ task }: { task: TaskWaitState }) {
  return (
    <div className={styles.taskWaitBar} role="status" aria-live="polite" aria-label="后台任务等待状态">
      <div className={styles.taskWaitHead}>
        <IconHourglass size="small" aria-hidden="true" className={styles.taskWaitIcon} />
        <Tag size="small" type="light" color="blue" className={styles.taskWaitTag}>
          等待中
        </Tag>
        <span className={styles.taskWaitTitle}>{task.title}</span>
      </div>
      {task.progress !== undefined ? <p className={styles.taskWaitProgress}>{task.progress}</p> : null}
      <p className={styles.taskWaitMeta}>
        <span>阶段：{taskPhaseLabel(task.phase)}</span>
        <span className={styles.taskWaitId}>原编号：{task.requestId}</span>
      </p>
      <p className={styles.taskWaitHint}>
        面板正按原编号自动核对，无需再次批准或提交；「停止」只停止自动核对，不取消任务。
      </p>
    </div>
  );
}
