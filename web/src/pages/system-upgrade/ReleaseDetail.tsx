import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Button, Progress, Tag } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconCopy,
  IconRefresh,
  IconUpload,
} from '@douyinfe/semi-icons';
import {
  NodeUploadHttpError,
  NodeUploadTicketError,
  createNodeUploadTicket,
  getRelease,
  markNodeUploaded,
  putArchiveToNode,
  type ReleaseRecord,
  type ReleaseStep,
} from '../../api/systemUpgrade';
import { ApiError } from '../../api/http';
import { formatBytes, messageOf } from '../../lib/format';
import {
  RELEASE_POLL_MS,
  canUploadStep,
  deferReleaseUploadStart,
  isTerminalReleaseStatus,
  releaseStatusMeta,
  releaseStepKindLabel,
  releaseStepStatusMeta,
  releaseSummary,
  stepDeadlineExpired,
  stepUploadPlan,
  stepSliceKind,
  stepsAwaitingUpload,
  ticketFailureScope,
} from '../../lib/releaseUpgrade';
import {
  NODE_UPLOAD_TIMEOUT_MS,
  resolveNodeUpload,
  proxyUploadIssue,
  shortId,
  uploadAbortedIssue,
  uploadHttpIssue,
  uploadNetworkIssue,
  uploadTimeoutIssue,
  type NodeUploadIssue,
} from '../../lib/systemUpgradeNode';
import { hashFileSha256, normalizeSha256 } from '../../lib/systemUpgradeHash';
import { copyWithNotice } from '../../lib/clipboard';
import type { UpgradeStepBarStatus } from '../../lib/systemUpgradeFlow';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface ReleaseDetailProps {
  confirmationId: string;
  initialRecord?: ReleaseRecord;
  /** 页面里还留着的本次完整发行包；没有时需要重新选择原包核对摘要 */
  archiveFile: File | null;
  readOnly: boolean;
  canBackToConfirm: boolean;
  /** 提交结果不明时的说明：请求可能已受理，只能按原编号核对 */
  notice?: string;
  /** 首次读到回执时通知页面，用于把原编号重新写入本地恢复记录 */
  onRecordLoaded?: (record: ReleaseRecord) => void;
  onArchiveChange?: (file: File) => void;
  onStatusChange?: (status: UpgradeStepBarStatus) => void;
  onBackToConfirm?: () => void;
  onFinish: () => void;
}

type StepUploadPhase = 'claiming' | 'uploading' | 'done' | 'issue';

interface StepUploadState {
  phase: StepUploadPhase;
  message?: string;
  title?: string;
  tone?: 'danger' | 'warning';
}

/** 全局停止的两种原因：所选文件对不上记录、会话/权限失效 */
type GlobalHaltKind = 'archive' | 'session';

interface GlobalHalt {
  kind: GlobalHaltKind;
  message: string;
}

function stepKey(step: ReleaseStep): string {
  return `${step.batchId ?? ''}:${step.nodeId}:${step.kind}`;
}

/** 直传失败的归类复用既有文案，保证两条上传路径说法一致 */
function putIssue(
  error: unknown,
  flags: { timedOut: boolean; proxy: boolean; plaintext: boolean; aborted: boolean },
): NodeUploadIssue {
  if (flags.aborted && !flags.timedOut) {
    return uploadAbortedIssue(true);
  }
  if (flags.timedOut) {
    return uploadTimeoutIssue();
  }
  if (error instanceof NodeUploadHttpError) {
    return flags.proxy
      ? proxyUploadIssue(error.status, error.reason)
      : uploadHttpIssue(error.status, error.reason, flags.plaintext);
  }
  return uploadNetworkIssue(flags.plaintext);
}

/**
 * 完整发行包的更新结果：按原确认编号只读核对，只对「未领票且未过期」的节点阶段上传原签名子包。
 * 面板由后端在所有节点完成后自动交接，本页不另发交接请求。
 */
export function ReleaseDetail({
  confirmationId,
  initialRecord,
  archiveFile,
  readOnly,
  canBackToConfirm,
  notice,
  onRecordLoaded,
  onArchiveChange,
  onStatusChange,
  onBackToConfirm,
  onFinish,
}: ReleaseDetailProps) {
  const [record, setRecord] = useState<ReleaseRecord | undefined>(initialRecord);
  const [loading, setLoading] = useState(initialRecord === undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [uploadStates, setUploadStates] = useState<Record<string, StepUploadState>>({});
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState<File | null>(archiveFile);
  const [hashPhase, setHashPhase] = useState<'idle' | 'hashing' | 'ready' | 'error'>(
    archiveFile === null ? 'idle' : 'ready',
  );
  const [hashProgress, setHashProgress] = useState(0);
  const [hashError, setHashError] = useState<string | undefined>(undefined);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const runningRef = useRef(false);
  const tokenRef = useRef(0);
  const attemptedRef = useRef<Set<string>>(new Set());
  /**
   * 全局停止原因。只有登录会话/权限失效或所选文件无法按记录切片时才停下所有目标；
   * 单个节点的上传失败只锁该节点，其它已确认且尚未领票的节点继续上传。
   */
  const [globalHalt, setGlobalHalt] = useState<GlobalHalt | null>(null);
  const globalHaltRef = useRef<GlobalHaltKind | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const hashAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const confirmationRef = useRef<HTMLSpanElement | null>(null);
  const reportedRef = useRef<string | undefined>(undefined);
  // 回调只通过 ref 读：避免父组件每次渲染换函数身份时把 load 变成一个不断变化的依赖
  const onRecordLoadedRef = useRef(onRecordLoaded);
  onRecordLoadedRef.current = onRecordLoaded;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      tokenRef.current += 1;
      uploadAbortRef.current?.abort();
      hashAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    setFile(archiveFile);
    setHashPhase(archiveFile === null ? 'idle' : 'ready');
    setHashError(undefined);
    setHashProgress(0);
    // 换成对得上的原包后，「文件无法切片」不再是停止原因
    if (archiveFile !== null && globalHaltRef.current === 'archive') {
      globalHaltRef.current = null;
      setGlobalHalt(null);
    }
  }, [archiveFile]);

  const load = useCallback(async () => {
    try {
      const next = await getRelease(confirmationId);
      if (!mountedRef.current) {
        return;
      }
      setRecord(next);
      setLoadError(undefined);
      setLoading(false);
      if (reportedRef.current !== next.id) {
        reportedRef.current = next.id;
        onRecordLoadedRef.current?.(next);
      }
    } catch (error: unknown) {
      if (!mountedRef.current) {
        return;
      }
      if (error instanceof ApiError && error.status === 404) {
        setLoadError(
          `没有该确认编号的升级记录：${confirmationId}。可能已过期或不属于当前账号；如需继续，请重新上传发行包再确认，不要重复提交原选择。`,
        );
      } else {
        setLoadError(messageOf(error));
      }
      setLoading(false);
    }
  }, [confirmationId]);

  useEffect(() => {
    if (record === undefined) {
      void load();
    }
  }, [load, record]);

  // 只按原编号轮询；终态或页面只读后停止
  const status = record?.status;
  useEffect(() => {
    if (record === undefined || status === undefined || isTerminalReleaseStatus(status)) {
      return;
    }
    const timer = window.setTimeout(() => {
      void load();
    }, RELEASE_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [load, record, status]);

  const setUploadState = useCallback((key: string, state: StepUploadState) => {
    if (!mountedRef.current) {
      return;
    }
    setUploadStates((current) => ({ ...current, [key]: state }));
  }, []);

  /** 只有会话/权限失效或公共原文件对不上才停全局；单个节点的问题不经过这里 */
  const haltAll = useCallback((kind: GlobalHaltKind, message: string) => {
    globalHaltRef.current = kind;
    if (mountedRef.current) {
      setGlobalHalt({ kind, message });
    }
  }, []);

  const runUploads = useCallback(
    async (current: ReleaseRecord, currentFile: File) => {
      if (readOnly || runningRef.current || globalHaltRef.current !== null) {
        return;
      }
      const targets = stepsAwaitingUpload(current, Date.now()).filter(
        (step) => !attemptedRef.current.has(stepKey(step)),
      );
      if (targets.length === 0) {
        return;
      }
      runningRef.current = true;
      const token = ++tokenRef.current;
      setBusy(true);
      try {
        for (const step of targets) {
          if (!mountedRef.current || token !== tokenRef.current || globalHaltRef.current !== null) {
            break;
          }
          const key = stepKey(step);
          const batchId = (step.batchId ?? '').trim();
          if (batchId === '') {
            setUploadState(key, {
              phase: 'issue',
              title: '阶段缺少批次编号',
              message: '服务端回执没有给出该节点的批次编号，页面无法领取上传票据。请按原确认编号核对。',
              tone: 'danger',
            });
            // 只锁这一步；其它节点照常上传
            attemptedRef.current.add(key);
            continue;
          }
          const plan = stepUploadPlan(current, step, currentFile);
          if (!plan.ok) {
            setUploadState(key, {
              phase: 'issue',
              title: '不能上传原签名子包',
              message: plan.reason,
              tone: 'danger',
            });
            // 所有阶段共用同一份文件：切片都对不上时继续上传没有意义，整体停下并等重新选择原包
            haltAll(
              'archive',
              '所选文件无法按本次记录取出原签名子包，已停止后续上传。请重新选择本次预检上传的完整发行包。',
            );
            break;
          }
          // 占位：同一页面内不对同一阶段发起第二次上传，失败也只按原编号核对
          attemptedRef.current.add(key);
          // 领票前复核这次启动仍属于当前这次挂载：StrictMode 的首次 setup 或页面离开后
          // 不能把票据领掉却不上传（那会让阶段停在「正在接收上传」，页面也无法重签）。
          if (!mountedRef.current || token !== tokenRef.current) {
            attemptedRef.current.delete(key);
            break;
          }
          setUploadState(key, {
            phase: 'claiming',
            message: `准备上传 ${stepSliceKind(step) === 'fileComponents' ? '文件组件组合' : '原签名子包'} ${formatBytes(plan.plan.size)}`,
          });
          let ticket;
          try {
            ticket = await createNodeUploadTicket(batchId, step.nodeId);
          } catch (error: unknown) {
            const status = error instanceof NodeUploadTicketError ? error.status : 0;
            const sessionFailed = ticketFailureScope(status) === 'session';
            setUploadState(key, {
              phase: 'issue',
              title: sessionFailed ? '登录会话或权限已失效' : '该节点领取上传票据失败',
              message: sessionFailed
                ? `${messageOf(error)} 已停止后续上传；请重新登录后按原确认编号核对，不要重复提交。`
                : `${messageOf(error)} 只影响该节点；其它尚未领票的节点会继续上传，本节点不会自动重新签票。`,
              tone: 'danger',
            });
            if (sessionFailed) {
              haltAll('session', '登录会话或权限已失效，已停止后续上传。请重新登录后按原确认编号核对。');
              break;
            }
            continue;
          }
          if (!mountedRef.current || token !== tokenRef.current) {
            break;
          }
          const transport = resolveNodeUpload(ticket, batchId, step.nodeId, window.location.protocol);
          if ('issue' in transport) {
            // 地址/混合内容问题只属于这台节点，其它节点照常尝试
            setUploadState(key, { phase: 'issue', ...transport.issue });
            continue;
          }
          const controller = new AbortController();
          uploadAbortRef.current = controller;
          let timedOut = false;
          const timer = window.setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, NODE_UPLOAD_TIMEOUT_MS);
          setUploadState(key, {
            phase: 'uploading',
            message: `${step.name} · ${formatBytes(plan.plan.size)}${plan.plan.alreadySliced ? '' : '（按区间切片）'}`,
          });
          let failure: NodeUploadIssue | null = null;
          try {
            await putArchiveToNode(transport, plan.plan.blob, controller.signal);
          } catch (error: unknown) {
            failure = putIssue(error, {
              timedOut,
              aborted: false,
              proxy: transport.mode === 'proxy',
              plaintext: transport.plaintext,
            });
          } finally {
            window.clearTimeout(timer);
            uploadAbortRef.current = null;
          }
          // 真实离开或代次已变：只按原回执核对，不再发通知写操作；
          // PUT 出错但页面仍挂载时保持原来的「通知一次」，由面板核对收到的内容。
          if (!mountedRef.current || token !== tokenRef.current) {
            break;
          }
          // 上传是否成功由面板按收到的内容核对：浏览器通知只触发核对，不是成功证据
          try {
            await markNodeUploaded(batchId, step.nodeId);
          } catch (error: unknown) {
            if (error instanceof ApiError && error.status === 401) {
              setUploadState(key, {
                phase: 'issue',
                title: '登录会话已失效',
                message: `${messageOf(error)} 已停止后续上传；请重新登录后按原确认编号核对。`,
                tone: 'danger',
              });
              haltAll('session', '登录会话已失效，已停止后续上传。请重新登录后按原确认编号核对。');
              break;
            }
            failure =
              failure ?? {
                title: '通知面板核对失败',
                message: `${messageOf(error)} 节点可能已收到内容；页面不会自动重传，请按原确认编号核对。`,
                uncertain: true,
                tone: 'warning',
              };
          }
          if (failure !== null) {
            setUploadState(key, {
              phase: 'issue',
              title: failure.title,
              message: failure.message,
              tone: failure.tone,
            });
            // 只锁这一台节点：已领票或结果不明的本目标不再重试，其它尚未领票的目标继续
            continue;
          }
          setUploadState(key, { phase: 'done', message: '已上传，等待节点核对与执行结果。' });
        }
      } finally {
        runningRef.current = false;
        if (mountedRef.current) {
          setBusy(false);
        }
        void load();
      }
    },
    [haltAll, load, readOnly, setUploadState],
  );

  const pendingUpload = useMemo(
    () => (record === undefined ? [] : stepsAwaitingUpload(record, Date.now())),
    [record],
  );

  // 有原包时自动接着上传；没有原包时由人重新选择后再触发。
  // 启动延后一拍：StrictMode 的首次 setup 会被立刻 cleanup，那次不能领票；
  // 真正离开页面时先取消未触发的启动，在途上传仍由挂载清理 abort。
  useEffect(() => {
    if (record === undefined || file === null || readOnly || globalHaltRef.current !== null) {
      return;
    }
    if (pendingUpload.length === 0) {
      return;
    }
    const deferred = deferReleaseUploadStart(
      () => {
        void runUploads(record, file);
      },
      (run) => window.setTimeout(run, 0),
      (handle) => window.clearTimeout(handle as number),
    );
    return () => deferred.cancel();
  }, [file, pendingUpload.length, readOnly, record, runUploads]);

  const summary = record === undefined ? undefined : releaseSummary(record);
  const statusMeta = record === undefined ? undefined : releaseStatusMeta(record.status);

  const stepBarStatus: UpgradeStepBarStatus = useMemo(() => {
    if (loadError !== undefined) {
      return 'warning';
    }
    if (record === undefined) {
      return 'process';
    }
    if (summary === undefined) {
      return 'process';
    }
    if (record.status === 'succeeded') {
      return 'finish';
    }
    if (record.status === 'failed') {
      return 'error';
    }
    if (record.status === 'needsReview' || summary.needsReview > 0 || summary.failed > 0) {
      return 'warning';
    }
    return 'process';
  }, [loadError, record, summary]);

  useEffect(() => {
    onStatusChange?.(stepBarStatus);
  }, [onStatusChange, stepBarStatus]);

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const picked = event.target.files?.[0] ?? null;
      event.target.value = '';
      if (picked === null || record === undefined) {
        return;
      }
      hashAbortRef.current?.abort();
      const controller = new AbortController();
      hashAbortRef.current = controller;
      setHashPhase('hashing');
      setHashProgress(0);
      setHashError(undefined);
      void hashFileSha256(
        picked,
        (progress) => {
          if (mountedRef.current && hashAbortRef.current === controller) {
            setHashProgress(progress.percent);
          }
        },
        controller.signal,
      )
        .then((digest) => {
          if (!mountedRef.current || hashAbortRef.current !== controller) {
            return;
          }
          hashAbortRef.current = null;
          if (normalizeSha256(digest) !== normalizeSha256(record.archiveSha256)) {
            setHashPhase('error');
            setHashError('所选文件的 SHA-256 与本次升级记录不一致。请重新选择本次预检上传的那份完整发行包。');
            return;
          }
          setHashPhase('ready');
          setHashProgress(100);
          setFile(picked);
          // 换了核对通过的原始发行包，之前的「文件对不上」停止原因不再成立
          globalHaltRef.current = null;
          setGlobalHalt(null);
          onArchiveChange?.(picked);
        })
        .catch((error: unknown) => {
          if (!mountedRef.current || hashAbortRef.current !== controller) {
            return;
          }
          hashAbortRef.current = null;
          if (error instanceof Error && error.name === 'AbortError') {
            return;
          }
          setHashPhase('error');
          setHashError(messageOf(error));
        });
    },
    [onArchiveChange, record],
  );

  if (record === undefined) {
    return (
      <div className={styles.stageCenter} aria-busy={loading}>
        <div className={styles.stageHead}>
          <div className={styles.stageTitleRow}>
            <span className={styles.stageTitle}>正在读取升级回执…</span>
          </div>
          <span className={`${styles.stageSub} ${pageStyles.mono}`}>{shortId(confirmationId, 12)}</span>
        </div>
        {loadError === undefined ? (
          <Progress indeterminate aria-label="正在读取升级回执" />
        ) : (
          <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
            <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
            <div className={styles.inlineAlertBody}>
              <span className={styles.inlineAlertTitle}>读取升级回执失败</span>
              <p className={styles.inlineAlertText}>{loadError}</p>
              <div className={styles.actions}>
                <Button size="small" icon={<IconRefresh />} onClick={() => void load()}>
                  重试读取
                </Button>
                <Button size="small" theme="borderless" onClick={onFinish}>
                  结束并返回
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  const countsText = [
    summary === undefined ? '' : `共 ${summary.total} 个节点阶段`,
    summary === undefined || summary.succeeded === 0 ? '' : `已完成 ${summary.succeeded}`,
    summary === undefined || summary.pendingUpload === 0 ? '' : `待上传 ${summary.pendingUpload}`,
    summary === undefined || summary.failed === 0 ? '' : `失败 ${summary.failed}`,
    summary === undefined || summary.needsReview === 0 ? '' : `待核对 ${summary.needsReview}`,
  ]
    .filter((item) => item !== '')
    .join(' · ');

  return (
    <>
      <div className={styles.resultHeader}>
        <div className={styles.resultTitleBlock}>
          <h2 className={styles.resultTitle}>更新结果</h2>
          <span className={styles.statusInline}>
            <Tag size="small" color={statusMeta?.tone ?? 'grey'}>
              {statusMeta?.label ?? '未知状态'}
            </Tag>
          </span>
        </div>
        <div className={styles.actions}>
          <Button size="small" icon={<IconRefresh />} onClick={() => void load()} disabled={busy}>
            刷新回执
          </Button>
        </div>
      </div>

      <div className={styles.factRow}>
        <span className={styles.factItem}>
          确认编号{' '}
          <span ref={confirmationRef} className={`${styles.factValue} ${pageStyles.mono}`}>
            {record.id}
          </span>
          <Button
            size="small"
            theme="borderless"
            icon={<IconCopy />}
            aria-label="复制确认编号"
            onClick={() => {
              void copyWithNotice(record.id, '确认编号', confirmationRef.current).then(setCopyNotice);
            }}
          />
        </span>
        <span className={styles.factItem}>
          发行包 <span className={`${styles.factValue} ${pageStyles.mono}`}>{shortId(record.archiveSha256, 16)}</span>
        </span>
        <span className={styles.factItem}>
          大小 <span className={styles.factValue}>{formatBytes(record.size)}</span>
        </span>
        {countsText === '' ? null : (
          <span className={styles.factItem}>
            <span className={styles.factValue}>{countsText}</span>
          </span>
        )}
      </div>
      {copyNotice === null ? null : (
        <p className={styles.targetMessage} role="status">
          {copyNotice}
        </p>
      )}

      <p className={styles.sectionHint}>{statusMeta?.description}</p>
      {notice === undefined ? null : (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="alert">
          <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>本次确认结果待核对</span>
            <p className={styles.inlineAlertText}>
              {notice} 页面已按原确认编号读取回执，不会重复提交。
            </p>
          </div>
        </div>
      )}
      {globalHalt === null ? null : (
        <div
          className={`${styles.inlineAlert} ${
            globalHalt.kind === 'session' ? styles.inlineAlertDanger : styles.inlineAlertWarning
          }`}
          role="alert"
        >
          {globalHalt.kind === 'session' ? (
            <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          ) : (
            <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
          )}
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>
              {globalHalt.kind === 'session' ? '已停止后续上传' : '已停止上传待重新选择原包'}
            </span>
            <p className={styles.inlineAlertText}>{globalHalt.message}</p>
          </div>
        </div>
      )}
      {record.message === undefined ? null : (
        <div className={styles.inlineAlert} role="status">
          <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>服务端说明</span>
            <p className={styles.inlineAlertText}>{record.message}</p>
          </div>
        </div>
      )}
      {loadError === undefined ? null : (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="status">
          <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>刷新回执失败</span>
            <p className={styles.inlineAlertText}>{loadError}</p>
            <div className={styles.actions}>
              <Button size="small" icon={<IconRefresh />} onClick={() => void load()}>
                重试读取
              </Button>
            </div>
          </div>
        </div>
      )}

      <section className={styles.sectionBlock} aria-labelledby="release-steps-title">
        <div className={styles.sectionHead}>
          <h2 id="release-steps-title" className={styles.sectionTitle}>
            节点阶段
          </h2>
          <span className={styles.sectionHint}>
            普通插件 → 文件组件组合 → 面板；任一失败即停，已成功的项保留结果。
          </span>
        </div>
        {record.steps.length === 0 ? (
          <p className={styles.sectionHint}>本次只更新面板程序，没有节点阶段。</p>
        ) : (
          <ul className={styles.targetList} aria-label="逐节点阶段回执">
            {record.steps.map((step) => {
              const key = stepKey(step);
              const upload = uploadStates[key];
              const meta = releaseStepStatusMeta(step.status);
              const expired = stepDeadlineExpired(step, Date.now());
              return (
                <li key={`${step.kind}:${step.nodeId}`} className={styles.targetItem}>
                  <div className={styles.targetHead}>
                    <span className={styles.targetNameGroup}>
                      <span className={styles.targetName}>{step.name}</span>
                      <Tag size="small" color="grey">
                        {releaseStepKindLabel(step.kind)}
                      </Tag>
                      {step.componentIds.length === 0 ? null : (
                        <span className={`${styles.componentCode} ${pageStyles.mono}`}>
                          {step.componentIds.join('、')}
                        </span>
                      )}
                    </span>
                    <span className={styles.statusInline}>
                      <Tag size="small" color={meta.tone}>
                        {meta.label}
                      </Tag>
                    </span>
                  </div>
                  <p className={styles.targetMessage}>
                    节点 <span className={pageStyles.mono}>{step.nodeId}</span>
                    {step.batchId === undefined ? null : (
                      <>
                        {' · '}批次 <span className={pageStyles.mono}>{step.batchId}</span>
                      </>
                    )}
                    {step.applyTaskId === undefined ? null : (
                      <>
                        {' · '}任务 <span className={pageStyles.mono}>{String(step.applyTaskId)}</span>
                      </>
                    )}
                  </p>
                  {step.message === undefined ? null : (
                    <p className={styles.targetMessage}>{step.message}</p>
                  )}
                  {expired && step.status.trim().toLowerCase() === 'pending' ? (
                    <p className={`${styles.targetMessage} ${styles.targetMessageDanger}`}>
                      该阶段的上传时限已过，需要重新预检后再确认；页面不会重传。
                    </p>
                  ) : null}
                  {upload === undefined ? (
                    canUploadStep(step, Date.now()) ? (
                      <p className={styles.targetMessage}>
                        {readOnly
                          ? '当前页面为只读（面板升级不可用），本页不会上传。请到可使用升级入口的环境处理。'
                          : file === null
                            ? '需要重新选择本次完整发行包后才会开始上传。'
                            : '等待本页上传原签名子包。'}
                      </p>
                    ) : null
                  ) : upload.phase === 'claiming' || upload.phase === 'uploading' ? (
                    <div className={styles.progressBlock}>
                      <div className={styles.progressMeta}>
                        <span>{upload.phase === 'claiming' ? '正在领取上传票据…' : '正在上传原签名子包…'}</span>
                        <span className={pageStyles.mono}>{step.name}</span>
                      </div>
                      <Progress
                        indeterminate
                        aria-label={`正在向 ${step.name} 上传原签名子包`}
                      />
                      {upload.message === undefined ? null : (
                        <p className={styles.targetMessage}>{upload.message}</p>
                      )}
                    </div>
                  ) : upload.phase === 'issue' ? (
                    <div
                      className={`${styles.inlineAlert} ${
                        upload.tone === 'warning' ? styles.inlineAlertWarning : styles.inlineAlertDanger
                      }`}
                      role="alert"
                    >
                      {upload.tone === 'warning' ? (
                        <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
                      ) : (
                        <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
                      )}
                      <div className={styles.inlineAlertBody}>
                        <span className={styles.inlineAlertTitle}>
                          {upload.title ?? '上传未完成'}
                        </span>
                        <p className={styles.inlineAlertText}>{upload.message}</p>
                      </div>
                    </div>
                  ) : (
                    <p className={styles.targetMessage}>{upload.message ?? '已上传，等待结果。'}</p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className={styles.sectionBlock} aria-labelledby="release-panel-step-title">
        <div className={styles.sectionHead}>
          <h2 id="release-panel-step-title" className={styles.sectionTitle}>
            面板程序
          </h2>
        </div>
        {record.panel === undefined ? (
          <p className={styles.sectionHint}>
            {readOnly
              ? '面板交接未在本页显示。'
              : '等待所有节点阶段成功或确证无需升级后，面板会自动交接并重启；本页不另发交接请求。'}
          </p>
        ) : (
          <div className={styles.targetList}>
            <div className={styles.targetItem}>
              <div className={styles.targetHead}>
                <span className={styles.targetNameGroup}>
                  <span className={styles.targetName}>
                    面板程序 <span className={`${styles.componentCode} ${pageStyles.mono}`}>{record.panel.version}</span>
                  </span>
                </span>
                <span className={styles.statusInline}>
                  <Tag size="small" color={releaseStepStatusMeta(record.panel.status).tone}>
                    {releaseStepStatusMeta(record.panel.status).label}
                  </Tag>
                </span>
              </div>
              {record.panel.message === undefined ? null : (
                <p className={styles.targetMessage}>{record.panel.message}</p>
              )}
            </div>
          </div>
        )}
      </section>

      {pendingUpload.length === 0 || file !== null || readOnly ? null : (
        <div className={styles.fileResumeBox}>
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>还需要原发行包才能继续上传</span>
            <p className={styles.inlineAlertText}>
              页面刷新后不再保留文件。请重新选择本次预检上传的那份完整发行包，
              核对 SHA-256 一致后页面会按原编号继续上传尚未领票的阶段；不会重新提交确认。
            </p>
          </div>
          {hashPhase === 'hashing' ? (
            <div className={styles.progressBlock}>
              <div className={styles.progressMeta}>
                <span>正在核对所选文件的 SHA-256…</span>
                <span className={pageStyles.mono}>{hashProgress}%</span>
              </div>
              <Progress percent={hashProgress} showInfo={false} aria-label="本地摘要计算进度" />
            </div>
          ) : (
            <div className={styles.actions}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,.tar.gz,.tgz,.tar"
                hidden
                tabIndex={-1}
                onChange={handleFileChange}
                aria-label="重新选择本次完整发行包"
              />
              <Button
                icon={<IconUpload />}
                onClick={() => fileInputRef.current?.click()}
              >
                重新选择本次发行包
              </Button>
            </div>
          )}
          {hashPhase === 'error' && hashError !== undefined ? (
            <p className={`${styles.targetMessage} ${styles.targetMessageDanger}`}>{hashError}</p>
          ) : null}
        </div>
      )}

      <div className={styles.stepFooter}>
        <span className={styles.footerHint}>
          单个节点上传失败只影响该节点，其它尚未领票的节点会继续；页面不会重发确认、重新签票或重传已领票的上传。
        </span>
        <div className={styles.footerRight}>
          {canBackToConfirm && onBackToConfirm !== undefined ? (
            <Button onClick={onBackToConfirm} disabled={busy}>
              返回确认
            </Button>
          ) : null}
          <Button type="primary" onClick={onFinish}>
            完成
          </Button>
        </div>
      </div>
    </>
  );
}
