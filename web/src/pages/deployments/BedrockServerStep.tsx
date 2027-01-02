import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
  Collapse,
  Input,
  InputNumber,
  Radio,
  RadioGroup,
  Select,
  Tag,
} from '@douyinfe/semi-ui';
import {
  IconArrowLeft,
  IconExternalOpen,
  IconFolderOpen,
  IconRefresh,
  IconSetting,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { ApiError } from '../../api/http';
import type { NodeRecord } from '../../api/nodes';
import {
  gameDeploymentsApi,
  type MinecraftBedrockCatalog,
  type MinecraftBedrockMode,
  type MinecraftBedrockEnvironment,
  type MinecraftBedrockSettings,
  type MinecraftOperation,
} from '../../api/gameDeployments';
import type { InstanceNodeOptions } from '../../api/instances';
import { messageOf } from '../../lib/format';
import { DirectoryPicker } from '../instances/DirectoryPicker';
import { DeploymentDestinationChoice } from './DeploymentDestinationChoice';
import mcStyles from './minecraftTheme.module.css';
import {
  directoryRootOf,
  directoryViewSwitchNotice,
  hostPathFromVirtual,
  looksLikeHostPath,
  switchDirectoryView,
  type DirectoryViewMode,
} from '../instances/directoryModel.ts';
import {
  BEDROCK_SETTINGS_NOTICE,
  BEDROCK_DIFFICULTIES,
  BEDROCK_GAMEMODES,
  BEDROCK_TRANSPORTS,
  bedrockAcceptedSucceeded,
  bedrockCatalogTrusted,
  bedrockDirectorySuggestion,
  bedrockDockerImageSignature,
  bedrockEnvironmentRunnable,
  bedrockEnvironmentTrusted,
  bedrockEulaUrl,
  bedrockModeLabel,
  bedrockReceiptMatches,
  resolveBedrockRunner,
  bedrockSettingErrors,
  bedrockSourceText,
  bedrockSubmitFailureUncertain,
  bedrockSubmitNotice,
  buildBedrockSubmission,
  defaultBedrockDraft,
  validateBedrockDirectory,
  validateBedrockName,
  validateBedrockSettings,
  validateBedrockVersion,
  type BedrockDraft,
  type BedrockDockerImageCandidate,
  type BedrockSubmissionRequest,
} from './bedrockModel';
import { utf8ByteLength } from './minecraftModel';
import {
  createRequestId,
  deploymentGenerationStale,
} from './model';
import type { BedrockEnvironmentPhase } from './useBedrockEnvironment';
import type { NodeResourcePhase } from './useNodeDeployData';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

export interface BedrockServerStepProps {
  node: NodeRecord;
  environment: MinecraftBedrockEnvironment | undefined;
  environmentPhase: BedrockEnvironmentPhase;
  environmentError: string | undefined;
  options: InstanceNodeOptions | undefined;
  optionsPhase: NodeResourcePhase;
  typeSupported: boolean;
  typesLoading: boolean;
  stepText: string;
  backLabel?: string;
  onBack: () => void;
  onSubmitted: (
    operation: MinecraftOperation,
    context: { instanceName: string; nodeName: string },
  ) => void;
  /** 受理回执不明时把原编号交给页面只读核对，不重发 */
  onUncertain: (
    operation: MinecraftOperation,
    context: { instanceName: string; nodeName: string },
  ) => void;
  /** 提交前核对目标节点与共享上下文；只读校验，不重发任何任务 */
  onBeforeSubmit: (expectedNodeId: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 前往当前节点的环境管理，处理缺失或待更新的镜像 */
  onOpenEnvironment: (nodeId: string) => void;
  /** 重新读取当前节点环境（含运行方式与可用镜像）；不提交部署 */
  onReloadEnvironment: () => void;
}

type CatalogPhase = 'idle' | 'loading' | 'ready' | 'error';

interface CatalogState {
  key: string;
  phase: CatalogPhase;
  catalog?: MinecraftBedrockCatalog;
  error?: string;
}

function textValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Bedrock 部署最后一步：官方当前稳定版、独立空目录、实例名、全部 Bedrock 设置与 EULA。
 * 组件由页面按节点 ID 重建；旧节点的目录草稿、版本和迟到回执不进入新节点。
 */
export function BedrockServerStep({
  node,
  environment,
  environmentPhase,
  environmentError,
  options,
  optionsPhase,
  typeSupported,
  typesLoading,
  stepText,
  backLabel,
  onBack,
  onSubmitted,
  onUncertain,
  onBeforeSubmit,
  onOpenEnvironment,
  onReloadEnvironment,
}: BedrockServerStepProps) {
  const platform = (environment?.platform ?? '').trim().toLowerCase();
  const windows = platform === 'windows';
  /** 只有本次读取成功且回执编号匹配才可信；刷新中/失败不沿用上一次成功 */
  const environmentTrusted = bedrockEnvironmentTrusted(environment, environmentPhase, node.id);
  /** 旧面板缺少 modes 时不视为可用环境，不声称支持 PTY */
  const ready = environmentTrusted && bedrockEnvironmentRunnable(environment);
  const environmentStale = environment !== undefined && environmentPhase !== 'ready';
  const directoryRoot = directoryRootOf(options);
  const catalogKey = `${node.id}|${platform}`;

  const [draft, setDraft] = useState<BedrockDraft>(() => defaultBedrockDraft(node.id));
  const [catalogState, setCatalogState] = useState<CatalogState>({ key: '', phase: 'idle' });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [dirSwitchNotice, setDirSwitchNotice] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [uncertainOperationId, setUncertainOperationId] = useState('');
  /** 已拿到提交回执（可能直接是失败/待核查/已取消）：冻结表单，按真实阶段提示 */
  const [acceptedOperation, setAcceptedOperation] = useState<MinecraftOperation | undefined>(
    undefined,
  );
  const [submitAttempted, setSubmitAttempted] = useState(false);
  /** 刷新后可用镜像集合变化：即使只剩一个候选，也要求重新确认 */
  const [dockerNeedsConfirm, setDockerNeedsConfirm] = useState(false);
  const [dockerChangeNotice, setDockerChangeNotice] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const requestRef = useRef<BedrockSubmissionRequest | null>(null);
  const catalogAbortRef = useRef<AbortController | null>(null);
  const catalogGenerationRef = useRef(0);
  const dockerSignatureRef = useRef<string | null>(null);
  const dirDirtyRef = useRef(false);
  const suggestionRef = useRef('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dockerReason = (environment?.dockerReason ?? '').trim();
  const dockerSignature = bedrockDockerImageSignature(environment?.dockerImages);
  // 刷新完成到 effect 写入状态之间的当帧也视为需要重新确认，避免短暂自动采用新构建
  const dockerChangedOnRender =
    ready &&
    dockerSignatureRef.current !== null &&
    dockerSignatureRef.current !== '' &&
    dockerSignature !== '' &&
    dockerSignatureRef.current !== dockerSignature &&
    (draft.mode === 'docker' || draft.dockerImageKey !== '');
  const runner = resolveBedrockRunner({
    environment,
    mode: draft.mode,
    dockerChoice: draft.dockerImageKey,
    dockerNeedsConfirm: dockerNeedsConfirm || dockerChangedOnRender,
  });
  const dockerSelection = runner.docker;
  const dockerCandidates = dockerSelection?.candidates ?? [];
  const runnerNotice =
    environmentTrusted && environmentPhase === 'ready' ? runner.requirement : undefined;

  // 刷新后镜像集合变化：作废旧确认与原操作编号；同标签换构建必须重新确认，不能静默沿用。
  useEffect(() => {
    if (!ready) {
      return;
    }
    const previous = dockerSignatureRef.current;
    dockerSignatureRef.current = dockerSignature;
    if (previous === null || previous === dockerSignature) {
      return;
    }
    requestRef.current = null;
    if (previous === '' || dockerSignature === '') {
      if (draft.dockerImageKey !== '') {
        setDraft((prev) => ({ ...prev, dockerImageKey: '' }));
      }
      if (dockerSignature === '') {
        setDockerNeedsConfirm(false);
        setDockerChangeNotice(null);
      }
      return;
    }
    if (draft.mode !== 'docker' && draft.dockerImageKey === '') {
      return;
    }
    setDockerNeedsConfirm(true);
    setDockerChangeNotice(
      '当前节点的可用镜像已变化（同一标签可能已指向新构建）；请重新确认本次要使用的镜像，原确认与原操作编号不会复用。',
    );
    if (draft.dockerImageKey !== '') {
      setDraft((prev) => ({ ...prev, dockerImageKey: '' }));
    }
  }, [ready, dockerSignature, draft.mode, draft.dockerImageKey]);

  /** 读取同一节点的官方当前稳定版；换节点、重新检测环境或迟到响应不得写回旧版本 */
  const loadCatalog = useCallback(() => {
    const generation = ++catalogGenerationRef.current;
    catalogAbortRef.current?.abort();
    catalogAbortRef.current = null;
    if (!ready) {
      setCatalogState({ key: '', phase: 'idle' });
      return;
    }
    const controller = new AbortController();
    catalogAbortRef.current = controller;
    const key = `${node.id}|${platform}`;
    setCatalogState({ key, phase: 'loading' });
    gameDeploymentsApi
      .minecraftBedrockCatalog(node.id, controller.signal)
      .then((catalog) => {
        if (catalogGenerationRef.current !== generation) {
          return;
        }
        if (!bedrockCatalogTrusted(catalog, 'ready', node.id, platform)) {
          setCatalogState({
            key,
            phase: 'error',
            error: '节点返回的 Bedrock 版本、稳定渠道或平台与本次目标不一致，已忽略这次结果；请重新读取后核对。',
          });
          return;
        }
        setCatalogState({ key, phase: 'ready', catalog });
      })
      .catch((error: unknown) => {
        if (catalogGenerationRef.current !== generation || controller.signal.aborted) {
          return;
        }
        setCatalogState({ key, phase: 'error', error: messageOf(error) });
      });
  }, [node.id, platform, ready]);

  useEffect(() => {
    loadCatalog();
    return () => {
      catalogGenerationRef.current += 1;
      catalogAbortRef.current?.abort();
    };
  }, [loadCatalog]);

  // 目录能力晚到时补上默认目录；用户已改过则不覆盖草稿
  const suggestion = useMemo(() => bedrockDirectorySuggestion(options), [options]);
  useEffect(() => {
    if (dirDirtyRef.current) {
      return;
    }
    const key = `${suggestion.directory}|${suggestion.view}|${suggestion.generation ?? ''}`;
    if (suggestionRef.current === key) {
      return;
    }
    suggestionRef.current = key;
    setDraft((previous) => ({
      ...previous,
      directory: suggestion.directory,
      directoryView: suggestion.view,
      directoryGeneration: suggestion.generation ?? '',
    }));
  }, [suggestion]);

  const catalogApplies = catalogState.key === catalogKey;
  const catalogPending =
    ready && (!catalogApplies || catalogState.phase === 'loading' || catalogState.phase === 'idle');
  const trustedCatalog =
    ready &&
    catalogApplies &&
    bedrockCatalogTrusted(catalogState.catalog, catalogState.phase, node.id, platform)
      ? catalogState.catalog
      : undefined;
  const catalogError =
    ready && catalogApplies && catalogState.phase === 'error'
      ? catalogState.error ?? '节点没有返回具体原因'
      : undefined;
  const serverVersion = (trustedCatalog?.serverVersion ?? '').trim();
  const versionIssue = validateBedrockVersion(serverVersion);
  const eulaUrl = bedrockEulaUrl();

  const nameIssue = validateBedrockName(draft.instanceName);
  const settingErrors = bedrockSettingErrors(draft.settings);
  const settingsIssue = validateBedrockSettings(draft.settings);
  const directoryIssue = validateBedrockDirectory(draft.directory, draft.directoryView, platform);
  const templateDestination = draft.destination === 'template';
  const generationStale = !templateDestination && deploymentGenerationStale(
    draft.directoryView,
    draft.directoryGeneration,
    options,
  );
  const resolvedHostHint =
    draft.directoryView === 'file' && directoryRoot !== undefined && draft.directory.trim() !== ''
      ? hostPathFromVirtual(draft.directory, directoryRoot.hostRoot)
      : undefined;
  const hostPathMisplaced =
    draft.directoryView === 'file' &&
    directoryRoot !== undefined &&
    looksLikeHostPath(draft.directory, directoryRoot.hostRoot);
  const showDirectoryIssue = draft.directory !== '' || submitAttempted;

  const acceptedNotice =
    acceptedOperation === undefined
      ? undefined
      : bedrockSubmitNotice(acceptedOperation, draft.instanceName);
  const acceptedPhase = (acceptedOperation?.phase ?? '').trim();
  const acceptedSucceeded =
    acceptedOperation !== undefined && bedrockAcceptedSucceeded(acceptedOperation);
  const acceptedFooterHint =
    acceptedOperation === undefined
      ? ''
      : acceptedPhase === 'failed'
        ? '节点拒绝：原操作编号已保留，可返回修改后重新开始一次部署'
        : acceptedPhase === 'needsReview'
          ? '结果需人工核查：按原操作编号只读核对，本表单不再提交'
          : acceptedPhase === 'cancelled'
            ? '部署已取消：原操作编号已保留，不再重复提交'
              : acceptedSucceeded
              ? draft.destination === 'template'
                ? '已完成：仅创建模板，可在模板页打开'
                : '已完成：实例保持停止，可在下方打开实例'
              : acceptedPhase === 'succeeded'
                ? draft.destination === 'template'
                  ? '回执缺少模板编号：不能视为模板创建完成，请按原操作编号核对'
                  : '回执缺少实例编号：不能视为部署完成，请按原操作编号核对'
                : '已受理：按原操作编号继续查询，本表单不再重复提交';
  const acceptedButtonLabel =
    acceptedOperation === undefined
      ? ''
      : acceptedPhase === 'failed'
        ? '已结束'
        : acceptedPhase === 'needsReview'
          ? '待核查'
          : acceptedPhase === 'cancelled'
            ? '已取消'
            : acceptedSucceeded
              ? '已完成'
              : acceptedPhase === 'succeeded'
                ? '回执待核对'
                : '已受理';

  const submitBlockReason = !typeSupported
    ? '面板当前没有启用 Minecraft Bedrock 部署类型，请刷新类型列表后再试'
    : typesLoading
      ? '正在读取部署类型'
      : !environmentTrusted
        ? '目标节点环境未就绪或正在重新检测，提交已禁用'
        : !ready
          ? (runnerNotice ?? runner.requirement ?? '目标节点环境未声明可用的运行方式，提交已禁用')
          : optionsPhase === 'loading'
            ? '正在重新读取节点目录选项与授权代次'
            : !templateDestination && optionsPhase === 'error' && draft.directoryView === 'file'
              ? '读取节点目录授权失败，请重新检测节点或改用宿主绝对路径'
              : !templateDestination && generationStale
                ? '文件授权代次已变化，请重新选择目录'
                : catalogPending
                  ? '正在读取官方当前稳定版'
                  : catalogError !== undefined
                    ? '读取官方当前稳定版失败，请重新读取'
                    : trustedCatalog === undefined || versionIssue !== undefined
                      ? '未读取到可信的官方当前稳定版，提交已禁用'
                      : runnerNotice !== undefined
                        ? runnerNotice
                        : nameIssue ??
                          settingsIssue ??
                          (templateDestination ? undefined : directoryIssue) ??
                          (draft.acceptEula ? undefined : '请先阅读并勾选同意 Minecraft EULA');
  const formLocked = submitting || acceptedOperation !== undefined || uncertain;
  const canSubmit = submitBlockReason === undefined && !formLocked;
  const gamemodeLabel =
    BEDROCK_GAMEMODES.find((item) => item.value === draft.settings.gamemode)?.label ??
    draft.settings.gamemode;
  const difficultyLabel =
    BEDROCK_DIFFICULTIES.find((item) => item.value === draft.settings.difficulty)?.label ??
    draft.settings.difficulty;
  const advancedSummary = [
    gamemodeLabel,
    difficultyLabel,
    `${Number.isFinite(draft.settings.serverPort) ? draft.settings.serverPort : '?'}/${Number.isFinite(draft.settings.serverPortV6) ? draft.settings.serverPortV6 : '?'}`,
    `${Number.isFinite(draft.settings.maxPlayers) ? draft.settings.maxPlayers : '?'} 人`,
    draft.settings.onlineMode ? '在线验证开启' : '离线模式',
  ].join(' · ');

  const patch = (next: Partial<BedrockDraft>) => {
    setDraft((previous) => ({ ...previous, ...next }));
    setSubmitError(null);
  };

  const patchSettings = (next: Partial<MinecraftBedrockSettings>) => {
    setDraft((previous) => ({ ...previous, settings: { ...previous.settings, ...next } }));
    setSubmitError(null);
  };

  /** 切换运行方式：清空镜像确认与原操作编号，不复用旧确认或旧号 */
  const changeMode = (next: MinecraftBedrockMode) => {
    if (formLocked || next === draft.mode || !ready || !runner.modes.includes(next)) {
      return;
    }
    requestRef.current = null;
    setDockerNeedsConfirm(false);
    setDockerChangeNotice(null);
    setSubmitError(null);
    setDraft((previous) => ({ ...previous, mode: next, dockerImageKey: '' }));
  };

  /** 用户显式确认镜像：确认对象是目录项 ID + 完整镜像 ID，变化时换新操作编号 */
  const chooseDockerImage = (image: BedrockDockerImageCandidate) => {
    if (formLocked || !ready) {
      return;
    }
    if ((dockerSelection?.key ?? '') !== image.key) {
      requestRef.current = null;
    }
    setDockerNeedsConfirm(false);
    setDockerChangeNotice(null);
    setSubmitError(null);
    setDraft((previous) => ({ ...previous, dockerImageKey: image.key }));
  };

  const changeDirectoryView = (next: DirectoryViewMode) => {
    if (next === draft.directoryView) {
      return;
    }
    dirDirtyRef.current = true;
    setDirSwitchNotice(null);
    setSubmitError(null);
    const switched = switchDirectoryView(
      { path: draft.directory, view: draft.directoryView, generation: draft.directoryGeneration },
      next,
      options,
    );
    patch({
      directory: switched.path,
      directoryView: switched.view,
      directoryGeneration: switched.generation ?? '',
    });
    setDirSwitchNotice(directoryViewSwitchNotice(switched) ?? null);
  };

  const submit = async () => {
    // 快速双击时 state 尚未刷新；同步 ref 与已受理/未确认标记共同阻止重复 POST
    if (inFlightRef.current || acceptedOperation !== undefined || uncertain) {
      return;
    }
    inFlightRef.current = true;
    setSubmitting(true);
    setSubmitAttempted(true);
    setSubmitError(null);
    try {
      if (!typeSupported) {
        setSubmitError('面板当前没有启用 Minecraft Bedrock 部署类型；请刷新类型列表后再试。');
        return;
      }
      if (!ready) {
        setSubmitError(runnerNotice ?? '目标节点环境未就绪或仍在重新检测；只有本次检测成功且回执编号匹配的节点才能提交。');
        return;
      }
      if (runnerNotice !== undefined) {
        setSubmitError(runnerNotice);
        return;
      }
      if (trustedCatalog === undefined || versionIssue !== undefined) {
        setSubmitError(
          catalogError !== undefined
            ? `尚未读取到可信的 Bedrock 当前稳定版：${catalogError}。请重新读取成功后再提交。`
            : '尚未读取到该节点的官方当前稳定版；请重新读取成功后再提交，不会沿用其他节点的版本。',
        );
        return;
      }
      if (generationStale) {
        setSubmitError(
          '节点文件授权代次已变化，不能提交旧代次；请重新检测节点并重新选择目录，或改用宿主绝对路径。',
        );
        return;
      }
      const built = buildBedrockSubmission(
        {
          ...draft,
          nodeId: node.id,
          platform,
          serverVersion,
          dockerImage: dockerSelection?.image,
        },
        requestRef.current,
        createRequestId,
      );
      if (built.input === undefined || built.request === undefined) {
        if (settingsIssue !== undefined) {
          setAdvancedOpen(true);
        }
        setSubmitError(built.error ?? '部署参数不完整');
        return;
      }
      requestRef.current = built.request;
      built.input.requestId = requestRef.current.id;
      const check = await onBeforeSubmit(node.id);
      if (!check.ok) {
        setSubmitError(check.reason ?? '提交前核对节点模式失败，本次没有提交。');
        return;
      }
      if (!mountedRef.current) {
        return;
      }
      try {
        const submitted = await gameDeploymentsApi.createMinecraftBedrock(built.input);
        // 回执必须属于本次原操作与目标节点；否则不展示为受理成功，只按原号只读核查
        if (!bedrockReceiptMatches(submitted, built.input.requestId, node.id)) {
          const operationId = built.input.requestId;
          setUncertain(true);
          setUncertainOperationId(operationId);
          onUncertain(
            { operationId, nodeId: node.id, phase: '' },
            { instanceName: built.input.instanceName, nodeName: node.name },
          );
          return;
        }
        // 202 只是受理：阶段可能是失败/待核查/已取消，冻结表单并原样提示真实阶段
        setAcceptedOperation(submitted);
        onSubmitted(submitted, {
          instanceName: built.input.instanceName,
          nodeName: node.name,
        });
      } catch (error: unknown) {
        // 非 ApiError、网络/超时与所有 5xx（含代理 503/504）按结果不确定处理，只按原编号核对
        if (bedrockSubmitFailureUncertain(error instanceof ApiError ? error.status : null)) {
          const operationId = built.input.requestId;
          setUncertain(true);
          setUncertainOperationId(operationId);
          onUncertain(
            { operationId, nodeId: node.id, phase: '' },
            { instanceName: built.input.instanceName, nodeName: node.name },
          );
        } else {
          // 后端确定拒绝：允许修正后重新提交，并换新请求编号
          requestRef.current = null;
          setSubmitError(`提交 Minecraft Bedrock 部署失败：${messageOf(error)}`);
        }
      }
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const fieldError = (message: string | undefined) =>
    message === undefined ? null : (
      <p className={styles.fieldError} role="alert">
        {message}
      </p>
    );

  const runnerFactText = !environmentTrusted
    ? '未读取'
    : !runner.modesDeclared
      ? '需要更新面板'
      : draft.mode === 'docker'
        ? dockerSelection?.image !== undefined
          ? `${bedrockModeLabel('docker')} · ${dockerSelection.image.name}`
          : `${bedrockModeLabel('docker')} · 待确认镜像`
        : runner.modeAvailable
          ? bedrockModeLabel('pty')
          : `${bedrockModeLabel('pty')} · 当前不可用`;

  return (
    <section
      className={`${pageStyles.surfaceCard} ${styles.stepStage}`}
      aria-labelledby="deploy-step-bedrock-title"
    >
      <div className={styles.stepHeader}>
        <div className={styles.stepHeaderMain}>
          <h2 id="deploy-step-bedrock-title" className={styles.stepTitle}>
            Minecraft Bedrock 服务端与目录
          </h2>
          <p className={styles.stepSubtitle}>
            核对目标节点返回的 Mojang 官方当前稳定版，填写实例名称、独立的空目录与完整 Bedrock
            设置；必须明确同意 Minecraft EULA 才会提交。默认使用通用控制台（PTY），Linux
            x86_64 节点在镜像已核验时可选 Docker 容器；不使用 Java、JDK 或 SteamCMD。
          </p>
        </div>
        <Tag size="small" type="light" color="blue">
          {stepText}
        </Tag>
      </div>

      <dl className={styles.facts}>
        <div>
          <dt>节点</dt>
          <dd>
            {node.name}
            <span className={pageStyles.mono}> · {platform === '' ? '平台未读取' : platform}</span>
          </dd>
        </div>
        <div>
          <dt>官方当前稳定版</dt>
          <dd>{serverVersion === '' ? '未读取' : serverVersion}</dd>
        </div>
        <div>
          <dt>版本来源</dt>
          <dd>{trustedCatalog === undefined ? '未读取' : bedrockSourceText(trustedCatalog.source)}</dd>
        </div>
        <div>
          <dt>运行方式</dt>
          <dd>{runnerFactText}</dd>
        </div>
      </dl>

      <div className={styles.field} style={{ marginBottom: 16 }}>
        <DeploymentDestinationChoice
          value={draft.destination === 'template' ? 'template' : 'instance'}
          disabled={submitting}
          onChange={(destination) => patch({ destination })}
        />
      </div>

      {typesLoading ? <InlineNotice type="info" description="正在读取部署类型；读取完成前不能提交。" /> : null}

      {!typesLoading && !typeSupported ? (
        <InlineNotice
          type="warning"
          title="面板未启用 Minecraft Bedrock 部署"
          description="后端没有返回 minecraft-bedrock 部署类型；请确认面板版本与后端部署能力，刷新后重试。"
        />
      ) : null}

      {environmentPhase !== 'idle' && environment === undefined && environmentError === undefined ? (
        <InlineNotice type="info" description="正在读取目标节点的 Minecraft Bedrock 环境；读取成功前不会提交部署。" />
      ) : null}

      {environment === undefined && environmentPhase === 'error' ? (
        <InlineNotice
          type="danger"
          title="读取目标节点环境失败"
          description={`${environmentError ?? '节点没有给出原因'}；请回到环境检测重试，读取成功前不会提交部署。`}
        />
      ) : null}

      {environmentStale ? (
        <InlineNotice
          type={environmentPhase === 'error' ? 'danger' : 'info'}
          title={environmentPhase === 'error' ? '环境检测刷新失败' : '正在重新检测环境'}
          description={
            environmentPhase === 'error'
              ? `${environmentError ?? '刷新环境失败'}；上一次检测结果已过期，不作为就绪依据，也不能提交部署。请重新检测后再继续。`
              : '上一次检测结果不作为就绪依据；检测完成前不会提交，也不会沿用上一次的稳定版结果。'
          }
        />
      ) : null}

      {environment !== undefined && environmentPhase === 'ready' && !ready ? (
        environmentTrusted ? (
          <InlineNotice
            type="warning"
            title={runner.modesDeclared ? '目标节点没有可用的运行方式' : '需要更新面板'}
            description={
              runner.requirement ??
              '当前环境没有声明可用的运行方式，请更新组件并重新检测后手动选择。'
            }
          />
        ) : (
          <InlineNotice
            type="warning"
            title="目标节点环境未就绪"
            description="请先按环境检测里的阻塞项处理并重新检测；未就绪时不会提交部署。"
          />
        )
      ) : null}

      <div className={styles.mcSection}>
        <div className={styles.mcSectionHead}>
          <div className={styles.mcSectionTitleGroup}>
            <span className={styles.mcSectionAccent} aria-hidden="true" />
            <h3 className={styles.mcSectionTitle}>版本与运行方式</h3>
          </div>
          <span className={styles.mcSectionSub}>核实 Mojang 官方当前稳定版与实例运行方式</span>
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="bedrock-version">
            官方当前稳定版
          </label>
          <div className={styles.directoryRow}>
            <Input
              id="bedrock-version"
              value={serverVersion}
              readonly
              disabled={formLocked || !ready}
              className={pageStyles.mono}
              placeholder={catalogPending ? '正在读取当前稳定版…' : '尚未读取到当前稳定版'}
            />
            <Button
              icon={<IconRefresh />}
              loading={catalogPending}
              disabled={formLocked || !ready || catalogPending}
              onClick={loadCatalog}
            >
              重新读取稳定版
            </Button>
          </div>
          <p className={pageStyles.fieldDesc} aria-live="polite">
            {catalogPending
              ? '正在向目标节点读取 Mojang 官方当前稳定版；读取成功前不能提交。'
              : trustedCatalog !== undefined
                ? `${trustedCatalog.note.trim() === '' ? '仅提供官方当前稳定版，不提供 Preview 或历史版本。' : trustedCatalog.note.trim()} 目标平台包：${trustedCatalog.platform}。`
                : catalogError !== undefined
                  ? '未读取到可信版本；不会沿用其他节点或上一次的版本。'
                  : '环境检测就绪后才能读取当前稳定版；只提交同一节点本次返回的稳定版。'}
          </p>
          {catalogError === undefined ? null : (
            <InlineNotice
              type="warning"
              title="读取 Bedrock 当前稳定版失败"
              description={`${catalogError}；未读取成功前不能提交，可点击「重新读取稳定版」重试。`}
            />
          )}
        </div>

        <div className={styles.mcSectionDivider} />

        <div className={styles.field}>
          <span className={styles.fieldLabel} id="bedrock-mode-label">
            实例运行方式
          </span>
          <RadioGroup
            type="button"
            value={draft.mode}
            aria-labelledby="bedrock-mode-label"
            disabled={formLocked || !ready}
            onChange={(event) =>
              changeMode(String(event.target.value) === 'docker' ? 'docker' : 'pty')
            }
          >
            <Radio value="pty" disabled={!runner.modes.includes('pty')}>
              通用控制台（PTY）
            </Radio>
            <Radio value="docker" disabled={!runner.modes.includes('docker')}>
              Docker 容器
            </Radio>
          </RadioGroup>
          <p className={pageStyles.fieldDesc}>
            默认使用通用控制台（PTY），通过标准输入发送 stop 正常停机；Linux x86_64
            节点可在镜像已核验时选择 Docker 容器。切换运行方式会清空镜像确认与原操作编号，请手动选择运行方式或镜像。
          </p>
          {draft.mode === 'pty' && runnerNotice !== undefined ? (
            <InlineNotice type="warning" description={runnerNotice} />
          ) : null}
        </div>

        {draft.mode === 'docker' ? (
          <div className={styles.field}>
            <span className={styles.fieldLabel} id="bedrock-image-label">
              Docker 镜像
            </span>
            {dockerCandidates.length > 0 && dockerReason !== '' ? (
              <InlineNotice
                type="info"
                title="节点给出的 Docker 说明"
                description={dockerReason}
              />
            ) : null}
            {dockerCandidates.length > 0 ? (
              <RadioGroup
                type="card"
                direction="vertical"
                aria-labelledby="bedrock-image-label"
                className={styles.runtimeGroup}
                value={
                  dockerSelection === undefined || dockerSelection.key === ''
                    ? undefined
                    : dockerSelection.key
                }
                disabled={formLocked || !ready}
                onChange={(event) => {
                  const key = String(event.target.value ?? '');
                  const picked = dockerCandidates.find((item) => item.key === key);
                  if (picked !== undefined) {
                    chooseDockerImage(picked);
                  }
                }}
              >
                {dockerCandidates.map((image) => (
                  <Radio
                    key={image.key}
                    value={image.key}
                    extra={
                      <span className={styles.runtimeCardMeta}>
                        镜像引用{' '}
                        <span className={pageStyles.mono}>
                          {image.reference === '' ? '未返回' : image.reference}
                        </span>
                        <br />
                        完整镜像 ID <span className={pageStyles.mono}>{image.imageId}</span>
                      </span>
                    }
                  >
                    <span className={styles.runtimeCardTitle}>
                      {image.name}
                      <Tag
                        size="small"
                        type="light"
                        color={image.id === 'minecraft-bedrock' ? 'blue' : 'grey'}
                        style={{ marginLeft: 6 }}
                      >
                        {image.id === 'minecraft-bedrock' ? '基岩版专用' : '兼容镜像'}
                      </Tag>
                      {dockerCandidates.length === 1 &&
                      dockerSelection !== undefined &&
                      !dockerSelection.explicit &&
                      dockerSelection.key === image.key ? (
                        <Tag
                          size="small"
                          type="light"
                          color="green"
                          style={{ marginLeft: 6 }}
                        >
                          唯一可用 · 已自动采用
                        </Tag>
                      ) : null}
                    </span>
                  </Radio>
                ))}
              </RadioGroup>
            ) : null}
            {dockerCandidates.length > 0 && (dockerChangeNotice ?? runnerNotice) !== undefined ? (
              <InlineNotice
                type="warning"
                title={dockerChangeNotice === null ? '需要确认可用的 Docker 镜像' : '可用镜像已变化'}
                description={dockerChangeNotice ?? runnerNotice}
              />
            ) : null}
            {dockerCandidates.length === 0 && runnerNotice !== undefined ? (
              <InlineNotice
                type="warning"
                title="Docker 镜像未就绪"
                description={runnerNotice}
              />
            ) : null}
            <p className={pageStyles.fieldDesc}>
              Docker 容器使用桥接网络，按上方填写的 IPv4/IPv6 端口与传输协议映射，不依赖局域网自动发现。
            </p>
            <div className={pageStyles.actions}>
              <Button
                size="small"
                icon={<IconRefresh />}
                loading={environmentPhase === 'loading'}
                disabled={formLocked}
                onClick={onReloadEnvironment}
              >
                刷新环境
              </Button>
              <Button
                size="small"
                theme="borderless"
                icon={<IconSetting />}
                onClick={() => onOpenEnvironment(node.id)}
              >
                前往环境管理
              </Button>
            </div>
            <p className={pageStyles.fieldDesc}>
              {dockerCandidates.length === 0
                ? '镜像需在当前节点的「环境管理」安装或核验；完成后点击「刷新环境」重新读取。页面仅引导到当前节点。'
                : `只列出当前节点已核验的可用镜像；提交时会同时发送镜像目录项 ID 与完整镜像 ID。${
                    dockerCandidates.length > 1
                      ? '存在多个可用镜像，必须明确选择其中一个。'
                      : dockerSelection?.explicit === true
                        ? '已确认当前镜像；若同一标签刷新后指向新构建，需要重新确认。'
                        : '当前只有 1 个可用镜像，已自动采用；刷新后若镜像变化仍需重新确认。'
                  }`}
            </p>
          </div>
        ) : null}
      </div>

      <div className={styles.mcSection}>
        <div className={styles.mcSectionHead}>
          <div className={styles.mcSectionTitleGroup}>
            <span className={styles.mcSectionAccent} aria-hidden="true" />
            <h3 className={styles.mcSectionTitle}>实例与部署目录</h3>
          </div>
          <span className={styles.mcSectionSub}>填写实例名称与独立空目录</span>
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="bedrock-name">
                {templateDestination ? '模板名称' : '实例名称'}
          </label>
          <Input
            id="bedrock-name"
            value={draft.instanceName}
            disabled={formLocked}
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
            validateStatus={nameIssue !== undefined ? 'error' : 'default'}
            aria-invalid={nameIssue !== undefined}
            onChange={(value: string) => patch({ instanceName: value })}
          />
          <p className={pageStyles.fieldDesc}>
            非空且不超过 64 个 UTF-8 字节（当前{' '}
            <span className={pageStyles.mono}>{utf8ByteLength(draft.instanceName.trim())}</span>/64）；
            部署成功后实例保持停止，需手动启动。
          </p>
          {fieldError(nameIssue)}
        </div>

        <div className={styles.field} hidden={templateDestination}>
          <div className={styles.mcFieldHeader}>
            <label className={styles.fieldLabel} htmlFor="bedrock-directory">
              {draft.directoryView === 'file'
                ? '部署目录（授权根内路径）'
                : windows
                  ? '部署目录（Windows 宿主绝对路径）'
                  : '部署目录（节点宿主绝对路径）'}
            </label>
            {directoryRoot === undefined ? null : (
              <RadioGroup
                type="button"
                buttonSize="small"
                value={draft.directoryView}
                aria-label="部署目录路径类型"
                disabled={formLocked}
                onChange={(event) =>
                  changeDirectoryView(String(event.target.value) === 'file' ? 'file' : 'host')
                }
              >
                <Radio value="file">授权根内（/）</Radio>
                <Radio value="host">宿主绝对路径（高级）</Radio>
              </RadioGroup>
            )}
          </div>
          <div className={styles.directoryRow}>
            <Input
              id="bedrock-directory"
              value={draft.directory}
              disabled={formLocked}
              autoComplete="off"
              spellCheck={false}
              className={pageStyles.mono}
              placeholder={
                draft.directoryView === 'file'
                  ? '/bedrock'
                  : windows
                    ? 'D:\\GSM\\bedrock'
                    : '/srv/gsm/bedrock'
              }
              validateStatus={showDirectoryIssue && directoryIssue !== undefined ? 'error' : 'default'}
              aria-invalid={showDirectoryIssue && directoryIssue !== undefined}
              onChange={(value: string) => {
                dirDirtyRef.current = true;
                setDirSwitchNotice(null);
                patch({ directory: value });
              }}
            />
            <Button
              icon={<IconFolderOpen />}
              disabled={formLocked}
              onClick={() => setPickerOpen(true)}
            >
              {directoryRoot === undefined ? '浏览节点已有目录' : '浏览授权根目录'}
            </Button>
          </div>
          <p className={pageStyles.fieldDesc}>
            {draft.directoryView === 'file'
              ? '以 / 为授权根起点；手填或目录选择都会提交 directoryView=file 与授权代次，由面板解析为真实宿主目录。'
              : '直接使用节点宿主绝对路径，不经过文件授权；授权根外的合法目录仍可填写。'}
            请使用新建或空的独立目录；已有文件会被节点拒绝，不会覆盖或迁移。
          </p>
          {resolvedHostHint === undefined ? null : (
            <p className={pageStyles.fieldDesc}>
              预计解析为宿主目录：
              <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>{resolvedHostHint}</span>
              （提交时再次核实）
            </p>
          )}
          {directoryRoot !== undefined && draft.directoryView === 'file' && draft.directory === '' ? (
            <p className={pageStyles.fieldDesc}>
              节点没有返回授权根内建议路径；请浏览授权根或手填 / 路径，或改用宿主绝对路径。
            </p>
          ) : null}
          {showDirectoryIssue ? fieldError(directoryIssue) : null}
          {generationStale ? (
            <InlineNotice
              type="warning"
              title="文件授权代次已变化"
              description="当前 / 路径来自旧代次，不能继续提交。请重新检测节点并重新选择目录，或改用宿主绝对路径。"
            />
          ) : null}
          {optionsPhase === 'error' ? (
            <InlineNotice
              type="warning"
              title="读取节点目录选项失败"
              description="无法核实当前目录授权代次；授权根内路径不能提交，请重新检测节点，或改用并手填宿主绝对路径。"
            />
          ) : null}
          {hostPathMisplaced ? (
            <InlineNotice
              type="warning"
              title="路径类型可能不匹配"
              description="当前输入以宿主授权根开头，但路径类型是授权根内（/）。若这是宿主路径，请切换为宿主绝对路径；否则它会按 / 视图解析。"
            />
          ) : null}
          {dirSwitchNotice === null ? null : (
            <InlineNotice type="info" description={dirSwitchNotice} onClose={() => setDirSwitchNotice(null)} />
          )}
        </div>
      </div>

      <Collapse
        keepDOM
        className={styles.mcAdvancedCollapse}
        activeKey={advancedOpen ? ['advanced'] : []}
        onChange={(keys) => {
          const list = Array.isArray(keys) ? keys : keys === undefined ? [] : [keys];
          setAdvancedOpen(list.includes('advanced'));
        }}
      >
        <Collapse.Panel
          itemKey="advanced"
          header={
            <div className={styles.mcAdvancedHead}>
              <div className={styles.mcAdvancedTitleRow}>
                <span className={styles.mcSectionAccent} aria-hidden="true" />
                <span className={styles.mcAdvancedTitle}>高级设置</span>
                <Tag size="small" type="light" color="grey">
                  选填 · Bedrock 服务端设置
                </Tag>
                {settingsIssue !== undefined ? (
                  <Tag size="small" type="solid" color="red">
                    有项待修正
                  </Tag>
                ) : null}
              </div>
              <span className={styles.mcAdvancedMeta}>{advancedSummary}</span>
            </div>
          }
        >
          <div className={styles.mcAdvancedStack}>
            <p className={pageStyles.fieldDesc}>{BEDROCK_SETTINGS_NOTICE}</p>

            <div className={styles.mcFieldRow2}>
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="bedrock-server-name">
                  服务器名称
                </label>
                <Input
                  id="bedrock-server-name"
                  value={draft.settings.serverName}
                  disabled={formLocked}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={64}
                  validateStatus={settingErrors.serverName === undefined ? 'default' : 'error'}
                  aria-invalid={settingErrors.serverName !== undefined}
                  onChange={(value: string) => patchSettings({ serverName: value })}
                />
                <p className={pageStyles.fieldDesc}>
                  显示在服务器列表中的名称，最多 64 个 UTF-8 字节（当前{' '}
                  <span className={pageStyles.mono}>{utf8ByteLength(draft.settings.serverName)}</span>/64），
                  不能包含分号或控制字符。
                </p>
                {fieldError(settingErrors.serverName)}
              </div>

              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="bedrock-level-name">
                  世界名称
                </label>
                <Input
                  id="bedrock-level-name"
                  value={draft.settings.levelName}
                  disabled={formLocked}
                  autoComplete="off"
                  spellCheck={false}
                  className={pageStyles.mono}
                  maxLength={64}
                  validateStatus={settingErrors.levelName === undefined ? 'default' : 'error'}
                  aria-invalid={settingErrors.levelName !== undefined}
                  onChange={(value: string) => patchSettings({ levelName: value })}
                />
                <p className={pageStyles.fieldDesc}>
                  1–64 个字母、数字、空格或 . _ -，不能是 . 或 ..；用于世界目录名。
                </p>
                {fieldError(settingErrors.levelName)}
              </div>
            </div>

            <div className={styles.mcFieldRow3}>
              <div className={styles.field}>
                <span className={styles.fieldLabel} id="bedrock-gamemode-label">
                  游戏模式
                </span>
                <Select
                  aria-labelledby="bedrock-gamemode-label"
                  dropdownClassName={mcStyles.mcDropdown}
                  style={{ width: '100%' }}
                  value={draft.settings.gamemode}
                  optionList={BEDROCK_GAMEMODES.map((item) => ({ value: item.value, label: item.label }))}
                  disabled={formLocked}
                  showClear={false}
                  validateStatus={settingErrors.gamemode === undefined ? 'default' : 'error'}
                  onChange={(next) =>
                    patchSettings({
                      gamemode: textValue(next) as MinecraftBedrockSettings['gamemode'],
                    })
                  }
                />
                {fieldError(settingErrors.gamemode)}
              </div>

              <div className={styles.field}>
                <span className={styles.fieldLabel} id="bedrock-difficulty-label">
                  游戏难度
                </span>
                <Select
                  aria-labelledby="bedrock-difficulty-label"
                  dropdownClassName={mcStyles.mcDropdown}
                  style={{ width: '100%' }}
                  value={draft.settings.difficulty}
                  optionList={BEDROCK_DIFFICULTIES.map((item) => ({ value: item.value, label: item.label }))}
                  disabled={formLocked}
                  showClear={false}
                  validateStatus={settingErrors.difficulty === undefined ? 'default' : 'error'}
                  onChange={(next) =>
                    patchSettings({
                      difficulty: textValue(next) as MinecraftBedrockSettings['difficulty'],
                    })
                  }
                />
                {fieldError(settingErrors.difficulty)}
              </div>

              <div className={styles.field}>
                <span className={styles.fieldLabel} id="bedrock-transport-label">
                  传输协议
                </span>
                <Select
                  aria-labelledby="bedrock-transport-label"
                  dropdownClassName={mcStyles.mcDropdown}
                  style={{ width: '100%' }}
                  value={draft.settings.transport}
                  optionList={BEDROCK_TRANSPORTS.map((item) => ({ value: item.value, label: item.label }))}
                  disabled={formLocked}
                  showClear={false}
                  validateStatus={settingErrors.transport === undefined ? 'default' : 'error'}
                  onChange={(next) =>
                    patchSettings({
                      transport: textValue(next) as MinecraftBedrockSettings['transport'],
                    })
                  }
                />
                <p className={pageStyles.fieldDesc}>默认 NetherNet；仅在明确需要时切换为 RakNet。</p>
                {fieldError(settingErrors.transport)}
              </div>
            </div>

            <div className={styles.mcFieldRow3}>
              <div className={styles.field}>
                <span className={styles.fieldLabel} id="bedrock-port-label">
                  IPv4 端口（server-port）
                </span>
                <InputNumber
                  aria-labelledby="bedrock-port-label"
                  style={{ width: '100%' }}
                  min={1}
                  max={65535}
                  precision={0}
                  hideButtons
                  disabled={formLocked}
                  value={draft.settings.serverPort}
                  validateStatus={settingErrors.serverPort === undefined ? 'default' : 'error'}
                  onChange={(value) =>
                    patchSettings({ serverPort: typeof value === 'number' ? value : Number.NaN })
                  }
                />
                <p className={pageStyles.fieldDesc}>1–65535 的整数，默认 19132。</p>
                {fieldError(settingErrors.serverPort)}
              </div>

              <div className={styles.field}>
                <span className={styles.fieldLabel} id="bedrock-port-v6-label">
                  IPv6 端口（server-port-v6）
                </span>
                <InputNumber
                  aria-labelledby="bedrock-port-v6-label"
                  style={{ width: '100%' }}
                  min={1}
                  max={65535}
                  precision={0}
                  hideButtons
                  disabled={formLocked}
                  value={draft.settings.serverPortV6}
                  validateStatus={settingErrors.serverPortV6 === undefined ? 'default' : 'error'}
                  onChange={(value) =>
                    patchSettings({ serverPortV6: typeof value === 'number' ? value : Number.NaN })
                  }
                />
                <p className={pageStyles.fieldDesc}>1–65535 的整数，默认 19133。</p>
                {fieldError(settingErrors.serverPortV6)}
              </div>

              <div className={styles.field}>
                <span className={styles.fieldLabel} id="bedrock-players-label">
                  最大玩家数
                </span>
                <InputNumber
                  aria-labelledby="bedrock-players-label"
                  style={{ width: '100%' }}
                  min={1}
                  max={1000}
                  precision={0}
                  hideButtons
                  disabled={formLocked}
                  value={draft.settings.maxPlayers}
                  validateStatus={settingErrors.maxPlayers === undefined ? 'default' : 'error'}
                  onChange={(value) =>
                    patchSettings({ maxPlayers: typeof value === 'number' ? value : Number.NaN })
                  }
                />
                <p className={pageStyles.fieldDesc}>1–1000 的整数，默认 10。</p>
                {fieldError(settingErrors.maxPlayers)}
              </div>
            </div>

            <div className={styles.field}>
              <span className={styles.fieldLabel} id="bedrock-online-mode-label">
                在线账号验证（online-mode）
              </span>
              <RadioGroup
                type="button"
                value={draft.settings.onlineMode ? 'on' : 'off'}
                aria-labelledby="bedrock-online-mode-label"
                disabled={formLocked}
                onChange={(event) => patchSettings({ onlineMode: String(event.target.value) === 'on' })}
              >
                <Radio value="on">开启</Radio>
                <Radio value="off">关闭</Radio>
              </RadioGroup>
              <p className={pageStyles.fieldDesc}>默认开启；关闭后允许未经验证账号的玩家连接。</p>
            </div>

            <div className={styles.mcCheckGrid}>
              <div className={styles.mcCheckCard}>
                <Checkbox
                  checked={draft.settings.allowCheats}
                  disabled={formLocked}
                  onChange={(event) => patchSettings({ allowCheats: event.target.checked === true })}
                >
                  允许作弊（allow-cheats）
                </Checkbox>
                <p className={pageStyles.fieldDesc}>允许游戏内使用作弊命令；默认关闭。</p>
              </div>

              <div className={styles.mcCheckCard}>
                <Checkbox
                  checked={draft.settings.allowList}
                  disabled={formLocked}
                  onChange={(event) => patchSettings({ allowList: event.target.checked === true })}
                >
                  启用允许列表（allow-list）
                </Checkbox>
                <p className={pageStyles.fieldDesc}>仅允许白名单中的玩家加入；默认关闭，部署后可在实例文件中维护名单。</p>
              </div>

              <div className={styles.mcCheckCard}>
                <Checkbox
                  checked={draft.settings.enableLanVisibility}
                  disabled={formLocked}
                  onChange={(event) =>
                    patchSettings({ enableLanVisibility: event.target.checked === true })
                  }
                >
                  在局域网中显示（enable-lan-visibility）
                </Checkbox>
                <p className={pageStyles.fieldDesc}>允许局域网内发现该服务器；默认关闭。</p>
              </div>
            </div>
          </div>
        </Collapse.Panel>
      </Collapse>

      <div className={styles.mcEula}>
        <div className={styles.mcEulaHead}>
          <Checkbox
            checked={draft.acceptEula}
            disabled={formLocked}
            onChange={(event) => patch({ acceptEula: event.target.checked === true })}
          >
            我已阅读并同意 Minecraft 最终用户许可协议（EULA）
          </Checkbox>
          <a
            className={styles.mcEulaLink}
            href={eulaUrl}
            target="_blank"
            rel="noreferrer noopener"
          >
            <span>查看官方 EULA 原文</span>
            <IconExternalOpen size="small" aria-hidden="true" />
          </a>
        </div>
        <p className={pageStyles.fieldDesc}>
          默认未勾选；只有你明确勾选后才会提交部署，面板不会代你同意。
        </p>
        {submitAttempted && !draft.acceptEula ? (
          <p className={styles.fieldError} role="alert">
            请先阅读并勾选同意 Minecraft EULA。
          </p>
        ) : null}
      </div>

      {acceptedNotice === undefined ? null : (
        <InlineNotice
          type={acceptedNotice.tone}
          title={acceptedNotice.title}
          description={
            <span>
              {acceptedNotice.text}{' '}
              本表单已冻结，避免对同一草稿重复 POST；操作编号与结果以「已提交操作」里的原回执为准。
            </span>
          }
        />
      )}

      {uncertain ? (
        <InlineNotice
          type="danger"
          title="部署受理回执未确认"
          description={
            <span>
              任务可能已经开始。面板已停止本表单的提交，不会换新编号重发；原操作编号{' '}
              <span className={pageStyles.mono}>
                {uncertainOperationId || requestRef.current?.id || '未生成'}
              </span>{' '}
              已加入下方「已提交操作」按原编号只读核对。请先在「异步任务」与实例列表确认实际结果。
            </span>
          }
        />
      ) : null}

      {submitError === null ? null : <InlineNotice type="danger" description={submitError} />}

      <div className={styles.stepFooter}>
        <Button icon={<IconArrowLeft />} disabled={submitting} onClick={onBack}>
          {backLabel ?? '上一步：目标节点与环境'}
        </Button>
        <div className={styles.stepFooterRight}>
          <span className={styles.stepFooterHint}>
            {acceptedOperation !== undefined
              ? acceptedFooterHint
              : uncertain
                ? '结果未确认：已按原编号加入已提交操作，请只读核对'
                : canSubmit
                  ? '提交后按原操作编号查询；关闭页面后节点任务继续运行，成功实例保持停止'
                  : submitBlockReason ?? '正在提交部署，请等待原操作回执'}
          </span>
          <Button
            type="primary"
            theme="solid"
            loading={submitting}
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            {acceptedOperation !== undefined
              ? acceptedButtonLabel
              : uncertain
                ? '结果未确认'
                : '开始部署'}
          </Button>
        </div>
      </div>

      <DirectoryPicker
        modalClassName={mcStyles.mcModal}
        visible={pickerOpen}
        nodeId={node.id}
        nodeName={node.name}
        os={platform === '' ? node.os : platform}
        virtual={directoryRoot !== undefined}
        initialPath={
          draft.directoryView === 'file' && draft.directory.trim() !== ''
            ? draft.directory
            : (options?.fileRoot ?? '').trim() !== ''
              ? (options?.fileRoot ?? '')
              : draft.directory
        }
        onCancel={() => setPickerOpen(false)}
        onSelect={(path, generation) => {
          dirDirtyRef.current = true;
          setPickerOpen(false);
          setDirSwitchNotice(null);
          patch({ directory: path, directoryView: 'file', directoryGeneration: generation });
        }}
      />
    </section>
  );
}
