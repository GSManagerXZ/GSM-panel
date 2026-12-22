import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Skeleton, Tag } from '@douyinfe/semi-ui';
import {
  IconRefresh,
  IconSetting,
  IconTickCircle,
  IconWrench,
} from '@douyinfe/semi-icons';
import type { EnvironmentOperation, NodeEnvironments } from '../api/environments';
import {
  gameDeploymentsApi,
  type SteamDeploymentCatalog,
  type SteamOperation,
} from '../api/gameDeployments';
import type { NodeRecord } from '../api/nodes';
import { InlineNotice } from '../components/InlineNotice';
import { useNodeEnvironments } from '../hooks/useNodeEnvironments';
import { messageOf } from '../lib/format';
import { createRequestId } from '../pages/deployments/model';
import { OperationCard } from '../pages/deployments/OperationCard';
import { useSteamOperation } from '../pages/deployments/useSteamOperation';
import { DockerEnvironmentSection } from '../pages/environments/DockerEnvironmentSection';
import { EnvironmentOperations } from '../pages/environments/EnvironmentOperations';
import { JavaEnvironmentSection } from '../pages/environments/JavaEnvironmentSection';
import type { PanelRoute } from '../routes';
import { useNodeMode } from '../state/nodeMode/NodeModeProvider';
import {
  deriveInstallableEnvironments,
  type EnvironmentReadyState,
  type NodePluginCapabilityReport,
} from './model';
import styles from './onboarding.module.css';

type NoticeTone = 'success' | 'warning' | 'danger' | 'info';

interface Notice {
  tone: NoticeTone;
  text: string;
}

interface OnboardingStepEnvironmentProps {
  node: NodeRecord;
  pluginReport: NodePluginCapabilityReport;
  isPreview: boolean;
  previewNodeEnv?: NodeEnvironments;
  previewSteamCatalog?: SteamDeploymentCatalog;
  onRefreshOverviewEnvironment: () => void;
  onNavigate: (route: PanelRoute) => void;
  onOpenEnvironmentPage: (nodeId: string) => void;
  onOpenNodeDetail: (nodeId: string) => void;
}

function envStateTagColor(
  state: EnvironmentReadyState,
): 'green' | 'blue' | 'amber' | 'grey' {
  switch (state) {
    case 'ready':
      return 'green';
    case 'needsInstall':
      return 'blue';
    case 'blocked':
      return 'amber';
    default:
      return 'grey';
  }
}

/**
 * 步骤 3：根据目标节点已安装的插件能力，只列出对应可安装/需准备的运行环境：
 * - 已装 java.runtime：引导安装受管 JDK；
 * - Linux 且已装 process.docker：按选装的 Steam / Minecraft 插件引导安装对应项目镜像；
 * - Windows 且已装 steam.deployment：引导检测 SteamCMD 目录与首次环境探测。
 */
export function OnboardingStepEnvironment({
  node,
  pluginReport,
  isPreview,
  previewNodeEnv,
  previewSteamCatalog,
  onRefreshOverviewEnvironment,
  onNavigate,
  onOpenEnvironmentPage,
  onOpenNodeDetail,
}: OnboardingStepEnvironmentProps) {
  const nodeMode = useNodeMode();
  const workspaceKey = nodeMode.contextSignature();

  const liveEnv = useNodeEnvironments(node.id, !isPreview, workspaceKey);
  const envData = isPreview ? previewNodeEnv : liveEnv.data;
  const envLoading = !isPreview && liveEnv.phase === 'loading' && liveEnv.data === undefined;
  const envError = isPreview ? undefined : liveEnv.error;

  const needWindowsSteam = pluginReport.isWindows && pluginReport.steam.ready;
  const [liveCatalog, setLiveCatalog] = useState<SteamDeploymentCatalog | undefined>(undefined);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | undefined>(undefined);
  const [catalogTick, setCatalogTick] = useState(0);
  const [probing, setProbing] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const probeTracker = useSteamOperation(gameDeploymentsApi.operation, !isPreview);

  useEffect(() => {
    if (isPreview || !needWindowsSteam) {
      setLiveCatalog(undefined);
      setCatalogLoading(false);
      setCatalogError(undefined);
      return;
    }
    let cancelled = false;
    setCatalogLoading(true);
    setCatalogError(undefined);
    gameDeploymentsApi
      .catalog(node.id)
      .then((catalog) => {
        if (!cancelled) {
          setLiveCatalog(catalog);
          setCatalogLoading(false);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setCatalogError(messageOf(error));
          setCatalogLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [catalogTick, isPreview, needWindowsSteam, node.id]);

  const steamCatalog = isPreview ? previewSteamCatalog : liveCatalog;

  const plan = useMemo(
    () =>
      deriveInstallableEnvironments({
        pluginReport,
        nodeEnv: envData,
        nodeEnvLoading: envLoading,
        steamCatalog,
        steamCatalogLoading: catalogLoading,
      }),
    [catalogLoading, envData, envLoading, pluginReport, steamCatalog],
  );

  const showJavaSection = plan.items.some((item) => item.id === 'java-jdk');
  const imageManagedJava = envData?.java.imageManaged === true;
  const allowedDockerImageIds = useMemo(
    () =>
      new Set(
        plan.items
          .map((item) => item.dockerImageId)
          .filter((id): id is 'steam-games' | 'minecraft-java' => id !== undefined),
      ),
    [plan.items],
  );
  const showDockerSection = allowedDockerImageIds.size > 0;
  const showWindowsSteamSection = plan.items.some((item) => item.id === 'windows-steamcmd');

  // 仅向内嵌 Docker 镜像安装区展示与当前已选装插件对应的项目镜像，避免展示无关镜像干扰新人
  const dockerEnvForWizard = useMemo<NodeEnvironments | undefined>(() => {
    if (envData === undefined || envData.docker === undefined) {
      return envData;
    }
    const filteredImages = envData.docker.images.filter((image) =>
      allowedDockerImageIds.has(image.id as 'steam-games' | 'minecraft-java'),
    );
    if (filteredImages.length === 0) {
      return envData;
    }
    return {
      ...envData,
      docker: {
        ...envData.docker,
        images: filteredImages,
      },
    };
  }, [allowedDockerImageIds, envData]);

  const blocked =
    isPreview ||
    node.status !== 'online' ||
    (!isPreview && liveEnv.error !== undefined) ||
    (!isPreview && nodeMode.targetBlockers.length > 0);

  const handleRefreshAll = useCallback(() => {
    if (isPreview) {
      return;
    }
    liveEnv.reload();
    if (needWindowsSteam) {
      setCatalogTick((value) => value + 1);
    }
    onRefreshOverviewEnvironment();
  }, [isPreview, liveEnv, needWindowsSteam, onRefreshOverviewEnvironment]);

  const handleSubmittedEnvOp = useCallback(
    (operation: EnvironmentOperation) => {
      if (!isPreview) {
        liveEnv.applyOperation(operation);
        onRefreshOverviewEnvironment();
      }
    },
    [isPreview, liveEnv, onRefreshOverviewEnvironment],
  );

  const showNotice = useCallback((tone: NoticeTone, text: string) => {
    setNotice({ tone, text });
  }, []);

  const handleWindowsProbe = async () => {
    if (isPreview) {
      setNotice({
        tone: 'info',
        text: '当前为演示预览模式，探测仅在本地展示。',
      });
      return;
    }
    if (probing) {
      return;
    }
    setProbing(true);
    try {
      const op: SteamOperation = await gameDeploymentsApi.probeSteam({
        requestId: createRequestId(),
        nodeId: node.id,
      });
      probeTracker.track(op);
      setNotice({
        tone: 'info',
        text: `已受理 SteamCMD 首次环境探测（操作 ${op.operationId}），完成后点「刷新环境状态」查看结果。`,
      });
    } catch (error: unknown) {
      setNotice({
        tone: 'danger',
        text: `发起 SteamCMD 环境探测失败：${messageOf(error)}`,
      });
    } finally {
      setProbing(false);
    }
  };

  return (
    <div className={styles.stepBody}>
      <div className={styles.nodeToolbar}>
        <div className={styles.nodeToolbarLeft}>
          <IconWrench size="small" aria-hidden="true" />
          <strong>目标节点：{node.name}</strong>
          <Tag size="small" type="light" color={plan.hasAnyReady ? 'green' : 'blue'}>
            {plan.totalCount === 0
              ? '暂无额外待装环境'
              : `已就绪 ${plan.readyCount} / ${plan.totalCount} 项`}
          </Tag>
        </div>
        <div className={styles.nodeToolbarRight}>
          <Button
            size="small"
            icon={<IconRefresh />}
            loading={envLoading || catalogLoading}
            onClick={handleRefreshAll}
          >
            刷新环境状态
          </Button>
          <Button
            size="small"
            theme="borderless"
            icon={<IconSetting />}
            onClick={() => onOpenEnvironmentPage(node.id)}
          >
            打开完整环境管理页
          </Button>
        </div>
      </div>

      {notice === null ? null : (
        <InlineNotice type={notice.tone} description={notice.text} />
      )}

      {envError === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取节点环境状态失败"
          description={`${envError}。可点击「刷新环境状态」重试。`}
        />
      )}

      {catalogError === undefined ? null : (
        <InlineNotice
          type="warning"
          title="读取 Windows SteamCMD 预检失败"
          description={`${catalogError}。请稍后点击「刷新环境状态」重试。`}
        />
      )}

      {plan.items.length === 0 ? (
        <InlineNotice
          type="info"
          title="当前所装插件暂不需要额外安装面板受管环境"
          description="你可以直接点击「下一步」进入游戏选择。"
        />
      ) : (
        <>
          <div className={styles.sectionLabel}>
            {imageManagedJava
              ? '根据节点已选装的插件，当前运行环境如下：'
              : '根据节点已选装的插件，可安装 / 需准备以下运行环境：'}
          </div>
          <div className={styles.envSummaryGrid}>
            {plan.items.map((item) => (
              <div key={item.id} className={styles.envPlanCard} data-state={item.state}>
                <div className={styles.envPlanHead}>
                  <h4 className={styles.envPlanTitle}>{item.title}</h4>
                  <Tag
                    size="small"
                    type="light"
                    color={envStateTagColor(item.state)}
                    prefixIcon={
                      item.state === 'ready' ? (
                        <IconTickCircle size="extra-small" aria-hidden="true" />
                      ) : undefined
                    }
                  >
                    {item.statusLabel}
                  </Tag>
                </div>
                <div className={styles.envPlanTags}>
                  <Tag size="small" type="ghost" color="grey">
                    来自插件 {item.sourcePluginLabel}
                  </Tag>
                  {item.recommendedFor.map((useCase) => (
                    <Tag key={useCase} size="small" type="light" color="blue">
                      适用于 {useCase}
                    </Tag>
                  ))}
                </div>
                <p className={styles.envPlanDesc}>{item.purpose}</p>
                <p className={styles.envPlanStatus}>{item.statusDetail}</p>
              </div>
            ))}
          </div>
        </>
      )}

      {isPreview ? (
        <InlineNotice
          type="info"
          description={
            imageManagedJava
              ? '演示预览模式已锁定安装按钮；镜像内置 JDK 随镜像提供。'
              : '演示预览模式已锁定安装按钮；真实向导中可在线安装受管 JDK 或拉取项目镜像。'
          }
        />
      ) : null}

      {showWindowsSteamSection ? (
        <section className={styles.inlineSectionBox} aria-label="Windows SteamCMD 环境准备">
          <div className={styles.envPlanHead}>
            <div>
              <h4 className={styles.envPlanTitle}>Windows SteamCMD 初始化</h4>
              <p className={styles.envPlanDesc}>
                Windows 节点不使用 Docker，直接通过本机 SteamCMD 下载游戏。首次使用前完成目录确认与一次初始化探测即可。
              </p>
            </div>
            <div className={styles.nodeToolbarRight}>
              {steamCatalog?.probeRequired === true ? (
                <Button
                  type="primary"
                  theme="solid"
                  size="small"
                  loading={probing}
                  onClick={() => void handleWindowsProbe()}
                >
                  开始首次环境探测
                </Button>
              ) : null}
              <Button
                size="small"
                onClick={() => onOpenNodeDetail(node.id)}
              >
                配置 SteamCMD 目录
              </Button>
            </div>
          </div>

          {probeTracker.operation === undefined ? null : (
            <OperationCard
              title="Windows SteamCMD 环境探测"
              nodeName={node.name}
              operation={probeTracker.operation}
              read={gameDeploymentsApi.operation}
              active
              engine="steam"
              onNavigateTasks={() => onNavigate('tasks')}
            />
          )}
        </section>
      ) : null}

      {envLoading ? (
        <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
      ) : envData !== undefined ? (
        <>
          {showJavaSection ? (
            <section className={styles.inlineSectionBox} aria-label="Java 运行环境">
              <JavaEnvironmentSection
                key={`wizard-java:${node.id}:${workspaceKey}`}
                nodeId={envData.nodeId}
                env={envData}
                snapshotSeq={liveEnv.snapshotSeq}
                blocked={blocked}
                onNotice={showNotice}
                onSubmitted={handleSubmittedEnvOp}
                onReload={handleRefreshAll}
                onOpenStarDownloadKey={() => onNavigate('settings')}
              />
            </section>
          ) : null}

          {showDockerSection && dockerEnvForWizard !== undefined ? (
            <section className={styles.inlineSectionBox} aria-label="安装 Docker 项目镜像">
              <DockerEnvironmentSection
                key={`wizard-docker:${node.id}:${workspaceKey}`}
                nodeId={dockerEnvForWizard.nodeId}
                env={dockerEnvForWizard}
                snapshotSeq={liveEnv.snapshotSeq}
                blocked={blocked}
                onNotice={showNotice}
                onSubmitted={handleSubmittedEnvOp}
                onReload={handleRefreshAll}
              />
            </section>
          ) : null}

          {envData.operations.length > 0 ? (
            <section className={styles.inlineSectionBox} aria-label="正在进行与近期环境操作">
              <h4 className={styles.envPlanTitle}>环境安装进度与近期记录</h4>
              <EnvironmentOperations
                operations={envData.operations}
                providers={envData.java.providers}
                images={envData.docker?.images}
              />
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
