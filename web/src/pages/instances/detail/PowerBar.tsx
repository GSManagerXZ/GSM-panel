import type { ReactNode } from 'react';
import { Tooltip } from '@douyinfe/semi-ui';
import { IconPlay, IconRefresh, IconStop } from '@douyinfe/semi-icons';
import { applyPowerBlocks, powerButtons, type PowerAction } from './model';
import styles from './detail.module.css';

interface PowerBarProps {
  state: string | undefined;
  hasRun: boolean;
  busy: boolean;
  /** 节点核实的正常停止 / 立即终止能力；false 时按钮禁用并说明 */
  gracefulStop: boolean;
  forceStop: boolean;
  /** 已有在办操作的动作：只阻塞同名动作，不连带锁死立即终止 */
  blockedActions: PowerAction[];
  /** 正在派发（HTTP 尚未返回）的动作；受理后不再占用按钮 */
  activeAction?: PowerAction | null;
  /** 删除中等整体阻塞原因 */
  blockedReason?: string;
  onAction: (action: PowerAction) => void;
  /** 电源组右侧附属工具（例如刷新按钮） */
  trailing?: ReactNode;
}

function iconOf(action: PowerAction, loading: boolean) {
  if (action === 'start') {
    return <IconPlay size="small" />;
  }
  if (action === 'restart') {
    return <IconRefresh size="small" className={loading ? styles.powerSpin : undefined} />;
  }
  return <IconStop size="small" />;
}

/**
 * 电源组：位置固定、按状态换形（对齐原型语义电源条）。
 * 禁用的按钮仍保留文字与原因，触屏与键盘用户不需要悬停也能知道为什么不能点。
 * 「已受理」只出现在 HTTP 返回之后，轮询期间不锁死独立的立即终止。
 */
export function PowerBar({
  state,
  hasRun,
  busy,
  gracefulStop,
  forceStop,
  blockedActions,
  activeAction,
  blockedReason,
  onAction,
  trailing,
}: PowerBarProps) {
  const buttons = applyPowerBlocks(
    powerButtons({
      state,
      hasRun,
      busy: busy || blockedReason !== undefined,
      gracefulStop,
      forceStop,
    }),
    blockedActions,
  );
  const hint =
    blockedReason ??
    buttons.find((button) => button.disabled)?.hint ??
    buttons[0]?.hint ??
    '';

  return (
    <div className={styles.powerGroup} role="group" aria-label="电源操作">
      <div className={styles.powerRow}>
        {buttons.map((button) => {
          const isLoading = activeAction === button.action;
          return (
            <Tooltip key={button.action} content={button.hint} trigger="hover">
              <span className={styles.powerTipWrap}>
                <button
                  type="button"
                  className={styles.powerBtn}
                  data-action={button.action}
                  data-loading={isLoading ? 'true' : undefined}
                  disabled={button.disabled || isLoading}
                  aria-busy={isLoading ? true : undefined}
                  onClick={() => onAction(button.action)}
                >
                  {iconOf(button.action, isLoading)}
                  <span>{isLoading ? `${button.label}中…` : button.label}</span>
                </button>
              </span>
            </Tooltip>
          );
        })}
        {trailing === undefined ? null : (
          <>
            <span className={styles.heroDivider} aria-hidden="true" />
            {trailing}
          </>
        )}
      </div>
      {hint === '' ? null : <p className={styles.powerHint}>{hint}</p>}
    </div>
  );
}
