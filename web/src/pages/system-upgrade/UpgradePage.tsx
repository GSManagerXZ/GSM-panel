import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { Banner, Button, Progress, Skeleton, Tag, Typography } from '@douyinfe/semi-ui';
import {
  IconArchive,
  IconCheckList,
  IconClose,
  IconCloudUploadStroked,
  IconRefresh,
  IconShield,
  IconUpload,
  IconVersionStroked,
} from '@douyinfe/semi-icons';
import {
  InspectionUploadError,
  MAX_ARCHIVE_BYTES,
  MAX_ARCHIVE_LABEL,
  uploadInspection,
  type UploadProgress,
} from '../../api/systemUpgrade';
import { PageHeader } from '../../components/PageHeader';
import { useStatus } from '../../status/StatusProvider';
import { useInspectionPolling } from '../../hooks/useInspectionPolling';
import { formatBytes, formatUtc, messageOf } from '../../lib/format';
import {
  INSPECTION_STORED_EVENT,
  PENDING_CLEARED_EVENT,
  clearStoredInspectionId,
  clearUploadPending,
  inspectionStatusMeta,
  isActiveInspectionStatus,
  markUploadPending,
  progressPercent,
  readApplyReconciliation,
  readStoredInspectionId,
  readUploadPending,
  storeInspectionId,
  textOr,
  uploadPercent,
  type ApplyReconciliation,
} from '../../lib/systemUpgrade';
import { InspectionPreview } from './InspectionPreview';
import { NodeUpgrade } from './NodeUpgrade';
import { PanelApply } from './PanelApply';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface UploadFailure {
  title: string;
  message: string;
  retryable: boolean;
  /** 面板可能已收下这个包：不能直接重传，先去任务中心核对 */
  uncertain: boolean;
  /** 后端报告已有接收或分析在进行（409）：重进页面时不能当作可重复提交 */
  busy: boolean;
}

function readTime(updatedAt: number | undefined): string {
  return updatedAt === undefined ? '尚未读取' : `${new Date(updatedAt).toISOString().slice(11, 19)}Z`;
}

/**
 * 系统升级：上传一个发行包做只读分析，展示包清单、摘要与可升级项。
 * 页面没有执行升级、选择节点或替换文件的入口；分析在面板后台继续，
 * 刷新后按 sessionStorage 里的预检编号恢复查询，回执不确定时不会自动重传。
 */
export function UpgradePage() {
  const { status } = useStatus();
  const [selected, setSelected] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [uploadFailure, setUploadFailure] = useState<UploadFailure | null>(null);
  const [inspectionId, setInspectionId] = useState<string | undefined>(readStoredInspectionId);
  // 只有仍持有本次上传的 File 时才允许节点升级复用它；刷新或恢复旧预检时为 null
  const [inspectionFile, setInspectionFile] = useState<File | null>(null);
  const [receiptTaskId, setReceiptTaskId] = useState<number | undefined>(undefined);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [adoptedNotice, setAdoptedNotice] = useState<string | null>(null);
  // 预检记录会随面板重启失效，但已确认的升级回执是持久的：没有预检时也按本机记录继续查询
  const [resumedApply, setResumedApply] = useState<ApplyReconciliation | undefined>(readApplyReconciliation);
  const [pendingUpload, setPendingUpload] = useState<boolean>(
    () => readStoredInspectionId() === undefined && readUploadPending(),
  );
  const mountedRef = useRef(true);
  const uploadingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // SPA 换页会卸载页面，但已发出的 XHR 不能被主动中止：服务器可能已经收完整包并入队，
  // 必须让请求继续到 202 回执并先写入 sessionStorage，回来后才能按编号恢复。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 同一文档内的 sessionStorage 写入不会触发 storage 事件，所以回执与 pending 清除另发自定义事件。
  // 这里同时做一次短检查，兜底手动/其他写入路径；15 秒后停止，不无限常驻轮询。
  useEffect(() => {
    const syncRecoveryState = () => {
      if (!mountedRef.current || uploadingRef.current) {
        return;
      }
      const stored = readStoredInspectionId();
      if (stored !== undefined) {
        setInspectionId((current) => (current === undefined ? stored : current));
        setPendingUpload(false);
        setSelected(null);
        setUploadProgress(null);
        setUploadFailure(null);
        if (readUploadPending()) {
          clearUploadPending();
        }
        return;
      }
      setPendingUpload(readUploadPending());
    };

    syncRecoveryState();
    window.addEventListener(INSPECTION_STORED_EVENT, syncRecoveryState);
    window.addEventListener(PENDING_CLEARED_EVENT, syncRecoveryState);
    window.addEventListener('storage', syncRecoveryState);
    const interval = window.setInterval(syncRecoveryState, 1_000);
    const stop = window.setTimeout(() => window.clearInterval(interval), 15_000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(stop);
      window.removeEventListener(INSPECTION_STORED_EVENT, syncRecoveryState);
      window.removeEventListener(PENDING_CLEARED_EVENT, syncRecoveryState);
      window.removeEventListener('storage', syncRecoveryState);
    };
  }, []);

  const resetToPicker = useCallback(() => {
    clearStoredInspectionId();
    setInspectionId(undefined);
    setInspectionFile(null);
    setReceiptTaskId(undefined);
    setSelected(null);
    setUploading(false);
    setUploadProgress(null);
    setUploadFailure(null);
    setStaleNotice(null);
    setAdoptedNotice(null);
    // 预检失效不代表升级确认没有发生：重新读取本机对账记录，按原编号继续查回执
    setResumedApply(readApplyReconciliation());
    // 只有回执、明确未入队错误或用户确认才能清除 pending；这里只根据现有标记重新上锁
    setPendingUpload(readUploadPending());
  }, []);

  const handleNotFound = useCallback(() => {
    resetToPicker();
    setStaleNotice(
      '上一次的预检记录已失效：可能已过期，或面板在升级/分析期间重启。记录已清除，请重新选择发行包上传；若此前确认过面板升级，下方会继续按原编号读取回执，页面不会自动重传或重发确认。',
    );
  }, [resetToPicker]);

  const polling = useInspectionPolling(inspectionId, handleNotFound);
  const inspection = polling.data;
  const statusMeta = inspection === undefined ? undefined : inspectionStatusMeta(inspection.status);
  const active = inspection !== undefined && isActiveInspectionStatus(inspection.status);
  const terminalFailed = inspection?.status === 'failed' || inspection?.status === 'interrupted';
  const taskId = inspection?.taskId ?? receiptTaskId;
  const statusMessage =
    inspection === undefined
      ? ''
      : (inspection.message ?? '').trim() !== ''
        ? inspection.message
        : (statusMeta?.description ?? '');

  const submitUpload = useCallback(() => {
    if (selected === null || uploading || pendingUpload) {
      return;
    }
    // 上一次上传可能已在后台完成并写入回执：先采用它，避免重进页面后重复提交
    const stored = readStoredInspectionId();
    if (stored !== undefined) {
      clearUploadPending();
      setPendingUpload(false);
      setUploadFailure(null);
      setSelected(null);
      setInspectionFile(null);
      setUploadProgress(null);
      setStaleNotice(null);
      setAdoptedNotice('已读取本机保存的预检编号，没有重复上传。分析状态见下方。');
      setInspectionId(stored);
      return;
    }

    uploadingRef.current = true;
    const pendingToken = markUploadPending();
    setUploading(true);
    setUploadFailure(null);
    setStaleNotice(null);
    setAdoptedNotice(null);
    setUploadProgress({ loaded: 0, total: selected.size });

    uploadInspection(selected, (progress) => {
      if (mountedRef.current) {
        setUploadProgress(progress);
      }
    })
      .then((receipt) => {
        uploadingRef.current = false;
        // 始终先落本地编号：即使页面已在 SPA 换页时卸载，回执也要留下，回来才能按编号恢复
        storeInspectionId(receipt.inspectionId);
        clearUploadPending(pendingToken);
        if (!mountedRef.current) {
          return;
        }
        setPendingUpload(false);
        setReceiptTaskId(receipt.taskId);
        setInspectionId(receipt.inspectionId);
        setInspectionFile(selected);
        setUploading(false);
        setUploadProgress(null);
      })
      .catch((error: unknown) => {
        uploadingRef.current = false;
        const uncertain = error instanceof InspectionUploadError ? error.uncertain : false;
        // 本次尝试明确未入队才清除 pending；token 不匹配时不会误清新尝试的标记
        if (!uncertain) {
          clearUploadPending(pendingToken);
        }
        if (!mountedRef.current) {
          return;
        }
        setUploading(false);
        setUploadProgress(null);
        setPendingUpload(uncertain);
        if (error instanceof InspectionUploadError) {
          const busy = error.status === 409;
          setUploadFailure({
            title: busy ? '已有上传或分析在进行' : error.uncertain ? '上传结果不确定' : '上传失败',
            message: error.message,
            retryable: error.retryable,
            uncertain: error.uncertain,
            busy,
          });
          return;
        }
        setUploadFailure({
          title: '上传失败',
          message: messageOf(error),
          retryable: true,
          uncertain: false,
          busy: false,
        });
      });
  }, [selected, uploading, pendingUpload]);

  const applySelection = useCallback((file: File | null) => {
    if (file !== null && file.size > MAX_ARCHIVE_BYTES) {
      setSelected(null);
      setUploadProgress(null);
      setUploadFailure({
        title: '文件不符合要求',
        message: `文件超过 ${MAX_ARCHIVE_LABEL} 上限，未开始上传。请选择更小的发行包。`,
        retryable: false,
        uncertain: false,
        busy: false,
      });
      setStaleNotice(null);
      return;
    }
    setSelected(file);
    setUploadProgress(null);
    setUploadFailure(null);
    setStaleNotice(null);
  }, []);

  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0] ?? null;
      // 清空 input 的值，允许用户在移除后再次选择同一个文件
      event.target.value = '';
      applySelection(file);
    },
    [applySelection],
  );

  const clearSelected = useCallback(() => {
    setSelected(null);
    setUploadProgress(null);
    setUploadFailure(null);
  }, []);

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      if (!uploading) {
        setDragActive(true);
      }
    },
    [uploading],
  );

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragActive(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragActive(false);
      if (uploading) {
        return;
      }
      const file = event.dataTransfer.files?.[0] ?? null;
      if (file !== null) {
        applySelection(file);
      }
    },
    [uploading, applySelection],
  );

  const adoptStoredInspection = useCallback(() => {
    const stored = readStoredInspectionId();
    if (stored === undefined) {
      setUploadFailure((previous) =>
        previous === null
          ? previous
          : {
              ...previous,
              title: '还没有可读取的预检编号',
              message:
                '已有上传或分析可能仍在进行。请等待其完成后再点「读取已有预检编号」；页面不会自动重传。若一直读不到编号，可重新选择发行包再试。',
            },
      );
      return;
    }
    setUploadFailure(null);
    setSelected(null);
    setInspectionFile(null);
    setUploadProgress(null);
    setStaleNotice(null);
    setAdoptedNotice('已读取本机保存的预检编号，没有重复上传。分析状态见下方。');
    setInspectionId(stored);
  }, []);

  // 唯一允许清除 pending 的用户操作：明确确认已核对任务中心
  const confirmPendingReviewed = useCallback(() => {
    clearUploadPending();
    setPendingUpload(false);
    setUploadFailure(null);
    setSelected(null);
    setUploadProgress(null);
  }, []);

  const uploadPercentValue =
    uploadProgress === null ? 0 : uploadPercent(uploadProgress.loaded, uploadProgress.total);
  const uploadSent = uploadProgress !== null && uploadProgress.total > 0 && uploadProgress.loaded >= uploadProgress.total;
  const showGenericFailureNote =
    uploadFailure !== null && !uploadFailure.uncertain && !uploadFailure.retryable && !uploadFailure.busy;
  const inspectionError = (inspection?.error ?? '').trim();
  const inspectionResult = inspection?.result ?? undefined;
  const showInspectionError =
    inspection !== undefined &&
    (inspection.status === 'failed' || inspection.status === 'interrupted' || inspectionError !== '');

  const picker = (
    <section className={styles.panel} aria-labelledby="upgrade-upload-title">
      <div className={styles.panelHead}>
        <div className={styles.headText}>
          <Typography.Title heading={5} component="h2" id="upgrade-upload-title" className={styles.panelTitle}>
            选择发行包
          </Typography.Title>
          <p className={styles.panelMeta}>一次上传一个离线发行包。选定后需点击「上传并分析」才会提交。</p>
        </div>
        <Tag size="small" type="ghost" color="grey">
          最大 {MAX_ARCHIVE_LABEL}
        </Tag>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        name="archive"
        hidden
        tabIndex={-1}
        aria-label="选择发行包文件"
        onChange={handleInputChange}
        disabled={uploading}
      />

      {selected === null ? (
        <div
          role="button"
          tabIndex={uploading ? -1 : 0}
          aria-disabled={uploading}
          className={`${styles.dropzone} ${dragActive ? styles.dropzoneActive : ''} ${
            uploading ? styles.dropzoneDisabled : ''
          }`}
          onClick={() => {
            if (!uploading) {
              fileInputRef.current?.click();
            }
          }}
          onKeyDown={(event) => {
            if (!uploading && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <span className={styles.dropzoneIcon} aria-hidden="true">
            <IconCloudUploadStroked />
          </span>
          <span className={styles.dropzoneTitle}>拖拽发行包到此处，或点击选择压缩包</span>
          <p className={styles.dropzoneSub}>
            支持 Windows ZIP 与 Linux TAR.GZ；按包内 release-manifest.json 识别，改名不影响校验。
          </p>
          <Button
            icon={<IconUpload />}
            disabled={uploading}
            onClick={(event) => {
              event.stopPropagation();
              fileInputRef.current?.click();
            }}
          >
            选择压缩包
          </Button>
        </div>
      ) : (
        <div className={styles.fileSummary}>
          <span className={styles.fileIcon} aria-hidden="true">
            <IconArchive />
          </span>
          <div className={styles.fileText}>
            <span className={styles.fileName} title={selected.name}>
              {selected.name}
            </span>
            <span className={styles.fileMeta}>{formatBytes(selected.size)} · 只读预检分析</span>
          </div>
          <Button
            size="small"
            theme="borderless"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            更换
          </Button>
          <Button
            theme="borderless"
            icon={<IconClose />}
            title="移除所选文件"
            aria-label={`移除所选文件 ${selected.name}`}
            disabled={uploading}
            onClick={clearSelected}
          />
        </div>
      )}

      {selected === null ? null : (
        <p className={styles.note}>
          支持 Windows ZIP 与 Linux TAR.GZ。面板按包内 release-manifest.json 识别，不使用文件名或扩展名，改名不影响识别。
        </p>
      )}

      {uploading && uploadProgress !== null ? (
        <div className={styles.progressBlock}>
          <div className={styles.progressMeta}>
            <span aria-live="polite">
              {uploadSent ? '文件已发送，等待面板接收与入队…' : '正在上传…'}
            </span>
            <span className={pageStyles.mono}>
              {formatBytes(uploadProgress.loaded)} / {formatBytes(uploadProgress.total)}（{uploadPercentValue}%）
            </span>
          </div>
          <Progress
            percent={uploadPercentValue}
            stroke="var(--semi-color-primary)"
            showInfo={false}
            aria-label="发行包上传进度"
            aria-valuetext={`${uploadPercentValue}%`}
          />
        </div>
      ) : null}

      {uploadFailure === null ? null : (
        <Banner
          type={uploadFailure.uncertain || uploadFailure.busy ? 'warning' : 'danger'}
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title={uploadFailure.title}
          description={uploadFailure.message}
        />
      )}

      {uploadFailure?.busy === true ? (
        <p className={styles.note}>
          已有上传或分析正在进行。请等待其结束后点「读取已有预检编号」；页面不会自动重传。若一直读不到编号，可重新选择发行包再试。
        </p>
      ) : showGenericFailureNote ? (
        <p className={styles.note}>页面不会自动重传；请按上方原因处理后重新选择发行包。</p>
      ) : null}

      <div className={styles.actions}>
        <Button
          type="primary"
          theme="solid"
          icon={<IconUpload />}
          loading={uploading}
          disabled={
            selected === null ||
            (uploadFailure !== null && (!uploadFailure.retryable || uploadFailure.uncertain))
          }
          onClick={submitUpload}
        >
          {uploadFailure?.retryable === true ? '重试上传并分析' : '上传并分析'}
        </Button>
        {uploadFailure?.busy === true ? (
          <Button theme="borderless" onClick={adoptStoredInspection}>
            读取已有预检编号
          </Button>
        ) : null}
        {uploadFailure?.uncertain === true ? (
          <Typography.Text link={{ href: '#/tasks' }}>到任务中心核对</Typography.Text>
        ) : null}
      </div>
    </section>
  );

  const pendingPanel = (
    <section className={styles.panel} aria-labelledby="upgrade-pending-title">
      <div className={styles.panelHead}>
        <div className={styles.headText}>
          <Typography.Title heading={5} component="h2" id="upgrade-pending-title" className={styles.panelTitle}>
            上一次上传结果不确定
          </Typography.Title>
          <p className={styles.panelMeta}>为避免重复预检，核对前不会允许新的上传。</p>
        </div>
        <Tag color="amber">等待核对</Tag>
      </div>
      <Banner
        type="warning"
        fullMode={false}
        bordered
        icon={null}
        closeIcon={null}
        title="没有收到面板回执"
        description={
          uploadFailure?.uncertain === true
            ? uploadFailure.message
            : '上一次上传在页面切换或刷新后没有留下预检编号。服务器可能已经接收并入队，也可能没有。请先到任务中心查看是否有「分析离线升级包」任务。'
        }
      />
      <div className={styles.actions}>
        <Button type="primary" onClick={confirmPendingReviewed}>
          已核对，允许重新上传
        </Button>
        <Typography.Text link={{ href: '#/tasks' }}>到任务中心核对</Typography.Text>
      </div>
      <p className={styles.note}>
        只有在你确认已核对任务中心后，才会清除这条提示并允许重新上传；页面不会自动重传。
      </p>
    </section>
  );

  const statusPanel = (
    <section
      className={styles.panel}
      aria-labelledby="upgrade-status-title"
      aria-busy={inspection === undefined}
    >
      <div className={styles.panelHead}>
        <div className={styles.headText}>
          <Typography.Title heading={5} component="h2" id="upgrade-status-title" className={styles.panelTitle}>
            分析状态
          </Typography.Title>
          <p className={styles.panelMeta}>
            预检编号 <span className={pageStyles.mono}>{textOr(inspectionId)}</span>
            {taskId === undefined ? null : (
              <>
                {' · 任务 '}
                <span className={pageStyles.mono}>#{taskId}</span>
              </>
            )}
          </p>
        </div>
        {statusMeta === undefined ? (
          <Tag color="grey">读取中</Tag>
        ) : (
          <Tag color={statusMeta.tone}>{statusMeta.label}</Tag>
        )}
      </div>

      <span className={styles.srOnly} aria-live="polite">
        {statusMeta === undefined ? '' : `分析状态：${statusMeta.label}`}
      </span>

      {inspection === undefined ? (
        polling.phase === 'error' ? (
          <div className={styles.stack}>
            <Banner
              type="danger"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="读取分析状态失败"
              description={polling.error ?? '面板没有返回具体原因。'}
            />
            <div className={styles.actions}>
              <Button icon={<IconRefresh />} onClick={polling.reload}>
                重试读取
              </Button>
              <Button theme="borderless" onClick={resetToPicker}>
                重新选择发行包
              </Button>
            </div>
          </div>
        ) : (
          <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
        )
      ) : (
        <>
          {active ? (
            <div className={styles.progressBlock}>
              <div className={styles.progressMeta}>
                <span>分析进度</span>
                <span className={pageStyles.mono}>{progressPercent(inspection.progress)}%</span>
              </div>
              <Progress
                percent={progressPercent(inspection.progress)}
                stroke="var(--semi-color-primary)"
                showInfo={false}
                aria-label="系统升级包分析进度"
                aria-valuetext={`${progressPercent(inspection.progress)}%`}
              />
            </div>
          ) : null}

          <p className={styles.statusLine}>{statusMessage}</p>

          {showInspectionError ? (
            <Banner
              type={inspection.status === 'failed' ? 'danger' : 'warning'}
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title={
                inspection.status === 'failed'
                  ? '失败原因'
                  : inspection.status === 'interrupted'
                    ? '中断说明'
                    : '接口返回的错误信息'
              }
              description={
                inspectionError !== ''
                  ? inspectionError
                  : inspection.status === 'interrupted'
                    ? '面板在分析完成前中断了这次任务，无法确认已完成的内容。请重新上传核对；页面不会自动重传。'
                    : '面板没有返回具体原因。请重新选择发行包再试；页面不会自动重传。'
              }
            />
          ) : null}

          {polling.error === undefined ? null : (
            <Banner
              type="danger"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="刷新分析状态失败"
              description={`${polling.error} 当前显示的是上一次读取结果；页面会每 5 秒自动重试，也可以手动刷新。`}
            />
          )}

          <div className={styles.metaRow}>
            <span>
              提交时间（UTC）<span className={pageStyles.mono}>{formatUtc(inspection.createdAt ?? undefined)}</span>
            </span>
            <span>
              更新时间（UTC）<span className={pageStyles.mono}>{formatUtc(inspection.updatedAt ?? undefined)}</span>
            </span>
            <span>
              读取于<span className={pageStyles.mono}>{readTime(polling.updatedAt)}</span>
            </span>
          </div>

          <div className={styles.actions}>
            <Button icon={<IconRefresh />} onClick={polling.reload}>
              刷新状态
            </Button>
            <Button theme="borderless" disabled={active} onClick={resetToPicker}>
              {terminalFailed ? '重新选择发行包' : '分析另一个包'}
            </Button>
          </div>
        </>
      )}
    </section>
  );

  return (
    <div className={pageStyles.page}>
      <PageHeader
        title="系统升级"
        icon={<IconVersionStroked />}
        badge={
          status?.version ? (
            <Tag size="small" type="ghost" color="blue">
              {`当前面板 v${status.version}`}
            </Tag>
          ) : null
        }
        description="上传发行包做只读分析，核对包内清单、整包摘要和可升级项。面板自升级与节点 Agent 升级分别确认、互不捆绑：面板包通过本机发行公钥验证且与当前平台、schema 相符时可确认面板升级；包内含 gsm-agent 时可在下方选择节点。"
      />

      {inspectionId === undefined ? (
        <div className={styles.layout}>
          <div className={styles.main}>
            {resumedApply === undefined ? null : (
              <PanelApply
                inspectionId={resumedApply.inspectionId}
                stored={resumedApply}
                onDiscard={() => setResumedApply(undefined)}
              />
            )}
            {staleNotice === null || pendingUpload ? null : (
              <Banner
                type="warning"
                fullMode={false}
                bordered
                icon={null}
                closeIcon={null}
                title="上一次的预检无法恢复"
                description={staleNotice}
              />
            )}
            {pendingUpload ? pendingPanel : picker}
            <NodeUpgrade inspectionFile={null} />
          </div>
          <aside className={styles.aside} aria-labelledby="upgrade-scope-title">
            <section className={styles.asideCard}>
              <div className={styles.asideHead}>
                <span className={styles.asideIcon} aria-hidden="true">
                  <IconShield />
                </span>
                <Typography.Title
                  heading={6}
                  component="h2"
                  id="upgrade-scope-title"
                  className={styles.asideTitle}
                >
                  本次工作范围
                </Typography.Title>
              </div>
              <ul className={styles.scopeList}>
                <li>只读分析：流式读取包内条目与清单，不执行包内程序。</li>
                <li>
                  面板自升级：只切换面板程序（Go 后端与内嵌前端一起更新），不更新 Agent、插件、节点或独立运行实例；需通过本机发行公钥验证。
                </li>
                <li>
                  节点 Agent 升级：仅当包内含 gsm-agent 时开放；只更新所选节点的 Agent 本体，不更新插件、游戏或面板。由浏览器直接上传到节点，面板不转发包内容。
                </li>
                <li>分析在面板后台继续：刷新页面可按预检编号恢复；确认结果按原编号读取，断线不自动重发。节点批次关闭或刷新后也可按批次编号找回。</li>
              </ul>
            </section>
            <section className={styles.asideCard}>
              <div className={styles.asideHead}>
                <span className={styles.asideIcon} aria-hidden="true">
                  <IconCheckList />
                </span>
                <Typography.Title heading={6} component="h2" className={styles.asideTitle}>
                  判定口径
                </Typography.Title>
              </div>
              <ul className={styles.scopeList}>
                <li>面板项对照当前版本、平台与 SQLite schema；版本相同不代表构建相同。</li>
                <li>
                  节点是否可选由后端按节点身份、在线状态、OS/架构及节点包策略逐台判断；页面原样显示不可选原因，不用面板平台、schema 或签名结论代替节点策略。
                </li>
                <li>签名区分未携带、已携带未验证与已验证；已验证只说明与本机发行公钥匹配，不代表网页会执行包内程序。</li>
              </ul>
            </section>
          </aside>
        </div>
      ) : (
        <div className={styles.inspection}>
          {adoptedNotice === null ? null : (
            <Banner
              type="info"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="已恢复已有预检"
              description={adoptedNotice}
            />
          )}
          {statusPanel}
          {inspection?.status === 'succeeded' ? (
            inspectionResult === undefined ? (
              <Banner
                type="warning"
                fullMode={false}
                bordered
                icon={null}
                closeIcon={null}
                title="分析已完成，但没有返回结构化结果"
                description="接口状态为成功，但响应里没有 result 字段。可刷新重试；若仍为空，请到任务中心核对。"
              />
            ) : (
              <>
                <InspectionPreview result={inspectionResult} />
                <PanelApply inspectionId={inspection.inspectionId} result={inspectionResult} />
              </>
            )
          ) : null}
          <NodeUpgrade
            inspectionId={inspectionId}
            result={inspection?.status === 'succeeded' ? inspectionResult : undefined}
            inspectionFile={inspectionFile}
          />
        </div>
      )}
    </div>
  );
}
