import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Progress,
  Select,
  Skeleton,
  TabPane,
  Tabs,
  Tag,
} from '@douyinfe/semi-ui';
import {
  IconArchive,
  IconClock,
  IconDelete,
  IconDownload,
  IconRefresh,
} from '@douyinfe/semi-icons';
import { ApiError } from '../../../../api/http';
import {
  directoryBackupsApi,
  type DirectoryBackupCreateInput,
  type DirectoryBackupEntry,
  type DirectoryBackupOperation,
  type DirectoryBackupOptions,
} from '../../../../api/instanceBackups';
import { InlineNotice } from '../../../../components/InlineNotice';
import { messageOf } from '../../../../lib/format';
import { createRequestId } from '../../model';
import { resolveTransferUrl } from '../files/model';
import saves from '../saves/saves.module.css';
import styles from './directoryBackups.module.css';
import {
  backupSourceMeta,
  backupStateMeta,
  buildDirectoryBackupCreateInput,
  directoryBackupCreateBlocker,
  directoryBackupModes,
  directoryBackupQuotaFull,
  directoryBackupQuotaPercent,
  directoryBackupQuotaText,
  formatBackupSize,
  formatBackupTime,
  isBackupOperationActive,
  mergeBackupOperations,
  operationStatusMeta,
  readBackupOperation,
  readableBackupEntries,
  type DirectoryBackupMode,
} from './model';

export interface DirectoryBackupsDialogProps {
  visible?: boolean;
  instanceId: string;
  instanceName?: string;
  close: () => void;
  schedule: () => void;
}

interface Feedback {
  tone: 'info' | 'success' | 'warning' | 'danger';
  title: string;
  text: string;
}

type PendingRequest =
  | {
      kind: 'create';
      requestId: string;
      label: string;
      payload: DirectoryBackupCreateInput;
    }
  | {
      kind: 'delete';
      requestId: string;
      label: string;
      backupId: string;
      version: number;
    };

function operationFeedback(op: DirectoryBackupOperation, action: string): Feedback {
  const id = op.id ?? '未返回';
  const message = typeof op.message === 'string' ? op.message.trim() : '';
  if (op.status === 'succeeded') {
    return {
      tone: 'success',
      title: `${action}已完成`,
      text: `操作 ${id} 已成功完成${message === '' ? '。' : `：${message}`}`,
    };
  }
  if (op.status === 'failed') {
    return {
      tone: 'danger',
      title: `${action}失败`,
      text: `操作 ${id}：${message === '' ? '后端未返回失败原因；请按原操作编号核对后再决定下一步。' : message}`,
    };
  }
  if (op.status === 'canceled') {
    return {
      tone: 'warning',
      title: `${action}已取消`,
      text: `操作 ${id}${message === '' ? '。' : `：${message}`}`,
    };
  }
  if (op.status === 'needsReview') {
    return {
      tone: 'warning',
      title: `${action}结果待核查`,
      text: `操作 ${id} 需要核对，页面已停止自动刷新；请查看原操作并使用「提请核对」或「重新查询」，不会自动重发操作。${message === '' ? '' : ` ${message}`}`,
    };
  }
  if (isBackupOperationActive(op.status)) {
    return {
      tone: 'info',
      title: `${action}已受理`,
      text: `操作 ${id} 正在处理中，页面会按原操作编号查询状态。`,
    };
  }
  return {
    tone: 'info',
    title: `${action}状态：${operationStatusMeta(op.status).label}`,
    text: `已取得操作 ${id} 的状态，请以页面显示的回执为准。${message === '' ? '' : ` ${message}`}`,
  };
}

export function DirectoryBackupsDialog({
  visible = true,
  instanceId,
  instanceName,
  close,
  schedule,
}: DirectoryBackupsDialogProps) {
  const api = useMemo(() => directoryBackupsApi(instanceId), [instanceId]);
  const [options, setOptions] = useState<DirectoryBackupOptions>();
  const [backups, setBackups] = useState<DirectoryBackupEntry[]>();
  const [loadErrors, setLoadErrors] = useState<{ options?: string; backups?: string }>({});
  const [loading, setLoading] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [mode, setMode] = useState<DirectoryBackupMode>('stopped');
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [pendingRequest, setPendingRequest] = useState<PendingRequest | null>(null);
  const [operations, setOperations] = useState<DirectoryBackupOperation[]>([]);
  const [activeTab, setActiveTab] = useState('backups');
  const [queryId, setQueryId] = useState('');
  const [queryError, setQueryError] = useState('');
  const [pollError, setPollError] = useState('');
  const mountedRef = useRef(true);
  const operationsRef = useRef<DirectoryBackupOperation[]>([]);
  operationsRef.current = operations;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!visible) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadErrors({});
    void Promise.allSettled([api.options(), api.list()]).then(([optionResult, listResult]) => {
      if (cancelled || !mountedRef.current) {
        return;
      }
      const nextErrors: { options?: string; backups?: string } = {};
      if (optionResult.status === 'fulfilled' && optionResult.value && typeof optionResult.value === 'object') {
        setOptions(optionResult.value);
      } else {
        setOptions(undefined);
        nextErrors.options =
          optionResult.status === 'rejected'
            ? messageOf(optionResult.reason)
            : '接口未返回备份选项。';
      }
      if (listResult.status === 'fulfilled' && Array.isArray(listResult.value?.backups)) {
        setBackups(readableBackupEntries(listResult.value.backups));
      } else {
        nextErrors.backups =
          listResult.status === 'rejected'
            ? messageOf(listResult.reason)
            : '接口未返回备份历史。';
      }
      setLoadErrors(nextErrors);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [visible, api, reloadKey]);

  useEffect(() => {
    const available = directoryBackupModes(options);
    if (available.length > 0 && !available.some((item) => item.value === mode)) {
      setMode(available[0].value);
    }
  }, [options, mode]);

  const activeOps = operations.filter((item) => isBackupOperationActive(item.status));
  const liveOps = operations.filter(
    (item) => isBackupOperationActive(item.status) || item.status === 'needsReview',
  );
  const activeKey = activeOps.map((item) => item.id ?? '').join('|');
  const modeOptions = directoryBackupModes(options);
  const directories = Array.isArray(options?.backupDirectories)
    ? options.backupDirectories.filter((item) => typeof item === 'string' && item.trim() !== '')
    : [];
  const quotaFull = directoryBackupQuotaFull(options);
  const quotaPercent = directoryBackupQuotaPercent(options);
  const quotaText = directoryBackupQuotaText(options);
  const createBlocker = directoryBackupCreateBlocker(options, {
    mode,
    loading,
    active: activeOps.length > 0,
    pending: pendingRequest !== null,
  });
  const createDisabled = busy !== null || createBlocker !== undefined;
  const warningBlocker =
    options !== undefined &&
    createBlocker !== undefined &&
    !loading &&
    activeOps.length === 0 &&
    pendingRequest === null
      ? createBlocker
      : undefined;
  const inputsDisabled =
    busy !== null ||
    loading ||
    pendingRequest !== null ||
    activeOps.length > 0 ||
    options?.supported !== true;
  const removeDisabled =
    busy !== null || loading || pendingRequest !== null || activeOps.length > 0;
  const scheduleDisabled = options?.supported !== true || options?.kind !== 'directories';

  useEffect(() => {
    if (!visible || activeKey === '') {
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      const targets = operationsRef.current.filter((item) =>
        isBackupOperationActive(item.status),
      );
      if (cancelled || targets.length === 0) {
        return;
      }
      const results = await Promise.allSettled(
        targets.map((item) =>
          api.operation(item.id ?? '', { silent: true }),
        ),
      );
      if (cancelled || !mountedRef.current) {
        return;
      }
      let failed = 0;
      const updated: DirectoryBackupOperation[] = [];
      const terminal: DirectoryBackupOperation[] = [];
      results.forEach((result, index) => {
        const target = targets[index];
        if (result.status === 'rejected') {
          failed += 1;
          return;
        }
        const op = readBackupOperation(result.value);
        if (!op || op.id !== target.id) {
          failed += 1;
          return;
        }
        updated.push(op);
        if (!isBackupOperationActive(op.status)) {
          terminal.push(op);
        }
      });
      if (updated.length > 0) {
        setOperations((previous) => mergeBackupOperations(previous, updated));
      }
      if (failed > 0) {
        setPollError(
          `自动核对 ${failed} 项原操作状态失败；操作编号仍保留，不会重发备份。页面会继续按原操作编号查询。`,
        );
      } else {
        setPollError('');
      }
      if (terminal.length > 0) {
        setFeedback(operationFeedback(terminal[0], '原操作'));
        setReloadKey((value) => value + 1);
        return;
      }
      timer = window.setTimeout(tick, failed > 0 ? 5000 : 2200);
    };
    timer = window.setTimeout(() => void tick(), 2200);
    return () => {
      cancelled = true;
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
    };
  }, [visible, activeKey, api]);

  const requestReload = () => {
    if (busy === null) {
      setReloadKey((value) => value + 1);
    }
  };

  const runMutation = async (
    request: PendingRequest,
    send: () => Promise<DirectoryBackupOperation>,
  ) => {
    if (busy !== null) {
      return;
    }
    setBusy(request.kind === 'create' ? 'create' : `delete:${request.backupId}`);
    setFeedback(null);
    try {
      const raw = await send();
      if (!mountedRef.current) {
        return;
      }
      const op = readBackupOperation(raw);
      if (!op) {
        setPendingRequest(request);
        setFeedback({
          tone: 'warning',
          title: '未取得操作编号',
          text: `${request.label}请求已发出，但接口没有返回可核验的操作编号。原请求号 ${request.requestId} 保持不变；请按原请求号查询或重试原请求，结果未确认前不会另建操作。`,
        });
        return;
      }
      setPendingRequest(null);
      setOperations((previous) => mergeBackupOperations(previous, [op]));
      if (!isBackupOperationActive(op.status)) {
        setReloadKey((value) => value + 1);
      }
      setFeedback(operationFeedback(op, request.label));
      if (request.kind === 'create') {
        setName('');
        setNote('');
      }
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      const retryable = error instanceof ApiError && error.retryable;
      if (retryable) {
        setPendingRequest(request);
        setFeedback({
          tone: 'warning',
          title: `${request.label}结果未确认`,
          text: `${messageOf(error)}。原请求号 ${request.requestId} 保持不变；可「按原请求号查询」或「重试原请求」，不会另建新操作。`,
        });
      } else {
        setPendingRequest(null);
        setFeedback({
          tone: 'danger',
          title: `${request.label}未成功`,
          text: `${messageOf(error)}。请按错误原因核对后再决定是否重新操作。`,
        });
        setReloadKey((value) => value + 1);
      }
    } finally {
      if (mountedRef.current) {
        setBusy(null);
      }
    }
  };

  const createBackup = async () => {
    if (busy !== null) {
      return;
    }
    if (createBlocker !== undefined) {
      setFeedback({ tone: 'warning', title: '暂时不能创建备份', text: createBlocker });
      return;
    }
    const requestId = createRequestId();
    const payload = buildDirectoryBackupCreateInput(options, mode, requestId, name, note);
    if (!payload) {
      setFeedback({
        tone: 'danger',
        title: '无法提交备份',
        text: '未取得有效的预设修订、授权代次或目录定义，请刷新后重试。',
      });
      return;
    }
    const request: PendingRequest = {
      kind: 'create',
      requestId,
      label: '创建备份',
      payload,
    };
    await runMutation(request, () => api.create(payload));
  };

  const retryPendingRequest = async () => {
    if (pendingRequest === null || busy !== null) {
      return;
    }
    const pending = pendingRequest;
    if (pending.kind === 'create') {
      await runMutation(pending, () => api.create(pending.payload));
    } else {
      await runMutation(pending, () =>
        api.remove(pending.backupId, { requestId: pending.requestId, version: pending.version }),
      );
    }
  };

  const lookupPendingRequest = async () => {
    if (pendingRequest === null || busy !== null) {
      return;
    }
    const pending = pendingRequest;
    setBusy('pending-query');
    setFeedback(null);
    try {
      const result = await api.operationsByRequest(pending.requestId);
      if (!mountedRef.current) {
        return;
      }
      const incoming = (Array.isArray(result?.operations) ? result.operations : [])
        .map((item) => readBackupOperation(item))
        .filter((item): item is DirectoryBackupOperation => item !== undefined);
      if (incoming.length === 0) {
        setFeedback({
          tone: 'warning',
          title: '尚未查到原请求',
          text: `尚未查到请求号 ${pending.requestId} 对应的操作，结果仍未确认。可稍后再次查询或重试原请求，结果确认前不会另建新操作。`,
        });
        return;
      }
      setOperations((previous) => mergeBackupOperations(previous, incoming));
      setPendingRequest(null);
      setReloadKey((value) => value + 1);
      setFeedback({
        tone: 'info',
        title: '已找到原请求的操作',
        text: `已按原请求号 ${pending.requestId} 找回 ${incoming.length} 条操作回执；请以下方原操作状态为准。`,
      });
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      setFeedback({
        tone: 'warning',
        title: '查询原请求未完成',
        text: `${messageOf(error)}。原请求号 ${pending.requestId} 保持不变；可重试查询或重试原请求，不要另建操作。`,
      });
    } finally {
      if (mountedRef.current) {
        setBusy(null);
      }
    }
  };

  const deleteBackup = async (entry: DirectoryBackupEntry) => {
    if (busy !== null || removeDisabled) {
      return;
    }
    if (!Number.isSafeInteger(entry.version)) {
      setFeedback({
        tone: 'danger',
        title: '无法删除备份',
        text: `备份「${entry.name || entry.id}」没有返回可核对的版本，请刷新后重试。`,
      });
      return;
    }
    const requestId = createRequestId();
    const request: PendingRequest = {
      kind: 'delete',
      requestId,
      label: `删除备份「${entry.name || entry.id}」`,
      backupId: entry.id,
      version: entry.version,
    };
    await runMutation(request, () =>
      api.remove(entry.id, { requestId, version: entry.version }),
    );
  };

  const downloadBackup = async (entry: DirectoryBackupEntry) => {
    if (busy !== null) {
      return;
    }
    setBusy(`download:${entry.id}`);
    setFeedback(null);
    try {
      const ticket = await api.download(entry.id);
      if (!mountedRef.current) {
        return;
      }
      if (
        !ticket ||
        typeof ticket.id !== 'string' ||
        ticket.id === '' ||
        typeof ticket.url !== 'string' ||
        ticket.url === ''
      ) {
        throw new Error('下载票据缺少传输编号或地址');
      }
      const target = resolveTransferUrl(ticket.url, {
        instanceId,
        transferId: ticket.id,
      });
      const anchor = document.createElement('a');
      anchor.href = target.url;
      anchor.referrerPolicy = 'no-referrer';
      anchor.rel = 'noreferrer';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setFeedback({
        tone: 'success',
        title: '已发起下载',
        text: `已向浏览器发起备份「${entry.name || entry.id}」的 ZIP 下载。请确认文件下载完成后再手动安装；面板不会自动替换当前目录。`,
      });
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      setFeedback({
        tone: 'danger',
        title: '下载备份未开始',
        text: `备份「${entry.name || entry.id}」：${messageOf(error)}。`,
      });
    } finally {
      if (mountedRef.current) {
        setBusy(null);
      }
    }
  };

  const updateOperationFromAction = async (
    operationId: string,
    action: 'cancel' | 'recheck',
  ) => {
    if (busy !== null) {
      return;
    }
    setBusy(`${action}:${operationId}`);
    setFeedback(null);
    try {
      const raw = action === 'cancel' ? await api.cancel(operationId) : await api.recheck(operationId);
      if (!mountedRef.current) {
        return;
      }
      const op = readBackupOperation(raw);
      if (!op || op.id !== operationId) {
        throw new Error('回执缺少操作编号或与本次操作不一致，未记录该结果');
      }
      setOperations((previous) => mergeBackupOperations(previous, [op]));
      if (!isBackupOperationActive(op.status)) {
        setReloadKey((value) => value + 1);
      }
      setFeedback(operationFeedback(op, action === 'cancel' ? '取消操作' : '提请核对'));
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      setFeedback({
        tone: action === 'cancel' ? 'danger' : 'warning',
        title: action === 'cancel' ? '取消原操作未确认' : '提请核对未完成',
        text: `操作 ${operationId}：${messageOf(error)}。原操作编号仍保留；请重新查询，不会重发备份。`,
      });
    } finally {
      if (mountedRef.current) {
        setBusy(null);
      }
    }
  };

  const requeryOperation = async (operationId: string) => {
    if (busy !== null) {
      return;
    }
    setBusy(`query:${operationId}`);
    setFeedback(null);
    try {
      const raw = await api.operation(operationId, { silent: true });
      if (!mountedRef.current) {
        return;
      }
      const op = readBackupOperation(raw);
      if (!op || op.id !== operationId) {
        throw new Error('回执缺少操作编号或与查询的编号不一致');
      }
      setOperations((previous) => mergeBackupOperations(previous, [op]));
      if (!isBackupOperationActive(op.status)) {
        setReloadKey((value) => value + 1);
      }
      setFeedback(operationFeedback(op, '查询原操作'));
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      setFeedback({
        tone: 'danger',
        title: '查询原操作未完成',
        text: `操作 ${operationId}：${messageOf(error)}。编号仍保留，可稍后重试查询；不会重发备份。`,
      });
    } finally {
      if (mountedRef.current) {
        setBusy(null);
      }
    }
  };

  const lookupOperationFromInput = async () => {
    const operationId = queryId.trim();
    if (operationId === '') {
      setQueryError('请输入要查询的操作编号。');
      return;
    }
    if (busy !== null) {
      return;
    }
    setBusy('query-input');
    setQueryError('');
    setFeedback(null);
    try {
      const raw = await api.operation(operationId, { silent: true });
      if (!mountedRef.current) {
        return;
      }
      const op = readBackupOperation(raw);
      if (!op || op.id !== operationId) {
        throw new Error('回执缺少操作编号或与查询的编号不一致');
      }
      setOperations((previous) => mergeBackupOperations(previous, [op]));
      if (!isBackupOperationActive(op.status)) {
        setReloadKey((value) => value + 1);
      }
      setFeedback(operationFeedback(op, '查询原操作'));
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      setQueryError(`查询操作 ${operationId} 未完成：${messageOf(error)}。可核对编号后重试，不会重发备份。`);
    } finally {
      if (mountedRef.current) {
        setBusy(null);
      }
    }
  };

  const renderOperationCard = (op: DirectoryBackupOperation) => {
    if (!op.id) {
      return null;
    }
    const status = operationStatusMeta(op.status);
    const message = typeof op.message === 'string' ? op.message.trim() : '';
    const backupResult = op.backupResult ? operationStatusMeta(op.backupResult) : undefined;
    return (
      <div key={op.id} className={saves.opCard}>
        <div className={saves.opHead}>
          <div className={saves.opSummary}>
            <Tag size="small" type="light" color={status.tone}>
              {status.label}
            </Tag>
            {message !== '' ? (
              <span className={saves.opMessage}>{message}</span>
            ) : op.status === 'failed' ? (
              <span className={saves.opMessage}>后端未返回失败原因。</span>
            ) : null}
            {backupResult ? (
              <span className={saves.meta}>备份结果：{backupResult.label}</span>
            ) : null}
            {op.resume ? <span className={saves.meta}>复开：{op.resume}</span> : null}
          </div>
          <span className={saves.idChip} title="操作编号">
            {op.id}
          </span>
        </div>
        <div className={saves.opActions}>
          {isBackupOperationActive(op.status) ? (
            <Button
              size="small"
              theme="light"
              type="warning"
              disabled={busy !== null}
              loading={busy === `cancel:${op.id}`}
              aria-label={`取消原操作 ${op.id}`}
              onClick={() => void updateOperationFromAction(op.id!, 'cancel')}
            >
              取消操作
            </Button>
          ) : null}
          <Button
            size="small"
            icon={<IconRefresh />}
            disabled={busy !== null}
            loading={busy === `query:${op.id}`}
            aria-label={`重新查询原操作 ${op.id}`}
            onClick={() => void requeryOperation(op.id!)}
          >
            重新查询
          </Button>
          {op.status === 'needsReview' ? (
            <Button
              size="small"
              theme="light"
              type="primary"
              disabled={busy !== null}
              loading={busy === `recheck:${op.id}`}
              aria-label={`提请核对原操作 ${op.id}`}
              onClick={() => void updateOperationFromAction(op.id!, 'recheck')}
            >
              提请核对
            </Button>
          ) : null}
        </div>
      </div>
    );
  };

  const loadingInitial = options === undefined && backups === undefined && loading;
  const footerMeta =
    backups !== undefined
      ? `共 ${backups.length} 份备份${
          activeOps.length > 0 ? ` · ${activeOps.length} 项操作进行中` : ''
        }${pendingRequest !== null ? ' · 1 个请求待核对' : ''}`
      : loading
        ? '正在读取备份信息…'
        : '备份历史未读取';

  return (
    <Modal
      visible={visible}
      centered
      title={
        <div className={saves.modalTitleRow}>
          <span>{instanceName ? `游戏备份：${instanceName}` : '游戏备份'}</span>
          <Tag size="small" type="light" color="blue">
            目录备份
          </Tag>
        </div>
      }
      width="min(880px, 95vw)"
      maskClosable={false}
      onCancel={close}
      afterClose={() => {
        setFeedback(null);
        setQueryError('');
        setPollError('');
      }}
      footer={
        <div className={saves.dialogFooter}>
          <span className={saves.footerMeta} role="status" aria-live="polite">
            {footerMeta}
          </span>
          <div className={saves.footerActions}>
            <Button
              icon={<IconRefresh />}
              loading={loading && backups !== undefined}
              disabled={busy !== null || loading}
              onClick={requestReload}
            >
              刷新
            </Button>
            <Button theme="solid" type="primary" onClick={close}>
              关闭
            </Button>
          </div>
        </div>
      }
    >
      <div className={saves.panel}>
        {loadErrors.options ? (
          <div role="alert">
            <InlineNotice
              type="danger"
              title="未能读取备份选项"
              description={`${loadErrors.options}。创建和定时备份入口已停用，可点「刷新」重试。`}
            />
          </div>
        ) : null}

        {feedback ? (
          <div role={feedback.tone === 'danger' ? 'alert' : 'status'}>
            <InlineNotice
              type={feedback.tone}
              title={feedback.title}
              description={feedback.text}
              onClose={() => setFeedback(null)}
            />
          </div>
        ) : null}

        {pendingRequest ? (
          <>
            <InlineNotice
              type="warning"
              title="有原请求结果尚未确认"
              description={`${pendingRequest.label} · 原请求号 ${pendingRequest.requestId}。结果未确认前不会另建新操作。`}
            />
            <div className={styles.pendingActions}>
              <Button
                size="small"
                theme="light"
                type="primary"
                loading={busy === 'pending-query'}
                disabled={busy !== null && busy !== 'pending-query'}
                onClick={() => void lookupPendingRequest()}
              >
                按原请求号查询
              </Button>
              <Button size="small" disabled={busy !== null} onClick={() => void retryPendingRequest()}>
                重试原请求
              </Button>
            </div>
          </>
        ) : null}

        {pollError ? (
          <InlineNotice type="warning" title="自动核对原操作未完成" description={pollError} />
        ) : null}

        {loadingInitial ? (
          <div className={saves.loadingBox} aria-busy="true">
            <Skeleton.Paragraph rows={4} />
            <span className={saves.meta}>正在读取备份选项与历史…</span>
          </div>
        ) : (
          <>
            {options?.kind === 'minecraft' ? (
              <InlineNotice
                type="info"
                title="当前实例已绑定 Minecraft 存档"
                description="这里只保留历史目录备份，列表不会重复展示 MC 存档；创建与定时备份请使用「存档管理」。"
              />
            ) : null}
            {options && options.kind !== 'minecraft' ? (
              <section className={saves.worldCard} aria-label="目录备份与手动操作">
                  <div className={saves.worldHead}>
                    <div className={saves.worldIdentity}>
                      <span className={saves.worldIcon} aria-hidden="true">
                        <IconArchive />
                      </span>
                      <h3 className={saves.worldTitle}>目录备份</h3>
                      <Tag size="small" type="light" color={options.supported === true ? 'green' : 'grey'}>
                        {options.supported === true ? '可创建' : '不可创建'}
                      </Tag>
                    </div>
                    <div className={saves.worldTools}>
                      <Button
                        size="small"
                        icon={<IconClock />}
                        disabled={busy !== null || scheduleDisabled}
                        onClick={schedule}
                      >
                        定时备份
                      </Button>
                    </div>
                  </div>

                  <div className={saves.factGrid}>
                    <div className={saves.factCell}>
                      <span className={saves.factLabel}>备份目录</span>
                      {directories.length > 0 ? (
                        <span className={saves.factValue} title={directories.join('\n')}>
                          {directories.length === 1 ? (
                            <span className={saves.mono}>{directories[0]}</span>
                          ) : (
                            `${directories.length} 个目录`
                          )}
                        </span>
                      ) : (
                        <span className={saves.factValue}>未返回目录</span>
                      )}
                      {directories.length > 1 ? (
                        <span className={saves.factSub}>
                          {directories.map((item) => (
                            <span key={item} className={styles.directoryPath}>
                              {item}
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span className={saves.factSub}>相对实例工作目录</span>
                      )}
                    </div>
                    <div className={saves.factCell}>
                      <div className={saves.quotaHead}>
                        <span className={saves.factLabel}>手动备份容量</span>
                        <Tag size="small" type="light" color={quotaFull ? 'amber' : 'green'}>
                          {quotaText}
                        </Tag>
                      </div>
                      {quotaPercent === undefined ? (
                        <span className={saves.factSub}>未返回可用额度</span>
                      ) : (
                        <Progress
                          className={saves.quotaBar}
                          percent={quotaPercent}
                          showInfo={false}
                          stroke={quotaFull ? 'var(--semi-color-warning)' : 'var(--semi-color-primary)'}
                          aria-label="手动备份容量占用"
                          aria-valuetext={`已使用 ${quotaText}`}
                        />
                      )}
                    </div>
                    <div className={saves.factCell}>
                      <span className={saves.factLabel}>预设修订</span>
                      <span className={saves.factValue}>
                        {options.presetId && options.presetRevision !== undefined
                          ? `${options.presetId} · 修订 ${options.presetRevision}`
                          : '未返回'}
                      </span>
                      <span className={saves.factSub}>备份按当前预设修订和目录定义创建</span>
                    </div>
                  </div>

                  <div className={saves.actionBar}>
                    <Select
                      className={saves.modeSelect}
                      aria-label="备份方式"
                      value={mode}
                      optionList={modeOptions}
                      disabled={inputsDisabled || modeOptions.length === 0}
                      onChange={(value) => setMode(String(value) as DirectoryBackupMode)}
                    />
                    <div className={styles.optionalFields}>
                      <Input
                        value={name}
                        placeholder="备份名称（可选）"
                        aria-label="备份名称（可选）"
                        disabled={inputsDisabled}
                        onChange={setName}
                      />
                      <Input
                        value={note}
                        placeholder="备注（可选）"
                        aria-label="备注（可选）"
                        disabled={inputsDisabled}
                        onChange={setNote}
                      />
                    </div>
                    <div className={saves.actionButtons}>
                      <Button
                        theme="solid"
                        type="primary"
                        icon={<IconArchive />}
                        disabled={createDisabled}
                        loading={busy === 'create'}
                        onClick={() => void createBackup()}
                      >
                        立即备份
                      </Button>
                    </div>
                  </div>

                  {modeOptions.length > 0 && mode === 'stopAndResume' ? (
                    <InlineNotice
                      type="warning"
                      title="备份后会尝试复开"
                      description="该方式会先正常停止实例，打包完成后尝试恢复运行。打包期间服务不可用；如果打包失败、结果待核查或节点中断，实例可能保持停服，需要手动核对并启动。"
                    />
                  ) : null}
                  {warningBlocker ? (
                    <InlineNotice type="warning" title="暂时不能创建手动备份" description={warningBlocker} />
                  ) : null}
              </section>
            ) : null}

            {liveOps.length > 0 ? (
              <section className={saves.liveOpSection} aria-label="进行中或待处理操作">
                <div className={saves.liveOpHeader}>
                  <span>进行中 / 待处理操作（{liveOps.length}）</span>
                  <Button size="small" theme="borderless" onClick={() => setActiveTab('operations')}>
                    查看全部记录
                  </Button>
                </div>
                {liveOps.map(renderOperationCard)}
              </section>
            ) : null}

            <Tabs
              className={saves.tabs}
              type="line"
              size="small"
              activeKey={activeTab}
              keepDOM={false}
              onChange={(key) => setActiveTab(key)}
            >
              <TabPane
                itemKey="backups"
                tab={
                  <span className={saves.tabLabel}>
                    <span>备份历史</span>
                    <Tag size="small" type="light" color="grey">
                      {backups?.length ?? 0}
                    </Tag>
                  </span>
                }
              >
                {loadErrors.backups ? (
                  <div role="alert">
                    <InlineNotice
                      type="danger"
                      title="未能读取备份历史"
                      description={`${loadErrors.backups}。${
                        backups !== undefined ? '下方保留上一次成功读取的列表；' : ''
                      }可点「刷新」重试。`}
                    />
                  </div>
                ) : null}
                {backups === undefined ? (
                  loadErrors.backups ? null : (
                    <div className={saves.loadingBox} aria-busy="true">
                      <Skeleton.Paragraph rows={3} />
                      <span className={saves.meta}>正在读取备份历史…</span>
                    </div>
                  )
                ) : backups.length === 0 ? (
                  <div className={saves.emptyWrap}>
                    <Empty
                      title="暂无目录备份"
                      description="选择备份方式后点击「立即备份」生成第一份 ZIP。下载后的备份包需要手动安装，面板不会自动恢复目录。"
                    />
                  </div>
                ) : (
                  <div className={saves.scrollList}>
                    {backups.map((entry) => {
                      const state = backupStateMeta(entry.state);
                      const source = backupSourceMeta(entry.source);
                      return (
                        <div key={entry.id} className={saves.saveCard}>
                          <div className={saves.saveMain}>
                            <div className={saves.saveTitleRow}>
                              <Tag size="small" type="light" color={source.tone}>
                                {source.label}
                              </Tag>
                              <strong className={saves.saveName}>{entry.name || '未命名备份'}</strong>
                              <Tag size="small" type="light" color={state.tone}>
                                {state.label}
                              </Tag>
                            </div>
                            <div className={saves.saveMeta}>
                              <span>{formatBackupTime(entry.createdAt)}</span>
                              <span>·</span>
                              <span>{formatBackupSize(entry.sizeBytes)}</span>
                              <span>·</span>
                              <span>备份编号 {entry.id}</span>
                            </div>
                            {entry.note ? <p className={saves.saveNote}>{entry.note}</p> : null}
                            {entry.sha256 ? (
                              <div className={saves.saveMeta}>
                                <span>SHA-256</span>
                                <span className={saves.idChip} title={entry.sha256}>
                                  {entry.sha256}
                                </span>
                              </div>
                            ) : null}
                          </div>
                          <div className={saves.saveActions}>
                            <Button
                              size="small"
                              icon={<IconDownload />}
                              disabled={busy !== null || entry.state !== 'ready'}
                              loading={busy === `download:${entry.id}`}
                              onClick={() => void downloadBackup(entry)}
                            >
                              下载备份
                            </Button>
                            <Popconfirm
                              disabled={removeDisabled}
                              zIndex={1150}
                              title="确认删除目录备份？"
                              content={`将删除备份「${entry.name || entry.id}」及其节点上的 ZIP 包，不会改动当前游戏目录。删除后无法恢复该备份包。`}
                              okText="删除"
                              okType="danger"
                              cancelButtonProps={{ autoFocus: true }}
                              onConfirm={() => {
                                void deleteBackup(entry);
                              }}
                            >
                              <Button
                                size="small"
                                type="danger"
                                icon={<IconDelete />}
                                disabled={removeDisabled}
                                loading={busy === `delete:${entry.id}`}
                              >
                                删除
                              </Button>
                            </Popconfirm>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                <p className={saves.meta}>
                  下载得到的是备份 ZIP，不自动安装，面板也不提供通用原位恢复；请自行解压到目标目录后再启动或由维护流程处理。
                </p>
              </TabPane>

              <TabPane
                itemKey="operations"
                tab={
                  <span className={saves.tabLabel}>
                    <span>操作记录</span>
                    <Tag
                      size="small"
                      type="light"
                      color={activeOps.length > 0 ? 'blue' : 'grey'}
                    >
                      {operations.length}
                    </Tag>
                  </span>
                }
              >
                <div className={styles.queryRow}>
                  <Input
                    className={styles.queryInput}
                    value={queryId}
                    placeholder="输入原操作编号"
                    aria-label="要查询的原操作编号"
                    showClear
                    disabled={busy !== null}
                    onChange={(value) => {
                      setQueryId(value);
                      if (queryError !== '') {
                        setQueryError('');
                      }
                    }}
                    onClear={() => setQueryId('')}
                    onEnterPress={() => void lookupOperationFromInput()}
                  />
                  <Button
                    icon={<IconRefresh />}
                    loading={busy === 'query-input'}
                    disabled={busy !== null || queryId.trim() === ''}
                    onClick={() => void lookupOperationFromInput()}
                  >
                    查询原操作
                  </Button>
                </div>
                {queryError ? (
                  <div role="alert">
                    <InlineNotice type="danger" description={queryError} />
                  </div>
                ) : null}
                {operations.length === 0 ? (
                  <div className={saves.emptyWrap}>
                    <Empty
                      title="暂无已知操作记录"
                      description="发起手动备份或删除后会按原操作编号显示状态；也可在上方输入历史操作编号查询。这里只查询原操作，不会自动重发备份。"
                    />
                  </div>
                ) : (
                  <div className={saves.scrollList}>
                    {operations.map(renderOperationCard)}
                  </div>
                )}
              </TabPane>
            </Tabs>
          </>
        )}
      </div>
    </Modal>
  );
}
