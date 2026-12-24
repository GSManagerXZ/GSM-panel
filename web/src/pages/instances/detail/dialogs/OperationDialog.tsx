import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Modal, Spin, Tag } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../../../components/InlineNotice';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../../components/minecraftTheme/MinecraftThemeContext';
import { IconRefresh, IconSearch } from '@douyinfe/semi-icons';
import { formatChinaTime, messageOf } from '../../../../lib/format';
import { instanceDetailApi } from '../api';
import {
  describeReconcileOutcome,
  operationDetailText,
  operationPhase,
  readReconcileReceipt,
  reconcileEditAvailable,
  reconcileUnconfirmedText,
  type OperationView,
  type ReconcileOutcome,
} from '../power';
import styles from '../detail.module.css';

interface OperationDialogProps {
  visible: boolean;
  operationId: string;
  onClose: () => void;
  /** 核对得到结论后按既有模式刷新原实例（电源与在办状态据此重算）；不传时只刷新本窗口 */
  onReconciled?: () => void;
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
 * 只有后端在待核查的原生编辑单上给出 canReconcileEdit=true（仅超级管理满足条件）
 * 时，才多出「核对原保存」这一个入口：用原编号请节点核实是否应用；回执不明时
 * 只按原编号重读原单，由人决定要不要手动核对，不自动再提交。
 */
export function OperationDialog({ visible, operationId, onClose, onReconciled }: OperationDialogProps) {
  const mc = useMinecraftTheme();
  const [operation, setOperation] = useState<OperationView | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [reconciling, setReconciling] = useState(false);
  /** 只有一个提示位：结论、未确认都走同一条 InlineNotice，不叠多层 */
  const [reconcileNotice, setReconcileNotice] = useState<ReconcileOutcome | null>(null);
  /** 同步闸门：双击或连点在 React 提交状态前也会被挡住，一次只发一个核对请求 */
  const reconcileInFlightRef = useRef(false);
  /** 切窗口或关闭时取消在途核对，旧回包不再写进新窗口 */
  const reconcileAbortRef = useRef<AbortController | null>(null);
  /** 读取代次：换编号或重读后，旧 GET 的回包不落进当前窗口 */
  const scopeRef = useRef(0);

  const load = useCallback(async () => {
    // 核对请求在途时不接受另一次读取，避免旧回执盖到核对结果上
    if (reconcileInFlightRef.current) {
      return;
    }
    const scope = scopeRef.current;
    setLoading(true);
    setFailure(null);
    try {
      const result = await instanceDetailApi.operation(operationId);
      if (scopeRef.current !== scope) {
        return;
      }
      setOperation(result);
    } catch (error: unknown) {
      if (scopeRef.current !== scope) {
        return;
      }
      setFailure(`读取操作 #${operationId} 失败：${messageOf(error)}。可以重试；本窗口不会重放操作。`);
    } finally {
      if (scopeRef.current === scope) {
        setLoading(false);
      }
    }
  }, [operationId]);

  useEffect(() => {
    // 关窗也算换了一次作用域：在途核对与重读的回包都不再写进来
    scopeRef.current += 1;
    reconcileAbortRef.current?.abort();
    if (!visible) {
      return;
    }
    setOperation(undefined);
    setReconcileNotice(null);
    setReconciling(false);
    void load();
  }, [visible, load]);

  useEffect(() => () => reconcileAbortRef.current?.abort(), []);

  const handleReconcile = useCallback(async () => {
    if (reconcileInFlightRef.current) {
      return;
    }
    reconcileInFlightRef.current = true;
    const controller = new AbortController();
    reconcileAbortRef.current = controller;
    // 递增读取代次：先点刷新留下的旧 GET 回包即作废，不会盖掉这次的核对回执；
    // 旧回包的 finally 也不再关 loading，所以这里同步收掉读取态。
    const scope = ++scopeRef.current;
    setLoading(false);
    setReconciling(true);
    setReconcileNotice(null);
    // 回执不可信时只按原编号重读原单，把「要不要手动核对」留给操作者
    const reportUnconfirmed = async (reason: string) => {
      let rereadLabel: string | undefined;
      let rereadError: string | undefined;
      try {
        const fresh = await instanceDetailApi.operation(operationId);
        if (scopeRef.current !== scope) {
          return;
        }
        if ((fresh?.id ?? '') === operationId) {
          setOperation(fresh);
          rereadLabel = statusMeta(fresh.status).label;
        } else {
          rereadError = '返回的不是这个原操作';
        }
      } catch (error: unknown) {
        if (scopeRef.current !== scope) {
          return;
        }
        rereadError = messageOf(error);
      }
      setReconcileNotice({
        kind: 'undetermined',
        tone: 'warning',
        title: '核对结果未确认',
        text: reconcileUnconfirmedText({ operationId, reason, rereadLabel, rereadError }),
      });
    };
    try {
      const raw = await instanceDetailApi.reconcileEdit(operationId, controller.signal);
      // 窗口已切走或关闭：旧回包既不写状态，也不触发刷新
      if (controller.signal.aborted || scopeRef.current !== scope) {
        return;
      }
      const receipt = readReconcileReceipt(raw, operationId);
      if (receipt.kind === 'operation') {
        setOperation(receipt.operation);
        setReconcileNotice(describeReconcileOutcome(receipt.operation));
        onReconciled?.();
      } else {
        await reportUnconfirmed('返回的回执缺少原操作编号或状态，不能确认结论');
      }
    } catch (error: unknown) {
      // 取消（换窗口/关闭）不算失败，也不写提示
      if (controller.signal.aborted || scopeRef.current !== scope) {
        return;
      }
      await reportUnconfirmed(messageOf(error));
    } finally {
      if (reconcileAbortRef.current === controller) {
        reconcileAbortRef.current = null;
        reconcileInFlightRef.current = false;
        setReconciling(false);
      }
    }
  }, [operationId, onReconciled]);

  const meta = statusMeta(operation?.status);
  const steps = operation?.steps ?? [];
  const reason = operationDetailText(operation);
  const reconcileOffered = reconcileEditAvailable(operation);
  /** 已有确定结论（已应用 / 已结束）后不再给第二次核对；仍不确定时保留重试入口 */
  const reconcileSettled =
    reconcileNotice !== null && reconcileNotice.kind !== 'undetermined';
  const showReconcile = reconcileOffered || reconcileNotice !== null;
  // 有结论时按钮留在原位但禁用：不重复核对，也不让焦点与版式跳一下
  const showReconcileButton = reconcileOffered || reconcileSettled;

  return (
    <Modal
      title={`操作 #${operationId}`}
      visible={visible}
      className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mcDetail)}
      width={620}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      onCancel={onClose}
      footer={
        <div className={styles.dialogFooter}>
          <Button onClick={onClose}>关闭</Button>
          <Button icon={<IconRefresh />} loading={loading} disabled={reconciling} onClick={() => void load()}>
            刷新
          </Button>
        </div>
      }
    >
      <p className={styles.dialogNote}>
        {showReconcile
          ? '目标、结果原因和原请求编号都在下面的步骤里；界面不会重试、取消或重放这个操作。'
          : '只读查看。操作的目标、结果原因和原请求编号都在下面的步骤里；界面不会重试、取消或重放这个操作。'}
      </p>

      {failure === null ? null : (
        <InlineNotice
          type="danger"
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
              <dt>更新时间（北京时间）</dt>
              <dd className={styles.mono}>
                {operation.updatedAt === undefined ? '未返回' : formatChinaTime(operation.updatedAt)}
              </dd>
            </div>
          </dl>

          {reason === '' ? null : <p className={styles.dialogNote}>原因：{reason}</p>}

          {showReconcile ? (
            <>
              <h3 className={styles.subTitle}>原保存核对</h3>
              <p className={styles.dialogNote}>
                只核对这单原编辑是否已写入，不换目标、不重发保存、需手动启动。
              </p>

              <div className={styles.dialogBanner} role="status" aria-live="polite">
                {reconcileNotice === null ? (
                  reconciling ? <p className={styles.note}>正在按原编号核对…</p> : null
                ) : (
                  <InlineNotice
                    type={reconcileNotice.tone}
                    title={reconcileNotice.title}
                    description={reconcileNotice.text}
                  />
                )}
              </div>

              {showReconcileButton ? (
                <div className={styles.actions}>
                  <Button
                    type="primary"
                    icon={<IconSearch />}
                    loading={reconciling}
                    disabled={reconcileSettled}
                    onClick={() => void handleReconcile()}
                  >
                    核对原保存
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}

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
