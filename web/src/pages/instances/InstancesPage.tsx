import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Banner,
  Button,
  Empty,
  Modal,
  Skeleton,
  Table,
  Tag,
  Tooltip,
} from '@douyinfe/semi-ui';
import {
  IconFolderOpen,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconStop,
} from '@douyinfe/semi-icons';
import { instancesApi, type InstanceSummary } from '../../api/instances';
import { PageHeader } from '../../components/PageHeader';
import { useApiResource } from '../../hooks/useApiResource';
import { messageOf } from '../../lib/format';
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

type NoticeTone = 'success' | 'warning' | 'danger';

interface Notice {
  tone: NoticeTone;
  text: string;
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

function powerIconOf(action: PowerAction, spinning: boolean) {
  if (action === 'start') {
    return <IconPlay size="small" />;
  }
  if (action === 'restart') {
    return <IconRefresh size="small" className={spinning ? styles.powerSpin : undefined} />;
  }
  return <IconStop size="small" />;
}

/**
 * 实例列表。两种角色都从顶栏进入；超级管理可创建，普通用户只看到有效分配。
 * 列表不订阅资源流，状态是最近一次读取的运行事实；未知不等于已停止。
 * 整行点击进入详情，右侧保留与原型一致的语义电源按钮（遵循后端能力位与确认语义）。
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
  const [dispatchingMap, setDispatchingMap] = useState<Record<string, PowerAction>>({});
  const [pendingMap, setPendingMap] = useState<Record<string, PowerAction[]>>({});
  const [forceTarget, setForceTarget] = useState<InstanceSummary | null>(null);
  const headingRef = useRef<HTMLDivElement>(null);
  const wasWizard = useRef(false);
  const cancelledRef = useRef(false);

  const load = useCallback(() => instancesApi.list(), []);
  const resource = useApiResource(load, 'instances');
  const reload = resource.reload;
  const instances = resource.data?.instances ?? [];
  const isAdmin = role === 'admin';

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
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

  const startCreate = () => {
    wasWizard.current = true;
    setNotice(null);
    setView('create');
  };

  const finishCancel = () => {
    setView('list');
  };

  const runPower = useCallback(
    async (record: InstanceSummary, action: PowerAction) => {
      setNotice(null);
      setDispatchingMap((prev) => ({ ...prev, [record.id]: action }));
      let operation: Awaited<ReturnType<typeof instanceDetailApi.power>>;
      try {
        operation = await instanceDetailApi.power(record.id, action);
      } catch (error: unknown) {
        if (cancelledRef.current) {
          return;
        }
        setDispatchingMap((prev) => {
          const next = { ...prev };
          delete next[record.id];
          return next;
        });
        setNotice({
          tone: 'danger',
          text: `「${record.name}」${powerActionLabel(action)}未能提交：${messageOf(error)}`,
        });
        reload();
        return;
      }
      if (cancelledRef.current) {
        return;
      }
      setDispatchingMap((prev) => {
        const next = { ...prev };
        delete next[record.id];
        return next;
      });
      setPendingMap((prev) => {
        const current = prev[record.id] ?? [];
        return {
          ...prev,
          [record.id]: current.includes(action) ? current : [...current, action],
        };
      });
      setNotice({
        tone: 'warning',
        text: `已受理「${record.name}」${powerActionLabel(action)}（操作 ${operation.id}），正在等待节点结果…`,
      });
      const refreshTimer = window.setInterval(() => {
        if (!cancelledRef.current) {
          reload();
        }
      }, 1_500);
      try {
        const result = await waitOperation(operation.id, {
          isCancelled: () => cancelledRef.current,
          timeoutMs: 30_000,
        });
        if (cancelledRef.current) {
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
            text: `「${record.name}」${powerResultText(action, 'needsReview')}：${detailText === '' ? '请进入详情核对原操作状态' : detailText}`,
          });
        } else {
          setNotice({
            tone: 'warning',
            text: `「${record.name}」${powerResultText(action, result.phase)}${result.readError === undefined ? '' : `（读取操作失败：${result.readError}）`}。已刷新列表，请以实际状态为准；没有自动重试。`,
          });
        }
      } finally {
        window.clearInterval(refreshTimer);
        if (!cancelledRef.current) {
          setPendingMap((prev) => {
            const remaining = (prev[record.id] ?? []).filter((item) => item !== action);
            const next = { ...prev };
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

  const handlePowerClick = (record: InstanceSummary, action: PowerAction) => {
    if (dispatchingMap[record.id] !== undefined) {
      return;
    }
    if (action === 'forceStop') {
      setForceTarget(record);
      return;
    }
    void runPower(record, action);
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
  const runningCount = instances.filter((item) => isRunningState(item.state)).length;

  const columns = [
    {
      title: '实例',
      dataIndex: 'name',
      render: (_value: unknown, record: InstanceSummary) => {
        const meta = instanceStateMeta(record.state);
        return (
          <div className={styles.instanceCell}>
            <span className={styles.statusDot} data-tone={meta.tone} aria-hidden="true" />
            <div className={styles.cellStack}>
              <div className={styles.instanceTitleRow}>
                <button
                  type="button"
                  className={styles.instanceLink}
                  title={record.name}
                  aria-label={`打开实例 ${record.name}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenInstance(record.id);
                  }}
                >
                  {record.name}
                </button>
                {record.external === true ? (
                  <Tag size="small" color="grey">
                    外部
                  </Tag>
                ) : null}
              </div>
              <span className={`${styles.mono} ${styles.cellMetaEllipsis}`} title={record.id}>
                {shortInstanceId(record.id)}
              </span>
            </div>
          </div>
        );
      },
    },
    {
      title: '节点',
      dataIndex: 'nodeName',
      width: 148,
      render: (_value: unknown, record: InstanceSummary) => (
        <div className={styles.cellStack}>
          <span className={styles.nodeNameText} title={record.nodeName ?? record.nodeId}>
            {record.nodeName === undefined || record.nodeName === '' ? '节点名称未返回' : record.nodeName}
          </span>
          <span className={`${styles.mono} ${styles.cellMetaEllipsis}`} title={record.nodeId}>
            {record.nodeId}
          </span>
        </div>
      ),
    },
    {
      title: '类型',
      dataIndex: 'mode',
      width: 156,
      render: (_value: unknown, record: InstanceSummary) => {
        const mode = instanceModeMeta(record.mode);
        return (
          <div className={styles.cellStack}>
            <Tag size="small" color={mode.tone}>
              {mode.label}
            </Tag>
            {record.runMode !== undefined &&
            record.runMode !== '' &&
            record.runMode !== record.mode ? (
              <span className={styles.cellMetaEllipsis}>
                当前运行 {instanceModeMeta(record.runMode).label}
              </span>
            ) : null}
          </div>
        );
      },
    },
    {
      title: '状态',
      dataIndex: 'state',
      width: 196,
      render: (_value: unknown, record: InstanceSummary) => {
        const meta = instanceStateMeta(record.state);
        const note = instanceStateNote(record);
        return (
          <div className={styles.cellStack}>
            <span className={styles.statusLine}>
              <Tag size="small" color={meta.tone}>
                {meta.label}
              </Tag>
              {record.deleting === true ? (
                <Tag size="small" color="amber">
                  删除中
                </Tag>
              ) : null}
            </span>
            {note === '' ? null : (
              <span className={styles.cellMetaEllipsis} title={note}>
                {note}
              </span>
            )}
          </div>
        );
      },
    },
    {
      title: '到期与分配',
      width: 196,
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
          <div className={styles.cellStack}>
            <span
              className={
                expiry.tone === 'amber'
                  ? `${styles.expiryPrimary} ${styles.warningText}`
                  : styles.expiryPrimary
              }
            >
              {expiry.at === undefined ? expiry.label : `到期 ${expiry.label}`}
            </span>
            <span className={styles.cellMetaEllipsis} title={subText}>
              {subText}
            </span>
          </div>
        );
      },
    },
    {
      title: '电源',
      width: 88,
      align: 'right' as const,
      render: (_value: unknown, record: InstanceSummary) => {
        const activeAction = dispatchingMap[record.id];
        const pendingActions = pendingMap[record.id] ?? [];
        const hasRun = record.runId !== undefined && record.runId !== '';
        const ongoingForeign =
          operationInFlight(record.operationStatus) && pendingActions.length === 0;
        const blocked = new Set<PowerAction>(pendingActions);
        if (pendingActions.length > 0) {
          blocked.add('start');
        }
        if (ongoingForeign) {
          blocked.add('start');
          blocked.add('stop');
          blocked.add('restart');
        }
        const buttons = applyPowerBlocks(
          powerButtons({
            state: record.state,
            hasRun,
            busy: activeAction !== undefined || record.deleting === true,
            gracefulStop: record.gracefulStop === true,
            forceStop: record.forceStop === true,
          }),
          [...blocked],
        );

        return (
          <div
            className={styles.powerCell}
            role="group"
            aria-label={`实例 ${record.name} 电源操作`}
            onClick={(event) => event.stopPropagation()}
          >
            {buttons.map((button) => {
              const isDispatching = activeAction === button.action;
              const isPending = pendingActions.includes(button.action);
              const tipText =
                record.deleting === true
                  ? '实例正在删除流程中，不能派发电源操作。'
                  : isDispatching
                    ? `正在提交${button.label}…`
                    : `${button.label}：${button.hint}`;
              return (
                <Tooltip key={button.action} content={tipText} trigger="hover">
                  <span className={styles.powerTipWrap}>
                    <button
                      type="button"
                      className={styles.powerIconBtn}
                      data-action={button.action}
                      disabled={button.disabled || isDispatching}
                      aria-busy={isDispatching || isPending ? true : undefined}
                      aria-label={`${button.label}实例 ${record.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        handlePowerClick(record, button.action);
                      }}
                    >
                      {powerIconOf(button.action, isDispatching || isPending)}
                    </button>
                  </span>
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
          description={
            isAdmin
              ? '实例定义与运行事实来自节点；面板保存分配、期限与调度。点击任意实例行进入详情，右侧可直接操作电源。'
              : '这里只显示分配给你且仍在有效期内的实例；点击任意实例行进入详情，到期、撤销或封禁后不能继续访问。'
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
        <div role="status" aria-live="polite">
          <Banner
            type={notice.tone}
            fullMode={false}
            bordered
            icon={null}
            description={notice.text}
            onClose={() => setNotice(null)}
          />
        </div>
      )}

      {resource.error === undefined ? null : (
        <div role="alert">
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            title="读取实例列表失败"
            description={`${resource.error}${
              resource.data === undefined ? '' : '；当前显示上次成功读取的列表，可刷新重试。'
            }`}
          />
        </div>
      )}

      {resource.data === undefined && resource.error !== undefined ? (
        <div className={styles.rowActions}>
          <Button icon={<IconRefresh />} onClick={reload}>
            重试读取实例列表
          </Button>
        </div>
      ) : null}

      <section className={styles.listCard} aria-label="实例列表">
        <div className={styles.listCardHead}>
          <span className={pageStyles.metaText}>
            点击实例行直接进入控制台与详情；未知状态不会被当成已停止，电源操作严格遵循节点能力位。
          </span>
          <span className={styles.listCountChip}>
            {instances.length > 0 ? (
              <>
                运行 <b>{runningCount}</b> / 共 <b>{instances.length}</b> 个实例
              </>
            ) : (
              <>
                共 <b>0</b> 个实例
              </>
            )}
          </span>
        </div>

        <div className={styles.listCardBody}>
          {firstLoading ? (
            <div
              className={pageStyles.skeletonBox}
              style={{ border: 0, borderRadius: 0 }}
              role="status"
              aria-live="polite"
              aria-busy="true"
            >
              <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
            </div>
          ) : (
            <Table
              size="small"
              className={styles.listTable}
              dataSource={instances}
              columns={columns}
              rowKey="id"
              loading={resource.phase === 'loading'}
              pagination={LIST_PAGINATION}
              onRow={(record) => ({
                className: styles.clickableRow,
                onClick: (event) => {
                  if (record === undefined) {
                    return;
                  }
                  const selection = window.getSelection()?.toString();
                  if (selection !== undefined && selection.length > 0) {
                    return;
                  }
                  const target = event.target as HTMLElement | null;
                  if (target?.closest('button, a, input, [role="group"]') !== null) {
                    return;
                  }
                  onOpenInstance(record.id);
                },
              })}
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
          )}
        </div>
      </section>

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
            void runPower(target, 'forceStop');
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
