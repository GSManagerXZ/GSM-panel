import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Modal, Radio, RadioGroup, Tag } from '@douyinfe/semi-ui';
import type { InstanceDetail, InstanceOperationView } from '../../../../api/instances';
import {
  instanceTemplatesApi,
  type TemplateMaintenanceMode,
  type TemplateMaintenancePreview,
} from '../../../../api/instanceTemplates';
import { InlineNotice } from '../../../../components/InlineNotice';
import { messageOf } from '../../../../lib/format';
import { createRequestId } from '../../model';
import {
  buildMaintenancePreviewInput,
  buildReinstallMaintenanceInput,
  buildUpdateMaintenanceInput,
  maintenancePreviewExpired,
  maintenanceReceiptOutcome,
  previewOperationOutcome,
  previewOperationTrustError,
  reinstallVersionCheck,
} from '../../../instanceTemplates/maintenanceModel';
import {
  isDefiniteRejected,
  waitTemplateOperationView,
} from '../../../instanceTemplates/operation';
import { useAsyncTasks } from '../../../../tasks/AsyncTasksProvider';
import { useNodeMode } from '../../../../state/nodeMode/NodeModeProvider';
import styles from '../detail.module.css';

type PreviewState =
  | { phase: 'idle' }
  | { phase: 'pending'; requestId: string; operationId: string }
  | {
      phase: 'unresolved';
      requestId: string;
      operationId: string;
      message: string;
      /** 未取得终态或待核查时可按原编号只读核对；明确失败/无效结果只能重新预览。 */
      canRecheck: boolean;
    }
  | {
      phase: 'ready';
      requestId: string;
      operationId: string;
      preview: TemplateMaintenancePreview;
    };

/**
 * 绑定实例唯一维护入口：只由实例详情打开。
 * - 更新：先 POST 登记影响预览，按原操作编号查到 completed 且带 templatePreview 才显示影响并允许确认；
 * - 重装：不调用预览，按实例详情里的目标、模板、当前版本与清空后果显式确认后直接提交；
 * - 迟到结果按代次丢弃：切换方式/关闭弹窗/版本变化后不得授权当前界面。
 */
export function TemplateMaintenanceDialog({
  visible,
  instance,
  onClose,
  onRefresh,
}: {
  visible: boolean;
  instance: InstanceDetail;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const template = instance.instanceTemplate;
  const nodeMode = useNodeMode();
  const { refresh: refreshTasks } = useAsyncTasks();
  const [mode, setMode] = useState<TemplateMaintenanceMode>('update');
  const [previewState, setPreviewState] = useState<PreviewState>({ phase: 'idle' });
  const [checked, setChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [operationId, setOperationId] = useState('');
  const [result, setResult] = useState<{ tone: 'success' | 'info'; message: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  const modeRef = useRef<TemplateMaintenanceMode>('update');
  const submittingRef = useRef(false);
  /** 预览请求（登记或按原号核对）在首次 await 之前就置位，挡住同一帧内的重复点击。 */
  const previewStartRef = useRef(false);
  const objectSignature = `${instance.id}|${instance.version}|${template?.id ?? ''}|${template?.version ?? ''}`;
  const signatureRef = useRef(objectSignature);

  const resetPreview = (): void => {
    setPreviewState({ phase: 'idle' });
    setChecked(false);
  };
  const beginPreview = (requestId: string, operationIdValue: string): void => {
    setPreviewState({ phase: 'pending', requestId, operationId: operationIdValue });
    setChecked(false);
    setError(null);
    setResult(null);
    setNow(Date.now());
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  // 打开/关闭都作废上一代异步结果；重开回到初始状态。
  useEffect(() => {
    generationRef.current += 1;
    visibleRef.current = visible;
    modeRef.current = 'update';
    submittingRef.current = false;
    previewStartRef.current = false;
    setMode('update');
    resetPreview();
    setSubmitting(false);
    setError(null);
    setOperationId('');
    setResult(null);
    setNow(Date.now());
  }, [visible]);

  // 实例或绑定模板的版本变化后，旧预览不再对应当前对象，必须重新核对；提交中的收尾由 submit 的 finally 负责。
  useEffect(() => {
    if (signatureRef.current === objectSignature) return;
    signatureRef.current = objectSignature;
    generationRef.current += 1;
    previewStartRef.current = false;
    resetPreview();
    setError(null);
  }, [objectSignature]);

  const preview = previewState.phase === 'ready' ? previewState.preview : null;
  const previewPending = previewState.phase === 'pending';
  const previewUnresolved = previewState.phase === 'unresolved' ? previewState : null;
  const previewExpired = preview !== null && maintenancePreviewExpired(preview, now);

  useEffect(() => {
    if (!visible || previewState.phase !== 'ready') return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [visible, previewState.phase]);

  useEffect(() => {
    if (previewExpired) setChecked(false);
  }, [previewExpired]);

  if (template === undefined) return null;

  const state = (instance.state ?? '').trim().toLowerCase();
  const stopped = state === 'stopped' || state === 'exited';
  const blocked =
    instance.status !== 'normal'
      ? '实例当前不在正常可维护状态，请等待其他操作结束或处理节点离线。'
      : !stopped
        ? '请先停止实例；更新与清空重装不会自动停服。'
        : undefined;
  const versions = reinstallVersionCheck(instance);
  const destructive = mode === 'reinstall';

  /** 只接受仍属于当前弹窗、当前 update 方式且未被后续操作取代的预览结果。 */
  const isCurrentPreviewCall = (seq: number): boolean =>
    mountedRef.current &&
    visibleRef.current &&
    generationRef.current === seq &&
    modeRef.current === 'update';

  /** 只按原请求号只读等待预览终态；绝不跟随回执里的其它编号，也不做任何新的 POST。 */
  const settlePreview = async (
    seq: number,
    requestId: string,
    initialView?: InstanceOperationView,
  ): Promise<void> => {
    const waited = await waitTemplateOperationView(
      requestId,
      () => !isCurrentPreviewCall(seq),
      initialView,
    );
    if (!isCurrentPreviewCall(seq)) return;
    if (waited.kind !== 'view') {
      setPreviewState({
        phase: 'unresolved',
        requestId,
        operationId: requestId,
        message: waited.message,
        canRecheck: waited.kind === 'pending',
      });
      return;
    }
    // 终态回执必须同时属于原请求号、预览动作与当前实例；completed 才能展示确认值。
    const trustError = previewOperationTrustError(waited.view, requestId, instance.id);
    if (trustError !== undefined) {
      setPreviewState({
        phase: 'unresolved',
        requestId,
        operationId: requestId,
        message: trustError,
        canRecheck: false,
      });
      return;
    }
    const outcome = previewOperationOutcome(waited.view);
    if (outcome.kind === 'ready') {
      setPreviewState({
        phase: 'ready',
        requestId,
        operationId: requestId,
        preview: outcome.preview,
      });
      setNow(Date.now());
      setChecked(false);
      setError(null);
      return;
    }
    setPreviewState({
      phase: 'unresolved',
      requestId,
      operationId: requestId,
      message: outcome.kind === 'pending' ? '预览操作仍在处理中，尚未取得终态。' : outcome.message,
      canRecheck: outcome.kind === 'needsReview' || outcome.kind === 'pending',
    });
  };

  /** 仅更新方式发起预览：登记原请求后按原号等待；重装不会调用预览接口。 */
  const startPreview = async (): Promise<void> => {
    if (
      submittingRef.current ||
      previewStartRef.current ||
      blocked !== undefined ||
      previewState.phase === 'pending' ||
      modeRef.current !== 'update'
    ) {
      return;
    }
    previewStartRef.current = true;
    const seq = generationRef.current + 1;
    generationRef.current = seq;
    const requestId = createRequestId();
    beginPreview(requestId, requestId);
    try {
      const verified = await nodeMode.verifyTargetContext(nodeMode.contextSignature());
      if (!isCurrentPreviewCall(seq)) return;
      if (!verified.ok) {
        setPreviewState({ phase: 'idle' });
        setError(verified.reason ?? '正式节点模式已变化，本次没有读取维护预览。');
        return;
      }
      let accepted: InstanceOperationView;
      try {
        accepted = await instanceTemplatesApi.previewMaintenance(
          instance.id,
          buildMaintenancePreviewInput(requestId),
        );
      } catch (cause: unknown) {
        if (!isCurrentPreviewCall(seq)) return;
        if (isDefiniteRejected(cause)) {
          setPreviewState({
            phase: 'unresolved',
            requestId,
            operationId: requestId,
            message: `${messageOf(cause)}（未登记预览，原请求编号 ${requestId}）`,
            canRecheck: false,
          });
          return;
        }
        // 回执不明：只按原请求号只读核对，绝不自动重发预览。
        await settlePreview(seq, requestId);
        return;
      }
      if (!isCurrentPreviewCall(seq)) return;
      // POST 回执返回的其它编号一律不作为查询/跟随目标：始终只追自己生成的原请求号。
      await settlePreview(seq, requestId, accepted);
    } finally {
      if (generationRef.current === seq) previewStartRef.current = false;
    }
  };

  /** 对未决预览按原编号只读核对，不重新预览、不授权。 */
  const recheckPreview = async (): Promise<void> => {
    if (
      submittingRef.current ||
      previewStartRef.current ||
      previewUnresolved === null ||
      !previewUnresolved.canRecheck ||
      modeRef.current !== 'update'
    ) {
      return;
    }
    const { requestId } = previewUnresolved;
    previewStartRef.current = true;
    const seq = generationRef.current + 1;
    generationRef.current = seq;
    beginPreview(requestId, requestId);
    try {
      await settlePreview(seq, requestId);
    } finally {
      if (generationRef.current === seq) previewStartRef.current = false;
    }
  };

  const changeMode = (next: TemplateMaintenanceMode): void => {
    if (submittingRef.current || next === modeRef.current) return;
    generationRef.current += 1;
    previewStartRef.current = false;
    modeRef.current = next;
    setMode(next);
    resetPreview();
    setError(null);
    setResult(null);
    setOperationId('');
    setNow(Date.now());
  };

  const applySubmissionReceipt = (
    accepted: InstanceOperationView,
    submittedMode: TemplateMaintenanceMode,
    requestId: string,
  ): void => {
    if (!mountedRef.current) return;
    const outcome = maintenanceReceiptOutcome(accepted, submittedMode, requestId);
    setOperationId(outcome.operationId);
    // 维护提交已经受理/终结：原确认值不再复用，后续要操作必须重新核对。
    resetPreview();
    if (outcome.kind === 'success') {
      setResult({ tone: 'success', message: outcome.message });
      setError(null);
      onRefresh();
    } else if (outcome.kind === 'accepted') {
      setResult({ tone: 'info', message: outcome.message });
      setError(null);
      onRefresh();
    } else {
      setResult(null);
      setError(outcome.message);
    }
    void refreshTasks();
  };

  const handleSubmitError = (cause: unknown, requestId: string): void => {
    resetPreview();
    setResult(null);
    if (isDefiniteRejected(cause)) {
      setError(`维护请求未被受理：${messageOf(cause)}（原请求编号 ${requestId}）；本次没有提交维护，不会自动重试。`);
      return;
    }
    setError(
      `维护请求回执未确认：${messageOf(cause)}。原操作编号 ${requestId} 已保留，请按原编号到任务中心与实例详情核对；不会自动重发。`,
    );
  };

  const submit = async (): Promise<void> => {
    if (submittingRef.current || blocked !== undefined) return;
    let payload: ReturnType<typeof buildUpdateMaintenanceInput>;
    if (destructive) {
      if (!checked) return;
      const latestVersions = reinstallVersionCheck(instance);
      if (!latestVersions.ok) {
        setError(latestVersions.reason);
        return;
      }
      payload = buildReinstallMaintenanceInput(createRequestId(), latestVersions);
    } else {
      if (preview === null || !checked) return;
      if (maintenancePreviewExpired(preview, Date.now())) {
        setChecked(false);
        setError('预览确认已过期，请重新预览；当前没有提交更新。');
        return;
      }
      payload = buildUpdateMaintenanceInput(createRequestId(), preview.confirmation);
    }
    if (payload === null) {
      setError(destructive ? '重装参数不完整，未提交。' : '预览确认值无效，请重新预览。');
      if (!destructive) setPreviewState({ phase: 'idle' });
      return;
    }
    // 在任何 await 之前先占用提交位，阻止连点再次发送维护 POST。
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    setResult(null);
    const submittedMode = payload.mode;
    const requestId = payload.requestId;
    setOperationId(requestId);
    try {
      const verified = await nodeMode.verifyTargetContext(nodeMode.contextSignature());
      if (!mountedRef.current) return;
      if (!verified.ok) {
        setError(verified.reason ?? '正式节点模式已变化，本次没有提交维护。');
        return;
      }
      const accepted = await instanceTemplatesApi.maintainBoundInstance(instance.id, payload);
      applySubmissionReceipt(accepted, submittedMode, requestId);
    } catch (cause: unknown) {
      if (mountedRef.current) handleSubmitError(cause, requestId);
    } finally {
      // 无论节点/实例版本在提交途中是否变化，都由这里统一释放提交位，界面不会永久 loading。
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  /** 关闭前立即作废在本窗口进行的预览查询；即使旧结果随后返回也不能再写回或授权。 */
  const close = (): void => {
    if (submittingRef.current) return;
    generationRef.current += 1;
    previewStartRef.current = false;
    visibleRef.current = false;
    onClose();
  };

  const canConfirmUpdate =
    preview !== null && !previewExpired && checked && !submitting && blocked === undefined;
  const canConfirmReinstall =
    destructive && versions.ok && checked && !submitting && blocked === undefined;
  const showConfirmUpdate = preview !== null && !previewExpired;
  const previewActionLabel =
    previewUnresolved !== null || previewExpired ? '重新预览' : '预览影响';

  return (
    <Modal
      visible={visible}
      title={`按模板维护实例：${instance.name}`}
      width={660}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: 'calc(100vh - 260px)', overflowY: 'auto' }}
      maskClosable={false}
      closable={!submitting}
      closeOnEsc={!submitting}
      onCancel={close}
      footer={
        <div className={styles.dialogFooter}>
          <span className={styles.dialogNote}>关闭页面后节点任务继续；只有可信终态才显示完成。</span>
          <Button disabled={submitting} onClick={close}>关闭</Button>
          {mode === 'update' ? (
            showConfirmUpdate ? (
              <Button
                theme="solid"
                type="primary"
                loading={submitting}
                disabled={!canConfirmUpdate}
                onClick={() => void submit()}
              >
                覆盖同路径文件
              </Button>
            ) : (
              <>
                {previewUnresolved?.canRecheck === true ? (
                  <Button disabled={submitting || previewPending} onClick={() => void recheckPreview()}>
                    按原编号核对
                  </Button>
                ) : null}
                <Button
                  theme="solid"
                  type="primary"
                  loading={previewPending}
                  disabled={submitting || previewPending || blocked !== undefined}
                  onClick={() => void startPreview()}
                >
                  {previewActionLabel}
                </Button>
              </>
            )
          ) : (
            <Button
              theme="solid"
              type="danger"
              loading={submitting}
              disabled={!canConfirmReinstall}
              onClick={() => void submit()}
            >
              清空目录并重装
            </Button>
          )}
        </div>
      }
    >
      <dl className={styles.dialogFacts}>
        <div><dt>目标实例</dt><dd>{instance.name} <span className={styles.mono}>· {instance.id}</span></dd></div>
        <div><dt>绑定模板</dt><dd>{template.name} <span className={styles.mono}>· {template.id} · v{template.version}</span></dd></div>
        <div><dt>节点</dt><dd className={styles.mono}>{instance.nodeId || template.nodeId}</dd></div>
        <div><dt>当前版本</dt><dd>实例 v{instance.version} · 模板 v{template.version}</dd></div>
        <div><dt>实例目录</dt><dd className={styles.mono}>{preview?.workDir ?? instance.workDir}</dd></div>
        <div><dt>当前状态</dt><dd>{instance.state || '未返回'} <Tag size="small">{instance.status === 'normal' ? '正常' : instance.status}</Tag></dd></div>
      </dl>
      {blocked === undefined ? null : <InlineNotice type="warning" title="当前不能维护" description={blocked} />}
      {result === null ? null : <InlineNotice type={result.tone} description={result.message} />}
      {error === null ? null : <div role="alert"><InlineNotice type="danger" description={error} /></div>}
      {operationId !== '' ? <p role="status" aria-live="polite" className={styles.mono}>原操作编号：{operationId}</p> : null}
      <div className={styles.field}>
        <span className={styles.fieldLabel}>维护方式</span>
        <RadioGroup
          type="card"
          direction="vertical"
          value={mode}
          disabled={submitting}
          onChange={(event) => changeMode(String(event.target.value) as TemplateMaintenanceMode)}
          aria-label="选择模板维护方式"
        >
          <Radio value="update"><strong>按模板更新（保留额外文件）</strong><div className={styles.mono}>覆盖模板中存在的同路径文件，补上缺失文件；保留实例额外文件。文件与目录类型冲突时拒绝，不删除其他文件。需先完成后台影响预览。</div></Radio>
          <Radio value="reinstall"><strong>清空后按模板重装</strong><div className={styles.mono}>保留工作目录本体、实例配置、分配和计划；清空该目录内容（含受管备份库与存档索引）后从模板复制。不碰外部挂载或历史目录；不使用更新预览。</div></Radio>
        </RadioGroup>
      </div>
      {mode === 'update' ? (
        preview !== null ? (
          <>
            {previewExpired ? (
              <InlineNotice
                type="warning"
                title="预览确认已过期"
                description="当前确认值已超过有效期，不能提交覆盖；请重新预览并核对新的影响后再确认。"
              />
            ) : null}
            <InlineNotice
              type="warning"
              title="确认覆盖同路径文件"
              description={`将从模板「${preview.templateName}」覆盖 ${preview.workDir} 中同路径文件并补充缺失文件，额外文件保留。实例保持停止，不会删除受管备份库。`}
            />
            <p className={styles.mono}>确认有效期至 {preview.expiresAt}{previewExpired ? '（已过期）' : ''}</p>
            <Checkbox
              checked={checked}
              disabled={submitting || previewExpired}
              onChange={(event) => setChecked(event.target.checked === true)}
            >
              我已核对模板、实例、节点与目录，确认覆盖同路径文件
            </Checkbox>
          </>
        ) : previewState.phase === 'pending' ? (
          <InlineNotice
            type="info"
            title="正在后台核对更新影响"
            description={`已登记预览请求（原操作编号 ${previewState.operationId}）；完成后才能显示影响与勾选覆盖。可关闭本窗口，迟到的结果不会在本窗口授权任何操作。`}
          />
        ) : previewUnresolved !== null ? (
          <InlineNotice
            type={previewUnresolved.canRecheck ? 'warning' : 'danger'}
            title={previewUnresolved.canRecheck ? '预览结果尚未确认' : '读取更新影响预览失败'}
            description={`${previewUnresolved.message}（原操作编号 ${previewUnresolved.operationId}）；未显示确认，也没有提交更新；不会自动重发。`}
          />
        ) : (
          <p className={styles.dialogNote}>先读取更新影响预览。预览会在后台核对，只有原操作完成并返回有效确认值后才会显示影响与确认勾选；确认值有有效期，模板或实例变化后需重新预览。</p>
        )
      ) : versions.ok ? (
        <>
          <InlineNotice
            type="warning"
            title="确认清空实例工作目录内容"
            description={`将清空实例目录 ${instance.workDir} 内全部内容，包括受管备份库 .gsm-game-backups 与 .gsm-mc-saves，然后从模板「${template.name}」（v${versions.templateVersion}）复制。实例保持停止；实例配置、分配、计划和外部挂载保留；历史目录不受影响；此操作不可撤销。`}
          />
          <p className={styles.mono}>目标：{instance.name}（{instance.id}）· 节点 {instance.nodeId || template.nodeId} · 实例 v{versions.instanceVersion} · 模板 v{versions.templateVersion}</p>
          <Checkbox
            checked={checked}
            disabled={submitting}
            onChange={(event) => setChecked(event.target.checked === true)}
          >
            我已核对目标实例、模板、节点、目录与当前版本，确认清空该目录内容（含受管备份库与存档索引）并重装
          </Checkbox>
        </>
      ) : (
        <InlineNotice type="warning" title="当前不能重装" description={versions.reason} />
      )}
    </Modal>
  );
}
