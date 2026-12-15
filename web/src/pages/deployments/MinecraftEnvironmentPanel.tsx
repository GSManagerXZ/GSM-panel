import { Skeleton, Spin, Tag, Button } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconRefresh,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { StatusDot } from '../../components/StatusDot';
import type { NodeRecord } from '../../api/nodes';
import type { MinecraftEnvironment } from '../../api/gameDeployments';
import type { InstanceNodeOptions } from '../../api/instances';
import type { PanelRoute } from '../../routes';
import { directoryRootOf } from '../instances/directoryModel.ts';
import {
  minecraftAttributionOf,
  minecraftBlockerText,
  minecraftEnvironmentView,
  minecraftInstanceModeLabel,
  minecraftPlatformText,
  minecraftRuntimeSummary,
} from './minecraftModel';
import type { MinecraftEnvironmentPhase } from './useMinecraftEnvironment';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

export interface MinecraftEnvironmentPanelProps {
  node: NodeRecord;
  environment: MinecraftEnvironment | undefined;
  phase: MinecraftEnvironmentPhase;
  error: string | undefined;
  options: InstanceNodeOptions | undefined;
  onReload: () => void;
  onNavigate: (route: PanelRoute) => void;
}

/**
 * Minecraft 目标节点环境：平台/架构、运行方式、目录起点、Java 来源与阻塞项。
 * 只看当前节点的 environment 结果，不借用 Steam 预检、镜像或 SteamCMD 状态，
 * 因此选择 Minecraft 时不会触发 Steam 探测。
 */
export function MinecraftEnvironmentPanel({
  node,
  environment,
  phase,
  error,
  options,
  onReload,
  onNavigate,
}: MinecraftEnvironmentPanelProps) {
  const view = minecraftEnvironmentView(environment, phase, error);
  const attribution = minecraftAttributionOf(environment);
  const blockers = environment?.blockers ?? [];
  const directoryRoot = directoryRootOf(options);
  const hostBasePath = (options?.suggestedPath ?? '').trim();
  const runtimeSummary = minecraftRuntimeSummary(environment?.runtimes);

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

  const directoryText =
    environment === undefined
      ? '未读取'
      : directoryRoot !== undefined
        ? `${directoryRoot.virtualRoot}（授权根）`
        : hostBasePath === ''
          ? '未配置（下一步可手填宿主绝对路径）'
          : hostBasePath;

  return (
    <div className={styles.envPanel} aria-label="Minecraft 目标节点环境">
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
          title="读取该节点 Minecraft 环境失败"
          description={`${error}${environment === undefined ? '；未完成检测前不能进入下一步。' : '；当前保留上一次成功读取的结果。'} 可点击「重新检测」重试。`}
        />
      )}

      {environment === undefined && error === undefined ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
        </div>
      ) : (
        <div className={styles.envCheckGrid}>
          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot tone={environment === undefined ? 'grey' : environment.ready ? 'green' : 'amber'} />
              <span className={styles.envCheckItemLabel}>平台 / 架构</span>
            </div>
            <span className={`${styles.envCheckItemValue} ${pageStyles.mono}`}>
              {minecraftPlatformText(environment)}
            </span>
          </div>

          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot tone={environment === undefined ? 'grey' : 'blue'} />
              <span className={styles.envCheckItemLabel}>可部署运行方式</span>
            </div>
            <span className={styles.envCheckItemValue}>
              {environment === undefined
                ? '未读取'
                : runtimeSummary.modes.length === 0
                  ? '未声明可部署方式'
                  : runtimeSummary.modes.map(minecraftInstanceModeLabel).join(' / ')}
            </span>
          </div>

          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot
                tone={
                  environment === undefined ? 'grey' : directoryRoot !== undefined || hostBasePath !== '' ? 'green' : 'amber'
                }
              />
              <span className={styles.envCheckItemLabel}>目录起点</span>
            </div>
            <span className={`${styles.envCheckItemValue} ${pageStyles.mono}`} title={directoryRoot?.hostRoot}>
              {directoryText}
            </span>
          </div>

          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot
                tone={
                  environment === undefined ? 'grey' : runtimeSummary.total > 0 ? 'green' : 'amber'
                }
              />
              <span className={styles.envCheckItemLabel}>已装运行环境</span>
            </div>
            <span className={styles.envCheckItemValue}>
              {environment === undefined ? '未读取' : runtimeSummary.text}
            </span>
          </div>
        </div>
      )}

      {blockers.length > 0 ? (
        <InlineNotice
          type={environment?.ready === true ? 'info' : 'warning'}
          title={
            environment?.ready === true ? '另一分支不可用（不阻止本次可用环境）' : '环境检测发现阻塞项'
          }
          description={
            <div className={styles.blockerList}>
              {environment?.ready === true ? (
                <p>节点已至少有一个可用运行环境；以下阻塞项只影响对应分支，选择其他可用运行环境仍可继续。</p>
              ) : null}
              {blockers.map((blocker) => (
                <p key={`${blocker.code}:${blocker.message}`}>
                  <span className={pageStyles.mono}>{blocker.code === '' ? '未给出代码' : blocker.code}</span>
                  {' · '}
                  {minecraftBlockerText(blocker)}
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
        Minecraft 部署不使用 Steam；受管 JDK 固定使用原生 PTY（Linux 与 Windows 相同，不支持普通原生），
        节点已装的官方 Java 多 JDK 镜像固定使用 Docker。运行环境未声明所需的固定方式时不可部署，也不会回退；
        打开页面不会下载任何文件，未就绪时仍可核对阻塞项与节点登记。
      </p>

      <div className={styles.attributionRow}>
        <a
          className={styles.attributionLink}
          href={attribution.home}
          target="_blank"
          rel="noreferrer noopener"
          title={attribution.home}
        >
          {attribution.text}
        </a>
        <span className={`${pageStyles.mono} ${styles.metaMuted}`}>{attribution.home}</span>
      </div>
    </div>
  );
}
