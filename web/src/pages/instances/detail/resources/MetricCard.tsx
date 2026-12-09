import type { ReactNode } from 'react';
import { InfoHint } from '../InfoHint';
import { chartAreaPath, chartBounds, chartPath } from '../model';
import styles from '../detail.module.css';

interface MetricCardProps {
  icon: ReactNode;
  label: string;
  /** 当前值文本；缺失时传「不可用」，不传 0 */
  valueText: string;
  /** 可选附加限额，如 / 2 GiB */
  subValue?: string;
  /** 口径与来源，收进问号浮层按需查看 */
  hint: string;
  values: number[];
  formatValue: (value: number) => string;
  tone: 'cpu' | 'memory' | 'network';
}

/**
 * 图标优先的紧凑面积折线图卡：保留数值与刻度，口径说明收进 ? 悬停/点击浮层。
 */
export function MetricCard({
  icon,
  label,
  valueText,
  subValue,
  hint,
  values,
  formatValue,
  tone,
}: MetricCardProps) {
  const bounds = chartBounds(values);
  const line = chartPath(values);
  const area = chartAreaPath(values);
  const summary =
    values.length === 0
      ? `${label}：${valueText}，暂无历史样本`
      : `${label}：${valueText}，最近 ${values.length} 个样本，最高 ${formatValue(bounds.max)}，最低 ${formatValue(bounds.min)}`;

  return (
    <article className={styles.metric} data-tone={tone}>
      <div className={styles.metricHead}>
        <span className={styles.metricTitleGroup}>
          <span className={styles.metricIcon} aria-hidden="true">
            {icon}
          </span>
          <span className={styles.metricLabel}>{label}</span>
          <InfoHint label={`${label} 口径说明`} content={hint} />
        </span>
        <span className={styles.metricValue}>
          {valueText}
          {subValue ? <span className={styles.metricSubValue}>{subValue}</span> : null}
        </span>
      </div>
      <div className={styles.metricPlot}>
        <div className={styles.metricAxis} aria-hidden="true">
          <span>{values.length === 0 ? '—' : formatValue(bounds.max)}</span>
          <span>{values.length === 0 ? '—' : formatValue(bounds.mid)}</span>
          <span>{values.length === 0 ? '—' : formatValue(bounds.min)}</span>
        </div>
        {line === '' ? (
          <p className={styles.metricEmpty}>
            {values.length === 0 ? '等待样本' : '采样中…'}
          </p>
        ) : (
          <svg
            className={styles.metricSvg}
            viewBox="0 0 100 32"
            preserveAspectRatio="none"
            role="img"
            aria-label={summary}
          >
            <line x1="0" y1="2" x2="100" y2="2" className={styles.metricGridLine} vectorEffect="non-scaling-stroke" />
            <line x1="0" y1="16" x2="100" y2="16" className={styles.metricGridLine} vectorEffect="non-scaling-stroke" />
            <line x1="0" y1="30" x2="100" y2="30" className={styles.metricGridLine} vectorEffect="non-scaling-stroke" />
            <path d={area} className={styles.metricArea} />
            <path d={line} className={styles.metricLine} vectorEffect="non-scaling-stroke" />
          </svg>
        )}
      </div>
    </article>
  );
}
