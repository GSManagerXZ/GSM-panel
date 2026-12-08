import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, Empty, Modal, Skeleton, Tag, Toast, Tooltip, Typography } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconArrowLeft,
  IconChevronRight,
  IconClock,
  IconCopy,
  IconDelete,
  IconEdit,
  IconFolderOpen,
  IconHistory,
  IconPulse,
  IconRefresh,
  IconServer,
  IconSetting,
  IconTerminal,
  IconUserGroup,
} from '@douyinfe/semi-icons';
import { instanceDetailApi, instanceExtras, requireInstanceVersion, waitOperation } from './api';
import {
  describeEditOperation,
  isRunningState,
  operationDetailText,
  operationInFlight,
  powerActionLabel,
  powerResultText,
  readSaveReceipt,
  resourceCapable,
  savedConfigRows,
  terminalCapable,
  formatUptime,
  type PowerAction,
} from './model';
import { TerminalPanel } from './terminal/TerminalPanel';
import { showTerminal } from './streams';
import { ResourcePanel } from './resources/ResourcePanel';
import { PowerBar } from './PowerBar';
import { EditInstanceDialog, type EditDraft } from './dialogs/EditInstanceDialog';
import { AssignDialog } from './dialogs/AssignDialog';
import { DeleteDialog } from './dialogs/DeleteDialog';
import { OperationDialog } from './dialogs/OperationDialog';
import { useApiResource } from '../../../hooks/useApiResource';
import { useSession } from '../../../auth/SessionProvider';
import { instancesApi, type InstanceDetail } from '../../../api/instances';
import { messageOf } from '../../../lib/format';
import { copyWithNotice } from '../../../lib/clipboard';
import {
  assignmentText,
  expiryPolicyText,
  formatUtcTimestamp,
  instanceExpiryMeta,
  instanceModeMeta,
  instanceStateMeta,
  instanceStateNote,
  shortInstanceId,
} from '../model';
import styles from './detail.module.css';

export interface InstanceDetailPageProps {
  /** 面板实例 ID（路由参数），只当不透明字符串 */
  instanceId: string;
  /** 返回实例列表 */
  onBack: () => void;
  /** 删除走到可信终态后由列表提示；不传时退回 onBack */
  onDeleted?: (name: string) => void;
}

type Tone = 'success' | 'warning' | 'danger' | 'info';

interface Notice {
  tone: Tone;
  text: string;
}

/** 已受理、还在等终态的操作：只阻塞同名动作，不连坐「立即终止」 */
interface PendingOperation {
  operationId: string;
  action: PowerAction;
  text: string;
}

const SECTION_KEYS = ['console', 'resources', 'config'] as const;
type SectionKey = (typeof SECTION_KEYS)[number];

/**
 * 实例详情：身份与电源、终端或状态、前台资源、已保存配置。
 * 运行事实来自节点经面板的转发；本页只消费，不自行推断退出、运行代次或资源值。
 */
export function InstanceDetailPage({ instanceId, onBack, onDeleted }: InstanceDetailPageProps) {
  const { state: sessionState } = useSession();
  const isAdmin = sessionState.user?.role === 'admin';

  const load = useCallback(() => instancesApi.get(instanceId), [instanceId]);
  const detail = useApiResource(load, instanceId);
  const denied = detail.error !== undefined && /返回 (401|403|404)/.test(detail.error);
  const instance = denied || detail.dataKey !== instanceId ? undefined : detail.data;

  const [notice, setNotice] = useState<Notice | null>(null);
  const [dispatching, setDispatching] = useState<PowerAction | null>(null);
  const [pendingOps, setPendingOps] = useState<PendingOperation[]>([]);
  const [confirmForce, setConfirmForce] = useState(false);
  const [editing, setEditing] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [activeSection, setActiveSection] = useState<SectionKey>('console');
  const [copyStatus, setCopyStatus] = useState('');
  const [operationOpen, setOperationOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const headingRef = useRef<HTMLDivElement>(null);
  const workDirRef = useRef<HTMLElement>(null);
  const cancelledRef = useRef(false);
  const previousIdRef = useRef(instanceId);
  const terminalIdentityRef = useRef({ instanceId, runId: '' });
  if (terminalIdentityRef.current.instanceId !== instanceId) {
    terminalIdentityRef.current = { instanceId, runId: '' };
  }
  if (instance?.runId) terminalIdentityRef.current.runId = instance.runId;
  /** 换实例时递增：旧的异步回调凭代次号丢弃，不把上一实例的结果写进新页面 */
  const generationRef = useRef(0);

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
    };
  }, []);

  // 换实例：重置页内状态（含确认弹窗）并让未完成的异步回调失效
  useEffect(() => {
    if (previousIdRef.current === instanceId) {
      return;
    }
    previousIdRef.current = instanceId;
    generationRef.current += 1;
    setNotice(null);
    setEditing(false);
    setAssigning(false);
    setDeleting(false);
    setOperationOpen(false);
    setConfirmForce(false);
    setPendingOps([]);
    setDispatching(null);
    setCopyStatus('');
    setActiveSection('console');
  }, [instanceId]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const stateMeta = instanceStateMeta(instance?.state);
  const modeMeta = instanceModeMeta(instance?.mode);
  const expiryMeta = useMemo(
    () =>
      instanceExpiryMeta({
        expiresAt: instance?.expiresAt,
        autoDelete: instance?.autoDelete,
        deleteAfterDays: instance?.deleteAfterDays,
      }),
    [instance?.autoDelete, instance?.deleteAfterDays, instance?.expiresAt],
  );
  const extras = instance === undefined ? {} : instanceExtras(instance);
  // 两个流只认服务器核实的布尔位 === true（后端按实际运行代次计算）；位缺失不猜支持
  const terminalAvailable = terminalCapable({ terminal: instance?.terminal });
  const retainedTerminalRef = useRef({ instanceId, visible: false });
  if (retainedTerminalRef.current.instanceId !== instanceId) retainedTerminalRef.current = { instanceId, visible: false };
  if (terminalAvailable) retainedTerminalRef.current.visible = true;
  if (instance?.state === 'running' && !terminalAvailable) retainedTerminalRef.current.visible = false;
  const terminalView = instance !== undefined && showTerminal(
    terminalAvailable, instance.state, instance.mode, instance.runMode, retainedTerminalRef.current.visible,
  );
  const showResources = resourceCapable({ resources: instance?.resources });

  const title = instance?.name ?? '实例详情';
  useEffect(() => {
    const previous = document.title;
    document.title = `${title} · 实例 · GSManager 面板`;
    return () => {
      document.title = previous;
    };
  }, [title]);

  useEffect(() => {
    headingRef.current?.focus();
  }, [instanceId, instance?.id]);

  const showNotice = useCallback((tone: Tone, text: string) => {
    setNotice({ tone, text });
  }, []);

  const reload = detail.reload;

  // 停止后没有实时流监视撤权；仅前台在上次请求结束后继续核对。
  useEffect(() => {
    if (!terminalView || (instance?.state !== 'stopped' && instance?.state !== 'exited') || detail.phase === 'loading' || denied) return;
    const refreshVisible = () => {
      if (document.visibilityState === 'visible') reload();
    };
    const timer = window.setTimeout(refreshVisible, 2_000);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [terminalView, instance?.state, detail.phase, detail.updatedAt, detail.error, denied, reload]);

  const runPower = useCallback(
    async (action: PowerAction, instanceName: string) => {
      const generation = generationRef.current;
      setNotice(null);
      setDispatching(action);
      let operation: Awaited<ReturnType<typeof instanceDetailApi.power>>;
      try {
        operation = await instanceDetailApi.power(instanceId, action);
      } catch (error: unknown) {
        if (generationRef.current !== generation) {
          return;
        }
        // 没有受理回执：按钮立即恢复，可以重试或先核对状态
        setDispatching(null);
        showNotice('danger', `${powerActionLabel(action)}未能提交：${messageOf(error)}`);
        reload();
        return;
      }
      if (generationRef.current !== generation) {
        return;
      }
      // 到这里才是「已受理」；HTTP 之前不写受理文案
      setDispatching(null);
      const pending: PendingOperation = {
        operationId: operation.id,
        action,
        text: `已受理：${powerActionLabel(action)}（操作 ${operation.id}），等待节点结果；不影响其他仍可用的动作。`,
      };
      setPendingOps((previous) => [...previous.filter((item) => item.operationId !== operation.id), pending]);
      // 轮询期间持续刷新真实详情：停止中、forceStop 能立即用上新状态，不靠前端假设
      const refreshTimer = window.setInterval(() => {
        if (!cancelledRef.current && generationRef.current === generation) {
          reload();
        }
      }, 1_200);
      try {
        const result = await waitOperation(operation.id, {
          isCancelled: () => cancelledRef.current || generationRef.current !== generation,
          timeoutMs: 30_000,
        });
        if (generationRef.current !== generation) {
          return;
        }
        const detailText = operationDetailText(result.operation);
        if (result.phase === 'completed') {
          showNotice('success', `${powerResultText(action, 'completed')}（${instanceName}）`);
        } else if (result.phase === 'failed') {
          showNotice(
            'danger',
            `${powerResultText(action, 'failed')}：${detailText === '' ? '节点未给出原因' : detailText}`,
          );
        } else if (result.phase === 'needsReview') {
          showNotice(
            'warning',
            `${powerResultText(action, 'needsReview')}：${detailText === '' ? '请按操作编号核对实际状态' : detailText}`,
          );
        } else {
          showNotice(
            'warning',
            `${powerResultText(action, result.phase)}${result.readError === undefined ? '' : `（读取操作失败：${result.readError}）`}。已刷新详情，请以实际状态与节点任务为准；没有自动重试。`,
          );
        }
      } finally {
        window.clearInterval(refreshTimer);
        if (generationRef.current === generation) {
          setPendingOps((previous) => previous.filter((item) => item.operationId !== operation.id));
          reload();
        }
      }
    },
    [instanceId, reload, showNotice],
  );

  const handlePower = (action: PowerAction) => {
    if (instance === undefined || dispatching !== null) {
      return;
    }
    if (action === 'forceStop') {
      setConfirmForce(true);
      return;
    }
    void runPower(action, instance.name);
  };

  const handleSaveEdit = async (draft: EditDraft, restart: boolean) => {
    if (instance === undefined) {
      return;
    }
    const generation = generationRef.current;
    const payload = {
      version: requireInstanceVersion(instance.version),
      name: draft.name,
      workDir: draft.workDir,
      directoryView: draft.directoryView,
      directoryGeneration: draft.directoryGeneration,
      createDirectory: draft.createDirectory,
      config: draft.config,
      restart,
      stopInput: draft.stopInput,
      };
    const saved = await instanceDetailApi.update(instanceId, payload);
    if (generationRef.current !== generation) {
      return;
    }
    const receipt = readSaveReceipt(saved);
    if (receipt.kind === 'malformed') {
      // 后端只回 OperationView，没有「直接返回实例」的旧接口。
      // id 为空、缺 action/edit|restart、status 为空都当成无法确认，不能报保存成功。
      throw new Error(
        '保存回执不符合操作契约（缺少操作编号、动作或状态），不能确认是否已保存。请关闭后刷新实例核对版本与配置，再决定是否重试；不要直接重复提交。',
      );
    }

    const operation = receipt.operation;
    const restartOperation = (operation.action ?? '').trim().toLowerCase() === 'restart';
    // action=restart 的回执本身就说明保存已完成、重启已派发：立即关闭弹窗，
    // 否则模态层会在重启期间挡住「立即终止」。保存阶段的结果以这份回执为准。
    if (restartOperation) {
      setEditing(false);
    }
    setPendingOps((previous) => [
      ...previous.filter((item) => item.operationId !== operation.id),
      {
        operationId: operation.id,
        action: 'restart',
        text: `已受理：${restartOperation ? '保存并重启' : restart ? '保存配置（重启未派发）' : '保存配置'}（操作 ${operation.id}），等待节点结果。`,
      },
    ]);
    const refreshTimer = window.setInterval(() => {
      if (!cancelledRef.current && generationRef.current === generation) {
        reload();
      }
    }, 1_200);
    try {
      const waited = await waitOperation(operation.id, {
        isCancelled: () => cancelledRef.current || generationRef.current !== generation,
        timeoutMs: 30_000,
      });
      if (generationRef.current !== generation) {
        return;
      }
      const outcome = describeEditOperation({
        action: operation.action,
        status: waited.operation?.status ?? operation.status,
        restartRequested: restart,
        message: operation.message,
        steps: waited.operation?.steps ?? operation.steps,
        readError: waited.readError,
      });
      if (outcome.saved) {
        setEditing(false);
        showNotice(outcome.tone, outcome.text);
        reload();
        return;
      }
      // 保存未确认：保留弹窗与输入，让用户核对后再决定
      throw new Error(outcome.text);
    } finally {
      window.clearInterval(refreshTimer);
      if (generationRef.current === generation) {
        setPendingOps((previous) => previous.filter((item) => item.operationId !== operation.id));
        reload();
      }
    }
  };

  const sections = useMemo(() => {
    const list: Array<{ key: SectionKey; label: string; icon: ReactNode }> = [
      { key: 'console', label: '控制台', icon: <IconTerminal /> },
    ];
    if (showResources) {
      list.push({ key: 'resources', label: '前台资源', icon: <IconPulse /> });
    }
    if (isAdmin) {
      list.push({ key: 'config', label: '已保存配置', icon: <IconSetting /> });
    }
    return list;
  }, [isAdmin, showResources]);

  const focusSection = (key: SectionKey) => {
    setActiveSection(key);
    const heading = document.getElementById(`instance-${key}-title`);
    heading?.focus({ preventScroll: true });
    document.getElementById(`instance-${key}`)?.scrollIntoView({ block: 'start' });
  };

  const handleCopyWorkDir = async () => {
    if (instance === undefined) {
      return;
    }
    const outcome = await copyWithNotice(instance.workDir, '工作目录', workDirRef.current);
    setCopyStatus(outcome);
  };

  if (instance === undefined) {
    const loadError = detail.error;
    const denied = loadError !== undefined && /返回 (403|404)/.test(loadError);
    return (
      <div className={styles.page}>
        <div className={styles.loadingTop}>
          <Button theme="borderless" icon={<IconArrowLeft />} onClick={onBack}>
            返回实例列表
          </Button>
        </div>
        {loadError === undefined ? (
          <div className={styles.loadingBox} role="status" aria-live="polite" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={10} />} loading />
          </div>
        ) : (
          <>
            <Banner
              type={denied ? 'warning' : 'danger'}
              fullMode={false}
              bordered
              icon={null}
              title={denied ? '没有访问权限或实例不存在' : '读取实例详情失败'}
              description={
                denied
                  ? `${loadError}。可能未分配给当前账号、已被删除，或已到期失去访问权限。`
                  : `${loadError}。可以重试；不会因此派发任何操作。`
              }
            />
            <div className={styles.actions}>
              <Button icon={<IconRefresh />} onClick={reload}>
                重试读取
              </Button>
              <Button onClick={onBack}>返回实例列表</Button>
            </div>
          </>
        )}
      </div>
    );
  }

  const running = isRunningState(instance.state);
  const hasRun = instance.runId !== undefined && instance.runId !== '';
  // 只有在办操作才屏蔽冲突动作；completed/failed/needsReview 是历史结果，不挡电源
  const operationOngoing = operationInFlight(extras.operationStatus);
  const foreignOperation =
    extras.operationId !== undefined &&
    operationOngoing &&
    !pendingOps.some((operation) => operation.operationId === extras.operationId);
  const blockedActions = (() => {
    const blocked = new Set<PowerAction>();
    for (const operation of pendingOps) {
      blocked.add(operation.action);
    }
    // 有任何在办操作时都不另开新代次；强停由状态与 forceStop 能力决定，不在这里连坐
    if (pendingOps.length > 0) {
      blocked.add('start');
    }
    if (foreignOperation) {
      blocked.add('start');
      blocked.add('stop');
      blocked.add('restart');
    }
    return [...blocked];
  })();
  const blockedReason = extras.deleting
    ? '实例正在删除流程中，不能派发电源、编辑或分配操作。'
    : undefined;
  // 终端与资源的能力在上面按实际运行代次算好，这里不再按已保存配置重复推断
  const savedModeHasTerminal = instance.mode === 'pty' || instance.mode === 'docker';
  const uptime = formatUptime(instance.run?.startedAt, now);
  const stateNote = instanceStateNote({
    state: instance.state,
    observedAt: instance.observedAt,
    expiryPending: extras.expiryPending === true,
  });
  const configRows = savedConfigRows(instance.config);

  return (
    <div className={styles.page}>
      <div className={styles.shell}>
        <aside className={styles.rail} aria-label="实例功能">
          <div className={styles.railHead}>
            <Button
              theme="borderless"
              icon={<IconArrowLeft />}
              className={styles.backButton}
              onClick={onBack}
            >
              返回实例列表
            </Button>
          </div>

          <nav className={styles.railNav} aria-label="实例分区">
            {sections.map((section) => (
              <Button
                key={section.key}
                theme="borderless"
                icon={section.icon}
                className={
                  activeSection === section.key
                    ? `${styles.railItem} ${styles.railItemActive}`
                    : styles.railItem
                }
                aria-current={activeSection === section.key ? 'true' : undefined}
                onClick={() => focusSection(section.key)}
              >
                {section.label}
              </Button>
            ))}
          </nav>

          {isAdmin ? (
            <div className={styles.railActions}>
              <p className={styles.railLabel}>实例管理</p>
              <Button
                theme="borderless"
                icon={<IconEdit />}
                className={styles.railAction}
                aria-haspopup="dialog"
                disabled={extras.deleting}
                onClick={() => setEditing(true)}
              >
                编辑实例
                <IconChevronRight className={styles.railChevron} aria-hidden="true" />
              </Button>
              <Button
                theme="borderless"
                icon={<IconUserGroup />}
                className={styles.railAction}
                aria-haspopup="dialog"
                disabled={extras.deleting}
                onClick={() => setAssigning(true)}
              >
                分配实例
                <IconChevronRight className={styles.railChevron} aria-hidden="true" />
              </Button>
              <Button
                theme="borderless"
                type="danger"
                icon={<IconDelete />}
                className={styles.railAction}
                aria-haspopup="dialog"
                disabled={extras.deleting}
                onClick={() => setDeleting(true)}
              >
                删除实例
              </Button>
            </div>
          ) : (
            <p className={styles.railNote}>
              你以普通用户身份访问：可以查看状态与可见资源、使用电源和适用的终端；没有编辑、分配、目录浏览或删除权限。
            </p>
          )}
        </aside>

        <div className={styles.main}>
          <header className={styles.hero}>
            <div className={styles.identity}>
              <span className={styles.avatar} aria-hidden="true">
                <IconServer />
              </span>
              <div className={styles.identityText}>
                <div className={styles.titleRow} ref={headingRef} tabIndex={-1}>
                  <span className={styles.statusDot} data-tone={stateMeta.tone} aria-hidden="true" />
                  <Typography.Title heading={4} component="h1" className={styles.title}>
                    {instance.name}
                  </Typography.Title>
                  <Tag size="small" color={stateMeta.tone}>
                    {stateMeta.label}
                  </Tag>
                  {extras.deleting ? (
                    <Tag size="small" color="red">
                      删除中
                    </Tag>
                  ) : null}
                  {extras.expiryPending ? (
                    <Tag size="small" color="amber">
                      到期，待停机
                    </Tag>
                  ) : null}
                  {expiryMeta.expired && !extras.expiryPending ? (
                    <Tag size="small" color="amber">
                      已到期
                    </Tag>
                  ) : null}
                </div>
                <div className={styles.metaLine}>
                  <span className={styles.metaPill}>
                    {instance.nodeName ?? instance.nodeId} · {modeMeta.label}
                  </span>
                  <span className={styles.mono} title={instance.id}>
                    ID {shortInstanceId(instance.id)}
                  </span>
                  {instance.runId === undefined || instance.runId === '' ? null : (
                    <span className={styles.mono} title={instance.runId}>
                      代次 {shortInstanceId(instance.runId)}
                    </span>
                  )}
                  {instance.runMode === undefined || instance.runMode === instance.mode ? null : (
                    <span>当前运行 {instanceModeMeta(instance.runMode).label}</span>
                  )}
                </div>
              </div>
            </div>
            <div className={styles.heroActions}>
              <PowerBar
                state={instance.state}
                hasRun={hasRun}
                busy={dispatching !== null}
                activeAction={dispatching}
                gracefulStop={extras.gracefulStop === true}
                forceStop={extras.forceStop === true}
                blockedActions={blockedActions}
                blockedReason={blockedReason}
                onAction={handlePower}
                trailing={
                  <Tooltip content="重新读取实例详情与运行状态" trigger="hover">
                    <button
                      type="button"
                      className={styles.refreshIconBtn}
                      aria-label="刷新实例详情"
                      disabled={detail.phase === 'loading'}
                      onClick={() => {
                        setNotice(null);
                        reload();
                      }}
                    >
                      <IconRefresh
                        size="small"
                        className={detail.phase === 'loading' ? styles.powerSpin : undefined}
                      />
                    </button>
                  </Tooltip>
                }
              />
            </div>
          </header>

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

          {detail.error === undefined ? null : (
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              title="刷新详情失败"
              description={`${detail.error}。当前显示上一次成功读取的结果；可重试，不会自动重放已发出的操作。`}
            />
          )}

          {extras.deleting ? (
            <Banner
              type="danger"
              fullMode={false}
              bordered
              icon={null}
              title="该实例正在删除流程中"
              description="面板不会派发新的电源、编辑或分配操作。删除是否彻底完成以删除清单与操作结果为准，不从列表消失推断成功。"
            />
          ) : null}

          {extras.expiryPending ? (
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              title="已到期，等待停机"
              description="到期意图已保存。节点恢复在线或面板重新启动后会先核对最新策略与原运行代次，再补停；界面不声称断网时也能准点物理停机。"
            />
          ) : null}

          {expiryMeta.expired ? (
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              description={`${expiryMeta.label} 已到期：${
                isAdmin
                  ? `普通用户的操作已被阻止，${expiryPolicyText(expiryMeta)}。续期不会自动开机。`
                  : '本实例已到期，操作与长连接会被关闭；需要续期请联系超级管理。'
              }`}
            />
          ) : null}

          {extras.operationId === undefined || !isAdmin ? null : (
            <div className={styles.operationNotice}>
              <p className={styles.operationText}>
                {operationOngoing
                  ? `当前有操作在办（#${extras.operationId}${
                      extras.operationStatus === undefined ? '' : `，${extras.operationStatus}`
                    }）：只阻塞会与它冲突的动作；「立即终止」仍按实际状态与 forceStop 能力单独判断。`
                  : `最近操作 #${extras.operationId} 已结束${
                      extras.operationStatus === undefined ? '' : `（${extras.operationStatus}）`
                    }；历史结果不屏蔽电源。`}
              </p>
              <Button
                size="small"
                theme="borderless"
                icon={<IconHistory />}
                onClick={() => setOperationOpen(true)}
              >
                查看操作步骤
              </Button>
            </div>
          )}

          <section id="instance-console" aria-labelledby="instance-console-title">
            <div className={styles.sectionHead}>
              <h2 className={styles.sectionTitle} id="instance-console-title" tabIndex={-1}>
                控制台
              </h2>
              <span className={styles.sectionMeta}>
                {terminalView
                  ? '运行时连接当前代次；停止后保留本页已收到的输出，刷新不可恢复'
                  : savedModeHasTerminal
                    ? '程序未运行，没有可附着的终端；启动后这里显示实时终端'
                    : '普通进程没有网页终端或命令输入'}
              </span>
            </div>

            {terminalView ? (
              <>
                <TerminalPanel
                  key={`${instance.id}:${terminalIdentityRef.current.runId}`}
                  instanceId={instance.id}
                  instanceName={instance.name}
                  state={instance.state}
                  runId={instance.runId}
                  capable={terminalAvailable}
                  onAccessLost={reload}
                  onExited={reload}
                />
                <p className={styles.note}>
                  打开终端到实际输入之间不创建进程；离开页面只退订。审计至多记录一次「使用实例终端」，不记录按键、命令或输出。
                </p>
              </>
            ) : (
              <div className={styles.statusPanel}>
                <p className={styles.statusPanelTitle}>
                  <IconTerminal aria-hidden="true" />{' '}
                  {savedModeHasTerminal ? '当前没有可附着的终端' : '该实例类型没有网页终端'}
                </p>
                <p className={styles.note}>
                  {savedModeHasTerminal
                    ? '程序未运行，没有运行代次可供附着，因此不建立终端连接也不发输入；启动后这里会显示实时终端。'
                    : '普通进程由宿主直接运行，不提供键盘输入或伪终端；这里不显示空终端。状态、电源与可用的资源读数在下方。'}
                </p>
                <dl className={styles.dl}>
                  <div>
                    <dt>当前状态</dt>
                    <dd>
                      <Tag size="small" color={stateMeta.tone}>
                        {stateMeta.label}
                      </Tag>
                      {stateNote === '' ? null : <span className={styles.note}> {stateNote}</span>}
                    </dd>
                  </div>
                  <div>
                    <dt>运行代次</dt>
                    <dd className={styles.mono}>{instance.runId ?? '没有正在运行的代次'}</dd>
                  </div>
                  <div>
                    <dt>运行时长</dt>
                    <dd>{running && uptime !== '' ? uptime : '未在运行或未返回启动时间'}</dd>
                  </div>
                </dl>
              </div>
            )}
          </section>

          <section aria-label="运行事实">
            <div className={styles.factGrid}>
              <article className={styles.fact}>
                <p className={styles.factLabel}>
                  <IconServer size="small" className={styles.factIcon} aria-hidden="true" />
                  <span>节点与类型</span>
                </p>
                <p className={styles.factValue}>{instance.nodeName ?? instance.nodeId}</p>
                <p className={styles.factSub}>
                  {modeMeta.label}
                  {modeMeta.known ? '' : '（未识别的类型，按后端原值显示）'}
                </p>
                <p className={`${styles.factSubMono} ${styles.mono}`} title={instance.nodeId}>
                  {instance.nodeId}
                </p>
              </article>

              <article className={styles.fact}>
                <p className={styles.factLabel}>
                  <IconClock size="small" className={styles.factIcon} aria-hidden="true" />
                  <span>运行状态</span>
                </p>
                <div className={styles.factStatusRow}>
                  <span className={styles.factStatusLeft}>
                    <span className={styles.statusDot} data-tone={stateMeta.tone} aria-hidden="true" />
                    <Tag size="small" color={stateMeta.tone}>
                      {stateMeta.label}
                    </Tag>
                  </span>
                  {running && uptime !== '' ? (
                    <span className={`${styles.factUptime} ${styles.mono}`}>{uptime}</span>
                  ) : null}
                </div>
                <p className={styles.factSub}>
                  {stateNote === '' ? `实例 ID ${shortInstanceId(instance.id)}` : stateNote}
                </p>
              </article>

              {isAdmin ? (
                <article className={styles.fact}>
                  <p className={styles.factLabel}>
                    <IconFolderOpen size="small" className={styles.factIcon} aria-hidden="true" />
                    <span>工作目录</span>
                  </p>
                  <div className={styles.factPathRow}>
                    <span
                      ref={workDirRef}
                      className={`${styles.factPathText} ${styles.mono}`}
                      title={(instance.workDir ?? '') === '' ? undefined : instance.workDir}
                    >
                      {(instance.workDir ?? '') === '' ? '未返回' : instance.workDir}
                    </span>
                    <Tooltip content="复制工作目录" trigger="hover">
                      <button
                        type="button"
                        className={styles.factCopyBtn}
                        aria-label="复制工作目录"
                        disabled={(instance.workDir ?? '') === ''}
                        onClick={() => void handleCopyWorkDir()}
                      >
                        <IconCopy size="small" />
                      </button>
                    </Tooltip>
                  </div>
                  {instance.createDirectory === true ? (
                    <p className={styles.factSub}>提交时会创建缺失的目录</p>
                  ) : null}
                  {copyStatus === '' ? null : (
                    <p className={styles.factSub} role="status">
                      {copyStatus}
                    </p>
                  )}
                </article>
              ) : null}

              <article className={styles.fact}>
                <p className={styles.factLabel}>
                  <IconUserGroup size="small" className={styles.factIcon} aria-hidden="true" />
                  <span>{isAdmin ? '分配与到期' : '到期时间'}</span>
                </p>
                <p className={styles.factValue}>
                  {isAdmin ? assignmentText(instance.memberIds) : '按分配关系访问本实例'}
                </p>
                <p className={styles.factSub}>
                  {expiryMeta.at === undefined ? expiryMeta.label : `${expiryMeta.label}（UTC）`}
                  {' · '}
                  {expiryPolicyText(expiryMeta)}
                </p>
              </article>
            </div>
          </section>

          {showResources ? (
            <ResourcePanel
              instanceId={instance.id}
              mode={instance.mode}
              state={instance.state}
              runId={instance.runId}
              capable={showResources}
            />
          ) : null}

          {isAdmin ? (
            <section className={styles.section} id="instance-config" aria-labelledby="instance-config-title">
              <div className={styles.sectionHead}>
                <h2 className={styles.sectionTitle} id="instance-config-title" tabIndex={-1}>
                  已保存配置
                </h2>
                <span className={styles.sectionMeta}>下次启动生效；当前运行代次的启动命令不由本页推断</span>
              </div>

              <div className={styles.configGrid}>
                <article className={styles.panel}>
                  <h3 className={styles.subTitle}>当前运行</h3>
                  {hasRun ? (
                    <dl className={styles.dl}>
                      <div>
                        <dt>运行代次</dt>
                        <dd className={styles.mono}>{instance.runId}</dd>
                      </div>
                      <div>
                        <dt>运行方式</dt>
                        <dd>{instance.runMode ?? '未返回'}</dd>
                      </div>
                      <div>
                        <dt>启动时间</dt>
                        <dd>{formatUtcTimestamp(instance.run?.startedAt)}</dd>
                      </div>
                      <div>
                        <dt>终端尺寸</dt>
                        <dd>
                          {instance.run?.cols === undefined || instance.run?.rows === undefined
                            ? '未返回'
                            : `${instance.run.cols} × ${instance.run.rows}`}
                        </dd>
                      </div>
                      <div>
                        <dt>最近观测</dt>
                        <dd>{formatUtcTimestamp(instance.observedAt)}</dd>
                      </div>
                    </dl>
                  ) : (
                    <p className={styles.note}>当前没有正在运行的代次；下方是下次启动会使用的配置。</p>
                  )}
                </article>

                <article className={styles.panel}>
                  <h3 className={styles.subTitle}>已保存定义</h3>
                  {instance.config === undefined ? (
                    <Empty
                      title="详情没有返回已保存配置"
                      description="可能不是管理员，或后端尚未返回配置字段；本页不猜测参数。"
                    />
                  ) : (
                    <dl className={styles.dl}>
                      {configRows.map(([label, value]) => (
                        <div key={label}>
                          <dt>{label}</dt>
                          <dd className={styles.wrapAny}>{value}</dd>
                        </div>
                      ))}
                      {instance.mode === 'pty' ? (
                        <div>
                          <dt>正常停止输入</dt>
                          <dd>
                            {instance.stopInput === undefined || instance.stopInput === null || instance.stopInput === ''
                              ? '未设置（使用平台默认停止方式）'
                              : `已设置 ${new TextEncoder().encode(instance.stopInput).length} 字节（内容不显示）`}
                          </dd>
                        </div>
                      ) : null}
                    </dl>
                  )}
                </article>
              </div>
            </section>
          ) : null}

          <p className={styles.note}>
            实例定义与运行事实来自节点；授权、到期与调度由面板保存。界面只呈现后端与节点给出的值：
            未知状态不会被当作已停止，缺失的资源项不填 0，受理回执不代表动作完成。
          </p>
        </div>
      </div>

      <Modal
        title={`立即终止：${instance.name}`}
        visible={confirmForce}
        width={480}
        maskClosable={false}
        onCancel={() => setConfirmForce(false)}
        onOk={() => {
          setConfirmForce(false);
          void runPower('forceStop', instance.name);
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

      {isAdmin ? (
        <EditInstanceDialog
          key={`edit-${instance.id}`}
          visible={editing}
          instance={instance as InstanceDetail}
          onClose={() => setEditing(false)}
          onSave={handleSaveEdit}
        />
      ) : null}

      {isAdmin ? (
        <AssignDialog
          key={`assign-${instance.id}`}
          visible={assigning}
          instance={instance as InstanceDetail}
          onClose={() => setAssigning(false)}
          onSaved={(updated) => {
            setAssigning(false);
            showNotice('success', `已更新「${updated.name}」的分配与期限。`);
            reload();
          }}
        />
      ) : null}

      {isAdmin ? (
        <DeleteDialog
          key={`delete-${instance.id}`}
          visible={deleting}
          instance={instance as InstanceDetail}
          onClose={() => setDeleting(false)}
          onDeleted={(name) => {
            setDeleting(false);
            Toast.success({ content: `已提交并完成删除「${name}」`, duration: 3 });
            if (onDeleted !== undefined) {
              onDeleted(name);
            } else {
              onBack();
            }
          }}
        />
      ) : null}

      {isAdmin && extras.operationId !== undefined ? (
        <OperationDialog
          visible={operationOpen}
          operationId={extras.operationId}
          onClose={() => setOperationOpen(false)}
        />
      ) : null}

      {pendingOps.length === 0 ? null : (
        <div className={styles.pendingStack} role="status" aria-live="polite">
          {pendingOps.map((operation) => (
            <p key={operation.operationId} className={styles.pendingLine}>
              <IconAlertCircle aria-hidden="true" /> {operation.text}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
