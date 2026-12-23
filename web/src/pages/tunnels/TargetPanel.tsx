import { useRef, useState } from 'react';
import { Button, Checkbox, Input, Select, Tag, TextArea } from '@douyinfe/semi-ui';
import { IconEdit, IconPlus, IconSync } from '@douyinfe/semi-icons';
import type { TunnelNodeOptions, TunnelTarget } from '../../api/tunnels';
import { ApiError } from '../../api/http';
import { formatChinaTime, messageOf } from '../../lib/format';
import {
  emptyTargetDraft,
  newRequestId,
  targetDraftFingerprint,
  targetEditBinding,
  targetEditDraft,
  targetReadyForVerify,
  targetSaveFailure,
  targetSaveFailureText,
  targetStateMeta,
  tlsModeLabel,
  tlsModeWarning,
  validateTargetDraft,
  type TargetEditBinding,
  type TargetField,
  type TargetFormDraft,
  type TargetFormErrors,
} from './model';
import styles from './tunnels.module.css';

interface TargetPanelProps {
  nodeId: string;
  nodeName?: string;
  providerId: string;
  options: TunnelNodeOptions;
  /** 其他隧道操作进行中，阻止再次提交 */
  busy: boolean;
  /** 正在提交验证的服务端配置 ID */
  verifyingTargetId: string | null;
  /** 尚无服务端配置时直接展开表单（首次引导第二步） */
  openFormInitially?: boolean;
  /** 节点当前声明了该穿透驱动能力时才允许添加；已有配置仍可核对 */
  canAdd?: boolean;
  /** 节点选项不可用时重试读取 */
  onRetry?: () => void;
  /** 给出原因时禁止新增与验证（例如 Frpc 已登记但程序缺失或摘要不符），已有配置仍可查看 */
  disabledReason?: string;
  onVerify: (target: TunnelTarget) => void | Promise<void>;
  /**
   * 保存服务端配置（200 返回保存结果）。新增不带 existing；编辑带打开时的原节点、配置编号与修订，
   * 保存成功后父页面负责刷新选项并用返回的新修订提交验证。失败抛出错误由表单显示，输入内容保留。
   */
  onSave: (draft: TargetFormDraft, requestId: string, existing?: TargetEditBinding) => Promise<void>;
}

const TLS_OPTIONS = [
  { value: 'system', label: '系统信任（推荐）' },
  { value: 'customCa', label: '自定义 CA 证书' },
  { value: 'encryptionOnly', label: '仅加密（不验证服务端身份）' },
];

/**
 * Frps 服务端配置区：列出该节点已保存的配置与最近验证状态，允许添加、编辑与重新验证；
 * 新增与编辑共用同一张表单，编辑按打开时的原配置编号和修订保存，输入变化才更换请求编号。
 * 凭据只在表单内保留到保存完成，不回显也不复用。
 */
export function TargetPanel({
  nodeId,
  nodeName,
  providerId,
  options,
  busy,
  verifyingTargetId,
  openFormInitially = false,
  canAdd = true,
  onRetry,
  disabledReason,
  onVerify,
  onSave,
}: TargetPanelProps) {
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<TargetEditBinding | null>(null);
  const [draft, setDraft] = useState<TargetFormDraft>(emptyTargetDraft);
  const [errors, setErrors] = useState<TargetFormErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLDivElement | null>(null);
  const formHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const attemptRef = useRef<{ requestId: string; fingerprint: string } | null>(null);

  const blocked = disabledReason !== undefined;
  const showForm = !blocked && (openFormInitially || formOpen || editing !== null);
  const formId = `tunnel-target-form-${nodeId}`;

  const resetForm = () => {
    setDraft(emptyTargetDraft());
    setErrors({});
    setFormError(null);
    setEditing(null);
    attemptRef.current = null;
  };

  const patchField = <K extends TargetField>(field: K, value: TargetFormDraft[K]) => {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setErrors((previous) => {
      if (previous[field] === undefined) {
        return previous;
      }
      const next = { ...previous };
      delete next[field];
      return next;
    });
  };

  const patchClearToken = (checked: boolean) => {
    setDraft((previous) => ({
      ...previous,
      clearToken: checked,
      token: checked ? '' : previous.token,
    }));
    setErrors((previous) => {
      if (previous.token === undefined) {
        return previous;
      }
      const next = { ...previous };
      delete next.token;
      return next;
    });
  };

  const startEdit = (target: TunnelTarget) => {
    const binding = targetEditBinding(nodeId, target);
    if (binding === null) {
      return;
    }
    setEditing(binding);
    setDraft(targetEditDraft(target));
    setErrors({});
    setFormError(null);
    attemptRef.current = null;
    setFormOpen(true);
    window.requestAnimationFrame(() => formHeadingRef.current?.focus());
  };

  const cancelForm = () => {
    resetForm();
    setFormOpen(false);
  };

  const submit = async () => {
    if (saving || blocked) {
      return;
    }
    // 编辑绑定必须仍指向当前节点与有效原修订；不一致时不提交，也不改写绑定
    if (
      editing !== null &&
      (editing.nodeId !== nodeId ||
        editing.targetId.trim() === '' ||
        editing.expectedRevision.trim() === '')
    ) {
      setFormError('编辑目标已失效或不属于当前节点，本次没有提交保存。请取消后在当前节点的配置列表中重新打开编辑。');
      return;
    }
    const validation = validateTargetDraft(draft, { editing: editing !== null });
    setErrors(validation);
    const invalid = Object.keys(validation) as TargetField[];
    if (invalid.length > 0) {
      setFormError('请先修正标记的字段，本次没有提交保存。');
      window.requestAnimationFrame(() => {
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      });
      return;
    }
    const fingerprint = targetDraftFingerprint(providerId, draft, editing ?? undefined);
    const reuse = attemptRef.current !== null && attemptRef.current.fingerprint === fingerprint;
    const requestId = reuse ? attemptRef.current!.requestId : newRequestId();
    attemptRef.current = { requestId, fingerprint };
    setSaving(true);
    setFormError(null);
    try {
      await onSave(draft, requestId, editing ?? undefined);
      resetForm();
      if (!openFormInitially) {
        setFormOpen(false);
      }
    } catch (error: unknown) {
      // 明确的 4xx 拒绝表示本次未保存；409 保留原修订并等待取消重开；网络/超时/5xx 沿用原编号重试
      const kind = targetSaveFailure(error instanceof ApiError ? error.status : undefined);
      if (kind !== 'uncertain') {
        attemptRef.current = null;
      }
      setFormError(targetSaveFailureText(kind, messageOf(error), editing !== null));
    } finally {
      setSaving(false);
    }
  };

  const fieldIds = {
    name: `tunnel-target-name-${nodeId}`,
    serverAddress: `tunnel-target-address-${nodeId}`,
    serverPort: `tunnel-target-port-${nodeId}`,
    tlsMode: `tunnel-target-tls-${nodeId}`,
    serverName: `tunnel-target-server-name-${nodeId}`,
    caPem: `tunnel-target-ca-${nodeId}`,
    token: `tunnel-target-token-${nodeId}`,
  };

  const errorText = (field: TargetField, id: string) =>
    errors[field] === undefined ? null : (
      <p className={styles.fieldError} id={`${id}-error`} role="alert">
        {errors[field]}
      </p>
    );

  const isEditing = editing !== null;
  const formTitle = editing === null ? '添加 Frps 服务端' : `编辑 Frps 服务端「${editing.name}」`;
  const formDescription =
    editing === null
      ? '填写你自备的 Frps 连接信息。保存成功后会自动提交一次连接验证，验证结果以节点回执为准。'
      : '保存时会以本次填写的内容整体替换这条配置；保存成功后自动提交一次连接验证，结果以节点回执为准。';

  return (
    <section className={styles.targetPanel} aria-label="Frps 服务端配置">
      <div className={styles.targetHead}>
        <div className={styles.targetHeadText}>
          <h3 className={styles.subTitle}>Frps 服务端</h3>
          <p className={styles.metaText}>
            节点「{nodeName ?? nodeId}」已保存的自备 Frps 配置。保存后需要验证登录，验证通过才说明客户端能连接该服务端。
          </p>
        </div>
        {!showForm && canAdd && !blocked ? (
          <Button
            icon={<IconPlus />}
            theme="solid"
            type="primary"
            onClick={() => setFormOpen(true)}
          >
            添加 Frps 服务端
          </Button>
        ) : null}
      </div>

      {disabledReason === undefined ? null : (
        <p className={styles.blockerText} id="tunnel-target-blocked" role="status">
          {disabledReason}
        </p>
      )}

      {options.targets.length > 0 ? (
        <ul className={styles.targetList}>
          {options.targets.map((target) => {
            const state = targetStateMeta(target.state);
            const warning = (target.warning ?? '').trim() || tlsModeWarning(target.tlsMode);
            const canVerify = targetReadyForVerify(target);
            const editable = targetEditBinding(nodeId, target) !== null;
            const editingThis = editing !== null && editing.targetId === target.targetId;
            return (
              <li
                className={`${styles.targetRow} ${editingThis ? styles.targetRowEditing : ''}`}
                key={target.targetId}
              >
                <div className={styles.targetMain}>
                  <div className={styles.targetTitleRow}>
                    <strong className={styles.targetName}>{target.name}</strong>
                    <Tag size="small" type="light" color={state.tone}>
                      {state.label}
                    </Tag>
                    <Tag size="small" type="ghost" color="grey">
                      {tlsModeLabel(target.tlsMode)}
                    </Tag>
                  </div>
                  <div className={styles.targetMeta}>
                    <code className={styles.mono}>
                      {target.serverAddress}:{target.serverPort}
                    </code>
                    <span className={styles.targetId}>配置编号 {target.targetId}</span>
                  </div>
                  {warning === '' ? null : <p className={styles.targetWarning}>{warning}</p>}
                  {(() => {
                    const reason = (target.reason ?? '').trim();
                    const observed = (target.observedAt ?? '').trim();
                    if (reason === '' && observed === '') {
                      return null;
                    }
                    const parts: string[] = [];
                    if (reason !== '') {
                      parts.push(`最近核对：${reason}`);
                    }
                    if (observed !== '') {
                      parts.push(`观测时间 ${formatChinaTime(observed)}`);
                    }
                    return <p className={styles.targetReason}>{parts.join(' · ')}</p>;
                  })()}
                </div>
                <div className={styles.targetSide}>
                  <div className={styles.targetActions}>
                    <Button
                      size="small"
                      icon={<IconEdit />}
                      disabled={busy || blocked || !editable || showForm}
                      aria-expanded={editingThis}
                      aria-controls={editingThis ? formId : undefined}
                      aria-describedby={blocked ? 'tunnel-target-blocked' : undefined}
                      aria-label={`编辑服务端「${target.name}」的配置`}
                      onClick={() => startEdit(target)}
                    >
                      {editingThis ? '正在编辑' : '编辑'}
                    </Button>
                    <Button
                      size="small"
                      icon={<IconSync />}
                      loading={verifyingTargetId === target.targetId}
                      disabled={busy || blocked || !canVerify}
                      aria-describedby={blocked ? 'tunnel-target-blocked' : undefined}
                      aria-label={`验证服务端「${target.name}」的连接`}
                      onClick={() => void onVerify(target)}
                    >
                      验证连接
                    </Button>
                  </div>
                  {!canVerify || !editable ? (
                    <span className={styles.targetHint}>
                      {!canVerify ? '缺少配置修订号，请刷新后再试。' : '缺少配置编号，请刷新后再试。'}
                    </span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : showForm ? null : (
        <p className={styles.targetEmpty}>该节点还没有 Frps 服务端配置。添加并验证后即可创建隧道。</p>
      )}

      {!canAdd && options.targets.length === 0 ? (
        <div className={styles.targetEmpty}>
          <p className={styles.targetEmptyText}>
            节点当前未声明 FRP 穿透能力，暂不能添加 Frps 服务端；请确认节点插件与客户端状态后重试。
          </p>
          {onRetry === undefined ? null : (
            <Button size="small" onClick={onRetry}>
              重试读取节点选项
            </Button>
          )}
        </div>
      ) : null}

      {showForm && (canAdd || isEditing) ? (
        <div
          className={styles.formCard}
          id={formId}
          role="group"
          aria-labelledby={`${formId}-title`}
          ref={formRef}
        >
          <div className={styles.formHead}>
            <h4 className={styles.formTitle} id={`${formId}-title`} tabIndex={-1} ref={formHeadingRef}>
              {formTitle}
            </h4>
            {editing === null ? null : (
              <p className={styles.targetId}>配置编号 {editing.targetId}</p>
            )}
            <p className={styles.metaText}>{formDescription}</p>
          </div>

          {editing === null ? null : (
            <p className={styles.formNotice} role="note">
              该配置按本次内容整体替换。令牌、自定义 CA 与证书名称不会回显：原配置用到的凭据需重新填写；自定义 CA 必须重新填写公共证书；证书名称留空时按本次填写的服务端地址校验。
            </p>
          )}

          {formError === null ? null : (
            <p className={styles.formError} role="alert">
              {formError}
            </p>
          )}

          <div className={styles.formGrid}>
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor={fieldIds.name}>
                服务端名称 <span className={styles.required}>必填</span>
              </label>
              <Input
                id={fieldIds.name}
                value={draft.name}
                placeholder="例如 华东入口"
                autoComplete="off"
                spellCheck={false}
                maxLength={240}
                disabled={saving}
                validateStatus={errors.name === undefined ? 'default' : 'error'}
                aria-invalid={errors.name === undefined ? undefined : true}
                aria-describedby={errors.name === undefined ? undefined : `${fieldIds.name}-error`}
                onChange={(value: string) => patchField('name', value)}
              />
              {errorText('name', fieldIds.name)}
            </div>

            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor={fieldIds.serverAddress}>
                服务端地址 <span className={styles.required}>必填</span>
              </label>
              <Input
                id={fieldIds.serverAddress}
                value={draft.serverAddress}
                placeholder="Frps 的主机名或 IP"
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                validateStatus={errors.serverAddress === undefined ? 'default' : 'error'}
                aria-invalid={errors.serverAddress === undefined ? undefined : true}
                aria-describedby={errors.serverAddress === undefined ? undefined : `${fieldIds.serverAddress}-error`}
                onChange={(value: string) => patchField('serverAddress', value)}
              />
              <p className={styles.fieldHint}>
                {editing === null
                  ? '只填写主机名或 IP，不要包含协议、端口或路径。'
                  : draft.serverAddress.trim() === ''
                    ? '未取得经面板核实的原地址（脱敏地址不会填入），请重新填写主机名或 IP。'
                    : '已预填经面板核实的原主机；只填写主机名或 IP，不要包含协议、端口或路径。'}
              </p>
              {errorText('serverAddress', fieldIds.serverAddress)}
            </div>

            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor={fieldIds.serverPort}>
                控制端口 <span className={styles.required}>必填</span>
              </label>
              <Input
                id={fieldIds.serverPort}
                value={draft.serverPort}
                placeholder="7000"
                inputMode="numeric"
                autoComplete="off"
                disabled={saving}
                validateStatus={errors.serverPort === undefined ? 'default' : 'error'}
                aria-invalid={errors.serverPort === undefined ? undefined : true}
                aria-describedby={errors.serverPort === undefined ? undefined : `${fieldIds.serverPort}-error`}
                onChange={(value: string) => patchField('serverPort', value)}
              />
              <p className={styles.fieldHint}>Frps 的绑定端口，1–65535 的整数。</p>
              {errorText('serverPort', fieldIds.serverPort)}
            </div>

            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor={fieldIds.tlsMode}>
                TLS 模式
              </label>
              <Select
                id={fieldIds.tlsMode}
                value={draft.tlsMode}
                optionList={TLS_OPTIONS}
                disabled={saving}
                style={{ width: '100%' }}
                aria-label="TLS 模式"
                validateStatus={errors.tlsMode === undefined ? 'default' : 'error'}
                onChange={(value) => patchField('tlsMode', value as TargetFormDraft['tlsMode'])}
              />
              {draft.tlsMode === 'encryptionOnly' ? (
                <p className={styles.tlsWarn} role="note">
                  仅加密、未验证服务端身份：连接会加密，但不会校验服务端证书。只有在你明确接受该风险时使用；验证失败不会自动切换到此模式。
                </p>
              ) : null}
              {errorText('tlsMode', fieldIds.tlsMode)}
            </div>

            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor={fieldIds.serverName}>
                证书名称（可选）
              </label>
              <Input
                id={fieldIds.serverName}
                value={draft.serverName}
                placeholder="留空表示使用服务端地址"
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                validateStatus={errors.serverName === undefined ? 'default' : 'error'}
                aria-invalid={errors.serverName === undefined ? undefined : true}
                aria-describedby={errors.serverName === undefined ? undefined : `${fieldIds.serverName}-error`}
                onChange={(value: string) => patchField('serverName', value)}
              />
              <p className={styles.fieldHint}>
                {editing === null
                  ? '用于校验服务端证书的主机名；留空时按服务端地址校验。'
                  : '原证书名称不会回显。留空时按本次的服务端地址校验；原配置使用了自定义名称时请重新填写。'}
              </p>
              {errorText('serverName', fieldIds.serverName)}
            </div>

            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor={fieldIds.token}>
                令牌（可选）
              </label>
              <Input
                id={fieldIds.token}
                mode="password"
                value={draft.token}
                placeholder={
                  editing === null
                    ? 'Frps 配置的 token，留空表示不使用'
                    : draft.clearToken
                      ? '已选择不使用令牌'
                      : '重新填写令牌，或勾选下方选项'
                }
                autoComplete="new-password"
                spellCheck={false}
                disabled={saving || (editing !== null && draft.clearToken)}
                validateStatus={errors.token === undefined ? 'default' : 'error'}
                aria-invalid={errors.token === undefined ? undefined : true}
                aria-describedby={errors.token === undefined ? undefined : `${fieldIds.token}-error`}
                onChange={(value: string) => patchField('token', value)}
              />
              <p className={styles.fieldHint}>
                {editing === null
                  ? '令牌只随本次保存提交，保存成功后从页面清空，之后不会回显。'
                  : '已保存的令牌不会回显，请重新填写；如不再使用令牌，请勾选下方选项。'}
              </p>
              {editing === null ? null : (
                <div className={styles.tokenChoice}>
                  <Checkbox
                    checked={draft.clearToken}
                    disabled={saving}
                    onChange={(event) => patchClearToken(event.target.checked === true)}
                    aria-invalid={errors.token === undefined ? undefined : true}
                    aria-describedby={errors.token === undefined ? undefined : `${fieldIds.token}-error`}
                  >
                    不使用令牌（清除已保存的令牌）
                  </Checkbox>
                  <p className={styles.fieldHint}>勾选后本次保存不提交令牌，原令牌会被清除。</p>
                </div>
              )}
              {errorText('token', fieldIds.token)}
            </div>

            {draft.tlsMode === 'customCa' ? (
              <div className={`${styles.field} ${styles.fieldWide}`}>
                <label className={styles.fieldLabel} htmlFor={fieldIds.caPem}>
                  受信 CA 证书（PEM） <span className={styles.required}>必填</span>
                </label>
                <TextArea
                  id={fieldIds.caPem}
                  value={draft.caPem}
                  placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
                  rows={5}
                  disabled={saving}
                  spellCheck={false}
                  validateStatus={errors.caPem === undefined ? 'default' : 'error'}
                  aria-invalid={errors.caPem === undefined ? undefined : true}
                  aria-describedby={errors.caPem === undefined ? undefined : `${fieldIds.caPem}-error`}
                  onChange={(value: string) => patchField('caPem', value)}
                />
                <p className={styles.fieldHint}>
                  {editing === null
                    ? '只填写公共证书，不要包含私钥；上限 64 KiB。'
                    : '原 CA 不会回显，请重新填写公共证书；只填写公共证书，不要包含私钥；上限 64 KiB。'}
                </p>
                {errorText('caPem', fieldIds.caPem)}
              </div>
            ) : null}
          </div>

          <div className={styles.formActions}>
            <Button
              theme="solid"
              type="primary"
              loading={saving}
              disabled={busy && !saving}
              onClick={() => void submit()}
            >
              {editing === null ? '保存并验证' : '保存修改并验证'}
            </Button>
            {openFormInitially && editing === null ? null : (
              <Button disabled={saving} onClick={cancelForm}>
                取消
              </Button>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
