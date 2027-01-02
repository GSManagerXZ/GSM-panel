import { Button, Tooltip } from '@douyinfe/semi-ui';
import { IconPlay, IconRefresh, IconStop } from '@douyinfe/semi-icons';
import {
  applyPowerBlocks,
  applyStoragePowerBlock,
  powerButtons,
  type PowerAction,
} from './model';
import styles from './detail.module.css';
import type { InstanceStorageState } from '../../../api/instances';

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
  /** 磁盘配额锁定只抑制启停中的开启/重启，停服与立即终止保持可用 */
  storage?: Pick<InstanceStorageState, 'locked' | 'reason'>;
  onAction: (action: PowerAction) => void;
}

function iconOf(action: PowerAction) {
  if (action === 'start') {
    return <IconPlay />;
  }
  if (action === 'restart') {
    return <IconRefresh />;
  }
  return <IconStop />;
}

function typeOf(action: PowerAction): 'warning' | 'danger' | 'tertiary' {
  if (action === 'restart') {
    return 'warning';
  }
  if (action === 'stop' || action === 'forceStop') {
    return 'danger';
  }
  return 'tertiary';
}

function classOf(action: PowerAction): string {
  switch (action) {
    case 'start':
      return `${styles.powerBtn} ${styles.powerBtnStart}`;
    case 'restart':
      return `${styles.powerBtn} ${styles.powerBtnRestart}`;
    case 'stop':
      return `${styles.powerBtn} ${styles.powerBtnStop}`;
    case 'forceStop':
      return `${styles.powerBtn} ${styles.powerBtnForceStop}`;
  }
}

/**
 * 电源组：位置固定、按状态换形（绿开启 / 黄重启 / 红停止 / 实心红立即终止）。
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
  storage,
  onAction,
}: PowerBarProps) {
  const baseButtons = applyPowerBlocks(
    powerButtons({
      state,
      hasRun,
      busy: busy || blockedReason !== undefined,
      gracefulStop,
      forceStop,
    }),
    blockedActions,
  );
  const buttons = applyStoragePowerBlock(baseButtons, {
    locked: storage?.locked === true,
    ...(storage?.reason === undefined ? {} : { reason: storage.reason }),
  });
  const hint =
    blockedReason ??
    buttons.find((button) => button.disabled)?.hint ??
    '';

  return (
    <div className={styles.powerGroup} role="group" aria-label="电源操作">
      <div className={styles.powerRow}>
        {buttons.map((button) => (
          <Tooltip key={button.action} content={button.hint} trigger="hover">
            <Button
              type={typeOf(button.action)}
              theme={button.action === 'start' || button.action === 'forceStop' ? 'solid' : 'light'}
              icon={iconOf(button.action)}
              className={classOf(button.action)}
              loading={activeAction === button.action}
              disabled={button.disabled}
              onClick={() => onAction(button.action)}
            >
              {button.label}
            </Button>
          </Tooltip>
        ))}
      </div>
      {hint === '' ? null : <p className={styles.powerHint}>{hint}</p>}
    </div>
  );
}
