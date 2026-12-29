import type { ReactNode } from 'react';
import { Button, Skeleton, Tag, Tooltip } from '@douyinfe/semi-ui';
import {
  IconArrowRight,
  IconApps,
  IconCommentStroked,
  IconRefresh,
  IconServer,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import type { NodeRecord } from '../../api/nodes';
import type { GameDeploymentType } from '../../api/gameDeployments';
import { MINECRAFT_BEDROCK_TYPE_ID } from './bedrockModel';
import { MinecraftBedrockTypeIcon, MinecraftJavaTypeIcon } from './MinecraftCoreIcons';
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
  /** 步骤序号文案：不同类型与单节点语境的可见步骤不同，由页面换算 */
  stepText?: string;
  nextLabel?: string;
  /** 已就绪 / 未就绪时页脚提示；默认按 Steam 口径，Minecraft 由页面覆盖 */
  readyHint?: string;
  blockedHint?: string;
  /** 单节点语境：目标已自动绑定，类型步骤同时完成原节点步骤的环境预检与重检 */
  targetBound?: boolean;
  targetNode?: NodeRecord;
  targetBlockers?: string[];
  /** 已绑定目标的环境检测面板：Steam 与 Minecraft 由页面各自组合，本组件不内置探测 */
  boundEnvironment?: ReactNode;
  /**
   * 单节点语境的「交给 AI 部署」：只放在「下一步」左边；不受环境就绪门槛限制。
   * 多节点不在类型页渲染，改在目标节点页。
   */
  aiHandoff?: {
    onClick: () => void;
    disabled: boolean;
    reason?: string;
  };
}

const STEAM_FEATURES = ['SteamCMD 驱动', '支持匿名与绑定账号', 'Linux Docker / 原生 · Windows PTY'];
const MINECRAFT_FEATURES = ['原版 / Paper / Fabric / Forge', '原生 Runner · 不使用 Docker', '节点自带 Java'];
const BEDROCK_FEATURES = ['官方当前稳定版', 'Windows / Linux x86_64', '默认 PTY · Linux 可选 Docker'];

function typeDescription(typeId: string): string {
  if (typeId === 'steam') {
    return '通过节点上的 SteamCMD 或游戏容器下载并创建实例。';
  }
  if (typeId === 'minecraft') {
    return '按所选核心与版本下载 Minecraft Java 服务端并创建实例。';
  }
  if (typeId === MINECRAFT_BEDROCK_TYPE_ID) {
    return '下载 Mojang 官方当前稳定版并创建实例；Linux x86_64 可选 Docker。';
  }
  return '在目标节点部署该类型服务端。';
}

/**
 * 引导第一步：选择部署游戏类型。类型只来自后端返回的已实现类型，
 * 不添加占位入口；Minecraft 的环境检测由页面在下方单独组合，不与 Steam 共用探测。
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
  stepText,
  nextLabel,
  readyHint,
  blockedHint,
  targetBound = false,
  targetNode,
  targetBlockers = [],
  boundEnvironment,
  aiHandoff,
}: DeployStepTypeProps) {
  // 读取类型接口报错时按既有口径允许沿用默认 Steam 类型继续（最终仍由后端预检校验）
  const displayedTypes: GameDeploymentType[] =
    types.length > 0
      ? types
      : typesError !== undefined
        ? [{ id: 'steam', label: 'Steam' }]
        : [];

  const defaultHint = targetBound
    ? canNext
      ? '目标环境已就绪，可继续选择 Steam 账户'
      : '需要目标节点环境检测就绪后才能继续'
    : '确认部署类型后，下一步将选择目标节点并执行实时环境检测。';

  return (
    <section className={`${pageStyles.surfaceCard} ${styles.stepStage}`} aria-labelledby="deploy-step-type-title">
      <div className={styles.stepHeader}>
        <div className={styles.stepHeaderMain}>
          <h2 id="deploy-step-type-title" className={styles.stepTitle}>
            选择部署游戏类型
          </h2>
          <p className={styles.stepSubtitle}>
            选择服务端类型；每种类型使用独立的节点能力与环境检测。
          </p>
        </div>
        <Tag size="small" type="light" color="blue">
          {stepText ?? '第 1 步 / 共 4 步'}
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
          description="未返回可用的部署类型，请确认节点部署功能已启用。"
        />
      ) : (
        <div className={styles.typeGrid} role="radiogroup" aria-label="部署游戏类型">
          {displayedTypes.map((type) => {
            const isSteam = type.id === 'steam';
            const isMinecraft = type.id === 'minecraft';
            const isBedrock = type.id === MINECRAFT_BEDROCK_TYPE_ID;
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
                  {isSteam ? (
                    <SteamLogo size={34} />
                  ) : isMinecraft ? (
                    <MinecraftJavaTypeIcon size={36} />
                  ) : isBedrock ? (
                    <MinecraftBedrockTypeIcon size={36} />
                  ) : (
                    <IconApps size="extra-large" />
                  )}
                </div>
                <div className={styles.typeCardBody}>
                  <div className={styles.choiceHead}>
                    <span className={styles.choiceTitle}>{type.label}</span>
                    {isSteam ? (
                      <Tag size="small" type="light" color="blue">
                        SteamCMD
                      </Tag>
                    ) : null}
                    {isMinecraft ? (
                      <Tag size="small" type="light" color="grey">
                        原生 Runner
                      </Tag>
                    ) : null}
                    {isBedrock ? (
                      <Tag size="small" type="light" color="grey">
                        官方当前稳定版 · PTY / Docker
                      </Tag>
                    ) : null}
                    {selected ? (
                      <span className={styles.selectedPill}>
                        <IconTickCircle size="small" aria-hidden="true" />
                        <span>已选择</span>
                      </span>
                    ) : null}
                  </div>
                  <p className={styles.choiceDesc}>{typeDescription(type.id)}</p>
                  {isSteam || isMinecraft || isBedrock ? (
                    <div className={styles.featureChips}>
                      {(isSteam
                        ? STEAM_FEATURES
                        : isBedrock
                          ? BEDROCK_FEATURES
                          : MINECRAFT_FEATURES
                      ).map((feature) => (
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

      {targetBound ? (
        targetNode === undefined ? (
          <InlineNotice
            type="warning"
            title="目标节点尚不可用"
            description={
              targetBlockers.length > 0
                ? targetBlockers.join(' ')
                : '正在读取目标节点信息；本页请手动选择节点。'
            }
          />
        ) : (
          <div className={styles.targetPanel}>
            <div className={styles.targetPanelHead}>
              <span className={styles.contextBadge}>
                <IconServer size="small" aria-hidden="true" />
                <span>{targetNode.name}</span>
                <span className={`${pageStyles.mono} ${styles.contextMeta}`}>{targetNode.id}</span>
              </span>
              <Tag size="small" type="light" color="amber">
                已绑定目标
              </Tag>
            </div>
            <p className={pageStyles.fieldDesc}>
              单节点模式在此完成目标节点与环境预检；提交仍显式携带该节点 ID。
            </p>
            {targetBlockers.length > 0 ? (
              <InlineNotice
                type="warning"
                title="目标节点暂不可提交"
                description={targetBlockers.join(' ')}
              />
            ) : null}
            {boundEnvironment}
          </div>
        )
      ) : null}

      <div className={styles.stepFooter}>
        <span className={styles.stepFooterHint}>
          {targetBound ? (canNext ? (readyHint ?? defaultHint) : (blockedHint ?? defaultHint)) : defaultHint}
        </span>
        <div className={styles.stepFooterActions}>
          {aiHandoff === undefined ? null : (
            <Tooltip
              content={
                aiHandoff.disabled
                  ? (aiHandoff.reason ?? '当前暂不能交给 AI 部署')
                  : '把所选游戏与目标节点交给 AI 助手：助手先复核环境与阻塞项，再按原确认与审批流程部署'
              }
              trigger="hover"
            >
              <Button
                icon={<IconCommentStroked aria-hidden="true" />}
                disabled={aiHandoff.disabled}
                onClick={aiHandoff.onClick}
              >
                交给 AI 部署
              </Button>
            </Tooltip>
          )}
          <Button
            type="primary"
            theme="solid"
            icon={<IconArrowRight />}
            iconPosition="right"
            disabled={!canNext}
            onClick={onNext}
          >
            {nextLabel ?? (targetBound ? '下一步：选择 Steam 账户' : '下一步：选择目标节点')}
          </Button>
        </div>
      </div>
    </section>
  );
}
