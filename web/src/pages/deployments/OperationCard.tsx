import { useEffect, useRef, useState } from 'react';
import { Button, Progress, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconCopy, IconDelete } from '@douyinfe/semi-icons';
import type { SteamOperation } from '../../api/gameDeployments';
import { copyWithNotice } from '../../lib/clipboard';
import { formatBytes } from '../../lib/format';
import { steamOperationProgressView } from '../../lib/tasks';
import { InlineNotice } from '../../components/InlineNotice';
import { useSteamOperation } from './useSteamOperation';
import { operationActionLabel, operationPhaseMeta, operationTaskNote } from './model';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

interface OperationCardProps {
  /** 提交时的上下文标题（游戏名或「环境探测」）；不随后续刷新改写 */
  title: string;
  /** 提交时所在节点的显示名快照；切换页面节点不改写它 */
  nodeName: string;
  operation: SteamOperation;
  read: (operationId: string) => Promise<SteamOperation>;
  active: boolean;
  onRemove?: () => void;
  onOpenInstance?: (instanceId: string) => void;
  onNavigateTasks?: () => void;
}

/**
 * 已提交操作的持久回执卡：绑定提交时的节点与编号，按原编号只读查询，
 * 不因页面切换节点而迁移、取消或重放。关闭页面后可按编号在「按操作编号查询」恢复。
 */
export function OperationCard({
  title,
  nodeName,
  operation: initial,
  read,
  active,
  onRemove,
  onOpenInstance,
  onNavigateTasks,
}: OperationCardProps) {
  const tracker = useSteamOperation(read, active);
  const seededRef = useRef('');
  const [copyNote, setCopyNote] = useState('');
  const { track } = tracker;

  useEffect(() => {
    if (seededRef.current === initial.operationId) {
      return;
    }
    seededRef.current = initial.operationId;
    track(initial);
  }, [initial, track]);

  const operation = tracker.operation ?? initial;
  const meta = operationPhaseMeta(operation.phase);
  const { percent, message: progressCopy } = steamOperationProgressView(operation.progress, formatBytes);

  return (
    <article className={`${pageStyles.surfaceCard} ${styles.operationCard}`} aria-live="polite">
      <div className={styles.operationHead}>
        <div className={styles.operationTitleGroup}>
          <span className={styles.operationTitle}>{title}</span>
          <Tag size="small" type="ghost" color="grey">
            {operationActionLabel(operation.action)}
          </Tag>
          <Tag size="small" type="light" color={meta.tone}>
            {meta.label}
          </Tag>
        </div>
        <div className={pageStyles.actions}>
          <Tooltip content="复制操作编号" trigger="hover">
            <Button
              theme="borderless"
              size="small"
              icon={<IconCopy />}
              aria-label={`复制操作编号 ${operation.operationId}`}
              onClick={() => {
                void copyWithNotice(operation.operationId, '操作编号', null).then(setCopyNote);
              }}
            />
          </Tooltip>
          {onRemove === undefined ? null : (
            <Tooltip content="从本页隐藏（不取消节点任务）" trigger="hover">
              <Button
                theme="borderless"
                size="small"
                icon={<IconDelete />}
                aria-label="从本页隐藏该操作"
                onClick={onRemove}
              />
            </Tooltip>
          )}
        </div>
      </div>

      <p className={styles.operationMeta}>
        节点 {nodeName} · 操作编号 <span className={pageStyles.mono}>{operation.operationId}</span>
        {operation.taskId === undefined || operation.taskId === '' ? null : (
          <>
            {' '}· 任务号 <span className={pageStyles.mono}>{operation.taskId}</span>
          </>
        )}
      </p>

      {percent === undefined ? (
        <Progress indeterminate size="small" aria-label={`${title} 操作进行中`} />
      ) : (
        <Progress percent={percent} showInfo size="small" aria-label={`${title} 操作进度`} />
      )}
      <p className={styles.operationMeta}>
        {progressCopy === '' ? '节点尚未返回阶段或字节进度；页面会继续查询原操作，不显示估算百分比。' : progressCopy}
      </p>

      {copyNote === '' ? null : (
        <p className={styles.operationMeta} role="status">
          {copyNote}
        </p>
      )}

      {tracker.readError === undefined ? null : (
        <InlineNotice
          type="warning"
          description={`读取原操作失败：${tracker.readError}。操作仍在节点上执行；不会自动重试提交。`}
        />
      )}

      {meta.needsReview ? (
        <InlineNotice
          type="warning"
          title="结果需要人工核查"
          description="节点没有给出确定的成功或失败；请按操作编号与任务号核对节点实际状态，不要重放操作。"
        />
      ) : null}

      {meta.failure ? (
        <InlineNotice
          type="danger"
          title={`${operationActionLabel(operation.action)}失败`}
          description={operation.error?.trim() || '节点没有给出失败原因；请按操作编号核对。'}
        />
      ) : null}

      {meta.success ? (
        <InlineNotice
          type="success"
          title={`${operationActionLabel(operation.action)}已完成`}
          description={
            operation.instanceId === undefined || operation.instanceId === ''
              ? `${title} 的操作已确认完成。`
              : '已按 SteamCMD 结果与实例保存回执确认完成；实例保持停止。'
          }
        />
      ) : null}

      <div className={styles.operationFoot}>
        {operationTaskNote(operation) === '' ? <span /> : <span>{operationTaskNote(operation)}</span>}
        <span className={pageStyles.actions}>
          {operation.instanceId === undefined || operation.instanceId === '' || onOpenInstance === undefined ? null : (
            <Button size="small" onClick={() => onOpenInstance(operation.instanceId ?? '')}>
              打开实例
            </Button>
          )}
          {onNavigateTasks === undefined ? null : (
            <Button size="small" theme="borderless" onClick={onNavigateTasks}>
              打开异步任务
            </Button>
          )}
        </span>
      </div>
    </article>
  );
}
