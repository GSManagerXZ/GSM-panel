import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Select, Steps, Tag } from '@douyinfe/semi-ui';
import { IconRefresh, IconSearch } from '@douyinfe/semi-icons';
import { PageHeader } from '../../components/PageHeader';
import { InlineNotice } from '../../components/InlineNotice';
import { ToastNotice } from '../../components/ToastNotice';
import { GameBackdropLayer } from '../../components/gameBackdrop/GameBackdropLayer';
import { resolveDeploymentBackdrop } from '../../components/gameBackdrop/model';
import { useApiResource } from '../../hooks/useApiResource';
import { nodesApi } from '../../api/nodes';
import { TASKS_RELEASED_EVENT } from '../../api/tasks';
import {
  gameDeploymentsApi,
  type DeployOperationView,
  type GameDeploymentType,
  type MinecraftOperation,
  type SteamLoginMode,
  type SteamOperation,
} from '../../api/gameDeployments';
import { messageOf } from '../../lib/format';
import type { PanelRoute } from '../../routes';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { useOnboarding } from '../../onboarding/OnboardingProvider';
import {
  deployWizardSteps,
  minecraftWizardSteps,
  visibleStepIndex,
} from '../../state/nodeMode/model';
import { useSteamOperation } from './useSteamOperation';
import { useNodeDeployData } from './useNodeDeployData';
import { useMinecraftEnvironment } from './useMinecraftEnvironment';
import { useBedrockEnvironment } from './useBedrockEnvironment';
import { OperationCard } from './OperationCard';
import { SteamCatalogPanel } from './SteamCatalogPanel';
import { DeployStepType } from './DeployStepType';
import { DeployStepNode } from './DeployStepNode';
import { DeployStepAccount } from './DeployStepAccount';
import { DeployStepGames } from './DeployStepGames';
import { NodeWorkspace } from './NodeWorkspace';
import { NativeFallbackDialog } from './NativeFallbackDialog';
import { DeployAiHandoffDialog } from './DeployAiHandoffDialog';
import type { DeployEnvironmentInput } from './deployHandoff';
import { MinecraftEnvironmentPanel } from './MinecraftEnvironmentPanel';
import { MinecraftServerStep } from './MinecraftServerStep';
import { BedrockEnvironmentPanel } from './BedrockEnvironmentPanel';
import { BedrockServerStep } from './BedrockServerStep';
import {
  canProceedFromAccountStep,
  canProceedFromNodeStep,
  canProceedFromTypeStep,
  environmentCheckView,
  isSteamTypeSupported,
  maxReachableDeployStep,
  nativeFallbackConfirmRequired,
  operationPhaseMeta,
  resolveSelectedAccountId,
  type DeployWizardStep,
} from './model';
import {
  isMinecraftTypeSupported,
  minecraftEnvironmentTrusted,
  minecraftEnvironmentView,
  minecraftSubmitNotice,
  MINECRAFT_TYPE_ID,
} from './minecraftModel';
import {
  MINECRAFT_BEDROCK_TYPE_ID,
  bedrockEnvironmentRunnable,
  bedrockEnvironmentTrusted,
  bedrockEnvironmentView,
  bedrockSubmitNotice,
  isBedrockTypeSupported,
} from './bedrockModel';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';
import mcStyles from './minecraftTheme.module.css';

type NoticeTone = 'success' | 'warning' | 'danger' | 'info';

interface Notice {
  tone: NoticeTone;
  text: string;
}

type DeployEngine = 'steam' | 'minecraft' | 'bedrock';

interface TrackedOperation {
  operation: DeployOperationView;
  title: string;
  /** 提交时的节点显示名快照；切换页面节点不改写 */
  nodeName: string;
  engine: DeployEngine;
}

/** 节点阻塞项只取后端口径：优先 message，缺说明时保留稳定码，不编造语义 */
function blockerText(blocker: { code?: string; message?: string }): string {
  const message = (blocker.message ?? '').trim();
  if (message !== '') return message;
  const code = (blocker.code ?? '').trim();
  return code === '' ? '' : `节点给出阻塞码 ${code}`;
}

export interface GameDeployPageProps {
  onNavigate: (route: PanelRoute) => void;
  onOpenInstance: (instanceId: string) => void;
  onOpenTemplate: (nodeId: string, templateId: string) => void;
  /** 打开当前节点的环境管理，带明确节点编号 */
  onOpenEnvironment: (nodeId: string) => void;
}

const MAX_TRACKED = 6;

/**
 * 引导式游戏部署页面。
 * Steam：类型 → 目标节点与环境 → Steam 账户 → 可部署游戏；
 * Minecraft Java/Bedrock：类型 →（目标节点与环境）→ 服务器与目录。
 * 两个类型的探测互不触发：当前类型不需要的资源不读取、不提交。
 * 已提交的异步操作留在底部「已提交操作」按原编号跟踪，切换步骤、类型或节点不会取消、迁移或重放。
 * 仅超级管理可见；本页不直连 Agent，也不保存任何 Steam 密码或验证码。
 */
export function GameDeployPage({
  onNavigate,
  onOpenInstance,
  onOpenTemplate,
  onOpenEnvironment,
}: GameDeployPageProps) {
  const nodeMode = useNodeMode();
  const onboarding = useOnboarding();
  const boundTarget = nodeMode.target.source !== undefined;
  const boundNodeId = (nodeMode.target.nodeId ?? '').trim();
  const boundNode = nodeMode.target.node;
  const targetBlockers = nodeMode.targetBlockers;
  const contextKey = nodeMode.contextSignature();

  const loadNodes = useCallback(() => nodesApi.list(), []);
  const nodesResource = useApiResource(loadNodes, 'game-deploy-nodes');
  const loadTypes = useCallback(() => gameDeploymentsApi.types(), []);
  const typesResource = useApiResource(loadTypes, 'game-deploy-types');

  const [step, setStep] = useState<DeployWizardStep>(0);
  const [typeId, setTypeId] = useState('steam');
  const [nodeId, setNodeId] = useState('');
  const [loginMode, setLoginMode] = useState<SteamLoginMode>('anonymous');
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [targetNotice, setTargetNotice] = useState<string | null>(null);
  const [tracked, setTracked] = useState<TrackedOperation[]>([]);
  const [probeTitle, setProbeTitle] = useState('');
  const [probeNodeName, setProbeNodeName] = useState('');
  const [catalogSignal, setCatalogSignal] = useState(0);
  const [nativeConfirmOpen, setNativeConfirmOpen] = useState(false);
  const [aiHandoffOpen, setAiHandoffOpen] = useState(false);
  const [nativeConfirmBusy, setNativeConfirmBusy] = useState(false);
  const [nativeConfirmError, setNativeConfirmError] = useState<string | null>(null);
  const [lookupValue, setLookupValue] = useState('');
  const [lookupEngine, setLookupEngine] = useState<DeployEngine>('steam');
  const [lookupBusy, setLookupBusy] = useState(false);
  const handledProbeRef = useRef<Set<string>>(new Set());
  const operationsRef = useRef<HTMLElement | null>(null);
  const appliedContextRef = useRef<string | null>(null);
  const activeNodeIdRef = useRef('');
  const nativeConfirmScopeRef = useRef('');

  // 承接初始向导第 4 步传入的预设游戏类型与节点（一次性消费，不影响常规进入）
  useEffect(() => {
    const preset = onboarding.consumeDeployPreset();
    if (preset === null) {
      return;
    }
    setTypeId(preset.typeId);
    if (!boundTarget && preset.nodeId.trim() !== '') {
      setNodeId(preset.nodeId);
    }
    setStep(0);
  }, [boundTarget, onboarding]);

  const nodes = nodesResource.data?.nodes ?? [];
  const types: GameDeploymentType[] = typesResource.data?.types ?? [];
  const typesLoading = typesResource.phase === 'loading' && typesResource.data === undefined;
  const isMinecraft = typeId === MINECRAFT_TYPE_ID;
  const isBedrock = typeId === MINECRAFT_BEDROCK_TYPE_ID;
  const isNonSteam = isMinecraft || isBedrock;
  const isMinecraftTheme = isMinecraft || isBedrock;
  const backdropSpec = useMemo(() => resolveDeploymentBackdrop(typeId), [typeId]);
  const steamSupported = isSteamTypeSupported(typesResource.data?.types, typesLoading, typesResource.error);
  const minecraftSupported = isMinecraftTypeSupported(typesResource.data?.types, typesLoading);
  const bedrockSupported = isBedrockTypeSupported(typesResource.data?.types, typesLoading);
  const stepNumbers = isNonSteam ? minecraftWizardSteps(boundTarget) : deployWizardSteps(boundTarget);

  const activeNodeId = boundTarget ? boundNodeId : nodeId;
  activeNodeIdRef.current = activeNodeId;
  const selectedNode = boundTarget ? boundNode : nodes.find((node) => node.id === nodeId);

  // Steam 资源只在当前类型是 Steam 时读取；目录选项三种类型共用同一份节点设置
  const steamEnabled = !isMinecraft && !isBedrock;
  const nodeData = useNodeDeployData(activeNodeId, catalogSignal, steamEnabled, contextKey);
  const minecraftEnv = useMinecraftEnvironment(isMinecraft ? activeNodeId : '');
  const bedrockEnv = useBedrockEnvironment(isBedrock ? activeNodeId : '');
  const probeTracker = useSteamOperation(gameDeploymentsApi.operation, true);
  const probeOperation = probeTracker.operation;

  const effectiveAccountId = resolveSelectedAccountId(nodeData.accounts, selectedAccountId);
  const effectiveAccount = (nodeData.accounts?.accounts ?? []).find(
    (item) => item.accountId === effectiveAccountId,
  );

  const catalogReady = nodeData.catalog?.ready === true;
  const nativeConfirmRequired =
    !isNonSteam &&
    typeId === 'steam' &&
    steamSupported &&
    nativeFallbackConfirmRequired(nodeData.catalog, nodeData.runtime, selectedNode?.os);
  // 只有本次读取成功且回执编号匹配时才可信：刷新中/失败不沿用上一次成功
  const minecraftReady = minecraftEnvironmentTrusted(
    minecraftEnv.environment,
    minecraftEnv.phase,
    activeNodeId,
  );
  const bedrockReady = bedrockEnvironmentTrusted(
    bedrockEnv.environment,
    bedrockEnv.phase,
    activeNodeId,
  ) && bedrockEnvironmentRunnable(bedrockEnv.environment);
  const targetReady = isMinecraft ? minecraftReady : isBedrock ? bedrockReady : catalogReady;
  const envView = environmentCheckView(nodeData.catalog, nodeData.catalogPhase, nodeData.catalogError);
  const minecraftEnvView = minecraftEnvironmentView(
    minecraftEnv.environment,
    minecraftEnv.phase,
    minecraftEnv.error,
  );
  const bedrockEnvView = bedrockEnvironmentView(
    bedrockEnv.environment,
    bedrockEnv.phase,
    bedrockEnv.error,
  );

  const nodeSelected = activeNodeId !== '' && (selectedNode !== undefined || boundTarget);
  const typeStepReady = isMinecraft
    ? !typesLoading && minecraftSupported
    : isBedrock
      ? !typesLoading && bedrockSupported
      : canProceedFromTypeStep(typeId, steamSupported, typesLoading);
  const canNextFromType =
    typeStepReady &&
    (!boundTarget ||
      (targetBlockers.length === 0 &&
        selectedNode !== undefined &&
        (targetReady || nativeConfirmRequired)));
  const canNextFromNode = isNonSteam
    ? typeStepReady && nodeSelected && targetReady
    : canProceedFromNodeStep({
          typeId,
          steamSupported,
          typesLoading,
          nodeSelected,
          catalogReady,
        }) ||
        (typeStepReady && nodeSelected && nativeConfirmRequired);
  const canNextFromAccount = canProceedFromAccountStep(
    loginMode,
    nodeData.accounts,
    effectiveAccountId,
  );

  // 单节点时可见步骤是 0（类型+环境）→ 3（服务器/游戏）；多节点多一步目标节点
  const maxReachable = useMemo<DeployWizardStep>(() => {
    if (isNonSteam) {
      if (!canNextFromType) {
        return 0;
      }
      return boundTarget ? 3 : canNextFromNode ? 3 : 1;
    }
    return boundTarget
      ? !canNextFromType || !targetReady
        ? 0
        : canProceedFromAccountStep(loginMode, nodeData.accounts, effectiveAccountId)
          ? 3
          : 2
      : maxReachableDeployStep({
          typeId,
          steamSupported,
          typesLoading,
          nodeSelected,
          catalogReady,
          loginMode,
          accounts: nodeData.accounts,
          selectedAccountId: effectiveAccountId,
        });
  }, [
    boundTarget,
    canNextFromNode,
    canNextFromType,
    catalogReady,
    effectiveAccountId,
    isNonSteam,
    loginMode,
    nodeData.accounts,
    nodeSelected,
    steamSupported,
    targetReady,
    typeId,
    typesLoading,
  ]);

  const nativeConfirmKey = `${contextKey}|${activeNodeId}`;

  // 换节点、换模式或目标上下文变化：关闭确认窗并丢弃未完成的原生确认结果
  useEffect(() => {
    nativeConfirmScopeRef.current = '';
    setNativeConfirmOpen(false);
    setNativeConfirmBusy(false);
    setNativeConfirmError(null);
  }, [nativeConfirmKey]);
  const maxReachableIndex = visibleStepIndex(stepNumbers, maxReachable);

  // 后端类型列表加载后若当前 typeId 不在列表中，回落到第一个可用类型
  useEffect(() => {
    if (types.length === 0) {
      return;
    }
    if (!types.some((item) => item.id === typeId)) {
      setTypeId(types[0].id);
      setStep(0);
    }
  }, [types, typeId]);

  // 按操作编号查询默认跟随当前部署类型；Bedrock 与 Java 共用原操作查询接口
  useEffect(() => {
    setLookupEngine(isMinecraft ? 'minecraft' : isBedrock ? 'bedrock' : 'steam');
  }, [isBedrock, isMinecraft]);

  // 以有效上下文签名驱动：模式/目标/预览或登记状态变化时回到预检或目标步骤，
  // 清掉节点专属选择与旧目标草稿；已提交操作仍按原编号跟踪，不重发。
  useEffect(() => {
    if (
      nodeMode.view === undefined ||
      nodeMode.nodesPhase === 'loading' ||
      nodeMode.nodesPhase === 'idle'
    ) {
      return;
    }
    const previousKey = appliedContextRef.current;
    appliedContextRef.current = contextKey;
    if (previousKey === null) {
      // 上下文首次可读前已选了别的节点：单节点以绑定目标为准，清掉旧目标草稿
      if (boundTarget && nodeId !== '' && nodeId !== boundNodeId) {
        setNodeId('');
      }
      return;
    }
    if (previousKey === contextKey) {
      return;
    }
    setLoginMode('anonymous');
    setSelectedAccountId('');
    setNodeId('');
    setStep(boundTarget ? 0 : 1);
    setTargetNotice(
      '节点模式或目标上下文已变化：已回到预检/目标步骤，类型、账号与目标选择需要重新复核；已提交操作仍按原编号保留，不会重发。',
    );
  }, [boundNodeId, boundTarget, contextKey, nodeId, nodeMode.nodesPhase, nodeMode.view]);

  // 单节点隐藏目标步骤：Steam 从类型直接到账户，Minecraft Java/Bedrock 直接到服务器与目录
  useEffect(() => {
    if (boundTarget && step === 1) {
      setStep(isNonSteam ? 3 : 2);
    }
  }, [boundTarget, isNonSteam, step]);

  // 退出单节点/预览后没有显式节点：回到目标步骤，避免停在没有目标的后续阶段
  useEffect(() => {
    if (!boundTarget && nodeId === '' && step > 1) {
      setStep(1);
    }
  }, [boundTarget, nodeId, step]);

  // 所选节点刚被移除时，退回到目标节点步骤（单节点回到类型/环境），不继续展示旧节点的结果
  useEffect(() => {
    if (boundTarget) {
      if (selectedNode === undefined && step !== 0) {
        setStep(0);
      }
      return;
    }
    if (nodesResource.data !== undefined && nodeId !== '' && selectedNode === undefined && step > 1) {
      setStep(1);
    }
  }, [boundTarget, nodesResource.data, nodeId, selectedNode, step]);

  const nodeNameOf = useCallback(
    (id: string) => {
      const found = nodes.find((node) => node.id === id);
      return found?.name ?? id;
    },
    [nodes],
  );

  const trackOperation = useCallback(
    (operation: DeployOperationView, title: string, nodeName: string, engine: DeployEngine) => {
      setTracked((previous) => {
        const rest = previous.filter((item) => item.operation.operationId !== operation.operationId);
        return [{ operation, title, nodeName, engine }, ...rest].slice(0, MAX_TRACKED);
      });
    },
    [],
  );

  const showNotice = useCallback(
    (tone: NoticeTone, text: string) => setNotice({ tone, text }),
    [],
  );

  const handleProbeSubmitted = (operation: SteamOperation) => {
    if (selectedNode === undefined) {
      return;
    }
    setProbeTitle('环境探测');
    setProbeNodeName(selectedNode.name);
    probeTracker.track(operation);
    setNotice({ tone: 'info', text: '环境探测已受理；页面会继续查询原操作，重发需手动操作。' });
  };

  /** 探测提交前的目标核对：目标已变化时不接受旧工作区发起的探测 */
  const verifyProbeContext = async (expectedNodeId: string) => {
    if (nodeMode.target.source !== undefined && nodeMode.target.nodeId !== expectedNodeId) {
      return {
        ok: false,
        reason: '目标节点已变化；本次没有提交环境探测，请在当前目标下重新操作。',
      };
    }
    return nodeMode.verifyTargetContext(contextKey);
  };

  /** Minecraft 提交前的上下文核对：与草稿依据的指纹比较，不在点击时换目标 */
  const verifyMinecraftContext = useCallback(async () => {
    const expected = appliedContextRef.current;
    if (expected === null) {
      return { ok: false, reason: '尚未读取节点模式与目标；本次没有提交，请刷新后重试。' };
    }
    return nodeMode.verifyTargetContext(expected);
  }, [nodeMode]);

  /** Bedrock 提交前同时核对页面当前目标，避免切节点后旧草稿仍发出 POST */
  const verifyBedrockContext = useCallback(
    async (expectedNodeId: string) => {
      if (activeNodeIdRef.current !== expectedNodeId) {
        return {
          ok: false,
          reason: '目标节点已变化；本次没有提交 Bedrock 部署，请在当前目标下重新核对环境与稳定版后提交。',
        };
      }
      return verifyMinecraftContext();
    },
    [verifyMinecraftContext],
  );

  const handleSwitchNode = (next: string) => {
    if (boundTarget) {
      return;
    }
    setNotice(null);
    setNodeId(next);
    // 切换节点必须清空节点专属账号选择，避免把旧节点的账号带到新节点
    setLoginMode('anonymous');
    setSelectedAccountId('');
  };

  const handleSelectType = (next: string) => {
    if (next === typeId) {
      return;
    }
    // 换类型等于换部署能力：回到类型步骤，丢弃另一个类型的提交草稿与账号选择
    setTypeId(next);
    setNotice(null);
    setLoginMode('anonymous');
    setSelectedAccountId('');
    setStep(0);
  };

  // 探测完成：只有仍是当前节点时才自动重读预检，避免把旧节点结果带进新节点
  useEffect(() => {
    if (probeOperation === undefined || probeOperation.action !== 'probe') {
      return;
    }
    if (!operationPhaseMeta(probeOperation.phase).success) {
      return;
    }
    if (handledProbeRef.current.has(probeOperation.operationId)) {
      return;
    }
    handledProbeRef.current.add(probeOperation.operationId);
    if (probeOperation.nodeId === activeNodeId) {
      setCatalogSignal((value) => value + 1);
      setNotice({ tone: 'success', text: '环境探测已完成，已重新读取该节点预检结果。' });
    }
  }, [probeOperation, activeNodeId]);

  // 目标上下文、节点或部署类型变化时收起「交给 AI 部署」弹窗；已提交操作仍按原编号保留
  useEffect(() => {
    setAiHandoffOpen(false);
  }, [contextKey, activeNodeId, typeId]);

  const handleStepSelect = (visibleIndex: number) => {
    const internal = stepNumbers[visibleIndex];
    if (internal === undefined || visibleIndex > maxReachableIndex) {
      return;
    }
    // 从后续步骤返回类型/环境入口，视为重新选择部署方式：清除原生确认并按默认方式检测
    if (step > internal && internal <= (boundTarget ? 0 : 1)) {
      nodeData.resetNative();
    }
    setStep(internal as DeployWizardStep);
  };

  const readOperation = (engine: DeployEngine) =>
    engine === 'minecraft' || engine === 'bedrock'
      ? gameDeploymentsApi.minecraftOperation
      : gameDeploymentsApi.operation;

  const lookupOperation = async () => {
    const id = lookupValue.trim();
    if (id === '' || lookupBusy) {
      return;
    }
    setLookupBusy(true);
    setNotice(null);
    try {
      const operation: DeployOperationView = await readOperation(lookupEngine)(id);
      trackOperation(
        operation,
        '按编号查询',
        nodeNameOf(operation.nodeId),
        lookupEngine,
      );
      setLookupValue('');
      const engineLabel =
        lookupEngine === 'minecraft'
          ? 'Minecraft Java'
          : lookupEngine === 'bedrock'
            ? 'Minecraft Bedrock'
            : 'Steam';
      setNotice({
        tone: 'success',
        text: `已读取操作 ${operation.operationId} 的最新回执（${engineLabel}）。`,
      });
    } catch (error: unknown) {
      setNotice({
        tone: 'danger',
        text: `读取操作 ${id} 失败：${messageOf(error)}。请确认操作类型是否选对；认证或删除 Steam 账号的操作请到节点账号区查看。`,
      });
    } finally {
      setLookupBusy(false);
    }
  };

  const handleMinecraftSubmitted = (
    operation: MinecraftOperation,
    context: { instanceName: string; nodeName: string },
  ) => {
    trackOperation(operation, context.instanceName, context.nodeName, 'minecraft');
    // 202 只是 HTTP 受理：回执阶段可能是失败、已取消或需核查，按真实阶段提示
    const view = minecraftSubmitNotice(operation, context.instanceName);
    setNotice({ tone: view.tone, text: view.text });
  };

  /** 受理回执不明：把原编号放进「已提交操作」只读核对，不换新号重发 */
  const handleMinecraftUncertain = (
    operation: MinecraftOperation,
    context: { instanceName: string; nodeName: string },
  ) => {
    trackOperation(operation, `${context.instanceName}（结果未确认）`, context.nodeName, 'minecraft');
    setNotice({
      tone: 'warning',
      text: `Minecraft 部署受理回执未确认：已按原操作编号 ${operation.operationId} 加入「已提交操作」，请在异步任务与实例列表核对；不要用新编号重发。`,
    });
  };

  const handleBedrockSubmitted = (
    operation: MinecraftOperation,
    context: { instanceName: string; nodeName: string },
  ) => {
    trackOperation(operation, context.instanceName, context.nodeName, 'bedrock');
    const view = bedrockSubmitNotice(operation, context.instanceName);
    setNotice({ tone: view.tone, text: view.text });
  };

  /** Bedrock 受理回执不明：原编号交给只读操作卡，不换号重发 */
  const handleBedrockUncertain = (
    operation: MinecraftOperation,
    context: { instanceName: string; nodeName: string },
  ) => {
    trackOperation(operation, `${context.instanceName}（结果未确认）`, context.nodeName, 'bedrock');
    setNotice({
      tone: 'warning',
      text: `Minecraft Bedrock 部署受理回执未确认：已按原操作编号 ${operation.operationId} 加入「已提交操作」，请在异步任务与实例列表核对；不要用新编号重发。`,
    });
  };

  const activeOpsCount = (probeOperation === undefined ? 0 : 1) + tracked.length;
  const selectedTypeLabel =
    types.find((item) => item.id === typeId)?.label ??
    (isBedrock ? 'Minecraft Bedrock' : isMinecraft ? 'Minecraft Java' : 'Steam');
  const selectedEnvView = isBedrock ? bedrockEnvView : isMinecraft ? minecraftEnvView : envView;

  // 「交给 AI 部署」的入口快照：只用当前节点、当前类型已读到的有限结论；读不到就如实标为检测中/失败
  const aiEnvironment: DeployEnvironmentInput = isMinecraft
    ? {
        status: minecraftEnvView.status,
        label: minecraftEnvView.label,
        summary: minecraftEnvView.description,
        blockers: (minecraftEnv.environment?.blockers ?? []).map(blockerText).filter((item) => item !== ''),
        platform: minecraftEnv.environment?.platform,
      }
    : isBedrock
      ? {
          status: bedrockEnvView.status,
          label: bedrockEnvView.label,
          summary: bedrockEnvView.description,
          blockers: (bedrockEnv.environment?.blockers ?? []).map(blockerText).filter((item) => item !== ''),
          platform: bedrockEnv.environment?.platform,
        }
      : {
          status: envView.status,
          label: envView.label,
          summary: envView.description,
          blockers: (nodeData.catalog?.blockers ?? []).map(blockerText).filter((item) => item !== ''),
          warnings: (nodeData.catalog?.warnings ?? []).map(blockerText).filter((item) => item !== ''),
          runtime: nodeData.runtime ?? nodeData.catalog?.runtime,
          platform: nodeData.catalog?.platform,
        };
  // 只要求「类型已就绪 + 目标节点明确」；环境未就绪也可以交给 AI，由助手先处理阻塞项
  const aiHandoffNodeReady = selectedNode !== undefined && activeNodeId !== '';
  const aiHandoffAvailable = typeStepReady && aiHandoffNodeReady;
  const aiHandoffReason =
    !aiHandoffNodeReady
      ? '请先选择明确的目标节点'
      : !typeStepReady
        ? typesLoading
          ? '正在读取部署类型，稍后再试'
          : '当前部署类型不可用或尚未就绪'
        : undefined;
  const aiHandoffEntry = {
    onClick: () => setAiHandoffOpen(true),
    disabled: !aiHandoffAvailable,
    ...(aiHandoffReason === undefined ? {} : { reason: aiHandoffReason }),
  };

  const targetStepDesc =
    selectedNode === undefined
      ? '选择节点并检测环境'
      : `${selectedNode.name} · ${selectedEnvView.label}`;

  const steamNodeStepStatus =
    step > 1 && catalogReady
      ? 'finish'
      : step === 1
        ? envView.status === 'error'
          ? 'error'
          : envView.status === 'notReady'
            ? 'warning'
            : 'process'
        : catalogReady
          ? 'finish'
          : 'wait';

  const nonSteamNodeStepStatus =
    step > 1 && targetReady
      ? 'finish'
      : step === 1
        ? selectedEnvView.status === 'error'
          ? 'error'
          : selectedEnvView.status === 'notReady'
            ? 'warning'
            : 'process'
        : targetReady
          ? 'finish'
          : 'wait';

  const accountStepDesc =
    !canNextFromNode
      ? '匿名或绑定账号'
      : loginMode === 'anonymous'
        ? '匿名登录'
        : effectiveAccount !== undefined
          ? `绑定 · ${effectiveAccount.loginName}`
          : '待选择绑定账号';

  const gamesStepDesc =
    catalogReady && nodeData.catalog !== undefined
      ? `可部署 ${nodeData.catalog.games.length} 款游戏`
      : '浏览并部署游戏';

  const minecraftStepDesc = minecraftReady
    ? '环境就绪，填写并提交'
    : step === 3
      ? '等待环境检测就绪'
      : '版本、目录与服务端选项';

  const bedrockStepDesc = bedrockReady
    ? '环境就绪，填写并提交'
    : step === 3
      ? '等待环境检测就绪'
      : '稳定版、目录与 Bedrock 设置';

  const refreshAll = () => {
    nodesResource.reload();
    typesResource.reload();
    if (selectedNode !== undefined) {
      if (isMinecraft) {
        minecraftEnv.reload();
      } else if (isBedrock) {
        // 同时重读共享目录选项，外部更换文件授权代次后需重新选择目录才能提交
        bedrockEnv.reload();
        nodeData.reloadAll();
      } else {
        nodeData.reloadAll();
      }
    }
  };
  const refreshAllRef = useRef(refreshAll);
  refreshAllRef.current = refreshAll;

  // 任务中心解除占用后只读刷新当前部署工作区的节点、环境与目录选项
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const onReleased = () => refreshAllRef.current();
    window.addEventListener(TASKS_RELEASED_EVENT, onReleased);
    return () => window.removeEventListener(TASKS_RELEASED_EVENT, onReleased);
  }, []);

  const minecraftEnvironmentPanel =
    selectedNode === undefined ? null : (
      <MinecraftEnvironmentPanel
        key={selectedNode.id}
        node={selectedNode}
        environment={minecraftEnv.environment}
        phase={minecraftEnv.phase}
        error={minecraftEnv.error}
        options={nodeData.options}
        onReload={minecraftEnv.reload}
        onNavigate={onNavigate}
      />
    );

  const bedrockEnvironmentPanel =
    selectedNode === undefined ? null : (
      <BedrockEnvironmentPanel
        key={`bedrock:${selectedNode.id}`}
        node={selectedNode}
        environment={bedrockEnv.environment}
        phase={bedrockEnv.phase}
        error={bedrockEnv.error}
        options={nodeData.options}
        onReload={() => {
          bedrockEnv.reload();
          nodeData.reloadAll();
        }}
        onNavigate={onNavigate}
        onOpenEnvironment={onOpenEnvironment}
      />
    );

  const activeEnvironmentPanel = isBedrock ? bedrockEnvironmentPanel : minecraftEnvironmentPanel;

  const steamNodeWorkspace =
    selectedNode === undefined ? undefined : (
      <NodeWorkspace
        key={selectedNode.id}
        node={selectedNode}
        catalog={nodeData.catalog}
        catalogPhase={nodeData.catalogPhase}
        catalogError={nodeData.catalogError}
        options={nodeData.options}
        steamSupported={steamSupported}
        typesLoading={typesLoading}
        runtime={nodeData.runtime}
        onReload={nodeData.reloadCatalogAndOptions}
        onResetRuntime={nodeData.runtimeConfirmed ? nodeData.resetNative : undefined}
        onNavigate={onNavigate}
        onOpenEnvironment={onOpenEnvironment}
        onNotice={showNotice}
        onProbeSubmitted={handleProbeSubmitted}
        onBeforeSubmit={() => verifyProbeContext(selectedNode.id)}
      />
    );

  const cancelNativeConfirm = () => {
    if (nativeConfirmBusy) {
      return;
    }
    nativeConfirmScopeRef.current = '';
    setNativeConfirmOpen(false);
    setNativeConfirmError(null);
  };

  /** 返回环境/类型步骤即退出本次原生确认，便于 Docker 可用后重走默认流程 */
  const handleReturnToEnvironment = () => {
    nodeData.resetNative();
    setStep(boundTarget ? 0 : 1);
  };

  const openNativeConfirm = () => {
    nativeConfirmScopeRef.current = `${contextKey}|${activeNodeId}`;
    setNativeConfirmError(null);
    setNativeConfirmOpen(true);
  };

  /** Steam 节点步骤的唯一前进入口：先处理原生回落确认，环境未就绪时不允许越级 */
  const advanceFromSteamNodeStep = () => {
    if (nativeConfirmRequired) {
      openNativeConfirm();
      return;
    }
    if (!catalogReady) {
      return;
    }
    setStep(2);
  };

  const confirmNativeAndContinue = async () => {
    if (nativeConfirmBusy) {
      return;
    }
    const expectedKey = `${contextKey}|${activeNodeId}`;
    if (nativeConfirmScopeRef.current !== expectedKey) {
      return;
    }
    setNativeConfirmBusy(true);
    setNativeConfirmError(null);
    const check = await nodeMode.verifyTargetContext(contextKey);
    if (nativeConfirmScopeRef.current !== expectedKey) {
      return;
    }
    if (!check.ok) {
      setNativeConfirmBusy(false);
      setNativeConfirmError(
        check.reason ?? '核对当前节点模式与目标失败，本次没有复查原生环境，请刷新后重试。',
      );
      return;
    }
    const result = await nodeData.confirmNative();
    if (nativeConfirmScopeRef.current !== expectedKey) {
      return;
    }
    setNativeConfirmBusy(false);
    if (result.ok) {
      nativeConfirmScopeRef.current = '';
      setNativeConfirmOpen(false);
      if (result.catalog?.ready === true) {
        setStep(2);
      } else {
        setNotice({
          tone: 'info',
          text: '已确认改用 Linux 原生运行，并已重新检查当前节点；请按环境检测提示完成 SteamCMD 安装、配置或探测后再继续。',
        });
      }
      return;
    }
    if (result.stale) {
      nativeConfirmScopeRef.current = '';
      setNativeConfirmOpen(false);
      return;
    }
    setNativeConfirmError(result.error ?? '原生环境复查失败，本次未切换运行方式。');
  };

  return (
    <>
      <GameBackdropLayer spec={backdropSpec} />
      <div
        className={[
          pageStyles.page,
          styles.deployPage,
          backdropSpec.kind === 'steam-wall' ? styles.deployWithBackdrop : '',
          isMinecraftTheme ? styles.deployMinecraft : '',
          isMinecraftTheme ? mcStyles.mcScope : '',
        ]
          .filter((name) => name !== '')
          .join(' ')}
        data-deploy-theme={isMinecraftTheme ? 'minecraft' : typeId === 'steam' ? 'steam' : 'default'}
      >
      <PageHeader
        title="游戏部署"
        guideId={
          isBedrock ? 'minecraft-bedrock-deploy' : isMinecraft ? 'minecraft-deploy' : 'steam-deploy'
        }
        guideLabel={
          isBedrock
            ? 'Minecraft Bedrock 部署指南'
            : isMinecraft
              ? 'Minecraft 部署指南'
              : 'Steam 部署指南'
        }
        description={
          isBedrock
            ? '部署 Minecraft Bedrock 服务端。'
            : isMinecraft
              ? '部署 Minecraft Java 服务端。'
              : '部署 Steam 游戏服务端。'
        }
        help={
          boundTarget
            ? '已绑定当前目标节点。提交后可在「已提交操作」按编号查看进度。'
            : '按步骤选择类型与目标节点。提交后可在「已提交操作」按编号查看进度。'
        }
        actions={
          <div className={pageStyles.actions}>
            {activeOpsCount > 0 ? (
              <Button
                onClick={() => operationsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              >
                已提交操作
                <Tag size="small" type="solid" color="blue" style={{ marginLeft: 6 }}>
                  {activeOpsCount}
                </Tag>
              </Button>
            ) : null}
            <Button
              icon={<IconRefresh />}
              loading={nodesResource.phase === 'loading' || typesResource.phase === 'loading'}
              onClick={refreshAll}
            >
              刷新状态
            </Button>
          </div>
        }
      />

      {notice === null ? null : (
        <ToastNotice
          type={notice.tone}
          theme="light"
          description={notice.text}
          onClose={() => setNotice(null)}
        />
      )}

      {targetNotice === null ? null : (
        <InlineNotice
          type="warning"
          title="目标已变化，请复核草稿"
          description={targetNotice}
          onClose={() => setTargetNotice(null)}
        />
      )}

      {boundTarget && targetBlockers.length > 0 ? (
        <InlineNotice
          type="danger"
          title="目标节点暂不可提交"
          description={targetBlockers.join(' ')}
        />
      ) : null}

      {!isNonSteam && steamSupported ? (
        // 面板级清单：不依赖节点可用，更新后只刷新当前节点的 Steam 清单与预检
        <SteamCatalogPanel onCatalogChanged={nodeData.reloadCatalog} />
      ) : null}

      <nav className={`${pageStyles.surfaceCard} ${styles.stepperCard}`} aria-label="游戏部署向导步骤">
        <Steps
          type="basic"
          size="small"
          current={visibleStepIndex(stepNumbers, step)}
          onChange={handleStepSelect}
          className={styles.stepsBar}
          aria-label="游戏部署步骤进度"
        >
          <Steps.Step
            title="选择部署类型"
            description={boundTarget ? `${selectedTypeLabel} · 自动绑定目标` : selectedTypeLabel}
            status={step > 0 ? 'finish' : 'process'}
          />
          {boundTarget ? null : (
            <Steps.Step
              title="目标节点与检测"
              description={targetStepDesc}
              status={isNonSteam ? nonSteamNodeStepStatus : steamNodeStepStatus}
              className={visibleStepIndex(stepNumbers, 1) > maxReachableIndex ? styles.stepLocked : undefined}
            />
          )}
          {isNonSteam ? null : (
            <Steps.Step
              title="选择 Steam 账户"
              description={accountStepDesc}
              status={step > 2 && canNextFromAccount ? 'finish' : step === 2 ? 'process' : 'wait'}
              className={visibleStepIndex(stepNumbers, 2) > maxReachableIndex ? styles.stepLocked : undefined}
            />
          )}
          <Steps.Step
            title={
              isBedrock
                ? 'Minecraft Bedrock 服务器与目录'
                : isMinecraft
                  ? 'Minecraft 服务器与目录'
                  : '可部署游戏'
            }
            description={
              isBedrock ? bedrockStepDesc : isMinecraft ? minecraftStepDesc : gamesStepDesc
            }
            status={step === 3 ? 'process' : 'wait'}
            className={visibleStepIndex(stepNumbers, 3) > maxReachableIndex ? styles.stepLocked : undefined}
          />
        </Steps>
      </nav>

      {step === 0 ? (
        <DeployStepType
          types={types}
          typesLoading={typesLoading}
          typesError={typesResource.error}
          selectedTypeId={typeId}
          canNext={canNextFromType}
          onSelectType={handleSelectType}
          onRetryTypes={() => typesResource.reload()}
          stepText={`第 1 步 / 共 ${stepNumbers.length} 步`}
          nextLabel={
            boundTarget
              ? isBedrock
                ? '下一步：Bedrock 服务器'
                : isMinecraft
                  ? '下一步：Minecraft 服务器'
                  : '下一步：选择 Steam 账户'
              : undefined
          }
          readyHint={
            nativeConfirmRequired
              ? '检测到 Linux Docker 环境告警，可继续；下一步需确认改用原生运行并复查环境'
              : isBedrock
                ? 'Minecraft Bedrock 环境已就绪，可继续填写稳定版、目录与设置'
                : isMinecraft
                  ? 'Minecraft 环境已就绪，可继续填写服务器与目录'
                  : '目标环境已就绪，可继续选择 Steam 账户'
          }
          blockedHint={
            isBedrock
              ? '需要目标节点 Minecraft Bedrock 环境检测就绪后才能继续'
              : isMinecraft
                ? '需要目标节点 Minecraft 环境检测就绪后才能继续'
                : '需要目标节点环境检测就绪后才能继续'
          }
          targetBound={boundTarget}
          targetNode={boundNode}
          targetBlockers={targetBlockers}
          boundEnvironment={isNonSteam ? activeEnvironmentPanel : steamNodeWorkspace}
          aiHandoff={boundTarget ? aiHandoffEntry : undefined}
          onNext={() => {
            if (!boundTarget) {
              setStep(1);
            } else if (isNonSteam) {
              setStep(3);
            } else {
              advanceFromSteamNodeStep();
            }
          }}
        />
      ) : null}

      {step === 1 && !boundTarget ? (
        <DeployStepNode
          nodes={nodes}
          nodesPhase={nodesResource.phase}
          nodesError={nodesResource.error}
          selectedNodeId={nodeId}
          selectedNode={selectedNode}
          canNext={canNextFromNode}
          onSelectNode={handleSwitchNode}
          onReloadNodes={() => nodesResource.reload()}
          onBack={() => {
            nodeData.resetNative();
            setStep(0);
          }}
          onNext={() => {
            if (isNonSteam) {
              setStep(3);
            } else {
              advanceFromSteamNodeStep();
            }
          }}
          environment={isNonSteam ? activeEnvironmentPanel : undefined}
          aiHandoff={aiHandoffEntry}
          subtitle={
            isBedrock
              ? 'Minecraft Bedrock 环境、独立空目录与服务器设置均绑定所选节点；选定节点后读取该节点的平台、可用运行方式、Docker 镜像与联网状态。'
              : isMinecraft
                ? 'Minecraft 环境、目录与服务器选项均绑定所选节点；选定节点后读取该节点的平台、原生 Runner 与联网状态。'
                : undefined
          }
          stepText={`第 2 步 / 共 ${stepNumbers.length} 步`}
          nextLabel={
            isBedrock
              ? '下一步：Bedrock 服务器'
              : isMinecraft
                ? '下一步：Minecraft 服务器'
                : '下一步：选择 Steam 账户'
          }
          readyHint={
            nativeConfirmRequired
              ? '检测到 Linux Docker 环境告警，可继续；下一步需确认改用原生运行并复查环境'
              : isBedrock
                ? 'Minecraft Bedrock 环境已就绪，可继续填写稳定版、目录与设置'
                : isMinecraft
                  ? 'Minecraft 环境已就绪，可继续填写服务器与目录'
                  : '环境检测已就绪，可继续选择 Steam 账户'
          }
          blockedHint={
            isBedrock
              ? '需要目标节点 Minecraft Bedrock 环境检测就绪后才能继续'
              : isMinecraft
                ? '需要目标节点 Minecraft 环境检测就绪后才能继续'
                : '环境检测未就绪，需检测就绪后才可进入下一步'
          }
          catalog={nodeData.catalog}
          catalogPhase={nodeData.catalogPhase}
          catalogError={nodeData.catalogError}
          options={nodeData.options}
          steamSupported={steamSupported}
          typesLoading={typesLoading}
          runtime={nodeData.runtime}
          onResetRuntime={nodeData.runtimeConfirmed ? nodeData.resetNative : undefined}
          onReloadCatalog={nodeData.reloadCatalogAndOptions}
          onNavigate={onNavigate}
          onOpenEnvironment={onOpenEnvironment}
          onNotice={showNotice}
          onProbeSubmitted={handleProbeSubmitted}
          onBeforeProbe={() => verifyProbeContext(selectedNode?.id ?? nodeId)}
        />
      ) : null}

      {step === 2 && !isNonSteam && selectedNode !== undefined && nodeData.catalog !== undefined ? (
        <DeployStepAccount
          node={selectedNode}
          catalog={nodeData.catalog}
          runtime={nodeData.runtime}
          accounts={nodeData.accounts}
          accountsPhase={nodeData.accountsPhase}
          accountsError={nodeData.accountsError}
          loginMode={loginMode}
          selectedAccountId={effectiveAccountId}
          canNext={canNextFromNode && canNextFromAccount}
          onSelectLoginMode={(mode) => {
            setLoginMode(mode);
            if (mode === 'account' && effectiveAccountId !== '') {
              setSelectedAccountId(effectiveAccountId);
            }
          }}
          onSelectAccount={(accountId) => setSelectedAccountId(accountId)}
          onReloadAccounts={nodeData.reloadAccounts}
          onNotice={showNotice}
          stepText={`第 ${visibleStepIndex(stepNumbers, 2) + 1} 步 / 共 ${stepNumbers.length} 步`}
          backLabel={boundTarget ? '上一步：类型与环境检测' : undefined}
          onBack={handleReturnToEnvironment}
          onNext={() => setStep(3)}
        />
      ) : null}

      {step === 3 && !isNonSteam && selectedNode !== undefined ? (
        <DeployStepGames
          node={selectedNode}
          catalog={nodeData.catalog}
          runtime={nodeData.runtime}
          catalogPhase={nodeData.catalogPhase}
          catalogError={nodeData.catalogError}
          options={nodeData.options}
          accounts={nodeData.accounts}
          steamSupported={steamSupported}
          typesLoading={typesLoading}
          typeId={typeId}
          loginMode={loginMode}
          selectedAccountId={effectiveAccountId}
          targetBound={boundTarget}
          onJumpStep={(target) => {
            const internal = boundTarget && target === 1 ? 0 : target;
            if (visibleStepIndex(stepNumbers, internal) <= maxReachableIndex) {
              if (step > internal && internal <= (boundTarget ? 0 : 1)) {
                nodeData.resetNative();
              }
              setStep(internal as DeployWizardStep);
            }
          }}
          onReloadAll={nodeData.reloadAll}
          onReloadCatalog={nodeData.reloadCatalog}
          onDeploySubmitted={(operation, context) => {
            trackOperation(operation, context.gameName, context.nodeName, 'steam');
            setNotice({
              tone: 'success',
              text: `已受理「${context.gameName}」部署；完成前可在下方「已提交操作」按原编号查看进度，关闭页面后任务继续运行。`,
            });
          }}
        />
      ) : null}

      {step === 3 && isMinecraft && selectedNode !== undefined ? (
        <MinecraftServerStep
          key={`${selectedNode.id}`}
          node={selectedNode}
          environment={minecraftEnv.environment}
          environmentPhase={minecraftEnv.phase}
          environmentError={minecraftEnv.error}
          options={nodeData.options}
          typeSupported={minecraftSupported}
          typesLoading={typesLoading}
          stepText={`第 ${visibleStepIndex(stepNumbers, 3) + 1} 步 / 共 ${stepNumbers.length} 步`}
          backLabel={boundTarget ? '上一步：类型与环境检测' : '上一步：目标节点与环境'}
          onBack={() => setStep(boundTarget ? 0 : 1)}
          onSubmitted={handleMinecraftSubmitted}
          onUncertain={handleMinecraftUncertain}
          onBeforeSubmit={verifyMinecraftContext}
        />
      ) : null}

      {step === 3 && isBedrock && selectedNode !== undefined ? (
        <BedrockServerStep
          key={`bedrock:${selectedNode.id}`}
          node={selectedNode}
          environment={bedrockEnv.environment}
          environmentPhase={bedrockEnv.phase}
          environmentError={bedrockEnv.error}
          options={nodeData.options}
          optionsPhase={nodeData.optionsPhase}
          typeSupported={bedrockSupported}
          typesLoading={typesLoading}
          stepText={`第 ${visibleStepIndex(stepNumbers, 3) + 1} 步 / 共 ${stepNumbers.length} 步`}
          backLabel={boundTarget ? '上一步：类型与环境检测' : '上一步：目标节点与环境'}
          onBack={() => setStep(boundTarget ? 0 : 1)}
          onSubmitted={handleBedrockSubmitted}
          onUncertain={handleBedrockUncertain}
          onBeforeSubmit={verifyBedrockContext}
          onOpenEnvironment={onOpenEnvironment}
          onReloadEnvironment={() => {
            bedrockEnv.reload();
            nodeData.reloadAll();
          }}
        />
      ) : null}

      <section
        ref={operationsRef}
        className={pageStyles.surfaceCard}
        aria-label="已提交的部署操作"
      >
        <div className={pageStyles.surfaceHead}>
          <div className={styles.sectionTitleGroup}>
            <h2 className={pageStyles.surfaceTitle}>已提交操作</h2>
            {activeOpsCount === 0 ? null : (
              <Tag size="small" type="light" color="blue">
                {activeOpsCount} 条记录
              </Tag>
            )}
          </div>
          <span className={pageStyles.fieldDesc}>
            按原操作编号只读查询；切换步骤、类型或节点不会取消、迁移或重放。刷新页面后可按编号恢复查看。
          </span>
        </div>

        <div className={styles.lookupRow}>
          <Select
            style={{ width: 184 }}
            dropdownClassName={isMinecraftTheme ? mcStyles.mcDropdown : undefined}
            value={lookupEngine}
            aria-label="按操作编号查询的部署类型"
            optionList={[
              { value: 'steam', label: 'Steam 部署' },
              { value: 'minecraft', label: 'Minecraft Java' },
              { value: 'bedrock', label: 'Minecraft Bedrock' },
            ]}
            onChange={(next) =>
              setLookupEngine(
                next === 'minecraft' ? 'minecraft' : next === 'bedrock' ? 'bedrock' : 'steam',
              )
            }
          />
          <Input
            prefix={<IconSearch />}
            value={lookupValue}
            placeholder="按操作编号查询（例如刚提交但页面已刷新的操作）"
            aria-label="按操作编号查询部署操作"
            onChange={setLookupValue}
            onEnterPress={() => void lookupOperation()}
            className={pageStyles.mono}
          />
          <Button
            loading={lookupBusy}
            disabled={lookupValue.trim() === ''}
            onClick={() => void lookupOperation()}
          >
            查询
          </Button>
        </div>

        {probeOperation === undefined ? null : (
          <OperationCard
            title={probeTitle === '' ? '环境探测' : probeTitle}
            nodeName={probeNodeName === '' ? nodeNameOf(probeOperation.nodeId) : probeNodeName}
            operation={probeOperation}
            read={gameDeploymentsApi.operation}
            active
            engine="steam"
            onNavigateTasks={() => onNavigate('tasks')}
          />
        )}

        {tracked.map((item) => (
          <OperationCard
            key={item.operation.operationId}
            title={item.title}
            nodeName={item.nodeName}
            operation={item.operation}
            read={readOperation(item.engine)}
            active
            engine={item.engine}
            actionLabel={
              item.engine === 'bedrock'
                ? 'Minecraft Bedrock 部署'
                : item.engine === 'minecraft'
                  ? 'Minecraft 安装'
                  : undefined
            }
            onOpenInstance={onOpenInstance}
            onOpenTemplate={onOpenTemplate}
            onNavigateTasks={() => onNavigate('tasks')}
            onRemove={() =>
              setTracked((previous) =>
                previous.filter((entry) => entry.operation.operationId !== item.operation.operationId),
              )
            }
          />
        ))}

        {probeOperation === undefined && tracked.length === 0 ? (
          <p className={pageStyles.fieldDesc}>
            还没有提交过部署操作。提交 Steam 游戏部署、Minecraft Java/Bedrock 部署或环境探测后，会在这里按原编号实时展示阶段、任务号与进度。
          </p>
        ) : null}
      </section>

      <NativeFallbackDialog
        visible={nativeConfirmOpen}
        nodeName={selectedNode?.name ?? ''}
        warnings={nodeData.catalog?.warnings ?? []}
        busy={nativeConfirmBusy}
        error={nativeConfirmError}
        onCancel={cancelNativeConfirm}
        onConfirm={() => void confirmNativeAndContinue()}
      />
      <DeployAiHandoffDialog
        visible={aiHandoffOpen}
        onClose={() => setAiHandoffOpen(false)}
        nodeMode={boundTarget ? 'single' : 'multi'}
        node={
          selectedNode === undefined
            ? null
            : {
                id: selectedNode.id,
                name: selectedNode.name,
                os: selectedNode.os,
                blockers: boundTarget ? targetBlockers : [],
              }
        }
        gameType={typeId}
        gameLabel={selectedTypeLabel}
        environment={aiEnvironment}
      />
      </div>
    </>
  );
}
