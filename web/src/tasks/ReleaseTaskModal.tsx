import { useEffect, useRef, useState } from 'react';
import { Button, Modal, Tag } from '@douyinfe/semi-ui';
import { ApiError } from '../api/http';
import type { TaskSummary } from '../api/tasks';
import { InlineNotice } from '../components/InlineNotice';
import { messageOf } from '../lib/format';
import {
  classifyReleaseFailure,
  taskStatusMeta,
  taskTitleText,
  taskTypeLabel,
  taskTypeText,
  type ReleaseFailureKind,
} from '../lib/tasks';
import styles from './ForceCancelTaskModal.module.css';

type ReleaseFeedback = { kind: ReleaseFailureKind; message: string };

export interface ReleaseTaskModalProps {
  task: TaskSummary | null;
  /** 只提交一次解除占用；成功后由上层更新任务中心并关闭弹窗 */
  onSubmit: (task: TaskSummary) => Promise<void>;
  onClose: () => void;
}

/**
 * 超级管理手动解除任务占用确认弹窗。
 * 入口与强制取消不同：解除占用不删除任务卡、保留原业务目标与编号，只停止面板跟踪并释放占用；
 * 节点可能仍在执行，既不取消也不重发。确认只靠显式点击「确认解除占用」，不要求预先查询或额外勾选。
 * 失败不自动重试；结果未确认时禁用再次提交并提示刷新核对。
 */
export function ReleaseTaskModal({ task, onSubmit, onClose }: ReleaseTaskModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<ReleaseFeedback | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const taskId = task?.id ?? null;

  useEffect(() => {
    generationRef.current += 1;
    submittingRef.current = false;
    setSubmitting(false);
    setFeedback(null);
  }, [taskId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const uncertain = feedback?.kind === 'uncertain';
  const statusMeta = task === null ? null : taskStatusMeta(task.status);

  const handleCancel = () => {
    if (submitting) {
      return;
    }
    onClose();
  };

  const handleConfirm = async () => {
    if (task === null || submittingRef.current || uncertain) {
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
      setFeedback({ kind: classifyReleaseFailure(status), message: messageOf(error) });
    } finally {
      if (mountedRef.current && generationRef.current === generation) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  return (
    <Modal
      visible={task !== null}
      title={task === null ? '解除占用' : `解除占用 #${task.id}`}
      width="min(600px, calc(100vw - 24px))"
      zIndex={1250}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      maskClosable={false}
      closable={!submitting}
      closeOnEsc={!submitting}
      onCancel={handleCancel}
      footer={
        <div className={styles.footer}>
          <Button onClick={handleCancel} disabled={submitting}>
            {uncertain ? '关闭并刷新核对' : '取消'}
          </Button>
          {uncertain ? null : (
            <Button
              theme="solid"
              type="warning"
              loading={submitting}
              disabled={submitting}
              onClick={() => void handleConfirm()}
            >
              {submitting ? '正在解除…' : '确认解除占用'}
            </Button>
          )}
        </div>
      }
    >
      {task === null ? null : (
        <div className={styles.body}>
          <InlineNotice
            type="warning"
            title="解除占用不会取消节点上的原操作"
            description="确认后，面板会停止跟踪这项任务并释放它占用的业务目标。节点可能仍在执行原操作；本次不会取消、不会重发，结果仍未知。如节点仍在执行，请勿据此重复提交同一操作。"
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
            <dt>保留内容</dt>
            <dd>任务卡、原业务目标与编号保留在面板和业务页面，供后续核对。</dd>
          </dl>

          {submitting ? (
            <p className={styles.submittingHint} role="status" aria-live="polite">
              正在提交解除占用请求，请勿关闭窗口或重复点击…
            </p>
          ) : null}

          {feedback === null ? null : (
            <div className={styles.feedback} role="alert">
              {feedback.kind === 'rejected' ? (
                <InlineNotice
                  type="danger"
                  title="解除占用未生效，任务仍保留"
                  description={`${feedback.message}。面板不会自动重发；请确认原因后再决定是否手动重试，或在任务中心刷新核对。`}
                />
              ) : (
                <InlineNotice
                  type="warning"
                  title="解除请求结果未确认"
                  description={`${feedback.message}。面板不会自动重试；请关闭后刷新任务中心，以实际任务状态为准，不要直接重复提交。`}
                />
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
