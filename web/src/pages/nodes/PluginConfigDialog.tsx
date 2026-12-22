import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Skeleton, Switch, TextArea } from '@douyinfe/semi-ui';
import { ApiError } from '../../api/http';
import { gameDeploymentsApi, type SteamDeploymentCatalog } from '../../api/gameDeployments';
import { nodesApi, type InstalledPlugin, type PluginConfigField, type NodePluginConfig } from '../../api/nodes';
import { InlineNotice } from '../../components/InlineNotice';
import { messageOf } from '../../lib/format';
import {
  STEAMCMD_DIRECTORY_KEY,
  STEAM_SELF_UPDATE_KEY,
  composeSteamConfigText,
  isSteamDeploymentPlugin,
  steamConfigDraftFrom,
  steamSelfUpdateSupport,
  storedSteamSelfUpdate,
  type SteamConfigDraft,
  type SteamConfigErrors,
} from '../../lib/steamcmd';
import {
  composeConfigText,
  configFieldsFor,
  configModeMeta,
  configOutcomeMeta,
  isUncertainNodeStatus,
  isLinuxNodeOs,
  isWindowsNodeOs,
  pluginDisplayName,
  validateConfigText,
} from './model';
import styles from '../page.module.css';
import local from './nodes.module.css';

type Phase = 'loading' | 'ready' | 'error';

interface SelfUpdateCheck {
  phase: 'idle' | 'loading' | 'ready' | 'error';
  catalog?: SteamDeploymentCatalog;
  error?: string;
}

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
  /** 已核实的目标节点平台；用于校验 Windows/Linux SteamCMD 目录形状与自更新能力提示 */
  nodeOs?: string;
  /** 旧节点记录仅用于由管理员明确带入插件配置，不自动迁移或回退 */
  legacySteamcmdDirectory?: string;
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
  nodeOs,
  legacySteamcmdDirectory = '',
  installed,
  onClose,
  onChanged,
}: PluginConfigDialogProps) {
  const pluginId = installed?.metadata.pluginId ?? '';
  const pluginName = installed === null ? '' : pluginDisplayName(installed.metadata);
  const windows = isWindowsNodeOs(nodeOs);
  const linux = isLinuxNodeOs(nodeOs);
  const steamOs: 'windows' | 'linux' | undefined = windows ? 'windows' : linux ? 'linux' : undefined;
  const steamConfig = isSteamDeploymentPlugin(pluginId) && (windows || linux);
  const legacyDirectory = legacySteamcmdDirectory.trim();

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
  const [steamDraft, setSteamDraft] = useState<SteamConfigDraft | null>(null);
  const [selfUpdateCheck, setSelfUpdateCheck] = useState<SelfUpdateCheck>({ phase: 'idle' });
  const generation = useRef(0);
  const selfUpdateGeneration = useRef(0);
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
      const rawFields = next.fields ?? [];
      const steamForm = isSteamDeploymentPlugin(pluginId) && (windows || linux) && next.formAvailable;
      const draft = steamForm ? steamConfigDraftFrom(rawFields) : null;
      loadedOnce.current = true;
      setConfig(next);
      setFields(available === undefined ? [] : available.map((field) => ({ ...field })));
      setSteamDraft(draft);
      setRawText(next.jsonText);
      setEditMode(steamForm || available !== undefined ? 'form' : 'raw');
      setRawBaseline(next.jsonText);
      setClosePrompt(false);
      const baseline =
        draft !== null
          ? composeSteamConfigText(rawFields, draft, steamOs ?? 'windows')
          : available === undefined
            ? null
            : composeConfigText(available);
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
  }, [nodeId, pluginId, windows, linux, steamOs]);

  useEffect(() => {
    if (visible && pluginId !== '') {
      void load();
    }
    return () => {
      // 关闭或切换插件时丢弃在途读取，避免把旧配置写回新弹层
      generation.current += 1;
    };
  }, [visible, pluginId, load]);

  useEffect(() => {
    const current = ++selfUpdateGeneration.current;
    if (!visible || !steamConfig || !linux) {
      setSelfUpdateCheck({ phase: 'idle' });
      return;
    }
    setSelfUpdateCheck({ phase: 'loading' });
    gameDeploymentsApi
      .catalog(nodeId)
      .then((catalog) => {
        if (selfUpdateGeneration.current === current) {
          setSelfUpdateCheck({ phase: 'ready', catalog });
        }
      })
      .catch((error: unknown) => {
        if (selfUpdateGeneration.current === current) {
          setSelfUpdateCheck({ phase: 'error', error: messageOf(error) });
        }
      });
    return () => {
      selfUpdateGeneration.current += 1;
    };
  }, [visible, steamConfig, linux, nodeId]);

  const modeMeta = config === null ? null : configModeMeta(config.mode);
  const canUseFields = fields.length > 0;
  const structuredForm = steamDraft !== null || canUseFields;
  const composed =
    steamDraft !== null
      ? composeSteamConfigText(fields, steamDraft, steamOs ?? 'windows')
      : canUseFields
        ? composeConfigText(fields)
        : null;
  const canReturnToForm =
    editMode === 'raw' && structuredForm && composed !== null && composed.ok && rawText === rawBaseline;
  const dirty =
    phase === 'ready' &&
    (editMode === 'form'
      ? composed === null || !composed.ok || composed.text !== formBaseline.current
      : rawText !== rawBaseline);
  const steamErrors: SteamConfigErrors =
    steamDraft !== null && composed !== null && !composed.ok ? composed.errors : {};
  const directoryError = steamErrors[STEAMCMD_DIRECTORY_KEY] ?? fieldErrors[STEAMCMD_DIRECTORY_KEY];
  const selfUpdateError = steamErrors[STEAM_SELF_UPDATE_KEY] ?? fieldErrors[STEAM_SELF_UPDATE_KEY];
  const hasDirectoryKey = fields.some((field) => field.key === STEAMCMD_DIRECTORY_KEY);
  const savedSelfUpdate = storedSteamSelfUpdate(fields);
  const linuxSupport = !linux
    ? 'unknown'
    : selfUpdateCheck.phase === 'ready'
      ? steamSelfUpdateSupport(selfUpdateCheck.catalog)
      : 'unknown';
  // 兼容性只提示，不剥夺已有插件配置的保存能力；关闭默认策略必须留在普通表单中。
  const selfUpdateEditable = steamDraft !== null;

  const switchToRaw = () => {
    if (composed === null) {
      return;
    }
    if (!composed.ok) {
      setFieldErrors(composed.errors);
      setGeneralError(
        steamDraft !== null
          ? '请先修正设置里的错误，再切换到原文编辑。'
          : '请先修正字段里的 JSON，再切换到原文编辑。',
      );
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

  const updateSteamDraft = (patch: Partial<SteamConfigDraft>) => {
    setSteamDraft((previous) => (previous === null ? null : { ...previous, ...patch }));
    setGeneralError(null);
    setFieldErrors((previous) => {
      const next = { ...previous };
      delete next[STEAMCMD_DIRECTORY_KEY];
      delete next[STEAM_SELF_UPDATE_KEY];
      return next;
    });
  };

  const updateSteamDirectory = (value: string) => {
    updateSteamDraft({ directory: value, directoryTouched: true });
  };

  const updateSelfUpdate = (checked: boolean) => {
    updateSteamDraft({ disableSelfUpdate: checked, disableTouched: true });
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
      const result =
        steamDraft !== null
          ? composeSteamConfigText(fields, steamDraft, steamOs ?? 'windows')
          : composeConfigText(fields);
      if (!result.ok) {
        setFieldErrors(result.errors);
        setGeneralError(
          steamDraft !== null
            ? '设置项有不合法的值或 JSON，未提交保存。请按提示修正。'
            : '字段里有不合法的 JSON，未提交保存。',
        );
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
              ? '节点未提供更多说明；读取节点当前配置会丢弃本次输入。'
              : `${message} 当前输入保留在编辑器中；读取节点当前配置会丢弃本次输入。`,
          reloadable: true,
        });
      } else {
        setSaveNotice({
          tone: 'warning',
          title: `保存回执未识别：${outcome.label}`,
          description: '当前输入保留在编辑器中；请读取节点当前配置核对结果后再保存。',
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
          <InlineNotice
            type="danger"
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
            <InlineNotice
              type="warning"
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
              {editMode === 'form'
                ? steamDraft !== null
                  ? 'SteamCMD 设置'
                  : '按字段编辑（值为 JSON 原文）'
                : '按 JSON 原文编辑'}
            </span>
            {structuredForm ? (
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
                  {steamDraft !== null ? '切回设置项编辑' : '切回字段编辑'}
                </Button>
              )
            ) : null}
          </div>
          {editMode === 'raw' && structuredForm && !canReturnToForm ? (
            <p className={local.configNote}>
              为避免把大整数等高精度数字重新解析后改值，本页不会把已修改的原文解析回字段。
              需要按字段修改时，关闭弹层后重新打开。
            </p>
          ) : null}

          {editMode === 'form' ? (
            steamDraft !== null ? (
              <div className={local.steamSettings}>
                {steamOs !== undefined ? (
                  <div className={local.steamSetting}>
                    <label className={local.steamSettingTitle} htmlFor="node-steamcmd-directory">
                      SteamCMD 安装目录
                    </label>
                    <Input
                      id="node-steamcmd-directory"
                      value={steamDraft.directory}
                      onChange={updateSteamDirectory}
                      disabled={saving}
                      style={{ width: '100%' }}
                      placeholder={linux ? '例如 /opt/steamcmd' : '例如 D:\\SteamCMD'}
                      autoComplete="off"
                      spellCheck={false}
                      validateStatus={directoryError === undefined ? 'default' : 'error'}
                      aria-invalid={directoryError !== undefined}
                      aria-describedby={
                        directoryError === undefined
                          ? 'node-steamcmd-directory-help'
                          : 'node-steamcmd-directory-help node-steamcmd-directory-error'
                      }
                    />
                    <p id="node-steamcmd-directory-help" className={local.steamSettingHelp}>
                      {linux
                        ? 'Linux 节点宿主绝对目录（如 /opt/steamcmd），目录内应包含 steamcmd.sh 与 linux32/steamcmd。通过环境管理受管安装时无需再手工填写相同路径；只有使用自定义目录时才需要填写。'
                        : 'Windows 绝对目录，目录内应有 steamcmd.exe，允许合法 UNC 路径。通过环境管理受管安装时无需重复填写同一路径；只有使用自定义目录时才需要填写。'}
                      这里只保存配置，不访问节点目录；是否存在、可执行以及是否已初始化由节点预检确认。
                      {steamDraft.directoryTouched
                        ? steamDraft.directory.trim() === ''
                          ? ' 保存空值会写入空字符串，明确停用目录且不回退原节点旧设置。'
                          : ' 保存后会写入此目录。'
                        : hasDirectoryKey && steamDraft.directory.trim() === ''
                          ? ' 配置中已明确清空目录，不会回退原节点旧设置。'
                          : hasDirectoryKey
                            ? ' 保存时会保留当前目录，除非修改或清空。'
                            : legacyDirectory !== ''
                              ? ' 目录键尚未写入；只改其他设置不会写入旧值，保存后仍按兼容规则采用原节点目录。'
                              : ' 目录键尚未写入；填写路径或明确清空后保存才会写入该键。'}
                    </p>
                    {directoryError === undefined ? null : (
                      <p id="node-steamcmd-directory-error" className={local.configError} role="alert">
                        {directoryError}
                      </p>
                    )}
                    {windows && !hasDirectoryKey && legacyDirectory !== '' && !steamDraft.directoryTouched ? (
                      <div className={local.steamLegacy}>
                        <p className={local.steamSettingHelp}>
                          插件配置没有目录键，节点按兼容规则采用原节点旧目录：
                          <span className={`${styles.mono} ${styles.wrapAny}`}>{legacyDirectory}</span>
                        </p>
                        <div className={local.steamActions}>
                          <Button
                            size="small"
                            theme="outline"
                            disabled={saving}
                            onClick={() =>
                              updateSteamDraft({
                                directory: legacyDirectory,
                                directoryTouched: true,
                              })
                            }
                          >
                            采用原节点目录
                          </Button>
                          <Button
                            size="small"
                            theme="borderless"
                            disabled={saving}
                            onClick={() => updateSteamDraft({ directory: '', directoryTouched: true })}
                          >
                            明确清空目录
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {selfUpdateEditable ? (
                  <div className={local.steamSetting}>
                    <div className={local.steamToggleRow}>
                      <div className={local.steamToggleCopy}>
                        <span id="node-steam-self-update-label" className={local.steamSettingTitle}>
                          禁用 SteamCMD 自身更新
                        </span>
                        <p id="node-steam-self-update-help" className={local.steamSettingHelp}>
                          开启后仅阻止受管 SteamCMD 更新自身，不影响游戏本体的下载、更新或校验，也不修改宿主其他工具。
                          默认开启；关闭会明确保存为 false。
                          {windows ? ' Windows 使用尚未初始化的裸工具前，仍需先完成初始化。' : ''}
                        </p>
                      </div>
                      <Switch
                        checked={steamDraft.disableSelfUpdate}
                        onChange={updateSelfUpdate}
                        disabled={saving || selfUpdateError !== undefined}
                        aria-labelledby="node-steam-self-update-label"
                        aria-describedby="node-steam-self-update-help"
                      />
                    </div>
                    {selfUpdateError === undefined ? null : (
                      <p className={local.configError} role="alert">
                        {selfUpdateError}
                      </p>
                    )}
                  </div>
                ) : null}

                {selfUpdateError !== undefined && !(windows || selfUpdateEditable) ? (
                  <p className={local.configError} role="alert">
                    {selfUpdateError}
                  </p>
                ) : null}

                {linux && (selfUpdateCheck.phase === 'loading' || selfUpdateCheck.phase === 'idle') ? (
                  <p className={local.steamSettingHelp} role="status" aria-live="polite">
                    正在核实当前节点 Docker helper 是否支持禁用自更新……
                  </p>
                ) : null}

                {linux && selfUpdateCheck.phase === 'error' ? (
                  <InlineNotice
                    type="warning"
                    title="未能核实禁用自身更新的能力"
                    description={`${selfUpdateCheck.error ?? '读取节点预检失败'}。${
                      savedSelfUpdate === true
                        ? '配置已保存为禁用自身更新，但当前是否支持、是否生效尚未核实。'
                        : savedSelfUpdate === false
                          ? '配置已保存为允许自身更新。'
                          : '当前无法核实节点是否支持该策略。'
                    } 仍可修改并保存插件配置；是否生效以重新检测为准。`}
                  />
                ) : null}

                {linux && selfUpdateCheck.phase === 'ready' && linuxSupport !== 'supported' ? (
                  <InlineNotice
                    title={
                      linuxSupport === 'unsupported'
                        ? '当前节点组合不支持禁用自身更新'
                        : savedSelfUpdate === false
                          ? '当前已允许 SteamCMD 自身更新'
                          : '当前节点尚未确认支持禁用自身更新'
                    }
                    type={linuxSupport !== 'unsupported' && savedSelfUpdate === false ? 'info' : 'warning'}
                    description={
                      linuxSupport === 'unsupported'
                        ? savedSelfUpdate === true
                          ? '配置已保存为禁用自身更新（true），但当前节点组合不支持该能力。可关闭并保存以使用兼容路径；升级相关组件后再开启。'
                          : savedSelfUpdate === false
                            ? '配置已保存为允许自身更新（false）。当前节点组合不支持禁用策略；升级后再开启。'
                            : '当前节点组合不支持禁用自身更新；可关闭开关并保存以使用兼容路径。'
                        : savedSelfUpdate === false
                          ? '保存为 false 表示管理员选择允许自身更新；是否支持禁用策略以节点预检为准。'
                          : savedSelfUpdate === true
                            ? '配置已保存为禁用自身更新（true），节点预检尚未确认支持；实际生效以预检为准。'
                            : '节点预检未提供禁用自更新能力；可修改并保存插件配置，生效情况以重新检测为准。'
                    }
                  />
                ) : null}
              </div>
            ) : (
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
            )
          ) : (
            <>
              {config.formAvailable && fields.length === 0 && steamDraft === null ? (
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
            <InlineNotice type="danger" description={generalError} onClose={() => setGeneralError(null)} />
          )}

          {saveNotice === null ? null : (
            <InlineNotice
              type={saveNotice.tone}
              title={saveNotice.title}
              description={saveNotice.description}
            />
          )}

          <Modal
            visible={closePrompt}
            title="关闭前确认"
            zIndex={1150}
            maskClosable={false}
            onCancel={() => setClosePrompt(false)}
            onOk={() => {
              setClosePrompt(false);
              onClose();
            }}
            cancelText="继续编辑"
            okText="放弃修改并关闭"
            okType="danger"
          >
            <p>当前编辑内容与已读取配置不同；关闭弹层将丢失这些内容，请先保存。</p>
          </Modal>

          <div className={local.configActions}>
            {saveNotice?.reloadable ? (
              <Button loading={reloading} onClick={() => void load()}>
                读取节点当前配置（丢弃本次输入）
              </Button>
            ) : null}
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
