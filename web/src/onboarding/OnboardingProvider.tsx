import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { environmentsApi, type NodeEnvironments } from '../api/environments';
import {
  gameDeploymentsApi,
  type MinecraftEnvironment,
  type SteamDeploymentCatalog,
} from '../api/gameDeployments';
import { instancesApi } from '../api/instances';
import { nodesApi, type NodePluginInventory, type NodeRecord } from '../api/nodes';
import { isAbortError } from '../api/requestAbort';
import { messageOf } from '../lib/format';
import type { PanelRoute } from '../routes';
import { useNodeMode } from '../state/nodeMode/NodeModeProvider';
import {
  clearAutoPrompted,
  deriveInstallableEnvironments,
  evaluateOnboardingOverview,
  inspectNodePlugins,
  markAutoPrompted,
  parseWizardStep,
  shouldAutoOpenOnboarding,
  type NodeEnvironmentPlan,
  type NodePluginCapabilityReport,
  type OnboardingOverviewStatus,
  type OnboardingStorageLike,
  type WizardStepId,
} from './model';
import {
  PREVIEW_SCENARIOS,
  isPreviewScenario,
  type OnboardingPreviewFixture,
  type OnboardingPreviewScenario,
} from './previewFixtures';

export interface DeployHandoffPreset {
  typeId: 'steam' | 'minecraft';
  nodeId: string;
}

export interface OnboardingSubmittedDeploy {
  operationId: string;
  gameName: string;
  nodeName: string;
  engine: 'steam' | 'minecraft';
}

interface OnboardingContextValue {
  isAdmin: boolean;
  /** 是否已完成初始数据加载（节点 + 实例总数） */
  dataReady: boolean;
  wizardOpen: boolean;
  step: WizardStepId;
  /** 概览「初始配置」卡片是否可见（全部配置完毕后自动隐藏；控制台预览可强制显示） */
  cardVisible: boolean;
  previewFixture: OnboardingPreviewFixture | null;
  /** 当前展示用的节点列表（真实节点或预览夹具） */
  nodes: NodeRecord[];
  nodesLoading: boolean;
  nodesError?: string;
  instancesCount: number;
  /** 当前向导聚焦的节点 ID */
  activeNodeId: string;
  activeNode?: NodeRecord;
  /** 聚焦节点的插件清单与能力识别结果 */
  pluginInventory?: NodePluginInventory;
  pluginLoading: boolean;
  pluginError?: string;
  pluginReport?: NodePluginCapabilityReport;
  /** 概览或步骤 3 摘要用的环境规划 */
  overviewEnv?: NodeEnvironments;
  overviewSteamCatalog?: SteamDeploymentCatalog;
  environmentPlan?: NodeEnvironmentPlan;
  overviewStatus: OnboardingOverviewStatus;
  /** 本次向导内刚提交的首个部署回执，供结束页展示 */
  submittedDeploy: OnboardingSubmittedDeploy | null;
  openWizard: (step?: WizardStepId) => void;
  closeWizard: () => void;
  setStep: (step: WizardStepId) => void;
  selectNodeId: (nodeId: string) => void;
  refreshNodesAndInstances: () => void;
  refreshActivePlugins: () => void;
  refreshOverviewEnvironment: () => void;
  recordSubmittedDeploy: (item: OnboardingSubmittedDeploy) => void;
  /** 从第 4 步跳往游戏部署页时携带预设类型与目标节点 */
  handoffToDeployPage: (preset: DeployHandoffPreset) => void;
  consumeDeployPreset: () => DeployHandoffPreset | null;
  exitPreview: () => void;
  /** 预览场景下获取对应的模拟数据，真实模式下返回 undefined */
  previewNodeEnv: (nodeId: string) => NodeEnvironments | undefined;
  previewSteamCatalog: (nodeId: string) => SteamDeploymentCatalog | undefined;
  previewMinecraftEnv: (nodeId: string) => MinecraftEnvironment | undefined;
}

const OnboardingContext = createContext<OnboardingContextValue | null>(null);

const ALL_PREVIEW_SCENARIOS = Object.keys(PREVIEW_SCENARIOS) as OnboardingPreviewScenario[];

function safeLocalStorage(): OnboardingStorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export interface OnboardingProviderProps {
  role: string;
  onNavigate: (route: PanelRoute) => void;
  children: ReactNode;
}

/**
 * 初始向导与概览「初始配置」卡片的共享状态提供者：
 * - 严格仅对超级管理生效；普通用户不发起任何管理接口请求，不挂载控制台入口；
 * - 首次部署登录后自动弹出一次向导；关闭弹窗后概览页「初始配置」卡片持续保留，
 *   直到节点与首个实例均已配置完毕后自动消失；
 * - 暴露 `window.gsmOnboarding` 控制台 API，方便管理员在 F12 中即时触发与预览各分支效果。
 */
export function OnboardingProvider({ role, onNavigate, children }: OnboardingProviderProps) {
  const isAdmin = role === 'admin';
  const nodeMode = useNodeMode();

  const [wizardOpen, setWizardOpen] = useState(false);
  const [step, setStepState] = useState<WizardStepId>('welcome');
  const [manualNodeId, setManualNodeId] = useState('');
  const [forceCardVisible, setForceCardVisible] = useState(false);
  const [previewScenario, setPreviewScenario] = useState<OnboardingPreviewScenario | null>(null);
  const [submittedDeploy, setSubmittedDeploy] = useState<OnboardingSubmittedDeploy | null>(null);

  const [instancesCount, setInstancesCount] = useState(0);
  const [instancesLoaded, setInstancesLoaded] = useState(false);
  const [instancesError, setInstancesError] = useState<string | undefined>(undefined);
  const [statusTick, setStatusTick] = useState(0);

  const [pluginInventory, setPluginInventory] = useState<NodePluginInventory | undefined>(undefined);
  const [pluginLoading, setPluginLoading] = useState(false);
  const [pluginError, setPluginError] = useState<string | undefined>(undefined);
  const [pluginTick, setPluginTick] = useState(0);

  const [overviewEnv, setOverviewEnv] = useState<NodeEnvironments | undefined>(undefined);
  const [overviewSteamCatalog, setOverviewSteamCatalog] = useState<
    SteamDeploymentCatalog | undefined
  >(undefined);
  const [envTick, setEnvTick] = useState(0);

  const autoEvaluatedRef = useRef(false);
  const deployPresetRef = useRef<DeployHandoffPreset | null>(null);
  const statusRef = useRef<{
    open: boolean;
    step: WizardStepId;
    isComplete: boolean;
    cardVisible: boolean;
    forceCardVisible: boolean;
    previewScenario: OnboardingPreviewScenario | null;
    nodesCount: number;
    instancesCount: number;
  }>({
    open: false,
    step: 'welcome',
    isComplete: false,
    cardVisible: false,
    forceCardVisible: false,
    previewScenario: null,
    nodesCount: 0,
    instancesCount: 0,
  });

  const previewFixture =
    previewScenario === null ? null : PREVIEW_SCENARIOS[previewScenario];

  // 1. 仅超级管理读取实例总数，用于判断首次部署状态与初始配置完成度
  useEffect(() => {
    if (!isAdmin) {
      setInstancesCount(0);
      setInstancesLoaded(false);
      setInstancesError(undefined);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    instancesApi
      .list({ page: 1, pageSize: 1 }, { signal: controller.signal })
      .then((res) => {
        if (cancelled) {
          return;
        }
        const total = typeof res.summary?.total === 'number' ? res.summary.total : res.total;
        setInstancesCount(Math.max(0, total));
        setInstancesError(undefined);
        setInstancesLoaded(true);
      })
      .catch((error: unknown) => {
        if (cancelled || isAbortError(error)) {
          return;
        }
        setInstancesError(messageOf(error));
        setInstancesLoaded(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isAdmin, statusTick]);

  // 2. 确定生效的节点列表与实例数（预览场景优先，否则严格使用真实接口数据）
  const effectiveNodes = useMemo(
    () => (previewFixture !== null ? previewFixture.nodes : nodeMode.nodes),
    [nodeMode.nodes, previewFixture],
  );
  const effectiveInstancesCount =
    previewFixture !== null ? previewFixture.instancesCount : instancesCount;
  const nodesReady = previewFixture !== null || nodeMode.nodesPhase === 'ready';
  const dataReady =
    isAdmin &&
    (previewFixture !== null ||
      (nodesReady &&
        nodeMode.nodesError === undefined &&
        instancesLoaded &&
        instancesError === undefined));

  // 3. 确定当前向导聚焦的目标节点：单节点绑定目标优先，其次用户选择，其次首个在线节点
  const boundNodeId =
    previewFixture === null && nodeMode.target.source !== undefined
      ? (nodeMode.target.nodeId ?? '').trim()
      : '';

  const activeNodeId = useMemo(() => {
    if (effectiveNodes.length === 0) {
      return '';
    }
    if (boundNodeId !== '' && effectiveNodes.some((item) => item.id === boundNodeId)) {
      return boundNodeId;
    }
    if (manualNodeId !== '' && effectiveNodes.some((item) => item.id === manualNodeId)) {
      return manualNodeId;
    }
    const firstOnline = effectiveNodes.find((item) => item.status === 'online');
    return firstOnline?.id ?? effectiveNodes[0].id;
  }, [boundNodeId, effectiveNodes, manualNodeId]);

  const activeNode = useMemo(
    () => effectiveNodes.find((item) => item.id === activeNodeId),
    [activeNodeId, effectiveNodes],
  );

  // 4. 在线节点插件能力检测：仅当尚未全部完成、向导打开或强制显示卡片时按需读取
  const needLivePluginInspect =
    isAdmin &&
    previewFixture === null &&
    activeNode !== undefined &&
    activeNode.status === 'online' &&
    (wizardOpen || forceCardVisible || (dataReady && effectiveInstancesCount === 0));

  useEffect(() => {
    if (previewFixture !== null) {
      setPluginInventory(
        activeNodeId === '' ? undefined : previewFixture.pluginsByNodeId[activeNodeId],
      );
      setPluginLoading(false);
      setPluginError(undefined);
      return;
    }
    if (!needLivePluginInspect || activeNodeId === '') {
      setPluginInventory(undefined);
      setPluginLoading(false);
      setPluginError(undefined);
      return;
    }
    let cancelled = false;
    setPluginLoading(true);
    setPluginError(undefined);
    nodesApi
      .listPlugins(activeNodeId)
      .then((inv) => {
        if (cancelled) {
          return;
        }
        setPluginInventory(inv);
        setPluginLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        setPluginInventory(undefined);
        setPluginError(messageOf(error));
        setPluginLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeNodeId, needLivePluginInspect, pluginTick, previewFixture]);

  const pluginReport = useMemo<NodePluginCapabilityReport | undefined>(() => {
    if (activeNode === undefined || pluginInventory === undefined) {
      return undefined;
    }
    return inspectNodePlugins(activeNode, pluginInventory);
  }, [activeNode, pluginInventory]);

  // 5. 概览卡片与摘要所需的环境快照（仅当节点插件支持继续推进且未配置完毕/正在预览时读取）
  const needOverviewEnv =
    isAdmin &&
    previewFixture === null &&
    activeNode !== undefined &&
    activeNode.status === 'online' &&
    pluginReport?.canProceedToEnvironment === true &&
    (wizardOpen || forceCardVisible || (dataReady && effectiveInstancesCount === 0));

  useEffect(() => {
    if (previewFixture !== null) {
      setOverviewEnv(
        activeNodeId === '' ? undefined : previewFixture.environmentsByNodeId[activeNodeId],
      );
      setOverviewSteamCatalog(
        activeNodeId === '' ? undefined : previewFixture.steamCatalogByNodeId[activeNodeId],
      );
      return;
    }
    if (!needOverviewEnv || activeNodeId === '') {
      setOverviewEnv(undefined);
      setOverviewSteamCatalog(undefined);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;

    environmentsApi
      .get(activeNodeId, controller.signal)
      .then((data) => {
        if (!cancelled && data.nodeId === activeNodeId) {
          setOverviewEnv(data);
        }
      })
      .catch(() => {
        // 概览摘要静默保留未读取状态，步骤 3 会通过 useNodeEnvironments 给出完整错误提示
      });

    if (pluginReport?.isWindows && pluginReport.steam.ready) {
      gameDeploymentsApi
        .catalog(activeNodeId)
        .then((catalog) => {
          if (!cancelled && catalog.nodeId === activeNodeId) {
            setOverviewSteamCatalog(catalog);
          }
        })
        .catch(() => {
          // 同上，步骤 3/4 会展示完整错误信息
        });
    } else {
      setOverviewSteamCatalog(undefined);
    }

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeNodeId, envTick, needOverviewEnv, pluginReport?.isWindows, pluginReport?.steam.ready, previewFixture]);

  const environmentPlan = useMemo<NodeEnvironmentPlan | undefined>(() => {
    if (pluginReport === undefined) {
      return undefined;
    }
    return deriveInstallableEnvironments({
      pluginReport,
      nodeEnv: overviewEnv,
      steamCatalog: overviewSteamCatalog,
    });
  }, [overviewEnv, overviewSteamCatalog, pluginReport]);

  const overviewStatus = useMemo(
    () =>
      evaluateOnboardingOverview({
        nodes: effectiveNodes,
        instancesCount: effectiveInstancesCount,
        pluginReport,
        environmentPlan,
        pluginsChecked: !pluginLoading && (pluginInventory !== undefined || pluginError !== undefined),
      }),
    [
      effectiveInstancesCount,
      effectiveNodes,
      environmentPlan,
      pluginError,
      pluginInventory,
      pluginLoading,
      pluginReport,
    ],
  );

  // 概览「初始配置」卡片显示策略：
  // - 未完成配置时始终展示（点击打开向导绝不隐藏卡片）；
  // - 全部配置完毕后自动不再显示；
  // - 仅当用户在 F12 显式强制显示或进入非 completed 演示场景时，允许在已配置面板预览效果。
  const cardVisible =
    isAdmin &&
    dataReady &&
    (previewFixture !== null
      ? !overviewStatus.isComplete
      : !overviewStatus.isComplete || forceCardVisible);

  // 6. 首次部署访问面板登录后自动弹出一次
  useEffect(() => {
    if (!isAdmin || previewFixture !== null || autoEvaluatedRef.current || !dataReady) {
      return;
    }
    autoEvaluatedRef.current = true;
    const shouldOpen = shouldAutoOpenOnboarding({
      isAdmin,
      dataReady,
      setupComplete: overviewStatus.isComplete,
      storage: safeLocalStorage(),
    });
    if (shouldOpen) {
      markAutoPrompted(safeLocalStorage());
      setStepState('welcome');
      setWizardOpen(true);
    }
  }, [dataReady, isAdmin, overviewStatus.isComplete, previewFixture]);

  const openWizard = useCallback((targetStep?: WizardStepId) => {
    setStepState(targetStep ?? 'welcome');
    setWizardOpen(true);
  }, []);

  const closeWizard = useCallback(() => {
    setWizardOpen(false);
    markAutoPrompted(safeLocalStorage());
  }, []);

  const refreshNodesAndInstances = useCallback(() => {
    nodeMode.refresh();
    setStatusTick((value) => value + 1);
    setPluginTick((value) => value + 1);
    setEnvTick((value) => value + 1);
  }, [nodeMode]);

  const refreshActivePlugins = useCallback(() => {
    setPluginTick((value) => value + 1);
  }, []);

  const refreshOverviewEnvironment = useCallback(() => {
    setEnvTick((value) => value + 1);
  }, []);

  const recordSubmittedDeploy = useCallback((item: OnboardingSubmittedDeploy) => {
    setSubmittedDeploy(item);
    setStatusTick((value) => value + 1);
  }, []);

  const handoffToDeployPage = useCallback(
    (preset: DeployHandoffPreset) => {
      deployPresetRef.current = preset;
      setWizardOpen(false);
      onNavigate('deployments');
    },
    [onNavigate],
  );

  const consumeDeployPreset = useCallback(() => {
    const preset = deployPresetRef.current;
    deployPresetRef.current = null;
    return preset;
  }, []);

  const exitPreview = useCallback(() => {
    setPreviewScenario(null);
    setForceCardVisible(false);
    setManualNodeId('');
    setSubmittedDeploy(null);
  }, []);

  const previewNodeEnv = useCallback(
    (nodeId: string) => previewFixture?.environmentsByNodeId[nodeId],
    [previewFixture],
  );
  const previewSteamCatalog = useCallback(
    (nodeId: string) => previewFixture?.steamCatalogByNodeId[nodeId],
    [previewFixture],
  );
  const previewMinecraftEnv = useCallback(
    (nodeId: string) => previewFixture?.minecraftEnvByNodeId[nodeId],
    [previewFixture],
  );

  statusRef.current = {
    open: wizardOpen,
    step,
    isComplete: overviewStatus.isComplete,
    cardVisible,
    forceCardVisible,
    previewScenario,
    nodesCount: effectiveNodes.length,
    instancesCount: effectiveInstancesCount,
  };

  // 7. F12 控制台立即触发接口：仅超级管理在登录态可用，登出/卸载即清理
  useEffect(() => {
    if (typeof window === 'undefined' || !isAdmin) {
      return;
    }
    const api = {
      open: (targetStep?: WizardStepId | number) => {
        const next = parseWizardStep(targetStep);
        setForceCardVisible(true);
        setStepState(next);
        setWizardOpen(true);
        // eslint-disable-next-line no-console
        console.info(
          `[GSManager 初始向导] 已打开步骤「${next}」，并已在概览页显示「初始配置」卡片。\n` +
            `可用演示场景：window.gsmOnboarding.preview('fresh' | 'no-deploy-plugin' | 'linux-full' | 'windows-steam' | 'minecraft-only' | 'completed')\n` +
            `恢复真实状态：window.gsmOnboarding.exitPreview()`,
        );
      },
      close: () => {
        setWizardOpen(false);
      },
      reset: () => {
        clearAutoPrompted(safeLocalStorage());
        setPreviewScenario(null);
        setSubmittedDeploy(null);
        setForceCardVisible(true);
        setStepState('welcome');
        setWizardOpen(true);
        setStatusTick((value) => value + 1);
        // eslint-disable-next-line no-console
        console.info('[GSManager 初始向导] 已清除首次自动弹出标记，并立即重新打开初始向导。');
      },
      showCard: (visible = true) => {
        setForceCardVisible(Boolean(visible));
        // eslint-disable-next-line no-console
        console.info(
          visible
            ? '[GSManager 初始向导] 已在概览页强制显示「初始配置」卡片（刷新后恢复自动判断）。'
            : '[GSManager 初始向导] 已恢复概览页「初始配置」卡片的自动显示逻辑。',
        );
      },
      preview: (scenario: OnboardingPreviewScenario = 'fresh', targetStep?: WizardStepId | number) => {
        const valid: OnboardingPreviewScenario = isPreviewScenario(scenario) ? scenario : 'fresh';
        setPreviewScenario(valid);
        setSubmittedDeploy(null);
        setManualNodeId('');
        if (valid === 'completed') {
          setForceCardVisible(false);
          setWizardOpen(false);
          // eslint-disable-next-line no-console
          console.info(
            '[GSManager 初始向导] 已切换到「completed」场景：概览页「初始配置」卡片已自动隐藏。运行 window.gsmOnboarding.exitPreview() 恢复真实数据。',
          );
          return;
        }
        const defaultStep: WizardStepId =
          valid === 'no-deploy-plugin'
            ? 'node'
            : valid === 'windows-steam' || valid === 'minecraft-only'
              ? 'environment'
              : 'welcome';
        const next = targetStep === undefined ? defaultStep : parseWizardStep(targetStep);
        setForceCardVisible(false);
        setStepState(next);
        setWizardOpen(true);
        // eslint-disable-next-line no-console
        console.info(
          `[GSManager 初始向导] 已进入演示预览场景「${valid}」（${PREVIEW_SCENARIOS[valid].label}），当前步骤「${next}」。\n` +
            `退出预览：window.gsmOnboarding.exitPreview()`,
        );
      },
      exitPreview: () => {
        setPreviewScenario(null);
        setForceCardVisible(false);
        setManualNodeId('');
        setSubmittedDeploy(null);
        // eslint-disable-next-line no-console
        console.info('[GSManager 初始向导] 已退出演示预览，恢复真实面板数据。');
      },
      status: () => ({
        ...statusRef.current,
        availableScenarios: ALL_PREVIEW_SCENARIOS,
      }),
    };
    window.gsmOnboarding = api;
    return () => {
      if (window.gsmOnboarding === api) {
        delete window.gsmOnboarding;
      }
    };
  }, [isAdmin]);

  const value = useMemo<OnboardingContextValue>(
    () => ({
      isAdmin,
      dataReady,
      wizardOpen,
      step,
      cardVisible,
      previewFixture,
      nodes: effectiveNodes,
      nodesLoading: previewFixture === null && nodeMode.nodesPhase === 'loading',
      nodesError: previewFixture === null ? nodeMode.nodesError : undefined,
      instancesCount: effectiveInstancesCount,
      activeNodeId,
      activeNode,
      pluginInventory,
      pluginLoading,
      pluginError,
      pluginReport,
      overviewEnv,
      overviewSteamCatalog,
      environmentPlan,
      overviewStatus,
      submittedDeploy,
      openWizard,
      closeWizard,
      setStep: setStepState,
      selectNodeId: setManualNodeId,
      refreshNodesAndInstances,
      refreshActivePlugins,
      refreshOverviewEnvironment,
      recordSubmittedDeploy,
      handoffToDeployPage,
      consumeDeployPreset,
      exitPreview,
      previewNodeEnv,
      previewSteamCatalog,
      previewMinecraftEnv,
    }),
    [
      activeNode,
      activeNodeId,
      cardVisible,
      closeWizard,
      consumeDeployPreset,
      dataReady,
      effectiveInstancesCount,
      effectiveNodes,
      environmentPlan,
      exitPreview,
      handoffToDeployPage,
      isAdmin,
      nodeMode.nodesError,
      nodeMode.nodesPhase,
      openWizard,
      overviewEnv,
      overviewStatus,
      overviewSteamCatalog,
      pluginError,
      pluginInventory,
      pluginLoading,
      pluginReport,
      previewFixture,
      previewMinecraftEnv,
      previewNodeEnv,
      previewSteamCatalog,
      recordSubmittedDeploy,
      refreshActivePlugins,
      refreshNodesAndInstances,
      refreshOverviewEnvironment,
      step,
      submittedDeploy,
      wizardOpen,
    ],
  );

  return <OnboardingContext.Provider value={value}>{children}</OnboardingContext.Provider>;
}

export function useOnboarding(): OnboardingContextValue {
  const context = useContext(OnboardingContext);
  if (context === null) {
    throw new Error('useOnboarding 必须在 OnboardingProvider 内使用');
  }
  return context;
}
