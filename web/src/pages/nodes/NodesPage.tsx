import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Banner,
  Button,
  Dropdown,
  Empty,
  Skeleton,
  Table,
  Tag,
  Toast,
  Typography,
} from '@douyinfe/semi-ui';
import {
  IconDelete,
  IconEdit,
  IconLink,
  IconMore,
  IconPlus,
  IconRefresh,
  IconUnlink,
} from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import { nodesApi, type NodeRecord } from '../../api/nodes';
import { PageHeader } from '../../components/PageHeader';
import { StatusDot } from '../../components/StatusDot';
import { useApiResource } from '../../hooks/useApiResource';
import { formatUtc, messageOf } from '../../lib/format';
import { NodeDetail } from './NodeDetail';
import { NodeFormDialog } from './NodeFormDialog';
import { ConfirmDialog } from './ConfirmDialog';
import {
  apiVersionText,
  connectionActionMeta,
  isUncertainNodeStatus,
  locationText,
  nodeStatusMeta,
  transportOf,
} from './model';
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

/**
 * 节点名册。页面与接口都只对超级管理开放：普通用户在路由层就被退回概览，
 * 不会挂载本页，也不会触发节点请求。详情用页面内状态切换，不新增 URL。
 */
export function NodesPage() {
  const load = useCallback(() => nodesApi.list(), []);
  const resource = useApiResource(load, 'nodes');
  const nodes = resource.data?.nodes ?? [];

  const [selectedNode, setSelectedNode] = useState<NodeRecord | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editingNode, setEditingNode] = useState<NodeRecord | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmFailure, setConfirmFailure] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const headingRef = useRef<HTMLDivElement>(null);
  const wasDetail = useRef(false);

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
      resource.reload();
    } catch (error: unknown) {
      const prefix =
        error instanceof ApiError && isUncertainNodeStatus(error.status)
          ? '恢复连接的回执未确认'
          : '恢复连接失败';
      setNotice({
        tone: 'warning',
        text: `${prefix}：${messageOf(error)}。已刷新节点名册，请以实际连接结果为准；没有自动重试。`,
      });
      resource.reload();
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
      } else {
        await nodesApi.remove(node.id);
        setConfirm(null);
        Toast.success({ content: `已移除节点「${node.name}」（未操作远端）`, duration: 3 });
      }
      resource.reload();
    } catch (error: unknown) {
      if (error instanceof ApiError && isUncertainNodeStatus(error.status)) {
        setConfirm(null);
        setNotice({
          tone: 'warning',
          text: `${kind === 'remove' ? '移除' : '下线'}「${node.name}」的回执未确认：${messageOf(error)}。已刷新节点名册，请核对实际结果；没有自动重试。`,
        });
        resource.reload();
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
      setSelectedNode(saved);
    }
    resource.reload();
  };

  if (selectedNode !== null) {
    return (
      <NodeDetail
        nodeId={selectedNode.id}
        initialNode={selectedNode}
        onBack={() => {
          setSelectedNode(null);
          resource.reload();
        }}
        onChanged={() => resource.reload()}
        onRemoved={(name) => {
          setSelectedNode(null);
          setNotice({ tone: 'success', text: `已移除节点「${name}」（未操作远端节点）。` });
          resource.reload();
        }}
        onRemoveUncertain={(message) => {
          setSelectedNode(null);
          setNotice({
            tone: 'warning',
            text: `${message}。已刷新节点名册，请核对该节点是否仍在；没有自动重试。`,
          });
          resource.reload();
        }}
      />
    );
  }

  const columns = [
    {
      title: '名称',
      dataIndex: 'name',
      width: 250,
      render: (_value: unknown, record: NodeRecord) => (
        <div className={local.tableName}>
          <Typography.Text strong ellipsis={{ showTooltip: true }} style={{ maxWidth: 220 }}>
            {record.name}
          </Typography.Text>
          <span className={`${styles.mono} ${local.nodeMeta}`}>{record.id}</span>
        </div>
      ),
    },
    {
      title: '接入地址',
      dataIndex: 'endpoint',
      width: 290,
      render: (_value: unknown, record: NodeRecord) => {
        const transport = transportOf(record.endpoint);
        return (
          <div className={local.cellStack}>
            <span className={`${styles.mono} ${styles.wrapAny}`}>{record.endpoint}</span>
            <span>
              <Tag size="small" color={transport.plaintext ? 'amber' : 'grey'}>
                {transport.label}
              </Tag>
            </span>
          </div>
        );
      },
    },
    {
      title: 'Agent',
      dataIndex: 'agentVersion',
      width: 180,
      render: (_value: unknown, record: NodeRecord) => (
        <div className={local.cellStack}>
          <span className={styles.mono}>{record.agentVersion ?? '未读取'}</span>
          <span className={local.nodeMeta}>
            {apiVersionText(record.apiMajor, record.apiMinor)} · {locationText(record)}
          </span>
        </div>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 200,
      render: (_value: unknown, record: NodeRecord) => {
        const status = nodeStatusMeta(record.status);
        return (
          <div className={local.cellStack}>
            <span className={local.statusLine}>
              <StatusDot tone={status.tone} pulse={record.status === 'online'} />
              <Tag size="small" type="light" color={status.tone}>
                {status.label}
              </Tag>
            </span>
            <span className={local.nodeMeta}>
              {record.lastSeenAt === undefined ? '尚无观测记录' : `上次观测 ${formatUtc(record.lastSeenAt)}`}
            </span>
            {record.reason === undefined || record.reason.trim() === '' ? null : (
              <span className={local.nodeMeta}>说明：{record.reason}</span>
            )}
          </div>
        );
      },
    },
    {
      title: '操作',
      width: 200,
      render: (_value: unknown, record: NodeRecord) => {
        const connection = connectionActionMeta(record.status);
        return (
          <div className={local.rowActions}>
            <Button
              size="small"
              theme="borderless"
              type="primary"
              aria-label={`管理节点 ${record.name}`}
              onClick={() => setSelectedNode(record)}
            >
              管理
            </Button>
            <Dropdown
              trigger="click"
              position="bottomRight"
              closeOnEsc
              render={
                <Dropdown.Menu>
                  <Dropdown.Item icon={<IconEdit />} onClick={() => openEdit(record)}>
                    编辑接入信息
                  </Dropdown.Item>
                  <Dropdown.Item
                    icon={connection.maintenance ? <IconLink /> : <IconUnlink />}
                    onClick={() => {
                      if (connection.maintenance) {
                        openConfirm('disconnect', record);
                      } else {
                        void handleRestore(record);
                      }
                    }}
                  >
                    {connection.label}
                  </Dropdown.Item>
                  <Dropdown.Divider />
                  <Dropdown.Item icon={<IconDelete />} type="danger" onClick={() => openConfirm('remove', record)}>
                    移除节点
                  </Dropdown.Item>
                </Dropdown.Menu>
              }
            >
              <Button
                size="small"
                theme="borderless"
                icon={<IconMore />}
                loading={restoringId === record.id}
                disabled={restoringId !== null && restoringId !== record.id}
                title="更多节点操作"
                aria-label={`更多节点操作：${record.name}`}
              />
            </Dropdown>
          </div>
        );
      },
    },
  ];

  const firstLoading = resource.data === undefined && resource.error === undefined;
  const firstLoadFailed = resource.data === undefined && resource.error !== undefined;

  return (
    <div className={styles.page}>
      <div ref={headingRef} tabIndex={-1}>
        <PageHeader
          title="节点管理"
          badge={<span className={styles.countBadge}>{nodes.length} 个节点</span>}
          description="超级管理在这里登记节点、维护本面板的下线与恢复，并管理节点内插件。地址、令牌和证书指纹来自节点安装器；下线只断开本面板连接，不停止 Agent、插件或游戏。插件只从节点本地候选安装，本页不上传包、不重启 Agent。节点包升级或插件安装从「设置 → 升级/安装插件」发起。"
          actions={
            <>
              <Button
                icon={<IconRefresh />}
                loading={resource.phase === 'loading'}
                onClick={() => {
                  setNotice(null);
                  resource.reload();
                }}
              >
                刷新
              </Button>
              <Button icon={<IconPlus />} theme="solid" type="primary" onClick={openCreate}>
                登记节点
              </Button>
            </>
          }
        />
      </div>

      {notice === null ? null : (
        <Banner
          type={notice.tone}
          fullMode={false}
          bordered
          icon={null}
          description={notice.text}
          onClose={() => setNotice(null)}
        />
      )}

      {resource.error === undefined ? null : (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          title="读取节点名册失败"
          description={`${resource.error}${
            resource.data === undefined ? '' : '；当前显示上次成功读取的名册，可刷新重试。'
          }`}
        />
      )}

      {firstLoadFailed ? (
        <div className={styles.actions}>
          <Button icon={<IconRefresh />} onClick={resource.reload}>
            重试读取名册
          </Button>
        </div>
      ) : null}

      {firstLoading ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
        </div>
      ) : (
        <section className={styles.tableCard} aria-label="节点名册表">
          <div className={styles.tableCardHeader}>
            <span className={styles.metaText}>
              节点状态为最近一次读取的结果；下线与恢复意图由后端持久保存，面板重启后仍生效。
            </span>
            <span className={styles.countBadge}>共 {nodes.length} 个节点</span>
          </div>
          <div className={styles.tableCardBody}>
            <Table
              className={
                nodes.length > 0 ? `${styles.table} ${styles.tableMin980}` : styles.table
              }
              dataSource={nodes}
              columns={columns}
              rowKey="id"
              loading={resource.phase === 'loading'}
              pagination={false}
              empty={
                <div className={local.emptyBox}>
                  <Empty
                    title="还没有登记节点"
                    description="在节点安装器中取得接入地址、令牌和适用的证书指纹后，用右上角「登记节点」接入；面板会主动连接并绑定节点 ID。"
                  />
                </div>
              }
            />
          </div>
        </section>
      )}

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
          resource.reload();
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
