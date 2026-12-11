import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Empty,
  Input,
  InputNumber,
  Skeleton,
  Table,
  Tag,
  Typography,
} from '@douyinfe/semi-ui';
import {
  IconDelete,
  IconPlus,
  IconRefresh,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { ApiError } from '../../api/http';
import { messageOf } from '../../lib/format';
import { useApiResource } from '../../hooks/useApiResource';
import {
  PORT_LEDGER_PAGE_SIZE,
  portPoolApi,
  type NodePortRow,
} from '../../api/portPool';
import {
  addRangeDraft,
  draftFromPool,
  emptyPoolDraft,
  isPoolVersionConflict,
  ledgerEmptyText,
  normalizeDisplayHost,
  poolDirty,
  portStatusMeta,
  protocolNames,
  rangePortCount,
  removeRangeDraft,
  updateRangeDraft,
  validatePoolDraft,
  type PoolDraft,
  type PoolProtocol,
  type RangeDraft,
} from './portPoolModel';
import { isUncertainNodeStatus } from './model';
import pageStyles from '../page.module.css';
import styles from './nodes.module.css';

interface PortPoolSectionProps {
  nodeId: string;
  nodeName: string;
  onNotice: (tone: 'success' | 'warning' | 'danger', text: string) => void;
}

type Tone = 'success' | 'warning' | 'danger';

interface Feedback {
  tone: Tone;
  text: string;
}

function numberValue(value: number | string): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : undefined;
  }
  const text = value.trim();
  if (text === '') {
    return undefined;
  }
  const parsed = Number(text);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
}

function rangeErrorItems(errors: Record<string, string>, protocol: PoolProtocol): string[] {
  return Object.entries(errors)
    .filter(([key]) => key.startsWith(`${protocol}.`))
    .map(([key, message]) => {
      const [, index, field] = key.split('.');
      const position = Number(index) + 1;
      const label = field === 'end' ? '结束端口' : '起始端口';
      return `第 ${Number.isFinite(position) ? position : ''} 段${label}：${message}`;
    });
}

/** 只统计当前已填完整的段，用于范围摘要；保存前仍由 validatePoolDraft 复核 */
function draftPortCount(rows: RangeDraft[]): number {
  return rows.reduce((total, row) => {
    if (
      typeof row.start === 'number' &&
      typeof row.end === 'number' &&
      row.end >= row.start
    ) {
      return total + (row.end - row.start + 1);
    }
    return total;
  }, 0);
}

/**
 * 节点端口池：配置 TCP/UDP 多段闭区间与对外显示地址，并分页查看端口台账。
 * 范围与台账都由面板保存，节点离线时仍能读取；保存带配置版本，冲突时不自动重放。
 */
export function PortPoolSection({ nodeId, nodeName, onNotice }: PortPoolSectionProps) {
  const loadPool = useCallback(() => portPoolApi.getPool(nodeId), [nodeId]);
  const poolResource = useApiResource(loadPool, nodeId);
  const pool = poolResource.data;

  const [draft, setDraft] = useState<PoolDraft>(() => emptyPoolDraft());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [saving, setSaving] = useState(false);
  /** 版本冲突或保存回执不明时，必须先重新读取核对，不允许直接再保存 */
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [page, setPage] = useState(1);
  const appliedRef = useRef<string>('');

  // 首次读回或保存后版本变化时，用服务端规范化结果重建草稿；外部重新读取由下方按钮显式放弃修改
  useEffect(() => {
    if (pool === undefined) {
      return;
    }
    const key = `${nodeId}:${pool.version}`;
    if (appliedRef.current === key) {
      return;
    }
    appliedRef.current = key;
    setDraft(draftFromPool(pool));
    setErrors({});
  }, [nodeId, pool]);

  const loadLedger = useCallback(
    () => portPoolApi.listPorts(nodeId, page, PORT_LEDGER_PAGE_SIZE),
    [nodeId, page],
  );
  const ledger = useApiResource(loadLedger, `${nodeId}:${page}`);
  const ledgerKey = `${nodeId}:${page}`;
  const pageData = ledger.dataKey === ledgerKey ? ledger.data : undefined;

  // 台账总数变小（释放、换号或撤销）时，回落到最后一页，避免停在空页
  useEffect(() => {
    if (pageData === undefined || page <= 1) {
      return;
    }
    if (pageData.items.length === 0 && pageData.total > 0) {
      setPage(Math.max(1, Math.ceil(pageData.total / PORT_LEDGER_PAGE_SIZE)));
    }
  }, [pageData, page]);

  useEffect(() => {
    setPage(1);
    setFeedback(null);
    setErrors({});
    setRefreshRequired(false);
  }, [nodeId]);

  // 草稿与服务端同一版本时才算脏；刚换节点或还没应用服务端值时，不显示「未保存」
  const applied = pool !== undefined && appliedRef.current === `${nodeId}:${pool.version}`;
  const dirty = applied && poolDirty(draft, pool);
  const hostCheck = useMemo(() => normalizeDisplayHost(draft.displayHost), [draft.displayHost]);

  const reloadPool = (discard: boolean) => {
    if (discard) {
      appliedRef.current = '';
      setDraft(draftFromPool(pool));
      setErrors({});
    }
    poolResource.reload();
    ledger.reload();
  };

  const handleSave = async () => {
    if (pool === undefined || saving) {
      return;
    }
    const validation = validatePoolDraft(draft);
    setErrors(validation.errors);
    setFeedback(null);
    if (validation.value === undefined) {
      setFeedback({ tone: 'danger', text: '端口范围或对外显示地址还有无效内容，请按下方提示修正后再保存。' });
      return;
    }
    setSaving(true);
    try {
      await portPoolApi.savePool(nodeId, {
        version: pool.version,
        tcp: validation.value.tcp,
        udp: validation.value.udp,
        displayHost: validation.value.displayHost,
      });
      setRefreshRequired(false);
      onNotice('success', `已保存「${nodeName}」的端口池与对外显示地址；台账正在重新读取。`);
      setPage(1);
      appliedRef.current = '';
      poolResource.reload();
      ledger.reload();
    } catch (error: unknown) {
      const reason = error instanceof ApiError && error.reason !== '' ? error.reason : messageOf(error);
      if (error instanceof ApiError && error.status === 409) {
        const versionConflict = isPoolVersionConflict(error.reason);
        setRefreshRequired(versionConflict);
        setFeedback({
          tone: 'warning',
          text: versionConflict
            ? `保存未完成：${reason}。配置版本已变化，请先「放弃修改并重新读取」核对，再重新保存；当前草稿仍保留。`
            : `保存未完成：${reason}。本次没有自动重试；可调整范围，或先释放相关占用后再保存。`,
        });
      } else if (error instanceof ApiError && isUncertainNodeStatus(error.status)) {
        setRefreshRequired(true);
        setFeedback({
          tone: 'warning',
          text: `保存回执未确认：${reason}。没有自动重试；请先重新读取核对实际范围与版本，再决定是否保存。`,
        });
      } else {
        setRefreshRequired(false);
        setFeedback({ tone: 'danger', text: `保存端口池失败：${reason}` });
      }
    } finally {
      setSaving(false);
    }
  };

  const renderRanges = (protocol: PoolProtocol, label: string) => {
    const rows = draft[protocol];
    const items = rangeErrorItems(errors, protocol);
    return (
      <div className={styles.poolGroup}>
        <div className={styles.poolGroupHead}>
          <span className={styles.poolGroupTitle}>{label}</span>
          <span className={styles.poolGroupMeta}>
            {rows.length === 0 ? '未配置' : `${rows.length} 段 · ${draftPortCount(rows)} 个数字`}
          </span>
          <Button
            size="small"
            icon={<IconPlus />}
            disabled={saving}
            onClick={() => setDraft((previous) => addRangeDraft(previous, protocol))}
          >
            添加范围
          </Button>
        </div>
        {rows.length === 0 ? (
          <p className={styles.poolEmpty}>未配置 {protocol.toUpperCase()} 范围；该协议不会从端口池自动分配端口。</p>
        ) : (
          <div className={styles.rangeList} role="group" aria-label={`${protocol.toUpperCase()} 端口范围`}>
            {rows.map((row, index) => {
              const startError = errors[`${protocol}.${index}.start`];
              const endError = errors[`${protocol}.${index}.end`];
              return (
                <div className={styles.rangeRow} key={`${protocol}-${index}`}>
                  <InputNumber
                    value={row.start}
                    disabled={saving}
                    min={1}
                    max={65535}
                    precision={0}
                    hideButtons
                    placeholder="起始端口"
                    aria-label={`${protocol.toUpperCase()} 第 ${index + 1} 段起始端口`}
                    validateStatus={startError === undefined ? 'default' : 'error'}
                    style={{ width: '100%' }}
                    onChange={(value) =>
                      setDraft((previous) =>
                        updateRangeDraft(previous, protocol, index, { start: numberValue(value) }),
                      )
                    }
                  />
                  <span className={styles.rangeDash} aria-hidden="true">
                    –
                  </span>
                  <InputNumber
                    value={row.end}
                    disabled={saving}
                    min={1}
                    max={65535}
                    precision={0}
                    hideButtons
                    placeholder="结束端口"
                    aria-label={`${protocol.toUpperCase()} 第 ${index + 1} 段结束端口`}
                    validateStatus={endError === undefined ? 'default' : 'error'}
                    style={{ width: '100%' }}
                    onChange={(value) =>
                      setDraft((previous) =>
                        updateRangeDraft(previous, protocol, index, { end: numberValue(value) }),
                      )
                    }
                  />
                  <Button
                    icon={<IconDelete />}
                    theme="borderless"
                    type="danger"
                    disabled={saving}
                    aria-label={`删除 ${protocol.toUpperCase()} 第 ${index + 1} 段范围`}
                    onClick={() =>
                      setDraft((previous) => removeRangeDraft(previous, protocol, index))
                    }
                  />
                </div>
              );
            })}
          </div>
        )}
        {items.length === 0 ? null : (
          <ul className={styles.poolErrorList}>
            {items.map((item) => (
              <li key={item} className={styles.poolError}>
                {item}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  };

  const columns = [
    {
      title: '端口',
      dataIndex: 'port',
      width: 90,
      render: (_value: unknown, row: NodePortRow) => (
        <span className={pageStyles.mono}>{row.port}</span>
      ),
    },
    {
      title: '端口池协议',
      dataIndex: 'poolProtocols',
      width: 140,
      render: (_value: unknown, row: NodePortRow) => (
        <span className={styles.protocolTags}>
          {(row.poolProtocols ?? []).length === 0 ? (
            <span className={styles.poolMuted}>—</span>
          ) : (
            (row.poolProtocols ?? []).map((item) => (
              <Tag key={item} size="small" type="ghost" color="grey">
                {protocolNames([item])}
              </Tag>
            ))
          )}
        </span>
      ),
    },
    {
      title: '归属协议',
      dataIndex: 'protocols',
      width: 120,
      render: (_value: unknown, row: NodePortRow) => (
        <span className={pageStyles.mono}>{protocolNames(row.protocols)}</span>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 110,
      render: (_value: unknown, row: NodePortRow) => {
        const meta = portStatusMeta(row.status);
        return (
          <Tag size="small" type="light" color={meta.tone}>
            {meta.label}
          </Tag>
        );
      },
    },
    {
      title: '占用实例',
      dataIndex: 'instanceName',
      width: 240,
      render: (_value: unknown, row: NodePortRow) => {
        if ((row.instanceId ?? '') === '' && (row.instanceName ?? '') === '') {
          return <span className={styles.poolMuted}>—</span>;
        }
        return (
          <div className={styles.cellStack}>
            <Typography.Text strong ellipsis={{ showTooltip: true }} style={{ maxWidth: 210 }}>
              {row.instanceName ?? '未返回实例名称'}
            </Typography.Text>
            <span className={`${pageStyles.mono} ${styles.nodeMeta}`}>{row.instanceId ?? ''}</span>
          </div>
        );
      },
    },
    {
      title: '用途',
      dataIndex: 'purpose',
      width: 180,
      render: (_value: unknown, row: NodePortRow) =>
        (row.purpose ?? '') === '' ? (
          <span className={styles.poolMuted}>—</span>
        ) : (
          <span className={styles.poolPurpose}>{row.purpose}</span>
        ),
    },
    {
      title: '操作编号',
      dataIndex: 'operationId',
      width: 180,
      render: (_value: unknown, row: NodePortRow) =>
        (row.operationId ?? '') === '' ? (
          <span className={styles.poolMuted}>—</span>
        ) : (
          <span className={`${pageStyles.mono} ${pageStyles.wrapAny} ${styles.poolOperation}`}>
            {row.operationId}
          </span>
        ),
    },
  ];

  if (pool === undefined) {
    return (
      <div className={styles.poolLoading}>
        {poolResource.error === undefined ? (
          <div role="status" aria-live="polite" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={8} />} loading />
          </div>
        ) : (
          <>
            <InlineNotice
              type="danger"
              title="读取端口池失败"
              description={`${poolResource.error}。端口池由面板保存，读取失败通常是面板后端或本地数据库问题；可重试。`}
            />
            <div className={pageStyles.actions}>
              <Button icon={<IconRefresh />} onClick={() => poolResource.reload()}>
                重试读取端口池
              </Button>
            </div>
          </>
        )}
      </div>
    );
  }

  const totalPorts = rangePortCount(pool.tcp) + rangePortCount(pool.udp);
  const ledgerTotal = pageData?.total ?? 0;
  const displayHostError = errors.displayHost ?? hostCheck.error;

  return (
    <div className={styles.poolSection}>
      <p className={pageStyles.sectionHint}>
        每个节点分别配置 TCP、UDP 端口范围，可用同一段数字同时覆盖两种协议。实例只有使用启动命令端口变量或启用
        Docker 自动宿主端口时才申请池端口；未使用这两种方式的实例保留原手动配置路径。
      </p>

      {feedback === null ? null : (
        <InlineNotice type={feedback.tone} description={feedback.text} />
      )}
      {poolResource.error === undefined ? null : (
        <InlineNotice
          type="warning"
          title="刷新端口池失败"
          description={`${poolResource.error}。当前显示上次读取的范围；可重试。`}
        />
      )}

      <section className={styles.subSection} aria-labelledby="node-port-range-title">
        <div className={styles.subHeadRow}>
          <h3 className={styles.subTitle} id="node-port-range-title">
            端口范围与对外地址
          </h3>
          <span className={styles.poolVersion}>
            配置版本 <span className={pageStyles.mono}>{pool.version}</span> · {totalPorts} 个池内数字
          </span>
        </div>

        <div className={styles.poolField}>
          <label className={styles.poolFieldLabel} htmlFor="node-port-display-host">
            对外显示地址（可选）
          </label>
          <Input
            id="node-port-display-host"
            value={draft.displayHost}
            showClear
            disabled={saving}
            autoComplete="off"
            spellCheck={false}
            placeholder="例如 game.example.com 或 203.0.113.10"
            validateStatus={displayHostError === undefined ? 'default' : 'error'}
            onChange={(value) => setDraft((previous) => ({ ...previous, displayHost: value }))}
            aria-describedby="node-port-display-host-help"
            aria-invalid={displayHostError !== undefined}
          />
          <p className={styles.poolFieldHint} id="node-port-display-host-help">
            只用于拼接用户看到的游戏连接地址，不含 http://、路径或管理端口，留空可清除。未填写时使用节点接入地址里的主机；
            节点地址是回环地址时改用浏览器访问面板的主机。它不改变节点拨号、TLS 校验或文件传输。
          </p>
          {displayHostError === undefined ? null : (
            <p className={styles.poolError} role="alert">
              {displayHostError}
            </p>
          )}
          <p className={styles.poolFieldHint}>
            {hostCheck.host === undefined
              ? '地址格式无效，保存前请先修正。'
              : hostCheck.host === ''
                ? '当前未配置对外显示地址。'
                : `将用于拼接：${hostCheck.host.includes(':') && !hostCheck.host.startsWith('[') ? `[${hostCheck.host}]` : hostCheck.host}:<分配端口>`}
          </p>
        </div>

        <div className={styles.rangeGrid}>
          {renderRanges('tcp', 'TCP 范围')}
          {renderRanges('udp', 'UDP 范围')}
        </div>

        <p className={pageStyles.sectionHint}>
          范围缩小或移动不会自动释放已有分配：仍有实例占用时后端会拒绝保存。请先在实例编辑中显式释放或换号，
          再调整范围。范围状态不扫描节点 socket，也不保证数字未被面板以外的程序使用。
        </p>

        <div className={styles.poolActions}>
          <span className={dirty || refreshRequired ? styles.poolDirty : styles.poolClean}>
            {refreshRequired
              ? '需要先重新读取并核对，才能再次保存'
              : dirty
                ? '有未保存的修改'
                : '与已保存配置一致'}
          </span>
          <Button
            icon={<IconRefresh />}
            disabled={saving}
            loading={poolResource.phase === 'loading'}
            onClick={() => reloadPool(dirty || refreshRequired)}
          >
            {dirty || refreshRequired ? '放弃修改并重新读取' : '重新读取'}
          </Button>
          <Button
            theme="solid"
            type="primary"
            loading={saving}
            disabled={saving || !dirty || refreshRequired}
            onClick={() => void handleSave()}
          >
            保存端口池
          </Button>
        </div>
      </section>

      <section className={styles.subSection} aria-labelledby="node-port-ledger-title">
        <div className={styles.subHeadRow}>
          <h3 className={styles.subTitle} id="node-port-ledger-title">
            端口台账
          </h3>
          <span className={styles.poolVersion}>
            共 {ledgerTotal} 个端口 · 每页 {PORT_LEDGER_PAGE_SIZE} 条
          </span>
          <Button
            size="small"
            icon={<IconRefresh />}
            loading={ledger.phase === 'loading'}
            onClick={() => ledger.reload()}
          >
            刷新台账
          </Button>
        </div>

        <p className={pageStyles.sectionHint}>
          只列出配置过的协议池和已认领数字。一个数字在同一节点只归一个实例，即使另一个实例只申请其中一种协议也一样；
          已知旧 Docker 映射不算空闲，冲突或失去核对途径的数字显示为待核查。
        </p>

        <div className={styles.ledgerLegend} aria-label="端口状态说明">
          {(['available', 'reserved', 'assigned', 'needsReview'] as const).map((status) => {
            const meta = portStatusMeta(status);
            return (
              <span key={status} className={styles.ledgerLegendItem}>
                <Tag size="small" type="light" color={meta.tone}>
                  {meta.label}
                </Tag>
                <span className={styles.poolMuted}>
                  {status === 'available'
                    ? '池内且未被占用'
                    : status === 'reserved'
                      ? '已按操作预留，尚未确认实例保存'
                      : status === 'assigned'
                        ? '绑定到实例，按数字跨协议独占'
                        : '回执不明或发现冲突，核实前不可再分配'}
                </span>
              </span>
            );
          })}
        </div>

        {ledger.error === undefined ? null : (
          <InlineNotice
            type="danger"
            title="读取端口台账失败"
            description={`${ledger.error}。台账来自面板本地记录；可重试当前页。`}
          />
        )}

        <Table
          className={`${pageStyles.table} ${pageStyles.tableMin980}`}
          dataSource={pageData?.items ?? []}
          columns={columns}
          rowKey="port"
          loading={ledger.phase === 'loading'}
          pagination={{
            currentPage: page,
            pageSize: PORT_LEDGER_PAGE_SIZE,
            total: ledgerTotal,
            onPageChange: (next: number) => setPage(next),
          }}
          empty={
            <div className={styles.emptyBox}>
              <Empty title="没有可显示的端口" description={ledgerEmptyText(pool)} />
            </div>
          }
        />
      </section>
    </div>
  );
}
