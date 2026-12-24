import { useEffect, useRef, useState } from 'react';
import { Button, Input, Skeleton, Spin, Tag } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconRefresh,
  IconSetting,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { StatusDot } from '../../components/StatusDot';
import { ApiError } from '../../api/http';
import type { NodeRecord } from '../../api/nodes';
import {
  gameDeploymentsApi,
  type SteamDeploymentCatalog,
  type SteamOperation,
} from '../../api/gameDeployments';
import { instancesApi, type InstanceNodeOptions } from '../../api/instances';
import { messageOf } from '../../lib/format';
import { steamSelfUpdateView, steamcmdDirectoryView } from '../../lib/steamcmd';
import { validateBasePath } from '../instances/model';
import { directoryRootOf, suggestedFilePathOf } from '../instances/directoryModel.ts';
import type { PanelRoute } from '../../routes';
import type { NodeResourcePhase } from './useNodeDeployData';
import {
  basePathText,
  catalogBlockerViews,
  catalogPlatformText,
  catalogWarningViews,
  createRequestId,
  environmentCheckView,
  imageMissingOf,
  isUncertainSubmitStatus,
  steamcmdMissingOf,
} from './model';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

export interface NodeWorkspaceProps {
  node: NodeRecord;
  catalog: SteamDeploymentCatalog | undefined;
  catalogPhase: NodeResourcePhase;
  catalogError: string | undefined;
  options: InstanceNodeOptions | undefined;
  steamSupported: boolean;
  typesLoading?: boolean;
  /** 生效的 Linux 原生模式（节点预检直接返回，或本次已确认原生回落）；Windows 与 Docker 为 undefined */
  runtime?: 'native';
  onReload: () => void;
  /** 显式清除本次原生确认并恢复默认检测；仅本次确认切到原生时提供 */
  onResetRuntime?: () => void;
  onNavigate: (route: PanelRoute) => void;
  /** 前往当前节点的环境管理安装或核验镜像 */
  onOpenEnvironment: (nodeId: string) => void;
  onNotice: (tone: 'success' | 'warning' | 'danger' | 'info', text: string) => void;
  onProbeSubmitted: (operation: SteamOperation) => void;
  /** 提交前核对节点模式/目标上下文；只在新的探测提交前调用 */
  onBeforeSubmit?: () => Promise<{ ok: boolean; reason?: string }>;
}

/**
 * 选定节点后的环境检测与目录起点面板（按 node.id 挂载）。
 * 切换节点即重建，旧节点的目录草稿与探测提交态不会带到新节点；
 * 严格依据后端预检结果给出「环境检测：就绪 / 未就绪 / 检测中 / 读取失败」。
 */
export function NodeWorkspace({
  node,
  catalog,
  catalogPhase,
  catalogError,
  options,
  steamSupported,
  typesLoading = false,
  runtime,
  onReload,
  onResetRuntime,
  onNavigate,
  onOpenEnvironment,
  onNotice,
  onProbeSubmitted,
  onBeforeSubmit,
}: NodeWorkspaceProps) {
  const [basePathDraft, setBasePathDraft] = useState('');
  const [savingBasePath, setSavingBasePath] = useState(false);
  const [basePathError, setBasePathError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const basePathAppliedRef = useRef('');

  const windows =
    /^win/i.test((node.os ?? '').trim()) ||
    (catalog?.platform ?? '').trim().toLowerCase() === 'windows';
  const nativeMode = runtime === 'native';
  const showsSteamcmd = windows || nativeMode;
  const directoryRoot = directoryRootOf(options);
  const suggestedFile = suggestedFilePathOf(options);

  // 目录起点来自该节点共享的实例设置；只在首次读到或节点数据更新时同步到输入框
  useEffect(() => {
    if (catalog === undefined) {
      return;
    }
    const key = `${node.id}:${catalog.basePath}`;
    if (basePathAppliedRef.current === key) {
      return;
    }
    basePathAppliedRef.current = key;
    setBasePathDraft(catalog.basePath);
  }, [catalog, node.id]);

  const envView = environmentCheckView(catalog, catalogPhase, catalogError);
  const blockers = catalogBlockerViews(catalog?.blockers);
  const warnings = catalogWarningViews(catalog);
  const platformText = catalogPlatformText(catalog);
  const ready = catalog?.ready === true;
  const imageMissing = imageMissingOf(catalog);
  const steamcmdMissing = showsSteamcmd && steamcmdMissingOf(catalog);
  const gameCount = (catalog?.games ?? []).length;
  const nativeFallbackPending = catalog?.nativeConfirmationRequired === true && !nativeMode;

  const saveBasePath = async () => {
    if (savingBasePath) {
      return;
    }
    const invalid = validateBasePath(basePathDraft);
    if (invalid !== undefined) {
      setBasePathError(invalid);
      return;
    }
    setSavingBasePath(true);
    setBasePathError(null);
    try {
      const saved = await instancesApi.saveBasePath(node.id, basePathDraft.trim());
      setBasePathDraft(saved.basePath);
      onNotice(
        'success',
        saved.suggestedPath.trim() === ''
          ? '已保存该节点的实例目录起点。'
          : `已保存该节点的实例目录起点；新的建议目录为 ${saved.suggestedPath}。`,
      );
      onReload();
    } catch (error: unknown) {
      setBasePathError(`保存目录起点失败：${messageOf(error)}`);
    } finally {
      setSavingBasePath(false);
    }
  };

  const probe = async () => {
    if (probing) {
      return;
    }
    setProbing(true);
    try {
      if (onBeforeSubmit !== undefined) {
        const check = await onBeforeSubmit();
        if (!check.ok) {
          onNotice(
            'warning',
            check.reason ?? '提交前核对节点模式失败，本次没有提交环境探测。',
          );
          return;
        }
      }
      const accepted = await gameDeploymentsApi.probeSteam({
        requestId: createRequestId(),
        nodeId: node.id,
        ...(nativeMode ? { runtime: 'native' as const } : {}),
      });
      onProbeSubmitted(accepted);
    } catch (error: unknown) {
      if (error instanceof ApiError && isUncertainSubmitStatus(error.status)) {
        onNotice(
          'danger',
          `环境探测回执未确认：${messageOf(error)}。请在「已提交操作」或「异步任务」核对；不要连续重发。`,
        );
      } else {
        onNotice('danger', `提交环境探测失败：${messageOf(error)}`);
      }
    } finally {
      setProbing(false);
    }
  };

  const bannerToneClass =
    envView.status === 'ready'
      ? styles.envBannerReady
      : envView.status === 'notReady'
        ? styles.envBannerWarning
        : envView.status === 'error'
          ? styles.envBannerError
          : styles.envBannerLoading;

  const renderStatusIcon = () => {
    if (envView.status === 'loading') {
      return <Spin size="small" />;
    }
    if (envView.status === 'ready') {
      return <IconTickCircle size="large" className={styles.envIconSuccess} aria-hidden="true" />;
    }
    if (envView.status === 'error') {
      return <IconAlertCircle size="large" className={styles.envIconDanger} aria-hidden="true" />;
    }
    return <IconAlertTriangle size="large" className={styles.envIconWarning} aria-hidden="true" />;
  };

  const steamcmdView = steamcmdDirectoryView(catalog);
  const selfUpdateView = steamSelfUpdateView(catalog);
  const runtimeLabel = showsSteamcmd ? 'SteamCMD 安装目录' : 'Docker 游戏镜像';
  const runtimeValue = showsSteamcmd
    ? steamcmdView.text
    : catalog === undefined
      ? '检测中'
      : imageMissing
        ? '本地缺失镜像'
        : nativeFallbackPending
          ? 'Docker 或镜像不可用'
          : ready
            ? '镜像已就绪'
            : '等待核验';
  const runtimeTone: 'green' | 'amber' | 'grey' =
    catalog === undefined
      ? 'grey'
      : showsSteamcmd
        ? steamcmdView.configured && ready
          ? 'green'
          : 'amber'
        : !imageMissing && ready
          ? 'green'
          : 'amber';

  return (
    <div className={styles.envPanel} aria-label="目标节点环境检测">
      <div className={`${styles.envBanner} ${bannerToneClass}`} aria-live="polite">
        <div className={styles.envBannerMain}>
          <span className={styles.envBannerIcon}>{renderStatusIcon()}</span>
          <div className={styles.envBannerText}>
            <div className={styles.envBannerTitleRow}>
              <strong className={styles.envBannerTitle}>{envView.headline}</strong>
              <Tag size="small" type="light" color={envView.tone}>
                {envView.label}
              </Tag>
              <Tag size="small" type="ghost" color="grey">
                {node.name}
              </Tag>
            </div>
            <p className={styles.envBannerDesc}>{envView.description}</p>
          </div>
        </div>
        <div className={pageStyles.actions}>
          <Button
            size="small"
            icon={<IconRefresh />}
            loading={catalogPhase === 'loading'}
            onClick={onReload}
          >
            重新检测
          </Button>
          {nativeMode && onResetRuntime !== undefined ? (
            <Button
              size="small"
              theme="borderless"
              aria-label="清除本次 Linux 原生确认，恢复默认运行方式检测"
              onClick={onResetRuntime}
            >
              恢复默认检测
            </Button>
          ) : null}
          <Button
            size="small"
            theme="borderless"
            icon={<IconSetting />}
            onClick={() => onNavigate('nodes')}
          >
            节点插件配置
          </Button>
        </div>
      </div>

      {catalogError === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取该节点环境预检失败"
          description={`${catalogError}${catalog === undefined ? '；未完成检测前不能进入下一步。' : '；当前保留上一次成功读取的结果。'} 可点击「重新检测」重试。`}
        />
      )}

      {catalog === undefined && catalogError === undefined ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
        </div>
      ) : (
        <div className={styles.envCheckGrid}>
          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot tone={catalog === undefined ? 'grey' : ready ? 'green' : 'blue'} />
              <span className={styles.envCheckItemLabel}>平台 / 架构</span>
            </div>
            <span className={`${styles.envCheckItemValue} ${pageStyles.mono}`}>{platformText}</span>
          </div>

          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot tone={runtimeTone} />
              <span className={styles.envCheckItemLabel}>{runtimeLabel}</span>
            </div>
            <span className={`${styles.envCheckItemValue} ${showsSteamcmd ? pageStyles.mono : ''}`}>
              {runtimeValue}
            </span>
          </div>

          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot
                tone={
                  catalog === undefined
                    ? 'grey'
                    : windows
                      ? (catalog.basePath ?? '').trim() !== ''
                        ? 'green'
                        : 'amber'
                      : directoryRoot !== undefined
                        ? 'green'
                        : 'amber'
                }
              />
              <span className={styles.envCheckItemLabel}>
                {windows ? '默认目录起点' : '授权根（文件视图）'}
              </span>
            </div>
            <span
              className={`${styles.envCheckItemValue} ${pageStyles.mono}`}
              title={directoryRoot === undefined ? undefined : `宿主授权根：${directoryRoot.hostRoot}`}
            >
              {catalog === undefined
                ? '未读取'
                : windows
                  ? basePathText(catalog)
                  : directoryRoot === undefined
                    ? '未核实'
                    : directoryRoot.virtualRoot}
            </span>
          </div>

          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot
                tone={
                  typesLoading || catalog === undefined
                    ? 'grey'
                    : steamSupported && ready
                      ? 'green'
                      : 'amber'
                }
              />
              <span className={styles.envCheckItemLabel}>可部署清单</span>
            </div>
            <span className={styles.envCheckItemValue}>
              {typesLoading
                ? '读取部署类型中'
                : !steamSupported
                  ? '面板未启用 Steam 部署'
                  : ready
                    ? `已匹配 ${gameCount} 款 Steam 游戏`
                    : '环境就绪后可用'}
            </span>
          </div>

          <div className={styles.envCheckItem}>
            <div className={styles.envCheckItemHead}>
              <StatusDot tone={selfUpdateView.tone} />
              <span className={styles.envCheckItemLabel}>SteamCMD 自身更新</span>
            </div>
            <span className={styles.envCheckItemValue}>{selfUpdateView.text}</span>
          </div>
        </div>
      )}

      {blockers.length > 0 ? (
        <InlineNotice
          type="warning"
          title="环境检测发现阻塞项"
          description={
            <div className={styles.blockerList}>
              {blockers.map((blocker) => (
                <p key={`${blocker.code}:${blocker.text}`}>
                  <span className={pageStyles.mono}>
                    {blocker.code === '' ? '未给出代码' : blocker.code}
                  </span>
                  {' · '}
                  {blocker.text}
                </p>
              ))}
            </div>
          }
        />
      ) : null}

      {warnings.length > 0 ? (
        <InlineNotice
          type="warning"
          title={nativeMode ? '原生运行提醒' : 'Linux 运行环境警告（不阻塞下一步）'}
          description={
            <div className={styles.blockerList}>
              {warnings.map((warning) => (
                <p key={`${warning.code}:${warning.text}`}>
                  <span className={pageStyles.mono}>
                    {warning.code === '' ? '未给出代码' : warning.code}
                  </span>
                  {' · '}
                  {warning.text}
                </p>
              ))}
              {nativeFallbackPending ? (
                <p>
                  当前未找到可用的 Docker 或 Steam Games 镜像。可前往当前节点的环境管理安装镜像，
                  也可以继续下一步并在确认后复查 Linux 原生 SteamCMD 环境。
                </p>
              ) : null}
            </div>
          }
        />
      ) : null}

      {catalog !== undefined && !ready && blockers.length === 0 && warnings.length === 0 && !nativeFallbackPending ? (
        <InlineNotice
          type="warning"
          description="节点预检未通过，但没有返回具体阻塞原因；请检查节点连接与插件状态后重新检测。"
        />
      ) : null}

      {catalog?.probeRequired === true ? (
        <div className={styles.probeCallout}>
          <div className={styles.probeCalloutText}>
            <strong>需要执行一次持久环境探测</strong>
            <p className={pageStyles.fieldDesc}>
              {nativeMode
                ? 'Linux 原生运行下的 SteamCMD 首次执行可能需要联网初始化；探测为异步任务，完成后将自动刷新环境检测结果。'
                : 'Windows 节点上的 SteamCMD 首次执行可能需要联网初始化；探测为异步任务，完成后将自动刷新环境检测结果。'}
            </p>
          </div>
          <Button type="primary" theme="solid" loading={probing} onClick={() => void probe()}>
            开始环境探测
          </Button>
        </div>
      ) : null}

      {imageMissing ? (
        <div className={styles.runtimeGuideBlock}>
          <span className={styles.runtimeGuideLabel}>
            请在当前节点的「环境管理」安装 Steam Games 镜像，完成后返回本页重新检测。
          </span>
          <div className={pageStyles.actions}>
            <Button
              size="small"
              type="primary"
              theme="solid"
              icon={<IconSetting aria-hidden="true" />}
              onClick={() => onOpenEnvironment(node.id)}
            >
              立即前往
            </Button>
          </div>
        </div>
      ) : null}

      {!windows && !nativeMode && nativeFallbackPending ? (
        <div className={styles.runtimeGuideBlock}>
          <span className={styles.runtimeGuideLabel}>
            Docker 或 Steam Games 镜像暂不可用。可在当前节点的「环境管理」安装 Steam Games 镜像，完成后返回本页重新检测。
          </span>
          <div className={pageStyles.actions}>
            <Button
              size="small"
              icon={<IconSetting aria-hidden="true" />}
              onClick={() => onOpenEnvironment(node.id)}
            >
              前往当前节点环境管理
            </Button>
          </div>
        </div>
      ) : null}

      {steamcmdMissing ? (
        <div className={styles.runtimeGuideBlock}>
          <span className={styles.runtimeGuideLabel}>
            {nativeMode
              ? '当前 Linux 原生运行缺少可用的 SteamCMD。请在当前节点的「环境管理 → SteamCMD 运行环境」安装，完成后返回本页重新检测；受管安装无需再手工填写相同路径。'
              : '当前节点缺少可用的 SteamCMD。请在当前节点的「环境管理 → SteamCMD 运行环境」安装，完成后返回本页重新检测。'}
          </span>
          <div className={pageStyles.actions}>
            <Button
              size="small"
              type="primary"
              theme="solid"
              icon={<IconSetting aria-hidden="true" />}
              onClick={() => onOpenEnvironment(node.id)}
            >
              前往安装 SteamCMD
            </Button>
          </div>
        </div>
      ) : null}

      <div className={styles.directorySettingBox}>
        <div className={styles.directorySettingHead}>
          <label className={styles.fieldLabel} htmlFor={windows ? 'deploy-base-path' : undefined}>
            {windows
              ? '节点实例目录起点（与实例创建共用）'
              : '授权根（文件视图，与实例创建共用）'}
          </label>
          {options === undefined
            ? null
            : windows
              ? options.suggestedPath === ''
                ? null
                : (
                    <span className={pageStyles.fieldDesc}>
                      建议目录：<span className={pageStyles.mono}>{options.suggestedPath}</span>
                    </span>
                  )
              : suggestedFile === undefined
                ? null
                : (
                    <span className={pageStyles.fieldDesc}>
                      授权根内建议：<span className={pageStyles.mono}>{suggestedFile}</span>
                    </span>
                  )}
        </div>

        {windows ? (
          <>
            <div className={styles.directoryRow}>
              <Input
                id="deploy-base-path"
                value={basePathDraft}
                disabled={savingBasePath || catalog === undefined}
                autoComplete="off"
                spellCheck={false}
                className={pageStyles.mono}
                placeholder="D:\\GSM"
                onChange={(next) => {
                  setBasePathDraft(next);
                  setBasePathError(null);
                }}
                onEnterPress={() => void saveBasePath()}
              />
              <Button
                loading={savingBasePath}
                disabled={catalog === undefined}
                onClick={() => void saveBasePath()}
              >
                保存起点
              </Button>
            </div>
            <p className={pageStyles.fieldDesc}>
              与实例创建页读写同一份节点设置；这里只改默认目录起点，不限制部署时填写其他合法绝对路径，也不影响已有实例。
            </p>
            {basePathError === null ? null : <InlineNotice type="danger" description={basePathError} />}
          </>
        ) : (
          <p className={pageStyles.fieldDesc}>
            文件视图起点为{' '}
            <span className={pageStyles.mono}>
              {directoryRoot === undefined
                ? options === undefined
                  ? '未读取'
                  : '未核实'
                : directoryRoot.virtualRoot}
            </span>
            ；宿主授权根为{' '}
            <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>
              {directoryRoot === undefined
                ? options === undefined
                  ? '未读取'
                  : '未核实'
                : directoryRoot.hostRoot}
            </span>
            （此处只读，跟随节点安装脚本授权）。实例与部署默认使用 / 子目录，提交时由面板解析；
            仍可显式填写授权根外的宿主绝对路径。授权根变化后请重新检测，旧代次不能提交。
          </p>
        )}
      </div>
    </div>
  );
}
