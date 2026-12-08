import { useMemo, useState, type ReactNode } from 'react';
import { Banner, Button, Empty, Tag } from '@douyinfe/semi-ui';
import {
  IconConfigStroked,
  IconDelete,
  IconPause,
  IconPlay,
  IconRefresh,
  IconStop,
} from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import {
  nodesApi,
  type InstalledPlugin,
  type NodePluginActionRequest,
  type NodePluginInventory,
  type PluginCandidate,
} from '../../api/nodes';
import { messageOf } from '../../lib/format';
import { ConfirmDialog } from './ConfirmDialog';
import { PluginConfigDialog } from './PluginConfigDialog';
import { StatusDot } from '../../components/StatusDot';
import {
  candidateInstallState,
  forceStopPayload,
  forceStopTarget,
  generationText,
  installPayload,
  installedStateTags,
  isUncertainNodeStatus,
  locationText,
  nodeInteractive,
  pluginActionDescriptors,
  pluginConfigDescriptor,
  pluginDisplayName,
  problemSummary,
  shortDigest,
  stoppingGenerationsText,
  targetText,
  type PluginActionName,
} from './model';
import type { NodeRecord } from '../../api/nodes';
import styles from '../page.module.css';
import local from './nodes.module.css';

type NoticeTone = 'success' | 'warning' | 'danger';

interface PluginSectionProps {
  node: NodeRecord;
  inventory: NodePluginInventory;
  onNotice: (tone: NoticeTone, text: string) => void;
  /** 任何写操作后刷新节点与插件清单，按真实状态展示 */
  onChanged: () => void;
}

type ConfirmKind = 'forceStop' | 'uninstall';

interface ConfirmState {
  kind: ConfirmKind;
  installed: InstalledPlugin;
}

interface ActionResult {
  /** true 表示已有确定结论（成功、未执行或回执不明并已提示核对），可以关闭确认框 */
  settled: boolean;
  failure?: string;
}

const ACTION_ICONS: Record<PluginActionName, ReactNode> = {
  enable: <IconPlay />,
  disable: <IconPause />,
  reload: <IconRefresh />,
  forceStop: <IconStop />,
  uninstall: <IconDelete />,
};

const ACTION_TYPES: Record<PluginActionName, 'primary' | 'tertiary' | 'danger'> = {
  enable: 'primary',
  disable: 'tertiary',
  reload: 'tertiary',
  forceStop: 'danger',
  uninstall: 'danger',
};

/**
 * 节点内的插件维护：安装、启用/禁用、重载、强停、卸载与既有配置。
 * 候选只来自节点本地目录，本页不收发包；所有写操作都按 applied/problem 或真实清单核对。
 */
export function PluginSection({ node, inventory, onNotice, onChanged }: PluginSectionProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmFailure, setConfirmFailure] = useState<string | null>(null);
  const [configTarget, setConfigTarget] = useState<InstalledPlugin | null>(null);

  const interactive = nodeInteractive(node.status);
  const offlineHint = interactive
    ? null
    : '当前节点不在线：以下清单为只读，节点恢复在线后才能执行插件操作。';

  const installedCount = inventory.installed.length;
  const enabledCount = inventory.installed.filter((item) => item.enabled).length;
  const nodeId = node.id;

  const runAction = async (
    pluginId: string,
    pluginName: string,
    payload: NodePluginActionRequest,
    label: string,
  ): Promise<ActionResult> => {
    const key = `${pluginId}:${payload.action}`;
    setBusyKey(key);
    try {
      const result = await nodesApi.pluginAction(nodeId, pluginId, payload);
      onChanged();
      if (result.applied) {
        const problem = problemSummary(result.problem);
        if (problem === '') {
          onNotice('success', `已完成「${label}」：${pluginName}。`);
        } else {
          onNotice(
            'warning',
            `已完成「${label}」：${pluginName}，但节点同时返回问题：${problem}。已刷新插件清单，请核对实际状态。`,
          );
        }
      } else {
        onNotice(
          'warning',
          `节点未执行「${label}」：${pluginName}。原因：${problemSummary(result.problem) || '节点没有给出原因'}。已刷新插件清单，请按真实状态核对。`,
        );
      }
      return { settled: true };
    } catch (error: unknown) {
      if (error instanceof ApiError && isUncertainNodeStatus(error.status)) {
        onChanged();
        onNotice(
          'warning',
          `「${label}」回执未确认：${pluginName}。${messageOf(error)}。已刷新插件清单，请按真实状态核对；没有自动重发。`,
        );
        return { settled: true };
      }
      if (
        error instanceof ApiError &&
        (error.status === 404 || error.status === 409 || error.status === 503)
      ) {
        // 节点/插件状态已变化或节点不可达：不重发，先刷新真实清单
        onChanged();
        onNotice(
          'warning',
          `「${label}」未执行：${pluginName}。${messageOf(error)}。已刷新插件清单，请按真实状态核对后重试。`,
        );
        return { settled: true };
      }
      return { settled: false, failure: `「${label}」失败：${pluginName}。${messageOf(error)}` };
    } finally {
      setBusyKey(null);
    }
  };

  const handleDirectAction = async (
    installed: InstalledPlugin,
    action: 'enable' | 'disable' | 'reload',
  ) => {
    const name = pluginDisplayName(installed.metadata);
    const label = action === 'enable' ? '启用' : action === 'disable' ? '禁用' : '重载';
    const result = await runAction(installed.metadata.pluginId, name, { action }, label);
    if (!result.settled) {
      onNotice('danger', result.failure ?? `${label}失败。`);
    }
  };

  const openConfirm = (kind: ConfirmKind, installed: InstalledPlugin) => {
    setConfirmFailure(null);
    setConfirm({ kind, installed });
  };

  const handleConfirm = async () => {
    if (confirm === null) {
      return;
    }
    const installed = confirm.installed;
    const pluginId = installed.metadata.pluginId;
    const name = pluginDisplayName(installed.metadata);
    let payload: NodePluginActionRequest | undefined;
    let label: string;
    if (confirm.kind === 'forceStop') {
      payload = forceStopPayload(inventory.bootId, installed);
      label = '强停 Worker';
      if (payload === undefined) {
        setConfirmFailure('清单没有给出节点启动标识或运行中的 Worker 代次，未发送强停请求。请刷新后重试。');
        return;
      }
    } else {
      payload = { action: 'uninstall' };
      label = '卸载';
    }

    setConfirmBusy(true);
    setConfirmFailure(null);
    const result = await runAction(pluginId, name, payload, label);
    setConfirmBusy(false);
    if (result.settled) {
      setConfirm(null);
    } else {
      setConfirmFailure(result.failure ?? `${label}失败。`);
    }
  };

  const handleInstall = async (candidate: PluginCandidate) => {
    const payload = installPayload(candidate);
    const name = pluginDisplayName(candidate.metadata);
    if (payload === undefined) {
      onNotice('danger', `${name} 不可安装：${candidateInstallState(candidate).reason ?? '候选不完整'}。`);
      return;
    }
    const result = await runAction(candidate.metadata.pluginId, name, payload, '安装');
    if (!result.settled) {
      onNotice('danger', result.failure ?? '安装失败。');
    }
  };

  const confirmContent = useMemo(() => {
    if (confirm === null) {
      return null;
    }
    const installed = confirm.installed;
    if (confirm.kind === 'uninstall') {
      return (
        <p className={styles.dialogNote}>
          节点会先禁用该插件、等待 Worker 退出，再移除载荷。有依赖它的插件或 Worker 未确认退出时，
          节点会保留文件并给出原因；列表可能显示「卸载未完成」，刷新后按真实状态重试。
        </p>
      );
    }
    const target = forceStopTarget(installed);
    return (
      <>
        <p className={styles.dialogNote}>
          强停会终止该插件当前 Worker，在途操作的结果不明；不会停止 Agent、其他插件或已受理任务。
          目标绑定节点启动标识和 Worker 代次，节点已重启或代次已变化时会拒绝。
        </p>
        <div className={local.pluginMeta}>
          <span>
            目标 Worker 代次：<span className={styles.mono}>{generationText(target)}</span>
          </span>
          <span>
            节点启动标识：<span className={styles.mono}>{inventory.bootId.trim() === '' ? '未提供' : inventory.bootId}</span>
          </span>
        </div>
      </>
    );
  }, [confirm, inventory.bootId]);

  return (
    <>
      {offlineHint === null ? null : (
        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          className={styles.dialogBanner}
          description={offlineHint}
        />
      )}

      <div className={local.pluginSummaryBar} aria-live="polite">
        <span className={local.summaryChip}>
          节点启动标识：<span className={styles.mono}>{inventory.bootId.trim() === '' ? '未提供' : inventory.bootId}</span>
        </span>
        <span className={local.summaryChip}>手动重载：{inventory.supportsReload ? '支持' : '不支持'}</span>
        <span className={local.summaryChip}>配置编辑：{inventory.supportsConfigEdit ? '支持' : '不支持'}</span>
        <span className={local.summaryChip}>
          已装 {installedCount}（启用 {enabledCount}） · 本地候选 {inventory.candidates.length}
        </span>
      </div>

      {inventory.catalogProblems.length === 0 ? null : (
        <div className={local.subSection}>
          <Banner
            type="warning"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="插件目录有问题"
            description={
              <ul className={styles.bullets}>
                {inventory.catalogProblems.map((problem, index) => (
                  <li key={`${problem.code}-${index}`}>{problemSummary(problem)}</li>
                ))}
              </ul>
            }
          />
        </div>
      )}

      <div className={local.subSection}>
        <div className={local.subHeadRow}>
          <h3 className={local.subTitle}>已安装插件</h3>
          <span className={styles.countBadge}>{installedCount} 个</span>
        </div>
        {installedCount === 0 ? (
          <div className={local.list}>
            <div className={local.emptyBox}>
              <Empty
                title="没有已安装插件"
                description="可从下方节点本地候选中安装；本页不接收上传，也不提供重启 Agent。"
              />
            </div>
          </div>
        ) : (
          <div className={local.cardList}>
            {inventory.installed.map((installed) => {
              const pluginId = installed.metadata.pluginId;
              const name = pluginDisplayName(installed.metadata);
              const descriptors = pluginActionDescriptors(installed, inventory);
              const configAccess = pluginConfigDescriptor(inventory, installed);
              const blockers = descriptors
                .filter((item) => item.visible && item.blockedReason !== undefined)
                .map((item) => `${item.label}：${item.blockedReason}`);
              if (!configAccess.available && configAccess.reason !== undefined) {
                blockers.push(`配置：${configAccess.reason}`);
              }
              if (!interactive) {
                blockers.push('恢复连接后才能执行插件操作');
              }
              const stopping = stoppingGenerationsText(installed.stoppingGenerations);
              const dependencies = installed.metadata.dependencies ?? [];

              return (
                <article className={local.pluginCard} key={pluginId}>
                  <div className={local.pluginHead}>
                    <div className={local.pluginTitle}>
                      <StatusDot
                        tone={installed.problem !== undefined ? 'red' : installed.enabled ? 'green' : 'grey'}
                        pulse={installed.enabled && installed.problem === undefined}
                      />
                      <span className={local.pluginName}>{name}</span>
                      <span className={local.pluginIdBadge}>
                        {pluginId}@{installed.metadata.version}
                      </span>
                      {installedStateTags(installed).map((tag) => (
                        <Tag size="small" type="light" color={tag.tone} key={tag.label}>
                          {tag.label}
                        </Tag>
                      ))}
                    </div>
                    <div className={local.pluginActions}>
                      {descriptors
                        .filter((item) => item.visible)
                        .map((item) => {
                          const key = `${pluginId}:${item.action}`;
                          const blocked = item.blockedReason !== undefined || !interactive;
                          return (
                            <Button
                              key={item.action}
                              size="small"
                              theme="borderless"
                              type={ACTION_TYPES[item.action]}
                              icon={ACTION_ICONS[item.action]}
                              disabled={blocked || busyKey !== null}
                              loading={busyKey === key}
                              aria-label={`${item.label}插件 ${name}`}
                              onClick={() => {
                                if (item.action === 'forceStop' || item.action === 'uninstall') {
                                  openConfirm(item.action, installed);
                                } else {
                                  void handleDirectAction(installed, item.action);
                                }
                              }}
                            >
                              {item.label}
                            </Button>
                          );
                        })}
                      <Button
                        size="small"
                        theme="borderless"
                        icon={<IconConfigStroked />}
                        disabled={!configAccess.available || !interactive || busyKey !== null}
                        aria-label={`编辑插件 ${name} 的配置`}
                        onClick={() => setConfigTarget(installed)}
                      >
                        配置
                      </Button>
                    </div>
                  </div>

                  {installed.metadata.description.trim() === '' ? null : (
                    <p className={local.pluginDesc}>{installed.metadata.description}</p>
                  )}

                  <div className={local.pluginMeta}>
                    <span>
                      包摘要：<span className={styles.mono}>{shortDigest(installed.packageDigest)}</span>
                    </span>
                    <span>
                      就绪代次：<span className={styles.mono}>{generationText(installed.generation)}</span>
                    </span>
                    <span>
                      Worker 代次：<span className={styles.mono}>{generationText(installed.workerGeneration)}</span>
                    </span>
                    {targetText(installed.metadata.packageTarget) === undefined ? null : (
                      <span>包目标：{targetText(installed.metadata.packageTarget)}</span>
                    )}
                    {installed.enabled && inventory.supportsReload ? (
                      <span>
                        重载方式：
                        {installed.customReload ? '原位重载' : '等待旧 Worker 退出后重新启用'}
                      </span>
                    ) : null}
                    {installed.metadata.agentVersionRequirement === undefined ? null : (
                      <span>要求 Agent：{installed.metadata.agentVersionRequirement}</span>
                    )}
                    {stopping === undefined ? null : <span>{stopping}</span>}
                  </div>

                  {installed.problem === undefined ? null : (
                    <Banner
                      type="danger"
                      fullMode={false}
                      bordered
                      icon={null}
                      closeIcon={null}
                      title="该插件有故障"
                      description={problemSummary(installed.problem)}
                    />
                  )}

                  {installed.uninstallPending ? (
                    <p className={local.blockers}>
                      卸载未完成：先确认 Worker 已退出，再刷新重试；页面不会自动重试或强删。
                    </p>
                  ) : null}

                  {blockers.length === 0 ? null : (
                    <p className={local.blockers}>不可用操作：{blockers.join('；')}。</p>
                  )}

                  <details className={local.details}>
                    <summary>完整摘要与依赖</summary>
                    <div className={local.detailsBody}>
                      <div className={local.digestRow}>
                        <span className={local.digestLabel}>包摘要</span>
                        <span className={local.digestValue}>{installed.packageDigest.trim() === '' ? '未提供' : installed.packageDigest}</span>
                      </div>
                      {installed.stoppingGenerations === undefined ||
                      installed.stoppingGenerations.length === 0 ? null : (
                        <div className={local.digestRow}>
                          <span className={local.digestLabel}>停止中的 Worker 代次</span>
                          <span className={local.digestValue}>{installed.stoppingGenerations.join('、')}</span>
                        </div>
                      )}
                      {dependencies.length === 0 ? null : (
                        <div className={local.digestRow}>
                          <span className={local.digestLabel}>依赖</span>
                          <span className={local.digestValue}>
                            {dependencies
                              .map((dependency) =>
                                dependency.pluginId === undefined
                                  ? '未命名依赖'
                                  : `${dependency.pluginId}${dependency.versionRequirement === undefined ? '' : `（${dependency.versionRequirement}）`}`,
                              )
                              .join('；')}
                          </span>
                        </div>
                      )}
                      {installed.hasEditableConfig ? null : (
                        <p className={local.subMeta}>该插件没有节点可发现的既有配置，不提供配置编辑入口。</p>
                      )}
                    </div>
                  </details>
                </article>
              );
            })}
          </div>
        )}
      </div>

      <div className={local.subSection}>
        <div className={local.subHeadRow}>
          <h3 className={local.subTitle}>本地候选</h3>
          <span className={styles.countBadge}>{inventory.candidates.length} 个</span>
        </div>
        <p className={local.subMeta}>
          候选来自节点本地离线包目录；安装会绑定插件 ID 与归档、组件双摘要，不下载也不上传包。节点平台：{locationText(node)}。
        </p>
        {inventory.candidates.length === 0 ? (
          <div className={local.list}>
            <div className={local.emptyBox}>
              <Empty
                title="节点没有本地候选"
                description="把插件包放到节点离线包目录后刷新；本页不接收上传，也不改动节点目录。"
              />
            </div>
          </div>
        ) : (
          <div className={local.cardList}>
            {inventory.candidates.map((candidate) => {
              const state = candidateInstallState(candidate);
              const name = pluginDisplayName(candidate.metadata);
              const target = targetText(candidate.metadata.packageTarget);
              const key = `${candidate.metadata.pluginId}:install`;
              return (
                <article className={local.pluginCard} key={`${candidate.metadata.pluginId}:${candidate.archiveSha256}:${candidate.packageDigest}`}>
                  <div className={local.pluginHead}>
                    <div className={local.pluginTitle}>
                      <StatusDot tone={state.ok ? 'blue' : 'amber'} />
                      <span className={local.pluginName}>{name}</span>
                      <span className={local.pluginIdBadge}>
                        {candidate.metadata.pluginId}@{candidate.metadata.version}
                      </span>
                      <Tag size="small" type="light" color={state.ok ? 'blue' : 'amber'}>
                        {state.ok ? '可安装' : '不可选'}
                      </Tag>
                    </div>
                    <div className={local.pluginActions}>
                      <Button
                        size="small"
                        theme="solid"
                        type="primary"
                        disabled={!state.ok || !interactive || busyKey !== null}
                        loading={busyKey === key}
                        aria-label={`从节点本地候选安装 ${name}`}
                        onClick={() => void handleInstall(candidate)}
                      >
                        安装
                      </Button>
                    </div>
                  </div>

                  {candidate.metadata.description.trim() === '' ? null : (
                    <p className={local.pluginDesc}>{candidate.metadata.description}</p>
                  )}

                  <div className={local.pluginMeta}>
                    <span>
                      归档摘要：<span className={styles.mono}>{shortDigest(candidate.archiveSha256)}</span>
                    </span>
                    <span>
                      包摘要：<span className={styles.mono}>{shortDigest(candidate.packageDigest)}</span>
                    </span>
                    {target === undefined ? null : <span>包目标：{target}</span>}
                  </div>

                  {state.ok ? null : (
                    <p className={local.blockers}>不可安装：{state.reason ?? '节点判定此候选不可选'}。</p>
                  )}

                  {candidate.problem === undefined ? null : (
                    <Banner
                      type="warning"
                      fullMode={false}
                      bordered
                      icon={null}
                      closeIcon={null}
                      title="候选有问题"
                      description={problemSummary(candidate.problem)}
                    />
                  )}

                  <details className={local.details}>
                    <summary>完整摘要</summary>
                    <div className={local.detailsBody}>
                      <div className={local.digestRow}>
                        <span className={local.digestLabel}>归档 SHA-256</span>
                        <span className={local.digestValue}>
                          {candidate.archiveSha256.trim() === '' ? '未提供' : candidate.archiveSha256}
                        </span>
                      </div>
                      <div className={local.digestRow}>
                        <span className={local.digestLabel}>包摘要</span>
                        <span className={local.digestValue}>
                          {candidate.packageDigest.trim() === '' ? '未提供' : candidate.packageDigest}
                        </span>
                      </div>
                    </div>
                  </details>
                </article>
              );
            })}
          </div>
        )}
      </div>

      <ConfirmDialog
        visible={confirm !== null}
        title={confirm === null ? '' : `${confirm.kind === 'forceStop' ? '强停 Worker' : '卸载插件'}：${pluginDisplayName(confirm.installed.metadata)}`}
        confirmLabel={confirm === null ? '' : confirm.kind === 'forceStop' ? '强停 Worker' : '卸载插件'}
        danger
        busy={confirmBusy}
        failure={confirmFailure}
        content={confirmContent}
        onCancel={() => {
          if (!confirmBusy) {
            setConfirm(null);
          }
        }}
        onConfirm={() => void handleConfirm()}
      />

      <PluginConfigDialog
        key={configTarget?.metadata.pluginId ?? 'none'}
        visible={configTarget !== null}
        nodeId={nodeId}
        installed={configTarget}
        onClose={() => setConfigTarget(null)}
        onChanged={onChanged}
      />
    </>
  );
}
