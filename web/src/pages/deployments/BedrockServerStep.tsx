import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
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
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { ApiError } from '../../api/http';
import type { NodeRecord } from '../../api/nodes';
import {
  gameDeploymentsApi,
  type MinecraftBedrockCatalog,
  type MinecraftBedrockEnvironment,
  type MinecraftBedrockSettings,
  type MinecraftOperation,
} from '../../api/gameDeployments';
import type { InstanceNodeOptions } from '../../api/instances';
import { messageOf } from '../../lib/format';
import { DirectoryPicker } from '../instances/DirectoryPicker';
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
  bedrockEnvironmentTrusted,
  bedrockEulaUrl,
  bedrockReceiptMatches,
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
}: BedrockServerStepProps) {
  const platform = (environment?.platform ?? '').trim().toLowerCase();
  const windows = platform === 'windows';
  /** 只有本次读取成功且回执编号匹配才可信；刷新中/失败不沿用上一次成功 */
  const ready = bedrockEnvironmentTrusted(environment, environmentPhase, node.id);
  const environmentStale = environment !== undefined && environmentPhase !== 'ready';
  const directoryRoot = directoryRootOf(options);
  const catalogKey = `${node.id}|${platform}`;

  const [draft, setDraft] = useState<BedrockDraft>(() => defaultBedrockDraft(node.id));
  const [catalogState, setCatalogState] = useState<CatalogState>({ key: '', phase: 'idle' });
  const [pickerOpen, setPickerOpen] = useState(false);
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
  const inFlightRef = useRef(false);
  const requestRef = useRef<BedrockSubmissionRequest | null>(null);
  const catalogAbortRef = useRef<AbortController | null>(null);
  const catalogGenerationRef = useRef(0);
  const dirDirtyRef = useRef(false);
  const suggestionRef = useRef('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
  const generationStale = deploymentGenerationStale(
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
              ? '已完成：实例保持停止，可在下方打开实例'
              : acceptedPhase === 'succeeded'
                ? '回执缺少实例编号：不能视为部署完成，请按原操作编号核对'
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
      : !ready
        ? '目标节点环境未就绪或正在重新检测，提交已禁用'
        : optionsPhase === 'loading'
          ? '正在重新读取节点目录选项与授权代次'
          : optionsPhase === 'error' && draft.directoryView === 'file'
            ? '读取节点目录授权失败，请重新检测节点或改用宿主绝对路径'
            : generationStale
              ? '文件授权代次已变化，请重新选择目录'
              : catalogPending
                ? '正在读取官方当前稳定版'
                : catalogError !== undefined
                  ? '读取官方当前稳定版失败，请重新读取'
                  : trustedCatalog === undefined || versionIssue !== undefined
                    ? '未读取到可信的官方当前稳定版，提交已禁用'
                    : nameIssue ??
                      settingsIssue ??
                      directoryIssue ??
                      (draft.acceptEula ? undefined : '请先阅读并勾选同意 Minecraft EULA');
  const formLocked = submitting || acceptedOperation !== undefined || uncertain;
  const canSubmit = submitBlockReason === undefined && !formLocked;

  const patch = (next: Partial<BedrockDraft>) => {
    setDraft((previous) => ({ ...previous, ...next }));
    setSubmitError(null);
  };

  const patchSettings = (next: Partial<MinecraftBedrockSettings>) => {
    setDraft((previous) => ({ ...previous, settings: { ...previous.settings, ...next } }));
    setSubmitError(null);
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
        setSubmitError(
          '目标节点环境未就绪或仍在重新检测；只有本次检测成功且回执编号匹配的节点才能提交。',
        );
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
        },
        requestRef.current,
        createRequestId,
      );
      if (built.input === undefined || built.request === undefined) {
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
            设置；必须明确同意 Minecraft EULA 才会提交。不使用 Java、JDK、Docker 或 SteamCMD。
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
          <dd>原生 Runner · 不使用 Java、JDK 或 Docker</dd>
        </div>
      </dl>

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
        <InlineNotice
          type="warning"
          title="目标节点环境未就绪"
          description="请先按环境检测里的阻塞项处理并重新检测；未就绪时不会提交部署。"
        />
      ) : null}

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

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="bedrock-name">
          实例名称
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
          部署成功后实例保持停止，不会自动启动。
        </p>
        {fieldError(nameIssue)}
      </div>

      <div className={styles.field}>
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

      <div className={styles.mcInstanceBox}>
        <h3 className={styles.mcSubsectionTitle}>Bedrock 服务端设置</h3>
        <p className={pageStyles.fieldDesc}>{BEDROCK_SETTINGS_NOTICE}</p>

        <div className={styles.mcFieldRow}>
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

        <div className={styles.mcFieldRow}>
          <div className={styles.field}>
            <span className={styles.fieldLabel} id="bedrock-gamemode-label">
              游戏模式
            </span>
            <Select
              aria-labelledby="bedrock-gamemode-label"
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

        <div className={styles.mcFieldRow}>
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

        <div className={styles.mcFieldRow}>
          <div className={styles.field}>
            <span className={styles.fieldLabel} id="bedrock-online-mode-label">
              在线账号验证（online-mode）
            </span>
            <RadioGroup
              type="button"
              buttonSize="small"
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

          <div className={styles.field}>
            <Checkbox
              checked={draft.settings.allowCheats}
              disabled={formLocked}
              onChange={(event) => patchSettings({ allowCheats: event.target.checked === true })}
            >
              允许作弊（allow-cheats）
            </Checkbox>
            <p className={pageStyles.fieldDesc}>允许游戏内使用作弊命令；默认关闭。</p>
          </div>

          <div className={styles.field}>
            <Checkbox
              checked={draft.settings.allowList}
              disabled={formLocked}
              onChange={(event) => patchSettings({ allowList: event.target.checked === true })}
            >
              启用允许列表（allow-list）
            </Checkbox>
            <p className={pageStyles.fieldDesc}>仅允许白名单中的玩家加入；默认关闭，部署后可在实例文件中维护名单。</p>
          </div>

          <div className={styles.field}>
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

      <div className={styles.mcEula}>
        <Checkbox
          checked={draft.acceptEula}
          disabled={formLocked}
          onChange={(event) => patch({ acceptEula: event.target.checked === true })}
        >
          我已阅读并同意 Minecraft 最终用户许可协议（EULA）
        </Checkbox>
        <a
          className={styles.attributionLink}
          href={eulaUrl}
          target="_blank"
          rel="noreferrer noopener"
        >
          <span>查看官方 EULA 原文</span>
          <IconExternalOpen size="small" aria-hidden="true" />
        </a>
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
                  ? '提交后按原操作编号查询；节点任务不会因关闭页面而取消，成功实例保持停止'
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
