import { useId, useState } from 'react';
import { Tag } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconClose,
  IconHourglass,
  IconSpin,
  IconStop,
  IconTickCircle,
  IconWrench,
} from '@douyinfe/semi-icons';
import type { AssistantToolActivity } from '../api/assistant';
import { toolStatusView, toolWaitingMode, toolProgressView, type ConversationState, type ToolProgressIcon } from './model';
import { sanitizeToolName, toolActivityTitle } from './toolLabels';
import styles from './assistant.module.css';

interface AssistantToolProgressProps {
  tools: AssistantToolActivity[];
  /** 历史归档只读：当时 waiting 显示「当时等待处理」，不呈现处理中动画 */
  readOnly?: boolean;
  /** 活跃对话中仅当前用户轮次传入实时状态；历史或旧轮次为 null */
  live?: ConversationState | null;
}

function ToolProgressStatusIcon({ kind }: { kind: ToolProgressIcon }) {
  const toneClass = (tone: string) => `${styles.toolStatusIcon} ${tone}`;
  switch (kind) {
    case 'running':
      return <IconSpin spin size="small" aria-hidden="true" className={toneClass(styles.toolIconRunning)} />;
    case 'retry':
      return <IconClock size="small" aria-hidden="true" className={toneClass(styles.toolIconRetry)} />;
    case 'taskWait':
      return <IconHourglass size="small" aria-hidden="true" className={toneClass(styles.toolIconRunning)} />;
    case 'waiting':
      return <IconHourglass size="small" aria-hidden="true" className={toneClass(styles.toolIconWaiting)} />;
    case 'success':
      return <IconTickCircle size="small" aria-hidden="true" className={toneClass(styles.toolIconSuccess)} />;
    case 'error':
      return <IconAlertCircle size="small" aria-hidden="true" className={toneClass(styles.toolIconError)} />;
    case 'rejected':
      return <IconClose size="small" aria-hidden="true" className={toneClass(styles.toolIconRejected)} />;
    case 'stopped':
      return <IconStop size="small" aria-hidden="true" className={toneClass(styles.toolIconNeutral)} />;
    default:
      return <IconWrench size="small" aria-hidden="true" className={toneClass(styles.toolIconNeutral)} />;
  }
}

/**
 * 一段连续工具调用的可展开组（活跃对话与历史只读共用）：
 * - 默认折叠为一条可访问的进度标题：展开/收起按钮 + 标题层级，显示最近实际工具的中文标题、
 *   当前组状态与调用次数；等待重试或任务等待的说明留在同一标题下原位更新，不堆叠提示；
 * - 展开后逐条列出本组各独立真实调用（中文标题 + 原始工具名 + 各自状态），参数与回执不经前端展示；
 * - 历史只读中 waiting 显示「当时等待处理」，不呈现为仍在等待或处理中。
 */
export function AssistantToolProgress({ tools, readOnly = false, live = null }: AssistantToolProgressProps) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = `${useId()}-tool-details`;
  const view = toolProgressView(tools, { readOnly, live });
  const toggleTitle = expanded ? '收起本组工具调用明细' : '展开查看本组工具调用明细';
  // 活跃对话中 live 为 null 表示本组已不是当前工具组：其中的 waiting 与归档一样静态显示「当时等待处理」
  const waiting = toolWaitingMode(readOnly, live);

  return (
    <section
      className={styles.toolProgress}
      role="group"
      aria-label={readOnly ? '工具调用记录（历史）' : '工具调用记录'}
    >
      <h4 className={styles.toolProgressHeading}>
        <button
          type="button"
          className={styles.toolProgressToggle}
          aria-expanded={expanded}
          aria-controls={detailsId}
          title={toggleTitle}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? (
            <IconChevronDown size="small" aria-hidden="true" className={styles.toolToggleIcon} />
          ) : (
            <IconChevronRight size="small" aria-hidden="true" className={styles.toolToggleIcon} />
          )}
          <ToolProgressStatusIcon kind={view.status.icon} />
          <span className={styles.toolProgressMain}>
            <span className={styles.toolProgressTop}>
              <span className={styles.toolProgressTitle}>{view.title}</span>
              <Tag size="small" type="light" color={view.status.tone} className={styles.toolStatus}>
                {view.status.label}
              </Tag>
            </span>
            <span className={styles.toolProgressCount}>{view.counts}</span>
          </span>
        </button>
      </h4>
      {view.retryMessage !== null ? (
        <p className={styles.toolRetryNote} role="status">
          {view.retryMessage}
        </p>
      ) : null}
      <div id={detailsId} className={styles.toolDetails} hidden={!expanded}>
        <ul className={styles.toolList} aria-label="本组工具调用明细">
          {tools.map((tool) => {
            const meta = toolStatusView(tool.status, waiting);
            return (
              <li key={tool.id} className={styles.toolItem}>
                <IconWrench size="small" aria-hidden="true" className={styles.toolIcon} />
                <span className={styles.toolName}>
                  <span className={styles.toolTitle}>{toolActivityTitle(tool)}</span>
                  <span className={styles.toolRawName}>{sanitizeToolName(tool.name)}</span>
                </span>
                <Tag size="small" type="light" color={meta.tone} className={styles.toolStatus}>
                  {meta.label}
                </Tag>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
