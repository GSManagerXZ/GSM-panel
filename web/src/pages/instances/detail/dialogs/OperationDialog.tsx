import { useCallback, useEffect, useState } from 'react';
import { Banner, Button, Modal, Spin, Tag } from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import { messageOf } from '../../../../lib/format';
import { instanceDetailApi } from '../api';
import { operationDetailText, operationPhase, type OperationView } from '../power';
import styles from '../detail.module.css';

interface OperationDialogProps {
  visible: boolean;
  operationId: string;
  onClose: () => void;
}

type StatusColor = 'green' | 'red' | 'amber' | 'blue' | 'grey';

function statusMeta(status: string | undefined): { label: string; color: StatusColor } {
  switch (operationPhase(status)) {
    case 'completed':
      return { label: '已完成', color: 'green' };
    case 'failed':
      return { label: '失败', color: 'red' };
    case 'needsReview':
      return { label: '待核查', color: 'amber' };
    case 'pending':
      return { label: '在办', color: 'blue' };
    default:
      return { label: (status ?? '').trim() === '' ? '未返回' : (status as string), color: 'grey' };
  }
}

/**
 * 只读操作详情：按当前操作编号取目标、结果原因与原编号，供管理员核对，
 * 不提供重试、取消或重放；内容直接来自 GET /instance-operations/{op}。
 */
export function OperationDialog({ visible, operationId, onClose }: OperationDialogProps) {
  const [operation, setOperation] = useState<OperationView | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setFailure(null);
    try {
      const result = await instanceDetailApi.operation(operationId);
      setOperation(result);
    } catch (error: unknown) {
      setFailure(`读取操作 #${operationId} 失败：${messageOf(error)}。可以重试；本窗口不会重放操作。`);
    } finally {
      setLoading(false);
    }
  }, [operationId]);

  useEffect(() => {
    if (!visible) {
      return;
    }
    setOperation(undefined);
    void load();
  }, [visible, load]);

  const meta = statusMeta(operation?.status);
  const steps = operation?.steps ?? [];
  const reason = operationDetailText(operation);

  return (
    <Modal
      title={`操作 #${operationId}`}
      visible={visible}
      width={620}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      onCancel={onClose}
      footer={
        <div className={styles.dialogFooter}>
          <Button onClick={onClose}>关闭</Button>
          <Button icon={<IconRefresh />} loading={loading} onClick={() => void load()}>
            刷新
          </Button>
        </div>
      }
    >
      <p className={styles.dialogNote}>
        只读查看。操作的目标、结果原因和原请求编号都在下面的步骤里；界面不会重试、取消或重放这个操作。
      </p>

      {failure === null ? null : (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          className={styles.dialogBanner}
          description={failure}
        />
      )}

      {operation === undefined ? (
        loading ? (
          <div className={styles.memberLoading} role="status" aria-live="polite">
            <Spin size="small" /> 正在读取操作…
          </div>
        ) : null
      ) : (
        <>
          <dl className={styles.dialogFacts}>
            <div>
              <dt>状态</dt>
              <dd>
                <Tag size="small" color={meta.color}>
                  {meta.label}
                </Tag>
              </dd>
            </div>
            <div>
              <dt>动作</dt>
              <dd>{operation.action ?? '未返回'}</dd>
            </div>
            <div>
              <dt>实例</dt>
              <dd className={styles.mono}>{operation.instanceId ?? '未返回'}</dd>
            </div>
            <div>
              <dt>更新时间</dt>
              <dd className={styles.mono}>{operation.updatedAt ?? '未返回'}</dd>
            </div>
          </dl>

          {reason === '' ? null : <p className={styles.dialogNote}>原因：{reason}</p>}

          <h3 className={styles.subTitle}>步骤（{steps.length}）</h3>
          {steps.length === 0 ? (
            <p className={styles.note}>
              服务端没有返回步骤细节：普通用户不会拿到下层步骤；若这是别人发起的管理操作，请以操作状态与审计记录为准。
            </p>
          ) : (
            <ul className={styles.stepList}>
              {steps.map((step, index) => {
                const stepStatus = (step.status ?? '').trim();
                // 后端用 status='leftUnchanged' 表示该步保持原状，不是布尔字段
                const kept = stepStatus.toLowerCase() === 'leftunchanged';
                const meta = kept ? { label: '保留', color: 'grey' as const } : statusMeta(stepStatus);
                return (
                  <li key={`${step.action ?? 'step'}-${index}`} className={styles.stepRow}>
                    <div className={styles.stepHead}>
                      <span className={styles.stepIndex}>#{index + 1}</span>
                      <span>{step.action ?? '未命名动作'}</span>
                      {step.target === undefined || step.target === '' ? null : (
                        <span className={styles.mono}>{step.target}</span>
                      )}
                      <Tag size="small" color={meta.color}>
                        {meta.label}
                      </Tag>
                    </div>
                    {step.message === undefined || step.message === '' ? null : (
                      <p className={styles.stepText}>{step.message}</p>
                    )}
                    <p className={styles.stepMeta}>
                      请求编号 <span className={styles.mono}>{step.requestId ?? '未返回'}</span>
                      {' · '}
                      任务 <span className={styles.mono}>{step.taskId ?? '未返回'}</span>
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </Modal>
  );
}
