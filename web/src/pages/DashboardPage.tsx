import { useMemo } from 'react';
import { Button, Empty, Progress, Skeleton, Tag, Tooltip } from '@douyinfe/semi-ui';
import {
  IconAlertTriangle,
  IconBox,
  IconChevronRight,
  IconComponent,
  IconPlay,
  IconRefresh,
  IconServer,
} from '@douyinfe/semi-icons';
import { useSession } from '../auth/SessionProvider';
import { InlineNotice } from '../components/InlineNotice';
import { NodeResourceOverview } from '../components/nodeResources/NodeResourceOverview';
import { StatusDot } from '../components/StatusDot';
import type { PanelRoute } from '../routes';
import { useNodeMode } from '../state/nodeMode/NodeModeProvider';
import { InitialSetupCard } from '../onboarding/InitialSetupCard';
import { useOnboarding } from '../onboarding/OnboardingProvider';
import { instanceModeMeta, instanceStateMeta, instanceStatusOf } from './instances/model';
import { apiVersionText, locationText, nodeStatusMeta } from './nodes/model';
import { DashboardNodeCard } from './dashboard/DashboardNodeCard';
import { HealthHero } from './dashboard/HealthHero';
import { emptyInstanceStats } from './dashboard/model';
import { useDashboardData } from './dashboard/useDashboardData';
import styles from './page.module.css';
import local from './dashboard/dashboard.module.css';

interface DashboardPageProps {
  onNavigate?: (route: PanelRoute) => void;
  onOpenNode?: (nodeId: string) => void;
  onOpenInstance?: (instanceId: string) => void;
}

/**
 * 首页概览：
 * - 顶部显示当前时间与全局服务运行状态（节点离线/实例异常/节点插件异常显示「待处理」警告标识，无异常显示「所有服务运行正常」）；
 * - 中部汇总在线节点、正在运行的实例、实例总数与插件健康；
 * - 下方展示每个节点的实时资源监控与实例数量、正在运行的实例；
 * - 普通用户仅展示其已分配实例的运行状态与统计，绝不请求或展示节点/宿主监控数据。
 */
export function DashboardPage({
  onNavigate,
  onOpenNode,
  onOpenInstance,
}: DashboardPageProps) {
  const { state } = useSession();
  const role = state.user?.role ?? '';
  const isAdmin = role === 'admin';
  const onboarding = useOnboarding();

  const {
    view,
    viewPhase,
    viewError,
    nodes,
    nodesPhase,
    nodesError,
    preview,
    target,
    targetBlockers,
    refresh: refreshNodeMode,
  } = useNodeMode();

  const singleMode = isAdmin && (preview.active || view?.mode === 'single');
  const scopeNodes = useMemo(() => {
    if (!isAdmin) {
      return [];
    }
    if (singleMode) {
      return target.node !== undefined ? [target.node] : [];
    }
    return nodes;
  }, [isAdmin, nodes, singleMode, target.node]);

  const singleFullView = isAdmin && scopeNodes.length === 1;
  const nodesHasError = isAdmin && (nodesError !== undefined || (singleMode && viewError !== undefined));

  const data = useDashboardData({
    isAdmin,
    nodes: scopeNodes,
    nodesHasError,
    pollNodeResources: isAdmin && scopeNodes.length > 0,
    // 单节点全宽展示时由 NodeResourceOverview 独立拉取 24 小时历史；多节点卡片需要历史画微趋势线
    includeResourceHistory: !singleFullView,
  });

  const handleRefreshAll = () => {
    if (isAdmin) {
      refreshNodeMode();
      onboarding.refreshNodesAndInstances();
    }
    data.refreshAll();
  };

  /* --------------------------- 普通用户概览 --------------------------- */
  if (!isAdmin) {
    const stats = data.instanceStatsOverall;
    const runningRatio =
      stats.total > 0 ? Math.min(100, Math.round((stats.running / stats.total) * 100)) : 0;
    const summaryText =
      data.health.status === 'healthy'
        ? `已分配 ${stats.total} 个实例，其中 ${stats.running} 个正在运行，未发现异常实例。`
        : data.health.status === 'attention'
          ? `检测到 ${data.health.counts.instanceIssues} 个已分配实例需要关注，点击下方条目可直接查看详情。`
          : data.health.status === 'empty'
            ? '当前账号下还没有已分配的实例；管理员分配后将在这里展示运行概况。'
            : '读取实例列表时出现错误，请稍后刷新重试。';

    return (
      <div className={styles.page}>
        <HealthHero
          isAdmin={false}
          health={data.health}
          summaryText={summaryText}
          loading={data.instancesPhase === 'loading'}
          modeBadge="普通用户"
          lastRefreshedAt={data.lastRefreshedAt}
          onRefresh={handleRefreshAll}
          onNavigate={onNavigate}
          onOpenInstance={onOpenInstance}
        />

        {data.instancesError === undefined ? null : (
          <InlineNotice
            type="danger"
            title="读取实例列表失败"
            description={`${data.instancesError}。可点击右上角刷新重试。`}
          />
        )}

        <section className={local.kpiGridThree} aria-label="我的实例统计">
          <div className={local.kpiCard}>
            <div className={local.kpiHead}>
              <span className={local.kpiLabel}>正在运行的实例</span>
              <span className={local.kpiIcon} data-tone="success" aria-hidden="true">
                <IconPlay size="small" />
              </span>
            </div>
            <div className={local.kpiValueRow}>
              <span
                className={local.kpiNumber}
                data-tone={stats.running > 0 ? 'success' : undefined}
              >
                {stats.running}
              </span>
              <span className={local.kpiUnit}>/ {stats.total}</span>
            </div>
            <Progress
              percent={runningRatio}
              stroke="var(--semi-color-success)"
              orbitStroke="var(--semi-color-fill-1)"
              style={{ height: 5 }}
              aria-label={`实例运行占比 ${runningRatio}%`}
            />
          </div>

          <button
            type="button"
            className={`${local.kpiCard} ${local.kpiCardClickable}`}
            onClick={() => onNavigate?.('instances')}
          >
            <div className={local.kpiHead}>
              <span className={local.kpiLabel}>实例总数</span>
              <span className={local.kpiIcon} data-tone="primary" aria-hidden="true">
                <IconBox size="small" />
              </span>
            </div>
            <div className={local.kpiValueRow}>
              <span className={local.kpiNumber}>{stats.total}</span>
              <span className={local.kpiUnit}>个已分配实例</span>
            </div>
            <div className={local.kpiFoot}>
              <span>已停止 {stats.stopped}</span>
              <span>查看全部 →</span>
            </div>
          </button>

          <div className={local.kpiCard}>
            <div className={local.kpiHead}>
              <span className={local.kpiLabel}>异常实例</span>
              <span
                className={local.kpiIcon}
                data-tone={stats.abnormal > 0 ? 'danger' : 'success'}
                aria-hidden="true"
              >
                <IconAlertTriangle size="small" />
              </span>
            </div>
            <div className={local.kpiValueRow}>
              <span
                className={local.kpiNumber}
                data-tone={stats.abnormal > 0 ? 'danger' : undefined}
              >
                {stats.abnormal}
              </span>
              <span className={local.kpiUnit}>{stats.abnormal > 0 ? '项待处理' : '无异常'}</span>
            </div>
            <div className={local.kpiFoot}>
              <span>宿主与节点指标仅对超级管理可见</span>
            </div>
          </div>
        </section>

        <section className={styles.surfaceCard} aria-label="已分配实例快览">
          <div className={local.sectionHeader}>
            <div className={local.sectionTitleGroup}>
              <h2 className={local.sectionTitle}>我的实例</h2>
              <span className={styles.countBadge}>{data.instances.length} 个</span>
            </div>
            {onNavigate === undefined ? null : (
              <Button
                size="small"
                theme="light"
                type="primary"
                icon={<IconChevronRight />}
                iconPosition="right"
                onClick={() => onNavigate('instances')}
              >
                前往实例列表
              </Button>
            )}
          </div>

          {data.instancesPhase === 'loading' && data.instances.length === 0 ? (
            <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
          ) : data.instances.length === 0 ? (
            <Empty
              title="还没有已分配的实例"
              description="管理员将实例分配给当前账号后，可在这里快速查看运行状态并进入控制台。"
            />
          ) : (
            <div className={local.userInstanceGrid}>
              {data.instances.slice(0, 8).map((instance) => {
                const statusMeta = instanceStatusOf(instance);
                const stateMeta = instanceStateMeta(instance.state);
                const modeMeta = instanceModeMeta(instance.mode);
                const showState = statusMeta.showState;
                return (
                  <button
                    key={instance.id}
                    type="button"
                    className={local.userInstanceCard}
                    onClick={() => onOpenInstance?.(instance.id)}
                  >
                    <div className={local.userInstanceLeft}>
                      <span className={local.userInstanceName}>{instance.name}</span>
                      <span className={local.userInstanceMeta}>
                        <Tag size="small" type="ghost" color="grey">
                          {modeMeta.label}
                        </Tag>
                        {statusMeta.kind !== 'normal' ? (
                          <Tag size="small" type="light" color={statusMeta.tone}>
                            {statusMeta.label}
                          </Tag>
                        ) : null}
                        {showState ? (
                          <span className={local.inlineStatus}>
                            <StatusDot
                              tone={stateMeta.tone}
                              pulse={instance.state.toLowerCase() === 'running'}
                            />
                            <span>{stateMeta.label}</span>
                          </span>
                        ) : null}
                      </span>
                    </div>
                    <IconChevronRight style={{ color: 'var(--semi-color-text-3)', flex: 'none' }} />
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    );
  }

  /* --------------------------- 超级管理概览 --------------------------- */
  const onlineCount = scopeNodes.filter((item) => item.status === 'online').length;
  const offlineCount = scopeNodes.filter((item) => item.status === 'offline').length;
  const maintenanceCount = scopeNodes.filter((item) => item.status === 'maintenance').length;

  let checkedPluginsTotal = 0;
  let readyPluginsTotal = 0;
  let pluginProblemsTotal = 0;
  for (const node of scopeNodes) {
    const ps = data.pluginSummaryByNodeId[node.id];
    if (ps?.checked) {
      checkedPluginsTotal += ps.installedCount;
      readyPluginsTotal += ps.readyCount;
      pluginProblemsTotal += ps.problemCount;
    }
    if (node.status === 'online' && data.pluginErrorsByNodeId[node.id] !== undefined) {
      pluginProblemsTotal += 1;
    }
  }

  const instStats = data.instanceStatsOverall;
  const runningPercent =
    instStats.total > 0 ? Math.min(100, Math.round((instStats.running / instStats.total) * 100)) : 0;

  const modeBadge = preview.active
    ? '临时预览 · 单节点'
    : view?.mode === 'single'
      ? '单节点模式'
      : view?.mode === 'multi'
        ? '多节点模式'
        : undefined;

  const heroSummary = (() => {
    if (data.health.status === 'healthy') {
      return `${scopeNodes.length} 个节点全部在线 · ${readyPluginsTotal} 个就绪插件正常 · ${instStats.running} / ${instStats.total} 个实例正在运行`;
    }
    if (data.health.status === 'attention') {
      return `检测到 ${data.health.counts.totalIssues} 项需要关注的运行异常（节点、插件或实例），请查看下方待处理明细并及时处置。`;
    }
    if (data.health.status === 'empty') {
      return singleMode && targetBlockers.length > 0
        ? targetBlockers.join(' ')
        : '当前还没有已登记节点；接入 Agent 节点后即可在这里实时查看各节点硬件监控、插件健康与实例概况。';
    }
    return '部分接口本次未能完成读取，暂无法确认全部服务状态；请查看下方提示并刷新重试。';
  })();

  const firstLoading =
    (viewPhase === 'loading' && view === undefined && !preview.active) ||
    (nodesPhase === 'loading' && nodes.length === 0 && nodesError === undefined);

  const renderSingleNodePanel = () => {
    const node = scopeNodes[0];
    const status = nodeStatusMeta(node.status);
    const nodeStats = data.instanceStatsByNodeId[node.id] ?? emptyInstanceStats();
    const nodeRunningPct =
      nodeStats.total > 0 ? Math.min(100, Math.round((nodeStats.running / nodeStats.total) * 100)) : 0;
    const ps = data.pluginSummaryByNodeId[node.id];
    const pErr = data.pluginErrorsByNodeId[node.id];
    const pluginIssue = (ps?.problemCount ?? 0) > 0 || (node.status === 'online' && pErr !== undefined);

    return (
      <section className={local.singleNodeSurface} aria-label={`节点 ${node.name} 实时监控`}>
        <div className={local.nodeCardHead}>
          <div className={local.nodeIdentity}>
            <span className={local.nodeIconBox} data-tone={status.tone} aria-hidden="true">
              <IconServer size="large" />
            </span>
            <div className={local.nodeTitleBlock}>
              <div className={local.nodeTitleRow}>
                <button
                  type="button"
                  className={local.nodeNameBtn}
                  onClick={() => (onOpenNode ? onOpenNode(node.id) : onNavigate?.('nodes'))}
                >
                  {node.name}
                </button>
                <span className={local.inlineStatus}>
                  <StatusDot tone={status.tone} pulse={node.status === 'online'} />
                  <Tag size="small" type="light" color={status.tone}>
                    {status.label}
                  </Tag>
                </span>
              </div>
              <div className={local.nodeSubMeta}>
                <span>{locationText(node)}</span>
                <span>·</span>
                <span className={local.mono}>{node.agentVersion ?? 'Agent 未读取'}</span>
                <span>·</span>
                <span>{apiVersionText(node.apiMajor, node.apiMinor)}</span>
              </div>
            </div>
          </div>

          <div className={local.nodeHeadRight}>
            {node.status === 'online' ? (
              pluginIssue ? (
                <Tooltip
                  content={
                    pErr !== undefined
                      ? `读取插件清单失败：${pErr}`
                      : `${ps?.problemCount ?? 0} 个插件存在异常或未就绪`
                  }
                >
                  <Tag
                    size="small"
                    type="light"
                    color="amber"
                    prefixIcon={<IconAlertTriangle size="extra-small" />}
                  >
                    {pErr !== undefined ? '插件检查失败' : `${ps?.problemCount ?? 0} 插件待处理`}
                  </Tag>
                </Tooltip>
              ) : ps?.checked ? (
                <Tag
                  size="small"
                  type="ghost"
                  color="green"
                  prefixIcon={<IconComponent size="extra-small" />}
                >
                  {`${ps.readyCount} 插件正常`}
                </Tag>
              ) : null
            ) : null}

            <Button
              size="small"
              theme="light"
              type="primary"
              icon={<IconChevronRight />}
              iconPosition="right"
              onClick={() => (onOpenNode ? onOpenNode(node.id) : onNavigate?.('nodes'))}
            >
              管理节点与插件
            </Button>
          </div>
        </div>

        <div className={local.nodeInstanceBand} aria-label={`${node.name} 实例统计`}>
          <div className={local.nodeInstMetric}>
            <span className={local.nodeInstLabel}>
              <IconPlay size="extra-small" className={local.instRunIcon} aria-hidden="true" />
              正在运行
            </span>
            <span
              className={local.nodeInstValue}
              data-tone={nodeStats.running > 0 ? 'success' : 'muted'}
            >
              {nodeStats.running}
            </span>
          </div>
          <div className={local.nodeInstDivider} aria-hidden="true" />
          <div className={local.nodeInstMetric}>
            <span className={local.nodeInstLabel}>
              <IconBox size="extra-small" aria-hidden="true" />
              实例总数
            </span>
            <span className={local.nodeInstValue}>{nodeStats.total}</span>
          </div>
          <div className={local.nodeInstBarWrap}>
            <div className={local.nodeInstBarMeta}>
              <span>运行占比 {nodeStats.total > 0 ? `${nodeRunningPct}%` : '—'}</span>
              {nodeStats.abnormal > 0 ? (
                <span className={local.nodeInstAbnormal}>异常 {nodeStats.abnormal}</span>
              ) : (
                <span>已停止 {nodeStats.stopped}</span>
              )}
            </div>
            <Progress
              percent={nodeRunningPct}
              stroke={
                nodeStats.abnormal > 0
                  ? 'var(--semi-color-warning)'
                  : nodeStats.running > 0
                    ? 'var(--semi-color-success)'
                    : 'var(--semi-color-fill-2)'
              }
              orbitStroke="var(--semi-color-fill-1)"
              style={{ height: 5 }}
              aria-label={`${node.name} 实例运行占比 ${nodeRunningPct}%`}
            />
          </div>
        </div>

        <NodeResourceOverview key={node.id} nodeId={node.id} enabled />
      </section>
    );
  };

  return (
    <div className={styles.page}>
      {/* 1. 顶部运行状态横幅 + 实时当前时间 */}
      <HealthHero
        isAdmin
        health={data.health}
        summaryText={heroSummary}
        loading={
          nodesPhase === 'loading' ||
          data.instancesPhase === 'loading' ||
          data.pluginsLoading
        }
        modeBadge={modeBadge}
        lastRefreshedAt={data.lastRefreshedAt}
        onRefresh={handleRefreshAll}
        onNavigate={onNavigate}
        onOpenNode={onOpenNode}
        onOpenInstance={onOpenInstance}
      />

      {/* 1.5 首次部署初始配置新手引导卡片（全部配置完毕后自动不再显示） */}
      <InitialSetupCard />

      {viewError === undefined ? null : (
        <InlineNotice
          type="warning"
          title="读取节点模式失败"
          description={`${viewError}。当前仍按已获取的节点名册展示状态，可刷新重试。`}
        />
      )}

      {nodesError === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取节点名册失败"
          description={`${nodesError}。请检查面板连接后重试。`}
        />
      )}

      {data.instancesError === undefined ? null : (
        <InlineNotice
          type="warning"
          title="读取实例统计失败"
          description={`${data.instancesError}。实例数量与异常检测暂未更新，可点击刷新重试。`}
        />
      )}

      {data.resourcesForbidden ? (
        <InlineNotice
          type="danger"
          title="无权读取节点资源"
          description="当前会话已无权访问宿主监控，已自动停止轮询。"
        />
      ) : null}

      {/* 2. 全局运行指标 KPI 条 */}
      <section className={local.kpiGrid} aria-label="核心运行指标">
        <button
          type="button"
          className={`${local.kpiCard} ${local.kpiCardClickable}`}
          onClick={() => onNavigate?.('nodes')}
        >
          <div className={local.kpiHead}>
            <span className={local.kpiLabel}>在线节点</span>
            <span
              className={local.kpiIcon}
              data-tone={offlineCount > 0 ? 'danger' : maintenanceCount > 0 ? 'warning' : 'success'}
              aria-hidden="true"
            >
              <IconServer size="small" />
            </span>
          </div>
          <div className={local.kpiValueRow}>
            <span
              className={local.kpiNumber}
              data-tone={offlineCount > 0 ? 'danger' : onlineCount > 0 ? 'success' : undefined}
            >
              {onlineCount}
            </span>
            <span className={local.kpiUnit}>/ {scopeNodes.length} 台</span>
          </div>
          <div className={local.kpiFoot}>
            <span>
              {offlineCount > 0
                ? `离线 ${offlineCount}`
                : maintenanceCount > 0
                  ? `维护 ${maintenanceCount}`
                  : scopeNodes.length > 0
                    ? '全部节点在线'
                    : '等待登记'}
            </span>
            <span>节点管理 →</span>
          </div>
        </button>

        <button
          type="button"
          className={`${local.kpiCard} ${local.kpiCardClickable}`}
          onClick={() => onNavigate?.('instances')}
        >
          <div className={local.kpiHead}>
            <span className={local.kpiLabel}>正在运行的实例</span>
            <span className={local.kpiIcon} data-tone="success" aria-hidden="true">
              <IconPlay size="small" />
            </span>
          </div>
          <div className={local.kpiValueRow}>
            <span
              className={local.kpiNumber}
              data-tone={instStats.running > 0 ? 'success' : undefined}
            >
              {instStats.running}
            </span>
            <span className={local.kpiUnit}>
              {instStats.total > 0 ? `占比 ${runningPercent}%` : '个'}
            </span>
          </div>
          <Progress
            percent={runningPercent}
            stroke="var(--semi-color-success)"
            orbitStroke="var(--semi-color-fill-1)"
            style={{ height: 5 }}
            aria-label={`全部实例运行占比 ${runningPercent}%`}
          />
        </button>

        <button
          type="button"
          className={`${local.kpiCard} ${local.kpiCardClickable}`}
          onClick={() => onNavigate?.('instances')}
        >
          <div className={local.kpiHead}>
            <span className={local.kpiLabel}>实例总数</span>
            <span className={local.kpiIcon} data-tone="primary" aria-hidden="true">
              <IconBox size="small" />
            </span>
          </div>
          <div className={local.kpiValueRow}>
            <span className={local.kpiNumber}>{instStats.total}</span>
            <span className={local.kpiUnit}>个实例</span>
          </div>
          <div className={local.kpiFoot}>
            <span>
              已停止 {instStats.stopped}
              {instStats.abnormal > 0 ? ` · 异常 ${instStats.abnormal}` : ''}
            </span>
            <span>实例列表 →</span>
          </div>
        </button>

        <button
          type="button"
          className={`${local.kpiCard} ${local.kpiCardClickable}`}
          onClick={() => onNavigate?.('nodes')}
        >
          <div className={local.kpiHead}>
            <span className={local.kpiLabel}>节点插件健康</span>
            <span
              className={local.kpiIcon}
              data-tone={pluginProblemsTotal > 0 ? 'warning' : 'success'}
              aria-hidden="true"
            >
              <IconComponent size="small" />
            </span>
          </div>
          <div className={local.kpiValueRow}>
            <span
              className={local.kpiNumber}
              data-tone={pluginProblemsTotal > 0 ? 'warning' : undefined}
            >
              {pluginProblemsTotal > 0 ? pluginProblemsTotal : readyPluginsTotal}
            </span>
            <span className={local.kpiUnit}>
              {pluginProblemsTotal > 0
                ? '项插件异常'
                : checkedPluginsTotal > 0
                  ? `/ ${checkedPluginsTotal} 已就绪`
                  : '待检查'}
            </span>
          </div>
          <div className={local.kpiFoot}>
            <span>
              {pluginProblemsTotal > 0
                ? '存在插件故障或未就绪'
                : onlineCount > 0
                  ? '在线节点插件正常'
                  : '无在线节点'}
            </span>
            <span>查看插件 →</span>
          </div>
        </button>
      </section>

      {/* 3. 下方：每个节点实时资源监控与实例统计 */}
      <div className={local.sectionHeader}>
        <div className={local.sectionTitleGroup}>
          <h2 className={local.sectionTitle}>节点实时资源监控</h2>
          <span className={styles.countBadge}>{scopeNodes.length} 台节点</span>
          <span className={local.sectionHint}>
            每 5 秒同步实时负载与 I/O 速率，并汇总各节点实例数量与运行数
          </span>
        </div>
        {onNavigate === undefined ? null : (
          <Button
            size="small"
            theme="light"
            type="tertiary"
            icon={<IconChevronRight />}
            iconPosition="right"
            onClick={() => onNavigate('nodes')}
          >
            前往节点管理
          </Button>
        )}
      </div>

      {firstLoading ? (
        <div className={local.nodeGrid} role="status" aria-live="polite" aria-busy="true">
          <div className={styles.surfaceCard}>
            <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
          </div>
          <div className={styles.surfaceCard}>
            <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
          </div>
        </div>
      ) : scopeNodes.length === 0 ? (
        singleMode && targetBlockers.length > 0 ? (
          <div className={styles.stack}>
            <InlineNotice
              type={target.revoked ? 'danger' : 'warning'}
              title={target.revoked ? '单节点目标已不可用' : '单节点目标尚不可用'}
              description={targetBlockers.join(' ')}
            />
            <div className={styles.actions}>
              <Button icon={<IconRefresh />} onClick={handleRefreshAll}>
                刷新节点上下文
              </Button>
              {onNavigate === undefined ? null : (
                <Button onClick={() => onNavigate('nodes')}>前往节点管理</Button>
              )}
            </div>
          </div>
        ) : (
          <section className={styles.surfaceCard}>
            <Empty
              title="还没有登记节点"
              description="在节点管理页面登记并连接 Agent 节点后，这里将实时呈现每个节点的 CPU、内存、网络、磁盘 I/O 与实例运行概况。"
            >
              {onNavigate === undefined ? null : (
                <Button type="primary" theme="solid" onClick={() => onNavigate('nodes')}>
                  前往节点管理
                </Button>
              )}
            </Empty>
          </section>
        )
      ) : singleFullView ? (
        renderSingleNodePanel()
      ) : (
        <section className={local.nodeGrid} aria-label="各节点实时资源与实例卡片">
          {scopeNodes.map((node) => (
            <DashboardNodeCard
              key={node.id}
              node={node}
              resource={data.resourcesByNodeId[node.id]}
              instanceStats={data.instanceStatsByNodeId[node.id]}
              pluginSummary={data.pluginSummaryByNodeId[node.id]}
              pluginError={data.pluginErrorsByNodeId[node.id]}
              onOpenNode={(nodeId) => (onOpenNode ? onOpenNode(nodeId) : onNavigate?.('nodes'))}
              onOpenInstances={onNavigate ? () => onNavigate('instances') : undefined}
              onRetryResource={data.refreshNodeResource}
            />
          ))}
        </section>
      )}
    </div>
  );
}
