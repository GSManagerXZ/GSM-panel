import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
  Input,
  Modal,
  Radio,
  RadioGroup,
  Skeleton,
  Spin,
  Steps,
  Tag,
  TextArea,
} from '@douyinfe/semi-ui';
import { IconAlertCircle, IconRefresh } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { HelpTip } from '../../components/HelpTip';
import type {
  InstanceDetail,
  InstanceMode,
  InstanceNodeOptions,
  InstanceOperationView,
  InstanceSummary,
} from '../../api/instances';
import { instancesApi } from '../../api/instances';
import { gamePresetsApi } from '../../api/gamePresets';
import { messageOf } from '../../lib/format';
import { useApiResource } from '../../hooks/useApiResource';
import { useNodeEnvironments } from '../../hooks/useNodeEnvironments';
import { useAsyncTasks } from '../../tasks/AsyncTasksProvider';
import { useSession } from '../../auth/SessionProvider';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { targetDisplayName } from '../../state/nodeMode/model';
import { useInstanceOptions } from './useInstanceOptions';
import { useAssignableUsers } from './useAssignableUsers';
import { AssignmentStep } from './AssignmentStep';
import { InstanceConfigFields } from './InstanceConfigFields';
import { PresetPicker } from './gameConfigs/PresetPicker';
import { presetLabel } from './gameConfigs/model';
import { PortPreview } from './PortPreview';
import { ConfirmationSummary, ModeOption, NodeOption } from './CreateInstanceWizard';
import {
  availableModes,
  configDraftFromValue,
  configValueFromDraft,
  createRequestId,
  draftWithGamePreset,
  draftWithMode,
  draftWithSuggestedWorkDir,
  draftWithWorkDirView,
  featuresForMode,
  newWizardDraft,
  nodeChoiceMeta,
  suggestedWorkDirFor,
  workDirViewOf,
  type FieldErrors,
  type StepContext,
  type WizardDraft,
} from './model';
import {
  directoryRootOf,
  hostPathFromVirtual,
  looksLikeHostPath,
  suggestedFilePathOf,
} from './directoryModel';
import {
  buildClonePayload,
  buildClonePrefill,
  cloneNeedsConnectivity,
  cloneWorkDirHostDirectory,
  isTrustedCloneConnectivity,
  reconcileCloneWorkDirChange,
} from './cloneDraft';
import {
  beginCloneSubmitFlight,
  clearClonePendingRequestIfMatches,
  cloneCapabilityReason,
  clonePendingKey,
  clonePendingSnapshot,
  cloneProgressView,
  cloneResubmitLocked,
  cloneSourceGates,
  cloneStorageSyncAction,
  cloneSubmitFailureAction,
  cloneVerifyAction,
  cloneVerifyMissingOutcome,
  createPageOwnerId,
  defaultCloneName,
  endCloneSubmitFlight,
  isTrustedCloneOperation,
  loadClonePendingRequest,
  reconcileClonePendingRequest,
  saveClonePendingRequest,
  saveClonePendingRequestVerify,
  type ClonePendingRequest,
  type CloneSubmitFlightHost,
} from './cloneModel';
import styles from './instances.module.css';

/**
 * 在途提交生命周期的真实页面宿主：定时器与 pagehide 监听绑定在页面这一层，
 * 而不是弹窗组件的 effect——SPA 切页卸载弹窗时心跳续租继续、绝不提前推进 verify。
 */
const cloneSubmitFlightHost: CloneSubmitFlightHost = {
  setInterval: (handler, ms) => window.setInterval(handler, ms),
  clearInterval: (handle) => window.clearInterval(handle),
  addPagehideListener: (listener) => window.addEventListener('pagehide', listener),
  removePagehideListener: (listener) => window.removeEventListener('pagehide', listener),
  now: () => Date.now(),
};

interface CloneInstanceDialogProps {
  visible: boolean;
  /** 克隆源实例；源能力用于读取源平台与是否可克隆 */
  source: InstanceSummary;
  onClose: () => void;
  /** 克隆到达可信终态 completed 后调用；回执未带新实例编号时为空串 */
  onCompleted: (cloned: { instanceId: string; name: string }) => void;
}

type RunPhase = 'form' | 'submitting' | 'unverified' | 'progress' | 'ended';
type CloneStep = 'target' | 'config';

type DetailState =
  | { phase: 'idle' | 'loading' | 'error'; data?: undefined; error?: string }
  | { phase: 'ready'; data: InstanceDetail; error?: undefined };

interface ClonePrecheck extends ContextAnchor {
  sourceId: string;
  targetNodeId: string;
}

interface ContextAnchor {
  contextKey: string;
  account: string;
}

interface PrefillRef {
  identity: string;
  signature: string;
}

const POLL_INTERVAL_MS = 1_200;
const IDLE_DETAIL: DetailState = { phase: 'idle' };

/** 拼接后续说明前补句号；已有句末标点时不重复追加 */
function withFullStop(text: string): string {
  const normalized = text.trim();
  return /[。！？.!?]$/.test(normalized) ? normalized : `${normalized}。`;
}

/**
 * 克隆实例弹窗：把已停止的源实例复制为新实例（保持停服）。
 * - 多节点：第 1 步选择目标节点（不按源运行方式或 OS 限制目标），跨节点先由后端检查
 *   目标节点到源节点的实际文件传输连通性，通过才进入第 2 步；同节点无需网络预检。
 * - 单节点：省略选节点步骤，仍显式绑定当前目标节点；跨节点目标（如临时预览）自动预检。
 * - 第 2 步与创建实例表单对齐：复用同一草稿模型、字段组件与校验；工作目录必须是全新目录。
 * - 跨节点是源节点完整 TAR 打包、目标节点接收校验后解包；传输中断由目标清理临时文件并释放，
 *   不支持断点续传。
 * - 提交受理后按原操作编号轮询阶段与字节进度，canCancel 时提供协作取消。
 * - 断线或 5xx 时原请求编号保留并在查证前锁定（并持久化到 localStorage），
 *   关窗重开或刷新后仍恢复查证态，绝不静默换号重提，也没有放弃入口；
 *   只有操作明确失败/取消或明确 4xx 未受理后，才允许保留表单、重新预检并换新号重试。
 *   needsReview、回执不明与已受理的进行中操作绝不提供重跑。
 */
export function CloneInstanceDialog({
  visible,
  source,
  onClose,
  onCompleted,
}: CloneInstanceDialogProps) {
  const nodeMode = useNodeMode();
  const { refresh: refreshTasks } = useAsyncTasks();
  const session = useSession();
  /** 当前账号标识：未查证请求编号按账号 + 源实例隔离持久化 */
  const account = session.state.user?.username ?? '';

  const boundTarget = nodeMode.target.source !== undefined;
  const boundNodeId = (nodeMode.target.nodeId ?? '').trim();
  const [targetNodeId, setTargetNodeId] = useState('');
  const [step, setStep] = useState<CloneStep>('target');
  const effectiveTargetId = boundTarget ? boundNodeId : targetNodeId;
  const sameNode = effectiveTargetId !== '' && effectiveTargetId === source.nodeId;
  const needsProbe = cloneNeedsConnectivity(source.nodeId, effectiveTargetId);
  const boundNeedsProbe = boundTarget && needsProbe;
  const contextKey = nodeMode.contextSignature();
  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;
  const accountRef = useRef(account);
  accountRef.current = account;

  const selectedNode = nodeMode.nodes.find((node) => node.id === effectiveTargetId);
  const targetName = boundTarget
    ? targetDisplayName(nodeMode.target)
    : selectedNode?.name ?? (effectiveTargetId === '' ? '未选择' : effectiveTargetId);

  const sourceOptions = useInstanceOptions(source.nodeId);
  const separateTargetOptions = useInstanceOptions(
    effectiveTargetId !== '' && effectiveTargetId !== source.nodeId ? effectiveTargetId : '',
  );
  const targetOptions =
    effectiveTargetId === ''
      ? null
      : effectiveTargetId === source.nodeId
        ? sourceOptions
        : separateTargetOptions;
  const targetData = targetOptions?.phase === 'ready' ? targetOptions.data : undefined;

  const [draft, setDraft] = useState<WizardDraft>(() => ({
    ...newWizardDraft(),
    name: defaultCloneName(source.name),
  }));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const userEditedRef = useRef(false);
  const prefillRef = useRef<PrefillRef>({ identity: '', signature: '' });
  /** 最近一次可确定的克隆新目录宿主路径：目录被清空或暂时无法映射时，据此继续迁移派生子路径挂载 */
  const lastCloneWorkDirHostRef = useRef('');

  const [excludeSaves, setExcludeSaves] = useState(true);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [errorSummary, setErrorSummary] = useState<string[] | null>(null);
  const [pathSwitchNotice, setPathSwitchNotice] = useState<string | null>(null);
  const [targetError, setTargetError] = useState<string | null>(null);

  const [detailState, setDetailState] = useState<DetailState>(IDLE_DETAIL);
  const [precheck, setPrecheck] = useState<ClonePrecheck | null>(null);
  const [anchor, setAnchor] = useState<ContextAnchor | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkFailure, setCheckFailure] = useState<string | null>(null);
  const checkingRef = useRef(false);
  const precheckSatisfiedRef = useRef(false);
  const precheckGen = useRef(0);
  const autoPrecheckRef = useRef('');
  const previousBoundRef = useRef(boundTarget);

  const [phase, setPhase] = useState<RunPhase>('form');
  const [operation, setOperation] = useState<InstanceOperationView | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const [verifyState, setVerifyState] = useState<'idle' | 'unverified' | 'missing'>('idle');
  const [verifying, setVerifying] = useState(false);
  const errorRef = useRef<HTMLDivElement>(null);

  const pollTimerRef = useRef(0);
  const cancelledRef = useRef(false);
  const operationRef = useRef<InstanceOperationView | null>(null);
  const phaseRef = useRef<RunPhase>('form');
  phaseRef.current = phase;
  const pendingRequestIdRef = useRef<string | null>(null);
  pendingRequestIdRef.current = pendingRequestId;
  /** 本页随机归属 ID（每页加载一次）：submitting 记录的心跳续租与 pagehide 释放都按它匹配 */
  const pageOwnerIdRef = useRef(createPageOwnerId());

  const directoryRoot = directoryRootOf(targetData);
  const linuxTarget = /^linux/i.test((targetData?.os ?? '').trim());
  const gates = cloneSourceGates(source);

  const loadPresets = useCallback(() => gamePresetsApi.list(), []);
  const presetsResource = useApiResource(loadPresets, 'clone-game-presets');
  const presets = presetsResource.data?.presets ?? [];

  const envEnabled =
    visible &&
    phase === 'form' &&
    step === 'config' &&
    effectiveTargetId !== '' &&
    draft.mode !== '' &&
    draft.mode !== 'docker';
  const envResource = useNodeEnvironments(effectiveTargetId, envEnabled);
  const envData = envResource.data;
  const javaBindable = envData?.java.bindingReady === true;
  const usersResource = useAssignableUsers(visible && phase === 'form' && step === 'config');

  const modeFeatures = featuresForMode(targetData, draft.mode);
  const modes = availableModes(targetData);
  const configValue =
    draft.mode === '' ? undefined : configValueFromDraft(draft.mode, draft.config);

  const stopPolling = useCallback(() => {
    window.clearInterval(pollTimerRef.current);
    pollTimerRef.current = 0;
  }, []);

  /** 丢弃当前连通性预检结果；进行中的检测按代次作废 */
  const invalidatePrecheck = useCallback((clearAuto: boolean) => {
    precheckGen.current += 1;
    checkingRef.current = false;
    setChecking(false);
    setPrecheck(null);
    setAnchor(null);
    setCheckFailure(null);
    if (clearAuto) {
      autoPrecheckRef.current = '';
    }
  }, []);

  /** 记录当前节点模式/账号作为后续提交前核对与预检有效性的锚点 */
  const anchorContext = useCallback(() => {
    setAnchor({ contextKey: contextKeyRef.current, account: accountRef.current });
  }, []);

  /**
   * 真实连通性预检：只对跨节点目标发起；成功回执必须与当前源/目标一致。
   * 结果按发起时的上下文与账号盖章，之后目标、权限或上下文变化都会使预检失效。
   */
  const runPrecheck = useCallback(
    async (targetId: string): Promise<boolean> => {
      if (
        checkingRef.current ||
        targetId === '' ||
        targetId === source.nodeId
      ) {
        return false;
      }
      const generation = ++precheckGen.current;
      const contextAtStart = contextKeyRef.current;
      const accountAtStart = accountRef.current;
      checkingRef.current = true;
      setChecking(true);
      setCheckFailure(null);
      try {
        const result = await instancesApi.checkCloneConnectivity(source.id, targetId);
        if (generation !== precheckGen.current) {
          return false;
        }
        if (!isTrustedCloneConnectivity(result, source.nodeId, targetId)) {
          setPrecheck(null);
          setCheckFailure('连通性检测回执的源节点或目标节点与本次请求不一致，无法确认检测结果。');
          return false;
        }
        setPrecheck({
          sourceId: source.id,
          targetNodeId: targetId,
          contextKey: contextAtStart,
          account: accountAtStart,
        });
        setAnchor({ contextKey: contextAtStart, account: accountAtStart });
        return true;
      } catch (error: unknown) {
        if (generation !== precheckGen.current) {
          return false;
        }
        setPrecheck(null);
        setCheckFailure(`连通性检测未通过：${messageOf(error)}`);
        return false;
      } finally {
        if (generation === precheckGen.current) {
          checkingRef.current = false;
          setChecking(false);
        }
      }
    },
    [source.id, source.nodeId],
  );

  // 打开时重置表单与预检状态，并按源实例恢复未查证的持久化请求编号（只查证，不重发）
  useEffect(() => {
    lastCloneWorkDirHostRef.current = '';
    if (!visible) {
      return;
    }
    cancelledRef.current = false;
    setPhase('form');
    setOperation(null);
    operationRef.current = null;
    setFailure(null);
    setCancelling(false);
    setPendingRequestId(null);
    setVerifyState('idle');
    setVerifying(false);
    setStep(boundTarget ? 'config' : 'target');
    setTargetNodeId('');
    setTargetError(null);
    setErrors({});
    setErrorSummary(null);
    setPathSwitchNotice(null);
    setExcludeSaves(true);
    setDraft({ ...newWizardDraft(), name: defaultCloneName(source.name) });
    invalidatePrecheck(true);
    prefillRef.current = { identity: '', signature: '' };
    userEditedRef.current = false;
    previousBoundRef.current = boundTarget;
    if (boundTarget && boundNodeId !== '' && boundNodeId === source.nodeId) {
      // 单节点同节点无需跨节点预检，直接锚定当前上下文
      anchorContext();
    }

    // 恢复前先做存活结算：租约已过期的遗留 submitting 推进为 verify 并递增版本；
    // 仍存活的在途提交与 verify 记录原样恢复查证态，绝不静默换号重提。
    const reconciled = reconcileClonePendingRequest(account, source.id, Date.now());
    if (reconciled.request !== null) {
      const restored = reconciled.request;
      setPendingRequestId(restored.requestId);
      setVerifyState('unverified');
      setPhase('unverified');
      if (restored.name.trim() !== '') {
        setDraft((previous) => ({ ...previous, name: restored.name }));
      }
      if (restored.workDir.trim() !== '') {
        setDraft((previous) => ({
          ...previous,
          workDir: restored.workDir,
          workDirSource: 'manual',
          createDirectory: true,
        }));
      }
      if (reconciled.reclaimedFromSubmitting) {
        setFailure(
          `上次提交的存续租约已过期（提交页面可能已崩溃或退出），遗留记录已推进为待查证；请按原编号 ${restored.requestId} 查证，确认未受理后才会解锁。`,
        );
      }
    }
    // 仅在本弹窗打开或切换源实例/账号时重置；节点模式变化由下方预检失效逻辑处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, source.id, source.name, source.workDir, account]);

  // 读取源实例详情作为可预填来源；失败不阻塞克隆，只提示手动填写运行参数
  useEffect(() => {
    if (!visible) {
      setDetailState(IDLE_DETAIL);
      return;
    }
    let alive = true;
    setDetailState({ phase: 'loading' });
    instancesApi
      .get(source.id)
      .then((detail) => {
        if (!alive) {
          return;
        }
        if (detail.id !== source.id) {
          setDetailState({ phase: 'error', error: '源实例详情编号与当前克隆源不一致' });
          return;
        }
        setDetailState({ phase: 'ready', data: detail });
      })
      .catch((error: unknown) => {
        if (!alive) {
          return;
        }
        setDetailState({ phase: 'error', error: messageOf(error) });
      });
    return () => {
      alive = false;
    };
  }, [visible, source.id]);

  // 多节点↔单节点/预览上下文切换：保留回执、草稿与请求编号，只重置目标与预检并回到正确步骤
  useEffect(() => {
    if (!visible) {
      previousBoundRef.current = boundTarget;
      return;
    }
    if (previousBoundRef.current === boundTarget) {
      return;
    }
    previousBoundRef.current = boundTarget;
    if (phaseRef.current !== 'form') {
      return;
    }
    prefillRef.current = { identity: '', signature: '' };
    userEditedRef.current = false;
    lastCloneWorkDirHostRef.current = '';
    invalidatePrecheck(true);
    setTargetNodeId('');
    setTargetError(null);
    setFailure(null);
    setErrors({});
    setErrorSummary(null);
    setStep(boundTarget ? 'config' : 'target');
  }, [boundTarget, visible, invalidatePrecheck]);

  // 单节点（含临时预览）下目标若与源不同节点，自动做一次真实连通性预检；失败后由用户手动重试
  useEffect(() => {
    if (!visible || phase !== 'form' || !boundTarget || !boundNeedsProbe) {
      return;
    }
    if (precheckSatisfiedRef.current || checkingRef.current) {
      return;
    }
    const key = `${source.id}|${effectiveTargetId}|${contextKey}|${account}`;
    if (autoPrecheckRef.current === key) {
      return;
    }
    autoPrecheckRef.current = key;
    void runPrecheck(effectiveTargetId);
  }, [
    visible,
    phase,
    boundTarget,
    boundNeedsProbe,
    effectiveTargetId,
    contextKey,
    account,
    checking,
    precheck,
    anchor,
    source.id,
    runPrecheck,
  ]);

  const anchorValid =
    anchor !== null && anchor.contextKey === contextKey && anchor.account === account;
  const precheckSatisfied =
    effectiveTargetId !== '' &&
    anchorValid &&
    (sameNode ||
      (precheck !== null &&
        precheck.sourceId === source.id &&
        precheck.targetNodeId === effectiveTargetId &&
        precheck.account === account &&
        precheck.contextKey === contextKey));
  precheckSatisfiedRef.current = precheckSatisfied;

  // 预填：目标能力、源详情与源平台都按当前目标计算；目标变化时重新预填，用户改过的草稿不因刷新被覆盖
  const prefill = useMemo(() => {
    if (phase !== 'form' || effectiveTargetId === '' || targetData === undefined) {
      return undefined;
    }
    if (detailState.phase === 'loading' || detailState.phase === 'idle') {
      return undefined;
    }
    return buildClonePrefill({
      source,
      ...(detailState.phase === 'ready' ? { detail: detailState.data } : {}),
      targetNodeId: effectiveTargetId,
      targetOptions: targetData,
      ...(sourceOptions.data === undefined ? {} : { sourceOptions: sourceOptions.data }),
    });
  }, [
    phase,
    effectiveTargetId,
    targetData,
    detailState,
    source,
    sourceOptions.data,
  ]);
  const prefillIdentity =
    prefill === undefined
      ? ''
      : `${source.id}|${effectiveTargetId}|${detailState.phase === 'ready' ? 'detail' : 'summary'}`;
  const prefillSignature = useMemo(
    () =>
      prefill === undefined
        ? ''
        : JSON.stringify([
            prefill.draft.mode,
            prefill.draft.workDir,
            prefill.draft.directoryGeneration ?? '',
            prefill.draft.config.image,
            targetData?.os ?? '',
            sourceOptions.data?.os ?? '',
            targetData?.images ?? [],
          ]),
    [prefill, targetData, sourceOptions.data],
  );

  useEffect(() => {
    if (prefill === undefined || phase !== 'form') {
      return;
    }
    const previous = prefillRef.current;
    const sameIdentity = previous.identity === prefillIdentity;
    if (sameIdentity && (previous.signature === prefillSignature || userEditedRef.current)) {
      return;
    }
    prefillRef.current = { identity: prefillIdentity, signature: prefillSignature };
    userEditedRef.current = false;
    setDraft(prefill.draft);
    lastCloneWorkDirHostRef.current = cloneWorkDirHostDirectory(prefill.draft, targetData);
    setExcludeSaves(true);
    setErrors({});
    setErrorSummary(null);
    setPathSwitchNotice(null);
  }, [prefill, prefillIdentity, prefillSignature, phase, targetData]);

  useEffect(
    () => () => {
      cancelledRef.current = true;
      stopPolling();
    },
    [stopPolling],
  );

  // 跨标签实时同步（B14b）：弹窗打开期间监听 storage 事件，同一持久化键被另一标签
  // 写入/更新时立即采纳其待查证编号并锁定查证态，被清空且正是本弹窗持有的编号时
  // 同步解除锁定；本标签自己的写入不触发 storage 事件，进度与终态不受其他标签影响。
  useEffect(() => {
    if (!visible) {
      return;
    }
    const storageKey = clonePendingKey(account, source.id);
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== null && event.storageArea !== window.localStorage) {
        return;
      }
      const action = cloneStorageSyncAction({
        phase: phaseRef.current,
        pendingRequestId: pendingRequestIdRef.current,
        eventKey: event.key,
        storageKey,
        newValue: event.newValue,
        oldValue: event.oldValue,
      });
      if (action === null) {
        return;
      }
      setPendingRequestId(action.requestId);
      setVerifyState(action.verifyState);
      setPhase(action.phase as RunPhase);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [visible, account, source.id]);

  // 轮询原操作编号直到可信终态；completed 才回调成功，needsReview 停止轮询等人工核查
  useEffect(() => {
    // 关闭后弹窗为退出动画保留挂载，但必须停止界面轮询（后台任务继续，重开按原编号恢复）
    if (!visible || phase !== 'progress' || operation === null) {
      return;
    }
    const status = (operation.status ?? '').trim().toLowerCase();
    if (status === 'completed' || status === 'failed' || status === 'needsreview') {
      stopPolling();
      setPhase('ended');
      setCancelling(false);
      if (status === 'completed') {
        refreshTasks();
        const currentName = draftRef.current.name.trim();
        onCompleted({
          instanceId: operation.clonedInstanceId ?? '',
          name: currentName === '' ? source.name : currentName,
        });
      }
      return;
    }
    if (pollTimerRef.current !== 0) {
      return;
    }
    pollTimerRef.current = window.setInterval(() => {
      if (cancelledRef.current) {
        stopPolling();
        return;
      }
      const operationId = operationRef.current?.id;
      if (operationId === undefined || operationId === '') {
        return;
      }
      void instancesApi
        .operation(operationId)
        .then((next) => {
          // 轮询回执先过可信校验：空成功正文（undefined）、错号或错源一律不写状态，
          // 绝不让 operation.status 触发崩溃，也不让错号改变轮询目标。
          if (cancelledRef.current || !isTrustedCloneOperation(next, operationId, source.id)) {
            return;
          }
          operationRef.current = next;
          setOperation(next);
        })
        .catch(() => {
          // 单次读取失败不终止轮询：下一轮继续按原编号读取
        });
    }, POLL_INTERVAL_MS);
    return () => {
      stopPolling();
    };
  }, [visible, phase, operation, source.id, source.name, onCompleted, refreshTasks, stopPolling]);

  useEffect(() => {
    if (errorSummary !== null && errorSummary.length > 0) {
      errorRef.current?.focus();
    }
  }, [errorSummary]);

  const showErrors = (next: FieldErrors) => {
    setErrors(next);
    const messages = Array.from(new Set(Object.values(next).filter((item) => item !== '')));
    setErrorSummary(messages.length === 0 ? null : messages);
  };

  const editDraft = useCallback((updater: (previous: WizardDraft) => WizardDraft) => {
    userEditedRef.current = true;
    setErrors({});
    setErrorSummary(null);
    setDraft(updater);
  }, []);

  // 换新工作目录时，把派生自上一个新目录宿主路径的子路径挂载一起迁移，避免仍指向旧目录
  const changeCloneWorkDir = (updater: (previous: WizardDraft) => WizardDraft) => {
    const previous = draftRef.current;
    const result = reconcileCloneWorkDirChange(
      previous,
      updater(previous),
      lastCloneWorkDirHostRef.current,
      targetData,
    );
    lastCloneWorkDirHostRef.current = result.lastHostDir;
    editDraft(() => result.draft);
  };

  const capabilityBlockers: string[] = [];
  if (effectiveTargetId === '') {
    capabilityBlockers.push(
      boundTarget
        ? '当前单节点目标没有返回可用的节点 ID，不能克隆；请刷新节点模式后重试。'
        : '尚未选择目标节点。',
    );
  } else {
    if (boundTarget) {
      capabilityBlockers.push(...nodeMode.targetBlockers);
      if (boundNodeId === '') {
        capabilityBlockers.push('当前单节点目标没有返回节点 ID，不能克隆。');
      }
    } else if (selectedNode !== undefined) {
      const meta = nodeChoiceMeta(selectedNode);
      if (!meta.selectable) {
        capabilityBlockers.push(`目标节点当前不可用于克隆：${meta.reason ?? meta.label}`);
      }
    } else if (!boundTarget) {
      capabilityBlockers.push('目标节点已不在当前登记名册中，请重新选择目标。');
    }
    if (targetOptions === null) {
      capabilityBlockers.push('尚未读取目标节点的实例能力。');
    } else if (targetOptions.phase === 'error') {
      capabilityBlockers.push(
        `读取目标节点实例能力失败：${targetOptions.error ?? '节点没有返回原因'}。`,
      );
    } else if (targetOptions.phase === 'loading' || targetOptions.phase === 'idle') {
      capabilityBlockers.push('目标节点实例能力尚未读取成功。');
    } else if (targetData !== undefined) {
      const capabilityReason = cloneCapabilityReason('ready', undefined, targetData.directoryClone);
      if (capabilityReason !== undefined) {
        capabilityBlockers.push(capabilityReason);
      }
      if (availableModes(targetData).length === 0) {
        capabilityBlockers.push('目标节点没有可用的实例提供方，无法克隆。');
      }
      if (targetData.directoryBinding !== true) {
        capabilityBlockers.push(
          '目标节点未声明创建目录能力；克隆必须创建全新的工作目录，请升级节点插件或改选其他节点。',
        );
      }
    }
    if (!sameNode && sourceOptions.phase === 'ready' && sourceOptions.data?.directoryClone !== true) {
      capabilityBlockers.push(
        '源节点的文件执行器未确认支持目录克隆导出，无法跨节点克隆；请在源节点升级后再试。',
      );
    }
  }

  const handleTargetChange = (nextTargetId: string) => {
    if (phase !== 'form' || step !== 'target' || checkingRef.current) {
      return;
    }
    invalidatePrecheck(true);
    lastCloneWorkDirHostRef.current = '';
    setTargetNodeId(nextTargetId);
    setTargetError(null);
    setFailure(null);
    setErrors({});
    setErrorSummary(null);
    setPathSwitchNotice(null);
  };

  const handleTargetNext = async () => {
    if (phase !== 'form' || step !== 'target' || checkingRef.current) {
      return;
    }
    const targetId = targetNodeId;
    if (targetId === '') {
      setTargetError('请选择要克隆到的目标节点');
      return;
    }
    const node = nodeMode.nodes.find((item) => item.id === targetId);
    if (node === undefined) {
      setTargetError('目标节点已不在当前登记名册中，请刷新节点名册后重新选择。');
      return;
    }
    const meta = nodeChoiceMeta(node);
    if (!meta.selectable) {
      setTargetError(meta.reason ?? '目标节点当前不可用于克隆，请改选在线节点。');
      return;
    }
    setTargetError(null);
    setFailure(null);
    setErrors({});
    setErrorSummary(null);
    if (targetId === source.nodeId) {
      // 同节点直接在当前节点内复制，不需要跨节点连通性探测
      invalidatePrecheck(false);
      anchorContext();
      setStep('config');
      return;
    }
    const reached = await runPrecheck(targetId);
    if (reached && !cancelledRef.current) {
      setStep('config');
    }
  };

  const backToTarget = () => {
    if (phase !== 'form') {
      return;
    }
    setFailure(null);
    setErrors({});
    setErrorSummary(null);
    setPathSwitchNotice(null);
    setStep('target');
  };

  /** 重新检测连通性：多节点回第一步重测；单节点同节点重新锚定，跨节点重新请求后端预检 */
  const retestTarget = () => {
    if (phase !== 'form') {
      return;
    }
    setFailure(null);
    setErrors({});
    setErrorSummary(null);
    if (!boundTarget) {
      invalidatePrecheck(false);
      setStep('target');
      return;
    }
    invalidatePrecheck(false);
    if (sameNode) {
      anchorContext();
      return;
    }
    autoPrecheckRef.current = `${source.id}|${effectiveTargetId}|${contextKey}|${account}`;
    void runPrecheck(effectiveTargetId);
  };

  /**
   * 只有操作明确失败或被取消（终态 failed）才允许保留表单重新发起：
   * 生成新请求号由下一次提交按现有语义完成；这里只解除旧操作展示并清空预检，
   * 让用户重新检测连通性后才能再次提交。needsReview 不进入本分支。
   */
  const restartAfterFailure = () => {
    if (phase !== 'ended') {
      return;
    }
    const status = (operation?.status ?? '').trim().toLowerCase();
    if (status !== 'failed') {
      return;
    }
    stopPolling();
    operationRef.current = null;
    setOperation(null);
    setFailure(null);
    setCancelling(false);
    setErrors({});
    setErrorSummary(null);
    setPathSwitchNotice(null);
    setPendingRequestId(null);
    setVerifyState('idle');
    setVerifying(false);
    invalidatePrecheck(true);
    setStep(boundTarget ? 'config' : 'target');
    setPhase('form');
    if (boundTarget && sameNode) {
      // 同节点无需跨节点预检，直接重新锚定当前上下文
      anchorContext();
    }
  };

  const submit = async () => {
    if (phase !== 'form' || step !== 'config' || checkingRef.current) {
      return;
    }
    if (!gates.ok || capabilityBlockers.length > 0) {
      return;
    }
    // 未核实的原编号在查证完成前锁定：不生成新号，避免重复克隆。
    if (cloneResubmitLocked({ pendingRequestId, verifyState })) {
      return;
    }
    if (!precheckSatisfied || targetData === undefined) {
      if (!boundTarget) {
        setStep('target');
      }
      setFailure('连通性预检尚未通过或已失效，请先重新检测目标节点的连通性后再提交。');
      return;
    }
    const currentDraft = draftRef.current;
    const context: StepContext = {
      options: targetData,
      nodeOs: targetData.os,
      now: new Date(),
      javaBindable,
    };
    const sourcePresetId = (
      (detailState.phase === 'ready' ? detailState.data.gamePresetId : source.gamePresetId) ?? ''
    ).trim();
    // 生成新 UUID 前同步重读持久化记录（先做存活结算）：同账号另一标签页可能已提交并留下未查证编号
    const existing = reconcileClonePendingRequest(account, source.id, Date.now()).request;
    if (existing !== null) {
      setPendingRequestId(existing.requestId);
      setVerifyState('unverified');
      setPhase('unverified');
      setFailure(
        `检测到本账号在此源实例上已有未查证的克隆请求（编号 ${existing.requestId}）；请先按原编号查证，确认未受理前不会生成新编号重提。`,
      );
      return;
    }
    const requestId = createRequestId();
    // 字段校验、默认值与载荷组装只在 buildCreatePayload（经 buildClonePayload）发生一次，
    // 与创建实例共用同一套 WizardDraft 契约；这里只补充克隆专属的世界库预设约束。
    const build = buildClonePayload(currentDraft, requestId, excludeSaves, context);
    if (!build.ok) {
      showErrors(build.errors);
      return;
    }
    if (!excludeSaves && currentDraft.gamePresetId.trim() !== sourcePresetId) {
      showErrors({
        excludeSaves:
          '完整复制受管备份库时必须保留源实例的游戏预设；请恢复源预设，或重新勾选排除 Minecraft 受管备份库。',
      });
      return;
    }
    setPhase('submitting');
    setFailure(null);
    setErrors({});
    setErrorSummary(null);
    setOperation(null);

    // 提交前经共享上下文刷新并比较预检时的模式/目标；不一致则不提交并要求重新预检
    const expectedContext = anchor?.contextKey ?? contextKey;
    const check = await nodeMode.verifyTargetContext(expectedContext);
    if (cancelledRef.current) {
      return;
    }
    if (!check.ok) {
      invalidatePrecheck(false);
      setPhase('form');
      if (!boundTarget) {
        setStep('target');
      }
      setFailure(
        `本次没有提交：${check.reason ?? '提交前核对节点模式失败'}。请重新检测连通性后再提交。`,
      );
      return;
    }
    const pendingRequest: ClonePendingRequest = {
      requestId,
      name: build.payload.name,
      workDir: build.payload.workDir,
      createdAt: new Date().toISOString(),
      phase: 'submitting',
      version: 1,
      ownerId: pageOwnerIdRef.current,
      updatedAt: Date.now(),
    };
    setPendingRequestId(requestId);
    saveClonePendingRequest(account, source.id, pendingRequest);
    const submitFlightHandle = beginCloneSubmitFlight(
      {
        account,
        instanceId: source.id,
        requestId,
        ownerId: pageOwnerIdRef.current,
        version: pendingRequest.version,
      },
      cloneSubmitFlightHost,
    );
    try {
      const accepted = await instancesApi.cloneInstance(source.id, build.payload);
      if (!isTrustedCloneOperation(accepted, requestId, source.id)) {
        // 空 202、undefined 或错号/错源/错动作/无效状态的回执：受理未核实，
        // 保留原编号锁定在查证态，绝不误解锁进入进度。
        setPhase('unverified');
        setVerifyState('unverified');
        saveClonePendingRequestVerify(account, source.id, pendingRequest);
        setFailure(
          `未收到完整克隆回执，请按原编号 ${requestId} 查证；确认未受理前不会生成新编号重提。`,
        );
        return;
      }
      clearClonePendingRequestIfMatches(
        account,
        source.id,
        requestId,
        clonePendingSnapshot(pendingRequest),
        { allowSubmitting: true },
      );
      operationRef.current = accepted;
      setOperation(accepted);
      setPhase('progress');
      refreshTasks();
    } catch (error: unknown) {
      if (cloneSubmitFailureAction(error) === 'verify') {
        // 断线或 5xx：POST 已确定结束但回执未核实，后端可能已受理；保留原编号查证
        saveClonePendingRequestVerify(account, source.id, pendingRequest);
        if (cancelledRef.current) {
          return;
        }
        setPhase('unverified');
        setVerifyState('unverified');
        setFailure(
          `克隆提交回执未核实：${messageOf(error)}。请求编号 ${requestId} 可能已被受理；请按原编号查证，确认未受理前不会生成新编号重提。`,
        );
        return;
      }
      // 后端明确 4xx 拒绝：确认未受理，解除锁定并清除持久化编号；预检失效，需重新检测后再试
      clearClonePendingRequestIfMatches(
        account,
        source.id,
        requestId,
        clonePendingSnapshot(pendingRequest),
        { allowSubmitting: true },
      );
      if (cancelledRef.current) {
        return;
      }
      setPendingRequestId(null);
      setVerifyState('idle');
      invalidatePrecheck(false);
      setPhase('form');
      setFailure(
        `克隆未能提交：${messageOf(error)}。没有自动重试；可返回上一步重新检测连通性后再提交。`,
      );
    } finally {
      endCloneSubmitFlight(submitFlightHandle);
    }
  };

  /** 按原请求编号查证：回执通过可信校验才恢复进度展示；404 确认未受理后才允许换新号 */
  const verifyPending = async () => {
    const requestId = pendingRequestId;
    if (requestId === null || verifying) {
      return;
    }
    // 发起查询前先固化共享记录快照：迟到的 404 只有在记录仍是该快照
    // （编号、阶段与版本完全一致）且已退出提交阶段时才允许清除；
    // submitting 期间发起的查询绝不凭 404 清号，POST 在途的竞态 404 不是结论。
    const snapshot = reconcileClonePendingRequest(account, source.id, Date.now()).request;
    setVerifying(true);
    try {
      const found = await instancesApi.operation(requestId);
      if (!isTrustedCloneOperation(found, requestId, source.id)) {
        setFailure(`未收到完整克隆回执，请按原编号 ${requestId} 查证；不要重发克隆。`);
        return;
      }
      if (snapshot !== null && snapshot.requestId === requestId) {
        clearClonePendingRequestIfMatches(account, source.id, requestId, snapshot, {
          allowSubmitting: true,
        });
      }
      operationRef.current = found;
      setOperation(found);
      setVerifyState('idle');
      setPhase('progress');
      refreshTasks();
    } catch (error: unknown) {
      if (cancelledRef.current) {
        return;
      }
      if (cloneVerifyAction(error) === 'reset') {
        const cleared =
          snapshot !== null && snapshot.requestId === requestId
            ? clearClonePendingRequestIfMatches(account, source.id, requestId, snapshot)
            : false;
        const outcome = cloneVerifyMissingOutcome({
          requestId,
          cleared,
          stored: loadClonePendingRequest(account, source.id),
          snapshotPhase: snapshot?.phase,
        });
        setPendingRequestId(outcome.requestId);
        setVerifyState(outcome.verifyState);
        setPhase(outcome.phase as RunPhase);
        setFailure(outcome.failure);
        if (outcome.phase === 'form') {
          // 确认未受理后解锁，但重新提交前必须按当前目标重新预检
          invalidatePrecheck(false);
          setStep(boundTarget ? 'config' : 'target');
          if (boundTarget && sameNode) {
            anchorContext();
          }
        }
        return;
      }
      setVerifyState('unverified');
      setFailure(`查证失败：${messageOf(error)}。请求编号 ${requestId} 保留，请稍后重试查证；确认未受理前不要重发克隆。`);
    } finally {
      setVerifying(false);
    }
  };

  const cancelClone = async () => {
    const current = operationRef.current;
    if (current === null || cancelling || current.canCancel !== true) {
      return;
    }
    setCancelling(true);
    try {
      const next = await instancesApi.cancelInstanceOperation(current.id);
      if (!isTrustedCloneOperation(next, current.id, source.id)) {
        setFailure(`取消克隆的回执无法核实；请按原操作编号 ${current.id} 核对，不会重发取消。`);
        return;
      }
      operationRef.current = next;
      setOperation(next);
    } catch (error: unknown) {
      setFailure(`取消克隆失败：${messageOf(error)}。原操作继续按原编号核对，不会自动重试。`);
    } finally {
      setCancelling(false);
    }
  };

  const progress = operation === null || phase === 'form' ? null : cloneProgressView(operation);
  const endedStatus = (operation?.status ?? '').trim().toLowerCase();
  const canRestartAfterFailure = phase === 'ended' && endedStatus === 'failed';

  // 第二步表单派生值（与创建向导共用同一套规则）
  const workDirView = workDirViewOf(draft);
  const virtualView = workDirView === 'file';
  const suggestedFilePath = suggestedFilePathOf(targetData);
  const suggestedWorkDir = suggestedWorkDirFor(workDirView, targetData);
  const canCreateDirectory = targetData?.directoryBinding === true;
  const generationStale =
    virtualView &&
    directoryRoot !== undefined &&
    (draft.directoryGeneration ?? '').trim() !== '' &&
    draft.directoryGeneration !== directoryRoot.generation;
  const resolvedHostHint =
    virtualView && directoryRoot !== undefined && draft.workDir !== ''
      ? hostPathFromVirtual(draft.workDir, directoryRoot.hostRoot)
      : undefined;
  const hostPathMisplaced =
    virtualView &&
    directoryRoot !== undefined &&
    looksLikeHostPath(draft.workDir, directoryRoot.hostRoot);
  const missingSuggestion =
    virtualView
      ? suggestedFilePath === undefined
      : (targetData?.suggestedPath ?? '').trim() === '';

  const selectedPreset = presets.find((preset) => preset.id === draft.gamePresetId);
  const sourcePreset =
    detailState.phase === 'ready' && detailState.data.gamePreset !== undefined
      ? detailState.data.gamePreset
      : source.gamePreset;
  const presetName =
    draft.gamePresetId === ''
      ? '通用（未选择游戏预设）'
      : selectedPreset === undefined
        ? draft.gamePresetId
        : presetLabel(selectedPreset);
  const detailError = detailState.phase === 'error' ? detailState.error ?? '原因未返回' : null;
  const stalePrecheck =
    phase === 'form' && step === 'config' && !precheckSatisfied && !boundNeedsProbe;

  const handleWorkDirViewChange = (next: 'file' | 'host') => {
    if (targetData === undefined) {
      return;
    }
    setPathSwitchNotice(null);
    const notice = draftWithWorkDirView(draft, next, targetData).notice;
    changeCloneWorkDir((previous) => {
      const switched = draftWithWorkDirView(previous, next, targetData);
      return { ...switched.draft, createDirectory: true };
    });
    if (notice !== undefined) {
      setPathSwitchNotice(notice);
    }
  };

  const useSuggestedWorkDir = () => {
    if (targetData === undefined) {
      return;
    }
    setPathSwitchNotice(null);
    changeCloneWorkDir((previous) => ({
      ...draftWithSuggestedWorkDir(previous, targetData, canCreateDirectory),
      createDirectory: true,
    }));
  };

  const canSubmit =
    phase === 'form' &&
    step === 'config' &&
    effectiveTargetId !== '' &&
    targetData !== undefined &&
    precheckSatisfied &&
    !checking &&
    gates.ok &&
    capabilityBlockers.length === 0;

  const renderTargetStrip = () => {
    if (!boundTarget && step !== 'config' && phase === 'form') {
      return null;
    }
    const tagColor = precheckSatisfied ? 'green' : checking ? 'blue' : 'amber';
    const tagText = sameNode
      ? '同节点 · 无需连通性探测'
      : precheckSatisfied
        ? '连通性预检已通过'
        : checking
          ? '正在检测连通性'
          : '待重新检测连通性';
    return (
      <section
        className={styles.targetStrip}
        aria-label={boundTarget ? '已绑定目标节点' : '本次克隆目标节点'}
      >
        <div className={styles.targetStripMain}>
          <span className={styles.fieldLabel}>目标节点</span>
          <strong className={styles.targetName}>{targetName}</strong>
          <span className={styles.mono}>
            {effectiveTargetId === '' ? '未返回节点 ID' : effectiveTargetId}
          </span>
          <Tag
            size="small"
            type="light"
            color={boundTarget ? (nodeMode.preview.active ? 'amber' : 'blue') : 'blue'}
          >
            {boundTarget ? (nodeMode.preview.active ? '临时预览目标' : '单节点目标') : '多节点已选目标'}
          </Tag>
          <Tag size="small" type="light" color={tagColor}>
            {tagText}
          </Tag>
        </div>
        <p className={styles.fieldHelp}>
          {boundTarget
            ? '单节点模式已绑定目标节点；提交仍显式携带该节点 ID。'
            : '提交仍显式携带该节点 ID；更换目标会清空连通性预检结果并重新预填配置。'}
          {sameNode
            ? '目标与源实例在同一节点，直接在当前节点内复制，无需跨节点连通性探测。'
            : '跨节点克隆由源节点完整 TAR 打包，经节点间传输并校验后由目标节点解包；不支持断点续传。'}
        </p>
        {!boundTarget ? (
          <div className={styles.rowActions}>
            <Button size="small" disabled={checking || phase !== 'form'} onClick={backToTarget}>
              更改目标
            </Button>
          </div>
        ) : null}
      </section>
    );
  };

  const renderTargetStep = () => (
    <div className={styles.stepBody}>
      {nodeMode.nodesError === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取节点名册失败"
          description={`${nodeMode.nodesError}；可重试读取，未读取成功前不能继续。`}
        />
      )}
      {nodeMode.nodesError === undefined ? null : (
        <div className={styles.rowActions}>
          <Button icon={<IconRefresh />} onClick={nodeMode.refreshNodes}>
            重试读取节点
          </Button>
        </div>
      )}
      {nodeMode.nodesPhase === 'loading' && nodeMode.nodes.length === 0 ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
        </div>
      ) : nodeMode.nodes.length === 0 ? (
        <InlineNotice
          type="info"
          title="还没有登记节点"
          description="请先在顶栏「节点」登记并连接节点；也可以先在节点管理里完成接入。"
        />
      ) : (
        <RadioGroup
          type="card"
          direction="vertical"
          className={styles.nodeOptions}
          value={targetNodeId}
          disabled={checking || phase !== 'form'}
          onChange={(event) => handleTargetChange(String(event.target.value))}
          aria-label="目标节点"
        >
          {nodeMode.nodes.map((node) => (
            <NodeOption key={node.id} node={node} />
          ))}
        </RadioGroup>
      )}

      <p className={styles.fieldHelp}>
        可跨 Linux / Windows 选择目标节点，不按源实例的运行方式或操作系统限制目标；
        能否克隆以目标节点自己的能力与连通性检测结果为准。
      </p>
      {targetError === null ? null : (
        <p className={styles.fieldError} role="alert">
          {targetError}
        </p>
      )}
      {checking ? (
        <div className={styles.optionsLoading} role="status" aria-live="polite" aria-busy="true">
          <Spin size="small" />
          <span>正在检测目标节点到源节点的实际文件传输连通性；通过后才能填写克隆配置…</span>
        </div>
      ) : null}
      {checkFailure === null ? null : (
        <InlineNotice
          type="danger"
          title="连通性检测未通过"
          description={`${withFullStop(checkFailure)}本次没有进入配置步骤；请重新检测连通性，通过后才能填写克隆配置。`}
        />
      )}
      {effectiveTargetId !== '' && !checking && checkFailure === null ? (
        <InlineNotice
          type="info"
          description={
            sameNode
              ? '目标与源实例在同一节点，直接在当前节点内复制，无需跨节点连通性探测。'
              : '点击「检测连通性并继续」后由面板后端检查目标节点能否访问源节点的文件传输端点；跨节点按完整 TAR 打包传输，不支持断点续传。'
          }
        />
      ) : null}
    </div>
  );

  const renderConfigSections = () => (
    <>
      {detailError === null ? null : (
        <InlineNotice
          type="warning"
          title="读取源实例详情失败"
          description={`${detailError}。运行参数未预填，仅按列表信息给出名称、预设与目标节点的建议目录；请手动核对并填写。`}
        />
      )}
      {detailState.phase === 'ready' ? (
        <InlineNotice
          type="info"
          description={
            prefill !== undefined && prefill.notes.length === 0
              ? '已按源实例详情预填可复用内容；提交前请核对全部字段。'
              : '已按源实例详情与目标节点能力预填；未预填或已调整的内容见下方说明，请补齐后提交。'
          }
        />
      ) : null}
      {prefill !== undefined && prefill.notes.length > 0 ? (
        <InlineNotice
          type="warning"
          title="预填内容已按目标节点调整，请核对"
          description={
            <ul className={styles.cloneNotes}>
              {prefill.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          }
        />
      ) : null}
      {capabilityBlockers.length > 0 ? (
        <InlineNotice
          type="warning"
          title="当前目标暂不可提交克隆"
          description={capabilityBlockers.join(' ')}
        />
      ) : null}
      {stalePrecheck ? (
        <>
          <InlineNotice
            type="warning"
            title="需要重新检测连通性"
            description="目标节点、账号或节点上下文已变化，或上次提交失败；连通性预检已失效。请重新检测通过后再提交；当前已填写的表单会保留。"
          />
          <div className={styles.rowActions}>
            <Button icon={<IconRefresh />} onClick={retestTarget}>
              {boundTarget ? '重新检测连通性' : '返回上一步重新检测'}
            </Button>
          </div>
        </>
      ) : null}

      <section className={styles.cloneSection} aria-labelledby="clone-mode-title">
        <div className={styles.cloneSectionHead}>
          <h3 className={styles.cloneSectionTitle} id="clone-mode-title">
            运行方式
          </h3>
          <span className={styles.cloneSectionHint}>只列出目标节点当前真实支持的方式</span>
        </div>
        {modes.length === 0 ? (
          <InlineNotice
            type="warning"
            title="该节点没有可用的实例提供方"
            description={
              (targetData?.reasons ?? []).join('；') ||
              '节点没有返回可用的运行方式；请检查节点插件后重试。'
            }
          />
        ) : (
          <RadioGroup
            type="card"
            direction="vertical"
            className={styles.modeOptions}
            value={draft.mode}
            disabled={phase !== 'form' || checking}
            onChange={(event) => {
              if (phase === 'form' && targetData !== undefined) {
                editDraft((previous) =>
                  draftWithMode(previous, String(event.target.value) as InstanceMode),
                );
              }
            }}
            aria-label="运行方式"
          >
            {modes.map((mode) => (
              <Radio key={mode} value={mode} style={{ width: '100%' }}>
                <ModeOption mode={mode} options={targetData as InstanceNodeOptions} />
              </Radio>
            ))}
          </RadioGroup>
        )}
        {errors.mode === undefined ? null : (
          <p className={styles.fieldError} role="alert">
            {errors.mode}
          </p>
        )}
        {(targetData?.reasons ?? []).length > 0 && modes.length > 0 ? (
          <InlineNotice type="info" title="节点说明" description={(targetData?.reasons ?? []).join('；')} />
        ) : null}
      </section>

      <section className={styles.cloneSection} aria-labelledby="clone-workdir-title">
        <div className={styles.cloneSectionHead}>
          <h3 className={styles.cloneSectionTitle} id="clone-workdir-title">
            工作目录
          </h3>
          <span className={styles.cloneSectionHint}>克隆必须使用全新目录</span>
        </div>
        {linuxTarget && targetData !== undefined ? (
          <div className={styles.field}>
            <span className={styles.fieldLabel} id="clone-workdir-view-label">
              路径类型
              <HelpTip
                content={
                  directoryRoot === undefined
                    ? '当前未核实授权根；请使用宿主绝对路径或重新读取节点能力。'
                    : '两种路径按所选类型解析；切换时只转换可确定的对应路径。'
                }
                label="路径类型说明"
              />
            </span>
            <RadioGroup
              type="button"
              buttonSize="small"
              value={workDirView}
              disabled={phase !== 'form'}
              aria-labelledby="clone-workdir-view-label"
              onChange={(event) =>
                handleWorkDirViewChange(String(event.target.value) === 'file' ? 'file' : 'host')
              }
            >
              <Radio value="file" disabled={directoryRoot === undefined}>
                授权根内（/）
              </Radio>
              <Radio value="host">宿主绝对路径（高级）</Radio>
            </RadioGroup>
          </div>
        ) : null}

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="clone-workdir">
            {virtualView ? '新工作目录（授权根内路径）' : '新工作目录（宿主绝对路径）'}
          </label>
          <div className={styles.workDirRow}>
            <Input
              id="clone-workdir"
              value={draft.workDir}
              disabled={phase !== 'form'}
              autoComplete="off"
              spellCheck={false}
              placeholder={
                virtualView
                  ? '/instance-a1b2'
                  : targetData?.os !== undefined && /^win/i.test(targetData.os)
                    ? 'D:\\GSM\\instance-a1b2'
                    : '/srv/gsm/instance-a1b2'
              }
              validateStatus={errors.workDir === undefined ? 'default' : 'error'}
              aria-invalid={errors.workDir !== undefined}
              onChange={(value) => {
                setPathSwitchNotice(null);
                changeCloneWorkDir((previous) => ({
                  ...previous,
                  workDir: value,
                  workDirSource: 'manual',
                  workDirView: workDirViewOf(previous),
                  createDirectory: true,
                }));
              }}
            />
            <Button
              icon={<IconRefresh />}
              disabled={phase !== 'form' || suggestedWorkDir === ''}
              onClick={useSuggestedWorkDir}
            >
              使用建议目录
            </Button>
          </div>
          <p className={styles.fieldHelp}>
            克隆目标必须是目标节点上尚不存在的新目录：提交时由目标节点创建，不复用、不覆盖现有目录；
            目录内容由源实例复制而来。
            {virtualView ? ' 授权根内路径在提交时按目标节点当前授权代次解析为宿主目录。' : ' 当前填写的是目标节点上的宿主绝对路径。'}
          </p>
          {resolvedHostHint === undefined ? null : (
            <p className={styles.fieldHelp}>
              预计解析为：<span className={styles.mono}>{resolvedHostHint}</span>
            </p>
          )}
          {generationStale ? (
            <InlineNotice
              type="warning"
              title="文件授权代次已变化"
              description="当前路径来自旧代次；请点击「使用建议目录」或「重新读取目标节点能力」后再提交。"
            />
          ) : null}
          {hostPathMisplaced ? (
            <InlineNotice
              type="warning"
              title="路径类型可能不匹配"
              description="输入以宿主授权根开头。若这是宿主路径，请切换为宿主绝对路径；否则按 / 路径解析。"
            />
          ) : null}
          {pathSwitchNotice === null ? null : (
            <InlineNotice
              type="info"
              description={pathSwitchNotice}
              onClose={() => setPathSwitchNotice(null)}
            />
          )}
          {missingSuggestion && draft.workDir === '' ? (
            <InlineNotice
              type="info"
              description={
                virtualView
                  ? '节点未返回授权根内的建议目录；请手填新的 / 路径，或改用宿主绝对路径（高级）。'
                  : '节点未返回建议目录；请手填一个目标节点上尚不存在的新绝对路径。'
              }
            />
          ) : null}
          {errors.workDir === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {errors.workDir}
            </p>
          )}
        </div>
        {!canCreateDirectory ? (
          <InlineNotice
            type="warning"
            description="目标节点未声明创建目录能力；克隆无法创建全新目录，请升级节点插件或改选其他节点。"
          />
        ) : null}
      </section>

      <section className={styles.cloneSection} aria-labelledby="clone-content-title">
        <div className={styles.cloneSectionHead}>
          <h3 className={styles.cloneSectionTitle} id="clone-content-title">
            实例内容与参数
          </h3>
          <span className={styles.cloneSectionHint}>字段与创建实例一致</span>
        </div>
        <PresetPicker
          idPrefix="instance-clone"
          value={draft.gamePresetId}
          onChange={(gamePresetId) =>
            editDraft((previous) => draftWithGamePreset(previous, gamePresetId))
          }
          presets={presets}
          phase={presetsResource.phase}
          error={presetsResource.error}
          onReload={presetsResource.reload}
          current={sourcePreset}
          disabled={phase !== 'form'}
        />
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="clone-name">
            实例名称
          </label>
          <Input
            id="clone-name"
            value={draft.name}
            showClear
            disabled={phase !== 'form'}
            autoComplete="off"
            spellCheck={false}
            placeholder="例如 帕鲁主世界"
            validateStatus={errors.name === undefined ? 'default' : 'error'}
            aria-invalid={errors.name !== undefined}
            onChange={(value) => editDraft((previous) => ({ ...previous, name: value }))}
          />
          <p className={styles.fieldHelp}>仅面板显示；最多 64 个字符。</p>
          {errors.name === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {errors.name}
            </p>
          )}
        </div>

        {draft.mode === 'docker' ? (
          <InlineNotice
            type="warning"
            description="Docker 实例的宿主工作目录必须落实为明确的持久数据挂载；请在下方至少保留一个来源为工作目录的挂载。容器内工作目录是另一字段，不由挂载自动改变。"
          />
        ) : null}

        {draft.mode === '' || configValue === undefined ? (
          <InlineNotice type="warning" description="请先在上方选择运行方式。" />
        ) : (
          <>
            <InstanceConfigFields
              mode={draft.mode}
              value={configValue}
              features={modeFeatures}
              errors={errors}
              disabled={phase !== 'form'}
              workDir={draft.workDir}
              workDirSource={workDirView === 'file' ? 'preview' : 'manual'}
              imageOptions={targetData?.images ?? []}
              idPrefix="instance-clone-config"
              {...(draft.mode === 'docker'
                ? {}
                : {
                    environment: {
                      selection: draft.config.environmentId,
                      saved: '',
                      installations: envData?.java.installations,
                      providers: envData?.java.providers,
                      phase: envResource.phase,
                      ...(envResource.error === undefined ? {} : { loadError: envResource.error }),
                      ...(errors.environmentId === undefined
                        ? {}
                        : { error: errors.environmentId }),
                      bindingReady: javaBindable,
                      statusReady:
                        envData === undefined ? undefined : envData.java.status === 'ready',
                      onChange: (next: string) =>
                        editDraft((previous) => ({
                          ...previous,
                          config: { ...previous.config, environmentId: next },
                        })),
                    },
                  })}
              cpuCores={
                draft.mode === 'pty' || modeFeatures.cpuCores !== true
                  ? undefined
                  : {
                      text: draft.config.cpuCores,
                      onChange: (next) =>
                        editDraft((previous) => ({
                          ...previous,
                          config: { ...previous.config, cpuCores: next },
                        })),
                    }
              }
              onChange={(next) =>
                editDraft((previous) => ({
                  ...previous,
                  config: configDraftFromValue(
                    previous.mode === '' ? next.mode : previous.mode,
                    next,
                    previous.config,
                  ),
                }))
              }
            />

            {draft.mode !== 'pty' && modeFeatures.cpuCores !== true ? (
              <p className={styles.fieldHelp}>
                节点未声明 CPU 核心绑定能力；更新节点插件后可设置。
              </p>
            ) : null}

            {draft.mode === 'pty' ? (
              <p className={styles.fieldHelp}>PTY 实例不支持资源限额。</p>
            ) : modeFeatures.limits ? null : (
              <p className={styles.fieldHelp}>节点未声明资源限额能力。</p>
            )}

            {(draft.mode === 'pty' && modeFeatures.stopInput) ||
            (draft.mode === 'docker' &&
              (modeFeatures.stopInput || draft.config.stopInput !== '')) ? (
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="clone-stop-input">
                  停止命令（可选）
                  <HelpTip
                    content={
                      draft.mode === 'docker'
                        ? '正常停机时发送到容器主进程终端；留空使用 Docker 原停止方式。单行 ^C 转为 Ctrl+C。'
                        : '正常停机时发送到原 PTY；单行 ^C 转为 Ctrl+C。'
                    }
                    label="停止命令说明"
                  />
                </label>
                <TextArea
                  id="clone-stop-input"
                  value={draft.config.stopInput}
                  disabled={phase !== 'form'}
                  rows={3}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="例如 stop"
                  validateStatus={errors.stopInput === undefined ? 'default' : 'error'}
                  aria-describedby="clone-stop-help"
                  aria-invalid={errors.stopInput !== undefined}
                  onChange={(value) =>
                    editDraft((previous) => ({
                      ...previous,
                      config: { ...previous.config, stopInput: value },
                    }))
                  }
                />
                <p className={styles.fieldHelp} id="clone-stop-help">
                  原文 {new TextEncoder().encode(draft.config.stopInput).length} / 4096 字节
                  {draft.mode === 'docker' && !modeFeatures.stopInput
                    ? '；当前节点不支持，请清空此草稿。'
                    : ''}
                </p>
                {errors.stopInput === undefined ? null : (
                  <p className={styles.fieldError} role="alert">
                    {errors.stopInput}
                  </p>
                )}
              </div>
            ) : draft.mode === 'docker' ? (
              <p className={styles.fieldHelp}>
                当前节点未声明停止命令；留空使用 Docker 原停止方式。
              </p>
            ) : null}

            <PortPreview
              nodeId={effectiveTargetId}
              config={configValue}
              disabled={phase !== 'form'}
              idPrefix="instance-clone"
            />
          </>
        )}
      </section>

      <section className={styles.cloneSection} aria-labelledby="clone-assignment-title">
        <div className={styles.cloneSectionHead}>
          <h3 className={styles.cloneSectionTitle} id="clone-assignment-title">
            权限与到期
          </h3>
          <span className={styles.cloneSectionHint}>成员与到期策略默认不继承源实例</span>
        </div>
        <p className={styles.cloneSectionHint}>
          默认仅超级管理可用；成员、到期时间与到期后处理不会从源实例复制，
          只有在本页明确填写并提交才会应用到新实例。
        </p>
        <AssignmentStep
          draft={draft}
          onChange={(next) => editDraft(() => next)}
          errors={errors}
          users={usersResource.items}
          usersPhase={usersResource.phase}
          usersError={usersResource.error}
          hasMoreUsers={usersResource.nextBefore !== undefined}
          onLoadMoreUsers={usersResource.loadMore}
          onReloadUsers={usersResource.reload}
          mode={draft.mode}
          features={modeFeatures}
        />
        {errors.memberIds === undefined ? null : (
          <p className={styles.fieldError}>{errors.memberIds}</p>
        )}
        {Object.entries(errors)
          .filter(([key]) => key.startsWith('memberIds.'))
          .map(([key, value]) => (
            <p className={styles.fieldError} key={key}>
              {value}
            </p>
          ))}
        {errors.expiresAt === undefined ? null : (
          <p className={styles.fieldError}>{errors.expiresAt}</p>
        )}
        {errors.autoDelete === undefined ? null : (
          <p className={styles.fieldError}>{errors.autoDelete}</p>
        )}
        {errors.deleteAfterDays === undefined ? null : (
          <p className={styles.fieldError}>{errors.deleteAfterDays}</p>
        )}
      </section>

      <section className={styles.cloneSection} aria-labelledby="clone-options-title">
        <div className={styles.cloneSectionHead}>
          <h3 className={styles.cloneSectionTitle} id="clone-options-title">
            克隆选项
          </h3>
          <span className={styles.cloneSectionHint}>源实例保持不变，新实例保持停止</span>
        </div>
        <div className={styles.field}>
          <Checkbox
            checked={excludeSaves}
            disabled={phase !== 'form'}
            onChange={(event) => {
              userEditedRef.current = true;
              setErrors({});
              setErrorSummary(null);
              setExcludeSaves(event.target.checked === true);
            }}
          >
            排除 Minecraft 受管备份库（推荐）
          </Checkbox>
          <p className={styles.fieldHelp}>
            勾选后仅排除 .gsm-mc-saves 受管备份库，活动世界目录（如 world）仍会完整复制。
            取消勾选会一并复制备份库，耗时可能更长。
          </p>
          {errors.excludeSaves === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {errors.excludeSaves}
            </p>
          )}
        </div>
        <p className={styles.cloneSectionHint}>
          跨节点克隆由源节点完整 TAR 打包，经节点间传输并校验后由目标节点解包；
          传输网络中断时目标节点会清理临时文件并释放，不支持断点续传。
        </p>
      </section>

      <ConfirmationSummary
        draft={draft}
        nodeName={targetName}
        nodeId={effectiveTargetId}
        users={usersResource.items}
        requestId=""
        networkModeSupported={modeFeatures.networkMode === true}
        presetName={presetName}
      />
    </>
  );

  const renderConfigStep = () => {
    if (effectiveTargetId === '') {
      return (
        <div className={styles.stepBody}>
          {capabilityBlockers.length > 0 ? (
            <InlineNotice
              type="warning"
              title="尚未确定目标节点"
              description={capabilityBlockers.join(' ')}
            />
          ) : null}
          <div className={styles.rowActions}>
            <Button icon={<IconRefresh />} onClick={() => nodeMode.refreshNodes()}>
              刷新节点名册
            </Button>
          </div>
        </div>
      );
    }
    if (boundNeedsProbe && !precheckSatisfied) {
      return (
        <div className={styles.stepBody}>
          {checking ? (
            <div className={styles.optionsLoading} role="status" aria-live="polite" aria-busy="true">
              <Spin size="small" />
              <span>正在检测目标节点到源节点的实际文件传输连通性；通过后才能填写克隆配置…</span>
            </div>
          ) : checkFailure === null ? (
            <InlineNotice
              type="warning"
              title="需要先完成连通性检测"
              description="尚未取得该目标节点的连通性检测结果；请重试检测，通过前不能填写配置或提交。"
            />
          ) : (
            <InlineNotice
              type="danger"
              title="连通性检测未通过"
              description={`${withFullStop(checkFailure)}通过前不能填写克隆配置或提交；请重新检测连通性。`}
            />
          )}
          {!checking ? (
            <div className={styles.rowActions}>
              <Button icon={<IconRefresh />} onClick={retestTarget}>
                重新检测连通性
              </Button>
            </div>
          ) : null}
          {capabilityBlockers.length > 0 ? (
            <InlineNotice
              type="warning"
              title="当前目标暂不可提交克隆"
              description={capabilityBlockers.join(' ')}
            />
          ) : null}
        </div>
      );
    }
    if (targetOptions?.phase === 'error') {
      return (
        <div className={styles.stepBody}>
          <InlineNotice
            type="danger"
            title="读取目标节点实例能力失败"
            description={`${targetOptions.error ?? '节点没有返回原因'}；未读取成功前不能克隆。`}
          />
          <div className={styles.rowActions}>
            <Button icon={<IconRefresh />} onClick={() => targetOptions.reload()}>
              重试读取节点能力
            </Button>
          </div>
          {capabilityBlockers.length > 0 ? (
            <InlineNotice
              type="warning"
              title="当前目标暂不可提交克隆"
              description={capabilityBlockers.join(' ')}
            />
          ) : null}
        </div>
      );
    }
    const loading =
      targetData === undefined ||
      detailState.phase === 'loading' ||
      detailState.phase === 'idle' ||
      targetOptions === null ||
      targetOptions?.phase === 'loading' ||
      targetOptions?.phase === 'idle';
    if (loading) {
      return (
        <div className={styles.stepBody}>
          {boundTarget && nodeMode.targetBlockers.length > 0 ? (
            <InlineNotice
              type="warning"
              title="目标节点暂不可提交"
              description={nodeMode.targetBlockers.join(' ')}
            />
          ) : null}
          <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
            <p className={styles.fieldHelp}>正在读取目标节点能力与源实例详情…</p>
          </div>
        </div>
      );
    }
    if (targetData === undefined) {
      return (
        <div className={styles.stepBody}>
          <InlineNotice
            type="warning"
            title="目标节点实例能力不可用"
            description="节点没有返回可用的实例能力；请重试读取，或改选其他目标节点。"
          />
          <div className={styles.rowActions}>
            <Button icon={<IconRefresh />} onClick={() => targetOptions?.reload()}>
              重试读取节点能力
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className={styles.stepBody}>
        {sourceOptions.phase === 'error' && !sameNode ? (
          <InlineNotice
            type="warning"
            title="读取源节点平台信息失败"
            description={`${sourceOptions.error ?? '原因未返回'}。将按跨平台保守处理：不预填启动命令、停止命令、宿主挂载、宿主路径与运行环境 ID；请手动核对运行参数。`}
          />
        ) : null}
        {renderConfigSections()}
      </div>
    );
  };

  const renderStepCard = () => {
    const targetStep = !boundTarget && step === 'target';
    const title = targetStep ? '选择目标节点' : '克隆配置';
    const help = targetStep
      ? '列出全部已登记节点；选择后由目标节点验证到源节点的实际连通性，通过才能进入配置。'
      : '配置项与创建实例一致：运行方式、全新工作目录、实例名称、游戏预设、运行参数、停止命令、分配与到期。成员与到期默认不继承。';
    const visibleIndex = boundTarget ? 0 : targetStep ? 0 : 1;
    const visibleTotal = boundTarget ? 1 : 2;
    return (
      <section className={styles.stepCard} aria-labelledby="clone-step-title">
        <div className={styles.stepCardHead}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <h2 className={styles.stepTitle} id="clone-step-title">
              {title}
            </h2>
            <HelpTip content={help} label={`${title}说明`} />
          </div>
          <Tag size="small" type="light" color="grey">
            步骤 {visibleIndex + 1} / {visibleTotal}
          </Tag>
        </div>
        {targetStep ? renderTargetStep() : renderConfigStep()}
      </section>
    );
  };

  const footer = (
    <div className={styles.dialogFooter}>
      {phase === 'ended' ? null : (
        <Button onClick={onClose} disabled={phase === 'submitting'}>
          {phase === 'progress' ? '关闭（克隆继续进行）' : '取消'}
        </Button>
      )}
      {progress?.canCancel === true ? (
        <Button type="warning" loading={cancelling} onClick={() => void cancelClone()}>
          取消克隆
        </Button>
      ) : null}
      {phase === 'unverified' ? (
        <Button theme="solid" type="primary" loading={verifying} onClick={() => void verifyPending()}>
          按原编号查证
        </Button>
      ) : null}
      {phase === 'form' && step === 'target' ? (
        <Button
          theme="solid"
          type="primary"
          loading={checking}
          disabled={effectiveTargetId === '' || checking}
          onClick={() => void handleTargetNext()}
        >
          {sameNode ? '下一步' : '检测连通性并继续'}
        </Button>
      ) : null}
      {phase === 'form' && step === 'config' ? (
        <>
          {!boundTarget ? (
            <Button disabled={checking} onClick={backToTarget}>
              返回上一步
            </Button>
          ) : null}
          <Button
            theme="solid"
            type="primary"
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            开始克隆
          </Button>
        </>
      ) : null}
      {canRestartAfterFailure ? (
        <Button theme="solid" type="primary" onClick={restartAfterFailure}>
          重新克隆
        </Button>
      ) : null}
      {phase === 'ended' ? (
        <Button theme={canRestartAfterFailure ? 'borderless' : 'solid'} type="primary" onClick={onClose}>
          关闭
        </Button>
      ) : null}
    </div>
  );

  return (
    <Modal
      title={`克隆实例：${source.name}`}
      visible={visible}
      width={960}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '78vh', overflowY: 'auto' }}
      maskClosable={false}
      closeOnEsc={(phase === 'form' && !checking) || phase === 'ended'}
      onCancel={onClose}
      footer={footer}
    >
      <p className={styles.dialogNote}>
        克隆会将源实例目录内容复制到目标节点的一个全新目录，并按下方配置创建新实例；源实例保持不变，
        新实例保持停止状态。成员、计划任务与到期设置不会默认继承。
      </p>

      {gates.blockedReason === undefined ? null : (
        <InlineNotice type="warning" description={gates.blockedReason} />
      )}
      {gates.stopReason === undefined ? null : (
        <InlineNotice type="warning" description={gates.stopReason} />
      )}
      {failure === null ? null : <InlineNotice type="danger" description={failure} />}

      {phase === 'form' ? (
        <div className={styles.cloneWizard}>
          {renderTargetStrip()}
          {!boundTarget ? (
            <div className={styles.stepsBar}>
              <Steps
                type="basic"
                size="small"
                current={step === 'target' ? 0 : 1}
                aria-label="克隆步骤"
              >
                <Steps.Step title="目标节点" />
                <Steps.Step title="克隆配置" />
              </Steps>
            </div>
          ) : null}
          {errorSummary === null ? null : (
            <div
              className={styles.errorSummary}
              ref={errorRef}
              tabIndex={-1}
              role="alert"
              aria-live="assertive"
            >
              <div className={styles.errorSummaryHead}>
                <IconAlertCircle aria-hidden="true" />
                <strong>请先修正以下内容</strong>
              </div>
              <ul>
                {errorSummary.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            </div>
          )}
          {renderStepCard()}
        </div>
      ) : null}

      {phase === 'submitting' ? (
        <div className={styles.optionsLoading} role="status" aria-live="polite">
          <Spin size="small" /> 正在核对目标上下文并提交克隆请求…
        </div>
      ) : null}

      {phase === 'unverified' && pendingRequestId !== null ? (
        <div className={styles.batchResult} aria-live="polite">
          <p>
            请求编号：<span className={styles.mono}>{pendingRequestId}</span>
          </p>
          <p>
            本次提交没有收到可信回执；同一编号重复提交会被后端按原回执幂等处理，
            但换成新编号就是一次全新的克隆。该编号已在本机保留，关闭弹窗或刷新页面后重新打开仍会恢复查证；
            在查证到可信回执或确认未受理（404）之前，无法换新编号提交。
          </p>
        </div>
      ) : null}

      {progress !== null ? (
        <div className={styles.batchResult} aria-live="polite">
          <p>
            操作编号：<span className={styles.mono}>{operation?.id}</span>
          </p>
          <p>
            {progress.text}
            {progress.percent === undefined ? '' : `（${progress.percent}%）`}
          </p>
          <p className={styles.batchHint}>
            同节点克隆在节点内复制目录；跨节点克隆由源节点完整 TAR 打包，经节点间传输并校验后由目标节点解包。
            传输网络中断时目标节点会清理临时文件并释放，不支持断点续传。
          </p>
          {phase === 'ended' && endedStatus === 'failed' ? (
            <p className={styles.batchHint}>
              本次克隆已确定失败或被取消。已填写的配置在本页保留；点击「重新克隆」会回到表单并重新检测连通性，
              再次提交时按现有语义生成新的请求编号。
            </p>
          ) : null}
          {phase === 'ended' && endedStatus === 'needsreview' ? (
            <p className={styles.batchHint}>
              已停止自动轮询；请按操作编号在任务中心或审计里核对实际结果，不要重发克隆，也不提供重新克隆入口。
            </p>
          ) : null}
          {phase === 'ended' &&
          operation?.clonedInstanceId !== undefined &&
          operation.clonedInstanceId !== '' ? (
            <p>
              新实例编号：<span className={styles.mono}>{operation.clonedInstanceId}</span>
            </p>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
