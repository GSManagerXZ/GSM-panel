import { Button, Skeleton, Spin, Tag } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconRefresh,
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
  bedrockEnvironmentView,
  bedrockPlatformText,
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
}

/**
 * Minecraft Bedrock 目标节点环境：只展示平台/架构、原生运行方式与目录起点。
 * 不读取或展示 Java、JDK、Docker 镜像与 SteamCMD 信息；未就绪时直接给出阻塞原因。
 */
export function BedrockEnvironmentPanel({
  node,
  environment,
  phase,
  error,
  options,
  onReload,
  onNavigate,
}: BedrockEnvironmentPanelProps) {
  const view = bedrockEnvironmentView(environment, phase, error);
  const blockers = environment?.blockers ?? [];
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
              <StatusDot tone={environment === undefined ? 'grey' : 'blue'} />
              <span className={styles.envCheckItemLabel}>运行方式</span>
            </div>
            <span className={styles.envCheckItemValue}>原生 Runner · 不使用 Java、JDK 或 Docker</span>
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

      <p className={pageStyles.fieldDesc}>
        Bedrock 部署不使用 Java、JDK、Docker 或 SteamCMD：Windows 直接启动官方二进制，Linux
        按节点模板使用 <span className={pageStyles.mono}>LD_LIBRARY_PATH=.</span>{' '}
        加载同目录动态库。环境检测只读，不创建任务或目录；版本读取与部署提交在下一步进行。
      </p>
    </div>
  );
}
