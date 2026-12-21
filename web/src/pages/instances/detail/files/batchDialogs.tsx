/**
 * 批量操作的弹窗：归档提示、冲突决策、执行结果、上传清单、上传冲突与上传进度。
 * 只负责呈现与收集输入；请求、决策与结果判断都在纯逻辑模块里。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Empty, Input, Modal, Progress, Radio, RadioGroup, Tag, Tooltip } from '@douyinfe/semi-ui';
import {
  IconClose,
  IconCopy,
  IconFile,
  IconFolder,
  IconInfoCircle,
  IconRefresh,
  IconUpload,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../../../components/InlineNotice';
import { copyWithNotice } from '../../../../lib/clipboard';
import {
  batchActionLabel,
  conflictKey,
  defaultExtractTargets,
  isTerminalStatus,
  outcomeMeta,
  outcomeRows,
  receiptMeta,
  resolveExtractTarget,
  undecidedConflicts,
  type BatchAction,
  type BatchConflict,
  type BatchItem,
  type BatchReceipt,
  type ConflictAction,
  type ConflictChoices,
  type DecisionAction,
} from './batchModel';
import { lateConflicts, previewOutcome } from './batchFlow';
import { formatFileSize, joinPath, type ArchiveFormat, type FileEntry } from './model';
import {
  describeItemProgress,
  uploadBatchHeadline,
  uploadBatchPhaseMeta,
  uploadBatchProgress,
  uploadBatchProgressText,
  uploadCounts,
  uploadItemMeta,
  type UploadBatch,
  type UploadItemProgress,
  type UploadTone,
} from './uploadFlow';
import {
  MAX_UPLOAD_FILES,
  undecidedUploadGroups,
  uploadGroupStatus,
  type UploadChoice,
  type UploadEntry,
  type UploadPlan,
} from './uploadModel';
import styles from './files.module.css';

const CREATE_FORMATS: ArchiveFormat[] = ['zip', '7z', 'tar', 'tar.gz'];
/** 清单与进度弹窗一次渲染的条目上限：超出部分按计数摘要给出 */
const STAGE_ROWS = 200;
const PROGRESS_ROWS = 300;

/* ---------- 压缩 / 解压 / 删除的提交前提示 ---------- */

export type BatchPrompt = { action: 'archive' | 'extract' | 'delete'; entries: FileEntry[]; hidden: number };
export interface BatchPromptValues {
  format?: ArchiveFormat;
  targets?: string[];
}

export function BatchPromptModal({
  prompt,
  directory,
  submitting,
  onCancel,
  onSubmit,
}: {
  prompt: BatchPrompt | null;
  directory: string;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (action: BatchPrompt['action'], values: BatchPromptValues) => void;
}) {
  const [format, setFormat] = useState<ArchiveFormat>('zip');
  const [targets, setTargets] = useState<string[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!prompt) return;
    setFormat('zip');
    setError('');
    setTargets(prompt.action === 'extract' ? prompt.entries.map(() => '') : []);
  }, [prompt]);

  const extractAutoNames = useMemo(
    () => (prompt?.action === 'extract' ? defaultExtractTargets(prompt.entries.map((entry) => entry.name)) : []),
    [prompt],
  );
  const targetErrors =
    prompt?.action === 'extract'
      ? prompt.entries.map((entry, index) => {
          const resolved = resolveExtractTarget(directory, targets[index] ?? '', extractAutoNames[index] ?? entry.name);
          return 'error' in resolved ? resolved.error : '';
        })
      : [];
  const invalidTarget = targetErrors.findIndex(Boolean);
  const title =
    prompt?.action === 'archive' ? '批量压缩' : prompt?.action === 'extract' ? '批量解压' : '确认批量删除';
  const submit = () => {
    if (!prompt) return;
    if (prompt.action === 'extract' && invalidTarget >= 0) {
      setError(`「${prompt.entries[invalidTarget]?.name ?? ''}」的解压目标无效：${targetErrors[invalidTarget]}`);
      return;
    }
    onSubmit(prompt.action, prompt.action === 'archive' ? { format } : prompt.action === 'extract' ? { targets } : {});
  };

  return (
    <Modal
      title={title}
      visible={prompt !== null}
      zIndex={1100}
      size="medium"
      maskClosable={false}
      closeOnEsc={!submitting}
      closable={!submitting}
      confirmLoading={submitting}
      cancelButtonProps={{ disabled: submitting }}
      okText={prompt?.action === 'delete' ? '删除' : prompt?.action === 'archive' ? '压缩' : '核对同名冲突'}
      okType={prompt?.action === 'delete' ? 'danger' : 'primary'}
      onCancel={() => {
        if (!submitting) onCancel();
      }}
      onOk={submit}
    >
      {prompt?.action === 'delete' ? (
        <>
          <p className={styles.modalText}>
            将删除以下 {prompt.entries.length} 项；目录连同其中内容一并删除。此操作不能撤销。
          </p>
          {prompt.hidden > 0 ? (
            <p className={styles.modalError} role="alert">
              其中 {prompt.hidden} 项被当前筛选隐藏，仍会被删除。
            </p>
          ) : null}
          <ul className={styles.entryList}>
            {prompt.entries.map((entry) => (
              <li key={entry.name} className={styles.entryRow}>
                <span className={styles.entryKind}>{entry.kind === 'directory' ? '目录' : '文件'}</span>
                <span className={`${styles.entryPath} ${styles.mono}`}>{joinPath(directory, entry.name)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {prompt?.action === 'archive' ? (
        <>
          <p className={styles.modalText}>每个条目各自生成一个压缩包，输出名称沿用「原名称.格式」。</p>
          <RadioGroup
            value={format}
            onChange={(event) => setFormat(event.target.value as ArchiveFormat)}
            aria-label="压缩格式"
          >
            {CREATE_FORMATS.map((value) => (
              <Radio key={value} value={value}>
                {value.toUpperCase()}
              </Radio>
            ))}
          </RadioGroup>
          <ul className={styles.entryList}>
            {prompt.entries.map((entry) => (
              <li key={entry.name} className={styles.entryRow}>
                <span className={styles.entryKind}>{entry.kind === 'directory' ? '目录' : '文件'}</span>
                <span className={`${styles.entryPath} ${styles.mono}`}>
                  {joinPath(directory, entry.name)} → {joinPath(directory, `${entry.name}.${format}`)}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {prompt?.action === 'extract' ? (
        <>
          <p className={styles.modalText}>
            按当前目录填写每个压缩包的目标目录：<span className={styles.mono}>./</span> 或 <span className={styles.mono}>.</span> 表示解压到当前目录，填写目录名或相对路径会直接解到该位置，不会自动再套一层目录；只有留空才按压缩包名自动新建目录。目标父目录需已存在；解压不会删除压缩包，已存在的同名条目会先由节点核对，不会直接覆盖。
          </p>
          <ul className={styles.entryList}>
            {prompt.entries.map((entry, index) => (
              <li key={entry.name} className={styles.entryRow}>
                <span className={`${styles.entryPath} ${styles.mono}`}>{entry.name}</span>
                <Input
                  size="small"
                  className={styles.targetInput}
                  value={targets[index] ?? ''}
                  aria-label={`${entry.name} 的解压目标目录（相对当前目录）`}
                  placeholder="留空：按压缩包名建目录；./ 或 .：当前目录"
                  showClear
                  onChange={(value) =>
                    setTargets((current) => current.map((item, position) => (position === index ? value : item)))
                  }
                />
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {error ? (
        <p className={styles.modalError} role="alert">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}

/* ---------- 同名冲突决策 ---------- */

export interface ConflictDialogState {
  action: ConflictAction;
  label: string;
  items: BatchItem[];
  conflicts: BatchConflict[];
  choices: ConflictChoices;
  /** 「对本批剩余冲突执行相同操作」，默认不勾选 */
  applyRest: boolean;
  scopeVersion: string;
  generation: number;
  /** 预检编号 */
  requestId: string;
  /** 发起时捕获的原目录，执行后只在原目录仍可见时刷新 */
  directory: string;
}

export function ConflictModal({
  state,
  submitting,
  onChoose,
  onApplyRest,
  onCancel,
  onConfirm,
}: {
  state: ConflictDialogState | null;
  submitting: boolean;
  onChoose: (conflict: BatchConflict, action: DecisionAction) => void;
  onApplyRest: (checked: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!state) return null;
  const undecided = undecidedConflicts(state.conflicts, state.choices).length;
  const replaceable = state.conflicts.filter((conflict) => conflict.canReplace).length;
  let replace = 0;
  let skip = 0;
  for (const conflict of state.conflicts) {
    const choice = state.choices[conflictKey(conflict)];
    if (choice === 'replace') replace += 1;
    else if (choice === 'skip') skip += 1;
  }
  const keep = state.items.length - state.conflicts.length;
  const hint =
    state.action === 'move'
      ? '默认不覆盖。跳过移动会保留源和目标；替换只覆盖节点核实过的同名目标。'
      : state.action === 'extract'
        ? '默认不覆盖。解压不会删除压缩包；跳过只保留已存在的同名条目。'
        : '默认不覆盖。替换只覆盖节点核实过的同名目标。';

  return (
    <Modal
      title={`${state.label}：发现同名冲突`}
      visible
      zIndex={1150}
      size="medium"
      maskClosable={false}
      closeOnEsc={!submitting}
      closable={!submitting}
      onCancel={() => {
        if (!submitting) onCancel();
      }}
      footer={
        <div className={styles.dialogFooter}>
          <Button disabled={submitting} onClick={onCancel}>
            取消
          </Button>
          <Button
            theme="solid"
            type="primary"
            loading={submitting}
            disabled={undecided > 0}
            onClick={onConfirm}
          >
            {undecided > 0 ? `还有 ${undecided} 项未决定` : `执行（替换 ${replace} 项，跳过 ${skip} 项）`}
          </Button>
        </div>
      }
    >
      <p className={styles.modalText}>
        节点核对出 {state.conflicts.length} 项同名冲突{keep > 0 ? `，另有 ${keep} 项无冲突将直接执行` : ''}。{hint}
      </p>
      <ul className={styles.entryList}>
        {state.conflicts.map((conflict) => {
          const key = conflictKey(conflict);
          const choice = state.choices[key];
          return (
            <li key={key} className={styles.conflictRow}>
              <div className={styles.conflictMain}>
                <span className={`${styles.entryPath} ${styles.mono}`}>{conflict.path}</span>
                {conflict.canReplace ? null : (
                  <Tag size="small" type="light" color="amber">
                    只能跳过
                  </Tag>
                )}
              </div>
              <RadioGroup
                type="button"
                buttonSize="small"
                value={choice ?? ''}
                onChange={(event) => onChoose(conflict, event.target.value as DecisionAction)}
                aria-label={`${conflict.path} 的处理方式`}
              >
                <Radio value="replace" disabled={!conflict.canReplace}>
                  替换
                </Radio>
                <Radio value="skip">跳过</Radio>
              </RadioGroup>
            </li>
          );
        })}
      </ul>
      <p className={styles.modalHint}>
        不能安全替换的条目（类型不兼容或节点无法核实，{state.conflicts.length - replaceable} 项）只能跳过。
      </p>
      <Checkbox
        checked={state.applyRest}
        disabled={submitting}
        onChange={(event) => onApplyRest(Boolean(event.target.checked))}
        aria-label="对本批剩余冲突执行相同操作"
      >
        对本批剩余冲突执行相同操作（仅作用于尚未决定且适用的冲突）
      </Checkbox>
    </Modal>
  );
}

/* ---------- 执行或预检结果 ---------- */

export interface BatchResultState {
  id: string;
  action: BatchAction;
  items: BatchItem[];
  receipt: BatchReceipt | null;
  /** 预检未放行：展示逐项预检结果，没有任何文件被改动 */
  preview: boolean;
  /** 发起时捕获的原目录、作用域与代次；后续导航不改变任务目标 */
  directory: string;
  scopeVersion: string;
  generation: number;
  /** 旧节点单项操作：回执只有整体状态，展示时补齐第 0 项结果 */
  legacy?: boolean;
}

export function BatchResultModal({
  result,
  open,
  reading,
  onRecheck,
  onRefresh,
  onClose,
}: {
  result: BatchResultState | null;
  open: boolean;
  reading: boolean;
  onRecheck: () => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  if (!result) return null;
  const running = !result.receipt || !isTerminalStatus(result.receipt.status);
  const rows = outcomeRows(
    result.items,
    result.receipt,
    running ? '节点仍在处理，结果尚未返回' : '逐项结果未返回，请按原编号核对',
  );
  const late = result.preview || running ? [] : lateConflicts(result.receipt);
  const meta = result.receipt ? receiptMeta(result.receipt.status) : { label: '结果未确认', tone: 'amber' as const };
  const text = result.receipt?.message ?? '';
  const label = batchActionLabel(result.action);
  const previewBlocked = result.preview && !running && result.receipt !== null && !previewOutcome(result.receipt).proceed;
  const title = result.preview
    ? running
      ? `批量${label}预检`
      : previewBlocked
        ? result.receipt?.status === 'needsReview'
          ? `批量${label}预检待核查`
          : `批量${label}预检未通过`
        : `批量${label}预检结果`
    : running
      ? `批量${label}进行中`
      : `批量${label}结果`;
  return (
    <Modal
      title={title}
      visible={open}
      zIndex={1160}
      size="medium"
      maskClosable={false}
      onCancel={onClose}
      footer={
        <div className={styles.dialogFooter}>
          <Button loading={reading} onClick={onRecheck}>
            按原编号核对
          </Button>
          <Button onClick={onRefresh}>刷新目录</Button>
          <Button theme="solid" type="primary" onClick={onClose}>
            {running ? '收起（任务继续）' : '关闭'}
          </Button>
        </div>
      }
    >
      <div className={styles.resultSummary} aria-live="polite">
        <span>
          原编号：<span className={styles.mono}>{result.id}</span>
        </span>
        <Tag size="small" type="light" color={meta.tone}>
          {meta.label}
        </Tag>
      </div>
      {running ? (
        <p className={styles.modalText}>
          {result.preview
            ? '预检已受理，节点正在核对同名冲突与可执行条件。可以收起本窗口继续浏览、筛选或刷新；预检完成前不会执行任何文件操作，也不会自动重复提交。'
            : result.receipt
              ? '操作已受理，节点正在执行。可以收起本窗口继续浏览、筛选或刷新；关闭文件窗口不会取消已受理的任务，也不会自动重新提交。'
              : '提交回执未确认，正在按原编号核对；不会重复提交，请勿另行发起相同操作。'}
        </p>
      ) : null}
      {text ? <p className={styles.modalText}>{text}</p> : null}
      {result.preview && !running ? (
        <p className={styles.modalText}>
          {result.receipt?.status === 'needsReview'
            ? '预检结果待核查，没有执行任何文件操作；请按原编号核对，不会自动重投，也不会自动进入执行。'
            : '预检未放行，没有执行任何文件操作。'}
        </p>
      ) : null}
      {!result.preview && !running && result.receipt?.status === 'needsReview' ? (
        <p className={styles.modalText}>节点暂未核实结果，已保留原编号；请按原编号核对，不会自动重投。</p>
      ) : null}
      {late.length > 0 ? (
        <p className={styles.modalError} role="alert">
          执行时节点新报告 {late.length} 项同名冲突，均未覆盖：{late.map((conflict) => conflict.path).join('、')}。请刷新目录核查后重新发起；不会自动重新提交。
        </p>
      ) : null}
      <ul className={styles.entryList}>
        {rows.map((row) => {
          const outcome = outcomeMeta(row.outcome);
          return (
            <li key={row.index} className={styles.resultRow}>
              <div className={styles.conflictMain}>
                <span className={`${styles.entryPath} ${styles.mono}`}>
                  {row.path}
                  {row.target === '' ? '' : ` → ${row.target}`}
                </span>
                <Tag size="small" type="light" color={outcome.tone}>
                  {outcome.label}
                </Tag>
              </div>
              {row.message ? <p className={styles.resultMessage}>{row.message}</p> : null}
            </li>
          );
        })}
      </ul>
      <p className={styles.modalHint}>
        {running
          ? '收起本窗口不会取消已受理的任务；任务继续在节点执行，可在任务中心或按原编号核对。'
          : '待核查或未完成的条目请按原编号核对，不会自动重发。关闭本窗口不会影响已提交的操作。'}
      </p>
    </Modal>
  );
}

/** 保留关闭过渡期的最后一份数据，确保 Semi Modal 完整播放退出动画后再清理内容 */
function useRetained<T>(value: T | null): [T | null, () => void] {
  const [snapshot, setSnapshot] = useState<T | null>(value);
  useEffect(() => {
    if (value !== null) {
      setSnapshot(value);
    }
  }, [value]);
  return [value ?? snapshot, () => setSnapshot(null)];
}

/** 可复制等宽编号胶囊：HTTP 下自动降级选中并给出状态提示 */
function CopyableIdChip({
  value,
  label,
}: {
  value: string;
  label: string;
}) {
  const codeRef = useRef<HTMLElement>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return (
    <>
      <code ref={codeRef} className={styles.idChip}>
        {value}
      </code>
      <Tooltip content={`复制${label}`} zIndex={1200}>
        <Button
          size="small"
          theme="borderless"
          type="tertiary"
          icon={<IconCopy size="small" />}
          aria-label={`复制${label}`}
          onClick={() => {
            void copyWithNotice(value, label, codeRef.current).then(setNotice);
          }}
        />
      </Tooltip>
      {notice ? (
        <span className={styles.copyNotice} role="status" aria-live="polite">
          {notice}
        </span>
      ) : null}
    </>
  );
}

/* ---------- 上传清单 ---------- */

export interface UploadStageState {
  entries: UploadEntry[];
  notes: string[];
}

export function UploadStageModal({
  stage,
  directory,
  submitting,
  canPickFolder,
  onPickFiles,
  onPickFolder,
  onRemove,
  onClear,
  onCancel,
  onStart,
}: {
  stage: UploadStageState | null;
  directory: string;
  submitting: boolean;
  canPickFolder: boolean;
  onPickFiles: () => void;
  onPickFolder: () => void;
  onRemove: (path: string) => void;
  onClear: () => void;
  onCancel: () => void;
  onStart: () => void;
}) {
  const [current, clearRetained] = useRetained(stage);
  const visible = stage !== null;
  if (!current) return null;
  const files = current.entries.filter((entry) => entry.kind === 'file').length;
  const directories = current.entries.length - files;
  const shown = current.entries.slice(0, STAGE_ROWS);

  return (
    <Modal
      title={
        <div className={styles.modalTitleRow}>
          <span>上传清单</span>
          <Tag size="small" type="light" color="blue">
            {files} 个文件 · {directories} 个目录
          </Tag>
        </div>
      }
      visible={visible}
      centered
      zIndex={1130}
      width="min(680px, 95vw)"
      maskClosable={false}
      closeOnEsc={!submitting}
      closable={!submitting}
      afterClose={clearRetained}
      onCancel={() => {
        if (!submitting) onCancel();
      }}
      footer={
        <div className={`${styles.dialogFooter} ${styles.dialogFooterSpread}`}>
          <div className={styles.dialogFooterActions} style={{ marginLeft: 0 }}>
            <Button disabled={submitting} icon={<IconUpload />} onClick={onPickFiles}>
              继续选择文件
            </Button>
            <Button disabled={submitting || !canPickFolder} icon={<IconFolder />} onClick={onPickFolder}>
              选择文件夹
            </Button>
            <Button disabled={submitting || current.entries.length === 0} onClick={onClear}>
              清空
            </Button>
          </div>
          <div className={styles.dialogFooterActions}>
            <Button
              theme="solid"
              type="primary"
              loading={submitting}
              disabled={current.entries.length === 0}
              onClick={onStart}
            >
              {submitting ? '正在核对同名冲突…' : `开始上传（${files} 个文件）`}
            </Button>
          </div>
        </div>
      }
    >
      <div className={styles.dialogBodyStack}>
        <div className={styles.uploadHeroCard}>
          <div className={styles.uploadProgressHead}>
            <div className={styles.uploadProgressTags}>
              <span className={styles.uploadProgressDetail}>
                目标目录：<span className={styles.mono}>{directory === '' ? '工作目录' : directory}</span>
              </span>
              <span className={styles.modalHint}>
                按真实目录层级合入；同名目录自动合并，同名文件将在上传前由节点逐项核对确认。
              </span>
            </div>
            <Tag size="small" type="light" color={files > MAX_UPLOAD_FILES ? 'amber' : 'grey'}>
              上限 {MAX_UPLOAD_FILES} 个文件
            </Tag>
          </div>
          <p className={styles.modalHint}>
            支持多次选择文件夹或一次拖入多个文件与目录加入同一份清单（目录不计入文件上限，超限时请先压缩再上传）。
          </p>
        </div>

        {current.notes.length > 0 ? (
          <InlineNotice
            type="warning"
            title="清单调整说明"
            description={
              <ul className={styles.noteList} role="status">
                {current.notes.map((note, index) => (
                  <li key={`${index}-${note}`}>{note}</li>
                ))}
              </ul>
            }
          />
        ) : null}

        {current.entries.length === 0 ? (
          <div className={styles.emptyBox}>
            <Empty
              title="上传清单为空"
              description="可点击下方按钮继续选择文件或文件夹，也可以直接拖入文件管理窗口。"
            />
          </div>
        ) : (
          <ul className={styles.entryList}>
            {shown.map((entry) => (
              <li key={entry.path} className={styles.entryRow}>
                <span
                  className={`${styles.entryIcon} ${entry.kind === 'directory' ? styles.entryIconFolder : ''}`}
                  aria-hidden="true"
                >
                  {entry.kind === 'directory' ? <IconFolder size="small" /> : <IconFile size="small" />}
                </span>
                <span className={`${styles.entryPath} ${styles.mono}`}>{entry.path}</span>
                <Tag size="small" type="light" color="grey">
                  {entry.kind === 'directory' ? '目录' : '文件'}
                </Tag>
                <Tooltip content="从清单移除" zIndex={1200}>
                  <Button
                    size="small"
                    theme="borderless"
                    type="tertiary"
                    icon={<IconClose size="small" />}
                    disabled={submitting}
                    aria-label={`从清单移除 ${entry.path}`}
                    onClick={() => onRemove(entry.path)}
                  />
                </Tooltip>
              </li>
            ))}
          </ul>
        )}

        {current.entries.length > shown.length ? (
          <p className={styles.modalHint}>
            清单共 {current.entries.length} 项，此处只显示前 {STAGE_ROWS} 项；上传时按全部条目处理。
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

/* ---------- 上传冲突决策 ---------- */

export interface UploadDialogState {
  plan: UploadPlan;
  choices: UploadChoice;
  applyRest: boolean;
  scopeVersion: string;
  generation: number;
  directory: string;
  /** 各预检批次的原编号 */
  requestIds: string[];
  /** 本次上传批次的原编号与写锁令牌；确认后沿用同一批次执行 */
  batchId: string;
  token: string;
}

export function UploadConflictModal({
  state,
  submitting,
  onChoose,
  onApplyRest,
  onCancel,
  onConfirm,
}: {
  state: UploadDialogState | null;
  submitting: boolean;
  onChoose: (path: string, action: DecisionAction) => void;
  onApplyRest: (checked: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const [current, clearRetained] = useRetained(state);
  const visible = state !== null;
  if (!current) return null;
  const { plan, choices } = current;
  const undecided = undecidedUploadGroups(plan, choices).length;
  const excluded = [...plan.excludedRoots.entries()];
  let replace = 0;
  let skip = 0;
  for (const group of plan.groups) {
    const status = uploadGroupStatus(plan, choices, group);
    if (status === 'replace') replace += 1;
    else if (status === 'skip' || status === 'inherited') skip += 1;
  }

  return (
    <Modal
      title={
        <div className={styles.modalTitleRow}>
          <span>上传：同名冲突核对</span>
          <Tag size="small" type="light" color={undecided > 0 ? 'amber' : 'green'}>
            {undecided > 0 ? `待决定 ${undecided} 项` : '已全部决定'}
          </Tag>
        </div>
      }
      visible={visible}
      centered
      zIndex={1150}
      width="min(700px, 95vw)"
      maskClosable={false}
      closeOnEsc={!submitting}
      closable={!submitting}
      afterClose={clearRetained}
      onCancel={() => {
        if (!submitting) onCancel();
      }}
      footer={
        <div className={styles.dialogFooter}>
          <Button disabled={submitting} onClick={onCancel}>
            取消
          </Button>
          <Button theme="solid" type="primary" loading={submitting} disabled={undecided > 0} onClick={onConfirm}>
            {undecided > 0 ? `还有 ${undecided} 项未决定` : `开始上传（替换 ${replace} 项，跳过 ${skip} 项）`}
          </Button>
        </div>
      }
    >
      <div className={styles.dialogBodyStack}>
        <div className={styles.uploadHeroCard}>
          <div className={styles.uploadProgressHead}>
            <div className={styles.uploadProgressTags}>
              <span className={styles.uploadProgressDetail}>节点核对出 {plan.groups.length} 处同名冲突</span>
              <span className={styles.modalHint}>
                替换只覆盖节点核实过的同名文件；跳过路径将连同其下级内容一并跳过；已有同名目录正常合并。
              </span>
            </div>
          </div>
          <div className={styles.uploadStatRow}>
            <span className={styles.uploadStatPill}>替换 {replace} 项</span>
            <span className={styles.uploadStatPill}>跳过 {skip} 项</span>
            {undecided > 0 ? (
              <span className={`${styles.uploadStatPill} ${styles.uploadStatPillWarn}`}>未决定 {undecided} 项</span>
            ) : (
              <span className={`${styles.uploadStatPill} ${styles.uploadStatPillSuccess}`}>冲突已全部确认</span>
            )}
          </div>
        </div>

        {excluded.length > 0 ? (
          <InlineNotice
            type="danger"
            title={`以下 ${excluded.length} 项及其下级内容无法核对，不会上传`}
            description={
              <ul className={styles.noteList} role="alert">
                {excluded.map(([path, reason]) => (
                  <li key={path}>
                    <span className={styles.mono}>{path}</span>：{reason}
                  </li>
                ))}
              </ul>
            }
          />
        ) : null}

        <ul className={styles.entryList}>
          {plan.groups.map((group) => {
            const status = uploadGroupStatus(plan, choices, group);
            return (
              <li key={group.path} className={styles.conflictRow}>
                <div className={styles.conflictMain}>
                  <span className={styles.entryIcon} aria-hidden="true">
                    <IconFile size="small" />
                  </span>
                  <span className={`${styles.entryPath} ${styles.mono}`}>{group.path}</span>
                  {group.canReplace ? null : (
                    <Tag size="small" type="light" color="amber">
                      只能跳过
                    </Tag>
                  )}
                  {status === 'inherited' ? (
                    <Tag size="small" type="light" color="grey">
                      随上级跳过
                    </Tag>
                  ) : null}
                </div>
                <RadioGroup
                  type="button"
                  buttonSize="small"
                  value={status === 'inherited' ? 'skip' : status === 'undecided' ? '' : status}
                  disabled={status === 'inherited'}
                  onChange={(event) => onChoose(group.path, event.target.value as DecisionAction)}
                  aria-label={`${group.path} 的处理方式`}
                >
                  <Radio value="replace" disabled={!group.canReplace}>
                    替换
                  </Radio>
                  <Radio value="skip">跳过</Radio>
                </RadioGroup>
              </li>
            );
          })}
        </ul>

        <div className={styles.applyRestBox}>
          <Checkbox
            checked={current.applyRest}
            disabled={submitting}
            onChange={(event) => onApplyRest(Boolean(event.target.checked))}
            aria-label="对本批剩余冲突执行相同操作"
          >
            对本批剩余冲突执行相同操作（仅作用于本次上传中尚未决定且适用的冲突）
          </Checkbox>
          <div className={styles.uploadProgressSubMeta}>
            <span>预检编号：</span>
            {current.requestIds.map((reqId) => (
              <code key={reqId} className={styles.idChip}>
                {reqId}
              </code>
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );
}

/* ---------- 上传进度与逐项结果 ---------- */

function progressStroke(mode: UploadItemProgress['mode'], tone: UploadTone): string {
  if (mode === 'issue' || tone === 'amber') return 'var(--semi-color-warning)';
  if (mode === 'failed' || tone === 'red') return 'var(--semi-color-danger)';
  if (mode === 'complete' || tone === 'green') return 'var(--semi-color-success)';
  return 'var(--semi-color-primary)';
}

/** 状态条里的上传批次入口：一次计算整批进度，收起后仍能看出阶段与进度并恢复查看 */
export function UploadBatchStatusChip({ batch, onOpen }: { batch: UploadBatch; onOpen: () => void }) {
  const progress = uploadBatchProgress(batch.items);
  const phase = uploadBatchPhaseMeta(batch);
  const determinate = progress.mode === 'determinate';
  const showBar = batch.phase === 'transferring' || (batch.phase === 'done' && progress.totalFiles > 0);
  const stroke =
    progress.mode === 'issue' || phase.tone === 'amber'
      ? 'var(--semi-color-warning)'
      : phase.tone === 'red'
        ? 'var(--semi-color-danger)'
        : phase.tone === 'green'
          ? 'var(--semi-color-success)'
          : 'var(--semi-color-primary)';
  return (
    <span className={styles.uploadChip}>
      <Button size="small" theme="light" onClick={onOpen}>
        {uploadBatchHeadline(batch)}
      </Button>
      {showBar ? (
        <Progress
          className={styles.uploadChipProgress}
          percent={determinate ? (progress.percent ?? 0) : 0}
          indeterminate={!determinate}
          stroke={stroke}
          showInfo={false}
          aria-label={`上传批次 ${batch.id} 的节点暂存写入进度`}
          aria-valuetext={uploadBatchProgressText(batch)}
        />
      ) : null}
    </span>
  );
}

type ProgressFilter = 'all' | 'issues' | 'active' | 'done';

export function UploadProgressModal({
  batch,
  onRefresh,
  onClose,
}: {
  batch: UploadBatch | null;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const [current, clearRetained] = useRetained(batch);
  const [filter, setFilter] = useState<ProgressFilter>('all');
  const visible = batch !== null;

  useEffect(() => {
    if (batch?.id) {
      setFilter('all');
    }
  }, [batch?.id]);

  if (!current) return null;

  const done = current.phase === 'done';
  const progress = uploadBatchProgress(current.items);
  const phase = uploadBatchPhaseMeta(current);
  const text = uploadBatchProgressText(current);
  const determinate = progress.mode === 'determinate' && progress.percent !== null;
  const stroke = progressStroke(progress.mode, phase.tone);
  const counts = progress.totalFiles;
  const itemCounts = uploadCounts(current.items);
  const issueCount = itemCounts.failed + itemCounts.needsReview + itemCounts.blocked;
  const activeCount = itemCounts.uploading + itemCounts.pending;

  // 需要人工核对或未完成的条目排在前面；其余只显示前 PROGRESS_ROWS 项
  const order: Record<string, number> = {
    needsReview: 0,
    failed: 1,
    blocked: 2,
    uploading: 3,
    pending: 4,
    skipped: 5,
    excluded: 6,
    completed: 7,
  };
  const sorted = [...current.items].sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9));
  const filtered = sorted.filter((item) => {
    if (filter === 'issues') return item.state === 'failed' || item.state === 'needsReview' || item.state === 'blocked';
    if (filter === 'active') return item.state === 'uploading' || item.state === 'pending';
    if (filter === 'done') return item.state === 'completed' || item.state === 'skipped' || item.state === 'excluded';
    return true;
  });
  const shown = filtered.slice(0, PROGRESS_ROWS);
  const showFilters = current.items.length > 3 && (issueCount > 0 || (activeCount > 0 && itemCounts.completed > 0));

  return (
    <Modal
      title={
        <div className={styles.modalTitleRow}>
          <span>{done ? '上传结果' : '上传进度'}</span>
          <Tag size="small" type="light" color={phase.tone}>
            {phase.label}
          </Tag>
        </div>
      }
      visible={visible}
      centered
      zIndex={1140}
      width="min(700px, 95vw)"
      maskClosable={false}
      afterClose={clearRetained}
      onCancel={onClose}
      footer={
        <div className={`${styles.dialogFooter} ${styles.dialogFooterSpread}`}>
          <span className={styles.dialogFooterMeta}>
            {done ? '可刷新目录确认已提交文件' : '收起后可在底部状态条重新打开查看'}
          </span>
          <div className={styles.dialogFooterActions}>
            <Button icon={<IconRefresh />} onClick={onRefresh}>
              刷新目录
            </Button>
            <Button theme="solid" type="primary" onClick={onClose}>
              {done ? '关闭' : '收起（上传继续）'}
            </Button>
          </div>
        </div>
      }
    >
      <div className={styles.dialogBodyStack}>
        <section className={styles.uploadHeroCard} aria-label="上传批次概览">
          <div className={styles.uploadProgressHead}>
            <div className={styles.uploadProgressTags}>
              <span className={styles.uploadProgressDetail}>
                {phase.detail || (done ? '上传批次已结束' : '正在处理上传批次')}
              </span>
              <div className={styles.uploadProgressSubMeta}>
                <span>目标目录</span>
                <code className={styles.idChip}>
                  {current.directory === '' ? '工作目录' : current.directory}
                </code>
              </div>
            </div>
            <span className={styles.uploadProgressPercent}>
              {determinate
                ? `${progress.percent}%`
                : progress.mode === 'issue'
                  ? '待核查'
                  : progress.mode === 'none' && done
                    ? '无传输'
                    : '计算中'}
            </span>
          </div>

          <Progress
            className={styles.uploadBatchProgress}
            size="large"
            percent={determinate ? (progress.percent ?? 0) : 0}
            indeterminate={!determinate}
            stroke={stroke}
            aria-label={`上传批次 ${current.id} 的节点暂存写入进度`}
            aria-valuetext={text}
          />

          <p className={styles.uploadProgressText} aria-live="polite">
            {text}
          </p>

          <div className={styles.uploadStatRow}>
            <span
              className={`${styles.uploadStatPill} ${
                counts > 0 && progress.confirmedFiles === counts ? styles.uploadStatPillSuccess : ''
              }`}
            >
              已确认 {progress.confirmedFiles} / {counts} 个文件
            </span>
            {itemCounts.failed > 0 ? (
              <span className={`${styles.uploadStatPill} ${styles.uploadStatPillDanger}`}>
                未完成 {itemCounts.failed} 项
              </span>
            ) : null}
            {itemCounts.needsReview > 0 ? (
              <span className={`${styles.uploadStatPill} ${styles.uploadStatPillWarn}`}>
                待核查 {itemCounts.needsReview} 项
              </span>
            ) : null}
            {itemCounts.skipped > 0 ? (
              <span className={styles.uploadStatPill}>跳过 {itemCounts.skipped} 项</span>
            ) : null}
            {itemCounts.excluded > 0 ? (
              <span className={styles.uploadStatPill}>未上传 {itemCounts.excluded} 项</span>
            ) : null}
            {itemCounts.blocked > 0 ? (
              <span className={`${styles.uploadStatPill} ${styles.uploadStatPillWarn}`}>
                未执行 {itemCounts.blocked} 项
              </span>
            ) : null}
          </div>

          <div className={styles.uploadMetaStrip}>
            <span>批次编号</span>
            <CopyableIdChip value={current.id} label="批次编号" />
          </div>
        </section>

        {current.message ? (
          <InlineNotice
            type={phase.tone === 'red' ? 'danger' : phase.tone === 'amber' ? 'warning' : 'info'}
            description={current.message}
          />
        ) : null}

        <div className={styles.uploadNoticeStrip}>
          <span className={styles.uploadNoticeIcon} aria-hidden="true">
            <IconInfoCircle size="small" />
          </span>
          <div className={styles.uploadNoticeLines}>
            <span>
              进度表示节点暂存写入量，不是浏览器发包进度；字节已齐仍需等待节点确认，只有节点确认提交成功并核对一致才显示完成。
            </span>
            <span>
              {done
                ? '上传已结束。待核查的条目请按票据编号核对，不会自动重传。'
                : '可收起本窗口继续使用文件管理；关闭文件窗口会停止后续文件，已开始的发送不会中止，已签票的文件只按原票据核对，不会重传。'}
            </span>
          </div>
        </div>

        <div className={styles.listSectionHead}>
          <div className={styles.listSectionTitle}>
            <span>文件核对明细</span>
            <Tag size="small" type="light" color="grey">
              {current.items.length}
            </Tag>
          </div>
          {showFilters ? (
            <div className={styles.filterPills} role="group" aria-label="按状态筛选明细">
              <Button
                size="small"
                theme={filter === 'all' ? 'light' : 'borderless'}
                type={filter === 'all' ? 'primary' : 'tertiary'}
                onClick={() => setFilter('all')}
              >
                全部 ({current.items.length})
              </Button>
              {issueCount > 0 ? (
                <Button
                  size="small"
                  theme={filter === 'issues' ? 'light' : 'borderless'}
                  type={filter === 'issues' ? 'warning' : 'tertiary'}
                  onClick={() => setFilter('issues')}
                >
                  异常/待核查 ({issueCount})
                </Button>
              ) : null}
              {activeCount > 0 ? (
                <Button
                  size="small"
                  theme={filter === 'active' ? 'light' : 'borderless'}
                  type={filter === 'active' ? 'primary' : 'tertiary'}
                  onClick={() => setFilter('active')}
                >
                  进行中 ({activeCount})
                </Button>
              ) : null}
              {itemCounts.completed > 0 ? (
                <Button
                  size="small"
                  theme={filter === 'done' ? 'light' : 'borderless'}
                  type={filter === 'done' ? 'primary' : 'tertiary'}
                  onClick={() => setFilter('done')}
                >
                  已结束 ({itemCounts.completed + itemCounts.skipped + itemCounts.excluded})
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>

        <ul className={`${styles.entryList} ${styles.progressList}`}>
          {shown.map((item) => {
            const meta = uploadItemMeta(item);
            const itemProgress = describeItemProgress(item);
            const messageToneClass =
              item.state === 'failed'
                ? styles.resultMessageDanger
                : item.state === 'needsReview' || item.state === 'blocked'
                  ? styles.resultMessageWarn
                  : '';
            return (
              <li key={item.path} className={styles.resultRow}>
                <div className={styles.conflictMain}>
                  <span
                    className={`${styles.entryIcon} ${item.kind === 'directory' ? styles.entryIconFolder : ''}`}
                    aria-hidden="true"
                  >
                    {item.kind === 'directory' ? <IconFolder size="small" /> : <IconFile size="small" />}
                  </span>
                  <span className={`${styles.entryPath} ${styles.mono}`}>{item.path}</span>
                  <Tag size="small" type="light" color={meta.tone}>
                    {meta.label}
                  </Tag>
                  {item.replace ? (
                    <Tag size="small" type="light" color="blue">
                      替换
                    </Tag>
                  ) : null}
                  {item.route === 'proxy' ? (
                    <Tag size="small" type="light" color="grey">
                      面板代理
                    </Tag>
                  ) : item.route === 'direct' ? (
                    <Tag size="small" type="light" color="grey">
                      节点直连
                    </Tag>
                  ) : null}
                </div>

                {itemProgress.mode !== 'none' && itemProgress.text ? (
                  <div className={styles.itemProgressRow}>
                    {itemProgress.showBar ? (
                      <Progress
                        className={styles.itemProgress}
                        percent={itemProgress.percent ?? 0}
                        indeterminate={itemProgress.percent === null}
                        stroke={progressStroke(itemProgress.mode, meta.tone)}
                        showInfo={false}
                        aria-label={`${item.path} 的节点暂存写入进度`}
                        aria-valuetext={itemProgress.text}
                      />
                    ) : null}
                    <span className={styles.itemProgressText}>{itemProgress.text}</span>
                  </div>
                ) : null}

                {item.message ? (
                  <p className={`${styles.resultMessage} ${messageToneClass}`}>{item.message}</p>
                ) : null}

                {item.ticketId ? (
                  <div className={styles.ticketStrip}>
                    <span>票据</span>
                    <CopyableIdChip value={item.ticketId} label="票据编号" />
                    {item.bytes !== undefined ? (
                      <span
                        title={
                          item.totalSize !== undefined
                            ? `节点已写入 ${item.bytes} B / 总量 ${item.totalSize} B`
                            : `节点已写入 ${item.bytes} B`
                        }
                      >
                        · 节点已写入 {formatFileSize(item.bytes)}
                        {item.totalSize !== undefined ? ` / ${formatFileSize(item.totalSize)}` : ''}
                      </span>
                    ) : item.totalSize !== undefined ? (
                      <span title={`节点报告总量 ${item.totalSize} B`}>· 总量 {formatFileSize(item.totalSize)}</span>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>

        {filtered.length > shown.length ? (
          <p className={styles.modalHint}>
            共 {filtered.length} 项，此处按「待核查、未完成、未执行」优先显示前 {PROGRESS_ROWS} 项；上方进度与摘要给出全部条目的字节和计数。
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
