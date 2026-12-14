import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Card, Descriptions, Empty, Radio, RadioGroup, Skeleton, Tag, Typography } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import { ToastNotice } from '../../components/ToastNotice';
import {
  IconArrowLeft,
  IconDelete,
  IconEdit,
  IconFolderOpen,
  IconLink,
  IconRefresh,
  IconUnlink,
} from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import { nodesApi, type NodeRecord, type NodePluginInventory } from '../../api/nodes';
import { useApiResource } from '../../hooks/useApiResource';
import { formatUtc, messageOf } from '../../lib/format';
import { ROUTE_TITLES } from '../../routes';
import { ConfirmDialog } from './ConfirmDialog';
import { NodeBasePathDialog } from '../instances/NodeBasePathDialog';
import { NodeFormDialog } from './NodeFormDialog';
import { PluginSection } from './PluginSection';
import { PortPoolSection } from './PortPoolSection';
import { FileDownloadLimitCard } from './FileDownloadLimitCard';
import { FileTransferProxyCard } from './FileTransferProxyCard';
import { StatusDot } from '../../components/StatusDot';
import { NodeResourceOverview } from '../../components/nodeResources/NodeResourceOverview';
import {
  apiVersionText,
  fingerprintText,
  generationText,
  isUncertainNodeStatus,
  isWindowsNodeOs,
  locationText,
  nodeStatusMeta,
  steamcmdDirectoryText,
  transportOf,
} from './model';
import styles from '../page.module.css';
import local from './nodes.module.css';

type Tone = 'success' | 'warning' | 'danger';

interface Notice {
  tone: Tone;
  text: string;
}

interface NodeDetailProps {
  nodeId: string;
  /** 名册里的快照，用于首屏立即显示，随后以最新读取为准 */
  initialNode: NodeRecord;
  /** 名册列表返回；单节点工作区没有可返回的名册，可不传 */
  onBack?: () => void;
  /** 名册需要同步（名称、状态、移除）时调用 */
  onChanged: () => void;
  onRemoved: (name: string) => void;
  onRemoveUncertain: (message: string) => void;
  /** 单节点工作区：同一页用标签切换「插件」与「节点设置」，不进入节点名册 */
  single?: boolean;
  initialTab?: NodeDetailTab;
  onOpenEnvironment?: (nodeId: string) => void;
}

export type NodeDetailTab = 'plugins' | 'resources' | 'settings';

/**
 * 节点详情：接入事实、维护下线/恢复、插件维护，以及该节点的文件传输代理与下载限速。
 * 详情不进入 URL；返回名册会重新读取状态。插件清单为空不代表节点离线。
 * 单节点模式（含临时预览）下同一页用标签切换插件区与节点设置，插件区为默认目标；
 * 文件传输设置与下载限速属于节点设置区，多节点从名册打开详情后同样在该区域维护，
 * 写入始终绑定本节点 ID。
 */
export function NodeDetail({
  nodeId,
  initialNode,
  onBack,
  onChanged,
  onRemoved,
  onRemoveUncertain,
  single = false,
  initialTab = 'plugins',
  onOpenEnvironment,
}: NodeDetailProps) {
  const loadNode = useCallback(() => nodesApi.get(nodeId), [nodeId]);
  const nodeResource = useApiResource(loadNode, nodeId);
  const node = nodeResource.data ?? initialNode;

  const loadInventory = useCallback(() => nodesApi.listPlugins(nodeId), [nodeId]);
  const inventoryResource = useApiResource(loadInventory, nodeId);
  const inventory: NodePluginInventory | undefined = inventoryResource.data;

  const [notice, setNotice] = useState<Notice | null>(null);
  const [editing, setEditing] = useState(false);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const [confirm, setConfirm] = useState<'disconnect' | 'remove' | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmFailure, setConfirmFailure] = useState<string | null>(null);
  const [tab, setTab] = useState<NodeDetailTab>(initialTab);
  /**
   * 文件传输设置与限速卡在单节点默认的插件标签下不初始化，首次打开「节点设置」后才挂载；
   * 之后切回插件只隐藏、不卸载，草稿与保存核对状态不会被标签切换清掉。
   * 多节点详情没有标签，进入即挂载。
   */
  const [settingsVisited, setSettingsVisited] = useState(!single || initialTab === 'settings');
  const [basePathOpen, setBasePathOpen] = useState(false);
  const headingRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!single || tab === 'settings') {
      setSettingsVisited(true);
    }
  }, [single, tab]);

  const refreshNode = nodeResource.reload;
  const refreshInventory = inventoryResource.reload;

  const refreshAll = useCallback(() => {
    refreshNode();
    refreshInventory();
  }, [refreshNode, refreshInventory]);

  useEffect(() => {
    headingRef.current?.focus();
  }, [nodeId]);

  useEffect(() => {
    document.title = `${node.name} · ${ROUTE_TITLES.nodes} · GSManager 面板`;
    return () => {
      document.title = `${ROUTE_TITLES.nodes} · GSManager 面板`;
    };
  }, [node.name]);

  const status = nodeStatusMeta(node.status);
  const transport = transportOf(node.endpoint);

  const openConfirm = (kind: 'disconnect' | 'remove') => {
    setConfirmFailure(null);
    setConfirm(kind);
  };

  const handleRestore = async () => {
    if (connectionBusy) {
      return;
    }
    setConnectionBusy(true);
    setNotice(null);
    try {
      await nodesApi.setConnection(nodeId, false);
      setNotice({ tone: 'success', text: `已请求恢复「${node.name}」的连接；正在重新读取节点与插件清单。` });
      refreshAll();
      onChanged();
    } catch (error: unknown) {
      const prefix =
        error instanceof ApiError && isUncertainNodeStatus(error.status)
          ? '恢复连接的回执未确认'
          : '恢复连接失败';
      setNotice({
        tone: 'warning',
        text: `${prefix}：${messageOf(error)}。已刷新节点与插件清单，请以实际连接结果为准；没有自动重试。`,
      });
      refreshAll();
      onChanged();
    } finally {
      setConnectionBusy(false);
    }
  };

  const handleConfirm = async () => {
    if (confirm === null) {
      return;
    }
    setConfirmBusy(true);
    setConfirmFailure(null);
    try {
      if (confirm === 'disconnect') {
        await nodesApi.setConnection(nodeId, true);
        setConfirm(null);
        setNotice({
          tone: 'success',
          text: `已下线「${node.name}」（仅断开本面板连接）；未停止 Agent、插件或游戏，已受理任务不受影响。`,
        });
        refreshAll();
        onChanged();
      } else {
        await nodesApi.remove(nodeId);
        setConfirm(null);
        onRemoved(node.name);
      }
    } catch (error: unknown) {
      const text = messageOf(error);
      if (error instanceof ApiError && isUncertainNodeStatus(error.status)) {
        setConfirm(null);
        if (confirm === 'remove') {
          onRemoveUncertain(`移除节点「${node.name}」的回执未确认：${text}`);
        } else {
          setNotice({
            tone: 'warning',
            text: `下线「${node.name}」的回执未确认：${text}。已刷新节点状态，请核对面板维护意图；没有自动重试。`,
          });
          refreshAll();
          onChanged();
        }
      } else {
        setConfirmFailure(
          `${confirm === 'remove' ? '移除节点' : '下线节点'}失败：${text}`,
        );
      }
    } finally {
      setConfirmBusy(false);
    }
  };

  const offlineDetail =
    node.reason === undefined || node.reason.trim() === '' ? '' : `节点给出的原因：${node.reason}`;

  return (
    <div className={styles.page}>
      {onBack === undefined ? null : (
        <Button
          theme="borderless"
          icon={<IconArrowLeft />}
          className={local.backButton}
          onClick={onBack}
        >
          返回节点列表
        </Button>
      )}

      <div className={local.heroCard}>
        <div className={local.viewHeadText}>
          <div className={local.titleWrap} ref={headingRef} tabIndex={-1}>
            <Typography.Title heading={3} component="h1" className={local.title}>
              {node.name}
            </Typography.Title>
            <span className={local.statusLine}>
              <StatusDot tone={status.tone} pulse={node.status === 'online'} />
              <Tag size="small" type="light" color={status.tone}>
                {status.label}
              </Tag>
            </span>
            {node.status === 'online' ? null : (
              <span className={local.nodeMeta}>
                {node.lastSeenAt === undefined ? '尚无观测记录' : `上次观测 ${formatUtc(node.lastSeenAt)}`}
              </span>
            )}
          </div>
          <div className={local.metaLine}>
            <span>
              接入地址：<span className={`${styles.mono} ${styles.wrapAny}`}>{node.endpoint}</span>
            </span>
            <Tag size="small" type="light" color={transport.plaintext ? 'amber' : 'grey'}>
              {transport.label}
            </Tag>
            <span>
              Agent 版本：<span className={styles.mono}>{node.agentVersion ?? '未读取'}</span>
            </span>
            <span>{apiVersionText(node.apiMajor, node.apiMinor)}</span>
          </div>
        </div>
        <div className={styles.actions}>
          <Button
            icon={<IconRefresh />}
            loading={nodeResource.phase === 'loading'}
            onClick={() => {
              setNotice(null);
              refreshAll();
            }}
          >
            刷新
          </Button>
          <Button icon={<IconEdit />} onClick={() => setEditing(true)}>
            编辑接入信息
          </Button>
          {single ? (
            <Button icon={<IconFolderOpen />} onClick={() => setBasePathOpen(true)}>
              节点目录起点
            </Button>
          ) : null}
          {node.status === 'maintenance' ? (
            <Button
              theme="solid"
              type="primary"
              icon={<IconLink />}
              loading={connectionBusy}
              onClick={() => void handleRestore()}
            >
              恢复连接
            </Button>
          ) : (
            <Button icon={<IconUnlink />} onClick={() => openConfirm('disconnect')}>
              下线（仅断开）
            </Button>
          )}
          <Button theme="borderless" type="danger" icon={<IconDelete />} onClick={() => openConfirm('remove')}>
            移除节点
          </Button>
        </div>
      </div>

      {notice === null ? null : (
        <ToastNotice
          type={notice.tone}
          description={notice.text}
          onClose={() => setNotice(null)}
        />
      )}

      {nodeResource.error === undefined ? null : (
        <InlineNotice
          type="danger"
          title="刷新节点信息失败"
          description={`${nodeResource.error}${
            nodeResource.data === undefined ? '；当前显示名册中的最近一次结果，可刷新重试。' : ''
          }`}
        />
      )}

      {node.status === 'maintenance' ? (
        <InlineNotice
          type="warning"
          title="本面板已将此节点下线"
          description="维护意图已持久保存：暂停探测、自动重连、签票和新操作，面板重启后仍保持下线。恢复连接后会重新拨号、验身份并刷新清单；下线不停止 Agent、插件或游戏，也不取消已受理任务。"
        />
      ) : null}

      {node.status === 'offline' ? (
        <InlineNotice
          type="danger"
          title="当前无法连接节点"
          description={`${offlineDetail === '' ? '节点没有给出原因。' : `${offlineDetail}。`}面板会按退避自动重连，可用「刷新」查看最新状态；未确认的写请求不会自动重发。`}
        />
      ) : null}

      {status.known ? null : (
        <InlineNotice
          type="warning"
          title={`未识别的节点状态：${status.label}`}
          description="页面按后端原值显示，不推测在线与否；插件操作只在状态为 online 时开放。"
        />
      )}

      {transport.plaintext ? (
        <InlineNotice
          type="warning"
          title="明文 h2c 接入"
          description="该节点显式使用 http://：令牌与操作内容在网络中不加密。面板不会自动降级协议；如非节点明确启用明文，请从安装器核对接入地址。"
        />
      ) : null}

      {single ? (
        <RadioGroup
          type="button"
          buttonSize="middle"
          value={tab}
          className={local.viewSwitch}
          aria-label="节点工作区视图"
          onChange={(event) => {
            const value = String(event.target.value);
            if (value === 'settings' || value === 'resources') {
              setTab(value);
            } else {
              setTab('plugins');
            }
          }}
        >
          <Radio value="plugins">插件</Radio>
          <Radio value="resources">资源监控</Radio>
          <Radio value="settings">节点设置</Radio>
        </RadioGroup>
      ) : null}

      {single ? (
        <div hidden={tab !== 'resources'} className={local.viewGroup}>
          <Card className={styles.card} title="资源监控">
            <NodeResourceOverview
              key={node.id}
              nodeId={node.id}
              enabled={tab === 'resources'}
            />
          </Card>
        </div>
      ) : (
        <Card className={styles.card} title="资源监控">
          <NodeResourceOverview key={node.id} nodeId={node.id} />
        </Card>
      )}

      <div hidden={single && tab !== 'settings'} className={local.viewGroup}>
      <Card className={styles.card} title="节点信息">
        <Descriptions
          align="left"
          data={[
            {
              key: '接入地址',
              value: (
                <span className={`${styles.mono} ${styles.wrapAny}`}>
                  {node.endpoint}（{transport.label}）
                </span>
              ),
            },
            { key: 'Agent 版本', value: <span className={styles.mono}>{node.agentVersion ?? '未读取'}</span> },
            { key: 'API 版本', value: apiVersionText(node.apiMajor, node.apiMinor) },
            { key: '系统 / 架构', value: locationText(node) },
            ...(isWindowsNodeOs(node.os)
              ? [
                  {
                    key: 'SteamCMD 目录',
                    value: (
                      <span className={`${styles.mono} ${styles.wrapAny}`}>
                        {steamcmdDirectoryText(node.steamcmdDirectory)}
                        {(node.steamcmdDirectory ?? '').trim() === ''
                          ? '（在「编辑接入信息」中填写；部署预检会确认可执行）'
                          : ''}
                      </span>
                    ),
                  },
                ]
              : []),
            {
              key: '上次观测（UTC）',
              value: node.lastSeenAt === undefined ? '尚无观测记录' : formatUtc(node.lastSeenAt),
            },
            {
              key: node.status === 'maintenance' ? '下线说明' : '最近失败原因',
              value: node.reason === undefined || node.reason.trim() === '' ? '—' : node.reason,
            },
          ]}
        />
        <div className={local.idList}>
          <div className={local.idRow}>
            <span className={local.idLabel}>节点 ID</span>
            <span className={styles.mono}>{node.id}</span>
          </div>
          <div className={local.idRow}>
            <span className={local.idLabel}>启动标识（boot_id）</span>
            <span className={styles.mono}>
              {node.bootId === undefined || node.bootId.trim() === '' ? '未读取' : node.bootId}
            </span>
          </div>
          <div className={local.idRow}>
            <span className={local.idLabel}>证书指纹</span>
            <span className={styles.mono}>{fingerprintText(node.fingerprint)}</span>
          </div>
        </div>
      </Card>

      {settingsVisited ? (
        <>
          <FileTransferProxyCard key={`file-transfer-${node.id}`} nodeId={node.id} nodeName={node.name} />
          <FileDownloadLimitCard key={`download-limit-${node.id}`} nodeId={node.id} nodeName={node.name} />
        </>
      ) : null}

      <Card className={styles.card} title="端口池与实例连接地址">
        <PortPoolSection
          nodeId={node.id}
          nodeName={node.name}
          onNotice={(tone, text) => setNotice({ tone, text })}
        />
      </Card>

      {single || onOpenEnvironment === undefined ? null : (
        <Card className={styles.card} title="环境管理">
          <p className={styles.sectionHint}>
            在该节点安装 Java JDK、查看 Docker Engine 状态与已配置的镜像加速器，并安装两个项目镜像。
            {isWindowsNodeOs(node.os) ? 'Windows 节点只提供 Java 运行环境，不提供 Docker 入口。' : ''}
            宿主 Docker 只能在本机安装入口安装或换源；网页不远程执行系统安装脚本，也不创建或重建容器。
          </p>
          <div className={styles.actions}>
            <Button onClick={() => onOpenEnvironment(node.id)}>打开环境管理</Button>
          </div>
        </Card>
      )}
      </div>

      <div hidden={single && tab !== 'plugins'} className={local.viewGroup}>
      <Card
        className={styles.card}
        title="插件"
        headerExtraContent={
          <Button
            theme="borderless"
            size="small"
            icon={<IconRefresh />}
            loading={inventoryResource.phase === 'loading'}
            onClick={() => inventoryResource.reload()}
          >
            刷新插件清单
          </Button>
        }
      >
        {inventoryResource.error === undefined ? null : (
          <InlineNotice
            type="danger"
            title="读取插件清单失败"
            description={`${inventoryResource.error}${
              inventory === undefined ? '；节点不可达时读取不到清单，恢复连接后重试。' : '；当前显示上次成功读取的清单。'
            }`}
          />
        )}

        {inventory === undefined ? (
          inventoryResource.error === undefined ? (
            <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
              <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
            </div>
          ) : (
            <div className={styles.actions}>
              <Button icon={<IconRefresh />} onClick={() => inventoryResource.reload()}>
                重试读取插件清单
              </Button>
            </div>
          )
        ) : (
          <PluginSection
            node={node}
            inventory={inventory}
            inventoryPhase={inventoryResource.phase}
            onNotice={(tone, text) => setNotice({ tone, text })}
            onChanged={() => {
              refreshAll();
              onChanged();
            }}
          />
        )}
      </Card>

      <Card className={styles.card} title="可调用能力（只读）">
        <p className={styles.sectionHint}>
          只列出当前就绪的插件、动作和流；空表不等于节点离线。本页不调用插件业务动作，也不把游戏、文件或终端搬进节点页。
        </p>
        {inventory !== undefined &&
        (node.status !== 'online' || inventoryResource.error !== undefined) ? (
          <p className={styles.note}>以下内容来自上次成功读取的清单；节点恢复在线后请刷新。</p>
        ) : null}
        {inventory === undefined ? (
          <p className={styles.note}>插件清单尚未读取，无法列出能力。</p>
        ) : inventory.capabilities.length === 0 ? (
          <div className={local.emptyBox}>
            <Empty
              title="没有就绪的插件能力"
              description="可能尚未启用插件或其依赖未就绪；这不等于节点掉线。"
            />
          </div>
        ) : (
          <div className={local.list}>
            {inventory.capabilities.map((capability) => (
              <div className={local.capRow} key={capability.pluginId}>
                <div className={local.capHead}>
                  <span className={local.pluginName}>{capability.pluginId}</span>
                  <span className={styles.mono}>
                    v{capability.pluginVersion} · 代次 {generationText(capability.generation)}
                  </span>
                </div>
                {capability.actions.length === 0 ? (
                  <p className={local.subMeta}>没有声明可调用动作。</p>
                ) : (
                  <div className={local.capActions}>
                    {capability.actions.map((action) => (
                      <span className={local.capChip} key={action.name}>
                        <span>{action.name}</span>
                        <Tag size="small" color={action.asynchronous ? 'blue' : 'grey'}>
                          {action.asynchronous ? '异步' : '同步'}
                        </Tag>
                        {action.cooperativeCancel ? (
                          <Tag size="small" color="amber">
                            协作取消
                          </Tag>
                        ) : null}
                      </span>
                    ))}
                  </div>
                )}
                {capability.streamingMethods.length === 0 ? (
                  <p className={local.capStream}>没有声明流。</p>
                ) : (
                  <p className={local.capStream}>流：{capability.streamingMethods.join('、')}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
      </div>

      {single ? (
        <NodeBasePathDialog
          visible={basePathOpen}
          initialNodeId={node.id}
          onClose={() => setBasePathOpen(false)}
        />
      ) : null}

      <NodeFormDialog
        visible={editing}
        mode="edit"
        node={node}
        onClose={() => setEditing(false)}
        onSaved={(saved) => {
          setEditing(false);
          setNotice({ tone: 'success', text: `已保存节点「${saved.name}」的信息。` });
          refreshAll();
          onChanged();
        }}
        onUncertain={(message) => {
          setEditing(false);
          setNotice({
            tone: 'warning',
            text: `${message}。已刷新节点与插件清单，请核对实际名称与状态；没有自动重试。`,
          });
          refreshAll();
          onChanged();
        }}
      />

      <ConfirmDialog
        visible={confirm !== null}
        title={confirm === 'remove' ? `移除节点：${node.name}` : `下线节点：${node.name}`}
        confirmLabel={confirm === 'remove' ? '移除节点' : '下线（仅断开）'}
        danger={confirm === 'remove'}
        busy={confirmBusy}
        failure={confirmFailure}
        content={
          confirm === 'remove' ? (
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
