import styles from '../detail.module.css';
import { chartAreaPath, chartBounds, chartPath } from '../model';

interface MetricCardProps {
  label: string;
  /** 当前值文本；缺失时传「不可用」，不传 0 */
  valueText: string;
  /** 口径与来源，例如「100% = 1 个逻辑核」「来自最近一份样本」 */
  hint: string;
  values: number[];
  formatValue: (value: number) => string;
  tone: 'cpu' | 'memory' | 'network';
}

/**
 * 带水平参考线的面积折线图：SVG 只画趋势，数值与刻度用文本给出，
 * 这样读屏和窄屏都能拿到确切数字，不依赖图形。
 */
export function MetricCard({ label, valueText, hint, values, formatValue, tone }: MetricCardProps) {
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
        <span className={styles.metricLabel}>{label}</span>
        <span className={styles.metricValue}>{valueText}</span>
      </div>
      <div className={styles.metricPlot}>
        <div className={styles.metricAxis} aria-hidden="true">
          <span>{values.length === 0 ? '—' : formatValue(bounds.max)}</span>
          <span>{values.length === 0 ? '—' : formatValue(bounds.mid)}</span>
          <span>{values.length === 0 ? '—' : formatValue(bounds.min)}</span>
        </div>
        {line === '' ? (
          <p className={styles.metricEmpty}>
            {values.length === 0 ? '等待样本' : '只有一个样本，等待更多数据再画趋势'}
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
      <p className={styles.metricHint}>{hint}</p>
    </article>
  );
}
