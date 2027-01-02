import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Radio, RadioGroup, Select, Tag, TextArea } from '@douyinfe/semi-ui';
import { IconFolderOpen, IconRefresh } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { ApiError } from '../../api/http';
import type { NodeRecord } from '../../api/nodes';
import {
  gameDeploymentsApi,
  getSteamBranches,
  type SteamBranchesResponse,
  type SteamDeploymentCatalog,
  type SteamMarketGame,
  type SteamOperation,
} from '../../api/gameDeployments';
import type { SteamAccounts } from '../../api/steamAuth';
import type { InstanceNodeOptions } from '../../api/instances';
import { messageOf } from '../../lib/format';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import {
  BRIDGE_NETWORK_NOTICE,
  HOST_NETWORK_NOTICE,
  LEGACY_BRIDGE_NOTICE,
  NO_BRIDGE_NOTICE,
  activeAccountOf,
  buildDeploymentInput,
  catalogShaOf,
  createRequestId,
  defaultDeploySteamBranch,
  deployNetworkModeDecision,
  deploymentFingerprint,
  deploymentGenerationStale,
  formatSteamBranchOption,
  gameLoginText,
  gameModeText,
  gamePortsText,
  isCatalogMismatchStatus,
  isUncertainSubmitStatus,
  launchCommandState,
  launchDefaultCommandOf,
  networkModeLabel,
  resolveDeploySteamBranchForSelect,
  steamBranchDisplayLabel,
  steamBranchFallbackNotice,
  validateDeploymentDraft,
  validateLaunchCommand,
  validateNetworkMode,
  validateSteamBranch,
  type DeployNetworkMode,
  type DeploymentDirectorySuggestion,
} from './model';
import {
  directoryRootOf,
  directoryViewSwitchNotice,
  hostPathFromVirtual,
  looksLikeHostPath,
  switchDirectoryView,
  type DirectoryViewMode,
} from '../instances/directoryModel.ts';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';
import { DirectoryPicker } from '../instances/DirectoryPicker';
import { DeploymentDestinationChoice, type DeploymentDestination } from './DeploymentDestinationChoice';

interface DeployGameDialogProps {
  visible: boolean;
  /** 可选弹层层级，供嵌套在向导弹窗之上时指定 */
  zIndex?: number;
  node: NodeRecord;
  catalog: SteamDeploymentCatalog;
  game: SteamMarketGame;
  /** 生效的 Linux 原生模式（节点返回或本次确认）；原生部署无 Docker 网络选项 */
  runtime?: 'native';
  accounts: SteamAccounts | undefined;
  /** 节点目录选项；Linux 授权根可用时默认使用 / 路径，未读取时退回宿主路径 */
  options?: InstanceNodeOptions;
  /** 默认目录及视图：Linux 授权根内为 / 建议并带代次，Windows 保持宿主路径 */
  suggestion: DeploymentDirectorySuggestion;
  /** 目录浏览起点：节点文件视图根；为空时用当前目录 */
  pickerStart: string;
  /** 向导第三步选择的默认登录方式；默认匿名 */
  initialLoginMode?: 'anonymous' | 'account';
  /** 向导第三步选择的绑定账号 ID；仅 initialLoginMode='account' 时生效 */
  initialAccountId?: string;
  /** 清单已在别处更新时刷新当前节点清单；不在此改写或代提交已打开的草稿 */
  onCatalogChanged?: () => void;
  onClose: () => void;
  onSubmitted: (operation: SteamOperation, context: { gameName: string; nodeName: string }) => void;
}

/**
 * 首次部署：名称、绝对目录、登录方式与启动命令。匿名是默认，账号只能显式选择。
 * 启动命令默认取该节点的可用默认命令（真实预设或命令行回退），可在提交前改写；
 * 留空时由后端使用节点默认，旧后端没有默认命令时仍需手填。
 * 同一 requestId 只对应同一输入；受理回执未确认时保留请求号并停止重复提交，
 * 202 只表示受理，完成结果由页面按原操作编号查询。
 */
export function DeployGameDialog({
  visible,
  zIndex,
  node,
  catalog,
  game,
  runtime,
  accounts,
  options,
  suggestion,
  pickerStart,
  initialLoginMode = 'anonymous',
  initialAccountId = '',
  onCatalogChanged,
  onClose,
  onSubmitted,
}: DeployGameDialogProps) {
  const [name, setName] = useState('');
  const [destination, setDestination] = useState<DeploymentDestination>('instance');
  const [directory, setDirectory] = useState('');
  const [directoryView, setDirectoryView] = useState<DirectoryViewMode>('host');
  const [directoryGeneration, setDirectoryGeneration] = useState('');
  const [dirSwitchNotice, setDirSwitchNotice] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const directoryRoot = directoryRootOf(options);
  const [loginMode, setLoginMode] = useState<'anonymous' | 'account'>('anonymous');
  const [accountId, setAccountId] = useState('');
  const [networkMode, setNetworkMode] = useState<DeployNetworkMode | ''>('');
  const [branch, setBranch] = useState('');
  const [branchMode, setBranchMode] = useState<'select' | 'manual'>('select');
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchesResponse, setBranchesResponse] = useState<SteamBranchesResponse | null>(null);
  const [branchesError, setBranchesError] = useState<string | null>(null);
  const [startCommand, setStartCommand] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  /** 后端判定草稿依据的清单已变化：冻结提交，只提示重新读取，不改写草稿 */
  const [catalogStale, setCatalogStale] = useState(false);
  /** 打开弹窗时读到的面板级清单摘要：草稿始终按它提交，不随后台刷新改写 */
  const openCatalogShaRef = useRef('');
  const requestRef = useRef<{ id: string; fingerprint: string } | null>(null);
  const openContextRef = useRef<string | null>(null);
  const dirDirtyRef = useRef(false);
  const branchDirtyRef = useRef(false);
  const branchReqSeqRef = useRef(0);
  const branchAbortRef = useRef<AbortController | null>(null);
  const suggestionRef = useRef('');
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const initialLoginRef = useRef({ mode: initialLoginMode, accountId: initialAccountId });
  initialLoginRef.current = { mode: initialLoginMode, accountId: initialAccountId };

  const nodeMode = useNodeMode();
  const activeAccount = activeAccountOf(accounts);
  const accountList = accounts?.accounts ?? [];
  const deploymentMode = nodeMode.view?.mode;
  const previewActive = nodeMode.preview.active;
  const runtimeGame: SteamMarketGame =
    runtime === 'native' ? { ...game, mode: 'pty', networkModes: undefined, defaultNetworkMode: undefined } : game;
  const networkDecision = deployNetworkModeDecision(runtimeGame, {
    mode: deploymentMode,
    preview: previewActive,
  });
  const networkIssue = validateNetworkMode(networkDecision, networkMode);
  const dockerNetwork = networkDecision.options.length > 0;
  const targetBlockers = nodeMode.targetBlockers;

  useEffect(() => {
    if (!visible) {
      return;
    }
    // 打开、换游戏、换节点或平台时重置草稿；后台刷新清单不会改动依赖里的值，
    // 因此不会覆盖已编辑的名称、目录、登录方式和命令
    const preferred = initialLoginRef.current;
    setName(game.name);
    setDestination('instance');
    setDirectory(suggestion.directory);
    setDirectoryView(suggestion.view);
    setDirectoryGeneration(suggestion.generation ?? '');
    setDirSwitchNotice(null);
    dirDirtyRef.current = false;
    suggestionRef.current = `${suggestion.directory}|${suggestion.view}|${suggestion.generation ?? ''}`;
    setPickerOpen(false);
    setLoginMode(preferred.mode);
    setAccountId(preferred.mode === 'account' ? preferred.accountId : '');
    // 网络类型按打开时的正式模式/预览语境取默认；打开后不因后台刷新偷偷改写已选值
    const networkDefaults = deployNetworkModeDecision(runtimeGame, {
      mode: nodeMode.view?.mode,
      preview: nodeMode.preview.active,
    });
    setNetworkMode(networkDefaults.defaultMode ?? '');
    setBranch('');
    setBranchMode('select');
    setBranchesLoading(false);
    setBranchesResponse(null);
    setBranchesError(null);
    branchDirtyRef.current = false;
    setStartCommand(game.startCommand ?? '');
    setError(null);
    setUncertain(false);
    setCatalogStale(false);
    setSubmitting(false);
    requestRef.current = null;
    // 清单摘要只在打开时取一次：之后清单被更新也不改写本草稿，提交时由后端按原摘要判定
    openCatalogShaRef.current = catalogShaOf(catalog);
    // 记住打开时依据的模式/目标上下文；提交时比较它，而不是点击时的新上下文
    openContextRef.current = nodeMode.contextSignature();
  }, [visible, game.marketGameId, game.name, node.id, catalog.platform, runtime]);

  const supportsBetaBranch = catalog.supportsBetaBranch === true;
  const supportsBranchLookup = supportsBetaBranch && catalog.supportsBranchLookup === true;

  const loadBranches = useCallback(
    (refresh: boolean) => {
      branchAbortRef.current?.abort();
      if (!visible || !supportsBranchLookup) {
        setBranchesLoading(false);
        return;
      }
      const controller = new AbortController();
      branchAbortRef.current = controller;
      const seq = branchReqSeqRef.current + 1;
      branchReqSeqRef.current = seq;
      setBranchesLoading(true);
      setBranchesError(null);
      getSteamBranches(
        node.id,
        {
          marketGameId: game.marketGameId,
          appId: game.appId,
          refresh,
          ...(runtime === undefined ? {} : { runtime }),
        },
        controller.signal,
      )
        .then((response) => {
          if (!visibleRef.current || branchReqSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          setBranchesResponse(response);
          setBranchesError(null);
          const list = response.branches ?? [];
          if (response.supported && response.available && list.length > 0) {
            setBranchMode((current) => (branchDirtyRef.current ? current : 'select'));
            if (!branchDirtyRef.current) {
              setBranch(defaultDeploySteamBranch(list));
            }
          } else {
            setBranchMode('manual');
          }
        })
        .catch((fetchError: unknown) => {
          if (!visibleRef.current || branchReqSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          setBranchesError(messageOf(fetchError));
          setBranchMode('manual');
        })
        .finally(() => {
          if (branchReqSeqRef.current === seq) {
            setBranchesLoading(false);
          }
        });
    },
    [visible, supportsBranchLookup, node.id, game.marketGameId, game.appId, runtime],
  );

  useEffect(() => {
    if (!visible || !supportsBranchLookup) {
      branchAbortRef.current?.abort();
      setBranchesLoading(false);
      if (visible && supportsBetaBranch && !supportsBranchLookup) {
        setBranchMode('manual');
      }
      return;
    }
    loadBranches(false);
    return () => {
      branchAbortRef.current?.abort();
    };
  }, [visible, supportsBetaBranch, supportsBranchLookup, loadBranches]);

  // 目录能力晚到时补上默认视图；用户已改过目录时不再覆盖，避免吃掉草稿
  useEffect(() => {
    if (!visible || dirDirtyRef.current) {
      return;
    }
    const key = `${suggestion.directory}|${suggestion.view}|${suggestion.generation ?? ''}`;
    if (suggestionRef.current === key) {
      return;
    }
    suggestionRef.current = key;
    setDirectory(suggestion.directory);
    setDirectoryView(suggestion.view);
    setDirectoryGeneration(suggestion.generation ?? '');
  }, [visible, suggestion.directory, suggestion.view, suggestion.generation]);

  const defaultCommand = launchDefaultCommandOf(game);
  const hasDefaultCommand = defaultCommand !== '';
  const fallbackCommand = game.usesCommandLineFallback === true;
  const commandFallbackNotice = fallbackCommand && hasDefaultCommand;
  const commandState = launchCommandState(defaultCommand, startCommand);
  const commandIssue = validateLaunchCommand(startCommand, hasDefaultCommand);
  const branchIssue = supportsBetaBranch ? validateSteamBranch(branch) : undefined;
  const branchList =
    branchesResponse?.supported === true && branchesResponse.available === true
      ? (branchesResponse.branches ?? [])
      : [];
  const hasBranchSelect = supportsBranchLookup && branchList.length > 0;
  const branchOptions = branchList.map((item) => {
    const formatted = formatSteamBranchOption(item);
    return { value: formatted.value, label: formatted.label };
  });
  const branchFallbackText = supportsBetaBranch
    ? !supportsBranchLookup
      ? '当前节点暂不支持自动获取公开分支列表，可直接手动输入分支名称，或留空使用默认主线。'
      : steamBranchFallbackNotice(branchesResponse ?? undefined, branchesError)
    : undefined;
  // 节点有默认命令时留空合法，提交时省略字段；只有旧后端没有默认、仍要求手填时才用警告色
  const commandTone =
    commandIssue === undefined ? 'default' : startCommand.trim() === '' ? 'warning' : 'error';
  const commandBadge: { label: string; tone: 'grey' | 'blue' | 'amber' } =
    commandState === 'empty'
      ? hasDefaultCommand
        ? { label: '留空用默认', tone: 'grey' }
        : { label: '需手填', tone: 'amber' }
      : commandState === 'edited'
        ? { label: '已修改', tone: 'blue' }
        : fallbackCommand
          ? { label: '命令行回退', tone: 'amber' }
          : { label: '来自游戏预设', tone: 'grey' };

  const selectAccountMode = (mode: string) => {
    if (mode !== 'anonymous' && mode !== 'account') {
      return;
    }
    setLoginMode(mode);
    setError(null);
    if (mode === 'account') {
      setAccountId(activeAccount?.accountId ?? accountList[0]?.accountId ?? '');
    }
  };

  const resolvedHostHint =
    directoryView === 'file' && directoryRoot !== undefined && directory.trim() !== ''
      ? hostPathFromVirtual(directory, directoryRoot.hostRoot)
      : undefined;
  // Options 当前代次与草稿不一致时不提交旧代次；换根后须重新检测并重新选择。
  const generationStale = deploymentGenerationStale(directoryView, directoryGeneration, options);
  const hostPathMisplaced =
    directoryView === 'file' &&
    directoryRoot !== undefined &&
    looksLikeHostPath(directory, directoryRoot.hostRoot);

  const changeDirectoryView = (next: DirectoryViewMode) => {
    if (next === directoryView) {
      return;
    }
    dirDirtyRef.current = true;
    setDirSwitchNotice(null);
    setError(null);
    const switched = switchDirectoryView(
      { path: directory, view: directoryView, generation: directoryGeneration },
      next,
      options,
    );
    setDirectory(switched.path);
    setDirectoryView(switched.view);
    setDirectoryGeneration(switched.generation ?? '');
    const notice = directoryViewSwitchNotice(switched);
    if (notice !== undefined) {
      setDirSwitchNotice(notice);
    }
  };

  const submit = async () => {
    if (submitting) {
      return;
    }
    if (catalogStale) {
      setError(
        '部署清单已在打开弹窗后更新：本次没有提交。请关闭弹窗，从当前清单重新选择游戏与启动命令后再提交。',
      );
      return;
    }
    if (generationStale) {
      setError(
        '节点文件授权代次已变化，不能提交旧代次；请先回到「环境与目录」重新检测并重新选择目录，或改用宿主绝对路径。',
      );
      return;
    }
    if (targetBlockers.length > 0) {
      setError(targetBlockers.join(' '));
      return;
    }
    if (nodeMode.target.source !== undefined && nodeMode.target.nodeId !== node.id) {
      setError(
        '目标节点已变化：本弹窗保留原目标，请关闭后从当前目标重新打开部署弹窗。',
      );
      return;
    }
    const draft = {
      nodeId: node.id,
      runtime,
      game: runtimeGame,
      name,
      directory,
      directoryView,
      directoryGeneration,
      basePath: catalog.basePath,
      loginMode,
      accountId,
      startCommand,
      networkMode: dockerNetwork ? networkMode : undefined,
      branch: supportsBetaBranch ? branch : undefined,
      // 草稿依据的面板级清单摘要；旧后端不返回时不提交该字段
      catalogSha256: openCatalogShaRef.current,
      deploymentMode,
      preview: previewActive,
      nodeOs: (catalog.platform ?? '').trim() === '' ? node.os : catalog.platform,
      destination,
    };
    const invalid = validateDeploymentDraft(draft);
    if (invalid !== undefined) {
      setError(invalid);
      return;
    }
    const built = buildDeploymentInput({ ...draft, requestId: '' });
    if (built.payload === undefined) {
      setError(built.error ?? '部署参数不完整');
      return;
    }
    const fingerprint = deploymentFingerprint(built.payload);
    if (requestRef.current === null || requestRef.current.fingerprint !== fingerprint) {
      requestRef.current = { id: createRequestId(), fingerprint };
    }
    built.payload.requestId = requestRef.current.id;
    setSubmitting(true);
    setError(null);
    setUncertain(false);
    // 比较弹窗打开时依据的模式/目标上下文；打开后变化则不提交，避免用点击时的新上下文接受旧草稿
    const expected = openContextRef.current;
    if (expected === null) {
      setSubmitting(false);
      setError('弹窗没有记录打开时的模式/目标上下文；本次没有提交，请关闭后重新打开。');
      return;
    }
    const check = await nodeMode.verifyTargetContext(expected);
    if (!check.ok) {
      setSubmitting(false);
      setError(check.reason ?? '提交前核对节点模式失败，本次没有提交。');
      return;
    }
    try {
      const accepted = await gameDeploymentsApi.create(built.payload);
      if (!visibleRef.current) {
        return;
      }
      onSubmitted(accepted, { gameName: game.name, nodeName: node.name });
    } catch (submitError: unknown) {
      if (!visibleRef.current) {
        return;
      }
      const status = submitError instanceof ApiError ? submitError.status : null;
      if (status !== null && isCatalogMismatchStatus(status)) {
        // 仅 412 表示草稿依据的清单已过期：不换请求号、不改写草稿，交给用户重新选择。
        // 其他 409（重复请求、目录被占用、节点模式冲突）仍按后端原因原样提示。
        setCatalogStale(true);
        setError(null);
        onCatalogChanged?.();
      } else if (submitError instanceof ApiError && isUncertainSubmitStatus(submitError.status)) {
        setUncertain(true);
      } else {
        setError(`提交部署失败：${messageOf(submitError)}`);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const linux =
    (catalog.platform ?? '').trim().toLowerCase() === 'linux' ||
    /^linux/i.test((node.os ?? '').trim());
  const noAccounts = accountList.length === 0;

  return (
    <Modal
      visible={visible}
      zIndex={zIndex}
      title={destination === 'template' ? `部署为模板：${game.name}` : `部署 ${game.name}`}
      width={640}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      // 字段变多后内容可能超出视口：正文自己滚动，页脚按钮和关闭入口始终可见
      bodyStyle={{ maxHeight: 'calc(100vh - 260px)', overflowY: 'auto', overscrollBehavior: 'contain' }}
      maskClosable={false}
      closable={!submitting}
      closeOnEsc={!submitting}
      onCancel={() => {
        if (!submitting) {
          onClose();
        }
      }}
      footer={
        <div className={styles.dialogFooter}>
          <span className={pageStyles.fieldDesc}>受理只表示任务已开始；完成后实例保持停止。</span>
          <Button onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            type="primary"
            theme="solid"
            loading={submitting}
            disabled={
              submitting ||
              uncertain ||
              catalogStale ||
              networkIssue !== undefined ||
              branchIssue !== undefined ||
              generationStale ||
              targetBlockers.length > 0 ||
              (!linux && (catalog.basePath ?? '').trim() === '')
            }
            onClick={() => void submit()}
          >
            {uncertain ? '结果未确认' : destination === 'template' ? '开始部署并创建为模板' : '开始部署并创建实例'}
          </Button>
        </div>
      }
    >
      <dl className={styles.facts}>
        <div>
          <dt>节点</dt>
          <dd>
            {node.name}
            <span className={pageStyles.mono}> · {catalog.platform}/{catalog.architecture}</span>
          </dd>
        </div>
        <div>
          <dt>游戏</dt>
          <dd>
            {game.name} <span className={pageStyles.mono}>· AppID {game.appId}</span>
          </dd>
        </div>
        <div>
          <dt>运行方式</dt>
          <dd>
            {gameModeText(runtimeGame.mode)}
            <span className={styles.metaMuted}> · {gameLoginText(game)}</span>
          </dd>
        </div>
        <div>
          <dt>{networkMode === 'host' ? '端口（说明）' : '端口映射'}</dt>
          <dd>
            {gamePortsText(game.ports)}
            {networkMode === 'host' ? (
              <span className={styles.metaMuted}> · host 直连宿主，不生成端口映射</span>
            ) : null}
          </dd>
        </div>
        {dockerNetwork ? (
          <div>
            <dt>网络类型</dt>
            <dd>{networkModeLabel(networkMode)}</dd>
          </div>
        ) : null}
        {supportsBetaBranch ? (
          <div>
            <dt>Steam 分支</dt>
            <dd className={pageStyles.mono}>{steamBranchDisplayLabel(branch)}</dd>
          </div>
        ) : null}
      </dl>
      <div className={styles.field} style={{ marginTop: 12 }}>
        <DeploymentDestinationChoice value={destination} onChange={(next) => { setDestination(next); setError(null); }} disabled={submitting} />
      </div>

      {(game.hint ?? '').trim() === '' ? null : <p className={styles.dialogHint}>{game.hint}</p>}

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="steam-deploy-name">
          {destination === 'template' ? '模板名称' : '实例名称'}
        </label>
        <Input
          id="steam-deploy-name"
          value={name}
          disabled={submitting}
          autoComplete="off"
          spellCheck={false}
          maxLength={64}
          onChange={setName}
          aria-invalid={error !== null && name.trim() === ''}
        />
        <p className={pageStyles.fieldDesc}>只在你确认后才创建正式实例；名称不影响市场游戏标识。</p>
      </div>

      <div className={styles.field} hidden={destination === 'template'}>
        <label className={styles.fieldLabel} htmlFor="steam-deploy-directory">
          {directoryView === 'file'
            ? '游戏部署目录（授权根内路径）'
            : linux
              ? '游戏部署目录（节点宿主绝对路径）'
              : '游戏部署目录（Windows 宿主绝对路径）'}
        </label>
        {directoryRoot === undefined ? (
          directoryView === 'file' ? (
            <div>
              <Button
                size="small"
                disabled={submitting}
                onClick={() => changeDirectoryView('host')}
              >
                改用宿主绝对路径
              </Button>
            </div>
          ) : null
        ) : (
          <RadioGroup
            type="button"
            buttonSize="small"
            value={directoryView}
            aria-label="游戏部署目录路径类型"
            disabled={submitting}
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
            id="steam-deploy-directory"
            value={directory}
            disabled={submitting}
            autoComplete="off"
            spellCheck={false}
            className={pageStyles.mono}
            placeholder={
              directoryView === 'file'
                ? '/terraria'
                : linux
                  ? '/srv/gsm/terraria'
                  : 'D:\\GSM\\terraria'
            }
            onChange={(value: string) => {
              dirDirtyRef.current = true;
              setDirectory(value);
              // 后台 Options 刷新不静默改绑代次；切视图或重新选择目录才确认。
              setDirectoryGeneration(directoryView === 'file' ? directoryGeneration : '');
              setDirSwitchNotice(null);
              setError(null);
            }}
          />
          {!linux ||
          (options?.directoryPreview === true &&
            options?.directoryBinding === true &&
            (options?.fileRoot ?? '').trim() !== '') ? (
            <Button
              icon={<IconFolderOpen />}
              disabled={submitting}
              onClick={() => setPickerOpen(true)}
            >
              {directoryRoot === undefined ? '浏览节点已有目录' : '浏览授权根目录'}
            </Button>
          ) : null}
        </div>
        <p className={pageStyles.fieldDesc}>
          {directoryView === 'file' ? (
            <>
              以 / 为授权根起点；手填与目录选择都会提交
              <span className={pageStyles.mono}> directoryView=file </span>
              与授权代次。提交时由面板解析为真实宿主目录；路径不存在时，首次部署只核实已有父目录，
              并由原 Steam 持久任务创建单级目录，父目录不存在会失败。
            </>
          ) : (
            '直接使用节点宿主绝对路径，不经过文件授权；授权根外的合法目录仍可填写。'
          )}
          {linux
            ? runtime === 'native'
              ? ' 游戏文件直接写入该宿主目录，由节点原生进程运行，不使用 Docker。'
              : ' 目录会挂载到 helper 容器的 /data，游戏写入 /data/server。'
            : ' SteamCMD 使用该节点 steam.deployment 插件配置的安装目录，游戏写入这里。'}
        </p>
        {resolvedHostHint === undefined ? null : (
          <p className={pageStyles.fieldDesc}>
            预计解析为宿主目录：
            <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>{resolvedHostHint}</span>
            （提交时再次核实；失败会保留操作编号供核对）
          </p>
        )}
        {directoryRoot !== undefined && directoryView === 'file' && directory === '' ? (
          <p className={pageStyles.fieldDesc}>
            节点没有返回 / 建议路径；请浏览授权根或手填 / 路径，或改用宿主绝对路径。旧字段的宿主建议不会当作 / 路径。
          </p>
        ) : null}
        {directoryRoot === undefined && linux ? (
          <InlineNotice
            type="info"
            description={
              options === undefined
                ? '正在读取节点目录能力；授权根内路径暂不可用，仍可先填写宿主绝对路径。'
                : '该节点当前未核实授权根文件视图或代次，不能提交 / 路径；请使用宿主绝对路径（高级），或回到环境检测重新读取节点能力。'
            }
          />
        ) : null}
        {generationStale ? (
          <InlineNotice
            type="warning"
            title="文件授权代次已变化"
            description="当前 / 路径或目录预览来自旧代次，不能继续提交。请重新检测节点并重新选择目录，或改用宿主绝对路径（高级）。"
          />
        ) : null}
        {hostPathMisplaced ? (
          <InlineNotice
            type="warning"
            title="路径类型可能不匹配"
            description="当前输入以宿主授权根开头，但路径类型是授权根内（/）。若这是宿主路径，请切换为宿主绝对路径（高级）；否则它会按 / 视图解析。"
          />
        ) : null}
        {dirSwitchNotice === null ? null : (
          <InlineNotice
            type="info"
            description={dirSwitchNotice}
            onClose={() => setDirSwitchNotice(null)}
          />
        )}
        {directoryView === 'file' ? (
          <p className={pageStyles.fieldDesc}>
            已选择授权根内路径（授权代次{' '}
            <span className={pageStyles.mono}>{directoryGeneration || '未返回'}</span>）；
            提交后由面板解析，失败会保留操作编号供核对。
          </p>
        ) : null}
      </div>

      {dockerNetwork ? (
        <div className={styles.field}>
          <span className={styles.fieldLabel}>Docker 网络类型</span>
          <RadioGroup
            type="button"
            value={networkMode === '' ? undefined : networkMode}
            aria-label="选择 Docker 网络类型"
            disabled={submitting}
            onChange={(event) => {
              const value = String(event.target.value);
              if (value === 'bridge' || value === 'host') {
                setNetworkMode(value);
                setError(null);
              }
            }}
          >
            {networkDecision.options.includes('bridge') ? (
              <Radio value="bridge">桥接（bridge）</Radio>
            ) : null}
            {networkDecision.options.includes('host') ? (
              <Radio value="host">主机（host）</Radio>
            ) : null}
          </RadioGroup>

          {networkDecision.legacyBridgeOnly ? (
            <InlineNotice type="info" description={LEGACY_BRIDGE_NOTICE} />
          ) : null}

          {networkDecision.requiresExplicitChoice && !networkDecision.legacyBridgeOnly ? (
            <InlineNotice type="warning" description={NO_BRIDGE_NOTICE} />
          ) : null}

          {networkMode === 'host' ? (
            <p className={pageStyles.fieldDesc}>{HOST_NETWORK_NOTICE}</p>
          ) : networkMode === 'bridge' ? (
            <p className={pageStyles.fieldDesc}>{BRIDGE_NETWORK_NOTICE}</p>
          ) : null}

          {networkIssue === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {networkIssue}
            </p>
          )}

          <p className={pageStyles.fieldDesc}>
            只对本次 Docker 首次部署生效；Windows 原生运行不显示也不提交该字段。网络类型参与请求指纹，
            同一请求号重试时保持原配置。
          </p>
        </div>
      ) : null}

      {supportsBetaBranch ? (
        <div className={styles.field}>
          <div className={styles.branchHead}>
            <div className={styles.branchHeadMeta}>
              <label className={styles.fieldLabel} htmlFor="steam-deploy-branch">
                Steam 分支
              </label>
              {branchesLoading ? (
                <Tag size="small" type="light" color="blue">
                  正在获取公开分支
                </Tag>
              ) : hasBranchSelect ? (
                <Tag size="small" type="light" color={branchesResponse?.cached ? 'grey' : 'green'}>
                  {branchesResponse?.cached
                    ? `已加载 ${branchList.length} 个分支（缓存）`
                    : `已加载 ${branchList.length} 个分支`}
                </Tag>
              ) : null}
            </div>
            {supportsBranchLookup ? (
              <Button
                size="small"
                icon={<IconRefresh />}
                loading={branchesLoading}
                disabled={submitting || branchesLoading}
                onClick={() => loadBranches(true)}
              >
                刷新分支
              </Button>
            ) : null}
          </div>

          {hasBranchSelect ? (
            <RadioGroup
              type="button"
              buttonSize="small"
              value={branchMode}
              aria-label="选择 Steam 分支输入方式"
              disabled={submitting}
              onChange={(event) => {
                const next = String(event.target.value) === 'manual' ? 'manual' : 'select';
                branchDirtyRef.current = true;
                setBranchMode(next);
                if (next === 'select') {
                  setBranch(resolveDeploySteamBranchForSelect(branchList, branch));
                }
                setError(null);
              }}
            >
              <Radio value="select">公开分支列表</Radio>
              <Radio value="manual">手动输入其他分支</Radio>
            </RadioGroup>
          ) : null}

          {hasBranchSelect && branchMode === 'select' ? (
            <Select
              id="steam-deploy-branch"
              value={branch === '' ? undefined : branch}
              disabled={submitting}
              filter
              showClear
              placeholder="选择 Steam 公开分支（默认 public）"
              style={{ width: '100%' }}
              optionList={branchOptions}
              onChange={(value) => {
                branchDirtyRef.current = true;
                setBranch(value === undefined ? '' : String(value));
                setError(null);
              }}
            />
          ) : (
            <Input
              id="steam-deploy-branch"
              value={branch}
              disabled={submitting}
              autoComplete="off"
              spellCheck={false}
              maxLength={64}
              className={pageStyles.mono}
              placeholder="留空使用默认主线（public），例如 staging"
              validateStatus={branchIssue === undefined ? 'default' : 'error'}
              aria-invalid={branchIssue !== undefined}
              onChange={(value: string) => {
                branchDirtyRef.current = true;
                setBranchMode('manual');
                setBranch(value);
                setError(null);
              }}
            />
          )}

          {branchIssue === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {branchIssue}
            </p>
          )}

          {branchesLoading && !hasBranchSelect ? (
            <p className={pageStyles.fieldDesc}>
              正在向目标节点查询该游戏的公开分支列表；等待期间仍可直接留空按默认主线部署，或先手动输入分支名。
            </p>
          ) : null}

          {branchFallbackText === undefined || branchesLoading ? null : (
            <InlineNotice type="info" description={branchFallbackText} />
          )}

          <p className={pageStyles.fieldDesc}>
            默认使用 <span className={pageStyles.mono}>public</span> 主线；仅支持 1–64 字节 ASCII 字母、数字、点、下划线或连字符（不以 - 开头）。修改分支会刷新本次请求号。
          </p>
        </div>
      ) : (catalog.branchUnavailableReason ?? '').trim() !== '' ? (
        <InlineNotice type="info" title="Steam 分支暂不可用" description={catalog.branchUnavailableReason} />
      ) : null}

      <div className={styles.field}>
        <span className={styles.fieldLabel}>Steam 登录方式</span>
        <RadioGroup
          type="button"
          value={loginMode}
          aria-label="选择 Steam 登录方式"
          disabled={submitting}
          onChange={(event) => selectAccountMode(String(event.target.value ?? ''))}
        >
          <Radio value="anonymous">匿名（默认）</Radio>
          <Radio value="account">使用节点 Steam 账号</Radio>
        </RadioGroup>

        {loginMode === 'account' ? (
          noAccounts ? (
            <InlineNotice
              type="warning"
              description="该节点还没有认证账号。请先在账号区添加并完成认证，或改回匿名登录；账号的购买/订阅权限仍由 SteamCMD 核实。"
            />
          ) : (
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="steam-deploy-account">
                选择账号
              </label>
              <Select
                id="steam-deploy-account"
                value={accountId}
                disabled={submitting}
                placeholder="选择该节点已认证的账号"
                style={{ width: '100%' }}
                optionList={accountList.map((account) => ({
                  value: account.accountId,
                  label: `${account.loginName} · ${account.accountId}`,
                }))}
                onChange={(value) => setAccountId(value === undefined ? '' : String(value))}
              />
              <p className={pageStyles.fieldDesc}>
                只影响这次部署；实例会保存本次使用的账号，之后切换节点当前账号不会改写它。
              </p>
            </div>
          )
        ) : (
          <p className={pageStyles.fieldDesc}>
            匿名登录不需要节点账号；如果该游戏要求订阅或账号，SteamCMD 会返回认证错误，到时再改用账号重试。
          </p>
        )}
      </div>

      <div className={styles.field}>
        <div className={styles.commandHead}>
          <label className={styles.fieldLabel} htmlFor="steam-deploy-command">
            启动命令
          </label>
          <Tag size="small" type="light" color={commandBadge.tone}>
            {commandBadge.label}
          </Tag>
        </div>

        {(game.launchWarning ?? '').trim() === '' ? null : (
          <InlineNotice
            type="warning"
            title={commandFallbackNotice ? '启动命令提示' : '启动预设提示'}
            description={game.launchWarning}
          />
        )}

        <TextArea
          id="steam-deploy-command"
          value={startCommand}
          disabled={submitting}
          rows={2}
          autosize={{ minRows: 2, maxRows: 6 }}
          spellCheck={false}
          autoComplete="off"
          className={styles.commandInput}
          placeholder={
            hasDefaultCommand
              ? '留空使用节点默认启动命令'
              : linux
                ? './start-server.sh'
                : 'cmd.exe /c start-server.bat'
          }
          validateStatus={commandTone}
          aria-invalid={commandIssue !== undefined}
          aria-describedby={
            commandIssue === undefined
              ? 'steam-deploy-command-help'
              : 'steam-deploy-command-issue steam-deploy-command-help'
          }
          onChange={(value: string) => {
            setStartCommand(value);
            setError(null);
          }}
        />

        {commandIssue === undefined ? null : (
          <p
            id="steam-deploy-command-issue"
            className={commandTone === 'error' ? styles.fieldError : styles.fieldWarning}
            role={commandTone === 'error' ? 'alert' : undefined}
            aria-live="polite"
          >
            {commandIssue}
          </p>
        )}

        <p className={pageStyles.fieldDesc} id="steam-deploy-command-help">
          可直接改写；留空提交时由后端使用当前节点的默认命令，旧后端没有默认命令时仍需填写。
          启动时按空白与单双引号拆分程序和参数，不隐式经过 Shell；需要管道或{' '}
          <span className={pageStyles.mono}>&&</span> 时显式写{' '}
          <span className={pageStyles.mono}>{linux ? 'bash -lc' : 'cmd.exe /c'}</span>。
          命令只用于部署完成后实例的启动，SteamCMD 的下载参数不受影响。
        </p>
        <p className={pageStyles.fieldDesc}>
          需要整体更新清单时在面板手动执行「更新部署清单」，只影响之后新建的实例。
          已创建实例请在实例详情的「编辑实例」中修改启动命令。
        </p>
      </div>

      {targetBlockers.length > 0 ? (
        <InlineNotice
          type="warning"
          title="目标节点暂不可提交"
          description={targetBlockers.join(' ')}
        />
      ) : null}

      {uncertain ? (
        <InlineNotice
          type="danger"
          title="部署受理回执未确认"
          description={
            <span>
              任务可能已经开始。面板重发需手动操作；请求号{' '}
              <span className={pageStyles.mono}>{requestRef.current?.id ?? '未生成'}</span>{' '}
              在输入不变时沿用。请先在「异步任务」和实例列表核对，再决定是否用同一请求号重试。
            </span>
          }
        />
      ) : null}

      {catalogStale ? (
        <InlineNotice
          type="warning"
          title="部署清单已更新，请重新选择"
          description={
            <div>
              <p style={{ margin: 0 }}>
                当前草稿按打开弹窗时的清单生成，本次没有提交，也没有被改写。请重新读取清单后关闭本弹窗，
                从新的游戏清单重新确认启动命令再提交；已创建的实例与进行中的任务不受影响。
              </p>
              <div className={pageStyles.actions} style={{ marginTop: 8 }}>
                <Button size="small" onClick={() => onCatalogChanged?.()}>
                  重新读取清单
                </Button>
              </div>
            </div>
          }
        />
      ) : null}

      {error === null ? null : <InlineNotice type="danger" description={error} />}

      {!linux && (catalog.basePath ?? '').trim() === '' ? (
        <InlineNotice
          type="warning"
          title="缺少节点实例目录起点"
          description="首次部署前必须先在「环境与目录」保存该节点的共用目录起点；未配置起点时不能提交部署。保存后本弹窗会按新的建议目录预填。"
        />
      ) : null}

      <DirectoryPicker
        visible={pickerOpen}
        nodeId={node.id}
        nodeName={node.name}
        os={node.os}
        virtual={directoryRoot !== undefined}
        initialPath={
          directoryView === 'file' && directory.trim() !== ''
            ? directory
            : pickerStart.trim() === ''
              ? directory
              : pickerStart
        }
        onCancel={() => setPickerOpen(false)}
        onSelect={(path, generation) => {
          // 授权根内选择与授权代次成对提交，由后端解析为真实宿主目录
          dirDirtyRef.current = true;
          setDirectory(path);
          setDirectoryView('file');
          setDirectoryGeneration(generation);
          setDirSwitchNotice(null);
          setPickerOpen(false);
          setError(null);
        }}
      />
    </Modal>
  );
}
