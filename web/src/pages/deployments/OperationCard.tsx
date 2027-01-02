import { useEffect, useRef, useState } from 'react';
import { Button, Progress, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconCopy, IconDelete } from '@douyinfe/semi-icons';
import type { DeployOperationView } from '../../api/gameDeployments';
import { copyWithNotice } from '../../lib/clipboard';
import { formatBytes } from '../../lib/format';
import { NODE_UNRESPONSIVE_TEXT, steamOperationProgressView } from '../../lib/tasks';
import { InlineNotice } from '../../components/InlineNotice';
import { useSteamOperation } from './useSteamOperation';
import {
  isOperationNodeUnresponsive,
  operationActionLabel,
  operationPhaseMeta,
  operationProgressIndeterminate,
  operationTaskNote,
} from './model';
import { minecraftPreservedNote } from './minecraftModel';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

interface OperationCardProps {
  /** 提交时的上下文标题（游戏名、Minecraft 实例名或「环境探测」）；不随后续刷新改写 */
  title: string;
  /** 提交时所在节点的显示名快照；切换页面节点不改写它 */
  nodeName: string;
  operation: DeployOperationView;
  read: (operationId: string) => Promise<DeployOperationView>;
  active: boolean;
  /** 动作中文名覆盖：回执没有 action 时由调用方给出准确名称 */
  actionLabel?: string;
  /** 成功说明按部署引擎区分，避免把 Minecraft 说成 SteamCMD 结果 */
  engine?: 'steam' | 'minecraft' | 'bedrock';
  onRemove?: () => void;
  onOpenInstance?: (instanceId: string) => void;
  onOpenTemplate?: (nodeId: string, templateId: string) => void;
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
  actionLabel,
  engine = 'steam',
  onRemove,
  onOpenInstance,
  onOpenTemplate,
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
  const nodeUnresponsive = isOperationNodeUnresponsive(operation);
  const progressIndeterminate = operationProgressIndeterminate(operation, percent);
  const label = actionLabel ?? operationActionLabel(operation.action);
  const preservedNote = minecraftPreservedNote(operation);
  const templateDestination = operation.destination === 'template' || ((operation.templateId ?? '') !== '' && (operation.instanceId ?? '') === '');

  return (
    <article className={`${pageStyles.surfaceCard} ${styles.operationCard}`} aria-live="polite">
      <div className={styles.operationHead}>
        <div className={styles.operationTitleGroup}>
          <span className={styles.operationTitle}>{title}</span>
          <Tag size="small" type="ghost" color="grey">
            {label}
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

      {progressIndeterminate ? (
        // 节点无响应时最后已知百分比不再代表当前进度，改为与原阶段说明并列的不确定进度
        <Progress
          indeterminate
          size="small"
          aria-label={
            nodeUnresponsive
              ? `${title} 节点无响应，暂时无法取得最新进度`
              : `${title} 操作进行中`
          }
        />
      ) : percent === undefined ? (
        // 终态/待核查已由 operationProgressIndeterminate 排除，无可信总量时不显示进行中
        null
      ) : (
        <Progress percent={percent} showInfo size="small" aria-label={`${title} 操作进度`} />
      )}
      <p className={styles.operationMeta}>
        {nodeUnresponsive ? (
          <>
            <span className={pageStyles.detailWarning}>{NODE_UNRESPONSIVE_TEXT}</span>
            <br />
          </>
        ) : null}
        {progressCopy === ''
          ? meta.stopPolling
            ? '节点没有返回阶段或字节进度；以回执阶段与原文为准，不显示估算百分比。'
            : '节点尚未返回阶段或字节进度；页面会继续查询原操作，不显示估算百分比。'
          : nodeUnresponsive
            ? `最后已知：${progressCopy}`
            : progressCopy}
      </p>

      {copyNote === '' ? null : (
        <p className={styles.operationMeta} role="status">
          {copyNote}
        </p>
      )}

      {tracker.readError === undefined ? null : (
        <InlineNotice
          type="warning"
          description={`无法确认原操作当前状态：${tracker.readError}。页面重发需手动操作；请按操作编号与任务号核对。`}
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
          title={`${label}失败`}
          description={operation.error?.trim() || '节点没有给出失败原因；请按操作编号核对。'}
        />
      ) : null}

      {meta.success ? (
        templateDestination ? (
          (operation.templateId ?? '').trim() === '' ? (
            <InlineNotice
              type="warning"
              title="回执缺少模板编号"
              description="节点回执为成功，但没有返回模板编号；请按操作编号与模板列表核对，不能据此认定模板已创建。"
            />
          ) : (
            <InlineNotice
              type="success"
              title={`${label}已完成`}
              description="已按原操作回执确认部署为模板；模板使用独立目录，没有创建实例，也不会占用实例名或宿主端口。"
            />
          )
        ) : engine !== 'steam' && (operation.instanceId ?? '').trim() === '' ? (
          <InlineNotice
            type="warning"
            title="回执缺少实例编号"
            description="节点回执为成功，但没有返回实例编号；请按操作编号与实例列表核对，不能据此认定实例已创建或部署完成。"
          />
        ) : (
          <InlineNotice
            type="success"
            title={`${label}已完成`}
            description={
              engine !== 'steam'
                ? '已按节点任务回执与实例保存结果确认完成；实例保持停止，需手动启动。'
                : operation.instanceId === undefined || operation.instanceId === ''
                  ? `${title} 的操作已确认完成。`
                  : '已按 SteamCMD 结果与实例保存回执确认完成；实例保持停止。'
            }
          />
        )
      ) : null}

      {preservedNote === undefined ? null : (
        <InlineNotice type="info" title="保留已有配置文件" description={preservedNote} />
      )}

      <div className={styles.operationFoot}>
        {operationTaskNote(operation) === '' ? <span /> : <span>{operationTaskNote(operation)}</span>}
        <span className={pageStyles.actions}>
          {templateDestination && (operation.templateId ?? '') !== '' && onOpenTemplate !== undefined ? (
            <Button size="small" onClick={() => onOpenTemplate(operation.nodeId, operation.templateId ?? '')}>
              打开模板
            </Button>
          ) : null}
          {!templateDestination && (operation.instanceId ?? '') !== '' && onOpenInstance !== undefined ? (
            <Button size="small" onClick={() => onOpenInstance?.(operation.instanceId ?? '')}>
              打开实例
            </Button>
          ) : null}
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
