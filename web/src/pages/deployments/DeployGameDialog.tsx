import { useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Radio, RadioGroup, Select, Tag, TextArea } from '@douyinfe/semi-ui';
import { IconFolderOpen } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { ApiError } from '../../api/http';
import type { NodeRecord } from '../../api/nodes';
import {
  gameDeploymentsApi,
  type SteamDeploymentCatalog,
  type SteamMarketGame,
  type SteamOperation,
} from '../../api/gameDeployments';
import type { SteamAccounts } from '../../api/steamAuth';
import { messageOf } from '../../lib/format';
import {
  activeAccountOf,
  buildDeploymentInput,
  createRequestId,
  deploymentFingerprint,
  gameLoginText,
  gameModeText,
  gamePortsText,
  isUncertainSubmitStatus,
  launchCommandState,
  launchPresetOf,
  validateDeploymentDraft,
  validateLaunchCommand,
} from './model';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';
import { DirectoryPicker } from '../instances/DirectoryPicker';

interface DeployGameDialogProps {
  visible: boolean;
  node: NodeRecord;
  catalog: SteamDeploymentCatalog;
  game: SteamMarketGame;
  accounts: SteamAccounts | undefined;
  /** 目录建议：优先节点给出的建议目录，其次 catalog.basePath + 稳定市场键 */
  suggestedDirectory: string;
  /** 目录浏览起点：节点文件视图根；为空时用建议目录 */
  pickerStart: string;
  /** 向导第三步选择的默认登录方式；默认匿名 */
  initialLoginMode?: 'anonymous' | 'account';
  /** 向导第三步选择的绑定账号 ID；仅 initialLoginMode='account' 时生效 */
  initialAccountId?: string;
  onClose: () => void;
  onSubmitted: (operation: SteamOperation, context: { gameName: string; nodeName: string }) => void;
}

/**
 * 首次部署：名称、绝对目录、登录方式与启动命令。匿名是默认，账号只能显式选择。
 * 启动命令默认取该游戏的内置预设，可在提交前改写；空预设必须由用户填写。
 * 同一 requestId 只对应同一输入；受理回执未确认时保留请求号并停止重复提交，
 * 202 只表示受理，完成结果由页面按原操作编号查询。
 */
export function DeployGameDialog({
  visible,
  node,
  catalog,
  game,
  accounts,
  suggestedDirectory,
  pickerStart,
  initialLoginMode = 'anonymous',
  initialAccountId = '',
  onClose,
  onSubmitted,
}: DeployGameDialogProps) {
  const [name, setName] = useState('');
  const [directory, setDirectory] = useState('');
  const [directoryView, setDirectoryView] = useState<'file' | undefined>(undefined);
  const [directoryGeneration, setDirectoryGeneration] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [loginMode, setLoginMode] = useState<'anonymous' | 'account'>('anonymous');
  const [accountId, setAccountId] = useState('');
  const [startCommand, setStartCommand] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const requestRef = useRef<{ id: string; fingerprint: string } | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const initialLoginRef = useRef({ mode: initialLoginMode, accountId: initialAccountId });
  initialLoginRef.current = { mode: initialLoginMode, accountId: initialAccountId };

  const activeAccount = activeAccountOf(accounts);
  const accountList = accounts?.accounts ?? [];

  useEffect(() => {
    if (!visible) {
      return;
    }
    // 打开、换游戏、换节点或平台时重置草稿；后台刷新清单不会改动依赖里的值，
    // 因此不会覆盖已编辑的名称、目录、登录方式和命令
    const preferred = initialLoginRef.current;
    setName(game.name);
    setDirectory(suggestedDirectory);
    setDirectoryView(undefined);
    setDirectoryGeneration('');
    setPickerOpen(false);
    setLoginMode(preferred.mode);
    setAccountId(preferred.mode === 'account' ? preferred.accountId : '');
    setStartCommand(game.startCommand ?? '');
    setError(null);
    setUncertain(false);
    setSubmitting(false);
    requestRef.current = null;
  }, [visible, game.marketGameId, game.name, node.id, catalog.platform]);

  const launchPreset = launchPresetOf(game);
  const commandState = launchCommandState(launchPreset, startCommand);
  const commandIssue = validateLaunchCommand(startCommand);
  // 空命令是必填未填，用警告色说明；含空字符等无法提交的内容才按错误处理
  const commandTone =
    commandIssue === undefined ? 'default' : startCommand.trim() === '' ? 'warning' : 'error';
  const commandBadge: { label: string; tone: 'grey' | 'blue' | 'amber' } =
    commandState === 'empty'
      ? { label: '需手填', tone: 'amber' }
      : commandState === 'edited'
        ? { label: '已修改', tone: 'blue' }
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

  const submit = async () => {
    if (submitting) {
      return;
    }
    const draft = {
      nodeId: node.id,
      game,
      name,
      directory,
      directoryView,
      directoryGeneration,
      basePath: catalog.basePath,
      loginMode,
      accountId,
      startCommand,
      nodeOs: (catalog.platform ?? '').trim() === '' ? node.os : catalog.platform,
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
      if (submitError instanceof ApiError && isUncertainSubmitStatus(submitError.status)) {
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
      title={`部署 ${game.name}`}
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
            disabled={submitting || uncertain || (!linux && (catalog.basePath ?? '').trim() === '')}
            onClick={() => void submit()}
          >
            {uncertain ? '结果未确认' : '开始部署'}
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
            {gameModeText(game.mode)}
            <span className={styles.metaMuted}> · {gameLoginText(game)}</span>
          </dd>
        </div>
        <div>
          <dt>端口</dt>
          <dd>{gamePortsText(game.ports)}</dd>
        </div>
      </dl>

      {(game.hint ?? '').trim() === '' ? null : <p className={styles.dialogHint}>{game.hint}</p>}

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="steam-deploy-name">
          实例名称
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

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="steam-deploy-directory">
          游戏部署目录（{linux ? '节点宿主绝对路径' : 'Windows 宿主绝对路径'}）
        </label>
        <div className={styles.directoryRow}>
          <Input
            id="steam-deploy-directory"
            value={directory}
            disabled={submitting}
            autoComplete="off"
            spellCheck={false}
            className={pageStyles.mono}
            placeholder={linux ? '/srv/gsm/terraria' : 'D:\\GSM\\terraria'}
            onChange={(value: string) => {
              // 手填路径即宿主路径：清掉文件视图选择与授权代次，避免后端按旧代次解析
              setDirectory(value);
              setDirectoryView(undefined);
              setDirectoryGeneration('');
              setError(null);
            }}
          />
          <Button
            icon={<IconFolderOpen />}
            disabled={submitting}
            onClick={() => setPickerOpen(true)}
          >
            浏览节点已有目录
          </Button>
        </div>
        <p className={pageStyles.fieldDesc}>
          手填时必须是节点宿主绝对路径。通过「浏览节点已有目录」选择文件视图目录时，会随请求提交
          <span className={pageStyles.mono}> directoryView=file </span>
          与授权代次，由后端解析为真实宿主目录；手填后这两项会自动清除。
          {linux ? '默认目录跟随节点脚本授权根；手填其他合法绝对路径不受限制。' : ''}
          {linux
            ? '目录会挂载到 helper 容器的 /data，游戏写入 /data/server。'
            : 'SteamCMD 使用节点配置的安装目录，游戏写入这里。'}
        </p>
        {directoryView === 'file' ? (
          <p className={pageStyles.fieldDesc}>
            已选择文件视图目录（授权代次 <span className={pageStyles.mono}>{directoryGeneration || '未返回'}</span>）；
            提交后由面板解析，失败会保留操作编号供核对。
          </p>
        ) : null}
      </div>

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
          <InlineNotice type="warning" title="启动预设提示" description={game.launchWarning} />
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
          placeholder={linux ? './start-server.sh' : 'cmd.exe /c start-server.bat'}
          validateStatus={commandTone}
          aria-invalid={commandTone === 'error'}
          aria-describedby="steam-deploy-command-help"
          onChange={(value: string) => {
            setStartCommand(value);
            setError(null);
          }}
        />

        {commandIssue === undefined ? null : (
          <p
            className={commandTone === 'error' ? styles.fieldError : styles.fieldWarning}
            role={commandTone === 'error' ? 'alert' : undefined}
            aria-live="polite"
          >
            {commandIssue}
          </p>
        )}

        <p className={pageStyles.fieldDesc} id="steam-deploy-command-help">
          按空白与单双引号拆分程序和参数，不隐式经过 Shell；需要管道或{' '}
          <span className={pageStyles.mono}>&&</span> 时显式写{' '}
          <span className={pageStyles.mono}>{linux ? 'bash -lc' : 'cmd.exe /c'}</span>。
          命令只用于部署完成后实例的启动，SteamCMD 的下载参数不受影响。
        </p>
        <p className={pageStyles.fieldDesc}>
          预设来自 Panel 数据目录下的{' '}
          <span className={pageStyles.mono}>steam-launch-presets.json</span>
          ，只影响之后新建的实例；已创建实例请在实例详情中修改。
        </p>
      </div>

      {uncertain ? (
        <InlineNotice
          type="danger"
          title="部署受理回执未确认"
          description={
            <span>
              任务可能已经开始。面板不会自动重发；请求号{' '}
              <span className={pageStyles.mono}>{requestRef.current?.id ?? '未生成'}</span>{' '}
              在输入不变时沿用。请先在「异步任务」和实例列表核对，再决定是否用同一请求号重试。
            </span>
          }
        />
      ) : null}

      {error === null ? null : <InlineNotice type="danger" description={error} />}

      {(catalog.basePath ?? '').trim() === '' ? (
        <InlineNotice
          type={linux ? 'info' : 'warning'}
          title={linux ? '尚未核实节点脚本授权根' : '缺少节点实例目录起点'}
          description={
            linux
              ? 'Linux 默认目录跟随节点脚本授权根；当前未核实到授权根，可手填节点宿主绝对路径后继续部署。'
              : '首次部署前必须先在「环境与目录」保存该节点的共用目录起点；未配置起点时不能提交部署。保存后本弹窗会按新的建议目录预填。'
          }
        />
      ) : null}

      <DirectoryPicker
        visible={pickerOpen}
        nodeId={node.id}
        nodeName={node.name}
        os={node.os}
        initialPath={pickerStart.trim() === '' ? directory : pickerStart}
        onCancel={() => setPickerOpen(false)}
        onSelect={(path, generation) => {
          // 文件视图选择与授权代次成对提交，由后端解析为真实宿主目录
          setDirectory(path);
          setDirectoryView('file');
          setDirectoryGeneration(generation);
          setPickerOpen(false);
          setError(null);
        }}
      />
    </Modal>
  );
}
