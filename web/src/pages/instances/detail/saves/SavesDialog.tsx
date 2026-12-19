import { trackRequestProgress } from '../../../../lib/requestProgress';
import { useCallback, useEffect, useState } from 'react';
import { Button, Card, Input, InputNumber, Modal, Progress, Select, Tag } from '@douyinfe/semi-ui';
import { requestJson } from '../../../../api/http';
import { instancePath } from '../../../../api/instances';
import { messageOf } from '../../../../lib/format';
import { createRequestId } from '../../model';
import { instanceDetailApi } from '../api';
import { fileApi } from '../files/api';
import { resolveTransferUrl, transferUploadInit } from '../files/model';
import { backupOptions, nextRetirement, orphanHint } from './model';
import { InlineNotice } from '../../../../components/InlineNotice';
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
const send = <T,>(path: string, body?: unknown, method = 'POST') =>
  requestJson<T>(path, { method, body: JSON.stringify(body) });

export function BackupLimitCard({ id, changed }: { id?: string; changed?: () => void }) {
  const path = id ? instancePath(id) + '/minecraft/backup-limit' : '/api/v1/settings/minecraft-backups';
  const [limit, setLimit] = useState<Limit>();
  const [value, setValue] = useState<number>();
  const [message, setMessage] = useState('');
  const apply = (b: Limit) => {
    setLimit(b);
    setValue(b.maxBackups);
  };
  useEffect(() => {
    requestJson<Limit>(path)
      .then(apply)
      .catch((e) => setMessage(messageOf(e)));
  }, [path]);
  async function save(maxBackups: number | null) {
    try {
      apply(await send<Limit>(path, { version: limit?.version, maxBackups }, 'PUT'));
      setMessage('已保存');
      changed?.();
    } catch (e) {
      setMessage(messageOf(e));
    }
  }
  return (
    <Card title={id ? '实例备份上限' : 'Minecraft 全局最大备份数量'}>
      <div className={styles.row}>
        <InputNumber
          aria-label="最大备份数量"
          min={1}
          precision={0}
          value={value}
          onChange={(n) => setValue(Number(n))}
        />
        <Button
          disabled={!limit || !Number.isSafeInteger(value) || !value || value < 1}
          onClick={() => save(value!)}
        >
          保存
        </Button>
        {id && (
          <Button disabled={!limit?.override} onClick={() => save(null)}>
            {limit?.override ? '恢复继承' : '继承全局'}
          </Button>
        )}
        <span role="status">{message}</span>
      </div>
      <div className={styles.meta}>
        手动和定时备份共享上限。定时备份成功后按创建顺序回收旧备份，导入和切换保护不计入。
      </div>
    </Card>
  );
}

export function SavesDialog({
  id,
  edition,
  admin,
  close,
  schedule,
}: {
  id: string;
  edition: string;
  admin: boolean;
  close: () => void;
  schedule: () => void;
}) {
  const base = instancePath(id) + '/minecraft/saves';
  const [data, setData] = useState<Catalog>();
  const [ops, setOps] = useState<Operation[]>([]);
  const [plans, setPlans] = useState<string[]>([]);
  const [mode, setMode] = useState('stopped');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number>();
  const [edit, setEdit] = useState<Save>();
  const [preview, setPreview] = useState<{ x: Save; p: Preview }>();
  const [orphans, setOrphans] = useState<string[]>([]);
  const refresh = useCallback(async () => {
    const [catalog, history] = await Promise.all([
      requestJson<Catalog>(base),
      requestJson<{ items: Operation[] }>(base + '/operations'),
    ]);
    setData(catalog);
    setOps(history.items);
  }, [base]);
  useEffect(() => {
    refresh().catch((e) => setError(messageOf(e)));
    instanceDetailApi
      .listSchedules(id)
      .then((r) =>
        setPlans(
          (r.schedules ?? []).filter((s) => s.actions.some((a) => a.type === 'backup')).map((s) => s.name),
        ),
      )
      .catch((e) => setError(messageOf(e)));
  }, [refresh, id]);
  const active = ops.some((o) => ['running', 'queued'].includes(o.status));
  useEffect(() => {
    if (!active || busy) return;
    const t = setTimeout(() => refresh().catch((e) => setError(messageOf(e))), 2200);
    return () => clearTimeout(t);
  }, [active, busy, refresh, ops]);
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
          .then((s) => setProgress(Math.min(100, Math.floor((Number(s.bytesTransferred) * 100) / file.size))))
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
  const full = data && data.limit.used >= data.limit.maxBackups;
  const retire = data ? nextRetirement(data.items, data.limit.maxBackups) : [];
  return (
    <Modal
      visible
      title={'存档管理 · ' + (edition === 'java' ? 'Java 版' : '基岩版')}
      width="min(900px, 96vw)"
      footer={null}
      onCancel={close}
      maskClosable={false}
    >
      <div className={styles.panel}>
        {error && (
          <div role="alert" className={styles.error}>
            {error}
          </div>
        )}
        <div className={styles.row}>
          <Button disabled={busy} onClick={() => run(refresh)}>
            刷新
          </Button>
          {!data && <span>请确认节点已启用 file.manager ≥ 0.2.2</span>}
        </div>
        {data && (
          <>
            <div className={styles.item}>
              <strong className={styles.title}>当前世界 · {data.current.levelName || '未核实'}</strong>
              <span className={styles.meta}>
                {data.current.levelProblem} 最近切换来源 ·{' '}
                {data.items.find((i) => i.id === data.activeOriginId)?.name ?? '无关联'} {data.activeLevel}
                　备份占用 {data.limit.used} / {data.limit.maxBackups}
              </span>
              <div className={styles.row}>
                <Select
                  aria-label="备份和导出方式"
                  value={mode}
                  optionList={backupOptions(edition)}
                  onChange={(m) => setMode(String(m))}
                />
                <Button
                  theme="solid"
                  disabled={busy || active || full}
                  onClick={() => run(() => send(base + '/backups', { requestId: createRequestId(), mode }))}
                >
                  立即备份
                </Button>
                <Button
                  disabled={busy || active}
                  onClick={() => run(() => send(base + '/exports', { requestId: createRequestId(), mode }))}
                >
                  导出当前存档
                </Button>
                <Button disabled={busy} onClick={schedule}>
                  定时备份
                </Button>
              </div>
              <div className={styles.meta}>
                定时备份计划 · {plans.join('、') || '暂无'}　新备份成功后将回收超限的最早备份（含手动）。
              </div>
              {full && <span className={styles.warn}>手动备份已满，请先删除旧备份。</span>}
              <div className={styles.row}>
                <label>
                  导入存档 (.zip){' '}
                  <input
                    disabled={busy || active}
                    type="file"
                    accept=".zip"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) void run(() => upload(f));
                    }}
                  />
                </label>
                <Button
                  disabled={busy || active}
                  onClick={() =>
                    run(async () => {
                      const r = await send<Catalog>(base + '/reconcile');
                      setOrphans(r.orphanSaveIds ?? []);
                    })
                  }
                >
                  核对存档库
                </Button>
              </div>
              {orphans.length > 0 && (
                <InlineNotice type="warning" title="发现孤儿存档" description={orphanHint(orphans)} />
              )}
              {progress !== undefined && <Progress percent={progress} showInfo />}
            </div>
            {admin && <BackupLimitCard id={id} changed={() => void run(refresh)} />}
            <h3 className={styles.title}>操作进度</h3>
            {ops.length === 0 && <span className={styles.meta}>暂无操作</span>}
            {ops
              .filter(
                (o, i) =>
                  i < 8 ||
                  ['running', 'queued', 'needsReview'].includes(o.status) ||
                  (o.kind === 'export' && o.phase === 'succeeded'),
              )
              .map((o) => (
                <div key={o.operationId} className={styles.row}>
                  <Tag>{labels[o.kind]}</Tag>
                  {labels[o.phase] ?? o.phase} {o.message}{' '}
                  {o.backupResult && o.resume && '备份' + labels[o.backupResult]} {o.resume}
                  <small className={styles.meta}>{o.operationId}</small>
                  {o.own && o.kind === 'export' && o.phase === 'succeeded' && (
                    <Button onClick={() => run(() => download({ exportOpId: o.operationId }))}>
                      下载导出包
                    </Button>
                  )}
                  {o.own && o.phase === 'upload' && (
                    <>
                      <label>
                        重新签票上传{' '}
                        <input
                          disabled={busy}
                          type="file"
                          accept=".zip"
                          onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = '';
                            if (file) void run(() => upload(file, o));
                          }}
                        />
                      </label>
                      {o.transferId && (
                        <Button
                          disabled={busy}
                          onClick={() =>
                            run(() =>
                              send(base + '/imports/' + o.operationId + '/finalize', {
                                transferId: o.transferId,
                              }),
                            )
                          }
                        >
                          核实上传并导入
                        </Button>
                      )}
                    </>
                  )}
                  {(o.own || admin) && ['waiting', 'upload', 'poll'].includes(o.phase) && (
                    <Button
                      disabled={busy}
                      onClick={() => run(() => send(base + '/operations/' + o.operationId + '/cancel'))}
                    >
                      取消
                    </Button>
                  )}
                  {(o.own || admin) &&
                    o.status === 'needsReview' &&
                    Object.entries({ recheck: '重新核查', rollback: '回滚', finishCleanup: '完成清理' }).map(
                      ([action, title]) => (
                        <Button
                          key={action}
                          disabled={busy}
                          onClick={() => {
                            if (action === 'recheck' || window.confirm('确认' + title + '？'))
                              void run(() =>
                                send(base + '/operations/' + o.operationId + '/recover', { action }),
                              );
                          }}
                        >
                          {title}
                        </Button>
                      ),
                    )}
                </div>
              ))}
            <h3 className={styles.title}>存档库 · {data.items.length}</h3>
            {data.items
              .slice()
              .reverse()
              .map((x) => (
                <div key={x.id} className={styles.item}>
                  <div className={styles.row}>
                    <Tag color="blue">{sources[x.source]}</Tag>
                    <strong>{x.name}</strong>
                    <Tag>{labels[x.state]}</Tag>
                    {retire.includes(x) && <span className={styles.warn}>下次定时备份成功后淘汰</span>}
                  </div>
                  <div className={styles.meta}>
                    {x.note}　原世界 {x.originalLevel} · {new Date(x.createdAt).toLocaleString()} ·{' '}
                    {(x.sizeBytes / 1048576).toFixed(2)} MiB
                  </div>
                  <div className={styles.row}>
                    <Button
                      disabled={active || busy || x.state !== 'ready'}
                      onClick={() =>
                        run(async () =>
                          setPreview({ x, p: await send<Preview>(base + '/' + x.id + '/preview') }),
                        )
                      }
                    >
                      切换使用
                    </Button>
                    <Button
                      disabled={busy || x.state !== 'ready'}
                      onClick={() => run(() => download({ saveId: x.id }))}
                    >
                      下载
                    </Button>
                    <Button disabled={busy || active} onClick={() => setEdit(x)}>
                      改名/备注
                    </Button>
                    <Button
                      type="danger"
                      disabled={busy || active}
                      onClick={() => {
                        if (window.confirm('删除存档「' + x.name + '」？当前世界不受影响。'))
                          void run(() =>
                            send(
                              base + '/' + x.id,
                              { version: x.version, requestId: createRequestId() },
                              'DELETE',
                            ),
                          );
                      }}
                    >
                      删除
                    </Button>
                  </div>
                </div>
              ))}
          </>
        )}
      </div>
      {edit && (
        <Modal
          title="改名与备注"
          visible
          onCancel={() => setEdit(undefined)}
          onOk={() =>
            run(async () => {
              await send(
                base + '/' + edit.id,
                { version: edit.version, name: edit.name, note: edit.note },
                'PATCH',
              );
              setEdit(undefined);
            })
          }
        >
          <Input aria-label="存档名称" value={edit.name} onChange={(name) => setEdit({ ...edit, name })} />
          <Input aria-label="备注" value={edit.note} onChange={(note) => setEdit({ ...edit, note })} />
        </Modal>
      )}
      {preview && (
        <Modal
          title="确认停服切换"
          visible
          okText="确认切换并保持停服"
          onCancel={() => setPreview(undefined)}
          onOk={() =>
            run(async () => {
              await send(base + '/' + preview.x.id + '/activate', {
                requestId: createRequestId(),
                version: preview.x.version,
                previewToken: preview.p.previewToken,
                confirmReplaceGuard: !!preview.p.replaceGuardSaveId,
              });
              setPreview(undefined);
            })
          }
        >
          使用「{preview.x.name}」替换 {preview.p.levelName}（{preview.p.layout}）。请确认已停服。
          {preview.p.createGuard ? '切换前将保护当前世界。' : '当前没有世界，无需生成保护包。'}
          {preview.p.replaceGuardSaveId && '将替换上一份保护包。'}
        </Modal>
      )}
    </Modal>
  );
}
