import { useEffect, useState } from 'react';
import { Button, Input, Modal, Radio, RadioGroup, Select, TextArea, Typography } from '@douyinfe/semi-ui';
import type { InstanceMode } from '../../api/instances';
import type { InstanceTemplateSpec, TemplateView } from '../../api/instanceTemplates';
import { gamePresetsApi, type GamePresetSummary } from '../../api/gamePresets';
import { InlineNotice } from '../../components/InlineNotice';
import { useInstanceOptions } from '../instances/useInstanceOptions';
import { useNodeEnvironments } from '../../hooks/useNodeEnvironments';
import { InstanceConfigFields } from '../instances/InstanceConfigFields';
import {
  availableModes,
  configDraftFromValue,
  configValueFromDraft,
  emptyConfigDraft,
  featuresForMode,
  instanceModeLabel,
  validateWizardStep,
  hasErrors,
  type ConfigDraft,
} from '../instances/model';
import { buildTemplateSpecConfig, templateConfigDraft } from './templateDraft';
import styles from '../instances/instances.module.css';

/** 只编辑模板行为规格，不包含实例名称、目录、分配或领用资源。 */
export function TemplateSpecDialog({
  visible,
  template,
  onCancel,
  onSave,
}: {
  visible: boolean;
  template: TemplateView;
  onCancel: () => void;
  onSave: (spec: InstanceTemplateSpec, name: string, description: string) => Promise<string | null>;
}) {
  const optionsResource = useInstanceOptions(visible ? template.nodeId : '');
  const options = optionsResource.phase === 'ready' ? optionsResource.data : undefined;
  const [name, setName] = useState(template.name);
  const [description, setDescription] = useState(template.description ?? '');
  const [mode, setMode] = useState<InstanceMode | ''>(template.spec?.mode ?? '');
  const [draft, setDraft] = useState<ConfigDraft>(emptyConfigDraft);
  const [presets, setPresets] = useState<GamePresetSummary[]>([]);
  const [presetId, setPresetId] = useState(template.spec?.gamePresetId ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const envResource = useNodeEnvironments(
    visible && mode !== '' && mode !== 'docker' ? template.nodeId : '',
    visible && mode !== '' && mode !== 'docker',
  );
  const envData = envResource.data;

  useEffect(() => {
    if (!visible) return;
    setName(template.name);
    setDescription(template.description ?? '');
    const nextMode = template.spec?.mode ?? '';
    setMode(nextMode);
    // 旧模板可能以节点形状保存 program/args：统一还原成可编辑的启动命令，避免显示为空。
    setDraft(
      template.spec === undefined
        ? { ...emptyConfigDraft(), stopInput: '' }
        : templateConfigDraft(template.spec, template.workDir),
    );
    setError(null);
    setPresetId(template.spec?.gamePresetId ?? '');
    setBusy(false);
  }, [visible, template]);

  useEffect(() => {
    if (!visible) return;
    gamePresetsApi.list().then((result) => setPresets(result.presets ?? [])).catch(() => setPresets([]));
  }, [visible]);

  const submit = async () => {
    if (busy) return;
    if (name.trim() === '') {
      setError('请填写模板名称。');
      return;
    }
    if (mode === '' || options === undefined) {
      setError(mode === '' ? '请选择并配置启动方式。' : '节点能力尚未读取成功，暂不能保存规格。');
      return;
    }
    // 只提交当前草稿与未展示的兼容字段；不再与旧 program/args 直接合并，避免混写两种命令形状。
    const config = buildTemplateSpecConfig({
      mode,
      draft,
      ...(template.spec === undefined ? {} : { original: template.spec }),
    });
    const issues = validateWizardStep(4, {
      nodeId: template.nodeId,
      mode,
      name: name.trim(),
      // 模板规格不拥有工作目录：用模板目录校验挂载是否包含工作目录来源，不提交该值。
      workDir: template.workDir,
      workDirSource: 'manual',
      createDirectory: false,
      config: draft,
      storageQuotaMb: '',
      gamePresetId: presetId,
      memberIds: [],
      autoDelete: false,
      deleteAfterDays: '7',
    }, { options, nodeOs: options.os, now: new Date(), javaBindable: envData?.java.bindingReady === true });
    if (hasErrors(issues)) {
      setError(Object.values(issues).join(' '));
      return;
    }
    setBusy(true);
    setError(null);
    const failure = await onSave(
      {
        mode,
        config,
        ...(presetId === '' ? {} : { gamePresetId: presetId }),
        ...(draft.stopInput.trim() === '' ? {} : { stopInput: draft.stopInput }),
      },
      name.trim(),
      description.trim(),
    );
    setBusy(false);
    if (failure !== null) setError(failure);
  };

  const modes = options === undefined ? [] : availableModes(options);
  const modeFeatures = options === undefined || mode === '' ? undefined : featuresForMode(options, mode);
  return (
    <Modal
      visible={visible}
      title={`编辑运行规格：${template.name}`}
      width={780}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: 'calc(100vh - 240px)', overflowY: 'auto', overscrollBehavior: 'contain' }}
      maskClosable={false}
      closable={!busy}
      closeOnEsc={!busy}
      onCancel={() => { if (!busy) onCancel(); }}
      footer={
        <div className={styles.dialogFooter}>
          <span className={styles.dialogNote}>保存只修改模板；不会推送已绑定实例。</span>
          <Button disabled={busy} onClick={onCancel}>取消</Button>
          <Button theme="solid" type="primary" loading={busy} onClick={() => void submit()}>保存规格</Button>
        </div>
      }
    >
      <Typography.Text type="tertiary">
        模板仅保存运行方式、命令与参数、停止输入和适用预设。路径按新工作目录重定位；显式外部挂载、端口、运行环境和 CPU 在创建实例时按节点最新能力重新确认。
      </Typography.Text>
      {optionsResource.phase === 'error' ? (
        <InlineNotice
          type="danger"
          title="读取节点能力失败"
          description={`${optionsResource.error ?? '节点没有返回原因'}；读取成功前不能保存规格。`}
        />
      ) : options === undefined ? (
        <InlineNotice type="info" description="正在读取节点能力和目录授权…" />
      ) : null}
      <div className={styles.field} style={{ marginTop: 16 }}>
        <label className={styles.fieldLabel} htmlFor="template-spec-name">模板名称</label>
        <Input
          id="template-spec-name"
          value={name}
          disabled={busy}
          onChange={(value) => setName(value)}
          maxLength={64}
        />
      </div>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="template-spec-description">说明（可选）</label>
        <TextArea
          id="template-spec-description"
          value={description}
          disabled={busy}
          rows={2}
          maxLength={500}
          onChange={(value) => setDescription(value)}
        />
      </div>
      <div className={styles.field}>
        <span className={styles.fieldLabel}>运行方式</span>
        {options !== undefined && modes.length === 0 ? (
          <InlineNotice type="warning" description="该节点当前没有可用运行方式；已保存值只读保留。" />
        ) : (
          <RadioGroup
            type="button"
            value={mode}
            disabled={busy}
            aria-label="模板运行方式"
            onChange={(event) => {
              const next = String(event.target.value) as InstanceMode;
              // Docker 按核、原生/PTY 按毫核：切换单位族时清空草稿里的旧 CPU 输入，避免旧数字被当作另一种单位。
              if ((next === 'docker') !== (mode === 'docker')) {
                setDraft((previous) => ({ ...previous, cpuMillicores: '' }));
              }
              setMode(next);
              setError(null);
            }}
          >
            {modes.map((item) => (
              <Radio key={item} value={item}>{instanceModeLabel(item)}</Radio>
            ))}
          </RadioGroup>
        )}
      </div>
      {mode !== '' && options !== undefined && modeFeatures !== undefined && modes.includes(mode) ? (
        <InstanceConfigFields
          mode={mode}
          value={configValueFromDraft(mode, draft)}
          features={modeFeatures}
          disabled={busy}
          errors={{}}
          idPrefix="template-spec"
          workDir={template.workDir}
          workDirSource="manual"
          imageOptions={options.images ?? []}
          {...(mode !== 'docker'
            ? {
                environment: {
                  selection: draft.environmentId,
                  saved:
                    template.spec !== undefined && template.spec.config.mode !== 'docker'
                      ? template.spec.config.environmentId ?? ''
                      : '',
                  installations: envData?.java.installations,
                  providers: envData?.java.providers,
                  phase: envResource.phase,
                  ...(envResource.error === undefined ? {} : { loadError: envResource.error }),
                  bindingReady: envData?.java.bindingReady === true,
                  statusReady: envData === undefined ? undefined : envData.java.status === 'ready',
                  onChange: (next: string) =>
                    setDraft((previous) => ({ ...previous, environmentId: next })),
                },
              }
            : {})}
          cpuCores={
            mode === 'pty' || modeFeatures.cpuCores !== true
              ? undefined
              : {
                  text: draft.cpuCores,
                  onChange: (text: string) => setDraft((previous) => ({ ...previous, cpuCores: text })),
                }
          }
          onChange={(next) => setDraft((previous) => configDraftFromValue(mode, next, previous))}
        />
      ) : null}
      {mode === 'pty' || mode === 'docker' ? (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="template-stop-input">停止输入（可选）</label>
          <TextArea
            id="template-stop-input"
            value={draft.stopInput}
            disabled={busy}
            rows={2}
            onChange={(value) => setDraft((previous) => ({ ...previous, stopInput: value }))}
          />
        </div>
      ) : null}
      {presets.length > 0 ? (
        <div className={styles.field}>
          <span className={styles.fieldLabel}>适用游戏预设（可选）</span>
          <Select
            style={{ width: '100%' }}
            value={presetId}
            disabled={busy}
            showClear
            optionList={presets.map((preset) => ({ value: preset.id, label: preset.displayName }))}
            onChange={(value) => setPresetId(String(value ?? ''))}
            aria-label="模板适用游戏预设"
          />
          <p className={styles.fieldHelp}>预设只作模板元数据，不改变运行方式。</p>
        </div>
      ) : null}
      {error === null ? null : <InlineNotice type="danger" description={error} />}
    </Modal>
  );
}
