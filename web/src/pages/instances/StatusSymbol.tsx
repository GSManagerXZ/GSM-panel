import { Tooltip } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconHelpCircle,
  IconMinusCircle,
  IconPlayCircle,
  IconSpin,
} from '@douyinfe/semi-icons';
import type { InstanceListStatusView } from './listModel';
import styles from './instances.module.css';

function symbolBadgeClass(view: InstanceListStatusView): string {
  switch (view.symbol) {
    case 'running':
      return `${styles.statusSymbol} ${styles.statusSymbolRunning}`;
    case 'transitioning':
      return `${styles.statusSymbol} ${styles.statusSymbolTransitioning}`;
    case 'stopped':
      return `${styles.statusSymbol} ${styles.statusSymbolStopped}`;
    case 'unknown':
      return `${styles.statusSymbol} ${styles.statusSymbolUnknown}`;
    case 'anomaly-error':
      return `${styles.statusSymbol} ${styles.statusSymbolError}`;
    case 'anomaly-warning':
      return `${styles.statusSymbol} ${styles.statusSymbolWarning}`;
    case 'anomaly-working':
      return `${styles.statusSymbol} ${styles.statusSymbolWorking}`;
  }
}

function symbolGlyph(view: InstanceListStatusView) {
  switch (view.symbol) {
    case 'running':
      return <IconPlayCircle size="small" aria-hidden="true" />;
    case 'transitioning':
      return <IconSpin spin size="small" aria-hidden="true" />;
    case 'stopped':
      return <IconMinusCircle size="small" aria-hidden="true" />;
    case 'unknown':
      return <IconHelpCircle size="small" aria-hidden="true" />;
    case 'anomaly-error':
    case 'anomaly-warning':
      return <IconAlertTriangle size="small" aria-hidden="true" />;
    case 'anomaly-working':
      return <IconAlertCircle size="small" aria-hidden="true" />;
  }
}

/**
 * 实例列表「状态」列纯图标符号展示：不渲染文字，不使用呼吸灯。
 * 正常时显示电源状态图标；实例维护状态不正常时显示异常图标，悬停查看具体原因。
 */
export function InstanceStatusSymbol({ view }: { view: InstanceListStatusView }) {
  const tooltipContent = (
    <div className={styles.statusTooltip}>
      <div className={styles.statusTooltipTitle}>{view.title}</div>
      {view.detail === '' ? null : (
        <div className={styles.statusTooltipDetail}>{view.detail}</div>
      )}
    </div>
  );

  return (
    <Tooltip content={tooltipContent} trigger="hover" position="top">
      <span
        className={symbolBadgeClass(view)}
        role="img"
        tabIndex={0}
        aria-label={view.ariaLabel}
      >
        {symbolGlyph(view)}
      </span>
    </Tooltip>
  );
}
