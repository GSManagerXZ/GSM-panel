import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Modal, Radio, RadioGroup } from '@douyinfe/semi-ui';
import { IconSync } from '@douyinfe/semi-icons';
import type { InstanceOperationView } from '../../api/instances';
import {
  instanceTemplatesApi,
  type TemplateSteamTarget,
  type TemplateView,
} from '../../api/instanceTemplates';
import { steamAuthApi, type SteamAccounts } from '../../api/steamAuth';
import { InlineNotice } from '../../components/InlineNotice';
import { messageOf } from '../../lib/format';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { useAsyncTasks } from '../../tasks/AsyncTasksProvider';
import { createRequestId } from '../instances/model';
import { steamBranchDisplayLabel } from '../deployments/model';
import { SteamAccountsPanel } from '../deployments/SteamAccountsPanel';
import { isDefiniteRejected, waitTemplateOperationView } from './operation';
import {
  buildSteamTemplateUpdatePayload,
  steamTemplateUpdateOutcome,
  steamUpdateFingerprint,
  steamUpdateReceiptTrustError,
  type SteamTemplateLoginMode,
  type SteamTemplateUpdateOutcome,
} from './steamUpdateModel';
import instanceStyles from '../instances/instances.module.css';
import styles from './templates.module.css';

type TerminalOutcome = Exclude<SteamTemplateUpdateOutcome, { kind: 'running' }>;

type UpdateReceipt =
  | { phase: 'idle' }
  | { phase: 'submitting'; requestId: string }
  | { phase: 'waiting'; requestId: string }
  | { phase: 'unresolved'; requestId: string; message: string; canRecheck: boolean }
  | { phase: 'terminal'; requestId: string; outcome: TerminalOutcome };

/**
 * 更新模板自身目录里的 Steam 游戏文件，与已创建实例无关：
 * - 原部署使用账号时（requiresAccount）必须显式选择同节点已认证账号；匿名更新不携带账号；
 * - 202 只代表受理，按原请求编号只读等待终态；结果不明时只核对原编号，不换账号、不换号重发；
 * - 提交后表单冻结，成功/失败终态关闭后重新打开才是新的填写；未决回执在关闭后继续保留。
 */
export function SteamTemplateUpdateDialog({
  visible,
  template,
  steam,
  nodeName,
  onClose,
  onChanged,
}: {
  visible: boolean;
  template: TemplateView;
  steam: TemplateSteamTarget;
  nodeName: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const nodeMode = useNodeMode();
  const { refresh: refreshTasks, openDrawer } = useAsyncTasks();
  const [receipt, setReceipt] = useState<UpdateReceipt>({ phase: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [loginMode, setLoginMode] = useState<SteamTemplateLoginMode>(steam.requiresAccount ? 'account' : 'anonymous');
  const [accountId, setAccountId] = useState('');
  const [accounts, setAccounts] = useState<SteamAccounts | undefined>(undefined);
  const [accountsPhase, setAccountsPhase] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [accountsError, setAccountsError] = useState<string | undefined>(undefined);
  const [accountNotice, setAccountNotice] = useState<{ tone: 'success' | 'warning' | 'danger'; text: string } | null>(null);

  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const waitSeqRef = useRef(0);
  const accountsSeqRef = useRef(0);
  const accountsRequestedRef = useRef(false);
  const requestRef = useRef<{ fingerprint: string; id: string } | null>(null);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      waitSeqRef.current += 1;
      accountsSeqRef.current += 1;
      // StrictMode 会先卸载再重挂同一实例：允许重挂后的首次打开重新读取账号列表。
      accountsRequestedRef.current = false;
    };
  }, []);

  const loadAccounts = useCallback(() => {
    const seq = ++accountsSeqRef.current;
    setAccountsPhase('loading');
    setAccountsError(undefined);
    steamAuthApi
      .list(template.nodeId)
      .then((data) => {
        if (!mountedRef.current || accountsSeqRef.current !== seq) return;
        setAccounts(data);
        setAccountsPhase('ready');
      })
      .catch((cause: unknown) => {
        if (!mountedRef.current || accountsSeqRef.current !== seq) return;
        setAccountsPhase('error');
        setAccountsError(messageOf(cause));
      });
  }, [template.nodeId]);

  const effectiveMode: SteamTemplateLoginMode = steam.requiresAccount ? 'account' : loginMode;
  const branchLabel = steamBranchDisplayLabel(steam.branch);

  // 需要账号或用户切到账号方式时才读取该节点账号列表；不随匿名更新访问账号接口。
  useEffect(() => {
    if (!visible || effectiveMode !== 'account' || accountsRequestedRef.current) return;
    accountsRequestedRef.current = true;
    loadAccounts();
  }, [visible, effectiveMode, loadAccounts]);

  // 账号被删除或重新认证后列表会刷新；已不在列表里的选中项不能继续提交。
  useEffect(() => {
    if (accountId === '' || accounts === undefined) return;
    if (!(accounts.accounts ?? []).some((item) => item.accountId === accountId)) {
      setAccountId('');
    }
  }, [accounts, accountId]);

  const formDisabled = receipt.phase !== 'idle';
  const waiting = receipt.phase === 'submitting' || receipt.phase === 'waiting';
  const terminalOutcome = receipt.phase === 'terminal' ? receipt.outcome : undefined;
  const canRecheck =
    (receipt.phase === 'unresolved' && receipt.canRecheck) || terminalOutcome?.kind === 'needsReview';

  const blockedReason =
    template.status !== 'ready'
      ? '模板当前不可更新，请等待办理中的任务结束后再试。'
      : !Number.isSafeInteger(template.version) || template.version < 1
        ? '模板详情没有可核实的当前版本，请刷新后再试。'
        : undefined;
  const accountMissing = effectiveMode === 'account' && accountId.trim() === '';
  // 需要账号时只信任本次已成功读取的同节点账号列表；读取中或失败都不能拿旧选择提交。
  const accountsNotReady = effectiveMode === 'account' && accountsPhase !== 'ready';
  const canSubmit = blockedReason === undefined && !accountMissing && !accountsNotReady && !formDisabled;
  const selectedAccount = (accounts?.accounts ?? []).find((item) => item.accountId === accountId);

  const applyView = (requestId: string, view: InstanceOperationView): void => {
    const trustError = steamUpdateReceiptTrustError(view, requestId, template.id);
    if (trustError !== undefined) {
      setReceipt({ phase: 'unresolved', requestId, canRecheck: false, message: trustError });
      return;
    }
    const outcome = steamTemplateUpdateOutcome(view, branchLabel);
    if (outcome.kind === 'running') {
      setReceipt({ phase: 'unresolved', requestId, canRecheck: true, message: outcome.message });
      return;
    }
    setReceipt({ phase: 'terminal', requestId, outcome });
    if (outcome.kind === 'success') {
      onChangedRef.current();
      void refreshTasks();
    } else if (outcome.kind === 'needsReview') {
      void refreshTasks();
    }
  };

  /** 只按原请求编号只读等待终态；不跟随回执里的其它编号，也不发送任何新的写请求。 */
  const track = async (requestId: string, initialView?: InstanceOperationView): Promise<void> => {
    const seq = ++waitSeqRef.current;
    const current = (): boolean => mountedRef.current && waitSeqRef.current === seq;
    if (initialView === undefined) {
      setReceipt({ phase: 'waiting', requestId });
    }
    const waited = await waitTemplateOperationView(requestId, () => !current(), initialView);
    if (!current()) return;
    if (waited.kind === 'view') {
      applyView(requestId, waited.view);
      return;
    }
    setReceipt({
      phase: 'unresolved',
      requestId,
      canRecheck: waited.kind === 'pending',
      message: waited.message,
    });
  };

  const submit = async (): Promise<void> => {
    if (submittingRef.current || receipt.phase !== 'idle') return;
    if (blockedReason !== undefined) {
      setError(blockedReason);
      return;
    }
    const draft = {
      nodeId: template.nodeId,
      templateId: template.id,
      version: template.version,
      requiresAccount: steam.requiresAccount,
      loginMode: effectiveMode,
      accountId,
    };
    const fingerprint = steamUpdateFingerprint(draft);
    if (requestRef.current === null || requestRef.current.fingerprint !== fingerprint) {
      requestRef.current = { fingerprint, id: createRequestId() };
    }
    const requestId = requestRef.current.id;
    const payload = buildSteamTemplateUpdatePayload(draft, requestId);
    if (payload === null) {
      setError(
        accountMissing
          ? '请选择该节点已认证的 Steam 账号后再提交；本次没有提交更新。'
          : '当前更新参数不完整，请刷新模板详情后再试；本次没有提交更新。',
      );
      return;
    }
    submittingRef.current = true;
    setError(null);
    setReceipt({ phase: 'submitting', requestId });
    try {
      let verified: { ok: boolean; reason?: string };
      try {
        verified = await nodeMode.verifyTargetContext(nodeMode.contextSignature());
      } catch (cause: unknown) {
        verified = { ok: false, reason: `提交前核对正式节点模式失败：${messageOf(cause)}` };
      }
      if (!mountedRef.current) return;
      if (!verified.ok) {
        requestRef.current = null;
        setReceipt({ phase: 'idle' });
        setError(`${verified.reason ?? '正式节点模式已变化'}；本次没有提交更新。`);
        return;
      }
      let accepted: InstanceOperationView;
      try {
        accepted = await instanceTemplatesApi.steamUpdate(template.nodeId, template.id, payload);
      } catch (cause: unknown) {
        if (!mountedRef.current) return;
        void refreshTasks();
        if (isDefiniteRejected(cause)) {
          requestRef.current = null;
          setReceipt({ phase: 'idle' });
          setError(
            `更新请求未被受理：${messageOf(cause)}（原请求编号 ${requestId} 仅作诊断）；本次没有提交更新，修正后可重新提交。`,
          );
          // 版本冲突或模板已变化时，重新读取详情拿到最新版本，避免拿旧版本反复被拒。
          onChangedRef.current();
          return;
        }
        setReceipt({
          phase: 'unresolved',
          requestId,
          canRecheck: true,
          message: `提交结果未确认：${messageOf(cause)}。节点可能已经开始更新模板；原操作编号 ${requestId} 已保留，请按原编号核对或到任务中心查看。核对前不换账号、不重复提交，也不会自动重发。`,
        });
        return;
      }
      if (!mountedRef.current) return;
      void refreshTasks();
      setReceipt({ phase: 'waiting', requestId });
      const status = (accepted.status ?? '').trim().toLowerCase();
      if ((accepted.id ?? '').trim() !== requestId || (status !== 'pending' && status !== 'running')) {
        applyView(requestId, accepted);
        return;
      }
      await track(requestId, accepted);
    } finally {
      submittingRef.current = false;
    }
  };

  /** 未决或待核查时只读核对原编号，绝不重新 POST。 */
  const recheck = async (): Promise<void> => {
    if (!canRecheck || receipt.phase === 'idle') return;
    if (waiting) return;
    await track(receipt.requestId);
  };

  const resetAfterFailure = (): void => {
    requestRef.current = null;
    setError(null);
    setReceipt({ phase: 'idle' });
  };

  const close = (): void => {
    if (receipt.phase === 'submitting') return;
    setError(null);
    // 已确认的成功/失败终态关闭后回到可填写状态；未决、待核查与仍在等待的回执保留，重开不会变成一次新提交。
    if (terminalOutcome?.kind === 'success' || terminalOutcome?.kind === 'failed') {
      requestRef.current = null;
      setReceipt({ phase: 'idle' });
    }
    onClose();
  };

  return (
    <Modal
      visible={visible}
      title={`更新模板游戏：${template.name}`}
      width={640}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: 'calc(100vh - 260px)', overflowY: 'auto', overscrollBehavior: 'contain' }}
      maskClosable={false}
      closable={receipt.phase !== 'submitting'}
      closeOnEsc={receipt.phase !== 'submitting'}
      onCancel={close}
      footer={
        <div className={styles.dialogFooter}>
          <span className={styles.dialogNote}>更新由节点异步执行；关闭窗口后任务继续，可在任务中心按原操作编号核对。</span>
          <Button onClick={close} disabled={receipt.phase === 'submitting'}>关闭</Button>
          {receipt.phase === 'idle' ? (
            <Button
              theme="solid"
              type="primary"
              icon={<IconSync />}
              disabled={!canSubmit}
              onClick={() => void submit()}
            >
              更新模板游戏
            </Button>
          ) : null}
          {waiting ? (
            <Button theme="solid" type="primary" loading onClick={() => undefined}>正在更新</Button>
          ) : null}
          {canRecheck ? (
            <Button theme="solid" type="primary" onClick={() => void recheck()}>按原编号核对</Button>
          ) : null}
          {terminalOutcome?.kind === 'failed' ? (
            <Button theme="solid" type="primary" onClick={resetAfterFailure}>重新填写</Button>
          ) : null}
          {receipt.phase === 'unresolved' || terminalOutcome?.kind === 'needsReview' ? (
            <Button theme="light" onClick={openDrawer}>打开任务中心</Button>
          ) : null}
        </div>
      }
    >
      <InlineNotice
        type="warning"
        title="只更新模板自身，已创建的实例保持原样"
        description={`通过节点「${nodeName}」上的 SteamCMD 更新模板「${template.name}」自身目录中的游戏文件，沿用原分支（${branchLabel}）。模板目录不会被清空；已创建的实例、绑定关系与运行状态不受影响，实例需要更新时请在对应实例详情单独维护。`}
      />
      <dl className={styles.facts}>
        <div>
          <dt>模板</dt>
          <dd>{template.name} <span className={styles.mono}>· {template.id} · v{template.version}</span></dd>
        </div>
        <div>
          <dt>节点</dt>
          <dd>{nodeName} <span className={styles.mono}>· {template.nodeId}</span></dd>
        </div>
        <div>
          <dt>Steam AppID</dt>
          <dd className={styles.mono}>{steam.appId}</dd>
        </div>
        <div>
          <dt>更新分支</dt>
          <dd>{branchLabel}</dd>
        </div>
      </dl>

      {blockedReason === undefined ? null : (
        <InlineNotice type="warning" title="当前不能更新模板游戏" description={blockedReason} />
      )}
      {error === null ? null : <div role="alert"><InlineNotice type="danger" description={error} /></div>}

      {formDisabled ? null : (
        <div className={instanceStyles.field}>
          <span className={instanceStyles.fieldLabel}>Steam 登录方式</span>
          {steam.requiresAccount ? (
            <p className={instanceStyles.fieldHelp}>
              原部署使用了 Steam 账号，本次更新需要选择节点「{nodeName}」上已认证的账号；账号只用于本次更新，模板不保存账号。
            </p>
          ) : (
            <>
              <RadioGroup
                type="button"
                value={effectiveMode}
                aria-label="选择模板游戏更新的 Steam 登录方式"
                onChange={(event) => {
                  setLoginMode(String(event.target.value) === 'account' ? 'account' : 'anonymous');
                  setError(null);
                }}
              >
                <Radio value="anonymous">匿名登录</Radio>
                <Radio value="account">使用节点账号</Radio>
              </RadioGroup>
              <p className={instanceStyles.fieldHelp}>
                匿名登录无需账号，可直接更新；需要账号权限的游戏请选择该节点已认证的 Steam 账号。模板不保存账号。
              </p>
            </>
          )}
        </div>
      )}

      {effectiveMode === 'account' ? (
        formDisabled ? (
          <dl className={styles.facts}>
            <div>
              <dt>本次使用的 Steam 账号</dt>
              <dd>
                {accountId === '' ? '未选择账号' : (
                  <>
                    {selectedAccount?.loginName ?? '已选账号'} <span className={styles.mono}>· {accountId}</span>
                  </>
                )}
              </dd>
            </div>
          </dl>
        ) : (
          <div className={styles.accountPicker}>
            {accountNotice === null ? null : (
              <InlineNotice
                type={accountNotice.tone}
                description={accountNotice.text}
                onClose={() => setAccountNotice(null)}
              />
            )}
            <SteamAccountsPanel
              embedded
              selectable
              nodeId={template.nodeId}
              nodeName={nodeName}
              accounts={accounts}
              phase={accountsPhase}
              error={accountsError}
              selectedAccountId={accountId}
              onSelectAccount={(next) => {
                setAccountId(next);
                setError(null);
              }}
              onReload={loadAccounts}
              onChanged={loadAccounts}
              onNotice={(tone, text) => setAccountNotice({ tone, text })}
            />
            {accountMissing ? (
              <p className={instanceStyles.fieldHelp} role="status">
                请选择该节点已认证的 Steam 账号后提交；未选择账号时不会提交非匿名更新。
              </p>
            ) : accountsPhase === 'error' ? (
              <p className={instanceStyles.fieldHelp} role="status">
                节点账号列表尚未读取成功，刷新账号列表并选定账号后才能提交。
              </p>
            ) : null}
          </div>
        )
      ) : formDisabled ? null : (
        <p className={instanceStyles.fieldHelp}>本次按匿名登录提交，不携带账号。</p>
      )}

      {receipt.phase === 'idle' ? null : (
        <p role="status" aria-live="polite" className={styles.mono}>原操作编号：{receipt.requestId}</p>
      )}

      {receipt.phase === 'submitting' ? (
        <InlineNotice type="info" description={`正在提交模板游戏更新（原请求编号 ${receipt.requestId}），等待后端受理。`} />
      ) : null}
      {receipt.phase === 'waiting' ? (
        <InlineNotice
          type="info"
          description={`模板游戏更新已受理（原操作编号 ${receipt.requestId}），节点正在执行。关闭窗口后任务继续；只有取得完成终态才算更新完成。`}
        />
      ) : null}
      {receipt.phase === 'unresolved' ? (
        <InlineNotice
          type={receipt.canRecheck ? 'warning' : 'danger'}
          title={receipt.canRecheck ? '更新结果尚未确认' : '无法按原编号继续核对'}
          description={receipt.message}
        />
      ) : null}
      {terminalOutcome?.kind === 'success' ? (
        <InlineNotice type="success" title="模板游戏更新完成" description={terminalOutcome.message} />
      ) : null}
      {terminalOutcome?.kind === 'failed' ? (
        <InlineNotice type="danger" title="模板游戏更新失败" description={terminalOutcome.message} />
      ) : null}
      {terminalOutcome?.kind === 'needsReview' ? (
        <InlineNotice type="warning" title="更新结果需要人工核查" description={terminalOutcome.message} />
      ) : null}
    </Modal>
  );
}
