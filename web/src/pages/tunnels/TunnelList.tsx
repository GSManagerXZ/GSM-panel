import { useRef, useState } from 'react';
import { Button, Modal, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconCopy } from '@douyinfe/semi-icons';
import type { TunnelControlAction, TunnelItem } from '../../api/tunnels';
import { formatChinaTime } from '../../lib/format';
import { copyWithNotice } from '../../lib/clipboard';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../components/minecraftTheme/MinecraftThemeContext';
import {
  protocolLabel,
  tunnelEndpoint,
  tunnelEndpointHint,
  tunnelExpectationNote,
  tunnelLocalText,
  tunnelStateMeta,
} from './model';
import styles from './tunnels.module.css';

interface TunnelListProps {
  tunnels: TunnelItem[];
  /** 任一操作提交或核对中 */
  busy: boolean;
  acting: { tunnelId: string; action: TunnelControlAction } | null;
  /** 全局页显示节点名称；实例弹窗缺省时显示节点编号 */
  nodeLabel?: (nodeId: string) => string;
  /** 全局页提供「查看实例」入口 */
  onOpenInstance?: (instanceId: string) => void;
  onToggle: (tunnel: TunnelItem, enabled: boolean) => Promise<void>;
  onDelete: (tunnel: TunnelItem) => Promise<void>;
}

/**
 * 隧道列表：一列纵向卡片，每张卡展示实际状态、公网端点（仅在线）、本机目标、绑定实例；
 * 开启/关闭/删除均按记录修订提交，受理后由父页面按操作编号核对并刷新。
 */
export function TunnelList({
  tunnels,
  busy,
  acting,
  nodeLabel,
  onOpenInstance,
  onToggle,
  onDelete,
}: TunnelListProps) {
  const mc = useMinecraftTheme();
  const [deleteTarget, setDeleteTarget] = useState<TunnelItem | null>(null);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);
  const [copyStatus, setCopyStatus] = useState<Record<string, string>>({});
  const endpointRefs = useRef(new Map<string, HTMLElement | null>());

  const copyEndpoint = async (tunnel: TunnelItem, endpoint: string) => {
    const message = await copyWithNotice(endpoint, '公网地址', endpointRefs.current.get(tunnel.id) ?? null);
    setCopyStatus((previous) => ({ ...previous, [tunnel.id]: message }));
  };

  const confirmDelete = async () => {
    if (deleteTarget === null || deleteSubmitting) {
      return;
    }
    setDeleteSubmitting(true);
    try {
      await onDelete(deleteTarget);
      setDeleteTarget(null);
    } finally {
      setDeleteSubmitting(false);
    }
  };

  return (
    <>
      <ul className={styles.tunnelList}>
        {tunnels.map((tunnel) => {
          const state = tunnelStateMeta(tunnel.state);
          const endpoint = tunnelEndpoint(tunnel);
          const expectation = tunnelExpectationNote(tunnel);
          const missingRevision = (tunnel.revision ?? '').trim() === '';
          const toggleBusy = acting?.tunnelId === tunnel.id && acting.action !== 'delete';
          const deleteBusy = acting?.tunnelId === tunnel.id && acting.action === 'delete';
          const cannotMutate = busy || missingRevision;
          const stateReason = (tunnel.reason ?? '').trim();
          const observed = (tunnel.observedAt ?? '').trim();
          const resolvedNode = nodeLabel === undefined ? tunnel.nodeId : nodeLabel(tunnel.nodeId);
          const status = copyStatus[tunnel.id] ?? '';
          return (
            <li key={tunnel.id}>
              <article className={styles.tunnelCard} aria-labelledby={`tunnel-title-${tunnel.id}`}>
                <div className={styles.tunnelHead}>
                  <div className={styles.tunnelTitleBlock}>
                    <div className={styles.tunnelTitleRow}>
                      <h3 id={`tunnel-title-${tunnel.id}`} className={styles.tunnelTitle}>
                        {tunnel.instanceName}
                      </h3>
                      <Tag size="small" type="light" color={state.tone}>
                        {state.label}
                      </Tag>
                      {expectation === '' ? null : (
                        <Tag size="small" type="ghost" color="amber">
                          {expectation}
                        </Tag>
                      )}
                      <Tag size="small" type="ghost" color="grey">
                        {protocolLabel(tunnel.protocol)}
                      </Tag>
                    </div>
                    <p className={styles.tunnelSub}>
                      节点 <span title={tunnel.nodeId}>{resolvedNode}</span> · 服务端{' '}
                      <span title={tunnel.targetId}>{tunnel.targetName || tunnel.targetId}</span>
                    </p>
                  </div>
                  <div className={styles.tunnelActions}>
                    {onOpenInstance === undefined ? null : (
                      <Button
                        size="small"
                        theme="borderless"
                        aria-label={`查看绑定实例「${tunnel.instanceName}」`}
                        onClick={() => onOpenInstance(tunnel.instanceId)}
                      >
                        查看实例
                      </Button>
                    )}
                    {missingRevision ? (
                      <Tooltip content="缺少修订号，请刷新列表后再操作" trigger="hover">
                        <span tabIndex={0} className={styles.inlineTipAnchor}>
                          <Button size="small" disabled>
                            开启 / 关闭
                          </Button>
                        </span>
                      </Tooltip>
                    ) : (
                      <Button
                        size="small"
                        loading={toggleBusy}
                        disabled={cannotMutate}
                        aria-label={`${tunnel.enabled ? '关闭' : '开启'}「${tunnel.instanceName}」的隧道`}
                        onClick={() => void onToggle(tunnel, !tunnel.enabled)}
                      >
                        {tunnel.enabled ? '关闭' : '开启'}
                      </Button>
                    )}
                    <Button
                      size="small"
                      type="danger"
                      theme="borderless"
                      loading={deleteBusy}
                      disabled={cannotMutate}
                      aria-label={`删除「${tunnel.instanceName}」的隧道`}
                      onClick={() => setDeleteTarget(tunnel)}
                    >
                      删除
                    </Button>
                  </div>
                </div>

                <dl className={styles.tunnelFacts}>
                  <div className={`${styles.tunnelFact} ${styles.tunnelFactWide}`}>
                    <dt>公网端点</dt>
                    <dd>
                      {endpoint === '' ? (
                        <span className={styles.endpointMuted}>{tunnelEndpointHint(tunnel)}</span>
                      ) : (
                        <span className={styles.endpointRow}>
                          <code
                            className={`${styles.mono} ${styles.endpointCode}`}
                            ref={(node) => {
                              if (node === null) {
                                endpointRefs.current.delete(tunnel.id);
                              } else {
                                endpointRefs.current.set(tunnel.id, node);
                              }
                            }}
                          >
                            {endpoint}
                          </code>
                          <Tooltip content="复制公网地址" trigger="hover">
                            <Button
                              theme="borderless"
                              size="small"
                              icon={<IconCopy />}
                              aria-label={`复制公网地址 ${endpoint}`}
                              onClick={() => void copyEndpoint(tunnel, endpoint)}
                            />
                          </Tooltip>
                        </span>
                      )}
                    </dd>
                  </div>
                  <div className={styles.tunnelFact}>
                    <dt>本机目标</dt>
                    <dd className={styles.mono}>{tunnelLocalText(tunnel)}</dd>
                  </div>
                  <div className={styles.tunnelFact}>
                    <dt>公网端口</dt>
                    <dd className={styles.mono}>{tunnel.publicPort}</dd>
                  </div>
                  <div className={styles.tunnelFact}>
                    <dt>绑定实例</dt>
                    <dd>
                      {tunnel.instanceName}
                      <span className={styles.factSub}>实例编号 {tunnel.instanceId}</span>
                    </dd>
                  </div>
                  <div className={styles.tunnelFact}>
                    <dt>节点</dt>
                    <dd>
                      {resolvedNode}
                      <span className={styles.factSub}>节点编号 {tunnel.nodeId}</span>
                    </dd>
                  </div>
                  <div className={styles.tunnelFact}>
                    <dt>服务端</dt>
                    <dd>
                      {tunnel.targetName || tunnel.targetId}
                      <span className={styles.factSub}>配置编号 {tunnel.targetId}</span>
                    </dd>
                  </div>
                </dl>

                {stateReason !== '' || observed !== '' ? (
                  <p className={styles.tunnelNote}>
                    {stateReason === '' ? null : <span role="note">核对说明：{stateReason}</span>}
                    {observed === '' ? null : (
                      <span>最近观测 {formatChinaTime(observed)}</span>
                    )}
                  </p>
                ) : null}
                {status === '' ? null : (
                  <p className={styles.copyStatus} role="status" aria-live="polite">
                    {status}
                  </p>
                )}
              </article>
            </li>
          );
        })}
      </ul>

      <Modal
        title={deleteTarget === null ? '删除隧道' : `删除隧道：${deleteTarget.instanceName}`}
        visible={deleteTarget !== null}
        className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mc)}
        width={520}
        style={{ maxWidth: 'calc(100vw - 24px)' }}
        maskClosable={false}
        closeOnEsc={!deleteSubmitting}
        onCancel={() => {
          if (!deleteSubmitting) {
            setDeleteTarget(null);
          }
        }}
        footer={
          <div className={styles.modalFooter}>
            <Button disabled={deleteSubmitting} onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button theme="solid" type="danger" loading={deleteSubmitting} onClick={() => void confirmDelete()}>
              确认删除
            </Button>
          </div>
        }
      >
        {deleteTarget === null ? null : (
          <>
            <p className={styles.dialogNote}>
              将撤销这条公网映射并移除面板登记，同实例的其他隧道保留，游戏实例与本机端口不受影响。
              删除需要节点确认本地代理已撤销；如果节点离线或结果未确认，操作会保留原编号待核对，不会显示为已删除。
            </p>
            <dl className={styles.dialogFacts}>
              <div>
                <dt>绑定实例</dt>
                <dd>{deleteTarget.instanceName}</dd>
              </div>
              <div>
                <dt>协议与端口</dt>
                <dd className={styles.mono}>
                  {protocolLabel(deleteTarget.protocol)} 公网 {deleteTarget.publicPort} → 本机{' '}
                  {tunnelLocalText(deleteTarget)}
                </dd>
              </div>
              <div>
                <dt>节点与服务端</dt>
                <dd>
                  {nodeLabel === undefined ? deleteTarget.nodeId : nodeLabel(deleteTarget.nodeId)} ·{' '}
                  {deleteTarget.targetName || deleteTarget.targetId}
                </dd>
              </div>
              <div>
                <dt>实际状态</dt>
                <dd>{tunnelStateMeta(deleteTarget.state).label}</dd>
              </div>
            </dl>
          </>
        )}
      </Modal>
    </>
  );
}
