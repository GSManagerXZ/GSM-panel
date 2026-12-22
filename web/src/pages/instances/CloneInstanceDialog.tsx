import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Input, Modal, Radio, RadioGroup, Spin } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import type {
  InstanceOperationView,
  InstanceSummary,
} from '../../api/instances';
import { instancesApi } from '../../api/instances';
import { messageOf } from '../../lib/format';
import { useAsyncTasks } from '../../tasks/AsyncTasksProvider';
import { useSession } from '../../auth/SessionProvider';
import { DirectoryPicker } from './DirectoryPicker';
import { useInstanceOptions } from './useInstanceOptions';
import { createRequestId, validateInstanceName, validateWorkDir } from './model';
import {
  directoryRootOf,
  editableInstanceDirectory,
  switchDirectoryView,
  type DirectoryViewMode,
} from './directoryModel';
import {
  clearClonePendingRequestIfMatches,
  cloneCapabilityReason,
  clonePendingKey,
  cloneProgressView,
  cloneResubmitLocked,
  cloneSourceGates,
  cloneStorageSyncAction,
  cloneSubmitFailureAction,
  cloneVerifyAction,
  defaultCloneName,
  isTrustedCloneOperation,
  loadClonePendingRequest,
  saveClonePendingRequest,
  suggestedCloneDirectory,
} from './cloneModel';
import styles from './instances.module.css';

interface CloneInstanceDialogProps {
  visible: boolean;
  /** 克隆源实例；节点能力按 source.nodeId 读取 */
  source: InstanceSummary;
  onClose: () => void;
  /** 克隆到达可信终态 completed 后调用；回执未带新实例编号时为空串 */
  onCompleted: (cloned: { instanceId: string; name: string }) => void;
}

type RunPhase = 'form' | 'submitting' | 'unverified' | 'progress' | 'ended';

const POLL_INTERVAL_MS = 1_200;

/**
 * 克隆实例弹窗：把已停止的源实例完整复制为新实例（保持停服）。
 * 前置不满足（节点未声明 directoryClone、源实例未停服）时禁用提交并说明；
 * 提交后按原操作编号轮询阶段与字节进度，canCancel 时提供协作取消。
 * 断线或 5xx 时原请求编号保留并在查证前锁定（并持久化到 localStorage），
 * 关窗重开或刷新后仍恢复查证态，绝不静默换号重提，也没有放弃入口；
 * failed / needsReview 只展示原因与原操作号，绝不自动重试。
 */
export function CloneInstanceDialog({
  visible,
  source,
  onClose,
  onCompleted,
}: CloneInstanceDialogProps) {
  const options = useInstanceOptions(source.nodeId);
  const { refresh: refreshTasks } = useAsyncTasks();
  const session = useSession();
  /** 当前账号标识：未查证请求编号按账号 + 源实例隔离持久化 */
  const account = session.state.user?.username ?? '';
  const [name, setName] = useState(() => defaultCloneName(source.name));
  const [workDir, setWorkDir] = useState('');
  const [workDirView, setWorkDirView] = useState<DirectoryViewMode>('host');
  const [directoryGeneration, setDirectoryGeneration] = useState<string | undefined>(undefined);
  const [excludeSaves, setExcludeSaves] = useState(true);
  const [phase, setPhase] = useState<RunPhase>('form');
  const [operation, setOperation] = useState<InstanceOperationView | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  /** 已提交但未核实受理的请求编号；查证完成或确认未受理前锁定，不换新号 */
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const [verifyState, setVerifyState] = useState<'idle' | 'unverified' | 'missing'>('idle');
  const [verifying, setVerifying] = useState(false);

  const dirDirtyRef = useRef(false);
  const appliedRef = useRef('');
  const pollTimerRef = useRef(0);
  const cancelledRef = useRef(false);
  const operationRef = useRef<InstanceOperationView | null>(null);
  const optionsDataRef = useRef(options.data);
  optionsDataRef.current = options.data;
  /** storage 事件处理器里读取的当前阶段与待查证编号；跨标签同步只在这些值最新时动作 */
  const phaseRef = useRef<RunPhase>('form');
  phaseRef.current = phase;
  const pendingRequestIdRef = useRef<string | null>(null);
  pendingRequestIdRef.current = pendingRequestId;

  const directoryRoot = directoryRootOf(options.data);
  const gates = cloneSourceGates(source);
  const capabilityReason = cloneCapabilityReason(
    options.phase,
    options.error,
    options.data?.directoryClone,
  );

  const stopPolling = useCallback(() => {
    window.clearInterval(pollTimerRef.current);
    pollTimerRef.current = 0;
  }, []);

  // 打开时按源实例目录预填名称与目标建议；能力稍后到达时由下方 effect 校正视图。
  // 若该账号在此源实例上有未查证的持久化请求编号（断线、关窗或刷新留下），
  // 直接恢复查证态：禁用新号提交，只提供按原编号查证。
  useEffect(() => {
    if (!visible) {
      return;
    }
    cancelledRef.current = false;
    setPhase('form');
    setOperation(null);
    operationRef.current = null;
    setFailure(null);
    setCancelling(false);
    setPickerOpen(false);
    setPendingRequestId(null);
    setVerifyState('idle');
    setVerifying(false);
    setName(defaultCloneName(source.name));
    setExcludeSaves(true);
    dirDirtyRef.current = false;
    const initial = editableInstanceDirectory(source.workDir ?? '', optionsDataRef.current);
    setWorkDir(suggestedCloneDirectory(initial.path));
    setWorkDirView(initial.view);
    setDirectoryGeneration(initial.generation);
    const restored = loadClonePendingRequest(account, source.id);
    if (restored !== null) {
      setPendingRequestId(restored.requestId);
      setVerifyState('unverified');
      setPhase('unverified');
      if (restored.name.trim() !== '') {
        setName(restored.name);
      }
      if (restored.workDir.trim() !== '') {
        dirDirtyRef.current = true;
        setWorkDir(restored.workDir);
      }
    }
  }, [visible, source.id, source.name, source.workDir, account]);

  // 目录能力首次到达后，把源目录映射进当前可用视图的兄弟目录建议（用户未编辑时）
  useEffect(() => {
    if (!visible || options.phase !== 'ready' || options.data === undefined) {
      return;
    }
    const key = `${source.id}:${options.data.hostBasePath ?? ''}:${options.data.directoryGeneration ?? ''}`;
    if (appliedRef.current === key || dirDirtyRef.current) {
      return;
    }
    appliedRef.current = key;
    const initial = editableInstanceDirectory(source.workDir ?? '', options.data);
    setWorkDir(suggestedCloneDirectory(initial.path));
    setWorkDirView(initial.view);
    setDirectoryGeneration(initial.generation);
  }, [visible, source.id, source.workDir, options.phase, options.data]);

  useEffect(
    () => () => {
      cancelledRef.current = true;
      stopPolling();
    },
    [stopPolling],
  );

  // 跨标签实时同步（B14b）：弹窗打开期间监听 storage 事件，同一持久化键被另一标签
  // 写入/更新时立即采纳其待查证编号并锁定查证态，被清空且正是本弹窗持有的编号时
  // 同步解除锁定；本标签自己的写入不触发 storage 事件，进度与终态不受其他标签影响。
  // 关闭弹窗或组件卸载时移除监听。
  useEffect(() => {
    if (!visible) {
      return;
    }
    const storageKey = clonePendingKey(account, source.id);
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== null && event.storageArea !== window.localStorage) {
        return;
      }
      const action = cloneStorageSyncAction({
        phase: phaseRef.current,
        pendingRequestId: pendingRequestIdRef.current,
        eventKey: event.key,
        storageKey,
        newValue: event.newValue,
        oldValue: event.oldValue,
      });
      if (action === null) {
        return;
      }
      setPendingRequestId(action.requestId);
      setVerifyState(action.verifyState);
      setPhase(action.phase as RunPhase);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [visible, account, source.id]);

  // 轮询原操作编号直到可信终态；completed 才回调成功，needsReview 停止轮询等人工核查
  useEffect(() => {
    if (phase !== 'progress' || operation === null) {
      return;
    }
    const status = (operation.status ?? '').trim().toLowerCase();
    if (status === 'completed' || status === 'failed' || status === 'needsreview') {
      stopPolling();
      setPhase('ended');
      setCancelling(false);
      if (status === 'completed') {
        refreshTasks();
        onCompleted({
          instanceId: operation.clonedInstanceId ?? '',
          name: name.trim() === '' ? source.name : name.trim(),
        });
      }
      return;
    }
    if (pollTimerRef.current !== 0) {
      return;
    }
    pollTimerRef.current = window.setInterval(() => {
      if (cancelledRef.current) {
        stopPolling();
        return;
      }
      const operationId = operationRef.current?.id;
      if (operationId === undefined || operationId === '') {
        return;
      }
      void instancesApi
        .operation(operationId)
        .then((next) => {
          if (!cancelledRef.current) {
            operationRef.current = next;
            setOperation(next);
          }
        })
        .catch(() => {
          // 单次读取失败不终止轮询：下一轮继续按原编号读取
        });
    }, POLL_INTERVAL_MS);
    return () => {
      stopPolling();
    };
  }, [phase, operation, name, source.name, onCompleted, refreshTasks, stopPolling]);

  const switchWorkDirView = (next: DirectoryViewMode) => {
    if (next === workDirView) {
      return;
    }
    dirDirtyRef.current = true;
    const switched = switchDirectoryView(
      { path: workDir, view: workDirView, generation: directoryGeneration },
      next,
      options.data,
    );
    setWorkDir(switched.path);
    setWorkDirView(switched.view);
    setDirectoryGeneration(switched.generation);
  };

  const submit = async () => {
    if (phase !== 'form' || !gates.ok || capabilityReason !== undefined) {
      return;
    }
    // 未核实的原编号在查证完成前锁定：不生成新号，避免重复克隆。
    if (cloneResubmitLocked({ pendingRequestId, verifyState })) {
      return;
    }
    const trimmedName = name.trim();
    const nameError = validateInstanceName(trimmedName);
    if (nameError !== undefined) {
      setFailure(nameError);
      return;
    }
    const workDirError = validateWorkDir(workDir, options.data?.os);
    if (workDirError !== undefined) {
      setFailure(workDirError);
      return;
    }
    // 请求编号先固定在组件状态里并持久化：断线、关窗重开或刷新后都按它查证，而不是静默换号重提。
    // 生成新 UUID 前同步重读持久化记录：同账号另一标签页可能已提前提交并留下未查证编号，
    // 恢复该编号进入查证态，绝不生成新 UUID 覆盖，也绝不再发一次 POST。
    const existing = loadClonePendingRequest(account, source.id);
    if (existing !== null) {
      setPendingRequestId(existing.requestId);
      setVerifyState('unverified');
      setPhase('unverified');
      setFailure(
        `检测到本账号在此源实例上已有未查证的克隆请求（编号 ${existing.requestId}）；请先按原编号查证，确认未受理前不会生成新编号重提。`,
      );
      return;
    }
    const requestId = createRequestId();
    setPendingRequestId(requestId);
    saveClonePendingRequest(account, source.id, {
      requestId,
      name: trimmedName,
      workDir,
      createdAt: new Date().toISOString(),
    });
    setPhase('submitting');
    setFailure(null);
    try {
      const accepted = await instancesApi.cloneInstance(source.id, {
        requestId,
        name: trimmedName,
        workDir,
        // file 视图必须配对当前代次；host 视图按约定省略
        ...(workDirView === 'file'
          ? {
              directoryView: 'file' as const,
              ...( (directoryGeneration ?? '').trim() === ''
                ? {}
                : { directoryGeneration: directoryGeneration ?? '' } ),
            }
          : {}),
        excludeMinecraftSaves: excludeSaves,
      });
      if (!isTrustedCloneOperation(accepted, requestId, source.id)) {
        // 空 202、undefined 或错号/错源/错动作/无效状态的回执：受理未核实，
        // 保留原编号锁定在查证态，绝不误解锁进入进度。
        setPhase('unverified');
        setVerifyState('unverified');
        setFailure(
          `未收到完整克隆回执，请按原编号 ${requestId} 查证；确认未受理前不会生成新编号重提。`,
        );
        return;
      }
      // 提交已取得可信回执：编号已受理并进入进度轮询，解除持久化锁定。
      clearClonePendingRequestIfMatches(account, source.id, requestId);
      operationRef.current = accepted;
      setOperation(accepted);
      setPhase('progress');
      refreshTasks();
    } catch (error: unknown) {
      if (cancelledRef.current) {
        return;
      }
      if (cloneSubmitFailureAction(error) === 'verify') {
        // 断线或 5xx：后端可能已受理，保留原编号并只提供按原编号查证。
        setPhase('unverified');
        setVerifyState('unverified');
        setFailure(
          `克隆提交回执未核实：${messageOf(error)}。请求编号 ${requestId} 可能已被受理；请按原编号查证，确认未受理前不会生成新编号重提。`,
        );
        return;
      }
      // 后端明确 4xx 拒绝：确认未受理，解除锁定并清除持久化编号，允许换新号重提。
      clearClonePendingRequestIfMatches(account, source.id, requestId);
      setPendingRequestId(null);
      setVerifyState('idle');
      setPhase('form');
      setFailure(`克隆未能提交：${messageOf(error)}。没有自动重试。`);
    }
  };

  /** 按原请求编号查证：回执通过可信校验才恢复进度展示；404 确认未受理后才允许换新号 */
  const verifyPending = async () => {
    const requestId = pendingRequestId;
    if (requestId === null || verifying) {
      return;
    }
    setVerifying(true);
    try {
      const found = await instancesApi.operation(requestId);
      if (!isTrustedCloneOperation(found, requestId, source.id)) {
        // 空回执、undefined 或错号/错源/错动作/无效状态：仍按原编号保留查证态，绝不误解锁。
        setFailure(`未收到完整克隆回执，请按原编号 ${requestId} 查证；不要重发克隆。`);
        return;
      }
      // 查证到可信回执：编号已受理，解除持久化锁定并接管进度展示。
      clearClonePendingRequestIfMatches(account, source.id, requestId);
      operationRef.current = found;
      setOperation(found);
      setVerifyState('idle');
      setPhase('progress');
      refreshTasks();
    } catch (error: unknown) {
      if (cancelledRef.current) {
        return;
      }
      if (cloneVerifyAction(error) === 'reset') {
        // 后端确认该编号不存在：明确未受理，解除锁定并清除持久化编号，允许生成新编号重新提交。
        clearClonePendingRequestIfMatches(account, source.id, requestId);
        setPendingRequestId(null);
        setVerifyState('missing');
        setPhase('form');
        setFailure(`原编号 ${requestId} 未受理（查询返回不存在）；已解除锁定，可重新提交克隆。`);
        return;
      }
      setVerifyState('unverified');
      setFailure(`查证失败：${messageOf(error)}。请求编号 ${requestId} 保留，请稍后重试查证；确认未受理前不要重发克隆。`);
    } finally {
      setVerifying(false);
    }
  };

  const cancelClone = async () => {
    const current = operationRef.current;
    if (current === null || cancelling || current.canCancel !== true) {
      return;
    }
    setCancelling(true);
    try {
      const next = await instancesApi.cancelInstanceOperation(current.id);
      operationRef.current = next;
      setOperation(next);
    } catch (error: unknown) {
      setFailure(`取消克隆失败：${messageOf(error)}。原操作继续按原编号核对，不会自动重试。`);
    } finally {
      setCancelling(false);
    }
  };

  const progress = operation === null || phase === 'form' ? null : cloneProgressView(operation);
  const nameError = validateInstanceName(name.trim());
  const workDirError = validateWorkDir(workDir, options.data?.os);
  const editNodeLinux = /^linux/i.test((options.data?.os ?? '').trim());
  const canBrowseDirectory =
    options.data?.directoryPreview === true &&
    options.data?.directoryBinding === true &&
    (options.data?.fileRoot ?? '').trim() !== '' &&
    (editNodeLinux || source.mode === 'docker');
  const pickerStart =
    workDirView === 'file' && workDir.trim() !== ''
      ? workDir
      : (options.data?.fileRoot ?? '');
  const canSubmit =
    phase === 'form' &&
    !cloneResubmitLocked({ pendingRequestId, verifyState }) &&
    gates.ok &&
    capabilityReason === undefined &&
    nameError === undefined &&
    workDirError === undefined &&
    (workDirView !== 'file' ||
      (directoryRoot !== undefined && (directoryGeneration ?? '').trim() !== ''));

  return (
    <>
      <Modal
        title={`克隆实例：${source.name}`}
        visible={visible}
        width={640}
        style={{ maxWidth: 'calc(100vw - 24px)' }}
        bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
        maskClosable={false}
        closeOnEsc={phase === 'form' || phase === 'ended'}
        onCancel={onClose}
        footer={
          <div className={styles.dialogFooter}>
            <Button onClick={onClose} disabled={phase === 'submitting'}>
              {phase === 'progress' ? '关闭（克隆继续进行）' : '取消'}
            </Button>
            {progress?.canCancel === true ? (
              <Button type="warning" loading={cancelling} onClick={() => void cancelClone()}>
                取消克隆
              </Button>
            ) : null}
            {phase === 'unverified' ? (
              <Button theme="solid" type="primary" loading={verifying} onClick={() => void verifyPending()}>
                按原编号查证
              </Button>
            ) : null}
            {phase === 'form' ? (
              <Button
                theme="solid"
                type="primary"
                disabled={!canSubmit}
                onClick={() => void submit()}
              >
                开始克隆
              </Button>
            ) : null}
            {phase === 'ended' ? (
              <Button theme="solid" type="primary" onClick={onClose}>
                关闭
              </Button>
            ) : null}
          </div>
        }
      >
        <p className={styles.dialogNote}>
          克隆将完整复制目录内容并保持启动命令、镜像、环境变量、限额、游戏预设、停服指令与事件策略一致；
          成员分配、计划任务与到期设置不会复制，同节点端口池端口将自动重分配，完成后新实例保持停服。
        </p>

        {gates.blockedReason === undefined ? null : (
          <InlineNotice type="warning" description={gates.blockedReason} />
        )}
        {gates.stopReason === undefined ? null : (
          <InlineNotice type="warning" description={gates.stopReason} />
        )}
        {capabilityReason === undefined ? null : (
          <InlineNotice type="warning" description={capabilityReason} />
        )}
        {failure === null ? null : <InlineNotice type="danger" description={failure} />}

        {phase === 'form' ? (
          <>
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="clone-name">
                新实例名称
              </label>
              <Input
                id="clone-name"
                value={name}
                maxLength={80}
                showClear
                validateStatus={nameError === undefined ? 'default' : 'error'}
                onChange={setName}
              />
              {nameError === undefined ? null : (
                <p className={styles.fieldError} role="alert">
                  {nameError}
                </p>
              )}
            </div>

            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="clone-workdir">
                克隆目标目录
              </label>
              {directoryRoot === undefined ? null : (
                <RadioGroup
                  type="button"
                  buttonSize="small"
                  value={workDirView}
                  aria-label="目标目录路径类型"
                  onChange={(event) =>
                    switchWorkDirView(String(event.target.value) === 'file' ? 'file' : 'host')
                  }
                >
                  <Radio value="file">授权根内（/）</Radio>
                  <Radio value="host">宿主绝对路径（高级）</Radio>
                </RadioGroup>
              )}
              <Input
                id="clone-workdir"
                value={workDir}
                placeholder={
                  workDirView === 'file'
                    ? '/instance-copy'
                    : (options.data?.os ?? '').toLowerCase().startsWith('win')
                      ? 'D:\\GSM\\server-copy'
                      : '/srv/gsm/server-copy'
                }
                validateStatus={workDirError === undefined ? 'default' : 'error'}
                onChange={(value) => {
                  dirDirtyRef.current = true;
                  setWorkDir(value);
                }}
              />
              {canBrowseDirectory ? (
                <div>
                  <Button onClick={() => setPickerOpen(true)}>
                    {directoryRoot === undefined ? '浏览远端目录' : '浏览授权根目录'}
                  </Button>
                </div>
              ) : null}
              <p className={styles.fieldHint}>
                {workDirView === 'file'
                  ? '当前为授权根内路径；提交时按授权代次解析为宿主目录。'
                  : '当前填写的是宿主目录，不经过文件授权。'}
                建议使用源目录的兄弟目录（已按「-copy」后缀预填）；目标不能等于源目录或位于源目录内。
              </p>
            </div>

            <div className={styles.field}>
              <Checkbox
                checked={excludeSaves}
                onChange={(event) => setExcludeSaves(event.target.checked === true)}
              >
                排除 .gsm-mc-saves 存档库目录（推荐）
              </Checkbox>
              <p className={styles.fieldHint}>
                勾选后源目录顶层的 .gsm-mc-saves 不会被复制，新实例从全新存档开始；
                取消勾选将完整复制存档库，目录更大、耗时更长。
              </p>
            </div>
          </>
        ) : null}

        {phase === 'submitting' ? (
          <div className={styles.memberLoading} role="status" aria-live="polite">
            <Spin size="small" /> 正在提交克隆请求…
          </div>
        ) : null}

        {phase === 'unverified' && pendingRequestId !== null ? (
          <div className={styles.batchResult} aria-live="polite">
            <p>
              请求编号：<span className={styles.mono}>{pendingRequestId}</span>
            </p>
            <p>
              本次提交没有收到可信回执；同一编号重复提交会被后端按原回执幂等处理，
              但换成新编号就是一次全新的克隆。该编号已在本机保留，关闭弹窗或刷新页面后重新打开仍会恢复查证；
              在查证到可信回执或确认未受理（404）之前，无法换新编号提交。
            </p>
          </div>
        ) : null}

        {progress !== null ? (
          <div className={styles.batchResult} aria-live="polite">
            <p>
              操作编号：<span className={styles.mono}>{operation?.id}</span>
            </p>
            <p>
              {progress.text}
              {progress.percent === undefined ? '' : `（${progress.percent}%）`}
            </p>
            {phase === 'ended' && (operation?.status ?? '').trim().toLowerCase() === 'needsreview' ? (
              <p className={styles.batchHint}>
                已停止自动轮询；请按操作编号在任务中心或审计里核对实际结果，不要重发克隆。
              </p>
            ) : null}
            {phase === 'ended' &&
            operation?.clonedInstanceId !== undefined &&
            operation.clonedInstanceId !== '' ? (
              <p>
                新实例编号：<span className={styles.mono}>{operation.clonedInstanceId}</span>
              </p>
            ) : null}
          </div>
        ) : null}

        {options.phase === 'error' && phase === 'form' ? (
          <p className={styles.fieldError}>
            读取节点能力失败：{options.error}。
            <Button size="small" onClick={options.reload}>
              重试
            </Button>
          </p>
        ) : null}
      </Modal>
      {options.data && canBrowseDirectory ? (
        <DirectoryPicker
          visible={pickerOpen}
          nodeId={source.nodeId}
          nodeName={source.nodeName ?? source.nodeId}
          os={options.data.os}
          virtual={directoryRoot !== undefined}
          initialPath={pickerStart}
          onCancel={() => setPickerOpen(false)}
          onSelect={(path, generation) => {
            dirDirtyRef.current = true;
            setWorkDir(path);
            setWorkDirView('file');
            setDirectoryGeneration(generation);
            setPickerOpen(false);
          }}
        />
      ) : null}
    </>
  );
}
