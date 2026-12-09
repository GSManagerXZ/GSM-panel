import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Banner, Button, Descriptions, Empty, Progress, Skeleton, Tag, Typography } from '@douyinfe/semi-ui';
import { IconClose, IconRefresh, IconUpload } from '@douyinfe/semi-icons';
import {
  NodeUploadHttpError,
  NodeUploadTicketError,
  createNodeUploadTicket,
  getNodeApplication,
  markNodeUploaded,
  putArchiveToNode,
  type NodeApplicationBatch,
  type NodeUploadTicket,
} from '../../api/systemUpgrade';
import { useNodeApplicationPolling } from '../../hooks/useNodeApplicationPolling';
import { formatBytes, formatUtc, messageOf } from '../../lib/format';
import { verifyFileSha256 } from '../../lib/systemUpgradeHash';
import {
  FILE_COMPONENTS_ID,
  NODE_UPLOAD_TIMEOUT_MS,
  inspectTicketTransport,
  nodeBatchCountsText,
  nodeBatchSummary,
  nodeComponentLabel,
  nodeTargetStatusMeta,
  sameNodeBatch,
  shortId,
  uploadAbortedIssue,
  uploadHttpIssue,
  uploadMixedContentIssue,
  uploadNetworkIssue,
  uploadTimeoutIssue,
  type NodeUploadIssue,
} from '../../lib/systemUpgradeNode';
import { textOr } from '../../lib/systemUpgrade';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

type RunPhase = 'idle' | 'checking' | 'ticket' | 'uploading' | 'notifying' | 'stopping';

interface NodeBatchDetailProps {
  batchId: string;
  initialBatch?: NodeApplicationBatch;
  expectedComponentId?: string;
  autoStart: boolean;
  inspectionId?: string;
  inspectionFile: File | null;
  inspectionArchiveSha256?: string;
  onClose: () => void;
  onBatchChanged: () => void;
  onAutoStartHandled: () => void;
  /** 直传进行中时由页面禁用切换批次，避免误中止浏览器传输 */
  onRunActiveChange: (active: boolean) => void;
}

/** 同一文档内同一批次只允许一个直传循环，避免 StrictMode 或重挂载重复签票 */
const ACTIVE_RUNS = new Set<string>();

function withoutPeriod(value: string): string {
  return value.trim().replace(/[。！？.!?]+$/u, '');
}

function ticketIssue(error: unknown): NodeUploadIssue {
  if (error instanceof NodeUploadTicketError) {
    if (error.status === 404) {
      return {
        title: '批次或节点不存在',
        message: `${error.message}。本次没有开始直传；请刷新回执核对，不会自动重新签票。`,
        uncertain: false,
        tone: 'danger',
      };
    }
    if (error.status === 409) {
      return {
        title: '节点当前无法领取上传票据',
        message: `${error.message}。节点可能已有票据、策略已变化或状态已推进；请刷新回执核对，页面不会自动重新签票或重传。`,
        uncertain: true,
        tone: 'warning',
      };
    }
    if (error.outcome === 'uncertain') {
      return {
        title: '领取直传票据结果未知',
        message: `${error.message}。票据可能已经签发；请先刷新回执核对，页面不会自动重新签票。`,
        uncertain: true,
        tone: 'warning',
      };
    }
    return {
      title: '领取直传票据失败',
      message: `${error.message}。本次没有开始直传；请刷新回执核对，页面不会自动重新签票。`,
      uncertain: false,
      tone: 'danger',
    };
  }
  return {
    title: '领取直传票据失败',
    message: `${messageOf(error)}。票据可能已经签发；请刷新回执核对，页面不会自动重新签票。`,
    uncertain: true,
    tone: 'warning',
  };
}

function putIssue(
  error: unknown,
  context: { timedOut: boolean; aborted: boolean; plaintext: boolean },
): NodeUploadIssue {
  if (error instanceof NodeUploadHttpError) {
    return uploadHttpIssue(error.status, error.reason, context.plaintext);
  }
  if (context.timedOut) {
    return uploadTimeoutIssue();
  }
  if (context.aborted || (error instanceof Error && error.name === 'AbortError')) {
    return uploadAbortedIssue();
  }
  return uploadNetworkIssue(context.plaintext);
}

function withNodeIssue(
  issue: NodeUploadIssue,
  node: { nodeId: string; name: string },
): NodeUploadIssue {
  const label = textOr(node.name, node.nodeId);
  return { ...issue, message: `节点 ${label}（${node.nodeId}）：${issue.message}` };
}

function uploadedIssue(error: unknown): NodeUploadIssue {
  return {
    title: '通知面板核对传输结束失败',
    message: `${messageOf(error)}。文件可能已到达节点，但面板还没有确认存档；请刷新回执核对。页面不会自动重传、重新签票或重发写请求。`,
    uncertain: true,
    tone: 'warning',
  };
}

function runPhaseText(phase: RunPhase, nodeLabel: string | undefined): string {
  switch (phase) {
    case 'checking':
      return '正在核对批次与本地文件…';
    case 'ticket':
      return `正在为 ${nodeLabel ?? '节点'} 领取一次性直传票据…`;
    case 'uploading':
      return `正在直传 ${nodeLabel ?? '节点'}…`;
    case 'notifying':
      return '正在让面板核对节点已收到的内容…';
    case 'stopping':
      return '正在停止直传并核对已收到的内容…';
    default:
      return '';
  }
}

/**
 * 单个节点操作批次的持久回执与浏览器直传。
 * PUT 只使用票据地址一次；成功或失败都只通知一次 /uploaded，让服务端核对存档，
 * 不把浏览器通知当成成功证据，也不自动重传或重新签票。
 */
export function NodeBatchDetail({
  batchId,
  initialBatch,
  expectedComponentId,
  autoStart,
  inspectionId,
  inspectionFile,
  inspectionArchiveSha256,
  onClose,
  onBatchChanged,
  onAutoStartHandled,
  onRunActiveChange,
}: NodeBatchDetailProps) {
  const polling = useNodeApplicationPolling(batchId, true);
  const reloadPolling = polling.reload;
  const [batch, setBatch] = useState<NodeApplicationBatch | undefined>(initialBatch);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileState, setFileState] = useState<'idle' | 'hashing' | 'ready' | 'error'>('idle');
  const [hashProgress, setHashProgress] = useState(0);
  const [fileError, setFileError] = useState<string | null>(null);
  const [runActive, setRunActive] = useState(false);
  const [runNodeId, setRunNodeId] = useState<string | undefined>(undefined);
  const [runPhase, setRunPhase] = useState<RunPhase>('idle');
  const [runIssue, setRunIssue] = useState<NodeUploadIssue | null>(null);
  const [runNotice, setRunNotice] = useState<string | null>(null);
  const [plaintext, setPlaintext] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const hashAbortRef = useRef<AbortController | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const runTokenRef = useRef(0);
  const runActiveRef = useRef(false);
  const stopRequestedRef = useRef(false);
  const mountedRef = useRef(true);
  const autoStartDoneRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hashAbortRef.current?.abort();
      stopRequestedRef.current = true;
      runTokenRef.current += 1;
      uploadAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (polling.data !== undefined && !runActiveRef.current && polling.data.componentId === expectedComponentId) {
      setBatch((current) => current === undefined || sameNodeBatch(current, polling.data!) ? polling.data : current);
    }
  }, [polling.data, expectedComponentId]);

  useEffect(() => {
    if (batch !== undefined && nodeBatchSummary(batch.targets).good) {
      setRunIssue(null);
    }
  }, [batch]);

  const trustedFile = useMemo(() => {
    if (batch === undefined || inspectionFile === null) {
      return null;
    }
    if (batch.inspectionId !== inspectionId || inspectionFile.size !== batch.size) {
      return null;
    }
    if (
      inspectionArchiveSha256 !== undefined &&
      inspectionArchiveSha256.trim().toLowerCase() !== batch.archiveSha256.toLowerCase()
    ) {
      return null;
    }
    return inspectionFile;
  }, [batch, inspectionFile, inspectionId, inspectionArchiveSha256]);

  const manualFile = fileState === 'ready' ? selectedFile : null;
  const resolvedFile = manualFile ?? trustedFile;

  const receiptMismatch = polling.data !== undefined && (polling.data.componentId !== expectedComponentId || (batch !== undefined && !sameNodeBatch(batch, polling.data)));
  const targets = batch?.targets ?? [];
  const pendingUnsigned = targets.filter(
    (target) => target.status === 'pending' && (target.uploadId ?? '').trim() === '',
  );
  const pendingTicketed = targets.filter(
    (target) => target.status === 'pending' && (target.uploadId ?? '').trim() !== '',
  );
  const uploadingTargets = targets.filter((target) => target.status === 'uploading');
  const summary = batch === undefined ? undefined : nodeBatchSummary(targets);
  const countsText = batch === undefined ? '' : nodeBatchCountsText(targets);
  const waitingUpload = pendingUnsigned.length > 0;

  const runNode = runNodeId === undefined ? undefined : targets.find((target) => target.nodeId === runNodeId);
  const runNodeLabel =
    runNode === undefined
      ? runNodeId
      : `${textOr(runNode.name, runNode.nodeId)}（${runNode.nodeId}）`;
  const phaseText = runPhaseText(runPhase, runNodeLabel);

  const cancelHash = useCallback(() => {
    hashAbortRef.current?.abort();
    hashAbortRef.current = null;
    setFileState('idle');
    setHashProgress(0);
    setFileError(null);
    setSelectedFile(null);
  }, []);

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0] ?? null;
      event.target.value = '';
      if (file === null || batch === undefined) {
        return;
      }
      hashAbortRef.current?.abort();
      setSelectedFile(file);
      setFileError(null);
      setRunIssue(null);
      setRunNotice(null);

      if (file.size !== batch.size) {
        setFileState('error');
        setFileError(
          `文件大小 ${formatBytes(file.size)} 与批次记录的整包大小 ${formatBytes(batch.size)} 不一致，未计算摘要，也不会开始上传。请重新选择预检时使用的同一文件。`,
        );
        return;
      }

      const controller = new AbortController();
      hashAbortRef.current = controller;
      setFileState('hashing');
      setHashProgress(0);
      const activeBatch = batch;
      void verifyFileSha256(
        file,
        activeBatch.archiveSha256,
        (progress) => {
          if (mountedRef.current && hashAbortRef.current === controller) {
            setHashProgress(progress.percent);
          }
        },
        controller.signal,
      )
        .then((result) => {
          if (!mountedRef.current || controller.signal.aborted) {
            return;
          }
          if (!result.matches) {
            setFileState('error');
            setFileError(
              `本地文件 SHA-256 与批次记录不一致，未上传。期望 ${activeBatch.archiveSha256}，实际 ${result.digest}。请重新选择预检时使用的同一文件。`,
            );
            return;
          }
          setFileState('ready');
          setHashProgress(100);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || !mountedRef.current) {
            return;
          }
          setFileState('error');
          setFileError(`${messageOf(error)} 文件没有被上传；请重新选择文件。`);
        })
        .finally(() => {
          if (hashAbortRef.current === controller) {
            hashAbortRef.current = null;
          }
        });
    },
    [batch],
  );

  const stopUploads = useCallback(() => {
    if (!runActiveRef.current) {
      return;
    }
    stopRequestedRef.current = true;
    if (mountedRef.current) {
      setRunPhase('stopping');
    }
    uploadAbortRef.current?.abort();
  }, []);

  const startUploads = useCallback(async () => {
    if (resolvedFile === null || receiptMismatch || runActiveRef.current || ACTIVE_RUNS.has(batchId)) {
      return;
    }
    ACTIVE_RUNS.add(batchId);
    runActiveRef.current = true;
    stopRequestedRef.current = false;
    const token = ++runTokenRef.current;
    onRunActiveChange(true);
    if (mountedRef.current) {
      setRunActive(true);
      setRunIssue(null);
      setRunNotice(null);
      setPlaintext(false);
      setRunPhase('checking');
      setRunNodeId(undefined);
    }

    let working: NodeApplicationBatch;
    try {
      working = await getNodeApplication(batchId);
    } catch (error) {
      if (mountedRef.current) {
        setRunIssue({
          title: '读取批次失败',
          message: `${messageOf(error)}。本次没有开始直传；请刷新回执后重试。`,
          uncertain: true,
          tone: 'warning',
        });
      }
      ACTIVE_RUNS.delete(batchId);
      runActiveRef.current = false;
      onRunActiveChange(false);
      if (mountedRef.current) {
        setRunActive(false);
        setRunPhase('idle');
        setRunNodeId(undefined);
      }
      return;
    }
    if (
      batch === undefined ||
      working.id !== batchId ||
      working.componentId !== expectedComponentId ||
      !sameNodeBatch(working, batch) ||
      working.size !== resolvedFile.size
    ) {
      if (mountedRef.current) {
        setRunIssue({
          title: '批次或本地文件不一致',
          message:
            '刷新后的批次身份、节点操作、摘要或大小与当前记录不一致，未开始直传。请收起回执并核对批次及发行包；页面不会上传不匹配的文件。',
          uncertain: false,
          tone: 'danger',
        });
        setRunActive(false);
        setRunPhase('idle');
        setRunNodeId(undefined);
      }
      ACTIVE_RUNS.delete(batchId);
      runActiveRef.current = false;
      onRunActiveChange(false);
      return;
    }
    if (mountedRef.current) {
      setBatch(working);
    }

    const attempted = new Set<string>();
    let sentAny = false;
    try {
      for (;;) {
        if (token !== runTokenRef.current) {
          break;
        }
        if (stopRequestedRef.current) {
          if (mountedRef.current) {
            setRunIssue(uploadAbortedIssue(sentAny));
          }
          break;
        }
        const next = working.targets.find(
          (target) =>
            target.status === 'pending' &&
            (target.uploadId ?? '').trim() === '' &&
            !attempted.has(target.nodeId),
        );
        if (next === undefined) {
          break;
        }
        attempted.add(next.nodeId);
        if (mountedRef.current) {
          setRunNodeId(next.nodeId);
          setRunPhase('ticket');
        }

        let ticket: NodeUploadTicket;
        try {
          ticket = await createNodeUploadTicket(batchId, next.nodeId);
        } catch (error) {
          if (mountedRef.current) {
            setRunIssue(withNodeIssue(ticketIssue(error), next));
          }
          break;
        }
        if (token !== runTokenRef.current) {
          break;
        }
        if (stopRequestedRef.current) {
          if (mountedRef.current) {
            setRunIssue(withNodeIssue(uploadAbortedIssue(sentAny), next));
          }
          break;
        }

        const transport = inspectTicketTransport(ticket.url, window.location.protocol);
        if ('error' in transport) {
          if (mountedRef.current) {
            setRunIssue(
              withNodeIssue(
                {
                  title: '直传地址不可用',
                  message: transport.error,
                  uncertain: false,
                  tone: 'danger',
                },
                next,
              ),
            );
          }
          break;
        }
        if (transport.mixedContent) {
          if (mountedRef.current) {
            setRunIssue(withNodeIssue(uploadMixedContentIssue(), next));
          }
          break;
        }
        if (mountedRef.current) {
          setPlaintext(transport.plaintext);
          setRunPhase('uploading');
        }

        const controller = new AbortController();
        uploadAbortRef.current = controller;
        let timedOut = false;
        const timer = window.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, NODE_UPLOAD_TIMEOUT_MS);
        let putFailed = false;
        let failure: NodeUploadIssue | null = null;
        sentAny = true;
        try {
          await putArchiveToNode(ticket.url, resolvedFile, controller.signal);
        } catch (error) {
          putFailed = true;
          failure = withNodeIssue(
            putIssue(error, {
              timedOut,
              aborted: stopRequestedRef.current,
              plaintext: transport.plaintext,
            }),
            next,
          );
          if (mountedRef.current) {
            setRunIssue(failure);
            setRunPhase('notifying');
          }
          // 只通知一次：用于确认一次丢失的 PUT 回执；服务端会自行查封存
          try {
            const updated = await markNodeUploaded(batchId, next.nodeId);
            if (!sameNodeBatch(working, updated)) throw new Error('节点回执的批次身份、组件或节点操作不一致');
            working = updated;
            if (mountedRef.current) {
              setBatch(updated);
            }
          } catch (notifyError: unknown) {
            if (mountedRef.current && failure !== null) {
              setRunIssue({
                ...failure,
                message: `${failure.message} 另外，通知面板核对传输结束时也失败：${messageOf(notifyError)}`,
              });
            }
          }
        } finally {
          window.clearTimeout(timer);
          uploadAbortRef.current = null;
        }
        if (putFailed) {
          break;
        }
        if (token !== runTokenRef.current) {
          break;
        }
        if (mountedRef.current) {
          setRunPhase('notifying');
        }
        try {
          const updated = await markNodeUploaded(batchId, next.nodeId);
          if (!sameNodeBatch(working, updated)) throw new Error('节点回执的批次身份、组件或节点操作不一致');
          working = updated;
          if (mountedRef.current) {
            setBatch(updated);
          }
        } catch (error) {
          if (mountedRef.current) {
            setRunIssue(withNodeIssue(uploadedIssue(error), next));
          }
          break;
        }
        if (mountedRef.current) {
          setRunPhase('checking');
        }
      }

      if (token === runTokenRef.current) {
        const remaining = working.targets.filter(
          (target) => target.status === 'pending' && (target.uploadId ?? '').trim() === '',
        );
        if (mountedRef.current && remaining.length === 0 && attempted.size > 0) {
          setRunNotice('已提交所有尚未领票的节点；最终结果以批次回执为准。');
        } else if (mountedRef.current && remaining.length > 0 && attempted.size > 0) {
          setRunNotice(
            `本轮已处理 ${attempted.size} 台，仍有 ${remaining.length} 台等待上传；请刷新回执后继续。`,
          );
        }
      }
    } finally {
      ACTIVE_RUNS.delete(batchId);
      runActiveRef.current = false;
      if (mountedRef.current) {
        setRunActive(false);
        setRunPhase('idle');
        setRunNodeId(undefined);
      }
      onRunActiveChange(false);
      onBatchChanged();
      if (mountedRef.current) {
        reloadPolling();
      }
    }
  }, [batch, batchId, expectedComponentId, onBatchChanged, onRunActiveChange, receiptMismatch, reloadPolling, resolvedFile]);

  useEffect(() => {
    if (!autoStart || autoStartDoneRef.current) {
      return;
    }
    if (batch === undefined || resolvedFile === null || fileState === 'hashing') {
      return;
    }
    autoStartDoneRef.current = true;
    onAutoStartHandled();
    if (pendingUnsigned.length === 0) {
      return;
    }
    void startUploads();
  }, [
    autoStart,
    batch,
    fileState,
    onAutoStartHandled,
    pendingUnsigned.length,
    resolvedFile,
    startUploads,
  ]);

  const pollingBanner = (() => {
    if (receiptMismatch) {
      return <Banner type="danger" fullMode={false} bordered icon={null} closeIcon={null} title="批次身份或节点意图不一致" description="服务端回执与当前批次记录不一致，已停止使用该回执。请收起后在批次列表核对服务端记录；不会自动领票或上传。" />;
    }
    if (polling.failureKind === 'missing') {
      return (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="没有找到这个批次"
          description="面板没有返回该批次编号，可能已被清理、已过期，或不属于当前账号。请刷新回执，或收起后查看批次列表；页面不会自动重建批次或重传。"
        />
      );
    }
    if (polling.failureKind === 'auth') {
      return (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="登录状态已失效"
          description="请重新登录后按原批次编号核对；页面不会自动重传或重新签票。"
        />
      );
    }
    if (polling.failureKind === 'forbidden') {
      return (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="当前账号无法读取这个批次"
          description="只有创建该批次的超级管理员可以查询。请使用原账号核对；页面不会自动重传或重新签票。"
        />
      );
    }
    if (polling.error === undefined) {
      return null;
    }
    const pendingDisconnect = summary?.active === true;
    return (
      <Banner
        type={pendingDisconnect ? 'warning' : 'danger'}
        fullMode={false}
        bordered
        icon={null}
        closeIcon={null}
        title={
          polling.exhausted
            ? '已停止自动刷新回执'
            : pendingDisconnect
              ? '刷新批次回执失败'
              : '读取批次回执失败'
        }
        description={
          polling.exhausted
            ? `${withoutPeriod(polling.error)}。已连续失败 ${polling.failures} 次，页面不再自动重试；请手动刷新，或到任务中心核对。`
            : `${withoutPeriod(polling.error)}。页面会按间隔继续重试。${pendingDisconnect ? '批次可能仍在处理中。' : ''}`
        }
      />
    );
  })();

  if (receiptMismatch) {
    return <section className={styles.panel}>{pollingBanner}<Button onClick={onClose}>收起回执</Button></section>;
  }

  if (batch === undefined) {
    return (
      <section className={styles.panel} aria-labelledby="node-batch-loading-title" aria-busy={polling.phase === 'loading'}>
        <div className={styles.panelHead}>
          <div className={styles.headText}>
            <Typography.Title
              heading={5}
              component="h2"
              id="node-batch-loading-title"
              className={styles.panelTitle}
            >
              节点操作批次
            </Typography.Title>
            <p className={styles.panelMeta}>
              批次编号 <span className={pageStyles.mono}>{batchId}</span>
            </p>
          </div>
          <Tag color="grey">{polling.failureKind === 'missing' ? '未找到' : '读取中'}</Tag>
        </div>
        {pollingBanner}
        {polling.failureKind === 'missing' || polling.error !== undefined ? null : (
          <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
        )}
        <div className={styles.actions}>
          <Button icon={<IconRefresh />} onClick={reloadPolling} loading={polling.phase === 'loading'}>
            刷新回执
          </Button>
          <Button theme="borderless" icon={<IconClose />} onClick={onClose}>
            收起
          </Button>
        </div>
      </section>
    );
  }

  const facts = [
    { key: '目标组件', value: <span className={pageStyles.wrapAny}>{nodeComponentLabel(batch.componentId)}</span> },
    {
      key: '批次编号',
      value: <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>{batch.id}</span>,
    },
    {
      key: '预检编号',
      value: <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>{batch.inspectionId}</span>,
    },
    {
      key: '创建时间（UTC）',
      value: <span className={pageStyles.mono}>{formatUtc(batch.createdAt)}</span>,
    },
    {
      key: '整包大小',
      value: <span className={pageStyles.mono}>{formatBytes(batch.size)}</span>,
    },
    {
      key: '整包 SHA-256',
      value: (
        <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`} title={batch.archiveSha256}>
          {batch.archiveSha256}
        </span>
      ),
    },
    {
      key: '节点数量',
      value: <span className={pageStyles.mono}>{batch.targets.length} 台</span>,
    },
  ];

  const fileSource = manualFile === null ? '预检所选文件' : '本地摘要已核对';

  return (
    <section
      className={styles.panel}
      aria-labelledby="node-batch-title"
      aria-busy={polling.phase === 'loading' || runActive}
    >
      <div className={styles.panelHead}>
        <div className={styles.headText}>
          <Typography.Title heading={5} component="h2" id="node-batch-title" className={styles.panelTitle}>
            节点操作批次
          </Typography.Title>
          <p className={styles.panelMeta}>
            批次编号 <span className={pageStyles.mono}>{shortId(batch.id, 18)}</span>
            {' · 创建于 '}
            <span className={pageStyles.mono}>{formatUtc(batch.createdAt)}</span>
          </p>
        </div>
        <Tag color={summary?.tone ?? 'grey'}>{summary?.label ?? '读取中'}</Tag>
      </div>

      <span className={styles.srOnly} aria-live="polite">
        {summary === undefined ? '' : `批次状态：${summary.label}；${countsText}`}
      </span>

      {pollingBanner}

      <Descriptions align="left" data={facts} />
      {batch.componentId === FILE_COMPONENTS_ID ? (
        <p className={styles.note}>组合实际应用时会短暂重启原 Agent 管理服务，连接和文件操作暂时中断；两项均无需更新时不重启。保留授权，不更换 Agent 本体，不停止游戏、Runner 或容器。结果以原批次回执为准。</p>
      ) : null}

      {runActive ? (
        <div className={styles.uploadBlock}>
          <div className={styles.progressMeta}>
            <span aria-live="polite">{phaseText}</span>
            {runNodeLabel === undefined ? null : (
              <span className={pageStyles.mono}>{runNodeLabel}</span>
            )}
          </div>
          <Progress indeterminate aria-label="节点直传进行中" />
          <p className={styles.note}>
            浏览器直传不提供逐字节进度；请保持页面打开。离开页面会中止浏览器传输，已受理的节点任务不受影响。
          </p>
          {plaintext ? (
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="本次直传使用 HTTP 明文"
              description="包内容会在网络中明文传输。请确认节点与浏览器之间的网络可信；页面不会降级或改走面板代理。"
            />
          ) : null}
          <div className={styles.actions}>
            <Button onClick={stopUploads} disabled={runPhase === 'stopping'}>
              停止直传
            </Button>
          </div>
        </div>
      ) : waitingUpload ? (
        <div className={styles.uploadBlock}>
          {pendingTicketed.length > 0 || uploadingTargets.length > 0 ? (
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="部分节点已经领票或正在直传"
              description={`${pendingTicketed.length + uploadingTargets.length} 台节点已领票或处于直传中，只能刷新回执核对；页面不会自动重传、重新签票或重新派发写请求。`}
            />
          ) : null}

          {resolvedFile === null ? (
            <>
              <div className={styles.pickerRow}>
                <input
                  ref={fileInputRef}
                  type="file"
                  name="node-archive"
                  hidden
                  tabIndex={-1}
                  aria-label="选择与节点操作批次一致的发行包"
                  onChange={handleFileChange}
                  disabled={fileState === 'hashing'}
                />
                <Button
                  icon={<IconUpload />}
                  disabled={fileState === 'hashing'}
                  onClick={() => fileInputRef.current?.click()}
                >
                  选择发行包继续
                </Button>
                <span className={styles.pickerHint}>
                  {selectedFile === null
                    ? '尚未选择文件'
                    : `${selectedFile.name} · ${formatBytes(selectedFile.size)}`}
                </span>
              </div>
              {fileState === 'hashing' ? (
                <div className={styles.progressBlock}>
                  <div className={styles.progressMeta}>
                    <span>正在本地计算 SHA-256…</span>
                    <span className={pageStyles.mono}>{hashProgress}%</span>
                  </div>
                  <Progress
                    percent={hashProgress}
                    stroke="var(--semi-color-primary)"
                    showInfo={false}
                    aria-label="本地文件摘要计算进度"
                    aria-valuetext={`${hashProgress}%`}
                  />
                  <div className={styles.actions}>
                    <Button onClick={cancelHash}>取消计算</Button>
                  </div>
                </div>
              ) : null}
              {fileError === null ? null : (
                <Banner
                  type="danger"
                  fullMode={false}
                  bordered
                  icon={null}
                  closeIcon={null}
                  title="文件校验未通过"
                  description={fileError}
                />
              )}
              <p className={styles.note}>
                需要选择与批次记录的大小、整包 SHA-256 都一致的发行包。摘要只在本浏览器计算，普通 HTTP 页面也可用，文件不会上传到面板；刷新页面后必须重新选择。
              </p>
            </>
          ) : (
            <>
              <div className={styles.fileSummary}>
                <IconUpload className={styles.fileIcon} aria-hidden="true" />
                <div className={styles.fileText}>
                  <span className={styles.fileName} title={resolvedFile.name}>
                    {resolvedFile.name}
                  </span>
                  <span className={styles.fileMeta}>
                    {formatBytes(resolvedFile.size)} · {fileSource}
                  </span>
                </div>
                {manualFile === null ? null : (
                  <Button
                    theme="borderless"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={runActive}
                  >
                    重新选择
                  </Button>
                )}
              </div>
              <input
                ref={fileInputRef}
                type="file"
                name="node-archive"
                hidden
                tabIndex={-1}
                aria-label="选择与节点操作批次一致的发行包"
                onChange={handleFileChange}
              />
              <div className={styles.actions}>
                <Button type="primary" icon={<IconUpload />} onClick={() => void startUploads()}>
                  继续上传未领票节点
                </Button>
              </div>
              <p className={styles.note}>
                只为尚未领票的 {pendingUnsigned.length} 台节点领票并直传；已领票的节点不会重传或重新签票。
              </p>
            </>
          )}
        </div>
      ) : pendingTicketed.length > 0 || uploadingTargets.length > 0 ? (
        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="已领票的节点只能刷新核对"
          description={`${pendingTicketed.length + uploadingTargets.length} 台节点已领票或正在直传，没有可继续领票的节点。请刷新回执核对；页面不会自动重传或重新签票。`}
        />
      ) : null}

      {runNotice === null || runIssue !== null ? null : (
        <Banner
          type={summary?.good === true ? 'success' : 'info'}
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title={summary?.good === true ? '批次内节点均已完成' : '本轮直传已结束'}
          description={runNotice}
        />
      )}

      {runIssue === null ? null : (
        <Banner
          type={runIssue.tone}
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title={runIssue.title}
          description={`${runIssue.message}${runIssue.uncertain ? ' 当前结果不确定，请按批次编号刷新核对。' : ''}`}
        />
      )}

      <section className={styles.subSection} aria-labelledby="node-batch-targets-title">
        <div className={styles.subHead}>
          <Typography.Title
            heading={6}
            component="h3"
            id="node-batch-targets-title"
            className={styles.subTitle}
          >
            节点回执
          </Typography.Title>
          <span className={styles.metaText}>{countsText}</span>
        </div>
        {targets.length === 0 ? (
          <Empty
            title="批次没有节点回执"
            description="面板返回的批次没有 targets 项。请刷新回执；这不能当作操作成功。"
          />
        ) : (
          <ul className={styles.targetList} aria-label="节点操作回执">
            {targets.map((target, index) => {
              const meta = nodeTargetStatusMeta(target.status, target.operation);
              const ids: Array<{ label: string; value: string }> = [];
              if (target.uploadId !== undefined) {
                ids.push({ label: '上传编号', value: target.uploadId });
              }
              if (target.prepareTaskId !== undefined) {
                ids.push({ label: '准备任务', value: String(target.prepareTaskId) });
              }
              if (target.applyTaskId !== undefined) {
                ids.push({ label: '应用任务', value: String(target.applyTaskId) });
              }
              const message = textOr(target.message, meta.description);
              return (
                <li key={`${target.nodeId}:${index}`} className={styles.targetItem}>
                  <div className={styles.targetHead}>
                    <span className={styles.targetName}>{textOr(target.name, '未命名节点')}</span>
                    <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>{target.nodeId}</span>
                    <Tag size="small" color="grey">{target.operation === 'install' ? '安装' : '升级'}</Tag>
                    <Tag size="small" color={meta.tone}>
                      {meta.label}
                    </Tag>
                  </div>
                  <p
                    className={[
                      styles.targetMessage,
                      meta.tone === 'red' ? styles.targetMessageDanger : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    {message}
                  </p>
                  {ids.length === 0 ? null : (
                    <div className={styles.targetIds}>
                      {ids.map((item) => (
                        <span key={`${item.label}:${item.value}`}>
                          {item.label}{' '}
                          <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>{item.value}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <div className={styles.actions}>
        <Button icon={<IconRefresh />} onClick={reloadPolling} loading={polling.phase === 'loading'}>
          刷新回执
        </Button>
        <Button
          theme="borderless"
          icon={<IconClose />}
          onClick={onClose}
          disabled={runActive}
          title={runActive ? '直传进行中，完成或停止后可收起回执' : undefined}
        >
          收起回执
        </Button>
      </div>
      <p className={styles.note}>
        关闭页面或收起回执不会取消已受理的节点任务；浏览器直传进行中离开页面会中止传输。回执只按批次编号读取，不会自动重传、重新签票或重发写请求。
      </p>
    </section>
  );
}
