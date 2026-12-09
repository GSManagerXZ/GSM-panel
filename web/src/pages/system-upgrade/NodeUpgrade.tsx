import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Empty, Skeleton, Tag } from '@douyinfe/semi-ui';
import { IconAlertCircle, IconRefresh, IconSend } from '@douyinfe/semi-icons';
import {
  NodeApplicationError,
  createNodeApplication,
  getNodeTargets,
  type InspectionResult,
  type NodeApplicationBatch,
  type NodeTargetsResponse,
} from '../../api/systemUpgrade';
import { messageOf } from '../../lib/format';
import { platformLabel, textOr } from '../../lib/systemUpgrade';
import {
  FILE_COMPONENTS_ID,
  clearNodeSubmission,
  createConfirmationId,
  findBatchForSubmission,
  storeNodeBatch,
  storeNodeSubmission,
  type NodeSubmissionRecord,
} from '../../lib/systemUpgradeNode';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface NodeUpgradeProps {
  inspectionId: string;
  result: InspectionResult;
  componentId: string;
  onBatchCreated: (batch: NodeApplicationBatch) => void;
  onSubmissionUncertain: (record: NodeSubmissionRecord, reason: string) => void;
  onReset: () => void;
}

type TargetsPhase = 'idle' | 'loading' | 'ready' | 'error';

/**
 * 步骤二节点目标选择与确认提交：
 * 只读取所选组件的可选节点，默认不选任何节点；
 * 提交前先写本地确认记录，受理后直接进入步骤三开始直传并展示结果。
 */
export function NodeUpgrade({
  inspectionId,
  result,
  componentId,
  onBatchCreated,
  onSubmissionUncertain,
  onReset,
}: NodeUpgradeProps) {
  const targetsEnabled = componentId !== '';
  const [targetResult, setTargetResult] = useState<
    { inspectionId: string; data: NodeTargetsResponse } | undefined
  >(undefined);
  const targets =
    targetResult !== undefined &&
    targetResult.inspectionId === inspectionId &&
    targetResult.data.componentId === componentId
      ? targetResult.data
      : undefined;
  const [targetsPhase, setTargetsPhase] = useState<TargetsPhase>('idle');
  const [targetsError, setTargetsError] = useState<string | undefined>(undefined);
  const [targetsReloadToken, setTargetsReloadToken] = useState(0);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [rejectedText, setRejectedText] = useState<string | null>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!targetsEnabled) {
      setTargetResult(undefined);
      setTargetsPhase('idle');
      setTargetsError(undefined);
      return;
    }
    let cancelled = false;
    setTargetsPhase('loading');
    setTargetsError(undefined);
    getNodeTargets(inspectionId, componentId)
      .then((data) => {
        if (cancelled) {
          return;
        }
        if (data.archiveSha256.toLowerCase() !== result.archiveSha256.toLowerCase()) {
          setTargetResult(undefined);
          setTargetsPhase('error');
          setTargetsError('节点目标摘要与当前预检不一致，请刷新重试。');
          return;
        }
        if (data.componentId !== componentId) {
          setTargetResult(undefined);
          setTargetsPhase('error');
          setTargetsError('节点目标组件与所选组件不一致，请刷新重试。');
          return;
        }
        setTargetResult({ inspectionId, data });
        setTargetsPhase('ready');
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        setTargetResult(undefined);
        setTargetsPhase('error');
        setTargetsError(messageOf(error));
      });
    return () => {
      cancelled = true;
    };
  }, [targetsEnabled, inspectionId, componentId, targetsReloadToken, result.archiveSha256]);

  useEffect(() => {
    setSelectedIds([]);
    setRejectedText(null);
  }, [inspectionId, componentId, targets]);

  const eligibleTargets = useMemo(
    () => (targets?.targets ?? []).filter((target) => target.eligible),
    [targets],
  );
  const selectedTargets = useMemo(
    () =>
      (targets?.targets ?? []).filter(
        (target) => target.eligible && selectedIds.includes(target.nodeId),
      ),
    [targets, selectedIds],
  );
  const selectedCount = selectedTargets.length;
  const allSelected = eligibleTargets.length > 0 && selectedCount === eligibleTargets.length;
  const someSelected = selectedCount > 0 && !allSelected;

  const toggleNode = useCallback((nodeId: string, checked: boolean) => {
    setSelectedIds((previous) => {
      if (checked) {
        return previous.includes(nodeId) ? previous : [...previous, nodeId];
      }
      return previous.filter((value) => value !== nodeId);
    });
  }, []);

  const toggleAll = useCallback(
    (checked: boolean) => {
      setSelectedIds(checked ? eligibleTargets.map((target) => target.nodeId) : []);
    },
    [eligibleTargets],
  );

  const refreshTargets = useCallback(() => {
    setTargetResult(undefined);
    setSelectedIds([]);
    setRejectedText(null);
    setTargetsPhase('loading');
    setTargetsReloadToken((value) => value + 1);
  }, []);

  const runSubmit = useCallback(
    async (record: NodeSubmissionRecord) => {
      if (submittingRef.current) {
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      setRejectedText(null);
      try {
        const batch = await createNodeApplication(record.inspectionId, {
          componentId: record.componentId,
          confirmationId: record.confirmationId,
          archiveSha256: record.archiveSha256,
          nodeIds: record.nodeIds,
          ...(record.installNodeIds === undefined || record.installNodeIds.length === 0
            ? {}
            : { installNodeIds: record.installNodeIds }),
        });
        if (findBatchForSubmission([batch], record) === undefined) {
          throw new NodeApplicationError(
            '返回批次与本次确认内容不一致，请按原编号核对。',
            { status: 202, outcome: 'uncertain' },
          );
        }
        storeNodeBatch({
          componentId: batch.componentId,
          inspectionId: batch.inspectionId,
          batchId: batch.id,
          archiveSha256: batch.archiveSha256,
          size: batch.size,
          startedAt: Date.now(),
        });
        clearNodeSubmission();
        onBatchCreated(batch);
      } catch (error: unknown) {
        const outcome = error instanceof NodeApplicationError ? error.outcome : 'uncertain';
        const text = messageOf(error);
        if (outcome === 'rejected') {
          clearNodeSubmission();
          setRejectedText(text);
          setTargetsReloadToken((value) => value + 1);
        } else {
          onSubmissionUncertain(record, text);
        }
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [onBatchCreated, onSubmissionUncertain],
  );

  const confirmSubmit = useCallback(() => {
    if (
      targets === undefined ||
      targets.componentId !== componentId ||
      targetsPhase !== 'ready' ||
      submitting ||
      submittingRef.current
    ) {
      return;
    }
    if (targets.archiveSha256.toLowerCase() !== result.archiveSha256.toLowerCase()) {
      return;
    }
    const nodeIds = selectedTargets.map((target) => target.nodeId);
    if (nodeIds.length === 0) {
      return;
    }
    const record: NodeSubmissionRecord = {
      componentId,
      inspectionId,
      confirmationId: createConfirmationId(),
      archiveSha256: targets.archiveSha256,
      size: targets.size,
      nodeIds,
      installNodeIds: selectedTargets.filter((target) => target.operation === 'install').map((target) => target.nodeId),
      createdAt: Date.now(),
    };
    storeNodeSubmission(record);
    void runSubmit(record);
  }, [
    componentId,
    inspectionId,
    result.archiveSha256,
    runSubmit,
    selectedTargets,
    submitting,
    targets,
    targetsPhase,
  ]);

  const footerHint =
    componentId === FILE_COMPONENTS_ID
      ? '应用时将短暂重启节点管理服务，不停止游戏实例'
      : '浏览器将直接上传压缩包至所选节点';

  return (
    <>
      {!targetsEnabled ? (
        <div className={styles.nodeSection}>
          <span className={styles.sectionHint}>点击上方插件以选择目标节点</span>
        </div>
      ) : (
        <section
          className={styles.nodeSection}
          aria-labelledby="node-targets-title"
          aria-busy={targetsPhase === 'loading' || submitting}
        >
          <div className={styles.nodeToolbar}>
            <div className={styles.actions}>
              <h3 id="node-targets-title" className={styles.sectionTitle}>
                目标节点
              </h3>
              {targets === undefined ? null : (
                <span className={styles.sectionHint}>
                  已选 <span className={pageStyles.mono}>{selectedCount}</span> /{' '}
                  <span className={pageStyles.mono}>{eligibleTargets.length}</span> 台可用
                </span>
              )}
            </div>
            <div className={styles.nodeToolbarRight}>
              {targets !== undefined && eligibleTargets.length > 0 ? (
                <Checkbox
                  checked={allSelected}
                  indeterminate={someSelected}
                  disabled={submitting}
                  onChange={(event) => toggleAll(event.target.checked === true)}
                >
                  全选
                </Checkbox>
              ) : null}
              <Button
                size="small"
                theme="borderless"
                icon={<IconRefresh />}
                aria-label="刷新节点列表"
                title="刷新节点列表"
                disabled={submitting}
                loading={targetsPhase === 'loading'}
                onClick={refreshTargets}
              />
            </div>
          </div>

          {targetsPhase === 'loading' || targetsPhase === 'idle' ? (
            <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
          ) : targetsPhase === 'error' ? (
            <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
              <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
              <div className={styles.inlineAlertBody}>
                <span className={styles.inlineAlertTitle}>读取节点列表失败</span>
                <p className={styles.inlineAlertText}>{targetsError ?? '请稍后重试。'}</p>
              </div>
              <Button size="small" icon={<IconRefresh />} onClick={refreshTargets}>
                重试
              </Button>
            </div>
          ) : targets === undefined || targets.targets.length === 0 ? (
            <Empty title="暂无已登记节点" />
          ) : (
            <ul className={styles.nodeList} aria-label="节点操作选择">
              {targets.targets.map((target) => {
                const reason = (target.reason ?? '').trim();
                const eligible = target.eligible;
                const actionLabel = eligible ? (target.operation === 'install' ? '安装' : '升级') : '不可选';
                return (
                  <li key={target.nodeId} className={styles.nodeItem}>
                    <Checkbox
                      className={styles.nodeChoice}
                      checked={eligible && selectedIds.includes(target.nodeId)}
                      disabled={!eligible || submitting}
                      onChange={(event) => toggleNode(target.nodeId, event.target.checked === true)}
                      aria-label={`选择节点 ${textOr(target.name, target.nodeId)}，${actionLabel}`}
                      extra={
                        reason !== '' ? (
                          <span className={styles.nodeReason}>{reason}</span>
                        ) : !eligible ? (
                          <span className={styles.nodeReason}>当前不可选</span>
                        ) : undefined
                      }
                    >
                      <div className={styles.nodeChoiceContent}>
                        <div className={styles.nodeChoiceHead}>
                          <span className={styles.nodeName}>{textOr(target.name, '未命名节点')}</span>
                          <Tag size="small" color={eligible ? 'green' : 'grey'}>
                            {actionLabel}
                          </Tag>
                        </div>
                        <div className={styles.nodeMeta}>
                          <span className={pageStyles.mono}>{target.nodeId}</span>
                          {target.os === undefined ? null : (
                            <span>
                              {platformLabel(target.os)}
                              {target.arch === undefined ? '' : ` / ${target.arch}`}
                            </span>
                          )}
                          {target.agentVersion === undefined ? null : (
                            <span>Agent {target.agentVersion}</span>
                          )}
                        </div>
                      </div>
                    </Checkbox>
                  </li>
                );
              })}
            </ul>
          )}

          {rejectedText === null ? null : (
            <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
              <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
              <div className={styles.inlineAlertBody}>
                <span className={styles.inlineAlertTitle}>确认未受理</span>
                <p className={styles.inlineAlertText}>{rejectedText}</p>
              </div>
            </div>
          )}
        </section>
      )}

      <div className={styles.stepFooter}>
        <Button theme="borderless" disabled={submitting} onClick={onReset}>
          重新上传
        </Button>
        <div className={styles.footerRight}>
          {targetsEnabled ? <span className={styles.footerHint}>{footerHint}</span> : null}
          <Button
            type="primary"
            theme="solid"
            icon={<IconSend />}
            loading={submitting}
            disabled={!targetsEnabled || targetsPhase !== 'ready' || selectedCount === 0 || submitting}
            onClick={confirmSubmit}
          >
            {selectedCount > 0 ? `确认更新（${selectedCount} 台）` : '确认更新'}
          </Button>
        </div>
      </div>
    </>
  );
}
