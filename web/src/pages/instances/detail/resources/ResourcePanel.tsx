import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Tooltip } from '@douyinfe/semi-ui';
import {
  IconActivity,
  IconArrowDown,
  IconArrowUp,
  IconBolt,
  IconDisc,
  IconDownload,
  IconGlobe,
  IconLayers,
  IconPulse,
  IconRefresh,
  IconUpload,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../../../components/InlineNotice';
import { formatBytes } from '../../../../lib/format';
import { InfoHint } from '../InfoHint';
import { chartAreaPath, chartPath } from '../model';
import {
  countText,
  isRunningState,
  percentText,
  rateOf,
  seriesOf,
} from '../power';
import {
  parseResourceEvent,
  RESOURCES_SUBPROTOCOL,
  RESOURCE_KIND_LABELS,
  resourceSocketUrl,
  type ResourceSample,
} from '../streams';
import { MetricCard } from './MetricCard';
import styles from '../detail.module.css';

const MAX_SAMPLES = 120;

type Phase = 'idle' | 'connecting' | 'waiting' | 'streaming' | 'closed' | 'error';

interface ResourcePanelProps {
  instanceId: string;
  mode: string;
  state: string;
  runId?: string;
  /** 详情里的能力位；不支持时不装订阅器 */
  capable: boolean;
}

function kindLabel(kind: string): string {
  if (kind === '') {
    return '';
  }
  return RESOURCE_KIND_LABELS[kind] ?? kind;
}

function bytesText(value: number | null): string {
  return value === null ? '' : formatBytes(value);
}

function rateText(value: number | null): string {
  return value === null ? '—' : `${formatBytes(Math.round(value))}/s`;
}

/** 计算同代次相邻有效样本的网络吞吐序列（B/s），用于紧凑迷你趋势图 */
function networkThroughputSeries(samples: ResourceSample[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const curr = samples[i];
    const rx = rateOf(prev, curr, (s) => s.rxBytes);
    const tx = rateOf(prev, curr, (s) => s.txBytes);
    if (rx !== null || tx !== null) {
      out.push((rx ?? 0) + (tx ?? 0));
    }
  }
  return out;
}

/**
 * 实时资源区：去标题、去常驻说明文字，用图标与图表直出核心指标，口径提示收进 ? 浮层。
 * 只在「实例运行中 + 标签页可见」时订阅；切后台、换代次、离开页面或断线立即退订并清空样本。
 */
export function ResourcePanel({ instanceId, mode, state, runId, capable }: ResourcePanelProps) {
  const running = isRunningState(state);
  const [samples, setSamples] = useState<ResourceSample[]>([]);
  const [phase, setPhase] = useState<Phase>('idle');
  const [failure, setFailure] = useState<string | null>(null);
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  const [attempt, setAttempt] = useState(0);
  const activeRunRef = useRef<string | undefined>(runId);

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    const onChange = () => {
      setVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);

  // 换代次时丢掉上一代样本，避免把两代数据画进同一张图
  useEffect(() => {
    const previous = activeRunRef.current;
    activeRunRef.current = runId;
    if (previous === runId) {
      return;
    }
    setSamples([]);
    setPhase(running ? 'connecting' : 'idle');
    setFailure(null);
  }, [runId, running]);

  // 离开订阅条件就清空当前视图样本与速率基线
  useEffect(() => {
    if (capable && running && visible && runId !== undefined && runId !== '') {
      return;
    }
    setSamples([]);
  }, [capable, runId, running, visible]);

  useEffect(() => {
    if (!capable || !running || !visible || runId === undefined || runId === '') {
      setPhase((current) => (current === 'error' ? current : 'idle'));
      return;
    }
    let cancelled = false;
    let socket: WebSocket;
    setPhase('connecting');
    setFailure(null);
    try {
      socket = new WebSocket(
        resourceSocketUrl(instanceId, runId, window.location.href),
        RESOURCES_SUBPROTOCOL,
      );
    } catch (error: unknown) {
      setPhase('error');
      setFailure(
        `无法建立资源连接：${error instanceof Error ? error.message : String(error)}。可以刷新重试；这不影响电源与终端。`,
      );
      return;
    }
    socket.onopen = () => {
      if (cancelled) {
        return;
      }
      setPhase((current) => (current === 'streaming' ? current : 'waiting'));
    };
    socket.onmessage = (message: MessageEvent) => {
      if (cancelled) {
        return;
      }
      if (typeof message.data !== 'string') {
        return;
      }
      const event = parseResourceEvent(message.data);
      if (event === null) {
        return;
      }
      if (event.kind === 'error') {
        setPhase('error');
        setSamples([]);
        setFailure(
          `资源订阅被拒绝${event.code === '' ? '' : `（${event.code}）`}：${event.message === '' ? '节点未给出原因' : event.message}`,
        );
        return;
      }
      if (event.kind !== 'sample') {
        return;
      }
      if (event.runId !== undefined && event.runId !== runId) {
        return;
      }
      setSamples((previous) => [...previous, event.sample].slice(-MAX_SAMPLES));
      setPhase('streaming');
    };
    socket.onclose = () => {
      if (cancelled) {
        return;
      }
      setSamples([]);
      setPhase((current) => (current === 'error' ? current : 'closed'));
    };
    return () => {
      cancelled = true;
      setSamples([]);
      socket.close();
    };
  }, [attempt, capable, instanceId, runId, running, visible]);

  const last = samples.length === 0 ? undefined : samples[samples.length - 1];
  const previous = samples.length < 2 ? undefined : samples[samples.length - 2];
  const docker = mode === 'docker';

  const cards: ReactNode[] = [];
  if (last !== undefined) {
    const cpuValues = seriesOf(samples, (sample) => sample.cpuPercent);
    const memoryValues = seriesOf(samples, (sample) => sample.memoryBytes);
    const taskValues = seriesOf(samples, (sample) => sample.taskCount);

    if (last.cpuPercent !== null) {
      cards.push(
        <MetricCard
          key="cpu"
          icon={<IconBolt />}
          label="CPU"
          valueText={percentText(last.cpuPercent)}
          hint="100% = 1 个逻辑核；节点未报告的样本不参与趋势。仅在当前页面可见时保留内存样本，不落盘。"
          values={cpuValues}
          formatValue={(value) => `${value.toFixed(0)}%`}
          tone="cpu"
        />,
      );
    }

    if (last.memoryBytes !== null) {
      const kind = kindLabel(last.memoryKind);
      const limit = last.limits.memoryBytes;
      const parts = [kind === '' ? '口径未报告' : kind];
      if (limit !== null) {
        parts.push(`限额 ${formatBytes(limit)}`);
      }
      parts.push('仅保留当前视图内存样本，切后台或断线即清空。');
      cards.push(
        <MetricCard
          key="memory"
          icon={<IconLayers />}
          label="内存"
          valueText={formatBytes(last.memoryBytes)}
          subValue={limit === null ? undefined : ` / ${formatBytes(limit)}`}
          hint={parts.join(' · ')}
          values={memoryValues}
          formatValue={(value) => formatBytes(Math.round(value))}
          tone="memory"
        />,
      );
    }

    if (last.taskCount !== null) {
      const kind = kindLabel(last.taskKind);
      const limit = last.limits.taskLimit;
      const parts = [kind === '' ? '口径未报告' : kind];
      if (limit !== null) {
        parts.push(`限额 ${limit}`);
      }
      cards.push(
        <MetricCard
          key="tasks"
          icon={<IconActivity />}
          label="任务数"
          valueText={countText(last.taskCount)}
          subValue={limit === null ? undefined : ` / ${limit}`}
          hint={parts.join(' · ')}
          values={taskValues}
          formatValue={(value) => String(Math.round(value))}
          tone="network"
        />,
      );
    }

    if (docker && (last.rxBytes !== null || last.txBytes !== null)) {
      const rxRate = previous === undefined ? null : rateOf(previous, last, (sample) => sample.rxBytes);
      const txRate = previous === undefined ? null : rateOf(previous, last, (sample) => sample.txBytes);
      const netSeries = networkThroughputSeries(samples);
      const netLine = chartPath(netSeries);
      const netArea = chartAreaPath(netSeries);
      cards.push(
        <article className={styles.metric} data-tone="network" key="network">
          <div className={styles.metricHead}>
            <span className={styles.metricTitleGroup}>
              <span className={styles.metricIcon} aria-hidden="true">
                <IconGlobe />
              </span>
              <span className={styles.metricLabel}>网络</span>
              <InfoHint
                label="网络统计说明"
                content="累计字节不是磁盘容量；速率只由同代次相邻有效样本求差，首样本或计数器回退时显示 —。仅保留当前视图有限样本。"
              />
            </span>
            <span className={styles.ioRateGroup}>
              {last.rxBytes === null ? null : (
                <Tooltip content="下行速率（接收）" trigger="hover">
                  <span className={styles.ioRateItem} aria-label={`下行速率 ${rateText(rxRate)}`}>
                    <IconArrowDown className={styles.netDownIcon} size="small" aria-hidden="true" />
                    <span>{rateText(rxRate)}</span>
                  </span>
                </Tooltip>
              )}
              {last.txBytes === null ? null : (
                <Tooltip content="上行速率（发送）" trigger="hover">
                  <span className={styles.ioRateItem} aria-label={`上行速率 ${rateText(txRate)}`}>
                    <IconArrowUp className={styles.netUpIcon} size="small" aria-hidden="true" />
                    <span>{rateText(txRate)}</span>
                  </span>
                </Tooltip>
              )}
            </span>
          </div>

          {netLine === '' ? null : (
            <div className={styles.miniSparkWrap}>
              <svg
                className={styles.miniSparkSvg}
                viewBox="0 0 100 32"
                preserveAspectRatio="none"
                role="img"
                aria-label="网络实时速率趋势"
              >
                <path d={netArea} className={styles.metricArea} />
                <path d={netLine} className={styles.metricLine} vectorEffect="non-scaling-stroke" />
              </svg>
            </div>
          )}

          <div className={styles.ioTotalsRow}>
            {last.rxBytes === null ? null : (
              <Tooltip content="累计接收字节" trigger="hover">
                <span className={styles.ioTotalChip} aria-label={`累计接收 ${bytesText(last.rxBytes)}`}>
                  <IconArrowDown className={styles.netDownIcon} size="small" aria-hidden="true" />
                  <span className={styles.mono}>{bytesText(last.rxBytes)}</span>
                </span>
              </Tooltip>
            )}
            {last.txBytes === null ? null : (
              <Tooltip content="累计发送字节" trigger="hover">
                <span className={styles.ioTotalChip} aria-label={`累计发送 ${bytesText(last.txBytes)}`}>
                  <IconArrowUp className={styles.netUpIcon} size="small" aria-hidden="true" />
                  <span className={styles.mono}>{bytesText(last.txBytes)}</span>
                </span>
              </Tooltip>
            )}
          </div>
        </article>,
      );
    }

    if (docker && (last.readBytes !== null || last.writeBytes !== null)) {
      cards.push(
        <article className={styles.metric} data-tone="memory" key="blockio">
          <div className={styles.metricHead}>
            <span className={styles.metricTitleGroup}>
              <span className={styles.metricIcon} aria-hidden="true">
                <IconDisc />
              </span>
              <span className={styles.metricLabel}>块 I/O</span>
              <InfoHint
                label="块 I/O 说明"
                content="容器主进程的累计读写字节，由节点按样本上报；不是磁盘容量或剩余空间。"
              />
            </span>
          </div>
          <div className={styles.ioBlockGrid}>
            {last.readBytes === null ? null : (
              <Tooltip content="累计读取字节" trigger="hover">
                <div className={styles.ioBlockTile} aria-label={`累计读取 ${bytesText(last.readBytes)}`}>
                  <IconDownload className={styles.ioReadIcon} aria-hidden="true" />
                  <span className={`${styles.ioBlockValue} ${styles.mono}`}>
                    {bytesText(last.readBytes)}
                  </span>
                </div>
              </Tooltip>
            )}
            {last.writeBytes === null ? null : (
              <Tooltip content="累计写入字节" trigger="hover">
                <div className={styles.ioBlockTile} aria-label={`累计写入 ${bytesText(last.writeBytes)}`}>
                  <IconUpload className={styles.ioWriteIcon} aria-hidden="true" />
                  <span className={`${styles.ioBlockValue} ${styles.mono}`}>
                    {bytesText(last.writeBytes)}
                  </span>
                </div>
              </Tooltip>
            )}
          </div>
        </article>,
      );
    }
  }

  const compactStatus = (() => {
    if (!capable || !running) {
      return null;
    }
    if (!visible) {
      return '后台暂停采样';
    }
    if (phase === 'connecting' || phase === 'waiting') {
      return '等待资源样本…';
    }
    if (phase === 'closed') {
      return '资源流已断开';
    }
    if (phase === 'error') {
      return '资源订阅失败';
    }
    if (last !== undefined && cards.length === 0) {
      return '当前代次无可用资源读数';
    }
    return null;
  })();

  if (cards.length === 0 && compactStatus === null && failure === null) {
    return null;
  }

  return (
    <section className={styles.resourceZone} aria-label="实时资源监控">
      {failure === null ? null : (
        <InlineNotice type="danger" description={failure} onClose={() => setFailure(null)} />
      )}

      {cards.length > 0 ? (
        <div className={styles.metricGrid}>{cards}</div>
      ) : compactStatus !== null ? (
        <div className={styles.resourceStatusPill} role="status" aria-live="polite">
          <IconPulse aria-hidden="true" />
          <span>{compactStatus}</span>
          <InfoHint
            label="资源采样说明"
            content="只保留当前视图有限内存样本，不落盘；切后台、离开实例、撤权或断线会立即取消上游订阅并清空样本与速率基线。"
          />
          {phase === 'closed' || phase === 'error' ? (
            <Tooltip content="重新订阅资源" trigger="hover">
              <Button
                size="small"
                theme="borderless"
                icon={<IconRefresh />}
                aria-label="重新订阅资源"
                onClick={() => setAttempt((value) => value + 1)}
              />
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
