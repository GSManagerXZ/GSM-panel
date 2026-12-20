import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Empty, Skeleton, Toast } from '@douyinfe/semi-ui';
import { IconPlus, IconRefresh } from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import type { PanelNodeMode } from '../../api/nodeMode';
import { nodesApi, type NodeRecord } from '../../api/nodes';
import { InlineNotice } from '../../components/InlineNotice';
import { useMultiNodeResources } from '../../components/nodeResources/useMultiNodeResources';
import { PageHeader } from '../../components/PageHeader';
import { StatusDot } from '../../components/StatusDot';
import { ToastNotice } from '../../components/ToastNotice';
import { messageOf } from '../../lib/format';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { TASKS_RELEASED_EVENT } from '../../api/tasks';
import { ConfirmDialog } from './ConfirmDialog';
import { isUncertainNodeStatus } from './model';
import { NodeDetail } from './NodeDetail';
import { NodeFormDialog } from './NodeFormDialog';
import { NodeModePanel } from './NodeModePanel';
import { NodeRosterCard } from './NodeRosterCard';
import styles from '../page.module.css';
import local from './nodes.module.css';

type NoticeTone = 'success' | 'warning' | 'danger';

interface Notice {
  tone: NoticeTone;
  text: string;
}

interface ConfirmState {
  kind: 'disconnect' | 'remove';
  node: NodeRecord;
}

interface NodesPageProps {
  /** 从外部路由（#/nodes/{nodeId}）传入的待查看节点 ID */
  selectedNodeId?: string;
  /** 选中或返回名册时同步路由 */
  onSelectNode?: (nodeId: string | null) => void;
  /** 多节点：进入所选节点的环境管理页 */
  onOpenEnvironment?: (nodeId: string) => void;
}

/**
 * 节点名册与节点模式。页面与接口都只对超级管理开放：普通用户在路由层就被退回概览，
 * 不会挂载本页，也不会触发节点请求。单节点（含临时预览）直接进入目标节点工作区，
 * 插件为默认视图，同页可切资源监控与节点设置；多节点采用一行两个大卡片布局并集成实时资源监控。
 */
export function NodesPage({ selectedNodeId, onSelectNode, onOpenEnvironment }: NodesPageProps) {
  const {
    view,
    viewPhase,
    viewError,
    nodes,
    nodesPhase,
    nodesError,
    preview,
    target,
    targetBlockers,
    refresh,
    setMode,
    exitPreview,
  } = useNodeMode();
  const singleView = preview.active || view?.mode === 'single';
  const [savingMode, setSavingMode] = useState(false);

  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
  const [selectedSnapshot, setSelectedSnapshot] = useState<NodeRecord | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editingNode, setEditingNode] = useState<NodeRecord | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmFailure, setConfirmFailure] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const headingRef = useRef<HTMLDivElement>(null);
  const wasDetail = useRef(false);

  const activeNodeId =
    selectedNodeId !== undefined && selectedNodeId !== ''
      ? selectedNodeId
      : internalSelectedId;

  const selectedNode = useMemo(() => {
    if (activeNodeId === null) {
      return null;
    }
    const found = nodes.find((item) => item.id === activeNodeId);
    if (found !== undefined) {
      return found;
    }
    if (selectedSnapshot !== null && selectedSnapshot.id === activeNodeId) {
      return selectedSnapshot;
    }
    return null;
  }, [activeNodeId, nodes, selectedSnapshot]);

  const selectNode = (node: NodeRecord | null) => {
    if (node === null) {
      setInternalSelectedId(null);
      setSelectedSnapshot(null);
      onSelectNode?.(null);
    } else {
      setInternalSelectedId(node.id);
      setSelectedSnapshot(node);
      onSelectNode?.(node.id);
    }
  };

  const nodeIds = useMemo(() => nodes.map((item) => item.id), [nodes]);
  const rosterMonitoringEnabled = !singleView && selectedNode === null && nodes.length > 0;
  const resources = useMultiNodeResources({
    enabled: rosterMonitoringEnabled,
    nodeIds,
    includeHistory: true,
  });

  // 任务中心解除占用后只读刷新节点名册与当前可见的资源/插件读模型
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const onReleased = () => {
      refresh();
      resources.refreshAll();
    };
    window.addEventListener(TASKS_RELEASED_EVENT, onReleased);
    return () => window.removeEventListener(TASKS_RELEASED_EVENT, onReleased);
  }, [refresh, resources]);

  const summary = useMemo(() => {
    let online = 0;
    let offline = 0;
    let maintenance = 0;
    for (const item of nodes) {
      if (item.status === 'online') {
        online += 1;
      } else if (item.status === 'maintenance') {
        maintenance += 1;
      } else {
        offline += 1;
      }
    }
    return { total: nodes.length, online, offline, maintenance };
  }, [nodes]);

  /** 正式模式切换：前后端都按已登记节点数判断；预览期间不提供该操作 */
  const handleSaveMode = async (mode: PanelNodeMode) => {
    if (savingMode || preview.active) {
      return;
    }
    setSavingMode(true);
    setNotice(null);
    try {
      const saved = await setMode(mode);
      selectNode(null);
      setNotice({
        tone: 'success',
        text:
          saved.mode === 'single'
            ? '已切换为单节点模式：各向导会省略独立选择目标的步骤，写入仍绑定该节点。'
            : '已切换为多节点模式：节点大卡片名册和逐项选择目标的能力保留。',
      });
      refresh();
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status === 409) {
        setNotice({
          tone: 'warning',
          text: `正式模式未改变：${messageOf(error)}。已重新读取节点数，请核对后再决定。`,
        });
        refresh();
      } else if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) {
        // 超时/5xx 不能断定服务端没有改变模式：只读核对实际状态，不自动重发 PUT
        setNotice({
          tone: 'warning',
          text: `切换正式模式的回执未确认：${messageOf(error)}。已重新读取节点模式核对实际状态；没有自动重试，请确认结果后再决定是否再保存。`,
        });
        refresh();
      } else {
        setNotice({
          tone: 'danger',
          text: `切换正式模式失败：${messageOf(error)}。未自动重试；请核对权限或节点数后再保存。`,
        });
      }
    } finally {
      setSavingMode(false);
    }
  };

  useEffect(() => {
    if (selectedNode !== null) {
      wasDetail.current = true;
      return;
    }
    if (wasDetail.current) {
      wasDetail.current = false;
      headingRef.current?.focus();
    }
  }, [selectedNode]);

  // 单节点/预览只有目标工作区：切换模式后不保留多节点详情选择
  useEffect(() => {
    if (singleView) {
      setInternalSelectedId(null);
      setSelectedSnapshot(null);
    }
  }, [singleView]);

  const openCreate = () => {
    setEditingNode(null);
    setFormOpen(true);
  };

  const openEdit = (node: NodeRecord) => {
    setEditingNode(node);
    setFormOpen(true);
  };

  const openConfirm = (kind: 'disconnect' | 'remove', node: NodeRecord) => {
    setConfirmFailure(null);
    setConfirm({ kind, node });
  };

  /** 恢复连接不需要确认：它只重新拨号并刷新清单，不改变远端状态 */
  const handleRestore = async (node: NodeRecord) => {
    if (restoringId !== null) {
      return;
    }
    setRestoringId(node.id);
    setNotice(null);
    try {
      await nodesApi.setConnection(node.id, false);
      Toast.success({ content: `已请求恢复「${node.name}」的连接`, duration: 3 });
      refresh();
      resources.refreshNode(node.id);
    } catch (error: unknown) {
      const prefix =
        error instanceof ApiError && isUncertainNodeStatus(error.status)
          ? '恢复连接的回执未确认'
          : '恢复连接失败';
      setNotice({
        tone: 'warning',
        text: `${prefix}：${messageOf(error)}。已刷新节点名册，请以实际连接结果为准；没有自动重试。`,
      });
      refresh();
    } finally {
      setRestoringId(null);
    }
  };

  const handleConfirm = async () => {
    if (confirm === null) {
      return;
    }
    const { kind, node } = confirm;
    setConfirmBusy(true);
    setConfirmFailure(null);
    try {
      if (kind === 'disconnect') {
        await nodesApi.setConnection(node.id, true);
        setConfirm(null);
        Toast.success({ content: `已下线「${node.name}」（仅断开本面板连接）`, duration: 3 });
        resources.refreshNode(node.id);
      } else {
        await nodesApi.remove(node.id);
        setConfirm(null);
        Toast.success({ content: `已移除节点「${node.name}」（未操作远端）`, duration: 3 });
      }
      refresh();
    } catch (error: unknown) {
      if (error instanceof ApiError && isUncertainNodeStatus(error.status)) {
        setConfirm(null);
        setNotice({
          tone: 'warning',
          text: `${kind === 'remove' ? '移除' : '下线'}「${node.name}」的回执未确认：${messageOf(error)}。已刷新节点名册，请核对实际结果；没有自动重试。`,
        });
        refresh();
      } else {
        setConfirmFailure(
          `${kind === 'remove' ? '移除节点' : '下线节点'}失败：${messageOf(error)}`,
        );
      }
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleSaved = (saved: NodeRecord, mode: 'create' | 'edit') => {
    setFormOpen(false);
    setNotice({
      tone: 'success',
      text:
        mode === 'create'
          ? `已登记节点「${saved.name}」并绑定节点 ID；状态以刷新后的名册为准。`
          : `已保存节点「${saved.name}」的信息。`,
    });
    if (selectedNode !== null && selectedNode.id === saved.id) {
      setSelectedSnapshot(saved);
    }
    refresh();
  };

  if (selectedNode !== null && !singleView) {
    return (
      <NodeDetail
        nodeId={selectedNode.id}
        initialNode={selectedNode}
        onBack={() => {
          selectNode(null);
          refresh();
        }}
        onChanged={() => refresh()}
        onRemoved={(name) => {
          selectNode(null);
          setNotice({ tone: 'success', text: `已移除节点「${name}」（未操作远端节点）。` });
          refresh();
        }}
        onRemoveUncertain={(message) => {
          selectNode(null);
          setNotice({
            tone: 'warning',
            text: `${message}。已刷新节点名册，请核对该节点是否仍在；没有自动重试。`,
          });
          refresh();
        }}
        {...(onOpenEnvironment === undefined ? {} : { onOpenEnvironment })}
      />
    );
  }

  const missingRouteNode =
    !singleView &&
    activeNodeId !== null &&
    selectedNode === null &&
    nodesPhase !== 'loading';

  const firstLoading = nodesPhase === 'loading' && nodes.length === 0 && nodesError === undefined;
  const firstLoadFailed = nodesPhase === 'error' && nodes.length === 0;
  const singleTargetReady = target.node !== undefined;
  const singleBlocked = singleView && !singleTargetReady;
  const pageTitle = singleView ? (preview.active ? '插件 · 临时预览' : '插件') : '节点管理';
  const pageDescription = singleView
    ? '单节点模式直接进入目标节点：默认显示「插件」标签，同页可切到「资源监控」或「节点设置」标签维护接入信息、文件传输代理、节点与面板下载限速、端口池与目录起点。写入仍绑定该节点；切换正式模式在页面底部的「节点模式」中完成。'
    : '实时查看各节点硬件负载、连接状态与接入信息，支持维护下线/恢复、插件管理、文件传输代理与节点级下载限速。下线只断开本面板连接，不停止 Agent、插件或游戏；可在「设置 → 升级/安装插件」查看更新方式和在途批次。';

  const renderRoster = () => (
    <>
      {missingRouteNode ? (
        <InlineNotice
          type="warning"
          title="未找到指定节点"
          description={`节点 ${activeNodeId} 不在当前登记名册中，已回到节点列表；若刚刚登记请刷新。`}
          onClose={() => selectNode(null)}
        />
      ) : null}

      {resources.forbidden ? (
        <InlineNotice
          type="danger"
          title="无权读取节点资源"
          description="当前会话已失去节点资源读取权限，已停止自动轮询并清空监控读数。"
        />
      ) : null}

      {firstLoadFailed ? (
        <div className={styles.actions}>
          <Button icon={<IconRefresh />} onClick={refresh}>
            重试读取名册
          </Button>
        </div>
      ) : null}

      {firstLoading ? (
        <div className={local.rosterGrid} role="status" aria-live="polite" aria-busy="true">
          <div className={local.rosterSkeletonCard}>
            <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
          </div>
          <div className={local.rosterSkeletonCard}>
            <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
          </div>
        </div>
      ) : nodes.length === 0 ? (
        <section className={styles.surfaceCard} aria-label="节点名册空态">
          <div className={local.emptyBox}>
            <Empty
              title="还没有登记节点"
              description="在节点安装器中取得接入地址、令牌和适用的证书指纹后，用右上角「登记节点」接入；面板会主动连接并绑定节点 ID。"
            >
              <Button type="primary" theme="solid" icon={<IconPlus />} onClick={openCreate}>
                登记节点
              </Button>
            </Empty>
          </div>
        </section>
      ) : (
        <>
          <div className={local.rosterSummaryBar} role="region" aria-label="节点状态统计">
            <span className={local.rosterSummaryItem}>
              <StatusDot tone="green" pulse={summary.online > 0} />
              在线 <strong>{summary.online}</strong>
            </span>
            <span className={local.rosterSummaryItem}>
              <StatusDot tone="red" />
              离线/异常 <strong>{summary.offline}</strong>
            </span>
            <span className={local.rosterSummaryItem}>
              <StatusDot tone="amber" />
              维护下线 <strong>{summary.maintenance}</strong>
            </span>
            <span className={local.rosterSummaryHint}>
              资源指标约每 5 秒自动更新，缺失项不补零；点击任意节点卡片可进入完整 24 小时曲线与插件管理。
            </span>
          </div>

          <section className={local.rosterGrid} aria-label="节点卡片列表">
            {nodes.map((node) => (
              <NodeRosterCard
                key={node.id}
                node={node}
                resource={resources.byNodeId[node.id]}
                restoring={restoringId === node.id}
                onManage={(record) => selectNode(record)}
                onEdit={openEdit}
                onRestore={(record) => void handleRestore(record)}
                onDisconnect={(record) => openConfirm('disconnect', record)}
                onRemove={(record) => openConfirm('remove', record)}
                onRetryResource={resources.refreshNode}
              />
            ))}
          </section>
        </>
      )}
    </>
  );

  const renderSingleFallback = () => (
    <>
      <InlineNotice
        type={target.revoked ? 'danger' : 'warning'}
        title={target.revoked ? '临时预览的目标节点已不可用' : '单节点目标尚不可用'}
        description={
          targetBlockers.length > 0
            ? targetBlockers.join(' ')
            : '节点名册或目标状态尚未读取完成；本页不会自动改用其他节点。'
        }
      />
      {preview.active ? (
        <div className={styles.actions}>
          <Button onClick={exitPreview}>退出临时预览</Button>
          <Button icon={<IconRefresh />} onClick={refresh}>
            刷新节点名册
          </Button>
        </div>
      ) : (
        <div className={styles.actions}>
          <Button icon={<IconRefresh />} onClick={refresh}>
            刷新节点名册
          </Button>
        </div>
      )}
      {nodes.length === 0 && !firstLoading ? (
        <div className={styles.skeletonBox}>
          <Empty
            title="还没有登记节点"
            description="零节点时保留登记入口；用右上角「登记节点」接入后再使用单节点工作区。"
          >
            <Button type="primary" theme="solid" icon={<IconPlus />} onClick={openCreate}>
              登记节点
            </Button>
          </Empty>
        </div>
      ) : null}
    </>
  );

  return (
    <div className={styles.page}>
      <div ref={headingRef} tabIndex={-1}>
        <PageHeader
          title={pageTitle}
          guideId={singleView ? 'node-maintenance' : 'add-node'}
          badge={
            <span className={styles.countBadge}>
              {singleView
                ? preview.active
                  ? '临时预览'
                  : '单节点'
                : `${nodes.length} 个节点`}
            </span>
          }
          description={pageDescription}
          actions={
            <>
              <Button
                icon={<IconRefresh />}
                loading={nodesPhase === 'loading' || viewPhase === 'loading'}
                onClick={() => {
                  setNotice(null);
                  refresh();
                  if (rosterMonitoringEnabled) {
                    resources.refreshAll();
                  }
                }}
              >
                刷新
              </Button>
              {singleView && singleTargetReady ? null : (
                <Button icon={<IconPlus />} theme="solid" type="primary" onClick={openCreate}>
                  登记节点
                </Button>
              )}
            </>
          }
        />
      </div>

      {notice === null ? null : (
        <ToastNotice
          type={notice.tone}
          description={notice.text}
          onClose={() => setNotice(null)}
        />
      )}

      {nodesError === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取节点名册失败"
          description={`${nodesError}${
            nodes.length === 0 ? '' : '；当前显示上次成功读取的名册，可刷新重试。'
          }`}
        />
      )}

      {viewError === undefined ? null : (
        <InlineNotice
          type="warning"
          title="读取节点模式失败"
          description={`${viewError}。已提交的任务回执仍按原编号保留；依赖隐式目标的新提交会暂停，已有多节点目标选择不受影响。`}
        />
      )}

      {singleView ? (
        <>
          {singleTargetReady && target.node !== undefined ? (
            <NodeDetail
              key={target.node.id}
              nodeId={target.node.id}
              initialNode={target.node}
              single
              initialTab="plugins"
              onChanged={() => refresh()}
              onRemoved={(name) => {
                setNotice({ tone: 'success', text: `已移除节点「${name}」（未操作远端节点）。` });
                refresh();
              }}
              onRemoveUncertain={(message) => {
                setNotice({
                  tone: 'warning',
                  text: `${message}。已刷新节点名册，请核对该节点是否仍在；没有自动重试。`,
                });
                refresh();
              }}
            />
          ) : nodesPhase === 'loading' && nodes.length === 0 ? (
            <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
              <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
            </div>
          ) : singleBlocked ? (
            renderSingleFallback()
          ) : (
            <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
              <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
            </div>
          )}
        </>
      ) : (
        renderRoster()
      )}

      <NodeModePanel
        view={view}
        phase={viewPhase}
        error={viewError}
        previewActive={preview.active}
        busy={savingMode}
        onSave={(mode) => void handleSaveMode(mode)}
        onRetry={refresh}
      />

      <NodeFormDialog
        visible={formOpen}
        mode={editingNode === null ? 'create' : 'edit'}
        node={editingNode}
        onClose={() => setFormOpen(false)}
        onSaved={(saved, mode) => handleSaved(saved, mode)}
        onUncertain={(message) => {
          setFormOpen(false);
          setNotice({
            tone: 'warning',
            text: `${message}。已刷新节点名册，请核对节点名称、地址与状态；没有自动重试。`,
          });
          refresh();
        }}
      />

      <ConfirmDialog
        visible={confirm !== null}
        title={
          confirm === null
            ? ''
            : confirm.kind === 'remove'
              ? `移除节点：${confirm.node.name}`
              : `下线节点：${confirm.node.name}`
        }
        confirmLabel={confirm === null ? '' : confirm.kind === 'remove' ? '移除节点' : '下线（仅断开）'}
        danger={confirm?.kind === 'remove'}
        busy={confirmBusy}
        failure={confirmFailure}
        content={
          confirm === null ? null : confirm.kind === 'remove' ? (
            <p className={styles.dialogNote}>
              移除后解除本面板的节点登记，清除接入凭据、本地实例登记与分配、到期策略和目录起点，
              不再通过该登记调度或对账。不会联系远端执行停止、删除、取消或卸载；已发往远端的任务可能继续。
            </p>
          ) : (
            <p className={styles.dialogNote}>
              会持久保存本面板的下线意图，关闭连接与订阅，暂停探测、自动重连、签票和新操作；
              面板重新启动后仍保持下线，只有显式恢复才重新拨号。不会停止 Agent、插件或游戏，
              不踢其他客户端，也不取消已受理任务。
            </p>
          )
        }
        onCancel={() => {
          if (!confirmBusy) {
            setConfirm(null);
          }
        }}
        onConfirm={() => void handleConfirm()}
      />
    </div>
  );
}
