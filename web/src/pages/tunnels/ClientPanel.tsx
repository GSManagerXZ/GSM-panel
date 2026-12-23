import { useState } from 'react';
import { Button, Modal, Tag } from '@douyinfe/semi-ui';
import { IconDownload, IconRefresh, IconSync } from '@douyinfe/semi-icons';
import type { TunnelClient, TunnelClientAction, TunnelItem } from '../../api/tunnels';
import { formatChinaTime } from '../../lib/format';
import {
  CLIENT_PROGRAM_UNAVAILABLE_GUIDE,
  clientActionBlocker,
  clientActiveTunnels,
  clientCandidateText,
  clientProgramUnavailable,
  clientTag,
  protocolLabel,
  tunnelsOnNode,
  tunnelStateMeta,
} from './model';
import styles from './tunnels.module.css';

interface ClientPanelProps {
  providerId: string;
  client?: TunnelClient;
  /** 全局操作进行中（提交或按原编号核对中），阻止再次提交 */
  busy: boolean;
  /** 正在提交的客户端动作，用于对应按钮 loading */
  submitting: TunnelClientAction | null;
  /** 当前节点全部隧道，用于更新/卸载前的确认与阻挡说明 */
  tunnels: TunnelItem[];
  nodeId: string;
  nodeName?: string;
  onboarding?: boolean;
  onAction: (action: TunnelClientAction) => void;
}

/**
 * Frpc 客户端状态与维护动作。安装、检查更新、更新与卸载都只提交一次；
 * 更新与卸载先展示影响范围（版本与当前节点隧道），卸载被未关闭隧道阻挡时直接给出原因。
 */
export function ClientPanel({
  providerId,
  client,
  busy,
  submitting,
  tunnels,
  nodeId,
  nodeName,
  onboarding = false,
  onAction,
}: ClientPanelProps) {
  const [confirm, setConfirm] = useState<'update' | 'uninstall' | null>(null);

  if (client === undefined) {
    return null;
  }

  const tag = clientTag(client);
  const programUnavailable = clientProgramUnavailable(client);
  const nodeTunnels = tunnelsOnNode(tunnels, nodeId, providerId);
  const activeTunnels = clientActiveTunnels(nodeTunnels);
  const version = (client.version ?? '').trim();
  const candidate = client.lastCheck;
  const candidateVersion = `${(candidate?.release?.tag ?? '').trim() || (candidate?.release?.version ?? '').trim()}`;

  const installBlocker = clientActionBlocker(client, 'install');
  const checkBlocker = clientActionBlocker(client, 'checkUpdate');
  const updateBlocker = clientActionBlocker(client, 'update');
  const uninstallBaseBlocker = clientActionBlocker(client, 'uninstall');
  const uninstallBlocker =
    uninstallBaseBlocker !== ''
      ? uninstallBaseBlocker
      : activeTunnels.length > 0
        ? `该节点仍有 ${activeTunnels.length} 条隧道处于开启或在线状态，请先在列表中关闭并核实停用后再卸载。`
        : '';

  const runAction = (action: TunnelClientAction) => {
    setConfirm(null);
    onAction(action);
  };

  return (
    <section className={styles.clientPanel} aria-label="Frpc 客户端">
      <div className={styles.clientHead}>
        <div className={styles.clientTitleRow}>
          <h3 className={styles.clientTitle}>Frpc 客户端</h3>
          <Tag size="small" type="light" color={tag.tone}>
            {tag.label}
          </Tag>
          {client.cleanupPending ? (
            <Tag size="small" type="light" color="amber">
              仍有待清理项
            </Tag>
          ) : null}
          {client.installed && !programUnavailable && candidate?.updateAvailable ? (
            <Tag size="small" type="light" color="amber">
              有可用更新
            </Tag>
          ) : null}
        </div>
        <p className={styles.clientScope}>
          节点：{nodeName ?? nodeId}
          <span className={styles.monoInline}>{nodeId}</span>
        </p>
      </div>

      <dl className={styles.factGrid}>
        <div className={styles.fact}>
          <dt>已安装版本</dt>
          <dd className={styles.mono}>{client.installed ? version || '版本未给出' : '未安装'}</dd>
        </div>
        <div className={styles.fact}>
          <dt>程序摘要</dt>
          <dd className={styles.mono} title={client.sha256 || undefined}>
            {client.installed && (client.sha256 ?? '').trim() !== '' ? client.sha256 : '—'}
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>官方最新稳定版</dt>
          <dd>
            {candidate === undefined || candidate === null
              ? '尚未检查更新'
              : `${(candidate.release?.tag ?? '').trim() || candidateVersion || '版本未给出'}`}
            {candidate?.checkedAt ? (
              <span className={styles.factSub}>检查于 {formatChinaTime(candidate.checkedAt)}（历史快照）</span>
            ) : null}
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>更新检查</dt>
          <dd>
            {clientCandidateText(client)}
            {candidate?.updateAvailable && candidateVersion !== '' ? (
              <span className={styles.factSub}>候选版本 {candidateVersion}</span>
            ) : null}
          </dd>
        </div>
      </dl>

      <div className={styles.actionRow}>
        {!client.installed ? (
          <>
            <Button
              theme="solid"
              type="primary"
              icon={<IconDownload />}
              loading={submitting === 'install'}
              disabled={busy || installBlocker !== ''}
              aria-describedby={installBlocker === '' ? undefined : 'tunnel-install-blocker'}
              onClick={() => runAction('install')}
            >
              下载并安装 Frpc
            </Button>
            {!onboarding ? (
              <Button
                icon={<IconRefresh />}
                loading={submitting === 'checkUpdate'}
                disabled={busy || checkBlocker !== ''}
                aria-describedby={
                  programUnavailable
                    ? 'tunnel-client-unavailable'
                    : checkBlocker !== ''
                      ? 'tunnel-check-blocker'
                      : undefined
                }
                onClick={() => runAction('checkUpdate')}
              >
                检查更新
              </Button>
            ) : null}
          </>
        ) : (
          <>
            <Button
              icon={<IconRefresh />}
              loading={submitting === 'checkUpdate'}
              disabled={busy || checkBlocker !== ''}
              aria-describedby={
                programUnavailable
                  ? 'tunnel-client-unavailable'
                  : checkBlocker !== ''
                    ? 'tunnel-check-blocker'
                    : undefined
              }
              onClick={() => runAction('checkUpdate')}
            >
              检查更新
            </Button>
            {candidate?.updateAvailable ? (
              <Button
                theme="solid"
                type="primary"
                icon={<IconSync />}
                loading={submitting === 'update'}
                disabled={busy || updateBlocker !== ''}
                aria-describedby={
                  updateBlocker === ''
                    ? undefined
                    : programUnavailable
                      ? 'tunnel-client-unavailable'
                      : 'tunnel-update-blocker'
                }
                onClick={() => setConfirm('update')}
              >
                更新到 {candidateVersion || '新版本'}
              </Button>
            ) : null}
            {!onboarding ? (
              <Button
                type="danger"
                theme="borderless"
                loading={submitting === 'uninstall'}
                disabled={busy || uninstallBaseBlocker !== ''}
                aria-describedby={uninstallBaseBlocker === '' ? undefined : 'tunnel-uninstall-blocker'}
                onClick={() => setConfirm('uninstall')}
              >
                卸载 Frpc
              </Button>
            ) : null}
          </>
        )}
      </div>

      {programUnavailable ? (
        <p className={styles.blockerText} id="tunnel-client-unavailable" role="status">
          {CLIENT_PROGRAM_UNAVAILABLE_GUIDE}
        </p>
      ) : null}
      {!client.installed && installBlocker !== '' ? (
        <p className={styles.blockerText} id="tunnel-install-blocker">
          暂不能安装：{installBlocker}
        </p>
      ) : null}
      {!programUnavailable && checkBlocker !== '' ? (
        <p className={styles.blockerText} id="tunnel-check-blocker">
          暂不能检查更新：{checkBlocker}
        </p>
      ) : null}
      {client.installed && !programUnavailable && candidate?.updateAvailable && updateBlocker !== '' ? (
        <p className={styles.blockerText} id="tunnel-update-blocker">
          暂不能更新：{updateBlocker}
        </p>
      ) : null}
      {client.installed && uninstallBaseBlocker !== '' ? (
        <p className={styles.blockerText} id="tunnel-uninstall-blocker">
          暂不能卸载：{uninstallBaseBlocker}
        </p>
      ) : null}
      {client.installed && uninstallBaseBlocker === '' && activeTunnels.length > 0 ? (
        <p className={styles.blockerText}>
          卸载前需先关闭该节点上 {activeTunnels.length} 条开启或在线的隧道；点击「卸载 Frpc」可查看具体列表。
        </p>
      ) : null}

      <Modal
        title="更新 Frpc 客户端"
        visible={confirm === 'update'}
        width={560}
        style={{ maxWidth: 'calc(100vw - 24px)' }}
        maskClosable={false}
        onCancel={() => setConfirm(null)}
        onOk={() => runAction('update')}
        okText="确认更新"
        cancelText="取消"
        okButtonProps={{ disabled: busy || updateBlocker !== '' }}
      >
        <p className={styles.dialogNote}>
          将把节点「{nodeName ?? nodeId}」上的 Frpc 从 {version || '当前版本'} 更新到 {candidateVersion || '候选版本'}。
          更新期间该节点上的穿透连接可能短暂中断；Agent 与游戏进程不受影响，Frps 配置与隧道绑定保持不变。
        </p>
        {nodeTunnels.length === 0 ? (
          <p className={styles.dialogNote}>该节点当前没有已创建的隧道。</p>
        ) : (
          <>
            <p className={styles.dialogSubTitle}>
              该节点上的隧道（{activeTunnels.length} 条开启或在线，更新时可能短暂中断）：
            </p>
            <ul className={styles.confirmList}>
              {nodeTunnels.map((tunnel) => {
                const state = tunnelStateMeta(tunnel.state);
                return (
                  <li key={tunnel.id}>
                    <span>{tunnel.instanceName}</span>
                    <Tag size="small" type="light" color={state.tone}>
                      {state.label}
                    </Tag>
                    <span className={styles.mono}>
                      {protocolLabel(tunnel.protocol)} {tunnel.publicPort} → {tunnel.localPort}
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </Modal>

      <Modal
        title="卸载 Frpc 客户端"
        visible={confirm === 'uninstall'}
        width={560}
        style={{ maxWidth: 'calc(100vw - 24px)' }}
        maskClosable={false}
        onCancel={() => setConfirm(null)}
        onOk={() => runAction('uninstall')}
        okText="确认卸载"
        okType="danger"
        cancelText="取消"
        okButtonProps={{ disabled: busy || uninstallBlocker !== '' }}
      >
        <p className={styles.dialogNote}>
          将卸载节点「{nodeName ?? nodeId}」上由 network.tunnel 管理的 Frpc {version || ''} 及其下载缓存。
          保留 Frps 服务端配置、隧道绑定与历史，不移除插件，也不触碰手动安装的程序；重新安装不会自动开启已关闭的隧道。
        </p>
        {programUnavailable ? (
          <p className={styles.dialogNote} role="status">
            节点登记的 Frpc 程序缺失或摘要不符；卸载会清理登记与残留，之后可重新安装官方稳定版。请先关闭该节点上的映射。
          </p>
        ) : null}
        <p className={styles.dialogSubTitle}>该节点上的隧道（卸载前需全部关闭并核实停用）：</p>
        {nodeTunnels.length === 0 ? (
          <p className={styles.dialogNote}>该节点当前没有已创建的隧道。</p>
        ) : (
          <ul className={styles.confirmList}>
            {nodeTunnels.map((tunnel) => {
              const state = tunnelStateMeta(tunnel.state);
              const active = tunnel.enabled || tunnel.state === 'online' || tunnel.state === 'pending';
              return (
                <li key={tunnel.id}>
                  <span>{tunnel.instanceName}</span>
                  <Tag size="small" type="light" color={state.tone}>
                    {state.label}
                  </Tag>
                  {active ? (
                    <Tag size="small" type="ghost" color="amber">
                      需先关闭
                    </Tag>
                  ) : null}
                  <span className={styles.mono}>
                    {protocolLabel(tunnel.protocol)} {tunnel.publicPort} → {tunnel.localPort}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {uninstallBlocker !== '' ? (
          <p className={styles.blockerText} role="status">
            {uninstallBlocker}
          </p>
        ) : null}
      </Modal>
    </section>
  );
}
