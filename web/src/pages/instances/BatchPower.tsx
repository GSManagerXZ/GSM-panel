import { useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Tag } from '@douyinfe/semi-ui';
import { ApiError, requestJson } from '../../api/http';
import type { InstanceSummary } from '../../api/instances';
import { messageOf } from '../../lib/format';
import { createRequestId, operationStepStatusMeta } from './model';
import { powerActionLabel, powerButtons, type PowerAction } from './detail/power';
import { batchInFlight, recoveredBatch, submitPowerBatch, validBatch, validBatchId, validBatchTargets, type BatchRequest, type PowerBatch } from './batchPowerModel';
import styles from './instances.module.css';

interface Entry {
  request: BatchRequest;
  batch?: PowerBatch;
  error?: string;
  rejected?: boolean;
}

const actions: PowerAction[] = ['start', 'stop', 'restart', 'forceStop'];
const isRejected = (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
const getBatch = (id: string) => requestJson<unknown>(`/api/v1/instance-power-batches/${encodeURIComponent(id)}`);
const postBatch = (request: BatchRequest) => requestJson<unknown>('/api/v1/instances/power', {
  method: 'POST', body: JSON.stringify(request),
});

export function BatchPower({ selected, onClear, onRefresh }: {
  selected: InstanceSummary[];
  onClear: () => void;
  onRefresh: () => void;
}) {
  const [confirm, setConfirm] = useState<{ action: PowerAction; targets: InstanceSummary[] } | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [reading, setReading] = useState(false);
  const [lookupId, setLookupId] = useState('');
  const [lookupError, setLookupError] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const lookupLock = useRef(false);
  const submitLock = useRef(false);
  const readLock = useRef(false);
  const mounted = useRef(true);
  const readGeneration = useRef(0);
  const current = entries.find((entry) => entry.request.requestId === openId);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; readGeneration.current += 1; };
  }, []);

  const read = async (entry: Entry) => {
    if (readLock.current) return;
    readLock.current = true;
    setReading(true);
    const generation = readGeneration.current;
    try {
      const result = await getBatch(entry.request.requestId);
      if (!validBatch(result, entry.request)) throw new Error('批次回执与原请求不一致');
      if (!mounted.current || generation !== readGeneration.current) return;
      setEntries((previous) => previous.map((item) => item.request.requestId === entry.request.requestId ? { ...item, batch: result, error: undefined, rejected: false } : item));
      if (!batchInFlight(result.status)) onRefresh();
    } catch (error: unknown) {
      if (!mounted.current || generation !== readGeneration.current) return;
      setEntries((previous) => previous.map((item) => item.request.requestId === entry.request.requestId ? {
        ...item,
        ...(error instanceof ApiError && error.status === 404 ? { batch: undefined } : {}),
        error: `读取批次失败：${messageOf(error)}。请按原编号刷新核对，不会重发。`,
      } : item));
    } finally {
      readLock.current = false;
      if (mounted.current) setReading(false);
    }
  };

  useEffect(() => {
    if (reading || current === undefined || current.batch === undefined || !batchInFlight(current.batch.status) || current.error !== undefined) return;
    const timer = window.setTimeout(() => void read(current), 1500);
    return () => window.clearTimeout(timer);
  }, [openId, current?.batch, current?.error, reading]);

  const closeResult = () => {
    readGeneration.current += 1;
    setOpenId(null);
  };

  const submit = async () => {
    if (confirm === null || submitLock.current) return;
    const request: BatchRequest = { requestId: createRequestId(), instanceIds: confirm.targets.map((target) => target.id), action: confirm.action };
    if (!validBatchTargets(request.instanceIds)) return;
    submitLock.current = true;
    setSubmitting(true);
    setEntries((previous) => [...previous, { request }]);
    setOpenId(request.requestId);
    let rejected = false;
    try {
      const batch = await submitPowerBatch(request, async (payload) => {
        try { return await postBatch(payload); }
        catch (error: unknown) { rejected = isRejected(error); throw error; }
      }, getBatch, isRejected);
      if (!mounted.current) return;
      setEntries((previous) => previous.map((entry) => entry.request.requestId === request.requestId ? { request, batch } : entry));
      onClear();
      onRefresh();
    } catch (error: unknown) {
      if (!mounted.current) return;
      setEntries((previous) => previous.map((entry) => entry.request.requestId === request.requestId ? {
        request, rejected,
        error: rejected ? `提交被拒绝：${messageOf(error)}。请刷新实例列表并核对权限或状态。` : `提交回执未确认，按原编号查询失败：${messageOf(error)}。请刷新核对，不会自动重发。`,
      } : entry));
      onClear();
    } finally {
      submitLock.current = false;
      if (mounted.current) {
        setSubmitting(false);
        setConfirm(null);
      }
    }
  };

  const lookup = async () => {
    const id = lookupId.trim().toLowerCase();
    if (!validBatchId(id)) { setLookupError('请输入有效的批次 UUID。'); return; }
    if (lookupLock.current) return;
    lookupLock.current = true;
    setLookingUp(true);
    setLookupError('');
    try {
      const result = recoveredBatch(id, await getBatch(id));
      if (result === null) throw new Error('返回的批次编号、动作或逐项结果不符合约定');
      if (!mounted.current) return;
      readGeneration.current += 1;
      setEntries((previous) => [...previous.filter((entry) => entry.request.requestId !== id), result]);
      setOpenId(id);
    } catch (error: unknown) {
      if (mounted.current) {
        if (error instanceof ApiError && error.status === 404) {
          setEntries((previous) => previous.filter((entry) => entry.request.requestId !== id));
        }
        setLookupError(`查询批次失败：${messageOf(error)}。请核对编号及访问权限后重试。`);
      }
    } finally {
      lookupLock.current = false;
      if (mounted.current) setLookingUp(false);
    }
  };

  const forceAvailable = selected.every((record) => powerButtons({
    state: record.state, hasRun: (record.runId ?? '').trim() !== '', busy: record.deleting === true,
    gracefulStop: record.gracefulStop === true, forceStop: record.forceStop === true,
  }).some((button) => button.action === 'forceStop' && !button.disabled));
  const activeOverlap = (action: PowerAction) => entries.some((entry) =>
    !entry.rejected && (entry.batch === undefined || batchInFlight(entry.batch.status) || entry.batch.status === 'needsReview') &&
    (entry.request.action === action || action === 'start') &&
    entry.request.instanceIds.some((id) => selected.some((record) => record.id === id)));

  return (
    <>
      <div className={styles.batchToolbar} role="group" aria-label="批量电源操作">
        <span>已选 {selected.length} 项（仅当前页，最多 50 项；翻页或刷新清空）</span>
        {actions.map((action) => (
          <Button key={action} size="small" type={action === 'forceStop' || action === 'stop' ? 'danger' : action === 'restart' ? 'warning' : 'primary'}
            disabled={!validBatchTargets(selected.map((item) => item.id)) || submitting || activeOverlap(action) || (action === 'forceStop' && !forceAvailable)}
            onClick={() => setConfirm({ action, targets: [...selected] })}>批量{powerActionLabel(action)}</Button>
        ))}
        <Button size="small" disabled={selected.length === 0} onClick={onClear}>取消选择</Button>
      </div>
      <p className={styles.batchHint}>立即终止仅适用于全部所选实例均处于可强停的原停止代次。其他动作由后端逐项核实可用性。</p>
      <div className={styles.batchToolbar}>
        <label htmlFor="batch-lookup">查询已有批次</label>
        <Input id="batch-lookup" aria-label="批次编号" placeholder="输入批次 UUID" value={lookupId} onChange={setLookupId}
          onEnterPress={() => void lookup()} style={{ maxWidth: 340 }} />
        <Button loading={lookingUp} onClick={() => void lookup()}>查询</Button>
        {lookupError === '' ? null : <span className={styles.fieldError} role="status">{lookupError}</span>}
      </div>
      {entries.length === 0 ? null : <div className={styles.batchToolbar} aria-label="本页批次记录">
        {entries.map((entry) => <Button key={entry.request.requestId} size="small" theme="borderless" onClick={() => setOpenId(entry.request.requestId)}>
          {powerActionLabel(entry.request.action)} · {entry.request.requestId} · {entry.rejected ? '未提交' : entry.batch === undefined ? '待核查' : operationStepStatusMeta(entry.batch.status).label}
        </Button>)}
      </div>}
      <Modal title={confirm === null ? '确认批量电源操作' : `确认批量${powerActionLabel(confirm.action)}`} visible={confirm !== null} maskClosable={false}
        closable={!submitting} closeOnEsc={!submitting} confirmLoading={submitting} cancelButtonProps={{ disabled: submitting }}
        onCancel={() => { if (!submitting) setConfirm(null); }} onOk={() => void submit()} okText="确认提交" cancelText="取消"
        okType={confirm?.action === 'forceStop' || confirm?.action === 'stop' ? 'danger' : 'primary'}>
        <p>将对以下 {confirm?.targets.length ?? 0} 个实例提交一次批量{confirm === null ? '' : powerActionLabel(confirm.action)}；实际结果以各项回执为准。</p>
        {confirm?.action === 'forceStop' ? <p className={styles.warningText}>立即终止只作用于仍等待正常停止的原运行代次，可能丢失未保存的游戏进度；受理不等于已退出。</p> : null}
        <ul className={styles.batchList}>{confirm?.targets.map((target) => <li key={target.id}>{target.name}（{target.id}）</li>)}</ul>
      </Modal>
      <Modal title="批量电源结果" visible={current !== undefined && confirm === null} maskClosable={false} onCancel={closeResult}
        footer={<div className={styles.dialogFooter}><Button onClick={closeResult}>关闭并停止轮询</Button><Button loading={reading} onClick={() => { if (current !== undefined) void read(current); }}>刷新原批次</Button></div>}>
        {current === undefined ? null : <div className={styles.batchResult} aria-live="polite">
          <p>批次编号：<span className={styles.mono}>{current.request.requestId}</span></p>
          <p>动作：{powerActionLabel(current.request.action)}；状态：{current.rejected ? '未提交' : current.batch === undefined ? '未确认' : operationStepStatusMeta(current.batch.status).label}</p>
          {current.error === undefined ? null : <p className={styles.fieldError}>{current.error}</p>}
          {current.batch === undefined ? <p>{current.rejected ? '面板已拒绝该请求。' : '尚未取得可信回执，请用原批次编号刷新核对。'}</p> : <ul className={styles.batchList}>{current.batch.items.map((item) => {
            const meta = operationStepStatusMeta(item.status);
            return <li key={item.instanceId}><strong>{item.name}</strong>（{item.instanceId}） <Tag size="small" type="light" color={meta.tone}>{meta.label}</Tag>{item.message === '' ? null : `：${item.message}`}</li>;
          })}</ul>}
          <p className={styles.batchHint}>关闭只停止本页轮询，后台任务继续；待核查或失败时请核对各项结果，不会自动重发。</p>
        </div>}
      </Modal>
    </>
  );
}
