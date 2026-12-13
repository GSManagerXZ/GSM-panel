import { useState } from 'react';
import { Button, Collapsible, Progress, Tag, Tooltip } from '@douyinfe/semi-ui';
import {
  IconAlertTriangle,
  IconBox,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconComponent,
  IconPlay,
  IconServer,
} from '@douyinfe/semi-icons';
import type { NodeRecord } from '../../api/nodes';
import { NodeResourceCardBody } from '../../components/nodeResources/NodeResourceCardBody';
import { NodeResourceOverview } from '../../components/nodeResources/NodeResourceOverview';
import type { MultiNodeResourceEntry } from '../../components/nodeResources/useMultiNodeResources';
import { StatusDot } from '../../components/StatusDot';
import { apiVersionText, locationText, nodeStatusMeta } from '../nodes/model';
import { emptyInstanceStats, type NodeInstanceStats, type NodePluginSummary } from './model';
import styles from './dashboard.module.css';

interface DashboardNodeCardProps {
  node: NodeRecord;
  resource?: MultiNodeResourceEntry;
  instanceStats?: NodeInstanceStats;
  pluginSummary?: NodePluginSummary;
  pluginError?: string;
  onOpenNode?: (nodeId: string) => void;
  onOpenInstances?: () => void;
  onRetryResource: (nodeId: string) => void;
}

/**
 * 首页概览的节点监控大卡片：
 * 集成节点状态、插件健康微标、该节点的实例总数与正在运行的实例统计、
 * 以及 CPU/内存/网络/磁盘 I/O 实时资源监控，支持原地展开完整 24 小时历史详情。
 */
export function DashboardNodeCard({
  node,
  resource,
  instanceStats,
  pluginSummary,
  pluginError,
  onOpenNode,
  onOpenInstances,
  onRetryResource,
}: DashboardNodeCardProps) {
  const [expanded, setExpanded] = useState(false);

  const status = nodeStatusMeta(node.status);
  const stats = instanceStats ?? emptyInstanceStats();
  const runningPercent =
    stats.total > 0 ? Math.min(100, Math.round((stats.running / stats.total) * 100)) : 0;

  const pluginHasIssue =
    (pluginSummary?.problemCount ?? 0) > 0 || (node.status === 'online' && pluginError !== undefined);
  const hasAnyAlert =
    node.status !== 'online' || pluginHasIssue || stats.abnormal > 0;

  return (
    <article
      className={styles.nodeCard}
      data-alert={hasAnyAlert ? 'true' : undefined}
      data-status={node.status}
      aria-label={`节点 ${node.name} 实时监控与实例概览`}
    >
      {/* 卡片头部：节点身份、运行状态与插件健康 */}
      <div className={styles.nodeCardHead}>
        <div className={styles.nodeIdentity}>
          <span className={styles.nodeIconBox} data-tone={status.tone} aria-hidden="true">
            <IconServer size="large" />
          </span>
          <div className={styles.nodeTitleBlock}>
            <div className={styles.nodeTitleRow}>
              <button
                type="button"
                className={styles.nodeNameBtn}
                onClick={() => onOpenNode?.(node.id)}
                aria-label={`前往管理节点 ${node.name}`}
              >
                {node.name}
              </button>
              <span className={styles.inlineStatus}>
                <StatusDot tone={status.tone} pulse={node.status === 'online'} />
                <Tag size="small" type="light" color={status.tone}>
                  {status.label}
                </Tag>
              </span>
            </div>
            <div className={styles.nodeSubMeta}>
              <span>{locationText(node)}</span>
              <span>·</span>
              <span className={styles.mono}>{node.agentVersion ?? 'Agent 未读取'}</span>
              <span>·</span>
              <span>{apiVersionText(node.apiMajor, node.apiMinor)}</span>
            </div>
          </div>
        </div>

        <div className={styles.nodeHeadRight}>
          {node.status === 'online' ? (
            pluginHasIssue ? (
              <Tooltip
                content={
                  pluginError !== undefined
                    ? `读取插件清单失败：${pluginError}`
                    : `${pluginSummary?.problemCount ?? 0} 个插件存在异常或未就绪`
                }
              >
                <Tag
                  size="small"
                  type="light"
                  color="amber"
                  prefixIcon={<IconAlertTriangle size="extra-small" />}
                >
                  {pluginError !== undefined
                    ? '插件检查失败'
                    : `${pluginSummary?.problemCount ?? 0} 插件待处理`}
                </Tag>
              </Tooltip>
            ) : pluginSummary?.checked ? (
              <Tag
                size="small"
                type="ghost"
                color="green"
                prefixIcon={<IconComponent size="extra-small" />}
              >
                {`${pluginSummary.readyCount} 插件正常`}
              </Tag>
            ) : null
          ) : null}

          {onOpenNode === undefined ? null : (
            <Button
              size="small"
              theme="borderless"
              type="primary"
              icon={<IconChevronRight />}
              iconPosition="right"
              onClick={() => onOpenNode(node.id)}
            >
              管理
            </Button>
          )}
        </div>
      </div>

      {/* 实例统计条：实例总数、正在运行的实例、已停止/异常 */}
      <div className={styles.nodeInstanceBand} aria-label={`${node.name} 实例统计`}>
        <div className={styles.nodeInstMetric}>
          <span className={styles.nodeInstLabel}>
            <IconPlay size="extra-small" className={styles.instRunIcon} aria-hidden="true" />
            正在运行
          </span>
          <span className={styles.nodeInstValue} data-tone={stats.running > 0 ? 'success' : 'muted'}>
            {stats.running}
          </span>
        </div>

        <div className={styles.nodeInstDivider} aria-hidden="true" />

        <div className={styles.nodeInstMetric}>
          <span className={styles.nodeInstLabel}>
            <IconBox size="extra-small" aria-hidden="true" />
            实例总数
          </span>
          <span className={styles.nodeInstValue}>{stats.total}</span>
        </div>

        <div className={styles.nodeInstBarWrap}>
          <div className={styles.nodeInstBarMeta}>
            <span>运行占比 {stats.total > 0 ? `${runningPercent}%` : '—'}</span>
            {stats.abnormal > 0 ? (
              <span className={styles.nodeInstAbnormal}>异常 {stats.abnormal}</span>
            ) : (
              <span>已停止 {stats.stopped}</span>
            )}
          </div>
          <Progress
            percent={runningPercent}
            stroke={
              stats.abnormal > 0
                ? 'var(--semi-color-warning)'
                : stats.running > 0
                  ? 'var(--semi-color-success)'
                  : 'var(--semi-color-fill-2)'
            }
            orbitStroke="var(--semi-color-fill-1)"
            style={{ height: 5 }}
            aria-label={`${node.name} 实例运行占比 ${runningPercent}%`}
          />
        </div>
      </div>

      {/* 实时资源监控面板 */}
      <NodeResourceCardBody
        live={resource?.live}
        livePhase={resource?.livePhase ?? 'loading'}
        liveError={resource?.liveError}
        history={resource?.history}
        onRetry={() => onRetryResource(node.id)}
      />

      {/* 底部：展开 24 小时趋势曲线 / 跳转实例 */}
      <div className={styles.nodeCardFoot}>
        <Button
          size="small"
          theme="borderless"
          type="tertiary"
          icon={expanded ? <IconChevronUp /> : <IconChevronDown />}
          iconPosition="right"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? '收起 24 小时详情' : '展开 24 小时曲线与核心明细'}
        </Button>
        {onOpenInstances === undefined ? null : (
          <Button
            size="small"
            theme="borderless"
            type="tertiary"
            onClick={onOpenInstances}
          >
            查看实例列表
          </Button>
        )}
      </div>

      <Collapsible isOpen={expanded} duration={220}>
        {expanded ? (
          <div className={styles.nodeExpandedBox}>
            <NodeResourceOverview
              key={`expanded-${node.id}`}
              nodeId={node.id}
              enabled={expanded}
            />
          </div>
        ) : null}
      </Collapsible>
    </article>
  );
}
