import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Empty, Modal, Skeleton, Tag, Toast } from '@douyinfe/semi-ui';
import { IconDelete, IconEdit, IconHistory, IconPlus, IconRefresh } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../../../components/InlineNotice';
import { DocsGuideButton } from '../../../../components/docsGuide/DocsGuideButton';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../../components/minecraftTheme/MinecraftThemeContext';
import { ApiError } from '../../../../api/http';
import { messageOf } from '../../../../lib/format';
import { createRequestId } from '../../model';
import { instanceDetailApi } from '../api';
import { ScheduleForm } from './ScheduleForm';
import { ScheduleRunsDialog } from './ScheduleRunsDialog';
import {
  FALLBACK_MAX_ACTIVE,
  FALLBACK_MAX_STEPS,
  MAX_SCHEDULE_ACTIONS,
  actionLabel,
  actionSupport,
  actionSummary,
  actionTypesOf,
  buildCreateSchedulePayload,
  buildUpdateSchedulePayload,
  canCreateSchedule,
  defaultTimeZone,
  draftFromSchedule,
  emptyRuleDraft,
  lastRunMeta,
  nextRunText,
  remainingRunsText,
  ruleSummary,
  scheduleStatusMeta,
  unsupportedActionTypes,
  validateScheduleDraft,
  type Schedule,
  type ScheduleCapabilities,
  type ScheduleDraft,
  type ScheduleList,
} from './model';
import shared from '../detail.module.css';
import styles from './schedules.module.css';

export interface SchedulesDialogProps {
  edition?: 'java' | 'bedrock';
  backupDraft?: boolean;
  visible: boolean;
  instanceId: string;
  instanceName: string;
  /** 实例已到期：不再派发新任务，只允许查看、执行记录与删除 */
  expired: boolean;
  /** 实例正在删除流程中 */
  deleting: boolean;
  onClose: () => void;
  /** 保存或删除成功后的通知（用于详情页刷新，不重放任何操作） */
  onChanged?: () => void;
}

type FormMode = { kind: 'create' } | { kind: 'edit'; schedule: Schedule };

const GATE_REASON_ID = 'schedule-gate-reason';

/** 把接口失败翻译成「哪一步失败、原因、能否重试」，版本冲突与结果不明分开说 */
function failureText(error: unknown, action: string): string {
  if (error instanceof ApiError) {
    if (error.status === 409) {
      return `${action}失败：任务或实例已被修改（${error.reason || '版本冲突'}）。请返回列表刷新后再试；当前输入已保留。`;
    }
    if (error.status === 404) {
      return `${action}失败：任务不存在、实例已删除或已失去访问权限（404）。请返回列表刷新核对。`;
    }
    if (error.status === 403) {
      return `${action}失败：没有权限（403）。请联系超级管理核对实例分配与账号状态。`;
    }
    if (error.status === 0) {
      return `${action}未完成：${error.message}。无法确认服务端是否已生效；请刷新列表核对后再决定是否重试，不要重复提交。`;
    }
    return `${action}失败：${error.message}`;
  }
  return `${action}失败：${messageOf(error)}`;
}

function valueOf(input: unknown): string {
  const text = typeof input === 'string' ? input.trim() : '';
  return text === '' ? '未取得' : text;
}

/**
 * 定时任务管理：列表 + 规则/动作编辑 + 执行记录三层，都在当前实例详情内展开。
 * 只消费后端给出的配额、动作能力与任务版本，不自己推断可执行性。
 */
export function SchedulesDialog({
  visible, edition, backupDraft,
  instanceId,
  instanceName,
  expired,
  deleting,
  onClose,
  onChanged,
}: SchedulesDialogProps) {
  const mc = useMinecraftTheme();
  const genericBackup = edition === undefined;
  const [view, setView] = useState<'list' | 'form'>('list');
  const [list, setList] = useState<ScheduleList | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [formMode, setFormMode] = useState<FormMode | null>(null);
  const [draft, setDraft] = useState<ScheduleDraft | null>(null);
  const [requestId, setRequestId] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Schedule | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [runsTarget, setRunsTarget] = useState<Schedule | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const seqRef = useRef(0);
  const listFocusReadyRef = useRef(false);
  const listRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await instanceDetailApi.listSchedules(instanceId);
      if (seqRef.current !== seq) {
        return;
      }
      if (next.instanceId !== undefined && next.instanceId !== instanceId) {
        throw new Error('定时任务列表回显的实例与当前实例不一致，已放弃展示；请关闭后重新打开。');
      }
      setList(next);
    } catch (error: unknown) {
      if (seqRef.current !== seq) {
        return;
      }
      setList(null);
      setLoadError(`读取定时任务失败：${messageOf(error)}`);
    } finally {
      if (seqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [instanceId]);

  // 每次打开、换实例都回到列表并重新读取；关闭后丢弃在途回执
  useEffect(() => {
    if (!visible) {
      seqRef.current += 1;
      setView('list');
      setFormMode(null);
      setDraft(null);
      setSubmitted(false);
      setSaveError(null);
      setDeleteTarget(null);
      setDeleteError(null);
      setRunsTarget(null);
      return;
    }
    setView('list');
    setFormMode(null);
    setDraft(null);
    setSubmitted(false);
    setSaveError(null);
    setList(null);
    setLoading(true);
    void load();
  }, [visible, load]);

  const schedules = useMemo(() => (Array.isArray(list?.schedules) ? list.schedules : []), [list]);
  /** 已用尽是终态：不占配额、不参与同名唯一性；仍然展示在列表里 */
  const unfinished = useMemo(() => schedules.filter((item) => item.status !== 'exhausted'), [schedules]);
  const capabilities: ScheduleCapabilities | undefined = list?.capabilities;
  const maxActive = list?.maxActive !== undefined && list.maxActive > 0 ? list.maxActive : FALLBACK_MAX_ACTIVE;
  const maxSteps = Math.min(
    list?.maxSteps !== undefined && list.maxSteps > 0 ? list.maxSteps : FALLBACK_MAX_STEPS,
    MAX_SCHEDULE_ACTIONS,
  );
  const gate = canCreateSchedule({
    count: unfinished.length,
    maxActive,
    capabilities,
    expired,
    deleting,
  });
  const capabilitiesKnown = capabilities?.actions !== undefined && capabilities?.actions !== null;
  const unsupported = useMemo(() => unsupportedActionTypes(capabilities), [capabilities]);
  const editBlockedReason = !capabilitiesKnown
    ? '没有取得节点动作能力，不能修改任务；可查看执行记录或删除已有任务。'
    : expired
      ? '实例已到期，不再派发新的定时任务；可查看执行记录或删除已有任务。'
      : deleting
        ? '实例正在删除流程中，不能新建或修改定时任务。'
        : undefined;
  const createReason = gate.allowed ? undefined : (gate.reason ?? '当前不能新建定时任务。');

  const validation = useMemo(() => {
    if (draft === null || formMode === null) {
      return null;
    }
    return validateScheduleDraft(draft, {
      capabilities,
      schedules: unfinished.map((item) => ({ id: item.id, name: item.name })),
      selfId: formMode.kind === 'edit' ? formMode.schedule.id : undefined,
      originalActionTypes: formMode.kind === 'edit' ? actionTypesOf(formMode.schedule.actions) : [],
      nowMs: now,
      expired,
      deleting,
      genericBackup,
    });
  }, [capabilities, deleting, draft, expired, formMode, genericBackup, now, unfinished]);

  useEffect(() => {
    if (!visible || view !== 'list') {
      listFocusReadyRef.current = false;
      return;
    }
    // 首次打开交给弹窗自身的焦点处理；从表单返回列表时把焦点放回列表容器
    if (!listFocusReadyRef.current) {
      listFocusReadyRef.current = true;
      return;
    }
    listRef.current?.focus();
  }, [visible, view]);

  const openCreate = () => {
    if (!gate.allowed) {
      return;
    }
    setFormMode({ kind: 'create' });
    setDraft({
      name: backupDraft ? '定时备份' : '',
      rule: emptyRuleDraft(defaultTimeZone()),
      unlimited: true,
      remainingRuns: undefined,
      actions: backupDraft ? [{ type: 'backup', mode: 'stopped', text: '' }] : [],
    });
    setRequestId(createRequestId());
    setSubmitted(false);
    setSaveError(null);
    setNow(Date.now());
    setView('form');
  };

  const prefilled = useRef(false);
  useEffect(() => {
    if (!visible) prefilled.current = false;
    if (visible && backupDraft && !prefilled.current && gate.allowed && capabilities?.actions?.backup?.supported) {
      prefilled.current = true;
      openCreate();
    }
  }, [visible, backupDraft, gate.allowed, capabilities]);

  const openEdit = (schedule: Schedule) => {
    if (editBlockedReason !== undefined) {
      return;
    }
    setFormMode({ kind: 'edit', schedule });
    setDraft(draftFromSchedule(schedule));
    setSubmitted(false);
    setSaveError(null);
    setNow(Date.now());
    setView('form');
  };

  const backToList = () => {
    if (saving) {
      return;
    }
    setView('list');
    setFormMode(null);
    setDraft(null);
    setSubmitted(false);
    setSaveError(null);
  };

  const submit = async () => {
    if (draft === null || formMode === null || saving) {
      return;
    }
    setSubmitted(true);
    const checkedAt = Date.now();
    setNow(checkedAt);
    // 用提交这一刻重新校验：过去时刻一类的判断不能沿用打开表单时的结果
    const current = validateScheduleDraft(draft, {
      capabilities,
      schedules: unfinished.map((item) => ({ id: item.id, name: item.name })),
      selfId: formMode.kind === 'edit' ? formMode.schedule.id : undefined,
      originalActionTypes: formMode.kind === 'edit' ? actionTypesOf(formMode.schedule.actions) : [],
      nowMs: checkedAt,
      expired,
      deleting,
      genericBackup,
    });
    if (!current.ok) {
      setSaveError(
        current.blocked
          ?? (Object.keys(current.fields).length === 1
            ? Object.values(current.fields)[0]
            : '还有字段需要修正，请按标红的说明修改后再保存。'),
      );
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      if (formMode.kind === 'create') {
        const created = await instanceDetailApi.createSchedule(
          instanceId,
          buildCreateSchedulePayload(draft, requestId),
        );
        Toast.success({ content: `已创建定时任务「${created.name}」`, duration: 3 });
      } else {
        const updated = await instanceDetailApi.updateSchedule(
          instanceId,
          formMode.schedule.id,
          buildUpdateSchedulePayload(draft, formMode.schedule.version),
        );
        Toast.success({ content: `已保存定时任务「${updated.name}」`, duration: 3 });
      }
      setView('list');
      setFormMode(null);
      setDraft(null);
      setSubmitted(false);
      await load();
      if (onChanged !== undefined) {
        onChanged();
      }
    } catch (error: unknown) {
      // 失败保留全部输入与当前视图；不解锁重放，由用户核对后决定是否重试
      setSaveError(failureText(error, formMode.kind === 'create' ? '新建任务' : '保存任务'));
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = async () => {
    if (deleteTarget === null || deleteBusy) {
      return;
    }
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await instanceDetailApi.removeSchedule(instanceId, deleteTarget.id, deleteTarget.version);
      Toast.success({ content: `已删除定时任务「${deleteTarget.name}」`, duration: 3 });
      setDeleteTarget(null);
      await load();
      if (onChanged !== undefined) {
        onChanged();
      }
    } catch (error: unknown) {
      setDeleteError(failureText(error, '删除任务'));
    } finally {
      setDeleteBusy(false);
    }
  };

  const title = view === 'form'
    ? formMode?.kind === 'edit'
      ? `编辑定时任务：${formMode.schedule.name}`
      : `新建定时任务：${instanceName}`
    : `定时任务：${instanceName}`;

  const footer = view === 'form' ? (
    <div className={styles.dialogFooter}>
      <Button onClick={backToList} disabled={saving}>
        返回列表
      </Button>
      <Button theme="solid" type="primary" loading={saving} onClick={() => void submit()}>
        {formMode?.kind === 'edit' ? '保存任务' : '创建任务'}
      </Button>
    </div>
  ) : (
    <div className={styles.dialogFooter}>
      <Button theme="solid" type="primary" onClick={onClose}>
        关闭
      </Button>
    </div>
  );

  return (
    <>
      <Modal
        title={
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span>{title}</span>
            <DocsGuideButton articleId="automation" variant="icon" tooltipZIndex={1100} />
          </span>
        }
        visible={visible}
        className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mc, mc.active && shared.mcDetail)}
        width={780}
        style={{ maxWidth: 'calc(100vw - 24px)' }}
        bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
        maskClosable={false}
        closeOnEsc={!saving}
        onCancel={onClose}
        footer={footer}
      >
        {view === 'form' && draft !== null ? (
          <>
            {saveError === null ? null : (
              <div className={styles.topBanner}>
                <InlineNotice type="danger" description={saveError} />
              </div>
            )}
            {validation?.blocked === undefined ? null : (
              <div className={styles.warnBox} role="status">
                {validation.blocked}
              </div>
            )}
            <ScheduleForm
              edition={edition}
              draft={draft}
              onChange={setDraft}
              capabilities={capabilities}
              existing={unfinished.map((item) => ({ id: item.id, name: item.name }))}
              selfId={formMode?.kind === 'edit' ? formMode.schedule.id : undefined}
              originalActionTypes={formMode?.kind === 'edit' ? actionTypesOf(formMode.schedule.actions) : []}
              errors={submitted ? (validation?.fields ?? {}) : {}}
              warnings={submitted ? (validation?.warnings ?? []) : []}
              maxActive={maxActive}
              maxSteps={maxSteps}
              count={unfinished.length}
              disabled={saving}
            />
          </>
        ) : (
          <div ref={listRef} tabIndex={-1}>
            {loading && list === null ? (
              <div className={styles.loadingBox} role="status" aria-live="polite" aria-busy="true">
                <Skeleton active placeholder={<Skeleton.Paragraph rows={8} />} loading />
              </div>
            ) : null}

            {loadError !== null ? (
              <>
                <InlineNotice type="danger" description={loadError} />
                <div className={styles.addRow} style={{ marginBottom: 12 }}>
                  <Button icon={<IconRefresh />} onClick={() => void load()}>
                    重试读取
                  </Button>
                </div>
              </>
            ) : null}

            {loadError === null && list !== null ? (
              <>
                <div className={styles.toolbar}>
                  <p className={styles.metaText}>
                    未结束任务 {unfinished.length}/{maxActive} · 每任务最多 {maxSteps} 步 · 执行开始即消耗一次
                  </p>
                  <div className={styles.toolbarActions}>
                    <Button
                      icon={<IconRefresh />}
                      loading={loading}
                      onClick={() => void load()}
                    >
                      刷新
                    </Button>
                    <Button
                      theme="solid"
                      type="primary"
                      icon={<IconPlus />}
                      disabled={!gate.allowed}
                      aria-describedby={gate.allowed ? undefined : GATE_REASON_ID}
                      onClick={openCreate}
                    >
                      新建任务
                    </Button>
                  </div>
                </div>

                <p className={styles.listHint}>
                  面板停机、节点失联或实例忙碌时错过的时点直接跳过，并记为跳过记录（连续跳过可能合并成一段）；
                  恢复后从下一个未来时点继续，与上一轮未结束重叠而跳过的时点保留原剩余次数。时刻按各任务时区展示。
                </p>

                {createReason === undefined && editBlockedReason === undefined ? null : (
                  <div className={styles.warnBox} id={GATE_REASON_ID} role="status">
                    {createReason === undefined ? null : <p className={styles.metaText}>{createReason}</p>}
                    {editBlockedReason === undefined || editBlockedReason === createReason ? null : (
                      <p className={styles.metaText}>{editBlockedReason}</p>
                    )}
                  </div>
                )}

                {capabilitiesKnown && unsupported.length > 0 ? (
                  <div className={styles.topBanner}>
                    <InlineNotice
                      type="warning"
                      title="当前节点并非支持全部动作"
                      description={`${unsupported
                        .map((item) => `${actionLabel(item.type, genericBackup)}：${item.reason}`)
                        .join('；')}。新建时可选项里这些动作不可选；已存在的任务仍可查看与删除。`}
                    />
                  </div>
                ) : null}

                {capabilitiesKnown ? null : (
                  <div className={styles.warnBox} role="status">
                    没有取得节点动作能力（旧节点或未升级插件）：可查看与删除已有任务，但不能新建或修改；
                    请刷新或按安装入口更新节点插件后再试。
                  </div>
                )}

                {schedules.length === 0 ? (
                  <div className={styles.emptyBox}>
                    <Empty
                      title="还没有定时任务"
                      description={
                        <span className={styles.metaText}>
                          任务由提交者授权执行；撤权、到期或实例删除后停止派发。可用「新建任务」添加第一个。
                        </span>
                      }
                    />
                  </div>
                ) : (
                  <div className={styles.list}>
                    {schedules.map((schedule) => {
                      const statusMeta = scheduleStatusMeta(schedule.status);
                      const last = lastRunMeta(schedule);
                      const ruleZone = valueOf(schedule.rule?.timeZone);
                      const actions = Array.isArray(schedule.actions) ? schedule.actions : [];
                      return (
                        <article
                          className={styles.card}
                          key={schedule.id}
                          aria-label={`定时任务 ${schedule.name}`}
                        >
                          <div className={styles.cardHead}>
                            <div className={styles.cardTitleRow}>
                              <h4 className={styles.cardTitle}>{schedule.name}</h4>
                              <Tag size="small" type="light" color={statusMeta.tone}>
                                {statusMeta.label}
                              </Tag>
                              {typeof schedule.version === 'number' ? (
                                <Tag size="small" type="ghost" color="grey">
                                  版本 {schedule.version}
                                </Tag>
                              ) : null}
                            </div>
                            <div className={styles.cardActions}>
                              <Button
                                size="small"
                                icon={<IconEdit />}
                                disabled={editBlockedReason !== undefined}
                                aria-describedby={editBlockedReason === undefined ? undefined : GATE_REASON_ID}
                                onClick={() => openEdit(schedule)}
                              >
                                编辑
                              </Button>
                              <Button
                                size="small"
                                icon={<IconHistory />}
                                onClick={() => setRunsTarget(schedule)}
                              >
                                记录
                              </Button>
                              <Button
                                size="small"
                                theme="borderless"
                                type="danger"
                                icon={<IconDelete />}
                                onClick={() => {
                                  setDeleteError(null);
                                  setDeleteTarget(schedule);
                                }}
                              >
                                删除
                              </Button>
                            </div>
                          </div>

                          {schedule.status === 'paused' ? (
                            <p className={styles.cardNote} role="status">
                              暂停原因：{valueOf(schedule.pauseReason)}
                            </p>
                          ) : null}

                          <dl className={styles.metaGrid}>
                            <div className={styles.metaItem}>
                              <dt className={styles.metaLabel}>触发规则</dt>
                              <dd className={styles.metaValue}>
                                {ruleSummary(schedule.rule)}
                                <span className={styles.mono}>· {ruleZone}</span>
                              </dd>
                            </div>
                            <div className={styles.metaItem}>
                              <dt className={styles.metaLabel}>剩余次数</dt>
                              <dd className={styles.metaValue}>
                                {remainingRunsText(schedule.remainingRuns, schedule.status)}
                              </dd>
                            </div>
                            <div className={styles.metaItem}>
                              <dt className={styles.metaLabel}>下次执行</dt>
                              <dd className={styles.metaValue}>{nextRunText(schedule)}</dd>
                            </div>
                            <div className={styles.metaItem}>
                              <dt className={styles.metaLabel}>最近结果</dt>
                              <dd className={styles.metaValue}>
                                {last.has ? (
                                  <>
                                    <Tag size="small" type="light" color={last.tone}>
                                      {last.label}
                                    </Tag>
                                    {last.time === '' ? null : (
                                      <span className={styles.mono}>
                                        {last.span ? '跳过区间 ' : ''}
                                        {last.time}
                                      </span>
                                    )}
                                  </>
                                ) : (
                                  last.label
                                )}
                              </dd>
                            </div>
                          </dl>
                          {last.message === '' ? null : <p className={styles.cardNote}>{last.message}</p>}

                          <div className={styles.actionBlock}>
                            <p className={styles.actionBlockTitle}>动作序列（按顺序执行，共 {actions.length} 步）</p>
                            {actions.length === 0 ? (
                              <p className={styles.cardNote}>该任务没有动作记录。</p>
                            ) : (
                              <ol className={styles.actionList}>
                                {actions.map((action, index) => {
                                  const support = actionSupport(capabilities, action.type);
                                  return (
                                    <li className={styles.actionItem} key={`${schedule.id}-action-${index}`}>
                                      {actionSummary(action, genericBackup)}
                                      {support.state === 'supported' ? null : (
                                        <span className={styles.actionUnsupported}>
                                          （当前节点不支持：{support.reason ?? '原因未给出'}）
                                        </span>
                                      )}
                                    </li>
                                  );
                                })}
                              </ol>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </>
            ) : null}
          </div>
        )}
      </Modal>

      <Modal
        title={deleteTarget === null ? '删除定时任务' : `删除定时任务：${deleteTarget.name}`}
        visible={deleteTarget !== null}
        className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mc, mc.active && shared.mcDetail)}
        width={520}
        style={{ maxWidth: 'calc(100vw - 24px)' }}
        maskClosable={false}
        closeOnEsc={!deleteBusy}
        onCancel={() => {
          if (!deleteBusy) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        footer={
          <div className={styles.dialogFooter}>
            <Button
              disabled={deleteBusy}
              onClick={() => {
                setDeleteTarget(null);
                setDeleteError(null);
              }}
            >
              取消
            </Button>
            <Button theme="solid" type="danger" loading={deleteBusy} onClick={() => void confirmDelete()}>
              删除任务
            </Button>
          </div>
        }
      >
        {deleteTarget === null ? null : (
          <>
            <p className={shared.dialogNote}>
              将删除任务「{deleteTarget.name}」，规则为 {ruleSummary(deleteTarget.rule)}。删除后不再触发，
              尚未派发的后续步骤会被撤销；已受理的步骤结果与审计保留，执行记录以面板记录为准。
            </p>
            <dl className={shared.dialogFacts}>
              <div>
                <dt>任务编号</dt>
                <dd className={styles.mono}>{deleteTarget.id}</dd>
              </div>
              <div>
                <dt>任务版本</dt>
                <dd className={styles.mono}>{deleteTarget.version}</dd>
              </div>
              <div>
                <dt>剩余次数</dt>
                <dd>{remainingRunsText(deleteTarget.remainingRuns, deleteTarget.status)}</dd>
              </div>
              <div>
                <dt>下次执行</dt>
                <dd>{nextRunText(deleteTarget)}</dd>
              </div>
            </dl>
            {deleteError === null ? null : <InlineNotice type="danger" description={deleteError} />}
            <p className={shared.fieldHint}>
              删除按当前版本提交；如果任务在这期间被修改过，服务端会拒绝并提示版本冲突，请刷新列表核对后再删除。
            </p>
          </>
        )}
      </Modal>

      {runsTarget === null ? null : (
        <ScheduleRunsDialog
          visible={runsTarget !== null}
          instanceId={instanceId}
          schedule={runsTarget}
          genericBackup={genericBackup}
          onClose={() => setRunsTarget(null)}
        />
      )}
    </>
  );
}
