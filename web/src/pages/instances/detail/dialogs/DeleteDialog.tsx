import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Modal, Spin } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../../../components/InlineNotice';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../../components/minecraftTheme/MinecraftThemeContext';
import type { InstanceDetail } from '../../../../api/instances';
import { formatChinaTime, messageOf } from '../../../../lib/format';
import { instanceDetailApi, previewLists, waitOperation, type DeletePreview } from '../api';
import {
  canConfirmDelete,
  deleteCountdown,
  deleteOperationPollId,
  operationDetailText,
  previewMatches,
  type PreviewExpectation,
} from '../model';
import styles from '../detail.module.css';

interface DeleteDialogProps {
  visible: boolean;
  instance: InstanceDetail;
  onClose: () => void;
  /** 删除操作走到可信终态后调用；带实例名用于列表提示 */
  onDeleted: (name: string) => void;
}

/**
 * 删除实例：默认只删实例与授权、保留数据；勾选「彻底删除」才清目录。
 * 后端标记 canResumeDeletion 的中断删除只提供「继续清理」：固定彻底清理原清单范围，
 * 不重做停止或删除定义，仍须预览、等待倒计时并手动确认。
 * 并发预览按请求序号收敛：换模式/换目标/重开都递增序号，乱序返回的旧预览
 * 不会被当成当前选择，确认前再核对实例与模式，提交后不允许再次确认。
 */
export function DeleteDialog({ visible, instance, onClose, onDeleted }: DeleteDialogProps) {
  const mc = useMinecraftTheme();
  const resume = instance.canResumeDeletion === true;
  const [thorough, setThorough] = useState(resume);
  const [preview, setPreview] = useState<DeletePreview | null>(null);
  const [previewSeq, setPreviewSeq] = useState<number | null>(null);
  const [armedAt, setArmedAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [operationId, setOperationId] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const previewRef = useRef<DeletePreview | null>(null);
  const thoroughRef = useRef(resume);
  const submittedRef = useRef(false);
  const instanceIdRef = useRef(instance.id);

  const loadPreview = useCallback(
    async (mode: boolean) => {
      if (resume && !mode) {
        return; // 续跑只对原清单做彻底清理，不提供仅删实例
      }
      instanceIdRef.current = instance.id;
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      thoroughRef.current = mode;
      setThorough(mode);
      previewRef.current = null;
      setPreview(null);
      setPreviewSeq(null);
      setLoading(true);
      setFailure(null);
      try {
        const result = await instanceDetailApi.deletePreview(instance.id, mode);
        if (requestSeqRef.current !== seq) {
          return; // 乱序返回的旧预览：直接丢弃
        }
        const expectation: PreviewExpectation = { seq, instanceId: instance.id, thorough: mode, resume };
        if (!previewMatches(expectation, result)) {
          throw new Error(
            '预览回执与当前请求不一致（实例、删除模式或续跑原操作不同），已丢弃；请重新读取清单',
          );
        }
        previewRef.current = result;
        setPreview(result);
        setPreviewSeq(seq);
        setArmedAt(Date.now());
        setNow(Date.now());
      } catch (error: unknown) {
        if (requestSeqRef.current !== seq) {
          return;
        }
        setFailure(`读取删除清单失败：${messageOf(error)}。没有提交任何删除。`);
      } finally {
        if (requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [instance.id, resume],
  );

  useEffect(() => {
    if (!visible) {
      return;
    }
    setSubmitted(false);
    submittedRef.current = false;
    setOperationId(null);
    setFailure(null);
    void loadPreview(resume);
  }, [visible, loadPreview, resume]);

  const changeThorough = (mode: boolean) => {
    if (submitting || submitted || resume) {
      return;
    }
    void loadPreview(mode);
  };

  const resumeOperationId = resume ? (preview?.resumeOperationId ?? '').trim() : '';

  const countdown = deleteCountdown({ notBefore: preview?.notBefore, armedAt, now });
  const expired =
    preview?.expiresAt !== undefined &&
    preview.expiresAt.trim() !== '' &&
    !Number.isNaN(new Date(preview.expiresAt).getTime()) &&
    new Date(preview.expiresAt).getTime() <= now;

  useEffect(() => {
    if (!visible || preview === null || countdown.ready) {
      return;
    }
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 250);
    return () => window.clearInterval(timer);
  }, [visible, preview, countdown.ready]);

  const lists = useMemo(
    () => (preview === null ? { remove: [], keep: [] } : previewLists(preview)),
    [preview],
  );

  const confirmAllowed = canConfirmDelete({
    previewToken: preview?.token ?? null,
    previewSeq,
    currentSeq: requestSeqRef.current,
    countdownReady: countdown.ready,
    expired,
    busy: loading || submitting,
    submitted,
  });

  const handleConfirm = async () => {
    const current = previewRef.current;
    // 点击时再核对一次：预览必须属于当前实例与当前模式，且没提交过
    if (
      current === null ||
      submittedRef.current ||
      instanceIdRef.current !== instance.id ||
      thoroughRef.current !== thorough ||
      !confirmAllowed
    ) {
      return;
    }
    setSubmitting(true);
    setFailure(null);
    submittedRef.current = true;
    setSubmitted(true);
    try {
      const operation = await instanceDetailApi.remove(instance.id, current.token);
      const target = deleteOperationPollId({
        resumeOperationId: current.resumeOperationId,
        acceptedId: operation.id,
      });
      if (target.kind === 'mismatch') {
        setFailure(
          `提交续跑的回执操作编号（${target.acceptedId}）与原操作（${target.originalId}）不一致，已停止轮询；请按原操作编号核对节点结果，不要重复提交。`,
        );
        return;
      }
      if (target.kind === 'missing') {
        setFailure(
          '删除已受理，但回执与原预览都没有返回操作编号，无法查询结果；请到实例列表或审计按原操作核对，不要重复提交。',
        );
        return;
      }
      const pollId = target.id;
      setOperationId(pollId);
      const result = await waitOperation(pollId, {
        isCancelled: () => false,
        timeoutMs: 30_000,
      });
      if (result.phase === 'completed') {
        onDeleted(instance.name);
        return;
      }
      const actionName = resume ? '继续清理' : '删除';
      const operationLabel = resume ? '原操作' : '操作';
      if (result.phase === 'needsReview') {
        setFailure(
          `${actionName}已提交（${operationLabel} ${pollId}），结果待核查：${
            operationDetailText(result.operation) === ''
              ? '请按操作编号在实例列表或审计里核对。'
              : operationDetailText(result.operation)
          }。不要重复提交。`,
        );
        return;
      }
      if (result.phase === 'failed') {
        setFailure(
          `${actionName}失败（${operationLabel} ${pollId}）：${
            operationDetailText(result.operation) === '' ? '节点未给出原因' : operationDetailText(result.operation)
          }。实例与数据以服务端返回的实际状态为准。`,
        );
        return;
      }
      setFailure(
        `${actionName}已受理（${operationLabel} ${pollId}），但 30 秒内没有拿到终态${
          result.readError === undefined ? '' : `（${result.readError}）`
        }。请按${operationLabel}编号核对原任务，不要重复提交。`,
      );
    } catch (error: unknown) {
      // 断线或 5xx 时不知道请求是否已到达：不承诺「没有删除」，先查原记录
      const plannedResumeId = (current.resumeOperationId ?? '').trim();
      setFailure(
        `提交${resume ? '继续清理' : '删除'}的回执未知：${messageOf(error)}。无法确认服务端是否已受理这次${resume ? '续跑' : '删除'}，也可能已经执行；请先按实例 ID ${
          resume && plannedResumeId !== '' ? `与原操作（${plannedResumeId}）` : '与操作记录'
        }核对原任务，不要重复提交。`,
      );
    } finally {
      setSubmitting(false);
    }
  };

  const memberText =
    preview?.memberIds === undefined || preview.memberIds.length === 0
      ? '当前没有受配用户'
      : `当前受配用户：${preview.memberIds.map((id) => `#${id}`).join('、')}`;

  return (
    <Modal
      title={
        resume
          ? `继续清理实例：${instance.name}`
          : thorough
            ? `彻底删除实例：${instance.name}`
            : `删除实例：${instance.name}`
      }
      visible={visible}
      className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mcDetail)}
      width={640}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      maskClosable={false}
      closeOnEsc={!submitting}
      onCancel={onClose}
      footer={
        <div className={styles.dialogFooter}>
          <Button onClick={onClose} disabled={submitting}>
            关闭
          </Button>
          <Button
            theme="solid"
            type="danger"
            loading={submitting}
            disabled={!confirmAllowed}
            onClick={() => void handleConfirm()}
          >
            {submitted ? '已提交，等待结果' : resume ? '继续清理' : thorough ? '彻底删除实例' : '删除实例'}
          </Button>
        </div>
      }
    >
      <p className={styles.dialogNote}>
        {resume
          ? '原实例定义已删除，本次不会重做停止或删除定义；只按原删除清单范围彻底清理剩余目录与数据。请先核对下方清单，等待倒计时结束后手动确认。'
          : '不勾选「彻底删除」时只删除实例定义、分配与调度关系，保留游戏数据；勾选后连同该实例所属的全部目录和数据一起清理。删除不可撤销，已受理的操作不能保证撤回。'}
      </p>

      {failure === null ? null : (
        <InlineNotice
          type="danger"
          description={failure}
        />
      )}

      {loading ? (
        <div className={styles.memberLoading} role="status" aria-live="polite">
          <Spin size="small" /> 正在读取删除清单…
        </div>
      ) : null}

      {preview === null ? null : (
        <>
          <dl className={styles.dialogFacts}>
            <div>
              <dt>实例</dt>
              <dd>{preview.name ?? instance.name}</dd>
            </div>
            <div>
              <dt>节点</dt>
              <dd>
                {preview.nodeName ?? instance.nodeName ?? instance.nodeId}
                <span className={styles.mono}>（{preview.nodeId ?? instance.nodeId}）</span>
              </dd>
            </div>
            <div>
              <dt>实际路径（宿主）</dt>
              <dd className={styles.mono}>{(instance.workDir ?? '') === '' ? '未返回' : instance.workDir}</dd>
            </div>
            <div>
              <dt>分配</dt>
              <dd>{memberText}</dd>
            </div>
            {resume && resumeOperationId !== '' ? (
              <div>
                <dt>续跑原操作</dt>
                <dd className={styles.mono}>{resumeOperationId}</dd>
              </div>
            ) : null}
          </dl>

          {resume ? (
            <div className={styles.field}>
              <p className={styles.fieldHint}>
                本次为继续清理：固定彻底清理原清单范围，不能改为仅删除实例。原实例定义已删除，不会重做。
              </p>
            </div>
          ) : (
            <div className={styles.field}>
              <Checkbox
                checked={thorough}
                disabled={submitting || submitted}
                onChange={(event) => changeThorough(event.target.checked === true)}
              >
                彻底删除
              </Checkbox>
              <p className={styles.fieldHint}>
                勾选后会同时清理该实例所属的全部目录与数据；外部共享挂载、镜像与其他实例的数据不属于本实例，不会被清理。
                切换这一项会重新读取清单并重新计时。
              </p>
            </div>
          )}

          <div className={styles.dialogLists}>
            <div className={`${styles.pathCard} ${styles.pathCardDanger}`}>
              <h3 className={styles.subTitle}>将删除</h3>
              {lists.remove.length === 0 ? (
                <p className={styles.note}>
                  服务端未列出将被清理的路径（{thorough ? '彻底删除' : '仅删实例'}）。
                </p>
              ) : (
                <ul className={styles.pathList}>
                  {lists.remove.map((path) => (
                    <li key={path} className={styles.mono}>
                      {path}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className={styles.pathCard}>
              <h3 className={styles.subTitle}>将保留</h3>
              {lists.keep.length === 0 ? (
                <p className={styles.note}>服务端没有声明保留对象。</p>
              ) : (
                <ul className={styles.pathList}>
                  {lists.keep.map((item) => (
                    <li key={item.path}>
                      <span className={styles.mono}>{item.path}</span>
                      {item.reason === '' ? null : <span className={styles.note}> {item.reason}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <p className={styles.confirmGate} role="status" aria-live="polite">
            {submitted
              ? `${resume ? '已提交继续清理' : '已提交删除'}${
                  operationId === null ? '' : `（${resume ? '原操作' : '操作'} ${operationId}）`
                }；不能再次确认，请按${resume ? '原操作' : '操作'}编号核对结果。`
              : expired
                ? `${resume ? '清理' : '删除'}预览已过期，请关闭窗口重新打开以获取新清单。`
                : countdown.ready
                  ? `等待结束，可以确认${resume ? '继续清理' : '删除'}。`
                  : `请等待 ${Math.ceil(countdown.remainingMs / 1000)} 秒后再确认（服务端还会校验最早确认时间 ${
                      preview.notBefore === undefined ? '未返回' : `${formatChinaTime(preview.notBefore)}（北京时间）`
                    }）。`}
          </p>
        </>
      )}
    </Modal>
  );
}
