import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Modal, Spin, Tag } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import type { DeleteBatchPreview, DeleteBatchView, InstanceSummary } from '../../api/instances';
import { instancesApi } from '../../api/instances';
import { formatChinaTime, messageOf } from '../../lib/format';
import { useAsyncTasks } from '../../tasks/AsyncTasksProvider';
import { instanceModeMeta, instanceStateMeta } from './model';
import { createRequestId } from './model';
import {
  batchDeleteCountdown,
  batchDeleteInFlight,
  batchDeleteItemStatusMeta,
  batchDeleteSubmitFailureAction,
  batchDeleteSummary,
  previewItemPathSummary,
  splitBatchDeletePreview,
  validBatchDeletePreview,
  validBatchDeleteView,
} from './batchDeleteModel';
import styles from './instances.module.css';

interface BatchDeleteDialogProps {
  visible: boolean;
  /** 本批目标：当前页勾选的实例（打开时快照，之后不随列表刷新变化） */
  selected: InstanceSummary[];
  onClose: () => void;
  /** 批次受理（202）后调用：页面清空勾选并刷新实例列表与任务中心 */
  onAccepted: () => void;
}

const POLL_INTERVAL_MS = 1_500;

/**
 * 批量删除：打开即自动预览，勾选「彻底删除」立即重新预览并重置冷静期。
 * 展示逐项影响（名称、节点、方式、状态、数据范围与路径摘要）与阻塞原因；
 * canConfirm 且冷静期结束才允许确认。受理后清空勾选并轮询原批次编号，
 * 关闭弹窗只停止本页轮询，后台删除继续，可在任务中心按原编号核对。
 */
export function BatchDeleteDialog({ visible, selected, onClose, onAccepted }: BatchDeleteDialogProps) {
  const { refresh: refreshTasks } = useAsyncTasks();
  const [thorough, setThorough] = useState(false);
  const [targetIds, setTargetIds] = useState<string[]>([]);
  const [preview, setPreview] = useState<DeleteBatchPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewFailure, setPreviewFailure] = useState<string | null>(null);
  const [armedAt, setArmedAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [submitting, setSubmitting] = useState(false);
  const [submitFailure, setSubmitFailure] = useState<string | null>(null);
  const [requestId, setRequestId] = useState('');
  const [batch, setBatch] = useState<DeleteBatchView | null>(null);
  const [batchError, setBatchError] = useState<string | undefined>(undefined);
  const [reading, setReading] = useState(false);

  const requestSeqRef = useRef(0);
  const previewRef = useRef<DeleteBatchPreview | null>(null);
  const thoroughRef = useRef(false);
  const targetIdsRef = useRef<string[]>([]);
  const requestIdRef = useRef('');
  const readLockRef = useRef(false);
  const mountedRef = useRef(true);
  /** 是否已向页面确认过批次受理：onAccepted（清空勾选并刷新）只执行一次 */
  const acceptedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadPreview = useCallback(async (mode: boolean, ids: string[]) => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    thoroughRef.current = mode;
    targetIdsRef.current = ids;
    setThorough(mode);
    previewRef.current = null;
    setPreview(null);
    setLoadingPreview(true);
    setPreviewFailure(null);
    try {
      const result = await instancesApi.previewInstanceDeletionBatch({ instanceIds: ids, thorough: mode });
      if (requestSeqRef.current !== seq || !mountedRef.current) {
        return; // 乱序返回的旧预览：直接丢弃
      }
      if (!validBatchDeletePreview(result)) {
        throw new Error('预览回执不完整（缺少令牌、模式或逐项清单），已丢弃');
      }
      previewRef.current = result;
      setPreview(result);
      setArmedAt(Date.now());
      setNow(Date.now());
    } catch (error: unknown) {
      if (requestSeqRef.current !== seq || !mountedRef.current) {
        return;
      }
      setPreviewFailure(`读取批量删除预览失败：${messageOf(error)}。没有提交任何删除。`);
    } finally {
      if (requestSeqRef.current === seq && mountedRef.current) {
        setLoadingPreview(false);
      }
    }
  }, []);

  // 打开时快照当前勾选并自动预览（默认只删实例）；重开时重置批次展示
  useEffect(() => {
    if (!visible) {
      return;
    }
    const ids = selected.map((item) => item.id);
    setTargetIds(ids);
    setSubmitFailure(null);
    setRequestId('');
    requestIdRef.current = '';
    acceptedRef.current = false;
    setBatch(null);
    setBatchError(undefined);
    void loadPreview(false, ids);
    // 打开动作只需要当前的勾选快照；selected 的后续刷新不重置本弹窗
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, loadPreview]);

  const changeThorough = (mode: boolean) => {
    if (submitting || batch !== null) {
      return;
    }
    void loadPreview(mode, targetIdsRef.current);
  };

  // 冷静期倒计时：依据服务端 notBefore 与本地 3 秒取晚
  const countdown = batchDeleteCountdown({ notBefore: preview?.notBefore, armedAt, now });
  useEffect(() => {
    if (!visible || preview === null || countdown.ready || batch !== null) {
      return;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [visible, preview, countdown.ready, batch]);

  const tokenExpired =
    preview !== null &&
    preview.expiresAt.trim() !== '' &&
    !Number.isNaN(new Date(preview.expiresAt).getTime()) &&
    new Date(preview.expiresAt).getTime() <= now;

  const refreshBatch = useCallback(async (id: string) => {
    if (readLockRef.current) {
      return;
    }
    readLockRef.current = true;
    setReading(true);
    try {
      const result = await instancesApi.getInstanceDeleteBatch(id);
      if (!validBatchDeleteView(result, id, targetIdsRef.current)) {
        throw new Error('批次回执与原请求不一致');
      }
      if (!mountedRef.current) {
        return;
      }
      setBatch(result);
      setBatchError(undefined);
      setSubmitFailure(null);
      if (!acceptedRef.current) {
        // 首次按原编号查证到本批回执即视为已受理：清空勾选并刷新实例列表与任务中心。
        acceptedRef.current = true;
        refreshTasks();
        onAccepted();
      } else if (!batchDeleteInFlight(result.status)) {
        refreshTasks();
      }
    } catch (error: unknown) {
      if (!mountedRef.current) {
        return;
      }
      setBatchError(`读取批次失败：${messageOf(error)}。请按原编号刷新核对，不会重发删除。`);
    } finally {
      readLockRef.current = false;
      if (mountedRef.current) {
        setReading(false);
      }
    }
  }, [refreshTasks, onAccepted]);

  // 受理后轮询原批次编号；读取出错时停止自动轮询，保留手动刷新
  useEffect(() => {
    // 关闭后弹窗为退出动画保留挂载，但停止本页轮询；后台批次继续，重开/任务中心按原编号核对
    if (!visible || batch === null || !batchDeleteInFlight(batch.status) || batchError !== undefined) {
      return;
    }
    const timer = window.setTimeout(() => void refreshBatch(batch.id), POLL_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [visible, batch, batchError, refreshBatch]);

  const confirmAllowed =
    batch === null &&
    !submitting &&
    !loadingPreview &&
    preview !== null &&
    preview.canConfirm &&
    countdown.ready &&
    !tokenExpired;

  const confirm = async () => {
    const current = previewRef.current;
    if (current === null || !confirmAllowed || requestIdRef.current !== '') {
      return;
    }
    const id = createRequestId();
    requestIdRef.current = id;
    setSubmitting(true);
    setSubmitFailure(null);
    try {
      const accepted = await instancesApi.deleteInstanceBatch({ requestId: id, token: current.token });
      if (!mountedRef.current) {
        return;
      }
      // 受理回执先过形状与归属核对：空成功正文或错号不作可信批次展示，
      // 保留原编号进入结果页手动查证，绝不把 undefined 当批次渲染。
      if (!validBatchDeleteView(accepted, id, targetIdsRef.current)) {
        throw new Error('受理回执为空或与原请求不一致');
      }
      acceptedRef.current = true;
      setRequestId(id);
      setBatch(accepted);
      refreshTasks();
      onAccepted();
    } catch (error: unknown) {
      if (!mountedRef.current) {
        return;
      }
      if (batchDeleteSubmitFailureAction(error) === 'reset') {
        // 后端明确拒绝（409 等）：确认未受理，清号并强制重预览，绝不锁死确认入口。
        requestIdRef.current = '';
        setSubmitFailure(`提交批量删除被拒绝：${messageOf(error)}。没有提交任何删除；已重新读取预览，请核对后再确认。`);
        void loadPreview(thoroughRef.current, targetIdsRef.current);
        return;
      }
      // 断线或 5xx 时不知道是否已受理：保留原编号进入结果页，可手动按原编号查证。
      const pendingId = requestIdRef.current;
      setSubmitFailure(
        `提交批量删除的回执未知：${messageOf(error)}。无法确认面板是否已受理；${
          pendingId === '' ? '未取得批次编号，请刷新列表核对实例状态后谨慎重试。' : `请用批次编号 ${pendingId} 核对后再决定。`
        }`,
      );
      if (pendingId !== '') {
        setRequestId(pendingId);
        void refreshBatch(pendingId);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const split = preview === null ? { ready: [], blocked: [] } : splitBatchDeletePreview(preview);
  const summary = batch === null ? null : batchDeleteSummary(batch);
  // 已提交的编号（受理成功或回执未知）都进入结果页：批次尚未查到时同样可见
  // 批次编号、失败原因与「刷新原批次」入口，不再退回预览页造成死锁或重复提交。
  const previewPhase = batch === null && requestId === '';

  return (
    <Modal
      title={previewPhase ? (thorough ? '批量彻底删除实例' : '批量删除实例') : '批量删除结果'}
      visible={visible}
      width={720}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      maskClosable={false}
      closeOnEsc={!submitting && batch === null}
      onCancel={onClose}
      footer={
        previewPhase ? (
          <div className={styles.dialogFooter}>
            <Button onClick={onClose} disabled={submitting}>
              取消
            </Button>
            <Button
              theme="solid"
              type="danger"
              loading={submitting}
              disabled={!confirmAllowed}
              onClick={() => void confirm()}
            >
              确认批量删除（{targetIds.length} 个）
            </Button>
          </div>
        ) : (
          <div className={styles.dialogFooter}>
            <Button onClick={onClose}>关闭并停止轮询</Button>
            <Button
              loading={reading}
              onClick={() => {
                if (requestId !== '') {
                  void refreshBatch(requestId);
                }
              }}
            >
              刷新原批次
            </Button>
          </div>
        )
      }
    >
      {previewPhase ? (
        <>
          <p className={styles.dialogNote}>
            将对所选 {targetIds.length} 个实例提交一次批量删除。默认只删除实例定义、分配与调度关系，保留数据；
            勾选「彻底删除」会连同实例目录和本地数据一起清理。删除不可撤销，已受理的操作不能保证撤回。
          </p>

          {previewFailure === null ? null : <InlineNotice type="danger" description={previewFailure} />}
          {submitFailure === null ? null : <InlineNotice type="danger" description={submitFailure} />}

          {loadingPreview ? (
            <div className={styles.memberLoading} role="status" aria-live="polite">
              <Spin size="small" /> 正在读取批量删除预览…
            </div>
          ) : null}

          <div className={styles.field}>
            <Checkbox
              checked={thorough}
              disabled={submitting || batch !== null}
              onChange={(event) => changeThorough(event.target.checked === true)}
            >
              彻底删除（同时清理实例目录和本地数据）
            </Checkbox>
            <p className={styles.fieldHint}>
              切换这一项会立即重新读取预览并重置冷静期；外部共享挂载、镜像与其他实例的数据不会被清理。
            </p>
          </div>

          {preview === null ? null : (
            <>
              <p className={styles.batchHint}>
                共 {preview.items.length} 个实例：可删除 {preview.readyCount} 个
                {preview.blockedCount > 0 ? `，阻塞 ${preview.blockedCount} 个` : ''}。
                {preview.canConfirm
                  ? ''
                  : ' 请取消勾选阻塞实例或调整删除模式后重试。'}
              </p>
              {split.blocked.length > 0 ? (
                <InlineNotice
                  type="warning"
                  title={`${split.blocked.length} 个实例当前不能进入本批删除`}
                  description={split.blocked
                    .map((item) => `「${item.name}」：${item.reason === undefined || item.reason === '' ? '后端未给出原因' : item.reason}`)
                    .join('；')}
                />
              ) : null}
              <ul className={styles.batchDeleteItems}>
                {preview.items.map((item) => {
                  const paths = previewItemPathSummary(item);
                  const stateMeta = instanceStateMeta(item.state);
                  const modeMeta = instanceModeMeta(item.mode);
                  return (
                    <li
                      key={item.instanceId}
                      className={`${styles.batchDeleteItem} ${item.blocked ? styles.batchDeleteItemBlocked : ''}`}
                    >
                      <div className={styles.batchDeleteItemHead}>
                        <strong>{item.name}</strong>
                        <span className={styles.compactMetaSingle}>{item.nodeName}</span>
                        <Tag size="small" type="light" color={modeMeta.tone}>
                          {modeMeta.label}
                        </Tag>
                        <Tag size="small" type="light" color={stateMeta.tone}>
                          {stateMeta.label}
                        </Tag>
                        {item.willStopFirst ? (
                          <Tag size="small" type="light" color="amber">
                            将先停止
                          </Tag>
                        ) : null}
                        {item.blocked ? (
                          <Tag size="small" type="light" color="red">
                            阻塞
                          </Tag>
                        ) : null}
                      </div>
                      <p className={styles.batchDeleteScope}>
                        数据范围：{item.dataScope === '' ? '后端未返回' : item.dataScope}
                      </p>
                      {item.blocked && (item.reason ?? '') !== '' ? (
                        <p className={styles.batchDeleteReason} role="alert">
                          阻塞原因：{item.reason}
                        </p>
                      ) : null}
                      {paths.remove.length > 0 ? (
                        <p className={styles.batchDeletePaths}>
                          将删除：
                          {paths.remove.map((path) => (
                            <span key={path} className={styles.mono}>
                              {path}
                            </span>
                          ))}
                        </p>
                      ) : null}
                      {paths.keep.length > 0 ? (
                        <p className={styles.batchDeletePaths}>
                          将保留：
                          {paths.keep.map((entry) => (
                            <span key={entry.path} className={styles.mono}>
                              {entry.path}
                              {entry.reason === '' ? '' : `（${entry.reason}）`}
                            </span>
                          ))}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              <p className={styles.confirmGate} role="status" aria-live="polite">
                {!preview.canConfirm
                  ? '存在阻塞项，暂时不能确认删除。'
                  : tokenExpired
                    ? '预览令牌已过期，请关闭后重新打开或切换删除模式以刷新预览。'
                    : countdown.ready
                      ? `等待结束，可以确认${thorough ? '彻底' : ''}批量删除（服务端确认时刻 ${formatChinaTime(preview.notBefore)}，北京时间）。`
                      : `请等待 ${countdown.remainingSeconds} 秒后再确认（服务端最早确认时刻 ${formatChinaTime(preview.notBefore)}，北京时间）。`}
              </p>
            </>
          )}
        </>
      ) : (
        <div className={styles.batchResult} aria-live="polite">
          <p>
            批次编号：<span className={styles.mono}>{requestId}</span>
          </p>
          <p>
            模式：{batch?.thorough === true ? '彻底删除（含目录与数据）' : '只删实例（保留数据）'}；状态：
            {summary === null ? '未确认' : summary.status.label}
            {summary === null ? null : `（已完成 ${summary.completed} / 失败 ${summary.failed} / 待核查 ${summary.needsReview}，共 ${summary.total} 项）`}
          </p>
          {batchError === undefined ? null : (
            <InlineNotice type="danger" description={batchError} />
          )}
          {submitFailure === null ? null : <InlineNotice type="danger" description={submitFailure} />}
          {batch === null ? (
            <p>{submitting ? '正在提交批量删除…' : '尚未取得可信回执，请用原批次编号刷新核对。'}</p>
          ) : (
            <ul className={styles.batchDeleteItems}>
              {batch.items.map((item) => {
                const meta = batchDeleteItemStatusMeta(item.status);
                return (
                  <li key={item.instanceId} className={styles.batchDeleteItem}>
                    <div className={styles.batchDeleteItemHead}>
                      <strong>{item.name}</strong>
                      <Tag size="small" type="light" color={meta.tone}>
                        {meta.label}
                      </Tag>
                    </div>
                    {(item.message ?? '') !== '' ? (
                      <p className={styles.batchDeleteReason}>{item.message}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          <p className={styles.batchHint}>
            关闭只停止本页轮询，后台删除继续；逐项结果与原操作编号可在任务中心按原批次编号核对，失败或待核查项不会自动重试。
          </p>
        </div>
      )}
    </Modal>
  );
}
