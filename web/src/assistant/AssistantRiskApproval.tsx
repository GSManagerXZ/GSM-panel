import { Button } from '@douyinfe/semi-ui';
import { IconAlertTriangle } from '@douyinfe/semi-icons';
import type { AssistantInteraction } from '../api/assistant';
import { isApprovalReady, type InteractionAction } from './model';
import styles from './assistant.module.css';

interface AssistantRiskApprovalProps {
  interaction: AssistantInteraction;
  busy: boolean;
  locked: boolean;
  pendingAction: InteractionAction | null;
  onApprove: () => void;
  onDeny: () => void;
}

function factText(value: string | undefined): string {
  return value !== undefined && value.trim() !== '' ? value : '未提供';
}

/**
 * 高风险操作审批：独立视觉区（浅 danger 底 + 全边框），与聊天记录和输入框分开。
 * - interaction.prompt 是面板后端给出的确认提醒，与后端核实的结构化操作信息分区展示，均为纯文本；
 * - interaction.details 是后端核实并固定的本次操作请求预览（可能较长），在确认按钮之前完整可读：
 *   保留换行与缩进、长行折行，随审批区整体滚动展开，不设内部高度上限或吸底遮挡；
 * - 外层审批区本身可聚焦滚动，按钮排在全部详情之后：键盘 Tab/方向键与触屏滚动都能逐项读完再决定；
 * - 只提供「批准执行」「拒绝」，不提供跳过；对象/操作/影响任一缺失时不能批准；
 * - 点击后 Provider 同步封存交互并禁用两键，失败后也保持封存，只走新建对话/任务中心核对路径。
 */
export function AssistantRiskApproval({
  interaction,
  busy,
  locked,
  pendingAction,
  onApprove,
  onDeny,
}: AssistantRiskApprovalProps) {
  if (interaction.kind !== 'risk') return null;

  const ready = isApprovalReady(interaction);
  const approveLoading = busy && pendingAction === 'approve';
  const denyLoading = busy && pendingAction === 'deny';
  const approveDisabled = busy ? !approveLoading : locked || !ready;
  const denyDisabled = busy ? !denyLoading : locked;

  return (
    <div className={styles.riskZone} role="group" aria-labelledby="assistant-risk-title">
      <div className={styles.riskHead}>
        <IconAlertTriangle aria-hidden="true" className={styles.riskIcon} />
        <h3 id="assistant-risk-title" className={styles.riskTitle}>
          需要你确认的操作
        </h3>
      </div>
      <p className={styles.riskHint}>
        批准后，面板会重新核对权限与目标，再提交操作；受理不等于执行完成。请逐项核对对象与影响，再选择批准执行或拒绝；聊天区的消息与跳过不适用于这里的确认。详情较长时，请在本区内滚动查看完整的目标、影响与参数。
      </p>

      <div className={styles.riskSection}>
        <span className={styles.riskLabel}>确认提醒</span>
        <p className={styles.riskPrompt}>
          {interaction.prompt.trim() === '' ? '面板未提供确认提醒，请以操作信息为准。' : interaction.prompt}
        </p>
      </div>

      <div className={styles.riskSection}>
        <span className={styles.riskLabel}>操作信息（由面板后端核实）</span>
        <dl className={styles.riskFacts}>
          <div className={styles.riskFact}>
            <dt>对象</dt>
            <dd>{factText(interaction.target)}</dd>
          </div>
          <div className={styles.riskFact}>
            <dt>操作</dt>
            <dd>{factText(interaction.operation)}</dd>
          </div>
          <div className={styles.riskFact}>
            <dt>影响</dt>
            <dd>{factText(interaction.consequence)}</dd>
          </div>
        </dl>
      </div>

      {typeof interaction.details === 'string' && interaction.details.trim() !== '' ? (
        <div className={styles.riskSection}>
          <span className={styles.riskLabel}>操作请求预览（由面板后端核实）</span>
          <pre className={styles.riskDetails}>
            {interaction.details}
          </pre>
        </div>
      ) : null}

      {!ready ? (
        <p className={styles.riskIncomplete} role="status">
          审批信息不完整，无法批准本次操作。可以拒绝，或新建对话后重试。
        </p>
      ) : null}

      <div className={`${styles.cardActions} ${styles.riskActions}`}>
        <Button
          theme="light"
          type="tertiary"
          loading={denyLoading}
          disabled={denyDisabled}
          onClick={onDeny}
        >
          拒绝
        </Button>
        <Button
          theme="solid"
          type="danger"
          loading={approveLoading}
          disabled={approveDisabled}
          onClick={onApprove}
        >
          批准执行
        </Button>
      </div>

      {locked && busy ? (
        <p className={styles.riskStatus} role="status">
          正在提交审批结果，请稍候…
        </p>
      ) : null}
      {locked && !busy ? (
        <p className={styles.riskStatusLocked} role="status">
          本次审批已提交，批准与拒绝已锁定；请按下方说明核对结果。
        </p>
      ) : null}
    </div>
  );
}
