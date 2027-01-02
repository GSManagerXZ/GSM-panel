import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Button,
  Checkbox,
  Input,
  Radio,
  RadioGroup,
  Skeleton,
  Spin,
  Steps,
  Tag,
  TextArea,
  Toast,
  Typography,
} from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import { HelpTip } from '../../components/HelpTip';
import { DocsGuideButton } from '../../components/docsGuide/DocsGuideButton';
import {
  IconAlertCircle,
  IconArrowLeft,
  IconFolderOpen,
  IconRefresh,
} from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import { nodesApi, type NodeRecord } from '../../api/nodes';
import { gamePresetsApi } from '../../api/gamePresets';
import {
  instancesApi,
  type InstanceMode,
  type InstanceNodeOptions,
  type InstanceOperationView,
} from '../../api/instances';
import { useApiResource } from '../../hooks/useApiResource';
import { useNodeEnvironments } from '../../hooks/useNodeEnvironments';
import { beijingWallClockToIso, messageOf } from '../../lib/format';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import {
  createWizardSteps,
  shiftVisibleStep,
  targetDisplayName,
  visibleStepIndex,
} from '../../state/nodeMode/model';
import { useAssignableUsers } from './useAssignableUsers';
import { useInstanceOptions } from './useInstanceOptions';
import { parseStorageQuotaMb, storageQuotaModeSupported } from './storageQuota';
import { AssignmentStep } from './AssignmentStep';
import { DirectoryPicker } from './DirectoryPicker';
import { InstanceConfigFields } from './InstanceConfigFields';
import { PresetPicker } from './gameConfigs/PresetPicker';
import { presetLabel } from './gameConfigs/model';
import { PortPreview } from './PortPreview';
import { StatusDot } from '../../components/StatusDot';
import {
  assignmentText,
  availableModes,
  buildCreatePayload,
  configDraftFromValue,
  configValueFromDraft,
  createRequestId,
  draftWithDirectoryOptions,
  draftWithGamePreset,
  draftWithManualWorkDirInput,
  draftWithMode,
  draftWithNode,
  draftWithPreviewWorkDir,
  draftWithSuggestedWorkDir,
  draftWithWorkDirView,
  suggestedWorkDirFor,
  expiryPolicyText,
  featuresForMode,
  formatChinaTimestamp,
  hasErrors,
  instanceExpiryMeta,
  instanceModeLabel,
  instanceModeMeta,
  isUncertainCreateStatus,
  newWizardDraft,
  networkModeLabel,
  nodeChoiceMeta,
  operationOutcome,
  operationStepStatusMeta,
  validateWizardStep,
  workDirViewOf,
  type FieldErrors,
  type WizardDraft,
} from './model';
import {
  directoryRootOf,
  hostPathFromVirtual,
  looksLikeHostPath,
  suggestedFilePathOf,
} from './directoryModel.ts';
import styles from './instances.module.css';

interface CreateInstanceWizardProps {
  onCancel: () => void;
  /** 已从操作终态取得可信实例 ID；列表随后刷新并提示 */
  onCreated: (instanceId: string, name: string) => void;
  /** 结果需核对：回到列表并显示警告，重试需手动操作 */
  onNeedsReview: (message: string) => void;
}

const STEP_TITLES = ['目标节点', '运行方式', '工作目录', '实例内容与参数', '权限与确认'];
const STEP_HELP = [
  '选择已登记且在线的节点；能力来自当前读取结果。',
  '只列出节点支持的方式；切换方式会保留启动命令、名称与工作目录。',
  '授权根内路径以 / 为起点，提交时由面板解析为真实宿主目录。',
  '游戏预设只记录到面板，用于展示配置文件；下载游戏请使用游戏部署。',
  '默认仅超级管理可用。可分配普通用户并设置统一到期时间。',
];
const STEP_KEYS = ['node', 'mode', 'workdir', 'config', 'assignment'] as const;

type SubmitState = 'idle' | 'submitting' | 'polling' | 'failed' | 'uncertain';

/** 节点模式/预览上下文快照：用于判断目标或语境是否变化 */
interface WizardContextSnapshot {
  key: string;
  bound: boolean;
  nodeId: string;
  preview: boolean;
}

interface SummaryRowProps {
  label: string;
  children: ReactNode;
  step?: number;
  disabled?: boolean;
  onJump?: (step: number) => void;
}

function SummaryRow({ label, children, step, disabled, onJump }: SummaryRowProps) {
  return (
    <div className={styles.summaryRow}>
      <dt>{label}</dt>
      <dd>
        <span className={styles.summaryValue}>{children}</span>
        {step === undefined || onJump === undefined ? null : (
          <button
            type="button"
            className={styles.summaryEdit}
            disabled={disabled}
            onClick={() => onJump(step)}
          >
            修改
          </button>
        )}
      </dd>
    </div>
  );
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 五步创建向导：前四步只维护草稿，最后一步提交。
 * 创建是异步操作：POST 的 202 只代表受理，必须以操作终态和实例 ID 为准；
 * 回执不明时保留草稿并给核对入口，不自动换请求编号重放。
 */
export function CreateInstanceWizard({ onCancel, onCreated, onNeedsReview }: CreateInstanceWizardProps) {
  const nodeMode = useNodeMode();
  const boundTarget = nodeMode.target.source !== undefined;
  const boundNodeId = (nodeMode.target.nodeId ?? '').trim();
  const boundNode = nodeMode.target.node;
  const targetName = targetDisplayName(nodeMode.target);
  const stepNumbers = useMemo(() => createWizardSteps(boundTarget), [boundTarget]);
  const [draft, setDraft] = useState<WizardDraft>(() => {
    const initial = newWizardDraft();
    const bound = (nodeMode.target.nodeId ?? '').trim();
    if (bound !== '') {
      initial.nodeId = bound;
    }
    return initial;
  });
  const [step, setStep] = useState(1);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [errorSummary, setErrorSummary] = useState<string[] | null>(null);
  const [dirOpen, setDirOpen] = useState(false);
  /** 文件/宿主视图切换时无法确定性转换的说明；不当作错误，用户继续填写或重新选择 */
  const [pathSwitchNotice, setPathSwitchNotice] = useState<string | null>(null);
  const [submitState, setSubmitState] = useState<SubmitState>('idle');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [targetNotice, setTargetNotice] = useState<string | null>(null);
  const [contextBlock, setContextBlock] = useState<string | null>(null);
  const [contextReview, setContextReview] = useState<{ key: string; message: string } | null>(null);
  const [submittedTarget, setSubmittedTarget] = useState<{ nodeId: string; name: string } | null>(null);
  const [operation, setOperation] = useState<InstanceOperationView | null>(null);
  const [requestId, setRequestIdState] = useState('');
  const requestIdRef = useRef('');
  const pollGeneration = useRef(0);
  const errorRef = useRef<HTMLDivElement>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const appliedNodeRef = useRef('');
  const appliedContextRef = useRef<WizardContextSnapshot | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const submitStateRef = useRef(submitState);
  submitStateRef.current = submitState;
  const wasMounted = useRef(false);

  const contextKey = nodeMode.contextSignature();
  const submissionInFlight =
    submitState === 'submitting' || submitState === 'polling' || submitState === 'uncertain';

  const loadNodes = useCallback(() => nodesApi.list(), []);
  const nodesResource = useApiResource(loadNodes, 'instance-wizard-nodes');
  const nodes = nodesResource.data?.nodes ?? [];
  const optionsResource = useInstanceOptions(draft.nodeId);
  const optionsData = optionsResource.data;
  const nodeOptions =
    optionsData !== undefined &&
    (optionsData.nodeId === undefined || optionsData.nodeId === '' || optionsData.nodeId === draft.nodeId)
      ? optionsData
      : undefined;
  const selectedNode = nodes.find((node) => node.id === draft.nodeId);
  const nodeName = selectedNode?.name ?? nodeOptions?.nodeName ?? draft.nodeId;
  // 运行环境只在原生/PTY 且已选节点时读取；Docker 不展示也不提交宿主 JDK
  const envResource = useNodeEnvironments(
    draft.nodeId,
    draft.mode !== '' && draft.mode !== 'docker',
  );
  const envData = envResource.data;
  const javaBindable = envData?.java.bindingReady === true;
  const usersResource = useAssignableUsers(step === 5);
  // 预设是可选内容元数据：与节点、运行方式独立，读取失败仍可用「通用」继续创建
  const loadPresets = useCallback(() => gamePresetsApi.list(), []);
  const presetsResource = useApiResource(loadPresets, 'game-presets');
  const presets = presetsResource.data?.presets ?? [];
  const selectedPreset = presets.find((preset) => preset.id === draft.gamePresetId);

  const setRequestId = useCallback((value: string) => {
    requestIdRef.current = value;
    setRequestIdState(value);
  }, []);

  /**
   * 统一处理模式/目标变化：在途（submitting/polling/uncertain）时保留原提交快照、编号与回执，
   * 回到 idle 后再决定重置草稿或要求显式复核；同 ID 的单节点↔预览切换也会提示复核。
   */
  const applyContextChange = (
    next: WizardContextSnapshot,
    previous: WizardContextSnapshot | null,
  ) => {
    appliedContextRef.current = next;
    if (submitStateRef.current === 'failed') {
      setSubmitState('idle');
      setSubmitError(null);
    }
    const currentDraft = draftRef.current;
    if (next.bound && next.nodeId !== '') {
      if (currentDraft.nodeId !== next.nodeId) {
        appliedNodeRef.current = '';
        setRequestId('');
        setPathSwitchNotice(null);
        setDraft((previousDraft) => ({ ...draftWithNode(previousDraft), nodeId: next.nodeId }));
        setErrors({});
        setErrorSummary(null);
        setContextBlock(null);
        setContextReview(null);
        setStep(2);
        setTargetNotice(
          previous?.bound === true && previous.nodeId !== ''
            ? `目标节点已变为「${targetName}」。已重置运行方式、工作目录、节点级参数与请求编号，请复核后再提交。`
            : '已切换到单节点/临时预览：已按新目标重置节点相关草稿，请重新填写并复核后再提交。',
        );
        return;
      }
      // 同一目标 ID，但正式单节点↔预览、登记状态等上下文变化：保留草稿并要求显式复核
      setContextReview({
        key: next.key,
        message: `节点模式或临时预览上下文已变化（目标仍为「${targetName}」${
          previous?.preview !== next.preview ? '，临时预览状态发生变化' : ''
        }）。草稿与请求编号已保留；请复核目标与草稿后再决定是否提交。`,
      });
      setTargetNotice(null);
      return;
    }
    if (currentDraft.nodeId !== '') {
      appliedNodeRef.current = '';
      setRequestId('');
      setPathSwitchNotice(null);
      setDraft((previousDraft) => draftWithNode(previousDraft));
      setErrors({});
      setErrorSummary(null);
      setContextBlock(null);
      setContextReview(null);
      setStep(1);
      setTargetNotice(
        '已退出单节点/临时预览：草稿中与节点相关的选择已重置，请重新选择目标并复核后再提交。',
      );
      return;
    }
    setContextReview({
      key: next.key,
      message: '节点模式已切换为多节点：目标不再自动绑定，请选择目标并重新核对草稿后再提交。',
    });
  };

  // 上下文首次读取：单节点直接补上目标，不当作草稿变化；读取期间的变化留给在途/复核逻辑
  useEffect(() => {
    if (
      nodeMode.view === undefined ||
      nodeMode.nodesPhase === 'loading' ||
      nodeMode.nodesPhase === 'idle'
    ) {
      return;
    }
    const next: WizardContextSnapshot = {
      key: contextKey,
      bound: boundTarget,
      nodeId: boundNodeId,
      preview: nodeMode.preview.active,
    };
    // 提交/轮询/回执未确认期间不动草稿与请求编号；回到 idle 时本 effect 会因依赖变化
    // 用最新的 next 与已应用快照比较，既不丢回执，也不会把忙时经过的旧上下文（如 A→B→A）当成待应用目标
    if (submissionInFlight) {
      return;
    }
    const previous = appliedContextRef.current;
    if (previous === null) {
      appliedContextRef.current = next;
      // 初次绑定只补空目标，不触碰原请求编号；已有草稿留给提交换目标校验
      if (boundTarget && boundNodeId !== '' && draftRef.current.nodeId === '') {
        appliedNodeRef.current = '';
        setPathSwitchNotice(null);
        setDraft((previousDraft) => ({ ...draftWithNode(previousDraft), nodeId: boundNodeId }));
        setStep(2);
      }
      return;
    }
    if (previous.key === next.key) {
      return;
    }
    applyContextChange(next, previous);
  }, [
    boundNodeId,
    boundTarget,
    contextKey,
    nodeMode.nodesPhase,
    nodeMode.preview.active,
    nodeMode.view,
    submissionInFlight,
    targetName,
  ]);

  // 单节点语境从「运行方式」开始，节点步骤不再出现在可见步骤里
  useEffect(() => {
    if (boundTarget && step === 1) {
      setStep(2);
    }
  }, [boundTarget, step]);

  useEffect(() => {
    return () => {
      pollGeneration.current += 1;
    };
  }, []);

  useEffect(() => {
    document.title = '创建实例 · GSManager 面板';
    return () => {
      document.title = '实例列表 · GSManager 面板';
    };
  }, []);

  useEffect(() => {
    if (wasMounted.current) {
      stepHeadingRef.current?.focus();
    }
    wasMounted.current = true;
  }, [step]);

  useEffect(() => {
    if (errorSummary !== null && errorSummary.length > 0) {
      errorRef.current?.focus();
    }
  }, [errorSummary]);

  // 第一次拿到该节点的能力后，补上可复用的默认值；建议目录按当前 requestId 预填真实值，重读能力不覆盖用户已改的内容
  useEffect(() => {
    if (nodeOptions === undefined || draft.nodeId === '' || appliedNodeRef.current === draft.nodeId) {
      return;
    }
    appliedNodeRef.current = draft.nodeId;
    setDraft((previous) => {
      if (previous.nodeId !== draft.nodeId) {
        return previous;
      }
      let next = previous;
      const modes = availableModes(nodeOptions);
      if (next.mode === '' && modes.length === 1) {
        next = draftWithMode(next, modes[0]);
      }
      next = draftWithDirectoryOptions(next, nodeOptions);
      return next;
    });
  }, [nodeOptions, draft.nodeId]);

  // requestId 与建议路径成对生成：重新读取能力后仍用建议目录时，一并换成同一请求的新路径
  useEffect(() => {
    if (submitState !== 'idle' || nodeOptions === undefined) {
      return;
    }
    const id = (nodeOptions.requestId ?? '').trim();
    if (id === '' || id === requestIdRef.current) {
      return;
    }
    setRequestId(id);
    setPathSwitchNotice(null);
    setDraft((previous) => draftWithDirectoryOptions(previous, nodeOptions));
  }, [nodeOptions, setRequestId, submitState]);

  // 能力变化后清掉已不可用的方式，避免带着不可用方式进入下一步
  useEffect(() => {
    if (nodeOptions === undefined || draft.mode === '') {
      return;
    }
    if (!availableModes(nodeOptions).includes(draft.mode)) {
      setDraft((previous) => ({
        ...previous,
        mode: '',
        config: { ...previous.config, stopInput: '' },
      }));
    }
  }, [nodeOptions, draft.mode]);

  const busy = submitState === 'submitting' || submitState === 'polling';
  const ctx = { options: nodeOptions, nodeOs: nodeOptions?.os, now: new Date(), javaBindable };
  const modeFeatures = featuresForMode(nodeOptions, draft.mode);
  const storageQuotaEligible = storageQuotaModeSupported(nodeOptions, draft.mode);
  const modes = availableModes(nodeOptions);
  const targetMeta = boundNode === undefined ? undefined : nodeChoiceMeta(boundNode);
  const submitBlockers = [
    ...nodeMode.targetBlockers,
    ...(targetMeta !== undefined && !targetMeta.selectable
      ? [`目标节点当前不可用于创建：${targetMeta.reason ?? targetMeta.label}`]
      : []),
  ];

  const showErrors = (next: FieldErrors) => {
    setErrors(next);
    const messages = Array.from(new Set(Object.values(next).filter((item) => item !== '')));
    setErrorSummary(messages.length === 0 ? null : messages);
  };

  const goToStep = (target: number) => {
    if (busy || !stepNumbers.includes(target)) {
      return;
    }
    if (target < step) {
      setStep(target);
      setErrors({});
      setErrorSummary(null);
      return;
    }
    // 单节点语境没有节点步骤，校验从运行方式开始
    const first = boundTarget ? Math.max(2, step) : step;
    for (let cursor = first; cursor < target; cursor += 1) {
      const stepErrors = validateWizardStep(cursor, draft, ctx);
      if (hasErrors(stepErrors)) {
        setStep(cursor);
        showErrors(stepErrors);
        return;
      }
    }
    setStep(target);
    setErrors({});
    setErrorSummary(null);
  };

  const handleNodeChange = (nodeId: string) => {
    if (busy) {
      return;
    }
    appliedNodeRef.current = '';
    setRequestId('');
    setPathSwitchNotice(null);
    setDraft((previous) => ({ ...draftWithNode(previous), nodeId }));
    setErrors({});
    setErrorSummary(null);
  };

  const handleNext = () => {
    if (busy) {
      return;
    }
    const stepErrors = validateWizardStep(step, draft, ctx);
    if (hasErrors(stepErrors)) {
      showErrors(stepErrors);
      return;
    }
    setErrors({});
    setErrorSummary(null);
    setStep(shiftVisibleStep(stepNumbers, step, 1));
  };

  const handleBack = () => {
    if (busy) {
      return;
    }
    setStep(shiftVisibleStep(stepNumbers, step, -1));
    setErrors({});
    setErrorSummary(null);
  };

  const pollOperation = async (operationId: string, name: string) => {
    const generation = ++pollGeneration.current;
    const deadline = Date.now() + 120_000;
    let consecutiveFailures = 0;
    while (pollGeneration.current === generation) {
      if (Date.now() > deadline) {
        setSubmitState('uncertain');
        setSubmitError(
          `操作 ${operationId} 仍在进行；已停止自动等待。请到实例列表核对实际结果，本页仅创建一次。`,
        );
        return;
      }
      let next: InstanceOperationView;
      try {
        next = await instancesApi.operation(operationId);
        consecutiveFailures = 0;
      } catch (error: unknown) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 3) {
          setSubmitState('uncertain');
          setSubmitError(
            `操作 ${operationId} 的状态读取连续失败：${messageOf(error)}。请到实例列表核对，本页仅创建一次。`,
          );
          return;
        }
        await wait(1500);
        continue;
      }
      if (pollGeneration.current !== generation) {
        return;
      }
      setOperation(next);
      const outcome = operationOutcome(next);
      if (outcome.kind === 'success' && outcome.instanceId !== undefined) {
        setSubmitState('idle');
        onCreated(outcome.instanceId, name);
        return;
      }
      if (outcome.kind === 'failed') {
        setSubmitState('failed');
        setSubmitError(outcome.message ?? '创建失败，操作没有给出原因。');
        return;
      }
      if (outcome.kind === 'unknown') {
        setSubmitState('uncertain');
        setSubmitError(outcome.message ?? '操作终态无法确认，请按操作编号核对。');
        return;
      }
      await wait(1500);
    }
  };

  const handleSubmit = async () => {
    if (busy) {
      return;
    }
    if (contextReview !== null) {
      setContextBlock('节点模式或预览上下文已变化，请先确认已复核后再提交。');
      return;
    }
    if (submitBlockers.length > 0) {
      setContextBlock(submitBlockers.join(' '));
      return;
    }
    if (boundTarget && draft.nodeId !== boundNodeId) {
      setContextBlock('草稿目标与当前绑定的目标节点不一致，已停止提交；请刷新并复核草稿后重试。');
      return;
    }
    const stepsToValidate = boundTarget ? [2, 3, 4, 5] : [1, 2, 3, 4, 5];
    for (const cursor of stepsToValidate) {
      const stepErrors = validateWizardStep(cursor, draft, ctx);
      if (hasErrors(stepErrors)) {
        setStep(cursor);
        showErrors(stepErrors);
        return;
      }
    }
    const id = requestIdRef.current.trim() === '' ? createRequestId() : requestIdRef.current;
    setRequestId(id);
    const build = buildCreatePayload(draft, id, ctx);
    if (!build.ok) {
      setStep(boundTarget ? 2 : 1);
      showErrors(build.errors);
      return;
    }
    setSubmitState('submitting');
    setSubmitError(null);
    setOperation(null);
    setContextBlock(null);
    setTargetNotice(null);
    // 提交前经共享上下文刷新并比较草稿所依据的模式/目标，而非点击时的新上下文
    const expectedContext = appliedContextRef.current?.key ?? contextKey;
    const check = await nodeMode.verifyTargetContext(expectedContext);
    if (!check.ok) {
      setSubmitState('idle');
      setContextBlock(check.reason ?? '提交前核对节点模式失败，本次没有提交。');
      return;
    }
    setSubmittedTarget({ nodeId: build.payload.nodeId, name: draft.name.trim() });
    try {
      const accepted = await instancesApi.create(build.payload);
      const operationId = (accepted.id ?? '').trim() === '' ? id : accepted.id;
      setOperation(accepted.id === operationId ? accepted : { ...accepted, id: operationId });
      setSubmitState('polling');
      void pollOperation(operationId, build.payload.name);
    } catch (error: unknown) {
      if (error instanceof ApiError && isUncertainCreateStatus(error.status)) {
        setSubmitError(
          `创建请求的回执未确认：${messageOf(error)}。正在按请求编号 ${id} 查询原操作，仅创建一次。`,
        );
        try {
          const original = await instancesApi.operation(id);
          setOperation(original);
          setSubmitState('polling');
          void pollOperation(original.id, build.payload.name);
          return;
        } catch (lookup: unknown) {
          setSubmitState('uncertain');
          setSubmitError(
            `创建请求的回执未确认，按请求编号 ${id} 也未能读到原操作：${messageOf(lookup)}。请到实例列表核对实际结果；不要重复创建。`,
          );
          return;
        }
      }
      setSubmitState('failed');
      setSubmitError(
        `创建请求未被执行：${messageOf(error)}。请核对配置或账号权限后再从新向导重新创建；本次没有自动重试。`,
      );
    }
  };

  const stopWaiting = () => {
    pollGeneration.current += 1;
    const suffix =
      operation === null
        ? `请求编号 ${requestIdRef.current}`
        : `操作编号 ${operation.id}，请求编号 ${requestIdRef.current}`;
    onNeedsReview(
      `创建操作仍在等待节点终态（${suffix}）。请到实例列表核对实际结果，或返回列表重新创建。`,
    );
  };

  const linuxNode = /^linux/i.test((nodeOptions?.os ?? '').trim());
  const directoryRoot = directoryRootOf(nodeOptions);
  const workDirView = workDirViewOf(draft);
  const virtualView = workDirView === 'file';
  const suggestedFilePath = suggestedFilePathOf(nodeOptions);
  const suggestedWorkDir = suggestedWorkDirFor(workDirView, nodeOptions);
  const canCreateDirectory = nodeOptions?.directoryBinding === true;
  const canPreview = nodeOptions?.directoryPreview === true && nodeOptions.directoryBinding === true && (nodeOptions.fileRoot ?? '').trim() !== '';
  const canPickVirtual = canPreview && directoryRoot !== undefined;
  const showBrowser = linuxNode ? canPickVirtual && virtualView : canPreview;
  const previewInitial =
    virtualView && draft.workDir !== ''
      ? draft.workDir
      : (nodeOptions?.fileRoot ?? '');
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
  const missingFileSuggestion =
    linuxNode && virtualView && directoryRoot !== undefined && suggestedFilePath === undefined;
  const workDirSourceText =
    workDirView === 'file'
      ? draft.workDirSource === 'suggested'
        ? '授权根内 · 建议目录'
        : draft.workDirSource === 'preview'
          ? '授权根内 · 已选目录'
          : '授权根内 · 手填路径'
      : draft.workDirSource === 'suggested'
        ? linuxNode
          ? '节点建议目录（宿主路径）'
          : '节点建议目录'
        : '宿主绝对路径（高级）';

  const handleWorkDirViewChange = (next: 'file' | 'host') => {
    setPathSwitchNotice(null);
    const switched = draftWithWorkDirView(draft, next, nodeOptions);
    setDraft(switched.draft);
    setErrors((previous) => {
      if (previous.workDir === undefined) {
        return previous;
      }
      const nextErrors = { ...previous };
      delete nextErrors.workDir;
      return nextErrors;
    });
    setErrorSummary(null);
    if (switched.notice !== undefined) {
      setPathSwitchNotice(switched.notice);
    }
  };

  const renderNodeStep = () => (
    <div className={styles.stepBody}>
      {nodesResource.error === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取节点名册失败"
          description={`${nodesResource.error}；可重试读取，未读取成功前不能继续。`}
        />
      )}
      {nodesResource.error === undefined ? null : (
        <div>
          <Button icon={<IconRefresh />} onClick={nodesResource.reload}>
            重试读取节点
          </Button>
        </div>
      )}

      {nodesResource.data === undefined && nodesResource.error === undefined ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
        </div>
      ) : nodes.length === 0 ? (
        <InlineNotice
          type="info"
          title="还没有登记节点"
          description="请先在顶栏「节点」登记并连接节点。"
        />
      ) : (
        <RadioGroup
          type="card"
          direction="vertical"
          className={styles.nodeOptions}
          value={draft.nodeId}
          onChange={(event) => handleNodeChange(String(event.target.value))}
          aria-label="目标节点"
        >
          {nodes.map((node) => (
            <NodeOption key={node.id} node={node} />
          ))}
        </RadioGroup>
      )}

      {errors.nodeId === undefined ? null : <p className={styles.fieldError}>{errors.nodeId}</p>}

      {draft.nodeId === '' ? null : (
        <div className={styles.optionsBox}>
          <div className={styles.optionsHead}>
            <Typography.Text strong>节点能力</Typography.Text>
            <Button
              size="small"
              icon={<IconRefresh />}
              loading={optionsResource.phase === 'loading'}
              onClick={optionsResource.reload}
            >
              重新读取
            </Button>
          </div>
          {optionsResource.phase === 'loading' ? (
            <div className={styles.optionsLoading} role="status" aria-live="polite" aria-busy="true">
              <Spin size="small" /> <span>正在读取 ListCapabilities 与目录能力</span>
            </div>
          ) : optionsResource.phase === 'error' ? (
            <InlineNotice
              type="danger"
              title="读取节点能力失败"
              description={`${optionsResource.error ?? '节点没有返回原因'}；未读取成功前不能继续。`}
            />
          ) : nodeOptions === undefined ? (
            <Typography.Text type="tertiary">正在等待该节点的能力结果…</Typography.Text>
          ) : (
            <NodeOptionsFacts options={nodeOptions} />
          )}
        </div>
      )}
    </div>
  );

  const renderModeStep = () => (
    <div className={styles.stepBody}>
      {optionsResource.phase === 'loading' && nodeOptions === undefined ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
        </div>
      ) : nodeOptions === undefined ? (
        <InlineNotice
          type="warning"
          description="还没有读到节点能力，请回到上一步重试。"
        />
      ) : modes.length === 0 ? (
        <InlineNotice
          type="warning"
          title="该节点没有可用的实例提供方"
          description={
            (nodeOptions.reasons ?? []).join('；') ||
            '节点没有返回可用的运行方式；请检查节点插件后重试。'
          }
        />
      ) : (
        <RadioGroup
          type="card"
          direction="vertical"
          className={styles.modeOptions}
          value={draft.mode}
          onChange={(event) => {
            if (!busy) {
              setDraft((previous) =>
                draftWithMode(previous, String(event.target.value) as InstanceMode),
              );
              setErrors({});
              setErrorSummary(null);
            }
          }}
          aria-label="运行方式"
        >
          {modes.map((mode) => (
            <Radio key={mode} value={mode} style={{ width: '100%' }}>
              <ModeOption mode={mode} options={nodeOptions} />
            </Radio>
          ))}
        </RadioGroup>
      )}
      {errors.mode === undefined ? null : <p className={styles.fieldError}>{errors.mode}</p>}
      {nodeOptions !== undefined && (nodeOptions.reasons ?? []).length > 0 ? (
        <InlineNotice
          type="info"
          title="节点说明"
          description={nodeOptions.reasons.join('；')}
        />
      ) : null}
    </div>
  );

  const renderWorkDirStep = () => (
    <div className={styles.stepBody}>
      {linuxNode ? (
        <div className={styles.field}>
          <span className={styles.fieldLabel} id="instance-workdir-view-label">
            路径类型
            <HelpTip
              content={
                directoryRoot === undefined
                  ? '当前未核实授权根，请使用宿主绝对路径或重新读取节点能力。'
                  : '两种路径按所选类型解析；切换时只转换可确定的对应路径。'
              }
              label="路径类型说明"
            />
          </span>
          <RadioGroup
            type="button"
            buttonSize="small"
            value={workDirView}
            disabled={busy}
            aria-labelledby="instance-workdir-view-label"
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
        <label className={styles.fieldLabel} htmlFor="instance-workdir">
          {workDirView === 'file' ? '工作目录（授权根内路径）' : '工作目录（宿主绝对路径）'}
        </label>
        <div className={styles.workDirRow}>
          <Input
            id="instance-workdir"
            value={draft.workDir}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            placeholder={
              workDirView === 'file'
                ? '/instance-a1b2'
                : nodeOptions?.os !== undefined && /^win/i.test(nodeOptions.os)
                  ? 'D:\\GSM\\instance-a1b2'
                  : '/srv/gsm/instance-a1b2'
            }
            validateStatus={errors.workDir === undefined ? 'default' : 'error'}
            onChange={(value) => {
              setPathSwitchNotice(null);
              setDraft((previous) => draftWithManualWorkDirInput(previous, value));
            }}
          />
          {showBrowser ? (
            <Button
              icon={<IconFolderOpen />}
              disabled={busy}
              onClick={() => setDirOpen(true)}
              title={linuxNode ? '浏览授权根内已有目录' : '打开远端目录预览'}
            >
              {linuxNode ? '浏览授权根目录' : '浏览远端目录'}
            </Button>
          ) : null}
        </div>
        <p className={styles.fieldHelp}>
          {workDirSourceText}
          {workDirView === 'file' ? '；提交时解析为真实宿主目录。' : '；请确认目录在节点上存在或有权限创建。'}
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
            description="当前路径来自旧代次，请重新选择目录或读取节点能力。"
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
        {errors.workDir === undefined ? null : <p className={styles.fieldError}>{errors.workDir}</p>}
      </div>

      <div className={styles.inlineCheck}>
        <Checkbox
          checked={draft.createDirectory}
          disabled={
            busy ||
            draft.workDirSource === 'preview' ||
            (!canCreateDirectory && !draft.createDirectory)
          }
          onChange={(event) =>
            setDraft((previous) => ({
              ...previous,
              createDirectory: Boolean(event.target.checked),
            }))
          }
        >
          提交时创建该目录（现在不创建）
        </Checkbox>
        <p className={styles.fieldHelp}>
          {draft.workDirSource === 'preview'
            ? '已有目录保持原样，提交时只引用。'
            : workDirView === 'file'
              ? canCreateDirectory
                ? '只在提交时创建单级新目录，例如 /a。'
                : '请选择或手填已存在的授权根内目录。'
              : canCreateDirectory
                ? '只在提交时创建；使用已有目录请取消勾选。'
                : draft.createDirectory
                  ? '当前节点不能创建目录；请取消勾选后使用已有目录。'
                  : '请选择或手填已有的宿主目录。'}
        </p>
      </div>

      <div className={styles.basePathBox}>
        <div className={styles.basePathHead}>
          <div>
            <div className={styles.fieldLabel}>{linuxNode ? '授权根（文件视图）' : '节点建议起点'}</div>
            <span className={styles.mono}>
              {linuxNode
                ? directoryRoot === undefined
                  ? '未核实'
                  : directoryRoot.virtualRoot
                : nodeOptions?.basePath.trim() === ''
                  ? '未配置'
                  : nodeOptions?.basePath}
            </span>
          </div>
        </div>
        {linuxNode ? (
          <p className={styles.fieldHelp}>
            宿主授权根：
            <span className={styles.mono}>
              {directoryRoot === undefined ? '未核实' : directoryRoot.hostRoot}
            </span>
            。授权根变化后请重新读取节点能力。
          </p>
        ) : null}
        <p className={styles.fieldHelp}>
          {linuxNode
            ? virtualView
              ? '授权根内建议路径（仅用于后续创建）：'
              : '宿主建议路径（仅用于后续创建）：'
            : '节点目录起点；可在实例列表的「目录起点」中修改：'}
          <span className={styles.mono}>{suggestedWorkDir === '' ? '未生成' : suggestedWorkDir}</span>
        </p>
        {!canCreateDirectory ? (
          <InlineNotice
            type="info"
            description="节点未声明创建目录能力；建议目录仅供填写，请改用已有目录。"
          />
        ) : null}
        {missingFileSuggestion ? (
          <InlineNotice
            type="info"
            description="节点未返回 / 建议路径；请浏览授权根、手填 / 路径，或改用宿主绝对路径。"
          />
        ) : null}
      </div>

      <div className={styles.rowActions}>
        <Button
          disabled={busy || suggestedWorkDir === ''}
          onClick={() => {
            setPathSwitchNotice(null);
            setDraft((previous) =>
              draftWithSuggestedWorkDir(previous, nodeOptions, canCreateDirectory),
            );
          }}
        >
          使用建议目录
        </Button>
        {(!linuxNode && canPreview) || (linuxNode && virtualView && canPickVirtual) ? (
          <Button
            disabled={busy}
            onClick={() => setDirOpen(true)}
            icon={<IconFolderOpen />}
          >
            预览并选择已有目录
          </Button>
        ) : null}
      </div>

      {linuxNode && !canPickVirtual ? (
        <InlineNotice
          type="info"
          description="当前无法预览授权根目录；可改用宿主绝对路径。"
        />
      ) : null}
      {!linuxNode && !canPreview ? (
        <InlineNotice
          type="info"
          description="当前无法预览远端目录；可手填已有宿主绝对路径。"
        />
      ) : null}
      {!canCreateDirectory ? (
        <p className={styles.fieldHelp}>
          选择已有目录时，提交只保存工作目录引用。
        </p>
      ) : null}
    </div>
  );

  const renderConfigStep = () => {
    const configValue =
      draft.mode === '' ? undefined : configValueFromDraft(draft.mode, draft.config);
    return (
    <div className={styles.stepBody}>
      <PresetPicker
        idPrefix="instance-create"
        value={draft.gamePresetId}
        onChange={(gamePresetId) =>
          setDraft((previous) => draftWithGamePreset(previous, gamePresetId))
        }
        presets={presets}
        phase={presetsResource.phase}
        error={presetsResource.error}
        onReload={presetsResource.reload}
        disabled={busy}
      />

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="instance-name">
          实例名称
        </label>
        <Input
          id="instance-name"
          value={draft.name}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          placeholder="例如 帕鲁主世界"
          onChange={(value) => setDraft((previous) => ({ ...previous, name: value }))}
        />
        <p className={styles.fieldHelp}>仅面板显示；最多 64 个字符。</p>
        {errors.name === undefined ? null : <p className={styles.fieldError}>{errors.name}</p>}
      </div>

      {storageQuotaEligible ? (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="instance-storage-quota">
            磁盘配额（MB）
          </label>
          <Input
            id="instance-storage-quota"
            value={draft.storageQuotaMb}
            disabled={busy}
            inputMode="numeric"
            suffix="MB"
            autoComplete="off"
            spellCheck={false}
            placeholder="留空表示不限制"
            validateStatus={errors.storageQuotaMb === undefined ? 'default' : 'error'}
            aria-invalid={errors.storageQuotaMb !== undefined}
            aria-describedby={
              errors.storageQuotaMb === undefined
                ? 'instance-storage-quota-help'
                : 'instance-storage-quota-help instance-storage-quota-error'
            }
            onChange={(value) =>
              setDraft((previous) => ({ ...previous, storageQuotaMb: value }))
            }
          />
          <p className={styles.fieldHelp} id="instance-storage-quota-help">
            留空表示不限制；填写 1–9223372036854 的整数 MB（1 MB = 1,000,000 字节）。达到配额后，文件写入和实例启动会被暂停。
          </p>
          {errors.storageQuotaMb === undefined ? null : (
            <p className={styles.fieldError} role="alert" id="instance-storage-quota-error">
              {errors.storageQuotaMb}
            </p>
          )}
        </div>
      ) : null}

      <div className={styles.recap}>
        <span className={styles.fieldLabel}>工作目录</span>
        <span className={styles.mono}>{draft.workDir === '' ? '未选择' : draft.workDir}</span>
        <span className={styles.recapMeta}>
          {workDirSourceText}
          {draft.createDirectory ? ' · 提交时创建' : ''}
        </span>
        <Button size="small" theme="borderless" type="primary" disabled={busy} onClick={() => goToStep(3)}>
          修改
        </Button>
      </div>

      {draft.mode === 'docker' ? (
        <InlineNotice
          type="warning"
          description="Docker 实例的宿主工作目录必须落实为明确的持久数据挂载；请在下方至少保留一个来源为工作目录的挂载。容器内工作目录是另一字段，不由挂载自动改变。"
        />
      ) : null}

      {draft.mode === '' || configValue === undefined ? (
        <InlineNotice type="warning" description="请先回到上一步选择运行方式。" />
      ) : (
        <>
          <InstanceConfigFields
            mode={draft.mode}
            value={configValue}
            features={modeFeatures}
            errors={errors}
            disabled={busy}
            workDir={draft.workDir}
            workDirSource={workDirView === 'file' ? 'preview' : 'manual'}
            imageOptions={nodeOptions?.images ?? []}
            idPrefix="instance-create-config"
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
                    ...(errors.environmentId === undefined ? {} : { error: errors.environmentId }),
                    bindingReady: javaBindable,
                    statusReady: envData === undefined ? undefined : envData.java.status === 'ready',
                    onChange: (next: string) =>
                      setDraft((previous) => ({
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
                      setDraft((previous) => ({
                        ...previous,
                        config: { ...previous.config, cpuCores: next },
                      })),
                  }
            }
            onChange={(next) =>
              setDraft((previous) => ({
                ...previous,
                config: configDraftFromValue(previous.mode === '' ? next.mode : previous.mode, next, previous.config),
              }))
            }
          />

          {draft.mode !== 'pty' && modeFeatures.cpuCores !== true ? (
            <p className={styles.fieldHelp}>节点未声明 CPU 核心绑定能力；更新节点插件后可设置。</p>
          ) : null}

          {draft.mode === 'pty' ? (
            <p className={styles.fieldHelp}>PTY 实例不支持资源限额。</p>
          ) : modeFeatures.limits ? null : (
            <p className={styles.fieldHelp}>节点未声明资源限额能力。</p>
          )}

          {(draft.mode === 'pty' && modeFeatures.stopInput) || (draft.mode === 'docker' && (modeFeatures.stopInput || draft.config.stopInput !== '')) ? (
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="instance-stop-input">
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
                id="instance-stop-input"
                value={draft.config.stopInput}
                disabled={busy}
                rows={3}
                autoComplete="off"
                spellCheck={false}
                placeholder="例如 stop"
                validateStatus={errors.stopInput === undefined ? 'default' : 'error'}
                aria-describedby="instance-stop-help"
                aria-invalid={errors.stopInput !== undefined}
                onChange={(value) =>
                  setDraft((previous) => ({
                    ...previous,
                    config: { ...previous.config, stopInput: value },
                  }))
                }
              />
              <p className={styles.fieldHelp} id="instance-stop-help">
                原文 {new TextEncoder().encode(draft.config.stopInput).length} / 4096 字节
                {draft.mode === 'docker' && !modeFeatures.stopInput ? '；当前节点不支持，请清空此草稿。' : ''}
              </p>
              {errors.stopInput === undefined ? null : (
                <p className={styles.fieldError} role="alert">{errors.stopInput}</p>
              )}
            </div>
          ) : draft.mode === 'docker' ? (
            <p className={styles.fieldHelp}>当前节点未声明停止命令；留空使用 Docker 原停止方式。</p>
          ) : null}

          <PortPreview
            nodeId={draft.nodeId}
            config={configValue}
            disabled={busy}
            idPrefix="instance-create"
          />
        </>
      )}
    </div>
    );
  };

  const renderAssignmentStep = () => (
    <div className={styles.stepBody}>
      <AssignmentStep
        draft={draft}
        onChange={setDraft}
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

      <ConfirmationSummary
        draft={draft}
        nodeName={nodeName}
        nodeId={draft.nodeId}
        users={usersResource.items}
        requestId={requestId}
        networkModeSupported={modeFeatures.networkMode === true}
        storageQuotaEligible={storageQuotaEligible}
        presetName={
          draft.gamePresetId === ''
            ? '通用（未选择游戏预设）'
            : selectedPreset === undefined
              ? draft.gamePresetId
              : presetLabel(selectedPreset)
        }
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
    </div>
  );

  const renderOperation = () => {
    if (submitState === 'submitting') {
      return (
        <div className={styles.operationBox} role="status" aria-live="polite" aria-busy="true">
          <div className={styles.operationHead}>
            <Spin size="small" />
            <strong>正在提交创建请求</strong>
          </div>
          <p className={styles.operationText}>
            正在等待面板后端受理并绑定本次请求编号 <span className={styles.mono}>{requestId}</span>。
          </p>
        </div>
      );
    }
    if (submitState === 'polling') {
      const outcome = operation === null ? null : operationOutcome(operation);
      return (
        <div className={styles.operationBox} role="status" aria-live="polite" aria-busy="true">
          <div className={styles.operationHead}>
            <Spin size="small" />
            <strong>正在创建实例</strong>
            {outcome === null ? null : <Tag size="small">{outcome.label}</Tag>}
          </div>
          <p className={styles.operationText}>
            {operation === null ? '正在读取原操作…' : `操作编号 ${operation.id}。`}
            {submittedTarget === null
              ? null
              : ` 目标节点：${submittedTarget.name}（${submittedTarget.nodeId}），结果只属于本次提交。`}
            只有取得可信实例 ID 才算创建成功；页面仅查询原操作。
          </p>
          {operation?.steps === undefined || operation.steps.length === 0 ? null : (
            <ol className={styles.operationSteps} aria-label="操作步骤">
              {operation.steps.map((item, index) => {
                const meta = operationStepStatusMeta(item.status);
                return (
                  <li key={`${item.action}-${index}`} className={styles.operationStep}>
                    <Tag size="small" color={meta.tone}>
                      {meta.label}
                    </Tag>
                    <span className={styles.mono}>{item.action}</span>
                    {item.target === undefined || item.target === '' ? null : (
                      <span className={styles.operationTarget}>{item.target}</span>
                    )}
                    {item.message === undefined || item.message === '' ? null : (
                      <span className={styles.operationMessage}>{item.message}</span>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
          <Button size="small" onClick={stopWaiting}>
            停止等待，返回列表核对
          </Button>
        </div>
      );
    }
    if (submitState === 'failed' || submitState === 'uncertain') {
      return (
        <InlineNotice
          type={submitState === 'failed' ? 'danger' : 'warning'}
          title={submitState === 'failed' ? '创建没有完成' : '创建结果需要核对'}
          description={submitError ?? '没有可显示的失败原因。'}
        />
      );
    }
    return null;
  };

  const finalOutcome = operation === null ? null : operationOutcome(operation);

  return (
    <div className={styles.wizard}>
      <div className={styles.wizardHead}>
        <Button
          icon={<IconArrowLeft />}
          theme="borderless"
          disabled={busy}
          onClick={onCancel}
          aria-label="返回实例列表并放弃本次创建"
        >
          返回实例列表
        </Button>
        <div className={styles.wizardTitleBlock}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Typography.Title heading={3} component="h1" className={styles.title}>
              创建实例
            </Typography.Title>
            <DocsGuideButton articleId="manage-instances" variant="pill" />
          </div>
          <p className={styles.wizardLede}>按步骤填写，最后一步提交；创建后的实例保持停止状态。</p>
        </div>
      </div>

      {boundTarget ? (
        <section className={styles.targetStrip} aria-label="已绑定目标节点">
          <div className={styles.targetStripMain}>
            <span className={styles.fieldLabel}>目标节点</span>
            <strong className={styles.targetName}>{targetName}</strong>
            <span className={styles.mono}>{boundNodeId === '' ? '未返回节点 ID' : boundNodeId}</span>
            <Tag size="small" type="light" color={nodeMode.preview.active ? 'amber' : 'blue'}>
              {nodeMode.preview.active ? '临时预览目标' : '单节点目标'}
            </Tag>
            {targetMeta === undefined ? null : (
              <Tag size="small" type="light" color={targetMeta.tone}>
                {targetMeta.label}
              </Tag>
            )}
          </div>
          <p className={styles.fieldHelp}>
            单节点模式已绑定目标节点；提交仍显式携带该节点 ID。
          </p>
          {submitBlockers.length > 0 ? (
            <InlineNotice
              type="warning"
              title="目标节点暂不可提交"
              description={submitBlockers.join(' ')}
            />
          ) : null}
        </section>
      ) : null}

      {targetNotice === null ? null : (
        <InlineNotice
          type="warning"
          title="目标已变化，请复核草稿"
          description={targetNotice}
          onClose={() => setTargetNotice(null)}
        />
      )}

      <div className={styles.stepsBar}>
        <Steps
          type="basic"
          size="small"
          current={visibleStepIndex(stepNumbers, step)}
          onChange={(index) => {
            const internal = stepNumbers[index];
            if (internal !== undefined) {
              goToStep(internal);
            }
          }}
        >
          {stepNumbers.map((internal) => (
            <Steps.Step key={STEP_KEYS[internal - 1]} title={STEP_TITLES[internal - 1]} />
          ))}
        </Steps>
      </div>

      <div className={styles.wizardBody}>
        <div className={styles.wizardMain}>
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

          <section className={styles.stepCard} aria-labelledby="wizard-step-title">
            <div className={styles.stepCardHead}>
              <h2 className={styles.stepTitle} id="wizard-step-title" tabIndex={-1} ref={stepHeadingRef}>
                {STEP_TITLES[step - 1]}
              </h2>
              <HelpTip content={STEP_HELP[step - 1]} label={`${STEP_TITLES[step - 1]}步骤说明`} />
              <Tag size="small" type="light" color="grey">
                步骤 {visibleStepIndex(stepNumbers, step) + 1} / {stepNumbers.length}
              </Tag>
            </div>
            {step === 1 && !boundTarget
              ? renderNodeStep()
              : step === 2
                ? renderModeStep()
                : step === 3
                  ? renderWorkDirStep()
                  : step === 4
                    ? renderConfigStep()
                    : renderAssignmentStep()}
          </section>

          {renderOperation()}

          {contextBlock === null ? null : (
            <InlineNotice
              type="warning"
              title="本次没有提交"
              description={contextBlock}
              onClose={() => setContextBlock(null)}
            />
          )}

          {contextReview === null ? null : (
            <>
              <InlineNotice
                type="warning"
                title="模式或目标上下文已变化，需要复核"
                description={contextReview.message}
              />
              <div className={styles.rowActions}>
                <Button
                  onClick={() => {
                    setContextReview(null);
                    setContextBlock(null);
                  }}
                >
                  已复核，继续提交
                </Button>
              </div>
            </>
          )}

          {submitState === 'uncertain' || submitState === 'failed' ? (
            <div className={styles.rowActions}>
              <Button onClick={onCancel}>返回实例列表</Button>
              {submitState === 'uncertain' && operation !== null ? (
                <Button
                  onClick={() => {
                    setSubmitState('polling');
                    setSubmitError(null);
                    void pollOperation(operation.id, draft.name.trim());
                  }}
                >
                  再查一次原操作
                </Button>
              ) : null}
            </div>
          ) : null}

          <div className={styles.wizardFooter}>
            <span className={styles.footerHint}>
              {busy
                ? '已提交创建，正在等待节点终态。'
                : '离开后草稿不保存。'}
            </span>
            <div className={styles.footerActions}>
              {step !== stepNumbers[0] ? (
                <Button disabled={busy} onClick={handleBack}>
                  返回上一步
                </Button>
              ) : null}
              {step !== stepNumbers[stepNumbers.length - 1] ? (
                <Button theme="solid" type="primary" disabled={busy} onClick={handleNext}>
                  下一步
                </Button>
              ) : (
                <Button
                  theme="solid"
                  type="primary"
                  loading={busy}
                  disabled={
                    busy ||
                    submitState === 'failed' ||
                    submitState === 'uncertain' ||
                    submitBlockers.length > 0 ||
                    contextReview !== null
                  }
                  onClick={() => void handleSubmit()}
                >
                  创建实例
                </Button>
              )}
            </div>
          </div>
        </div>

        <aside className={styles.summary} aria-label="创建草稿摘要">
          <h2 className={styles.summaryTitle}>本次创建</h2>
          <dl className={styles.summaryList}>
            <SummaryRow
              label="节点"
              step={boundTarget ? undefined : 1}
              disabled={busy}
              onJump={goToStep}
            >
              {draft.nodeId === '' ? '未选择' : nodeName}
              {draft.nodeId === '' ? null : (
                <span className={styles.summaryMeta}>
                  {boundTarget ? `${nodeMode.preview.active ? '临时预览' : '单节点'} · ` : ''}
                  {draft.nodeId}
                </span>
              )}
            </SummaryRow>
            <SummaryRow label="方式" step={2} disabled={busy} onJump={goToStep}>
              {draft.mode === '' ? '未选择' : instanceModeLabel(draft.mode)}
            </SummaryRow>
            <SummaryRow label="工作目录" step={3} disabled={busy} onJump={goToStep}>
              <span className={styles.mono}>{draft.workDir === '' ? '未选择' : draft.workDir}</span>
              <span className={styles.summaryMeta}>
                {workDirSourceText}
                {draft.createDirectory ? ' · 提交时创建' : ''}
              </span>
            </SummaryRow>
            <SummaryRow label="名称" step={4} disabled={busy} onJump={goToStep}>
              {draft.name.trim() === '' ? '未填写' : draft.name.trim()}
            </SummaryRow>
            {storageQuotaEligible ? (
              <SummaryRow label="磁盘配额" step={4} disabled={busy} onJump={goToStep}>
                {parseStorageQuotaMb(draft.storageQuotaMb).ok
                  ? draft.storageQuotaMb.trim() === ''
                    ? '不限制'
                    : `${draft.storageQuotaMb.trim()} MB`
                  : '待修正'}
              </SummaryRow>
            ) : null}
            <SummaryRow label="预设" step={4} disabled={busy} onJump={goToStep}>
              {draft.gamePresetId === ''
                ? '通用（未选择游戏预设）'
                : selectedPreset === undefined
                  ? draft.gamePresetId
                  : presetLabel(selectedPreset)}
              {selectedPreset === undefined ? null : (
                <span className={styles.summaryMeta}>
                  {(selectedPreset.files ?? []).length} 个配置文件
                </span>
              )}
            </SummaryRow>
            <SummaryRow label="分配" step={5} disabled={busy} onJump={goToStep}>
              {assignmentText(draft.memberIds)}
            </SummaryRow>
            <SummaryRow label="期限" step={5} disabled={busy} onJump={goToStep}>
              {draft.expiresAt === undefined
                ? '不限期'
                : formatChinaTimestamp(beijingWallClockToIso(draft.expiresAt))}
              <span className={styles.summaryMeta}>
                {draft.expiresAt === undefined
                  ? '需手动停机或删除'
                  : draft.autoDelete
                    ? `到期后 ${draft.deleteAfterDays || '7'} 天彻底删除`
                    : '到期只停机'}
              </span>
            </SummaryRow>
          </dl>
          {requestId === '' ? null : (
            <p className={styles.summaryRequest}>
              请求编号 <span className={styles.mono}>{requestId}</span>
            </p>
          )}
          {finalOutcome?.kind === 'unknown' ? (
            <p className={styles.summaryMeta}>{finalOutcome.label}</p>
          ) : null}
        </aside>
      </div>

      <DirectoryPicker
        visible={dirOpen}
        nodeId={draft.nodeId}
        nodeName={nodeName}
        os={nodeOptions?.os}
        virtual={linuxNode}
        initialPath={previewInitial}
        onCancel={() => setDirOpen(false)}
        onSelect={(path, generation) => {
          setPathSwitchNotice(null);
          setDraft((previous) =>
            draftWithPreviewWorkDir(previous, path, generation),
          );
          setDirOpen(false);
          Toast.success({
            content: linuxNode
              ? '已选择授权根内目录；尚未提交，未创建任何目录'
              : '已选择远端目录；尚未提交，未创建任何目录',
            duration: 3,
          });
        }}
      />
    </div>
  );
}

export function NodeOption({ node }: { node: NodeRecord }) {
  const meta = nodeChoiceMeta(node);
  const lastSeen =
    node.lastSeenAt === undefined
      ? '尚无观测记录'
      : `上次观测 ${formatChinaTimestamp(node.lastSeenAt)}`;
  return (
    <Radio
      value={node.id}
      disabled={!meta.selectable}
      style={{ width: '100%' }}
      extra={<span className={styles.nodeExtra}>{meta.reason ?? lastSeen}</span>}
    >
      <span className={styles.nodeOptionBody}>
        <span className={styles.nodeOptionTitle}>
          <StatusDot tone={meta.tone} pulse={meta.tone === 'green'} />
          <span className={styles.nodeOptionName}>{node.name}</span>
          <Tag size="small" type="light" color={meta.tone}>
            {meta.label}
          </Tag>
        </span>
        <span className={styles.nodeOptionMeta}>
          <span className={styles.mono}>{node.id}</span>
          <span>
            {node.os ?? '平台未读取'}
            {node.arch === undefined ? '' : `/${node.arch}`}
          </span>
          <span>{node.agentVersion === undefined ? 'Agent 版本未读取' : `Agent ${node.agentVersion}`}</span>
        </span>
      </span>
    </Radio>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.factRow}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function NodeOptionsFacts({ options }: { options: InstanceNodeOptions }) {
  const modes = Array.isArray(options.modes) ? options.modes : [];
  const linux = /^linux/i.test((options.os ?? '').trim());
  const root = directoryRootOf(options);
  return (
    <dl className={styles.factList}>
      <Fact label="稳定节点 ID">
        <span className={styles.mono}>{options.nodeId === undefined || options.nodeId === '' ? '后端未回显' : options.nodeId}</span>
      </Fact>
      <Fact label="平台">
        {options.os === '' ? '未读取' : options.os}
        <span className={styles.summaryMeta}>（只用于路径校验，不据此猜能力）</span>
      </Fact>
      <Fact label={linux ? '授权根（文件视图）' : '建议起点'}>
        <span className={styles.mono}>
          {linux
            ? root === undefined
              ? '未核实'
              : root.virtualRoot
            : options.basePath === ''
              ? '未配置'
              : options.basePath}
        </span>
      </Fact>
      {root === undefined ? null : (
        <Fact label="宿主授权根">
          <span className={styles.mono}>{root.hostRoot}</span>
        </Fact>
      )}
      {linux ? (
        <>
          <Fact label="授权根内建议">
            <span className={styles.mono}>
              {suggestedFilePathOf(options) ?? '未生成'}
            </span>
          </Fact>
          <Fact label="宿主建议（旧字段）">
            <span className={styles.mono}>
              {options.suggestedPath === '' ? '未生成' : options.suggestedPath}
            </span>
          </Fact>
        </>
      ) : (
        <Fact label="建议目录">
          <span className={styles.mono}>
            {options.suggestedPath === '' ? '未生成' : options.suggestedPath}
          </span>
        </Fact>
      )}
      <Fact label="可用方式">
        {modes.length === 0 ? '无' : modes.map((mode) => instanceModeLabel(mode)).join('、')}
      </Fact>
      <Fact label="目录能力">
        {options.directoryPreview ? '可预览远端目录' : '不能预览目录'}
        {' · '}
        {options.directoryBinding ? '可创建绑定目录' : '不能创建目录'}
      </Fact>
      {Array.isArray(options.images) && options.images.length > 0 ? (
        <Fact label="本机镜像">{options.images.length} 个（仅列已有镜像）</Fact>
      ) : null}
    </dl>
  );
}

export function ModeOption({ mode, options }: { mode: InstanceMode; options: InstanceNodeOptions }) {
  const meta = instanceModeMeta(mode);
  const caps = options.byMode?.[mode] ?? {};
  const tags: string[] = [];
  if (mode === 'pty') {
    tags.push('交互终端', '无资源与限额');
  } else if (mode === 'native') {
    tags.push(caps.resources === true ? '资源读数' : '无资源读数');
    tags.push(caps.limits === true ? '启动限额' : '不提供限额');
    tags.push('无网页终端');
  } else {
    tags.push(caps.terminal === true ? '容器主进程终端' : '容器主进程');
    tags.push(caps.resources === true ? '资源读数' : '无资源读数');
    tags.push(caps.limits === true ? '资源限额' : '不提供限额');
    if (caps.udp === true) {
      tags.push('UDP 端口');
    }
    if (caps.env === true) {
      tags.push('环境变量');
    }
    if (caps.workingDir === true) {
      tags.push('容器工作目录');
    }
  }
  return (
    <span className={styles.modeOption}>
      <span className={styles.modeTitle}>{meta.label}</span>
      <span className={styles.modeDesc}>{meta.description}</span>
      <span className={styles.modeTags}>
        {tags.map((text) => (
          <Tag key={text} size="small" color="grey">
            {text}
          </Tag>
        ))}
      </span>
    </span>
  );
}

function positiveNumber(value: string): number | undefined {
  const text = value.trim();
  if (!/^\d+$/.test(text)) {
    return undefined;
  }
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function configSummary(draft: WizardDraft): string {
  const config = draft.config;
  if (draft.mode === 'docker') {
    const parts = [`镜像 ${config.image.trim() === '' ? '未填写' : config.image.trim()}`, `启动命令 ${config.startCommand.trim() === '' ? '镜像默认' : config.startCommand}`];
    if (config.ports.length > 0) {
      parts.push(`${config.ports.length} 个端口映射`);
    }
    if (config.mounts.length > 0) {
      parts.push(`${config.mounts.length} 个挂载`);
    }
    if (config.env.length > 0) {
      parts.push(`${config.env.length} 个环境变量`);
    }
    if (config.workingDir.trim() !== '') {
      parts.push(`容器工作目录 ${config.workingDir.trim()}`);
    }
    return parts.join(' · ');
  }
  const parts = [`启动命令 ${config.startCommand.trim() === '' ? '未填写' : config.startCommand}`];
  if (draft.mode === 'native') {
    parts.push(config.recordLogs ? '记录进程日志' : '不记录进程日志');
  }
  return parts.join(' · ');
}

function limitsSummary(draft: WizardDraft): string {
  if (draft.mode === 'pty') {
    return 'PTY 不支持资源限额';
  }
  const parts: string[] = [];
  if (draft.config.cpuMillicores.trim() !== '') {
    parts.push(`CPU ${draft.config.cpuMillicores.trim()} 毫核`);
  }
  if (draft.config.memoryMiB.trim() !== '') {
    parts.push(`内存 ${draft.config.memoryMiB.trim()} MiB`);
  }
  if (draft.config.taskLimit.trim() !== '') {
    parts.push(`任务数 ${draft.config.taskLimit.trim()}`);
  }
  return parts.length === 0 ? '未设置' : parts.join(' · ');
}

export function ConfirmationSummary({
  draft,
  nodeName,
  nodeId,
  users,
  requestId,
  presetName,
  networkModeSupported,
  storageQuotaEligible = false,
}: {
  draft: WizardDraft;
  nodeName: string;
  nodeId: string;
  users: { id: number; username: string }[];
  requestId: string;
  presetName: string;
  /** 节点声明 networkMode 能力时摘要展示所选模式；未声明时不提交该字段 */
  networkModeSupported: boolean;
  /** 当前节点与方式支持设置磁盘配额时才展示摘要 */
  storageQuotaEligible?: boolean;
}) {
  const expiry = instanceExpiryMeta({
    expiresAt: draft.expiresAt === undefined ? undefined : beijingWallClockToIso(draft.expiresAt),
    autoDelete: draft.autoDelete,
    deleteAfterDays: positiveNumber(draft.deleteAfterDays),
  });
  const memberNames =
    draft.memberIds.length === 0
      ? ['仅超级管理']
      : draft.memberIds.map((id) => {
          const user = users.find((item) => String(item.id) === id);
          return user === undefined ? `#${id}` : `${user.username}（#${id}）`;
        });
  const view = workDirViewOf(draft);
  const workDirSource =
    view === 'file'
      ? draft.workDirSource === 'suggested'
        ? '授权根内 · 建议目录'
        : draft.workDirSource === 'preview'
          ? '授权根内 · 已选目录'
          : '授权根内 · 手填路径'
      : draft.workDirSource === 'suggested'
        ? '节点建议目录（宿主路径）'
        : '宿主绝对路径（高级）';
  return (
    <section className={styles.confirmBox} aria-labelledby="confirm-title">
      <h3 className={styles.confirmTitle} id="confirm-title">
        确认提交内容
      </h3>
      <dl className={styles.confirmList}>
        <Fact label="节点">
          {nodeName}
          <span className={styles.mono}>{nodeId}</span>
        </Fact>
        <Fact label="方式">{draft.mode === '' ? '未选择' : instanceModeLabel(draft.mode)}</Fact>
        <Fact label="工作目录">
          <span className={styles.mono}>{draft.workDir === '' ? '未选择' : draft.workDir}</span>
          <span className={styles.summaryMeta}>
            {workDirSource}
            {view === 'file' ? ' · 实际宿主目录提交时由后端核实，完成后在详情显示' : ''}
            {draft.createDirectory ? ' · 提交时创建' : ''}
          </span>
        </Fact>
        <Fact label="实例名称">{draft.name.trim() === '' ? '未填写' : draft.name.trim()}</Fact>
        <Fact label="游戏预设">{presetName}</Fact>
        <Fact label="运行参数">{configSummary(draft)}</Fact>
        {draft.mode === 'docker' ? <Fact label="数据挂载">{draft.config.mounts.map((mount) => `${mount.useWorkDir ? '使用工作目录' : `宿主目录 ${mount.source}`} → 容器内 ${mount.target || '未填写'}${mount.readOnly ? '（只读）' : ''}`).join('；') || '未添加'}</Fact> : null}
        <Fact label="资源限额">{limitsSummary(draft)}</Fact>
        {storageQuotaEligible ? (
          <Fact label="磁盘配额">
            {draft.storageQuotaMb.trim() === '' ? '不限制' : `${draft.storageQuotaMb.trim()} MB`}
          </Fact>
        ) : null}
        {draft.mode === 'native' || draft.mode === 'docker' ? (
          <Fact label="CPU 核心">
            {draft.config.cpuCores.trim() === ''
              ? '不绑定（未设置）'
              : `核心 ${draft.config.cpuCores.trim()}`}
          </Fact>
        ) : null}
        {draft.mode === 'docker' ? (
          <Fact label="网络类型">
            {networkModeSupported
              ? networkModeLabel(draft.config.networkMode)
              : 'bridge（节点默认，不提交该字段）'}
          </Fact>
        ) : null}
        <Fact label="分配对象">{memberNames.join('、')}</Fact>
        <Fact label="期限">
          {expiry.at === undefined ? '不限期' : formatChinaTimestamp(expiry.at.toISOString())}
          <span className={styles.summaryMeta}>{expiryPolicyText(expiry)}</span>
        </Fact>
        <Fact label="请求编号">
          <span className={styles.mono}>{requestId === '' ? '提交时生成' : requestId}</span>
        </Fact>
      </dl>
      <p className={styles.confirmNote}>
        提交时服务端会重新核对节点、能力、目录与分配；只有操作终态给出可信实例 ID 才算创建成功。
        创建成功后实例处于已停止状态，需手动启动游戏。
      </p>
    </section>
  );
}
