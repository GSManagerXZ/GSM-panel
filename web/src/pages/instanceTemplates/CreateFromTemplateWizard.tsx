import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Input, Radio, RadioGroup, Skeleton, Spin, Steps, Tag, Typography } from '@douyinfe/semi-ui';
import { IconArrowLeft, IconFolderOpen } from '@douyinfe/semi-icons';
import { instancesApi, type InstanceMode, type InstanceOperationView } from '../../api/instances';
import { instanceTemplatesApi, type TemplateView } from '../../api/instanceTemplates';
import { ApiError } from '../../api/http';
import { InlineNotice } from '../../components/InlineNotice';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { useInstanceOptions } from '../instances/useInstanceOptions';
import { useAssignableUsers } from '../instances/useAssignableUsers';
import { useNodeEnvironments } from '../../hooks/useNodeEnvironments';
import { useApiResource } from '../../hooks/useApiResource';
import { gamePresetsApi } from '../../api/gamePresets';
import { PresetPicker } from '../instances/gameConfigs/PresetPicker';
import { InstanceConfigFields } from '../instances/InstanceConfigFields';
import { DirectoryPicker } from '../instances/DirectoryPicker';
import { AssignmentStep } from '../instances/AssignmentStep';
import {
  availableModes,
  buildCreatePayload,
  configDraftFromValue,
  configValueFromDraft,
  createRequestId,
  draftWithDirectoryOptions,
  draftWithMode,
  featuresForMode,
  hasErrors,
  instanceModeLabel,
  isUncertainCreateStatus,
  validateWizardStep,
  workDirViewOf,
  type FieldErrors,
  type WizardDraft,
} from '../instances/model';
import {
  applyTemplateWorkDir,
  buildTemplateCreateDraft,
  preserveTemplateRuntime,
  templateExternalMountCount,
  templateMountSummary,
} from './templateDraft';
import { messageOf } from '../../lib/format';
import pageStyles from '../page.module.css';
import styles from '../instances/instances.module.css';

const STEP_TITLES = ['名称与全新工作目录', '运行规格', '分配与期限', '确认创建'];
const TITLES = ['实例名称', '运行方式与参数', '分配与期限', '确认创建'];

function initialDraft(template: TemplateView): WizardDraft {
  return buildTemplateCreateDraft(template);
}

/** 与普通创建向导的确认页共用同一组事实行样式（窄屏自动改为单列）。 */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.factRow}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * 从模板创建实例：节点与来源固定为模板自身，目录全新，原创建表单字段可编辑。
 * 不借用 NodeModeProvider 的单节点绑定目标，预览不能改变模板节点。
 */
export function CreateFromTemplateWizard({
  template,
  onCancel,
  onCreated,
  onAccepted,
}: {
  template: TemplateView;
  onCancel: () => void;
  /** 只有原操作终态 completed 且带可信实例编号才调用；成功后进入新实例。 */
  onCreated: (instanceId: string, name: string) => void;
  /** 202 受理（pending/running）：回到任务并保留原操作编号，不提前报完成或跳转。 */
  onAccepted: (operationId: string, name: string) => void;
}) {
  const nodeMode = useNodeMode();
  const optionsResource = useInstanceOptions(template.nodeId);
  const options = optionsResource.phase === 'ready' ? optionsResource.data : undefined;
  const [draft, setDraft] = useState<WizardDraft>(() => initialDraft(template));
  const [step, setStep] = useState(0);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [operationId, setOperationId] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const users = useAssignableUsers(step === 2);
  const envResource = useNodeEnvironments(
    template.nodeId,
    draft.mode !== '' && draft.mode !== 'docker',
  );
  const envData = envResource.data;
  const javaBindable = envData?.java.bindingReady === true;
  const loadPresets = useCallback(() => gamePresetsApi.list(), []);
  const presetResource = useApiResource(loadPresets, 'template-create-presets');
  const mounted = useRef(true);
  const requestRef = useRef<{ fingerprint: string; id: string } | null>(null);
  const contextAtOpen = useRef(nodeMode.contextSignature());
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (options === undefined) return;
    setDraft((previous) => {
      const located =
        previous.workDir !== ''
          ? previous
          : { ...draftWithDirectoryOptions(previous, options), createDirectory: true };
      // 新工作目录确定后，把模板内的子挂载改写到新宿主目录下的对应位置；主挂载跟随工作目录。
      return applyTemplateWorkDir(previous, located, template.workDir, options);
    });
  }, [options, template.workDir]);

  const features = useMemo(
    () => (options === undefined || draft.mode === '' ? undefined : featuresForMode(options, draft.mode)),
    [options, draft.mode],
  );
  const ctx = { options, nodeOs: options?.os, now: new Date(), javaBindable };
  const modes = options === undefined ? [] : availableModes(options);
  const skippedExternalMounts = templateExternalMountCount(template);

  const validateTo = (target: number): boolean => {
    let next: FieldErrors = {};
    for (let cursor = 0; cursor < target; cursor += 1) {
      if (cursor === 0) next = { ...next, ...validateWizardStep(3, draft, ctx) };
      if (cursor === 1) next = { ...next, ...validateWizardStep(4, draft, ctx) };
      if (cursor === 2) next = { ...next, ...validateWizardStep(5, draft, ctx) };
    }
    setErrors(next);
    if (hasErrors(next)) {
      setError(Object.values(next).join(' '));
      return false;
    }
    return true;
  };

  /**
   * 只按原操作回执判定：completed 且有非空实例编号才算成功并跳新实例；
   * 202 pending/running 立即回到任务中心，由原编号查证终态，不在向导内轮询或提前报完成。
   */
  const settleCreation = (view: InstanceOperationView, fallbackId: string): void => {
    if (!mounted.current) return;
    const status = (view.status ?? '').trim().toLowerCase();
    const id = (view.id ?? '').trim() || fallbackId;
    setOperationId(id);
    if (status === 'completed') {
      if (typeof view.instanceId === 'string' && view.instanceId !== '') {
        requestRef.current = null;
        setBusy(false);
        onCreated(view.instanceId, draft.name.trim());
        return;
      }
      setBusy(false);
      setError(`操作已结束但未返回实例编号，不能确认创建成功；请保留原操作编号 ${id} 核对，不要重复提交。`);
      return;
    }
    if (status === 'failed') {
      requestRef.current = null;
      setBusy(false);
      setError(`创建失败：${view.message ?? '节点未返回失败原因'}（原操作编号 ${id}）；本次没有自动重试。`);
      return;
    }
    if (status === 'needsreview') {
      setBusy(false);
      setError(`创建结果待核查：${view.message ?? '请保留原操作编号核对'}（原操作编号 ${id}）；任务中心会显示对应任务的状态，核对前不要重复提交。`);
      return;
    }
    setBusy(false);
    onAccepted(id, draft.name.trim());
  };

  const submit = async () => {
    if (busy) return;
    if (!validateTo(3) || options === undefined) return;
    const fingerprint = JSON.stringify([template.id, template.version, draft]);
    if (requestRef.current?.fingerprint !== fingerprint) {
      requestRef.current = { fingerprint, id: createRequestId() };
    }
    const requestId = requestRef.current.id;
    const built = buildCreatePayload({ ...draft, createDirectory: true, nodeId: template.nodeId }, requestId, ctx);
    if (!built.ok) {
      setErrors(built.errors);
      setError(Object.values(built.errors).join(' '));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const check = await nodeMode.verifyTargetContext(contextAtOpen.current);
      if (!check.ok) {
        setError(check.reason ?? '正式节点模式已变化，本次没有提交。');
        setBusy(false);
        return;
      }
      const config = preserveTemplateRuntime(
        built.payload.config,
        built.payload.mode,
        draft.config,
        template.spec,
      );
      const accepted = await instanceTemplatesApi.createInstance(template.nodeId, template.id, {
        ...built.payload,
        config,
        nodeId: template.nodeId,
        createDirectory: true,
        templateVersion: template.version,
      });
      settleCreation(accepted, requestId);
    } catch (cause: unknown) {
      if (cause instanceof ApiError && isUncertainCreateStatus(cause.status)) {
        // 回执不明：只按原请求号只读核对，绝不自动重发创建。
        try {
          const original = await instancesApi.operation(requestId);
          settleCreation(original, requestId);
          return;
        } catch {
          // 原号查证失败时停在不确定态，不自动换号重发。
        }
        if (!mounted.current) return;
        setBusy(false);
        setError(`创建回执未确认：${messageOf(cause)}；原编号 ${requestId}。请到任务中心核对对应任务，不要重复创建。`);
        return;
      }
      if (!mounted.current) return;
      setBusy(false);
      if (!(cause instanceof ApiError)) {
        setError(`创建回执未确认：${messageOf(cause)}；原编号 ${requestId}。网络或本地异常可能发生在已受理之后，请到任务中心核对对应任务，不要重复创建。`);
        return;
      }
      requestRef.current = null;
      setError(`创建实例失败：${messageOf(cause)}。本次没有自动重试。`);
    }
  };

  return (
    <div className={styles.wizard}>
      <div className={styles.wizardHead}>
        <Button icon={<IconArrowLeft />} theme="borderless" disabled={busy} onClick={onCancel}>返回模板</Button>
        <div className={styles.wizardTitleBlock}>
          <Typography.Title heading={3} component="h1" className={styles.title}>从模板创建实例</Typography.Title>
          <p className={styles.wizardLede}>来源模板「{template.name}」；仅在节点 {template.nodeId} 上创建全新目录，创建后自动绑定，初始保持停止。</p>
        </div>
      </div>
      <InlineNotice
        type="info"
        title="模板规格已预填，可编辑"
        description={`实例名称、工作目录与分配不继承模板。Docker 中指向模板目录的挂载会改为跟随新工作目录，模板内子挂载同步重定位到新目录，容器内路径保持不变。固定端口、运行环境与 CPU 绑定按该节点最新能力重新校验；模板改动不会自动推送。${skippedExternalMounts > 0 ? `模板中 ${skippedExternalMounts} 个指向模板目录之外的挂载未预填，如需使用请在运行规格里手动添加。` : ''}`}
      />
      <div className={styles.stepsBar}>
        <Steps type="basic" size="small" current={step} onChange={(next) => { if (!busy && next < step) setStep(next); }}>
          {STEP_TITLES.map((title) => <Steps.Step key={title} title={title} />)}
        </Steps>
      </div>
      <section className={`${pageStyles.surfaceCard} ${styles.stepCard}`} aria-labelledby="template-create-step">
        <div className={styles.stepCardHead}>
          <h2 className={styles.stepTitle} id="template-create-step">{TITLES[step]}</h2>
          <Tag size="small" type="light" color="grey">{step + 1} / 4</Tag>
        </div>
        {options === undefined ? (
          optionsResource.phase === 'error' ? (
            <InlineNotice type="danger" title="读取节点能力失败" description={`${optionsResource.error ?? '节点没有返回原因'}；请返回模板页重试。`} />
          ) : (
            <div role="status" aria-busy="true"><Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading /><span>正在读取模板所在节点的能力与目录授权…</span></div>
          )
        ) : (
          <div className={styles.stepBody}>
            {step === 0 ? (
              <>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="template-instance-name">实例名称</label>
                  <Input id="template-instance-name" value={draft.name} disabled={busy} maxLength={64} onChange={(name) => setDraft((previous) => ({ ...previous, name }))} />
                  {errors.name === undefined ? null : <p className={styles.fieldError} role="alert">{errors.name}</p>}
                </div>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="template-instance-workdir">全新工作目录</label>
                  <div className={styles.workDirRow}>
                    <Input
                      id="template-instance-workdir"
                      value={draft.workDir}
                      disabled={busy}
                      onChange={(workDir) =>
                        setDraft((previous) =>
                          applyTemplateWorkDir(
                            previous,
                            { ...previous, workDir, workDirSource: 'manual', createDirectory: true },
                            template.workDir,
                            options,
                          ),
                        )
                      }
                    />
                    {options.directoryPreview === true && options.directoryBinding === true ? (
                      <Button icon={<IconFolderOpen />} disabled={busy} onClick={() => setPickerOpen(true)}>浏览目录</Button>
                    ) : null}
                  </div>
                  <p className={styles.fieldHelp}>必须是不存在的新目录，提交时由节点创建；不能复用模板目录、源实例目录或已有目录。</p>
                  {errors.workDir === undefined ? null : <p className={styles.fieldError} role="alert">{errors.workDir}</p>}
                </div>
              </>
            ) : null}
            {step === 1 ? (
              <>
                <div className={styles.field}>
                  <span className={styles.fieldLabel}>运行方式</span>
                  <RadioGroup
                    type="button"
                    value={draft.mode}
                    disabled={busy}
                    aria-label="模板实例运行方式"
                    onChange={(event) => {
                      const next = String(event.target.value) as InstanceMode;
                      setDraft((previous) => draftWithMode(previous, next));
                      setErrors({});
                    }}
                  >
                    {modes.map((mode) => <Radio key={mode} value={mode}>{instanceModeLabel(mode)}</Radio>)}
                  </RadioGroup>
                  {!modes.includes(draft.mode as InstanceMode) && draft.mode !== '' ? (
                    <InlineNotice type="warning" description="模板保存的运行方式已不被当前节点支持；请改选可用方式或返回取消。" />
                  ) : null}
                </div>
                <PresetPicker
                  idPrefix="template-instance"
                  value={draft.gamePresetId}
                  onChange={(gamePresetId) => setDraft((previous) => ({ ...previous, gamePresetId }))}
                  presets={presetResource.data?.presets ?? []}
                  phase={presetResource.phase}
                  error={presetResource.error}
                  onReload={presetResource.reload}
                  disabled={busy}
                />
                {draft.mode !== '' && features !== undefined ? (
                  <InstanceConfigFields
                    mode={draft.mode}
                    value={configValueFromDraft(draft.mode, draft.config)}
                    features={features}
                    disabled={busy}
                    errors={errors}
                    workDir={draft.workDir}
                    workDirSource={workDirViewOf(draft) === 'file' ? 'preview' : 'manual'}
                    imageOptions={options.images ?? []}
                    idPrefix="template-instance-config"
                    {...(draft.mode !== 'docker'
                      ? {
                          environment: {
                            selection: draft.config.environmentId,
                            saved: '',
                            installations: envData?.java.installations,
                            providers: envData?.java.providers,
                            phase: envResource.phase,
                            ...(envResource.error === undefined ? {} : { loadError: envResource.error }),
                            ...(errors.environmentId === undefined ? {} : { error: errors.environmentId }),
                            bindingReady: javaBindable,
                            statusReady: envData === undefined ? undefined : envData.java.status === 'ready',
                            onChange: (next: string) =>
                              setDraft((previous) => ({
                                ...previous,
                                config: { ...previous.config, environmentId: next },
                              })),
                          },
                        }
                      : {})}
                    cpuCores={
                      draft.mode === 'pty' || features.cpuCores !== true
                        ? undefined
                        : {
                            text: draft.config.cpuCores,
                            onChange: (text: string) =>
                              setDraft((previous) => ({
                                ...previous,
                                config: { ...previous.config, cpuCores: text },
                              })),
                          }
                    }
                    onChange={(next) => setDraft((previous) => ({ ...previous, config: configDraftFromValue(draft.mode as InstanceMode, next, previous.config) }))}
                  />
                ) : null}
                {draft.mode === 'pty' || draft.mode === 'docker' ? (
                  <div className={styles.field}>
                    <label className={styles.fieldLabel} htmlFor="template-instance-stop">停止输入（可选）</label>
                    <Input id="template-instance-stop" value={draft.config.stopInput} disabled={busy} onChange={(value) => setDraft((previous) => ({ ...previous, config: { ...previous.config, stopInput: value } }))} />
                  </div>
                ) : null}
              </>
            ) : null}
            {step === 2 && features !== undefined ? (
              <AssignmentStep
                draft={draft}
                onChange={setDraft}
                errors={errors}
                users={users.items}
                usersPhase={users.phase}
                usersError={users.error}
                hasMoreUsers={users.nextBefore !== undefined}
                onLoadMoreUsers={users.loadMore}
                onReloadUsers={users.reload}
                mode={draft.mode}
                features={features}
              />
            ) : null}
            {step === 3 ? (
              <section className={styles.confirmBox} aria-labelledby="template-confirm-title">
                <h3 className={styles.confirmTitle} id="template-confirm-title">确认提交内容</h3>
                <dl className={styles.confirmList}>
                  <Fact label="模板">{template.name} · v{template.version}</Fact>
                  <Fact label="节点"><span className={styles.mono}>{template.nodeId}</span></Fact>
                  <Fact label="实例名称">{draft.name.trim() === '' ? '未填写' : draft.name.trim()}</Fact>
                  <Fact label="全新目录">
                    <span className={styles.mono}>{draft.workDir === '' ? '未选择' : draft.workDir}</span>
                    <span className={styles.summaryMeta}>提交时由节点创建，不复用模板目录或已有目录</span>
                  </Fact>
                  <Fact label="运行方式">{draft.mode === '' ? '未选择' : instanceModeLabel(draft.mode)}</Fact>
                  {draft.mode === 'docker' ? <Fact label="数据挂载">{templateMountSummary(draft)}</Fact> : null}
                  <Fact label="分配">{draft.memberIds.length === 0 ? '仅超级管理' : `${draft.memberIds.length} 个普通用户`}</Fact>
                </dl>
                <p className={styles.confirmNote}>
                  提交后服务端先登记原请求，再由后台核对节点并创建实例；可在任务中心查看结果，只有原操作终态给出可信实例编号才算创建成功。
                  创建成功后实例自动绑定模板并保持停止，需手动启动。
                </p>
              </section>
            ) : null}
            {error === null ? null : <div role="alert"><InlineNotice type="danger" description={error} /></div>}
            {operationId !== '' ? <p role="status" aria-live="polite" className={styles.mono}>原操作编号：{operationId}</p> : null}
          </div>
        )}
      </section>
      <div className={styles.wizardFooter}>
        <span className={styles.footerHint}>{busy ? <><Spin size="small" /> 正在核对节点并创建，仅提交一次。</> : '模板来源与节点不可更换；返回后本次草稿不保留。'}</span>
        <div className={styles.footerActions}>
          {step > 0 ? <Button disabled={busy} onClick={() => { setStep(step - 1); setError(null); }}>上一步</Button> : null}
          {step < 3 ? (
            <Button theme="solid" type="primary" disabled={busy || options === undefined} onClick={() => { if (validateTo(step + 1)) { setError(null); setStep(step + 1); } }}>下一步</Button>
          ) : (
            <Button theme="solid" type="primary" loading={busy} disabled={busy || options === undefined || template.spec === undefined} onClick={() => void submit()}>创建实例并绑定</Button>
          )}
        </div>
      </div>
      {options === undefined ? null : (
        <DirectoryPicker
          visible={pickerOpen}
          nodeId={template.nodeId}
          nodeName={template.name}
          os={options.os}
          virtual={options.fileRoot === '/'}
          initialPath={draft.workDir}
          onCancel={() => setPickerOpen(false)}
          onSelect={(path, generationValue) => {
            setDraft((previous) =>
              applyTemplateWorkDir(
                previous,
                {
                  ...previous,
                  workDir: path,
                  workDirSource: 'preview',
                  workDirView: options.fileRoot === '/' ? 'file' : 'host',
                  directoryGeneration: generationValue,
                  createDirectory: true,
                },
                template.workDir,
                options,
              ),
            );
            setPickerOpen(false);
          }}
        />
      )}
    </div>
  );
}
