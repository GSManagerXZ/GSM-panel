import { trackRequestProgress } from '../../../../lib/requestProgress';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Button,
  Card,
  Empty,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Progress,
  Select,
  Skeleton,
  TabPane,
  Tabs,
  Tag,
} from '@douyinfe/semi-ui';
import type { TagColor } from '@douyinfe/semi-ui/lib/es/tag';
import {
  IconArchive,
  IconClock,
  IconDelete,
  IconDownload,
  IconEdit,
  IconRefresh,
  IconSync,
  IconUpload,
} from '@douyinfe/semi-icons';
import { requestJson } from '../../../../api/http';
import { instancePath } from '../../../../api/instances';
import { messageOf } from '../../../../lib/format';
import { createRequestId } from '../../model';
import { instanceDetailApi } from '../api';
import { fileApi } from '../files/api';
import { resolveTransferUrl, transferUploadInit } from '../files/model';
import { backupOptions, nextRetirement, orphanHint } from './model';
import { InlineNotice } from '../../../../components/InlineNotice';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../../components/minecraftTheme/MinecraftThemeContext';
import styles from './saves.module.css';

type Limit = { version: number; maxBackups: number; override: number | null; used: number };
type Save = {
  id: string;
  version: number;
  name: string;
  note: string;
  source: string;
  state: string;
  createdAt: string;
  originalLevel: string;
  sizeBytes: number;
};
type Catalog = {
  current: { levelName: string; levelProblem: string };
  activeOriginId: string;
  activeLevel: string;
  limit: Limit;
  items: Save[];
  orphanSaveIds?: string[];
};
type Operation = {
  operationId: string;
  own?: boolean;
  transferId?: string;
  backupResult?: string;
  kind: string;
  phase: string;
  status: string;
  message?: string;
  resume?: string;
};
type Preview = {
  levelName: string;
  layout: string;
  createGuard: boolean;
  replaceGuardSaveId: string;
  previewToken: string;
};
type Ticket = { id: string; url: string };

const sources: Record<string, string> = {
  manual: '手动备份',
  scheduled: '定时备份',
  import: '导入',
  switchGuard: '切换保护',
};

const sourceColors: Record<string, TagColor> = {
  manual: 'blue',
  scheduled: 'cyan',
  import: 'violet',
  switchGuard: 'amber',
};

const labels: Record<string, string> = {
  backup: '备份',
  import: '导入',
  export: '导出',
  activate: '切换',
  delete: '删除',
  queued: '排队中',
  running: '进行中',
  waiting: '等待节点',
  poll: '核对节点任务',
  start: '复开中',
  stop: '停服中',
  packing: '打包中',
  rotate: '回收旧备份',
  resume: '等待复开',
  cleanup: '等待清理',
  expired: '已过期',
  expire: '正在回收临时包',
  recover: '恢复中',
  upload: '等待上传',
  needsReview: '待核查',
  succeeded: '成功',
  failed: '失败',
  canceled: '已取消',
  ready: '可用',
  retiring: '待回收',
  missing: '缺失',
  corrupt: '异常',
};

function saveStateColor(state: string): TagColor {
  if (state === 'ready') return 'green';
  if (state === 'retiring') return 'amber';
  if (state === 'missing' || state === 'corrupt') return 'red';
  return 'grey';
}

function opStatusColor(op: Operation): TagColor {
  if (op.status === 'succeeded' || op.phase === 'succeeded') return 'green';
  if (op.status === 'failed' || op.phase === 'failed') return 'red';
  if (op.status === 'needsReview' || op.phase === 'needsReview' || op.phase === 'expired') return 'amber';
  if (op.status === 'canceled' || op.phase === 'canceled') return 'grey';
  return 'blue';
}

const send = <T,>(path: string, body?: unknown, method = 'POST') =>
  requestJson<T>(path, { method, body: JSON.stringify(body) });

/** 隐藏原生文件控件，用标准 Semi Button 触发 .zip 选择 */
function ZipUploadButton({
  disabled,
  size,
  children,
  onPick,
}: {
  disabled: boolean;
  size?: 'small' | 'default' | 'large';
  children: ReactNode;
  onPick: (file: File) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={inputRef}
        className={styles.hiddenFileInput}
        disabled={disabled}
        type="file"
        accept=".zip"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) onPick(file);
        }}
      />
      <Button
        size={size}
        icon={<IconUpload />}
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      >
        {children}
      </Button>
    </>
  );
}

export function BackupLimitCard({ id, changed }: { id?: string; changed?: () => void }) {
  const path = id ? instancePath(id) + '/minecraft/backup-limit' : '/api/v1/settings/minecraft-backups';
  const [limit, setLimit] = useState<Limit>();
  const [value, setValue] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>({ text: '' });

  const apply = (b: Limit) => {
    setLimit(b);
    setValue(b.maxBackups);
  };

  useEffect(() => {
    requestJson<Limit>(path)
      .then(apply)
      .catch((e) => setStatus({ text: messageOf(e), error: true }));
  }, [path]);

  async function save(maxBackups: number | null) {
    setSaving(true);
    try {
      apply(await send<Limit>(path, { version: limit?.version, maxBackups }, 'PUT'));
      setStatus({ text: maxBackups === null ? '已恢复继承全局' : '已保存' });
      changed?.();
    } catch (e) {
      setStatus({ text: messageOf(e), error: true });
    } finally {
      setSaving(false);
    }
  }

  const invalid = !limit || !Number.isSafeInteger(value) || !value || value < 1;

  // 在存档弹窗内（传入 id）采用紧凑横向设置条，避免挤占存档列表首屏空间
  if (id) {
    return (
      <div className={styles.limitBar}>
        <div className={styles.limitInfo}>
          <div className={styles.limitTitleRow}>
            <span className={styles.limitTitle}>实例备份上限</span>
            <Tag size="small" type="light" color={limit?.override ? 'blue' : 'grey'}>
              {limit?.override ? '实例独立配置' : '继承全局默认'}
            </Tag>
            {status.text ? (
              <span
                role="status"
                className={status.error ? styles.limitStatusError : styles.limitStatus}
              >
                {status.text}
              </span>
            ) : null}
          </div>
          <span className={styles.meta}>
            Minecraft 存档与目录备份共用此上限；各备份库分别计数和回收，定时备份成功后按创建顺序回收旧备份，
            导入和切换保护不计入。
          </span>
        </div>
        <div className={styles.limitControls}>
          <InputNumber
            size="small"
            className={styles.limitInput}
            aria-label="最大备份数量"
            min={1}
            precision={0}
            suffix="份"
            disabled={saving}
            value={value}
            onChange={(n) => setValue(Number(n))}
          />
          <Button
            size="small"
            theme="solid"
            type="primary"
            loading={saving}
            disabled={invalid}
            onClick={() => void save(value!)}
          >
            保存
          </Button>
          <Button
            size="small"
            disabled={saving || !limit?.override}
            onClick={() => void save(null)}
          >
            {limit?.override ? '恢复继承' : '继承全局'}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <Card
      className={styles.settingsCard}
      title="全局最大备份数量"
      headerExtraContent={
        <Tag size="small" type="light" color="grey">
          全局默认值
        </Tag>
      }
    >
      <div className={styles.panel}>
        <div className={styles.row}>
          <InputNumber
            className={styles.limitInput}
            aria-label="最大备份数量"
            min={1}
            precision={0}
            suffix="份"
            disabled={saving}
            value={value}
            onChange={(n) => setValue(Number(n))}
          />
          <Button
            theme="solid"
            type="primary"
            loading={saving}
            disabled={invalid}
            onClick={() => void save(value!)}
          >
            保存
          </Button>
          {status.text ? (
            <span
              role="status"
              className={status.error ? styles.limitStatusError : styles.limitStatus}
            >
              {status.text}
            </span>
          ) : null}
        </div>
        <div className={styles.meta}>
          Minecraft 存档与目录备份共用此上限，实例可单独覆盖；各备份库分别计数和回收。
          定时备份成功后按创建顺序回收旧备份，导入和切换保护不计入。
        </div>
      </div>
    </Card>
  );
}

export function SavesDialog({
  visible = true,
  id,
  edition,
  admin,
  close,
  schedule,
}: {
  visible?: boolean;
  id: string;
  edition: string;
  admin: boolean;
  close: () => void;
  schedule: () => void;
}) {
  const mc = useMinecraftTheme();
  const base = instancePath(id) + '/minecraft/saves';
  const [data, setData] = useState<Catalog>();
  const [loading, setLoading] = useState(false);
  const [ops, setOps] = useState<Operation[]>([]);
  const [plans, setPlans] = useState<string[]>([]);
  const [mode, setMode] = useState('stopped');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number>();
  const [edit, setEdit] = useState<Save>();
  const [editOpen, setEditOpen] = useState(false);
  const [preview, setPreview] = useState<{ x: Save; p: Preview }>();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [orphans, setOrphans] = useState<string[]>([]);
  const [activeTab, setActiveTab] = useState('saves');

  const refresh = useCallback(async () => {
    const [catalog, history] = await Promise.all([
      requestJson<Catalog>(base),
      requestJson<{ items: Operation[] }>(base + '/operations'),
    ]);
    setData(catalog);
    setOps(history.items);
  }, [base]);

  useEffect(() => {
    if (!visible) return;
    let activeMount = true;
    setLoading(true);
    setError('');
    refresh()
      .catch((e) => {
        if (activeMount) setError(messageOf(e));
      })
      .finally(() => {
        if (activeMount) setLoading(false);
      });
    instanceDetailApi
      .listSchedules(id)
      .then((r) => {
        if (activeMount) {
          setPlans(
            (r.schedules ?? [])
              .filter((s) => s.actions.some((a) => a.type === 'backup'))
              .map((s) => s.name),
          );
        }
      })
      .catch((e) => {
        if (activeMount) setError(messageOf(e));
      });
    return () => {
      activeMount = false;
    };
  }, [visible, refresh, id]);

  const active = ops.some((o) => ['running', 'queued'].includes(o.status));
  const hasNeedsReview = ops.some((o) => o.status === 'needsReview');

  useEffect(() => {
    if (!visible || !active || busy) return;
    const t = setTimeout(() => refresh().catch((e) => setError(messageOf(e))), 2200);
    return () => clearTimeout(t);
  }, [visible, active, busy, refresh, ops]);

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
      setProgress(undefined);
      refresh().catch((e) => setError(messageOf(e)));
    }
  }

  async function download(body: unknown) {
    const t = await send<Ticket>(base + '/transfers', body);
    const a = document.createElement('a');
    a.href = resolveTransferUrl(t.url, { instanceId: id, transferId: t.id }).url;
    a.referrerPolicy = 'no-referrer';
    a.rel = 'noreferrer';
    a.click();
  }

  async function upload(file: File, existing?: Operation) {
    const o =
      existing ??
      (await send<Operation>(base + '/imports', {
        requestId: createRequestId(),
        sizeBytes: file.size,
        name: file.name,
      }));
    const t = await send<Ticket>(base + '/transfers', { importOpId: o.operationId });
    const target = resolveTransferUrl(t.url, { instanceId: id, transferId: t.id });
    setProgress(0);
    const poll = setInterval(
      () =>
        fileApi(id)
          .transferStatus(t.id)
          .then((s) =>
            setProgress(
              file.size > 0 ? Math.min(100, Math.floor((Number(s.bytesTransferred) * 100) / file.size)) : 100,
            ),
          )
          .catch(() => {}),
      1500,
    );
    try {
      const res = await trackRequestProgress(() =>
        fetch(target.url, { ...transferUploadInit(target), body: file }),
      );
      if (!res.ok) throw new Error('上传未完成，请核对传输状态');
      await send(base + '/imports/' + o.operationId + '/finalize', { transferId: t.id });
    } finally {
      clearInterval(poll);
    }
  }

  const full = Boolean(data && data.limit.used >= data.limit.maxBackups);
  const retire = data ? nextRetirement(data.items, data.limit.maxBackups) : [];
  const quotaPercent =
    data && data.limit.maxBackups > 0
      ? Math.min(100, Math.round((data.limit.used / data.limit.maxBackups) * 100))
      : 0;
  const visibleOps = ops.filter(
    (o, i) =>
      i < 8 ||
      ['running', 'queued', 'needsReview'].includes(o.status) ||
      (o.kind === 'export' && o.phase === 'succeeded'),
  );
  const liveOps = visibleOps.filter(
    (o) =>
      ['running', 'queued', 'needsReview'].includes(o.status) ||
      (o.own && o.kind === 'export' && o.phase === 'succeeded') ||
      (o.own && o.phase === 'upload'),
  );
  const originName = data?.items.find((i) => i.id === data.activeOriginId)?.name ?? '无关联';

  const renderOperationCard = (o: Operation) => {
    const recoverItems: Array<[string, string, boolean]> = [
      ['recheck', '重新核查', false],
      ['rollback', '回滚', true],
      ['finishCleanup', '完成清理', true],
    ];
    const hasActions =
      (o.own && o.kind === 'export' && o.phase === 'succeeded') ||
      (o.own && o.phase === 'upload') ||
      ((o.own || admin) && ['waiting', 'upload', 'poll'].includes(o.phase)) ||
      ((o.own || admin) && o.status === 'needsReview');

    return (
      <div key={o.operationId} className={styles.opCard}>
        <div className={styles.opHead}>
          <div className={styles.opSummary}>
            <Tag size="small" type="light" color="blue">
              {labels[o.kind] ?? o.kind}
            </Tag>
            <Tag size="small" type="light" color={opStatusColor(o)}>
              {labels[o.phase] ?? o.phase}
            </Tag>
            {o.message ? <span className={styles.opMessage}>{o.message}</span> : null}
            {o.backupResult && o.resume ? (
              <span className={styles.meta}>
                备份{labels[o.backupResult] ?? o.backupResult} · {o.resume}
              </span>
            ) : null}
          </div>
          <span className={styles.idChip} title="操作编号">
            {o.operationId}
          </span>
        </div>
        {hasActions ? (
          <div className={styles.opActions}>
            {o.own && o.kind === 'export' && o.phase === 'succeeded' ? (
              <Button
                size="small"
                theme="light"
                type="primary"
                icon={<IconDownload />}
                disabled={busy}
                onClick={() => void run(() => download({ exportOpId: o.operationId }))}
              >
                下载导出包
              </Button>
            ) : null}
            {o.own && o.phase === 'upload' ? (
              <>
                <ZipUploadButton
                  size="small"
                  disabled={busy}
                  onPick={(file) => void run(() => upload(file, o))}
                >
                  重新签票上传
                </ZipUploadButton>
                {o.transferId ? (
                  <Button
                    size="small"
                    theme="light"
                    type="primary"
                    disabled={busy}
                    onClick={() =>
                      void run(() =>
                        send(base + '/imports/' + o.operationId + '/finalize', {
                          transferId: o.transferId,
                        }),
                      )
                    }
                  >
                    核实上传并导入
                  </Button>
                ) : null}
              </>
            ) : null}
            {(o.own || admin) && ['waiting', 'upload', 'poll'].includes(o.phase) ? (
              <Button
                size="small"
                type="warning"
                disabled={busy}
                onClick={() => void run(() => send(base + '/operations/' + o.operationId + '/cancel'))}
              >
                取消
              </Button>
            ) : null}
            {(o.own || admin) &&
              o.status === 'needsReview' &&
              recoverItems.map(([action, title, needConfirm]) =>
                needConfirm ? (
                  <Popconfirm
                    key={action}
                    className={mc.active ? mc.popconfirmClass : undefined}
                    zIndex={1150}
                    title={`确认${title}？`}
                    content={`将对操作 ${o.operationId} 执行「${title}」，请先确认节点当前状态。`}
                    okText={`确认${title}`}
                    okType={action === 'rollback' ? 'danger' : 'primary'}
                    cancelButtonProps={{ autoFocus: true }}
                    onConfirm={() =>
                      void run(() =>
                        send(base + '/operations/' + o.operationId + '/recover', { action }),
                      )
                    }
                  >
                    <Button
                      size="small"
                      type={action === 'rollback' ? 'danger' : 'tertiary'}
                      disabled={busy}
                    >
                      {title}
                    </Button>
                  </Popconfirm>
                ) : (
                  <Button
                    key={action}
                    size="small"
                    theme="light"
                    type="primary"
                    disabled={busy}
                    onClick={() =>
                      void run(() =>
                        send(base + '/operations/' + o.operationId + '/recover', { action }),
                      )
                    }
                  >
                    {title}
                  </Button>
                ),
              )}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <Modal
      visible={visible}
      className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mc)}
      centered
      title={
        <div className={styles.modalTitleRow}>
          <span>存档管理</span>
          <Tag size="small" type="light" color={edition === 'java' ? 'blue' : 'green'}>
            {edition === 'java' ? 'Java 版' : '基岩版'}
          </Tag>
        </div>
      }
      width="min(880px, 95vw)"
      maskClosable={false}
      onCancel={close}
      afterClose={() => {
        setError('');
        setOrphans([]);
        setEditOpen(false);
        setEdit(undefined);
        setPreviewOpen(false);
        setPreview(undefined);
      }}
      footer={
        <div className={styles.dialogFooter}>
          <span className={styles.footerMeta} role="status" aria-live="polite">
            {active
              ? '有操作正在进行，页面将自动刷新状态…'
              : data
                ? `共 ${data.items.length} 份存档 · 备份占用 ${data.limit.used} / ${data.limit.maxBackups}`
                : '需要节点启用 file.manager ≥ 0.2.3'}
          </span>
          <div className={styles.footerActions}>
            <Button icon={<IconRefresh />} loading={busy && progress === undefined} disabled={busy} onClick={() => void run(refresh)}>
              刷新
            </Button>
            <Button theme="solid" type="primary" onClick={close}>
              关闭
            </Button>
          </div>
        </div>
      }
    >
      <div className={styles.panel}>
        {error ? (
          <div role="alert">
            <InlineNotice
              type="danger"
              title="操作未完成"
              description={error}
              onClose={() => setError('')}
            />
          </div>
        ) : null}

        {!data && loading ? (
          <div className={styles.loadingBox} aria-busy="true">
            <Skeleton.Paragraph rows={4} />
            <span className={styles.meta}>正在读取存档库信息…</span>
          </div>
        ) : null}

        {!data && !loading ? (
          <InlineNotice
            type="warning"
            title="未能读取存档库"
            description="请确认节点已启用 file.manager ≥ 0.2.3，并点击下方「刷新」重试。"
          />
        ) : null}

        {data ? (
          <>
            <section className={styles.worldCard} aria-label="当前世界与备份操作">
              <div className={styles.worldHead}>
                <div className={styles.worldIdentity}>
                  <span className={styles.worldIcon} aria-hidden="true">
                    <IconArchive />
                  </span>
                  <h3 className={styles.worldTitle}>当前世界</h3>
                  <span className={styles.idChip}>{data.current.levelName || '未核实'}</span>
                  {active ? (
                    <Tag size="small" type="light" color="blue">
                      操作执行中
                    </Tag>
                  ) : null}
                </div>
                <div className={styles.worldTools}>
                  <Button size="small" icon={<IconClock />} disabled={busy} onClick={schedule}>
                    定时备份
                  </Button>
                  <Button
                    size="small"
                    icon={<IconSync />}
                    disabled={busy || active}
                    onClick={() =>
                      void run(async () => {
                        const r = await send<Catalog>(base + '/reconcile');
                        setOrphans(r.orphanSaveIds ?? []);
                      })
                    }
                  >
                    核对存档库
                  </Button>
                </div>
              </div>

              <div className={styles.factGrid}>
                <div className={styles.factCell}>
                  <span className={styles.factLabel}>最近切换来源</span>
                  <span className={styles.factValue}>
                    {originName}
                    {data.activeLevel ? ` · ${data.activeLevel}` : ''}
                  </span>
                </div>
                <div className={styles.factCell}>
                  <div className={styles.quotaHead}>
                    <span className={styles.factLabel}>备份容量占用</span>
                    <Tag size="small" type="light" color={full ? 'amber' : 'green'}>
                      {data.limit.used} / {data.limit.maxBackups}
                    </Tag>
                  </div>
                  <Progress
                    className={styles.quotaBar}
                    percent={quotaPercent}
                    showInfo={false}
                    stroke={full ? 'var(--semi-color-warning)' : 'var(--semi-color-primary)'}
                    aria-label="备份容量占用"
                    aria-valuetext={`已使用 ${data.limit.used} / ${data.limit.maxBackups}`}
                  />
                </div>
                <div className={styles.factCell}>
                  <span className={styles.factLabel}>定时备份计划</span>
                  <span className={styles.factValue}>{plans.join('、') || '暂无计划'}</span>
                  <span className={styles.factSub}>新备份成功后自动回收超限最早备份（含手动）</span>
                </div>
              </div>

              {data.current.levelProblem ? (
                <InlineNotice
                  type="warning"
                  title="当前世界目录状态异常"
                  description={data.current.levelProblem}
                />
              ) : null}

              <div className={styles.actionBar}>
                <Select
                  className={styles.modeSelect}
                  dropdownClassName={mc.active ? mc.dropdownClass : undefined}
                  aria-label="备份和导出方式"
                  value={mode}
                  optionList={backupOptions(edition)}
                  onChange={(m) => setMode(String(m))}
                />
                <div className={styles.actionButtons}>
                  <Button
                    theme="solid"
                    type="primary"
                    icon={<IconArchive />}
                    disabled={busy || active || full}
                    onClick={() =>
                      void run(() => send(base + '/backups', { requestId: createRequestId(), mode }))
                    }
                  >
                    立即备份
                  </Button>
                  <Button
                    icon={<IconDownload />}
                    disabled={busy || active}
                    onClick={() =>
                      void run(() => send(base + '/exports', { requestId: createRequestId(), mode }))
                    }
                  >
                    导出当前存档
                  </Button>
                  <ZipUploadButton
                    disabled={busy || active}
                    onPick={(file) => void run(() => upload(file))}
                  >
                    导入存档 (.zip)
                  </ZipUploadButton>
                </div>
              </div>

              {full ? (
                <InlineNotice
                  type="warning"
                  title="手动备份已满"
                  description="手动备份已达当前上限，请先删除旧备份或调高备份上限后再执行手动备份。"
                />
              ) : null}

              {orphans.length > 0 ? (
                <InlineNotice
                  type="warning"
                  title="发现孤儿存档"
                  description={orphanHint(orphans)}
                  onClose={() => setOrphans([])}
                />
              ) : null}

              {progress !== undefined ? (
                <div className={styles.uploadProgressBox} aria-live="polite">
                  <span className={styles.uploadProgressLabel}>正在上传存档导入包到节点…</span>
                  <Progress
                    percent={progress}
                    size="large"
                    showInfo
                    aria-label="存档导入上传进度"
                  />
                </div>
              ) : null}
            </section>

            {admin ? <BackupLimitCard id={id} changed={() => void run(refresh)} /> : null}

            {activeTab === 'saves' && liveOps.length > 0 ? (
              <section className={styles.liveOpSection} aria-label="进行中或待处理操作">
                <div className={styles.liveOpHeader}>
                  <span>进行中 / 待处理操作（{liveOps.length}）</span>
                  <Button size="small" theme="borderless" onClick={() => setActiveTab('ops')}>
                    查看全部记录
                  </Button>
                </div>
                {liveOps.map(renderOperationCard)}
              </section>
            ) : null}

            <Tabs
              className={styles.tabs}
              type="line"
              size="small"
              activeKey={activeTab}
              keepDOM={false}
              onChange={(key) => setActiveTab(key)}
            >
              <TabPane
                itemKey="saves"
                tab={
                  <span className={styles.tabLabel}>
                    <span>存档库</span>
                    <Tag size="small" type="light" color="grey">
                      {data.items.length}
                    </Tag>
                  </span>
                }
              >
                {data.items.length === 0 ? (
                  <div className={styles.emptyWrap}>
                    <Empty
                      title="暂无存档"
                      description="点击上方「立即备份」保存当前世界，或点击「导入存档 (.zip)」上传外部存档包。"
                    />
                  </div>
                ) : (
                  <div className={styles.scrollList}>
                    {data.items
                      .slice()
                      .reverse()
                      .map((x) => (
                        <div key={x.id} className={styles.saveCard}>
                          <div className={styles.saveMain}>
                            <div className={styles.saveTitleRow}>
                              <Tag size="small" type="light" color={sourceColors[x.source] ?? 'blue'}>
                                {sources[x.source] ?? x.source}
                              </Tag>
                              <strong className={styles.saveName}>{x.name}</strong>
                              <Tag size="small" type="light" color={saveStateColor(x.state)}>
                                {labels[x.state] ?? x.state}
                              </Tag>
                              {retire.includes(x) ? (
                                <Tag size="small" type="light" color="amber">
                                  下次定时备份成功后淘汰
                                </Tag>
                              ) : null}
                            </div>
                            <div className={styles.saveMeta}>
                              <span>
                                原世界 <span className={styles.mono}>{x.originalLevel}</span>
                              </span>
                              <span>·</span>
                              <span>{new Date(x.createdAt).toLocaleString()}</span>
                              <span>·</span>
                              <span>{(x.sizeBytes / 1048576).toFixed(2)} MiB</span>
                            </div>
                            {x.note ? <p className={styles.saveNote}>{x.note}</p> : null}
                          </div>
                          <div className={styles.saveActions}>
                            <Button
                              size="small"
                              theme="light"
                              type="primary"
                              disabled={active || busy || x.state !== 'ready'}
                              onClick={() =>
                                void run(async () => {
                                  const p = await send<Preview>(base + '/' + x.id + '/preview');
                                  setPreview({ x, p });
                                  setPreviewOpen(true);
                                })
                              }
                            >
                              切换使用
                            </Button>
                            <Button
                              size="small"
                              icon={<IconDownload />}
                              disabled={busy || x.state !== 'ready'}
                              onClick={() => void run(() => download({ saveId: x.id }))}
                            >
                              下载
                            </Button>
                            <Button
                              size="small"
                              icon={<IconEdit />}
                              disabled={busy || active}
                              onClick={() => {
                                setEdit(x);
                                setEditOpen(true);
                              }}
                            >
                              改名/备注
                            </Button>
                            <Popconfirm
                              className={mc.active ? mc.popconfirmClass : undefined}
                              zIndex={1150}
                              title="确认删除存档？"
                              content={`将删除存档「${x.name}」，当前运行中的世界文件不受影响。`}
                              okText="删除"
                              okType="danger"
                              cancelButtonProps={{ autoFocus: true }}
                              onConfirm={() =>
                                void run(() =>
                                  send(
                                    base + '/' + x.id,
                                    { version: x.version, requestId: createRequestId() },
                                    'DELETE',
                                  ),
                                )
                              }
                            >
                              <Button
                                size="small"
                                type="danger"
                                icon={<IconDelete />}
                                disabled={busy || active}
                              >
                                删除
                              </Button>
                            </Popconfirm>
                          </div>
                        </div>
                      ))}
                  </div>
                )}
              </TabPane>

              <TabPane
                itemKey="ops"
                tab={
                  <span className={styles.tabLabel}>
                    <span>操作进度</span>
                    <Tag
                      size="small"
                      type="light"
                      color={active ? 'blue' : hasNeedsReview ? 'amber' : 'grey'}
                    >
                      {visibleOps.length}
                    </Tag>
                  </span>
                }
              >
                {visibleOps.length === 0 ? (
                  <div className={styles.emptyWrap}>
                    <Empty
                      title="暂无操作记录"
                      description="备份、导入、导出、切换与删除操作的进度与回执将在此展示。"
                    />
                  </div>
                ) : (
                  <div className={styles.scrollList}>{visibleOps.map(renderOperationCard)}</div>
                )}
              </TabPane>
            </Tabs>
          </>
        ) : null}
      </div>

      <Modal
        title="改名与备注"
        visible={editOpen && edit !== undefined}
        className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mc)}
        centered
        width="min(460px, 92vw)"
        maskClosable={false}
        confirmLoading={busy}
        okText="保存"
        okButtonProps={{ disabled: !edit || !edit.name.trim() || busy }}
        onCancel={() => {
          if (!busy) setEditOpen(false);
        }}
        afterClose={() => setEdit(undefined)}
        onOk={() => {
          if (!edit) return;
          return run(async () => {
            await send(
              base + '/' + edit.id,
              { version: edit.version, name: edit.name, note: edit.note },
              'PATCH',
            );
            setEditOpen(false);
          });
        }}
      >
        {edit ? (
          <div className={styles.subModalStack}>
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="save-rename-name">
                存档名称
              </label>
              <Input
                id="save-rename-name"
                value={edit.name}
                placeholder="输入存档名称"
                onChange={(name) => setEdit({ ...edit, name })}
              />
            </div>
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="save-rename-note">
                备注（可选）
              </label>
              <Input
                id="save-rename-note"
                value={edit.note}
                placeholder="记录存档说明、时间点或变更内容"
                onChange={(note) => setEdit({ ...edit, note })}
              />
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        title="确认停服切换"
        visible={previewOpen && preview !== undefined}
        className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mc)}
        centered
        width="min(520px, 92vw)"
        maskClosable={false}
        confirmLoading={busy}
        okText="确认切换并保持停服"
        okType="warning"
        onCancel={() => {
          if (!busy) setPreviewOpen(false);
        }}
        afterClose={() => setPreview(undefined)}
        onOk={() => {
          if (!preview) return;
          return run(async () => {
            await send(base + '/' + preview.x.id + '/activate', {
              requestId: createRequestId(),
              version: preview.x.version,
              previewToken: preview.p.previewToken,
              confirmReplaceGuard: !!preview.p.replaceGuardSaveId,
            });
            setPreviewOpen(false);
          });
        }}
      >
        {preview ? (
          <div className={styles.subModalStack}>
            <InlineNotice
              type="warning"
              title="切换前请确认服务端已停止"
              description={
                preview.p.replaceGuardSaveId
                  ? '切换前将保护当前世界，并替换上一份切换保护包；切换完成后实例保持停服状态。'
                  : preview.p.createGuard
                    ? '切换前将为当前世界生成一份切换保护包；切换完成后实例保持停服状态。'
                    : '当前没有可保护的世界，不会生成保护包；切换完成后实例保持停服状态。'
              }
            />
            <dl className={styles.previewFacts}>
              <dt>启用存档</dt>
              <dd>{preview.x.name}</dd>
              <dt>替换世界</dt>
              <dd className={styles.mono}>{preview.p.levelName}</dd>
              <dt>目录布局</dt>
              <dd>{preview.p.layout}</dd>
            </dl>
          </div>
        ) : null}
      </Modal>
    </Modal>
  );
}
