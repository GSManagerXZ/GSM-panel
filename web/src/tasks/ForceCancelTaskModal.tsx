import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Modal, Tag } from '@douyinfe/semi-ui';
import { ApiError } from '../api/http';
import type { TaskSummary } from '../api/tasks';
import { InlineNotice } from '../components/InlineNotice';
import { messageOf } from '../lib/format';
import {
  canConfirmForceCancel,
  classifyForceCancelFailure,
  taskStatusMeta,
  taskTitleText,
  taskTypeLabel,
  taskTypeText,
  type ForceCancelCheckResult,
} from '../lib/tasks';
import styles from './ForceCancelTaskModal.module.css';

type ForceCancelFeedback =
  | { kind: 'rejected'; message: string }
  | { kind: 'uncertain'; message: string; checkFailed: boolean }
  | { kind: 'present'; message: string };

export interface ForceCancelTaskModalProps {
  task: TaskSummary | null;
  /** 提交移除；成功时由调用方从共享任务数据中移除并关闭弹窗 */
  onSubmit: (task: TaskSummary) => Promise<void>;
  onClose: () => void;
  /** 结果未确认时按原编号只读核对，不重发移除请求 */
  onRecheck: (task: TaskSummary) => Promise<ForceCancelCheckResult>;
}

/**
 * 强制取消面板任务确认弹窗：
 * 点击「强制取消」后先阅读风险，显式确认问题由 Bug 引起，再由危险按钮提交一次。
 * 提交中禁止关闭与重复点击；失败保留任务并反馈；断线或 5xx 结果未知时先只读核对，不自动重发。
 */
export function ForceCancelTaskModal({ task, onSubmit, onClose, onRecheck }: ForceCancelTaskModalProps) {
  const [confirmedBug, setConfirmedBug] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [feedback, setFeedback] = useState<ForceCancelFeedback | null>(null);
  const submittingRef = useRef(false);
  const checkingRef = useRef(false);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);

  const taskId = task?.id ?? null;
  useEffect(() => {
    generationRef.current += 1;
    submittingRef.current = false;
    checkingRef.current = false;
    setConfirmedBug(false);
    setSubmitting(false);
    setChecking(false);
    setFeedback(null);
  }, [taskId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const uncertain = feedback?.kind === 'uncertain';
  const confirmEnabled = canConfirmForceCancel({
    confirmedBug,
    submitting: submitting || checking,
    failureKind: uncertain ? 'uncertain' : null,
  });
  const statusMeta = task === null ? null : taskStatusMeta(task.status);

  const handleCancel = () => {
    if (submitting) {
      return;
    }
    onClose();
  };

  const runCheck = async (target: TaskSummary, generation: number) => {
    if (checkingRef.current) {
      return;
    }
    checkingRef.current = true;
    if (mountedRef.current && generationRef.current === generation) {
      setChecking(true);
    }
    try {
      const result = await onRecheck(target);
      if (!mountedRef.current || generationRef.current !== generation) {
        return;
      }
      if (result === 'removed') {
        return;
      }
      if (result === 'present') {
        setConfirmedBug(false);
        setFeedback({ kind: 'present', message: '' });
        return;
      }
      setFeedback((prev) =>
        prev !== null && prev.kind === 'uncertain' ? { ...prev, checkFailed: true } : prev,
      );
    } catch {
      if (!mountedRef.current || generationRef.current !== generation) {
        return;
      }
      setFeedback((prev) =>
        prev !== null && prev.kind === 'uncertain' ? { ...prev, checkFailed: true } : prev,
      );
    } finally {
      checkingRef.current = false;
      if (mountedRef.current && generationRef.current === generation) {
        setChecking(false);
      }
    }
  };

  const handleConfirm = async () => {
    if (task === null || submittingRef.current || checkingRef.current) {
      return;
    }
    if (!confirmEnabled) {
      return;
    }
    const generation = generationRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setFeedback(null);
    try {
      await onSubmit(task);
    } catch (error: unknown) {
      if (!mountedRef.current || generationRef.current !== generation) {
        return;
      }
      const status = error instanceof ApiError ? error.status : 0;
      const kind = classifyForceCancelFailure(status);
      setConfirmedBug(false);
      if (kind === 'uncertain') {
        setFeedback({ kind: 'uncertain', message: messageOf(error), checkFailed: false });
        void runCheck(task, generation);
      } else {
        setFeedback({ kind: 'rejected', message: messageOf(error) });
      }
    } finally {
      if (mountedRef.current && generationRef.current === generation) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const handleManualCheck = () => {
    if (task === null || submitting || checking) {
      return;
    }
    void runCheck(task, generationRef.current);
  };

  return (
    <Modal
      visible={task !== null}
      title={task === null ? '强制取消任务' : `强制取消任务 #${task.id}`}
      width="min(600px, calc(100vw - 24px))"
      zIndex={1200}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      maskClosable={false}
      closable={!submitting}
      closeOnEsc={!submitting}
      onCancel={handleCancel}
      footer={
        <div className={styles.footer}>
          <Button onClick={handleCancel} disabled={submitting}>
            {feedback === null ? '取消' : '关闭'}
          </Button>
          {uncertain ? (
            <Button loading={checking} disabled={submitting} onClick={handleManualCheck}>
              按原编号核对
            </Button>
          ) : null}
          <Button
            theme="solid"
            type="danger"
            loading={submitting}
            disabled={!confirmEnabled}
            onClick={() => void handleConfirm()}
          >
            {submitting ? '正在移除…' : uncertain ? '结果待核对' : '确认强制取消'}
          </Button>
        </div>
      }
    >
      {task === null ? null : (
        <div className={styles.body}>
          <InlineNotice
            type="warning"
            title="仅用于已确认由 Bug 引起的问题"
            description="只移除面板任务记录，不联动原业务或 Agent，且无法恢复；原操作可能继续执行，请到对应业务页面核对原回执。"
          />

          <dl className={styles.facts}>
            <dt>任务</dt>
            <dd>
              <span className={styles.mono}>#{task.id}</span> {taskTitleText(task)}
            </dd>
            <dt>类型</dt>
            <dd title={taskTypeText(task)}>{taskTypeLabel(task.type)}</dd>
            <dt>当前状态</dt>
            <dd>
              {statusMeta === null ? null : (
                <Tag size="small" type="light" color={statusMeta.tone}>
                  {statusMeta.label}
                </Tag>
              )}
            </dd>
          </dl>

          <div className={styles.confirmBlock}>
            <Checkbox
              checked={confirmedBug}
              disabled={submitting || checking || uncertain}
              onChange={(event) => setConfirmedBug(event.target.checked === true)}
            >
              我确认这是由 Bug 引起的问题
            </Checkbox>
            {submitting ? (
              <p className={styles.submittingHint} role="status" aria-live="polite">
                正在提交移除请求，请勿关闭窗口或重复点击…
              </p>
            ) : null}
          </div>

          {feedback === null ? null : (
            <div className={styles.feedback} role="alert">
              {feedback.kind === 'rejected' ? (
                <InlineNotice
                  type="danger"
                  title="移除失败，任务仍保留"
                  description={`${feedback.message}。任务卡仍保留在列表中，面板不会自动重发；请确认原因后，重新勾选确认再手动提交。`}
                />
              ) : feedback.kind === 'present' ? (
                <InlineNotice
                  type="warning"
                  title="已按原编号核对：任务仍存在"
                  description={`只读查询确认任务 #${task.id} 仍在面板中，上次请求未生效，面板不会自动重发；如仍需移除，请重新勾选确认后手动提交。`}
                />
              ) : (
                <InlineNotice
                  type="warning"
                  title={
                    checking
                      ? '请求结果未确认，正在按原编号核对'
                      : feedback.checkFailed
                        ? '请求结果未确认，只读核对未完成'
                        : '请求结果未确认'
                  }
                  description={
                    checking
                      ? `${feedback.message}。正在按原编号只读查询任务 #${task.id} 是否仍在面板中，不会重发移除请求。`
                      : feedback.checkFailed
                        ? `${feedback.message}。按原编号的只读查询未确认结果，任务仍保留在当前列表；请稍后点击「按原编号核对」或等待实时同步，不要重复提交。`
                        : `${feedback.message}。请按原编号核对任务 #${task.id} 的结果，不要重复提交。`
                  }
                />
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
