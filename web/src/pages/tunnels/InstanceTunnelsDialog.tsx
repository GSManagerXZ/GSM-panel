import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Empty, Modal, Skeleton } from '@douyinfe/semi-ui';
import { IconChevronLeft, IconPlus, IconRefresh } from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import { tunnelsApi, type TunnelItem, type TunnelOperation } from '../../api/tunnels';
import { InlineNotice } from '../../components/InlineNotice';
import { ToastNotice } from '../../components/ToastNotice';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../components/minecraftTheme/MinecraftThemeContext';
import { useApiResource } from '../../hooks/useApiResource';
import { messageOf } from '../../lib/format';
import { InstanceTunnelCreate } from './InstanceTunnelCreate';
import { OperationReceipts } from './OperationReceipts';
import { TunnelList } from './TunnelList';
import { newRequestId, operationSummary, type TrackedOp } from './model';
import { useTunnelOperations } from './useTunnelOperations';
import styles from './tunnels.module.css';

interface InstanceTunnelsDialogProps {
  visible: boolean;
  instanceId: string;
  instanceName: string;
  nodeId?: string;
  nodeName?: string;
  onClose: () => void;
  /** 列表或操作结果刷新后通知实例详情同步刷新顶部公网地址 */
  onChanged?: () => void;
  /** 仅超级管理传入：前往全局内网穿透页面配置节点上的 Frps 服务端 */
  onOpenGlobal?: () => void;
}

interface ToastState {
  type: 'success' | 'warning';
  text: string;
  key: number;
}

/**
 * 实例详情 → 内网穿透：首次展示创建入口，再次进入优先展示本实例的隧道与状态；
 * 创建与列表内开关/删除读写同一份面板记录，提交后按原操作编号核对并刷新列表。
 */
export function InstanceTunnelsDialog({
  visible,
  instanceId,
  instanceName,
  nodeId,
  nodeName,
  onClose,
  onChanged,
  onOpenGlobal,
}: InstanceTunnelsDialogProps) {
  const mc = useMinecraftTheme();
  const tunnelsRes = useApiResource(
    useCallback(() => tunnelsApi.listForInstance(instanceId), [instanceId]),
    instanceId,
  );
  const optionsRes = useApiResource(
    useCallback(() => tunnelsApi.instanceOptions(instanceId), [instanceId]),
    instanceId,
  );
  const tunnels: TunnelItem[] | undefined =
    tunnelsRes.dataKey === instanceId ? tunnelsRes.data?.tunnels : undefined;
  const options = optionsRes.dataKey === instanceId ? optionsRes.data : undefined;
  const reloadTunnels = tunnelsRes.reload;
  const reloadOptions = optionsRes.reload;
  const reloadAll = useCallback(() => {
    reloadTunnels();
    reloadOptions();
    onChanged?.();
  }, [onChanged, reloadOptions, reloadTunnels]);

  const [view, setView] = useState<'list' | 'create'>('list');
  const [posting, setPosting] = useState(false);
  const [acting, setActing] = useState<{ tunnelId: string; action: 'enable' | 'disable' | 'delete' } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastSeq = useRef(0);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const wasVisibleRef = useRef(visible);

  const showToast = useCallback((type: 'success' | 'warning', text: string) => {
    toastSeq.current += 1;
    setToast({ type, text, key: toastSeq.current });
  }, []);

  // 再次打开同一实例的弹窗时重新读取当前隧道与选项，避免展示上次关闭时的旧状态
  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      reloadTunnels();
      reloadOptions();
    }
    wasVisibleRef.current = visible;
  }, [visible, reloadOptions, reloadTunnels]);

  const { entries, busy, start, recheck, dismiss } = useTunnelOperations({
    origin: 'instance',
    instanceId,
    onSettled: (record, result) => {
      reloadAll();
      if (visibleRef.current) {
        if (result.phase === 'succeeded') {
          showToast('success', `${record.label}已完成，列表已刷新。`);
        } else {
          showToast('warning', `${record.label}未确认完成：${operationSummary(result)}。请查看回执与刷新后的列表。`);
        }
      }
    },
  });

  const handleAccepted = useCallback(
    (record: TrackedOp, operation: TunnelOperation) => {
      void start(record, operation);
    },
    [start],
  );

  const submitControl = async (tunnel: TunnelItem, action: 'enable' | 'disable' | 'delete') => {
    if (busy || acting !== null) {
      return;
    }
    if ((tunnel.revision ?? '').trim() === '') {
      setActionError('这条隧道缺少修订号，请刷新列表后再操作。');
      reloadTunnels();
      return;
    }
    const requestId = newRequestId();
    setActing({ tunnelId: tunnel.id, action });
    setActionError(null);
    const verb = action === 'enable' ? '开启' : action === 'disable' ? '关闭' : '删除';
    try {
      const operation = await tunnelsApi.control(tunnel.id, {
        requestId,
        action,
        expectedRevision: (tunnel.revision ?? '').trim(),
      });
      setActing(null);
      const record: TrackedOp = {
        operationId: operation.id,
        origin: 'instance',
        kind: 'toggle',
        label: `${verb}隧道（${tunnel.instanceName}）`,
        requestId,
        instanceId,
        tunnelId: tunnel.id,
        startedAt: Date.now(),
      };
      void start(record, operation);
    } catch (error: unknown) {
      setActing(null);
      const definite = error instanceof ApiError && error.status >= 400 && error.status < 500;
      setActionError(
        definite
          ? `${verb}请求被拒绝：${messageOf(error)}。列表已刷新，请核对状态后重试。`
          : `${verb}请求结果未确认：${messageOf(error)}。已刷新列表，请先核对实际状态；不会自动重发。`,
      );
      reloadTunnels();
      reloadOptions();
    }
  };

  const handleToggle = async (tunnel: TunnelItem, enabled: boolean) => {
    await submitControl(tunnel, enabled ? 'enable' : 'disable');
  };

  const handleDelete = async (tunnel: TunnelItem) => {
    await submitControl(tunnel, 'delete');
  };

  const optionsNotice =
    optionsRes.phase === 'error'
      ? optionsRes.error ?? '读取实例端口选项失败。'
      : ((options?.issue ?? '').trim() !== '' ? (options?.issue ?? '').trim() : '');
  const creating = view === 'create';

  const close = () => {
    if (posting) {
      return;
    }
    setToast(null);
    onClose();
  };

  return (
    <Modal
      title={`内网穿透：${instanceName}`}
      visible={visible}
      className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mc)}
      width={880}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      maskClosable={false}
      footer={null}
      closable={!posting}
      closeOnEsc={!posting}
      onCancel={close}
      bodyStyle={{ maxHeight: 'calc(100dvh - 180px)', overflowY: 'auto' }}
    >
      {toast === null ? null : (
        <ToastNotice
          key={toast.key}
          type={toast.type}
          theme="light"
          description={toast.text}
          onClose={() => setToast(null)}
        />
      )}

      {!creating ? (
        <div className={styles.dialogIntro}>
          <p className={styles.metaText}>
            把本实例的本机端口映射到节点自备的 Frps 公网地址。状态与公网地址来自节点最近一次核对；只有核实为在线的隧道才显示公网地址。
          </p>
          <div className={styles.dialogToolbar}>
            <span className={styles.toolbarMeta}>
              {tunnels === undefined ? '正在读取隧道…' : `共 ${tunnels.length} 条隧道`}
            </span>
            <div className={styles.toolbarActions}>
              <Button
                icon={<IconRefresh />}
                loading={tunnelsRes.phase === 'loading' || optionsRes.phase === 'loading'}
                onClick={reloadAll}
              >
                刷新
              </Button>
              {tunnels !== undefined && tunnels.length > 0 ? (
                <Button
                  theme="solid"
                  type="primary"
                  icon={<IconPlus />}
                  disabled={busy || posting}
                  onClick={() => {
                    setActionError(null);
                    setView('create');
                  }}
                >
                  添加隧道
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {actionError === null ? null : (
        <InlineNotice type="danger" title="隧道操作未完成" description={actionError} onClose={() => setActionError(null)} />
      )}

      {!creating ? (
        <>
          {optionsNotice !== '' ? (
            <div className={styles.noticeBlock}>
              <InlineNotice
                type="warning"
                title="实例端口选项读取未完成"
                description={`${optionsNotice} 添加隧道前需要成功读取节点选项；已有隧道的查看与开关不受影响。`}
              />
              <Button size="small" onClick={reloadOptions} loading={optionsRes.phase === 'loading'}>
                重试读取选项
              </Button>
            </div>
          ) : null}

          {tunnels === undefined && tunnelsRes.phase === 'loading' ? (
            <div className={styles.loadingBox} aria-busy="true" role="status">
              <Skeleton placeholder={<Skeleton.Title style={{ width: 180 }} />} loading />
              <Skeleton placeholder={<Skeleton.Paragraph rows={3} />} loading />
              <span className={styles.srOnly}>正在读取该实例的隧道列表</span>
            </div>
          ) : tunnels === undefined && tunnelsRes.phase === 'error' ? (
            <div className={styles.errorBox}>
              <InlineNotice
                type="danger"
                title="隧道列表读取失败"
                description={`读取该实例的隧道列表失败：${tunnelsRes.error ?? '原因未给出'}。`}
              />
              <Button onClick={reloadAll}>重试</Button>
            </div>
          ) : tunnels !== undefined ? (
            <>
              {tunnelsRes.phase === 'error' ? (
                <InlineNotice
                  type="warning"
                  title="最近一次刷新失败，以下为上次读取结果"
                  description={`${tunnelsRes.error ?? '原因未给出'}。请重试刷新后再做变更。`}
                />
              ) : null}
              {tunnels.length === 0 ? (
                <div className={styles.emptyBox}>
                  <Empty
                    title="还没有内网穿透"
                    description="为这个实例创建第一条映射，把本机端口发布到实例所属节点上的 Frps 服务端。"
                  />
                  <Button
                    theme="solid"
                    type="primary"
                    icon={<IconPlus />}
                    disabled={busy || posting}
                    onClick={() => {
                      setActionError(null);
                      setView('create');
                    }}
                  >
                    创建内网穿透
                  </Button>
                </div>
              ) : (
                <TunnelList
                  tunnels={tunnels}
                  busy={busy || posting}
                  acting={acting}
                  onToggle={handleToggle}
                  onDelete={handleDelete}
                />
              )}
            </>
          ) : null}

          <OperationReceipts
            entries={entries}
            onRecheck={(operationId) => void recheck(operationId)}
            onDismiss={dismiss}
          />
        </>
      ) : tunnelsRes.phase === 'error' && tunnels === undefined ? (
        <div className={styles.errorBox}>
          <InlineNotice
            type="danger"
            title="隧道列表读取失败"
            description={`创建前未能读取该实例的隧道列表：${tunnelsRes.error ?? '原因未给出'}。`}
          />
          <div className={styles.toolbarActions}>
            <Button onClick={reloadAll}>重试</Button>
            <Button theme="borderless" onClick={() => setView('list')}>
              返回列表
            </Button>
          </div>
        </div>
      ) : options === undefined && optionsRes.phase === 'loading' ? (
        <div className={styles.loadingBox} aria-busy="true" role="status">
          <Button icon={<IconChevronLeft />} onClick={() => setView('list')}>
            返回列表
          </Button>
          <Skeleton placeholder={<Skeleton.Title style={{ width: 200 }} />} loading />
          <Skeleton placeholder={<Skeleton.Paragraph rows={4} />} loading />
          <span className={styles.srOnly}>正在读取实例端口选项</span>
        </div>
      ) : optionsNotice !== '' || options === undefined ? (
        <div className={styles.errorBox}>
          <InlineNotice
            type="warning"
            title="创建隧道前需要读取实例端口选项"
            description={`${optionsNotice || '端口选项未返回。'}本次没有可提交的表单；请重试读取，已有隧道不受影响。`}
          />
          <div className={styles.toolbarActions}>
            <Button onClick={reloadAll} loading={optionsRes.phase === 'loading'}>
              重试读取选项
            </Button>
            <Button theme="borderless" disabled={posting} onClick={() => setView('list')}>
              返回列表
            </Button>
          </div>
        </div>
      ) : (
        <InstanceTunnelCreate
          instanceId={instanceId}
          instanceName={instanceName}
          options={options}
          busy={busy || optionsRes.phase === 'loading'}
          nodeName={nodeName ?? nodeId}
          onOpenGlobal={onOpenGlobal}
          onBack={() => {
            if (!posting) {
              setView('list');
            }
          }}
          onRefreshAndBack={() => {
            reloadAll();
            setView('list');
          }}
          onAccepted={handleAccepted}
          onPostingChange={setPosting}
        />
      )}
    </Modal>
  );
}
