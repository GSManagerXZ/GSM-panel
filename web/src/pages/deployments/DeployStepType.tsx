import { Button, Skeleton, Tag } from '@douyinfe/semi-ui';
import { IconArrowRight, IconApps, IconRefresh, IconTickCircle } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import type { GameDeploymentType } from '../../api/gameDeployments';
import { SteamLogo } from './SteamLogo';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

export interface DeployStepTypeProps {
  types: GameDeploymentType[];
  typesLoading: boolean;
  typesError?: string;
  selectedTypeId: string;
  canNext: boolean;
  onSelectType: (typeId: string) => void;
  onRetryTypes: () => void;
  onNext: () => void;
}

const STEAM_FEATURES = ['SteamCMD 驱动', '支持匿名与绑定账号', 'Linux Docker · Windows PTY'];

/**
 * 引导第一步：选择部署游戏类型（目前内置支持 Steam，展示 Steam 标志与平台能力摘要）。
 */
export function DeployStepType({
  types,
  typesLoading,
  typesError,
  selectedTypeId,
  canNext,
  onSelectType,
  onRetryTypes,
  onNext,
}: DeployStepTypeProps) {
  // 读取类型接口报错时按既有口径允许沿用默认 Steam 类型继续（最终仍由后端预检校验）
  const displayedTypes: GameDeploymentType[] =
    types.length > 0
      ? types
      : typesError !== undefined
        ? [{ id: 'steam', label: 'Steam' }]
        : [];

  return (
    <section className={`${pageStyles.surfaceCard} ${styles.stepStage}`} aria-labelledby="deploy-step-type-title">
      <div className={styles.stepHeader}>
        <div className={styles.stepHeaderMain}>
          <h2 id="deploy-step-type-title" className={styles.stepTitle}>
            选择部署游戏类型
          </h2>
          <p className={styles.stepSubtitle}>
            选择游戏服务端的发行来源与部署方式；目前支持通过 Steam 官方专用服务端一键部署。
          </p>
        </div>
        <Tag size="small" type="light" color="blue">
          第 1 步 / 共 4 步
        </Tag>
      </div>

      {typesError === undefined ? null : (
        <div className={styles.noticeStack}>
          <InlineNotice
            type="warning"
            title="读取部署类型失败"
            description={`${typesError}；Steam 部署仍可按默认类型继续，恢复后可重新读取。`}
          />
          <div className={pageStyles.actions}>
            <Button size="small" icon={<IconRefresh />} onClick={onRetryTypes}>
              重新读取类型
            </Button>
          </div>
        </div>
      )}

      {typesLoading && displayedTypes.length === 0 ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
        </div>
      ) : displayedTypes.length === 0 ? (
        <InlineNotice
          type="warning"
          title="暂无可用的部署类型"
          description="面板当前没有返回已启用的游戏部署类型；请确认后端部署功能已启用后再重试。"
        />
      ) : (
        <div className={styles.typeGrid} role="radiogroup" aria-label="部署游戏类型">
          {displayedTypes.map((type) => {
            const isSteam = type.id === 'steam';
            const selected = selectedTypeId === type.id;
            return (
              <button
                key={type.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`${styles.choiceCard} ${styles.typeCard} ${selected ? styles.choiceCardSelected : ''}`}
                onClick={() => onSelectType(type.id)}
              >
                <div className={`${styles.brandMedallion} ${selected ? styles.brandMedallionActive : ''}`}>
                  {isSteam ? <SteamLogo size={34} /> : <IconApps size="extra-large" />}
                </div>
                <div className={styles.typeCardBody}>
                  <div className={styles.choiceHead}>
                    <span className={styles.choiceTitle}>{type.label}</span>
                    {isSteam ? (
                      <Tag size="small" type="light" color="blue">
                        SteamCMD
                      </Tag>
                    ) : null}
                    {selected ? (
                      <span className={styles.selectedPill}>
                        <IconTickCircle size="small" aria-hidden="true" />
                        <span>已选择</span>
                      </span>
                    ) : null}
                  </div>
                  <p className={styles.choiceDesc}>
                    {isSteam
                      ? '自动连接节点上的 SteamCMD（Windows）或 Steam 游戏容器（Linux Docker），完成环境校验后按所选账户下载并创建实例。'
                      : '使用面板已实现的该平台能力在目标节点部署游戏服务端。'}
                  </p>
                  {isSteam ? (
                    <div className={styles.featureChips}>
                      {STEAM_FEATURES.map((feature) => (
                        <span key={feature} className={styles.featureChip}>
                          {feature}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      )}

      <div className={styles.stepFooter}>
        <span className={styles.stepFooterHint}>
          确认部署类型后，下一步将选择目标节点并执行实时环境检测。
        </span>
        <div className={styles.stepFooterActions}>
          <Button
            type="primary"
            theme="solid"
            icon={<IconArrowRight />}
            iconPosition="right"
            disabled={!canNext}
            onClick={onNext}
          >
            下一步：选择目标节点
          </Button>
        </div>
      </div>
    </section>
  );
}
