import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Empty, Skeleton, Tag } from '@douyinfe/semi-ui';
import { IconAlertCircle, IconAlertTriangle, IconInfoCircle, IconRefresh, IconSend } from '@douyinfe/semi-icons';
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
  installComponentsByNode,
  nodeOperationMeta,
  normalizeComponentIds,
  sameComponentSet,
  storeNodeBatch,
  storeNodeSubmission,
  type NodeSubmissionRecord,
} from '../../lib/systemUpgradeNode';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface NodeUpgradeProps {
  inspectionId: string;
  result: InspectionResult;
  /**
   * 节点目标与待上传归档的期望摘要。完整发行包的 Agent 本体使用 main 子包摘要，
   * 与当前预检的外层整包摘要不同；省略时沿用预检摘要。
   */
  archiveSha256?: string;
  /** 已选组件；独立插件可多选，节点须同时满足所有所选组件 */
  componentIds: string[];
  onBatchCreated: (batch: NodeApplicationBatch) => void;
  onSubmissionUncertain: (record: NodeSubmissionRecord, reason: string) => void;
  /** 提交中时告知页面锁住其他批次切换 */
  onBusyChange?: (busy: boolean) => void;
  onReset: () => void;
  /**
   * 单节点/预览：目标已由共享上下文绑定，不再列出独立节点选择；
   * 仍保留组件、包摘要、兼容性与安装更新确认。
   */
  lockedNodeId?: string;
  /** 目标撤销或模式读取失败时的阻断说明 */
  lockedReason?: string;
  /** 提交前核对节点模式/目标上下文；只用于新的提交，不影响原批次恢复 */
  onBeforeSubmit?: (expectedSignature: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 当前模式/目标上下文签名；用于发现确认期间的上下文变化 */
  contextSignature?: string;
  /** 面板签名策略变化时递增，刷新目标资格；已受理批次不受影响 */
  policyToken?: number;
}

type TargetsPhase = 'idle' | 'loading' | 'ready' | 'error';

/**
 * 步骤二节点目标选择与确认提交：
 * 只读取所选组件共同适用的可选节点，默认不选任何节点；
 * 提交前先写本地确认记录，受理后直接进入步骤三开始上传并展示结果。
 */
export function NodeUpgrade({
  inspectionId,
  result,
  archiveSha256,
  componentIds,
  onBatchCreated,
  onSubmissionUncertain,
  onBusyChange,
  onReset,
  lockedNodeId,
  lockedReason,
  onBeforeSubmit,
  contextSignature,
  policyToken,
}: NodeUpgradeProps) {
  const selectedComponentIds = useMemo(() => normalizeComponentIds(componentIds), [componentIds]);
  const selectionKey = selectedComponentIds.join('+');
  const expectedArchiveSha256 = (archiveSha256 ?? result.archiveSha256).toLowerCase();
  const targetsEnabled = selectionKey !== '';
  const [targetResult, setTargetResult] = useState<
    { inspectionId: string; selectionKey: string; data: NodeTargetsResponse } | undefined
  >(undefined);
  const targets =
    targetResult !== undefined &&
    targetResult.inspectionId === inspectionId &&
    targetResult.selectionKey === selectionKey
      ? targetResult.data
      : undefined;
  const [targetsPhase, setTargetsPhase] = useState<TargetsPhase>('idle');
  const [targetsError, setTargetsError] = useState<string | undefined>(undefined);
  const [targetsReloadToken, setTargetsReloadToken] = useState(0);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [rejectedText, setRejectedText] = useState<string | null>(null);
  const [blockedText, setBlockedText] = useState<string | null>(null);
  /** 单节点被切换到新目标后必须显式确认，不能自动选中新目标等待提交 */
  const [acknowledgedTarget, setAcknowledgedTarget] = useState<string | undefined>(lockedNodeId);
  const [lockedNotice, setLockedNotice] = useState<string | null>(null);
  const [contextReview, setContextReview] = useState<string | null>(null);
  const expectedSignatureRef = useRef(contextSignature ?? '');
  const previousLockedRef = useRef(lockedNodeId);
  const previousPolicyTokenRef = useRef(policyToken);
  const submittingRef = useRef(false);
  // 部署改为只读时确认区会卸载；迟到的模式核对不能再触发新提交。
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  // 确认期间模式/目标上下文变化：先不提交，要求显式重新确认；在途提交保留回执
  useEffect(() => {
    if (submitting || verifyBusy) {
      return;
    }
    if ((contextSignature ?? '') === expectedSignatureRef.current) {
      return;
    }
    setContextReview(
      '节点模式或目标在确认过程中发生变化。已提交的批次不受影响；本次先不提交，请复核目标、组件与包摘要后重新确认。',
    );
  }, [contextSignature, submitting, verifyBusy]);

  useEffect(() => {
    if (previousLockedRef.current === lockedNodeId) {
      return;
    }
    const previous = previousLockedRef.current;
    previousLockedRef.current = lockedNodeId;
    setSelectedIds([]);
    setRejectedText(null);
    setBlockedText(null);
    if (lockedNodeId !== undefined && previous !== undefined) {
      setAcknowledgedTarget(undefined);
      setLockedNotice(
        `目标节点已从 ${previous} 变为 ${lockedNodeId}。已停止自动选中新目标；请复核组件、包摘要与兼容性后点「使用新目标继续」。`,
      );
      return;
    }
    setAcknowledgedTarget(lockedNodeId);
    expectedSignatureRef.current = contextSignature ?? '';
    setContextReview(null);
    setLockedNotice(
      previous !== undefined && lockedNodeId === undefined
        ? '已退出单节点/临时预览：目标不再自动绑定，已清空已选节点，请重新选择目标后再确认。'
        : previous === undefined && lockedNodeId !== undefined
          ? `已进入单节点/临时预览：目标已自动绑定为 ${lockedNodeId}；请复核组件、包摘要与兼容性后再确认。`
          : null,
    );
  }, [contextSignature, lockedNodeId]);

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
    getNodeTargets(inspectionId, selectedComponentIds)
      .then((data) => {
        if (cancelled) {
          return;
        }
        if (data.archiveSha256.toLowerCase() !== expectedArchiveSha256) {
          setTargetResult(undefined);
          setTargetsPhase('error');
          setTargetsError('节点目标摘要与当前预检不一致，请刷新重试。');
          return;
        }
        if (!sameComponentSet(data.componentIds, selectedComponentIds)) {
          setTargetResult(undefined);
          setTargetsPhase('error');
          setTargetsError('节点目标组件与所选组件不一致，请刷新重试。');
          return;
        }
        setTargetResult({ inspectionId, selectionKey, data });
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
  }, [targetsEnabled, inspectionId, selectedComponentIds, selectionKey, targetsReloadToken, expectedArchiveSha256]);

  useEffect(() => {
    setSelectedIds([]);
    setRejectedText(null);
    setBlockedText(null);
  }, [inspectionId, selectionKey, targets]);

  useEffect(() => {
    onBusyChange?.(submitting || verifyBusy);
    return () => onBusyChange?.(false);
  }, [onBusyChange, submitting, verifyBusy]);

  const eligibleTargets = useMemo(
    () => (targets?.targets ?? []).filter((target) => target.eligible),
    [targets],
  );
  const lockedTarget = useMemo(
    () =>
      lockedNodeId === undefined
        ? undefined
        : (targets?.targets ?? []).find((target) => target.nodeId === lockedNodeId),
    [lockedNodeId, targets],
  );
  const lockedBlocked =
    lockedNodeId !== undefined &&
    (lockedReason !== undefined || lockedTarget === undefined || !lockedTarget.eligible);
  const selectedTargets = useMemo(() => {
    if (lockedNodeId !== undefined) {
      return lockedTarget !== undefined &&
        lockedTarget.eligible &&
        lockedReason === undefined &&
        acknowledgedTarget === lockedNodeId
        ? [lockedTarget]
        : [];
    }
    return (targets?.targets ?? []).filter(
      (target) => target.eligible && selectedIds.includes(target.nodeId),
    );
  }, [acknowledgedTarget, lockedNodeId, lockedReason, lockedTarget, targets, selectedIds]);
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
    setBlockedText(null);
    setTargetsPhase('loading');
    setTargetsReloadToken((value) => value + 1);
  }, []);

  // 面板签名策略变化后，目标资格可能从不可选变为可选；刷新并清空旧选择。
  // 提交中的批次保留原确认，不因策略刷新而取消。
  useEffect(() => {
    if (previousPolicyTokenRef.current === policyToken) {
      return;
    }
    previousPolicyTokenRef.current = policyToken;
    if (submitting || verifyBusy) {
      return;
    }
    refreshTargets();
  }, [policyToken, refreshTargets, submitting, verifyBusy]);

  const runSubmit = useCallback(
    async (record: NodeSubmissionRecord) => {
      if (submittingRef.current) {
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      setRejectedText(null);
      try {
        const batch = await createNodeApplication(record.inspectionId, record);
        if (findBatchForSubmission([batch], record) === undefined) {
          throw new NodeApplicationError(
            '返回批次与本次确认内容不一致，请按原编号核对。',
            { status: 202, outcome: 'uncertain' },
          );
        }
        storeNodeBatch({
          componentIds: batch.componentIds,
          inspectionId: batch.inspectionId,
          batchId: batch.id,
          archiveSha256: batch.archiveSha256,
          size: batch.size,
          startedAt: Date.now(),
        });
        clearNodeSubmission();
        if (active.current) onBatchCreated(batch);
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

  const confirmSubmit = useCallback(async () => {
    if (
      targets === undefined ||
      targetsPhase !== 'ready' ||
      submitting ||
      submittingRef.current ||
      verifyBusy
    ) {
      return;
    }
    if (targets.archiveSha256.toLowerCase() !== expectedArchiveSha256) {
      return;
    }
    if (!sameComponentSet(targets.componentIds, selectedComponentIds)) {
      return;
    }
    if (lockedNodeId !== undefined && lockedBlocked) {
      setBlockedText(lockedReason ?? '目标节点当前不可用于更新，本次没有提交。');
      return;
    }
    if (contextReview !== null) {
      setBlockedText('节点模式或目标在确认过程中发生变化，请先复核并重新确认上下文后再提交。');
      return;
    }
    const nodeIds = selectedTargets.map((target) => target.nodeId);
    if (nodeIds.length === 0) {
      return;
    }
    // 提交前核对确认开始时依据的模式/目标上下文；已受理批次与回执恢复不经过这里
    if (onBeforeSubmit !== undefined) {
      setVerifyBusy(true);
      try {
        const check = await onBeforeSubmit(expectedSignatureRef.current);
        if (!active.current) return;
        if (!check.ok) {
          setBlockedText(check.reason ?? '提交前核对节点模式失败，本次没有提交。');
          return;
        }
      } catch (error: unknown) {
        setBlockedText(`提交前核对节点模式失败：${messageOf(error)}。本次没有提交。`);
        return;
      } finally {
        setVerifyBusy(false);
      }
    }
    const installs = installComponentsByNode(selectedComponentIds, selectedTargets);
    if (installs === undefined) {
      setBlockedText(
        '部分节点的安装意图与首装组件清单不一致，无法安全确认。请刷新节点列表核对节点实际状态后重试。',
      );
      return;
    }
    setBlockedText(null);
    const record: NodeSubmissionRecord = {
      inspectionId,
      componentIds: selectedComponentIds,
      confirmationId: createConfirmationId(),
      archiveSha256: targets.archiveSha256,
      size: targets.size,
      nodeIds,
      ...(Object.keys(installs).length === 0 ? {} : { installComponentsByNode: installs }),
      createdAt: Date.now(),
    };
    storeNodeSubmission(record);
    void runSubmit(record);
  }, [
    inspectionId,
    expectedArchiveSha256,
    runSubmit,
    selectedComponentIds,
    selectedTargets,
    submitting,
    targets,
    targetsPhase,
    lockedBlocked,
    lockedNodeId,
    lockedReason,
    contextReview,
    onBeforeSubmit,
    verifyBusy,
  ]);

  const footerHint =
    selectedComponentIds.length > 1
      ? '每台节点只上传一次压缩包，一并准备和应用所选插件'
      : selectedComponentIds[0] === FILE_COMPONENTS_ID
        ? '应用时将短暂重启节点管理服务，不停止游戏实例'
        : '确认后按各节点的代理设置上传压缩包';

  return (
    <>
      {!targetsEnabled ? (
        <div className={styles.nodeSection}>
          <span className={styles.sectionHint}>勾选上方插件后读取适用所有所选组件的节点</span>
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
                  {lockedNodeId === undefined ? (
                    <>
                      已选 <span className={pageStyles.mono}>{selectedCount}</span> /{' '}
                      <span className={pageStyles.mono}>{eligibleTargets.length}</span> 台可用
                    </>
                  ) : (
                    <>单节点已自动绑定目标，不再列出其他节点</>
                  )}
                </span>
              )}
            </div>
            <div className={styles.nodeToolbarRight}>
              {lockedNodeId === undefined &&
              targets !== undefined &&
              eligibleTargets.length > 0 ? (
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
          ) : targets === undefined || (lockedNodeId === undefined && targets.targets.length === 0) ? (
            <Empty title="暂无已登记节点" />
          ) : (
            <>
              {lockedNotice === null ? null : (
                <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="status">
                  <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
                  <div className={styles.inlineAlertBody}>
                    <span className={styles.inlineAlertTitle}>目标已变化，需要重新确认</span>
                    <p className={styles.inlineAlertText}>{lockedNotice}</p>
                    {lockedNodeId !== undefined &&
                    acknowledgedTarget !== lockedNodeId &&
                    !lockedBlocked ? (
                      <div className={styles.actions}>
                        <Button
                          size="small"
                          type="primary"
                          onClick={() => {
                            setAcknowledgedTarget(lockedNodeId);
                            expectedSignatureRef.current = contextSignature ?? '';
                            setContextReview(null);
                            setLockedNotice(null);
                          }}
                        >
                          使用新目标继续
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </div>
              )}

              {contextReview === null ? null : (
                <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="status">
                  <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
                  <div className={styles.inlineAlertBody}>
                    <span className={styles.inlineAlertTitle}>上下文已变化，需要重新确认</span>
                    <p className={styles.inlineAlertText}>{contextReview}</p>
                    <div className={styles.actions}>
                      <Button
                        size="small"
                        type="primary"
                        onClick={() => {
                          expectedSignatureRef.current = contextSignature ?? '';
                          setContextReview(null);
                        }}
                      >
                        重新确认上下文
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              {lockedNodeId !== undefined && lockedReason !== undefined ? (
                <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="alert">
                  <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
                  <div className={styles.inlineAlertBody}>
                    <span className={styles.inlineAlertTitle}>目标节点暂不可提交</span>
                    <p className={styles.inlineAlertText}>{lockedReason}</p>
                  </div>
                </div>
              ) : null}

              {lockedNodeId !== undefined && lockedTarget === undefined ? (
                <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="status">
                  <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
                  <div className={styles.inlineAlertBody}>
                    <span className={styles.inlineAlertTitle}>目标节点不在可选列表</span>
                    <p className={styles.inlineAlertText}>
                      目标 <span className={pageStyles.mono}>{lockedNodeId}</span>{' '}
                      当前不满足所选组件的要求，或已不在登记名册中；页面请手动切换目标。请按节点实际状态核对后再提交。
                    </p>
                  </div>
                </div>
              ) : null}

              <ul
                className={styles.nodeList}
                aria-label={lockedNodeId === undefined ? '节点操作选择' : '自动绑定的目标节点'}
              >
                {(lockedNodeId === undefined
                  ? targets.targets
                  : lockedTarget === undefined
                    ? []
                    : [lockedTarget]
                ).map((target) => {
                  const reason = (target.reason ?? '').trim();
                  const updateNotice = (target.updateNotice ?? '').trim();
                  const eligible = target.eligible;
                  const uploadLabel = target.uploadTransport === 'proxy'
                    ? '面板代理上传'
                    : target.uploadTransport === 'direct' ? '浏览器直传' : '';
                  const operationMeta = nodeOperationMeta(target.operation);
                  const actionLabel = eligible ? operationMeta.label : '不可选';
                  const installList = normalizeComponentIds(target.installComponentIds ?? []);
                  const installText =
                    target.operation === 'mixed' && installList.length > 0
                      ? `首装：${installList.join('、')}`
                      : '';
                  const content = (
                    <div className={styles.nodeChoiceContent}>
                      <div className={styles.nodeChoiceHead}>
                        <span className={styles.nodeName}>{textOr(target.name, '未命名节点')}</span>
                        <Tag size="small" color={eligible ? operationMeta.tone : 'grey'}>
                          {actionLabel}
                        </Tag>
                        {lockedNodeId === undefined ? null : (
                          <Tag size="small" type="ghost" color="grey">
                            自动绑定
                          </Tag>
                        )}
                      </div>
                      <div className={styles.nodeMeta}>
                        {uploadLabel ? <span>{uploadLabel}</span> : null}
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
                      {reason !== '' ? (
                        <span className={styles.nodeReason}>{reason}</span>
                      ) : !eligible ? (
                        <span className={styles.nodeReason}>当前不可选</span>
                      ) : null}
                      {eligible && installText !== '' ? (
                        <span className={`${styles.nodeReason} ${pageStyles.mono}`}>{installText}</span>
                      ) : null}
                      {eligible && updateNotice !== '' ? (
                        <span className={styles.noticeLine}>
                          <IconInfoCircle size="small" className={styles.noticeIcon} aria-hidden="true" />
                          <span>{updateNotice}</span>
                        </span>
                      ) : null}
                    </div>
                  );
                  return (
                    <li key={target.nodeId} className={styles.nodeItem}>
                      {lockedNodeId === undefined ? (
                        <Checkbox
                          className={styles.nodeChoice}
                          checked={eligible && selectedIds.includes(target.nodeId)}
                          disabled={!eligible || submitting}
                          onChange={(event) => toggleNode(target.nodeId, event.target.checked === true)}
                          aria-label={`选择节点 ${textOr(target.name, target.nodeId)}，${actionLabel}${uploadLabel ? `，${uploadLabel}` : ''}`}
                        >
                          {content}
                        </Checkbox>
                      ) : (
                        <div
                          className={styles.nodeChoice}
                          aria-label={`自动绑定目标 ${textOr(target.name, target.nodeId)}，${actionLabel}${uploadLabel ? `，${uploadLabel}` : ''}`}
                        >
                          {content}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {blockedText === null ? null : (
            <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="alert">
              <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
              <div className={styles.inlineAlertBody}>
                <span className={styles.inlineAlertTitle}>无法确认首装意图</span>
                <p className={styles.inlineAlertText}>{blockedText}</p>
              </div>
            </div>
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
          {targetsEnabled ? (
            <span className={styles.footerHint}>
              {lockedNodeId === undefined
                ? footerHint
                : '单节点已绑定目标；确认后才会按该节点的代理设置上传压缩包'}
            </span>
          ) : null}
          <Button
            type="primary"
            theme="solid"
            icon={<IconSend />}
            loading={submitting || verifyBusy}
            disabled={
              !targetsEnabled ||
              targetsPhase !== 'ready' ||
              selectedCount === 0 ||
              submitting ||
              verifyBusy ||
              contextReview !== null ||
              lockedBlocked
            }
            onClick={() => void confirmSubmit()}
          >
            {selectedCount > 0
              ? lockedNodeId === undefined
                ? `确认更新（${selectedCount} 台）`
                : '确认更新（目标节点）'
              : '确认更新'}
          </Button>
        </div>
      </div>
    </>
  );
}
