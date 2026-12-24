import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Input, Modal, Popover, Tag, Tooltip } from '@douyinfe/semi-ui';
import {
  IconBolt,
  IconDelete,
  IconHistory,
  IconPlay,
  IconRefresh,
  IconStop,
} from '@douyinfe/semi-icons';
import { ApiError, requestJson } from '../../api/http';
import type { InstanceSummary } from '../../api/instances';
import { messageOf } from '../../lib/format';
import { createRequestId, instanceStatusOf, offlineSelectedCount, operationStepStatusMeta, shortInstanceId } from './model';
import { powerActionLabel, powerButtons, type PowerAction } from './detail/power';
import { batchInFlight, recoveredBatch, submitPowerBatch, validBatch, validBatchId, validBatchTargets, type BatchRequest, type PowerBatch } from './batchPowerModel';
import styles from './instances.module.css';

interface Entry {
  request: BatchRequest;
  batch?: PowerBatch;
  error?: string;
  rejected?: boolean;
}

const actions: PowerAction[] = ['start', 'restart', 'stop', 'forceStop'];
const isRejected = (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
const getBatch = (id: string) => requestJson<unknown>(`/api/v1/instance-power-batches/${encodeURIComponent(id)}`);
const postBatch = (request: BatchRequest) => requestJson<unknown>('/api/v1/instances/power', {
  method: 'POST', body: JSON.stringify(request),
});

function batchActionIcon(action: PowerAction) {
  switch (action) {
    case 'start':
      return <IconPlay />;
    case 'restart':
      return <IconRefresh />;
    case 'stop':
      return <IconStop />;
    case 'forceStop':
      return <IconBolt />;
  }
}

export function BatchPower({
  selected,
  isAdmin = false,
  onDelete,
  onClear,
  onRefresh,
  toolbarLeft,
  toolbarMeta,
}: {
  selected: InstanceSummary[];
  /** 仅超级管理渲染「批量删除」；普通用户绝不出现该入口 */
  isAdmin?: boolean;
  /** 打开批量删除弹窗；由页面负责清空勾选与刷新 */
  onDelete?: () => void;
  onClear: () => void;
  onRefresh: () => void;
  toolbarLeft?: ReactNode;
  toolbarMeta?: ReactNode;
}) {
  const [confirm, setConfirm] = useState<{ action: PowerAction; targets: InstanceSummary[] } | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [lookupOpen, setLookupOpen] = useState(false);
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
        error: rejected ? `提交被拒绝：${messageOf(error)}。请刷新实例列表并核对权限或状态。` : `提交回执未确认，按原编号查询失败：${messageOf(error)}。请刷新核对，重发需手动操作。`,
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
      setLookupOpen(false);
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

  // 节点离线的实例不参与批量派发（列表已不可勾选）；若选择是在数据刷新后失效的，
  // 只把离线项从目标里剔除并在选择条写明数量与原因，不静默提交，也不拖住在线的其它目标。
  const offlineCount = offlineSelectedCount(selected);
  const dispatchable = selected.filter((record) => !instanceStatusOf(record).offline);
  const forceAvailable = dispatchable.every((record) => powerButtons({
    state: record.state, hasRun: (record.runId ?? '').trim() !== '', busy: record.deleting === true,
    gracefulStop: record.gracefulStop === true, forceStop: record.forceStop === true,
  }).some((button) => button.action === 'forceStop' && !button.disabled));
  const activeOverlap = (action: PowerAction) => entries.some((entry) =>
    !entry.rejected && (entry.batch === undefined || batchInFlight(entry.batch.status) || entry.batch.status === 'needsReview') &&
    (entry.request.action === action || action === 'start') &&
    entry.request.instanceIds.some((id) => dispatchable.some((record) => record.id === id)));

  const lookupPopoverContent = (
    <div className={styles.batchLookupPopover}>
      <div className={styles.batchLookupTitle}>按批次编号核对结果</div>
      <p className={styles.batchLookupDesc}>
        输入批量电源操作的 UUID，只读核对逐项执行状态，不会重新派发。
      </p>
      <div className={styles.batchLookupForm}>
        <Input
          id="batch-lookup"
          aria-label="批次编号"
          placeholder="输入批次 UUID"
          value={lookupId}
          showClear
          onChange={(value) => {
            setLookupId(value);
            if (lookupError !== '') {
              setLookupError('');
            }
          }}
          onEnterPress={() => void lookup()}
        />
        <Button theme="solid" type="primary" loading={lookingUp} onClick={() => void lookup()}>
          查询
        </Button>
      </div>
      {lookupError === '' ? null : (
        <p className={styles.batchLookupError} role="status">
          {lookupError}
        </p>
      )}
      {entries.length === 0 ? null : (
        <div className={styles.batchLookupRecent}>
          <span className={styles.batchLookupSub}>本页批次记录</span>
          <div className={styles.batchLookupList}>
            {entries.map((entry) => {
              const statusMeta = entry.rejected
                ? { label: '未提交', tone: 'red' as const }
                : entry.batch === undefined
                  ? { label: '未确认', tone: 'amber' as const }
                  : operationStepStatusMeta(entry.batch.status);
              return (
                <button
                  key={entry.request.requestId}
                  type="button"
                  className={styles.batchLookupItem}
                  onClick={() => {
                    setLookupOpen(false);
                    setOpenId(entry.request.requestId);
                  }}
                >
                  <span className={styles.batchLookupItemMain}>
                    <span>{powerActionLabel(entry.request.action)}</span>
                    <span className={styles.mono}>{shortInstanceId(entry.request.requestId)}</span>
                  </span>
                  <Tag size="small" type="light" color={statusMeta.tone}>
                    {statusMeta.label}
                  </Tag>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <>
      <div className={styles.workspaceToolbar}>
        <div className={styles.toolbarLeft}>{toolbarLeft}</div>
        <div className={styles.toolbarRight}>
          {toolbarMeta}
          <Popover
            trigger="click"
            position="bottomRight"
            visible={lookupOpen}
            onVisibleChange={setLookupOpen}
            content={lookupPopoverContent}
          >
            <Button
              theme="light"
              type="tertiary"
              icon={<IconHistory />}
              aria-label="查询批量电源批次"
            >
              批次查询
              {entries.length > 0 ? <span className={styles.toolbarCountPill}>{entries.length}</span> : null}
            </Button>
          </Popover>
        </div>
      </div>

      {selected.length > 0 ? (
        <div className={styles.selectionBar} role="region" aria-label="批量电源操作">
          <div className={styles.selectionInfo}>
            <span className={styles.selectionBadge}>已选 {selected.length} 项</span>
            <span className={styles.selectionNote}>仅当前页（上限 50 项，翻页或刷新后清空）</span>
            {offlineCount > 0 ? (
              <span className={styles.selectionWarning}>
                {dispatchable.length === 0
                  ? `所选 ${offlineCount} 项均节点离线，没有可派发的目标`
                  : `其中 ${offlineCount} 项节点离线，不会派发（其余 ${dispatchable.length} 项仍按所选提交）`}
              </span>
            ) : null}
            <Button size="small" theme="borderless" onClick={onClear}>
              取消选择
            </Button>
          </div>
          <div className={styles.selectionActions}>
            {actions.map((action) => {
              const disabled =
                !validBatchTargets(dispatchable.map((item) => item.id)) ||
                submitting ||
                activeOverlap(action) ||
                (action === 'forceStop' && !forceAvailable);
              const tip =
                action === 'forceStop'
                  ? '立即终止仅适用于全部可派发的所选实例均处于可强停的原停止代次'
                  : `对所选 ${dispatchable.length} 个实例提交批量${powerActionLabel(action)}（由后端逐项核实可用性）`;
              return (
                <Tooltip key={action} content={tip} trigger="hover">
                  <Button
                    size="small"
                    icon={batchActionIcon(action)}
                    theme={action === 'forceStop' ? 'solid' : 'light'}
                    type={
                      action === 'forceStop' || action === 'stop'
                        ? 'danger'
                        : action === 'restart'
                          ? 'warning'
                          : 'primary'
                    }
                    disabled={disabled}
                    onClick={() => setConfirm({ action, targets: [...dispatchable] })}
                  >
                    批量{powerActionLabel(action)}
                  </Button>
                </Tooltip>
              );
            })}
            {isAdmin === true && onDelete !== undefined ? (
              <Tooltip
                content={`对所选 ${selected.length} 个实例发起批量删除：先预览逐项影响，冷静期后确认（仅超级管理）`}
                trigger="hover"
              >
                <Button
                  size="small"
                  icon={<IconDelete />}
                  theme="light"
                  type="danger"
                  disabled={submitting}
                  onClick={onDelete}
                >
                  批量删除
                </Button>
              </Tooltip>
            ) : null}
          </div>
        </div>
      ) : null}

      {entries.length > 0 ? (
        <div className={styles.batchHistoryBar} aria-label="本页批次记录">
          <span className={styles.batchHistoryLabel}>最近批次</span>
          <div className={styles.batchHistoryPills}>
            {entries.map((entry) => {
              const statusMeta = entry.rejected
              ? { label: '未提交', tone: 'red' as const }
              : entry.batch === undefined
                ? { label: '未确认', tone: 'amber' as const }
                : operationStepStatusMeta(entry.batch.status);
              return (
                <Button
                  key={entry.request.requestId}
                  size="small"
                  theme="light"
                  type="tertiary"
                  className={styles.batchHistoryBtn}
                  onClick={() => setOpenId(entry.request.requestId)}
                >
                  <span>{powerActionLabel(entry.request.action)}</span>
                  <span className={styles.mono}>{shortInstanceId(entry.request.requestId)}</span>
                  <Tag size="small" type="light" color={statusMeta.tone}>
                    {statusMeta.label}
                  </Tag>
                </Button>
              );
            })}
          </div>
        </div>
      ) : null}

      <Modal title={confirm === null ? '确认批量电源操作' : `确认批量${powerActionLabel(confirm.action)}`} visible={confirm !== null} maskClosable={false}
        closable={!submitting} closeOnEsc={!submitting} confirmLoading={submitting} cancelButtonProps={{ disabled: submitting }}
        onCancel={() => { if (!submitting) setConfirm(null); }} onOk={() => void submit()} okText="确认提交" cancelText="取消"
        okType={confirm?.action === 'forceStop' || confirm?.action === 'stop' ? 'danger' : 'primary'}>
        <p>将对以下 {confirm?.targets.length ?? 0} 个实例提交一次批量{confirm === null ? '' : powerActionLabel(confirm.action)}；实际结果以各项回执为准。</p>
        {confirm?.action === 'forceStop' ? <p className={styles.warningText}>立即终止只作用于仍等待正常停止的原运行代次，可能丢失未保存的游戏进度；退出结果以节点回执为准。</p> : null}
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
          <p className={styles.batchHint}>关闭只停止本页轮询，后台任务继续；待核查或失败时请核对各项结果，重发需手动操作。</p>
        </div>}
      </Modal>
    </>
  );
}
