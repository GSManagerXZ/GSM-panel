import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Tag } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import { ApiError } from '../../api/http';
import { steamAuthApi, type SteamAccount } from '../../api/steamAuth';
import { messageOf } from '../../lib/format';
import { useSteamOperation } from './useSteamOperation';
import {
  authOperationNote,
  challengeDeadlineAt,
  challengeExpired,
  challengeKindMeta,
  challengeRemainingText,
  createRequestId,
  isUncertainSubmitStatus,
  operationPhaseMeta,
  steamAnswerStillApplies,
} from './model';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

interface AuthDialogProps {
  visible: boolean;
  nodeId: string;
  nodeName: string;
  /** 仅 Linux 原生模式认证时显式传递；账号列表与切换删除仍为节点级 */
  runtime?: 'native';
  /** 重新认证时提供原账号；新增账号为 undefined */
  account?: SteamAccount;
  onClose: () => void;
  /** 认证成功或缓存发生变化后刷新账号列表 */
  onFinished: () => void;
}

/**
 * 节点 Steam 账号认证：登录名 + 一次性挑战应答。
 * 密码与验证码只存在于本组件输入状态，提交后立即清空；不写浏览器存储、不进日志。
 * 同一挑战只应答一次；结果未知时保留原操作编号供人工核对，不自动重放凭证。
 */
export function AuthDialog({
  visible,
  nodeId,
  nodeName,
  runtime,
  account,
  onClose,
  onFinished,
}: AuthDialogProps) {
  const [loginName, setLoginName] = useState('');
  const [value, setValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [responding, setResponding] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [responseNote, setResponseNote] = useState<string | null>(null);
  const [responseFailure, setResponseFailure] = useState<string | null>(null);
  const [cancelNote, setCancelNote] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [submittedChallengeId, setSubmittedChallengeId] = useState('');
  const [waitStart, setWaitStart] = useState(0);
  const [cancelRequested, setCancelRequested] = useState(false);
  const [deadlineState, setDeadlineState] = useState<{ id: string; at: number }>();
  const [queryingReceipt, setQueryingReceipt] = useState(false);
  const [receiptNote, setReceiptNote] = useState<string | null>(null);
  const requestIdRef = useRef<string | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const challengeKeyRef = useRef('');
  const finishedRef = useRef('');
  const targetRef = useRef('');
  /** 同步闸：同一 tick 内重复触发也只提交一次应答 */
  const respondingRef = useRef(false);
  /** 最近一次渲染到的操作快照：迟到的应答回执不能盖住新挑战、新操作或终态 */
  const latestAuthRef = useRef<{ operationId: string; phase: string; challengeId: string }>({
    operationId: '',
    phase: '',
    challengeId: '',
  });

  const tracker = useSteamOperation(
    useCallback((operationId: string) => steamAuthApi.operation(nodeId, operationId), [nodeId]),
    visible,
  );
  const operation = tracker.operation;
  const meta = operationPhaseMeta(operation?.phase);
  const challenge = operation?.challenge;
  latestAuthRef.current = {
    operationId: operation?.operationId ?? '',
    phase: operation?.phase ?? '',
    challengeId: challenge?.id ?? '',
  };
  const challengeMeta = challenge === undefined ? undefined : challengeKindMeta(challenge.kind);
  const deadline = challenge !== undefined && deadlineState?.id === challenge.id ? deadlineState.at : undefined;
  const expired = deadline !== undefined && challengeExpired(deadline, now);
  const started = operation !== undefined;
  /** 本次挑战已成功提交（204）：同一挑战不再允许重发，直到节点给出新挑战 */
  const answered =
    submittedChallengeId !== '' &&
    ((operation?.challenge?.id ?? '') === '' || submittedChallengeId === operation?.challenge?.id);
  const progressHint = (operation?.progress?.phase ?? '').trim();
  const waitedSeconds =
    waitStart === 0 || meta.stopPolling ? 0 : Math.max(0, Math.floor((now - waitStart) / 1_000));
  const canRestart =
    meta.failure || (operation !== undefined && (operation.phase ?? '').trim() === 'cancelled');
  const targetKey = `${nodeId}:${runtime ?? ''}:${account?.accountId ?? 'new'}`;

  useEffect(() => {
    if (!visible) {
      return;
    }
    // 同一目标重开：保留原操作继续查询，避免为同一账号再起一个登录进程
    if (targetRef.current === targetKey) {
      setValue('');
      return;
    }
    targetRef.current = targetKey;
    setLoginName(account?.loginName ?? '');
    setValue('');
    setFailure(null);
    setUncertain(false);
    setResponseNote(null);
    setResponseFailure(null);
    setCancelNote(null);
    setCanceling(false);
    setSubmittedChallengeId('');
    setWaitStart(0);
    setCancelRequested(false);
    setDeadlineState(undefined);
    setQueryingReceipt(false);
    setReceiptNote(null);
    requestIdRef.current = null;
    challengeKeyRef.current = '';
    finishedRef.current = '';
    tracker.reset();
    // 只在打开或切换目标账号时重置，避免轮询结果触发整块清空
  }, [visible, targetKey, account?.loginName, runtime]);

  // 关闭时立即清空秘密输入
  useEffect(() => {
    if (!visible) {
      setValue('');
    }
  }, [visible]);

  // 新挑战换码：清空旧输入并重置有效期起点
  useEffect(() => {
    if (challenge === undefined) {
      challengeKeyRef.current = '';
      return;
    }
    const key = `${challenge.id}:${operation?.accountId ?? ''}`;
    if (challengeKeyRef.current === key) {
      return;
    }
    challengeKeyRef.current = key;
    setValue('');
    setResponseFailure(null);
    setResponseNote(null);
    setSubmittedChallengeId('');
  }, [challenge, operation?.accountId]);

  // 每次有效快照按“收到时间 + 本次剩余值”重算倒计时，避免固定起点叠加递减 TTL 走成双倍
  useEffect(() => {
    if (challenge === undefined) {
      return;
    }
    const next = challengeDeadlineAt(challenge, Date.now());
    if (next !== undefined) {
      setDeadlineState(next);
    }
  }, [operation, challenge]);

  useEffect(() => {
    if (!visible || !started || meta.stopPolling) {
      return;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [visible, started, meta.stopPolling]);

  // 从原操作首次出现起计时；只说明页面还在等，不推断认证进度或结果
  useEffect(() => {
    if (operation === undefined) {
      setWaitStart(0);
      return;
    }
    if (waitStart === 0) {
      setWaitStart(Date.now());
    }
  }, [operation, waitStart]);

  useEffect(() => {
    if (meta.success && operation !== undefined && finishedRef.current !== operation.operationId) {
      finishedRef.current = operation.operationId;
      onFinished();
    }
  }, [meta.success, operation, onFinished]);

  // 终态/待核查不再等待上一次应答：清掉旧回执，避免残留到下一步或新操作
  useEffect(() => {
    if (!meta.stopPolling) {
      return;
    }
    setResponseNote(null);
    setResponseFailure(null);
    setSubmittedChallengeId('');
  }, [meta.stopPolling]);

  const begin = async (fresh: boolean) => {
    if (submitting) {
      return;
    }
    const name = loginName.trim();
    if (name === '') {
      setFailure('请填写该 Steam 账号的登录名');
      return;
    }
    if (fresh || requestIdRef.current === null) {
      requestIdRef.current = createRequestId();
    }
    setSubmitting(true);
    setFailure(null);
    setUncertain(false);
    setResponseFailure(null);
    setResponseNote(null);
    setCancelNote(null);
    setSubmittedChallengeId('');
    setCancelRequested(false);
    setWaitStart(0);
    setDeadlineState(undefined);
    setQueryingReceipt(false);
    setReceiptNote(null);
    try {
      const accepted = await steamAuthApi.begin(nodeId, {
        ...(runtime === undefined ? {} : { runtime }),
        requestId: requestIdRef.current,
        loginName: name,
        ...(account === undefined ? {} : { accountId: account.accountId }),
      });
      if (!visibleRef.current) {
        return;
      }
      tracker.track(accepted);
    } catch (error: unknown) {
      if (!visibleRef.current) {
        return;
      }
      if (error instanceof ApiError && isUncertainSubmitStatus(error.status)) {
        setUncertain(true);
      } else {
        setFailure(`发起认证失败：${messageOf(error)}`);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const respond = async () => {
    if (challenge === undefined || operation?.accountId === undefined || answered || respondingRef.current) {
      return;
    }
    // 密码保留首尾空格原样提交；验证码去掉复制时常带的空白
    const text = challenge.kind === 'password' ? value : value.trim();
    if (text === '') {
      setResponseFailure('请输入本次挑战要求的内容');
      return;
    }
    const submitted = {
      operationId: operation.operationId,
      accountId: operation.accountId,
      challengeId: challenge.id,
    };
    respondingRef.current = true;
    setResponding(true);
    setResponseFailure(null);
    try {
      await steamAuthApi.respond(nodeId, submitted.operationId, {
        accountId: submitted.accountId,
        challengeId: submitted.challengeId,
        value: text,
      });
      // 迟到的回执只能写回仍进行中的同一操作；终态/待核查/新挑战一律以节点状态为准
      if (steamAnswerStillApplies(latestAuthRef.current, submitted)) {
        setSubmittedChallengeId(submitted.challengeId);
        setResponseNote('应答已提交；等待原操作给出结果，不重复提交同一挑战。');
      }
      tracker.reload();
    } catch (error: unknown) {
      if (steamAnswerStillApplies(latestAuthRef.current, submitted)) {
        setResponseFailure(
          `提交应答失败：${messageOf(error)}。输入已清空；请按原挑战重新读取后再输入，不要重放旧值。`,
        );
      }
    } finally {
      // 无论成败都立即丢弃本地秘密输入
      respondingRef.current = false;
      setValue('');
      setResponding(false);
    }
  };

  // 回执未确认时先按原请求号只读查询；查到就接管为原操作，查不到才允许同号重试
  const queryReceipt = async () => {
    const requestId = requestIdRef.current;
    if (requestId === null || queryingReceipt) {
      return;
    }
    setQueryingReceipt(true);
    setReceiptNote(null);
    try {
      const found = await steamAuthApi.operation(nodeId, requestId);
      tracker.track(found);
      setReceiptNote('已按原请求号读取到认证操作；以后续状态为准，不会重发。');
    } catch (error: unknown) {
      setReceiptNote(
        `按请求号 ${requestId} 未读到认证操作：${messageOf(error)}。确认节点没有该操作后，才可沿用同一请求号重试。`,
      );
    } finally {
      setQueryingReceipt(false);
    }
  };

  const cancel = async () => {
    if (operation === undefined || canceling) {
      return;
    }
    setCanceling(true);
    setCancelNote(null);
    try {
      const next = await steamAuthApi.cancel(nodeId, operation.operationId);
      tracker.track(next);
      setCancelNote('取消请求已提交；以原操作终态为准，不重放凭证。');
      setCancelRequested(true);
    } catch (error: unknown) {
      setCancelNote(`提交取消失败：${messageOf(error)}`);
    } finally {
      setCanceling(false);
    }
  };

  const canRespond =
    challenge !== undefined &&
    challengeMeta !== undefined &&
    challengeMeta.secret &&
    !challengeMeta.blocked &&
    operation?.accountId !== undefined &&
    !expired &&
    !responding &&
    !answered &&
    (operation.accountId ?? '') !== '';

  return (
    <Modal
      visible={visible}
      title={account === undefined ? '添加 Steam 账号' : '重新认证 Steam 账号'}
      width={620}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      maskClosable={false}
      closable={!submitting && !responding}
      closeOnEsc={!submitting && !responding}
      onCancel={() => {
        if (!submitting && !responding) {
          setValue('');
          onClose();
        }
      }}
      footer={
        <div className={styles.dialogFooter}>
          <span className={pageStyles.fieldDesc}>
            认证缓存只保存在该节点，按账号隔离；面板不保存密码或验证码。
          </span>
          <Button onClick={onClose} disabled={submitting || responding}>
            关闭
          </Button>
          {started && !meta.stopPolling ? (
            <Button
              type="danger"
              loading={canceling}
              disabled={canceling || cancelRequested}
              onClick={() => void cancel()}
            >
              {cancelRequested ? '已请求取消' : '取消认证'}
            </Button>
          ) : null}
        </div>
      }
    >
      <dl className={styles.facts}>
        <div>
          <dt>节点</dt>
          <dd>{nodeName}</dd>
        </div>
        <div>
          <dt>账号</dt>
          <dd>
            {account === undefined ? '新增认证' : `重新认证 ${account.loginName}`}
            {account === undefined ? null : (
              <span className={pageStyles.mono}> · {account.accountId}</span>
            )}
          </dd>
        </div>
        {operation === undefined ? null : (
          <div>
            <dt>操作</dt>
            <dd>
              <Tag size="small" type="light" color={meta.tone}>
                {meta.label}
              </Tag>{' '}
              <span className={pageStyles.mono}>{operation.operationId}</span>
            </dd>
          </div>
        )}
      </dl>

      <InlineNotice
        type="info"
        description="Steam 官方说明同一账号在 Steam 客户端与 SteamCMD 登录可能互相挤下线。请使用专用账号；不要截图或把密码、验证码发到聊天、日志或任务记录里。"
      />

      {started ? null : (
        <>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="steam-login-name">
              Steam 登录名
            </label>
            <Input
              id="steam-login-name"
              value={loginName}
              disabled={submitting}
              autoComplete="off"
              spellCheck={false}
              placeholder="该账号的 Steam 登录名，不是昵称"
              onChange={setLoginName}
              onEnterPress={() => void begin(false)}
            />
            <p className={pageStyles.fieldDesc}>
              登录名会作为非秘密账号信息保存在面板；密码与验证码不会保存。
              {account === undefined ? '' : ' 重新认证沿用原账号 ID，成功后更新该账号缓存。'}
            </p>
          </div>
          {failure === null ? null : <InlineNotice type="danger" description={failure} />}
          {uncertain ? (
            <InlineNotice
              type="danger"
              title="认证受理回执未确认"
              description={
                <span>
                  先按请求号{' '}
                  <span className={pageStyles.mono}>{requestIdRef.current ?? '未生成'}</span>{' '}
                  只读查询是否已受理；确认节点没有该操作后，才可用同一请求号重试，不要连续重发。
                </span>
              }
            />
          ) : null}
          {receiptNote === null ? null : (
            <p className={pageStyles.fieldDesc} role="status">
              {receiptNote}
            </p>
          )}
          <div className={pageStyles.actions}>
            {uncertain ? (
              <Button
                type="primary"
                theme="solid"
                loading={queryingReceipt}
                disabled={queryingReceipt || submitting}
                onClick={() => void queryReceipt()}
              >
                按请求号查询
              </Button>
            ) : null}
            <Button
              type={uncertain ? 'secondary' : 'primary'}
              theme={uncertain ? 'light' : 'solid'}
              loading={submitting}
              disabled={submitting}
              onClick={() => void begin(!uncertain && failure !== null)}
            >
              {uncertain ? '用同一请求号重试' : '开始认证'}
            </Button>
          </div>
        </>
      )}

      {started && operation !== undefined ? (
        <div className={styles.authBody}>
          {meta.needsReview ? (
            <InlineNotice
              type="warning"
              title="认证结果需要人工核查"
              description="原操作没有给出确定结果：请按操作编号只读核对节点上的原认证任务，可点「重新读取操作状态」再查一次；不要重发上一次的密码或验证码。"
            />
          ) : null}

          {meta.failure ? (
            <InlineNotice
              type="danger"
              title="认证失败"
              description={operation.error?.trim() || '节点没有给出失败原因。'}
            />
          ) : null}

          {meta.success ? (
            <InlineNotice
              type="success"
              title="认证完成"
              description={
                (operation.accountId ?? '') === ''
                  ? '该账号认证缓存已写入节点；可关闭后刷新账号列表。'
                  : `账号 ${operation.accountId} 的缓存已写入该节点；可切换为当前账号或关闭。`
              }
            />
          ) : null}

          {challengeMeta === undefined ? null : (
            <div className={styles.field}>
              <span className={styles.fieldLabel}>{challengeMeta.label}</span>
              <p className={pageStyles.fieldDesc}>{challengeMeta.description}</p>
              <p className={pageStyles.fieldDesc}>
                {deadline === undefined ? '' : challengeRemainingText(deadline, now)}
              </p>

              {challengeMeta.blocked || !challengeMeta.secret ? null : (
                <>
                  {(operation?.accountId ?? '') === '' ? (
                    <InlineNotice
                      type="warning"
                      description="节点还没有返回该挑战对应的账号 ID；面板不会在没有账号绑定的情况下提交秘密，请等待原操作给出账号信息。"
                    />
                  ) : null}
                  <Input
                    mode={challenge?.kind === 'password' ? 'password' : undefined}
                    value={value}
                    disabled={responding || expired || answered}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={challengeMeta.placeholder}
                    onChange={(next: string) => setValue(next)}
                    onEnterPress={() => {
                      if (canRespond) {
                        void respond();
                        return;
                      }
                      if (responding || answered) {
                        return;
                      }
                      setResponseFailure(
                        '没有提交应答：当前挑战缺少可应答的账号绑定或已失效；请点「重新读取操作状态」核对。',
                      );
                    }}
                    aria-label={challengeMeta.label}
                  />
                  <div className={pageStyles.actions}>
                    <Button
                      type="primary"
                      theme="solid"
                      loading={responding}
                      disabled={!canRespond}
                      onClick={() => void respond()}
                    >
                      {answered ? '本次应答已提交' : '提交本次应答'}
                    </Button>
                  </div>
                </>
              )}

              {expired && challengeMeta.secret && !answered ? (
                <InlineNotice
                  type="warning"
                  description="当前挑战可能已过期；输入框已停用。等待节点给出新提示，或重新读取操作状态。"
                />
              ) : null}
            </div>
          )}

          {responseNote === null ? null : (
            <p className={pageStyles.fieldDesc} role="status">
              {responseNote}
            </p>
          )}
          {responseFailure === null ? null : (
            <InlineNotice type="danger" description={responseFailure} />
          )}

          <p className={pageStyles.fieldDesc} role="status">
            {authOperationNote(operation, answered)}
          </p>
          {progressHint === '' ? null : <p className={pageStyles.fieldDesc}>节点进度：{progressHint}</p>}
          {waitedSeconds >= 5 ? <p className={pageStyles.fieldDesc}>已等待 {waitedSeconds} 秒。</p> : null}
          {meta.success ? null : (
            <div className={pageStyles.actions}>
              <Button size="small" disabled={responding} onClick={() => tracker.reload()}>
                重新读取操作状态
              </Button>
            </div>
          )}
          {cancelNote === null ? null : (
            <p className={pageStyles.fieldDesc} role="status">
              {cancelNote}
            </p>
          )}

          {canRestart ? (
            <div className={pageStyles.actions}>
              <Button
                disabled={submitting}
                onClick={() => {
                  tracker.reset();
                  void begin(true);
                }}
              >
                重新发起认证
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {tracker.readError === undefined ? null : (
        <InlineNotice
          type="warning"
          description={`读取认证操作失败：${tracker.readError}。当前界面可能不是最新；认证任务不会被取消，可稍候重试读取。`}
        />
      )}
    </Modal>
  );
}
