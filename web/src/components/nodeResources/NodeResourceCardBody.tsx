import { useMemo } from 'react';
import { Button, Popover, Progress, Skeleton, Tag, Tooltip } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconArrowDown,
  IconArrowUp,
  IconBolt,
  IconDisc,
  IconGlobe,
  IconLayers,
  IconRefresh,
} from '@douyinfe/semi-icons';
import type { NodeResourceHistory, NodeResourceSample, NodeResourceView } from '../../api/nodeResources';
import { StatusDot } from '../StatusDot';
import { MiniSparkline } from './MiniSparkline';
import {
  chartMaxValue,
  coreCountText,
  cpuModelText,
  formatByteValue,
  formatCompactSampleClock,
  formatPercent,
  formatRateString,
  historyValueSeries,
  memoryUsedPercent,
  parseByteString,
  recentHistoryDomain,
  resourceDisplayState,
  resourceStateMeta,
  usageStrokeColor,
} from './model';
import type { NodeResourcePhase } from './useNodeResources';
import styles from './nodeResources.module.css';

export interface NodeResourceCardBodyProps {
  live: NodeResourceView | undefined;
  livePhase: NodeResourcePhase;
  liveError: string | undefined;
  history: NodeResourceHistory | undefined;
  onRetry?: () => void;
  /** 可选：卡片底部自定义左侧附加说明（如硬件摘要） */
  compact?: boolean;
}

function unavailableSummary(
  state: ReturnType<typeof resourceDisplayState> | null,
  liveError: string | undefined,
): { title: string; detail: string } {
  if (liveError !== undefined) {
    return {
      title: '读取节点资源失败',
      detail: `${liveError}。不会以 0 或估算值替代。`,
    };
  }
  switch (state) {
    case 'maintenance':
      return {
        title: '节点维护下线',
        detail: '已暂停实时采集；恢复连接后自动继续采样。',
      };
    case 'offline':
      return {
        title: '节点当前离线',
        detail: '无法连接节点获取实时快照，恢复在线后自动恢复采集。',
      };
    case 'unsupported':
      return {
        title: '未安装监控插件',
        detail: '节点未声明 node.monitor 能力；可在「设置 → 升级/安装插件」中安装。',
      };
    case 'notReady':
      return {
        title: '监控插件未就绪',
        detail: '已安装 node.monitor，但当前未启用或正在启动；请在节点详情的插件区检查。',
      };
    case 'waiting':
      return {
        title: '正在等待首次采样',
        detail: '监控插件已连接，正在预热首个有效样本（约需数秒）。',
      };
    case 'failed':
      return {
        title: '节点采样异常',
        detail: '最近一次读取监控快照失败，面板会按退避自动重试。',
      };
    default:
      return {
        title: '暂无可用样本',
        detail: '节点暂未返回资源指标；缺失项不会补零。',
      };
  }
}

/**
 * 节点大卡片内置的实时资源监控面板（节点管理大卡片与首页概览节点卡片共用）。
 * 使用 Semi Progress 环形仪表 + 渐变 MiniSparkline + 双向 I/O 吞吐胶囊，
 * 严格遵循数据口径：缺失不补零、旧样本柔和降级并注明采样时间。
 */
export function NodeResourceCardBody({
  live,
  livePhase,
  liveError,
  history,
  onRetry,
  compact = false,
}: NodeResourceCardBodyProps) {
  const sample: NodeResourceSample | null = live?.sample ?? null;
  const displayState =
    live === undefined ? null : resourceDisplayState(live.state, liveError !== undefined);
  const stateMeta = displayState === null ? null : resourceStateMeta(displayState);
  const isStaleDisplay =
    sample !== null &&
    (liveError !== undefined ||
      (displayState !== null && displayState !== 'available' && displayState !== 'partial'));

  const historyPoints = history?.points ?? [];
  const stepSeconds = history?.stepSeconds ?? 60;
  const domain = useMemo(
    () => (history === undefined ? null : recentHistoryDomain(history, 120)),
    [history],
  );

  const cpuSeries = useMemo(
    () => historyValueSeries(historyPoints, (point) => point.cpuUsagePercent),
    [historyPoints],
  );
  const memSeries = useMemo(
    () => historyValueSeries(historyPoints, (point) => point.memoryUsagePercent),
    [historyPoints],
  );
  const rxSeries = useMemo(
    () => historyValueSeries(historyPoints, (point) => parseByteString(point.receiveBytesPerSecond)),
    [historyPoints],
  );
  const txSeries = useMemo(
    () => historyValueSeries(historyPoints, (point) => parseByteString(point.sendBytesPerSecond)),
    [historyPoints],
  );
  const readSeries = useMemo(
    () => historyValueSeries(historyPoints, (point) => parseByteString(point.readBytesPerSecond)),
    [historyPoints],
  );
  const writeSeries = useMemo(
    () => historyValueSeries(historyPoints, (point) => parseByteString(point.writeBytesPerSecond)),
    [historyPoints],
  );

  const netMax = useMemo(() => chartMaxValue([rxSeries, txSeries]), [rxSeries, txSeries]);
  const diskMax = useMemo(() => chartMaxValue([readSeries, writeSeries]), [readSeries, writeSeries]);

  const firstLoading = live === undefined && livePhase === 'loading' && liveError === undefined;

  if (firstLoading) {
    return (
      <div className={styles.cardMonitorSkeleton} role="status" aria-live="polite" aria-busy="true">
        <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
      </div>
    );
  }

  if (sample === null) {
    const info = unavailableSummary(displayState, liveError);
    return (
      <div className={styles.cardMonitorEmpty} role="status">
        <div className={styles.cardMonitorEmptyHead}>
          <span className={styles.cardMonitorEmptyIcon} aria-hidden="true">
            <IconAlertCircle size="small" />
          </span>
          <span className={styles.cardMonitorEmptyTitle}>{info.title}</span>
          {stateMeta === null ? null : (
            <Tag size="small" type="light" color={stateMeta.tone}>
              {stateMeta.label}
            </Tag>
          )}
          {onRetry === undefined ? null : (
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              icon={<IconRefresh />}
              className={styles.cardMonitorRetry}
              aria-label="重试读取节点资源"
              onClick={onRetry}
            >
              重试
            </Button>
          )}
        </div>
        <p className={styles.cardMonitorEmptyDesc}>{info.detail}</p>
      </div>
    );
  }

  const cpuPct = sample.cpu.usagePercent;
  const memPct = memoryUsedPercent(sample.memory);
  const cores = sample.cpu.cores;
  const cpuModel = cpuModelText(sample);
  const ringSize = compact ? 54 : 60;

  return (
    <div
      className={styles.cardMonitor}
      data-stale={isStaleDisplay ? 'true' : undefined}
      aria-label="节点实时资源监控"
    >
      <div className={styles.cardMonitorStatusRow}>
        <span className={styles.cardMonitorBadge}>
          {stateMeta === null ? null : (
            <>
              <StatusDot tone={stateMeta.tone} pulse={stateMeta.realtime} />
              <span className={styles.cardMonitorStateLabel}>{stateMeta.label}</span>
            </>
          )}
        </span>
        <span className={styles.cardMonitorClock}>
          {isStaleDisplay ? '旧样本 · ' : '采样 '}
          {formatCompactSampleClock(live?.sampledAt ?? null)}
        </span>
      </div>

      {/* 主监控区：CPU 与 内存 环形仪表 + 趋势曲线 */}
      <div className={styles.gaugeRow}>
        <div className={styles.gaugeTile}>
          <div className={styles.gaugeTop}>
            <div className={styles.gaugeRingWrap}>
              <Progress
                type="circle"
                width={ringSize}
                strokeWidth={5.5}
                percent={cpuPct === null ? 0 : Math.min(100, Math.max(0, cpuPct))}
                stroke={usageStrokeColor(cpuPct, 'primary')}
                orbitStroke="var(--semi-color-fill-1)"
                showInfo
                format={() => (
                  <span className={styles.ringPct}>
                    {cpuPct === null ? '—' : `${Math.round(cpuPct)}%`}
                  </span>
                )}
                aria-label={`CPU 使用率 ${formatPercent(cpuPct)}`}
              />
            </div>
            <div className={styles.gaugeInfo}>
              <div className={styles.gaugeLabelRow}>
                <span className={styles.gaugeIcon} data-tone="primary" aria-hidden="true">
                  <IconBolt size="extra-small" />
                </span>
                <span className={styles.gaugeTitle}>CPU</span>
                <span className={styles.gaugeExact}>{formatPercent(cpuPct)}</span>
              </div>
              <Tooltip content={cpuModel} position="top" trigger="hover">
                <div className={styles.gaugeSub}>{cpuModel}</div>
              </Tooltip>
              <div className={styles.gaugeMetaRow}>
                {cores.length > 0 ? (
                  <Popover
                    trigger="hover"
                    position="top"
                    showArrow
                    content={
                      <div className={styles.coresPopover} role="group" aria-label="逻辑核心占用">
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
                      </div>
                    }
                  >
                    <button
                      type="button"
                      className={styles.coreMiniTrigger}
                      aria-label={`查看 ${cores.length} 个逻辑核心使用率`}
                    >
                      {`${cores.length} 核`}
                    </button>
                  </Popover>
                ) : (
                  <span className={styles.gaugeHint}>核心数未知</span>
                )}
              </div>
            </div>
          </div>
          <MiniSparkline
            series={[{ key: 'cpu', tone: 'primary', values: cpuSeries }]}
            domain={domain}
            stepSeconds={stepSeconds}
            maxValue={100}
            height={30}
            ariaLabel="CPU 近期使用率趋势"
          />
        </div>

        <div className={styles.gaugeTile}>
          <div className={styles.gaugeTop}>
            <div className={styles.gaugeRingWrap}>
              <Progress
                type="circle"
                width={ringSize}
                strokeWidth={5.5}
                percent={memPct === null ? 0 : Math.min(100, Math.max(0, memPct))}
                stroke={usageStrokeColor(memPct, 'info')}
                orbitStroke="var(--semi-color-fill-1)"
                showInfo
                format={() => (
                  <span className={styles.ringPct}>
                    {memPct === null ? '—' : `${Math.round(memPct)}%`}
                  </span>
                )}
                aria-label={`内存使用率 ${formatPercent(memPct)}`}
              />
            </div>
            <div className={styles.gaugeInfo}>
              <div className={styles.gaugeLabelRow}>
                <span className={styles.gaugeIcon} data-tone="info" aria-hidden="true">
                  <IconLayers size="extra-small" />
                </span>
                <span className={styles.gaugeTitle}>内存</span>
                <span className={styles.gaugeExact}>{formatPercent(memPct)}</span>
              </div>
              <div className={styles.gaugeMemLine}>
                <span>{formatByteValue(sample.memory.usedBytes)}</span>
                <span className={styles.gaugeMemSep}>/</span>
                <span className={styles.gaugeMemTotal}>
                  {formatByteValue(sample.memory.totalBytes)}
                </span>
              </div>
              <div className={styles.gaugeHint}>
                可用 {formatByteValue(sample.memory.availableBytes)}
              </div>
            </div>
          </div>
          <MiniSparkline
            series={[{ key: 'mem', tone: 'info', values: memSeries }]}
            domain={domain}
            stepSeconds={stepSeconds}
            maxValue={100}
            height={30}
            ariaLabel="内存近期使用率趋势"
          />
        </div>
      </div>

      {/* I/O 实时吞吐：网络与磁盘双向速率 */}
      <div className={styles.ioStripGrid}>
        <div className={styles.ioStrip}>
          <div className={styles.ioStripLeft}>
            <div className={styles.ioStripTitleRow}>
              <span className={styles.gaugeIcon} data-tone="success" aria-hidden="true">
                <IconGlobe size="extra-small" />
              </span>
              <span className={styles.ioStripLabel}>网络</span>
            </div>
            <div className={styles.ioStripRates}>
              <span className={styles.ioRateItem} title="实时接收速率">
                <IconArrowDown className={styles.receiveIcon} size="extra-small" aria-hidden="true" />
                <span>{formatRateString(sample.network.receiveBytesPerSecond)}</span>
              </span>
              <span className={styles.ioRateItem} title="实时发送速率">
                <IconArrowUp className={styles.sendIcon} size="extra-small" aria-hidden="true" />
                <span>{formatRateString(sample.network.sendBytesPerSecond)}</span>
              </span>
            </div>
          </div>
          <div className={styles.ioStripSpark}>
            <MiniSparkline
              series={[
                { key: 'rx', tone: 'success', values: rxSeries },
                { key: 'tx', tone: 'primary', values: txSeries },
              ]}
              domain={domain}
              stepSeconds={stepSeconds}
              maxValue={netMax}
              height={28}
              ariaLabel="网络接收与发送趋势"
            />
          </div>
        </div>

        <div className={styles.ioStrip}>
          <div className={styles.ioStripLeft}>
            <div className={styles.ioStripTitleRow}>
              <span className={styles.gaugeIcon} data-tone="warning" aria-hidden="true">
                <IconDisc size="extra-small" />
              </span>
              <span className={styles.ioStripLabel}>磁盘 I/O</span>
            </div>
            <div className={styles.ioStripRates}>
              <span className={styles.ioRateItem} title="实时读取速率">
                <IconArrowDown className={styles.receiveIcon} size="extra-small" aria-hidden="true" />
                <span>{formatRateString(sample.disk.readBytesPerSecond)}</span>
              </span>
              <span className={styles.ioRateItem} title="实时写入速率">
                <IconArrowUp className={styles.sendIcon} size="extra-small" aria-hidden="true" />
                <span>{formatRateString(sample.disk.writeBytesPerSecond)}</span>
              </span>
            </div>
          </div>
          <div className={styles.ioStripSpark}>
            <MiniSparkline
              series={[
                { key: 'read', tone: 'success', values: readSeries },
                { key: 'write', tone: 'warning', values: writeSeries },
              ]}
              domain={domain}
              stepSeconds={stepSeconds}
              maxValue={diskMax}
              height={28}
              ariaLabel="磁盘读取与写入趋势"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
