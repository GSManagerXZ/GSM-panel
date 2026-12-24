import { Button, Tag } from '@douyinfe/semi-ui';
import type { OperationEntry } from './useTunnelOperations';
import { operationItemText, operationPhaseMeta, operationProgressText, operationSummary } from './model';
import styles from './tunnels.module.css';

interface OperationReceiptsProps {
  entries: OperationEntry[];
  onRecheck: (operationId: string) => void;
  onDismiss: (operationId: string) => void;
}

/**
 * 原操作回执：展示操作编号、阶段、逐项结果与失败原因。
 * 未确认的结果不写成完成；可按原编号重新核对，或关闭本地回执（不取消节点任务）。
 */
export function OperationReceipts({ entries, onRecheck, onDismiss }: OperationReceiptsProps) {
  if (entries.length === 0) {
    return null;
  }
  return (
    <section className={styles.receiptList} aria-label="操作回执">
      {entries.map(({ record, result, error, checking }) => {
        const meta = operationPhaseMeta(result?.phase ?? (checking ? 'pending' : 'unknown'));
        return (
          <article key={record.operationId} className={styles.receipt} aria-live="polite">
            <div className={styles.receiptHead}>
              <div className={styles.receiptTitleRow}>
                <Tag size="small" type="light" color={meta.tone}>
                  {checking && result === undefined ? '正在核对' : meta.label}
                </Tag>
                <strong className={styles.receiptTitle}>{record.label}</strong>
              </div>
              <span className={styles.receiptMeta}>
                操作编号 <code className={styles.mono}>{record.operationId}</code>
              </span>
            </div>

            {result !== undefined ? <p className={styles.receiptSummary}>{operationSummary(result)}</p> : null}

            {result !== undefined && result.items.length > 0 ? (
              <ul className={styles.receiptItems}>
                {result.items.map((item, index) => (
                  <li key={`${record.operationId}-item-${index}`}>
                    {operationItemText(item, index)}
                    {item.progress !== undefined && operationProgressText(item.progress) !== '' ? (
                      <span className={styles.receiptProgress}>
                        进度：{operationProgressText(item.progress)}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}

            {checking ? (
              <p className={styles.receiptNote} role="status">
                正在按原操作编号核对结果；节点任务已在执行，关闭页面不会取消，也不会重发操作。
              </p>
            ) : null}

            {error !== undefined && error !== '' ? (
              <p className={styles.receiptError} role="alert">
                按原编号查询失败：{error}。原编号已保留，可重新核对，不会重发操作。
              </p>
            ) : null}

            {result?.phase === 'needsReview' && !checking ? (
              <p className={styles.receiptNote}>
                节点尚未确认最终结果。请先查看刷新后的列表；需要时按原编号重新核对，不会重发操作。
              </p>
            ) : null}

            {!checking ? (
              <div className={styles.receiptActions}>
                <Button size="small" onClick={() => onRecheck(record.operationId)}>
                  重新核对原编号
                </Button>
                <Button size="small" theme="borderless" onClick={() => onDismiss(record.operationId)}>
                  关闭回执
                </Button>
              </div>
            ) : null}
          </article>
        );
      })}
    </section>
  );
}
