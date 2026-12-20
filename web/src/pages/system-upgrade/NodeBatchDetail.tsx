import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { nodesApi } from '../../api/nodes';
import { checkBatchPolicies } from '../../lib/deploymentMode';
import { useUpgradeBlockReason } from '../../status/StatusProvider';
import { Button, Empty, Progress, Skeleton, Tag } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArchive,
  IconRefresh,
  IconStop,
  IconUpload,
} from '@douyinfe/semi-icons';
import {
  NodeApplicationError,
  NodeUploadHttpError,
  NodeUploadTicketError,
  createNodeApplication,
  createNodeUploadTicket,
  getNodeApplication,
  listNodeApplications,
  markNodeUploaded,
  putArchiveToNode,
  type NodeApplicationBatch,
  type NodeUploadTicket,
} from '../../api/systemUpgrade';
import { StatusDot } from '../../components/StatusDot';
import { useNodeApplicationPolling } from '../../hooks/useNodeApplicationPolling';
import { formatBytes, messageOf } from '../../lib/format';
import { textOr } from '../../lib/systemUpgrade';
import type { UpgradeStepBarStatus } from '../../lib/systemUpgradeFlow';
import { verifyFileSha256 } from '../../lib/systemUpgradeHash';
import {
  FILE_COMPONENTS_ID,
  NODE_BATCH_POLL_MS,
  NODE_UPLOAD_TIMEOUT_MS,
  clearNodeBatch,
  clearNodeSubmission,
  findBatchForSubmission,
  nodeBatchCountsText,
  nodeBatchSummary,
  nodeOperationMeta,
  nodeSelectionLabel,
  nodeTargetStatusMeta,
  normalizeComponentIds,
  pendingUploadNodes,
  sameComponentSet,
  sameNodeBatch,
  shortId,
  storeNodeBatch,
  uploadAbortedIssue,
  uploadHttpIssue,
  proxyUploadIssue,
  resolveNodeUpload,
  uploadNetworkIssue,
  uploadTimeoutIssue,
  type NodeSubmissionRecord,
  type NodeUploadIssue,
} from '../../lib/systemUpgradeNode';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

type RunPhase = 'idle' | 'checking' | 'ticket' | 'uploading' | 'proxyUploading' | 'notifying' | 'stopping';

interface NodeBatchDetailProps {
  batchId?: string;
  initialBatch?: NodeApplicationBatch;
  expectedComponentIds?: string[];
  pendingSubmission?: NodeSubmissionRecord;
  pendingReason?: string;
  autoStart: boolean;
  inspectionId?: string;
  inspectionFile: File | null;
  inspectionArchiveSha256?: string;
  canBackToConfirm?: boolean;
  onBatchResolved?: (batch: NodeApplicationBatch) => void;
  onSubmissionCleared?: () => void;
  /** 上传或本地校验进行中时告知页面锁住其他批次切换 */
  onBusyChange?: (busy: boolean) => void;
  onStatusChange?: (status: UpgradeStepBarStatus) => void;
  onBackToConfirm?: () => void;
  onFinish: () => void;
  onAutoStartHandled: () => void;
}

/** 同一文档内同一批次只允许一个上传循环，避免 StrictMode 或重挂载重复签票 */
const ACTIVE_RUNS = new Set<string>();

function withoutPeriod(value: string): string {
  return value.trim().replace(/[。！？.!?]+$/u, '');
}

function ticketIssue(error: unknown): NodeUploadIssue {
  if (error instanceof NodeUploadTicketError) {
    if (error.status === 404) {
      return {
        title: '批次或节点不存在',
        message: error.message,
        uncertain: false,
        tone: 'danger',
      };
    }
    if (error.status === 409) {
      return {
        title: '节点暂不可领取上传票据',
        message: error.message,
        uncertain: true,
        tone: 'warning',
      };
    }
    if (error.outcome === 'uncertain') {
      return {
        title: '领取上传票据结果未确认',
        message: error.message,
        uncertain: true,
        tone: 'warning',
      };
    }
    return {
      title: '领取上传票据失败',
      message: error.message,
      uncertain: false,
      tone: 'danger',
    };
  }
  return {
    title: '领取上传票据失败',
    message: messageOf(error),
    uncertain: true,
    tone: 'warning',
  };
}

function putIssue(
  error: unknown,
  context: { timedOut: boolean; aborted: boolean; plaintext: boolean; proxy: boolean },
): NodeUploadIssue {
  if (error instanceof NodeUploadHttpError) {
    return context.proxy
      ? proxyUploadIssue(error.status, error.reason)
      : uploadHttpIssue(error.status, error.reason, context.plaintext);
  }
  if (context.timedOut) {
    return context.proxy ? proxyUploadIssue('timeout') : uploadTimeoutIssue();
  }
  if (context.aborted || (error instanceof Error && error.name === 'AbortError')) {
    return context.proxy ? proxyUploadIssue('aborted') : uploadAbortedIssue();
  }
  return context.proxy ? proxyUploadIssue('network') : uploadNetworkIssue(context.plaintext);
}

function withNodeIssue(
  issue: NodeUploadIssue,
  node: { nodeId: string; name: string },
): NodeUploadIssue {
  const label = textOr(node.name, node.nodeId);
  return { ...issue, message: `${label}：${issue.message}` };
}

function uploadedIssue(error: unknown): NodeUploadIssue {
  return {
    title: '核对传输结果失败',
    message: messageOf(error),
    uncertain: true,
    tone: 'warning',
  };
}

function runPhaseText(phase: RunPhase, nodeLabel: string | undefined): string {
  switch (phase) {
    case 'checking':
      return '正在核对批次…';
    case 'ticket':
      return `正在为 ${nodeLabel ?? '节点'} 领取上传票据…`;
    case 'proxyUploading':
      return `正在通过面板代理上传到 ${nodeLabel ?? '节点'}…`;
    case 'uploading':
      return `正在直传到 ${nodeLabel ?? '节点'}…`;
    case 'notifying':
      return '正在核对节点存档…';
    case 'stopping':
      return '正在停止上传…';
    default:
      return '';
  }
}

/**
 * 步骤三节点更新结果与浏览器上传：
 * - 正常模式：按批次编号轮询回执，自动复用步骤一原文件上传，刷新后支持本地 SHA-256 校验续传。
 * - 对账模式：当确认请求丢回执时，按原确认编号核对或幂等重试，不产生重复批次。
 */
export function NodeBatchDetail(props: NodeBatchDetailProps) {
  if (props.batchId === undefined && props.pendingSubmission !== undefined) {
    return (
      <PendingSubmissionReconcile
        submission={props.pendingSubmission}
        reason={props.pendingReason}
        canBackToConfirm={props.canBackToConfirm}
        onBatchResolved={props.onBatchResolved}
        onSubmissionCleared={props.onSubmissionCleared}
        onStatusChange={props.onStatusChange}
        onBackToConfirm={props.onBackToConfirm}
        onFinish={props.onFinish}
      />
    );
  }
  return <ActiveNodeBatchView {...props} batchId={props.batchId ?? ''} />;
}

interface PendingSubmissionReconcileProps {
  submission: NodeSubmissionRecord;
  reason?: string;
  canBackToConfirm?: boolean;
  onBatchResolved?: (batch: NodeApplicationBatch) => void;
  onSubmissionCleared?: () => void;
  onStatusChange?: (status: UpgradeStepBarStatus) => void;
  onBackToConfirm?: () => void;
  onFinish: () => void;
}

// 仅在待写目标集合变化时查询，轮询原批次不重复读取插件库存。
function useBatchPolicies(ids: string[]) {
  const readOnly = useUpgradeBlockReason() !== undefined;
  const key = readOnly || ids.length === 0 ? '' : JSON.stringify(ids);
  const [checked, setChecked] = useState<{ key: string; reasons: Map<string, string | undefined> }>();
  useEffect(() => {
    setChecked(undefined);
    if (!key) return;
    let current = true;
    void checkBatchPolicies(JSON.parse(key), nodesApi.listPlugins).then((reasons) => {
      if (current) setChecked({ key, reasons });
    });
    return () => { current = false; };
  }, [key]);
  const reasons = checked?.key === key ? checked.reasons : undefined;
  return { readOnly, reasons, loading: !!key && reasons === undefined };
}

function PendingSubmissionReconcile({
  submission,
  reason,
  canBackToConfirm = false,
  onBatchResolved,
  onSubmissionCleared,
  onStatusChange,
  onBackToConfirm,
  onFinish,
}: PendingSubmissionReconcileProps) {
  const [checking, setChecking] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(reason ?? null);
  const busyRef = useRef(false);
  const { readOnly, reasons, loading } = useBatchPolicies(submission.nodeIds);
  const blocked = reasons && [...reasons.values()].find(Boolean);
  const canRetry = !readOnly && reasons !== undefined && !blocked;

  useEffect(() => {
    onStatusChange?.('warning');
  }, [onStatusChange]);

  const adoptBatch = useCallback(
    (batch: NodeApplicationBatch) => {
      storeNodeBatch({
        componentIds: batch.componentIds,
        inspectionId: batch.inspectionId,
        batchId: batch.id,
        archiveSha256: batch.archiveSha256,
        size: batch.size,
        startedAt: Date.now(),
      });
      clearNodeSubmission();
      onBatchResolved?.(batch);
    },
    [onBatchResolved],
  );

  const checkServer = useCallback(async (quiet = false) => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    if (!quiet) {
      setChecking(true);
    }
    try {
      const batches = await listNodeApplications();
      const matched = findBatchForSubmission(batches, submission);
      if (matched !== undefined) {
        adoptBatch(matched);
        return;
      }
      if (!quiet) {
        setErrorText('暂未查到该确认编号对应的批次，可刷新核对。');
      }
    } catch (error: unknown) {
      if (!quiet) {
        setErrorText(messageOf(error));
      }
    } finally {
      busyRef.current = false;
      if (!quiet) {
        setChecking(false);
      }
    }
  }, [adoptBatch, submission]);

  useEffect(() => {
    void checkServer();
  }, [checkServer]);

  // 确认回执丢失后，页面可见时按原确认编号只读核对批次列表；只查原编号是否已生成，不重发确认请求
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void checkServer(true);
      }
    }, NODE_BATCH_POLL_MS);
    return () => window.clearInterval(timer);
  }, [checkServer]);

  const retrySameConfirmation = useCallback(async () => {
    if (!canRetry || busyRef.current) {
      return;
    }
    busyRef.current = true;
    setRetrying(true);
    setErrorText(null);
    try {
      const batch = await createNodeApplication(submission.inspectionId, submission);
      if (findBatchForSubmission([batch], submission) === undefined) {
        setErrorText('返回的批次信息与原确认不一致，请刷新核对。');
        return;
      }
      adoptBatch(batch);
    } catch (error: unknown) {
      const outcome = error instanceof NodeApplicationError ? error.outcome : 'uncertain';
      const text = messageOf(error);
      if (outcome === 'rejected') {
        clearNodeSubmission();
        onSubmissionCleared?.();
      } else {
        setErrorText(text);
      }
    } finally {
      busyRef.current = false;
      setRetrying(false);
    }
  }, [adoptBatch, canRetry, onSubmissionCleared, submission]);

  const handleDiscard = useCallback(() => {
    clearNodeSubmission();
    if (canBackToConfirm && onBackToConfirm !== undefined) {
      onBackToConfirm();
    } else {
      onSubmissionCleared?.();
      onFinish();
    }
  }, [canBackToConfirm, onBackToConfirm, onFinish, onSubmissionCleared]);

  return (
    <>
      <div className={styles.resultHeader}>
        <div className={styles.resultTitleBlock}>
          <h2 className={styles.resultTitle}>{nodeSelectionLabel(submission.componentIds)}</h2>
          <Tag type="light" color="amber">
            核对提交中
          </Tag>
        </div>
        <Button size="small" icon={<IconRefresh />} loading={checking} onClick={() => void checkServer()}>
          刷新核对
        </Button>
      </div>

      <div className={styles.factRow}>
        <span className={styles.factItem}>
          <span>确认编号</span>
          <span className={`${styles.factValue} ${pageStyles.mono}`} title={submission.confirmationId}>
            {shortId(submission.confirmationId, 16)}
          </span>
        </span>
        <span className={styles.factItem}>
          <span>组件</span>
          <span className={styles.factValue}>{submission.componentIds.length} 个</span>
        </span>
        <span className={styles.factItem}>
          <span>节点</span>
          <span className={`${styles.factValue} ${pageStyles.mono}`}>{submission.nodeIds.length} 台</span>
        </span>
      </div>

      <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="status">
        <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
        <div className={styles.inlineAlertBody}>
          <span className={styles.inlineAlertTitle}>确认回执未收到</span>
          <p className={styles.inlineAlertText}>
            {errorText ?? '正在按原确认编号核对批次状态，不会产生重复任务。'}
          </p>
        </div>
      </div>

      {loading || blocked ? (
        <p className={styles.footerHint} role="status">
          {loading ? '正在核实原批次节点的部署策略…' : `原目标不能按原编号重试。${blocked}`}
        </p>
      ) : null}
      {readOnly ? null : (
        <div className={styles.stepFooter}>
          <Button theme="borderless" disabled={checking || retrying} onClick={handleDiscard}>
            {canBackToConfirm ? '返回确认' : '上传新压缩包'}
          </Button>
          <div className={styles.footerRight}>
            <Button
              type="primary"
              theme="solid"
              loading={retrying}
              disabled={!canRetry || checking || retrying}
              onClick={retrySameConfirmation}
            >
              按原编号重试
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

interface ActiveNodeBatchViewProps extends NodeBatchDetailProps {
  batchId: string;
}

function ActiveNodeBatchView({
  batchId,
  initialBatch,
  expectedComponentIds,
  autoStart,
  inspectionId,
  inspectionFile,
  inspectionArchiveSha256,
  canBackToConfirm = false,
  onBusyChange,
  onStatusChange,
  onBackToConfirm,
  onFinish,
  onAutoStartHandled,
}: ActiveNodeBatchViewProps) {
  const polling = useNodeApplicationPolling(batchId, batchId !== '');
  const reloadPolling = polling.reload;
  const [batch, setBatch] = useState<NodeApplicationBatch | undefined>(initialBatch);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileState, setFileState] = useState<'idle' | 'hashing' | 'ready' | 'error'>('idle');
  const [hashProgress, setHashProgress] = useState(0);
  const [fileError, setFileError] = useState<string | null>(null);
  const [runActive, setRunActive] = useState(false);
  const [runNodeId, setRunNodeId] = useState<string | undefined>(undefined);
  const [runPhase, setRunPhase] = useState<RunPhase>('idle');
  const [runIssue, setRunIssue] = useState<NodeUploadIssue | null>(null);
  const [plaintext, setPlaintext] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const hashAbortRef = useRef<AbortController | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const runTokenRef = useRef(0);
  const runActiveRef = useRef(false);
  const stopRequestedRef = useRef(false);
  const mountedRef = useRef(true);
  const autoStartDoneRef = useRef(false);
  const candidateTriedRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hashAbortRef.current?.abort();
      stopRequestedRef.current = true;
      runTokenRef.current += 1;
      uploadAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const busy = runActive || fileState === 'hashing';
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [fileState, onBusyChange, runActive]);

  useEffect(() => {
    if (
      polling.data !== undefined &&
      !runActiveRef.current &&
      (expectedComponentIds === undefined ||
        sameComponentSet(polling.data.componentIds, expectedComponentIds))
    ) {
      setBatch((current) =>
        current === undefined || sameNodeBatch(current, polling.data!) ? polling.data : current,
      );
    }
  }, [polling.data, expectedComponentIds]);

  useEffect(() => {
    if (batch !== undefined && nodeBatchSummary(batch.targets).good) {
      setRunIssue(null);
    }
  }, [batch]);

  const trustedFile = useMemo(() => {
    if (batch === undefined || inspectionFile === null) {
      return null;
    }
    if (batch.inspectionId !== inspectionId || inspectionFile.size !== batch.size) {
      return null;
    }
    if (
      inspectionArchiveSha256 !== undefined &&
      inspectionArchiveSha256.trim().toLowerCase() !== batch.archiveSha256.toLowerCase()
    ) {
      return null;
    }
    return inspectionFile;
  }, [batch, inspectionFile, inspectionId, inspectionArchiveSha256]);

  /**
   * 页面里还留着另一个预检的同一压缩包时，可以复用，但必须先按批次摘要做本地校验；
   * 同一预检的原文件已在 trustedFile 里直接复用。
   */
  const candidateFile = useMemo(() => {
    if (batch === undefined || inspectionFile === null || batch.inspectionId === inspectionId) {
      return null;
    }
    if (inspectionFile.size !== batch.size) {
      return null;
    }
    const knownSha = (inspectionArchiveSha256 ?? '').trim().toLowerCase();
    if (knownSha !== '' && knownSha !== batch.archiveSha256.toLowerCase()) {
      return null;
    }
    return inspectionFile;
  }, [batch, inspectionFile, inspectionId, inspectionArchiveSha256]);

  const manualFile = fileState === 'ready' ? selectedFile : null;
  const resolvedFile = manualFile ?? trustedFile;

  const receiptMismatch =
    polling.data !== undefined &&
    ((expectedComponentIds !== undefined &&
      !sameComponentSet(polling.data.componentIds, expectedComponentIds)) ||
      (batch !== undefined && !sameNodeBatch(batch, polling.data)));
  const targets = batch?.targets ?? [];
  const pending = batch === undefined ? [] : pendingUploadNodes(batch);
  const { readOnly, reasons, loading } = useBatchPolicies(pending.map((node) => node.nodeId));
  const pendingUnsigned = pending.filter(({ nodeId }) => reasons?.has(nodeId) && !reasons.get(nodeId));
  useLayoutEffect(() => {
    if (!readOnly) return;
    // 已发出的请求仍按原编号轮询；不再签票、上传或通知推进。
    runTokenRef.current += 1;
    autoStartDoneRef.current = true;
  }, [readOnly]);
  const pendingTicketed = targets.filter(
    (target) => target.status === 'pending' && (target.uploadId ?? '').trim() !== '',
  );
  const summary = batch === undefined ? undefined : nodeBatchSummary(targets);
  const countsText = batch === undefined ? '' : nodeBatchCountsText(targets);
  const waitingUpload = pendingUnsigned.length > 0;

  const stepStatus: UpgradeStepBarStatus = (() => {
    if (receiptMismatch || polling.failureKind === 'missing') {
      return 'error';
    }
    if (polling.failureKind === 'auth' || polling.failureKind === 'forbidden') {
      return 'warning';
    }
    if (runActive) {
      return 'process';
    }
    if (summary === undefined) {
      return polling.exhausted ? 'error' : 'process';
    }
    if (summary.good) {
      return 'finish';
    }
    if (summary.active) {
      return 'process';
    }
    if (summary.tone === 'red') {
      return 'error';
    }
    if (summary.attention) {
      return 'warning';
    }
    return 'process';
  })();

  useEffect(() => {
    onStatusChange?.(stepStatus);
  }, [onStatusChange, stepStatus]);

  const runNode = runNodeId === undefined ? undefined : targets.find((target) => target.nodeId === runNodeId);
  const runNodeLabel = runNode === undefined ? runNodeId : textOr(runNode.name, runNode.nodeId);
  const phaseText = runPhaseText(runPhase, runNodeLabel);

  const cancelHash = useCallback(() => {
    hashAbortRef.current?.abort();
    hashAbortRef.current = null;
    setFileState('idle');
    setHashProgress(0);
    setFileError(null);
    setSelectedFile(null);
  }, []);

  const verifyFile = useCallback(
    (file: File) => {
      if (batch === undefined) {
        return;
      }
      hashAbortRef.current?.abort();
      setSelectedFile(file);
      setFileError(null);
      setRunIssue(null);

      if (file.size !== batch.size) {
        setFileState('error');
        setFileError(
          `文件大小 ${formatBytes(file.size)} 与批次记录 ${formatBytes(batch.size)} 不一致。`,
        );
        return;
      }

      const controller = new AbortController();
      hashAbortRef.current = controller;
      setFileState('hashing');
      setHashProgress(0);
      verifyFileSha256(
        file,
        batch.archiveSha256,
        (progress) => {
          if (mountedRef.current && hashAbortRef.current === controller) {
            setHashProgress(progress.percent);
          }
        },
        controller.signal,
      )
        .then((outcome) => {
          if (!mountedRef.current || hashAbortRef.current !== controller) {
            return;
          }
          hashAbortRef.current = null;
          if (outcome.matches) {
            setFileState('ready');
            setHashProgress(100);
          } else {
            setFileState('error');
            setFileError('文件 SHA-256 与当前批次不一致，请选择原压缩包。');
          }
        })
        .catch((error: unknown) => {
          if (!mountedRef.current || hashAbortRef.current !== controller) {
            return;
          }
          hashAbortRef.current = null;
          if (error instanceof Error && error.name === 'AbortError') {
            return;
          }
          setFileState('error');
          setFileError(messageOf(error));
        });
    },
    [batch],
  );

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0] ?? null;
      event.target.value = '';
      if (file === null) {
        return;
      }
      candidateTriedRef.current = undefined;
      verifyFile(file);
    },
    [verifyFile],
  );

  useEffect(() => {
    if (batch === undefined || candidateFile === null || !waitingUpload) {
      return;
    }
    const key = `${batch.id}:${batch.archiveSha256}`;
    if (candidateTriedRef.current === key) {
      return;
    }
    candidateTriedRef.current = key;
    verifyFile(candidateFile);
  }, [batch, candidateFile, verifyFile, waitingUpload]);

  const stopUploads = useCallback(() => {
    if (!runActiveRef.current) {
      return;
    }
    stopRequestedRef.current = true;
    setRunPhase('stopping');
    uploadAbortRef.current?.abort();
  }, []);

  const startUploads = useCallback(async () => {
    if (
      readOnly || !waitingUpload ||
      batch === undefined ||
      resolvedFile === null ||
      receiptMismatch ||
      runActiveRef.current ||
      ACTIVE_RUNS.has(batchId)
    ) {
      return;
    }
    if (resolvedFile.size !== batch.size) {
      setRunIssue({
        title: '文件大小不匹配',
        message: '请重新选择与批次一致的压缩包。',
        uncertain: false,
        tone: 'danger',
      });
      return;
    }

    ACTIVE_RUNS.add(batchId);
    runActiveRef.current = true;
    stopRequestedRef.current = false;
    const token = ++runTokenRef.current;
    setRunActive(true);
    setRunPhase('checking');
    setRunNodeId(undefined);
    setRunIssue(null);
    setPlaintext(false);

    let working: NodeApplicationBatch;
    try {
      working = await getNodeApplication(batchId);
      if (
        (expectedComponentIds !== undefined &&
          !sameComponentSet(working.componentIds, expectedComponentIds)) ||
        !sameNodeBatch(batch, working)
      ) {
        throw new Error('批次回执与当前记录不一致，已停止上传。');
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        setRunIssue({
          title: '核对批次失败',
          message: messageOf(error),
          uncertain: false,
          tone: 'danger',
        });
        setRunActive(false);
        setRunPhase('idle');
        setRunNodeId(undefined);
      }
      ACTIVE_RUNS.delete(batchId);
      runActiveRef.current = false;
      return;
    }
    if (mountedRef.current) {
      setBatch(working);
    }

    const attempted = new Set<string>();
    let sentAny = false;
    try {
      for (;;) {
        if (token !== runTokenRef.current) {
          break;
        }
        if (stopRequestedRef.current) {
          if (mountedRef.current) {
            setRunIssue(uploadAbortedIssue(sentAny));
          }
          break;
        }
        const next = working.targets.find(
          (target) =>
            target.status === 'pending' &&
            (target.uploadId ?? '').trim() === '' &&
            reasons?.has(target.nodeId) && !reasons.get(target.nodeId) &&
            !attempted.has(target.nodeId),
        );
        if (next === undefined) {
          break;
        }
        attempted.add(next.nodeId);
        if (mountedRef.current) {
          setRunNodeId(next.nodeId);
          setRunPhase('ticket');
        }

        let ticket: NodeUploadTicket;
        try {
          ticket = await createNodeUploadTicket(batchId, next.nodeId);
        } catch (error) {
          if (mountedRef.current) {
            setRunIssue(withNodeIssue(ticketIssue(error), next));
          }
          break;
        }
        if (token !== runTokenRef.current) {
          break;
        }
        if (stopRequestedRef.current) {
          if (mountedRef.current) {
            setRunIssue(withNodeIssue(uploadAbortedIssue(sentAny), next));
          }
          break;
        }

        const transport = resolveNodeUpload(ticket, batchId, next.nodeId, window.location.protocol);
        if ('issue' in transport) {
          if (mountedRef.current) {
            setRunIssue(withNodeIssue(transport.issue, next));
          }
          break;
        }
        const proxy = transport.mode === 'proxy';
        if (mountedRef.current) {
          setPlaintext(transport.plaintext);
          setRunPhase(proxy ? 'proxyUploading' : 'uploading');
        }

        const controller = new AbortController();
        uploadAbortRef.current = controller;
        let timedOut = false;
        const timer = window.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, NODE_UPLOAD_TIMEOUT_MS);
        let putFailed = false;
        let failure: NodeUploadIssue | null = null;
        sentAny = true;
        try {
          await putArchiveToNode(transport, resolvedFile, controller.signal);
        } catch (error) {
          if (token !== runTokenRef.current) break;
          putFailed = true;
          failure = withNodeIssue(
            putIssue(error, {
              timedOut,
              aborted: stopRequestedRef.current,
              proxy,
              plaintext: transport.plaintext,
            }),
            next,
          );
          if (mountedRef.current) {
            setRunIssue(failure);
            setRunPhase('notifying');
          }
          try {
            const updated = await markNodeUploaded(batchId, next.nodeId);
            if (!sameNodeBatch(working, updated)) {
              throw new Error('节点回执批次不一致');
            }
            working = updated;
            if (mountedRef.current) {
              setBatch(updated);
            }
          } catch (notifyError: unknown) {
            if (mountedRef.current && failure !== null) {
              setRunIssue({
                ...failure,
                message: `${failure.message}（核对存档失败：${messageOf(notifyError)}）`,
              });
            }
          }
        } finally {
          window.clearTimeout(timer);
          uploadAbortRef.current = null;
        }
        if (putFailed) {
          break;
        }
        if (token !== runTokenRef.current) {
          break;
        }
        if (mountedRef.current) {
          setRunPhase('notifying');
        }
        try {
          const updated = await markNodeUploaded(batchId, next.nodeId);
          if (!sameNodeBatch(working, updated)) {
            throw new Error('节点回执批次不一致');
          }
          working = updated;
          if (mountedRef.current) {
            setBatch(updated);
          }
        } catch (error) {
          if (mountedRef.current) {
            setRunIssue(withNodeIssue(uploadedIssue(error), next));
          }
          break;
        }
        if (mountedRef.current) {
          setRunPhase('checking');
        }
      }
    } finally {
      ACTIVE_RUNS.delete(batchId);
      runActiveRef.current = false;
      if (mountedRef.current) {
        setRunActive(false);
        setRunPhase('idle');
        setRunNodeId(undefined);
        reloadPolling();
      }
    }
  }, [batch, batchId, expectedComponentIds, receiptMismatch, reloadPolling, resolvedFile, readOnly, reasons, waitingUpload]);

  useEffect(() => {
    if (!autoStart || autoStartDoneRef.current || loading || readOnly) {
      return;
    }
    if (batch === undefined || resolvedFile === null || fileState === 'hashing') {
      return;
    }
    autoStartDoneRef.current = true;
    onAutoStartHandled();
    if (pendingUnsigned.length === 0) {
      return;
    }
    void startUploads();
  }, [
    autoStart,
    loading,
    readOnly,
    batch,
    fileState,
    onAutoStartHandled,
    pendingUnsigned.length,
    resolvedFile,
    startUploads,
  ]);

  const handleFinish = useCallback(() => {
    clearNodeBatch();
    onFinish();
  }, [onFinish]);

  const handleBackToConfirm = useCallback(() => {
    clearNodeBatch();
    onBackToConfirm?.();
  }, [onBackToConfirm]);

  const title = batch === undefined ? '节点更新' : nodeSelectionLabel(batch.componentIds);

  return (
    <>
      <div className={styles.resultHeader}>
        <div className={styles.resultTitleBlock}>
          <h2 className={styles.resultTitle}>{title}</h2>
          <span className={styles.statusInline}>
            <StatusDot
              tone={summary?.tone ?? 'blue'}
              pulse={runActive || summary?.active === true || batch === undefined}
            />
            <Tag type="light" color={summary?.tone ?? 'grey'}>
              {polling.failureKind === 'missing'
                ? '未找到'
                : summary?.label ?? '读取中'}
            </Tag>
          </span>
        </div>
        <Button
          size="small"
          icon={<IconRefresh />}
          loading={polling.phase === 'loading'}
          onClick={reloadPolling}
        >
          刷新
        </Button>
      </div>

      <span className={styles.srOnly} aria-live="polite">
        {summary === undefined ? '' : `节点更新状态：${summary.label}，${countsText}`}
      </span>

      {batch === undefined ? null : (
        <div className={styles.factRow}>
          <span className={styles.factItem}>
            <span>批次</span>
            <span className={`${styles.factValue} ${pageStyles.mono}`} title={batch.id}>
              {shortId(batch.id, 16)}
            </span>
          </span>
          <span className={styles.factItem}>
            <span>进度</span>
            <span className={styles.factValue}>{countsText}</span>
          </span>
          {batch.componentIds.length > 1 ? (
            <span className={styles.factItem}>
              <span>组件</span>
              <span className={styles.factValue}>{batch.componentIds.join('、')}</span>
            </span>
          ) : null}
          {batch.componentId === FILE_COMPONENTS_ID ? (
            <span className={styles.factItem}>应用时将短暂重启节点管理服务</span>
          ) : null}
        </div>
      )}

      {receiptMismatch ? (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
          <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>批次回执不一致</span>
            <p className={styles.inlineAlertText}>服务端回执与当前批次记录不符，已停止操作。</p>
          </div>
        </div>
      ) : polling.failureKind === 'missing' ? (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
          <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>未找到该批次</span>
            <p className={styles.inlineAlertText}>批次可能已过期或不属于当前账号。</p>
          </div>
        </div>
      ) : polling.failureKind === 'auth' ? (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
          <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>登录状态已失效</span>
            <p className={styles.inlineAlertText}>请重新登录后刷新查看结果。</p>
          </div>
        </div>
      ) : polling.failureKind === 'forbidden' ? (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
          <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>无权读取该批次</span>
            <p className={styles.inlineAlertText}>请使用发起更新的超级管理员账号核对。</p>
          </div>
        </div>
      ) : polling.error !== undefined ? (
        <div
          className={`${styles.inlineAlert} ${summary?.active ? styles.inlineAlertWarning : styles.inlineAlertDanger}`}
          role="status"
        >
          <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>
              {polling.exhausted ? '已停止自动刷新' : '刷新状态失败'}
            </span>
            <p className={styles.inlineAlertText}>{withoutPeriod(polling.error)}。</p>
          </div>
        </div>
      ) : null}

      {pendingTicketed.length === 0 || runActive ? null : (
        <p className={styles.sectionHint}>
          {pendingTicketed.length} 台节点已领取上传票据，页面只核对原任务，不会重新上传或重新签票。
        </p>
      )}

      {runActive ? (
        <div className={styles.progressBlock}>
          <div className={styles.progressMeta}>
            <span aria-live="polite">{phaseText}</span>
            <div className={styles.actions}>
              {plaintext && (runPhase === 'uploading' || runPhase === 'proxyUploading') ? (
                <Tag size="small" color="amber">
                  HTTP 明文上传
                </Tag>
              ) : null}
              <Button
                size="small"
                icon={<IconStop />}
                disabled={runPhase === 'stopping'}
                onClick={stopUploads}
              >
                停止
              </Button>
            </div>
          </div>
          <Progress indeterminate aria-label={phaseText || '正在上传节点升级包'} />
        </div>
      ) : loading ? (
        <p className={styles.footerHint} role="status">正在核实待上传节点的部署策略…</p>
      ) : waitingUpload && batch !== undefined && !receiptMismatch ? (
        <div className={styles.fileResumeBox}>
          {resolvedFile === null ? (
            <>
              <div className={styles.actions}>
                <input
                  ref={fileInputRef}
                  type="file"
                  name="node-archive"
                  hidden
                  tabIndex={-1}
                  aria-label="选择原压缩包继续上传"
                  onChange={handleFileChange}
                  disabled={fileState === 'hashing'}
                />
                <Button
                  size="small"
                  icon={<IconUpload />}
                  disabled={fileState === 'hashing'}
                  onClick={() => fileInputRef.current?.click()}
                >
                  选择原压缩包继续
                </Button>
                <span className={styles.sectionHint}>
                  还有 {pendingUnsigned.length} 台节点等待上传，请重新选择同一压缩包校验后继续
                </span>
              </div>
              {fileState === 'hashing' ? (
                <div className={styles.progressBlock}>
                  <div className={styles.progressMeta}>
                    <span>校验文件 SHA-256…</span>
                    <span className={pageStyles.mono}>{hashProgress}%</span>
                  </div>
                  <Progress
                    percent={hashProgress}
                    stroke="var(--semi-color-primary)"
                    showInfo={false}
                    aria-label="文件校验进度"
                  />
                  <div className={styles.actions}>
                    <Button size="small" onClick={cancelHash}>
                      取消
                    </Button>
                  </div>
                </div>
              ) : null}
              {fileError === null ? null : (
                <p className={`${styles.targetMessage} ${styles.targetMessageDanger}`}>{fileError}</p>
              )}
            </>
          ) : (
            <div className={styles.actions}>
              <div className={styles.fileSummary}>
                <IconArchive aria-hidden="true" />
                <span className={styles.fileName}>{resolvedFile.name}</span>
                <span className={styles.fileMeta}>{formatBytes(resolvedFile.size)}</span>
              </div>
              <Button
                size="small"
                type="primary"
                theme="solid"
                icon={<IconUpload />}
                onClick={startUploads}
              >
                继续上传（{pendingUnsigned.length} 台）
              </Button>
            </div>
          )}
        </div>
      ) : null}

      {runIssue === null ? null : (
        <div
          className={`${styles.inlineAlert} ${
            runIssue.tone === 'danger' ? styles.inlineAlertDanger : styles.inlineAlertWarning
          }`}
          role="alert"
        >
          {runIssue.tone === 'danger' ? (
            <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          ) : (
            <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
          )}
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>{runIssue.title}</span>
            <p className={styles.inlineAlertText}>{runIssue.message}</p>
          </div>
        </div>
      )}

      {batch === undefined ? (
        polling.failureKind === 'missing' || polling.error !== undefined ? null : (
          <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
        )
      ) : targets.length === 0 ? (
        <Empty title="暂无节点回执" />
      ) : (
        <ul className={styles.targetList} aria-label="节点更新结果">
          {targets.map((target, index) => {
            const meta = nodeTargetStatusMeta(target.status, target.operation);
            const operationMeta = nodeOperationMeta(target.operation);
            const installList = normalizeComponentIds(target.installComponentIds ?? []);
            const installText =
              target.operation === 'mixed' && installList.length > 0
                ? `首装：${installList.join('、')}`
                : '';
            const serverMessage = (target.message ?? '').trim();
            const showMessage =
              serverMessage !== '' ||
              installText !== '' ||
              meta.tone === 'red' ||
              meta.tone === 'amber';
            return (
              <li key={`${target.nodeId}:${index}`} className={styles.targetItem}>
                <div className={styles.targetHead}>
                  <div className={styles.targetNameGroup}>
                    <span className={styles.targetName}>{textOr(target.name, '未命名节点')}</span>
                    <span className={`${styles.componentCode} ${pageStyles.mono}`}>
                      {target.nodeId}
                    </span>
                  </div>
                  <div className={styles.actions}>
                    <Tag size="small" color={operationMeta.tone}>
                      {operationMeta.label}
                    </Tag>
                    <Tag size="small" color={meta.tone}>
                      {meta.label}
                    </Tag>
                  </div>
                </div>
                {reasons?.get(target.nodeId) ? (
                  <p className={styles.targetMessage}>{reasons.get(target.nodeId)}</p>
                ) : null}
                {showMessage ? (
                  <p
                    className={[
                      styles.targetMessage,
                      meta.tone === 'red' ? styles.targetMessageDanger : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    {serverMessage !== ''
                      ? serverMessage
                      : installText !== ''
                        ? installText
                        : meta.description}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <div className={styles.stepFooter}>
        <div className={styles.actions}>
          {canBackToConfirm && onBackToConfirm !== undefined ? (
            <Button disabled={runActive} onClick={handleBackToConfirm}>
              更新包内其他组件
            </Button>
          ) : null}
          {readOnly ? null : (
            <Button theme="borderless" disabled={runActive} onClick={handleFinish}>
              上传新压缩包
            </Button>
          )}
        </div>
        {runActive ? <span className={styles.footerHint}>上传进行中，请保持页面打开</span> : null}
      </div>
    </>
  );
}
