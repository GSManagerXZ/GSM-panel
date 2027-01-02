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
  Spin,
  Tag,
  TextArea,
} from '@douyinfe/semi-ui';
import {
  IconArrowLeft,
  IconExternalOpen,
  IconFolderOpen,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { ApiError } from '../../api/http';
import type { NodeRecord } from '../../api/nodes';
import {
  gameDeploymentsApi,
  type MinecraftCatalog,
  type MinecraftCore,
  type MinecraftEnvironment,
  type MinecraftOperation,
} from '../../api/gameDeployments';
import type { InstanceConfig, InstanceFeatures, InstanceNodeOptions } from '../../api/instances';
import { messageOf } from '../../lib/format';
import { DirectoryPicker } from '../instances/DirectoryPicker';
import { InstanceConfigFields } from '../instances/InstanceConfigFields';
import { PortPreview } from '../instances/PortPreview';
import { DeploymentDestinationChoice } from './DeploymentDestinationChoice';
import { MinecraftCoreIcon } from './MinecraftCoreIcons';
import mcStyles from './minecraftTheme.module.css';
import { featuresForMode } from '../instances/model';
import {
  directoryRootOf,
  directoryViewSwitchNotice,
  hostPathFromVirtual,
  looksLikeHostPath,
  switchDirectoryView,
  type DirectoryViewMode,
} from '../instances/directoryModel.ts';
import {
  MINECRAFT_CORES,
  MINECRAFT_COMMAND_NOTICE,
  MINECRAFT_DOCKER_PORT_NOTICE,
  MINECRAFT_EULA_URL,
  MINECRAFT_FIXED_STOP_NOTICE,
  MINECRAFT_MEMORY_MAX_MB,
  MINECRAFT_MEMORY_MIN_MB,
  MINECRAFT_RUNTIME_NOTICE,
  MINECRAFT_SERVER_PROPERTIES_NOTICE,
  buildMinecraftInput,
  defaultMinecraftDraft,
  minecraftAttributionOf,
  minecraftBuildSummary,
  minecraftCoreMeta,
  minecraftDirectorySuggestion,
  minecraftDraftWithRuntime,
  minecraftDraftWithServerPort,
  minecraftEnvironmentTrusted,
  minecraftFingerprint,
  minecraftFirstFieldError,
  minecraftInstanceFieldErrors,
  minecraftInstanceModeLabel,
  minecraftJavaMajorText,
  minecraftRuntimeDetail,
  minecraftRuntimeDeployModeText,
  minecraftRuntimeKeyOf,
  minecraftRuntimeTitle,
  minecraftSourceText,
  minecraftSubmitNotice,
  minecraftVersions,
  resolveMinecraftRuntime,
  utf8ByteLength,
  validateMinecraftBuild,
  validateMinecraftDirectory,
  validateMinecraftMemory,
  validateMinecraftName,
  validateMinecraftServer,
  type MinecraftDraft,
  type MinecraftRuntimeState,
} from './minecraftModel';
import {
  createRequestId,
  deploymentGenerationStale,
  submitFailureUncertain,
} from './model';
import type { MinecraftEnvironmentPhase } from './useMinecraftEnvironment';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

export interface MinecraftServerStepProps {
  node: NodeRecord;
  environment: MinecraftEnvironment | undefined;
  environmentPhase: MinecraftEnvironmentPhase;
  environmentError: string | undefined;
  options: InstanceNodeOptions | undefined;
  typeSupported: boolean;
  typesLoading: boolean;
  stepText: string;
  backLabel?: string;
  onBack: () => void;
  onSubmitted: (
    operation: MinecraftOperation,
    context: { instanceName: string; nodeName: string },
  ) => void;
  /** 受理回执不明（网络/服务端不确定或非 ApiError）：把原编号交给页面只读核对 */
  onUncertain: (
    operation: MinecraftOperation,
    context: { instanceName: string; nodeName: string },
  ) => void;
  /** 提交前核对节点模式/目标上下文；只读校验，不重发任何任务 */
  onBeforeSubmit: () => Promise<{ ok: boolean; reason?: string }>;
}

type CatalogPhase = 'idle' | 'loading' | 'ready' | 'error';

interface VersionListState {
  key: string;
  phase: CatalogPhase;
  catalog?: MinecraftCatalog;
  error?: string;
}

interface VersionDetailState {
  key: string;
  phase: CatalogPhase;
  catalog?: MinecraftCatalog;
  error?: string;
}

function browserPlatform(environment: MinecraftEnvironment | undefined, node: NodeRecord): string {
  const fromEnvironment = (environment?.platform ?? '').trim();
  return fromEnvironment === '' ? (node.os ?? '') : fromEnvironment;
}

/**
 * Minecraft Java 部署第三步（单节点时是第二步）：核心、版本/构建、目录、内存、服务端选项与 EULA。
 * 换核心或换版本会清掉不适用的参数并丢弃迟到的清单响应；提交只做一次，受理不等于安装完成。
 */
export function MinecraftServerStep({
  node,
  environment,
  environmentPhase,
  environmentError,
  options,
  typeSupported,
  typesLoading,
  stepText,
  backLabel,
  onBack,
  onSubmitted,
  onUncertain,
  onBeforeSubmit,
}: MinecraftServerStepProps) {
  const platform = browserPlatform(environment, node);
  /** 只有本次读取成功且回执编号匹配才可信；刷新中/失败不沿用上一次成功 */
  const ready = minecraftEnvironmentTrusted(environment, environmentPhase, node.id);
  const environmentStale = environment !== undefined && environmentPhase !== 'ready';
  const directoryRoot = directoryRootOf(options);
  const attribution = minecraftAttributionOf(environment);

  const [draft, setDraft] = useState<MinecraftDraft>(() => ({
    ...defaultMinecraftDraft(),
    nodeId: node.id,
  }));
  const [versionList, setVersionList] = useState<VersionListState>({ key: '', phase: 'idle' });
  const [versionDetail, setVersionDetail] = useState<VersionDetailState>({ key: '', phase: 'idle' });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [dirSwitchNotice, setDirSwitchNotice] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [uncertainOperationId, setUncertainOperationId] = useState('');
  /** 已拿到提交回执（可能直接是失败/待核查/已取消）：冻结本表单，按真实阶段提示 */
  const [acceptedOperation, setAcceptedOperation] = useState<MinecraftOperation | undefined>(undefined);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  /** 同步 in-flight 保护：快速双击时 state 还没刷新，ref 立即拦住第二次提交 */
  const inFlightRef = useRef(false);
  const requestRef = useRef<{ id: string; fingerprint: string } | null>(null);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const listGenerationRef = useRef(0);
  const detailGenerationRef = useRef(0);
  const dirDirtyRef = useRef(false);
  const suggestionRef = useRef('');

  const core = draft.core;
  const coreMeta = minecraftCoreMeta(core);
  const listKey = `${node.id}|${core}`;
  const versions = minecraftVersions(versionList.key === listKey ? versionList.catalog : undefined);
  /** 详情按节点/核心/版本/构建定位：手填构建必须有对应详情，未匹配时不沿用上一条结果 */
  const detailKey = `${node.id}|${core}|${draft.minecraftVersion}|${draft.build.trim()}`;

  /** 版本清单：换节点或核心时重新读取，并取消上一次未完成的查询 */
  const loadVersions = useCallback(
    (targetCore: MinecraftCore) => {
      const generation = ++listGenerationRef.current;
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;
      const key = `${node.id}|${targetCore}`;
      setVersionList({ key, phase: 'loading' });
      gameDeploymentsApi
        .minecraftCatalog({ nodeId: node.id, core: targetCore }, controller.signal)
        .then((catalog) => {
          if (listGenerationRef.current !== generation) {
            return;
          }
          setVersionList({ key, phase: 'ready', catalog });
        })
        .catch((error: unknown) => {
          if (listGenerationRef.current !== generation || controller.signal.aborted) {
            return;
          }
          setVersionList({ key, phase: 'error', error: messageOf(error) });
        });
    },
    [node.id],
  );

  // 组件按 node.id 重建：进入时读取当前核心的版本清单，离开时取消未完成的查询
  useEffect(() => {
    loadVersions('vanilla');
    return () => {
      listGenerationRef.current += 1;
      listAbortRef.current?.abort();
      detailGenerationRef.current += 1;
      detailAbortRef.current?.abort();
    };
    // loadVersions 随 node.id 固定；核心变化由 selectCore 主动触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id]);

  // 选定版本后读取解析后的版本、构建与所需 Java；改构建号时防抖，并丢弃迟到响应
  useEffect(() => {
    detailAbortRef.current?.abort();
    const version = draft.minecraftVersion.trim();
    if (version === '') {
      detailGenerationRef.current += 1;
      setVersionDetail({ key: '', phase: 'idle' });
      return;
    }
    const generation = ++detailGenerationRef.current;
    const key = detailKey;
    const build = draft.build.trim();
    setVersionDetail((previous) => ({
      key,
      phase: 'loading',
      ...(previous.catalog === undefined ? {} : { catalog: previous.catalog }),
    }));
    const controller = new AbortController();
    detailAbortRef.current = controller;
    const timer = window.setTimeout(() => {
      gameDeploymentsApi
        .minecraftCatalog(
          {
            nodeId: node.id,
            core,
            minecraftVersion: version,
            ...(coreMeta?.supportsBuild === true && build !== '' ? { build } : {}),
          },
          controller.signal,
        )
        .then((catalog) => {
          if (detailGenerationRef.current !== generation) {
            return;
          }
          setVersionDetail({ key, phase: 'ready', catalog });
        })
        .catch((error: unknown) => {
          if (detailGenerationRef.current !== generation || controller.signal.aborted) {
            return;
          }
          setVersionDetail({ key, phase: 'error', error: messageOf(error) });
        });
    }, 320);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [node.id, core, coreMeta?.supportsBuild, draft.minecraftVersion, draft.build, detailKey]);

  // 目录能力晚到时补上默认目录；用户已改过则不覆盖草稿
  const suggestion = useMemo(() => minecraftDirectorySuggestion(options), [options]);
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

  const patch = (next: Partial<MinecraftDraft>) => {
    setDraft((previous) => ({ ...previous, ...next }));
    setSubmitError(null);
  };

  const patchServer = (next: Partial<MinecraftDraft['server']>) => {
    setDraft((previous) => ({ ...previous, server: { ...previous.server, ...next } }));
    setSubmitError(null);
  };

  /** 监听端口变化：只同步「未改动的单条默认 Bridge 映射」，其余映射保持原样 */
  const changeServerPort = (value: number | undefined) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      setDraft((previous) => minecraftDraftWithServerPort(previous, value));
    } else {
      setDraft((previous) => ({
        ...previous,
        server: { ...previous.server, port: Number.NaN },
      }));
    }
    setSubmitError(null);
  };

  const selectCore = (next: MinecraftCore) => {
    if (next === draft.core) {
      return;
    }
    // 换核心必须丢弃上一核心的版本、构建与解析结果，避免把不适用参数带过去
    setDraft((previous) => ({ ...previous, core: next, minecraftVersion: '', build: '' }));
    setVersionDetail({ key: '', phase: 'idle' });
    setSubmitError(null);
    loadVersions(next);
  };

  const nameIssue = validateMinecraftName(draft.instanceName);
  const memoryIssue = validateMinecraftMemory(draft.memoryMinMb, draft.memoryMaxMb);
  const serverIssue = validateMinecraftServer(draft.server);
  const advancedSummary = [
    `端口 ${Number.isFinite(draft.server.port) ? draft.server.port : '未填'}`,
    `${Number.isFinite(draft.server.maxPlayers) ? draft.server.maxPlayers : '?'} 人`,
    draft.server.onlineMode ? '在线验证开启' : '离线模式',
    draft.commandCustom ? '自定义启动命令' : '推荐启动命令',
  ].join(' · ');
  const buildIssue = validateMinecraftBuild(core, draft.build);
  const directoryIssue = validateMinecraftDirectory(draft.directory, draft.directoryView, platform);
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

  const listFailed = versionList.key === listKey && versionList.phase === 'error';
  const listLoading = versionList.key !== listKey || versionList.phase === 'loading';
  const detail = versionDetail.key === detailKey ? versionDetail : undefined;
  const detailLoading = detail?.phase === 'loading';
  const sourceCatalog = detail?.catalog ?? (versionList.key === listKey ? versionList.catalog : undefined);
  const windows = platform.toLowerCase() === 'windows';

  /** 只有本次解析成功且回执键匹配的详情才提供所需 Java 主版本，不沿用上一版本的结果 */
  const javaMajor = detail?.phase === 'ready' ? detail.catalog?.javaMajor : undefined;

  /** 运行环境：按当前版本所需 Java 主版本精确筛选；唯一候选自动推荐，多个必须显式选择 */
  const runtimeState: MinecraftRuntimeState = resolveMinecraftRuntime({
    runtimes: environment?.runtimes,
    javaMajor,
    key: draft.runtimeKey,
    explicit: draft.runtimeExplicit,
  });
  const runtime = runtimeState.runtime;
  const mode = runtimeState.mode;
  // 版本详情刚返回时，草稿还没写回；本次渲染和提交必须立即使用新方式的参数。
  const runtimeDraft = minecraftDraftWithRuntime(draft, runtime, runtimeState.explicit);
  /** 节点声明的可选参数能力；未读取到时按不支持处理，只提交基础参数 */
  const instanceFeatures: InstanceFeatures = featuresForMode(options, mode ?? '');
  const instanceCheckInput = {
    mode: mode ?? 'pty',
    config: runtimeDraft.config,
    features: instanceFeatures,
    cpuCoresText: draft.cpuCoresText,
    commandCustom: draft.commandCustom,
    startCommand: draft.startCommand,
  };
  const instanceErrors = mode === undefined ? {} : minecraftInstanceFieldErrors(instanceCheckInput);
  const instanceError = minecraftFirstFieldError(instanceErrors);
  const hasAdvancedIssue =
    serverIssue !== undefined ||
    instanceError !== undefined ||
    instanceErrors.startCommand !== undefined;
  /** 端口预览只读模拟：镜像与命令按本次草稿合成，不占用端口也不发任务 */
  const dockerPreviewConfig: InstanceConfig | undefined =
    runtimeDraft.config.mode === 'docker'
      ? {
          ...runtimeDraft.config,
          image: runtime?.kind === 'image' ? runtime.reference : runtimeDraft.config.image,
          startCommand: draft.commandCustom ? draft.startCommand : '',
        }
      : undefined;

  // 版本、核心、构建或候选运行环境变化：把解析结果写回草稿并换算实例参数。
  // 只有用户确认过的选择才标记 explicit；唯一候选的自动推荐写入 key 但 explicit=false，
  // 同页刷新后出现多个候选时必须重新显式选择。解析中（javaMajor 未知）保留用户输入。
  useEffect(() => {
    setDraft((previous) => {
      if (javaMajor !== undefined && runtime === undefined) {
        return previous.runtimeKey === '' &&
          !previous.runtimeExplicit
          ? previous
          : { ...previous, runtimeKey: '', runtimeExplicit: false };
      }
      const next = minecraftDraftWithRuntime(previous, runtime, runtimeState.explicit);
      if (
        next.runtimeKey === previous.runtimeKey &&
        next.runtimeExplicit === previous.runtimeExplicit &&
        next.config === previous.config
      ) {
        return previous;
      }
      return next;
    });
  }, [javaMajor, runtime, runtimeState.explicit]);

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
    // 快速双击时 state 尚未刷新，用同步 ref 拦住第二次提交；已拿到回执/未确认一律不再 POST
    if (inFlightRef.current || acceptedOperation !== undefined || uncertain) {
      return;
    }
    inFlightRef.current = true;
    setSubmitting(true);
    setSubmitAttempted(true);
    setSubmitError(null);
    try {
      if (!typeSupported) {
        setSubmitError('面板当前没有启用 Minecraft 部署类型；请刷新类型列表后再试。');
        return;
      }
      if (!ready) {
        setSubmitError(
          '目标节点环境未就绪或仍在重新检测；只有本次检测成功且回执编号匹配的节点才能提交。',
        );
        return;
      }
      if (generationStale) {
        setSubmitError(
          '节点文件授权代次已变化，不能提交旧代次；请重新检测节点并重新选择目录，或改用宿主绝对路径。',
        );
        return;
      }
      if (javaMajor === undefined) {
        setSubmitError(
          '尚未确认所选版本所需的 Java 版本；请等版本详情读取完成，或重新选择版本后重试。',
        );
        return;
      }
      if (runtime === undefined || mode === undefined) {
        setSubmitError(runtimeState.requirement ?? '请选择运行环境后再提交。');
        return;
      }
      if (instanceError !== undefined) {
        setAdvancedOpen(true);
        setSubmitError(instanceError);
        return;
      }
      if (serverIssue !== undefined) {
        setAdvancedOpen(true);
        setSubmitError(serverIssue);
        return;
      }
      const built = buildMinecraftInput({
        ...runtimeDraft,
        nodeId: node.id,
        platform,
        requestId: '',
        javaMajor,
        // 只提交本次 ready 详情解析出的构建；不让后端按上游默认重查
        ...(detail?.phase === 'ready' && (detail.catalog?.resolvedBuild ?? '').trim() !== ''
          ? { resolvedBuild: (detail.catalog?.resolvedBuild ?? '').trim() }
          : {}),
        runtimeExplicit: runtimeState.explicit,
        runtime,
        mode,
        features: instanceFeatures,
      });
      if (built.input === undefined) {
        setSubmitError(built.error ?? '部署参数不完整');
        return;
      }
      const fingerprint = minecraftFingerprint(built.input);
      if (requestRef.current === null || requestRef.current.fingerprint !== fingerprint) {
        requestRef.current = { id: createRequestId(), fingerprint };
      }
      built.input.requestId = requestRef.current.id;
      const check = await onBeforeSubmit();
      if (!check.ok) {
        setSubmitError(check.reason ?? '提交前核对节点模式失败，本次没有提交。');
        return;
      }
      try {
        const submitted = await gameDeploymentsApi.createMinecraft(built.input);
        // 202 只是 HTTP 受理：阶段可能是失败/待核查/已取消，冻结本表单的提交并原样提示阶段
        setAcceptedOperation(submitted);
        onSubmitted(submitted, {
          instanceName: built.input.instanceName,
          nodeName: node.name,
        });
      } catch (error: unknown) {
        // 非 ApiError（本地异常/解析失败）与 0/500/502 一样按结果不确定处理：
        // 冻结提交，并把原请求编号交给页面只读核对，绝不换新号重发。
        if (submitFailureUncertain(error instanceof ApiError ? error.status : null)) {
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
          setSubmitError(`提交 Minecraft 部署失败：${messageOf(error)}`);
        }
      }
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const acceptedNotice =
    acceptedOperation === undefined
      ? undefined
      : minecraftSubmitNotice(acceptedOperation, draft.instanceName);
  const acceptedPhase = (acceptedOperation?.phase ?? '').trim();
  const acceptedIsTemplate = acceptedOperation?.destination === 'template';
  const acceptedSucceeded =
    acceptedOperation !== undefined &&
    acceptedPhase === 'succeeded' &&
    (acceptedIsTemplate
      ? (acceptedOperation.templateId ?? '').trim() !== ''
      : (acceptedOperation.instanceId ?? '').trim() !== '');
  const acceptedFooterHint =
    acceptedOperation === undefined
      ? ''
      : acceptedPhase === 'failed'
        ? '节点拒绝：原操作编号已保留，可返回修改后重新开始一次部署'
        : acceptedPhase === 'needsReview'
          ? '结果需人工核查：按原操作编号只读核对，本表单不再提交'
          : acceptedPhase === 'cancelled'
            ? '部署已取消：原操作编号已保留，不再重复提交'
            : acceptedPhase === 'succeeded'
              ? acceptedSucceeded
                ? acceptedIsTemplate
                  ? '已完成：仅创建模板，可在模板页打开'
                  : '已完成：实例保持停止，可在下方打开实例'
                : acceptedIsTemplate ? '回执缺少模板编号：不能视为模板创建完成' : '回执缺少实例编号：不能视为部署完成，请按原操作编号核对'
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
            : acceptedPhase === 'succeeded'
              ? acceptedSucceeded ? '已完成' : '回执待核对'
              : '已受理';

  const canSubmit =
    typeSupported &&
    ready &&
    !typesLoading &&
    !submitting &&
    acceptedOperation === undefined &&
    !uncertain &&
    !generationStale &&
    javaMajor !== undefined &&
    runtime !== undefined &&
    mode !== undefined &&
    instanceError === undefined;

  return (
    <section
      className={`${pageStyles.surfaceCard} ${styles.stepStage}`}
      aria-labelledby="deploy-step-minecraft-title"
    >
      <div className={styles.stepHeader}>
        <div className={styles.stepHeaderMain}>
          <h2 id="deploy-step-minecraft-title" className={styles.stepTitle}>
            Minecraft Java 服务端与目录
          </h2>
          <p className={styles.stepSubtitle}>
            选定核心与版本后选择运行环境（受管 JDK 或官方 Java 多 JDK 镜像）、按需改写启动命令，
            再填写实例名称、部署目录、内存与服务端选项；必须同意 Minecraft EULA 才会提交。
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
          <dt>核心</dt>
          <dd>{coreMeta?.label ?? core}</dd>
        </div>
        <div>
          <dt>版本</dt>
          <dd>
            {draft.minecraftVersion === '' ? '未选择' : draft.minecraftVersion}
            <span className={styles.metaMuted}> · 构建 {minecraftBuildSummary(sourceCatalog)}</span>
          </dd>
        </div>
        <div>
          <dt>运行环境</dt>
          <dd>
            {runtime === undefined
              ? '未确定'
              : `${minecraftRuntimeTitle(runtime)} · ${minecraftInstanceModeLabel(mode)}`}
            <span className={styles.metaMuted}> · 所需 Java {minecraftJavaMajorText(sourceCatalog)}</span>
          </dd>
        </div>
        <div>
          <dt>清单来源</dt>
          <dd>{minecraftSourceText(sourceCatalog?.source)}</dd>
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
          title="面板未启用 Minecraft 部署"
          description="后端没有返回 minecraft 部署类型；请确认面板版本与后端部署能力，刷新后重试。"
        />
      ) : null}

      {environmentPhase !== 'idle' && environment === undefined && environmentError === undefined ? (
        <InlineNotice type="info" description="正在读取目标节点的 Minecraft 环境；读取成功前不会提交部署。" />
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
              : '上一次检测结果不作为就绪依据；检测完成前不会提交部署，刷新失败时需重新检测。'
          }
        />
      ) : null}

      {environment !== undefined && environmentPhase === 'ready' && !ready ? (
        <InlineNotice
          type="warning"
          title="目标节点环境未就绪"
          description="请先按环境检测里的阻塞项处理并重新检测；未就绪时不会提交部署。"
        />
      ) : null}

      <div className={styles.mcSection}>
        <div className={styles.mcSectionHead}>
          <div className={styles.mcSectionTitleGroup}>
            <span className={styles.mcSectionAccent} aria-hidden="true" />
            <h3 className={styles.mcSectionTitle}>核心、版本与运行环境</h3>
          </div>
          <span className={styles.mcSectionSub}>先选服务端核心与 Minecraft 版本，再确认匹配的 Java 环境</span>
        </div>

        <div className={styles.field}>
          <span className={styles.fieldLabel} id="mc-core-label">
            服务端核心
          </span>
          <div className={styles.typeGrid} role="radiogroup" aria-labelledby="mc-core-label">
            {MINECRAFT_CORES.map((item) => {
              const selected = item.id === core;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`${styles.choiceCard} ${styles.coreCard} ${selected ? styles.choiceCardSelected : ''}`}
                  disabled={submitting}
                  onClick={() => selectCore(item.id)}
                >
                  <div
                    className={`${styles.coreIconBox} ${selected ? styles.coreIconBoxActive : ''}`}
                    data-core={item.id}
                    aria-hidden="true"
                  >
                    <MinecraftCoreIcon core={item.id} size={30} />
                  </div>
                  <div className={styles.typeCardBody}>
                    <div className={styles.choiceHead}>
                      <span className={styles.choiceTitle}>{item.label}</span>
                      {selected ? (
                        <span className={styles.selectedPill}>
                          <IconTickCircle size="small" aria-hidden="true" />
                          <span>已选择</span>
                        </span>
                      ) : null}
                    </div>
                    <p className={styles.choiceDesc}>{item.summary}</p>
                    <div className={styles.featureChips}>
                      <span className={styles.featureChip}>{item.buildHint}</span>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className={styles.mcFieldRow2}>
          <div className={styles.field}>
            <span className={styles.fieldLabel} id="mc-version-label">
              Minecraft 版本
            </span>
            <Select
              aria-labelledby="mc-version-label"
              dropdownClassName={mcStyles.mcDropdown}
              style={{ width: '100%' }}
              value={draft.minecraftVersion === '' ? undefined : draft.minecraftVersion}
              placeholder={listLoading ? '正在读取版本清单…' : '选择 Minecraft 版本'}
              optionList={versions.map((version) => ({ value: version, label: version }))}
              loading={listLoading}
              disabled={submitting || listLoading || listFailed}
              emptyContent="该核心没有返回可用版本；请确认节点联网与插件版本后重新检测。"
              showClear={false}
              onChange={(next) => {
                const picked =
                  typeof next === 'string'
                    ? next
                    : next === undefined || next === null
                      ? ''
                      : String(next);
                // 换版本必须丢弃上一版本的构建号与解析结果
                patch({ minecraftVersion: picked, build: '' });
              }}
            />
            <p className={pageStyles.fieldDesc}>
              {listFailed
                ? '读取版本清单失败，可重试或手动选择核心与版本。'
                : versions.length === 0 && !listLoading
                  ? '该核心没有返回可用版本。'
                  : `来源：${minecraftSourceText(versionList.catalog?.source)}；版本按节点返回的清单原样展示。`}
            </p>
            {listFailed ? (
              <div className={pageStyles.actions}>
                <Button size="small" loading={listLoading} onClick={() => loadVersions(core)}>
                  重试读取版本
                </Button>
              </div>
            ) : null}
          </div>

          <div className={styles.field}>
            <span className={styles.fieldLabel} id="mc-build-label">
              {coreMeta?.supportsBuild === true ? '构建 / 加载器版本（可选）' : '构建号'}
            </span>
            {coreMeta?.supportsBuild === true ? (
              <Input
                aria-labelledby="mc-build-label"
                value={draft.build}
                disabled={submitting}
                autoComplete="off"
                spellCheck={false}
                maxLength={core === 'paper' ? 9 : 32}
                className={pageStyles.mono}
                placeholder={core === 'paper' ? '留空使用上游推荐构建' : '留空使用上游推荐版本'}
                aria-invalid={buildIssue !== undefined}
                onChange={(value: string) => patch({ build: value })}
              />
            ) : (
              <div className={styles.mcStaticField}>原版（Vanilla）不使用构建号</div>
            )}
            <p className={pageStyles.fieldDesc}>
              {coreMeta?.buildHint ?? '请先选择服务端核心'}
              {coreMeta?.supportsBuild === true ? '；输入不变时沿用同一请求编号。' : ''}
            </p>
            {buildIssue === undefined ? null : (
              <p className={styles.fieldError} role="alert">
                {buildIssue}
              </p>
            )}
          </div>
        </div>

        <div className={styles.mcDetailRow} aria-live="polite">
          {detailLoading ? <Spin size="small" /> : null}
          <span className={pageStyles.fieldDesc}>
            {draft.minecraftVersion === ''
              ? '选择版本后会读取解析后的构建与所需 Java 版本；节点未提供时不猜测。'
              : `解析版本：${(detail?.catalog?.minecraftVersion ?? '').trim() || '未返回'} · 构建：${minecraftBuildSummary(detail?.catalog)} · 所需 Java：${minecraftJavaMajorText(detail?.catalog)}`}
          </span>
        </div>

        {detail?.phase === 'error' ? (
          <InlineNotice
            type="warning"
            title="读取该版本详情失败"
            description={`${detail.error ?? '节点没有给出原因'}。可以留在当前版本继续填写，或换个版本后重试。`}
          />
        ) : null}

        <div className={styles.mcSectionDivider} />

        <div className={styles.field}>
          <span className={styles.fieldLabel} id="mc-runtime-label">
            运行环境
          </span>
          <p className={pageStyles.fieldDesc}>{MINECRAFT_RUNTIME_NOTICE}</p>

          {draft.minecraftVersion === '' ? (
            <InlineNotice
              type="info"
              description="先选择 Minecraft 版本：读取到该版本所需的 Java 版本后，才会列出匹配的运行环境。"
            />
          ) : detailLoading || detail === undefined ? (
            <InlineNotice
              type="info"
              description="正在读取该版本所需的 Java 版本；读取完成前不会选择运行环境，也不能提交部署。"
            />
          ) : detail.phase === 'error' ? (
            <InlineNotice
              type="warning"
              description="版本详情读取失败，无法确认所需 Java 版本；请重试读取或改选版本后再选择运行环境。"
            />
          ) : runtimeState.requirement === undefined ? null : (
            <InlineNotice type="warning" description={runtimeState.requirement} />
          )}

          {runtimeState.candidates.length === 0 ? null : (
            <RadioGroup
              type="card"
              direction="vertical"
              aria-labelledby="mc-runtime-label"
              className={styles.runtimeGroup}
              value={runtimeState.key === '' ? undefined : runtimeState.key}
              disabled={submitting}
              onChange={(event) => {
                const key = String(event.target.value ?? '');
                const picked = runtimeState.candidates.find(
                  (item) => minecraftRuntimeKeyOf(item) === key,
                );
                if (picked === undefined) {
                  return;
                }
                setDraft((previous) => minecraftDraftWithRuntime(previous, picked, true));
                setSubmitError(null);
              }}
            >
              {runtimeState.candidates.map((item) => (
                <Radio
                  key={minecraftRuntimeKeyOf(item)}
                  value={minecraftRuntimeKeyOf(item)}
                  extra={
                    <span className={styles.runtimeCardMeta}>
                      {minecraftRuntimeDetail(item)}
                      <span className={styles.metaMuted}>
                        {' '}
                        · 固定方式：{minecraftRuntimeDeployModeText(item)}
                      </span>
                    </span>
                  }
                >
                  <span className={styles.runtimeCardTitle}>
                    {minecraftRuntimeTitle(item)}
                    {!runtimeState.explicit && minecraftRuntimeKeyOf(item) === runtimeState.key ? (
                      <Tag size="small" type="light" color="amber">
                        自动推荐
                      </Tag>
                    ) : null}
                  </span>
                </Radio>
              ))}
            </RadioGroup>
          )}

          {runtime === undefined || mode === undefined || runtimeState.explicit ? null : (
            <div className={pageStyles.actions}>
              <Button
                size="small"
                disabled={submitting}
                onClick={() => {
                  setDraft((previous) => minecraftDraftWithRuntime(previous, runtime, true));
                  setSubmitError(null);
                }}
              >
                确认使用该运行环境
              </Button>
              <span className={pageStyles.fieldDesc}>
                当前是唯一候选的自动推荐；确认后写入本次选择。若不确认，之后出现多个候选时须明确选择。
              </span>
            </div>
          )}

          {runtime === undefined || mode === undefined ? null : (
            <div className={styles.mcDetailRow}>
              <span className={pageStyles.fieldDesc}>
                本次运行方式：<strong>{minecraftInstanceModeLabel(mode)}</strong>（固定）。
                {runtime.kind === 'managedJdk'
                  ? '受管 JDK 只能使用原生 PTY，Linux 与 Windows 相同，不能改选普通原生。'
                  : '项目镜像只能使用 Docker 容器，不能改选其他运行方式。'}
              </span>
            </div>
          )}
        </div>
      </div>

      <div className={styles.mcSection}>
        <div className={styles.mcSectionHead}>
          <div className={styles.mcSectionTitleGroup}>
            <span className={styles.mcSectionAccent} aria-hidden="true" />
            <h3 className={styles.mcSectionTitle}>实例与部署目录</h3>
          </div>
          <span className={styles.mcSectionSub}>填写实例名称、JVM 内存与独立空目录</span>
        </div>

        <div className={styles.mcIdentityGrid}>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="mc-name">
                    {templateDestination ? '模板名称' : '实例名称'}
            </label>
            <Input
              id="mc-name"
              value={draft.instanceName}
              disabled={submitting}
              autoComplete="off"
              spellCheck={false}
              maxLength={64}
              aria-invalid={nameIssue !== undefined && draft.instanceName !== ''}
              onChange={(value: string) => patch({ instanceName: value })}
            />
            <p className={pageStyles.fieldDesc}>
              非空且不超过 64 个 UTF-8 字节（当前{' '}
              <span className={pageStyles.mono}>{utf8ByteLength(draft.instanceName.trim())}</span>/64）；
              创建后实例保持停止，需手动启动。
            </p>
            {nameIssue === undefined ? null : (
              <p className={styles.fieldError} role="alert">
                {nameIssue}
              </p>
            )}
          </div>

          <div className={styles.field}>
            <div className={styles.mcMemoryPair}>
              <div className={styles.field}>
                <span className={styles.fieldLabel} id="mc-memory-min-label">
                  JVM 最小内存（MiB）
                </span>
                <InputNumber
                  aria-labelledby="mc-memory-min-label"
                  style={{ width: '100%' }}
                  min={MINECRAFT_MEMORY_MIN_MB}
                  max={MINECRAFT_MEMORY_MAX_MB}
                  step={128}
                  precision={0}
                  hideButtons
                  disabled={submitting}
                  value={draft.memoryMinMb}
                  onChange={(value) => patch({ memoryMinMb: typeof value === 'number' ? value : undefined })}
                />
              </div>
              <div className={styles.field}>
                <span className={styles.fieldLabel} id="mc-memory-max-label">
                  JVM 最大内存（MiB）
                </span>
                <InputNumber
                  aria-labelledby="mc-memory-max-label"
                  style={{ width: '100%' }}
                  min={MINECRAFT_MEMORY_MIN_MB}
                  max={MINECRAFT_MEMORY_MAX_MB}
                  step={128}
                  precision={0}
                  hideButtons
                  disabled={submitting}
                  value={draft.memoryMaxMb}
                  onChange={(value) => patch({ memoryMaxMb: typeof value === 'number' ? value : undefined })}
                />
              </div>
            </div>
            <p className={pageStyles.fieldDesc}>
              128–262144 MiB 整数，最小不大于最大。
              {draft.commandCustom
                ? ' 已启用自定义启动命令，内存参数以自定义命令为准。'
                : ''}
            </p>
            {memoryIssue === undefined ? null : (
              <p className={styles.fieldError} role="alert">
                {memoryIssue}
              </p>
            )}
          </div>
        </div>

        <div className={styles.field} hidden={templateDestination}>
          <div className={styles.mcFieldHeader}>
            <label className={styles.fieldLabel} htmlFor="mc-directory">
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
                disabled={submitting}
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
              id="mc-directory"
              value={draft.directory}
              disabled={submitting}
              autoComplete="off"
              spellCheck={false}
              className={pageStyles.mono}
              placeholder={
                draft.directoryView === 'file'
                  ? '/minecraft'
                  : windows
                    ? 'D:\\GSM\\minecraft'
                    : '/srv/gsm/minecraft'
              }
              aria-invalid={showDirectoryIssue && directoryIssue !== undefined}
              onChange={(value: string) => {
                dirDirtyRef.current = true;
                setDirSwitchNotice(null);
                patch({ directory: value });
              }}
            />
            <Button icon={<IconFolderOpen />} disabled={submitting} onClick={() => setPickerOpen(true)}>
              {directoryRoot === undefined ? '浏览节点已有目录' : '浏览授权根目录'}
            </Button>
          </div>
          <p className={pageStyles.fieldDesc}>
            {draft.directoryView === 'file'
              ? '以 / 为授权根起点；手填或目录选择都会提交 directoryView=file 与授权代次，由面板解析为真实宿主目录。'
              : '直接使用节点宿主绝对路径，不经过文件授权；授权根外的合法目录仍可填写。'}
            目录应是空的独立目录；已存在的服务端文件不会被覆盖或迁移。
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
          {showDirectoryIssue && directoryIssue !== undefined ? (
            <p className={styles.fieldError} role="alert">
              {directoryIssue}
            </p>
          ) : null}
          {generationStale ? (
            <InlineNotice
              type="warning"
              title="文件授权代次已变化"
              description="当前 / 路径来自旧代次，不能继续提交。请重新检测节点并重新选择目录，或改用宿主绝对路径。"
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
                  选填
                </Tag>
                {hasAdvancedIssue ? (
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
            <div className={styles.mcSubPanel}>
              <div className={styles.mcSubPanelHead}>
                <h4 className={styles.mcSubsectionTitle}>服务端选项（server.properties）</h4>
              </div>
              <p className={pageStyles.fieldDesc}>{MINECRAFT_SERVER_PROPERTIES_NOTICE}</p>
              <div className={styles.mcServerSpecGrid}>
                <div className={styles.field}>
                  <span className={styles.fieldLabel} id="mc-port-label">
                    端口
                  </span>
                  <InputNumber
                    aria-labelledby="mc-port-label"
                    style={{ width: '100%' }}
                    min={1}
                    max={65535}
                    precision={0}
                    hideButtons
                    disabled={submitting}
                    value={draft.server.port}
                    onChange={(value) => changeServerPort(typeof value === 'number' ? value : undefined)}
                  />
                </div>
                <div className={styles.field}>
                  <span className={styles.fieldLabel} id="mc-players-label">
                    最大玩家数
                  </span>
                  <InputNumber
                    aria-labelledby="mc-players-label"
                    style={{ width: '100%' }}
                    min={1}
                    max={1000}
                    precision={0}
                    hideButtons
                    disabled={submitting}
                    value={draft.server.maxPlayers}
                    onChange={(value) =>
                      patchServer({ maxPlayers: typeof value === 'number' ? value : Number.NaN })
                    }
                  />
                </div>
                <div className={styles.field}>
                  <span className={styles.fieldLabel} id="mc-online-label">
                    在线验证（online-mode）
                  </span>
                  <RadioGroup
                    type="button"
                    value={draft.server.onlineMode ? 'on' : 'off'}
                    aria-label="在线验证（online-mode）"
                    disabled={submitting}
                    onChange={(event) => patchServer({ onlineMode: String(event.target.value) === 'on' })}
                  >
                    <Radio value="on">开启</Radio>
                    <Radio value="off">关闭</Radio>
                  </RadioGroup>
                </div>
              </div>
              <div className={styles.mcFieldRow2}>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="mc-motd">
                    服务器描述（MOTD）
                  </label>
                  <Input
                    id="mc-motd"
                    value={draft.server.motd}
                    disabled={submitting}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(value: string) => patchServer({ motd: value })}
                  />
                  <p className={pageStyles.fieldDesc}>
                    最多 128 个 UTF-8 字节（当前{' '}
                    <span className={pageStyles.mono}>{utf8ByteLength(draft.server.motd)}</span>/128），不能包含控制字符。
                  </p>
                </div>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="mc-level">
                    世界名
                  </label>
                  <Input
                    id="mc-level"
                    value={draft.server.levelName}
                    disabled={submitting}
                    autoComplete="off"
                    spellCheck={false}
                    className={pageStyles.mono}
                    maxLength={64}
                    onChange={(value: string) => patchServer({ levelName: value })}
                  />
                  <p className={pageStyles.fieldDesc}>只能使用字母、数字与 . _ -，长度 1–64，且不能是 . 或 ..。</p>
                </div>
              </div>
              {serverIssue === undefined ? null : (
                <p className={styles.fieldError} role="alert">
                  {serverIssue}
                </p>
              )}
            </div>

            <div className={styles.mcSubPanel}>
              <div className={styles.mcSubPanelHead}>
                <div className={styles.commandHead}>
                  <h4 className={styles.mcSubsectionTitle} id="mc-command-label">
                    启动命令与正常停机
                  </h4>
                  <Tag size="small" type="light" color={draft.commandCustom ? 'blue' : 'grey'}>
                    {draft.commandCustom ? '已改写' : '部署后生成'}
                  </Tag>
                  {mode === undefined ? null : (
                    <Tag size="small" type="light" color="grey">
                      正常停机：固定 stop 并回车
                    </Tag>
                  )}
                </div>
              </div>
              <p className={pageStyles.fieldDesc}>{MINECRAFT_COMMAND_NOTICE}</p>
              <Checkbox
                checked={draft.commandCustom}
                disabled={submitting}
                onChange={(event) => patch({ commandCustom: event.target.checked === true })}
              >
                自定义启动命令（覆盖部署推荐的命令）
              </Checkbox>
              {draft.commandCustom ? (
                <>
                  <TextArea
                    aria-labelledby="mc-command-label"
                    value={draft.startCommand}
                    disabled={submitting}
                    rows={2}
                    autosize={{ minRows: 2, maxRows: 6 }}
                    autoComplete="off"
                    spellCheck={false}
                    className={styles.commandInput}
                    placeholder={
                      windows
                        ? 'java.exe -Xms1024M -Xmx4096M -jar server.jar nogui'
                        : 'java -Xms1024M -Xmx4096M -jar server.jar nogui'
                    }
                    validateStatus={instanceErrors.startCommand === undefined ? 'default' : 'error'}
                    aria-invalid={instanceErrors.startCommand !== undefined}
                    onChange={(value: string) => patch({ startCommand: value })}
                  />
                  {instanceErrors.startCommand === undefined ? null : (
                    <p className={styles.fieldError} role="alert">
                      {instanceErrors.startCommand}
                    </p>
                  )}
                </>
              ) : (
                <div className={styles.commandBlock}>
                  <span className={styles.commandLabel}>推荐启动命令</span>
                  <p className={pageStyles.fieldDesc}>
                    {core === 'forge'
                      ? 'Forge 的启动命令按本次部署产物生成，面板不在页面里猜；'
                      : '由本次部署结果按核心、版本与构建生成，页面不预填具体命令；'}
                    部署完成后可在实例详情查看与修改。安装阶段不会执行该命令。
                  </p>
                </div>
              )}
              {mode === undefined ? null : (
                <p className={pageStyles.fieldDesc}>{MINECRAFT_FIXED_STOP_NOTICE}</p>
              )}
            </div>

            {mode === undefined ? null : (
              <div className={styles.mcSubPanel}>
                <div className={styles.mcSubPanelHead}>
                  <h4 className={styles.mcSubsectionTitle}>实例运行参数</h4>
                </div>
                <p className={pageStyles.fieldDesc}>
                  与「创建实例」共用同一套字段和校验，这里只装可选运行参数；程序、参数、镜像、容器内工作目录与{' '}
                  <span className={pageStyles.mono}>/data</span> 主数据挂载由面板按部署结果补齐，不在本表单提交。
                </p>
                {options === undefined ? (
                  <InlineNotice
                    type="info"
                    description="正在读取目标节点的实例能力：环境变量、端口协议、限额与网络类型等按能力显示的字段会在读取完成后出现；读取前只提交基础参数。"
                  />
                ) : null}
                {mode === 'docker' ? (
                  <p className={pageStyles.fieldDesc}>{MINECRAFT_DOCKER_PORT_NOTICE}</p>
                ) : null}
                <InstanceConfigFields
                  mode={mode}
                  value={runtimeDraft.config}
                  features={instanceFeatures}
                  errors={instanceErrors}
                  disabled={submitting}
                  idPrefix="mc-instance"
                  selectDropdownClassName={mcStyles.mcDropdown}
                  workDir={draft.directory}
                  workDirSource={draft.directoryView === 'file' ? 'preview' : 'manual'}
                  hide={{ image: true, command: true, workingDir: true, environment: true }}
                  cpuCores={
                    mode === 'native' && instanceFeatures.cpuCores
                      ? {
                          text: draft.cpuCoresText,
                          onChange: (text: string) => patch({ cpuCoresText: text }),
                        }
                      : undefined
                  }
                  onChange={(next: InstanceConfig) => patch({ config: next })}
                />
                {submitAttempted && instanceError !== undefined ? (
                  <InlineNotice type="danger" description={`运行参数未通过校验：${instanceError}`} />
                ) : null}
                {mode === 'docker' && dockerPreviewConfig !== undefined ? (
                  <PortPreview
                    nodeId={node.id}
                    config={dockerPreviewConfig}
                    disabled={submitting}
                    idPrefix="mc-instance"
                  />
                ) : null}
              </div>
            )}
          </div>
        </Collapse.Panel>
      </Collapse>

      <div className={styles.mcEula}>
        <div className={styles.mcEulaHead}>
          <Checkbox
            checked={draft.acceptEula}
            disabled={submitting}
            onChange={(event) => patch({ acceptEula: event.target.checked === true })}
          >
            我已阅读并同意 Minecraft 最终用户许可协议（EULA）
          </Checkbox>
          <a
            className={styles.mcEulaLink}
            href={MINECRAFT_EULA_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            <span>查看 EULA 原文</span>
            <IconExternalOpen size="small" aria-hidden="true" />
          </a>
        </div>
        <p className={pageStyles.fieldDesc}>默认未勾选；只有显式同意后才会提交部署，面板不代你同意。</p>
      </div>

      {acceptedNotice === undefined ? null : (
        <InlineNotice
          type={acceptedNotice.tone}
          title={acceptedNotice.title}
          description={
            <span>
              {acceptedNotice.text}
              {' '}
              本表单已停止提交，避免对同一草稿重复 POST；操作编号与结果以「已提交操作」里的原回执为准。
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
              <span className={pageStyles.mono}>{uncertainOperationId || requestRef.current?.id || '未生成'}</span>{' '}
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
                  ? '提交后按原操作编号查询；关闭页面后节点任务继续运行，实例保持停止'
                  : !ready
                    ? '目标节点环境未就绪或正在重新检测，提交已禁用'
                    : generationStale
                      ? '文件授权代次已变化，请重新选择目录'
                      : javaMajor === undefined
                        ? '尚未确认所选版本所需的 Java 版本，提交已禁用'
                        : runtime === undefined || mode === undefined
                          ? (runtimeState.requirement ?? '请选择运行环境后再提交')
                          : instanceError !== undefined
                            ? `运行参数未通过校验：${instanceError}`
                            : '正在读取部署类型或已有提交在进行'}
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

      <div className={styles.attributionRow}>
        <a
          className={styles.attributionLink}
          href={attribution.home}
          target="_blank"
          rel="noreferrer noopener"
          title={attribution.home}
        >
          {attribution.text}
        </a>
        <span className={styles.metaMuted}>版本清单与下载由该服务提供，面板只提交选择并核对结果。</span>
      </div>

      <DirectoryPicker
        modalClassName={mcStyles.mcModal}
        visible={pickerOpen}
        nodeId={node.id}
        nodeName={node.name}
        os={node.os}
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
