import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { Button, Progress, Steps, Toast } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArchive,
  IconCloudUploadStroked,
  IconRefresh,
  IconUpload,
} from '@douyinfe/semi-icons';
import {
  InspectionUploadError,
  MAX_ARCHIVE_BYTES,
  MAX_ARCHIVE_LABEL,
  cancelPluginSigningChallenge,
  createPluginSigningChallenge,
  getPluginSigningPolicy,
  revokePluginSigningChallengeOnPageHide,
  setPluginSigningPolicy,
  uploadInspection,
  type Inspection,
  type NodeApplicationBatch,
  type PanelUpgradeApplication,
  type PluginSigningChallenge,
  type PluginSigningPolicy,
  type UploadProgress,
} from '../../api/systemUpgrade';
import {
  applyNodeSigningState,
  nodeSigningBlockReason,
  nodeSigningGate,
  type NodeSigningGate,
  type PluginSigningPolicyPhase,
} from '../../lib/pluginSigning';
import { PageHeader } from '../../components/PageHeader';
import { StatusDot } from '../../components/StatusDot';
import { InlineNotice } from '../../components/InlineNotice';
import { useAsyncTasks } from '../../tasks/AsyncTasksProvider';
import { useInspectionPolling } from '../../hooks/useInspectionPolling';
import { formatBytes, messageOf } from '../../lib/format';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import {
  INSPECTION_STORED_EVENT,
  PENDING_CLEARED_EVENT,
  clearApplyReconciliation,
  clearStoredInspectionId,
  clearUploadPending,
  inspectionStatusMeta,
  isActiveInspectionStatus,
  markUploadPending,
  progressPercent,
  readApplyReconciliation,
  readStoredInspectionId,
  readUploadPending,
  storeInspectionId,
  uploadPercent,
  type ApplyReconciliation,
} from '../../lib/systemUpgrade';
import {
  buildUpgradeComponents,
  hasActionableComponent,
  hasOtherActionableTarget,
  resolveDefaultSelection,
  resolveWizardStep,
  type UpgradeStepBarStatus,
  type UpgradeTargetSelection,
} from '../../lib/systemUpgradeFlow';
import {
  clearNodeBatch,
  clearNodeSubmission,
  readNodeBatch,
  readNodeSubmission,
  type NodeBatchRecord,
  type NodeSubmissionRecord,
} from '../../lib/systemUpgradeNode';
import { InspectionPreview } from './InspectionPreview';
import { OFFLINE_UPDATE } from '../../lib/deploymentMode';
import { useStatus, useUpgradeBlockReason } from '../../status/StatusProvider';
import { NodeBatchDetail } from './NodeBatchDetail';
import { NodeBatchList } from './NodeBatchList';
import { NodeUpgrade } from './NodeUpgrade';
import { PanelApply } from './PanelApply';
import { PluginSigningPolicyCard } from './PluginSigningPolicyCard';
import {
  PluginSigningRiskDialog,
  type PluginSigningChallengePhase,
} from './PluginSigningRiskDialog';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface UploadFailure {
  title: string;
  message: string;
  retryable: boolean;
  uncertain: boolean;
  busy: boolean;
}

type ActiveResult =
  | {
      kind: 'panel';
      inspectionId: string;
      stored?: ApplyReconciliation;
      initialApplication?: PanelUpgradeApplication;
      uncertainMessage?: string;
    }
  | {
      kind: 'node';
      batchId?: string;
      initialBatch?: NodeApplicationBatch;
      expectedComponentIds?: string[];
      pendingSubmission?: NodeSubmissionRecord;
      pendingReason?: string;
    };

interface NodeSigningNoticeProps {
  gate: NodeSigningGate;
  present: boolean;
  blockedReason?: string;
}

/** 步骤二的节点签名提示：只解释当前包与目标资格，不替代插件卡片中的操作。 */
function NodeSigningNotice({ gate, present, blockedReason }: NodeSigningNoticeProps) {
  if (!present || gate.status === 'verified') {
    return null;
  }
  if (blockedReason !== undefined) {
    return (
      <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
        <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
        <div className={styles.inlineAlertBody}>
          <span className={styles.inlineAlertTitle}>节点组件不能安装</span>
          <p className={styles.inlineAlertText}>{blockedReason}</p>
        </div>
      </div>
    );
  }
  if (gate.waivable) {
    return (
      <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="status">
        <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
        <div className={styles.inlineAlertBody}>
          <span className={styles.inlineAlertTitle}>未签名插件例外尚未开启</span>
          <p className={styles.inlineAlertText}>
            {gate.reason ?? '请先开启面板未签名例外。'}
            请在上方「插件安装签名策略」中开启；目标节点也必须在本机允许，网页安装才会放行。
            此例外只适用于普通插件，Agent 本体和 Linux 特权文件组件仍必须有受信签名。
          </p>
        </div>
      </div>
    );
  }
  if (gate.allowedUnsigned) {
    return (
      <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="status">
        <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
        <div className={styles.inlineAlertBody}>
          <span className={styles.inlineAlertTitle}>此包未签名，面板已允许</span>
          <p className={styles.inlineAlertText}>
            目标节点仍须在本机允许未签名例外；安装不会再次弹出风险确认，但签名无效或作者不受信仍会拒绝。
            此例外只适用于普通插件，Agent 本体和 Linux 特权文件组件仍必须有受信签名。
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className={styles.inlineAlert} role="status">
      <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
      <div className={styles.inlineAlertBody}>
        <span className={styles.inlineAlertTitle}>节点签名状态未返回</span>
        <p className={styles.inlineAlertText}>
          {gate.reason ?? '以目标节点资格为准；服务端仍会独立复核签名。'}
        </p>
      </div>
    </div>
  );
}

function initialActiveResult(): ActiveResult | null {
  const apply = readApplyReconciliation();
  if (apply !== undefined) {
    return {
      kind: 'panel',
      inspectionId: apply.inspectionId,
      stored: apply,
    };
  }
  const batch: NodeBatchRecord | undefined = readNodeBatch();
  if (batch !== undefined) {
    return {
      kind: 'node',
      batchId: batch.batchId,
      expectedComponentIds: batch.componentIds,
    };
  }
  const submission = readNodeSubmission();
  if (submission !== undefined) {
    return {
      kind: 'node',
      pendingSubmission: submission,
    };
  }
  return null;
}

/**
 * 升级/安装插件（三步向导）：
 * 1. 上传压缩包（选定/拖入即上传并自动分析）
 * 2. 确认更新组件（展示识别到的组件并选择目标节点后确认）
 * 3. 更新结果（面板回执或节点直传与更新状态）
 */
export function UpgradePage() {
  const { openDrawer: openAsyncTasks } = useAsyncTasks();
  const blockReason = useUpgradeBlockReason();
  const readOnly = blockReason !== undefined;
  const { reload: reloadStatus } = useStatus();
  const nodeMode = useNodeMode();
  const lockedNodeId = nodeMode.target.source !== undefined ? nodeMode.target.nodeId : undefined;
  const lockedReason =
    nodeMode.targetBlockers.length > 0 ? nodeMode.targetBlockers.join(' ') : undefined;
  const [selected, setSelected] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [uploadFailure, setUploadFailure] = useState<UploadFailure | null>(null);
  const [inspectionId, setInspectionId] = useState<string | undefined>(readStoredInspectionId);
  const [inspectionFile, setInspectionFile] = useState<File | null>(null);
  const [receiptTaskId, setReceiptTaskId] = useState<number | undefined>(undefined);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [pendingUpload, setPendingUpload] = useState<boolean>(
    () => readStoredInspectionId() === undefined && readUploadPending(),
  );
  const [targetPick, setTargetPick] = useState<{
    inspectionId: string;
    selection: UpgradeTargetSelection;
  } | null>(null);
  const [activeResult, setActiveResult] = useState<ActiveResult | null>(initialActiveResult);
  const [cachedInspection, setCachedInspection] = useState<Inspection | undefined>(undefined);
  const [autoStartBatchId, setAutoStartBatchId] = useState<string | undefined>(undefined);
  const [resultStepStatus, setResultStepStatus] = useState<UpgradeStepBarStatus>('process');
  /** 节点侧直传、本地校验或确认提交进行中时锁住批次切换 */
  const [actionBusy, setActionBusy] = useState(false);
  /** 确认、返回或重置后刷新服务端在途批次列表 */
  const [batchListToken, setBatchListToken] = useState(0);
  const bumpBatchList = useCallback(() => setBatchListToken((value) => value + 1), []);

  const [signingPolicy, setSigningPolicy] = useState<PluginSigningPolicy | undefined>(undefined);
  useEffect(() => {
    if (signingPolicy?.disabledReason === 'offlineOnly' && blockReason !== OFFLINE_UPDATE) reloadStatus();
  }, [signingPolicy, reloadStatus]);
  const [signingPhase, setSigningPhase] = useState<PluginSigningPolicyPhase>('loading');
  const [signingLoading, setSigningLoading] = useState(true);
  const [signingError, setSigningError] = useState<string | undefined>(undefined);
  const [signingBusy, setSigningBusy] = useState(false);
  /** 面板签名策略变化后让节点目标重新读取资格 */
  const [signingPolicyToken, setSigningPolicyToken] = useState(0);
  const [signingRiskOpen, setSigningRiskOpen] = useState(false);
  const [signingChallenge, setSigningChallenge] = useState<PluginSigningChallenge | undefined>(undefined);
  const [signingChallengePhase, setSigningChallengePhase] =
    useState<PluginSigningChallengePhase>('idle');
  const [signingChallengeError, setSigningChallengeError] = useState<string | undefined>(undefined);
  const [signingSubmitError, setSigningSubmitError] = useState<string | undefined>(undefined);
  const [signingSubmitting, setSigningSubmitting] = useState(false);

  const mountedRef = useRef(true);
  const uploadingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const signingGenerationRef = useRef(0);
  const challengeGenerationRef = useRef(0);
  const signingChallengeRef = useRef<PluginSigningChallenge | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadSigningPolicy = useCallback(async (): Promise<PluginSigningPolicy | undefined> => {
    const generation = ++signingGenerationRef.current;
    setSigningLoading(true);
    // 已读到的策略在刷新期间保持可用；只有首次读取或错误重试才回到 loading。
    setSigningPhase((current) => (current === 'error' ? 'loading' : current));
    setSigningError(undefined);
    try {
      const next = await getPluginSigningPolicy();
      if (!mountedRef.current || generation !== signingGenerationRef.current) {
        return undefined;
      }
      setSigningPolicy(next);
      setSigningPhase('ready');
      return next;
    } catch (error: unknown) {
      if (!mountedRef.current || generation !== signingGenerationRef.current) {
        return undefined;
      }
      setSigningPhase('error');
      setSigningError(messageOf(error));
      return undefined;
    } finally {
      if (mountedRef.current && generation === signingGenerationRef.current) {
        setSigningLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadSigningPolicy();
  }, [loadSigningPolicy]);

  useEffect(() => {
    const onVisible = () => {
      if (
        document.visibilityState === 'visible' &&
        !signingRiskOpen &&
        !signingSubmitting &&
        !signingBusy
      ) {
        void loadSigningPolicy();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [loadSigningPolicy, signingBusy, signingRiskOpen, signingSubmitting]);

  useEffect(() => {
    const onPageHide = () => {
      const current = signingChallengeRef.current;
      if (current !== undefined) {
        revokePluginSigningChallengeOnPageHide(current.challengeId);
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, []);

  // 单页内离开时尽力撤销未消费的挑战；失败由服务端过期兜底。
  useEffect(
    () => () => {
      signingGenerationRef.current += 1;
      challengeGenerationRef.current += 1;
      const current = signingChallengeRef.current;
      if (current !== undefined) {
        void cancelPluginSigningChallenge(current.challengeId).catch(() => {});
      }
    },
    [],
  );

  useEffect(() => {
    const syncRecoveryState = () => {
      if (!mountedRef.current || uploadingRef.current) {
        return;
      }
      const stored = readStoredInspectionId();
      if (stored !== undefined) {
        setInspectionId((current) => (current === undefined ? stored : current));
        setPendingUpload(false);
        setUploadProgress(null);
        setUploadFailure(null);
        if (readUploadPending()) {
          clearUploadPending();
        }
        return;
      }
      setPendingUpload(readUploadPending());
    };

    syncRecoveryState();
    window.addEventListener(INSPECTION_STORED_EVENT, syncRecoveryState);
    window.addEventListener(PENDING_CLEARED_EVENT, syncRecoveryState);
    window.addEventListener('storage', syncRecoveryState);
    const interval = window.setInterval(syncRecoveryState, 1_000);
    const stop = window.setTimeout(() => window.clearInterval(interval), 15_000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(stop);
      window.removeEventListener(INSPECTION_STORED_EVENT, syncRecoveryState);
      window.removeEventListener(PENDING_CLEARED_EVENT, syncRecoveryState);
      window.removeEventListener('storage', syncRecoveryState);
    };
  }, []);

  const resetAll = useCallback(() => {
    clearStoredInspectionId();
    clearApplyReconciliation();
    clearNodeBatch();
    clearNodeSubmission();
    setInspectionId(undefined);
    setInspectionFile(null);
    setReceiptTaskId(undefined);
    setSelected(null);
    setUploading(false);
    setUploadProgress(null);
    setUploadFailure(null);
    setStaleNotice(null);
    setTargetPick(null);
    setActiveResult(null);
    setCachedInspection(undefined);
    setAutoStartBatchId(undefined);
    setResultStepStatus('process');
    setPendingUpload(readUploadPending());
    bumpBatchList();
  }, [bumpBatchList]);

  const resetToPicker = useCallback(() => {
    clearStoredInspectionId();
    setInspectionId(undefined);
    setInspectionFile(null);
    setReceiptTaskId(undefined);
    setSelected(null);
    setUploading(false);
    setUploadProgress(null);
    setUploadFailure(null);
    setStaleNotice(null);
    setTargetPick(null);
    setCachedInspection(undefined);
    setPendingUpload(readUploadPending());
    const resumed = readApplyReconciliation();
    if (resumed !== undefined) {
      setActiveResult({
        kind: 'panel',
        inspectionId: resumed.inspectionId,
        stored: resumed,
      });
    }
  }, []);

  const finishSigningEnable = useCallback((next: PluginSigningPolicy) => {
    challengeGenerationRef.current += 1;
    signingChallengeRef.current = undefined;
    setSigningPolicy(next);
    setSigningPhase('ready');
    setSigningError(undefined);
    setSigningLoading(false);
    setSigningRiskOpen(false);
    setSigningChallenge(undefined);
    setSigningChallengePhase('idle');
    setSigningChallengeError(undefined);
    setSigningSubmitError(undefined);
    setSigningPolicyToken((value) => value + 1);
    Toast.success(
      '已允许安装未签名插件。目标节点仍须在本机允许未签名例外；签名无效或作者不受信仍会拒绝。',
    );
  }, []);

  const requestSigningEnable = useCallback(async () => {
    if (readOnly) return;
    let policy = signingPolicy;
    if (policy === undefined || signingPhase !== 'ready') {
      policy = await loadSigningPolicy();
    }
    if (!mountedRef.current) {
      return;
    }
    if (policy === undefined || !policy.canEnableUnsigned) {
      setSigningRiskOpen(true);
      setSigningSubmitError(undefined);
      setSigningChallengePhase('error');
      setSigningChallengeError(
        policy === undefined
          ? '签名策略尚未读取成功；请先重新读取策略后再确认。'
          : '当前签名策略不允许开启未签名例外；请先重新读取并核对策略。',
      );
      return;
    }
    if (policy.allowUnsigned) {
      setSigningRiskOpen(false);
      setSigningChallengePhase('idle');
      setSigningChallengeError(undefined);
      setSigningPolicyToken((value) => value + 1);
      Toast.info('未签名插件例外已开启；无需再次确认。');
      return;
    }
    const generation = ++challengeGenerationRef.current;
    signingChallengeRef.current = undefined;
    setSigningChallenge(undefined);
    setSigningChallengeError(undefined);
    setSigningSubmitError(undefined);
    setSigningError(undefined);
    setSigningChallengePhase('requesting');
    setSigningRiskOpen(true);
    try {
      const next = await createPluginSigningChallenge();
      if (generation !== challengeGenerationRef.current) {
        void cancelPluginSigningChallenge(next.challengeId).catch(() => {});
        return;
      }
      signingChallengeRef.current = next;
      setSigningChallenge(next);
      setSigningChallengePhase('ready');
    } catch (error: unknown) {
      if (generation !== challengeGenerationRef.current) {
        return;
      }
      const latest = await loadSigningPolicy();
      if (latest?.allowUnsigned === true) {
        setSigningRiskOpen(false);
        setSigningChallengePhase('idle');
        setSigningChallengeError(undefined);
        setSigningPolicyToken((value) => value + 1);
        Toast.info('未签名插件例外已开启（按重新读取的策略核对）。');
        return;
      }
      setSigningChallengePhase('error');
      setSigningChallengeError(messageOf(error));
    }
  }, [loadSigningPolicy, signingPhase, signingPolicy, readOnly]);

  const closeSigningRisk = useCallback(() => {
    if (signingSubmitting) {
      return;
    }
    challengeGenerationRef.current += 1;
    const current = signingChallengeRef.current;
    signingChallengeRef.current = undefined;
    if (current !== undefined) {
      void cancelPluginSigningChallenge(current.challengeId).catch(() => {});
    }
    setSigningRiskOpen(false);
    setSigningChallenge(undefined);
    setSigningChallengePhase('idle');
    setSigningChallengeError(undefined);
    setSigningSubmitError(undefined);
  }, [signingSubmitting]);

  useEffect(() => {
    if (!readOnly) return;
    setAutoStartBatchId(undefined);
    if (signingRiskOpen) closeSigningRisk();
  }, [readOnly, signingRiskOpen, closeSigningRisk, autoStartBatchId]);

  const confirmSigningEnable = useCallback(async () => {
    if (readOnly) return;
    const current = signingChallengeRef.current;
    if (current === undefined || signingSubmitting) {
      return;
    }
    setSigningSubmitting(true);
    setSigningSubmitError(undefined);
    try {
      const updated = await setPluginSigningPolicy({
        allowUnsigned: true,
        challengeId: current.challengeId,
      });
      signingChallengeRef.current = undefined;
      setSigningChallenge(undefined);
      if (!mountedRef.current) {
        return;
      }
      if (updated !== undefined && updated.allowUnsigned === true) {
        finishSigningEnable(updated);
        return;
      }
      const latest = await loadSigningPolicy();
      if (latest?.allowUnsigned === true) {
        finishSigningEnable(latest);
        return;
      }
      setSigningChallengePhase('error');
      setSigningChallengeError(undefined);
      setSigningSubmitError(
        '写入回执未确认开启；已重新读取，当前仍未开启。请重新获取一次性确认。',
      );
    } catch (error: unknown) {
      signingChallengeRef.current = undefined;
      setSigningChallenge(undefined);
      if (!mountedRef.current) {
        return;
      }
      const latest = await loadSigningPolicy();
      if (latest?.allowUnsigned === true) {
        finishSigningEnable(latest);
        return;
      }
      setSigningChallengePhase('error');
      setSigningChallengeError(undefined);
      setSigningSubmitError(
        `开启失败：${messageOf(error)}。未做乐观写入；已重新读取策略，请重新获取一次性确认。`,
      );
    } finally {
      setSigningSubmitting(false);
    }
  }, [finishSigningEnable, loadSigningPolicy, signingSubmitting, readOnly]);

  const disableSigning = useCallback(async () => {
    if (signingBusy || signingPolicy === undefined || !signingPolicy.allowUnsigned) {
      return;
    }
    setSigningBusy(true);
    setSigningError(undefined);
    try {
      const updated = await setPluginSigningPolicy({ allowUnsigned: false });
      if (!mountedRef.current) {
        return;
      }
      if (updated !== undefined && updated.allowUnsigned === false) {
        setSigningPolicy(updated);
        setSigningPhase('ready');
        setSigningPolicyToken((value) => value + 1);
        Toast.success('已关闭未签名插件例外。');
        return;
      }
      const latest = await loadSigningPolicy();
      if (latest?.allowUnsigned === false) {
        setSigningPolicyToken((value) => value + 1);
        Toast.success('未签名插件例外已关闭（按重新读取的策略核对）。');
        return;
      }
      setSigningError(
        '关闭请求已提交，但重新读取仍显示未签名例外开启；本次没有自动重试，请刷新核对。',
      );
    } catch (error: unknown) {
      if (!mountedRef.current) {
        return;
      }
      const latest = await loadSigningPolicy();
      if (latest?.allowUnsigned === false) {
        setSigningPolicyToken((value) => value + 1);
        Toast.success('未签名插件例外已关闭（按重新读取的策略核对）。');
        return;
      }
      setSigningError(
        latest === undefined
          ? `关闭未签名插件例外失败：${messageOf(error)}。重新读取策略也失败，请稍后刷新。`
          : `关闭未签名插件例外失败：${messageOf(error)}。未做乐观写入；当前仍显示开启，请刷新核对。`,
      );
    } finally {
      setSigningBusy(false);
    }
  }, [loadSigningPolicy, signingBusy, signingPolicy]);

  const handleNotFound = useCallback(() => {
    clearStoredInspectionId();
    setInspectionId(undefined);
    setInspectionFile(null);
    setReceiptTaskId(undefined);
    setSelected(null);
    setTargetPick(null);
    setCachedInspection(undefined);
    const resumed = readApplyReconciliation();
    if (resumed !== undefined) {
      setActiveResult({
        kind: 'panel',
        inspectionId: resumed.inspectionId,
        stored: resumed,
      });
      return;
    }
    setStaleNotice('上次预检已过期或面板已重启，请重新上传压缩包。');
  }, []);

  const polling = useInspectionPolling(
    activeResult === null ? inspectionId : undefined,
    handleNotFound,
  );
  useEffect(() => {
    if (polling.data?.status === 'succeeded' && polling.data.result !== undefined) {
      setCachedInspection(polling.data);
    }
  }, [polling.data]);
  const inspection =
    polling.data ??
    (cachedInspection !== undefined && cachedInspection.inspectionId === inspectionId
      ? cachedInspection
      : undefined);
  const inspectionResult = inspection?.status === 'succeeded' ? inspection.result : undefined;
  const statusMeta = inspection === undefined ? undefined : inspectionStatusMeta(inspection.status);
  const analyzing =
    inspectionId !== undefined &&
    (inspection === undefined ? polling.phase !== 'error' : isActiveInspectionStatus(inspection.status));
  const analysisFailed =
    inspection !== undefined &&
    (inspection.status === 'failed' ||
      inspection.status === 'interrupted' ||
      (inspection.status === 'succeeded' && inspection.result === undefined));
  const taskId = inspection?.taskId ?? receiptTaskId;

  const signingPolicyKnown = signingPhase === 'ready' && signingPolicy !== undefined;
  const nodeGate = useMemo(
    () =>
      nodeSigningGate(
        inspectionResult?.nodeSignatureStatus,
        signingPolicy?.allowUnsigned ?? false,
        signingPolicy?.canEnableUnsigned ?? true,
        signingPolicyKnown,
      ),
    [
      inspectionResult?.nodeSignatureStatus,
      signingPolicy?.allowUnsigned,
      signingPolicy?.canEnableUnsigned,
      signingPolicyKnown,
    ],
  );
  const nodeComponentsPresent = (inspectionResult?.nodeComponents ?? []).length > 0;
  const baseComponentItems = useMemo(
    () => (inspectionResult === undefined ? [] : buildUpgradeComponents(inspectionResult)),
    [inspectionResult],
  );
  const nodeBlockReason = useMemo(
    () => nodeSigningBlockReason(baseComponentItems, nodeGate),
    [baseComponentItems, nodeGate],
  );
  const componentItems = useMemo(
    () => applyNodeSigningState(baseComponentItems, nodeGate),
    [baseComponentItems, nodeGate],
  );
  const nodeInstallBlocked = nodeComponentsPresent && nodeBlockReason !== undefined;

  // 节点签名被拦后，清掉旧节点选择；Panel 组件选择不受影响。
  useEffect(() => {
    if (nodeBlockReason === undefined) {
      return;
    }
    setTargetPick((current) => (current?.selection.kind === 'node' ? null : current));
  }, [nodeBlockReason]);
  const defaultSelection = useMemo(
    () => resolveDefaultSelection(componentItems),
    [componentItems],
  );
  const selectedTarget: UpgradeTargetSelection | null =
    inspectionId !== undefined && targetPick?.inspectionId === inspectionId
      ? targetPick.selection
      : defaultSelection;
  const actionable = useMemo(() => hasActionableComponent(componentItems), [componentItems]);

  const currentStep = resolveWizardStep({
    hasResultView: activeResult !== null,
    inspectionSucceeded: inspection?.status === 'succeeded' && inspectionResult !== undefined,
  });

  const stepBarStatus: UpgradeStepBarStatus = useMemo(() => {
    if (currentStep === 2) {
      return resultStepStatus;
    }
    if (currentStep === 1) {
      return actionable ? 'process' : 'warning';
    }
    if (
      uploadFailure !== null ||
      analysisFailed ||
      (inspectionId !== undefined && inspection === undefined && polling.phase === 'error')
    ) {
      return uploadFailure?.uncertain || uploadFailure?.busy ? 'warning' : 'error';
    }
    if (pendingUpload) {
      return 'warning';
    }
    return 'process';
  }, [
    actionable,
    analysisFailed,
    currentStep,
    inspection,
    inspectionId,
    pendingUpload,
    polling.phase,
    resultStepStatus,
    uploadFailure,
  ]);

  const startUpload = useCallback(
    (selected: File) => {
      if (readOnly || uploadingRef.current || pendingUpload) {
        return;
      }
      const stored = readStoredInspectionId();
      if (stored !== undefined) {
        clearUploadPending();
        setPendingUpload(false);
        setUploadFailure(null);
        setSelected(null);
        setInspectionFile(null);
        setUploadProgress(null);
        setStaleNotice(null);
        setInspectionId(stored);
        return;
      }

      uploadingRef.current = true;
      const pendingToken = markUploadPending();
      setSelected(selected);
      setUploading(true);
      setUploadFailure(null);
      setStaleNotice(null);
      setUploadProgress({ loaded: 0, total: selected.size });

      uploadInspection(selected, (progress) => {
        if (mountedRef.current) {
          setUploadProgress(progress);
        }
      })
        .then((receipt) => {
          uploadingRef.current = false;
          storeInspectionId(receipt.inspectionId);
          clearUploadPending(pendingToken);
          if (!mountedRef.current) {
            return;
          }
          setPendingUpload(false);
          setReceiptTaskId(receipt.taskId);
          setInspectionId(receipt.inspectionId);
          setInspectionFile(selected);
          setUploading(false);
          setUploadProgress(null);
        })
        .catch((error: unknown) => {
          uploadingRef.current = false;
          const uncertain = error instanceof InspectionUploadError ? error.uncertain : false;
          if (!uncertain) {
            clearUploadPending(pendingToken);
          }
          if (!mountedRef.current) {
            return;
          }
          setUploading(false);
          setUploadProgress(null);
          setPendingUpload(uncertain);
          if (error instanceof InspectionUploadError) {
            const busy = error.status === 409;
            setUploadFailure({
              title: busy ? '已有上传或分析在进行' : error.uncertain ? '上传结果未确认' : '上传失败',
              message: error.message,
              retryable: error.retryable,
              uncertain: error.uncertain,
              busy,
            });
            return;
          }
          setUploadFailure({
            title: '上传失败',
            message: messageOf(error),
            retryable: true,
            uncertain: false,
            busy: false,
          });
        });
    },
    [pendingUpload, readOnly],
  );

  const handlePickedFile = useCallback(
    (file: File | null) => {
      if (file === null || uploadingRef.current || pendingUpload) {
        return;
      }
      if (file.size > MAX_ARCHIVE_BYTES) {
        setSelected(null);
        setUploadProgress(null);
        setUploadFailure({
          title: '文件超出限制',
          message: `文件超过 ${MAX_ARCHIVE_LABEL} 上限，请选择更小的压缩包。`,
          retryable: false,
          uncertain: false,
          busy: false,
        });
        setStaleNotice(null);
        return;
      }
      startUpload(file);
    },
    [pendingUpload, startUpload],
  );

  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0] ?? null;
      event.target.value = '';
      handlePickedFile(file);
    },
    [handlePickedFile],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragging(false);
      if (uploading || pendingUpload) {
        return;
      }
      const file = event.dataTransfer.files?.[0] ?? null;
      handlePickedFile(file);
    },
    [handlePickedFile, pendingUpload, uploading],
  );

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      if (!uploading && !pendingUpload && !dragging) {
        setDragging(true);
      }
    },
    [dragging, pendingUpload, uploading],
  );

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragging(false);
    }
  }, []);

  const handleDropzoneKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (uploading || pendingUpload) {
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        fileInputRef.current?.click();
      }
    },
    [pendingUpload, uploading],
  );

  const adoptStoredInspection = useCallback(() => {
    const stored = readStoredInspectionId();
    if (stored === undefined) {
      setUploadFailure((previous) =>
        previous === null
          ? previous
          : {
              ...previous,
              title: '暂未获取到预检编号',
              message: '请稍等片刻再试，或重新选择压缩包。',
            },
      );
      return;
    }
    setUploadFailure(null);
    setSelected(null);
    setInspectionFile(null);
    setUploadProgress(null);
    setStaleNotice(null);
    setInspectionId(stored);
  }, []);

  const confirmPendingReviewed = useCallback(() => {
    clearUploadPending();
    setPendingUpload(false);
    setUploadFailure(null);
    setSelected(null);
    setUploadProgress(null);
  }, []);

  const handleSelectTarget = useCallback(
    (selection: UpgradeTargetSelection) => {
      if (inspectionId !== undefined) {
        setTargetPick({ inspectionId, selection });
      }
    },
    [inspectionId],
  );

  const handlePanelApplyStarted = useCallback(
    (
      reconciliation: ApplyReconciliation,
      receipt?: PanelUpgradeApplication,
      uncertainMessage?: string,
    ) => {
      setResultStepStatus('process');
      setActiveResult({
        kind: 'panel',
        inspectionId: reconciliation.inspectionId,
        stored: reconciliation,
        initialApplication: receipt,
        uncertainMessage,
      });
    },
    [],
  );

  const handleNodeBatchCreated = useCallback((batch: NodeApplicationBatch) => {
    setResultStepStatus('process');
    setAutoStartBatchId(batch.id);
    setActiveResult({
      kind: 'node',
      batchId: batch.id,
      initialBatch: batch,
      expectedComponentIds: batch.componentIds,
    });
    bumpBatchList();
  }, [bumpBatchList]);

  const handleNodeSubmissionUncertain = useCallback(
    (record: NodeSubmissionRecord, reason: string) => {
      setResultStepStatus('warning');
      setActiveResult({
        kind: 'node',
        pendingSubmission: record,
        pendingReason: reason,
      });
    },
    [],
  );

  const handlePendingBatchResolved = useCallback((batch: NodeApplicationBatch) => {
    setResultStepStatus('process');
    setActiveResult({
      kind: 'node',
      batchId: batch.id,
      initialBatch: batch,
      expectedComponentIds: batch.componentIds,
    });
    bumpBatchList();
  }, [bumpBatchList]);

  /** 从服务端在途批次进入：不自动直传，未领票节点需重新选择原压缩包校验 */
  const handleOpenNodeBatch = useCallback((batch: NodeApplicationBatch) => {
    setResultStepStatus('process');
    setAutoStartBatchId(undefined);
    setActiveResult({
      kind: 'node',
      batchId: batch.id,
      initialBatch: batch,
      expectedComponentIds: batch.componentIds,
    });
  }, []);

  const handleActionBusy = useCallback((busy: boolean) => {
    setActionBusy(busy);
  }, []);

  const handleClearNodeSubmission = useCallback(() => {
    setActiveResult(null);
    setResultStepStatus('process');
  }, []);

  const handleBackToConfirm = useCallback(() => {
    setActiveResult(null);
    setAutoStartBatchId(undefined);
    setResultStepStatus('process');
    bumpBatchList();
  }, [bumpBatchList]);

  const activeResultSelection: UpgradeTargetSelection | null =
    activeResult === null
      ? null
      : activeResult.kind === 'panel'
        ? { kind: 'panel' }
        : activeResult.expectedComponentIds !== undefined
          ? { kind: 'node', componentIds: activeResult.expectedComponentIds }
          : null;

  const canBackToConfirm =
    !readOnly && inspectionResult !== undefined &&
    (activeResult?.kind === 'panel'
      ? true
      : hasOtherActionableTarget(componentItems, activeResultSelection));

  const uploadPercentValue =
    uploadProgress === null ? 0 : uploadPercent(uploadProgress.loaded, uploadProgress.total);
  const uploadSent =
    uploadProgress !== null && uploadProgress.total > 0 && uploadProgress.loaded >= uploadProgress.total;
  const inspectionError = (inspection?.error ?? '').trim();

  return (
    <div className={pageStyles.page}>
      <PageHeader
        title="升级/安装插件"
        description={
          readOnly ? '可查看预检结果、在途批次和原任务回执。' : lockedNodeId === undefined
            ? '上传发行包预检后分别确认面板或节点组件；本页也列出服务端保存的本人节点在途批次，可回到原批次继续或核对。'
            : '单节点模式已自动绑定目标节点：节点组件不再单独选节点，但保留组件、包摘要、兼容性与安装更新确认；纯面板升级不需要目标节点。本页也列出在途批次，可回到原批次继续或核对。'
        }
      />

      {readOnly ? <InlineNotice description={blockReason} /> : null}
      {staleNotice === null || readOnly ? null : (
        <InlineNotice
          type="warning"
          title="预检已失效"
          description={staleNotice}
          onClose={() => setStaleNotice(null)}
        />
      )}

      <div className={styles.wizardWrap}>
        <PluginSigningPolicyCard
          policy={signingPolicy}
          blockEnable={readOnly}
          phase={signingPhase}
          error={signingError}
          busy={signingBusy || signingLoading}
          onRefresh={() => {
            void loadSigningPolicy();
          }}
          onEnable={() => {
            void requestSigningEnable();
          }}
          onDisable={() => {
            void disableSigning();
          }}
        />

        <div className={styles.stepsBar} hidden={readOnly}>
          <Steps
            type="basic"
            size="small"
            current={currentStep}
            status={stepBarStatus}
            aria-label="升级步骤"
          >
            <Steps.Step title="上传压缩包" />
            <Steps.Step title="确认更新组件" />
            <Steps.Step title="更新结果" />
          </Steps>
        </div>

        <NodeBatchList
          onOpen={handleOpenNodeBatch}
          refreshToken={batchListToken}
          busy={uploading || (!readOnly && pendingUpload) || actionBusy}
          readOnly={readOnly}
        />

        <section className={styles.stepCard} aria-live="polite">
          {currentStep === 0 && readOnly && !uploading && !analyzing ? (
            <div className={styles.actions}>
              {pendingUpload ? <span>上次上传结果未确认，请核对原任务。</span> : null}
              <Button onClick={openAsyncTasks}>查看异步任务</Button>
            </div>
          ) : currentStep === 0 ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                name="archive"
                hidden
                tabIndex={-1}
                aria-label="选择发行包文件"
                onChange={handleInputChange}
                disabled={uploading || pendingUpload || analyzing}
              />

              {pendingUpload ? (
                <div className={styles.stageCenter}>
                  <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="alert">
                    <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
                    <div className={styles.inlineAlertBody}>
                      <span className={styles.inlineAlertTitle}>上次上传结果未确认</span>
                      <p className={styles.inlineAlertText}>
                        {uploadFailure?.uncertain === true
                          ? uploadFailure.message
                          : '请先在异步任务中确认上次上传是否已入队，避免重复上传。'}
                      </p>
                    </div>
                  </div>
                  <div className={styles.actions}>
                    <Button type="primary" onClick={confirmPendingReviewed}>
                      已核对，继续上传
                    </Button>
                    <Button theme="borderless" onClick={openAsyncTasks}>
                      查看异步任务
                    </Button>
                  </div>
                </div>
              ) : uploading && uploadProgress !== null ? (
                <div className={styles.stageCenter}>
                  <div className={styles.stageHead}>
                    <div className={styles.stageTitleRow}>
                      <IconArchive aria-hidden="true" />
                      <span className={styles.stageTitle}>{selected?.name ?? '压缩包'}</span>
                    </div>
                    <span className={`${styles.stageSub} ${pageStyles.mono}`}>
                      {formatBytes(uploadProgress.loaded)} / {formatBytes(uploadProgress.total)}（
                      {uploadPercentValue}%）
                    </span>
                  </div>
                  <div className={styles.progressBlock}>
                    <div className={styles.progressMeta}>
                      <span>{uploadSent ? '等待面板接收…' : '正在上传压缩包…'}</span>
                      <span className={pageStyles.mono}>{uploadPercentValue}%</span>
                    </div>
                    <Progress
                      percent={uploadPercentValue}
                      stroke="var(--semi-color-primary)"
                      showInfo={false}
                      aria-label="压缩包上传进度"
                      aria-valuetext={`${uploadPercentValue}%`}
                    />
                  </div>
                </div>
              ) : analyzing ? (
                <div className={styles.stageCenter}>
                  <div className={styles.stageHead}>
                    <div className={styles.stageTitleRow}>
                      <StatusDot tone={statusMeta?.tone ?? 'blue'} pulse />
                      <span className={styles.stageTitle}>正在分析更新组件…</span>
                    </div>
                    {taskId === undefined ? null : (
                      <span className={`${styles.stageSub} ${pageStyles.mono}`}>任务 #{taskId}</span>
                    )}
                  </div>
                  <div className={styles.progressBlock}>
                    <div className={styles.progressMeta}>
                      <span>{selected?.name ?? '压缩包分析中'}</span>
                      <span className={pageStyles.mono}>
                        {inspection === undefined ? '…' : `${progressPercent(inspection.progress)}%`}
                      </span>
                    </div>
                    {inspection === undefined ? (
                      <Progress indeterminate aria-label="压缩包分析中" />
                    ) : (
                      <Progress
                        percent={progressPercent(inspection.progress)}
                        stroke="var(--semi-color-primary)"
                        showInfo={false}
                        aria-label="压缩包分析进度"
                        aria-valuetext={`${progressPercent(inspection.progress)}%`}
                      />
                    )}
                  </div>
                  {polling.error === undefined ? null : (
                    <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="status">
                      <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
                      <div className={styles.inlineAlertBody}>
                        <span className={styles.inlineAlertTitle}>刷新分析状态失败</span>
                        <p className={styles.inlineAlertText}>{polling.error}</p>
                      </div>
                      <Button size="small" icon={<IconRefresh />} onClick={polling.reload}>
                        刷新
                      </Button>
                    </div>
                  )}
                </div>
              ) : inspectionId !== undefined && inspection === undefined && polling.phase === 'error' ? (
                <div className={styles.stageCenter}>
                  <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
                    <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
                    <div className={styles.inlineAlertBody}>
                      <span className={styles.inlineAlertTitle}>读取分析状态失败</span>
                      <p className={styles.inlineAlertText}>{polling.error ?? '请稍后重试。'}</p>
                    </div>
                  </div>
                  <div className={styles.actions}>
                    <Button type="primary" icon={<IconRefresh />} onClick={polling.reload}>
                      重试读取
                    </Button>
                    <Button theme="borderless" onClick={resetToPicker}>
                      重新上传
                    </Button>
                  </div>
                </div>
              ) : analysisFailed ? (
                <div className={styles.stageCenter}>
                  <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
                    <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
                    <div className={styles.inlineAlertBody}>
                      <span className={styles.inlineAlertTitle}>
                        {inspection?.status === 'interrupted' ? '分析已中断' : '分析失败'}
                      </span>
                      <p className={styles.inlineAlertText}>
                        {inspectionError !== ''
                          ? inspectionError
                          : inspection?.status === 'succeeded'
                            ? '未返回可解析的组件清单。'
                            : '压缩包校验未通过，请确认文件后重新上传。'}
                      </p>
                    </div>
                  </div>
                  <div className={styles.actions}>
                    <Button type="primary" icon={<IconUpload />} onClick={resetToPicker}>
                      重新上传
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <div
                    role="button"
                    tabIndex={0}
                    className={`${styles.dropzone} ${dragging ? styles.dropzoneDragging : ''}`}
                    aria-label="点击或拖拽上传压缩包"
                    onClick={() => fileInputRef.current?.click()}
                    onKeyDown={handleDropzoneKeyDown}
                    onDragOver={handleDragOver}
                    onDragLeave={handleDragLeave}
                    onDrop={handleDrop}
                  >
                    <span className={styles.dropzoneIcon}>
                      <IconCloudUploadStroked size="extra-large" aria-hidden="true" />
                    </span>
                    <p className={styles.dropzoneTitle}>点击或拖拽压缩包到此处</p>
                    <p className={styles.dropzoneHint}>
                      支持 Windows ZIP 与 Linux TAR.GZ，最大 {MAX_ARCHIVE_LABEL}
                    </p>
                    <Button
                      type="primary"
                      theme="solid"
                      icon={<IconUpload />}
                      onClick={(event) => {
                        event.stopPropagation();
                        fileInputRef.current?.click();
                      }}
                    >
                      选择压缩包
                    </Button>
                  </div>

                  {uploadFailure === null ? null : (
                    <div
                      className={`${styles.inlineAlert} ${
                        uploadFailure.busy || uploadFailure.uncertain
                          ? styles.inlineAlertWarning
                          : styles.inlineAlertDanger
                      }`}
                      role="alert"
                    >
                      {uploadFailure.busy || uploadFailure.uncertain ? (
                        <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
                      ) : (
                        <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
                      )}
                      <div className={styles.inlineAlertBody}>
                        <span className={styles.inlineAlertTitle}>{uploadFailure.title}</span>
                        <p className={styles.inlineAlertText}>{uploadFailure.message}</p>
                        <div className={styles.actions}>
                          {uploadFailure.retryable && selected !== null ? (
                            <Button size="small" type="primary" onClick={() => startUpload(selected)}>
                              重试上传
                            </Button>
                          ) : null}
                          {uploadFailure.busy ? (
                            <Button size="small" onClick={adoptStoredInspection}>
                              读取已有预检
                            </Button>
                          ) : null}
                          {uploadFailure.uncertain ? (
                            <Button size="small" theme="borderless" onClick={openAsyncTasks}>
                              查看异步任务
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </>
          ) : currentStep === 1 && inspection !== undefined && inspectionResult !== undefined ? (
            <>
              <InspectionPreview
                result={inspectionResult}
                items={componentItems}
                selected={readOnly ? null : selectedTarget}
                disabled={readOnly}
                onSelect={handleSelectTarget}
              />

              <NodeSigningNotice
                gate={nodeGate}
                present={!readOnly && nodeComponentsPresent}
                blockedReason={nodeBlockReason}
              />

              {readOnly ? null : selectedTarget?.kind === 'panel' ? (
                <PanelApply
                  mode="confirm"
                  inspectionId={inspection.inspectionId}
                  result={inspectionResult}
                  onStarted={handlePanelApplyStarted}
                  onReset={resetToPicker}
                />
              ) : nodeInstallBlocked ? (
                <div className={styles.stepFooter}>
                  <p className={styles.footerHint}>
                    节点组件签名不可用；请重新上传受信签名包，或先处理上方策略说明。
                  </p>
                  <Button type="primary" onClick={resetToPicker}>
                    重新上传
                  </Button>
                </div>
              ) : selectedTarget?.kind === 'node' ||
                componentItems.some((item) => item.actionable && item.selection?.kind === 'node') ? (
                <NodeUpgrade
                  inspectionId={inspection.inspectionId}
                  result={inspectionResult}
                  componentIds={selectedTarget?.kind === 'node' ? selectedTarget.componentIds : []}
                  lockedNodeId={lockedNodeId}
                  lockedReason={lockedReason}
                  contextSignature={nodeMode.contextSignature()}
                  policyToken={signingPolicyToken}
                  onBeforeSubmit={async (expected) => nodeMode.verifyTargetContext(expected)}
                  onBatchCreated={handleNodeBatchCreated}
                  onSubmissionUncertain={handleNodeSubmissionUncertain}
                  onBusyChange={handleActionBusy}
                  onReset={resetToPicker}
                />
              ) : (
                <div className={styles.stepFooter}>
                  <Button type="primary" onClick={resetToPicker}>
                    重新上传
                  </Button>
                </div>
              )}
            </>
          ) : activeResult?.kind === 'panel' ? (
            <PanelApply
              mode="result"
              inspectionId={activeResult.inspectionId}
              initialApplication={activeResult.initialApplication}
              initialUncertainMessage={activeResult.uncertainMessage}
              stored={activeResult.stored}
              canBackToConfirm={canBackToConfirm}
              onStatusChange={setResultStepStatus}
              onBackToConfirm={canBackToConfirm ? handleBackToConfirm : undefined}
              onFinish={resetAll}
            />
          ) : activeResult?.kind === 'node' ? (
            <NodeBatchDetail
              key={`${activeResult.batchId ?? 'pending'}:${(activeResult.expectedComponentIds ?? []).join('+')}`}
              batchId={activeResult.batchId}
              initialBatch={activeResult.initialBatch}
              expectedComponentIds={activeResult.expectedComponentIds}
              pendingSubmission={activeResult.pendingSubmission}
              pendingReason={activeResult.pendingReason}
              autoStart={
                activeResult.batchId !== undefined && autoStartBatchId === activeResult.batchId
              }
              inspectionId={inspectionId}
              inspectionFile={inspectionFile}
              inspectionArchiveSha256={inspectionResult?.archiveSha256}
              canBackToConfirm={canBackToConfirm}
              onBatchResolved={handlePendingBatchResolved}
              onSubmissionCleared={handleClearNodeSubmission}
              onBusyChange={handleActionBusy}
              onStatusChange={setResultStepStatus}
              onBackToConfirm={canBackToConfirm ? handleBackToConfirm : undefined}
              onFinish={resetAll}
              onAutoStartHandled={() => setAutoStartBatchId(undefined)}
            />
          ) : null}
        </section>
      </div>

      <PluginSigningRiskDialog
        visible={signingRiskOpen}
        challenge={signingChallenge}
        challengePhase={signingChallengePhase}
        challengeError={signingChallengeError}
        submitting={signingSubmitting}
        submitError={signingSubmitError}
        onCancel={closeSigningRisk}
        onRetryChallenge={() => {
          void requestSigningEnable();
        }}
        onConfirm={() => {
          void confirmSigningEnable();
        }}
      />
    </div>
  );
}
