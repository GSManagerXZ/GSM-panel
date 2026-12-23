import { useCallback, useRef, useState } from 'react';
import { Button, Empty, Select, Skeleton, Steps, Tag } from '@douyinfe/semi-ui';
import { IconChevronLeft, IconChevronRight, IconGlobe, IconLink, IconRefresh } from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import {
  tunnelsApi,
  type TunnelClientAction,
  type TunnelItem,
  type TunnelNodeOptions,
  type TunnelTarget,
} from '../../api/tunnels';
import { useApiResource } from '../../hooks/useApiResource';
import { messageOf } from '../../lib/format';
import { InlineNotice } from '../../components/InlineNotice';
import { PageHeader } from '../../components/PageHeader';
import { ToastNotice } from '../../components/ToastNotice';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { nodeStatusMeta } from '../nodes/model';
import { ClientPanel } from './ClientPanel';
import { OperationReceipts } from './OperationReceipts';
import { TargetPanel } from './TargetPanel';
import { TunnelList } from './TunnelList';
import {
  buildClientActionPayload,
  buildSaveTargetPayload,
  buildVerifyTargetPayload,
  clientActionBlocker,
  clientActionLabel,
  clientProgramUnavailable,
  newRequestId,
  operationSummary,
  targetReadyForVerify,
  type TargetEditBinding,
  type TargetFormDraft,
  type TrackedOp,
} from './model';
import { useTunnelOperations } from './useTunnelOperations';
import { targetSourceLabel } from '../../state/nodeMode/model';
import type { PanelRoute } from '../../routes';
import pageStyles from '../page.module.css';
import styles from './tunnels.module.css';

interface TunnelsPageProps {
  onOpenInstance: (instanceId: string) => void;
  onNavigate: (route: PanelRoute) => void;
}

interface ToastState {
  type: 'success' | 'warning';
  text: string;
  key: number;
}

/**
 * 内网穿透（仅超级管理）：提供 FRP 内网穿透服务。
 * 首次进入按节点引导安装 Frpc、填写并验证 Frps，随后展示 FRP 服务维护区与全局隧道列表；
 * 所有写操作只提交一次，202 受理后按原操作编号核对并刷新权威列表。
 */
export function TunnelsPage({ onOpenInstance, onNavigate }: TunnelsPageProps) {
  const { nodes, nodesPhase, nodesError, viewPhase, viewError, target, refresh: refreshNodeMode } =
    useNodeMode();

  const bound = target.source !== undefined;
  const [manualNodeId, setManualNodeId] = useState('');
  const effectiveNodeId = bound ? (target.nodeId ?? '').trim() : manualNodeId.trim();
  const selectedNode = nodes.find((node) => node.id === effectiveNodeId);
  const manualNodeMissing = !bound && manualNodeId !== '' && selectedNode === undefined;
  const targetMissing = bound && target.missing;
  const optionsNodeId = targetMissing || manualNodeMissing ? '' : effectiveNodeId;

  const loadTunnels = useCallback(() => tunnelsApi.list(), []);
  const tunnelsRes = useApiResource(loadTunnels, 'all');
  const loadOptions = useCallback(() => {
    if (optionsNodeId === '') {
      return Promise.resolve<TunnelNodeOptions | undefined>(undefined);
    }
    return tunnelsApi.nodeOptions(optionsNodeId);
  }, [optionsNodeId]);
  const optionsRes = useApiResource(loadOptions, optionsNodeId);
  const options: TunnelNodeOptions | undefined =
    optionsNodeId !== '' && optionsRes.dataKey === optionsNodeId ? optionsRes.data : undefined;
  const tunnels = tunnelsRes.data?.tunnels ?? [];

  const [toast, setToast] = useState<ToastState | null>(null);
  /** 首屏先展示穿透类型列表；点选类型卡片后才进入节点选择、首次引导与隧道列表 */
  const [entered, setEntered] = useState(false);
  const toastSeq = useRef(0);
  const showToast = useCallback((type: 'success' | 'warning', text: string) => {
    toastSeq.current += 1;
    setToast({ type, text, key: toastSeq.current });
  }, []);

  const [actionError, setActionError] = useState<string | null>(null);
  const [clientSubmitting, setClientSubmitting] = useState<TunnelClientAction | null>(null);
  const [verifyingTargetId, setVerifyingTargetId] = useState<string | null>(null);
  const [acting, setActing] = useState<{ tunnelId: string; action: 'enable' | 'disable' | 'delete' } | null>(null);

  const reloadOptions = optionsRes.reload;
  const reloadTunnels = tunnelsRes.reload;

  const { entries, busy, start, recheck, dismiss } = useTunnelOperations({
    origin: 'global',
    onSettled: (record, result) => {
      reloadTunnels();
      if (record.nodeId !== undefined && record.nodeId === optionsNodeId) {
        reloadOptions();
      }
      if (result.phase === 'succeeded') {
        showToast('success', `${record.label}已完成。`);
      } else {
        showToast('warning', `${record.label}未确认完成：${operationSummary(result)}。请查看回执与刷新后的列表。`);
      }
    },
  });

  const refreshing =
    tunnelsRes.phase === 'loading' ||
    (optionsNodeId !== '' && optionsRes.phase === 'loading') ||
    nodesPhase === 'loading' ||
    viewPhase === 'loading';

  const refreshAll = () => {
    reloadTunnels();
    if (optionsNodeId !== '') {
      reloadOptions();
    }
    refreshNodeMode();
  };

  const reportSubmitFailure = (prefix: string, error: unknown, noRetry: string) => {
    const definite = error instanceof ApiError && error.status >= 400 && error.status < 500;
    setActionError(
      definite
        ? `${prefix}被拒绝：${messageOf(error)}。`
        : `${prefix}结果未确认：${messageOf(error)}。已重新读取状态，请先核对再决定是否重试；不会自动重发。${noRetry}`,
    );
  };

  const handleClientAction = async (action: TunnelClientAction) => {
    const client = options?.client;
    if (client === undefined || optionsNodeId === '' || busy || clientSubmitting !== null) {
      return;
    }
    const blocker = clientActionBlocker(client, action);
    if (blocker !== '') {
      setActionError(`不能${clientActionLabel(action)}：${blocker}`);
      return;
    }
    const nodeName = selectedNode?.name ?? optionsNodeId;
    const requestId = newRequestId();
    setClientSubmitting(action);
    setActionError(null);
    try {
      const operation = await tunnelsApi.clientAction(
        optionsNodeId,
        buildClientActionPayload(client.providerId || 'frp', client, action, requestId),
      );
      setClientSubmitting(null);
      const record: TrackedOp = {
        operationId: operation.id,
        origin: 'global',
        kind: 'client',
        label: `${clientActionLabel(action)}（${nodeName}）`,
        requestId,
        nodeId: optionsNodeId,
        startedAt: Date.now(),
      };
      void start(record, operation);
    } catch (error: unknown) {
      setClientSubmitting(null);
      reportSubmitFailure(`${clientActionLabel(action)}请求`, error, '');
      reloadOptions();
      reloadTunnels();
    }
  };

  const handleVerify = async (targetItem: TunnelTarget) => {
    if (optionsNodeId === '' || busy || verifyingTargetId !== null) {
      return;
    }
    if (!targetReadyForVerify(targetItem)) {
      setActionError('该服务端配置缺少修订号，请刷新节点选项后再验证。');
      reloadOptions();
      return;
    }
    const nodeName = selectedNode?.name ?? optionsNodeId;
    const requestId = newRequestId();
    setVerifyingTargetId(targetItem.targetId);
    setActionError(null);
    try {
      const operation = await tunnelsApi.verifyTarget(
        optionsNodeId,
        targetItem.targetId,
        buildVerifyTargetPayload(targetItem.providerId || 'frp', targetItem.revision, requestId),
      );
      setVerifyingTargetId(null);
      const record: TrackedOp = {
        operationId: operation.id,
        origin: 'global',
        kind: 'target',
        label: `验证服务端「${targetItem.name}」（${nodeName}）`,
        requestId,
        nodeId: optionsNodeId,
        targetId: targetItem.targetId,
        startedAt: Date.now(),
      };
      void start(record, operation);
    } catch (error: unknown) {
      setVerifyingTargetId(null);
      reportSubmitFailure(`验证服务端「${targetItem.name}」的请求`, error, '');
      reloadOptions();
    }
  };

  /** 保存服务端配置（200）后立即提交验证；保存失败抛出交给表单显示并保留输入 */
  const handleSaveTarget = async (
    draft: TargetFormDraft,
    requestId: string,
    existing?: TargetEditBinding,
  ) => {
    const nodeId = optionsNodeId;
    if (nodeId === '') {
      throw new Error('当前没有可用的目标节点，请重新选择节点后再保存。');
    }
    if (existing !== undefined && existing.nodeId !== nodeId) {
      throw new Error('目标节点已切换，本次没有提交保存；请在当前节点的配置列表中重新打开编辑。');
    }
    let saved: TunnelTarget;
    try {
      saved = await tunnelsApi.saveTarget(
        nodeId,
        buildSaveTargetPayload('frp', draft, requestId, existing),
      );
    } catch (error: unknown) {
      // 409 与网络/超时/5xx 都可能改变服务端配置或修订：刷新选项核对；表单里的原修订不随之替换
      if (!(error instanceof ApiError) || error.status < 400 || error.status >= 500 || error.status === 409) {
        reloadOptions();
      }
      throw error;
    }
    const nodeName = selectedNode?.name ?? nodeId;
    const savedName = saved.name || draft.name.trim();
    reloadOptions();
    const verifyRequestId = newRequestId();
    const verifyRecord: TrackedOp = {
      operationId: verifyRequestId,
      origin: 'global',
      kind: 'target',
      label: `验证服务端「${savedName}」（${nodeName}）`,
      requestId: verifyRequestId,
      nodeId,
      targetId: saved.targetId,
      startedAt: Date.now(),
    };
    try {
      const operation = await tunnelsApi.verifyTarget(
        nodeId,
        saved.targetId,
        buildVerifyTargetPayload(saved.providerId || 'frp', saved.revision, verifyRequestId),
      );
      showToast('success', `已保存服务端配置「${savedName}」，正在验证连接。`);
      void start(verifyRecord, operation);
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        showToast(
          'warning',
          `服务端配置「${savedName}」已保存，但验证请求被拒绝：${messageOf(error)}。请核对配置后点击「验证连接」重新验证。`,
        );
      } else {
        // 操作编号即本次请求编号：受理结果不明时保留原号并按原号只读核对，不提示换号重发
        showToast(
          'warning',
          `服务端配置「${savedName}」已保存，但验证受理结果未确认：${messageOf(error)}。正在按原请求编号核对验证回执，请先查看核对结果。`,
        );
        void start(verifyRecord);
      }
    }
  };

  const handleControl = async (tunnel: TunnelItem, action: 'enable' | 'disable' | 'delete') => {
    if (busy || acting !== null) {
      return;
    }
    if ((tunnel.revision ?? '').trim() === '') {
      setActionError('这条隧道缺少修订号，请刷新列表后再操作。');
      reloadTunnels();
      return;
    }
    const verb = action === 'enable' ? '开启' : action === 'disable' ? '关闭' : '删除';
    const requestId = newRequestId();
    setActing({ tunnelId: tunnel.id, action });
    setActionError(null);
    try {
      const operation = await tunnelsApi.control(tunnel.id, {
        requestId,
        action,
        expectedRevision: (tunnel.revision ?? '').trim(),
      });
      setActing(null);
      const record: TrackedOp = {
        operationId: operation.id,
        origin: 'global',
        kind: 'toggle',
        label: `${verb}隧道（${tunnel.instanceName}）`,
        requestId,
        nodeId: tunnel.nodeId,
        instanceId: tunnel.instanceId,
        tunnelId: tunnel.id,
        startedAt: Date.now(),
      };
      void start(record, operation);
    } catch (error: unknown) {
      setActing(null);
      reportSubmitFailure(`${verb}隧道请求`, error, '');
      reloadTunnels();
      if (tunnel.nodeId === optionsNodeId) {
        reloadOptions();
      }
    }
  };

  const handleToggle = async (tunnel: TunnelItem, enabled: boolean) => {
    await handleControl(tunnel, enabled ? 'enable' : 'disable');
  };

  const handleDelete = async (tunnel: TunnelItem) => {
    await handleControl(tunnel, 'delete');
  };

  /* ---------- 节点选择 ---------- */

  const nodeBar = (
    <section className={`${pageStyles.surfaceCard} ${styles.nodeBar}`} aria-label="内网穿透目标节点">
      <div className={styles.nodeBarMain}>
        <span className={styles.nodeBarIcon} aria-hidden="true">
          <IconLink />
        </span>
        <div className={styles.nodeBarText}>
          {bound ? (
            <>
              <div className={styles.nodeBarTitleRow}>
                <h2 className={styles.nodeBarTitle}>目标节点</h2>
                {selectedNode === undefined ? null : (
                  <Tag
                    size="small"
                    type="light"
                    color={nodeStatusMeta(selectedNode.status).tone}
                  >
                    {nodeStatusMeta(selectedNode.status).label}
                  </Tag>
                )}
                <span className={styles.nodeSource}>{targetSourceLabel(target.source)}</span>
              </div>
              <p className={styles.nodeBarLine}>
                <strong>{target.node?.name ?? (effectiveNodeId || '未确定')}</strong>
                {effectiveNodeId === '' ? null : (
                  <code className={`${styles.mono} ${styles.monoInline}`}>{effectiveNodeId}</code>
                )}
              </p>
              {targetMissing ? (
                <p className={styles.nodeBarWarn} role="alert">
                  原目标节点已不在登记名册中或临时预览目标已撤销。页面不会自动改用其他节点；请恢复节点登记或在节点管理中重新确认目标后再试。
                </p>
              ) : null}
            </>
          ) : (
            <>
              <div className={styles.nodeBarTitleRow}>
                <label className={styles.nodeBarTitle} htmlFor="tunnel-node-select">
                  要维护的节点
                </label>
                <span className={styles.nodeSource}>多节点（逐项选择）</span>
              </div>
              <Select
                id="tunnel-node-select"
                value={manualNodeId === '' ? undefined : manualNodeId}
                placeholder="选择节点后读取客户端与 Frps 配置"
                optionList={nodes.map((node) => ({
                  value: node.id,
                  label: `${node.name}（${nodeStatusMeta(node.status).label}）`,
                }))}
                filter
                style={{ width: '100%', maxWidth: 420 }}
                loading={nodesPhase === 'loading'}
                onChange={(value) => setManualNodeId(String(value))}
                aria-label="要维护的节点"
              />
              {manualNodeId === '' ? (
                <p className={styles.nodeBarHint}>
                  多节点模式需要先明确选择节点；不会自动套用其他节点的 Frpc 客户端或 Frps 服务端配置。
                </p>
              ) : null}
              {manualNodeMissing ? (
                <p className={styles.nodeBarWarn} role="alert">
                  所选节点已不在登记名册中，请重新选择节点并刷新。
                </p>
              ) : null}
              {selectedNode !== undefined && selectedNode.status !== 'online' ? (
                <p className={styles.nodeBarHint}>
                  节点「{selectedNode.name}」当前为{nodeStatusMeta(selectedNode.status).label}，读取结果可能为最近一次核对，写操作以节点回执为准。
                </p>
              ) : null}
            </>
          )}
        </div>
      </div>
    </section>
  );

  /* ---------- 节点名册 / 读取出错 ---------- */

  const nodeName = selectedNode?.name;
  const optionsReady = optionsRes.phase === 'ready' && options !== undefined;
  const optionsIssue = (options?.issue ?? '').trim();
  const optionsError = optionsRes.phase === 'error' ? optionsRes.error ?? '读取节点选项失败。' : '';
  const optionsUsable =
    options !== undefined && optionsIssue === '' && optionsRes.phase !== 'error';
  const client = options?.client;
  const targets = options?.targets ?? [];
  const programUnavailable = clientProgramUnavailable(client);
  const targetBlockedReason = programUnavailable
    ? 'Frpc 已登记但程序缺失或摘要不符，当前不能验证或添加 Frps 服务端；请先关闭该节点上的映射，再卸载并重新安装 Frpc。'
    : undefined;
  const optionsUnhealthyReason =
    options !== undefined && !optionsUsable
      ? '节点选项当前不可用或最近一次刷新失败，暂不能新增、编辑或验证 Frps 配置。正在编辑的内容会保留，请重新读取节点选项后再继续。'
      : undefined;
  const tunnelsFresh = tunnelsRes.phase === 'ready' && tunnelsRes.data !== undefined;
  const needOnboarding =
    tunnelsFresh &&
    optionsReady &&
    client !== undefined &&
    !programUnavailable &&
    tunnels.length === 0 &&
    (client.installed !== true || targets.length === 0);
  const onboardingStep = client?.installed === true && !programUnavailable ? 1 : 0;
  const panelBusy = busy || optionsRes.phase === 'loading' || clientSubmitting !== null;
  const frpAvailable = options !== undefined && options.providers.some((item) => item.providerId === 'frp');
  const canAddTarget = frpAvailable;
  const waitingTunnels = tunnelsRes.data === undefined && tunnelsRes.phase === 'loading';
  const decidingOnboarding =
    tunnelsFresh &&
    tunnels.length === 0 &&
    optionsNodeId !== '' &&
    optionsRes.phase === 'loading' &&
    options === undefined &&
    !targetMissing &&
    !manualNodeMissing;

  const receipts = (
    <OperationReceipts
      entries={entries}
      onRecheck={(operationId) => void recheck(operationId)}
      onDismiss={dismiss}
    />
  );

  const optionsIssueNotice = (title: string, description: string) => (
    <div className={styles.noticeBlock}>
      <InlineNotice type="warning" title={title} description={description} />
      <Button size="small" onClick={reloadOptions} loading={optionsRes.phase === 'loading'}>
        重试读取节点选项
      </Button>
    </div>
  );

  const loadingCard = (
    <div
      className={`${pageStyles.surfaceCard} ${styles.loadingCard}`}
      role="status"
      aria-busy="true"
      aria-live="polite"
    >
      <Skeleton placeholder={<Skeleton.Title style={{ width: 220 }} />} loading />
      <Skeleton placeholder={<Skeleton.Paragraph rows={4} />} loading />
      <span className={styles.srOnly}>正在读取内网穿透状态</span>
    </div>
  );

  const noNodes =
    nodes.length === 0 && nodesPhase === 'ready' ? (
      <div className={`${pageStyles.surfaceCard} ${styles.emptyCard}`}>
        <Empty title="还没有登记节点" description="内网穿透按节点安装 Frpc 客户端并读取 Frps 配置，请先登记节点后再设置。" />
        <Button theme="solid" type="primary" onClick={() => onNavigate('nodes')}>
          前往节点管理
        </Button>
      </div>
    ) : null;

  const nodesUnavailable = nodes.length === 0 && nodesPhase === 'error';

  return (
    <div className={pageStyles.page}>
      <PageHeader
        title="内网穿透"
        description="通过节点上的 FRP 客户端，把游戏实例的本机端口映射到自备 Frps 的公网地址；在本页维护客户端、服务端配置与全部已创建的映射。"
        help="首次使用按节点引导安装 Frpc 并填写、验证 Frps；已有配置后直接显示维护区与列表。隧道只发布映射，不修改游戏配置、Docker 端口或防火墙。"
        actions={
          <Button icon={<IconRefresh />} loading={refreshing} onClick={refreshAll}>
            刷新状态
          </Button>
        }
      />

      {toast === null ? null : (
        <ToastNotice
          key={toast.key}
          type={toast.type}
          theme="light"
          description={toast.text}
          onClose={() => setToast(null)}
        />
      )}

      {actionError === null ? null : (
        <InlineNotice
          type="danger"
          title="内网穿透操作未完成"
          description={actionError}
          onClose={() => setActionError(null)}
        />
      )}

      {entered ? (
        <div className={styles.workspaceBar}>
          <Button theme="borderless" icon={<IconChevronLeft />} onClick={() => setEntered(false)}>
            返回穿透类型
          </Button>
        </div>
      ) : (
        <section className={styles.typeSection} aria-labelledby="tunnel-type-list-title">
          <div className={styles.typeListHead}>
            <h2 className={styles.listTitle} id="tunnel-type-list-title">
              穿透类型
            </h2>
            <p className={styles.metaText}>
              选择要配置的穿透服务。点击类型卡片后再按节点读取或引导安装客户端、配置服务端，并查看已创建的映射。
            </p>
          </div>
          <ul className={styles.typeList}>
            <li>
              <button
                type="button"
                className={styles.typeCard}
                aria-label="FRP 内网穿透，进入设置"
                onClick={() => setEntered(true)}
              >
                <span className={styles.typeCardIcon} aria-hidden="true">
                  <IconGlobe />
                </span>
                <span className={styles.typeCardBody}>
                  <span className={styles.typeCardTitleRow}>
                    <span className={styles.typeCardTitle}>FRP 内网穿透</span>
                    <Tag size="small" type="ghost" color="blue">
                      TCP / UDP
                    </Tag>
                    <Tag size="small" type="ghost" color="grey">
                      自备 Frps
                    </Tag>
                  </span>
                  <span className={styles.typeCardDesc}>
                    在节点上安装并维护受管 Frpc 客户端，连接你自备的 Frps 服务端，把游戏实例的本机端口发布到公网地址。进入后按节点完成首次安装、服务端验证，并查看全部已创建的映射。
                  </span>
                </span>
                <span className={styles.typeCardArrow} aria-hidden="true">
                  <IconChevronRight />
                </span>
              </button>
            </li>
          </ul>
        </section>
      )}

      {entered && viewPhase === 'error' && nodes.length === 0 ? (
        <InlineNotice
          type="danger"
          title="节点模式读取失败"
          description={`读取节点模式失败：${viewError ?? '原因未给出'}。无法确定可配置的节点，请重试刷新。`}
        />
      ) : null}

      {entered && nodesUnavailable ? (
        <div className={`${pageStyles.surfaceCard} ${styles.errorCard}`}>
          <InlineNotice
            type="danger"
            title="节点名册读取失败"
            description={`读取节点名册失败：${nodesError ?? '原因未给出'}。`}
          />
          <Button onClick={refreshNodeMode}>重试读取节点</Button>
        </div>
      ) : null}

      {entered ? noNodes : null}

      {entered && nodes.length > 0 ? (
        <>
          {nodesPhase === 'error' ? (
            <InlineNotice
              type="warning"
              title="节点名册最近一次刷新失败"
              description={`${nodesError ?? '原因未给出'}。当前显示上次读取的节点；请刷新后再确认目标节点状态。`}
            />
          ) : null}

          {nodeBar}

          {targetMissing || manualNodeMissing ? (
            <InlineNotice
              type="warning"
              title="目标节点不可用"
              description="当前没有可用的目标节点，未读取客户端与 Frps 配置。页面不会自动切换节点，请按上方提示重新确认目标。"
            />
          ) : null}

          {!targetMissing && !manualNodeMissing && optionsNodeId === '' && !needOnboarding && tunnels.length > 0 ? (
            <InlineNotice
              type="info"
              title="选择节点后可维护 Frpc 与 Frps"
              description="下方隧道列表汇总全部来源节点的记录，不依赖上方所选节点。"
            />
          ) : null}

          {waitingTunnels || decidingOnboarding ? loadingCard : null}

          {!waitingTunnels && !decidingOnboarding && needOnboarding ? (
            <>
              <nav className={`${pageStyles.surfaceCard} ${styles.stepsCard}`} aria-label="内网穿透首次设置步骤">
                <Steps
                  type="basic"
                  size="small"
                  current={onboardingStep}
                  className={styles.stepsBar}
                  aria-label="首次设置步骤进度"
                >
                  <Steps.Step
                    title="安装 Frpc 客户端"
                    description={client?.installed === true ? '已安装' : '在节点下载并安装官方稳定版'}
                    status={onboardingStep > 0 ? 'finish' : 'process'}
                  />
                  <Steps.Step
                    title="添加并验证 Frps 服务端"
                    description={targets.length > 0 ? `已有 ${targets.length} 个配置` : '填写自备 Frps 连接信息'}
                    status={onboardingStep === 1 ? 'process' : 'wait'}
                  />
                </Steps>
              </nav>

              {optionsError !== '' ? (
                <div className={styles.noticeBlock}>
                  <InlineNotice
                    type="danger"
                    title="节点选项读取失败"
                    description={`${optionsError} 无法确认客户端与服务端状态，请重试。`}
                  />
                  <Button size="small" onClick={reloadOptions} loading={optionsRes.phase === 'loading'}>
                    重试读取节点选项
                  </Button>
                </div>
              ) : null}
              {optionsIssue !== '' ? optionsIssueNotice('节点选项读取未完成', `${optionsIssue} 请重试读取后再继续。`) : null}

              {optionsRes.phase === 'ready' && optionsIssue === '' && optionsError === '' && onboardingStep === 0 && client !== undefined ? (
                <section className={pageStyles.surfaceCard} aria-labelledby="tunnel-onboard-client-title">
                  <header className={styles.stageHead}>
                    <h2 className={styles.stageTitle} id="tunnel-onboard-client-title">
                      第 1 步：下载并安装 Frpc 客户端
                    </h2>
                    <p className={styles.metaText}>
                      在节点「{nodeName ?? optionsNodeId}」安装官方最新稳定版 Frpc。安装只下载并放置由插件管理的客户端程序，不会启动已关闭的隧道或改动游戏实例；进度与结果按原操作编号显示在下方。
                    </p>
                  </header>
                  <ClientPanel
                    providerId={client.providerId || 'frp'}
                    client={client}
                    busy={panelBusy}
                    submitting={clientSubmitting}
                    tunnels={tunnels}
                    nodeId={optionsNodeId}
                    nodeName={nodeName}
                    onboarding
                    onAction={(action) => void handleClientAction(action)}
                  />
                </section>
              ) : null}

              {optionsRes.phase === 'ready' && optionsIssue === '' && optionsError === '' && onboardingStep === 1 && options !== undefined ? (
                <section className={pageStyles.surfaceCard} aria-labelledby="tunnel-onboard-target-title">
                  <header className={styles.stageHead}>
                    <h2 className={styles.stageTitle} id="tunnel-onboard-target-title">
                      第 2 步：添加并验证 Frps 服务端
                    </h2>
                    <p className={styles.metaText}>
                      填写你自备的 Frps 连接信息；保存成功后页面会自动提交连接验证，结果写入下方服务端列表，随后进入隧道列表。凭据只随本次保存提交，不会回显。
                    </p>
                  </header>
                  <TargetPanel
                    key={optionsNodeId}
                    nodeId={optionsNodeId}
                    nodeName={nodeName}
                    providerId="frp"
                    options={options}
                    busy={panelBusy}
                    verifyingTargetId={verifyingTargetId}
                    openFormInitially={targets.length === 0}
                    canAdd={canAddTarget}
                    disabledReason={targetBlockedReason}
                    onRetry={reloadOptions}
                    onVerify={handleVerify}
                    onSave={handleSaveTarget}
                  />
                </section>
              ) : null}

              {optionsRes.phase === 'loading' && options === undefined ? loadingCard : null}
              {optionsRes.phase === 'ready' && options !== undefined && client === undefined ? (
                <div className={styles.noticeBlock}>
                  <InlineNotice
                    type="warning"
                    title="客户端状态未返回"
                    description={
                      optionsIssue !== ''
                        ? `${optionsIssue} 请重试读取节点选项。`
                        : '节点没有返回 Frpc 客户端状态，无法判断是否需要安装；请重试读取。'
                    }
                  />
                  <Button size="small" onClick={reloadOptions}>
                    重试读取节点选项
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}

          {!waitingTunnels && !decidingOnboarding && !needOnboarding ? (
            <>
              {!targetMissing && !manualNodeMissing && optionsNodeId !== '' ? (
                <>
                  {optionsRes.phase === 'error' ? (
                    <div className={styles.noticeBlock}>
                      <InlineNotice
                        type={options !== undefined ? 'warning' : 'danger'}
                        title={options !== undefined ? '节点选项最近一次刷新失败，以下为上次读取结果' : '节点选项读取失败'}
                        description={`${optionsError} 客户端维护与新增服务端需要最新选项，请重试。`}
                      />
                      <Button size="small" onClick={reloadOptions}>
                        重试读取节点选项
                      </Button>
                    </div>
                  ) : null}
                  {optionsIssue !== '' ? optionsIssueNotice('节点选项读取未完成', `${optionsIssue} 请重试读取后再维护客户端或服务端。`) : null}
                </>
              ) : null}

              <section className={`${pageStyles.surfaceCard} ${styles.serviceCard}`} aria-labelledby="tunnel-service-title">
                <div className={styles.serviceHead}>
                  <div className={styles.serviceHeadText}>
                    <h2 className={styles.serviceTitle} id="tunnel-service-title">
                      FRP 内网穿透
                    </h2>
                    <p className={styles.metaText}>
                      独立纵向排列：节点运行受管 Frpc 客户端，连接你自备的 Frps 服务端；在实例详情的「内网穿透」入口为实例添加映射。
                    </p>
                  </div>
                </div>

                {optionsNodeId === '' ? (
                  <p className={styles.pickNodeHint}>
                    {bound || manualNodeId !== ''
                      ? '目标节点不可用，未读取客户端与 Frps 配置。'
                      : '选择节点后可查看并维护该节点的 Frpc 客户端与 Frps 服务端配置。'}
                  </p>
                ) : optionsRes.phase === 'loading' && options === undefined ? (
                  <div className={styles.loadingBox} aria-busy="true" role="status">
                    <Skeleton placeholder={<Skeleton.Paragraph rows={3} />} loading />
                    <span className={styles.srOnly}>正在读取节点上的 Frpc 客户端与 Frps 配置</span>
                  </div>
                ) : options === undefined ? (
                  <p className={styles.pickNodeHint}>
                    节点选项当前不可用，未展示客户端与 Frps 服务端配置；请按上方提示重试读取。
                  </p>
                ) : (
                  <>
                    {!optionsUsable ? null : client === undefined ? (
                      <InlineNotice
                        type="warning"
                        title="客户端状态未返回"
                        description="节点没有返回 Frpc 客户端状态，暂不能展示安装/更新/卸载动作；请重试读取节点选项。"
                      />
                    ) : (
                      <ClientPanel
                        providerId={client.providerId || 'frp'}
                        client={client}
                        busy={panelBusy}
                        submitting={clientSubmitting}
                        tunnels={tunnels}
                        nodeId={optionsNodeId}
                        nodeName={nodeName}
                        onAction={(action) => void handleClientAction(action)}
                      />
                    )}
                    <TargetPanel
                      key={optionsNodeId}
                      nodeId={optionsNodeId}
                      nodeName={nodeName}
                      providerId="frp"
                      options={options}
                      busy={panelBusy}
                      verifyingTargetId={verifyingTargetId}
                      openFormInitially={false}
                      canAdd={canAddTarget}
                      disabledReason={targetBlockedReason ?? optionsUnhealthyReason}
                      onRetry={reloadOptions}
                      onVerify={handleVerify}
                      onSave={handleSaveTarget}
                    />
                  </>
                )}
              </section>

              <section className={styles.listSection} aria-labelledby="tunnel-list-title">
                <div className={styles.listHead}>
                  <div>
                    <h2 className={styles.listTitle} id="tunnel-list-title">
                      已创建的隧道
                    </h2>
                    <p className={styles.metaText}>
                      每行一张卡片，显示绑定实例、节点、服务端、协议、本机目标与公网端点。公网端点只在节点核对为在线且返回地址时显示；开关、删除按单条提交，结果以原操作回执与刷新后的列表为准。
                    </p>
                  </div>
                  <span className={styles.listCount}>共 {tunnels.length} 条</span>
                </div>

                {tunnelsRes.data === undefined && tunnelsRes.phase === 'loading' ? (
                  <div className={styles.loadingBox} aria-busy="true" role="status">
                    <Skeleton placeholder={<Skeleton.Paragraph rows={3} />} loading />
                    <span className={styles.srOnly}>正在读取隧道列表</span>
                  </div>
                ) : tunnelsRes.data === undefined && tunnelsRes.phase === 'error' ? (
                  <div className={styles.errorBox}>
                    <InlineNotice
                      type="danger"
                      title="隧道列表读取失败"
                      description={`读取全局隧道列表失败：${tunnelsRes.error ?? '原因未给出'}。`}
                    />
                    <Button onClick={refreshAll}>重试</Button>
                  </div>
                ) : tunnels.length === 0 ? (
                  <div className={styles.emptyBox}>
                    <Empty
                      title="还没有隧道"
                      description="请进入一个游戏实例的详情页，在侧栏「内网穿透」中创建第一条映射；创建后会出现在这里。"
                    />
                  </div>
                ) : (
                  <TunnelList
                    tunnels={tunnels}
                    busy={busy}
                    acting={acting}
                    nodeLabel={(nodeId) => nodes.find((node) => node.id === nodeId)?.name ?? nodeId}
                    onOpenInstance={onOpenInstance}
                    onToggle={handleToggle}
                    onDelete={handleDelete}
                  />
                )}
              </section>
            </>
          ) : null}

          {receipts}
        </>
      ) : null}
    </div>
  );
}
