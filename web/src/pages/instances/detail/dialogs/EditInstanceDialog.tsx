import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Button,
  Checkbox,
  Input,
  Modal,
  Radio,
  RadioGroup,
  TextArea,
  Tag,
  Tooltip,
} from '@douyinfe/semi-ui';
import { InlineNotice } from '../../../../components/InlineNotice';
import { IconAlertCircle } from '@douyinfe/semi-icons';
import type {
  InstanceConfig,
  InstanceDetail,
  InstanceMode,
  InstancePortAssignment,
  NativeInstanceConfig,
  PortChange,
} from '../../../../api/instances';
import { gamePresetsApi } from '../../../../api/gamePresets';
import { useApiResource } from '../../../../hooks/useApiResource';
import { messageOf } from '../../../../lib/format';
import { PresetPicker } from '../../gameConfigs/PresetPicker';
import { presetBindingPayload, presetEditDiff } from '../../gameConfigs/model';
import {
  cpuCoresSubmission,
  cpuCoresText,
  editFieldFeatures,
  editStopInputValue,
  featuresForMode,
  modeSwitchChoices,
  nativeConfigForMode,
  validateCpuCoresText,
  validateDockerNetwork,
  validateEditConfig,
  instanceModeMeta,
  utf8Length,
  validateEditStopInput,
  validateStopInput,
  validateInstanceName,
  validateWorkDir,
  withCpuCores,
} from '../../model';
import {
  buildPortChanges,
  draftsFromAssignments,
  submissionConfig,
  validateDockerPorts,
  type AssignmentDrafts,
} from '../../portModel';
import { PortAssignmentEditor } from './PortAssignmentEditor';
import { PortPreview } from '../../PortPreview';
import { isRunningState } from '../power';
import { InstanceConfigFields } from '../../InstanceConfigFields';
import { DirectoryPicker } from '../../DirectoryPicker';
import { useInstanceOptions } from '../../useInstanceOptions';
import styles from '../detail.module.css';

export interface EditDraft {
  name: string;
  workDir: string;
  directoryView?: 'file';
  directoryGeneration?: string;
  createDirectory: boolean;
  config: InstanceConfig;
  stopInput?: string;
  /** 显式释放、换号与用途修改；为空表示保留全部现有归属 */
  portChanges?: PortChange[];
  /** 仅在改动时出现：新预设 ID，空串表示清除绑定 */
  gamePresetId?: string;
}

interface EditInstanceDialogProps {
  visible: boolean;
  instance: InstanceDetail;
  onClose: () => void;
  /** 由页面执行 PUT（可选随后重启）；失败时抛出错误，弹窗保留输入并显示原因 */
  onSave: (draft: EditDraft, restart: boolean) => Promise<void>;
  /** 只改预设时走独立接口：返回实例详情，不调用节点保存、不重启 */
  onSavePreset: (gamePresetId: string) => Promise<void>;
}

/** 下次运行才生效的字段分组：逐项可聚焦地说明，不只放在一句总提示里 */
const NEXT_RUN_FIELDS: Array<{ key: string; text: string }> = [
  { key: 'program', text: '启动命令（Docker 另含镜像）' },
  { key: 'network', text: '网络类型（Docker：bridge / host）' },
  { key: 'ports', text: '端口映射与协议（Docker）' },
  { key: 'mounts', text: '宿主与容器挂载、只读开关（Docker）' },
  { key: 'env', text: '环境变量键值（Docker）' },
  { key: 'workdir', text: '工作目录（Docker 另含容器内工作目录）' },
  { key: 'limits', text: 'CPU / 内存 / 任务数启动限额' },
  { key: 'cores', text: 'CPU 核心绑定' },
  { key: 'stdin', text: '受管 stdin 开关（普通进程；定时任务发送命令用）' },
];

const EMPTY_ASSIGNMENTS: InstancePortAssignment[] = [];

type NativeMode = 'native' | 'pty';
type NativeDrafts = Partial<Record<NativeMode, NativeInstanceConfig>>;

/** 打开窗口时把已保存的原生配置放进草稿表；切回原方式时能恢复未展示的列行等字段 */
function nativeDraftsOf(config: InstanceConfig | undefined): NativeDrafts {
  if (config === undefined || config.mode === 'docker') {
    return {};
  }
  return { [config.mode]: config };
}

/** 切换方向对应的「不会提交」说明；recordLogs 两种方式共享，不在其中 */
function modeSwitchEffectText(target: NativeMode): string {
  return target === 'pty'
    ? '启动命令、工作目录、实例名称、分配与游戏预设保持不变。资源限额、CPU 核心绑定与受管 stdin 属于普通进程，切换后不适用，保存时不提交；本次窗口内切回普通进程仍保留已填内容。'
    : '启动命令、工作目录、实例名称、分配与游戏预设保持不变。终端行列不会作为普通进程设置提交；停止命令不提交给普通进程。';
}

/**
 * 编辑实例：复用创建参数表单，只提交「该实例的完整定义」。
 * 运行中保存不影响当前代次；「保存并重启」先确认保存成功再停原运行，
 * 重启失败单独报告「配置已保存」，不把两者混成一句话。
 */
export function EditInstanceDialog({ visible, instance, onClose, onSave, onSavePreset }: EditInstanceDialogProps) {
  const [name, setName] = useState(instance.name);
  const [workDir, setWorkDir] = useState(instance.workDir);
  const [directoryGeneration, setDirectoryGeneration] = useState<string | undefined>();
  const [dirOpen, setDirOpen] = useState(false);
  const options = useInstanceOptions(visible ? instance.nodeId : '');
  const [createDirectory, setCreateDirectory] = useState(instance.createDirectory === true);
  const [config, setConfig] = useState<InstanceConfig | undefined>(instance.config);
  /** 每种原生方式最近一次未保存的草稿；切回原选项时不丢已填内容 */
  const [nativeDrafts, setNativeDrafts] = useState<NativeDrafts>(() => nativeDraftsOf(instance.config));
  const [stopInput, setStopInput] = useState(instance.stopInput ?? '');
  const [cpuCores, setCpuCores] = useState(cpuCoresText(instance.config?.cpuCores));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [portErrors, setPortErrors] = useState<Record<string, string>>({});
  const [portDrafts, setPortDrafts] = useState<AssignmentDrafts>(() =>
    draftsFromAssignments(instance.portAssignments ?? []),
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<'save' | 'restart' | 'preset' | null>(null);
  const [gamePresetId, setGamePresetId] = useState(instance.gamePresetId ?? '');

  const loadPresets = useCallback(() => gamePresetsApi.list(), []);
  const presetsResource = useApiResource(loadPresets, 'edit-game-presets');
  const presets = presetsResource.data?.presets ?? [];

  const modeMeta = instanceModeMeta(instance.mode);
  const savedNativeMode: NativeMode | undefined =
    instance.mode === 'native' || instance.mode === 'pty' ? instance.mode : undefined;
  /** 表单当前的目标方式；Docker 实例不参与切换，目标恒为 Docker */
  const targetMode: InstanceMode | string = config?.mode ?? instance.mode;
  const targetNativeMode: NativeMode | undefined =
    targetMode === 'native' || targetMode === 'pty' ? targetMode : undefined;
  const switchingMode =
    savedNativeMode !== undefined && targetNativeMode !== undefined && savedNativeMode !== targetNativeMode;
  const modeChoices = useMemo(() => modeSwitchChoices(options.data), [options.data]);
  const nativeChoice = modeChoices.find((choice) => choice.mode === 'native');
  const ptyChoice = modeChoices.find((choice) => choice.mode === 'pty');
  const savedModeChoice = savedNativeMode === 'native' ? nativeChoice : savedNativeMode === 'pty' ? ptyChoice : undefined;
  const targetModeChoice = targetNativeMode === 'native' ? nativeChoice : targetNativeMode === 'pty' ? ptyChoice : undefined;
  const features = useMemo(
    () =>
      editFieldFeatures({
        targetMode: config?.mode ?? instance.mode,
        savedMode: instance.mode,
        capabilities: instance.capabilities,
        options: options.data,
      }),
    [config?.mode, instance.mode, instance.capabilities, options.data],
  );
  /**
   * 已保存限额但节点没确认普通进程的限额能力：只回显不伪装可改；
   * 提交时原值照旧带上，不因表单不提供修改而丢掉已保存的限额。
   */
  const savedLimits = config?.mode === 'native' ? config.limits : undefined;
  const limitsUnsupportedReason =
    targetNativeMode === 'native' && features.limits !== true && savedLimits !== undefined
      ? '当前节点未声明普通进程的资源限额能力（可能为旧 Runner）：本表单只回显已保存的限额，不能新增、修改或清空。已保存的值会随完整配置原样提交；旧 Runner 不接受这些值时整份保存会被拒绝，并显示节点返回的原因。更新节点插件并重新打开本窗口后可修改。'
      : undefined;
  const running = isRunningState(instance.state);
  const pty = targetMode === 'pty';
  const docker = instance.mode === 'docker';
  const dockerStopSupported = docker && options.data !== undefined && featuresForMode(options.data, 'docker').stopInput === true;
  // PTY 的停止命令能力来自节点 byMode.gracefulStop；详情能力表不保证带 stopInput，不能拿它判断同模式旧编辑
  const ptyStopSupported = options.data === undefined ? undefined : featuresForMode(options.data, 'pty').stopInput === true;
  const retainedStopBytes = utf8Length(instance.stopInput ?? '');
  const nextRunFields = NEXT_RUN_FIELDS.filter((item) => {
    switch (item.key) {
      case 'network':
      case 'ports':
      case 'mounts':
        return targetMode === 'docker';
      case 'env':
        return targetMode === 'docker' && features.env;
      case 'limits':
        return features.limits;
      case 'cores':
        return features.cpuCores;
      case 'stdin':
        return targetMode === 'native' && features.managedStdin;
      default:
        return true;
    }
  });

  // 每次打开都按当前实例重置草稿；关掉再开不会带上上一次未保存的修改
  useEffect(() => {
    if (!visible) {
      return;
    }
    setName(instance.name);
    setWorkDir(instance.workDir ?? '');
    setDirectoryGeneration(undefined);
    setDirOpen(false);
    setCreateDirectory(instance.createDirectory === true);
    setConfig(instance.config);
    setNativeDrafts(nativeDraftsOf(instance.config));
    setStopInput(instance.stopInput ?? '');
    setCpuCores(cpuCoresText(instance.config?.cpuCores));
    setErrors({});
    setPortErrors({});
    setPortDrafts(draftsFromAssignments(instance.portAssignments ?? []));
    setFailure(null);
    setGamePresetId(instance.gamePresetId ?? '');
    // 只在打开、实例身份或版本变化时重置；父页面轮询刷新（同一版本）不能冲掉正在编辑的内容
  }, [visible, instance.id, instance.version]);

  const assignments = instance.portAssignments ?? EMPTY_ASSIGNMENTS;

  /**
   * 切换运行方式只改表单目标：公共字段取当前草稿，目标方式上次的草稿优先恢复；
   * Docker 不参与，保存前都不写节点。
   */
  const changeTargetMode = (next: NativeMode) => {
    if (config === undefined || config.mode === 'docker' || config.mode === next) {
      return;
    }
    const current = config;
    const restored = nativeDrafts[next];
    if (restored === undefined) {
      setConfig(nativeConfigForMode(current, next));
    } else {
      const cwd = current.cwd ?? restored.cwd;
      const recordLogs = current.recordLogs ?? restored.recordLogs;
      setConfig({
        ...restored,
        mode: next,
        startCommand: current.startCommand,
        ...(cwd === undefined ? {} : { cwd }),
        ...(recordLogs === undefined ? {} : { recordLogs }),
      });
    }
    setNativeDrafts((previous) => ({ ...previous, [current.mode]: current }));
    setErrors({});
    setFailure(null);
  };

  // CPU 核心绑定：节点未声明运行时能力时保持原值，不绕过能力直接改
  const cpuSubmission = cpuCoresSubmission(instance.config?.cpuCores, cpuCores);
  const cpuCoresError =
    targetNativeMode === 'pty' || features.cpuCores !== true
      ? undefined
      : validateCpuCoresText(cpuCores, true);
  const configWithCores =
    config === undefined || features.cpuCores !== true || !cpuSubmission.ok
      ? config
      : withCpuCores(config, cpuSubmission.cores);

  // 端口处置的实时结果：既用于行内错误，也让预览只带有效改动
  const liveChanges = useMemo(
    () =>
      config === undefined
        ? undefined
        : buildPortChanges(assignments, portDrafts, config),
    [assignments, portDrafts, config],
  );
  const livePortErrors = liveChanges !== undefined && !liveChanges.ok ? liveChanges.errors : {};
  const previewChanges =
    liveChanges !== undefined && liveChanges.ok && liveChanges.changes.length > 0
      ? liveChanges.changes
      : undefined;

  // 只改预设：保存只更新面板元数据，不写节点配置、不改节点 revision、不重启
  const presetDiff = presetEditDiff(
    {
      gamePresetId: instance.gamePresetId,
      name: instance.name,
      workDir: instance.workDir ?? '',
      createDirectory: instance.createDirectory === true,
      config: instance.config,
      stopInput: instance.stopInput ?? '',
      portChanges: [],
    },
    {
      gamePresetId,
      name,
      workDir,
      createDirectory,
      config: configWithCores,
      stopInput,
      portChanges: liveChanges !== undefined && liveChanges.ok ? liveChanges.changes : [],
    },
  );
  // 原值未改选时（含实例原绑定的是已归档预设）不提交该字段，避免把旧 ID 当成新绑定
  const presetDelta = presetBindingPayload(instance.gamePresetId, gamePresetId);

  const validate = (): { errors: Record<string, string>; changes: PortChange[] } => {
    const next: Record<string, string> = {};
    const nameError = validateInstanceName(name);
    if (nameError !== undefined) {
      next.name = nameError;
    }
    const workDirError = directoryGeneration === undefined ? validateWorkDir(workDir) : workDir.trim() === '' ? '请选择工作目录' : undefined;
    if (workDirError !== undefined) {
      next.workDir = workDirError;
    }
    // 目标方式必须由本次读取到的节点能力确认；读取中、失败或未声明时不允许提交切换
    if (switchingMode && targetModeChoice !== undefined) {
      if (options.phase !== 'ready') {
        next.mode = '节点能力尚未读取完成；确认目标运行方式可用前不能保存切换。请重试读取能力，或切回原运行方式。';
      } else if (!targetModeChoice.available) {
        next.mode = `节点当前未确认${targetModeChoice.label}方式：${targetModeChoice.reason ?? '未返回原因'}。请切回原运行方式或更新节点插件。`;
      }
    }
    let changes: PortChange[] = [];
    if (config === undefined) {
      next.config = '没有读到已保存的运行参数，无法提交编辑；请刷新实例后重试。';
    } else {
      Object.assign(next, validateEditConfig(config, name, features, workDir, directoryGeneration === undefined ? 'manual' : 'preview'));
      Object.assign(next, validateDockerPorts(config));
      // host 网络不允许端口映射；先在本窗口提示，避免提交后才被节点拒绝
      const networkError = validateDockerNetwork(config);
      if (networkError !== undefined) next.ports = networkError;
      const built = buildPortChanges(assignments, portDrafts, config);
      if (built.ok) {
        changes = built.changes;
        setPortErrors({});
      } else {
        Object.assign(next, built.errors);
        setPortErrors(built.errors);
      }
    }
    let stopError: string | undefined;
    if (docker) {
      stopError = validateEditStopInput(stopInput, instance.stopInput ?? '', dockerStopSupported);
    } else if (pty) {
      // 切换到 PTY 时，节点未确认正常停止能力就不能带上非空命令；后端会直接拒绝
      const unsupported = switchingMode && options.phase === 'ready' && ptyStopSupported === false && stopInput !== '';
      stopError = unsupported
        ? '节点未确认目标 PTY 支持停止命令；请清空停止命令，或保持原运行方式。'
        : validateStopInput(stopInput);
    }
    if (stopError !== undefined) next.stopInput = stopError;
    if (cpuCoresError !== undefined) next.cpuCores = cpuCoresError;
    return { errors: next, changes };
  };

  const submit = async (restart: boolean) => {
    const result = validate();
    setErrors(result.errors);
    setFailure(null);
    if (Object.keys(result.errors).length > 0 || config === undefined || configWithCores === undefined) {
      return;
    }
    // 只改了预设时不重启：面板只更新元数据，节点配置与运行代次都不变
    const effectiveRestart = presetDiff.presetOnly ? false : restart;
    setSubmitting(effectiveRestart ? 'restart' : 'save');
    try {
      await onSave(
        {
          name: name.trim(),
          workDir: directoryGeneration === undefined ? workDir.trim() : workDir,
          ...(directoryGeneration === undefined ? {} : { directoryView: 'file' as const, directoryGeneration }),
          createDirectory,
          config: submissionConfig(configWithCores),
          stopInput: editStopInputValue(targetMode, stopInput),
          ...(result.changes.length === 0 ? {} : { portChanges: result.changes }),
          ...(presetDelta === undefined ? {} : { gamePresetId: presetDelta }),
        },
        effectiveRestart,
      );
    } catch (error: unknown) {
      setFailure(
        `保存请求未完成：${messageOf(error)}。如果无法确认服务端是否已生效，请关闭窗口刷新实例，核对版本与配置后再决定是否重试。`,
      );
    } finally {
      setSubmitting(null);
    }
  };

  // 只改预设：走独立的 game-preset 接口，不提交运行参数，也不进入节点保存 / 重启流程
  const savePresetOnly = async () => {
    setFailure(null);
    setErrors({});
    setSubmitting('preset');
    try {
      await onSavePreset(gamePresetId);
      onClose();
    } catch (error: unknown) {
      setFailure(
        `保存游戏预设未完成：${messageOf(error)}。该接口只更新面板元数据；版本已变化或接口不可用时不会改动实例，可核对版本后重试。`,
      );
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <>
    <Modal
      title={`编辑实例：${instance.name}`}
      visible={visible}
      width={760}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      maskClosable={false}
      closeOnEsc={submitting === null}
      onCancel={onClose}
      footer={
        <div className={styles.dialogFooter}>
          <Button onClick={onClose} disabled={submitting !== null}>
            取消
          </Button>
          {presetDiff.presetOnly ? (
            <Button
              theme="solid"
              type="primary"
              loading={submitting === 'preset'}
              disabled={submitting !== null}
              onClick={() => void savePresetOnly()}
            >
              保存预设（不重启）
            </Button>
          ) : (
            <>
              <Button loading={submitting === 'save'} disabled={submitting !== null} onClick={() => void submit(false)}>
                仅保存，稍后手动重启
              </Button>
              <Button
                theme="solid"
                type="primary"
                loading={submitting === 'restart'}
                disabled={submitting !== null}
                onClick={() => void submit(true)}
              >
                保存并重启
              </Button>
            </>
          )}
        </div>
      }
    >
      <div className={styles.inlineTags}>
        <Tag size="small" color={modeMeta.tone}>
          {modeMeta.label}
        </Tag>
        <Tag size="small" color="grey">
          版本 {instance.version}
        </Tag>
        {running ? (
          <Tag size="small" color="green">
            正在运行
          </Tag>
        ) : null}
      </div>

      {running ? (
        <InlineNotice
          type="warning"
          description="实例正在运行：运行方式与启动参数都在下次运行生效，当前代次仍按原方式、原终端与原停机方式运行。停止命令保存后用于下一次正常停机。只有「保存并重启」会在保存成功后正常停止原运行，再按新配置启动新代次。"
        />
      ) : null}

      {failure === null ? null : (
        <InlineNotice
          type="danger"
          description={failure}
        />
      )}

      <PresetPicker
        idPrefix="edit-instance"
        value={gamePresetId}
        onChange={setGamePresetId}
        presets={presets}
        phase={presetsResource.phase}
        error={presetsResource.error}
        onReload={presetsResource.reload}
        current={instance.gamePreset}
        disabled={submitting !== null}
        hint="只改预设时只更新面板元数据，不写节点配置、不重启实例。"
      />

      {presetDiff.presetOnly ? (
        <InlineNotice
          type="info"
          description="只修改了游戏预设：保存只更新面板元数据，不写节点配置、不改节点 revision，也不重启实例。运行参数、工作目录与停止命令都没有改动。"
        />
      ) : presetDiff.presetChanged ? (
        <InlineNotice
          type="info"
          description="本次同时修改了游戏预设与运行参数：预设仍只更新面板元数据，运行参数按原保存与重启契约处理。"
        />
      ) : null}

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="edit-name">
          实例名称（保存后立即生效，不影响正在运行的进程）
        </label>
        <Input
          id="edit-name"
          value={name}
          onChange={(value) => setName(value)}
          validateStatus={errors.name === undefined ? 'default' : 'error'}
        />
        {errors.name === undefined ? null : (
          <p className={styles.fieldError} role="alert">
            {errors.name}
          </p>
        )}
      </div>

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="edit-workdir">
          工作目录
          <Tooltip content="宿主上的绝对路径，下次运行生效" trigger="hover">
            <span className={styles.nextRunMark} tabIndex={0} role="note" aria-label="该字段下次运行才生效">
              <IconAlertCircle aria-hidden="true" /> 下次运行生效
            </span>
          </Tooltip>
        </label>
        <Input
          id="edit-workdir"
          value={workDir}
          onChange={(value) => { setWorkDir(value); setDirectoryGeneration(undefined); }}
          validateStatus={errors.workDir === undefined ? 'default' : 'error'}
        />
        {instance.mode === 'docker' ? (
          <>
            <Button disabled={submitting !== null || options.data?.directoryPreview !== true || options.data?.directoryBinding !== true || !options.data.fileRoot} onClick={() => setDirOpen(true)}>浏览远端目录</Button>
            <p className={styles.fieldHint}>{directoryGeneration === undefined ? '当前填写的是宿主目录。' : '当前为文件视图路径；实际宿主目录提交时核实，完成后在详情显示。'}{options.phase === 'ready' && (options.data?.directoryPreview !== true || options.data?.directoryBinding !== true || !options.data.fileRoot) ? ' 节点未提供可用的目录预览与绑定能力，请手填宿主目录。' : ''}</p>
            {options.phase === 'error' ? <p className={styles.fieldError}>读取目录能力失败：{options.error}。可重试或手填宿主目录。 <Button size="small" onClick={options.reload}>重试</Button></p> : null}
          </>
        ) : null}
        {errors.workDir === undefined ? null : (
          <p className={styles.fieldError} role="alert">
            {errors.workDir}
          </p>
        )}
        <Checkbox disabled={directoryGeneration !== undefined} checked={createDirectory} onChange={(event) => setCreateDirectory(event.target.checked === true)}>
          提交时创建这个目录（仅当它还不存在；已有目录不清空）
        </Checkbox>
      </div>

      {savedNativeMode !== undefined && config !== undefined && (config.mode === 'native' || config.mode === 'pty') ? (
        <div className={styles.field}>
          <span className={styles.fieldLabel} id="edit-mode-label">
            运行方式（下次启动生效）
          </span>
          <RadioGroup
            type="button"
            name="edit-mode"
            aria-labelledby="edit-mode-label"
            aria-describedby="edit-mode-help"
            value={targetMode}
            onChange={(event) => changeTargetMode(event.target.value === 'pty' ? 'pty' : 'native')}
          >
            {/* 已保存方式始终可点回；只锁尚未确认可用的新目标 */}
            <Radio
              value="native"
              disabled={
                submitting !== null ||
                (savedNativeMode !== 'native' && (options.phase !== 'ready' || nativeChoice?.available !== true))
              }
            >
              普通进程
            </Radio>
            <Radio
              value="pty"
              disabled={
                submitting !== null ||
                (savedNativeMode !== 'pty' && (options.phase !== 'ready' || ptyChoice?.available !== true))
              }
            >
              通用控制台（PTY）
            </Radio>
          </RadioGroup>
          <p className={styles.fieldHint} id="edit-mode-help" aria-live="polite">
            {options.phase === 'loading'
              ? '正在读取节点能力；读取完成前不能切换到其他运行方式，可随时保留或切回已保存方式，其他字段仍可继续编辑。'
              : options.phase === 'error'
                ? `读取节点能力失败（${options.error ?? '未返回原因'}），不能确认目标运行方式是否可用；在重新读取成功前只能保留或切回已保存方式，其他字段仍可保存原方式。`
                : switchingMode
                  ? `当前已保存：${modeMeta.label}。保存后下次启动按${instanceModeMeta(targetMode).label}运行；正在运行的代次不会改变。`
                  : `当前已保存：${modeMeta.label}。${modeMeta.description}`}
          </p>
          {options.phase === 'error' ? (
            <div>
              <Button size="small" onClick={options.reload}>重试读取能力</Button>
            </div>
          ) : null}
          {options.phase === 'ready'
            ? modeChoices
                .filter((choice) => !choice.available && choice.mode !== savedNativeMode)
                .map((choice) => (
                  <p className={styles.fieldHint} key={choice.mode}>
                    {choice.label}暂不可选：{choice.reason ?? '节点未返回原因'}
                  </p>
                ))
            : null}
          {options.phase === 'ready' && savedModeChoice !== undefined && !savedModeChoice.available ? (
            <InlineNotice
              type="warning"
              title="节点当前未确认实例已保存的运行方式"
              description="保存可能被节点拒绝；请先核对节点插件版本。"
            />
          ) : null}
          {switchingMode && targetNativeMode !== undefined ? (
            <InlineNotice
              type="info"
              title={`保存后按「${instanceModeMeta(targetNativeMode).label}」启动`}
              description={modeSwitchEffectText(targetNativeMode)}
            />
          ) : null}
          {errors.mode === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {errors.mode}
            </p>
          )}
        </div>
      ) : null}

      <div className={styles.nextRunBox} tabIndex={0} role="note" aria-label="以下字段下次运行才生效">
        <p className={styles.nextRunTitle}>
          <IconAlertCircle aria-hidden="true" /> 运行参数：以下字段都要等下次运行才生效
        </p>
        <ul className={styles.nextRunList}>
          {nextRunFields.map((item) => (
            <li key={item.key}>{item.text}</li>
          ))}
        </ul>
      </div>

      {config === undefined ? (
        <InlineNotice
          type="danger"
          description="没有读到已保存的运行参数（普通用户不返回配置字段）。因此本窗口不能提交编辑。"
        />
      ) : (
        <div className={styles.configFields}>
          <InstanceConfigFields
            mode={targetMode as 'native' | 'pty' | 'docker'}
            value={config}
            onChange={(next) => setConfig(next)}
            features={features}
            errors={errors}
            workDir={workDir}
            workDirSource={directoryGeneration === undefined ? 'manual' : 'preview'}
            disabled={submitting !== null}
            idPrefix="edit-config"
            limitsUnsupportedReason={limitsUnsupportedReason}
            cpuCores={
              targetNativeMode === 'pty'
                ? undefined
                : {
                    text: cpuCores,
                    onChange: setCpuCores,
                    ...(features.cpuCores === true
                      ? {}
                      : {
                          unsupportedReason:
                            '当前节点未声明 CPU 核心绑定能力（可能为旧 Runner）：本表单不提供该设置，已保存的绑定不可修改。更新节点插件并重新打开本窗口后可设置。',
                        }),
                  }
            }
          />
        </div>
      )}
      {errors.config === undefined ? null : (
        <p className={styles.fieldError} role="alert">
          {errors.config}
        </p>
      )}

      {config === undefined ? null : (
        <section className={styles.portSection} aria-labelledby="edit-port-title">
          <h3 className={styles.subTitle} id="edit-port-title">
            端口归属
          </h3>
          <PortAssignmentEditor
            assignments={assignments}
            config={config}
            drafts={portDrafts}
            errors={{ ...portErrors, ...livePortErrors }}
            disabled={submitting !== null}
            onChange={(port, patch) => {
              setPortDrafts((previous) => ({
                ...previous,
                [port]: {
                  ...(previous[port] ?? { purpose: '', released: false }),
                  ...patch,
                },
              }));
              setPortErrors((previous) => {
                if (!(`port.${port}` in previous)) {
                  return previous;
                }
                const next = { ...previous };
                delete next[`port.${port}`];
                return next;
              });
            }}
          />
          {liveChanges !== undefined && !liveChanges.ok ? (
            <p className={styles.fieldHint}>
              端口处置仍有错误，预览不会包含这些改动；请先按上方提示修正。
            </p>
          ) : null}
          <PortPreview
            nodeId={instance.nodeId}
            config={config}
            instanceId={instance.id}
            version={instance.version}
            portChanges={previewChanges}
            disabled={submitting !== null}
            idPrefix="edit-port"
          />
        </section>
      )}

      {pty || docker ? (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="edit-stopinput">停止命令（可选）</label>
          <TextArea
            id="edit-stopinput"
            value={stopInput}
            rows={2}
            disabled={submitting !== null}
            autoComplete="off"
            spellCheck={false}
            placeholder="例如 stop"
            onChange={(value) => setStopInput(value)}
            validateStatus={errors.stopInput === undefined ? 'default' : 'error'}
            aria-describedby="edit-stopinput-help"
            aria-invalid={errors.stopInput !== undefined}
          />
          <p className={styles.fieldHint} id="edit-stopinput-help">
            {docker
              ? '正常停机时发送到原容器主进程终端；超时不会自动强制停止。留空使用 Docker 原停止方式。'
              : '正常停机时发送到原 PTY；留空时手动停止会强制结束，重启等操作仍按正常停止流程处理。'}
            保存后在下一次正常停机生效。{docker ? '无需重建容器。' : ''}
            发送时单独一行的 ^C 转为 Ctrl+C 控制码（不补回车），其余行的换行转为回车并在末尾补回车，行内的 ^C 不转换；
            原文与发送内容均最多 4096 字节，不含空字符。
            当前原文 {utf8Length(stopInput)} 字节，审计不显示命令。
          </p>
          {docker && !dockerStopSupported ? (
            <p className={styles.fieldHint}>
              {options.phase === 'loading' ? '正在读取节点能力；' : options.phase === 'error' ? '读取节点能力失败；' : '当前节点未声明支持停止命令；'}
              已保存的命令可原样保留或清空，不能新增或修改为其他非空命令；使用已有命令停机需要先更新节点插件。
              {options.phase === 'error' ? <Button size="small" onClick={options.reload}>重试读取能力</Button> : null}
            </p>
          ) : null}
          {switchingMode && pty && ptyStopSupported === false ? (
            <p className={styles.fieldHint}>
              当前节点未确认目标 PTY 的正常停止能力：保存时需要清空停止命令，或切回原运行方式。
            </p>
          ) : null}
          {errors.stopInput === undefined ? null : (
            <p className={styles.fieldError} role="alert">{errors.stopInput}</p>
          )}
        </div>
      ) : null}

      {targetNativeMode === 'native' ? (
        <div className={styles.field}>
          <span className={styles.fieldLabel}>停止命令与正常停止（普通进程）</span>
          <p className={styles.fieldHint}>
            普通进程不使用停止命令：正常停止默认向进程发送 Ctrl+C（标准中断通知）；实例显式启用「关闭标准输入即停止」时按 stdin EOF 处理（该开关只在 Windows 生效），「立即终止」是单独的强停。
            旧节点插件可能仍按各自方式处理正常停止，界面不据此改写停机结果。
          </p>
          {instance.mode === 'pty' || retainedStopBytes > 0 ? (
            <p className={styles.fieldHint}>
              {retainedStopBytes > 0
                ? `本窗口的停止命令不会保存或提交给普通进程。已保存的原命令（${retainedStopBytes} 字节）会保留，只在实际运行方式为 PTY 时用于正常停机，包括保存并重启时先停原 PTY。`
                : '普通进程不使用停止命令，本窗口的停止命令不会保存或提交。'}
            </p>
          ) : null}
        </div>
      ) : null}
    </Modal>
    {instance.mode === 'docker' && options.data ? <DirectoryPicker
      visible={dirOpen} nodeId={instance.nodeId} nodeName={instance.nodeName ?? instance.nodeId}
      os={options.data.os} initialPath={directoryGeneration === undefined ? options.data.fileRoot : workDir}
      onCancel={() => setDirOpen(false)}
      onSelect={(path, generation) => { setWorkDir(path); setDirectoryGeneration(generation); setCreateDirectory(false); setDirOpen(false); }}
    /> : null}
    </>
  );
}
