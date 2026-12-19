import { Button, Progress, Tag } from '@douyinfe/semi-ui';
import {
  IconAlertTriangle,
  IconArrowRight,
  IconCheckCircleStroked,
  IconChecklistStroked,
  IconClock,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import type { ChecklistStepStatus } from './model';
import { useOnboarding } from './OnboardingProvider';
import styles from './onboarding.module.css';

function renderStatusIcon(status: ChecklistStepStatus) {
  switch (status) {
    case 'done':
      return <IconTickCircle size="small" aria-hidden="true" />;
    case 'blocked':
      return <IconAlertTriangle size="small" aria-hidden="true" />;
    case 'current':
      return <IconCheckCircleStroked size="small" aria-hidden="true" />;
    default:
      return <IconClock size="small" aria-hidden="true" />;
  }
}

/**
 * 概览页「初始配置」卡片（仅超级管理可见）：
 * - 在节点、插件、环境与首个游戏实例全部配置完毕前持续展示；
 * - 全部配置完毕后自动不再显示；
 * - 点击打开初始向导后本卡片不会消失，方便新人随时回来查看进度并继续配置。
 */
export function InitialSetupCard() {
  const {
    isAdmin,
    cardVisible,
    overviewStatus,
    previewFixture,
    openWizard,
    exitPreview,
  } = useOnboarding();

  if (!isAdmin || !cardVisible) {
    return null;
  }

  return (
    <section className={styles.overviewCard} aria-label="初始配置新手引导">
      <div className={styles.overviewHeader}>
        <div className={styles.overviewLead}>
          <span className={styles.overviewIconBox} aria-hidden="true">
            <IconChecklistStroked size="large" />
          </span>
          <div className={styles.overviewText}>
            <div className={styles.overviewTitleRow}>
              <h2 className={styles.overviewTitle}>初始配置</h2>
              <Tag size="small" type="light" color="blue">
                新手引导
              </Tag>
              <Tag
                size="small"
                type="ghost"
                color={overviewStatus.isComplete ? 'green' : 'grey'}
              >
                已完成 {overviewStatus.completedCount} / {overviewStatus.totalCount}
              </Tag>
              {previewFixture === null ? null : (
                <Tag size="small" type="light" color="amber">
                  演示预览：{previewFixture.label}
                </Tag>
              )}
            </div>
            <p className={styles.overviewSummary}>
              <strong>{overviewStatus.headline}</strong> — {overviewStatus.summary}
            </p>
          </div>
        </div>

        <div className={styles.overviewActions}>
          <Button
            type="primary"
            theme="solid"
            icon={<IconArrowRight />}
            iconPosition="right"
            onClick={() => openWizard(overviewStatus.recommendedStep)}
          >
            {overviewStatus.completedCount === 0 ? '开始初始向导' : '继续初始配置'}
          </Button>
          {previewFixture === null ? null : (
            <Button size="small" type="tertiary" onClick={exitPreview}>
              退出预览
            </Button>
          )}
        </div>
      </div>

      <div className={styles.overviewProgressRow}>
        <div className={styles.overviewProgressTrack}>
          <Progress
            percent={overviewStatus.progressPercent}
            stroke={
              overviewStatus.isComplete
                ? 'var(--semi-color-success)'
                : 'var(--semi-color-primary)'
            }
            aria-label="初始配置进度"
            style={{ height: 7 }}
          />
        </div>
        <span className={styles.overviewProgressMeta}>
          {overviewStatus.progressPercent}%
        </span>
      </div>

      <div className={styles.checklistGrid} role="list" aria-label="初始配置步骤进度">
        {overviewStatus.items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="listitem"
            className={styles.checklistItem}
            data-status={item.status}
            onClick={() => openWizard(item.stepId)}
          >
            <div className={styles.checklistHead}>
              <span className={styles.checklistTitle}>{item.title}</span>
              <span className={styles.checklistStatusIcon} data-status={item.status}>
                {renderStatusIcon(item.status)}
              </span>
            </div>
            <p className={styles.checklistDetail}>{item.detail}</p>
          </button>
        ))}
      </div>
    </section>
  );
}
