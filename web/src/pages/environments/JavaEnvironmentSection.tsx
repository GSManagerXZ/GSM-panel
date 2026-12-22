import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, InputNumber, Modal, Select, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconRefresh, IconSearch } from '@douyinfe/semi-icons';
import {
  environmentsApi,
  type EnvironmentOperation,
  type JavaCatalogMatch,
  type JavaInstallation,
  type NodeEnvironments,
} from '../../api/environments';
import { InlineNotice } from '../../components/InlineNotice';
import { isAbortError } from '../../api/requestAbort';
import { messageOf } from '../../lib/format';
import { createRequestId } from '../instances/model';
import {
  bindingReadyText,
  blockingJavaOperation,
  catalogCheckView,
  channelLabel,
  conflictingJavaInstall,
  conflictingJavaUninstall,
  initialJavaSelection,
  installationView,
  javaEnvironmentSummary,
  javaImageManaged,
  javaInstallGate,
  javaRequestKey,
  javaStatusMeta,
  javaTargetKey,
  javaTargetLabel,
  javaTargetOf,
  javaUninstallConfirmState,
  javaUninstallGate,
  javaUninstallReason,
  javaUninstallRequestKey,
  javaUninstallSupported,
  providerChannelOptions,
  retainedEnvironmentRequestCleared,
  retainedEnvironmentOperation,
  reuseRequestId,
  selectionForProvider,
  submitFailureMeta,
  validateJavaMajor,
  type CatalogCheck,
  type JavaSelection,
  type PendingRequest,
} from './model';
import pageStyles from '../page.module.css';
import styles from './environments.module.css';

type NoticeTone = 'success' | 'warning' | 'danger' | 'info';

interface JavaEnvironmentSectionProps {
  nodeId: string;
  env: NodeEnvironments;
  /** 环境快照成功读取序号；用于确认重读发生在本次提交之后 */
  snapshotSeq: number;
  /** 目标节点不可提交（未确定、撤销、离线或维护下线） */
  blocked: boolean;
  onNotice: (tone: NoticeTone, text: string) => void;
  onSubmitted: (operation: EnvironmentOperation) => void;
  onReload: () => void;
  onOpenStarDownloadKey: () => void;
}

/**
 * Java 运行环境：读节点实际预设与发行方，所选条目先查询真实可用性再安装。
 * 安装只提交结构化发行项与通道，不接收下载地址或密钥；星辰加速是否可用由面板后端决定。
 */
export function JavaEnvironmentSection({
  nodeId,
  env,
  snapshotSeq,
  blocked,
  onNotice,
  onSubmitted,
  onReload,
  onOpenStarDownloadKey,
}: JavaEnvironmentSectionProps) {
  const java = env.java;
  const imageManaged = javaImageManaged(java);
  const providers = java.providers;
  const [selection, setSelection] = useState<JavaSelection>(() => initialJavaSelection(java));
  const [check, setCheck] = useState<CatalogCheck | undefined>(undefined);
  const [querying, setQuerying] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [pending, setPending] = useState<PendingRequest & { operationId?: string; baseSeq: number }>();
  /** 每个 JDK UUID 只保留一份卸载提交号：结果未知或待核对时不能悄悄换新号 */
  const [uninstallPending, setUninstallPending] = useState<
    Record<string, PendingRequest & { operationId?: string; baseSeq: number }>
  >({});
  const [uninstallingId, setUninstallingId] = useState('');
  const [confirmUninstall, setConfirmUninstall] = useState<JavaInstallation | undefined>(undefined);
  const providersKey = useMemo(
    () => providers.map((item) => `${item.id}:${(item.channels ?? []).join(',')}`).join('|'),
    [providers],
  );
  const appliedProvidersKey = useRef(providersKey);
  const queryGeneration = useRef(0);
  const queryAbort = useRef<AbortController | undefined>(undefined);
  /** 工作区在提交期间被重建（换节点/换模式）时，迟到的回执不得写进新工作区 */
  const mounted = useRef(true);
  const snapshotSeqRef = useRef(snapshotSeq);
  snapshotSeqRef.current = snapshotSeq;

  // 离开页面、换节点或换模式时取消只读查询并作废在途回执；已提交的安装任务不受影响。
  // StrictMode 会重放 effect：重布置时复位为 true，否则开发环境会把迟到回执全部丢弃。
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queryAbort.current?.abort();
    };
  }, []);

  // 节点返回的发行方变化（插件更新、换节点）时收敛选择，避免保留对方不支持的组合
  useEffect(() => {
    if (appliedProvidersKey.current === providersKey) {
      return;
    }
    appliedProvidersKey.current = providersKey;
    setSelection((previous) =>
      providers.some((item) => item.id === previous.provider)
        ? selectionForProvider(providers, previous.provider, previous)
        : initialJavaSelection(java),
    );
    setCheck(undefined);
  }, [providers, providersKey, java]);

  // 按原操作编号（回执丢失时 requestId 即服务端操作编号）核对：
  // 见到未结束的原操作就记下编号；确定终态立即释放；已确认受理后由更新的可信快照
  // 确认原操作已不在快照里才释放。needsReview 仍可能被后端收口，不能当终态释放。
  useEffect(() => {
    if (pending === undefined) {
      return;
    }
    if (
      retainedEnvironmentRequestCleared({
        pending,
        operations: env.operations,
        snapshotReady: snapshotSeq > pending.baseSeq,
      })
    ) {
      setPending(undefined);
      return;
    }
    const observed = retainedEnvironmentOperation(pending, env.operations);
    if (observed !== undefined && pending.operationId !== observed.operationId) {
      setPending({ ...pending, operationId: observed.operationId });
    }
  }, [env.operations, pending, snapshotSeq]);

  // 卸载请求号同理：只按同一原操作编号释放，不靠目标推断
  useEffect(() => {
    const next = { ...uninstallPending };
    let changed = false;
    for (const [environmentId, item] of Object.entries(uninstallPending)) {
      if (
        retainedEnvironmentRequestCleared({
          pending: item,
          operations: env.operations,
          snapshotReady: snapshotSeq > item.baseSeq,
        })
      ) {
        delete next[environmentId];
        changed = true;
        continue;
      }
      const observed = retainedEnvironmentOperation(item, env.operations);
      if (observed !== undefined && item.operationId !== observed.operationId) {
        next[environmentId] = { ...item, operationId: observed.operationId };
        changed = true;
      }
    }
    if (changed) {
      setUninstallPending(next);
    }
  }, [env.operations, snapshotSeq, uninstallPending]);

  const status = useMemo(() => java.status.trim() === 'ready', [java.status]);
  const statusMeta = javaStatusMeta(java);
  const binding = bindingReadyText(java);
  const target = javaTargetOf(selection);
  const targetKey = javaTargetKey(target);
  const activeCheck = check !== undefined && check.key === targetKey ? check : undefined;
  const checkView = catalogCheckView(activeCheck, targetKey);
  const majorError = validateJavaMajor(selection.major);
  const provider = providers.find((item) => item.id === selection.provider);
  const majorOptions = provider?.majors ?? [];
  const channelOptions = providerChannelOptions(providers, selection.provider);
  const customMajor = provider?.custom === true;
  const presetMajor = majorOptions.length > 0 && majorOptions.includes(Number(selection.major));

  const javaBusy = submitting || uninstallingId !== '';
  const conflictingUninstall = conflictingJavaUninstall(env.operations, java.installations, target);
  const gate = javaInstallGate({
    statusReady: status,
    imageManaged,
    bindable: java.bindingReady === true,
    blocked,
    selection,
    ...(activeCheck === undefined ? {} : { check: activeCheck }),
    ...(conflictingUninstall === undefined ? {} : { conflictingUninstall }),
    submitting: javaBusy,
  });

  const changeSelection = useCallback((patch: Partial<JavaSelection>) => {
    setSelection((previous) => ({ ...previous, ...patch }));
    setCheck(undefined);
  }, []);

  const runQuery = async () => {
    if (target === undefined || querying) {
      return;
    }
    const current = ++queryGeneration.current;
    queryAbort.current?.abort();
    const controller = new AbortController();
    queryAbort.current = controller;
    setQuerying(true);
    const key = javaTargetKey(target);
    try {
      const match: JavaCatalogMatch = await environmentsApi.javaCatalog(nodeId, target, controller.signal);
      if (queryGeneration.current !== current) {
        return;
      }
      setCheck({
        key,
        available: match.available === true,
        ...(match.archive === undefined || match.archive.trim() === '' ? {} : { archive: match.archive }),
      });
    } catch (error: unknown) {
      if (queryGeneration.current !== current || isAbortError(error)) {
        return;
      }
      setCheck({ key, available: false, error: messageOf(error) });
    } finally {
      if (queryGeneration.current === current) {
        setQuerying(false);
      }
    }
  };

  const submit = async () => {
    if (!gate.allowed || target === undefined) {
      return;
    }
    const key = javaRequestKey(nodeId, target);
    const next = reuseRequestId(pending, key, createRequestId);
    setPending({ key, requestId: next.requestId, baseSeq: snapshotSeqRef.current });
    setSubmitting(true);
    try {
      const operation = await environmentsApi.installJava(nodeId, {
        requestId: next.requestId,
        target,
      });
      if (!mounted.current) {
        return;
      }
      setPending({
        key,
        requestId: next.requestId,
        operationId: operation.operationId,
        baseSeq: snapshotSeqRef.current,
      });
      onSubmitted(operation);
      // 只读重读一次：作废提交前发出的旧 GET，避免它晚到覆盖受理结果并停掉轮询；不重发 POST
      onReload();
      onNotice(
        'info',
        `已受理 ${javaTargetLabel(target, providers)} 的安装（操作 ${operation.operationId}）。本页会继续按原编号查询。`,
      );
    } catch (error: unknown) {
      if (!mounted.current) {
        return;
      }
      const failure = submitFailureMeta(error);
      setPending(
        failure.unknown
          ? { key, requestId: next.requestId, baseSeq: snapshotSeqRef.current }
          : undefined,
      );
      onNotice(
        failure.unknown ? 'warning' : 'danger',
        failure.unknown
          ? `提交 ${javaTargetLabel(target, providers)} 安装的结果未知：${failure.text}。请点「刷新」核对原操作；重试会沿用同一请求号，仅派发一次。`
          : `提交 JDK 安装被拒绝：${failure.text}。修正后重试会使用新的请求号。`,
      );
      onReload();
    } finally {
      if (mounted.current) {
        setSubmitting(false);
      }
    }
  };

  /**
   * 卸载节点受管的指定 JDK。先按当前快照复核门禁；提交后按原请求号对账，
   * 结果未知或待核对时保留请求号，不用新号重发。
   */
  const submitUninstall = async (installation: JavaInstallation) => {
    if (javaBusy || installation.state.trim() !== 'ready') {
      return;
    }
    const blocking = blockingJavaOperation(env.operations, installation.environmentId);
    const conflict = conflictingJavaInstall(env.operations, installation);
    const uninstallGate = javaUninstallGate({
      java,
      installation,
      submitting: false,
      blocked,
      ...(blocking === undefined ? {} : { blockingOperation: blocking }),
      ...(conflict === undefined ? {} : { conflictingInstall: conflict }),
    });
    if (!uninstallGate.allowed) {
      onNotice('warning', uninstallGate.reason ?? '当前不能卸载该 JDK。');
      return;
    }
    const name = installationView(installation, providers).title;
    const key = javaUninstallRequestKey(nodeId, installation.environmentId);
    const next = reuseRequestId(uninstallPending[installation.environmentId], key, createRequestId);
    setUninstallPending((current) => ({
      ...current,
      [installation.environmentId]: { key, requestId: next.requestId, baseSeq: snapshotSeqRef.current },
    }));
    setUninstallingId(installation.environmentId);
    try {
      const operation = await environmentsApi.uninstallJava(nodeId, {
        requestId: next.requestId,
        environmentId: installation.environmentId,
      });
      if (!mounted.current) {
        return;
      }
      setUninstallPending((current) => ({
        ...current,
        [installation.environmentId]: {
          key,
          requestId: next.requestId,
          operationId: operation.operationId,
          baseSeq: snapshotSeqRef.current,
        },
      }));
      onSubmitted(operation);
      // 只读重读一次：作废提交前发出的旧 GET，避免它晚到覆盖受理结果并停掉轮询；不重发 POST
      onReload();
      onNotice(
        'info',
        `已受理「${name}」卸载（操作 ${operation.operationId}）。本页会继续查询原操作。`,
      );
    } catch (error: unknown) {
      if (!mounted.current) {
        return;
      }
      const failure = submitFailureMeta(error);
      setUninstallPending((current) => {
        if (failure.unknown) {
          // 结果未知且没有操作编号：保留原请求号，之后只能用同一号核对或重试本次卸载
          return {
            ...current,
            [installation.environmentId]: {
              key,
              requestId: next.requestId,
              baseSeq: snapshotSeqRef.current,
            },
          };
        }
        const cleared = { ...current };
        delete cleared[installation.environmentId];
        return cleared;
      });
      onNotice(
        failure.unknown ? 'warning' : 'danger',
        failure.unknown
          ? `提交「${name}」卸载的结果未知：${failure.text}。请点「重新读取」核对原操作；重试沿用同一请求号，仅派发一次。`
          : `提交「${name}」卸载被拒绝：${failure.text}。请先解绑相关实例并结束运行后再试。`,
      );
      onReload();
    } finally {
      if (mounted.current) {
        setUninstallingId('');
      }
    }
  };

  // 卸载确认期间清单与节点状态可能变化：按当前清单重新找到同 UUID 条目并复核门禁，
  // 条目消失或回退为不可用时不允许继续提交。
  const uninstallConfirm = javaUninstallConfirmState(confirmUninstall, java.installations);
  const uninstallConfirmBlocking =
    uninstallConfirm.installation === undefined
      ? undefined
      : blockingJavaOperation(env.operations, uninstallConfirm.installation.environmentId);
  const uninstallConfirmConflict =
    uninstallConfirm.installation === undefined
      ? undefined
      : conflictingJavaInstall(env.operations, uninstallConfirm.installation);
  const uninstallConfirmGate =
    uninstallConfirm.installation === undefined
      ? undefined
      : javaUninstallGate({
          java,
          installation: uninstallConfirm.installation,
          submitting: javaBusy,
          blocked,
          ...(uninstallConfirmBlocking === undefined ? {} : { blockingOperation: uninstallConfirmBlocking }),
          ...(uninstallConfirmConflict === undefined ? {} : { conflictingInstall: uninstallConfirmConflict }),
        });
  const uninstallConfirmBlocked =
    uninstallConfirm.stale || uninstallConfirmGate === undefined || !uninstallConfirmGate.allowed;
  const closeUninstallConfirm = useCallback(() => {
    if (!javaBusy) {
      setConfirmUninstall(undefined);
    }
  }, [javaBusy]);

  const installations = java.installations;
  const readyCount = installations.filter((item) => item.state.trim() === 'ready').length;
  const starKeyError = (env.starKeyError ?? '').trim();

  return (
    <>
      <div className={pageStyles.surfaceHead}>
        <h2 className={pageStyles.surfaceTitle}>Java 运行环境</h2>
        <div className={pageStyles.actions}>
          <Button
            theme="borderless"
            size="small"
            icon={<IconRefresh />}
            onClick={onReload}
            aria-label="重新读取节点环境"
          >
            重新读取
          </Button>
        </div>
      </div>

      <div className={styles.queryRow}>
        <Tag size="small" type="light" color={statusMeta.tone}>
          {statusMeta.label}
        </Tag>
        <Tag size="small" type="light" color={binding.tone}>
          {binding.label}
        </Tag>
        <span className={styles.rowMeta}>
          {javaEnvironmentSummary(java)}
        </span>
      </div>

      {java.reason === undefined || java.reason.trim() === '' ? null : (
        <InlineNotice type="warning" title="节点给出的原因" description={java.reason} />
      )}

      {status ? null : (
        <InlineNotice
          type="warning"
          title={imageManaged ? '当前无法读取镜像内置 JDK' : '当前不能安装 JDK'}
          description="请按上方节点状态处理后重新读取。已保存的实例绑定保持不变。"
        />
      )}

      {imageManaged ? null : (
        <div className={styles.queryRow}>
          {starKeyError === '' ? (
            <>
              <span className={styles.rowMeta}>
                星辰加速源（面板级）：{env.starKeyConfigured ? '已配置' : '未配置'}
                {env.starKeyConfigured ? ' · 专用通道以实际下载为准' : ' · 使用同源公开通道'}
              </span>
              <Tag size="small" type="light" color={env.starKeyConfigured ? 'green' : 'grey'}>
                {env.starKeyConfigured ? '已配置' : '未配置'}
              </Tag>
            </>
          ) : (
            <>
              <Tag size="small" type="light" color="amber">
                星辰加速源状态未知
              </Tag>
              <span className={styles.rowMeta}>
                无法读取星辰加速 Key 状态：{starKeyError}。这不影响 Java 与 Docker 的读取和安装；
                没有可用 Key 时，星辰下载会走同源公开通道。
              </span>
            </>
          )}
          <Button size="small" theme="borderless" onClick={onOpenStarDownloadKey}>
            前往设置
          </Button>
        </div>
      )}

      {imageManaged ? null : (
        <>
      <div className={styles.formGrid}>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={`${nodeId}-java-provider`}>
            发行方
          </label>
          <Select
            id={`${nodeId}-java-provider`}
            value={selection.provider}
            disabled={!status || providers.length === 0}
            placeholder={providers.length === 0 ? '节点未声明发行方' : '选择发行方'}
            style={{ width: '100%' }}
            optionList={providers.map((item) => ({ value: item.id, label: item.label }))}
            emptyContent="节点没有声明可用的 JDK 发行方"
            onChange={(value) => {
              const nextProvider = String(value ?? '');
              setSelection((previous) => selectionForProvider(providers, nextProvider, previous));
              setCheck(undefined);
            }}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={`${nodeId}-java-major`}>
            主版本
          </label>
          {majorOptions.length > 0 ? (
            <Select
              id={`${nodeId}-java-major`}
              value={presetMajor ? selection.major : customMajor ? 'custom' : selection.major}
              disabled={!status}
              placeholder="选择主版本"
              style={{ width: '100%' }}
              optionList={[
                ...majorOptions.map((major) => ({ value: String(major), label: `Java ${major}` })),
                ...(customMajor ? [{ value: 'custom', label: '自定义主版本' }] : []),
              ]}
              onChange={(value) => {
                const next = String(value ?? '');
                changeSelection({ major: next === 'custom' ? '' : next });
              }}
            />
          ) : (
            <InputNumber
              id={`${nodeId}-java-major`}
              value={validateJavaMajor(selection.major) === undefined ? Number(selection.major) : undefined}
              disabled={!status || !customMajor}
              min={1}
              max={65535}
              precision={0}
              innerButtons
              style={{ width: '100%' }}
              placeholder={customMajor ? '例如 21' : '该发行方未声明主版本'}
              aria-label="Java 主版本"
              onChange={(value) => changeSelection({ major: typeof value === 'number' ? String(value) : '' })}
            />
          )}
          {customMajor && majorOptions.length > 0 && !presetMajor ? (
            <InputNumber
              value={validateJavaMajor(selection.major) === undefined ? Number(selection.major) : undefined}
              disabled={!status}
              min={1}
              max={65535}
              precision={0}
              innerButtons
              style={{ width: '100%' }}
              placeholder="自定义主版本，例如 22"
              aria-label="自定义 Java 主版本"
              onChange={(value) => changeSelection({ major: typeof value === 'number' ? String(value) : '' })}
            />
          ) : null}
          {majorError === undefined || selection.major === '' ? null : (
            <p className={styles.fieldError}>{majorError}</p>
          )}
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={`${nodeId}-java-channel`}>
            通道
          </label>
          <Select
            id={`${nodeId}-java-channel`}
            value={selection.channel}
            disabled={!status || channelOptions.length === 0}
            placeholder="选择通道"
            style={{ width: '100%' }}
            optionList={channelOptions.map((channel) => ({ value: channel, label: channelLabel(channel) }))}
            emptyContent="该发行方没有声明发布通道"
            onChange={(value) => changeSelection({ channel: String(value ?? '') })}
          />
        </div>
      </div>

      <div className={styles.queryRow}>
        <Button
          icon={<IconSearch />}
          loading={querying}
          disabled={!status || target === undefined}
          onClick={() => void runQuery()}
        >
          查询可用性
        </Button>
        <span className={styles.queryResult} role="status">
          {target === undefined ? (
            '先选择发行方、主版本与通道。'
          ) : (
            <>
              <Tag
                size="small"
                type="light"
                color={!checkView.known ? 'grey' : checkView.available ? 'green' : 'red'}
              >
                {!checkView.known ? '未查询' : checkView.available ? '可用' : '不可用'}
              </Tag>
              {checkView.text}
            </>
          )}
        </span>
      </div>
      {target === undefined ? null : (
        <p className={styles.fieldHelp}>
          预设为发行方维护的版本；安装前会查询节点实际可用的资产。
        </p>
      )}

      <div className={styles.actionRow}>
        <Tooltip
          content={gate.allowed ? '安装后需在实例「运行环境」中选择并保存，才会在下次启动生效。' : (gate.reason ?? '')}
          trigger="hover"
        >
          <Button
            theme="solid"
            type="primary"
            loading={submitting}
            disabled={!gate.allowed}
            onClick={() => void submit()}
            aria-describedby={`${nodeId}-java-install-note`}
          >
            安装 JDK
          </Button>
        </Tooltip>
        <p className={styles.actionNote} id={`${nodeId}-java-install-note`}>
          {gate.allowed
            ? '安装由目标节点的持久任务执行，同节点可并存多个版本。'
            : (gate.reason ?? '')}
        </p>
      </div>
        </>
      )}

      <div className={styles.rowHead}>
        <span className={styles.rowTitle}>{imageManaged ? '镜像内置 JDK' : '已安装 JDK'}</span>
        <span className={styles.rowMeta}>
          就绪 {readyCount} 项 · 共 {installations.length} 项
        </span>
      </div>

      {!imageManaged && !javaUninstallSupported(java) && readyCount > 0 ? (
        <p className={styles.fieldHelp}>
          {javaUninstallReason(java)}已安装清单保持只读，卸载入口未开放。
        </p>
      ) : null}

      {!imageManaged && javaUninstallSupported(java) && readyCount > 0 ? (
        <p className={styles.fieldHelp}>
          卸载仅移除该受管 JDK；实例仍在使用时节点会拒绝。
        </p>
      ) : null}

      {installations.length === 0 ? (
        <div className={styles.emptyBox}>
          <p className={styles.rowMeta}>
            {imageManaged
              ? '当前镜像未提供可绑定的内置 JDK；需要时请更换提供内置 JDK 的镜像。'
              : '暂无受管 JDK。安装后可在实例的「运行环境」中绑定。'}
          </p>
        </div>
      ) : (
        <div className={styles.list}>
          {installations.map((installation) => {
            const view = installationView(installation, providers);
            const blocking = blockingJavaOperation(env.operations, installation.environmentId);
            const conflict = conflictingJavaInstall(env.operations, installation);
            const uninstallGate = javaUninstallGate({
              java,
              installation,
              submitting: javaBusy,
              blocked,
              ...(blocking === undefined ? {} : { blockingOperation: blocking }),
              ...(conflict === undefined ? {} : { conflictingInstall: conflict }),
            });
            const uninstallVisible = view.ready && view.environmentId !== '' && javaUninstallSupported(java);
            const blockedHintId = `${nodeId}-java-${installation.environmentId}-uninstall`;
            return (
              <div className={styles.listRow} key={installation.environmentId}>
                <div className={styles.rowHead}>
                  <div className={styles.rowTitleGroup}>
                    <span className={styles.rowTitle}>{view.title}</span>
                    <Tag size="small" type="light" color={view.ready ? 'green' : 'red'}>
                      {view.ready ? '就绪' : '不可用'}
                    </Tag>
                  </div>
                  <div className={styles.rowActions}>
                    <span className={styles.monoId}>{installation.environmentId}</span>
                    {uninstallVisible ? (
                      <Tooltip
                        content={
                          uninstallGate.allowed
                            ? '只卸载该受管 JDK；系统 Java、实例配置与游戏数据保持不变。'
                            : (uninstallGate.reason ?? '当前不能卸载该 JDK。')
                        }
                        trigger="hover"
                      >
                        <Button
                          theme="borderless"
                          type="danger"
                          size="small"
                          loading={uninstallingId === installation.environmentId}
                          disabled={!uninstallGate.allowed}
                          onClick={() => setConfirmUninstall(installation)}
                          aria-label={`卸载 JDK：${view.title}`}
                          {...(blocking === undefined && conflict === undefined
                            ? {}
                            : { 'aria-describedby': blockedHintId })}
                        >
                          卸载 JDK
                        </Button>
                      </Tooltip>
                    ) : null}
                  </div>
                </div>
                <p className={styles.rowMeta}>{view.detail}</p>
                {view.reason === undefined ? null : <p className={styles.fieldError}>{view.reason}</p>}
                {uninstallVisible && (blocking !== undefined || conflict !== undefined) ? (
                  <p className={styles.rowMeta} id={blockedHintId}>
                    {uninstallGate.reason ?? '当前不能卸载该 JDK。'}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {confirmUninstall === undefined ? null : (
        <Modal
          visible
          title="卸载 JDK？"
          width={520}
          style={{ maxWidth: 'calc(100vw - 24px)' }}
          maskClosable={false}
          closable={!javaBusy}
          closeOnEsc={!javaBusy}
          confirmLoading={javaBusy}
          cancelButtonProps={{ disabled: javaBusy }}
          okButtonProps={{ disabled: uninstallConfirmBlocked }}
          okType="danger"
          okText="卸载 JDK"
          cancelText="取消"
          onCancel={closeUninstallConfirm}
          onOk={() => {
            const target = uninstallConfirm.installation;
            if (target === undefined) {
              return;
            }
            void submitUninstall(target).then(() => {
              if (mounted.current) {
                setConfirmUninstall(undefined);
              }
            });
          }}
        >
          <p className={styles.confirmLead}>
            将卸载目标节点受管的这个 JDK 目录。系统 Java、PATH、JAVA_HOME、实例配置和游戏数据都不受影响。
          </p>
          <ul className={styles.confirmFacts}>
            <li>
              <span className={styles.confirmLabel}>目标节点</span>
              <span className={styles.confirmValue}>
                {env.nodeName}（<span className={styles.monoId}>{env.nodeId}</span>）
              </span>
            </li>
            <li>
              <span className={styles.confirmLabel}>JDK</span>
              <span className={styles.confirmValue}>
                {installationView(uninstallConfirm.installation ?? confirmUninstall, providers).title} ·{' '}
                <span className={styles.monoId}>{confirmUninstall.environmentId}</span>
              </span>
            </li>
            <li>
              <span className={styles.confirmLabel}>当前状态</span>
              <span className={styles.confirmValue}>
                {uninstallConfirm.installation === undefined
                  ? '不在当前安装清单中'
                  : uninstallConfirm.installation.state.trim() === 'ready'
                    ? '就绪'
                    : '不可用'}
              </span>
            </li>
            <li>
              <span className={styles.confirmLabel}>卸载范围</span>
              <span className={styles.confirmValue}>
                只移除该受管 JDK；不改系统 Java、实例绑定或已有运行，不删除游戏数据
              </span>
            </li>
          </ul>
          {uninstallConfirm.stale ? (
            <p className={styles.fieldError}>
              {uninstallConfirm.reason ?? '该 JDK 状态已变化；请重新读取后再操作。'}
            </p>
          ) : uninstallConfirmGate === undefined || uninstallConfirmGate.allowed ? (
            <p className={styles.fieldHelp}>
              若仍有实例绑定或旧代正在使用该 JDK，节点会拒绝本次卸载；请先在实例「运行环境」中解绑并结束对应运行后再试。结果未知时保留原操作编号，不要重发。
            </p>
          ) : (
            <p className={styles.fieldError}>{uninstallConfirmGate.reason ?? '当前不能卸载该 JDK。'}</p>
          )}
        </Modal>
      )}
    </>
  );
}
