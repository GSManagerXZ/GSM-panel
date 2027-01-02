import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Empty, Modal, Skeleton, Tag, Toast, Tooltip, Typography } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../../components/InlineNotice';
import { ToastNotice } from '../../../components/ToastNotice';
import { GameBackdropLayer } from '../../../components/gameBackdrop/GameBackdropLayer';
import { resolveInstanceBackdrop } from '../../../components/gameBackdrop/model';
import {
  useClaimPageBackdrop,
  useUserBackground,
} from '../../../components/userBackground/UserBackgroundContext';
import {
  MinecraftThemeProvider,
  joinClassNames,
} from '../../../components/minecraftTheme/MinecraftThemeContext';
import {
  MinecraftBedrockTypeIcon,
  MinecraftCoreIcon,
  MinecraftJavaTypeIcon,
} from '../../deployments/MinecraftCoreIcons';
import mcStyles from '../../deployments/minecraftTheme.module.css';
import { TASKS_RELEASED_EVENT } from '../../../api/tasks';
import {
  IconActivity,
  IconArrowLeft,
  IconBolt,
  IconCalendarClock,
  IconChevronRight,
  IconClock,
  IconCode,
  IconCopy,
  IconDelete,
  IconEdit,
  IconFolder,
  IconHistory,
  IconLink,
  IconRefresh,
  IconServer,
  IconSetting,
  IconSync,
  IconTemplate,
  IconTerminal,
  IconUserGroup,
} from '@douyinfe/semi-icons';
import { instanceDetailApi, instanceExtras, requireInstanceVersion, waitOperation } from './api';
import {
  activeRunGeneration,
  activeRunMode,
  describeEditOperation,
  isRunningState,
  isStoppedState,
  isStoppingState,
  modeChangedSinceRun,
  operationDetailText,
  operationInFlight,
  powerActionLabel,
  powerResultText,
  powerSuccessText,
  readSaveReceipt,
  resourceCapable,
  savedConfigRows,
  terminalCapable,
  formatUptime,
  type PowerAction,
} from './model';
import { InfoHint } from './InfoHint';
import { StorageUsage } from './StorageUsage';
import { TerminalPanel } from './terminal/TerminalPanel';
import { LogsPanel } from './logs/LogsPanel';
import { showTerminal, consoleViewOf, nextTerminalIdentity, type TerminalIdentity } from './streams';
import { ResourcePanel } from './resources/ResourcePanel';
import { PowerBar } from './PowerBar';
import { ConnectionAddresses } from './ConnectionAddresses';
import { TunnelAddresses } from './TunnelAddresses';
import { InstanceTunnelsDialog } from '../../tunnels/InstanceTunnelsDialog';
import { EditInstanceDialog, type EditDraft } from './dialogs/EditInstanceDialog';
import { AssignDialog } from './dialogs/AssignDialog';
import { DeleteDialog } from './dialogs/DeleteDialog';
import { OperationDialog } from './dialogs/OperationDialog';
import { FilesDialog } from './files/FilesDialog';
import { EventsDialog } from './dialogs/EventsDialog';
import { GameDeploymentDialog } from './dialogs/GameDeploymentDialog';
import { TemplateMaintenanceDialog } from './dialogs/TemplateMaintenanceDialog';
import { useNodeMode } from '../../../state/nodeMode/NodeModeProvider';
import { SavesDialog } from './saves/SavesDialog';
import { DirectoryBackupsDialog } from './directoryBackups/DirectoryBackupsDialog';
import { directoryBackupEntryVisible } from './directoryBackups/model';
import { SchedulesDialog } from './schedules/SchedulesDialog';
import { MinecraftModsAction } from './mods/MinecraftModsAction';
import { instanceMarketTag, steamBranchDisplayLabel } from '../../deployments/model';
import { GameConfigDialog } from '../gameConfigs/GameConfigDialog';
import {
  hasGameConfigEntry,
  presetBindingText,
  presetLabel,
  withPresetOverride,
  type PresetOverride,
} from '../gameConfigs/model';
import { useApiResource } from '../../../hooks/useApiResource';
import { useInstanceDetailContext } from '../../../assistant/useInstanceDetailContext';
import { instanceDetailSnapshot } from '../../../assistant/instanceContext';
import { useInstanceOptions } from '../useInstanceOptions';
import { instanceDirectoryDisplay } from '../directoryModel.ts';
import { useSession } from '../../../auth/SessionProvider';
import { StatusDot } from '../../../components/StatusDot';
import { DocsGuideButton } from '../../../components/docsGuide/DocsGuideButton';
import { instancesApi, type InstanceDetail } from '../../../api/instances';
import { messageOf } from '../../../lib/format';
import { copyWithNotice } from '../../../lib/clipboard';
import {
  assignmentText,
  expiryPolicyText,
  formatChinaTimestamp,
  instanceExpiryMeta,
  instanceModeMeta,
  instanceStateMeta,
  instanceStateNote,
  instanceStatusOf,
} from '../model';
import styles from './detail.module.css';

export interface InstanceDetailPageProps {
  /** 面板实例 ID（路由参数），只当不透明字符串 */
  instanceId: string;
  /** 返回实例列表 */
  onBack: () => void;
  /** 删除走到可信终态后由列表提示；不传时退回 onBack */
  onDeleted?: (name: string) => void;
  /** 仅超级管理：前往全局内网穿透页面配置节点上的 Frps 服务端 */
  onOpenTunnels?: () => void;
}

type Tone = 'success' | 'warning' | 'danger' | 'info';

interface Notice {
  tone: Tone;
  text: string;
}

/** 已受理、还在等终态的操作：只阻塞同名动作，不连坐「立即终止」 */
interface PendingOperation {
  operationId: string;
  action: PowerAction;
}

function renderMinecraftAvatarIcon(instance: InstanceDetail) {
  const core = (instance.minecraftCore ?? '').trim().toLowerCase();
  if (core === 'vanilla' || core === 'paper' || core === 'fabric' || core === 'forge') {
    return <MinecraftCoreIcon core={core} size={24} />;
  }
  const presetId = (instance.gamePresetId ?? instance.gamePreset?.id ?? '').trim().toLowerCase();
  if (instance.minecraftSaveEdition === 'bedrock' || presetId.includes('bedrock')) {
    return <MinecraftBedrockTypeIcon size={24} />;
  }
  return <MinecraftJavaTypeIcon size={24} />;
}

/**
 * 实例详情：参考翼龙面板的紧凑衔接布局，终端与状态事实卡一体呈现，图标优先、说明收进 ? 浮层。
 * 运行事实来自节点经面板的转发；本页只消费，不自行推断退出、运行代次或资源值。
 */
export function InstanceDetailPage({ instanceId, onBack, onDeleted, onOpenTunnels }: InstanceDetailPageProps) {
  const { state: sessionState } = useSession();
  const isAdmin = sessionState.user?.role === 'admin';
  const nodeMode = useNodeMode();

  const load = useCallback(() => instancesApi.get(instanceId), [instanceId]);
  const detail = useApiResource(load, instanceId);
  const denied = detail.error !== undefined && /返回 (401|403|404)/.test(detail.error);
  const loaded = denied || detail.dataKey !== instanceId ? undefined : detail.data;

  const [notice, setNotice] = useState<Notice | null>(null);
  const [dispatching, setDispatching] = useState<PowerAction | null>(null);
  const [pendingOps, setPendingOps] = useState<PendingOperation[]>([]);
  const [confirmForce, setConfirmForce] = useState(false);
  const [editing, setEditing] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  /**
   * 正在查看的原操作编号：打开时从 extras.operationId 固定下来。
   * 详情刷新会清掉已结单的 extras.operationId，这里不跟着变，回执才读得完；
   * 关闭弹窗或换实例时才清空。
   */
  const [operationView, setOperationView] = useState<string | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [activeView, setActiveView] = useState<'console' | 'configs'>('console');
  const [eventsOpen, setEventsOpen] = useState(false);
  const [savesOpen, setSavesOpen] = useState(false);
  const [directoryBackupsOpen, setDirectoryBackupsOpen] = useState(false);
  const [backupDraft, setBackupDraft] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [tunnelsOpen, setTunnelsOpen] = useState(false);
  const [tunnelsMounted, setTunnelsMounted] = useState(false);
  const [tunnelRefresh, setTunnelRefresh] = useState(0);
  const [deploymentOpen, setDeploymentOpen] = useState(false);
  const [templateMaintenanceOpen, setTemplateMaintenanceOpen] = useState(false);
  const [filesFocusSignal, setFilesFocusSignal] = useState(0);
  const fileTriggerRef = useRef<HTMLElement | null>(null);
  const closeFiles = useCallback(() => {
    setFilesOpen(false);
    window.requestAnimationFrame(() => fileTriggerRef.current?.focus());
  }, []);
  const configLeaveGuardRef = useRef<((proceed: () => void) => void) | null>(null);
  const guardLeaveConfigs = useCallback(
    (proceed: () => void) => {
      if (activeView === 'configs' && configLeaveGuardRef.current !== null) {
        configLeaveGuardRef.current(proceed);
        return;
      }
      proceed();
    },
    [activeView],
  );
  const [now, setNow] = useState(() => Date.now());
  /**
   * 只改预设的 PUT 回执只覆盖元数据：不主动 GET 详情（那会间接请求 Agent），
   * 也不整份替换当前详情，保留运行状态等实时字段。
   */
  const [presetOverride, setPresetOverride] = useState<PresetOverride | null>(null);
  const instance = useMemo(
    () => withPresetOverride(loaded, presetOverride),
    [loaded, presetOverride],
  );
  /**
   * AI 助手默认操作对象：只取当前详情页已授权读取成功、仍属于本路由实例的快照。
   * 用原始字段作依赖，避免每次详情刷新（即使内容相同）都重复占用作用域。
   * 权限撤销、切换实例、加载未成功时 instance 缺失或不匹配，快照为 null，绝不沿用上一实例。
   */
  const detailContextId = instance?.id;
  const detailContextName = instance?.name;
  const detailContextNodeId = instance?.nodeId;
  const detailContextNodeName = instance?.nodeName;
  const detailContextMode = instance?.mode;
  const detailContextState = instance?.state;
  const detailContextRunMode = instance?.runMode;
  const detailContextRunId = instance?.runId;
  const detailContext = useMemo(
    () =>
      detailContextId === undefined || detailContextId !== instanceId
        ? null
        : instanceDetailSnapshot({
            id: detailContextId,
            name: detailContextName,
            nodeId: detailContextNodeId,
            nodeName: detailContextNodeName,
            mode: detailContextMode,
            state: detailContextState,
            runMode: detailContextRunMode,
            runId: detailContextRunId,
          }),
    [
      detailContextId,
      detailContextName,
      detailContextNodeId,
      detailContextNodeName,
      detailContextMode,
      detailContextState,
      detailContextRunMode,
      detailContextRunId,
      instanceId,
    ],
  );
  useInstanceDetailContext(instanceId, detailContext);
  const backdropSpec = useMemo(() => resolveInstanceBackdrop(instance), [instance]);
  // 首次读取实例详情期间先占位，避免 MC/Steam 等自带背景的实例在结果到达前短暂闪现个人兜底背景
  const resolvingInitialBackdrop = detail.phase === 'loading' && loaded === undefined;
  useClaimPageBackdrop(resolvingInitialBackdrop);
  const { active: userBackdropActive } = useUserBackground();
  // 仅管理员读取节点目录选项：把授权根内的旧实例宿主路径呈现为 / 路径；普通用户不请求该接口。
  const directoryOptions = useInstanceOptions(isAdmin && loaded !== undefined ? loaded.nodeId : '');
  const directoryDisplay = useMemo(
    () => instanceDirectoryDisplay(instance?.workDir ?? '', directoryOptions.data),
    [instance?.workDir, directoryOptions.data],
  );
  const headingRef = useRef<HTMLDivElement>(null);
  const offlineRef = useRef<HTMLDivElement>(null);
  const workDirRef = useRef<HTMLElement>(null);
  const cancelledRef = useRef(false);
  const previousIdRef = useRef(instanceId);
  /**
   * 终端代次身份：只认真实核实的代次与运行方式。同代次 running→exited 不换 key（不拆流），
   * 换代次或切实例才换一份缓冲；快照暂时没有代次时保留已核实的那一代，不退回无代次。
   */
  const terminalIdentityRef = useRef<TerminalIdentity>({ instanceId, runId: '', runMode: '' });
  terminalIdentityRef.current = nextTerminalIdentity(
    terminalIdentityRef.current,
    instanceId,
    instance?.runId,
    instance?.runMode,
  );
  const terminalIdentity = terminalIdentityRef.current;
  /** 换实例时递增：旧的异步回调凭代次号丢弃，不把上一实例的结果写进新页面 */
  const generationRef = useRef(0);

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
    };
  }, []);

  // 换实例：重置页内状态（含确认弹窗）并让未完成的异步回调失效
  useEffect(() => {
    if (previousIdRef.current === instanceId) {
      return;
    }
    previousIdRef.current = instanceId;
    generationRef.current += 1;
    setNotice(null);
    setEditing(false);
    setAssigning(false);
    setDeleting(false);
    setOperationView(null);
    setFilesOpen(false);
    setActiveView('console');
    setEventsOpen(false);
    setSavesOpen(false);
    setDirectoryBackupsOpen(false);
    setSchedulesOpen(false);
    setTunnelsOpen(false);
    setTunnelsMounted(false);
    setTunnelRefresh(0);
    setDeploymentOpen(false);
    setConfirmForce(false);
    setPendingOps([]);
    setDispatching(null);
    setPresetOverride(null);
  }, [instanceId]);

  const hasPresetBound =
    (instance?.gamePresetId ?? '') !== '' || instance?.gamePreset !== undefined;
  const gameConfigEntryVisible = hasGameConfigEntry(instance);
  const directoryBackupsVisible = directoryBackupEntryVisible(instance);
  useEffect(() => {
    if (instance !== undefined && !gameConfigEntryVisible && activeView === 'configs') {
      setActiveView('console');
    }
  }, [activeView, gameConfigEntryVisible, instance]);

  useEffect(() => {
    if (instance !== undefined && !directoryBackupsVisible) {
      setDirectoryBackupsOpen(false);
    }
  }, [directoryBackupsVisible, instance]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const stateMeta = instanceStateMeta(instance?.state);
  /** 面板维护状态：离线优先于创建/删除；离线时本页只留一条核实提示 */
  const statusMeta = instanceStatusOf(instance);
  const offline = statusMeta.offline;
  const modeMeta = instanceModeMeta(instance?.mode);
  const marketTag = instance === undefined ? undefined : instanceMarketTag(instance);
  /**
   * 市场名称/外观继续按展示标识呈现；Steam 维护入口、维护弹窗与实例绑定说明只认后端明确的
   * 绑定判据。新后端对模板派生实例返回 false，缺省（旧后端）才按市场标识兼容。
   */
  const steamMaintenanceAvailable = isAdmin && marketTag !== undefined && instance?.steamMaintenanceAvailable !== false;
  const expiryMeta = useMemo(
    () =>
      instanceExpiryMeta({
        expiresAt: instance?.expiresAt,
        autoDelete: instance?.autoDelete,
        deleteAfterDays: instance?.deleteAfterDays,
      }),
    [instance?.autoDelete, instance?.deleteAfterDays, instance?.expiresAt],
  );
  const extras = instance === undefined ? {} : instanceExtras(instance);
  // 两个流只认服务器核实的布尔位 === true（后端按实际运行代次计算）；位缺失不猜支持
  const terminalAvailable = terminalCapable({ terminal: instance?.terminal });
  const retainedTerminalRef = useRef({ instanceId, visible: false });
  if (retainedTerminalRef.current.instanceId !== instanceId) retainedTerminalRef.current = { instanceId, visible: false };
  if (terminalAvailable) retainedTerminalRef.current.visible = true;
  if (instance?.state === 'running' && !terminalAvailable) retainedTerminalRef.current.visible = false;
  const terminalView = instance !== undefined && showTerminal(
    terminalAvailable,
    instance.state,
    instance.mode,
    terminalIdentity.runMode === '' ? undefined : terminalIdentity.runMode,
    retainedTerminalRef.current.visible,
  );
  const showResources = resourceCapable({ resources: instance?.resources });

  const title = instance?.name ?? '实例详情';
  useEffect(() => {
    const previous = document.title;
    document.title = `${title} · 实例 · GSManager 面板`;
    return () => {
      document.title = previous;
    };
  }, [title]);

  useEffect(() => {
    headingRef.current?.focus();
  }, [instanceId, instance?.id]);

  const showNotice = useCallback((tone: Tone, text: string) => {
    setNotice({ tone, text });
  }, []);

  const reload = detail.reload;

  // 任务中心解除占用后只读重读当前实例，让真实运行状态与可操作状态随服务端更新
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const onReleased = () => reload();
    window.addEventListener(TASKS_RELEASED_EVENT, onReleased);
    return () => window.removeEventListener(TASKS_RELEASED_EVENT, onReleased);
  }, [reload]);

  // 停止后没有实时流监视撤权；仅前台在上次请求结束后继续核对。
  useEffect(() => {
    if (!terminalView || (instance?.state !== 'stopped' && instance?.state !== 'exited') || detail.phase === 'loading' || denied) return;
    const refreshVisible = () => {
      if (document.visibilityState === 'visible') reload();
    };
    const timer = window.setTimeout(refreshVisible, 2_000);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [terminalView, instance?.state, detail.phase, detail.updatedAt, detail.error, denied, reload]);

  // 节点离线时本页只留一条核实提示：收掉已开的弹窗、在办操作与本页旧终端视图，
  // 让未完成的异步回调失效；节点恢复后按新读取的详情重新渲染，不复活旧弹窗或旧终端。
  useEffect(() => {
    if (!offline) {
      return;
    }
    generationRef.current += 1;
    setNotice(null);
    setEditing(false);
    setAssigning(false);
    setDeleting(false);
    setOperationView(null);
    setFilesOpen(false);
    setEventsOpen(false);
    setSchedulesOpen(false);
    setTunnelsOpen(false);
    setTunnelsMounted(false);
    setDeploymentOpen(false);
    setConfirmForce(false);
    setPendingOps([]);
    setDispatching(null);
    setActiveView('console');
    retainedTerminalRef.current.visible = false;
  }, [offline]);

  useEffect(() => {
    if (offline) {
      offlineRef.current?.focus();
    }
  }, [offline]);

  // 已打开的详情要能发现节点离线与恢复：仅当页面可见、没有读取在途或在办操作时，
  // 每 30 秒按普通读取核对一次；不与操作轮询叠发，也不重置页内状态（批量选择、弹窗）。
  const statusWatchPaused =
    denied || detail.phase === 'loading' || dispatching !== null || pendingOps.length > 0;
  const hasInstance = instance !== undefined;
  useEffect(() => {
    if (!hasInstance || statusWatchPaused) {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        reload();
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasInstance, statusWatchPaused, reload]);

  const runPower = useCallback(
    async (action: PowerAction, instanceName: string) => {
      const generation = generationRef.current;
      setNotice(null);
      setDispatching(action);
      let operation: Awaited<ReturnType<typeof instanceDetailApi.power>>;
      try {
        operation = await instanceDetailApi.power(instanceId, action);
      } catch (error: unknown) {
        if (generationRef.current !== generation) {
          return;
        }
        // 没有受理回执：按钮立即恢复，可以重试或先核对状态
        setDispatching(null);
        showNotice('danger', `${powerActionLabel(action)}未能提交：${messageOf(error)}`);
        reload();
        return;
      }
      if (generationRef.current !== generation) {
        return;
      }
      // 到这里才是「已受理」；HTTP 之前不写受理文案
      setDispatching(null);
      const pending: PendingOperation = { operationId: operation.id, action };
      setPendingOps((previous) => [...previous.filter((item) => item.operationId !== operation.id), pending]);
      // 轮询期间持续刷新真实详情：停止中、forceStop 能立即用上新状态，不靠前端假设
      const refreshTimer = window.setInterval(() => {
        if (!cancelledRef.current && generationRef.current === generation) {
          reload();
        }
      }, 1_200);
      try {
        const result = await waitOperation(operation.id, {
          isCancelled: () => cancelledRef.current || generationRef.current !== generation,
          timeoutMs: 30_000,
        });
        if (generationRef.current !== generation) {
          return;
        }
        const detailText = operationDetailText(result.operation);
        if (result.phase === 'completed') {
          showNotice('success', powerSuccessText(action, instanceName));
        } else if (result.phase === 'failed') {
          showNotice(
            'danger',
            `${powerResultText(action, 'failed')}：${detailText === '' ? '节点未给出原因' : detailText}`,
          );
        } else if (result.phase === 'needsReview') {
          showNotice(
            'warning',
            `${powerResultText(action, 'needsReview')}：${detailText === '' ? '请按操作编号核对实际状态' : detailText}`,
          );
        } else {
          showNotice(
            'warning',
            `${powerResultText(action, result.phase)}${result.readError === undefined ? '' : `（读取操作失败：${result.readError}）`}。已刷新详情，请以实际状态与节点任务为准；没有自动重试。`,
          );
        }
      } finally {
        window.clearInterval(refreshTimer);
        if (generationRef.current === generation) {
          setPendingOps((previous) => previous.filter((item) => item.operationId !== operation.id));
          reload();
        }
      }
    },
    [instanceId, reload, showNotice],
  );

  const handlePower = (action: PowerAction) => {
    if (instance === undefined || dispatching !== null) {
      return;
    }
    if (action === 'forceStop') {
      setConfirmForce(true);
      return;
    }
    void runPower(action, instance.name);
  };

  const handleSaveEdit = async (draft: EditDraft, restart: boolean) => {
    if (instance === undefined) {
      return;
    }
    const generation = generationRef.current;
    const payload = {
      version: requireInstanceVersion(instance.version),
      name: draft.name,
      workDir: draft.workDir,
      directoryView: draft.directoryView,
      directoryGeneration: draft.directoryGeneration,
      createDirectory: draft.createDirectory,
      config: draft.config,
      restart,
      stopInput: draft.stopInput,
      ...(draft.portChanges === undefined || draft.portChanges.length === 0
        ? {}
        : { portChanges: draft.portChanges }),
      ...(draft.storageQuotaMb === undefined
        ? {}
        : { storageQuotaMb: draft.storageQuotaMb }),
      // 只有改动过预设时才带该字段；只改预设时后端按元数据保存，不派发节点保存
      ...(draft.gamePresetId === undefined ? {} : { gamePresetId: draft.gamePresetId }),
      };
    const saved = await instanceDetailApi.update(instanceId, payload);
    if (generationRef.current !== generation) {
      return;
    }
    const receipt = readSaveReceipt(saved);
    if (receipt.kind === 'malformed') {
      // 后端只回 OperationView，没有「直接返回实例」的旧接口。
      // id 为空、缺 action/edit|restart、status 为空都当成无法确认，不能报保存成功。
      throw new Error(
        '保存回执不完整（缺少操作编号、动作或状态）。请关闭后刷新实例核对配置。',
      );
    }

    const operation = receipt.operation;
    const restartOperation = (operation.action ?? '').trim().toLowerCase() === 'restart';
    // action=restart 的回执本身就说明保存已完成、重启已派发：立即关闭弹窗，
    // 否则模态层会在重启期间挡住「立即终止」。保存阶段的结果以这份回执为准。
    if (restartOperation) {
      setEditing(false);
    }
    setPendingOps((previous) => [
      ...previous.filter((item) => item.operationId !== operation.id),
      {
        operationId: operation.id,
        action: 'restart',
      },
    ]);
    const refreshTimer = window.setInterval(() => {
      if (!cancelledRef.current && generationRef.current === generation) {
        reload();
      }
    }, 1_200);
    try {
      const waited = await waitOperation(operation.id, {
        isCancelled: () => cancelledRef.current || generationRef.current !== generation,
        timeoutMs: 30_000,
      });
      if (generationRef.current !== generation) {
        return;
      }
      const outcome = describeEditOperation({
        action: operation.action,
        status: waited.operation?.status ?? operation.status,
        restartRequested: restart,
        message: operation.message,
        steps: waited.operation?.steps ?? operation.steps,
        readError: waited.readError,
      });
      if (outcome.saved) {
        setEditing(false);
        showNotice(outcome.tone, outcome.text);
        reload();
        return;
      }
      // 保存未确认：保留弹窗与输入，让用户核对后再决定
      throw new Error(outcome.text);
    } finally {
      window.clearInterval(refreshTimer);
      if (generationRef.current === generation) {
        setPendingOps((previous) => previous.filter((item) => item.operationId !== operation.id));
        reload();
      }
    }
  };

  const handleSaveStorageQuota = async (storageQuotaMb: number | null) => {
    if (instance === undefined) {
      return;
    }
    const generation = generationRef.current;
    const updated = await instanceDetailApi.setStorageQuota(instanceId, {
      version: requireInstanceVersion(instance.version),
      storageQuotaMb,
    });
    if (generationRef.current !== generation) {
      return;
    }
    if (updated === undefined || updated === null || (updated.id ?? '') !== instance.id) {
      throw new Error('磁盘配额保存回执与当前实例不符；请刷新后核对。');
    }
    const sync = updated.storage?.syncStatus;
    const message =
      sync === 'synced'
        ? '磁盘配额已保存并同步到节点；是否解除锁定以最新详情为准，实例不会自动启动。'
        : sync === 'pending'
          ? '磁盘配额已保存，节点尚未确认同步；是否解除锁定以最新详情为准，实例不会自动启动。'
          : '磁盘配额已保存，节点同步暂不可用；是否解除锁定以最新详情为准，实例不会自动启动。';
    setEditing(false);
    showNotice(sync === 'synced' ? 'success' : 'warning', message);
    reload();
  };

  const handleSaveGamePreset = async (gamePresetId: string) => {
    if (instance === undefined) {
      return;
    }
    const generation = generationRef.current;
    // 只改预设：独立接口直接返回实例详情，不派发节点 instance.save，也不重启
    const updated = await instanceDetailApi.setGamePreset(instanceId, {
      version: requireInstanceVersion(instance.version),
      gamePresetId,
    });
    if (generationRef.current !== generation) {
      return;
    }
    if (updated === undefined || updated === null || (updated.id ?? '') !== instance.id) {
      throw new Error('游戏预设保存回执与当前实例不符；请刷新后核对。');
    }
    const applied =
      updated.gamePreset !== undefined
        ? presetLabel(updated.gamePreset)
        : gamePresetId === ''
          ? '通用（未选择游戏预设）'
          : gamePresetId;
    // 不主动重新 GET：PUT 回执只带元数据，整份替换会丢掉节点运行状态并间接请求 Agent。
    // 只合并 gamePresetId/gamePreset/version；之后到达的同版本或更新 GET 结果自动以 GET 为准。
    setPresetOverride({
      instanceId: instance.id,
      version: updated.version,
      gamePresetId: updated.gamePresetId ?? '',
      gamePreset: updated.gamePreset,
      backupKind: updated.backupKind,
      hasGameConfigFiles: updated.hasGameConfigFiles,
      hasDirectoryBackups: updated.hasDirectoryBackups,
    });
    setDirectoryBackupsOpen(false);
    showNotice(
      'success',
      `已保存游戏预设「${applied}」：仅更新面板元数据。`,
    );
  };

  const handleCopyWorkDir = async () => {
    if (instance === undefined) {
      return;
    }
    const path = directoryDisplay.path.trim() === '' ? instance.workDir : directoryDisplay.path;
    await copyWithNotice(
      path,
      directoryDisplay.mapped ? '授权根内工作目录' : '工作目录',
      workDirRef.current,
    );
  };

  if (instance === undefined) {
    const loadError = detail.error;
    const denied = loadError !== undefined && /返回 (403|404)/.test(loadError);
    return (
      <div className={styles.page}>
        <Button theme="borderless" icon={<IconArrowLeft />} onClick={onBack}>
          返回实例列表
        </Button>
        {loadError === undefined ? (
          <div className={styles.loadingBox} role="status" aria-live="polite" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={10} />} loading />
          </div>
        ) : (
          <InlineNotice
            type={denied ? 'warning' : 'danger'}
            title={denied ? '没有访问权限或实例不存在' : '读取实例详情失败'}
            description={
              denied
                ? `${loadError}。可能未分配给当前账号、已被删除，或已到期失去访问权限。`
                : `${loadError}。可以重试；不会因此派发任何操作。`
            }
          />
        )}
        <div className={styles.actions}>
          {loadError === undefined ? null : (
            <Button icon={<IconRefresh />} onClick={reload}>
              重试读取
            </Button>
          )}
          <Button onClick={onBack}>返回实例列表</Button>
        </div>
      </div>
    );
  }

  if (offline) {
    // 节点离线：内容区严格只显示这一句，不挂载实例操作、弹窗、终端、资源或游戏配置
    return (
      <div className={styles.page}>
        <div ref={offlineRef} className={styles.offlineBoard} tabIndex={-1}>
          <Typography.Title heading={4} component="h1" className={styles.offlineText}>
            节点离线，请联系管理员核实
          </Typography.Title>
        </div>
      </div>
    );
  }

  const running = isRunningState(instance.state);
  const storage = instance.storage;
  const storageLocked = storage?.locked === true;
  const rawStorageReason = (storage?.reason ?? '').trim();
  const storageReason =
    rawStorageReason === ''
      ? '磁盘占用已超出配额或尚未核实。'
      : /[。！？.!?]$/.test(rawStorageReason)
        ? rawStorageReason
        : `${rawStorageReason}。`;
  const hasRun = instance.runId !== undefined && instance.runId !== '';
  // 只有在办操作才屏蔽冲突动作；completed/failed/needsReview 是历史结果，不挡电源
  const operationOngoing = operationInFlight(extras.operationStatus);
  const foreignOperation =
    extras.operationId !== undefined &&
    operationOngoing &&
    !pendingOps.some((operation) => operation.operationId === extras.operationId);
  const blockedActions = (() => {
    const blocked = new Set<PowerAction>();
    for (const operation of pendingOps) {
      blocked.add(operation.action);
    }
    // 有任何在办操作时都不另开新代次；强停由状态与 forceStop 能力决定，不在这里连坐
    if (pendingOps.length > 0) {
      blocked.add('start');
    }
    if (foreignOperation) {
      blocked.add('start');
      blocked.add('stop');
      blocked.add('restart');
    }
    return [...blocked];
  })();
  const blockedReason = extras.deleting
    ? '实例正在删除流程中，不能派发电源、编辑或分配操作。'
    : undefined;
  // 只有后端标记的已知中断删除候选才开放「继续清理」；其余删除中保护不变
  const resumeDelete = extras.canResumeDeletion === true;
  // 终端与资源的能力在上面按实际运行代次算好，这里不再按已保存配置重复推断
  const savedModeHasTerminal = instance.mode === 'pty' || instance.mode === 'docker';
  // 保存新运行方式不改变当前代次：状态提示与资源视图按活动代次的 runMode 说当前事实
  const hasActiveRun = activeRunGeneration(instance.state, instance.runId);
  const currentRunMode = activeRunMode(instance.runMode, instance.mode, hasActiveRun);
  const currentRunHasTerminal = currentRunMode === 'pty' || currentRunMode === 'docker';
  const savedModeChanged = modeChangedSinceRun(instance.runMode, instance.mode, hasActiveRun);
  /**
   * 控制台主区视图：已核实的普通进程代次优先于 terminalView。
   * stopping/exited 且已保存 PTY、实际跑普通进程时 showTerminal 会误判成终端；
   * 活跃 PTY/Docker 的核实终端仍优先，普通进程停止后仍按原代次读尾部日志。
   */
  const consoleDecision = consoleViewOf({
    terminalAvailable,
    terminalView,
    runMode: terminalIdentity.runMode,
    savedMode: instance.mode,
    runId: terminalIdentity.runId,
  });
  const uptime = formatUptime(instance.run?.startedAt, now);
  const stateNote = instanceStateNote({
    state: instance.state,
    observedAt: instance.observedAt,
    expiryPending: extras.expiryPending === true,
  });
  const configRows = savedConfigRows(instance.config);
  // 游戏配置入口优先按后端明确的配置文件能力；旧后端缺字段时保留已绑定即显示。
  const presetBound = hasPresetBound;
  const presetText = presetBindingText(instance);
  const showingConfigs = activeView === 'configs' && gameConfigEntryVisible;
  const modsAction = sessionState.user && !extras.deleting && (
    <MinecraftModsAction
      key={JSON.stringify([sessionState.user.username, sessionState.user.role, instance.nodeId, instance.id])}
      instance={instance}
      username={sessionState.user.username}
      detailError={detail.error}
    />
  );

  const isMinecraft = backdropSpec.kind === 'minecraft-cave';

  return (
    <>
      <GameBackdropLayer spec={backdropSpec} />
      <MinecraftThemeProvider active={isMinecraft}>
      <div
        className={joinClassNames(
          styles.page,
          (backdropSpec.kind !== 'none' || userBackdropActive) && styles.pageWithBackdrop,
          isMinecraft && mcStyles.mcDetailScope,
          isMinecraft && styles.mcDetail,
        )}
      >
      <div className={styles.shell}>
        <aside className={styles.rail} aria-label="实例功能">
          <Button
            theme="borderless"
            icon={<IconArrowLeft />}
            className={styles.backButton}
            onClick={() => guardLeaveConfigs(onBack)}
          >
            返回实例列表
          </Button>

          <nav className={styles.railNav} aria-label="实例视图">
            <Button
              theme="borderless"
              icon={<IconTerminal />}
              className={`${styles.railItem} ${!showingConfigs ? styles.railItemActive : ''}`}
              aria-current={!showingConfigs ? 'page' : undefined}
              onClick={() => guardLeaveConfigs(() => setActiveView('console'))}
            >
              控制台
            </Button>
            {gameConfigEntryVisible ? (
              <Button
                theme="borderless"
                icon={<IconCode />}
                className={`${styles.railItem} ${showingConfigs ? styles.railItemActive : ''}`}
                aria-current={showingConfigs ? 'page' : undefined}
                disabled={extras.deleting}
                onClick={() => setActiveView('configs')}
              >
                游戏配置
              </Button>
            ) : null}
            {instance.minecraftSaveEdition ? (
              <Button
                theme="borderless"
                icon={<IconHistory />}
                className={styles.railAction}
                aria-haspopup="dialog"
                aria-expanded={savesOpen}
                disabled={extras.deleting}
                onClick={() => setSavesOpen(true)}
              >
                存档管理 <IconChevronRight className={styles.railChevron} aria-hidden="true" />
              </Button>
            ) : null}
            {directoryBackupsVisible ? (
              <Button
                theme="borderless"
                icon={<IconHistory />}
                className={styles.railAction}
                aria-haspopup="dialog"
                aria-expanded={directoryBackupsOpen}
                disabled={extras.deleting}
                onClick={() => setDirectoryBackupsOpen(true)}
              >
                游戏备份 <IconChevronRight className={styles.railChevron} aria-hidden="true" />
              </Button>
            ) : null}
            {modsAction}
          </nav>

          <div className={styles.railActions}>
            <Button
              theme="borderless"
              icon={<IconFolder />}
              className={styles.railAction}
              aria-haspopup="dialog"
              aria-expanded={filesOpen}
              disabled={extras.deleting}
              onClick={() => {
                if (!filesOpen) {
                  fileTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                  setFilesOpen(true);
                }
                setFilesFocusSignal((signal) => signal + 1);
              }}
            >
              文件管理 <IconChevronRight className={styles.railChevron} aria-hidden="true" />
            </Button>
            <Button
              theme="borderless"
              icon={<IconBolt />}
              className={styles.railAction}
              aria-haspopup="dialog"
              aria-expanded={eventsOpen}
              disabled={extras.deleting}
              onClick={() => setEventsOpen(true)}
            >
              事件管理 <IconChevronRight className={styles.railChevron} aria-hidden="true" />
            </Button>
            <Button
              theme="borderless"
              icon={<IconCalendarClock />}
              className={styles.railAction}
              aria-haspopup="dialog"
              aria-expanded={schedulesOpen}
              disabled={extras.deleting}
              onClick={() => setSchedulesOpen(true)}
            >
              定时任务 <IconChevronRight className={styles.railChevron} aria-hidden="true" />
            </Button>
            <Button
              theme="borderless"
              icon={<IconLink />}
              className={styles.railAction}
              aria-haspopup="dialog"
              aria-expanded={tunnelsOpen}
              disabled={extras.deleting}
              onClick={() => {
                setTunnelsMounted(true);
                setTunnelsOpen(true);
              }}
            >
              内网穿透 <IconChevronRight className={styles.railChevron} aria-hidden="true" />
            </Button>
          </div>
          {isAdmin ? (
            <div className={styles.railActions}>
              {instance.instanceTemplate !== undefined &&
              nodeMode.view?.mode === 'multi' &&
              !nodeMode.preview.active ? (
                <Button
                  theme="borderless"
                  icon={<IconTemplate />}
                  className={styles.railAction}
                  aria-haspopup="dialog"
                  aria-expanded={templateMaintenanceOpen}
                  disabled={extras.deleting}
                  onClick={() => setTemplateMaintenanceOpen(true)}
                >
                  更新/重装
                  <IconChevronRight className={styles.railChevron} aria-hidden="true" />
                </Button>
              ) : null}
              {steamMaintenanceAvailable ? (
                <Button
                  theme="borderless"
                  icon={<IconSync />}
                  className={styles.railAction}
                  aria-haspopup="dialog"
                  aria-expanded={deploymentOpen}
                  disabled={extras.deleting}
                  onClick={() => setDeploymentOpen(true)}
                >
                  更新 / 校验 / 重装
                  <IconChevronRight className={styles.railChevron} aria-hidden="true" />
                </Button>
              ) : null}
              <Button
                theme="borderless"
                icon={<IconEdit />}
                className={styles.railAction}
                aria-haspopup="dialog"
                disabled={extras.deleting}
                onClick={() => setEditing(true)}
              >
                编辑实例
                <IconChevronRight className={styles.railChevron} aria-hidden="true" />
              </Button>
              <Button
                theme="borderless"
                icon={<IconUserGroup />}
                className={styles.railAction}
                aria-haspopup="dialog"
                disabled={extras.deleting}
                onClick={() => setAssigning(true)}
              >
                分配实例
                <IconChevronRight className={styles.railChevron} aria-hidden="true" />
              </Button>
              <Button
                theme="borderless"
                type="danger"
                icon={<IconDelete />}
                className={styles.railAction}
                aria-haspopup="dialog"
                disabled={extras.deleting && !resumeDelete}
                onClick={() => setDeleting(true)}
              >
                {resumeDelete ? '继续清理实例' : '删除实例'}
              </Button>
            </div>
          ) : null}
        </aside>

        <div className={styles.main}>
          <header className={styles.hero}>
            <div className={styles.identity}>
              <span className={styles.avatar} data-tone={stateMeta.tone} aria-hidden="true">
                {isMinecraft ? renderMinecraftAvatarIcon(instance) : <IconServer />}
              </span>
              <div className={styles.identityText}>
                <div className={styles.titleRow} ref={headingRef} tabIndex={-1}>
                  <Typography.Title heading={4} component="h1" className={styles.title}>
                    {instance.name}
                  </Typography.Title>
                  <DocsGuideButton articleId="manage-instances" variant="icon" />
                  <span className={styles.statusInline}>
                    <StatusDot tone={stateMeta.tone} pulse={running} />
                    <Tag size="small" type="light" color={stateMeta.tone}>
                      {stateMeta.label}
                    </Tag>
                  </span>
                  {statusMeta.kind === 'normal' ? null : (
                    <Tag size="small" type="light" color={statusMeta.tone}>
                      {statusMeta.label}
                    </Tag>
                  )}
                  <Tag size="small" type="ghost" color="grey">
                    {modeMeta.label}
                  </Tag>
                  {presetBound ? (
                    <Tooltip content={`游戏预设：${presetText}`} trigger="hover">
                      <Tag size="small" type="ghost" color="blue">
                        {presetText}
                      </Tag>
                    </Tooltip>
                  ) : null}
                  {marketTag === undefined ? null : (
                    <Tooltip content={`市场游戏 ID：${marketTag.id}`} trigger="hover">
                      <Tag size="small" type="light" color="teal">
                        {marketTag.label}
                      </Tag>
                    </Tooltip>
                  )}
                  {extras.expiryPending ? (
                    <Tag size="small" type="light" color="amber">
                      到期待停
                    </Tag>
                  ) : null}
                  {expiryMeta.expired && !extras.expiryPending ? (
                    <Tag size="small" type="light" color="amber">
                      已到期
                    </Tag>
                  ) : null}
                </div>
              </div>
            </div>
            <div className={styles.heroActions}>
              <PowerBar
                state={instance.state}
                hasRun={hasRun}
                busy={dispatching !== null}
                activeAction={dispatching}
                gracefulStop={extras.gracefulStop === true}
                forceStop={extras.forceStop === true}
                blockedActions={blockedActions}
                blockedReason={blockedReason}
                storage={storage}
                onAction={handlePower}
              />
              {isAdmin && extras.operationId !== undefined ? (
                <Tooltip
                  content={
                    operationOngoing
                      ? `有操作在办（#${extras.operationId}），点击查看步骤`
                      : `查看最近操作步骤（#${extras.operationId}）`
                  }
                  trigger="hover"
                >
                  <Button
                    theme={operationOngoing ? 'light' : 'borderless'}
                    type={operationOngoing ? 'primary' : 'tertiary'}
                    icon={<IconHistory />}
                    aria-label="查看操作步骤"
                    onClick={() => setOperationView(extras.operationId ?? null)}
                  />
                </Tooltip>
              ) : null}
              <Tooltip content="刷新实例状态" trigger="hover">
                <Button
                  icon={<IconRefresh />}
                  aria-label="刷新实例详情"
                  loading={detail.phase === 'loading'}
                  onClick={() => {
                    setNotice(null);
                    reload();
                  }}
                />
              </Tooltip>
            </div>
          </header>

          {notice === null ? null : (
            <ToastNotice
              type={notice.tone}
              theme="light"
              description={notice.text}
              onClose={() => setNotice(null)}
            />
          )}

          {detail.error === undefined ? null : (
            <InlineNotice
              type="warning"
              title="刷新详情失败"
              description={`${detail.error}。当前显示上一次成功读取的结果；可重试，重放前请核对原操作。`}
            />
          )}

          {extras.deleting ? (
            <InlineNotice
              type={resumeDelete ? 'warning' : 'danger'}
              title={resumeDelete ? '该实例的删除已中断，可继续清理' : '该实例正在删除流程中'}
              description={
                resumeDelete
                  ? '原实例定义已删除，不会重做停止或删除定义。可在左侧「继续清理实例」重新预览剩余范围，倒计时后手动确认；其他操作仍停用。'
                  : '已停止派发新的电源、编辑或分配操作。删除结果以删除清单与操作回执为准。'
              }
            />
          ) : null}

          {extras.expiryPending ? (
            <InlineNotice
              type="warning"
              title="已到期，等待停机"
              description="到期策略已保存。节点重新在线或面板重启后会核对并按策略停机。"
            />
          ) : null}

          {expiryMeta.expired ? (
            <InlineNotice
              type="warning"
              description={`${expiryMeta.label} 已到期：${
                isAdmin
                  ? `普通用户的操作已被阻止；${expiryPolicyText(expiryMeta)}。`
                  : '本实例已到期，相关操作与长连接已关闭；请联系超级管理续期。'
              }`}
            />
          ) : null}

          {storageLocked ? (
            <InlineNotice
              type="warning"
              title="磁盘使用受限"
              description={`${storageReason} 文件上传与编辑、控制台输入、实例普通编辑、启动和重启已停用；仍可查看、下载、读日志和删除文件。${
                isAdmin
                  ? '可在「编辑实例」中仅调整磁盘配额，保存后不会自动启动实例。'
                  : '请联系超级管理员调整配额。'
              }`}
            />
          ) : null}

          {isAdmin && (instance.deploymentError ?? '').trim() !== '' ? (
            <InlineNotice
              type="danger"
              title="最近一次 Steam 部署失败"
              description={`${instance.deploymentError}。请按原任务核对节点上的目录与进程，再从「更新 / 校验 / 重装」重新选择操作。`}
            />
          ) : null}

          {savedModeChanged ? (
            <InlineNotice
              type="info"
              title="运行方式将在下次启动生效"
              description={`已保存的运行方式为「${modeMeta.label}」，当前代次仍按「${instanceModeMeta(currentRunMode).label}」运行；下次启动生效。`}
            />
          ) : null}

          <div className={`${styles.consoleView} ${showingConfigs ? styles.viewHidden : ''}`}>
          <section className={styles.consoleDeck} aria-label="控制台与实例状态">
            <div
              className={styles.factStrip}
              data-cols={isAdmin ? '4' : '3'}
              aria-label="实例摘要"
            >
              <article className={styles.factTile}>
                <span className={styles.factIconBox} data-tone="primary" aria-hidden="true">
                  <IconServer />
                </span>
                <div className={styles.factBody}>
                  <div className={styles.factTopRow}>
                    <span className={styles.factValueText} title={instance.nodeName ?? instance.nodeId}>
                      {instance.nodeName ?? instance.nodeId}
                    </span>
                    <Tag size="small" type="ghost" color="grey">
                      {instance.runMode ?? modeMeta.label}
                    </Tag>
                  </div>
                  <Tooltip content={`节点 ID：${instance.nodeId} · 实例 ID：${instance.id}`} trigger="hover">
                    <span className={`${styles.factSubText} ${styles.mono}`}>{instance.nodeId}</span>
                  </Tooltip>
                </div>
              </article>

              <article className={styles.factTile}>
                <span className={styles.factIconBox} data-tone={stateMeta.tone} aria-hidden="true">
                  <IconClock />
                </span>
                <div className={styles.factBody}>
                  <div className={styles.factTopRow}>
                    <span className={styles.statusInline}>
                      <StatusDot tone={stateMeta.tone} pulse={running} />
                      <span className={styles.factValueText}>{stateMeta.label}</span>
                    </span>
                    {running && uptime !== '' ? (
                      <span className={`${styles.factUptimeChip} ${styles.mono}`}>{uptime}</span>
                    ) : null}
                  </div>
                  <Tooltip content={stateNote === '' ? `实例 ID ${instance.id}` : stateNote} trigger="hover">
                    <span className={styles.factSubText}>
                      {instance.observedAt === undefined
                        ? `实例 ${instance.id}`
                        : formatChinaTimestamp(instance.observedAt)}
                    </span>
                  </Tooltip>
                </div>
              </article>

              {isAdmin ? (
                <article className={styles.factTile}>
                  <span className={styles.factIconBox} data-tone="info" aria-hidden="true">
                    <IconFolder />
                  </span>
                  <div className={styles.factBody}>
                    <div className={styles.workDirRow}>
                      <span
                        ref={workDirRef}
                        className={styles.workDirPath}
                        title={
                          directoryDisplay.path === ''
                            ? undefined
                            : directoryDisplay.mapped
                              ? `宿主路径：${directoryDisplay.hostPath}`
                              : directoryDisplay.path
                        }
                      >
                        {directoryDisplay.path === '' ? '—' : directoryDisplay.path}
                      </span>
                      {directoryDisplay.outsideRoot ? (
                        <Tag size="small" type="ghost" color="grey">
                          宿主路径
                        </Tag>
                      ) : null}
                      <Tooltip
                        content={directoryDisplay.mapped ? '复制授权根内路径' : '复制工作目录'}
                        trigger="hover"
                      >
                        <Button
                          theme="borderless"
                          size="small"
                          icon={<IconCopy />}
                          aria-label={directoryDisplay.mapped ? '复制授权根内路径' : '复制工作目录'}
                          disabled={directoryDisplay.path === ''}
                          onClick={() => void handleCopyWorkDir()}
                        />
                      </Tooltip>
                    </div>
                    {directoryDisplay.mapped ? (
                      <span className={styles.factSubText} title={directoryDisplay.hostPath}>
                        宿主路径 <span className={styles.mono}>{directoryDisplay.hostPath}</span>
                      </span>
                    ) : null}
                  </div>
                </article>
              ) : null}

              <article className={styles.factTile}>
                <span className={styles.factIconBox} data-tone={expiryMeta.expired ? 'amber' : 'neutral'} aria-hidden="true">
                  <IconUserGroup />
                </span>
                <div className={styles.factBody}>
                  <div className={styles.factTopRow}>
                    <span className={styles.factValueText}>
                      {isAdmin ? assignmentText(instance.memberIds) : '已授权访问'}
                    </span>
                    <InfoHint
                      label="分配与到期策略说明"
                      content={`${expiryMeta.at === undefined ? expiryMeta.label : `${expiryMeta.label}（北京时间）`} · ${expiryPolicyText(expiryMeta)}`}
                    />
                  </div>
                  <span className={styles.factSubText}>
                    {expiryMeta.at === undefined ? expiryMeta.label : `${expiryMeta.label} 北京时间`}
                  </span>
                </div>
              </article>
            </div>

            {storage === undefined ? null : <StorageUsage storage={storage} />}

            <div className={styles.consolePrimary}>
              <ConnectionAddresses connections={instance.connections} state={instance.state} />
              <TunnelAddresses
                instanceId={instance.id}
                refreshKey={`${detail.updatedAt ?? 0}:${tunnelRefresh}`}
              />
              {consoleDecision.view === 'terminal' ? (
                <TerminalPanel
                  key={`${terminalIdentity.instanceId}:${terminalIdentity.runId}`}
                  instanceId={instance.id}
                  instanceName={instance.name}
                  nodeId={instance.nodeId}
                  nodeName={instance.nodeName}
                  state={instance.state}
                  runId={terminalIdentity.runId === '' ? undefined : terminalIdentity.runId}
                  runMode={terminalIdentity.runMode === '' ? undefined : terminalIdentity.runMode}
                  capable={terminalAvailable}
                  storageLocked={storageLocked}
                  onAccessLost={reload}
                  onExited={reload}
                  onStale={reload}
                />
              ) : consoleDecision.view === 'logs' ? (
                /* 活动代次是普通进程：终端区域换成只读日志；同代次运行→停止不重挂，换代次才换 key */
                <LogsPanel
                  key={`${instance.id}:log:${consoleDecision.logRunId ?? 'latest'}`}
                  instanceId={instance.id}
                  instanceName={instance.name}
                  nodeId={instance.nodeId}
                  nodeName={instance.nodeName}
                  runId={consoleDecision.logRunId}
                  live={running || isStoppingState(instance.state)}
                  onSettled={reload}
                />
              ) : (
                <div className={styles.statusPanel}>
                  <div className={styles.statusPanelHead}>
                    <span className={styles.statusPanelIcon} aria-hidden="true">
                      <IconTerminal />
                    </span>
                    <span className={styles.statusPanelTitle}>
                      {currentRunHasTerminal ? '终端未连接' : '无网页终端'}
                    </span>
                    <InfoHint
                      label="终端状态说明"
                      content={
                        currentRunHasTerminal
                          ? running || isStoppingState(instance.state)
                            ? `当前代次为${instanceModeMeta(currentRunMode).label}，但暂时没有可附着的网页终端；请刷新或核对节点状态。`
                            : isStoppedState(instance.state)
                              ? '程序未运行，没有可附着的运行代次；启动实例后这里会显示实时终端。'
                              : '当前没有可附着的网页终端；启动完成或刷新后这里会显示实时终端。'
                          : savedModeHasTerminal
                            ? '当前代次为普通进程，没有网页终端；下次以 PTY 启动后显示终端。'
                            : '普通进程没有终端输入，请使用电源按钮启停并查看下方资源读数。'
                      }
                    />
                  </div>
                  <dl className={styles.dl}>
                    <div>
                      <dt>状态</dt>
                      <dd>
                        <span className={styles.statusInline}>
                          <StatusDot tone={stateMeta.tone} pulse={running} />
                          <Tag size="small" type="light" color={stateMeta.tone}>
                            {stateMeta.label}
                          </Tag>
                        </span>
                      </dd>
                    </div>
                    <div>
                      <dt>运行代次</dt>
                      <dd className={styles.mono}>{instance.runId ?? '—'}</dd>
                    </div>
                    <div>
                      <dt>运行时长</dt>
                      <dd>{running && uptime !== '' ? uptime : '—'}</dd>
                    </div>
                  </dl>
                </div>
              )}
            </div>
          </section>

          {showResources ? (
            <ResourcePanel
              instanceId={instance.id}
              mode={currentRunMode}
              state={instance.state}
              runId={instance.runId}
              capable={showResources}
            />
          ) : null}

          {isAdmin ? (
            <section className={styles.configGrid} aria-label="运行信息与配置参数">
              <article className={styles.panel}>
                <div className={styles.panelHead}>
                  <span className={styles.panelHeadIcon} aria-hidden="true">
                    <IconActivity />
                  </span>
                  <h3 className={styles.subTitle}>当前运行</h3>
                </div>
                {hasRun ? (
                  <dl className={styles.dl}>
                    <div>
                      <dt>运行代次</dt>
                      <dd className={styles.mono}>{instance.runId}</dd>
                    </div>
                    <div>
                      <dt>运行方式</dt>
                      <dd>{instance.runMode ?? '—'}</dd>
                    </div>
                    <div>
                      <dt>启动时间</dt>
                      <dd className={styles.mono}>{formatChinaTimestamp(instance.run?.startedAt)}</dd>
                    </div>
                    <div>
                      <dt>终端尺寸</dt>
                      <dd className={styles.mono}>
                        {instance.run?.cols === undefined || instance.run?.rows === undefined
                          ? '—'
                          : `${instance.run.cols} × ${instance.run.rows}`}
                      </dd>
                    </div>
                    <div>
                      <dt>实例编号</dt>
                      <dd className={styles.mono}>{instance.id}</dd>
                    </div>
                  </dl>
                ) : (
                  <dl className={styles.dl}>
                    <div>
                      <dt>运行代次</dt>
                      <dd className={styles.mono}>—</dd>
                    </div>
                    <div>
                      <dt>最近观测</dt>
                      <dd className={styles.mono}>{formatChinaTimestamp(instance.observedAt)}</dd>
                    </div>
                    <div>
                      <dt>实例编号</dt>
                      <dd className={styles.mono}>{instance.id}</dd>
                    </div>
                  </dl>
                )}
              </article>

              <article className={styles.panel}>
                <div className={styles.panelHead}>
                  <span className={styles.panelHeadIcon} aria-hidden="true">
                    <IconSetting />
                  </span>
                  <h3 className={styles.subTitle}>运行参数</h3>
                  <InfoHint
                    label="参数生效与口径说明"
                    content="启动参数与运行方式在下次启动生效；停止命令适用于 PTY 或 Docker。端口变量在保存时替换为实际端口号。"
                  />
                </div>
                {instance.config === undefined ? (
                  <Empty title="未返回配置字段" />
                ) : (
                  <dl className={styles.dl}>
                    {configRows.map(([label, value]) => (
                      <div key={label}>
                        <dt>{label}</dt>
                        <dd className={styles.wrapAny}>{value}</dd>
                      </div>
                    ))}
                    {instance.mode === 'pty' || instance.mode === 'docker' || (instance.stopInput ?? '') !== '' ? (
                      <div>
                        <dt>停止命令</dt>
                        <dd>
                          {instance.stopInput === undefined || instance.stopInput === null || instance.stopInput === ''
                            ? '未设置'
                            : `已设置（${new TextEncoder().encode(instance.stopInput).length} B）${
                                instance.mode === 'native'
                                  ? '；仅用于停止仍按 PTY 运行的原代次，普通进程不使用'
                                  : ''
                              }`}
                        </dd>
                      </div>
                    ) : null}
                    <div>
                      <dt>游戏预设</dt>
                      <dd className={styles.wrapAny}>{presetText}</dd>
                    </div>
                    {marketTag === undefined ? null : (
                      <>
                        <div>
                          <dt>市场游戏</dt>
                          <dd className={styles.wrapAny}>
                            {marketTag.label} <span className={styles.mono}>{marketTag.id}</span>
                          </dd>
                        </div>
                        {steamMaintenanceAvailable ? (
                          <>
                            <div>
                              <dt>Steam 账号</dt>
                              <dd className={styles.mono}>
                                {(instance.steamAccountId ?? '').trim() === ''
                                  ? '未绑定节点账号'
                                  : instance.steamAccountId}
                              </dd>
                            </div>
                            <div>
                              <dt>Steam 分支</dt>
                              <dd className={styles.mono}>
                                {steamBranchDisplayLabel(instance.steamBranch)}
                              </dd>
                            </div>
                          </>
                        ) : null}
                      </>
                    )}
                  </dl>
                )}
              </article>
            </section>
          ) : null}
          </div>

          {showingConfigs ? (
            <GameConfigDialog
              key={`game-config-${instance.id}`}
              instanceId={instance.id}
              instanceName={instance.name}
              presetSummary={instance.gamePreset}
              instancePresetId={instance.gamePresetId ?? instance.gamePreset?.id}
              storageLocked={storageLocked}
              leaveGuardRef={configLeaveGuardRef}
              onClose={() => setActiveView('console')}
            />
          ) : null}
        </div>
      </div>

      <EventsDialog
        visible={eventsOpen}
        instanceId={instance.id}
        instanceName={instance.name}
        expired={expiryMeta.expired}
        onClose={() => setEventsOpen(false)}
        onSaved={reload}
      />

      {instance.minecraftSaveEdition ? (
        <SavesDialog
          key={`saves-${instance.id}`}
          visible={savesOpen}
          id={instance.id}
          edition={instance.minecraftSaveEdition}
          admin={isAdmin}
          close={() => setSavesOpen(false)}
          schedule={() => {
            setSavesOpen(false);
            setBackupDraft(true);
            setSchedulesOpen(true);
          }}
        />
      ) : null}
      {directoryBackupsVisible ? (
        <DirectoryBackupsDialog
          key={`directory-backups-${instance.id}`}
          visible={directoryBackupsOpen}
          instanceId={instance.id}
          instanceName={instance.name}
          close={() => setDirectoryBackupsOpen(false)}
          schedule={() => {
            setDirectoryBackupsOpen(false);
            setBackupDraft(true);
            setSchedulesOpen(true);
          }}
        />
      ) : null}
      <SchedulesDialog
        backupDraft={backupDraft}
        edition={instance.minecraftSaveEdition}
        visible={schedulesOpen}
        instanceId={instance.id}
        instanceName={instance.name}
        expired={expiryMeta.expired}
        deleting={extras.deleting === true}
        onClose={() => { setSchedulesOpen(false); setBackupDraft(false); }}
        onChanged={reload}
      />

      {tunnelsMounted ? (
        <InstanceTunnelsDialog
          visible={tunnelsOpen}
          instanceId={instance.id}
          instanceName={instance.name}
          nodeId={instance.nodeId}
          nodeName={instance.nodeName}
          onClose={() => setTunnelsOpen(false)}
          onChanged={() => setTunnelRefresh((value) => value + 1)}
          onOpenGlobal={
            isAdmin && onOpenTunnels !== undefined
              ? () => {
                  setTunnelsOpen(false);
                  onOpenTunnels();
                }
              : undefined
          }
        />
      ) : null}

      {isAdmin && steamMaintenanceAvailable ? (
        <GameDeploymentDialog
          key={`game-deployment-${instance.id}`}
          visible={deploymentOpen}
          instance={instance}
          nodeOs={directoryOptions.data?.os}
          onClose={() => setDeploymentOpen(false)}
          onRefresh={reload}
        />
      ) : null}

      {isAdmin && instance.instanceTemplate !== undefined &&
      nodeMode.view?.mode === 'multi' && !nodeMode.preview.active ? (
        <TemplateMaintenanceDialog
          key={`template-maintenance-${instance.id}-${instance.instanceTemplate.version}`}
          visible={templateMaintenanceOpen}
          instance={instance}
          onClose={() => setTemplateMaintenanceOpen(false)}
          onRefresh={reload}
        />
      ) : null}

      <Modal
        title={`立即终止：${instance.name}`}
        visible={confirmForce}
        className={isMinecraft ? mcStyles.mcModal : undefined}
        width={480}
        maskClosable={false}
        onCancel={() => setConfirmForce(false)}
        onOk={() => {
          setConfirmForce(false);
          void runPower('forceStop', instance.name);
        }}
        okText="立即终止"
        okType="danger"
        cancelText="取消"
      >
        <p className={styles.dialogNote}>
          立即终止只对仍在等待的原停止任务生效：对原代次的原生进程树或容器直接强停，不再等待旧停止任务排完。
          可能丢失未保存的游戏进度；退出结果以节点返回的原代次状态为准。
        </p>
      </Modal>

      {isAdmin ? (
        <EditInstanceDialog
          key={`edit-${instance.id}`}
          visible={editing}
          instance={instance as InstanceDetail}
          onClose={() => setEditing(false)}
          onSave={handleSaveEdit}
          onSavePreset={handleSaveGamePreset}
          onSaveStorageQuota={handleSaveStorageQuota}
        />
      ) : null}

      {isAdmin ? (
        <AssignDialog
          key={`assign-${instance.id}`}
          visible={assigning}
          instance={instance as InstanceDetail}
          onClose={() => setAssigning(false)}
          onSaved={(updated) => {
            setAssigning(false);
            showNotice('success', `已更新「${updated.name}」的分配与期限。`);
            reload();
          }}
        />
      ) : null}

      {isAdmin ? (
        <DeleteDialog
          key={`delete-${instance.id}`}
          visible={deleting}
          instance={instance as InstanceDetail}
          onClose={() => setDeleting(false)}
          onDeleted={(name) => {
            setDeleting(false);
            Toast.success({ content: `已提交并完成删除「${name}」`, duration: 3 });
            if (onDeleted !== undefined) {
              onDeleted(name);
            } else {
              onBack();
            }
          }}
        />
      ) : null}

      {isAdmin && operationView !== null ? (
        <OperationDialog
          visible
          operationId={operationView}
          onClose={() => setOperationView(null)}
          onReconciled={() => {
            // 原单被核实后（已应用或已结束）在办状态变化：按既有读取刷新实例，电源组据此重算
            setNotice(null);
            reload();
          }}
        />
      ) : null}
      </div>
      </MinecraftThemeProvider>

      {/* 文件管理保持默认风格，不纳入 MC 局部主题；与同级存档窗口的 key 必须不同。 */}
      {filesOpen ? (
        <FilesDialog
          key={`files-${instance.id}`}
          instanceId={instance.id}
          instanceName={instance.name}
          focusSignal={filesFocusSignal}
          storage={storage}
          onStorageChanged={reload}
          onClose={closeFiles}
        />
      ) : null}
    </>
  );
}
