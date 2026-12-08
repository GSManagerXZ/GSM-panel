import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Banner } from '@douyinfe/semi-ui';
import {
  parseResourceEvent,
  RESOURCES_SUBPROTOCOL,
  RESOURCE_KIND_LABELS,
  resourceSocketUrl,
  type ResourceSample,
} from '../streams';
import {
  countText,
  isRunningState,
  percentText,
  rateOf,
  seriesOf,
} from '../power';
import { formatBytes } from '../../../../lib/format';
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
  return value === null ? '等待第二个样本' : `${formatBytes(Math.round(value))}/s`;
}

/**
 * 前台资源：只在「实例正在运行 + 标签页可见」时订阅，切后台、换代次、
 * 离开页面或撤权都会断开上游并清空当前视图样本（速率基线一起清掉）。
 * 每个指标按实际样本渲染：节点没报告的项不出现，不填 0、不换算成磁盘容量。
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

  // 离开订阅条件（切后台、实例停下、离开代次）就清空当前视图样本：
  // 回来看到的是新订阅的新样本，不沿用断流前的旧值，也不跨断流算速率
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
        // 代次不一致的样本不进图：宁可缺一格，也不混数据
        return;
      }
      setSamples((previous) => [...previous, event.sample].slice(-MAX_SAMPLES));
      setPhase('streaming');
    };
    socket.onclose = () => {
      if (cancelled) {
        return;
      }
      // 断流后不保留旧样本：速率基线随样本一起清掉，避免跨断流求差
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

  const statusText = (() => {
    if (!capable) {
      return '该实例类型不提供前台资源读数。';
    }
    if (!running) {
      return '实例未运行，没有资源样本；不会订阅后台采样。';
    }
    if (!visible) {
      return '当前标签页不可见，已停止订阅上游资源（回到本页会重新订阅一次）。';
    }
    switch (phase) {
      case 'connecting':
        return '正在订阅资源…';
      case 'waiting':
        return '已订阅，等待节点首个样本。';
      case 'streaming':
        return `正在接收样本（保留最近 ${samples.length} 个）。`;
      case 'closed':
        return '节点已结束资源订阅；不会自动重连。刷新或重新进入实例可再订阅。';
      case 'error':
        return '资源订阅失败。';
      default:
        return '等待订阅。';
    }
  })();

  const cards: ReactNode[] = [];
  if (last !== undefined) {
    const cpuValues = seriesOf(samples, (sample) => sample.cpuPercent);
    const memoryValues = seriesOf(samples, (sample) => sample.memoryBytes);
    const taskValues = seriesOf(samples, (sample) => sample.taskCount);

    if (last.cpuPercent !== null) {
      cards.push(
        <MetricCard
          key="cpu"
          label="CPU"
          valueText={percentText(last.cpuPercent)}
          hint="100% = 1 个逻辑核；节点未报告的样本不参与趋势"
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
      cards.push(
        <MetricCard
          key="memory"
          label="内存"
          valueText={formatBytes(last.memoryBytes)}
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
          label="任务数"
          valueText={countText(last.taskCount)}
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
      cards.push(
        <article className={styles.metric} data-tone="network" key="network">
          <div className={styles.metricHead}>
            <span className={styles.metricLabel}>网络</span>
            <span className={styles.metricValue}>
              {last.rxBytes === null ? null : `下 ${rateText(rxRate)}`}
              {last.rxBytes === null || last.txBytes === null ? null : ' · '}
              {last.txBytes === null ? null : `上 ${rateText(txRate)}`}
            </span>
          </div>
          <dl className={styles.metricPairs}>
            {last.rxBytes === null ? null : (
              <div>
                <dt>累计接收</dt>
                <dd>{bytesText(last.rxBytes)}</dd>
              </div>
            )}
            {last.txBytes === null ? null : (
              <div>
                <dt>累计发送</dt>
                <dd>{bytesText(last.txBytes)}</dd>
              </div>
            )}
          </dl>
          <p className={styles.metricHint}>
            累计字节不是磁盘容量；速率只由同代次相邻有效样本求差，首样本或计数器回退时显示等待。
          </p>
        </article>,
      );
    }

    if (docker && (last.readBytes !== null || last.writeBytes !== null)) {
      cards.push(
        <article className={styles.metric} data-tone="memory" key="blockio">
          <div className={styles.metricHead}>
            <span className={styles.metricLabel}>块 I/O</span>
            <span className={styles.metricValue}>
              {last.readBytes === null ? null : `读 ${bytesText(last.readBytes)}`}
              {last.readBytes === null || last.writeBytes === null ? null : ' · '}
              {last.writeBytes === null ? null : `写 ${bytesText(last.writeBytes)}`}
            </span>
          </div>
          <p className={styles.metricHint}>
            容器主进程的累计读写字节，由节点按样本上报；不是磁盘容量或剩余空间。
          </p>
        </article>,
      );
    }
  }

  const showEmptyWait = capable && running && visible && (phase === 'connecting' || phase === 'waiting') && samples.length === 0;
  const showNoMetrics = last !== undefined && cards.length === 0;

  return (
    <section className={styles.section} id="instance-resources" aria-label="前台资源">
      <div className={styles.sectionHead}>
        <h2 className={styles.sectionTitle} id="instance-resources-title" tabIndex={-1}>
          前台资源
        </h2>
        <span className={styles.sectionMeta} role="status" aria-live="polite">
          {statusText}
        </span>
        {phase === 'closed' || phase === 'error' ? (
          <button
            type="button"
            className={styles.linkButton}
            onClick={() => {
              setAttempt((value) => value + 1);
            }}
          >
            重新订阅
          </button>
        ) : null}
      </div>

      {failure === null ? null : (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          description={failure}
          onClose={() => setFailure(null)}
        />
      )}

      {showEmptyWait ? (
        <div className={styles.resourcePlaceholder} role="status" aria-live="polite">
          已订阅，等待节点首个样本；在拿到样本前不显示任何数值，也不把缺失项当作 0。
        </div>
      ) : null}

      {showNoMetrics ? (
        <div className={styles.resourcePlaceholder} role="status" aria-live="polite">
          节点已回报样本，但这一代次没有可用的 CPU、内存、任务数或 I/O 读数；缺失项不显示，也不填 0。
        </div>
      ) : null}

      {cards.length === 0 ? null : <div className={styles.metricGrid}>{cards}</div>}

      <p className={styles.note}>
        只保留当前视图的有限内存样本，不写数据库、浏览器存储或日志；切后台、离开实例、撤权或断线会立即取消上游订阅并清空样本与速率基线。
      </p>
    </section>
  );
}
