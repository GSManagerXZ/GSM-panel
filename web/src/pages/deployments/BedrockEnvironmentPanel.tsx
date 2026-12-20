import { Button, Skeleton, Spin, Tag } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconRefresh,
  IconSetting,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { StatusDot } from '../../components/StatusDot';
import type { NodeRecord } from '../../api/nodes';
import type { MinecraftBedrockEnvironment } from '../../api/gameDeployments';
import type { InstanceNodeOptions } from '../../api/instances';
import type { PanelRoute } from '../../routes';
import { directoryRootOf } from '../instances/directoryModel.ts';
import {
  bedrockBlockerText,
  bedrockDockerImages,
  bedrockEnvironmentView,
  bedrockPlatformText,
  bedrockRunModes,
  bedrockRunModesDeclared,
  bedrockRunnerModesText,
} from './bedrockModel';
import type { BedrockEnvironmentPhase } from './useBedrockEnvironment';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

export interface BedrockEnvironmentPanelProps {
  node: NodeRecord;
  environment: MinecraftBedrockEnvironment | undefined;
  phase: BedrockEnvironmentPhase;
  error: string | undefined;
  options: InstanceNodeOptions | undefined;
  onReload: () => void;
  onNavigate: (route: PanelRoute) => void;
  /** 前往当前节点的环境管理，处理 Docker 镜像 */
  onOpenEnvironment: (nodeId: string) => void;
}

/**
 * Minecraft Bedrock 目标节点环境：展示平台/架构、已核实的运行方式、Docker 镜像与目录起点。
 * 不探测 Java、JDK 或 SteamCMD；Docker 镜像缺失时只引导到当前节点环境管理并允许重新检测。
 */
export function BedrockEnvironmentPanel({
  node,
  environment,
  phase,
  error,
  options,
  onReload,
  onNavigate,
  onOpenEnvironment,
}: BedrockEnvironmentPanelProps) {
  const view = bedrockEnvironmentView(environment, phase, error);
  const blockers = environment?.blockers ?? [];
  const modesDeclared = bedrockRunModesDeclared(environment);
  const modes = bedrockRunModes(environment);
  const dockerEnabled = modes.includes('docker');
  const dockerCandidates = bedrockDockerImages(environment?.dockerImages);
  const dockerReason = (environment?.dockerReason ?? '').trim();
  const directoryRoot = directoryRootOf(options);
  const hostBasePath = (options?.suggestedPath ?? '').trim();
  const directoryText =
    environment === undefined
      ? '未读取'
      : directoryRoot !== undefined
        ? `${directoryRoot.virtualRoot}（授权根）`
        : hostBasePath === ''
          ? '未配置（下一步可手填宿主绝对路径）'
          : hostBasePath;

  const bannerToneClass =
    view.status === 'ready'
      ? styles.envBannerReady
      : view.status === 'notReady'
        ? styles.envBannerWarning
        : view.status === 'error'
          ? styles.envBannerError
          : styles.envBannerLoading;

  const statusIcon =
    view.status === 'loading' ? (
      <Spin size="small" />
    ) : view.status === 'ready' ? (
      <IconTickCircle size="large" className={styles.envIconSuccess} aria-hidden="true" />
    ) : view.status === 'error' ? (
      <IconAlertCircle size="large" className={styles.envIconDanger} aria-hidden="true" />
    ) : (
      <IconAlertTriangle size="large" className={styles.envIconWarning} aria-hidden="true" />
    );

  return (
    <div className={styles.envPanel} aria-label="Minecraft Bedrock 目标节点环境">
      <div className={`${styles.envBanner} ${bannerToneClass}`} aria-live="polite">
        <div className={styles.envBannerMain}>
          <span className={styles.envBannerIcon}>{statusIcon}</span>
          <div className={styles.envBannerText}>
            <div className={styles.envBannerTitleRow}>
              <strong className={styles.envBannerTitle}>{view.headline}</strong>
              <Tag size="small" type="light" color={view.tone}>
                {view.label}
              </Tag>
              <Tag size="small" type="ghost" color="grey">
                {node.name}
              </Tag>
            </div>
            <p className={styles.envBannerDesc}>{view.description}</p>
          </div>
        </div>
        <div className={pageStyles.actions}>
          <Button size="small" icon={<IconRefresh />} loading={phase === 'loading'} onClick={onReload}>
            重新检测
          </Button>
          <Button size="small" theme="borderless" onClick={() => onNavigate('nodes')}>
            节点管理
          </Button>
        </div>
      </div>

      {error === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取该节点 Minecraft Bedrock 环境失败"
          description={`${error}${environment === undefined ? '；未完成检测前不能进入下一步。' : '；当前保留上一次读取的结果，但不能据此提交。'} 可点击「重新检测」重试。`}
        />
      )}

      {environment === undefined && error === undefined ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
        </div>
      ) : (
        <div className={`${styles.envCheckGrid} ${styles.bedrockEnvGrid}`}>
          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot tone={environment === undefined ? 'grey' : environment.ready ? 'green' : 'amber'} />
              <span className={styles.envCheckItemLabel}>平台 / 架构</span>
            </div>
            <span className={`${styles.envCheckItemValue} ${pageStyles.mono}`}>
              {bedrockPlatformText(environment)}
            </span>
          </div>

          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot
                tone={
                  environment === undefined
                    ? 'grey'
                    : modesDeclared && modes.length > 0
                      ? 'blue'
                      : 'amber'
                }
              />
              <span className={styles.envCheckItemLabel}>运行方式</span>
            </div>
            <span className={styles.envCheckItemValue}>{bedrockRunnerModesText(environment)}</span>
          </div>

          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot
                tone={
                  environment === undefined
                    ? 'grey'
                    : !dockerEnabled
                      ? 'grey'
                      : dockerCandidates.length === 0
                        ? 'amber'
                        : 'green'
                }
              />
              <span className={styles.envCheckItemLabel}>Docker 镜像</span>
            </div>
            <span className={styles.envCheckItemValue}>
              {environment === undefined
                ? '未读取'
                : !modesDeclared
                  ? '需要更新面板'
                  : !dockerEnabled
                    ? '当前节点不提供 Docker 方式'
                    : dockerCandidates.length === 0
                      ? '未找到已核验可用镜像'
                      : `${dockerCandidates.length} 个已核验可用`}
            </span>
          </div>

          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot
                tone={
                  environment === undefined
                    ? 'grey'
                    : directoryRoot !== undefined || hostBasePath !== ''
                      ? 'green'
                      : 'amber'
                }
              />
              <span className={styles.envCheckItemLabel}>目录起点</span>
            </div>
            <span
              className={`${styles.envCheckItemValue} ${pageStyles.mono}`}
              title={directoryRoot?.hostRoot}
            >
              {directoryText}
            </span>
          </div>
        </div>
      )}

      {blockers.length > 0 ? (
        <InlineNotice
          type={environment?.ready === true ? 'info' : 'warning'}
          title={environment?.ready === true ? '环境提示' : '环境检测发现阻塞项'}
          description={
            <div className={styles.blockerList}>
              {blockers.map((blocker) => (
                <p key={`${blocker.code}:${blocker.message}`}>
                  <span className={pageStyles.mono}>
                    {blocker.code === '' ? '未给出代码' : blocker.code}
                  </span>
                  {' · '}
                  {bedrockBlockerText(blocker.code, blocker.message)}
                </p>
              ))}
            </div>
          }
        />
      ) : null}

      {environment !== undefined && !environment.ready && blockers.length === 0 ? (
        <InlineNotice
          type="warning"
          description="节点环境未就绪，但没有返回具体阻塞原因；请核对节点连接、联网能力与原生 Runner 后重新检测。"
        />
      ) : null}

      {environment !== undefined && modesDeclared && !dockerEnabled && dockerReason !== '' ? (
        <InlineNotice type="info" title="Docker 运行方式不可用" description={dockerReason} />
      ) : null}

      {environment !== undefined && dockerEnabled && dockerCandidates.length === 0 ? (
        <>
          <InlineNotice
            type="warning"
            title="Docker 运行方式缺少可用镜像"
            description={`${
              dockerReason === ''
                ? '当前节点没有已核验可用的基岩版专用镜像或 Steam Games 镜像。'
                : dockerReason
            } 请前往当前节点的「环境管理」安装或核验镜像，完成后点击「重新检测」；页面只使用当前节点已核验的镜像，不会自动改用其他镜像。`}
          />
          <div className={pageStyles.actions}>
            <Button
              size="small"
              icon={<IconRefresh />}
              loading={phase === 'loading'}
              onClick={onReload}
            >
              重新检测
            </Button>
            <Button
              size="small"
              theme="light"
              type="primary"
              icon={<IconSetting />}
              onClick={() => onOpenEnvironment(node.id)}
            >
              前往当前节点环境管理
            </Button>
          </div>
        </>
      ) : null}

      <p className={pageStyles.fieldDesc}>
        Bedrock 部署默认使用通用控制台（PTY），Linux x86_64 节点在 Docker
        方式及镜像均已核实时可在下一步选择 Docker 容器；不使用 Java、JDK 或 SteamCMD。Windows
        直接启动官方二进制，Linux PTY 按节点模板使用{' '}
        <span className={pageStyles.mono}>LD_LIBRARY_PATH=.</span>{' '}
        加载同目录动态库。Docker 镜像由当前节点的环境管理安装和核验，不会自动改用其他镜像；环境检测只读，不创建任务或目录，版本读取与部署提交在下一步进行。
      </p>
    </div>
  );
}
