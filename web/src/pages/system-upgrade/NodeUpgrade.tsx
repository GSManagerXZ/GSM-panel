import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Banner, Button, Checkbox, Descriptions, Empty, Modal, Radio, RadioGroup, Skeleton, Tag, Typography } from '@douyinfe/semi-ui';
import { IconRefresh, IconSend } from '@douyinfe/semi-icons';
import {
  NodeApplicationError,
  createNodeApplication,
  getNodeTargets,
  listNodeApplications,
  type InspectionResult,
  type NodeApplicationBatch,
  type NodeTargetsResponse,
} from '../../api/systemUpgrade';
import { useApiResource } from '../../hooks/useApiResource';
import { formatBytes, formatUtc, messageOf } from '../../lib/format';
import {
  AGENT_COMPONENT_ID,
  FILE_COMPONENTS_ID,
  clearNodeBatch,
  clearNodeSubmission,
  createConfirmationId,
  findBatchForSubmission,
  nodeAgentIncluded,
  nodeComponentLabel,
  nodeFileComponentsIncluded,
  nodePluginChoices,
  nodeBatchCountsText,
  nodeBatchSummary,
  readNodeBatch,
  readNodeSubmission,
  shortId,
  storeNodeBatch,
  storeNodeSubmission,
  type NodeSubmissionRecord,
} from '../../lib/systemUpgradeNode';
import { platformLabel, textOr } from '../../lib/systemUpgrade';
import { NodeBatchDetail } from './NodeBatchDetail';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface NodeUpgradeProps {
  inspectionId?: string;
  /** 只有分析成功时才有结构化结果 */
  result?: InspectionResult;
  /** 首次分析仍在内存中的原文件；刷新后为 null，需要重新选择并计算摘要 */
  inspectionFile: File | null;
}

interface SubmitFailure {
  text: string;
  outcome: 'rejected' | 'uncertain';
}

type TargetsPhase = 'idle' | 'loading' | 'ready' | 'error';

function withoutPeriod(value: string): string {
  return value.trim().replace(/[。！？.!?]+$/u, '');
}

function clockText(time: number): string {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? '—' : formatUtc(date.toISOString());
}

/**
 * 节点组件升级：选组件、选点、独立确认、逐台直传与按批次核对回执。
 * 只读取已选组件的节点目标；默认不选任何节点。
 * 面板自升级仍由 PanelApply 独立确认，两者互不捆绑。
 */
export function NodeUpgrade({ inspectionId, result, inspectionFile }: NodeUpgradeProps) {
  const agentIncluded = nodeAgentIncluded(result);
  const fileComponentsIncluded = nodeFileComponentsIncluded(result);
  const pluginChoices = nodePluginChoices(result);
  const hasPlugins = (result?.nodeComponents ?? []).some((item) => item.kind === 'plugin');
  const hasFileExecutor = (result?.auxiliaryComponents ?? []).some((item) => item.kind === 'fileExecutor');
  const [choice, setChoice] = useState<{ inspectionId?: string; componentId: string }>({ componentId: '' });
  const componentId = agentIncluded ? AGENT_COMPONENT_ID : fileComponentsIncluded ? FILE_COMPONENTS_ID : choice.inspectionId === inspectionId && pluginChoices.includes(choice.componentId) ? choice.componentId : pluginChoices.length === 1 ? pluginChoices[0] : '';
  const targetsEnabled = inspectionId !== undefined && componentId !== '';

  const [targetResult, setTargetResult] = useState<{ inspectionId: string; data: NodeTargetsResponse } | undefined>(undefined);
  const targets = targetResult !== undefined && targetResult.inspectionId === inspectionId && targetResult.data.componentId === componentId ? targetResult.data : undefined;
  const [targetsPhase, setTargetsPhase] = useState<TargetsPhase>('idle');
  const [targetsError, setTargetsError] = useState<string | undefined>(undefined);
  const [targetsReloadToken, setTargetsReloadToken] = useState(0);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<SubmitFailure | null>(null);
  const [pendingSubmission, setPendingSubmission] = useState<NodeSubmissionRecord | undefined>(
    readNodeSubmission,
  );
  const [activeRecord, setActiveRecord] = useState(readNodeBatch);
  const [activeBatchId, setActiveBatchId] = useState<string | undefined>(() => readNodeBatch()?.batchId);
  const [activeInitialBatch, setActiveInitialBatch] = useState<NodeApplicationBatch | undefined>(undefined);
  const [autoStartBatchId, setAutoStartBatchId] = useState<string | undefined>(undefined);
  const [batchRunning, setBatchRunning] = useState(false);
  const submittingRef = useRef(false);

  const listLoad = useCallback(() => listNodeApplications(), []);
  const list = useApiResource(listLoad, 'node-applications');
  const reloadList = list.reload;
  const batches = list.dataKey === 'node-applications' ? list.data : undefined;

  useEffect(() => {
    if (!targetsEnabled || inspectionId === undefined) {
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
        if (
          result !== undefined &&
          data.archiveSha256.toLowerCase() !== result.archiveSha256.toLowerCase()
        ) {
          setTargetResult(undefined);
          setTargetsPhase('error');
          setTargetsError(
            '节点目标返回的整包摘要与当前预检不一致，已停止选择。请刷新预检后重试；不会提交节点操作。',
          );
          return;
        }
        if (data.componentId !== componentId) {
          setTargetResult(undefined);
          setTargetsPhase('error');
          setTargetsError('节点目标返回的组件与所选组件不一致，请刷新后重试；未提交节点操作。');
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
  }, [targetsEnabled, inspectionId, componentId, targetsReloadToken, result?.archiveSha256]);

  useEffect(() => {
    setSelectedIds([]);
    setConfirmOpen(false);
  }, [inspectionId, componentId, targets]);

  useEffect(() => {
    setSubmitError(null);
  }, [inspectionId]);

  useEffect(() => {
    if (pendingSubmission === undefined || batches === undefined) {
      return;
    }
    const match = findBatchForSubmission(batches, pendingSubmission);
    if (match === undefined) {
      return;
    }
    setActiveRecord({ componentId: match.componentId, inspectionId: match.inspectionId, batchId: match.id, archiveSha256: match.archiveSha256, size: match.size, startedAt: Date.now() });
    storeNodeBatch({
      componentId: match.componentId,
      inspectionId: match.inspectionId,
      batchId: match.id,
      archiveSha256: match.archiveSha256,
      size: match.size,
      startedAt: Date.now(),
    });
    clearNodeSubmission();
    setPendingSubmission(undefined);
    setActiveBatchId(match.id);
    setActiveInitialBatch(match);
    setAutoStartBatchId(undefined);
    setSubmitError(null);
  }, [batches, pendingSubmission]);

  useEffect(() => {
    if (activeBatchId === undefined || batches === undefined) {
      return;
    }
    const found = batches.find((batch) => batch.id === activeBatchId);
    if (found !== undefined && found.componentId === activeRecord?.componentId) {
      setActiveInitialBatch(found);
    }
  }, [batches, activeBatchId, activeRecord]);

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
  const canReuseFile = inspectionFile !== null && targets !== undefined && inspectionFile.size === targets.size;

  const sortedBatches = useMemo(() => {
    const value = [...(batches ?? [])];
    value.sort((left, right) => {
      const leftTime = Date.parse(left.createdAt);
      const rightTime = Date.parse(right.createdAt);
      const leftValue = Number.isFinite(leftTime) ? leftTime : 0;
      const rightValue = Number.isFinite(rightTime) ? rightTime : 0;
      if (leftValue !== rightValue) {
        return rightValue - leftValue;
      }
      return left.id.localeCompare(right.id);
    });
    return value;
  }, [batches]);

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
    setConfirmOpen(false);
    setTargetsPhase('loading');
    setSubmitError(null);
    setTargetsReloadToken((value) => value + 1);
  }, []);

  const runSubmit = useCallback(
    async (record: NodeSubmissionRecord) => {
      if (submittingRef.current) {
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      setSubmitError(null);
      try {
        const batch = await createNodeApplication(record.inspectionId, {
          componentId: record.componentId,
          confirmationId: record.confirmationId,
          archiveSha256: record.archiveSha256,
          nodeIds: record.nodeIds,
          ...(record.installNodeIds === undefined || record.installNodeIds.length === 0 ? {} : { installNodeIds: record.installNodeIds }),
        });
        if (findBatchForSubmission([batch], record) === undefined) {
          throw new NodeApplicationError(
            '面板返回的批次与本次确认的预检、整包摘要、节点集合或节点操作不一致，未采用这份回执。请刷新批次列表核对，不要重复确认。',
            { status: 202, outcome: 'uncertain' },
          );
        }
        setActiveRecord({ componentId: batch.componentId, inspectionId: batch.inspectionId, batchId: batch.id, archiveSha256: batch.archiveSha256, size: batch.size, startedAt: Date.now() });
        storeNodeBatch({
          componentId: batch.componentId,
          inspectionId: batch.inspectionId,
          batchId: batch.id,
          archiveSha256: batch.archiveSha256,
          size: batch.size,
          startedAt: Date.now(),
        });
        clearNodeSubmission();
        setPendingSubmission(undefined);
        setActiveBatchId(batch.id);
        setActiveInitialBatch(batch);
        setAutoStartBatchId(batch.id);
        setConfirmOpen(false);
        setSelectedIds([]);
        reloadList();
        setTargetsReloadToken((value) => value + 1);
      } catch (error: unknown) {
        const outcome = error instanceof NodeApplicationError ? error.outcome : 'uncertain';
        setSubmitError({ text: messageOf(error), outcome });
        setConfirmOpen(false);
        if (outcome === 'rejected') {
          clearNodeSubmission();
          setPendingSubmission(undefined);
          setTargetsReloadToken((value) => value + 1);
        } else {
          setPendingSubmission(record);
        }
        reloadList();
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [reloadList],
  );

  const openConfirm = useCallback(() => {
    if (selectedCount === 0 || batchRunning || pendingSubmission !== undefined) {
      return;
    }
    setSubmitError(null);
    setConfirmOpen(true);
  }, [batchRunning, pendingSubmission, selectedCount]);

  const closeConfirm = useCallback(() => {
    if (!submitting) {
      setConfirmOpen(false);
    }
  }, [submitting]);

  const confirmSubmit = useCallback(() => {
    if (
      inspectionId === undefined ||
      targets === undefined ||
      targets.componentId !== componentId ||
      targetsPhase !== 'ready' ||
      submitting ||
      submittingRef.current
    ) {
      return;
    }
    if (
      result !== undefined &&
      targets.archiveSha256.toLowerCase() !== result.archiveSha256.toLowerCase()
    ) {
      return;
    }
    const nodeIds = selectedTargets.map((target) => target.nodeId);
    if (nodeIds.length === 0) {
      return;
    }
    const record: NodeSubmissionRecord = {
      inspectionId,
      componentId,
      confirmationId: createConfirmationId(),
      archiveSha256: targets.archiveSha256,
      size: targets.size,
      nodeIds,
      installNodeIds: selectedTargets.filter((target) => target.operation === 'install').map((target) => target.nodeId),
      createdAt: Date.now(),
    };
    storeNodeSubmission(record);
    setPendingSubmission(record);
    void runSubmit(record);
  }, [inspectionId, componentId, result, runSubmit, selectedTargets, submitting, targets, targetsPhase]);

  const clearPending = useCallback(() => {
    clearNodeSubmission();
    setPendingSubmission(undefined);
    setSubmitError(null);
  }, []);

  const openBatch = useCallback(
    (batch: NodeApplicationBatch) => {
      if (batchRunning && batch.id !== activeBatchId) {
        return;
      }
      setActiveRecord({ componentId: batch.componentId, inspectionId: batch.inspectionId, batchId: batch.id, archiveSha256: batch.archiveSha256, size: batch.size, startedAt: Date.now() });
      storeNodeBatch({
        componentId: batch.componentId,
        inspectionId: batch.inspectionId,
        batchId: batch.id,
        archiveSha256: batch.archiveSha256,
        size: batch.size,
        startedAt: Date.now(),
      });
      setActiveBatchId(batch.id);
      setActiveInitialBatch(batch);
      setAutoStartBatchId(undefined);
      setSubmitError(null);
    },
    [activeBatchId, batchRunning],
  );

  const closeBatch = useCallback(() => {
    clearNodeBatch();
    setActiveRecord(undefined);
    setActiveBatchId(undefined);
    setActiveInitialBatch(undefined);
    setAutoStartBatchId(undefined);
  }, []);

  const handleAutoStartHandled = useCallback(() => {
    setAutoStartBatchId(undefined);
  }, []);

  const handleRunActiveChange = useCallback((active: boolean) => {
    setBatchRunning(active);
  }, []);

  const showHistory = sortedBatches.length > 0 || list.error !== undefined;
  const shouldRender =
    targetsEnabled || hasPlugins || hasFileExecutor ||
    activeBatchId !== undefined ||
    pendingSubmission !== undefined ||
    showHistory;
  if (!shouldRender) {
    return null;
  }

  const targetsTag = (() => {
    if (targetsPhase === 'loading' || targetsPhase === 'idle') {
      return <Tag color="grey">读取中</Tag>;
    }
    if (targetsPhase === 'error') {
      return <Tag color="red">读取失败</Tag>;
    }
    if (targets === undefined) {
      return <Tag color="grey">未读取</Tag>;
    }
    return eligibleTargets.length > 0 ? (
      <Tag color="blue">{eligibleTargets.length} 台可选</Tag>
    ) : (
      <Tag color="grey">没有可选节点</Tag>
    );
  })();

  const selectionPanel = inspectionId !== undefined && (agentIncluded || hasPlugins || hasFileExecutor) ? (
    <section
      className={styles.panel}
      aria-labelledby="node-upgrade-title"
      aria-busy={targetsEnabled && (targetsPhase === 'loading' || targetsPhase === 'idle' || submitting)}
    >
      <div className={styles.panelHead}>
        <div className={styles.headText}>
          <Typography.Title
            heading={5}
            component="h2"
            id="node-upgrade-title"
            className={styles.panelTitle}
          >
            {agentIncluded ? '节点 Agent 升级' : fileComponentsIncluded ? '节点文件组件组合升级' : '节点插件升级/安装'}
          </Typography.Title>
          <p className={styles.panelMeta}>
            {agentIncluded ? '只更新所选节点的 gsm-agent；插件请使用独立插件包。' : fileComponentsIncluded ? '将文件插件与文件执行器作为同一批次更新；首次安装需在 Linux 本机配置宿主环境。' : hasFileExecutor ? '本包不符合文件组件组合更新条件，请按下方说明使用本机入口。' : '先选择一个插件，再选择目标节点；节点不存在该插件时安装，已安装时升级。首次安装的启用状态按插件清单决定，节点会核对依赖；不会连带应用其他组件。'}
          </p>
        </div>
        {targetsEnabled ? targetsTag : null}
      </div>

      {hasFileExecutor && !fileComponentsIncluded ? (
        <Banner type="warning" fullMode={false} bordered icon={null} closeIcon={null}
          title="文件执行器组合包请在 Linux 本机安装或更新"
          description={(result?.nodeComponents ?? []).some((item) => item.kind === 'plugin' && item.id === 'file.manager') ? '请使用同批 Linux 本机安装入口：先更新 file.manager，已授权节点再选「更新运行环境 → 文件管理授权 → 更新现有文件执行器（保留授权）」。此包不开放插件批次。' : '请使用同批 Linux 本机安装入口更新包内组件；已授权节点可选「更新运行环境 → 文件管理授权 → 更新现有文件执行器（保留授权）」。此包不开放插件批次。'} />
      ) : null}
      {agentIncluded && hasPlugins ? <p className={styles.note}>混合包只提供 Agent 选点；如需更新插件，请使用独立插件包。</p> : null}
      {pluginChoices.length > 0 ? (
        <RadioGroup direction="vertical" name="upgrade-component" aria-label="选择要升级或安装的插件" value={componentId}
          disabled={submitting} onChange={(event) => {
            setTargetResult(undefined);
            setSelectedIds([]);
            setConfirmOpen(false);
            setTargetsPhase('loading');
            setChoice({ inspectionId, componentId: String(event.target.value) });
          }}>
          {pluginChoices.map((id) => <Radio key={id} value={id}><span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>{id}</span></Radio>)}
        </RadioGroup>
      ) : null}

      {!targetsEnabled ? (pluginChoices.length > 1 ? <p className={styles.note}>请选择一个插件以读取可选节点。</p> : null) : targetsPhase === 'loading' || targetsPhase === 'idle' || (targets === undefined && targetsPhase === 'ready') ? (
        <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
      ) : targetsPhase === 'error' ? (
        <>
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="读取可选节点失败"
            description={targetsError ?? '面板没有返回具体原因。'}
          />
          <div className={styles.actions}>
            <Button icon={<IconRefresh />} onClick={refreshTargets}>
              重试读取节点列表
            </Button>
          </div>
        </>
      ) : targets === undefined ? null : (
        <>
          <div className={styles.nodeFacts}>
            <span>
              目标组件 <span className={pageStyles.wrapAny}>{nodeComponentLabel(componentId)}</span>
            </span>
            <span>
              整包大小 <span className={pageStyles.mono}>{formatBytes(targets.size)}</span>
            </span>
            <span>
              可选节点{' '}
              <span className={pageStyles.mono}>
                {eligibleTargets.length} / {targets.targets.length}
              </span>{' '}
              台
            </span>
            <span>
              整包 SHA-256{' '}
              <span className={pageStyles.mono} title={targets.archiveSha256}>
                {shortId(targets.archiveSha256, 16)}
              </span>
            </span>
          </div>

          {targets.targets.length === 0 ? (
            <Empty
              title="没有已登记节点"
              description="面板没有返回可选节点。请先在「节点」入口登记节点并确认在线，再回来刷新节点列表。"
            />
          ) : (
            <>
              {eligibleTargets.length === 0 ? (
                <Banner
                  type="info"
                  fullMode={false}
                  bordered
                  icon={null}
                  closeIcon={null}
                  title="没有可选节点"
                  description="所有节点都不满足本次操作条件；原因直接写在下面每台节点行内，不依赖悬停。"
                />
              ) : null}

              <div className={styles.nodeListHead}>
                <Checkbox
                  checked={allSelected}
                  indeterminate={someSelected}
                  disabled={eligibleTargets.length === 0}
                  onChange={(event) => toggleAll(event.target.checked === true)}
                >
                  全选可操作节点
                </Checkbox>
                <span className={styles.metaText}>
                  已选 <span className={pageStyles.mono}>{selectedCount}</span> 台 · 默认不选
                </span>
              </div>

              <ul className={styles.nodeList} aria-label="节点操作选择">
                {targets.targets.map((target) => {
                  const reason = (target.reason ?? '').trim();
                  const eligible = target.eligible;
                  const meta = eligible ? (target.operation === 'install' ? '安装' : '升级') : '不可选';
                  return (
                    <li key={target.nodeId} className={styles.nodeItem}>
                      <Checkbox
                        className={styles.nodeChoice}
                        checked={eligible && selectedIds.includes(target.nodeId)}
                        disabled={!eligible}
                        onChange={(event) => toggleNode(target.nodeId, event.target.checked === true)}
                        aria-label={`选择节点 ${textOr(target.name, target.nodeId)}（${target.nodeId}），${meta}`}
                        extra={
                          reason !== '' ? (
                            <span className={styles.nodeReason}>
                              {eligible ? '说明' : '不可选原因'}：{reason}
                            </span>
                          ) : !eligible ? (
                            <span className={styles.nodeReason}>面板没有说明不可选原因。</span>
                          ) : undefined
                        }
                      >
                        <div className={styles.nodeChoiceContent}>
                          <div className={styles.nodeChoiceHead}>
                            <span className={styles.nodeName}>{textOr(target.name, '未命名节点')}</span>
                            <Tag size="small" color={eligible ? 'green' : 'grey'}>
                              {meta}
                            </Tag>
                          </div>
                          <div className={styles.nodeMeta}>
                            <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>
                              {target.nodeId}
                            </span>
                            {target.os === undefined ? null : (
                              <span>系统 {platformLabel(target.os)}</span>
                            )}
                            {target.arch === undefined ? null : <span>架构 {target.arch}</span>}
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
            </>
          )}

          {submitError?.outcome === 'rejected' ? (
            <Banner
              type="danger"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="确认未受理"
              description={submitError.text}
            />
          ) : null}

          <div className={styles.actions}>
            <Button
              type="primary"
              theme="solid"
              icon={<IconSend />}
              disabled={
                selectedCount === 0 || submitting || batchRunning || pendingSubmission !== undefined
              }
              title={
                batchRunning
                  ? '已有节点直传在运行，完成或停止后再确认新批次'
                  : pendingSubmission !== undefined
                    ? '上一次确认结果待核对，请先处理待核对记录'
                    : undefined
              }
              onClick={openConfirm}
            >
              确认所选节点操作
            </Button>
            <Button icon={<IconRefresh />} onClick={refreshTargets}>
              刷新节点列表
            </Button>
          </div>

          <p className={styles.note}>
            默认不选节点；没有目标不会创建批次。节点资格由后端按身份、在线状态、OS/架构及节点包策略逐台判断，不可选原因已直接写在节点行内；这里只是初筛，每次领票前还会重新核对，初筛不替代节点最终预检。确认后由本浏览器逐台直接上传，面板不转发包内容；关闭页面可回来按批次核对，不会自动重传。
          </p>
        </>
      )}
    </section>
  ) : null;

  const pendingPanel =
    pendingSubmission === undefined ? null : (
      <section className={styles.panel} aria-labelledby="node-pending-title">
        <div className={styles.panelHead}>
          <div className={styles.headText}>
            <Typography.Title
              heading={5}
              component="h2"
              id="node-pending-title"
              className={styles.panelTitle}
            >
              节点操作确认待核对
            </Typography.Title>
            <p className={styles.panelMeta}>
              确认请求没有收到批次回执；请按原确认编号核对批次列表。
            </p>
          </div>
          <Tag color="amber">等待核对</Tag>
        </div>

        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="没有收到批次回执"
          description={
            submitError?.outcome === 'uncertain'
              ? `${withoutPeriod(submitError.text)}。面板可能已经创建批次；请先刷新批次列表，不要重复确认。`
              : '确认请求在网络中断、超时或页面切换后没有留下批次编号。面板可能已经创建批次，也可能没有。请先刷新批次列表核对。'
          }
        />

        <Descriptions
          align="left"
          data={[
            { key: '目标组件', value: <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>{nodeComponentLabel(pendingSubmission.componentId)}</span> },
            {
              key: '预检编号',
              value: (
                <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>
                  {pendingSubmission.inspectionId}
                </span>
              ),
            },
            {
              key: '确认编号',
              value: (
                <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>
                  {pendingSubmission.confirmationId}
                </span>
              ),
            },
            {
              key: '整包 SHA-256',
              value: (
                <span
                  className={`${pageStyles.mono} ${pageStyles.wrapAny}`}
                  title={pendingSubmission.archiveSha256}
                >
                  {pendingSubmission.archiveSha256}
                </span>
              ),
            },
            {
              key: '目标节点',
              value: <span className={pageStyles.mono}>{pendingSubmission.nodeIds.length} 台（安装 {(pendingSubmission.installNodeIds ?? []).length} 台，升级 {pendingSubmission.nodeIds.length - (pendingSubmission.installNodeIds ?? []).length} 台）</span>,
            },
            {
              key: '发起时间（UTC）',
              value: <span className={pageStyles.mono}>{clockText(pendingSubmission.createdAt)}</span>,
            },
          ]}
        />

        {pendingSubmission.inspectionId !== inspectionId ? (
          <p className={styles.note}>
            这份待核对记录来自另一个预检；当前页面没有该预检的节点列表。批次回执仍可在下方按批次编号查找。
          </p>
        ) : null}

        {list.error === undefined ? null : (
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="刷新批次列表失败"
            description={`${list.error} 当前不能确认批次是否已创建；请稍后重试，或按原确认编号核对。`}
          />
        )}

        <div className={styles.actions}>
          <Button icon={<IconRefresh />} onClick={reloadList} loading={list.phase === 'loading'}>
            刷新批次列表
          </Button>
          <Button theme="borderless" onClick={clearPending} disabled={submitting}>
            清除本地待核对记录
          </Button>
        </div>

        <p className={styles.note}>
          页面不会重发不确定的确认请求；清除本地记录只影响本机提示，请先核对批次回执。
        </p>
      </section>
    );

  const historyPanel = showHistory ? (
    <section className={styles.panel} aria-labelledby="node-batches-title">
      <div className={styles.panelHead}>
        <div className={styles.headText}>
          <Typography.Title
            heading={5}
            component="h2"
            id="node-batches-title"
            className={styles.panelTitle}
          >
            节点操作批次
          </Typography.Title>
          <p className={styles.panelMeta}>
            关闭或刷新页面后可按批次编号找回本人批次；查看回执不会重传或重新签票。
          </p>
        </div>
        <Button icon={<IconRefresh />} loading={list.phase === 'loading'} onClick={reloadList}>
          刷新列表
        </Button>
      </div>

      {list.error === undefined ? null : (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="刷新批次列表失败"
          description={`${list.error}${batches === undefined ? '' : ' 当前显示的是上一次读取结果。'}`}
        />
      )}

      {batches === undefined ? (
        <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
      ) : sortedBatches.length === 0 ? (
        <Empty
          title="还没有节点操作批次"
          description="选择节点并确认后，批次会出现在这里；关闭页面也可以回来核对。"
        />
      ) : (
        <ul className={styles.batchList} aria-label="节点操作批次列表">
          {sortedBatches.map((batch) => {
            const summary = nodeBatchSummary(batch.targets);
            const counts = nodeBatchCountsText(batch.targets);
            const active = batch.id === activeBatchId && batch.componentId === activeRecord?.componentId;
            return (
              <li
                key={batch.id}
                className={`${styles.batchItem} ${active ? styles.batchItemActive : ''}`}
                aria-current={active ? 'true' : undefined}
              >
                <div className={styles.batchHead}>
                  <div className={styles.batchTitleLine}>
                    <span className={styles.batchTitle}>
                      批次 <span className={pageStyles.mono}>{shortId(batch.id, 18)}</span>
                    </span>
                    <Tag size="small" color={summary.tone}>
                      {summary.label}
                    </Tag>
                  </div>
                  <Button
                    size="small"
                    theme={active ? 'light' : 'borderless'}
                    disabled={active || (batchRunning && !active)}
                    title={
                      batchRunning && !active
                        ? '已有节点直传在运行，完成或停止后再切换批次'
                        : undefined
                    }
                    onClick={() => openBatch(batch)}
                  >
                    {active ? '正在查看' : '查看回执'}
                  </Button>
                </div>
                <div className={styles.batchMeta}>
                  <span>组件 <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>{nodeComponentLabel(batch.componentId)}</span></span>
                  <span>
                    预检{' '}
                    <span className={pageStyles.mono}>{shortId(batch.inspectionId, 12)}</span>
                  </span>
                  <span className={pageStyles.mono}>{formatUtc(batch.createdAt)}</span>
                  <span>
                    <span className={pageStyles.mono}>{batch.targets.length}</span> 台 ·{' '}
                    <span className={pageStyles.mono}>{formatBytes(batch.size)}</span>
                  </span>
                </div>
                <p className={styles.batchCounts}>{counts}</p>
              </li>
            );
          })}
        </ul>
      )}

      <p className={styles.note}>
        批次列表只按当前账号读取；不会自动重传、重新签票或重新派发写请求。
      </p>
    </section>
  ) : null;

  return (
    <div className={styles.nodeUpgrade}>
      {selectionPanel}
      {activeBatchId === undefined ? null : (
        <NodeBatchDetail
          key={`${activeBatchId}:${activeRecord?.componentId ?? ''}`}
          batchId={activeBatchId}
          initialBatch={activeInitialBatch}
          expectedComponentId={activeRecord?.componentId}
          autoStart={autoStartBatchId === activeBatchId}
          inspectionId={inspectionId}
          inspectionFile={inspectionFile}
          inspectionArchiveSha256={result?.archiveSha256}
          onClose={closeBatch}
          onBatchChanged={reloadList}
          onAutoStartHandled={handleAutoStartHandled}
          onRunActiveChange={handleRunActiveChange}
        />
      )}
      {pendingPanel}
      {historyPanel}

      {confirmOpen && targets !== undefined ? (
        <Modal
          visible={confirmOpen}
          title="确认所选节点的组件操作"
          onCancel={closeConfirm}
          footer={null}
          maskClosable={false}
          closeOnEsc={!submitting}
          closable={!submitting}
          width={560}
          style={{ maxWidth: 'calc(100vw - 24px)' }}
          bodyStyle={{ maxHeight: '70vh', overflowY: 'auto' }}
        >
          <Descriptions
            align="left"
            data={[
              {
                key: '目标组件',
                value: <span className={pageStyles.wrapAny}>{nodeComponentLabel(componentId)}</span>,
              },
              {
                key: '预检编号',
                value: (
                  <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>
                    {textOr(inspectionId)}
                  </span>
                ),
              },
              {
                key: '整包大小',
                value: <span className={pageStyles.mono}>{formatBytes(targets.size)}</span>,
              },
              {
                key: '整包 SHA-256',
                value: (
                  <span
                    className={`${pageStyles.mono} ${pageStyles.wrapAny}`}
                    title={targets.archiveSha256}
                  >
                    {targets.archiveSha256}
                  </span>
                ),
              },
            ]}
          />

          <div className={styles.confirmNodes}>
            <span className={pageStyles.filterLabel}>目标节点（{selectedCount} 台）</span>
            <ul className={styles.confirmNodeList}>
              {selectedTargets.map((target) => (
                <li key={target.nodeId}>
                  <strong>{target.operation === 'install' ? '安装' : '升级'}</strong>：{' '}
                  <span>{textOr(target.name, '未命名节点')}</span>{' '}
                  <span className={pageStyles.mono}>{target.nodeId}</span>
                </li>
              ))}
            </ul>
          </div>

          <Banner
            type="warning"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="浏览器会逐台直接上传到节点"
            description={agentIncluded ? '面板不转发包内容。每台节点单独领票、上传并应用，一台失败不会撤销其他台。Agent 换版时节点可能短暂断开。' : fileComponentsIncluded ? '每台节点在同一批次更新 file.manager 和 gsm-file-executor，保留既有授权。真正应用时会短暂停止并重启原 Agent 管理服务，连接和文件操作短暂中断；两项均无需更新时不重启。不更换 Agent 本体，不停止游戏、Runner 或容器，不更新面板或其他组件。一台失败不会撤销其他台。' : '面板不转发包内容。每台节点单独领票、上传并按上方意图安装或升级所选插件；首次安装的启用状态按插件清单决定，由节点核对依赖。一台失败不会撤销其他台；不会更新其他插件或 Agent。'}
          />

          {canReuseFile ? (
            <p className={styles.note}>
              首轮直传会继续使用预检时选择的原文件，不会重复计算摘要。
            </p>
          ) : (
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="确认后需要重新选择发行包"
              description="当前页面没有预检时使用的原文件，或文件大小与批次记录不一致。创建批次后需要选择同一文件并在本地计算 SHA-256，匹配后才会开始直传；批次回执可随时回来查看。"
            />
          )}

          <p className={styles.note}>本次只应用所选组件，不会同时更新面板或其他节点组件。</p>

          <p className={styles.note}>
            关闭页面不会取消已受理的节点任务；浏览器直传进行中离开页面会中止传输，回来后只能刷新回执核对，不会自动重传或重新签票。
          </p>

          {submitError?.outcome === 'rejected' ? (
            <Banner
              type="danger"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="确认未受理"
              description={submitError.text}
            />
          ) : null}

          <div className={pageStyles.dialogActions}>
            <Button htmlType="button" disabled={submitting} onClick={closeConfirm}>
              取消
            </Button>
            <Button
              type="primary"
              theme="solid"
              loading={submitting}
              disabled={submitting || selectedCount === 0}
              onClick={confirmSubmit}
            >
              确认并开始
            </Button>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
