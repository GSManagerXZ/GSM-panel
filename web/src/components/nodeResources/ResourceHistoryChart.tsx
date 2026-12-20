import { useId, useState, type MouseEvent } from 'react';
import type { ChartDomain, ChartSegment, ResourceVisualTone, TimedValue } from './model';
import { buildChartSegments, formatChinaClockFromMs, nearestTimedValue } from './model';
import styles from './nodeResources.module.css';

export interface ResourceChartSeries {
  key: string;
  label: string;
  tone: ResourceVisualTone;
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
const CHART_HEIGHT = 132;

const TONE_COLOR_VAR: Record<ResourceVisualTone, string> = {
  primary: 'var(--semi-color-primary)',
  info: 'var(--semi-color-info)',
  success: 'var(--semi-color-success)',
  warning: 'var(--semi-color-warning)',
};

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
 * 近 24 小时折线：使用原生 SVG + Semi 语义变量渐变填充，缺失分钟或空值由 buildChartSegments 断线。
 * 支持指针悬停十字线与精确分钟读数悬浮卡；轴文字置于 SVG 外避免非等比拉伸变形。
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
  const uid = useId().replace(/:/g, '');
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);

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
  const stepMs = Math.max(1_000, stepSeconds * 1_000);

  const handleMouseMove = (event: MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) {
      return;
    }
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    setHoverRatio(ratio);
  };

  const hoverTimeMs =
    hoverRatio === null ? null : domain.fromMs + hoverRatio * (domain.toMs - domain.fromMs);
  const hoverReadouts =
    hoverTimeMs === null
      ? []
      : series.map((item) => ({
          key: item.key,
          label: item.label,
          tone: item.tone,
          point: nearestTimedValue(item.values, hoverTimeMs, stepMs * 0.75),
        }));
  const hoverDisplayMs =
    hoverReadouts.find((entry) => entry.point !== null)?.point?.t ?? hoverTimeMs;

  return (
    <div className={styles.chartBlock}>
      <div className={styles.chartLegend}>
        {series.map((item) => (
          <span className={styles.legendItem} key={item.key}>
            <span className={styles.legendDot} data-tone={item.tone} aria-hidden="true" />
            <span>{item.label}</span>
          </span>
        ))}
        <span className={styles.chartMeta}>北京时间时间轴 · 缺失分钟断线</span>
      </div>

      <div className={styles.chartBody}>
        <div className={styles.chartAxis} aria-hidden="true">
          <span>{formatMax(max)}</span>
          <span>{formatMax(max / 2)}</span>
          <span>{formatMax(0)}</span>
        </div>
        <div className={styles.chartPlot}>
          <div
            className={styles.chartInteractiveArea}
            onMouseMove={handleMouseMove}
            onMouseLeave={() => setHoverRatio(null)}
          >
            <svg
              className={styles.chartSvg}
              viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
              preserveAspectRatio="none"
              role="img"
              aria-label={ariaLabel}
            >
              <defs>
                {series.map((item) => (
                  <linearGradient
                    key={item.key}
                    id={`hist-${uid}-${item.key}`}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop offset="0%" stopColor={TONE_COLOR_VAR[item.tone]} stopOpacity="0.26" />
                    <stop offset="100%" stopColor={TONE_COLOR_VAR[item.tone]} stopOpacity="0.01" />
                  </linearGradient>
                ))}
              </defs>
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
                        fill={`url(#hist-${uid}-${item.key})`}
                        stroke="none"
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

            {hoverRatio === null || hoverDisplayMs === null ? null : (
              <>
                <span
                  className={styles.chartCrosshair}
                  style={{ left: `${(hoverRatio * 100).toFixed(2)}%` }}
                  aria-hidden="true"
                />
                <div
                  className={styles.chartHoverTip}
                  data-align={hoverRatio > 0.62 ? 'right' : 'left'}
                  style={{ left: `${(hoverRatio * 100).toFixed(2)}%` }}
                  aria-hidden="true"
                >
                  <span className={styles.chartHoverTime}>
                    {formatChinaClockFromMs(hoverDisplayMs)} 北京时间
                  </span>
                  <div className={styles.chartHoverRows}>
                    {hoverReadouts.map((entry) => (
                      <span className={styles.chartHoverRow} key={entry.key}>
                        <span className={styles.legendDot} data-tone={entry.tone} />
                        <span className={styles.chartHoverLabel}>{entry.label}</span>
                        <span className={styles.chartHoverVal}>
                          {entry.point === null || entry.point.value === null
                            ? '缺失'
                            : formatMax(entry.point.value)}
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
          <div className={styles.chartTimeAxis} aria-hidden="true">
            <span>{formatChinaClockFromMs(domain.fromMs)}</span>
            <span>{formatChinaClockFromMs(midTime)}</span>
            <span>{formatChinaClockFromMs(domain.toMs)}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
