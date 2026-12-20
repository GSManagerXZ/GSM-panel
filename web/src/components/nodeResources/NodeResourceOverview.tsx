import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Empty, Popover, Progress, Skeleton, Tag } from '@douyinfe/semi-ui';
import {
  IconArrowDown,
  IconArrowUp,
  IconBolt,
  IconDisc,
  IconGlobe,
  IconLayers,
  IconRefresh,
} from '@douyinfe/semi-icons';
import type { NodeResourceSample } from '../../api/nodeResources';
import { InlineNotice } from '../../components/InlineNotice';
import { StatusDot } from '../../components/StatusDot';
import { useNodeResources } from './useNodeResources';
import { CoreUsageGrid } from './CoreUsageGrid';
import { ResourceHistoryChart, type ResourceChartSeries } from './ResourceHistoryChart';
import {
  chartMaxValue,
  coreCountText,
  cpuModelText,
  formatByteValue,
  formatPercent,
  formatRate,
  formatRateString,
  historyDomain,
  historyRangeText,
  historyValueSeries,
  memoryModuleSpec,
  memoryModuleTitle,
  memoryUsedPercent,
  parseByteString,
  resourceDisplayState,
  resourceStateMeta,
  resourceStateNotice,
  sampleTimeText,
  usageStrokeColor,
} from './model';
import styles from './nodeResources.module.css';

interface NodeResourceOverviewProps {
  nodeId: string;
  nodeName?: string;
  /** 单节点概览显示节点名；节点详情已有标题时不重复 */
  showNodeName?: boolean;
  /** 普通用户或多节点概览不要传 true，避免任何宿主指标请求 */
  enabled?: boolean;
}

interface MetricTileProps {
  icon: ReactNode;
  label: string;
  tone: 'primary' | 'info' | 'success' | 'warning';
  value: ReactNode;
  sub?: ReactNode;
  progress?: { percent: number | null; ariaLabel: string };
  chart: ReactNode;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

function MetricTile({
  icon,
  label,
  tone,
  value,
  sub,
  progress,
  chart,
  onMouseEnter,
  onMouseLeave,
}: MetricTileProps) {
  return (
    <article
      className={styles.metric}
      data-tone={tone}
      aria-label={`${label}指标`}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className={styles.metricHead}>
        <span className={styles.metricTitle}>
          <span className={styles.metricIcon} aria-hidden="true">
            {icon}
          </span>
          <span className={styles.metricLabel}>{label}</span>
        </span>
        <span className={styles.metricValue}>{value}</span>
      </div>
      {progress === undefined ? null : (
        <div className={styles.metricProgress}>
          <Progress
            percent={
              progress.percent === null
                ? 0
                : Math.min(100, Math.max(0, progress.percent))
            }
            stroke={usageStrokeColor(progress.percent, tone)}
            orbitStroke="var(--semi-color-fill-1)"
            style={{ height: 6 }}
            aria-label={progress.ariaLabel}
          />
        </div>
      )}
      {sub === undefined ? null : <div className={styles.metricSub}>{sub}</div>}
      {chart}
    </article>
  );
}

function sampleEmpty(text: string): ReactNode {
  return <span className={styles.metricMuted}>{text}</span>;
}

/**
 * 节点资源总览：规格、实时指标、逐核心占用、内存条与近 24 小时曲线。
 * 多节点由节点详情传入；单节点（含预览）由概览传入。所有请求都由 Panel REST 承担。
 */
export function NodeResourceOverview({
  nodeId,
  nodeName,
  showNodeName = false,
  enabled = true,
}: NodeResourceOverviewProps) {
  const {
    live,
    livePhase,
    liveError,
    history,
    historyPhase,
    historyError,
    forbidden,
    refresh,
  } = useNodeResources({ enabled, nodeId });

  const [coresHovered, setCoresHovered] = useState(false);
  const [coresFocused, setCoresFocused] = useState(false);
  const [coresPopoverHovered, setCoresPopoverHovered] = useState(false);
  const [coresPinned, setCoresPinned] = useState(false);
  const coreCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelCoreClose = () => {
    if (coreCloseTimer.current !== null) {
      clearTimeout(coreCloseTimer.current);
      coreCloseTimer.current = null;
    }
  };

  const scheduleCoreClose = () => {
    cancelCoreClose();
    coreCloseTimer.current = setTimeout(() => {
      setCoresHovered(false);
      setCoresFocused(false);
      setCoresPopoverHovered(false);
    }, 180);
  };

  useEffect(
    () => () => {
      if (coreCloseTimer.current !== null) {
        clearTimeout(coreCloseTimer.current);
      }
    },
    [],
  );

  const sample: NodeResourceSample | null = live?.sample ?? null;
  const cores = sample?.cpu.cores ?? [];
  const hasCores = cores.length > 0;
  const coresOpen = coresPinned || coresHovered || coresFocused || coresPopoverHovered;

  useEffect(() => {
    if (!hasCores && (coresPinned || coresHovered || coresFocused || coresPopoverHovered)) {
      setCoresPinned(false);
      setCoresHovered(false);
      setCoresFocused(false);
      setCoresPopoverHovered(false);
    }
  }, [coresFocused, coresHovered, coresPinned, coresPopoverHovered, hasCores]);

  // 实时刷新失败时保留的只是上一份快照：显示层必须降级为旧样本，不能继续标“实时”。
  const liveIsOld = live !== undefined && liveError !== undefined;
  const displayState =
    live === undefined ? null : resourceDisplayState(live.state, liveError !== undefined);
  const meta = displayState === null ? null : resourceStateMeta(displayState);
  const stateNotice =
    live === undefined || liveIsOld || displayState === null
      ? null
      : resourceStateNotice(displayState, live.sampledAt, live.sample !== null);
  const historyPoints = history?.points ?? [];
  const hasHistory = historyPoints.length > 0;
  const domain = history === undefined ? null : historyDomain(history.from, history.to);
  const stepSeconds = history?.stepSeconds ?? 60;

  const cpuSeries = historyValueSeries(historyPoints, (point) => point.cpuUsagePercent);
  const memorySeries = historyValueSeries(
    historyPoints,
    (point) => point.memoryUsagePercent,
  );
  const receiveSeries = historyValueSeries(
    historyPoints,
    (point) => parseByteString(point.receiveBytesPerSecond),
  );
  const sendSeries = historyValueSeries(
    historyPoints,
    (point) => parseByteString(point.sendBytesPerSecond),
  );
  const readSeries = historyValueSeries(
    historyPoints,
    (point) => parseByteString(point.readBytesPerSecond),
  );
  const writeSeries = historyValueSeries(
    historyPoints,
    (point) => parseByteString(point.writeBytesPerSecond),
  );
  const networkMax = chartMaxValue([receiveSeries, sendSeries]);
  const diskMax = chartMaxValue([readSeries, writeSeries]);
  const historyLoadingText = historyPhase === 'loading' ? '正在读取近 24 小时历史…' : '暂无近 24 小时历史样本';

  const cpuChart: ResourceChartSeries = {
    key: 'cpu',
    label: 'CPU 使用率',
    tone: 'primary',
    values: cpuSeries,
  };
  const memoryChart: ResourceChartSeries = {
    key: 'memory',
    label: '内存使用率',
    tone: 'info',
    values: memorySeries,
  };
  const networkCharts: ResourceChartSeries[] = [
    {
      key: 'receive',
      label: '接收',
      tone: 'success',
      values: receiveSeries,
    },
    {
      key: 'send',
      label: '发送',
      tone: 'primary',
      values: sendSeries,
    },
  ];
  const diskCharts: ResourceChartSeries[] = [
    {
      key: 'read',
      label: '读取',
      tone: 'success',
      values: readSeries,
    },
    {
      key: 'write',
      label: '写入',
      tone: 'primary',
      values: writeSeries,
    },
  ];

  const coreTrigger = !hasCores ? null : (
    <Popover
      trigger="custom"
      visible={coresOpen}
      position="bottom"
      showArrow
      onClickOutSide={() => {
        cancelCoreClose();
        setCoresPinned(false);
        setCoresHovered(false);
        setCoresFocused(false);
        setCoresPopoverHovered(false);
      }}
      content={
        <div
          className={styles.coresPopover}
          role="group"
          aria-label="CPU 各逻辑核心使用率"
          onMouseEnter={() => {
            cancelCoreClose();
            setCoresPopoverHovered(true);
          }}
          onMouseLeave={() => {
            setCoresPopoverHovered(false);
            scheduleCoreClose();
          }}
        >
          <div className={styles.coresPopoverHead}>
            <span>逻辑核心</span>
            <span className={styles.subMeta}>{coreCountText(cores)}</span>
          </div>
          <ul className={styles.coresPopoverList}>
            {cores.map((core, index) => (
              <li className={styles.coresPopoverItem} key={`${core.id}-${index}`}>
                <span className={styles.coresPopoverId}>{core.id}</span>
                <span
                  className={
                    core.usagePercent === null
                      ? styles.coresPopoverValueMuted
                      : styles.coresPopoverValue
                  }
                >
                  {formatPercent(core.usagePercent)}
                </span>
              </li>
            ))}
          </ul>
          <p className={styles.coresPopoverHint}>
            悬停 CPU 卡片或聚焦此按钮查看；点按固定，Esc 或点击外部关闭。缺失核心显示 —。
          </p>
        </div>
      }
    >
      <button
        type="button"
        className={styles.coreTrigger}
        aria-label={`查看 CPU 各逻辑核心使用率，共 ${cores.length} 个核心`}
        onFocus={() => {
          cancelCoreClose();
          setCoresFocused(true);
        }}
        onBlur={() => {
          setCoresFocused(false);
          scheduleCoreClose();
        }}
        onClick={() => {
          const next = !coresPinned;
          setCoresPinned(next);
          if (!next) {
            setCoresHovered(false);
            setCoresFocused(false);
            setCoresPopoverHovered(false);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            setCoresPinned(false);
            setCoresHovered(false);
            setCoresFocused(false);
            setCoresPopoverHovered(false);
          }
        }}
      >
        {`${cores.length} 个逻辑核心 · 悬停/点按查看`}
      </button>
    </Popover>
  );

  const firstLoading =
    livePhase === 'loading' && live === undefined && history === undefined;

  const statusTag = (() => {
    if (forbidden) {
      return (
        <Tag size="small" type="light" color="red">
          无权读取
        </Tag>
      );
    }
    if (meta !== null) {
      return (
        <Tag size="small" type="light" color={meta.tone}>
          {meta.label}
        </Tag>
      );
    }
    if (livePhase === 'loading') {
      return (
        <Tag size="small" type="ghost" color="grey">
          读取中
        </Tag>
      );
    }
    if (livePhase === 'error') {
      return (
        <Tag size="small" type="light" color="red">
          读取失败
        </Tag>
      );
    }
    return (
      <Tag size="small" type="ghost" color="grey">
        未读取
      </Tag>
    );
  })();

  const sampleTime =
    live === undefined || displayState === null
      ? historyPhase === 'loading'
        ? '正在读取'
        : '尚无实时样本'
      : sampleTimeText(displayState, live.sampledAt);

  const liveErrorNotice =
    liveError === undefined ? null : (
      <InlineNotice
        type={live === undefined ? 'danger' : 'warning'}
        title={live === undefined ? '读取节点资源失败' : '实时刷新失败'}
        description={`${liveError}。${
          live === undefined
            ? '这里不会用 0 或上一个节点/实例的数据代替；可重试读取。'
            : `当前显示上一次可用样本${live.sampledAt === null ? '' : '，采样时间见上方'}。`
        }`}
      />
    );

  const historyNotice =
    historyError === undefined ? null : (
      <InlineNotice
        type="warning"
        title={history === undefined ? '读取历史失败' : '刷新历史失败'}
        description={`${historyError}。${
          history === undefined
            ? '实时指标仍可查看；历史曲线等待下一次刷新。'
            : '当前显示上一次成功读取的区间。'
        }`}
      />
    );

  return (
    <section className={styles.overview} aria-label="节点资源监控">
      <div className={styles.statusBar}>
        <div className={styles.statusMain}>
          {showNodeName && nodeName !== undefined && nodeName !== '' ? (
            <span className={styles.nodeName}>{nodeName}</span>
          ) : null}
          <div className={styles.statusLine}>
            {meta === null ? null : (
              <StatusDot tone={meta.tone} pulse={meta.realtime} />
            )}
            {statusTag}
            <span className={styles.sampleTime}>{sampleTime}</span>
          </div>
        </div>
        <div className={styles.actions}>
          <Button
            theme="borderless"
            type="tertiary"
            size="small"
            icon={<IconRefresh />}
            loading={livePhase === 'loading' || historyPhase === 'loading'}
            disabled={forbidden}
            onClick={refresh}
          >
            刷新
          </Button>
        </div>
      </div>

      {forbidden ? (
        <InlineNotice
          type="danger"
          title="无权读取节点资源"
          description="当前账号权限已变化或会话失权，已停止请求并清空宿主指标。重新具备权限后可手动刷新。"
        />
      ) : null}

      {firstLoading ? (
        <div className={styles.skeletonBlock} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={7} />} loading />
        </div>
      ) : null}

      {liveErrorNotice}
      {historyNotice}
      {stateNotice === null ? null : (
        <InlineNotice
          type={stateNotice.type}
          title={stateNotice.title}
          description={stateNotice.description}
        />
      )}

      {sample === null && !hasHistory && !firstLoading && !forbidden && !liveError ? (
        <div className={styles.emptyBlock}>
          <Empty
            title={meta === null ? '暂无节点资源样本' : `节点状态：${meta.label}`}
            description="节点没有返回可展示的样本；缺失项不会用 0 或估算值填充。"
          />
        </div>
      ) : null}

      {sample === null ? null : (
        <>
          <dl className={styles.specGrid}>
            <div className={styles.specCell}>
              <dt>CPU 型号</dt>
              <dd>{cpuModelText(sample)}</dd>
            </div>
            <div className={styles.specCell}>
              <dt>逻辑核心</dt>
              <dd>{coreCountText(sample.cpu.cores)}</dd>
            </div>
            <div className={styles.specCell}>
              <dt>物理内存</dt>
              <dd>
                {formatByteValue(sample.memory.totalBytes)} 总量 · 可用{' '}
                {formatByteValue(sample.memory.availableBytes)}
              </dd>
            </div>
            <div className={styles.specCell}>
              <dt>内存条</dt>
              <dd>
                {sample.memory.modules === null || sample.memory.modules.length === 0
                  ? '未提供型号'
                  : `${sample.memory.modules.length} 条`}
              </dd>
            </div>
          </dl>
        </>
      )}

      {history === undefined ? (
        <p className={styles.historyRange}>{historyLoadingText}</p>
      ) : (
        <p className={styles.historyRange}>
          {historyRangeText(history)}
          {hasHistory ? '' : ' 当前区间没有分钟样本。'}
        </p>
      )}

      {sample !== null || hasHistory ? (
        <div className={styles.metricGrid}>
          <MetricTile
            icon={<IconBolt />}
            label="CPU"
            tone="primary"
            value={
              sample === null ? sampleEmpty('—') : formatPercent(sample.cpu.usagePercent)
            }
            progress={
              sample === null
                ? undefined
                : {
                    percent: sample.cpu.usagePercent,
                    ariaLabel: `CPU 使用率 ${formatPercent(sample.cpu.usagePercent)}`,
                  }
            }
            sub={
              sample === null
                ? '暂无实时样本'
                : sample.cpu.cores.length === 0
                  ? '未提供逐核心占用'
                  : coreTrigger
            }
            onMouseEnter={
              hasCores
                ? () => {
                    cancelCoreClose();
                    setCoresHovered(true);
                  }
                : undefined
            }
            onMouseLeave={
              hasCores
                ? () => {
                    setCoresHovered(false);
                    scheduleCoreClose();
                  }
                : undefined
            }
            chart={
              <ResourceHistoryChart
                series={[cpuChart]}
                domain={domain}
                stepSeconds={stepSeconds}
                maxValue={100}
                formatMax={formatPercent}
                emptyText={historyLoadingText}
                ariaLabel="CPU 近 24 小时使用率曲线（北京时间）"
              />
            }
          />

          <MetricTile
            icon={<IconLayers />}
            label="内存"
            tone="info"
            value={
              sample === null ? sampleEmpty('—') : formatByteValue(sample.memory.usedBytes)
            }
            progress={
              sample === null
                ? undefined
                : {
                    percent: memoryUsedPercent(sample.memory),
                    ariaLabel: `内存使用率 ${formatPercent(memoryUsedPercent(sample.memory))}`,
                  }
            }
            sub={
              sample === null ? (
                '暂无实时样本'
              ) : (
                <>
                  {`总量 ${formatByteValue(sample.memory.totalBytes)} · 可用 ${formatByteValue(sample.memory.availableBytes)}`}
                  {memoryUsedPercent(sample.memory) === null
                    ? ''
                    : ` · 已用 ${formatPercent(memoryUsedPercent(sample.memory))}`}
                </>
              )
            }
            chart={
              <ResourceHistoryChart
                series={[memoryChart]}
                domain={domain}
                stepSeconds={stepSeconds}
                maxValue={100}
                formatMax={formatPercent}
                emptyText={historyLoadingText}
                ariaLabel="内存近 24 小时使用率曲线（北京时间）"
              />
            }
          />

          <MetricTile
            icon={<IconGlobe />}
            label="网络"
            tone="success"
            value={
              <span className={styles.ioValueGroup}>
                <span>
                  <IconArrowDown className={styles.receiveIcon} size="small" aria-hidden="true" />
                  {sample === null ? '—' : formatRateString(sample.network.receiveBytesPerSecond)}
                </span>
                <span>
                  <IconArrowUp className={styles.sendIcon} size="small" aria-hidden="true" />
                  {sample === null ? '—' : formatRateString(sample.network.sendBytesPerSecond)}
                </span>
              </span>
            }
            sub="接收 / 发送速率，不是累计流量"
            chart={
              <ResourceHistoryChart
                series={networkCharts}
                domain={domain}
                stepSeconds={stepSeconds}
                maxValue={networkMax}
                formatMax={formatRate}
                emptyText={historyLoadingText}
                ariaLabel="网络接收与发送近 24 小时速率曲线（北京时间）"
              />
            }
          />

          <MetricTile
            icon={<IconDisc />}
            label="磁盘 I/O"
            tone="warning"
            value={
              <span className={styles.ioValueGroup}>
                <span>
                  <IconArrowDown className={styles.receiveIcon} size="small" aria-hidden="true" />
                  {sample === null ? '—' : formatRateString(sample.disk.readBytesPerSecond)}
                </span>
                <span>
                  <IconArrowUp className={styles.sendIcon} size="small" aria-hidden="true" />
                  {sample === null ? '—' : formatRateString(sample.disk.writeBytesPerSecond)}
                </span>
              </span>
            }
            sub="读取 / 写入速率，不是磁盘容量"
            chart={
              <ResourceHistoryChart
                series={diskCharts}
                domain={domain}
                stepSeconds={stepSeconds}
                maxValue={diskMax}
                formatMax={formatRate}
                emptyText={historyLoadingText}
                ariaLabel="磁盘读取与写入近 24 小时速率曲线（北京时间）"
              />
            }
          />
        </div>
      ) : null}

      {sample === null ? null : (
        <>
          <CoreUsageGrid cores={sample.cpu.cores} />

          <div className={styles.modulesBlock}>
            <div className={styles.subhead}>
              <h3 className={styles.subTitle}>内存条</h3>
              <span className={styles.subMeta}>
                {sample.memory.modules === null
                  ? '未提供型号'
                  : `${sample.memory.modules.length} 条`}
              </span>
            </div>
            {sample.memory.modules === null || sample.memory.modules.length === 0 ? (
              <p className={styles.muted}>
                节点未提供内存条料号或规格；这不影响上面的物理内存用量。
              </p>
            ) : (
              <ul className={styles.moduleList}>
                {sample.memory.modules.map((module, index) => (
                  <li className={styles.moduleRow} key={`${memoryModuleTitle(module)}-${index}`}>
                    <span className={styles.moduleName}>{memoryModuleTitle(module)}</span>
                    <span className={styles.moduleSpec}>{memoryModuleSpec(module)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}
