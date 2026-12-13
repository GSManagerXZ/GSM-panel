import { useId } from 'react';
import type { ChartDomain, ResourceVisualTone, TimedValue } from './model';
import { buildChartSegments } from './model';
import styles from './nodeResources.module.css';

export interface MiniSparklineSeries {
  key: string;
  tone: ResourceVisualTone;
  values: TimedValue[];
}

interface MiniSparklineProps {
  series: MiniSparklineSeries[];
  domain: ChartDomain | null;
  stepSeconds: number;
  maxValue: number;
  height?: number;
  ariaLabel: string;
}

const VIEW_WIDTH = 220;

const TONE_COLOR_VAR: Record<ResourceVisualTone, string> = {
  primary: 'var(--semi-color-primary)',
  info: 'var(--semi-color-info)',
  success: 'var(--semi-color-success)',
  warning: 'var(--semi-color-warning)',
};

/**
 * 紧凑卡片级微趋势图：严格复用 buildChartSegments 断线规则（缺失分钟不补 0），
 * 使用 Semi 语义变量绘制柔和垂直渐变面积与圆角描边，天然跟随明暗主题。
 */
export function MiniSparkline({
  series,
  domain,
  stepSeconds,
  maxValue,
  height = 38,
  ariaLabel,
}: MiniSparklineProps) {
  const uid = useId().replace(/:/g, '');
  const hasValues = series.some((item) => item.values.some((point) => point.value !== null));

  if (domain === null || !hasValues) {
    return (
      <div
        className={styles.sparklineEmpty}
        style={{ height }}
        aria-label={`${ariaLabel}（暂无趋势样本）`}
      >
        <span className={styles.sparklineEmptyLine} aria-hidden="true" />
      </div>
    );
  }

  const max = maxValue > 0 ? maxValue : 1;
  const computed = series.map((item) => ({
    item,
    segments: buildChartSegments(item.values, domain, stepSeconds, VIEW_WIDTH, height, max),
  }));
  const hasSegments = computed.some((entry) => entry.segments.length > 0);
  if (!hasSegments) {
    return (
      <div
        className={styles.sparklineEmpty}
        style={{ height }}
        aria-label={`${ariaLabel}（历史点不足）`}
      >
        <span className={styles.sparklineEmptyLine} aria-hidden="true" />
      </div>
    );
  }

  const showArea = series.length === 1;

  return (
    <div className={styles.sparklineWrap} style={{ height }}>
      <svg
        className={styles.sparklineSvg}
        viewBox={`0 0 ${VIEW_WIDTH} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={ariaLabel}
      >
        <defs>
          {series.map((item) => (
            <linearGradient
              key={item.key}
              id={`spark-${uid}-${item.key}`}
              x1="0"
              y1="0"
              x2="0"
              y2="1"
            >
              <stop offset="0%" stopColor={TONE_COLOR_VAR[item.tone]} stopOpacity="0.28" />
              <stop offset="100%" stopColor={TONE_COLOR_VAR[item.tone]} stopOpacity="0.01" />
            </linearGradient>
          ))}
        </defs>
        <line
          x1="0"
          y1={height / 2}
          x2={VIEW_WIDTH}
          y2={height / 2}
          className={styles.sparklineMidline}
          vectorEffect="non-scaling-stroke"
        />
        {computed.map(({ item, segments }) =>
          segments.map((segment, index) => (
            <g key={`${item.key}-${index}`}>
              {showArea ? (
                <path
                  d={segment.area}
                  fill={`url(#spark-${uid}-${item.key})`}
                  stroke="none"
                />
              ) : null}
              <path
                d={segment.line}
                className={styles.sparklineLine}
                data-tone={item.tone}
                vectorEffect="non-scaling-stroke"
              />
            </g>
          )),
        )}
      </svg>
    </div>
  );
}
