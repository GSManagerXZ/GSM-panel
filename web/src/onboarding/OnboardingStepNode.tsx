import { Button, Select, Skeleton, Tag } from '@douyinfe/semi-ui';
import {
  IconAlertTriangle,
  IconCheckCircleStroked,
  IconComponent,
  IconPlus,
  IconRefresh,
  IconServer,
  IconWrench,
} from '@douyinfe/semi-icons';
import type { NodeRecord } from '../api/nodes';
import { InlineNotice } from '../components/InlineNotice';
import { StatusDot } from '../components/StatusDot';
import { locationText, nodeStatusMeta } from '../pages/nodes/model';
import type { PanelRoute } from '../routes';
import type {
  NodePluginCapabilityReport,
  PluginCategory,
  PluginInspection,
  PluginStatusKind,
} from './model';
import styles from './onboarding.module.css';

interface OnboardingStepNodeProps {
  nodes: NodeRecord[];
  nodesLoading: boolean;
  nodesError?: string;
  activeNodeId: string;
  activeNode?: NodeRecord;
  pluginLoading: boolean;
  pluginError?: string;
  pluginReport?: NodePluginCapabilityReport;
  /** 用户点击「下一步」被阻断时设为 true，着重强调停止与指引区 */
  stopEmphasized: boolean;
  isPreview: boolean;
  onSelectNodeId: (nodeId: string) => void;
  onOpenAddNode: () => void;
  onRefreshNodes: () => void;
  onRefreshPlugins: () => void;
  onNavigate: (route: PanelRoute) => void;
  onOpenNodeDetail: (nodeId: string) => void;
  onFinishWithoutDeploy: () => void;
}

const CATEGORY_ORDER: readonly { key: PluginCategory; title: string }[] = [
  { key: 'deployment', title: '游戏部署插件（决定后续引导可部署的游戏类型）' },
  { key: 'environment', title: '运行环境与联网插件（决定可安装的 JDK / Docker 镜像能力）' },
  { key: 'runtime', title: '基础运行与管理插件' },
];

function pluginTagMeta(status: PluginStatusKind): {
  label: string;
  color: 'green' | 'amber' | 'red' | 'blue' | 'grey';
} {
  switch (status) {
    case 'ready':
      return { label: '已就绪', color: 'green' };
    case 'disabled':
      return { label: '已安装未启用', color: 'amber' };
    case 'candidate':
      return { label: '有离线候选包', color: 'blue' };
    case 'notReady':
      return { label: '未就绪', color: 'amber' };
    case 'problem':
      return { label: '异常', color: 'red' };
    default:
      return { label: '未安装', color: 'grey' };
  }
}

/**
 * 步骤 2：接入节点并检测节点实际安装的插件能力。
 * - 尚无节点时展示常驻新手接入卡片，点击添加节点不会让本引导消失；
 * - 已有节点时自动拉取插件能力清单；若未安装或未就绪对应游戏部署插件，
 *   点击下一步会明确停止推进并给出针对每个缺失/停用插件的安装启用指引。
 */
export function OnboardingStepNode({
  nodes,
  nodesLoading,
  nodesError,
  activeNodeId,
  activeNode,
  pluginLoading,
  pluginError,
  pluginReport,
  stopEmphasized,
  isPreview,
  onSelectNodeId,
  onOpenAddNode,
  onRefreshNodes,
  onRefreshPlugins,
  onNavigate,
  onOpenNodeDetail,
  onFinishWithoutDeploy,
}: OnboardingStepNodeProps) {
  const activeStatus = activeNode === undefined ? undefined : nodeStatusMeta(activeNode.status);
  const nodeOnline = activeNode?.status === 'online';

  const pluginsByCategory = (category: PluginCategory): PluginInspection[] =>
    (pluginReport?.plugins ?? []).filter((item) => item.category === category);

  return (
    <div className={styles.stepBody}>
      {nodesError === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取节点列表失败"
          description={`${nodesError}。请先刷新重试，确认面板后端状态正常。`}
        />
      )}

      {nodesLoading && nodes.length === 0 ? (
        <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
      ) : nodes.length === 0 ? (
        <section className={styles.emptyGuideCard} aria-label="添加首个 Agent 节点指引">
          <div className={styles.emptyGuideHead}>
            <span className={styles.overviewIconBox} aria-hidden="true">
              <IconServer size="large" />
            </span>
            <div>
              <h3 className={styles.emptyGuideTitle}>还没有添加游戏服务器节点</h3>
              <p className={styles.emptyGuideDesc}>
                面板本身只负责控制和调度，真正运行游戏与存放文件的是部署在目标服务器上的{' '}
                <strong>GSM-agent 节点</strong>。先完成第一台节点的登记，向导才能识别已装插件并继续下一步。
              </p>
            </div>
          </div>

          <ol className={styles.guideStepsList}>
            <li className={styles.guideStepsItem}>
              <span className={styles.roadmapIndex}>1</span>
              <span>
                在要开服的机器上运行 GSManager 统一安装入口（Windows 双击安装程序 / Linux 执行安装脚本），安装{' '}
                <strong>Agent</strong> 节点组件，并勾选您需要的游戏部署与环境插件。
              </span>
            </li>
            <li className={styles.guideStepsItem}>
              <span className={styles.roadmapIndex}>2</span>
              <span>
                安装完成后，记下安装入口输出的 <strong>接入地址</strong>（如{' '}
                <code className={styles.mono}>https://服务器IP:9443</code>）、<strong>接入令牌</strong> 和{' '}
                <strong>证书指纹（可选）</strong>。
              </span>
            </li>
            <li className={styles.guideStepsItem}>
              <span className={styles.roadmapIndex}>3</span>
              <span>
                点击下方「立即登记节点」填写接入信息；登记成功后本向导会自动刷新并开始识别节点插件。
              </span>
            </li>
          </ol>

          <div className={styles.overviewActions}>
            <Button
              type="primary"
              theme="solid"
              icon={<IconPlus />}
              onClick={onOpenAddNode}
            >
              立即登记节点
            </Button>
            <Button icon={<IconRefresh />} onClick={onRefreshNodes}>
              刷新节点状态
            </Button>
            <Button theme="borderless" onClick={() => onNavigate('nodes')}>
              前往节点管理页
            </Button>
          </div>
        </section>
      ) : (
        <>
          <div className={styles.nodeToolbar}>
            <div className={styles.nodeToolbarLeft}>
              <IconServer size="small" aria-hidden="true" />
              {nodes.length === 1 && activeNode !== undefined ? (
                <>
                  <strong>{activeNode.name}</strong>
                  <span className={`${styles.mono} ${styles.pluginId}`}>
                    {locationText(activeNode)}
                  </span>
                </>
              ) : (
                <Select
                  style={{ minWidth: 240 }}
                  value={activeNodeId}
                  aria-label="选择要配置的节点"
                  optionList={nodes.map((node) => ({
                    value: node.id,
                    label: `${node.name}（${nodeStatusMeta(node.status).label} · ${locationText(node)}）`,
                  }))}
                  onChange={(value) => {
                    if (typeof value === 'string') {
                      onSelectNodeId(value);
                    }
                  }}
                />
              )}
              {activeStatus === undefined ? null : (
                <Tag
                  size="small"
                  type="light"
                  color={activeStatus.tone}
                  prefixIcon={
                    <StatusDot
                      tone={activeStatus.tone}
                      pulse={activeNode?.status === 'online'}
                    />
                  }
                >
                  {activeStatus.label}
                </Tag>
              )}
            </div>

            <div className={styles.nodeToolbarRight}>
              <Button
                size="small"
                icon={<IconPlus />}
                onClick={onOpenAddNode}
              >
                添加新节点
              </Button>
              <Button
                size="small"
                icon={<IconRefresh />}
                loading={pluginLoading}
                onClick={onRefreshPlugins}
              >
                重新检测插件
              </Button>
            </div>
          </div>

          {activeNode !== undefined && !nodeOnline ? (
            <section className={styles.stopPanel} aria-label="节点当前不可用">
              <div className={styles.stopPanelHead}>
                <IconAlertTriangle size="large" className={styles.stopIcon} aria-hidden="true" />
                <div>
                  <h4 className={styles.stopTitle}>
                    节点「{activeNode.name}」当前为{activeStatus?.label ?? '不可用'}状态，无法检测插件能力
                  </h4>
                  <ul className={styles.stopReasons}>
                    <li>
                      {activeNode.status === 'maintenance'
                        ? '该节点在面板中处于维护下线状态，请先到节点管理恢复连接。'
                        : '请确认目标服务器上的 Agent 服务正在运行，且面板能连通该接入地址。'}
                    </li>
                    {activeNode.reason ? <li>节点最近报告原因：{activeNode.reason}</li> : null}
                  </ul>
                </div>
              </div>
              <div className={styles.overviewActions}>
                <Button
                  type="primary"
                  theme="solid"
                  onClick={() => onOpenNodeDetail(activeNode.id)}
                >
                  前往节点详情检查连接
                </Button>
                <Button icon={<IconRefresh />} onClick={onRefreshNodes}>
                  刷新连接状态
                </Button>
              </div>
            </section>
          ) : pluginLoading && pluginReport === undefined ? (
            <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
          ) : pluginError !== undefined && pluginReport === undefined ? (
            <InlineNotice
              type="danger"
              title="读取节点插件清单失败"
              description={`${pluginError}。暂无法确认已安装的插件能力，请点击「重新检测插件」重试。`}
            />
          ) : pluginReport !== undefined ? (
            <>
              {pluginReport.canProceedToEnvironment ? (
                <InlineNotice
                  type="success"
                  title="插件能力检测通过，可以继续安装对应运行环境"
                  description={`已识别可用游戏部署能力：${[
                    pluginReport.steam.ready ? 'Steam 游戏部署' : null,
                    pluginReport.minecraft.ready ? 'Minecraft Java 部署' : null,
                  ]
                    .filter((item): item is string => item !== null)
                    .join('、')}。点击右下角「下一步」将按这些插件列出可安装的运行环境。`}
                />
              ) : (
                <section
                  className={styles.stopPanel}
                  role="alert"
                  aria-label="缺少游戏部署插件，已停止后续引导"
                >
                  <div className={styles.stopPanelHead}>
                    <IconAlertTriangle size="large" className={styles.stopIcon} aria-hidden="true" />
                    <div>
                      <h4 className={styles.stopTitle}>
                        {stopEmphasized
                          ? `已停止推进：${pluginReport.stopHeadline ?? '当前节点暂未就绪游戏部署插件'}`
                          : (pluginReport.stopHeadline ?? '当前节点暂未就绪游戏部署插件')}
                      </h4>
                      <ul className={styles.stopReasons}>
                        {pluginReport.stopReasons.map((reason) => (
                          <li key={reason}>{reason}</li>
                        ))}
                      </ul>
                    </div>
                  </div>

                  {pluginReport.actionItems.length > 0 ? (
                    <div className={styles.actionItemsList}>
                      {pluginReport.actionItems.map((item) => (
                        <div key={item.pluginId} className={styles.actionItemRow}>
                          <div className={styles.actionItemText}>
                            <div className={styles.actionItemTitle}>
                              <span>{item.label}</span>
                              <Tag size="small" type="ghost" color="grey">
                                <span className={styles.mono}>{item.pluginId}</span>
                              </Tag>
                              <Tag
                                size="small"
                                type="light"
                                color={pluginTagMeta(item.status).color}
                              >
                                {pluginTagMeta(item.status).label}
                              </Tag>
                            </div>
                            <p className={styles.actionItemDesc}>{item.reason}</p>
                          </div>
                          <Button
                            size="small"
                            type="primary"
                            theme="light"
                            icon={<IconWrench />}
                            onClick={() => {
                              if (item.recommendedRoute === 'nodes' && activeNode !== undefined) {
                                onOpenNodeDetail(activeNode.id);
                              } else {
                                onNavigate(item.recommendedRoute);
                              }
                            }}
                          >
                            {item.recommendedActionLabel}
                          </Button>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  <div className={styles.overviewActions}>
                    <Button
                      type="primary"
                      theme="solid"
                      icon={<IconComponent />}
                      onClick={() => onNavigate('upgrade')}
                    >
                      前往「升级/安装插件」
                    </Button>
                    {activeNode === undefined ? null : (
                      <Button onClick={() => onOpenNodeDetail(activeNode.id)}>
                        查看该节点插件状态
                      </Button>
                    )}
                    <Button icon={<IconRefresh />} onClick={onRefreshPlugins}>
                      安装完成后重新检测
                    </Button>
                    {pluginReport.hasBasicRunner ? (
                      <Button theme="borderless" type="tertiary" onClick={onFinishWithoutDeploy}>
                        我只需手动创建实例，先结束向导
                      </Button>
                    ) : null}
                  </div>
                </section>
              )}

              <div className={styles.pluginGroupList}>
                {CATEGORY_ORDER.map((group) => {
                  const groupItems = pluginsByCategory(group.key);
                  if (groupItems.length === 0) {
                    return null;
                  }
                  return (
                    <div key={group.key} className={styles.pluginGroup}>
                      <div className={styles.pluginGroupTitle}>
                        <IconCheckCircleStroked size="extra-small" aria-hidden="true" />
                        <span>{group.title}</span>
                      </div>
                      <div className={styles.pluginGrid}>
                        {groupItems.map((item) => {
                          const meta = pluginTagMeta(item.status);
                          return (
                            <div
                              key={item.pluginId}
                              className={styles.pluginCard}
                              data-status={item.status}
                            >
                              <div className={styles.pluginCardHead}>
                                <span className={styles.pluginName}>{item.label}</span>
                                <Tag size="small" type="light" color={meta.color}>
                                  {meta.label}
                                </Tag>
                              </div>
                              <div className={`${styles.mono} ${styles.pluginId}`}>
                                {item.pluginId}
                                {item.version === undefined ? '' : ` · v${item.version}`}
                              </div>
                              <p className={styles.pluginDetail}>
                                {item.status === 'ready' ? item.summary : item.detail}
                              </p>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              {isPreview ? (
                <InlineNotice
                  type="info"
                  description="当前为 F12 控制台演示预览模式：如需切换到「全套插件」或「无节点」等场景，可在控制台运行 window.gsmOnboarding.preview('linux-full')。"
                />
              ) : null}
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
