import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  Button,
  Empty,
  Modal,
  Radio,
  RadioGroup,
  Skeleton,
  Space,
  Tabs,
  Tag,
  Toast,
  Typography,
} from '@douyinfe/semi-ui';
import {
  IconArrowLeft,
  IconCode,
  IconCopy,
  IconRefresh,
  IconSave,
  IconUndo,
} from '@douyinfe/semi-icons';
import type {
  GameConfigChange,
  GameConfigDocumentNode,
  GameConfigSaveInput,
  GameConfigSaveResult,
  GamePresetSummary,
} from '../../../api/gamePresets';
import { gameConfigsApi } from '../../../api/gamePresets';
import { ApiError } from '../../../api/http';
import { InlineNotice } from '../../../components/InlineNotice';
import { DocsGuideButton } from '../../../components/docsGuide/DocsGuideButton';
import { StatusDot } from '../../../components/StatusDot';
import type { NoticeTone } from '../../../lib/toastLevel';
import { messageOf } from '../../../lib/format';
import { copyText } from '../../../lib/clipboard';
import { useApiResource } from '../../../hooks/useApiResource';
import { useTheme } from '../../../theme/ThemeProvider';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../components/minecraftTheme/MinecraftThemeContext';
import { languageForPath, requestId as createRequestId } from '../detail/files/model';
import { FileTextEditor } from './FileTextEditor';
import { StructuredEditor } from './StructuredEditor';
import {
  applyFieldChange,
  buildGameConfigSave,
  collectDocumentChanges,
  configStatusMeta,
  describeSaveFailure,
  editableNodeCount,
  normalizeDocument,
  parserLabel,
  preferredEditorMode,
  presetLabel,
  presetSaveGate,
  rawEditable,
  rawViewable,
  readSaveResult,
  saveReceiptInFlight,
  saveRequestSignature,
  structuredViewable,
  textByteLength,
  validateDocumentChanges,
  MAX_CONFIG_TEXT_BYTES,
  type EditorMode,
  type NormalizedDocument,
} from './model';
import styles from './gameConfigs.module.css';

export interface GameConfigDialogProps {
  instanceId: string;
  instanceName: string;
  /** 实例详情里的预设摘要：读取列表失败或加载中时仍能显示当前绑定 */
  presetSummary?: GamePresetSummary;
  /** 实例详情里的预设 ID：用于核对本次读取到的预设是否仍是同一个 */
  instancePresetId?: string;
  /** 注册离页拦截回调，供实例详情切换视图或返回列表时提醒未保存改动 */
  leaveGuardRef?: MutableRefObject<((proceed: () => void) => void) | null>;
  /** 磁盘使用受限时仍可查看配置，但保存与 Ctrl/⌘+S 停用 */
  storageLocked?: boolean;
  onClose: () => void;
}

interface Notice {
  tone: NoticeTone;
  text: string;
}

type DiscardIntent =
  | { kind: 'file'; fileId: string }
  | { kind: 'mode'; mode: EditorMode }
  | { kind: 'leave'; proceed: () => void }
  | null;

function formatBytes(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes} B`;
}

/**
 * 实例「游戏配置」页内大表单视图：
 * - 顶部以 Semi Tabs 切换预设关联的各配置文件并标注文件状态；
 * - 主体提供 Semi Design 结构化大表单（字段说明为主、字段名称为次、控件对齐组件库）与原始文本编辑；
 * - 顶部工具栏与页面吸底操作栏均提供显眼的「保存配置」按钮，并支持 Ctrl/⌘+S；
 * - 保持完整的版本校验、UUID v4 请求编号、冲突拦截与只读回执核对语义。
 */
export function GameConfigDialog({
  instanceId,
  instanceName,
  presetSummary,
  instancePresetId,
  leaveGuardRef,
  storageLocked = false,
  onClose,
}: GameConfigDialogProps) {
  const { resolved } = useTheme();
  const mc = useMinecraftTheme();
  const load = useCallback(() => gameConfigsApi.list(instanceId), [instanceId]);
  const resource = useApiResource(load, instanceId);
  const data = resource.dataKey === instanceId ? resource.data : undefined;
  const files = data?.files ?? [];
  const preset = data?.preset;
  const presetName =
    preset !== undefined
      ? presetLabel(preset)
      : presetSummary !== undefined
        ? presetLabel(presetSummary)
        : '通用（未选择游戏预设）';

  const [selectedId, setSelectedId] = useState('');
  const [modeOverrides, setModeOverrides] = useState<Record<string, EditorMode>>({});
  const [rawText, setRawText] = useState('');
  const [structuredDoc, setStructuredDoc] = useState<NormalizedDocument | undefined>(undefined);
  /** 结构化改动：editId → 新值；只提交与原值不同的字段 */
  const [changed, setChanged] = useState<Record<string, string | boolean | null>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [saving, setSaving] = useState(false);
  /** 版本冲突或结果未确认后，必须先重新读取才能再次保存 */
  const [blocked, setBlocked] = useState(false);
  /** 结果未确认时保留的回执编号（后端回执 ID 与 requestId 相同），供只读核对 */
  const [blockedReceiptId, setBlockedReceiptId] = useState<string | null>(null);
  const [checkingReceipt, setCheckingReceipt] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pendingIntent, setPendingIntent] = useState<DiscardIntent>(null);
  /** 同一份内容与版本的重试沿用原请求编号 */
  const lastSaveRef = useRef<{ signature: string; requestId: string } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const reloadRef = useRef(resource.reload);
  reloadRef.current = resource.reload;

  /**
   * 写入已提交但节点尚未完成时，只读取同一个文件操作编号直到终态；
   * 不重发写入，needsReview 也重试需手动操作。
   */
  const followReceipt = useCallback(
    async (operationId: string): Promise<GameConfigSaveResult | undefined> => {
      for (let attempt = 0; attempt < 15; attempt += 1) {
        if (!mountedRef.current) {
          return undefined;
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 1200);
        });
        if (!mountedRef.current) {
          return undefined;
        }
        try {
          const next = await gameConfigsApi.operation(instanceId, operationId);
          if ((next?.id ?? '') !== '' && next.id !== operationId) {
            continue;
          }
          if (!saveReceiptInFlight(next)) {
            return next;
          }
        } catch {
          // 读取失败只影响本轮等待，不重发写入，也不据此判定成功
        }
      }
      return undefined;
    },
    [instanceId],
  );

  useEffect(() => {
    if (files.length === 0) {
      setSelectedId('');
      return;
    }
    setSelectedId((previous) =>
      files.some((file) => file.fileId === previous) ? previous : files[0].fileId,
    );
  }, [data, files]);

  const selectedFile = files.find((file) => file.fileId === selectedId);
  const fields = useMemo(
    () => preset?.files?.find((file) => file.id === selectedFile?.fileId)?.fields,
    [preset, selectedFile?.fileId],
  );
  const draftKey =
    selectedFile === undefined
      ? ''
      : `${selectedFile.fileId}|${selectedFile.revision ?? ''}|${selectedFile.scopeVersion ?? ''}`;

  // 读取结果或文件版本变化时重建草稿：旧版本的编辑内容不能带进新版本
  useEffect(() => {
    const file = files.find((item) => item.fileId === selectedId);
    setRawText(file?.text ?? '');
    setStructuredDoc(file === undefined ? undefined : normalizeDocument(file.document));
    setChanged({});
    setFieldErrors({});
    setSaveError(null);
    setBlocked(false);
    lastSaveRef.current = null;
    // 只按文件身份与版本重建；files/selectedId 由 draftKey 同步代表
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  const structured = selectedFile !== undefined && structuredViewable(selectedFile);
  const canRaw = selectedFile !== undefined && rawEditable(selectedFile);
  const visibleRaw = selectedFile !== undefined && rawViewable(selectedFile);
  const preferred = selectedFile === undefined ? undefined : preferredEditorMode(selectedFile);
  const override = selectedFile === undefined ? undefined : modeOverrides[selectedFile.fileId];
  // 文件状态或能力变化后，旧的编辑方式可能已不可用；按当前可用性收敛
  const mode =
    selectedFile === undefined
      ? undefined
      : override === 'structured' && structured
        ? 'structured'
        : override === 'raw' && canRaw
          ? 'raw'
          : preferred;
  const rawDirty =
    mode === 'raw' && selectedFile !== undefined && rawText !== (selectedFile.text ?? '');
  const changeCount = mode === 'structured' ? Object.keys(changed).length : 0;
  const dirty = rawDirty || changeCount > 0;

  useEffect(() => {
    if (leaveGuardRef === undefined) {
      return;
    }
    leaveGuardRef.current = (proceed: () => void) => {
      if (dirty) {
        setPendingIntent({ kind: 'leave', proceed });
        return;
      }
      proceed();
    };
    return () => {
      leaveGuardRef.current = null;
    };
  }, [dirty, leaveGuardRef]);

  const resetDraft = useCallback(() => {
    const file = files.find((item) => item.fileId === selectedId);
    setRawText(file?.text ?? '');
    setChanged({});
    setFieldErrors({});
    setSaveError(null);
    setBlocked(false);
    setBlockedReceiptId(null);
    lastSaveRef.current = null;
  }, [files, selectedId]);

  const hardReload = useCallback(() => {
    resetDraft();
    setNotice(null);
    setSaveError(null);
    setBlocked(false);
    reloadRef.current();
  }, [resetDraft]);

  const applyMode = (next: EditorMode) => {
    if (selectedFile === undefined) {
      return;
    }
    setModeOverrides((previous) => ({ ...previous, [selectedFile.fileId]: next }));
    resetDraft();
  };

  const requestMode = (next: EditorMode) => {
    if (next === mode) {
      return;
    }
    if (dirty) {
      setPendingIntent({ kind: 'mode', mode: next });
      return;
    }
    applyMode(next);
  };

  const requestFile = (fileId: string) => {
    if (fileId === selectedId || saving) {
      return;
    }
    if (dirty) {
      setPendingIntent({ kind: 'file', fileId });
      return;
    }
    setSelectedId(fileId);
  };

  const requestReload = () => {
    if (dirty) {
      setNotice({ tone: 'warning', text: '当前有未保存的修改；请先保存或点「放弃修改」后再重新读取。' });
      return;
    }
    hardReload();
  };

  const requestClose = () => {
    if (dirty) {
      setPendingIntent({ kind: 'leave', proceed: onClose });
      return;
    }
    onClose();
  };

  const confirmIntent = () => {
    const intent = pendingIntent;
    setPendingIntent(null);
    if (intent === null) {
      return;
    }
    if (intent.kind === 'leave') {
      intent.proceed();
      return;
    }
    if (intent.kind === 'mode') {
      applyMode(intent.mode);
      return;
    }
    setSelectedId(intent.fileId);
  };

  const gate = presetSaveGate({
    instancePresetId: instancePresetId ?? presetSummary?.id,
    loadedPresetId: preset?.id,
    presetRevision: preset?.revision,
  });
  const instancePresetText = (instancePresetId ?? presetSummary?.id ?? '').trim();

  const statusMeta = selectedFile === undefined ? undefined : configStatusMeta(selectedFile.status);
  const versionMissing =
    selectedFile !== undefined &&
    ((selectedFile.scopeVersion ?? '') === '' || (selectedFile.revision ?? '') === '');
  const rawBytes = textByteLength(mode === 'raw' ? rawText : (selectedFile?.text ?? ''));
  const editorKey =
    selectedFile === undefined
      ? ''
      : `${selectedFile.fileId}:${selectedFile.revision ?? ''}:${selectedFile.scopeVersion ?? ''}:${mode ?? 'none'}`;
  const structuredNodes: GameConfigDocumentNode[] = structuredDoc?.nodes ?? [];
  const editableFields = editableNodeCount(structuredNodes);
  const blockedReason = !data
    ? ''
    : storageLocked
      ? '磁盘使用受限，当前仅可查看配置，不能保存修改。'
      : gate.blocked
      ? gate.reason
      : blocked
        ? '保存已停止：请先「重新读取」取得新版本后再修改。'
        : selectedFile === undefined
          ? ''
          : mode === undefined
            ? statusMeta?.description ?? '当前文件状态不支持保存。'
            : versionMissing
              ? '读取结果缺少文件版本信息，请重新读取。'
              : mode === 'structured' && editableFields === 0
                ? '当前文档没有可编辑的结构化字段，可切换至「原始文本」编辑。'
                : '';
  const canSave =
    selectedFile !== undefined &&
    mode !== undefined &&
    dirty &&
    !saving &&
    !blocked &&
    blockedReason === '';

  const save = useCallback(async () => {
    if (
      selectedFile === undefined ||
      mode === undefined ||
      saving ||
      blocked ||
      !dirty ||
      gate.blocked ||
      storageLocked
    ) {
      return;
    }
    setSaveError(null);
    setNotice(null);

    const nodes = structuredDoc?.nodes ?? [];
    let draft: { mode: 'raw'; text: string } | { mode: 'structured'; changes: GameConfigChange[] };
    if (mode === 'raw') {
      draft = { mode: 'raw', text: rawText };
    } else {
      const changeErrors = validateDocumentChanges(nodes, changed, fields, selectedFile.parser);
      if (Object.keys(changeErrors).length > 0) {
        setFieldErrors(changeErrors);
        setSaveError('有字段的值不符合类型或范围要求，请修正标红项后再保存。');
        return;
      }
      draft = { mode: 'structured', changes: collectDocumentChanges(nodes, changed) };
      if (draft.changes.length === 0) {
        setSaveError('没有需要保存的字段修改。');
        return;
      }
    }
    setFieldErrors({});

    const fresh = createRequestId();
    const attempt = buildGameConfigSave(selectedFile, draft, {
      requestId: fresh,
      presetId: instancePresetText,
      presetRevision: preset?.revision ?? 0,
    });
    if (!attempt.ok) {
      setSaveError(Object.values(attempt.errors)[0] ?? '当前没有可提交的修改。');
      return;
    }
    const rest: Omit<GameConfigSaveInput, 'requestId'> = {
      presetId: attempt.body.presetId,
      presetRevision: attempt.body.presetRevision,
      scopeVersion: attempt.body.scopeVersion,
      revision: attempt.body.revision,
      ...(attempt.body.text === undefined ? {} : { text: attempt.body.text }),
      ...(attempt.body.changes === undefined ? {} : { changes: attempt.body.changes }),
    };
    const signature = saveRequestSignature(selectedFile.fileId, rest);
    const reused = lastSaveRef.current;
    const body: GameConfigSaveInput =
      reused !== null && reused.signature === signature
        ? { ...attempt.body, requestId: reused.requestId }
        : attempt.body;
    lastSaveRef.current = { signature, requestId: body.requestId };

    setSaving(true);
    try {
      let result = await gameConfigsApi.save(instanceId, selectedFile.fileId, body);
      if (result !== undefined && saveReceiptInFlight(result) && (result.id ?? '') !== '') {
        // 已受理但未完成：只按同一操作编号继续读取，不重发写入
        const followed = await followReceipt(result.id as string);
        if (followed !== undefined) {
          result = followed;
        } else if (!mountedRef.current) {
          return;
        }
      }
      const outcome = readSaveResult(result);
      if (outcome.kind === 'saved') {
        lastSaveRef.current = null;
        setChanged({});
        setFieldErrors({});
        setBlockedReceiptId(null);
        Toast.success({ content: `已保存「${selectedFile.path}」`, duration: 3 });
        setNotice({
          tone: 'success',
          text: `已保存「${selectedFile.path}」：${outcome.label}。${outcome.message}`,
        });
        // 回执不含新版本：必须重新读取才能拿到当前 revision 与内容
        reloadRef.current();
        return;
      }
      setBlocked(true);
      setBlockedReceiptId((result?.id ?? '').trim() === '' ? null : String(result?.id));
      setNotice({
        tone: outcome.kind === 'conflict' ? 'warning' : 'danger',
        text: `${outcome.label}：${outcome.message}`,
      });
    } catch (error: unknown) {
      const meta =
        error instanceof ApiError
          ? describeSaveFailure(error.status, error.reason)
          : {
              kind: 'unknown' as const,
              label: '结果未确认',
              message: `保存请求未完成：${messageOf(error)}。请重新读取后核对。`,
            };
      if (meta.kind !== 'failed' && meta.kind !== 'missing') {
        setBlocked(true);
      }
      // 网络失败/超时：回执 ID 就是 requestId，允许之后按它只读核对；重发需手动操作
      setBlockedReceiptId(meta.kind === 'unknown' ? body.requestId : null);
      setSaveError(
        `${meta.label}：${meta.message}${lastSaveRef.current === null ? '' : `（请求编号 ${body.requestId}：可先按此编号核对，界面重发需手动操作）`}`,
      );
    } finally {
      setSaving(false);
    }
  }, [
    blocked,
    changed,
    dirty,
    fields,
    followReceipt,
    gate.blocked,
    instanceId,
    instancePresetText,
    mode,
    preset?.revision,
    rawText,
    saving,
    selectedFile,
    storageLocked,
    structuredDoc?.nodes,
  ]);

  // Ctrl+S / ⌘+S 快捷保存
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (canSave) {
          void save();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canSave, save]);

  /** 只读核对原回执：网络失败后仍可按同一 requestId 查到终态，不重发写入 */
  const checkReceipt = async () => {
    const receiptId = blockedReceiptId;
    if (receiptId === null || checkingReceipt || saving) {
      return;
    }
    setCheckingReceipt(true);
    setSaveError(null);
    try {
      const receipt = await gameConfigsApi.operation(instanceId, receiptId);
      const outcome = readSaveResult(receipt);
      if (outcome.kind === 'saved') {
        lastSaveRef.current = null;
        setChanged({});
        setFieldErrors({});
        setBlocked(false);
        setBlockedReceiptId(null);
        Toast.success({ content: '已核对：上一次配置保存已生效', duration: 3 });
        setNotice({ tone: 'success', text: `按回执编号 ${receiptId} 核对：${outcome.message}` });
        reloadRef.current();
        return;
      }
      setNotice({
        tone: outcome.kind === 'conflict' ? 'warning' : 'danger',
        text: `${outcome.label}：${outcome.message}`,
      });
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status === 404) {
        setSaveError(
          `按回执编号 ${receiptId} 没有找到记录：写入可能没有到达面板。请重新读取文件核对后再决定是否保存；界面重发需手动操作。`,
        );
      } else {
        setSaveError(`核对回执失败：${messageOf(error)}。可以稍后再核对；界面重发需手动操作写入。`);
      }
    } finally {
      setCheckingReceipt(false);
    }
  };

  const handleCopy = async () => {
    const text = mode === 'raw' ? rawText : (selectedFile?.text ?? '');
    if (text === '') {
      setNotice({ tone: 'info', text: '当前没有可复制的文本。' });
      return;
    }
    const outcome = await copyText(text);
    setNotice(
      outcome === 'copied'
        ? { tone: 'success', text: '已复制当前配置文件文本。' }
        : {
            tone: 'warning',
            text: '浏览器未允许自动复制；请切换到「原始文本」选中后按 Ctrl+C（macOS 为 ⌘C）复制。',
          },
    );
  };

  const fileTabs = useMemo(
    () =>
      files.map((file) => {
        const meta = configStatusMeta(file.status);
        const isCurrentDirty = file.fileId === selectedId && dirty;
        return {
          itemKey: file.fileId,
          tab: (
            <span
              className={`${styles.fileTabLabel} ${file.status !== 'present' ? styles.fileTabMuted : ''}`}
            >
              <StatusDot tone={meta.tone} />
              <span className={styles.fileTabPath}>{file.path}</span>
              {file.status !== 'present' ? (
                <Tag size="small" type="light" color={meta.tone}>
                  {meta.label}
                </Tag>
              ) : null}
              {isCurrentDirty ? (
                <Tag size="small" type="light" color="amber">
                  未保存
                </Tag>
              ) : null}
            </span>
          ),
        };
      }),
    [dirty, files, selectedId],
  );

  const handleStructuredChange = useCallback(
    (
      editId: string,
      value: string | boolean | null,
      originalValue: string | boolean | null | undefined,
    ) => {
      setChanged((previous) => applyFieldChange(previous, editId, value, originalValue));
      setFieldErrors((previous) => {
        if (!(editId in previous)) {
          return previous;
        }
        const rest = { ...previous };
        delete rest[editId];
        return rest;
      });
    },
    [],
  );

  const handleStructuredRevert = useCallback((editId: string) => {
    setChanged((previous) => {
      if (!(editId in previous)) {
        return previous;
      }
      const rest = { ...previous };
      delete rest[editId];
      return rest;
    });
    setFieldErrors((previous) => {
      if (!(editId in previous)) {
        return previous;
      }
      const rest = { ...previous };
      delete rest[editId];
      return rest;
    });
  }, []);

  return (
    <section
      className={joinClassNames(styles.pageCard, mc.active && styles.mc)}
      aria-label={`游戏配置：${instanceName}`}
    >
      <header className={styles.pageHead}>
        <div className={styles.pageHeadIdentity}>
          <div className={styles.pageTitleRow}>
            <span className={styles.pageTitleIcon} aria-hidden="true">
              <IconCode />
            </span>
            <Typography.Title heading={5} component="h2" className={styles.pageTitle}>
              游戏配置文件
            </Typography.Title>
            <DocsGuideButton articleId="game-config" variant="pill" />
            <Tag size="small" type="light" color="blue">
              {presetName}
            </Tag>
            {preset?.archived === true ? (
              <Tag size="small" type="light" color="grey">
                已归档
              </Tag>
            ) : null}
            {preset?.revision === undefined ? null : (
              <Tag size="small" type="ghost" color="grey">
                预设 v{preset.revision}
              </Tag>
            )}
            {dirty ? (
              <Tag size="small" type="light" color="amber">
                有未保存修改
              </Tag>
            ) : null}
          </div>
          <Typography.Text type="tertiary" size="small" className={styles.pageSub}>
            共 {files.length} 个关联配置文件 · 仅修改实例工作目录内的文件，需手动创建缺失文件
          </Typography.Text>
        </div>

        <Space wrap spacing={8} className={styles.pageHeadActions}>
          <Button
            icon={<IconArrowLeft />}
            disabled={saving}
            onClick={requestClose}
          >
            返回控制台
          </Button>
          <Button
            icon={<IconRefresh />}
            loading={resource.phase === 'loading'}
            disabled={saving}
            onClick={requestReload}
          >
            重新读取
          </Button>
          <Button
            theme="solid"
            type="primary"
            icon={<IconSave />}
            loading={saving}
            disabled={!canSave}
            onClick={() => void save()}
          >
            保存配置
          </Button>
        </Space>
      </header>

      {storageLocked ? (
        <div className={styles.sectionPad}>
          <InlineNotice
            type="warning"
            title="磁盘使用受限"
            description="当前仅可查看游戏配置，不能保存修改或使用 Ctrl+S。可删除文件释放空间，或由超级管理员调整磁盘配额。"
          />
        </div>
      ) : null}

      {resource.error === undefined ? null : (
        <div className={styles.sectionPad}>
          <InlineNotice
            type="danger"
            title="读取游戏配置失败"
            description={`${resource.error}${data === undefined ? '；没有可显示的文件状态。' : '；下方仍是上一次成功读取的结果。'}可以重试读取。`}
          />
          <div className={styles.retryRow}>
            <Button size="small" icon={<IconRefresh />} onClick={requestReload}>
              重试读取
            </Button>
          </div>
        </div>
      )}

      {data === undefined && resource.error === undefined ? (
        <div className={styles.sectionPad} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={8} />} loading />
        </div>
      ) : data === undefined ? null : data.preset === undefined && files.length === 0 ? (
        <div className={styles.sectionPad}>
          <Empty
            title="该实例没有可用的游戏预设"
            description="实例没有绑定预设，或预设定义已不可解析。仍可在「文件管理」中手动处理工作目录里的文件。"
          />
        </div>
      ) : files.length === 0 ? (
        <div className={styles.sectionPad}>
          <Empty
            title="该预设没有声明配置文件"
            description="可前往「编辑实例」更换游戏预设，或在「文件管理」中手动编辑配置文件。"
          />
        </div>
      ) : (
        <>
          <div className={styles.fileTabsBar}>
            <Tabs
              type="card"
              collapsible="auto"
              activeKey={selectedId}
              tabList={fileTabs}
              onChange={(key) => requestFile(key)}
              contentStyle={{ display: 'none' }}
              tabPaneMotion={false}
            />
          </div>

          {selectedFile === undefined ? (
            <div className={styles.sectionPad}>
              <Empty title="请选择一个配置文件" />
            </div>
          ) : (
            <>
              <div className={styles.fileSummaryBar}>
                <div className={styles.fileSummaryInfo}>
                  <div className={styles.fileSummaryTitleRow}>
                    <code className={styles.fileSummaryPath}>{selectedFile.path}</code>
                    <Tag size="small" type="light" color={statusMeta?.tone ?? 'grey'}>
                      {statusMeta?.label ?? '未返回状态'}
                    </Tag>
                    <Tag size="small" type="ghost" color="grey">
                      {parserLabel(selectedFile.parser)}
                    </Tag>
                    {selectedFile.revision === undefined || selectedFile.revision === '' ? null : (
                      <Typography.Text type="tertiary" size="small" className={styles.mono}>
                        版本 {selectedFile.revision}
                      </Typography.Text>
                    )}
                  </div>
                  {selectedFile.description === undefined || selectedFile.description === '' ? null : (
                    <Typography.Text type="secondary" size="small" className={styles.fileSummaryDesc}>
                      {selectedFile.description}
                    </Typography.Text>
                  )}
                </div>

                <div className={styles.fileSummaryTools}>
                  <RadioGroup
                    type="button"
                    buttonSize="middle"
                    value={mode ?? ''}
                    disabled={saving}
                    aria-label="编辑方式"
                    onChange={(event) => {
                      const next = event.target.value;
                      if (next === 'structured' || next === 'raw') {
                        requestMode(next);
                      }
                    }}
                  >
                    <Radio value="structured" disabled={!structured}>
                      表单编辑
                    </Radio>
                    <Radio value="raw" disabled={!canRaw}>
                      原始文本
                    </Radio>
                  </RadioGroup>
                </div>
              </div>

              <div className={styles.formBody}>
                <div className={styles.noticeStack}>
                  {selectedFile.status === 'present' ? null : (
                    <InlineNotice
                      type={
                        statusMeta?.tone === 'red'
                          ? 'danger'
                          : selectedFile.status === 'missing'
                            ? 'info'
                            : 'warning'
                      }
                      title={`${statusMeta?.label ?? '未识别状态'}：${selectedFile.path}`}
                      description={
                        selectedFile.message && selectedFile.message.trim() !== ''
                          ? `${selectedFile.message}。${statusMeta?.description ?? ''}`
                          : statusMeta?.description ?? '未识别的文件状态；不提供保存。'
                      }
                    />
                  )}
                  {selectedFile.status === 'present' && !structured && canRaw ? (
                    <InlineNotice
                      type="info"
                      description="当前文件未提供结构化解析结果，已自动切换为原始文本编辑。"
                    />
                  ) : null}
                  {notice === null ? null : (
                    <InlineNotice
                      type={notice.tone}
                      description={notice.text}
                      onClose={() => setNotice(null)}
                    />
                  )}
                  {saveError === null ? null : (
                    <InlineNotice type="danger" title="保存未完成" description={saveError} />
                  )}
                  {blocked ? (
                    <InlineNotice
                      type="warning"
                      description={`已停止继续保存。请点击「重新读取」获取最新文件版本后再修改；面板不会覆盖新版本，也重试需手动操作。${blockedReceiptId === null ? '' : `如需确认上一次写入，可按回执编号 ${blockedReceiptId} 只读核对。`}`}
                    />
                  ) : null}
                  {data !== undefined && gate.blocked ? (
                    <InlineNotice type="warning" title="当前不能保存" description={gate.reason} />
                  ) : null}
                </div>

                {mode === 'structured' ? (
                  <StructuredEditor
                    key={editorKey}
                    nodes={structuredNodes}
                    fields={fields}
                    parser={selectedFile.parser}
                    changed={changed}
                    errors={fieldErrors}
                    disabled={saving || blocked}
                    onChange={handleStructuredChange}
                    onRevert={handleStructuredRevert}
                  />
                ) : mode === 'raw' ? (
                  <FileTextEditor
                    key={editorKey}
                    initialText={rawText}
                    dark={resolved === 'dark'}
                    language={languageForPath(selectedFile.path)}
                    readOnly={saving || blocked}
                    onChange={(text) => setRawText(text)}
                  />
                ) : visibleRaw ? (
                  <div className={styles.emptyDoc}>
                    <Typography.Text type="secondary" size="small">
                      当前状态不提供保存；以下仅展示读取到的原始内容，便于核对。
                    </Typography.Text>
                    <FileTextEditor
                      key={`${editorKey}:readonly`}
                      initialText={selectedFile.text ?? ''}
                      dark={resolved === 'dark'}
                      language={languageForPath(selectedFile.path)}
                      readOnly
                      onChange={() => undefined}
                    />
                  </div>
                ) : (
                  <Empty
                    className={styles.emptyBlock}
                    title="暂无可编辑的文件内容"
                    description={statusMeta?.description ?? '请先确认文件是否存在于实例工作目录内。'}
                  />
                )}
              </div>

              <footer className={styles.stickyActionBar} aria-label="配置保存操作栏">
                <div className={styles.actionBarStatus}>
                  {mode === 'structured' ? (
                    changeCount > 0 ? (
                      <>
                        <Tag size="small" type="light" color="amber">
                          已修改 {changeCount} 项
                        </Tag>
                        <Typography.Text type="secondary" size="small">
                          保存时将保留文件原有注释、排序与格式
                        </Typography.Text>
                      </>
                    ) : (
                      <Typography.Text type="tertiary" size="small">
                        修改任意配置项后点击右侧「保存配置」（支持 Ctrl+S）
                      </Typography.Text>
                    )
                  ) : mode === 'raw' ? (
                    <>
                      <Typography.Text type="secondary" size="small" className={styles.mono}>
                        {formatBytes(rawBytes)} / {formatBytes(MAX_CONFIG_TEXT_BYTES)}
                      </Typography.Text>
                      {dirty ? (
                        <Tag size="small" type="light" color="amber">
                          有未保存修改
                        </Tag>
                      ) : null}
                    </>
                  ) : null}
                  {blockedReason === '' ? null : (
                    <Typography.Text type="warning" size="small">
                      {blockedReason}
                    </Typography.Text>
                  )}
                </div>

                <Space wrap spacing={8} className={styles.actionBarButtons}>
                  {blockedReceiptId === null ? null : (
                    <Button
                      loading={checkingReceipt}
                      disabled={saving || checkingReceipt}
                      onClick={() => void checkReceipt()}
                    >
                      按编号核对回执
                    </Button>
                  )}
                  <Button
                    icon={<IconCopy />}
                    disabled={saving || (mode !== 'raw' && (selectedFile.text ?? '') === '')}
                    onClick={() => void handleCopy()}
                  >
                    复制原文
                  </Button>
                  <Button
                    icon={<IconUndo />}
                    disabled={!dirty || saving}
                    onClick={() => {
                      resetDraft();
                      setNotice({ tone: 'info', text: '已放弃本次未保存的修改。' });
                    }}
                  >
                    放弃修改
                  </Button>
                  <Button
                    theme="solid"
                    type="primary"
                    icon={<IconSave />}
                    loading={saving}
                    disabled={!canSave}
                    onClick={() => void save()}
                  >
                    保存配置
                  </Button>
                </Space>
              </footer>
            </>
          )}
        </>
      )}

      <Modal
        title="放弃未保存的修改？"
        visible={pendingIntent !== null}
        className={mc.active ? mc.modalClass : undefined}
        width={460}
        maskClosable={false}
        onCancel={() => setPendingIntent(null)}
        onOk={confirmIntent}
        okText="放弃修改并继续"
        okType="danger"
        cancelText="返回编辑"
      >
        <Typography.Paragraph>
          当前配置文件还有未保存的修改。继续后这些改动会丢失，已保存的文件内容不受影响。如需保留请先点击「保存配置」。
        </Typography.Paragraph>
      </Modal>
    </section>
  );
}
