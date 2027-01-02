import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Breadcrumb,
  Button,
  Checkbox,
  Dropdown,
  Empty,
  Input,
  Modal,
  Radio,
  RadioGroup,
  Select,
  Skeleton,
  Spin,
  Tag,
  TextArea,
  Tooltip,
} from '@douyinfe/semi-ui';
import {
  IconArchive,
  IconArrowUp,
  IconAscend,
  IconBox,
  IconClose,
  IconCode,
  IconCopy,
  IconDelete,
  IconDescend,
  IconDownload,
  IconEdit,
  IconEyeOpened,
  IconFile,
  IconFolder,
  IconFolderOpen,
  IconGridView,
  IconHome,
  IconListView,
  IconLock,
  IconMore,
  IconRefresh,
  IconSave,
  IconScissors,
  IconSearch,
  IconSidebar,
  IconUpload,
} from '@douyinfe/semi-icons';
import { ApiError } from '../../../../api/http';
import type { InstanceStorageState } from '../../../../api/instances';
import { InlineNotice } from '../../../../components/InlineNotice';
import { ToastNotice } from '../../../../components/ToastNotice';
import { formatChinaTime, messageOf } from '../../../../lib/format';
import { useTheme } from '../../../../theme/ThemeProvider';
import { fileApi, fileScopeKey, type FileScope, type Transfer } from './api';
import {
  BatchPromptModal,
  BatchResultModal,
  ConflictModal,
  UploadConflictModal,
  UploadBatchStatusChip,
  UploadProgressModal,
  UploadStageModal,
} from './batchDialogs';
import {
  archiveBaseName,
  batchActionLabel,
  batchCapable,
  clickSelection,
  deleteItems,
  isTerminalStatus,
  multiSelectActive,
  receiptMeta,
  resolveExtractTarget,
  selectableEntry,
  setAllVisible,
  toggleSelection,
  type SelectionState,
  type BatchItem,
} from './batchModel';
import { FilePreviewPane, type PreviewState } from './FilePreviewPane';
import { FileVisual } from './FileVisual';
import { FloatingWindow } from './FloatingWindow';
import { PermissionModal } from './PermissionModal';
import { DocsGuideButton } from '../../../../components/docsGuide/DocsGuideButton';
import {
  archiveFormatForName,
  canAutoPreviewEntry,
  describeFileEntry,
  filterAndSortEntries,
  formatFileSize,
  joinPath,
  languageForPath,
  MAX_TEXT_PREVIEW_BYTES,
  parentPath,
  preserveTextFormat,
  requestId,
  resolveTransferUrl,
  scopeChanged,
  textFormat,
  validName,
  type SortDirection,
  type SortField,
} from './model';
import type { FileEntry, FileOperation, Receipt } from './model';
import {
  openPermissionDraft,
  permissionEditable,
  permissionsCapable,
  type PermissionDraft,
  type PermissionOperation,
} from './permissionsModel';
import { useFileBatches } from './useFileBatches';
import { useFileUploads } from './useFileUploads';
import { storageWriteBlockedMessage } from '../../storageQuota';
import styles from './files.module.css';

const MonacoEditor = lazy(() => import('./MonacoEditor'));

type Prompt = {
  action: 'create' | 'rename' | 'delete' | 'archive' | 'extract';
  entry?: FileEntry;
  kind?: 'file' | 'directory';
};
type Editor = { path: string; original: string; text: string; revision: string; stale?: boolean };
type ViewMode = 'grid' | 'list';
type ActiveWindow = 'browser' | 'editor';

class EditorBoundary extends Component<{ children: ReactNode; onFailure: () => void }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {
    this.props.onFailure();
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

function formatShortTime(modifiedMs?: number): string {
  if (modifiedMs === undefined || !Number.isFinite(modifiedMs)) return '—';
  return formatChinaTime(new Date(modifiedMs).toISOString()).slice(0, 16);
}

function transferStatusLabel(status?: Transfer['status']): string {
  switch (status) {
    case 'ready':
      return '等待传输';
    case 'running':
      return '传输中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'expired':
      return '已过期';
    case 'needsReview':
      return '待核查';
    default:
      return '查询中';
  }
}

export function FilesDialog({
  instanceId,
  fileScope,
  instanceName,
  focusSignal = 0,
  storage,
  onStorageChanged,
  onClose,
}: {
  instanceId?: string;
  /** 模板目录传入独立节点与模板编号；实例仍沿用 instanceId。 */
  fileScope?: FileScope;
  instanceName: string;
  focusSignal?: number;
  /** 详情页当前磁盘状态；文件窗口打开期间继续接收轮询/调额后的新值 */
  storage?: InstanceStorageState;
  /** 写入完成或删除后销毁/释放配额时通知详情刷新 */
  onStorageChanged?: () => void;
  onClose: () => void;
}) {
  const scopeKind = fileScope?.kind ?? 'instance';
  const scopeNodeId = fileScope?.kind === 'template' ? fileScope.nodeId : '';
  const scopeObjectId = fileScope?.id ?? instanceId ?? '';
  const scopeDescriptor: FileScope = useMemo(
    () => scopeKind === 'template'
      ? { kind: 'template', nodeId: scopeNodeId, id: scopeObjectId }
      : { kind: 'instance', id: scopeObjectId },
    [scopeKind, scopeNodeId, scopeObjectId],
  );
  const scopeId = useMemo(() => fileScopeKey(scopeDescriptor), [scopeDescriptor]);
  const api = useMemo(() => fileApi(scopeDescriptor), [scopeDescriptor]);
  const transferBinding = useCallback(
    (transferId: string) =>
      scopeDescriptor.kind === 'template'
        ? { nodeId: scopeDescriptor.nodeId, templateId: scopeDescriptor.id, transferId }
        : { instanceId: scopeDescriptor.id, transferId },
    [scopeDescriptor],
  );
  const { resolved } = useTheme();
  const stageRef = useRef<HTMLDivElement>(null);

  const [path, setPath] = useState('');
  const pathRef = useRef('');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [capable, setCapable] = useState(false);
  const [permissionCapable, setPermissionCapable] = useState(false);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [permissionDraft, setPermissionDraft] = useState<PermissionDraft | null>(null);
  const [name, setName] = useState('');
  const [format, setFormat] = useState<'zip' | '7z' | 'tar' | 'tar.gz'>('zip');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [fallback, setFallback] = useState(
    () =>
      /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
      (navigator.maxTouchPoints > 1 && /Macintosh/i.test(navigator.userAgent)),
  );
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [transfer, setTransfer] = useState<{ id: string; value?: Transfer } | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState<'editor' | 'window' | null>(null);
  const [accessStorageLock, setAccessStorageLock] = useState<{
    locked?: boolean;
    reason?: string;
  }>({});

  // 文件浏览器视图与交互状态
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  const [filterQuery, setFilterQuery] = useState('');
  const [sortField, setSortField] = useState<SortField>('name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(
    () => typeof window === 'undefined' || window.innerWidth >= 900,
  );
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [dropActive, setDropActive] = useState(false);

  // 独立浮动窗口状态（支持同时打开文件浏览窗与文本编辑窗、置顶与最小化挂起）
  const [browserMinimized, setBrowserMinimized] = useState(false);
  const [editorMinimized, setEditorMinimized] = useState(false);
  const [activeWindow, setActiveWindow] = useState<ActiveWindow>('browser');

  useEffect(() => {
    if (focusSignal > 0) {
      setBrowserMinimized(false);
      setActiveWindow('browser');
    }
  }, [focusSignal]);

  const live = useRef(true);
  const loadGeneration = useRef(0);
  const previewGeneration = useRef(0);
  const busyRef = useRef(false);
  const loadingRef = useRef(false);
  const scope = useRef<string | undefined>(undefined);
  const [scopeReset, setScopeReset] = useState(0);
  // 作用域换代、窗口关闭时递增：批量与上传流程据此停止提交旧决策
  const batchGeneration = useRef(0);
  // 同一实例内的写入互斥（上传与批量写入共享）；只限制写入，不阻止浏览、筛选与刷新
  const writeLock = useRef<{ owner: string | null }>({ owner: null });
  const transferContext = useRef<{
    id: string;
    direction: 'upload' | 'download';
    directory: string;
    scopeVersion: string;
    completed: boolean;
  } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  const dirty = editor !== null && editor.text !== editor.original;
  const storageLocked =
    storage?.locked === true || accessStorageLock.locked === true;
  const storageReason =
    (accessStorageLock.locked === true ? accessStorageLock.reason : undefined) ??
    (storage?.locked === true ? storage.reason : undefined) ??
    accessStorageLock.reason ??
    storage?.reason;
  const storageBlockMessage = storageWriteBlockedMessage(storageReason);
  const accessCheckRef = useRef<() => void>(() => {});
  const notifyStorageChanged = useCallback(() => {
    onStorageChanged?.();
    accessCheckRef.current();
  }, [onStorageChanged]);
  const fallbackEditor = useCallback(() => setFallback(true), []);

  const revoke = useCallback(() => {
    live.current = false;
    loadGeneration.current++;
    previewGeneration.current++;
    batchGeneration.current++;
    scope.current = undefined;
    setEntries([]);
    setEditor(null);
    setPrompt(null);
    setPermissionDraft(null);
    setReceipt(null);
    setTransfer(null);
    setSelectedName(null);
    setPreview(null);
    onClose();
  }, [onClose]);

  const handleError = useCallback(
    (reason: unknown, prefix: string, allowScopeReset = true) => {
      if (!live.current) return;
      if (reason instanceof ApiError && reason.status === 401) {
        revoke();
        return;
      }
      if (reason instanceof ApiError && [403, 404].includes(reason.status)) {
        setError(`${prefix}：${messageOf(reason)}。正在复核访问权限。`);
        void api
          .access()
          .then((result) => {
            if (live.current && !result.available) revoke();
          })
          .catch((accessError: unknown) => {
            if (
              live.current &&
              accessError instanceof ApiError &&
              [401, 403, 404].includes(accessError.status)
            ) {
              revoke();
            } else if (live.current) {
              setError(`${prefix}：${messageOf(reason)}。复核访问权限失败，请重试读取。`);
            }
          });
        return;
      }
      if (
        allowScopeReset &&
        scope.current &&
        reason instanceof ApiError &&
        scopeChanged(reason.status, reason.reason)
      ) {
        loadGeneration.current++;
        previewGeneration.current++;
        batchGeneration.current++;
        loadingRef.current = true;
        setLoading(true);
        scope.current = undefined;
        pathRef.current = '';
        setEntries([]);
        setPrompt(null);
        setPermissionDraft(null);
        setCursor(undefined);
        setPath('');
        setSelectedName(null);
        setPreview(null);
        setFilterQuery('');
        setEditor((current) => (current ? { ...current, stale: true } : null));
        setScopeReset((value) => value + 1);
        setError(
          '工作目录版本已变化。旧选择、剪贴板与冲突决策已清除，正在重新读取根目录；编辑稿已保留为只读，请手动复制后关闭。',
        );
        return;
      }
      setError(`${prefix}：${messageOf(reason)}`);
    },
    [api, revoke],
  );

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      loadGeneration.current++;
      previewGeneration.current++;
      batchGeneration.current++;
      scope.current = undefined;
    };
  }, []);

  useEffect(() => {
    let active = true;
    let checking = false;
    let timer: number | undefined;
    const check = async () => {
      if (!active || checking || document.visibilityState !== 'visible') return;
      checking = true;
      try {
        const result = await api.access();
        if (active && !result.available) {
          revoke();
          return;
        }
        if (active && typeof result.storageLocked === 'boolean') {
          setAccessStorageLock({
            locked: result.storageLocked,
            ...(result.storageReason === undefined ? {} : { reason: result.storageReason }),
          });
        }
      } catch (reason) {
        if (active) handleError(reason, '复核文件访问权限失败', false);
      } finally {
        checking = false;
      }
      if (active && live.current) timer = window.setTimeout(check, 4000);
    };
    accessCheckRef.current = () => {
      if (!active || checking || document.visibilityState !== 'visible') return;
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      void check();
    };
    const visibility = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (document.visibilityState === 'visible') void check();
    };
    void check();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      active = false;
      accessCheckRef.current = () => {};
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [api, handleError, revoke]);

  const load = useCallback(
    async (directory: string, next = '') => {
      const generation = ++loadGeneration.current;
      loadingRef.current = true;
      setLoading(true);
      try {
        const expected = scope.current;
        if (!expected && directory !== '') throw new Error('尚未读取工作目录版本，请返回根目录重试。');
        const result = await api.list(directory, next, expected);
        if (!live.current || generation !== loadGeneration.current) return;
        if (!result.scopeVersion) throw new Error('目录响应缺少工作目录版本，不能执行文件操作。');
        if (expected && expected !== result.scopeVersion) {
          throw new ApiError('工作目录版本已变化', {
            status: 409,
            path: '',
            retryable: false,
            reason: '[FILE_SCOPE_CHANGED] 工作目录版本已变化',
          });
        }
        scope.current = result.scopeVersion;
        setCapable(batchCapable(result));
        setPermissionCapable(permissionsCapable(result));
        setEntries((previous) => (next ? [...previous, ...result.entries] : result.entries));
        setCursor(result.nextCursor);
      } catch (reason) {
        if (generation === loadGeneration.current) handleError(reason, '读取目录失败');
      } finally {
        if (live.current && generation === loadGeneration.current) {
          loadingRef.current = false;
          setLoading(false);
        }
      }
    },
    [api, handleError],
  );

  useEffect(() => {
    setEntries([]);
    setCursor(undefined);
    setSelectedName(null);
    setPreview(null);
    setFilterQuery('');
    previewGeneration.current++;
    void load(path);
  }, [path, load, scopeReset]);

  const navigate = (next: string) => {
    if (busyRef.current || loadingRef.current || next === path) return;
    loadGeneration.current++;
    previewGeneration.current++;
    loadingRef.current = true;
    pathRef.current = next;
    setLoading(true);
    setEntries([]);
    setCursor(undefined);
    setSelectedName(null);
    setPreview(null);
    setFilterQuery('');
    setPath(next);
  };

  const visibleEntries = useMemo(
    () => filterAndSortEntries(entries, filterQuery, sortField, sortDirection),
    [entries, filterQuery, sortField, sortDirection],
  );
  const visibleNames = useMemo(() => visibleEntries.map((entry) => entry.name), [visibleEntries]);

  const refresh = useCallback(() => {
    void load(pathRef.current);
  }, [load]);

  // 每次渲染重建：两个流程钩子把它存进 ref，调用时始终读到最新的目录、条目与回调
  const host = {
    api,
    instanceId: scopeId,
    transferBinding,
    capable,
    directory: path,
    entries,
    visible: visibleEntries,
    scope,
    live,
    storageLocked,
    storageBlockMessage,
    generation: batchGeneration,
    epoch: scopeReset,
    busyRef,
    loadingRef,
    writeLock,
    setBusy,
    setError,
    setNotice,
    onChanged: () => {
      refresh();
      notifyStorageChanged();
    },
    onFailure: (reason: unknown, prefix: string) => handleError(reason, prefix),
    runLegacy: (body: Omit<FileOperation, 'requestId' | 'scopeVersion'>) => run(body),
  };
  const batches = useFileBatches(host);
  const uploads = useFileUploads(host);
  const { selection, setSelection, clipboard, setClipboard } = batches;
  const multiSelected = multiSelectActive(capable, selection.selected.length);
  const uploadRunning = uploads.running || uploads.submitting;
  // 写入链进行中：禁用会改变文件的操作，但保留导航、筛选、刷新、预览与下载
  const writeBusy = uploads.holding || batches.writing;

  useEffect(() => {
    if (!capable) return;
    // 仅在选择集合变化时同步单选目标：多选时右侧预览隐藏，选回一项后恢复该单项
    if (selection.selected.length === 1) setSelectedName(selection.selected[0]);
    else if (selection.selected.length === 0) setSelectedName(null);
  }, [capable, selection.selected]);

  useEffect(() => {
    if (!dirty && !uploadRunning) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, uploadRunning]);

  const closeWindow = () => {
    if (dirty || uploadRunning) setConfirmDiscard('window');
    else onClose();
  };

  const closeEditor = () => {
    if (dirty) setConfirmDiscard('editor');
    else {
      setEditor(null);
      setEditorMinimized(false);
      setActiveWindow('browser');
    }
  };

  const follow = useCallback(
    async (id: string, initial?: Receipt): Promise<Receipt | undefined> => {
      let result = initial;
      for (let count = 0; count < 30 && live.current; count++) {
        if (result && ['completed', 'failed', 'needsReview'].includes(result.status)) {
          return result;
        }
        if (count) await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
          const response = await api.operationStatus(id);
          if (response.id !== id) throw new Error('操作查询回执编号不匹配或缺失，不能确认结果。');
          result = response;
          if (live.current) setReceipt(result);
        } catch (reason) {
          handleError(reason, `读取操作 ${id} 失败，结果未知，请按原编号核对`);
          return undefined;
        }
      }
      return result;
    },
    [api, handleError],
  );

  const checkOperation = async (id: string) => {
    if (busyRef.current || loadingRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await follow(id);
      if (!live.current) return;
      if (result?.status === 'completed') {
        setNotice(`操作已完成（${id}）。`);
        void load(path);
        notifyStorageChanged();
      } else if (result?.status === 'failed') {
        setNotice(`操作失败：${result.message ?? '节点未返回原因'}（${id}）。`);
      } else {
        setNotice(`操作尚未确认完成（${id}，${result?.status ?? '结果未知'}），不要重复提交。`);
      }
    } finally {
      busyRef.current = false;
      if (live.current) setBusy(false);
    }
  };

  const run = async (
    body: Omit<FileOperation, 'requestId' | 'scopeVersion'>,
    afterSuccess?: () => Promise<void>,
  ): Promise<boolean> => {
    if (busyRef.current || loadingRef.current) return false;
    if (!scope.current) {
      setError('尚未取得工作目录版本，请刷新根目录后重试。');
      return false;
    }
    busyRef.current = true;
    const scopeVersion = scope.current;
    let id: string;
    try {
      id = requestId();
    } catch {
      busyRef.current = false;
      setError('无法生成安全操作编号，操作未提交。');
      return false;
    }
    setBusy(true);
    setError('');
    setNotice('正在提交操作…');
    setReceipt(null);
    try {
      let result: Receipt | undefined;
      try {
        result = await api.operation({ ...body, requestId: id, scopeVersion });
      } catch (reason) {
        if (reason instanceof ApiError && reason.status > 0 && reason.status < 500) {
          handleError(reason, '提交操作失败');
          return false;
        }
        setNotice(`操作回执未知，正在按原编号 ${id} 查询；不会重新提交。`);
      }
      if (!live.current) return false;
      if (result?.id && result.id !== id) {
        setError(`操作回执编号不匹配，请按原编号 ${id} 核对。`);
        result = undefined;
      }
      if (result && !result.id) {
        setNotice(`操作回执缺少编号，正在按原编号 ${id} 核对。`);
        result = undefined;
      }
      setReceipt(result ?? { id, status: 'pending' });
      result = await follow(id, result);
      if (!live.current) return false;
      if (result?.status === 'completed') {
        setNotice(`操作已完成（${id}）。`);
        if (afterSuccess) await afterSuccess();
        void load(pathRef.current);
        notifyStorageChanged();
        return true;
      }
      setNotice(
        result?.status === 'failed'
          ? `操作失败：${result.message ?? '节点未返回原因'}（${id}）`
          : `操作尚未确认完成（${id}，${result?.status ?? '结果未知'}）；请核对原操作，不要重复提交。`,
      );
      return false;
    } finally {
      busyRef.current = false;
      if (live.current) setBusy(false);
    }
  };

  const showPrompt = (value: Prompt) => {
    if (busyRef.current || loadingRef.current) return;
    if (value.action !== 'delete' && storageLocked) {
      setError(storageBlockMessage);
      return;
    }
    if (writeLock.current.owner !== null) {
      setNotice('正在处理其他文件写入操作，请稍后再试；浏览、筛选和刷新仍可使用。');
      return;
    }
    setError('');
    setPrompt(value);
    setFormat('zip');
    setName(
      value.action === 'rename'
        ? value.entry?.name ?? ''
        : value.action === 'archive'
          ? `${value.entry?.name ?? 'archive'}.zip`
          : '',
    );
  };

  const submitPrompt = async () => {
    if (!prompt || busyRef.current || loadingRef.current) return;
    if (prompt.action !== 'delete' && storageLocked) {
      setPrompt(null);
      setError(storageBlockMessage);
      return;
    }
    const source = prompt.entry ? joinPath(path, prompt.entry.name) : '';
    if (prompt.action !== 'delete' && prompt.action !== 'extract' && !validName(name)) {
      setError('名称必须是单个文件名，不能留空或包含路径分隔符。');
      return;
    }
    let body: Omit<FileOperation, 'requestId' | 'scopeVersion'>;
    let legacyItems: BatchItem[] | undefined;
    let legacyLabel = '';
    if (prompt.action === 'create') {
      body = { action: 'create', path: joinPath(path, name), kind: prompt.kind };
    } else if (prompt.action === 'rename') {
      body = { action: 'move', path: source, target: joinPath(path, name) };
    } else if (prompt.action === 'archive') {
      body = { action: 'archive', path: source, target: joinPath(path, name), format };
      legacyItems = [{ path: source, target: joinPath(path, name), format }];
      legacyLabel = '压缩';
    } else if (prompt.action === 'extract') {
      const archiveFormat = archiveFormatForName(prompt.entry?.name ?? '');
      if (!archiveFormat || !prompt.entry) {
        setError('无法识别压缩格式，请选择支持的压缩文件。');
        return;
      }
      const resolved = resolveExtractTarget(path, name, archiveBaseName(prompt.entry.name) || prompt.entry.name);
      if ('error' in resolved) {
        setError(`解压目标无效：${resolved.error}`);
        return;
      }
      if (capable && prompt.entry) {
        // 支持批量能力的节点：单项解压也走预检与冲突决策
        setPrompt(null);
        void batches.runConflictAware('extract', [{ path: source, target: resolved.target, format: archiveFormat }], '解压');
        return;
      }
      body = { action: 'extract', path: source, target: resolved.target, format: archiveFormat };
      legacyItems = [{ path: source, target: resolved.target, format: archiveFormat }];
      legacyLabel = '解压';
    } else {
      const kind = prompt.entry?.kind;
      if (kind !== 'file' && kind !== 'directory') {
        setError('删除对象类型未知，请刷新目录后重试。');
        return;
      }
      if (capable && prompt.entry) {
        // 支持批量能力的节点：单项删除也走受理与按原编号查证，不占住文件窗口
        const entry = prompt.entry;
        setPrompt(null);
        void batches.runDirect('delete', deleteItems([entry], path), '删除');
        if (entry.name === selectedName) {
          setSelectedName(null);
          setPreview(null);
        }
        return;
      }
      body = { action: 'delete', path: source, kind };
      legacyItems = [{ path: source, kind }];
      legacyLabel = '删除';
    }
    if (capable && prompt.action === 'archive' && prompt.entry) {
      // 支持批量能力的节点：单项压缩也走受理与按原编号查证，不占住文件窗口
      setPrompt(null);
      void batches.runDirect('archive', [{ path: source, target: joinPath(path, name), format }], '压缩');
      return;
    }
    if (!capable && legacyItems && prompt.entry) {
      // 旧节点单项操作：仍只提交一次原单项操作，但受理后转入后台按原编号跟踪，不占住窗口
      const action = prompt.action as 'archive' | 'extract' | 'delete';
      const entry = prompt.entry;
      setPrompt(null);
      void batches.runLegacyTracked(body, { action, label: legacyLabel, items: legacyItems });
      if (action === 'delete' && entry.name === selectedName) {
        setSelectedName(null);
        setPreview(null);
      }
      return;
    }
    setPrompt(null);
    const ok = await run(body);
    if (ok && prompt.action === 'delete' && prompt.entry?.name === selectedName) {
      setSelectedName(null);
      setPreview(null);
    }
  };

  // 轻量只读文本预览（独立代次，不阻塞导航与其他操作）
  const fetchTextPreview = useCallback(
    async (entry: FileEntry) => {
      if (entry.kind !== 'file') return;
      const version = scope.current;
      if (!version) return;
      const filePath = joinPath(pathRef.current, entry.name);
      const gen = ++previewGeneration.current;
      setPreview({ path: filePath, status: 'loading' });
      try {
        const result = await api.text(filePath, version);
        if (!live.current || gen !== previewGeneration.current || scope.current !== version) return;
        setPreview({ path: filePath, status: 'ready', text: result.text, revision: result.revision });
      } catch (reason) {
        if (!live.current || gen !== previewGeneration.current) return;
        if (
          reason instanceof ApiError &&
          (reason.status === 401 ||
            reason.status === 403 ||
            reason.status === 404 ||
            scopeChanged(reason.status, reason.reason))
        ) {
          handleError(reason, '读取文本预览失败');
          return;
        }
        setPreview({
          path: filePath,
          status: 'error',
          message: `无法作为文本预览（${messageOf(reason)}）；二进制或超过 256 KiB 的文件可下载查看。`,
        });
      }
    },
    [api, handleError],
  );

  const selectedEntry = useMemo(
    () => entries.find((item) => item.name === selectedName) ?? null,
    [entries, selectedName],
  );

  useEffect(() => {
    if (!previewOpen || multiSelected || !selectedEntry || selectedEntry.kind !== 'file') return;
    const filePath = joinPath(path, selectedEntry.name);
    if (preview && preview.path === filePath && preview.status !== 'idle') return;
    if (canAutoPreviewEntry(selectedEntry)) {
      void fetchTextPreview(selectedEntry);
    } else {
      previewGeneration.current++;
      setPreview({ path: filePath, status: 'idle' });
    }
  }, [fetchTextPreview, multiSelected, path, preview, previewOpen, selectedEntry]);

  const openText = async (entry: FileEntry) => {
    if (busyRef.current || loadingRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      const filePath = joinPath(path, entry.name);
      const version = scope.current;
      if (!version) throw new Error('尚未取得工作目录版本，请刷新后重试。');
      const result = await api.text(filePath, version);
      if (live.current && scope.current === version) {
        setEditor({ path: filePath, original: result.text, text: result.text, revision: result.revision });
        setEditorMinimized(false);
        setActiveWindow('editor');
        setPreview({ path: filePath, status: 'ready', text: result.text, revision: result.revision });
      }
    } catch (reason) {
      handleError(reason, '读取文本失败；二进制或超过 256 KiB 的文件可下载');
    } finally {
      busyRef.current = false;
      if (live.current) setBusy(false);
    }
  };

  const save = async () => {
    if (!editor || editor.stale || textFormat(editor.original) === 'mixed') return;
    if (storageLocked) {
      setError(storageBlockMessage);
      return;
    }
    if (new TextEncoder().encode(editor.text).length > MAX_TEXT_PREVIEW_BYTES) {
      setError('文本超过 256 KiB，不能保存。');
      return;
    }
    const targetPath = editor.path;
    await run({ action: 'writeText', path: targetPath, text: editor.text, revision: editor.revision }, async () => {
      try {
        const version = scope.current;
        if (!version) throw new Error('工作目录版本已失效');
        const result = await api.text(targetPath, version);
        if (live.current && scope.current === version) {
          setEditor({ path: targetPath, original: result.text, text: result.text, revision: result.revision });
          setPreview((current) =>
            current && current.path === targetPath
              ? { path: targetPath, status: 'ready', text: result.text, revision: result.revision }
              : current,
          );
        }
      } catch (reason) {
        if (live.current) setEditor((current) => (current ? { ...current, stale: true } : null));
        handleError(reason, '保存已完成，但重新读取版本失败；请复制草稿并重新打开');
      }
    });
  };

  const readTransfer = async (id: string) => {
    try {
      const value = await api.transferStatus(id);
      const current = transferContext.current;
      if (!live.current || current?.id !== id) return;
      setTransfer({ id, value });
      if (value.status === 'completed') current.completed = true;
    } catch (reason) {
      handleError(reason, `读取传输 ${id} 状态失败，请按原编号核对`);
    }
  };

  useEffect(() => {
    if (!transfer || !['ready', 'running'].includes(transfer.value?.status ?? 'ready')) return;
    const timer = window.setTimeout(() => void readTransfer(transfer.id), 2000);
    return () => clearTimeout(timer);
  }, [transfer]);

  /** 下载沿用原有签票与节点状态条；上传已统一走 useFileUploads 的实际进度 */
  const startDownload = async (filePath: string) => {
    if (busyRef.current || loadingRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setNotice('正在申请节点传输…');
    let targetMode: 'direct' | 'proxy' | undefined;
    try {
      const version = scope.current;
      if (!version) throw new Error('尚未取得工作目录版本，请刷新根目录后重试。');
      const ticket = await api.transfer('download', filePath, version);
      if (!live.current || scope.current !== version) return;
      if (
        !ticket.id ||
        !Number.isFinite(Date.parse(ticket.expiresAt)) ||
        Date.parse(ticket.expiresAt) <= Date.now()
      ) {
        throw new Error('节点票据缺少编号或已过期，请重新申请。');
      }
      // 代理路径必须与本实例、本次票据编号同时匹配；不匹配时抛错，不退回另一条链路。
      const target = resolveTransferUrl(ticket.url, transferBinding(ticket.id));
      targetMode = target.mode;
      transferContext.current = {
        id: ticket.id,
        direction: 'download',
        directory: parentPath(filePath),
        scopeVersion: version,
        completed: false,
      };
      setTransfer({ id: ticket.id });
      // 直接把浏览器交给票据地址：代理下载是同源相对路径，面板路由返回 200/错误而非 3xx；
      // 上游重定向由后端拒绝，前端不设 download 属性，保留服务端的附件响应。
      const anchor = document.createElement('a');
      anchor.href = target.url;
      anchor.referrerPolicy = 'no-referrer';
      anchor.rel = 'noreferrer';
      anchor.click();
      setNotice(
        `已交给浏览器下载（${target.mode === 'proxy' ? '经面板代理，占用面板带宽' : '节点直连'}）。节点传输 ${ticket.id} 完成表示已发送，保存结果以浏览器下载记录为准。`,
      );
      await readTransfer(ticket.id);
    } catch (reason) {
      const route =
        targetMode === undefined
          ? '传输'
          : targetMode === 'proxy'
            ? '面板代理传输'
            : '节点直连传输';
      handleError(reason, `${route}未确认完成；请先核对原传输状态，不会改用另一种链路或重传`);
    } finally {
      busyRef.current = false;
      if (live.current) setBusy(false);
    }
  };

  const setCopyItem = (entry: FileEntry) => batches.copyEntries([entry]);

  const setCutItem = (entry: FileEntry) => batches.cutEntries([entry]);

  const openEntry = (entry: FileEntry) => {
    if (busyRef.current || loadingRef.current) return;
    if (entry.kind === 'directory') {
      navigate(joinPath(path, entry.name));
    } else if (entry.kind === 'file') {
      void openText(entry);
    }
  };

  /** 更新选择并同步右侧预览对象：选回一项时立即显示该项，清空时收起单项预览 */
  const applySelection = (next: SelectionState) => {
    setSelection(next);
    if (!capable) return;
    if (next.selected.length === 1) setSelectedName(next.selected[0]);
    else if (next.selected.length === 0) setSelectedName(null);
  };

  const handleItemClick = (event: MouseEvent<HTMLElement>, entry: FileEntry) => {
    event.stopPropagation();
    const toggle = event.ctrlKey || event.metaKey;
    const range = event.shiftKey;
    const selectable = capable && selectableEntry(entry);
    if (!selectable || (!toggle && !range)) {
      if (selectable) applySelection(clickSelection(selection, entry.name, { toggle: false, range: false }, visibleNames));
      setSelectedName(entry.name);
      return;
    }
    // 修饰点击只改选择：不打开条目；多选时隐藏右侧预览，选回一项时同步为该单项
    applySelection(clickSelection(selection, entry.name, { toggle, range }, visibleNames));
  };

  const handleItemDoubleClick = (event: MouseEvent<HTMLElement>, entry: FileEntry) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    openEntry(entry);
  };

  const handleItemKeyDown = (event: KeyboardEvent<HTMLElement>, entry: FileEntry) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      openEntry(entry);
    } else if (event.key === ' ') {
      event.preventDefault();
      if (capable && selectableEntry(entry)) applySelection(toggleSelection(selection, entry.name));
      else setSelectedName(entry.name);
    }
  };

  const handleCanvasDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (storageLocked) return;
    dragDepthRef.current += 1;
    setDropActive(true);
  };

  const handleCanvasDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = storageLocked ? 'none' : 'copy';
  };

  const handleCanvasDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDropActive(false);
  };

  const handleCanvasDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDropActive(false);
    if (busyRef.current || loadingRef.current) return;
    if (storageLocked) {
      setError(storageBlockMessage);
      return;
    }
    if (capable) {
      void uploads.stageDrop(event.dataTransfer);
      return;
    }
    // 旧节点：逐个文件走原有不覆盖上传，不读取目录结构
    const firstEntry = event.dataTransfer.items?.[0]?.webkitGetAsEntry?.();
    if (firstEntry?.isDirectory) {
      setError('当前节点不支持上传文件夹；请升级节点文件管理组件，或只拖入文件。');
      return;
    }
    const dropped = event.dataTransfer.files;
    if (!dropped || dropped.length === 0) return;
    void uploads.startLegacy(dropped);
  };

  /** 仅权限能力 1 且条目带合法 mode/revision 时开放；打开时固定目标、版本与当前权限。 */
  const openPermissions = (entry: FileEntry) => {
    if (busyRef.current || loadingRef.current) return;
    if (!permissionEditable(entry, permissionCapable)) return;
    if (storageLocked) {
      setError(storageBlockMessage);
      return;
    }
    if (writeLock.current.owner !== null) {
      setNotice('正在处理其他文件写入操作，请稍后再试；浏览、筛选和刷新仍可使用。');
      return;
    }
    const draft = openPermissionDraft(joinPath(path, entry.name), entry);
    if (!draft) return;
    setError('');
    setPermissionDraft(draft);
  };

  /** 关闭弹窗后沿用原提交与回执链路：先受理后按原编号查询，网络或 5xx 不重发。 */
  const submitPermissions = async (body: PermissionOperation) => {
    if (busyRef.current || loadingRef.current) return;
    if (storageLocked) {
      setPermissionDraft(null);
      setError(storageBlockMessage);
      return;
    }
    if (writeLock.current.owner !== null) {
      setPermissionDraft(null);
      setNotice('正在处理其他文件写入操作，请稍后再试；浏览、筛选和刷新仍可使用。');
      return;
    }
    setPermissionDraft(null);
    await run(body);
  };

  const menu = (entry: FileEntry) => (
    <Dropdown.Menu>
      {entry.kind === 'directory' ? (
        <Dropdown.Item icon={<IconFolderOpen />} disabled={busy || loading} onClick={() => navigate(joinPath(path, entry.name))}>
          打开目录
        </Dropdown.Item>
      ) : null}
      {entry.kind === 'file' ? (
        <Dropdown.Item icon={<IconEyeOpened />} disabled={busy || loading} onClick={() => void openText(entry)}>
          {storageLocked ? '查看文本（只读）' : '预览 / 编辑'}
        </Dropdown.Item>
      ) : null}
      {!previewOpen ? (
        <Dropdown.Item
          icon={<IconSidebar />}
          onClick={() => {
            setSelectedName(entry.name);
            setPreviewOpen(true);
          }}
        >
          查看属性与预览
        </Dropdown.Item>
      ) : null}
      {entry.kind === 'file' ? (
        <Dropdown.Item
          icon={<IconDownload />}
          disabled={busy || loading}
          onClick={() => void startDownload(joinPath(path, entry.name))}
        >
          下载
        </Dropdown.Item>
      ) : null}
      <Dropdown.Divider />
      <Dropdown.Item icon={<IconCopy />} disabled={busy || loading || storageLocked} onClick={() => setCopyItem(entry)}>
        复制
      </Dropdown.Item>
      <Dropdown.Item icon={<IconScissors />} disabled={busy || loading || storageLocked} onClick={() => setCutItem(entry)}>
        剪切
      </Dropdown.Item>
      <Dropdown.Item icon={<IconEdit />} disabled={busy || loading || writeBusy || storageLocked} onClick={() => showPrompt({ action: 'rename', entry })}>
        重命名
      </Dropdown.Item>
      {permissionEditable(entry, permissionCapable) ? (
        <Dropdown.Item
          icon={<IconLock />}
          disabled={busy || loading || writeBusy || storageLocked}
          onClick={() => openPermissions(entry)}
        >
          编辑权限
        </Dropdown.Item>
      ) : null}
      <Dropdown.Divider />
      <Dropdown.Item icon={<IconArchive />} disabled={busy || loading || writeBusy || storageLocked} onClick={() => showPrompt({ action: 'archive', entry })}>
        压缩
      </Dropdown.Item>
      {entry.kind === 'file' && archiveFormatForName(entry.name) ? (
        <Dropdown.Item icon={<IconBox />} disabled={busy || loading || writeBusy || storageLocked} onClick={() => showPrompt({ action: 'extract', entry })}>
          解压
        </Dropdown.Item>
      ) : null}
      <Dropdown.Divider />
      <Dropdown.Item
        icon={<IconDelete />}
        disabled={busy || loading || writeBusy}
        type="danger"
        onClick={() => showPrompt({ action: 'delete', entry })}
      >
        删除
      </Dropdown.Item>
    </Dropdown.Menu>
  );

  const { directoryCount, fileCount } = useMemo(() => {
    let dirs = 0;
    let files = 0;
    for (const item of entries) {
      if (item.kind === 'directory') dirs++;
      else if (item.kind === 'file') files++;
    }
    return { directoryCount: dirs, fileCount: files };
  }, [entries]);

  const segments = path === '' ? [] : path.split('/');
  const toggleColumnSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection((dir) => (dir === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  const editorFilename = editor ? editor.path.split('/').pop() ?? editor.path : '';
  const editorDir = editor ? parentPath(editor.path) : '';
  const editorBytes = useMemo(
    () => (editor ? new TextEncoder().encode(editor.text).length : 0),
    [editor],
  );
  const editorReadOnly =
    editor !== null &&
    (busy || !!editor.stale || textFormat(editor.original) === 'mixed' || storageLocked);

  const showStatusStrip =
    Boolean(notice) ||
    Boolean(receipt?.id && !['completed', 'failed'].includes(receipt.status)) ||
    Boolean(transfer) ||
    Boolean(batches.result) ||
    uploads.batches.length > 0;

  const visibleSelectableNames = useMemo(
    () => visibleEntries.filter(selectableEntry).map((entry) => entry.name),
    [visibleEntries],
  );
  const visibleSelectedCount = visibleSelectableNames.filter((name) => selection.selected.includes(name)).length;

  const hasMinimizedWindows = browserMinimized || (editor !== null && editorMinimized);

  const floatingContent = (
    <div ref={stageRef} className={styles.windowStage}>
      <FloatingWindow
        ariaLabel={`文件管理：${instanceName}`}
        icon={<IconFolderOpen size="small" />}
        title="文件管理"
        subtitle={
          <Tag size="small" type="light" color="blue">
            {instanceName}
          </Tag>
        }
        headerExtra={
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {scopeDescriptor.kind === 'instance' ? <DocsGuideButton articleId="instance-files" variant="icon" /> : null}
            {clipboard ? (
              <Tag size="small" type="light" color="amber">
                {clipboard.action === 'copy' ? '已复制' : '已剪切'} {clipboard.items.length} 项
              </Tag>
            ) : null}
          </div>
        }
        initialSize={{ width: 1080, height: 680 }}
        minWidth={620}
        minHeight={420}
        active={activeWindow === 'browser'}
        zIndex={activeWindow === 'browser' ? 902 : 901}
        minimized={browserMinimized}
        stageRef={stageRef}
        onFocus={() => setActiveWindow('browser')}
        onToggleMinimize={() => {
          setBrowserMinimized(true);
          if (editor && !editorMinimized) setActiveWindow('editor');
        }}
        onClose={closeWindow}
      >
        {/* 顶部导航与视图栏 */}
        <div className={styles.navBar}>
          <div className={styles.navButtons}>
            <Tooltip content="返回上级目录" trigger="hover">
              <Button
                size="small"
                theme="light"
                type="tertiary"
                icon={<IconArrowUp />}
                aria-label="返回上级目录"
                disabled={!path || busy || loading}
                onClick={() => navigate(parentPath(path))}
              />
            </Tooltip>
            <Tooltip content="刷新当前目录" trigger="hover">
              <Button
                size="small"
                theme="light"
                type="tertiary"
                icon={<IconRefresh />}
                aria-label="刷新当前目录"
                loading={loading}
                disabled={busy || loading}
                onClick={() => {
                  if (!busyRef.current && !loadingRef.current) void load(path);
                }}
              />
            </Tooltip>
          </div>

          <div className={styles.addressBar} aria-label="当前目录路径">
            <Breadcrumb compact maxItemCount={6} showTooltip={{ width: 140 }}>
              <Breadcrumb.Item
                icon={<IconHome size="small" />}
                onClick={() => navigate('')}
              >
                工作目录
              </Breadcrumb.Item>
              {segments.map((part, index) => {
                const target = segments.slice(0, index + 1).join('/');
                return (
                  <Breadcrumb.Item
                    key={target}
                    onClick={() => {
                      if (index < segments.length - 1) navigate(target);
                    }}
                  >
                    {part}
                  </Breadcrumb.Item>
                );
              })}
            </Breadcrumb>
          </div>

          <div className={styles.navControls}>
            <Input
              size="small"
              className={styles.filterInput}
              prefix={<IconSearch />}
              showClear
              value={filterQuery}
              onChange={setFilterQuery}
              placeholder="筛选当前目录…"
              aria-label="筛选当前目录文件名"
            />

            <RadioGroup
              type="button"
              buttonSize="small"
              value={viewMode}
              onChange={(event) => setViewMode(event.target.value as ViewMode)}
              aria-label="切换文件显示样式"
            >
              <Radio value="grid" aria-label="预览网格视图">
                <Tooltip content="预览网格视图" trigger="hover">
                  <span className={styles.viewOption}>
                    <IconGridView size="small" />
                  </span>
                </Tooltip>
              </Radio>
              <Radio value="list" aria-label="详细列表视图">
                <Tooltip content="详细列表视图" trigger="hover">
                  <span className={styles.viewOption}>
                    <IconListView size="small" />
                  </span>
                </Tooltip>
              </Radio>
            </RadioGroup>

            {!multiSelected ? (
              <Tooltip content={previewOpen ? '隐藏预览面板' : '显示预览面板'} trigger="hover">
                <Button
                  size="small"
                  theme={previewOpen ? 'light' : 'borderless'}
                  type={previewOpen ? 'primary' : 'tertiary'}
                  icon={<IconSidebar />}
                  aria-label={previewOpen ? '隐藏预览面板' : '显示预览面板'}
                  aria-pressed={previewOpen}
                  onClick={() => setPreviewOpen((open) => !open)}
                />
              </Tooltip>
            ) : null}
          </div>
        </div>

        {storageLocked ? (
          <div className={styles.storageNotice}>
            <InlineNotice
              type="warning"
              title="磁盘使用受限"
              description={storageBlockMessage}
            />
          </div>
        ) : null}

        {/* 操作工具栏 */}
        <div className={styles.actionBar}>
          <div className={styles.actionGroup}>
            <Button
              size="small"
              theme="solid"
              type="primary"
              icon={<IconUpload />}
              disabled={busy || loading || writeBusy || storageLocked}
              onClick={() => fileInput.current?.click()}
            >
              上传文件
            </Button>
            <Button
              size="small"
              theme="light"
              icon={<IconFile />}
              disabled={busy || loading || writeBusy || storageLocked}
              onClick={() => showPrompt({ action: 'create', kind: 'file' })}
            >
              新建文件
            </Button>
            <Button
              size="small"
              theme="light"
              icon={<IconFolder />}
              disabled={busy || loading || writeBusy || storageLocked}
              onClick={() => showPrompt({ action: 'create', kind: 'directory' })}
            >
              新建目录
            </Button>
            {capable ? (
              <Button
                size="small"
                theme="light"
                icon={<IconFolderOpen />}
                disabled={busy || loading || writeBusy || storageLocked}
                onClick={() => folderInput.current?.click()}
              >
                选择文件夹
              </Button>
            ) : (
              <Tooltip content="升级节点文件管理组件后，可用多选、批量操作、同名冲突处理与文件夹上传" trigger="hover">
                <Tag size="small" type="light" color="grey">
                  节点不支持批量操作
                </Tag>
              </Tooltip>
            )}
            <input
              ref={fileInput}
              type="file"
              hidden
              multiple
              onChange={(event) => {
                const picked = event.target.files ? Array.from(event.target.files) : [];
                event.target.value = '';
                if (picked.length === 0) return;
                if (storageLocked) {
                  setError(storageBlockMessage);
                  return;
                }
                if (capable) uploads.stageFiles(picked);
                else void uploads.startLegacy(picked);
              }}
            />
            <input
              ref={(node) => {
                folderInput.current = node;
                // 选择文件夹：浏览器按目录层级提供 webkitRelativePath
                if (node) {
                  node.setAttribute('webkitdirectory', '');
                  node.setAttribute('directory', '');
                }
              }}
              type="file"
              hidden
              multiple
              onChange={(event) => {
                const picked = event.target.files ? Array.from(event.target.files) : [];
                event.target.value = '';
                if (picked.length === 0) return;
                if (storageLocked) {
                  setError(storageBlockMessage);
                  return;
                }
                uploads.stageFiles(picked);
              }}
            />

            {clipboard ? (
              <div className={styles.clipboardPill} role="status">
                <span className={styles.clipboardLabel} title={clipboard.items.map((item) => item.path).join('\n')}>
                  已{clipboard.action === 'copy' ? '复制' : '剪切'} {clipboard.items.length} 项：
                  <strong className={styles.mono}>{clipboard.items[0]?.path}</strong>
                  {clipboard.items.length > 1 ? ' 等' : ''}
                </span>
                <Button
                  size="small"
                  theme="solid"
                  type="primary"
                  disabled={busy || loading || writeBusy || storageLocked}
                  onClick={() => void batches.paste()}
                >
                  粘贴到此处
                </Button>
                <Button size="small" theme="borderless" type="tertiary" onClick={() => setClipboard(null)}>
                  取消
                </Button>
              </div>
            ) : null}
          </div>

          <div className={styles.sortGroup}>
            <Select
              size="small"
              className={styles.sortSelect}
              value={sortField}
              onChange={(value) => setSortField(value as SortField)}
              aria-label="排序依据"
              optionList={[
                { label: '按名称', value: 'name' },
                { label: '按大小', value: 'size' },
                { label: '按修改时间', value: 'modified' },
              ]}
            />
            <Tooltip content={sortDirection === 'asc' ? '当前升序，点击切换降序' : '当前降序，点击切换升序'} trigger="hover">
              <Button
                size="small"
                theme="light"
                type="tertiary"
                icon={sortDirection === 'asc' ? <IconAscend /> : <IconDescend />}
                aria-label={sortDirection === 'asc' ? '切换为降序' : '切换为升序'}
                onClick={() => setSortDirection((dir) => (dir === 'asc' ? 'desc' : 'asc'))}
              />
            </Tooltip>
          </div>
        </div>

        {/* 多选与批量操作 */}
        {capable ? (
          <div className={styles.selectBar} role="region" aria-label="多选与批量操作">
            <Checkbox
              checked={visibleSelectableNames.length > 0 && visibleSelectedCount === visibleSelectableNames.length}
              indeterminate={visibleSelectedCount > 0 && visibleSelectedCount < visibleSelectableNames.length}
              disabled={busy || loading || visibleSelectableNames.length === 0}
              onChange={(event) => applySelection(setAllVisible(selection, visibleSelectableNames, Boolean(event.target.checked)))}
              aria-label="全选当前显示的条目"
            >
              全选当前显示
            </Checkbox>
            <span className={styles.selectCount} aria-live="polite">
              已选 {selection.selected.length} 项
              {batches.hiddenSelected > 0 ? `（其中 ${batches.hiddenSelected} 项被筛选隐藏）` : ''}
            </span>
            <div className={styles.selectActions}>
              <Button
                size="small"
                theme="light"
                icon={<IconCopy />}
                disabled={busy || loading || storageLocked || batches.selectedEntries.length === 0}
                onClick={() => batches.copyEntries(batches.selectedEntries)}
              >
                复制
              </Button>
              <Button
                size="small"
                theme="light"
                icon={<IconScissors />}
                disabled={busy || loading || storageLocked || batches.selectedEntries.length === 0}
                onClick={() => batches.cutEntries(batches.selectedEntries)}
              >
                剪切
              </Button>
              <Button
                size="small"
                theme="light"
                icon={<IconArchive />}
                disabled={busy || loading || writeBusy || storageLocked || batches.selectedEntries.length === 0}
                onClick={() => batches.openPrompt('archive')}
              >
                压缩
              </Button>
              <Button
                size="small"
                theme="light"
                icon={<IconBox />}
                disabled={busy || loading || writeBusy || storageLocked || !batches.selectedEntries.some((entry) => entry.kind === 'file' && archiveFormatForName(entry.name))}
                onClick={() => batches.openPrompt('extract')}
              >
                解压
              </Button>
              <Button
                size="small"
                theme="light"
                type="danger"
                icon={<IconDelete />}
                disabled={busy || loading || writeBusy || batches.selectedEntries.length === 0}
                onClick={() => batches.openPrompt('delete')}
              >
                删除
              </Button>
              <Button
                size="small"
                theme="borderless"
                type="tertiary"
                disabled={selection.selected.length === 0}
                onClick={() => applySelection({ selected: [], anchor: null })}
              >
                取消选择
              </Button>
            </div>
          </div>
        ) : null}

        {/* 通知、待核对操作与传输进度条 */}
        {error ? <ToastNotice type="danger" description={error} onClose={() => setError('')} /> : null}
        {showStatusStrip ? (
          <div className={styles.statusStrip} role="status" aria-live="polite">
            {notice ? <span className={styles.statusNoticeText}>{notice}</span> : null}
            {receipt?.id && !['completed', 'failed'].includes(receipt.status) ? (
              <Button
                size="small"
                theme="light"
                disabled={busy || loading}
                onClick={() => void checkOperation(receipt.id!)}
              >
                按编号核对操作 {receipt.id.slice(0, 8)}
              </Button>
            ) : null}
            {transfer ? (
              <span className={styles.transferChip}>
                <Tag
                  size="small"
                  type="light"
                  color={
                    transfer.value?.status === 'completed'
                      ? 'green'
                      : transfer.value?.status === 'failed' || transfer.value?.status === 'expired'
                        ? 'red'
                        : 'blue'
                  }
                >
                  {transferStatusLabel(transfer.value?.status)}
                </Tag>
                <span className={styles.mono}>
                  {transfer.value?.bytesTransferred
                    ? formatFileSize(transfer.value.bytesTransferred)
                    : '—'}
                  {transfer.value?.totalSize ? ` / ${formatFileSize(transfer.value.totalSize)}` : ''}
                </span>
                {transfer.value?.message ? <span>{transfer.value.message}</span> : null}
                <Button size="small" theme="borderless" onClick={() => void readTransfer(transfer.id)}>
                  核对传输
                </Button>
              </span>
            ) : null}
            {uploads.batches.slice(-2).map((batch) => (
              <UploadBatchStatusChip key={batch.id} batch={batch} onOpen={() => uploads.setOpenId(batch.id)} />
            ))}
            {batches.result ? (
              <Button size="small" theme="light" onClick={() => batches.setResultOpen(true)}>
                {`${batches.result.preview ? `${batchActionLabel(batches.result.action)}预检` : `批量${batchActionLabel(batches.result.action)}`} ${batches.result.id.slice(0, 8)} · ${
                  !batches.result.receipt
                    ? '结果未确认'
                    : !isTerminalStatus(batches.result.receipt.status) && batches.result.preview
                      ? '预检中'
                      : receiptMeta(batches.result.receipt.status).label
                }`}
              </Button>
            ) : null}
          </div>
        ) : null}

        {/* 主体分栏：左侧文件预览画布 + 右侧详情预览面板 */}
        <div className={styles.workspace}>
          <div
            className={`${styles.canvas} ${dropActive ? styles.canvasDropActive : ''}`}
            aria-busy={loading}
            onClick={(event) => {
              if (event.target === event.currentTarget) {
                setSelectedName(null);
                setSelection({ selected: [], anchor: null });
              }
            }}
            onDragEnter={handleCanvasDragEnter}
            onDragOver={handleCanvasDragOver}
            onDragLeave={handleCanvasDragLeave}
            onDrop={handleCanvasDrop}
          >
            {dropActive ? (
              <div className={styles.dropOverlay}>
                <IconUpload size="extra-large" />
                <span>松开以上传文件到「{path === '' ? '工作目录' : path}」</span>
              </div>
            ) : null}

            {loading && entries.length === 0 ? (
              viewMode === 'grid' ? (
                <div className={styles.fileGrid}>
                  {Array.from({ length: 8 }, (_, index) => (
                    <div key={index} className={styles.skeletonCard}>
                      <Skeleton active loading placeholder={<Skeleton.Image className={styles.skeletonThumb} />} />
                      <Skeleton active loading placeholder={<Skeleton.Paragraph rows={2} />} />
                    </div>
                  ))}
                </div>
              ) : (
                <div className={styles.skeletonList}>
                  <Skeleton active loading placeholder={<Skeleton.Paragraph rows={8} />} />
                </div>
              )
            ) : visibleEntries.length === 0 ? (
              <div className={styles.emptyWrap}>
                {entries.length === 0 ? (
                  <Empty
                    image={<IconFolderOpen size="extra-large" className={styles.emptyIcon} />}
                    title="此目录为空"
                    description={
                      storageLocked
                        ? '磁盘使用受限，当前仅可查看、下载和删除已有文件。'
                        : '可直接拖入本地文件上传，或新建文件与目录。'
                    }
                  >
                    <div className={styles.emptyActions}>
                      <Button
                        size="small"
                        theme="solid"
                        type="primary"
                        icon={<IconUpload />}
                        disabled={busy || loading || writeBusy || storageLocked}
                        onClick={() => fileInput.current?.click()}
                      >
                        上传文件
                      </Button>
                      <Button
                        size="small"
                        theme="light"
                        icon={<IconFile />}
                        disabled={busy || loading || writeBusy || storageLocked}
                        onClick={() => showPrompt({ action: 'create', kind: 'file' })}
                      >
                        新建文件
                      </Button>
                      <Button
                        size="small"
                        theme="light"
                        icon={<IconFolder />}
                        disabled={busy || loading || writeBusy || storageLocked}
                        onClick={() => showPrompt({ action: 'create', kind: 'directory' })}
                      >
                        新建目录
                      </Button>
                    </div>
                  </Empty>
                ) : (
                  <Empty
                    image={<IconSearch size="extra-large" className={styles.emptyIcon} />}
                    title={`未找到匹配「${filterQuery}」的条目`}
                    description={
                      cursor
                        ? '筛选仅作用于当前已加载条目；可清空筛选或点击下方「加载更多」。'
                        : '可尝试更改关键字或清空筛选。'
                    }
                  >
                    <Button size="small" theme="light" onClick={() => setFilterQuery('')}>
                      清空筛选
                    </Button>
                  </Empty>
                )}
              </div>
            ) : viewMode === 'grid' ? (
              <div className={styles.fileGrid} role="listbox" aria-label="目录文件预览列表" aria-multiselectable={capable || undefined}>
                {visibleEntries.map((entry) => {
                  const entryPath = joinPath(path, entry.name);
                  const checked = selection.selected.includes(entry.name);
                  const selected = capable ? checked : selectedName === entry.name;
                  const isCutSource = clipboard?.action === 'move' && clipboard.items.some((item) => item.path === entryPath);
                  const descriptor = describeFileEntry(entry);

                  const cardBody = (
                    <div
                      role="option"
                      aria-selected={selected}
                      tabIndex={0}
                      className={`${styles.fileCard} ${selected ? styles.fileCardSelected : ''} ${isCutSource ? styles.fileCardCut : ''} ${entry.kind === 'other' ? styles.fileCardMuted : ''}`}
                      onClick={(event) => handleItemClick(event, entry)}
                      onDoubleClick={(event) => handleItemDoubleClick(event, entry)}
                      onKeyDown={(event) => handleItemKeyDown(event, entry)}
                    >
                      <div className={styles.fileCardStage}>
                        <FileVisual entry={entry} variant="tile" />
                        {capable && selectableEntry(entry) ? (
                          <div
                            className={styles.cardCheck}
                            onClick={(event) => event.stopPropagation()}
                            onDoubleClick={(event) => event.stopPropagation()}
                          >
                            <Checkbox
                              checked={checked}
                              onChange={() => applySelection(toggleSelection(selection, entry.name))}
                              aria-label={`选择 ${entry.name}`}
                            />
                          </div>
                        ) : null}
                        {isCutSource ? (
                          <Tag size="small" type="light" color="amber" className={styles.cutBadge}>
                            剪切中
                          </Tag>
                        ) : null}
                        {entry.kind !== 'other' ? (
                          <div
                            className={styles.fileCardMore}
                            onClick={(event) => event.stopPropagation()}
                            onDoubleClick={(event) => event.stopPropagation()}
                          >
                            <Dropdown trigger="click" position="bottomRight" clickToHide render={menu(entry)}>
                              <Button
                                size="small"
                                theme="borderless"
                                type="tertiary"
                                className={styles.cardMoreBtn}
                                aria-label={`${entry.name} 的操作菜单`}
                                icon={<IconMore />}
                                disabled={busy || loading}
                              />
                            </Dropdown>
                          </div>
                        ) : null}
                      </div>

                      <div className={styles.fileCardFooter}>
                        <div className={styles.fileCardName} title={entry.name}>
                          {entry.name}
                        </div>
                        <div className={styles.fileCardMeta}>
                          <span>
                            {entry.kind === 'file'
                              ? formatFileSize(entry.size)
                              : entry.kind === 'directory'
                                ? '文件夹'
                                : '不支持'}
                          </span>
                          <span className={styles.fileCardType}>{descriptor.badge}</span>
                        </div>
                      </div>
                    </div>
                  );

                  return entry.kind === 'other' ? (
                    <div key={entry.name}>{cardBody}</div>
                  ) : (
                    <Dropdown key={entry.name} trigger="contextMenu" clickToHide render={menu(entry)}>
                      {cardBody}
                    </Dropdown>
                  );
                })}
              </div>
            ) : (
              <div className={styles.listTable} role="listbox" aria-label="目录文件详细列表" aria-multiselectable={capable || undefined}>
                <div className={styles.listHead}>
                  <span className={styles.listCheckCell} aria-hidden="true" />
                  <button
                    type="button"
                    className={styles.listHeadBtn}
                    onClick={() => toggleColumnSort('name')}
                  >
                    名称 {sortField === 'name' ? (sortDirection === 'asc' ? '↑' : '↓') : ''}
                  </button>
                  <span className={styles.listHeadCol}>类型</span>
                  <button
                    type="button"
                    className={`${styles.listHeadBtn} ${styles.listHeadRight}`}
                    onClick={() => toggleColumnSort('size')}
                  >
                    大小 {sortField === 'size' ? (sortDirection === 'asc' ? '↑' : '↓') : ''}
                  </button>
                  <button
                    type="button"
                    className={`${styles.listHeadBtn} ${styles.listHeadRight} ${styles.listHeadModified}`}
                    onClick={() => toggleColumnSort('modified')}
                  >
                    修改时间（北京时间） {sortField === 'modified' ? (sortDirection === 'asc' ? '↑' : '↓') : ''}
                  </button>
                  <span className={styles.listHeadAction}>操作</span>
                </div>

                {visibleEntries.map((entry) => {
                  const entryPath = joinPath(path, entry.name);
                  const checked = selection.selected.includes(entry.name);
                  const selected = capable ? checked : selectedName === entry.name;
                  const isCutSource = clipboard?.action === 'move' && clipboard.items.some((item) => item.path === entryPath);
                  const descriptor = describeFileEntry(entry);

                  const rowBody = (
                    <div
                      role="option"
                      aria-selected={selected}
                      tabIndex={0}
                      className={`${styles.listRow} ${selected ? styles.listRowSelected : ''} ${isCutSource ? styles.fileCardCut : ''}`}
                      onClick={(event) => handleItemClick(event, entry)}
                      onDoubleClick={(event) => handleItemDoubleClick(event, entry)}
                      onKeyDown={(event) => handleItemKeyDown(event, entry)}
                    >
                      <div
                        className={styles.listCheckCell}
                        onClick={(event) => event.stopPropagation()}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        {capable && selectableEntry(entry) ? (
                          <Checkbox
                            checked={checked}
                            onChange={() => applySelection(toggleSelection(selection, entry.name))}
                            aria-label={`选择 ${entry.name}`}
                          />
                        ) : null}
                      </div>
                      <div className={styles.listNameCell}>
                        <FileVisual entry={entry} variant="list" />
                        <span className={styles.listFileName} title={entry.name}>
                          {entry.name}
                        </span>
                        {isCutSource ? (
                          <Tag size="small" type="light" color="amber">
                            剪切中
                          </Tag>
                        ) : null}
                      </div>
                      <span className={styles.listTypeCell}>{descriptor.typeLabel}</span>
                      <span className={`${styles.listSizeCell} ${styles.mono}`}>
                        {entry.kind === 'file' ? formatFileSize(entry.size) : '—'}
                      </span>
                      <span className={`${styles.listTimeCell} ${styles.mono}`}>
                        {formatShortTime(entry.modifiedMs)}
                      </span>
                      <div
                        className={styles.listActionCell}
                        onClick={(event) => event.stopPropagation()}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        {entry.kind === 'other' ? (
                          <Tag size="small" type="light" color="grey">
                            只读
                          </Tag>
                        ) : (
                          <Dropdown trigger="click" position="bottomRight" clickToHide render={menu(entry)}>
                            <Button
                              size="small"
                              theme="borderless"
                              type="tertiary"
                              aria-label={`${entry.name} 的操作菜单`}
                              icon={<IconMore />}
                              disabled={busy || loading}
                            />
                          </Dropdown>
                        )}
                      </div>
                    </div>
                  );

                  return entry.kind === 'other' ? (
                    <div key={entry.name}>{rowBody}</div>
                  ) : (
                    <Dropdown key={entry.name} trigger="contextMenu" clickToHide render={menu(entry)}>
                      {rowBody}
                    </Dropdown>
                  );
                })}
              </div>
            )}

            {cursor ? (
              <div className={styles.loadMoreBar}>
                <Button size="small" theme="light" loading={loading} onClick={() => void load(path, cursor)}>
                  加载更多条目
                </Button>
              </div>
            ) : null}
          </div>

          {previewOpen && !multiSelected ? (
            <FilePreviewPane
              currentPath={path}
              directoryCount={directoryCount}
              fileCount={fileCount}
              hasMore={Boolean(cursor)}
              entry={selectedEntry}
              preview={preview}
              busy={busy}
              loading={loading}
              storageLocked={storageLocked}
              onClosePane={() => setPreviewOpen(false)}
              onOpenDirectory={(entry) => navigate(joinPath(path, entry.name))}
              onRequestTextPreview={(entry) => void fetchTextPreview(entry)}
              onOpenEditor={(entry) => void openText(entry)}
              onDownload={(entry) => void startDownload(joinPath(path, entry.name))}
              onCopy={setCopyItem}
              onCut={setCutItem}
              onRename={(entry) => showPrompt({ action: 'rename', entry })}
              onArchive={(entry) => showPrompt({ action: 'archive', entry })}
              onExtract={(entry) => showPrompt({ action: 'extract', entry })}
              onDelete={(entry) => showPrompt({ action: 'delete', entry })}
            />
          ) : null}
        </div>

        {/* 底部状态栏 */}
        <footer className={styles.statusBar}>
          <span className={styles.statusBarText}>
            {filterQuery.trim()
              ? `筛选显示 ${visibleEntries.length} / ${entries.length} 项`
              : `共 ${entries.length} 项（${directoryCount} 个目录，${fileCount} 个文件）`}
            {cursor ? ' · 还有未加载条目' : ''}
          </span>
          <span className={styles.statusBarRight}>
            {capable && selection.selected.length > 0
              ? `已选 ${selection.selected.length} 项${!multiSelected && selectedEntry ? ` · 预览：${selectedEntry.name}` : ''}`
              : selectedEntry
              ? `已选：${selectedEntry.name}${selectedEntry.kind === 'file' ? ` · ${formatFileSize(selectedEntry.size)}` : ''}`
              : '拖拽标题栏移动窗口 · 拖拽边缘缩放大小'}
          </span>
        </footer>
      </FloatingWindow>

      {/* 独立可拖拽嵌套文本编辑器窗口 */}
      {editor ? (
        <FloatingWindow
          ariaLabel={`${storageLocked ? '只读查看文本' : '编辑文本'}：${editor.path}`}
          icon={<IconCode size="small" />}
          title={editorFilename}
          subtitle={
            editorDir ? <span className={styles.editorSubtitlePath}>/{editorDir}</span> : <span className={styles.editorSubtitlePath}>/工作目录</span>
          }
          headerExtra={
            <>
              {storageLocked ? (
                <Tag size="small" type="light" color="amber">
                  磁盘受限（只读）
                </Tag>
              ) : null}
              {dirty ? (
                <Tag size="small" type="solid" color="amber">
                  未保存
                </Tag>
              ) : null}
              {editor.stale ? (
                <Tag size="small" type="light" color="red">
                  版本失效（只读）
                </Tag>
              ) : textFormat(editor.original) === 'mixed' ? (
                <Tag size="small" type="light" color="amber">
                  混合换行（只读）
                </Tag>
              ) : null}
            </>
          }
          initialSize={{ width: 880, height: 600, offsetX: 36, offsetY: 28 }}
          minWidth={480}
          minHeight={360}
          active={activeWindow === 'editor'}
          zIndex={activeWindow === 'editor' ? 902 : 901}
          minimized={editorMinimized}
          stageRef={stageRef}
          onFocus={() => setActiveWindow('editor')}
          onToggleMinimize={() => {
            setEditorMinimized(true);
            if (!browserMinimized) setActiveWindow('browser');
          }}
          onClose={closeEditor}
        >
          <div
            className={styles.editorWindowBody}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                if (storageLocked) {
                  setError(storageBlockMessage);
                } else if (!editorReadOnly && dirty && !loading) {
                  void save();
                }
              }
            }}
          >
            {storageLocked ? (
              <div className={styles.storageNotice}>
                <InlineNotice
                  type="warning"
                  description="磁盘使用受限：当前只能查看，不能保存修改；已有草稿会保留，可复制后删除文件或由管理员调整配额。"
                />
              </div>
            ) : null}
            <div className={styles.editorTopBar}>
              <div className={styles.editorMeta}>
                <Tag size="small" type="light" color="blue">
                  {languageForPath(editor.path).toUpperCase()}
                </Tag>
                <Tag size="small" type="light" color="grey">
                  {textFormat(editor.original) === 'crlf'
                    ? 'CRLF'
                    : textFormat(editor.original) === 'mixed'
                      ? '混合换行'
                      : 'LF'}
                </Tag>
                <span className={`${styles.editorByteMeta} ${editorBytes > MAX_TEXT_PREVIEW_BYTES ? styles.editorByteOver : ''}`}>
                  {formatFileSize(String(editorBytes))} / 256 KiB
                </span>
                <span className={styles.editorStatusHint}>
                  {storageLocked
                    ? dirty
                      ? '磁盘使用受限：修改已保留但不能保存，可复制草稿后关闭。'
                      : '磁盘使用受限：当前仅可查看，不能保存修改。'
                    : editor.stale
                    ? '工作目录或文件版本已变化，请手动复制文本后关闭。'
                    : textFormat(editor.original) === 'mixed'
                      ? '含混合换行或单独 CR，仅可只读预览，可下载原文件。'
                      : dirty
                        ? '有未保存的修改（Ctrl+S 保存，保存时核对文件版本）'
                        : '与读取版本一致'}
                </span>
              </div>

              <div className={styles.editorActions}>
                <Button size="small" onClick={closeEditor}>
                  关闭
                </Button>
                <Button
                  size="small"
                  theme="solid"
                  type="primary"
                  icon={<IconSave />}
                  disabled={busy || loading || storageLocked || !dirty || editor.stale || textFormat(editor.original) === 'mixed'}
                  loading={busy}
                  onClick={() => void save()}
                >
                  保存
                </Button>
              </div>
            </div>

            <div className={styles.editorStage}>
              {fallback ? (
                <TextArea
                  aria-label="文件文本编辑器"
                  className={styles.fallbackTextArea}
                  value={editor.text}
                  readonly={editorReadOnly}
                  onChange={(text) =>
                    setEditor((current) =>
                      current ? { ...current, text: preserveTextFormat(text, current.original) } : current,
                    )
                  }
                />
              ) : (
                <EditorBoundary onFailure={fallbackEditor}>
                  <Suspense
                    fallback={
                      <div className={styles.editorLoading}>
                        <Spin size="middle" />
                        <span>正在加载本地 Monaco 编辑器…</span>
                      </div>
                    }
                  >
                    <MonacoEditor
                      key={`${editor.path}:${editor.revision}`}
                      initialText={editor.text}
                      language={languageForPath(editor.path)}
                      dark={resolved === 'dark'}
                      readOnly={editorReadOnly}
                      onFailure={fallbackEditor}
                      onChange={(text) =>
                        setEditor((current) =>
                          current ? { ...current, text: preserveTextFormat(text, current.original) } : current,
                        )
                      }
                    />
                  </Suspense>
                </EditorBoundary>
              )}
            </div>
          </div>
        </FloatingWindow>
      ) : null}

      {/* 最小化窗口停靠栏 */}
      {hasMinimizedWindows ? (
        <div className={styles.dockBar} role="region" aria-label="已最小化的文件窗口">
          {browserMinimized ? (
            <div className={styles.dockItem}>
              <button
                type="button"
                className={styles.dockRestoreBtn}
                onClick={() => {
                  setBrowserMinimized(false);
                  setActiveWindow('browser');
                }}
              >
                <IconFolderOpen size="small" />
                <span className={styles.dockTitle}>文件管理 · {instanceName}</span>
                {path ? <span className={styles.dockSub}>/{path}</span> : null}
              </button>
              <Button
                size="small"
                theme="borderless"
                type="tertiary"
                icon={<IconClose />}
                aria-label="关闭文件管理窗口"
                onClick={closeWindow}
              />
            </div>
          ) : null}

          {editor && editorMinimized ? (
            <div className={styles.dockItem}>
              <button
                type="button"
                className={styles.dockRestoreBtn}
                onClick={() => {
                  setEditorMinimized(false);
                  setActiveWindow('editor');
                }}
              >
                <IconCode size="small" />
                <span className={styles.dockTitle}>{editorFilename}</span>
                {dirty ? <span className={styles.dockDirtyDot} aria-label="有未保存修改" /> : null}
              </button>
              <Button
                size="small"
                theme="borderless"
                type="tertiary"
                icon={<IconClose />}
                aria-label="关闭文本编辑窗口"
                onClick={closeEditor}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  return (
    <>
      {typeof document !== 'undefined' ? createPortal(floatingContent, document.body) : floatingContent}

      <Modal
        title={
          prompt?.action === 'delete'
            ? '确认删除'
            : prompt?.action === 'create'
              ? `新建${prompt.kind === 'file' ? '文件' : '目录'}`
              : prompt?.action === 'rename'
                ? '重命名'
                : prompt?.action === 'archive'
                  ? '压缩'
                  : '解压文件'
        }
        visible={prompt !== null}
        zIndex={1100}
        maskClosable={false}
        onCancel={() => setPrompt(null)}
        onOk={() => void submitPrompt()}
        okText={prompt?.action === 'delete' ? '删除' : '确定'}
        okType={prompt?.action === 'delete' ? 'danger' : 'primary'}
      >
        {prompt?.action === 'delete' ? (
          <p className={styles.modalText}>
            确定删除{prompt.entry?.kind === 'directory' ? '目录' : '文件'}「{prompt.entry?.name}」？
            {prompt.entry?.kind === 'directory' ? '目录及其中内容将被一并删除。' : ''}
            此操作不能撤销。
          </p>
        ) : (
          <div className={styles.field}>
            <label htmlFor="file-action-name" className={styles.fieldLabel}>
              {prompt?.action === 'extract'
                ? '解压目标目录（相对当前目录）'
                : prompt?.action === 'archive'
                  ? '压缩文件名称'
                  : '名称'}
            </label>
            <Input
              id="file-action-name"
              value={name}
              onChange={setName}
              onEnterPress={() => void submitPrompt()}
              autoComplete="off"
              autoFocus
              placeholder={
                prompt?.action === 'extract' ? '留空：按压缩包名建目录；./ 或 .：当前目录' : undefined
              }
            />
            {prompt?.action === 'extract' ? (
              <p className={styles.modalHint}>
                按当前目录填写相对路径：<span className={styles.mono}>./</span> 或 <span className={styles.mono}>.</span> 表示解压到当前目录；填目录名或相对路径就直接解到该目录，不会另套一层。留空按压缩包名自动新建目录。目标父目录需已存在；已存在的同名条目会先由节点核对，不会直接覆盖。
              </p>
            ) : null}
            {prompt?.action === 'archive' ? (
              <RadioGroup
                value={format}
                onChange={(event) => {
                  const next = event.target.value as 'zip' | '7z' | 'tar' | 'tar.gz';
                  setFormat(next);
                  if (prompt.entry && name === `${prompt.entry.name}.${format}`) {
                    setName(`${prompt.entry.name}.${next}`);
                  }
                }}
              >
                <Radio value="zip">ZIP</Radio>
                <Radio value="7z">7Z</Radio>
                <Radio value="tar">TAR</Radio>
                <Radio value="tar.gz">TAR.GZ</Radio>
              </RadioGroup>
            ) : null}
          </div>
        )}
        {error ? (
          <p className={styles.modalError} role="alert">
            {error}
          </p>
        ) : null}
      </Modal>

      {permissionDraft ? (
        <PermissionModal
          draft={permissionDraft}
          onChange={setPermissionDraft}
          onCancel={() => setPermissionDraft(null)}
          onSubmit={(body) => void submitPermissions(body)}
        />
      ) : null}

      <Modal
        title={confirmDiscard === 'window' && !dirty ? '关闭文件管理' : '放弃未保存的修改'}
        visible={confirmDiscard !== null}
        zIndex={1200}
        maskClosable={false}
        okText={confirmDiscard === 'window' && !dirty ? '关闭' : '放弃修改'}
        okType="danger"
        onCancel={() => setConfirmDiscard(null)}
        onOk={() => {
          const target = confirmDiscard;
          setConfirmDiscard(null);
          if (target === 'window') onClose();
          else {
            setEditor(null);
            setEditorMinimized(false);
            setActiveWindow('browser');
          }
        }}
      >
        <p className={styles.modalText}>
          {confirmDiscard === 'editor'
            ? '文本尚未保存，关闭后修改将丢失。'
            : [
                dirty ? '文本尚未保存，关闭后修改将丢失。' : '',
                uploadRunning ? '上传仍在进行，关闭窗口会停止后续文件；已开始的发送继续完成，已签票的文件按原票据核对。' : '',
              ]
                .filter(Boolean)
                .join('')}
        </p>
      </Modal>

      <BatchPromptModal
        prompt={batches.prompt}
        directory={path}
        submitting={false}
        onCancel={() => batches.setPrompt(null)}
        onSubmit={batches.submitPrompt}
      />
      <ConflictModal
        state={batches.conflict}
        submitting={batches.submitting}
        onChoose={batches.choose}
        onApplyRest={batches.setApplyRest}
        onCancel={batches.cancelConflict}
        onConfirm={() => void batches.confirmConflict()}
      />
      <BatchResultModal
        result={batches.result}
        open={batches.resultOpen}
        reading={batches.submitting}
        onRecheck={() => void batches.recheck()}
        onRefresh={refresh}
        onClose={() => batches.setResultOpen(false)}
      />
      <UploadStageModal
        stage={uploads.stage}
        directory={path}
        submitting={uploads.submitting}
        canPickFolder
        onPickFiles={() => fileInput.current?.click()}
        onPickFolder={() => folderInput.current?.click()}
        onRemove={uploads.removeStaged}
        onClear={uploads.clearStage}
        onCancel={() => uploads.setStage(null)}
        onStart={() => void uploads.start()}
      />
      <UploadConflictModal
        state={uploads.dialog}
        submitting={uploads.submitting}
        onChoose={uploads.choose}
        onApplyRest={uploads.setApplyRest}
        onCancel={uploads.cancelDialog}
        onConfirm={() => void uploads.confirmDialog()}
      />
      <UploadProgressModal
        batch={uploads.activeBatch}
        onRefresh={refresh}
        onClose={() => uploads.setOpenId(null)}
      />
    </>
  );
}
