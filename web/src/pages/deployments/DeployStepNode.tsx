import type { ReactNode } from 'react';
import { Button, Empty, Radio, RadioGroup, Skeleton, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconArrowLeft, IconArrowRight, IconCommentStroked, IconRefresh, IconServer } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { StatusDot } from '../../components/StatusDot';
import type { NodeRecord } from '../../api/nodes';
import type { SteamDeploymentCatalog, SteamOperation } from '../../api/gameDeployments';
import type { InstanceNodeOptions } from '../../api/instances';
import { formatChinaTimestamp, nodeChoiceMeta } from '../instances/model';
import type { PanelRoute } from '../../routes';
import type { NodeResourcePhase } from './useNodeDeployData';
import { NodeWorkspace } from './NodeWorkspace';
import { environmentCheckView } from './model';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

export interface DeployStepNodeProps {
  nodes: NodeRecord[];
  nodesPhase: 'loading' | 'ready' | 'error';
  nodesError?: string;
  selectedNodeId: string;
  selectedNode?: NodeRecord;
  canNext: boolean;
  onSelectNode: (nodeId: string) => void;
  onReloadNodes: () => void;
  onBack: () => void;
  onNext: () => void;
  /** 选中节点后的环境面板；传入时不再渲染 Steam 环境检测，避免另一种部署触发 Steam 探测 */
  environment?: ReactNode;
  subtitle?: string;
  stepText?: string;
  nextLabel?: string;
  readyHint?: string;
  blockedHint?: string;
  catalog?: SteamDeploymentCatalog;
  catalogPhase?: NodeResourcePhase;
  catalogError?: string;
  options?: InstanceNodeOptions;
  steamSupported?: boolean;
  typesLoading?: boolean;
  /** 生效的 Linux 原生模式（节点返回或本次确认）；用于当前节点的探测与环境面板 */
  runtime?: 'native';
  onResetRuntime?: () => void;
  onReloadCatalog?: () => void;
  onNavigate?: (route: PanelRoute) => void;
  /** 前往当前节点的环境管理安装或核验镜像 */
  onOpenEnvironment: (nodeId: string) => void;
  onNotice?: (tone: 'success' | 'warning' | 'danger' | 'info', text: string) => void;
  onProbeSubmitted?: (operation: SteamOperation) => void;
  /** 提交前核对节点模式/目标上下文（仅新的探测提交） */
  onBeforeProbe?: () => Promise<{ ok: boolean; reason?: string }>;
  /**
   * 多节点：放在「下一步」左边的「交给 AI 部署」；明确目标节点缺失时禁用。
   * 不经过环境就绪门槛，环境结论由页面交给助手复核。
   */
  aiHandoff?: {
    onClick: () => void;
    disabled: boolean;
    reason?: string;
  };
}

/**
 * 引导第二步：选择目标节点并执行环境检测。
 * 切换节点立即重建环境面板，旧节点结果绝不冒充新节点；仅当环境检测就绪后允许进入下一步。
 * Steam 与 Minecraft 共用节点卡片与门控，环境内容由调用方组合。
 */
export function DeployStepNode({
  nodes,
  nodesPhase,
  nodesError,
  selectedNodeId,
  selectedNode,
  canNext,
  onSelectNode,
  onReloadNodes,
  onBack,
  onNext,
  environment,
  subtitle,
  stepText,
  nextLabel,
  readyHint,
  blockedHint,
  catalog,
  catalogPhase = 'idle',
  catalogError,
  options,
  steamSupported = false,
  typesLoading = false,
  runtime,
  onResetRuntime,
  onReloadCatalog,
  onNavigate,
  onOpenEnvironment,
  onNotice,
  onProbeSubmitted,
  onBeforeProbe,
  aiHandoff,
}: DeployStepNodeProps) {
  const envView = environmentCheckView(catalog, catalogPhase, catalogError);
  const hint =
    selectedNode === undefined
      ? '请先选择目标节点'
      : canNext
        ? (readyHint ?? '环境检测已就绪，可继续选择 Steam 账户')
        : (blockedHint ?? `${envView.headline}，需检测就绪后才可进入下一步`);

  return (
    <section className={`${pageStyles.surfaceCard} ${styles.stepStage}`} aria-labelledby="deploy-step-node-title">
      <div className={styles.stepHeader}>
        <div className={styles.stepHeaderMain}>
          <h2 id="deploy-step-node-title" className={styles.stepTitle}>
            选择目标节点与环境检测
          </h2>
          <p className={styles.stepSubtitle}>
            {subtitle ??
              '环境、目录、Steam 账号与游戏均绑定所选节点；选定后检测节点环境。'}
          </p>
        </div>
        <div className={pageStyles.actions}>
          <Button
            size="small"
            icon={<IconRefresh />}
            loading={nodesPhase === 'loading'}
            onClick={onReloadNodes}
          >
            刷新节点
          </Button>
          <Tag size="small" type="light" color="blue">
            {stepText ?? '第 2 步 / 共 4 步'}
          </Tag>
        </div>
      </div>

      {nodesError === undefined ? null : (
        <div className={styles.noticeStack}>
          <InlineNotice
            type="danger"
            title="读取节点名册失败"
            description={`${nodesError}；节点列表不可用时不展示任何可部署项，可重试。`}
          />
          <div className={pageStyles.actions}>
            <Button size="small" onClick={onReloadNodes}>
              重试读取节点
            </Button>
          </div>
        </div>
      )}

      {nodesPhase === 'loading' && nodes.length === 0 && nodesError === undefined ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
        </div>
      ) : null}

      {nodesPhase !== 'loading' && nodes.length === 0 && nodesError === undefined ? (
        <Empty
          title="还没有可选择的节点"
          description="先在「节点管理」登记节点并恢复连接，再回到本页继续部署。"
        >
          <Button type="primary" theme="solid" onClick={() => onNavigate?.('nodes')}>
            前往节点管理
          </Button>
        </Empty>
      ) : null}

      {nodes.length === 0 ? null : (
        <RadioGroup
          type="card"
          className={styles.nodeGrid}
          value={selectedNodeId}
          aria-label="选择游戏部署的目标节点"
          onChange={(event) => onSelectNode(String(event.target.value ?? ''))}
        >
          {nodes.map((node) => {
            const meta = nodeChoiceMeta(node);
            const osText =
              node.os === undefined || node.os === ''
                ? '未报告系统'
                : node.arch === undefined || node.arch === ''
                  ? node.os
                  : `${node.os} / ${node.arch}`;
            return (
              <Radio
                key={node.id}
                value={node.id}
                disabled={!meta.selectable}
                style={{ width: '100%' }}
              >
                <div className={styles.nodeCardBody}>
                  <span className={styles.nodeCardTitle}>
                    <StatusDot tone={meta.tone} pulse={meta.tone === 'green'} />
                    <span className={styles.nodeCardName}>{node.name}</span>
                    <Tag size="small" type="light" color={meta.tone}>
                      {meta.label}
                    </Tag>
                  </span>
                  <span className={styles.nodeCardMeta}>
                    <span className={pageStyles.mono}>{osText}</span>
                    {node.agentVersion === undefined || node.agentVersion === ''
                      ? ''
                      : ` · Agent ${node.agentVersion}`}
                  </span>
                  {node.lastSeenAt === undefined ? null : (
                    <span className={styles.nodeCardMeta}>
                      最后观测 {formatChinaTimestamp(node.lastSeenAt)}
                    </span>
                  )}
                  {meta.selectable ? null : (
                    <span className={styles.nodeCardReason}>{meta.reason}</span>
                  )}
                </div>
              </Radio>
            );
          })}
        </RadioGroup>
      )}

      {selectedNodeId !== '' && selectedNode === undefined && nodesPhase !== 'loading' ? (
        <InlineNotice
          type="warning"
          description="所选节点已不在当前名册；请重新选择目标节点，旧节点的环境结果已清除。"
        />
      ) : null}

      {selectedNode === undefined ? (
        <div className={styles.envPlaceholder} aria-live="polite">
          <span className={styles.envPlaceholderIcon} aria-hidden="true">
            <IconServer size="large" />
          </span>
          <div className={styles.envPlaceholderBody}>
            <strong className={styles.envPlaceholderTitle}>环境检测：等待选择节点</strong>
            <p className={styles.envPlaceholderDesc}>
              在上方选择一个在线节点后，将自动检测该节点的平台架构、运行环境与目录起点。
            </p>
          </div>
        </div>
      ) : environment !== undefined ? (
        <div key={selectedNode.id}>{environment}</div>
      ) : (
        <NodeWorkspace
          key={selectedNode.id}
          node={selectedNode}
          catalog={catalog}
          catalogPhase={catalogPhase}
          catalogError={catalogError}
          options={options}
          steamSupported={steamSupported}
          typesLoading={typesLoading}
          runtime={runtime}
          onReload={onReloadCatalog ?? (() => undefined)}
          onResetRuntime={onResetRuntime}
          onNavigate={onNavigate ?? (() => undefined)}
          onOpenEnvironment={onOpenEnvironment}
          onNotice={onNotice ?? (() => undefined)}
          onProbeSubmitted={onProbeSubmitted ?? (() => undefined)}
          onBeforeSubmit={onBeforeProbe}
        />
      )}

      <div className={styles.stepFooter}>
        <Button icon={<IconArrowLeft />} onClick={onBack}>
          上一步：部署类型
        </Button>
        <div className={styles.stepFooterRight}>
          <span className={styles.stepFooterHint}>{hint}</span>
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
            {nextLabel ?? '下一步：选择 Steam 账户'}
          </Button>
        </div>
      </div>
    </section>
  );
}
