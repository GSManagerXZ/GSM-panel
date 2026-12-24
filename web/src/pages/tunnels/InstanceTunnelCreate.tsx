import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button, Input, Select } from '@douyinfe/semi-ui';
import { IconChevronLeft, IconClose, IconPlus } from '@douyinfe/semi-icons';
import type {
  TunnelCreatePayload,
  TunnelInstanceOptions,
  TunnelOperation,
  TunnelProvider,
  TunnelTarget,
} from '../../api/tunnels';
import { tunnelsApi } from '../../api/tunnels';
import { ApiError } from '../../api/http';
import { messageOf } from '../../lib/format';
import {
  addPortRow,
  allowedProtocols,
  buildCreatePayload,
  changeRowProtocol,
  createFingerprint,
  initialRows,
  newRequestId,
  protocolChoices,
  protocolLabel,
  providerLabel,
  removePortRow,
  restorePublicFollow,
  rowFieldIds,
  rowsToCreateRows,
  setRowLocalPort,
  setRowPublicPort,
  suggestedPortsFor,
  targetStateMeta,
  validateRows,
  verifiedPortsFor,
  type PortRowDraft,
  type RowError,
  type RowOptions,
  type TrackedOp,
} from './model';
import { InlineNotice } from '../../components/InlineNotice';
import { useMinecraftTheme } from '../../components/minecraftTheme/MinecraftThemeContext';
import styles from './tunnels.module.css';

interface InstanceTunnelCreateProps {
  instanceId: string;
  instanceName: string;
  options: TunnelInstanceOptions;
  /** 已有隧道操作或客户端操作在进行中，阻止再次提交 */
  busy: boolean;
  /** 仅超级管理：去全局内网穿透页面设置 Frps 服务端 */
  onOpenGlobal?: () => void;
  onBack: () => void;
  onRefreshAndBack: () => void;
  onAccepted: (record: TrackedOp, operation: TunnelOperation) => void;
  onPostingChange: (posting: boolean) => void;
  nodeName?: string;
}

function uniqueHints(options: TunnelInstanceOptions, canUseCustomPort: boolean) {
  const seen = new Set<string>();
  return options.ports.filter((port) => {
    if (!canUseCustomPort && port.verified !== true) {
      return false;
    }
    const key = `${port.protocol}:${port.localPort}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/**
 * 实例内创建隧道：先选穿透服务，再选该节点上已保存的 Frps 服务端；
 * 节点与本机地址由后端自动带入，只提交协议、公网端口与本机端口的多行组合。
 * 请求编号在有未确认结果期间保持不变，输入变化或已受理后更换。
 */
export function InstanceTunnelCreate({
  instanceId,
  instanceName,
  options,
  busy,
  onOpenGlobal,
  onBack,
  onRefreshAndBack,
  onAccepted,
  onPostingChange,
  nodeName,
}: InstanceTunnelCreateProps) {
  const mc = useMinecraftTheme();
  // 组件实例前缀 + 永不复用的行 key 共同生成 DOM id，避免多行/多实例出现重复 id 导致 label 串行
  const reactId = useId();
  const idPrefix = `tunnel-create-${reactId.replace(/[^A-Za-z0-9_-]/g, '') || 'instance'}`;
  const ports = useMemo(() => options.ports ?? [], [options.ports]);
  const canUseCustomPort = options.canUseCustomPort === true;
  const providers = options.providers ?? [];
  const firstProvider = providers[0];
  const [providerId, setProviderId] = useState(firstProvider?.providerId ?? '');
  const provider = providers.find((item) => item.providerId === providerId);
  const targets = useMemo(
    () => options.targets.filter((target) => target.providerId === providerId),
    [options.targets, providerId],
  );
  const [targetId, setTargetId] = useState('');
  const target = targets.find((item) => item.targetId === targetId);
  const rowOptions: RowOptions = useMemo(
    () => ({ provider, ports, canUseCustomPort }),
    [provider, ports, canUseCustomPort],
  );
  const [rows, setRows] = useState<PortRowDraft[]>(() => initialRows(rowOptions, 'row'));
  /** 初始行已占用 row-1；之后每次递增且不复用，删除后再添加也不会与旧行冲突 */
  const keySeqRef = useRef(1);
  const [protocolErrors, setProtocolErrors] = useState<Partial<Record<string, RowError>>>({});
  const [providerError, setProviderError] = useState('');
  const [targetError, setTargetError] = useState('');
  const [summary, setSummary] = useState<string[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const attemptRef = useRef<{ requestId: string; fingerprint: string } | null>(null);
  const formRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const nextKey = () => {
    keySeqRef.current += 1;
    return `row-${keySeqRef.current}`;
  };

  const clearRowError = (key: string) => {
    setProtocolErrors((previous) => {
      if (previous[key] === undefined) {
        return previous;
      }
      const next = { ...previous };
      delete next[key];
      return next;
    });
    setSummary([]);
  };

  const changeProvider = (nextProviderId: string) => {
    const nextProvider = providers.find((item) => item.providerId === nextProviderId);
    setProviderId(nextProviderId);
    setTargetId('');
    setProviderError('');
    setTargetError('');
    setSubmitError(null);
    setUncertain(false);
    attemptRef.current = null;
    const nextOptions: RowOptions = { provider: nextProvider, ports, canUseCustomPort };
    setRows(initialRows(nextOptions, nextKey()));
    setProtocolErrors({});
    setSummary([]);
  };

  const changeProtocol = (key: string, nextProtocol: string) => {
    setRows((previous) => changeRowProtocol(previous, key, nextProtocol, rowOptions));
    clearRowError(key);
    attemptRef.current = null;
  };

  const changeLocalPort = (key: string, value: string) => {
    setRows((previous) => setRowLocalPort(previous, key, value));
    clearRowError(key);
    attemptRef.current = null;
  };

  const changePublicPort = (key: string, value: string) => {
    setRows((previous) => setRowPublicPort(previous, key, value));
    clearRowError(key);
    attemptRef.current = null;
  };

  const restoreFollow = (key: string) => {
    setRows((previous) => restorePublicFollow(previous, key));
    setUncertain(false);
    attemptRef.current = null;
  };

  const appendRow = () => {
    setRows((previous) => addPortRow(previous, rowOptions, nextKey()));
    setSummary([]);
    attemptRef.current = null;
  };

  const removeRow = (key: string) => {
    setRows((previous) => removePortRow(previous, key));
    clearRowError(key);
    setUncertain(false);
    attemptRef.current = null;
  };

  const protocols = protocolChoices(provider, rowOptions);
  const hints = uniqueHints(options, canUseCustomPort);

  const validate = useCallback((): boolean => {
    let ok = true;
    if (provider === undefined) {
      setProviderError('请选择穿透服务。');
      ok = false;
    } else {
      setProviderError('');
    }
    if (target === undefined) {
      setTargetError('请选择节点上的 Frps 服务端。');
      ok = false;
    } else if ((target.revision ?? '').trim() === '') {
      setTargetError('该服务端配置缺少修订号，请刷新端口选项后重试。');
      ok = false;
    } else {
      setTargetError('');
    }
    const result = validateRows(rows, rowOptions);
    setProtocolErrors(result.rowErrors);
    setSummary(result.summary);
    if (!result.valid) {
      ok = false;
    }
    if (protocols.length === 0) {
      ok = false;
    }
    return ok;
  }, [provider, protocols.length, rowOptions, rows, target]);

  const focusFirstInvalid = () => {
    window.requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    });
  };

  const submit = async () => {
    if (submitting || busy) {
      return;
    }
    setSubmitError(null);
    if (!validate()) {
      setUncertain(false);
      focusFirstInvalid();
      return;
    }
    if (provider === undefined || target === undefined) {
      return;
    }
    const createRows = rowsToCreateRows(rows);
    if (createRows === null) {
      setSubmitError('端口校验未通过，请修正后再提交。');
      return;
    }
    const fingerprint = createFingerprint(provider.providerId, target.targetId, target.revision, createRows);
    const reuse = attemptRef.current !== null && attemptRef.current.fingerprint === fingerprint;
    const requestId = reuse ? attemptRef.current!.requestId : newRequestId();
    attemptRef.current = { requestId, fingerprint };
    const payload: TunnelCreatePayload = buildCreatePayload(
      provider.providerId,
      target.targetId,
      target.revision,
      createRows,
      requestId,
    );
    setSubmitting(true);
    onPostingChange(true);
    let operation: TunnelOperation;
    try {
      operation = await tunnelsApi.createForInstance(instanceId, payload);
    } catch (error: unknown) {
      if (!mountedRef.current) {
        return;
      }
      setSubmitting(false);
      onPostingChange(false);
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        attemptRef.current = null;
        setUncertain(false);
        setSubmitError(`创建隧道被拒绝：${messageOf(error)}`);
      } else {
        setUncertain(true);
        setSubmitError(
          `创建请求结果未确认：${messageOf(error)}。请先刷新列表核对是否已创建；确认未创建后再提交，未修改表单时会沿用原请求编号。`,
        );
      }
      return;
    }
    // 已受理：后续重试是新的操作；原编号由操作回执持续核对
    attemptRef.current = null;
    setSubmitting(false);
    onPostingChange(false);
    const record: TrackedOp = {
      operationId: operation.id,
      origin: 'instance',
      kind: 'create',
      label: `创建 ${createRows.length} 条隧道（${instanceName}）`,
      requestId,
      instanceId,
      rows: createRows,
      startedAt: Date.now(),
    };
    onAccepted(record, operation);
    onBack();
  };

  return (
    <div className={styles.createView} ref={formRef}>
      <div className={styles.dialogToolbar}>
        <Button icon={<IconChevronLeft />} onClick={onBack} disabled={submitting}>
          返回列表
        </Button>
        <p className={styles.toolbarMeta}>为「{instanceName}」添加内网穿透映射</p>
      </div>

      {options.issue !== undefined && options.issue.trim() !== '' ? (
        <InlineNotice type="warning" title="端口选项读取未完成" description={options.issue} />
      ) : null}

      <div className={styles.createSection}>
        <h3 className={styles.subTitle}>1. 选择穿透服务与 Frps 服务端</h3>
        <div className={styles.fieldGrid}>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor={`${idPrefix}-provider`}>
              穿透服务
            </label>
            <Select
              id={`${idPrefix}-provider`}
              dropdownClassName={mc.active ? mc.dropdownClass : undefined}
              value={providerId === '' ? undefined : providerId}
              placeholder="选择穿透服务"
              optionList={providers.map((item: TunnelProvider) => ({
                value: item.providerId,
                label: providerLabel(item.providerId),
              }))}
              emptyContent="节点没有可用的穿透服务"
              aria-label="穿透服务"
              style={{ width: '100%' }}
              disabled={submitting}
              validateStatus={providerError === '' ? 'default' : 'error'}
              onChange={(value) => changeProvider(String(value))}
            />
            {provider === undefined ? null : (
              <p className={styles.fieldHint}>
                支持协议：{allowedProtocols(provider).map(protocolLabel).join(' / ')}
              </p>
            )}
            {providerError === '' ? null : (
              <p className={styles.fieldError} role="alert">
                {providerError}
              </p>
            )}
          </div>

          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor={`${idPrefix}-target`}>
              Frps 服务端
            </label>
            <Select
              id={`${idPrefix}-target`}
              dropdownClassName={mc.active ? mc.dropdownClass : undefined}
              value={targetId === '' ? undefined : targetId}
              placeholder={providerId === '' ? '请先选择穿透服务' : '选择该节点上的 Frps 服务端'}
              optionList={targets.map((item: TunnelTarget) => ({
                value: item.targetId,
                label: `${item.name}（${targetStateMeta(item.state).label}）`,
              }))}
              emptyContent="该节点尚未配置 Frps 服务端"
              aria-label="Frps 服务端"
              style={{ width: '100%' }}
              disabled={submitting || providerId === '' || targets.length === 0}
              validateStatus={targetError === '' ? 'default' : 'error'}
              onChange={(value) => {
                setTargetId(String(value));
                setTargetError('');
                setSubmitError(null);
                setUncertain(false);
                attemptRef.current = null;
              }}
            />
            {providerId !== '' && targets.length === 0 ? (
              <div className={styles.missingTarget} role="status">
                <p>
                  节点{nodeName === undefined ? '' : `「${nodeName}」`}尚未配置 Frps 服务端。请先在该节点的内网穿透设置中添加并验证服务端，再回来创建。
                </p>
                <div className={styles.missingTargetActions}>
                  {onOpenGlobal === undefined ? null : (
                    <Button size="small" theme="solid" type="primary" onClick={onOpenGlobal}>
                      前往内网穿透页面设置
                    </Button>
                  )}
                  <Button size="small" onClick={onRefreshAndBack}>
                    重新读取并返回列表
                  </Button>
                </div>
                {onOpenGlobal === undefined ? (
                  <p className={styles.fieldHint}>请联系超级管理在该节点上配置 Frps 服务端后重试。</p>
                ) : null}
              </div>
            ) : null}
            {targetError === '' ? null : (
              <p className={styles.fieldError} role="alert">
                {targetError}
              </p>
            )}
          </div>
        </div>

        <dl className={styles.addressFacts}>
          <div>
            <dt>节点地址</dt>
            <dd className={styles.mono}>
              {(options.nodeAddress ?? '').trim() || '后端未返回节点地址'}
              {nodeName === undefined ? null : <span className={styles.factSub}>节点 {nodeName}</span>}
            </dd>
          </div>
          <div>
            <dt>本机地址</dt>
            <dd className={styles.mono}>
              {(options.localAddress ?? '').trim() || '由后端按实例归属带入'}
              <span className={styles.factSub}>由后端确定，浏览器不提交该地址</span>
            </dd>
          </div>
        </dl>
      </div>

      <div className={styles.createSection}>
        <div className={styles.rowsHead}>
          <div>
            <h3 className={styles.subTitle}>2. 端口映射</h3>
            <p className={styles.metaText}>
              公网端口默认跟随本机端口，手动填写后独立保留；可添加多行，逐行提交并核对结果。
              {canUseCustomPort
                ? '本机端口可采用后端建议，也可填写 1–65535 的端口。'
                : '当前账号的本机端口只能从后端已核实的端口中选择。'}
            </p>
          </div>
        </div>

        {hints.length > 0 ? (
          <p className={styles.portSuggestions}>
            <span className={styles.portSuggestionsLabel}>后端端口建议：</span>
            {hints.map((port) => (
              <span key={`${port.protocol}:${port.localPort}`} className={styles.portSuggestion}>
                {protocolLabel(port.protocol)} {port.localPort}
                {port.purpose ? `（${port.purpose}）` : ''}
                {port.verified ? ' · 已核实' : ' · 未核实'}
              </span>
            ))}
          </p>
        ) : (
          <p className={styles.portSuggestions}>
            {canUseCustomPort
              ? '后端未返回端口建议，请在本机端口填写 1–65535 的端口。'
              : '后端未返回该实例已核实的本机端口，当前账号暂不能创建隧道。'}
          </p>
        )}

        {protocols.length === 0 ? (
          <InlineNotice
            type="warning"
            title="没有可用的协议与本机端口"
            description="后端未返回已核实的本机端口，当前账号无法创建隧道。请联系超级管理核对该实例的端口归属后再试。"
          />
        ) : null}

        <div className={styles.rowsTable}>
          <div className={styles.rowsHeader} aria-hidden="true">
            <span>协议</span>
            <span>公网端口</span>
            <span>本机端口</span>
            <span className={styles.rowRemoveHead}>操作</span>
          </div>
          <ul className={styles.rowsList}>
            {rows.map((row, index) => {
              const errors = protocolErrors[row.key] ?? {};
              const suggestions = suggestedPortsFor(ports, row.protocol, canUseCustomPort);
              const verified = verifiedPortsFor(ports, row.protocol);
              const protocolDisabled = submitting || protocols.length <= 1;
              const ids = rowFieldIds(idPrefix, row.key);
              return (
                <li className={styles.rowItem} key={row.key}>
                  <div className={styles.rowGrid}>
                    <div className={styles.rowCell}>
                      <label className={styles.srOnly} htmlFor={ids.protocol}>
                        第 {index + 1} 行协议
                      </label>
                      <Select
                        id={ids.protocol}
                        dropdownClassName={mc.active ? mc.dropdownClass : undefined}
                        value={row.protocol}
                        optionList={protocols.map((item) => ({ value: item, label: protocolLabel(item) }))}
                        style={{ width: '100%' }}
                        disabled={protocolDisabled}
                        validateStatus={errors.protocol === undefined ? 'default' : 'error'}
                        aria-label={`第 ${index + 1} 行协议`}
                        onChange={(value) => changeProtocol(row.key, String(value))}
                      />
                    </div>
                    <div className={styles.rowCell}>
                      <label className={styles.srOnly} htmlFor={ids.publicPort}>
                        第 {index + 1} 行公网端口
                      </label>
                      <Input
                        id={ids.publicPort}
                        value={row.publicPort}
                        inputMode="numeric"
                        autoComplete="off"
                        placeholder="1–65535"
                        disabled={submitting}
                        validateStatus={errors.publicPort === undefined ? 'default' : 'error'}
                        aria-invalid={errors.publicPort === undefined ? undefined : true}
                        aria-describedby={errors.publicPort === undefined ? undefined : ids.publicError}
                        onChange={(value: string) => changePublicPort(row.key, value)}
                      />
                      <div className={styles.rowSub}>
                        {row.publicTouched ? (
                          <>
                            <span>已手动设置</span>
                            <button
                              type="button"
                              className={styles.linkButton}
                              disabled={submitting}
                              onClick={() => restoreFollow(row.key)}
                            >
                              恢复跟随本机
                            </button>
                          </>
                        ) : (
                          <span>跟随本机端口</span>
                        )}
                      </div>
                      {errors.publicPort === undefined ? null : (
                        <p className={styles.rowError} id={ids.publicError} role="alert">
                          {errors.publicPort}
                        </p>
                      )}
                    </div>
                    <div className={styles.rowCell}>
                      <label className={styles.srOnly} htmlFor={ids.localPort}>
                        第 {index + 1} 行本机端口
                      </label>
                      {canUseCustomPort ? (
                        <Input
                          id={ids.localPort}
                          value={row.localPort}
                          inputMode="numeric"
                          autoComplete="off"
                          placeholder={suggestions.length > 0 ? `建议 ${suggestions[0].localPort}` : '1–65535'}
                          disabled={submitting}
                          validateStatus={errors.localPort === undefined ? 'default' : 'error'}
                          aria-invalid={errors.localPort === undefined ? undefined : true}
                          aria-describedby={errors.localPort === undefined ? undefined : ids.localError}
                          onChange={(value: string) => changeLocalPort(row.key, value)}
                        />
                      ) : (
                        <Select
                          id={ids.localPort}
                          dropdownClassName={mc.active ? mc.dropdownClass : undefined}
                          value={row.localPort === '' ? undefined : row.localPort}
                          optionList={verified.map((port) => ({
                            value: String(port.localPort),
                            label: `${port.localPort}${port.purpose ? ` · ${port.purpose}` : ''}`,
                          }))}
                          placeholder={verified.length === 0 ? '该协议无已核实端口' : '选择已核实端口'}
                          emptyContent="该协议没有已核实的本机端口"
                          style={{ width: '100%' }}
                          disabled={submitting || verified.length === 0}
                          validateStatus={errors.localPort === undefined ? 'default' : 'error'}
                          aria-label={`第 ${index + 1} 行本机端口`}
                          onChange={(value) => changeLocalPort(row.key, String(value))}
                        />
                      )}
                      <div className={styles.rowSub}>
                        {canUseCustomPort && suggestions.length > 0 ? (
                          <span>建议 {suggestions.map((port) => port.localPort).join(' / ')}</span>
                        ) : null}
                      </div>
                      {errors.localPort === undefined ? null : (
                        <p className={styles.rowError} id={ids.localError} role="alert">
                          {errors.localPort}
                        </p>
                      )}
                    </div>
                    <div className={`${styles.rowCell} ${styles.rowRemoveCell}`}>
                      <Button
                        theme="borderless"
                        type="danger"
                        icon={<IconClose />}
                        aria-label={`删除第 ${index + 1} 行`}
                        disabled={submitting || rows.length <= 1}
                        onClick={() => removeRow(row.key)}
                      />
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>

        <div>
          <Button icon={<IconPlus />} onClick={appendRow} disabled={submitting}>
            添加一行
          </Button>
        </div>
      </div>

      {summary.length > 0 ? (
        <div role="alert" className={styles.validationSummary}>
          <strong>请先修正以下内容，本次没有提交：</strong>
          <ul>
            {summary.map((line, index) => (
              <li key={`summary-${index}`}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {submitError === null ? null : (
        <InlineNotice
          type={uncertain ? 'warning' : 'danger'}
          title={uncertain ? '提交结果未确认' : '未能创建隧道'}
          description={submitError}
        />
      )}

      <div className={styles.createFooter}>
        <Button
          theme="solid"
          type="primary"
          loading={submitting}
          disabled={busy || protocols.length === 0 || providers.length === 0}
          onClick={() => void submit()}
        >
          创建隧道
        </Button>
        {uncertain && attemptRef.current !== null ? (
          <Button disabled={submitting || busy} onClick={() => void submit()}>
            沿用原编号重试
          </Button>
        ) : null}
        {uncertain ? (
          <Button disabled={submitting} onClick={onRefreshAndBack}>
            刷新列表核对
          </Button>
        ) : null}
        <Button disabled={submitting} theme="borderless" onClick={onBack}>
          取消
        </Button>
      </div>
      <p className={styles.footerHint}>
        提交只表示面板受理，还需等待节点返回结果；进度与失败原因按原操作编号显示在列表中，不会自动重发。
      </p>
    </div>
  );
}
