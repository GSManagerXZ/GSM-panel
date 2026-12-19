import { useEffect, useState } from 'react';
import { Button, Collapsible, Tag } from '@douyinfe/semi-ui';
import {
  IconAlertTriangle,
  IconBox,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconClock,
  IconComponent,
  IconInfoCircle,
  IconMonitorStroked,
  IconRefresh,
  IconServer,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import type { PanelRoute } from '../../routes';
import { DocsGuideButton } from '../../components/docsGuide/DocsGuideButton';
import {
  formatClockParts,
  type DashboardHealthReport,
  type HealthCategory,
  type HealthIssue,
} from './model';
import styles from './dashboard.module.css';

interface HealthHeroProps {
  isAdmin: boolean;
  health: DashboardHealthReport;
  summaryText: string;
  loading: boolean;
  modeBadge?: string;
  lastRefreshedAt?: number;
  onRefresh: () => void;
  onNavigate?: (route: PanelRoute) => void;
  onOpenNode?: (nodeId: string) => void;
  onOpenInstance?: (instanceId: string) => void;
}

const CATEGORY_LABEL: Record<HealthCategory, string> = {
  node: '节点',
  plugin: '插件',
  instance: '实例',
  monitor: '监控',
};

function categoryIcon(category: HealthCategory) {
  switch (category) {
    case 'node':
      return <IconServer size="small" />;
    case 'plugin':
      return <IconComponent size="small" />;
    case 'instance':
      return <IconBox size="small" />;
    case 'monitor':
      return <IconMonitorStroked size="small" />;
  }
}

/** 独立时钟组件：每秒仅局部刷新时钟文本，避免带动整页概览重渲染 */
function LiveClockPanel({
  loading,
  lastRefreshedAt,
  onRefresh,
}: {
  loading: boolean;
  lastRefreshedAt?: number;
  onRefresh: () => void;
}) {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(new Date());
    }, 1_000);
    return () => clearInterval(timer);
  }, []);

  const parts = formatClockParts(now);
  const refreshedText =
    lastRefreshedAt === undefined
      ? null
      : `上次同步 ${formatClockParts(new Date(lastRefreshedAt)).time}`;

  return (
    <div className={styles.clockCard} aria-label="当前时间">
      <div className={styles.clockTop}>
        <span className={styles.clockLabel}>
          <IconClock size="small" aria-hidden="true" />
          <span>当前时间</span>
        </span>
        <span className={styles.clockTz}>{parts.timezone}</span>
      </div>
      <time className={styles.clockDigits} dateTime={now.toISOString()}>
        {parts.time}
      </time>
      <div className={styles.clockDateRow}>
        <span>{parts.dateText}</span>
        <span className={styles.clockDot} aria-hidden="true">
          ·
        </span>
        <span>{parts.weekday}</span>
      </div>
      <div className={styles.clockFoot}>
        <span className={styles.clockSync}>
          {refreshedText ?? (loading ? '正在同步状态…' : '等待同步')}
        </span>
        <Button
          size="small"
          theme="light"
          type="tertiary"
          icon={<IconRefresh />}
          loading={loading}
          onClick={onRefresh}
        >
          刷新
        </Button>
      </div>
    </div>
  );
}

/**
 * 首页顶部运行状态与实时时间总览横幅：
 * - 有节点离线、实例异常、插件异常或监控故障时显示「待处理」醒目警告标识并列出直达处理项；
 * - 全部正常时显示「所有服务运行正常」绿色健康标识；
 * - 右侧集成精致实时跳动时钟与全局刷新。
 */
export function HealthHero({
  isAdmin,
  health,
  summaryText,
  loading,
  modeBadge,
  lastRefreshedAt,
  onRefresh,
  onNavigate,
  onOpenNode,
  onOpenInstance,
}: HealthHeroProps) {
  const [issuesOpen, setIssuesOpen] = useState(true);
  const [showAllIssues, setShowAllIssues] = useState(false);

  const hasIssues = health.status === 'attention';
  const hasDanger = health.issues.some((item) => item.severity === 'danger');

  const tone: 'healthy' | 'warning' | 'danger' | 'neutral' =
    health.status === 'healthy'
      ? 'healthy'
      : health.status === 'attention'
        ? hasDanger
          ? 'danger'
          : 'warning'
        : 'neutral';

  const visibleIssues = showAllIssues ? health.issues : health.issues.slice(0, 4);
  const hiddenCount = Math.max(0, health.issues.length - visibleIssues.length);

  const handleOpenIssue = (issue: HealthIssue) => {
    if (issue.targetRoute === 'instances' && issue.instanceId !== undefined && onOpenInstance) {
      onOpenInstance(issue.instanceId);
      return;
    }
    if (issue.targetRoute === 'nodes' && issue.nodeId !== undefined && onOpenNode) {
      onOpenNode(issue.nodeId);
      return;
    }
    onNavigate?.(issue.targetRoute);
  };

  return (
    <section className={styles.heroGrid} aria-label="系统运行状态与当前时间">
      <div className={styles.healthCard} data-tone={tone} role="status" aria-live="polite">
        <div className={styles.healthMain}>
          <span className={styles.healthBadgeIcon} data-tone={tone} aria-hidden="true">
            {health.status === 'healthy' ? (
              <IconTickCircle size="extra-large" />
            ) : health.status === 'attention' ? (
              <IconAlertTriangle size="extra-large" />
            ) : (
              <IconInfoCircle size="extra-large" />
            )}
          </span>

          <div className={styles.healthText}>
            <div className={styles.healthTitleRow}>
              <h1 className={styles.healthTitle}>
                {health.status === 'healthy'
                  ? '所有服务运行正常'
                  : health.status === 'attention'
                    ? '待处理'
                    : health.status === 'empty'
                      ? isAdmin
                        ? '尚未登记节点'
                        : '暂无已分配实例'
                      : '部分状态检测未完成'}
              </h1>

              {health.status === 'healthy' ? (
                <Tag size="small" type="light" color="green">
                  运行正常
                </Tag>
              ) : health.status === 'attention' ? (
                <Tag
                  size="small"
                  type="solid"
                  color={hasDanger ? 'red' : 'amber'}
                  prefixIcon={<IconAlertTriangle size="extra-small" />}
                >
                  {`待处理 · ${health.counts.totalIssues} 项异常`}
                </Tag>
              ) : (
                <Tag size="small" type="light" color="grey">
                  {health.status === 'empty' ? '待接入' : '检查受限'}
                </Tag>
              )}

              {modeBadge === undefined ? null : (
                <Tag size="small" type="ghost" color="grey">
                  {modeBadge}
                </Tag>
              )}

              <DocsGuideButton
                articleId={isAdmin ? 'node-maintenance' : 'manage-instances'}
                variant="pill"
              />
            </div>

            <p className={styles.healthSummary}>{summaryText}</p>

            {/* 待处理分类快览与展开控制 */}
            {hasIssues ? (
              <div className={styles.issueChipsRow}>
                {health.counts.nodeIssues > 0 ? (
                  <span className={styles.issueChip} data-severity="danger">
                    <IconServer size="extra-small" aria-hidden="true" />
                    节点异常 {health.counts.nodeIssues}
                  </span>
                ) : null}
                {health.counts.pluginIssues + health.counts.monitorIssues > 0 ? (
                  <span className={styles.issueChip} data-severity="warning">
                    <IconComponent size="extra-small" aria-hidden="true" />
                    插件/监控异常 {health.counts.pluginIssues + health.counts.monitorIssues}
                  </span>
                ) : null}
                {health.counts.instanceIssues > 0 ? (
                  <span className={styles.issueChip} data-severity="danger">
                    <IconBox size="extra-small" aria-hidden="true" />
                    实例异常 {health.counts.instanceIssues}
                  </span>
                ) : null}
                <Button
                  size="small"
                  theme="borderless"
                  type="tertiary"
                  className={styles.issueToggleBtn}
                  icon={issuesOpen ? <IconChevronUp /> : <IconChevronDown />}
                  iconPosition="right"
                  aria-expanded={issuesOpen}
                  onClick={() => setIssuesOpen((prev) => !prev)}
                >
                  {issuesOpen ? '收起明细' : '查看明细'}
                </Button>
              </div>
            ) : health.status === 'empty' && isAdmin && onNavigate !== undefined ? (
              <div className={styles.healthActionRow}>
                <Button
                  size="small"
                  type="primary"
                  theme="solid"
                  onClick={() => onNavigate('nodes')}
                >
                  前往节点管理登记节点
                </Button>
              </div>
            ) : null}
          </div>
        </div>

        {/* 待处理异常明细清单（可折叠，每条一键直达处理） */}
        {hasIssues ? (
          <Collapsible isOpen={issuesOpen} duration={200}>
            <div className={styles.issueListWrap}>
              <ul className={styles.issueList}>
                {visibleIssues.map((issue) => (
                  <li className={styles.issueRow} key={issue.id} data-severity={issue.severity}>
                    <span
                      className={styles.issueRowIcon}
                      data-severity={issue.severity}
                      aria-hidden="true"
                    >
                      {categoryIcon(issue.category)}
                    </span>
                    <div className={styles.issueRowBody}>
                      <div className={styles.issueRowHead}>
                        <Tag
                          size="small"
                          type="light"
                          color={issue.severity === 'danger' ? 'red' : 'amber'}
                        >
                          {CATEGORY_LABEL[issue.category]}
                        </Tag>
                        <span className={styles.issueRowTitle}>{issue.title}</span>
                      </div>
                      <p className={styles.issueRowDetail}>{issue.detail}</p>
                    </div>
                    <Button
                      size="small"
                      theme="borderless"
                      type="primary"
                      icon={<IconChevronRight />}
                      iconPosition="right"
                      className={styles.issueRowBtn}
                      onClick={() => handleOpenIssue(issue)}
                    >
                      去处理
                    </Button>
                  </li>
                ))}
              </ul>
              {hiddenCount > 0 || showAllIssues ? (
                <div className={styles.issueMoreRow}>
                  <Button
                    size="small"
                    theme="borderless"
                    type="tertiary"
                    onClick={() => setShowAllIssues((prev) => !prev)}
                  >
                    {showAllIssues
                      ? '仅显示前 4 项'
                      : `展开其余 ${hiddenCount} 项待处理异常`}
                  </Button>
                </div>
              ) : null}
            </div>
          </Collapsible>
        ) : null}
      </div>

      <LiveClockPanel
        loading={loading}
        lastRefreshedAt={lastRefreshedAt}
        onRefresh={onRefresh}
      />
    </section>
  );
}
