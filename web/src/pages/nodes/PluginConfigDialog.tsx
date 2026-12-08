import { useCallback, useEffect, useRef, useState } from 'react';
import { Banner, Button, Modal, Skeleton, TextArea } from '@douyinfe/semi-ui';
import { ApiError } from '../../api/http';
import { nodesApi, type InstalledPlugin, type PluginConfigField, type NodePluginConfig } from '../../api/nodes';
import { messageOf } from '../../lib/format';
import {
  composeConfigText,
  configFieldsFor,
  configModeMeta,
  configOutcomeMeta,
  isUncertainNodeStatus,
  pluginDisplayName,
  validateConfigText,
} from './model';
import styles from '../page.module.css';
import local from './nodes.module.css';

type Phase = 'loading' | 'ready' | 'error';

interface SaveNotice {
  tone: 'success' | 'warning' | 'danger';
  title: string;
  description: string;
  /** 结果未确认或需要核查时，提供「读取当前配置」这一显式放弃输入的入口 */
  reloadable: boolean;
}

interface PluginConfigDialogProps {
  visible: boolean;
  nodeId: string;
  /** 当前要编辑的已装插件；null 表示弹层关闭 */
  installed: InstalledPlugin | null;
  onClose: () => void;
  /** 保存或重新读取后刷新插件清单；配置代次与可编辑性可能已变化 */
  onChanged: () => void;
}

const MONO_TEXTAREA = {
  fontFamily: "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace",
  fontSize: 12.5,
  lineHeight: 1.6,
} as const;

/**
 * 已有配置的读取与保存。保存必须带回读取时的 revision：
 * 冲突时不覆盖、不重读输入；回执不明时先让操作者读取真实配置核对。
 */
export function PluginConfigDialog({
  visible,
  nodeId,
  installed,
  onClose,
  onChanged,
}: PluginConfigDialogProps) {
  const pluginId = installed?.metadata.pluginId ?? '';
  const pluginName = installed === null ? '' : pluginDisplayName(installed.metadata);

  const [phase, setPhase] = useState<Phase>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [config, setConfig] = useState<NodePluginConfig | null>(null);
  const [fields, setFields] = useState<PluginConfigField[]>([]);
  const [rawText, setRawText] = useState('');
  const [editMode, setEditMode] = useState<'form' | 'raw'>('raw');
  /** 进入原文模式时的表单原文；只有未改动时才允许切回字段，避免重新解析大整数 */
  const [rawBaseline, setRawBaseline] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [generalError, setGeneralError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<SaveNotice | null>(null);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [closePrompt, setClosePrompt] = useState(false);
  const generation = useRef(0);
  const loadedOnce = useRef(false);
  const formBaseline = useRef('');

  const load = useCallback(async (): Promise<boolean> => {
    if (pluginId === '') {
      return false;
    }
    const current = ++generation.current;
    setReloading(true);
    setLoadError(null);
    setSaveNotice(null);
    setGeneralError(null);
    setFieldErrors({});
    if (!loadedOnce.current) {
      setPhase('loading');
    }
    try {
      const next = await nodesApi.getPluginConfig(nodeId, pluginId);
      if (generation.current !== current) {
        return false;
      }
      const available = configFieldsFor(next);
      loadedOnce.current = true;
      setConfig(next);
      setFields(available === undefined ? [] : available.map((field) => ({ ...field })));
      setRawText(next.jsonText);
      setEditMode(available === undefined ? 'raw' : 'form');
      setRawBaseline(next.jsonText);
      setClosePrompt(false);
      const baseline = available === undefined ? null : composeConfigText(available);
      formBaseline.current = baseline !== null && baseline.ok ? baseline.text : '';
      setPhase('ready');
      return true;
    } catch (error: unknown) {
      if (generation.current !== current) {
        return false;
      }
      setLoadError(messageOf(error));
      // 已经读到过配置时保留编辑器与输入；只有首次读取失败才整块替换为错误状态
      setPhase(loadedOnce.current ? 'ready' : 'error');
      return false;
    } finally {
      if (generation.current === current) {
        setReloading(false);
      }
    }
  }, [nodeId, pluginId]);

  useEffect(() => {
    if (visible && pluginId !== '') {
      void load();
    }
    return () => {
      // 关闭或切换插件时丢弃在途读取，避免把旧配置写回新弹层
      generation.current += 1;
    };
  }, [visible, pluginId, load]);

  const modeMeta = config === null ? null : configModeMeta(config.mode);
  const canUseFields = fields.length > 0;
  const composed = canUseFields ? composeConfigText(fields) : null;
  const canReturnToForm =
    editMode === 'raw' && canUseFields && composed !== null && composed.ok && rawText === rawBaseline;
  const dirty =
    phase === 'ready' &&
    (editMode === 'form'
      ? composed === null || !composed.ok || composed.text !== formBaseline.current
      : rawText !== rawBaseline);

  const switchToRaw = () => {
    if (composed === null) {
      return;
    }
    if (!composed.ok) {
      setFieldErrors(composed.errors);
      setGeneralError('请先修正字段里的 JSON，再切换到原文编辑。');
      return;
    }
    setRawText(composed.text);
    setRawBaseline(composed.text);
    setFieldErrors({});
    setGeneralError(null);
    setEditMode('raw');
  };

  const switchToForm = () => {
    if (!canReturnToForm) {
      return;
    }
    setGeneralError(null);
    setEditMode('form');
  };

  const updateField = (key: string, value: string) => {
    setFields((previous) => previous.map((field) => (field.key === key ? { ...field, jsonValue: value } : field)));
    setFieldErrors((previous) => {
      if (previous[key] === undefined) {
        return previous;
      }
      const next = { ...previous };
      delete next[key];
      return next;
    });
  };

  const close = () => {
    if (saving) {
      return;
    }
    if (dirty) {
      setClosePrompt(true);
      return;
    }
    onClose();
  };

  const handleSave = async () => {
    if (config === null || saving || pluginId === '') {
      return;
    }
    setFieldErrors({});
    setGeneralError(null);
    setSaveNotice(null);
    setClosePrompt(false);

    let text: string;
    if (editMode === 'form') {
      const result = composeConfigText(fields);
      if (!result.ok) {
        setFieldErrors(result.errors);
        setGeneralError('字段里有不合法的 JSON，未提交保存。');
        return;
      }
      text = result.text;
    } else {
      const checked = validateConfigText(rawText);
      if (!checked.ok) {
        setGeneralError(`${checked.message}，未提交保存。`);
        return;
      }
      text = rawText;
    }

    setSaving(true);
    try {
      const result = await nodesApi.savePluginConfig(nodeId, pluginId, {
        expectedRevision: config.revision,
        jsonText: text,
      });
      const outcome = configOutcomeMeta(result.outcome);
      const message = (result.message ?? '').trim();
      onChanged();
      if (outcome.known && (outcome.tone === 'green' || outcome.tone === 'grey')) {
        // 成功后重新读取，换到节点当前 revision 与规范化正文
        const refreshed = await load();
        const detail = refreshed
          ? '已重新读取节点当前配置。'
          : '重新读取节点当前配置失败；再次保存前请先读取当前配置。';
        setSaveNotice({
          tone: 'success',
          title: outcome.label,
          description: message === '' ? `保存回执已确认；${detail}` : `${message} 保存回执已确认；${detail}`,
          reloadable: false,
        });
      } else if (outcome.known) {
        setSaveNotice({
          tone: outcome.tone === 'red' ? 'danger' : 'warning',
          title: outcome.label,
          description:
            message === ''
              ? '节点没有给出更多说明。当前输入保留在编辑器中；读取节点当前配置会丢弃本次输入。'
              : `${message} 当前输入保留在编辑器中；读取节点当前配置会丢弃本次输入。`,
          reloadable: true,
        });
      } else {
        setSaveNotice({
          tone: 'warning',
          title: `保存回执未识别：${outcome.label}`,
          description: '当前输入保留在编辑器中；请读取节点当前配置核对实际结果，页面不会自动重发保存。',
          reloadable: true,
        });
      }
    } catch (error: unknown) {
      const text = messageOf(error);
      if (error instanceof ApiError && error.status === 409) {
        setSaveNotice({
          tone: 'danger',
          title: '配置已被其他操作修改',
          description: `${text}。服务器拒绝了本次保存；当前输入保留，没有覆盖，也没有自动重新读取。`,
          reloadable: true,
        });
      } else if (error instanceof ApiError && isUncertainNodeStatus(error.status)) {
        setSaveNotice({
          tone: 'warning',
          title: '保存回执未确认',
          description: `${text}。当前输入已保留；请读取节点当前配置核对，页面没有自动重发。`,
          reloadable: true,
        });
      } else {
        setGeneralError(`保存配置失败：${text}`);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      visible={visible}
      title={`编辑插件配置：${pluginName}`}
      onCancel={close}
      footer={null}
      maskClosable={false}
      closeOnEsc={!saving}
      closable={!saving}
      width={760}
      style={{ maxWidth: 'calc(100vw - 32px)' }}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
    >
      {phase === 'loading' ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
        </div>
      ) : null}

      {phase === 'error' ? (
        <>
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            className={styles.dialogBanner}
            title="读取插件配置失败"
            description={loadError ?? '节点没有返回配置内容。'}
          />
          <div className={styles.dialogActions}>
            <Button onClick={close}>关闭</Button>
            <Button theme="solid" type="primary" onClick={() => void load()}>
              重试读取
            </Button>
          </div>
        </>
      ) : null}

      {phase === 'ready' && config !== null && modeMeta !== null ? (
        <>
          <div className={local.configFacts}>
            <span className={styles.mono}>
              {installed?.metadata.pluginId ?? ''}@{installed?.metadata.version ?? ''}
            </span>
            <span>
              revision：<span className={styles.mono}>{config.revision.trim() === '' ? '未提供' : config.revision}</span>
            </span>
            <span>
              保存模式：{modeMeta.label}
              {modeMeta.known ? '' : '（未识别）'}
            </span>
          </div>

          {loadError === null ? null : (
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              className={styles.dialogBanner}
              title="重新读取节点配置失败"
              description={`${loadError}；编辑器仍显示上次读取的内容，保存会继续使用该 revision。`}
            />
          )}

          {reloading ? (
            <p className={local.subMeta} role="status" aria-live="polite">
              正在读取节点当前配置……
            </p>
          ) : null}
          <p className={local.configNote}>
            {modeMeta.effect}
            {' '}保存会带回读取时的 revision；版本过期时节点会拒绝，页面不会覆盖你的输入。
          </p>

          <div className={local.configToolbar}>
            <span className={local.configFieldLabel}>
              {editMode === 'form' ? '按字段编辑（值为 JSON 原文）' : '按 JSON 原文编辑'}
            </span>
            {canUseFields ? (
              editMode === 'form' ? (
                <Button size="small" theme="borderless" onClick={switchToRaw}>
                  切换到原文编辑
                </Button>
              ) : (
                <Button
                  size="small"
                  theme="borderless"
                  disabled={!canReturnToForm}
                  onClick={switchToForm}
                >
                  切回字段编辑
                </Button>
              )
            ) : null}
          </div>
          {editMode === 'raw' && canUseFields && !canReturnToForm ? (
            <p className={local.configNote}>
              为避免把大整数等高精度数字重新解析后改值，本页不会把已修改的原文解析回字段。
              需要按字段修改时，关闭弹层后重新打开。
            </p>
          ) : null}

          {editMode === 'form' ? (
            <div className={local.configFields}>
              {fields.map((field, index) => {
                const labelId = `node-plugin-config-field-${index}`;
                return (
                  <div key={field.key} className={local.configField}>
                    <span className={local.configFieldLabel} id={labelId}>
                      {field.key}
                    </span>
                    <TextArea
                      value={field.jsonValue}
                      onChange={(value: string) => updateField(field.key, value)}
                      autosize={{ minRows: 2, maxRows: 10 }}
                      aria-labelledby={labelId}
                      spellCheck={false}
                      textareaStyle={MONO_TEXTAREA}
                    />
                    {fieldErrors[field.key] === undefined ? null : (
                      <p className={local.configError}>{fieldErrors[field.key]}</p>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <>
              {config.formAvailable && fields.length === 0 ? (
                <p className={local.configNote}>
                  节点判定该配置是空对象，没有可编辑字段；请按原文编辑。
                </p>
              ) : null}
              <TextArea
                value={rawText}
                onChange={(value: string) => {
                  setRawText(value);
                  setGeneralError(null);
                }}
                rows={16}
                aria-label="插件配置 JSON 原文"
                spellCheck={false}
                textareaStyle={MONO_TEXTAREA}
                style={{ width: '100%' }}
              />
              <p className={local.configNote} style={{ marginTop: 8, marginBottom: 0 }}>
                空正文会按契约原样提交，用于修复读得回但解析失败的内容；保存前节点会再次校验。
              </p>
            </>
          )}

          {generalError === null ? null : (
            <Banner
              type="danger"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              className={`${styles.dialogBanner} ${local.configStatus}`}
              description={generalError}
            />
          )}

          {saveNotice === null ? null : (
            <div className={local.configStatus} role="status" aria-live="polite">
              <Banner
                type={saveNotice.tone}
                fullMode={false}
                bordered
                icon={null}
                closeIcon={null}
                title={saveNotice.title}
                description={
                  <>
                    <span>{saveNotice.description}</span>
                    {saveNotice.reloadable ? (
                      <div style={{ marginTop: 8 }}>
                        <Button size="small" loading={reloading} onClick={() => void load()}>
                          读取节点当前配置（丢弃本次输入）
                        </Button>
                      </div>
                    ) : null}
                  </>
                }
              />
            </div>
          )}

          {closePrompt ? (
            <div className={local.configStatus}>
              <Banner
                type="warning"
                fullMode={false}
                bordered
                icon={null}
                closeIcon={null}
                title="关闭前确认"
                description={
                  <>
                    <span>当前编辑内容与读取到的配置不同；关闭弹层会丢失这些内容，也不会自动保存或重发。</span>
                    <div className={styles.actions} style={{ marginTop: 8 }}>
                      <Button size="small" onClick={() => setClosePrompt(false)}>
                        继续编辑
                      </Button>
                      <Button
                        size="small"
                        theme="solid"
                        type="danger"
                        onClick={() => {
                          setClosePrompt(false);
                          onClose();
                        }}
                      >
                        放弃修改并关闭
                      </Button>
                    </div>
                  </>
                }
              />
            </div>
          ) : null}

          <div className={local.configActions}>
            <Button disabled={saving} onClick={close}>
              关闭
            </Button>
            <Button
              theme="solid"
              type="primary"
              loading={saving}
              disabled={reloading}
              onClick={() => void handleSave()}
            >
              保存配置
            </Button>
          </div>
        </>
      ) : null}
    </Modal>
  );
}
