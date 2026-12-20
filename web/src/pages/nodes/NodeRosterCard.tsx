import { Button, Dropdown, Tag, Tooltip, Typography } from '@douyinfe/semi-ui';
import {
  IconChevronRight,
  IconDelete,
  IconEdit,
  IconLink,
  IconMore,
  IconServer,
  IconUnlink,
} from '@douyinfe/semi-icons';
import type { NodeRecord } from '../../api/nodes';
import { NodeResourceCardBody } from '../../components/nodeResources/NodeResourceCardBody';
import type { MultiNodeResourceEntry } from '../../components/nodeResources/useMultiNodeResources';
import { StatusDot } from '../../components/StatusDot';
import { formatChinaTime } from '../../lib/format';
import {
  apiVersionText,
  connectionActionMeta,
  locationText,
  nodeStatusMeta,
  transportOf,
} from './model';
import pageStyles from '../page.module.css';
import local from './nodes.module.css';

interface NodeRosterCardProps {
  node: NodeRecord;
  resource?: MultiNodeResourceEntry;
  restoring: boolean;
  onManage: (node: NodeRecord) => void;
  onEdit: (node: NodeRecord) => void;
  onRestore: (node: NodeRecord) => void;
  onDisconnect: (node: NodeRecord) => void;
  onRemove: (node: NodeRecord) => void;
  onRetryResource: (nodeId: string) => void;
}

/**
 * 节点管理大卡片（桌面一行两个）：
 * 将节点连接事实、运行状态、快捷维护操作与实时资源监控（CPU/内存/网络/磁盘 I/O）融合在同一张高密度卡片中。
 */
export function NodeRosterCard({
  node,
  resource,
  restoring,
  onManage,
  onEdit,
  onRestore,
  onDisconnect,
  onRemove,
  onRetryResource,
}: NodeRosterCardProps) {
  const status = nodeStatusMeta(node.status);
  const transport = transportOf(node.endpoint);
  const connection = connectionActionMeta(node.status);
  const hasReason = node.reason !== undefined && node.reason.trim() !== '';

  return (
    <article
      className={local.rosterCard}
      data-status={node.status}
      aria-label={`节点 ${node.name}`}
    >
      {/* 顶部：节点身份、状态与操作 */}
      <div className={local.rosterCardHead}>
        <div className={local.rosterIdentity}>
          <span className={local.rosterIconBox} data-tone={status.tone} aria-hidden="true">
            <IconServer size="large" />
          </span>
          <div className={local.rosterTitleBlock}>
            <div className={local.rosterTitleRow}>
              <button
                type="button"
                className={local.rosterNameBtn}
                onClick={() => onManage(node)}
                aria-label={`打开节点 ${node.name} 详情`}
              >
                <Typography.Text strong ellipsis={{ showTooltip: true }}>
                  {node.name}
                </Typography.Text>
              </button>
              <span className={local.statusLine}>
                <StatusDot tone={status.tone} pulse={node.status === 'online'} />
                <Tag size="small" type="light" color={status.tone}>
                  {status.label}
                </Tag>
              </span>
            </div>
            <div className={local.rosterMetaRow}>
              <span className={`${pageStyles.mono} ${local.rosterEndpoint}`} title={node.endpoint}>
                {node.endpoint}
              </span>
              <Tag size="small" type="ghost" color={transport.plaintext ? 'amber' : 'grey'}>
                {transport.label}
              </Tag>
            </div>
          </div>
        </div>

        <div className={local.rosterHeadActions}>
          <Button
            size="small"
            theme="light"
            type="primary"
            aria-label={`管理节点 ${node.name}`}
            onClick={() => onManage(node)}
          >
            管理
          </Button>
          <Dropdown
            trigger="click"
            position="bottomRight"
            closeOnEsc
            render={
              <Dropdown.Menu>
                <Dropdown.Item icon={<IconEdit />} onClick={() => onEdit(node)}>
                  编辑接入信息
                </Dropdown.Item>
                <Dropdown.Item
                  icon={connection.maintenance ? <IconUnlink /> : <IconLink />}
                  disabled={restoring}
                  onClick={() => {
                    if (connection.maintenance) {
                      onDisconnect(node);
                    } else {
                      onRestore(node);
                    }
                  }}
                >
                  {restoring ? '正在恢复连接…' : connection.label}
                </Dropdown.Item>
                <Dropdown.Divider />
                <Dropdown.Item
                  type="danger"
                  icon={<IconDelete />}
                  onClick={() => onRemove(node)}
                >
                  移除节点
                </Dropdown.Item>
              </Dropdown.Menu>
            }
          >
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              icon={<IconMore />}
              aria-label={`节点 ${node.name} 更多操作`}
            />
          </Dropdown>
        </div>
      </div>

      {/* 事实胶囊条：版本、API、系统/架构 */}
      <div className={local.rosterFacts}>
        <span className={local.rosterFactChip}>
          Agent <strong className={pageStyles.mono}>{node.agentVersion ?? '未读取'}</strong>
        </span>
        <span className={local.rosterFactChip}>
          {apiVersionText(node.apiMajor, node.apiMinor)}
        </span>
        <span className={local.rosterFactChip}>{locationText(node)}</span>
        {node.status === 'online' ? null : (
          <span className={local.rosterFactChip}>
            {node.lastSeenAt === undefined
              ? '尚无观测记录'
              : `上次观测 ${formatChinaTime(node.lastSeenAt)}`}
          </span>
        )}
      </div>

      {hasReason ? (
        <div className={local.rosterReason} role="note">
          说明：{node.reason}
        </div>
      ) : null}

      {/* 中部核心：实时资源监控 */}
      <div className={local.rosterMonitorSection}>
        <NodeResourceCardBody
          live={resource?.live}
          livePhase={resource?.livePhase ?? 'loading'}
          liveError={resource?.liveError}
          history={resource?.history}
          onRetry={() => onRetryResource(node.id)}
        />
      </div>

      {/* 底部：稳定节点 ID 与快捷详情入口 */}
      <div className={local.rosterCardFoot}>
        <Tooltip content={`节点 ID：${node.id}`} position="topLeft" trigger="hover">
          <span className={`${pageStyles.mono} ${local.rosterNodeId}`}>{node.id}</span>
        </Tooltip>
        <Button
          size="small"
          theme="borderless"
          type="tertiary"
          icon={<IconChevronRight />}
          iconPosition="right"
          className={local.rosterDetailBtn}
          onClick={() => onManage(node)}
        >
          完整曲线与插件管理
        </Button>
      </div>
    </article>
  );
}
