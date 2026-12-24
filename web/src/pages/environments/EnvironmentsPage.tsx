import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Skeleton, Tag } from '@douyinfe/semi-ui';
import { IconRefresh, IconServer, IconSetting } from '@douyinfe/semi-icons';
import { PageHeader } from '../../components/PageHeader';
import { InlineNotice } from '../../components/InlineNotice';
import { ToastNotice } from '../../components/ToastNotice';
import { StatusDot } from '../../components/StatusDot';
import { useNodeEnvironments } from '../../hooks/useNodeEnvironments';
import type { EnvironmentOperation } from '../../api/environments';
import { TASKS_RELEASED_EVENT } from '../../api/tasks';
import { formatChinaTime } from '../../lib/format';
import type { PanelRoute } from '../../routes';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { targetSourceLabel } from '../../state/nodeMode/model';
import { nodeStatusMeta } from '../nodes/model';
import { JavaEnvironmentSection } from './JavaEnvironmentSection';
import { DockerEnvironmentSection } from './DockerEnvironmentSection';
import { SteamcmdEnvironmentSection } from './SteamcmdEnvironmentSection';
import { EnvironmentOperations } from './EnvironmentOperations';
import {
  environmentTargetNodeId,
  hasActiveOperations,
  javaImageManaged,
  blockedTarget,
  needsEnvironmentPolling,
  steamcmdPlatformSupported,
} from './model';
import pageStyles from '../page.module.css';
import styles from './environments.module.css';

type NoticeTone = 'success' | 'warning' | 'danger' | 'info';

interface Notice {
  tone: NoticeTone;
  text: string;
}

export interface EnvironmentsPageProps {
  /** URL 中显式指定的节点；单节点/预览语境下以共享目标为准 */
  explicitNodeId?: string;
  onNavigate: (route: PanelRoute) => void;
  onOpenNode: (nodeId: string) => void;
}

/**
 * 节点环境管理（仅超级管理）：
 * 单节点或临时预览时直接使用共享的唯一目标，多节点从节点详情带着节点编号进入；
 * 页面始终显示实际目标节点，没有唯一目标时不提供任何提交。
 */
export function EnvironmentsPage({ explicitNodeId, onNavigate, onOpenNode }: EnvironmentsPageProps) {
  const nodeMode = useNodeMode();
  const bound = nodeMode.target.source !== undefined;
  const targetNodeId = environmentTargetNodeId({
    bound,
    ...(nodeMode.target.nodeId === undefined ? {} : { boundNodeId: nodeMode.target.nodeId }),
    ...(explicitNodeId === undefined ? {} : { explicitNodeId }),
  });
  const rosterNode = useMemo(() => {
    if (targetNodeId === '') {
      return undefined;
    }
    if (bound && nodeMode.target.node !== undefined) {
      return nodeMode.target.node;
    }
    return (nodeMode.nodes ?? []).find((item) => item.id === targetNodeId);
  }, [bound, nodeMode.nodes, nodeMode.target.node, targetNodeId]);

  /**
   * 模式 + 目标的共享指纹：同 ID 切换单节点/预览也要重建工作区并清掉未提交草稿；
   * 节点名册的常规轮询不改该指纹，不会反复重建。
   */
  const workspaceKey = nodeMode.contextSignature();

  const env = useNodeEnvironments(targetNodeId, true, workspaceKey);
  const [notice, setNotice] = useState<Notice | null>(null);
  const showNotice = useCallback((tone: NoticeTone, text: string) => setNotice({ tone, text }), []);

  // 任务中心解除占用后只读重读环境快照与名册，让服务端释放的占用立即反映到操作门禁
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const onReleased = () => {
      env.reload();
      nodeMode.refreshNodes();
    };
    window.addEventListener(TASKS_RELEASED_EVENT, onReleased);
    return () => window.removeEventListener(TASKS_RELEASED_EVENT, onReleased);
  }, [env.reload, nodeMode]);

  const rosterStatus = rosterNode === undefined ? undefined : nodeStatusMeta(rosterNode.status);
  const nodeStatusBlocks =
    rosterNode !== undefined && (rosterNode.status === 'offline' || rosterNode.status === 'maintenance');
  const contextBlockers = nodeMode.targetBlockers;
  const blocked = blockedTarget({
    targetNodeId,
    contextBlockers,
    nodeStatusBlocks,
    staleSnapshot: env.error !== undefined,
  });

  const nodeName = env.data?.nodeName ?? rosterNode?.name ?? targetNodeId;
  const loading = targetNodeId !== '' && env.data === undefined && env.phase !== 'error';
  const envError = env.error;
  // 只认环境快照已核实的平台；离线时后端省略系统/架构与受管状态，不用名册猜测或误报缺失
  const showSteamcmd = env.data !== undefined && steamcmdPlatformSupported(env.data.os, env.data.arch);

  useEffect(() => {
    document.title = `${nodeName} · 环境管理 · GSManager 面板`;
    return () => {
      document.title = '环境管理 · GSManager 面板';
    };
  }, [nodeName]);

  const handleSubmitted = (operation: EnvironmentOperation) => {
    env.applyOperation(operation);
  };

  const refreshAll = () => {
    env.reload();
    nodeMode.refreshNodes();
  };

  return (
    <div className={pageStyles.page}>
      <PageHeader
        title="环境管理"
        guideId="node-environment"
        badge={
          <Tag size="small" type="ghost" color={targetNodeId === '' ? 'grey' : 'blue'}>
            {targetNodeId === '' ? '未确定目标节点' : nodeName}
          </Tag>
        }
        description="目标节点的 JDK、Docker 与 SteamCMD 环境。"
        help={
          javaImageManaged(env.data?.java)
            ? 'JDK 由镜像提供并随镜像更新，可在实例中绑定；项目镜像与 SteamCMD 由节点任务管理，Docker Engine 由本机安装入口管理。'
            : 'JDK、项目镜像与 SteamCMD 由节点任务安装；Docker Engine 由本机安装入口管理。'
        }
        actions={
          <div className={pageStyles.actions}>
            {targetNodeId === '' ? null : (
              <Button
                icon={<IconSetting />}
                onClick={() => onOpenNode(targetNodeId)}
                aria-label="打开该节点的节点设置"
              >
                节点设置
              </Button>
            )}
            <Button
              icon={<IconRefresh />}
              loading={env.refreshing}
              disabled={targetNodeId === ''}
              onClick={refreshAll}
            >
              刷新
            </Button>
          </div>
        }
      />

      {notice === null ? null : (
        <ToastNotice
          type={notice.tone}
          theme="light"
          description={notice.text}
          onClose={() => setNotice(null)}
        />
      )}

      {targetNodeId === '' ? (
        <InlineNotice
          type="warning"
          title="没有唯一的目标节点"
          description="请选择目标节点：单节点模式会直接使用当前节点；多节点请从「节点管理 → 节点 → 环境管理」进入。"
        />
      ) : (
        <section className={styles.targetCard} aria-label="目标节点">
          <div className={styles.targetMain}>
            <div className={styles.targetTitleRow}>
              <h2 className={styles.targetName}>{nodeName}</h2>
              {rosterStatus === undefined ? null : (
                <>
                  <StatusDot
                    tone={rosterStatus.tone}
                    pulse={rosterNode?.status === 'online'}
                  />
                  <Tag size="small" type="light" color={rosterStatus.tone}>
                    {rosterStatus.label}
                  </Tag>
                </>
              )}
              <Tag size="small" type="ghost" color="grey">
                {bound ? targetSourceLabel(nodeMode.target.source) : '节点详情指定'}
              </Tag>
            </div>
            <div className={styles.targetFacts}>
              <span className={styles.factChip}>{targetNodeId}</span>
              <span>
                系统 / 架构：
                {(env.data?.os ?? rosterNode?.os ?? '').trim() === ''
                  ? '未读取'
                  : `${env.data?.os ?? rosterNode?.os} / ${env.data?.arch ?? rosterNode?.arch ?? '未读取'}`}
              </span>
              {rosterNode?.lastSeenAt === undefined ? null : (
                <span>上次观测 {formatChinaTime(rosterNode.lastSeenAt)}</span>
              )}
              {env.data === undefined ? null : (
                <span>
                  近期操作 {env.data.operations.length} 条
                  {hasActiveOperations(env.data.operations) ? ' · 有进行中的操作' : ''}
                </span>
              )}
            </div>
          </div>
          {targetNodeId === '' ? null : (
            <div className={pageStyles.actions}>
              <Button
                size="small"
                theme="borderless"
                icon={<IconServer />}
                onClick={() => onOpenNode(targetNodeId)}
              >
                打开节点
              </Button>
            </div>
          )}
        </section>
      )}

      {contextBlockers.length === 0 && !nodeStatusBlocks ? null : (
        <InlineNotice
          type="danger"
          title="目标节点暂不可提交"
          description={[
            ...contextBlockers,
            ...(nodeStatusBlocks
              ? [
                  rosterNode?.status === 'maintenance'
                    ? '本面板已将该节点下线；恢复连接后再安装。'
                    : '节点当前离线，页面显示上次成功读取的状态；恢复连接后再安装。',
                ]
              : []),
          ].join(' ')}
        />
      )}

      {envError === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取节点环境失败"
          description={`${envError}${
            env.data === undefined
              ? '；本页没有可显示的环境状态，可刷新重试。'
              : '；当前只显示上次成功读取的结果，安装已暂停。刷新核对最新状态后再提交。'
          }`}
        />
      )}

      {targetNodeId !== '' && loading ? (
        <div className={pageStyles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={8} />} loading />
        </div>
      ) : null}

      {env.data === undefined ? null : (
        <>
          <section className={pageStyles.surfaceCard} aria-label="Java 运行环境">
            <JavaEnvironmentSection
              key={`java:${workspaceKey}`}
              nodeId={env.data.nodeId}
              env={env.data}
              blocked={blocked}
              snapshotSeq={env.snapshotSeq}
              onNotice={showNotice}
              onSubmitted={handleSubmitted}
              onReload={env.reload}
              onOpenStarDownloadKey={() => onNavigate('settings')}
            />
          </section>

          {showSteamcmd ? (
            <section className={pageStyles.surfaceCard} aria-label="SteamCMD 运行环境">
              <SteamcmdEnvironmentSection
                key={`steamcmd:${workspaceKey}`}
                nodeId={env.data.nodeId}
                env={env.data}
                blocked={blocked}
                snapshotSeq={env.snapshotSeq}
                onNotice={showNotice}
                onSubmitted={handleSubmitted}
                onReload={env.reload}
              />
            </section>
          ) : null}

          <section className={pageStyles.surfaceCard} aria-label="Docker 与项目镜像">
            <DockerEnvironmentSection
              key={`docker:${workspaceKey}`}
              nodeId={env.data.nodeId}
              env={env.data}
              blocked={blocked}
              snapshotSeq={env.snapshotSeq}
              onNotice={showNotice}
              onSubmitted={handleSubmitted}
              onReload={env.reload}
            />
          </section>

          <section className={pageStyles.surfaceCard} aria-label="近期环境操作">
            <div className={pageStyles.surfaceHead}>
              <h2 className={pageStyles.surfaceTitle}>近期操作</h2>
              <span className={pageStyles.metaText}>
                进行中与最近终态由节点环境快照返回；离开、换节点或失权后不再查询，已提交任务仍留在原节点。
              </span>
            </div>
            <EnvironmentOperations
              operations={env.data.operations}
              providers={env.data.java.providers}
              images={env.data.docker?.images}
            />
            {needsEnvironmentPolling(env.data.operations) ? null : (
              <p className={pageStyles.note}>
                没有进行中或待核查的操作时页面不会轮询；需要核对结果或刚恢复连接时，请点上方「刷新」重新读取。
              </p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
