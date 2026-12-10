import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import {
  Button,
  Empty,
  Modal,
  Skeleton,
  Table,
  Tag,
  Tooltip,
  Typography,
} from '@douyinfe/semi-ui';
import { ToastNotice } from '../../components/ToastNotice';
import {
  IconFolderOpen,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconStop,
} from '@douyinfe/semi-icons';
import { instancesApi, type InstanceSummary } from '../../api/instances';
import { PageHeader } from '../../components/PageHeader';
import { StatusDot } from '../../components/StatusDot';
import { useApiResource } from '../../hooks/useApiResource';
import { messageOf } from '../../lib/format';
import { BatchPower } from './BatchPower';
import { CreateInstanceWizard } from './CreateInstanceWizard';
import { NodeBasePathDialog } from './NodeBasePathDialog';
import { instanceDetailApi, waitOperation } from './detail/api';
import {
  applyPowerBlocks,
  isRunningState,
  operationDetailText,
  operationInFlight,
  powerActionLabel,
  powerButtons,
  powerResultText,
  type PowerAction,
} from './detail/power';
import {
  assignmentText,
  expiryPolicyText,
  instanceExpiryMeta,
  instanceModeMeta,
  instanceStateMeta,
  instanceStateNote,
  shortInstanceId,
} from './model';
import pageStyles from '../page.module.css';
import styles from './instances.module.css';

type NoticeTone = 'success' | 'warning' | 'danger' | 'info';

interface Notice {
  tone: NoticeTone;
  text: string;
}

interface PendingRowOp {
  operationId: string;
  action: PowerAction;
}

/** 客户端分页：列表接口一次返回全部可访问实例，避免大列表一次挂载过多行 */
const LIST_PAGINATION = {
  pageSize: 20,
  showSizeChanger: true,
  pageSizeOpts: [20, 50, 100],
  showTotal: true,
};

interface InstancesPageProps {
  role: string;
  onOpenInstance: (instanceId: string) => void;
  /** 从详情页返回时由外壳传入的提示（如删除成功）；显示后回调清空 */
  externalNotice?: Notice | null;
  onExternalNoticeHandled?: () => void;
}

function powerButtonIcon(action: PowerAction) {
  if (action === 'start') {
    return <IconPlay />;
  }
  if (action === 'restart') {
    return <IconRefresh />;
  }
  return <IconStop />;
}

function powerButtonClass(action: PowerAction): string {
  switch (action) {
    case 'start':
      return `${styles.powerIconBtn} ${styles.powerIconStart}`;
    case 'restart':
      return `${styles.powerIconBtn} ${styles.powerIconRestart}`;
    case 'stop':
      return `${styles.powerIconBtn} ${styles.powerIconStop}`;
    case 'forceStop':
      return `${styles.powerIconBtn} ${styles.powerIconForceStop}`;
  }
}

function shouldIgnoreRowClick(event: MouseEvent): boolean {
  const selection = window.getSelection?.()?.toString() ?? '';
  if (selection.trim() !== '') {
    return true;
  }
  const target = event.target as HTMLElement | null;
  if (target === null) {
    return false;
  }
  return target.closest('button, a, input, select, textarea, label, [role="button"], .semi-button, .semi-checkbox') !== null;
}

/**
 * 实例列表。两种角色都从顶栏进入；超级管理可创建，普通用户只看到有效分配。
 * 行高紧凑，整行点击（及键盘 Enter/Space）直接进入详情；右侧提供语义电源图标按钮。
 * 列表不订阅资源流，状态是最近一次读取的运行事实；未知不等于已停止。
 */
export function InstancesPage({
  role,
  onOpenInstance,
  externalNotice,
  onExternalNoticeHandled,
}: InstancesPageProps) {
  const [view, setView] = useState<'list' | 'create'>('list');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [basePathOpen, setBasePathOpen] = useState(false);
  const [dispatchingById, setDispatchingById] = useState<Record<string, PowerAction>>({});
  const [pendingById, setPendingById] = useState<Record<string, PendingRowOp[]>>({});
  const [forceTarget, setForceTarget] = useState<InstanceSummary | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  const headingRef = useRef<HTMLDivElement>(null);
  const wasWizard = useRef(false);
  const unmountedRef = useRef(false);

  const load = useCallback(() => instancesApi.list(), []);
  const resource = useApiResource(load, 'instances');
  const reloadResource = resource.reload;
  const reload = useCallback(() => {
    setSelectedIds([]);
    reloadResource();
  }, [reloadResource]);
  const instances = resource.data?.instances ?? [];
  const currentPage = Math.min(page, Math.max(1, Math.ceil(instances.length / pageSize)));
  const pageInstances = instances.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const selected = pageInstances.filter((instance) => selectedIds.includes(instance.id));
  const isAdmin = role === 'admin';

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    if (view === 'list' && wasWizard.current) {
      wasWizard.current = false;
      reload();
      headingRef.current?.focus();
    }
  }, [view, reload]);

  useEffect(() => {
    if (externalNotice === undefined || externalNotice === null) {
      return;
    }
    setNotice(externalNotice);
    onExternalNoticeHandled?.();
  }, [externalNotice, onExternalNoticeHandled]);

  const runRowPower = useCallback(
    async (record: InstanceSummary, action: PowerAction) => {
      setNotice(null);
      setDispatchingById((previous) => ({ ...previous, [record.id]: action }));

      let operation: Awaited<ReturnType<typeof instanceDetailApi.power>>;
      try {
        operation = await instanceDetailApi.power(record.id, action);
      } catch (error: unknown) {
        if (unmountedRef.current) {
          return;
        }
        setDispatchingById((previous) => {
          const next = { ...previous };
          delete next[record.id];
          return next;
        });
        setNotice({
          tone: 'danger',
          text: `「${record.name}」${powerActionLabel(action)}未能提交：${messageOf(error)}。没有自动重试。`,
        });
        reload();
        return;
      }

      if (unmountedRef.current) {
        return;
      }

      setDispatchingById((previous) => {
        const next = { ...previous };
        delete next[record.id];
        return next;
      });
      setPendingById((previous) => ({
        ...previous,
        [record.id]: [
          ...(previous[record.id] ?? []).filter((item) => item.operationId !== operation.id),
          { operationId: operation.id, action },
        ],
      }));
      setNotice({
        tone: 'info',
        text: `已受理「${record.name}」的${powerActionLabel(action)}（操作 ${operation.id}），等待节点结果。`,
      });

      const refreshTimer = window.setInterval(() => {
        if (!unmountedRef.current) {
          reload();
        }
      }, 1_500);

      try {
        const result = await waitOperation(operation.id, {
          isCancelled: () => unmountedRef.current,
          timeoutMs: 30_000,
        });
        if (unmountedRef.current) {
          return;
        }
        const detailText = operationDetailText(result.operation);
        if (result.phase === 'completed') {
          setNotice({
            tone: 'success',
            text: `${powerResultText(action, 'completed')}（${record.name}）`,
          });
        } else if (result.phase === 'failed') {
          setNotice({
            tone: 'danger',
            text: `「${record.name}」${powerResultText(action, 'failed')}：${detailText === '' ? '节点未给出原因' : detailText}`,
          });
        } else if (result.phase === 'needsReview') {
          setNotice({
            tone: 'warning',
            text: `「${record.name}」${powerResultText(action, 'needsReview')}：${detailText === '' ? '请按操作编号核对实际状态' : detailText}`,
          });
        } else {
          setNotice({
            tone: 'warning',
            text: `「${record.name}」${powerResultText(action, result.phase)}${result.readError === undefined ? '' : `（读取操作失败：${result.readError}）`}。已刷新列表，请以实际状态为准；没有自动重试。`,
          });
        }
      } finally {
        window.clearInterval(refreshTimer);
        if (!unmountedRef.current) {
          setPendingById((previous) => {
            const remaining = (previous[record.id] ?? []).filter(
              (item) => item.operationId !== operation.id,
            );
            const next = { ...previous };
            if (remaining.length === 0) {
              delete next[record.id];
            } else {
              next[record.id] = remaining;
            }
            return next;
          });
          reload();
        }
      }
    },
    [reload],
  );

  const handleRowPowerClick = (record: InstanceSummary, action: PowerAction) => {
    if (dispatchingById[record.id] !== undefined) {
      return;
    }
    if (action === 'forceStop') {
      setForceTarget(record);
      return;
    }
    void runRowPower(record, action);
  };

  const startCreate = () => {
    wasWizard.current = true;
    setNotice(null);
    setView('create');
  };

  const finishCancel = () => {
    setView('list');
  };

  if (view === 'create') {
    return (
      <CreateInstanceWizard
        onCancel={finishCancel}
        onCreated={(instanceId, name) => {
          setNotice({
            tone: 'success',
            text: `已创建实例「${name}」（ID ${instanceId}），当前为已停止状态；可在详情中配置分配与启动。`,
          });
          setView('list');
        }}
        onNeedsReview={(message) => {
          setNotice({ tone: 'warning', text: message });
          setView('list');
        }}
      />
    );
  }

  const firstLoading = resource.data === undefined && resource.error === undefined;

  const columns = [
    {
      title: '实例',
      dataIndex: 'name',
      width: 260,
      render: (_value: unknown, record: InstanceSummary) => (
        <div className={styles.compactCell}>
          <div className={styles.instanceNameRow}>
            <Typography.Text
              strong
              className={styles.instanceNameLink}
              ellipsis={{ showTooltip: true }}
              style={{ maxWidth: 200 }}
            >
              {record.name}
            </Typography.Text>
            {record.external === true ? (
              <Tag size="small" type="ghost" color="grey">
                外部
              </Tag>
            ) : null}
          </div>
          <span className={`${styles.mono} ${styles.compactMeta}`} title={record.id}>
            {shortInstanceId(record.id)}
          </span>
        </div>
      ),
    },
    {
      title: '节点',
      dataIndex: 'nodeName',
      width: 190,
      render: (_value: unknown, record: InstanceSummary) => (
        <div className={styles.compactCell}>
          <Typography.Text ellipsis={{ showTooltip: true }} style={{ maxWidth: 168 }}>
            {record.nodeName === undefined || record.nodeName === '' ? '节点名称未返回' : record.nodeName}
          </Typography.Text>
          <span className={`${styles.mono} ${styles.compactMetaSingle}`} title={record.nodeId}>
            {record.nodeId}
          </span>
        </div>
      ),
    },
    {
      title: '类型',
      dataIndex: 'mode',
      width: 136,
      render: (_value: unknown, record: InstanceSummary) => {
        const mode = instanceModeMeta(record.mode);
        return (
          <div className={styles.compactCell}>
            <Tag size="small" type="light" color={mode.tone}>
              {mode.label}
            </Tag>
            {record.runMode !== undefined &&
            record.runMode !== '' &&
            record.runMode !== record.mode ? (
              <span className={styles.compactMeta}>
                运行 {instanceModeMeta(record.runMode).label}
              </span>
            ) : null}
          </div>
        );
      },
    },
    {
      title: '状态',
      dataIndex: 'state',
      width: 230,
      render: (_value: unknown, record: InstanceSummary) => {
        const meta = instanceStateMeta(record.state);
        const note = instanceStateNote(record);
        return (
          <div className={styles.compactCell}>
            <span className={styles.statusLine}>
              <StatusDot tone={meta.tone} pulse={isRunningState(record.state)} />
              <Tag size="small" type="light" color={meta.tone}>
                {meta.label}
              </Tag>
              {record.deleting === true ? (
                <Tag size="small" type="light" color="red">
                  删除中
                </Tag>
              ) : null}
            </span>
            {note === '' ? null : (
              <span className={styles.compactMetaSingle} title={note}>
                {note}
              </span>
            )}
          </div>
        );
      },
    },
    {
      title: isAdmin ? '到期与分配' : '到期策略',
      width: 220,
      render: (_value: unknown, record: InstanceSummary) => {
        const expiry = instanceExpiryMeta(record);
        const subText = isAdmin
          ? `${assignmentText(record.memberIds)} · ${expiryPolicyText(expiry)}`
          : expiry.at === undefined
            ? '不限期，不会自动到期'
            : expiry.expired
              ? '已到期，不能继续访问'
              : '到期后不能继续访问';
        return (
          <div className={styles.compactCell}>
            <span className={expiry.tone === 'amber' ? styles.warningText : styles.compactPrimary}>
              {expiry.label}
            </span>
            <span className={styles.compactMetaSingle} title={subText}>
              {subText}
            </span>
          </div>
        );
      },
    },
    {
      title: '电源',
      align: 'right' as const,
      width: 112,
      render: (_value: unknown, record: InstanceSummary) => {
        const hasRun = record.runId !== undefined && record.runId.trim() !== '';
        const rowDispatching = dispatchingById[record.id];
        const rowPending = pendingById[record.id] ?? [];
        const foreignInFlight =
          record.operationId !== undefined &&
          operationInFlight(record.operationStatus) &&
          !rowPending.some((op) => op.operationId === record.operationId);

        const blocked = new Set<PowerAction>();
        for (const op of rowPending) {
          blocked.add(op.action);
        }
        if (rowPending.length > 0) {
          blocked.add('start');
        }
        if (foreignInFlight) {
          blocked.add('start');
          blocked.add('stop');
          blocked.add('restart');
        }

        const buttons = applyPowerBlocks(
          powerButtons({
            state: record.state,
            hasRun,
            busy: record.deleting === true || rowDispatching !== undefined,
            gracefulStop: record.gracefulStop === true,
            forceStop: record.forceStop === true,
          }),
          [...blocked],
        );

        return (
          <div
            className={styles.powerIconGroup}
            role="group"
            aria-label={`实例 ${record.name} 的电源操作`}
            onClick={(event) => event.stopPropagation()}
          >
            {buttons.map((button) => {
              const tip =
                record.deleting === true
                  ? '实例正在删除流程中，不能派发电源操作。'
                  : `${button.label}：${button.hint}`;
              return (
                <Tooltip key={button.action} content={tip} trigger="hover">
                  <Button
                    size="small"
                    type={
                      button.action === 'restart'
                        ? 'warning'
                        : button.action === 'stop' || button.action === 'forceStop'
                          ? 'danger'
                          : 'tertiary'
                    }
                    theme={button.action === 'forceStop' ? 'solid' : 'light'}
                    icon={powerButtonIcon(button.action)}
                    className={powerButtonClass(button.action)}
                    loading={rowDispatching === button.action}
                    disabled={button.disabled}
                    aria-label={`${button.label}实例 ${record.name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleRowPowerClick(record, button.action);
                    }}
                  />
                </Tooltip>
              );
            })}
          </div>
        );
      },
    },
  ];

  return (
    <div className={pageStyles.page}>
      <div ref={headingRef} tabIndex={-1}>
        <PageHeader
          title="实例列表"
          badge={<span className={pageStyles.countBadge}>{instances.length} 个实例</span>}
          description={
            isAdmin
              ? '实例定义与运行事实来自节点；面板保存分配、期限与调度。点击任意实例行即可进入控制台与详情，右侧电源按钮受后端能力与在办操作约束。'
              : '这里只显示分配给你且仍在有效期内的实例；点击任意实例行可进入控制台，到期、撤销或封禁后不能继续访问。'
          }
          actions={
            <>
              <Button
                icon={<IconRefresh />}
                loading={resource.phase === 'loading'}
                onClick={() => {
                  setNotice(null);
                  reload();
                }}
              >
                刷新
              </Button>
              {isAdmin ? (
                <Button icon={<IconFolderOpen />} onClick={() => setBasePathOpen(true)}>
                  节点目录起点
                </Button>
              ) : null}
              {isAdmin ? (
                <Button icon={<IconPlus />} theme="solid" type="primary" onClick={startCreate}>
                  创建实例
                </Button>
              ) : null}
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

      {resource.error === undefined ? null : (
        <ToastNotice
          type="danger"
          title="读取实例列表失败"
          description={`${resource.error}${
            resource.data === undefined ? '' : '；当前显示上次成功读取的列表，可刷新重试。'
          }`}
        />
      )}

      {resource.data === undefined && resource.error !== undefined ? (
        <div className={styles.rowActions}>
          <Button icon={<IconRefresh />} onClick={reload}>
            重试读取实例列表
          </Button>
        </div>
      ) : null}

      {firstLoading ? (
        <div className={pageStyles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
        </div>
      ) : (
        <section className={pageStyles.tableCard} aria-label="实例数据表">
          <div className={pageStyles.tableCardHeader}>
            <span className={pageStyles.metaText}>
              列表不订阅资源流；状态、最后观测与到期为最近一次读取的结果。点击整行进入详情；未知状态不会被当成已停止。
            </span>
            <span className={pageStyles.countBadge}>共 {instances.length} 项</span>
          </div>
          <BatchPower selected={selected} onClear={() => setSelectedIds([])} onRefresh={reload} />
          <div className={`${pageStyles.tableCardBody} ${styles.instanceTableWrap}`}>
            <Table
              className={
                instances.length > 0
                  ? `${pageStyles.table} ${pageStyles.tableMin980}`
                  : pageStyles.table
              }
              dataSource={pageInstances}
              columns={columns}
              rowKey="id"
              rowSelection={{
                selectedRowKeys: selected.map((item) => item.id),
                disabled: resource.phase === 'loading',
                getCheckboxProps: (record: InstanceSummary) => ({ 'aria-label': `选择实例 ${record.name}`, disabled: resource.phase === 'loading' }),
                onChange: (keys) => setSelectedIds((keys ?? []).map(String).filter((id) => pageInstances.some((item) => item.id === id))),
              }}
              size="small"
              loading={resource.phase === 'loading'}
              pagination={instances.length > 20 ? {
                ...LIST_PAGINATION, currentPage, pageSize, total: instances.length,
                onChange: (nextPage: number, nextSize: number) => {
                  setSelectedIds([]);
                  setPage(nextPage);
                  setPageSize(nextSize);
                },
              } : false}
              onRow={(record) => {
                if (record === undefined) {
                  return {};
                }
                return {
                  className: styles.clickableRow,
                  tabIndex: 0,
                  'aria-label': `打开实例 ${record.name}`,
                  onClick: (event: MouseEvent) => {
                    if (shouldIgnoreRowClick(event)) {
                      return;
                    }
                    onOpenInstance(record.id);
                  },
                  onKeyDown: (event: KeyboardEvent) => {
                    if (event.target !== event.currentTarget) {
                      return;
                    }
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onOpenInstance(record.id);
                    }
                  },
                } as Record<string, unknown>;
              }}
              empty={
                <div className={styles.emptyBox}>
                  <Empty
                    title={isAdmin ? '还没有创建实例' : '还没有分配给你的实例'}
                    description={
                      isAdmin
                        ? '用右上角「创建实例」选择节点与运行方式；前四步只维护草稿，最后一步提交。'
                        : '请联系超级管理分配实例；分配后刷新本页即可看到。'
                    }
                  />
                  {isAdmin ? (
                    <Button icon={<IconPlus />} theme="solid" type="primary" onClick={startCreate}>
                      创建实例
                    </Button>
                  ) : null}
                </div>
              }
            />
          </div>
        </section>
      )}

      <Modal
        title={forceTarget === null ? '立即终止' : `立即终止：${forceTarget.name}`}
        visible={forceTarget !== null}
        width={480}
        maskClosable={false}
        onCancel={() => setForceTarget(null)}
        onOk={() => {
          const target = forceTarget;
          setForceTarget(null);
          if (target !== null) {
            void runRowPower(target, 'forceStop');
          }
        }}
        okText="立即终止"
        okType="danger"
        cancelText="取消"
      >
        <p className={styles.dialogNote}>
          立即终止只对仍在等待的原停止任务生效：对原代次的原生进程树或容器直接强停，不再等待旧停止任务排完。
          可能丢失未保存的游戏进度；受理回执不等于已退出，结果以节点返回的原代次状态为准。
        </p>
      </Modal>

      {isAdmin && basePathOpen ? (
        <NodeBasePathDialog visible onClose={() => setBasePathOpen(false)} />
      ) : null}
    </div>
  );
}
