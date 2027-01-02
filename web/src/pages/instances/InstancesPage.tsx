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
  Dropdown,
  Empty,
  Input,
  Modal,
  Pagination,
  Select,
  Skeleton,
  Table,
  Tag,
  Tooltip,
  Typography,
} from '@douyinfe/semi-ui';
import {
  IconActivity,
  IconAlertTriangle,
  IconBolt,
  IconCommentStroked,
  IconCopy,
  IconDelete,
  IconEdit,
  IconFolderOpen,
  IconLayers,
  IconMinusCircle,
  IconMore,
  IconPlay,
  IconPlayCircle,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconServer,
  IconStop,
  IconTemplate,
  IconUserAdd,
} from '@douyinfe/semi-icons';
import {
  DEFAULT_INSTANCE_PAGE_SIZE,
  INSTANCE_PAGE_SIZE_OPTIONS,
  instancesApi,
  type InstanceDetail,
  type InstanceStatusFilter,
  type InstanceSummary,
} from '../../api/instances';
import { TASKS_RELEASED_EVENT } from '../../api/tasks';
import { InlineNotice } from '../../components/InlineNotice';
import { PageHeader } from '../../components/PageHeader';
import { ToastNotice } from '../../components/ToastNotice';
import { useApiResource } from '../../hooks/useApiResource';
import { messageOf } from '../../lib/format';
import { AssignDialog } from './detail/dialogs/AssignDialog';
import { DeleteDialog } from './detail/dialogs/DeleteDialog';
import { EditInstanceDialog, type EditDraft } from './detail/dialogs/EditInstanceDialog';
import { BatchDeleteDialog } from './BatchDeleteDialog';
import { BatchPower } from './BatchPower';
import { CloneInstanceDialog } from './CloneInstanceDialog';
import { CreateInstanceWizard } from './CreateInstanceWizard';
import { NodeBasePathDialog } from './NodeBasePathDialog';
import { instanceMarketTag } from '../deployments/model';
import { instanceDetailApi, waitOperation } from './detail/api';
import {
  applyPowerBlocks,
  blockPowerForOffline,
  describeEditOperation,
  operationActive,
  operationDetailText,
  operationInFlight,
  powerActionLabel,
  powerButtons,
  powerResultText,
  powerSuccessText,
  readSaveReceipt,
  requireInstanceVersion,
  type PowerAction,
} from './detail/power';
import {
  formatInstanceResourceSummary,
  instanceListExpiryView,
  instanceListPlatformView,
  instanceListStatusView,
  instanceResourceKey,
} from './listModel';
import { InstanceModeCell } from './ModeVisual';
import { InstancePlatformBadge } from './PlatformVisual';
import { clampMenuPosition, rowMenuItems, withCloneTemplate, type RowMenuAction } from './rowMenuModel';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { CloneTemplateDialog } from '../instanceTemplates/CloneTemplateDialog';
import { InstanceAskDialog } from './InstanceAskDialog';
import { InstanceStatusSymbol } from './StatusSymbol';
import { useInstanceListResources } from './useInstanceListResources';
import {
  describeInstanceListConditions,
  INSTANCE_STATUS_FILTER_OPTIONS,
  instancePageRangeText,
  instanceStatusOf,
  isInstanceListFiltered,
  isInstanceStatusFilter,
  nodeFilterOptions,
  normalizeInstanceListPage,
  resolveOutOfRangePage,
  showNodeFilter,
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

const PAGE_SIZE_OPTS: number[] = [...INSTANCE_PAGE_SIZE_OPTIONS];

/** 筛选下拉里「不筛选」的哨兵值：不与任何状态值或节点编号混淆，不会发送给后端 */
const FILTER_ALL = '__all__';

const STATUS_FILTER_SELECT_OPTIONS = [
  { value: FILTER_ALL, label: '全部' },
  ...INSTANCE_STATUS_FILTER_OPTIONS,
];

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
  return (
    target.closest(
      'button, a, input, select, textarea, label, [role="button"], .semi-button, .semi-checkbox, .semi-dropdown',
    ) !== null
  );
}

/** 行管理菜单的预估尺寸：用于把右键锚点收进视口，具体渲染交给 Semi 定位 */
const ROW_MENU_ESTIMATED_SIZE = { width: 168, height: 208 };
const ROW_MENU_TEMPLATE_SIZE = { width: 184, height: 288 };

/** 关闭过渡期间保留最后一份目标，避免条件卸载直接跳过 Semi Modal 的退出动画 */
function useRetainedTarget<T>(value: T | null): T | null {
  const [snapshot, setSnapshot] = useState<T | null>(value);
  useEffect(() => {
    if (value !== null) {
      setSnapshot(value);
    }
  }, [value]);
  return value ?? snapshot;
}

function rowMenuIcon(action: RowMenuAction) {
  switch (action) {
    case 'ask':
      return <IconCommentStroked />;
    case 'edit':
      return <IconEdit />;
    case 'clone':
      return <IconCopy />;
    case 'cloneToTemplate':
      return <IconTemplate />;
    case 'assign':
      return <IconUserAdd />;
    case 'delete':
      return <IconDelete />;
  }
}

/**
 * 实例列表。两种角色都从顶栏进入；超级管理可创建，普通用户只看到有效分配。
 * 分页与搜索均由后端执行（默认每页 20 项）；整行点击（及键盘 Enter/Space）直接进入详情。
 * 对运行中且支持资源统计的实例按当前页拉取一次最新快照，不做持续自动刷新。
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
  const [rowMenu, setRowMenu] = useState<{ x: number; y: number; instance: InstanceSummary } | null>(null);
  const [rowActionLoading, setRowActionLoading] = useState<RowMenuAction | null>(null);
  const [askTarget, setAskTarget] = useState<InstanceSummary | null>(null);
  const [editTarget, setEditTarget] = useState<InstanceDetail | null>(null);
  const [assignTarget, setAssignTarget] = useState<InstanceDetail | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<InstanceDetail | null>(null);
  const [cloneTarget, setCloneTarget] = useState<InstanceSummary | null>(null);
  const [cloneTemplateTarget, setCloneTemplateTarget] = useState<InstanceSummary | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [resourceRefreshNonce, setResourceRefreshNonce] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_INSTANCE_PAGE_SIZE);
  const [searchDraft, setSearchDraft] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<InstanceStatusFilter | ''>('');
  const [nodeFilter, setNodeFilter] = useState('');
  const retainedCloneTarget = useRetainedTarget(cloneTarget);
  const retainedEditTarget = useRetainedTarget(editTarget);
  const retainedAssignTarget = useRetainedTarget(assignTarget);
  const retainedDeleteTarget = useRetainedTarget(deleteTarget);
  const retainedAskTarget = useRetainedTarget(askTarget);

  const headingRef = useRef<HTMLDivElement>(null);
  const wasWizard = useRef(false);
  const unmountedRef = useRef(false);
  const reloadRef = useRef<() => void>(() => {});

  const queryKey = JSON.stringify([page, pageSize, appliedQuery, statusFilter, nodeFilter]);
  const load = useCallback(
    () =>
      instancesApi.list({
        page,
        pageSize,
        query: appliedQuery,
        status: statusFilter,
        nodeId: nodeFilter,
      }),
    [page, pageSize, appliedQuery, statusFilter, nodeFilter],
  );
  const resource = useApiResource(load, queryKey);
  const reloadResource = resource.reload;
  reloadRef.current = reloadResource;

  const reload = useCallback(() => {
    setSelectedIds([]);
    reloadResource();
  }, [reloadResource]);

  const isCurrentData = resource.data !== undefined && resource.dataKey === queryKey;
  const pageData = normalizeInstanceListPage(resource.data, page, pageSize);
  const pageInstances = pageData.instances;
  const selected = isCurrentData
    ? pageInstances.filter((instance) => selectedIds.includes(instance.id))
    : [];
  const isAdmin = role === 'admin';
  const nodeMode = useNodeMode();
  const templatesAvailable = isAdmin && !nodeMode.preview.active && nodeMode.view?.mode === 'multi';
  const resourceSnapshots = useInstanceListResources(
    pageInstances,
    view === 'list' && isCurrentData && resource.phase !== 'loading',
    resourceRefreshNonce,
  );

  // 列表里有实例的操作仍在正常推进（普通暂断时后端保持在途）时，页面可见则只读刷新列表，
  // 让终态与自动释放后的可派发状态自动显示；页面隐藏时暂停，不发送任何写请求。
  const hasOngoingOnPage =
    view === 'list' &&
    isCurrentData &&
    pageInstances.some(
      (record) =>
        record.status === 'normal' &&
        record.operationId !== undefined &&
        operationActive(record.operationStatus),
    );
  useEffect(() => {
    if (!hasOngoingOnPage || resource.phase === 'loading') {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        reloadResource();
      }
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [hasOngoingOnPage, reloadResource, resource.phase]);

  // 任务中心解除占用后，保留当前筛选与选择，只读重读列表以更新可派发状态与操作标签
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const onReleased = () => reloadResource();
    window.addEventListener(TASKS_RELEASED_EVENT, onReleased);
    return () => window.removeEventListener(TASKS_RELEASED_EVENT, onReleased);
  }, [reloadResource]);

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

  useEffect(() => {
    if (resource.phase !== 'ready' || !isCurrentData) {
      return;
    }
    const redirectPage = resolveOutOfRangePage(page, pageData.totalPages, pageInstances.length);
    if (redirectPage !== undefined && redirectPage !== page) {
      setSelectedIds([]);
      setPage(redirectPage);
    }
  }, [resource.phase, isCurrentData, page, pageData.totalPages, pageInstances.length]);

  const submitSearch = useCallback(() => {
    const trimmed = searchDraft.trim();
    setSelectedIds([]);
    if (trimmed === appliedQuery) {
      if (page !== 1) {
        setPage(1);
      } else {
        reloadResource();
      }
      return;
    }
    setAppliedQuery(trimmed);
    setPage(1);
  }, [searchDraft, appliedQuery, page, reloadResource]);

  const clearSearch = useCallback(() => {
    setSearchDraft('');
    setSelectedIds([]);
    if (appliedQuery !== '') {
      setAppliedQuery('');
      setPage(1);
    }
  }, [appliedQuery]);

  // 筛选变化回到第 1 页并丢弃已选行：选中的实例可能已不在结果里，不能继续用于批量电源
  const changeStatusFilter = useCallback((value: unknown) => {
    const next = typeof value === 'string' && isInstanceStatusFilter(value) ? value : '';
    setSelectedIds([]);
    setStatusFilter(next);
    setPage(1);
  }, []);

  const changeNodeFilter = useCallback((value: unknown) => {
    setSelectedIds([]);
    setNodeFilter(typeof value === 'string' && value !== FILTER_ALL ? value : '');
    setPage(1);
  }, []);

  const clearAllConditions = useCallback(() => {
    setSearchDraft('');
    setSelectedIds([]);
    setAppliedQuery('');
    setStatusFilter('');
    setNodeFilter('');
    setPage(1);
  }, []);

  const handlePaginationChange = useCallback(
    (nextPage: number, nextSize: number) => {
      setSelectedIds([]);
      if (nextSize !== pageSize) {
        setPageSize(nextSize);
        setPage(1);
        return;
      }
      setPage(Math.max(1, nextPage));
    },
    [pageSize],
  );

  const runRowPower = useCallback(async (record: InstanceSummary, action: PowerAction) => {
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
      reloadRef.current();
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

    const refreshTimer = window.setInterval(() => {
      if (!unmountedRef.current) {
        reloadRef.current();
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
          text: powerSuccessText(action, record.name),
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
        reloadRef.current();
      }
    }
  }, []);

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

  // 右键菜单打开时按 Escape、滚动页面或窗口尺寸变化自动关闭；Semi 已处理点击外部关闭
  const rowMenuOpen = rowMenu !== null;
  useEffect(() => {
    if (!rowMenuOpen) {
      return;
    }
    const close = () => setRowMenu(null);
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [rowMenuOpen]);

  const openRowContextMenu = (event: MouseEvent, instance: InstanceSummary) => {
    // 两种角色都可右键打开菜单使用「询问 AI」；编辑、克隆、分配、删除只对超管返回
    event.preventDefault();
    const clamped = clampMenuPosition(
      event.clientX,
      event.clientY,
      (templatesAvailable ? ROW_MENU_TEMPLATE_SIZE : ROW_MENU_ESTIMATED_SIZE).width,
      (templatesAvailable ? ROW_MENU_TEMPLATE_SIZE : ROW_MENU_ESTIMATED_SIZE).height,
      window.innerWidth,
      window.innerHeight,
    );
    setRowMenu({ x: clamped.x, y: clamped.y, instance });
  };

  /**
   * 行内管理动作：编辑/分配/删除需要完整 InstanceDetail（版本、成员与期限），
   * 先按原实例读取再打开对应弹窗；克隆直接用列表行（目录建议来自 workDir）。
   * 读取中防重复点击，失败弹错不打开任何弹窗。
   */
  const runRowAction = (action: RowMenuAction, record: InstanceSummary) => {
    setRowMenu(null);
    setNotice(null);
    if (action === 'ask') {
      // 打开询问弹窗（本地状态，不发 API 请求）；实例与节点的名称编号在弹窗内固定
      setAskTarget(record);
      return;
    }
    if (action === 'clone') {
      setCloneTarget(record);
      return;
    }
    if (action === 'cloneToTemplate') {
      setCloneTemplateTarget(record);
      return;
    }
    if (rowActionLoading !== null) {
      return;
    }
    setRowActionLoading(action);
    instancesApi
      .get(record.id)
      .then((detail) => {
        if (action === 'edit') {
          setEditTarget(detail);
        } else if (action === 'assign') {
          setAssignTarget(detail);
        } else {
          setDeleteTarget(detail);
        }
      })
      .catch((error: unknown) => {
        setNotice({
          tone: 'danger',
          text: `读取实例「${record.name}」详情失败：${messageOf(error)}。请重试；未派发任何操作。`,
        });
      })
      .finally(() => setRowActionLoading(null));
  };

  // 由列表直接打开的编辑弹窗：保存链路与详情页一致（PUT + 轮询 + 结果口径）
  const handleRowEditSave = async (draft: EditDraft, restart: boolean) => {
    const target = editTarget;
    if (target === null) {
      return;
    }
    const payload = {
      version: requireInstanceVersion(target.version),
      name: draft.name,
      workDir: draft.workDir,
      directoryView: draft.directoryView,
      directoryGeneration: draft.directoryGeneration,
      createDirectory: draft.createDirectory,
      config: draft.config,
      restart,
      stopInput: draft.stopInput,
      ...(draft.portChanges === undefined || draft.portChanges.length === 0
        ? {}
        : { portChanges: draft.portChanges }),
      ...(draft.storageQuotaMb === undefined
        ? {}
        : { storageQuotaMb: draft.storageQuotaMb }),
      ...(draft.gamePresetId === undefined ? {} : { gamePresetId: draft.gamePresetId }),
    };
    const saved = await instanceDetailApi.update(target.id, payload);
    const receipt = readSaveReceipt(saved);
    if (receipt.kind === 'malformed') {
      throw new Error('保存回执不完整（缺少操作编号、动作或状态）。请刷新实例后核对配置。');
    }
    const operation = receipt.operation;
    const waited = await waitOperation(operation.id, {
      isCancelled: () => false,
      timeoutMs: 30_000,
    });
    const outcome = describeEditOperation({
      action: operation.action,
      status: waited.operation?.status ?? operation.status,
      restartRequested: restart,
      message: operation.message,
      steps: waited.operation?.steps ?? operation.steps,
      readError: waited.readError,
    });
    if (outcome.saved) {
      setEditTarget(null);
      setNotice({ tone: outcome.tone, text: outcome.text });
      reloadResource();
      return;
    }
    // 保存未确认：抛回弹窗保留输入，由用户核对后再决定
    throw new Error(outcome.text);
  };

  const handleRowSaveStorageQuota = async (storageQuotaMb: number | null) => {
    const target = editTarget;
    if (target === null) {
      return;
    }
    const updated = await instanceDetailApi.setStorageQuota(target.id, {
      version: requireInstanceVersion(target.version),
      storageQuotaMb,
    });
    if (updated === undefined || updated === null || (updated.id ?? '') !== target.id) {
      throw new Error('磁盘配额保存回执与当前实例不符；请刷新后核对。');
    }
    const sync = updated.storage?.syncStatus;
    const message =
      sync === 'synced'
        ? '磁盘配额已保存并同步到节点；是否解除锁定以最新详情为准，实例不会自动启动。'
        : sync === 'pending'
          ? '磁盘配额已保存，节点尚未确认同步；是否解除锁定以最新详情为准，实例不会自动启动。'
          : '磁盘配额已保存，节点同步暂不可用；是否解除锁定以最新详情为准，实例不会自动启动。';
    setEditTarget(null);
    setNotice({ tone: sync === 'synced' ? 'success' : 'warning', text: message });
    reloadResource();
  };

  const handleRowSavePreset = async (gamePresetId: string) => {
    const target = editTarget;
    if (target === null) {
      return;
    }
    const updated = await instanceDetailApi.setGamePreset(target.id, {
      version: requireInstanceVersion(target.version),
      gamePresetId,
    });
    if (updated === undefined || updated === null || (updated.id ?? '') !== target.id) {
      throw new Error('游戏预设保存回执与当前实例不符；请刷新后核对。');
    }
    setEditTarget(null);
    setNotice({ tone: 'success', text: '已保存游戏预设：仅更新面板元数据，不影响节点配置与运行代次。' });
    reloadResource();
  };

  /** 超管的行管理菜单内容；右键菜单与触屏「更多」下拉共用同一份清单 */
  const rowMenuRender = (
    instance: InstanceSummary,
    busy: boolean,
    onPick: (action: RowMenuAction) => void,
  ) => {
    const items = rowMenuItems(instance, isAdmin ? 'admin' : 'user');
    const menuItems = withCloneTemplate(items, instance, templatesAvailable);
    const deletingItem = menuItems.find((item) => item.action === 'delete');
    const deleteLabel = deletingItem?.label ?? '删除';
    const deleteReason = deletingItem?.reason ?? '';
    return (
      <Dropdown.Menu>
        {menuItems
          .filter((item) => item.action !== 'delete')
          .map((item) => (
            <Dropdown.Item
              key={item.action}
              icon={rowMenuIcon(item.action)}
              disabled={item.disabled || busy}
              onClick={() => onPick(item.action)}
            >
              <span
                title={item.reason === '' ? item.label : `${item.label}（${item.reason}）`}
              >
                {item.label}
                {item.reason === '' ? null : (
                  <span className={styles.rowMenuReason}>{item.reason}</span>
                )}
              </span>
            </Dropdown.Item>
          ))}
        {isAdmin ? (
          <>
            <Dropdown.Divider />
            <Dropdown.Item
              icon={rowMenuIcon('delete')}
              type="danger"
              disabled={deleteReason !== '' || busy}
              onClick={() => onPick('delete')}
            >
              <span title={deleteReason === '' ? `${deleteLabel}实例` : `${deleteLabel}（${deleteReason}）`}>
                {deleteReason === '' ? deleteLabel : `${deleteLabel}（${deleteReason}）`}
              </span>
            </Dropdown.Item>
          </>
        ) : null}
      </Dropdown.Menu>
    );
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
        onCreated={(_instanceId, name) => {
          setNotice({
            tone: 'success',
            text: `已创建实例「${name}」，当前为已停止状态；可在详情中配置分配与启动。`,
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
  const firstLoadFailed = resource.data === undefined && resource.error !== undefined;
  const hasSearch = appliedQuery !== '';
  const isFiltered = isInstanceListFiltered({
    query: appliedQuery,
    status: statusFilter,
    nodeId: nodeFilter,
  });
  const nodeSelectOptions = nodeFilterOptions(pageData.nodes, nodeFilter);
  const nodeFilterVisible = showNodeFilter(pageData.nodes, nodeFilter);
  const conditionText = describeInstanceListConditions({
    query: appliedQuery,
    status: statusFilter,
    nodeName: nodeSelectOptions.find((option) => option.value === nodeFilter)?.label ?? '',
  });
  const rangeText = instancePageRangeText(
    pageData.page,
    pageData.pageSize,
    pageInstances.length,
    pageData.total,
  );

  const columns = [
    {
      title: '实例名称',
      dataIndex: 'name',
      render: (_value: unknown, record: InstanceSummary) => {
        const statusMeta = instanceStatusOf(record);
        const marketTag = instanceMarketTag(record);
        const platformView = instanceListPlatformView(record);
        const opActive =
          statusMeta.kind === 'normal' &&
          record.operationId !== undefined &&
          operationActive(record.operationStatus);
        const snapshotKey = instanceResourceKey(record);
        const resourceSummary =
          snapshotKey === null
            ? null
            : formatInstanceResourceSummary(
                resourceSnapshots[snapshotKey],
                record.runMode ?? record.mode,
              );

        return (
          <div className={styles.instanceNameCell}>
            <div className={styles.instanceNameRow}>
              <InstancePlatformBadge view={platformView} />
              <Typography.Text
                strong
                className={styles.instanceNameLink}
                ellipsis={{ showTooltip: true }}
              >
                {record.name}
              </Typography.Text>
              {record.external === true ? (
                <Tag size="small" type="ghost" color="grey">
                  外部
                </Tag>
              ) : null}
              {marketTag === undefined ? null : (
                <Tooltip content={`游戏部署：${marketTag.label}`} trigger="hover">
                  <Tag size="small" type="light" color="teal">
                    {marketTag.label}
                  </Tag>
                </Tooltip>
              )}
              {opActive ? (
                <Tag size="small" type="light" color="blue">
                  操作中
                </Tag>
              ) : null}
            </div>
            {resourceSummary === null ? null : (
              <Tooltip
                content={
                  <div className={styles.resourceTooltip}>
                    {resourceSummary.tooltipLines.map((line) => (
                      <div key={line}>{line}</div>
                    ))}
                  </div>
                }
                trigger="hover"
                position="bottomLeft"
              >
                <div className={styles.resourceInlineBar} aria-label={resourceSummary.ariaLabel}>
                  {resourceSummary.cpu === null ? null : (
                    <span className={styles.resourceInlineItem}>
                      <IconBolt size="extra-small" className={styles.resourceCpuIcon} aria-hidden="true" />
                      <span className={styles.resourceInlineLabel}>CPU</span>
                      <span className={styles.resourceInlineVal}>{resourceSummary.cpu}</span>
                    </span>
                  )}
                  {resourceSummary.memory === null ? null : (
                    <span className={styles.resourceInlineItem}>
                      <IconLayers size="extra-small" className={styles.resourceMemIcon} aria-hidden="true" />
                      <span className={styles.resourceInlineLabel}>内存</span>
                      <span className={styles.resourceInlineVal}>{resourceSummary.memory}</span>
                    </span>
                  )}
                  {resourceSummary.tasks === null ? null : (
                    <span className={styles.resourceInlineItem}>
                      <IconActivity size="extra-small" className={styles.resourceTaskIcon} aria-hidden="true" />
                      <span className={styles.resourceInlineLabel}>任务</span>
                      <span className={styles.resourceInlineVal}>{resourceSummary.tasks}</span>
                    </span>
                  )}
                </div>
              </Tooltip>
            )}
          </div>
        );
      },
    },
    {
      title: '状态',
      dataIndex: 'status',
      align: 'center' as const,
      width: 76,
      render: (_value: unknown, record: InstanceSummary) => (
        <div className={styles.statusCell}>
          <InstanceStatusSymbol view={instanceListStatusView(record)} />
        </div>
      ),
    },
    {
      title: '所属节点',
      dataIndex: 'nodeName',
      width: 176,
      render: (_value: unknown, record: InstanceSummary) => (
        <span className={styles.nodeNameLine}>
          <IconServer size="small" className={styles.nodeInlineIcon} aria-hidden="true" />
          <Typography.Text ellipsis={{ showTooltip: true }} style={{ maxWidth: 136 }}>
            {record.nodeName === undefined || record.nodeName.trim() === ''
              ? '节点名称未返回'
              : record.nodeName}
          </Typography.Text>
        </span>
      ),
    },
    {
      title: '运行方式',
      dataIndex: 'mode',
      width: 164,
      render: (_value: unknown, record: InstanceSummary) => (
        <InstanceModeCell mode={record.mode} runMode={record.runMode} />
      ),
    },
    {
      title: '到期时间',
      width: 172,
      render: (_value: unknown, record: InstanceSummary) => {
        const expiry = instanceListExpiryView(record, isAdmin);
        return (
          <Tooltip content={expiry.tooltip} trigger="hover">
            <span
              className={
                expiry.empty
                  ? styles.expiryDash
                  : expiry.expired
                    ? `${styles.expiryText} ${styles.warningText}`
                    : styles.expiryText
              }
              aria-label={expiry.ariaLabel}
            >
              {expiry.text}
            </span>
          </Tooltip>
        );
      },
    },
    {
      title: '电源',
      align: 'right' as const,
      width: isAdmin ? 160 : 152,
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

        const baseButtons = powerButtons({
          state: record.state,
          hasRun,
          busy: record.deleting === true || rowDispatching !== undefined,
          gracefulStop: record.gracefulStop === true,
          forceStop: record.forceStop === true,
        });
        const statusMeta = instanceStatusOf(record);
        // 离线实例保留按钮位置但一律不可派发；原因写在节点连接事实上，不借用能力位
        const buttons = statusMeta.offline
          ? blockPowerForOffline(baseButtons)
          : applyPowerBlocks(baseButtons, [...blocked]);

        return (
          <div className={styles.powerCellWrap} onClick={(event) => event.stopPropagation()}>
            <div
              className={styles.powerIconGroup}
              role="group"
              aria-label={`实例 ${record.name} 的电源操作`}
            >
              {buttons.map((button) => {
                const tip = statusMeta.offline
                  ? '节点离线，不能派发电源操作；打开详情或联系管理员核实节点连接。'
                  : record.deleting === true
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
            <span className={styles.powerDivider} aria-hidden="true" />
            <Dropdown
              trigger="click"
              position="bottomRight"
              clickToHide
              render={rowMenuRender(record, rowActionLoading !== null, (action) => runRowAction(action, record))}
            >
              <Button
                size="small"
                theme="borderless"
                type="tertiary"
                icon={<IconMore />}
                className={styles.rowMoreBtn}
                aria-label={`更多操作：实例 ${record.name}`}
                onClick={(event) => event.stopPropagation()}
              />
            </Dropdown>
          </div>
        );
      },
    },
  ];

  const searchControls = (
    <div className={styles.searchCluster} role="search" aria-label="搜索实例">
      <Input
        className={styles.searchInput}
        prefix={<IconSearch />}
        placeholder="搜索实例名称或所属节点"
        aria-label="搜索实例关键词"
        value={searchDraft}
        showClear
        maxLength={200}
        onChange={setSearchDraft}
        onEnterPress={submitSearch}
        onClear={clearSearch}
      />
      <Button
        theme="light"
        type="primary"
        loading={resource.phase === 'loading' && !firstLoading}
        onClick={submitSearch}
      >
        搜索
      </Button>
      <Select
        className={styles.filterSelect}
        insetLabel="状态"
        aria-label="按状态筛选实例"
        value={statusFilter === '' ? FILTER_ALL : statusFilter}
        optionList={STATUS_FILTER_SELECT_OPTIONS}
        onChange={changeStatusFilter}
      />
      {nodeFilterVisible ? (
        <Select
          className={`${styles.filterSelect} ${styles.nodeFilterSelect}`}
          insetLabel="节点"
          aria-label="按节点筛选实例"
          value={nodeFilter === '' ? FILTER_ALL : nodeFilter}
          optionList={[{ value: FILTER_ALL, label: '全部' }, ...nodeSelectOptions]}
          filter={nodeSelectOptions.length > 8}
          onChange={changeNodeFilter}
        />
      ) : null}
      {hasSearch ? (
        <Tag
          key={appliedQuery}
          size="large"
          type="light"
          color="blue"
          closable
          className={styles.activeSearchTag}
          onClose={clearSearch}
        >
          搜索：{appliedQuery}
        </Tag>
      ) : null}
    </div>
  );

  const toolbarMeta =
    resource.data === undefined ? null : (
      <span className={styles.pageMetaBadge}>
        {pageData.total > 0
          ? `第 ${pageData.page} / ${Math.max(1, pageData.totalPages)} 页`
          : '0 页'}
      </span>
    );

  return (
    <div className={pageStyles.page}>
      <div ref={headingRef} tabIndex={-1}>
        <PageHeader
          title="实例列表"
          guideId="manage-instances"
          badge={
            resource.data === undefined ? null : (
              <span className={pageStyles.countBadge}>
                {isFiltered ? `匹配 ${pageData.total} 个实例` : `共 ${pageData.total} 个实例`}
              </span>
            )
          }
          description={isAdmin ? '点击实例进入控制台与管理详情。' : '当前账号已分配的实例。'}
          help="状态来自最近一次节点读取；点击实例进入控制台与管理详情。"
          actions={
            <>
              <Button
                icon={<IconRefresh />}
                loading={resource.phase === 'loading'}
                onClick={() => {
                  setNotice(null);
                  setResourceRefreshNonce((value) => value + 1);
                  reload();
                }}
              >
                刷新
              </Button>
              {isAdmin ? (
                <Tooltip content="节点目录起点" trigger="hover">
                  <Button icon={<IconFolderOpen />} onClick={() => setBasePathOpen(true)}>
                    目录起点
                  </Button>
                </Tooltip>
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
          theme="light"
          description={notice.text}
          onClose={() => setNotice(null)}
        />
      )}

      {resource.error === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取实例列表失败"
          description={`${resource.error}${
            resource.data === undefined ? '' : '；当前显示上一次成功读取的结果，可刷新重试。'
          }`}
        />
      )}

      {firstLoadFailed ? (
        <div className={styles.rowActions}>
          <Button icon={<IconRefresh />} onClick={reload}>
            重试读取实例列表
          </Button>
        </div>
      ) : null}

      {resource.data !== undefined ? (
        <section className={styles.statsGrid} aria-label="实例状态概览">
          <div className={styles.statCard}>
            <div className={styles.statLabelRow}>
              <span className={styles.statLabel}>{isFiltered ? '匹配实例' : '全部实例'}</span>
              <IconLayers size="small" className={styles.statIcon} aria-hidden="true" />
            </div>
            <div className={styles.statValue}>{pageData.summary.total}</div>
            <div className={styles.statSub}>
              {pageData.totalPages > 0
                ? `共 ${pageData.totalPages} 页 · 每页 ${pageData.pageSize} 项`
                : '当前范围内暂无实例'}
            </div>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statLabelRow}>
              <span className={styles.statLabel}>运行中</span>
              <IconPlayCircle
                size="small"
                className={
                  pageData.summary.running > 0 ? styles.statIconRunning : styles.statIcon
                }
                aria-hidden="true"
              />
            </div>
            <div
              className={`${styles.statValue} ${pageData.summary.running > 0 ? styles.statValueRunning : ''}`}
            >
              {pageData.summary.running}
            </div>
            <div className={styles.statSub}>节点已核实处于运行状态</div>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statLabelRow}>
              <span className={styles.statLabel}>已停止</span>
              <IconMinusCircle size="small" className={styles.statIcon} aria-hidden="true" />
            </div>
            <div className={styles.statValue}>{pageData.summary.stopped}</div>
            <div className={styles.statSub}>已停止或已退出</div>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statLabelRow}>
              <span className={styles.statLabel}>需关注 / 其它</span>
              <IconAlertTriangle
                size="small"
                className={
                  pageData.summary.other > 0 ? styles.statIconAttention : styles.statIcon
                }
                aria-hidden="true"
              />
            </div>
            <div
              className={`${styles.statValue} ${pageData.summary.other > 0 ? styles.statValueAttention : ''}`}
            >
              {pageData.summary.other}
            </div>
            <div className={styles.statSub}>启动/停止中、创建/删除中、节点离线、未知或异常</div>
          </div>
        </section>
      ) : null}

      {firstLoading ? (
        <div className={pageStyles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
        </div>
      ) : firstLoadFailed ? null : (
        <section className={pageStyles.tableCard} aria-label="实例数据表">
          <BatchPower
            selected={selected}
            isAdmin={isAdmin}
            onDelete={isAdmin ? () => setBatchDeleteOpen(true) : undefined}
            onClear={() => setSelectedIds([])}
            onRefresh={reload}
            toolbarLeft={searchControls}
            toolbarMeta={toolbarMeta}
          />
          <div className={`${pageStyles.tableCardBody} ${styles.instanceTableWrap}`}>
            <Table
              className={
                pageInstances.length > 0
                  ? `${pageStyles.table} ${pageStyles.tableMin980}`
                  : pageStyles.table
              }
              dataSource={pageInstances}
              columns={columns}
              rowKey="id"
              rowSelection={{
                selectedRowKeys: selected.map((item) => item.id),
                disabled: resource.phase === 'loading' || !isCurrentData,
                getCheckboxProps: (record: InstanceSummary) => {
                  const statusMeta = instanceStatusOf(record);
                  return {
                    // 已知节点离线的行不进批量电源：在勾选入口就不可选，并把原因写进可访问名称
                    'aria-label': statusMeta.offline
                      ? `实例 ${record.name} 节点离线，不能选择用于批量电源`
                      : `选择实例 ${record.name}`,
                    disabled:
                      resource.phase === 'loading' || !isCurrentData || statusMeta.offline,
                  };
                },
                onChange: (keys) =>
                  setSelectedIds(
                    (keys ?? [])
                      .map(String)
                      .filter((id) => pageInstances.some((item) => item.id === id)),
                  ),
              }}
              size="small"
              loading={resource.phase === 'loading'}
              pagination={false}
              onRow={(record) => {
                if (record === undefined) {
                  return {};
                }
                const rowProps: Record<string, unknown> = {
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
                };
                // 右键打开行菜单（含「询问 AI」；管理项仅超管）：阻止默认菜单，且不触发行点击跳转
                rowProps.onContextMenu = (event: MouseEvent) => {
                  openRowContextMenu(event, record);
                };
                return rowProps;
              }}
              empty={
                <div className={styles.emptyBox}>
                  {isFiltered ? (
                    <>
                      <Empty
                        title="未找到匹配的实例"
                        description={`没有找到符合 ${conditionText} 的实例；可调整或清除条件后重试，状态以最近一次节点核实为准。`}
                      />
                      <Button theme="light" type="primary" onClick={clearAllConditions}>
                        清除全部条件
                      </Button>
                    </>
                  ) : (
                    <>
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
                    </>
                  )}
                </div>
              }
            />
          </div>
          {pageData.total > 0 ? (
            <div className={styles.paginationFooter}>
              <div className={styles.paginationMeta}>
                <span>{rangeText}</span>
                <span className={styles.paginationDivider} aria-hidden="true">
                  ·
                </span>
                <span>共 {pageData.totalPages} 页</span>
              </div>
              <Pagination
                total={pageData.total}
                currentPage={page}
                pageSize={pageSize}
                pageSizeOpts={PAGE_SIZE_OPTS}
                showSizeChanger
                showQuickJumper={pageData.totalPages > 1}
                showTotal
                disabled={resource.phase === 'loading'}
                onChange={handlePaginationChange}
              />
            </div>
          ) : null}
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
          可能丢失未保存的游戏进度；退出结果以节点返回的原代次状态为准。
        </p>
      </Modal>

      {isAdmin && retainedCloneTarget !== null ? (
        <CloneInstanceDialog
          key={`clone-${retainedCloneTarget.id}`}
          visible={cloneTarget !== null}
          source={retainedCloneTarget}
          onClose={() => setCloneTarget(null)}
          onCompleted={({ name }) => {
            setCloneTarget(null);
            setNotice({
              tone: 'success',
              text: `已克隆出实例「${name}」，新实例保持停止；可在详情中配置分配与启动。`,
            });
            reloadResource();
          }}
        />
      ) : null}

      {isAdmin && cloneTemplateTarget !== null ? (
        <CloneTemplateDialog
          key={`clone-template-${cloneTemplateTarget.id}`}
          visible
          source={cloneTemplateTarget}
          onCancel={() => setCloneTemplateTarget(null)}
          onCompleted={(templateName) => {
            setCloneTemplateTarget(null);
            setNotice({ tone: 'success', text: `已创建模板「${templateName}」；源实例未改动。` });
          }}
          onAccepted={(templateName, operationId) => {
            setCloneTemplateTarget(null);
            setNotice({
              tone: 'info',
              text: `已受理克隆为模板「${templateName}」（原操作编号 ${operationId}）；后台正在核对并复制文件，任务中心会显示对应任务的结果与失败原因；终态前不能确认模板创建成功，源实例未改动。`,
            });
          }}
        />
      ) : null}

      {isAdmin ? (
        <BatchDeleteDialog
          visible={batchDeleteOpen}
          selected={selected}
          onClose={() => setBatchDeleteOpen(false)}
          onAccepted={() => {
            setSelectedIds([]);
            reloadResource();
          }}
        />
      ) : null}

      {isAdmin && retainedEditTarget !== null ? (
        <EditInstanceDialog
          key={`edit-${retainedEditTarget.id}`}
          visible={editTarget !== null}
          instance={retainedEditTarget}
          onClose={() => setEditTarget(null)}
          onSave={handleRowEditSave}
          onSavePreset={handleRowSavePreset}
          onSaveStorageQuota={handleRowSaveStorageQuota}
        />
      ) : null}

      {isAdmin && retainedAssignTarget !== null ? (
        <AssignDialog
          key={`assign-${retainedAssignTarget.id}`}
          visible={assignTarget !== null}
          instance={retainedAssignTarget}
          onClose={() => setAssignTarget(null)}
          onSaved={(updated) => {
            setAssignTarget(null);
            setNotice({ tone: 'success', text: `已更新「${updated.name}」的分配与期限。` });
            reloadResource();
          }}
        />
      ) : null}

      {isAdmin && retainedDeleteTarget !== null ? (
        <DeleteDialog
          key={`delete-${retainedDeleteTarget.id}`}
          visible={deleteTarget !== null}
          instance={retainedDeleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={(name) => {
            const removedId = retainedDeleteTarget.id;
            setDeleteTarget(null);
            setSelectedIds((previous) => previous.filter((id) => id !== removedId));
            setNotice({ tone: 'success', text: `已提交并完成删除「${name}」。` });
            reloadResource();
          }}
        />
      ) : null}

      {/* 右键菜单：锚点固定在鼠标位置，Semi 以 Portal 渲染菜单，不在 tbody 内插入节点 */}
      {rowMenu !== null ? (
        <Dropdown
          trigger="custom"
          visible
          position="bottomLeft"
          rePosKey={`${rowMenu.x}:${rowMenu.y}`}
          clickToHide
          onVisibleChange={(visible) => {
            if (!visible) {
              setRowMenu(null);
            }
          }}
          onClickOutSide={() => setRowMenu(null)}
          render={rowMenuRender(
            rowMenu.instance,
            rowActionLoading !== null,
            (action) => {
              const instance = rowMenu.instance;
              runRowAction(action, instance);
            },
          )}
        >
          <span
            aria-hidden="true"
            className={styles.rowMenuAnchor}
            style={{ left: rowMenu.x, top: rowMenu.y }}
          />
        </Dropdown>
      ) : null}

      {retainedAskTarget !== null ? (
        <InstanceAskDialog
          visible={askTarget !== null}
          instance={retainedAskTarget}
          onClose={() => setAskTarget(null)}
        />
      ) : null}

      {isAdmin && basePathOpen ? (
        <NodeBasePathDialog visible onClose={() => setBasePathOpen(false)} />
      ) : null}
    </div>
  );
}
