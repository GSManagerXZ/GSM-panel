import type { ChartDomain, ChartSegment, TimedValue } from './model';
import { buildChartSegments, formatUtcClockFromMs } from './model';
import styles from './nodeResources.module.css';

export interface ResourceChartSeries {
  key: string;
  label: string;
  tone: 'primary' | 'info' | 'success' | 'warning';
  values: TimedValue[];
}

interface ResourceHistoryChartProps {
  series: ResourceChartSeries[];
  domain: ChartDomain | null;
  stepSeconds: number;
  maxValue: number;
  formatMax: (value: number) => string;
  emptyText: string;
  ariaLabel: string;
}

const CHART_WIDTH = 600;
const CHART_HEIGHT = 126;

function seriesHasValues(series: ResourceChartSeries[]): boolean {
  return series.some((item) => item.values.some((value) => value.value !== null));
}

function seriesSegments(
  item: ResourceChartSeries,
  domain: ChartDomain | null,
  stepSeconds: number,
  maxValue: number,
): ChartSegment[] {
  if (domain === null) {
    return [];
  }
  return buildChartSegments(
    item.values,
    domain,
    stepSeconds,
    CHART_WIDTH,
    CHART_HEIGHT,
    maxValue,
  );
}

/**
 * 近 24 小时折线：不用图表库，直接画 SVG；缺失分钟或空值由 buildChartSegments 断线。
 * 轴文字放在 SVG 外，避免非等比拉伸导致字变形。
 */
export function ResourceHistoryChart({
  series,
  domain,
  stepSeconds,
  maxValue,
  formatMax,
  emptyText,
  ariaLabel,
}: ResourceHistoryChartProps) {
  const hasValues = seriesHasValues(series);
  const segments = series.map((item) => ({
    item,
    paths: seriesSegments(item, domain, stepSeconds, maxValue),
  }));
  const showArea = series.length === 1;

  if (domain === null || !hasValues) {
    return (
      <div className={styles.chartEmpty} role="status">
        {emptyText}
      </div>
    );
  }

  const midTime = domain.fromMs + (domain.toMs - domain.fromMs) / 2;
  const max = maxValue > 0 ? maxValue : 1;

  return (
    <div className={styles.chartBlock}>
      <div className={styles.chartLegend}>
        {series.map((item) => (
          <span className={styles.legendItem} key={item.key}>
            <span className={styles.legendDot} data-tone={item.tone} aria-hidden="true" />
            <span>{item.label}</span>
          </span>
        ))}
        <span className={styles.chartMeta}>UTC 时间轴 · 缺失分钟断线</span>
      </div>

      <div className={styles.chartBody}>
        <div className={styles.chartAxis} aria-hidden="true">
          <span>{formatMax(max)}</span>
          <span>{formatMax(max / 2)}</span>
          <span>{formatMax(0)}</span>
        </div>
        <div className={styles.chartPlot}>
          <svg
            className={styles.chartSvg}
            viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={ariaLabel}
          >
            <line
              x1="0"
              y1="1"
              x2={CHART_WIDTH}
              y2="1"
              className={styles.chartGridLine}
              vectorEffect="non-scaling-stroke"
            />
            <line
              x1="0"
              y1={CHART_HEIGHT / 2}
              x2={CHART_WIDTH}
              y2={CHART_HEIGHT / 2}
              className={styles.chartGridLine}
              vectorEffect="non-scaling-stroke"
            />
            <line
              x1="0"
              y1={CHART_HEIGHT - 1}
              x2={CHART_WIDTH}
              y2={CHART_HEIGHT - 1}
              className={styles.chartGridLine}
              vectorEffect="non-scaling-stroke"
            />
            {segments.map(({ item, paths }) =>
              paths.map((path, index) => (
                <g key={`${item.key}-${index}`}>
                  {showArea ? (
                    <path
                      d={path.area}
                      className={styles.chartArea}
                      data-tone={item.tone}
                    />
                  ) : null}
                  <path
                    d={path.line}
                    className={styles.chartLine}
                    data-tone={item.tone}
                    vectorEffect="non-scaling-stroke"
                  />
                </g>
              )),
            )}
          </svg>
          <div className={styles.chartTimeAxis} aria-hidden="true">
            <span>{formatUtcClockFromMs(domain.fromMs)}</span>
            <span>{formatUtcClockFromMs(midTime)}</span>
            <span>{formatUtcClockFromMs(domain.toMs)}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
