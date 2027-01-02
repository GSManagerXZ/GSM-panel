import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../../components/minecraftTheme/MinecraftThemeContext';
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
import {
  storageQuotaEditValue,
  storageQuotaInputValue,
  storageQuotaModeSupported,
} from '../../storageQuota';
import { PresetPicker } from '../../gameConfigs/PresetPicker';
import { presetBindingPayload, presetEditDiff } from '../../gameConfigs/model';
import { validateInstanceLimits } from '../../limitsModel';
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
  submittedHostWorkDir,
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
import { imageListStateFromOptions } from '../../imageOptions';
import { useNodeEnvironments } from '../../../../hooks/useNodeEnvironments';
import {
  ENVIRONMENT_KEEP,
  environmentBindingPayload,
  environmentSelectState,
  initialEnvironmentSelection,
  savedEnvironmentId,
  withEnvironmentBinding,
} from '../../environmentBinding';
import {
  directoryRootOf,
  directoryViewSwitchNotice,
  editableInstanceDirectory,
  effectiveHostDirectory,
  looksLikeHostPath,
  switchDirectoryView,
  validateVirtualDirectory,
  type DirectoryViewMode,
} from '../../directoryModel.ts';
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
  /** 普通编辑中仅有变化时才出现；清空为 null */
  storageQuotaMb?: number | null;
}

interface EditInstanceDialogProps {
  visible: boolean;
  instance: InstanceDetail;
  onClose: () => void;
  /** 由页面执行 PUT（可选随后重启）；失败时抛出错误，弹窗保留输入并显示原因 */
  onSave: (draft: EditDraft, restart: boolean) => Promise<void>;
  /** 只改预设时走独立接口：返回实例详情，不调用节点保存、不重启 */
  onSavePreset: (gamePresetId: string) => Promise<void>;
  /** 磁盘锁定期间仅保存配额：请求只含版本与配额，不保存运行参数、不重启 */
  onSaveStorageQuota: (storageQuotaMb: number | null) => Promise<void>;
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
    ? '启动命令、工作目录、实例名称、分配与游戏预设保持不变；资源限额、CPU 绑定与受管 stdin 仅适用于普通进程。'
    : '启动命令、工作目录、实例名称、分配与游戏预设保持不变；PTY 的终端行列与停止命令对普通进程不适用。';
}

/**
 * 编辑实例：复用创建参数表单，只提交「该实例的完整定义」。
 * 运行中保存不影响当前代次；「保存并重启」先确认保存成功再停原运行，
 * 重启失败单独报告「配置已保存」，不把两者混成一句话。
 */
export function EditInstanceDialog({
  visible,
  instance,
  onClose,
  onSave,
  onSavePreset,
  onSaveStorageQuota,
}: EditInstanceDialogProps) {
  const mc = useMinecraftTheme();
  const storage = instance.storage;
  const storageLocked = storage?.locked === true;
  const savedStorageQuotaMb = storage?.quotaMb ?? null;
  const [name, setName] = useState(instance.name);
  const [workDir, setWorkDir] = useState(instance.workDir);
  const [workDirView, setWorkDirView] = useState<DirectoryViewMode>('host');
  const [directoryGeneration, setDirectoryGeneration] = useState<string | undefined>();
  const [dirOpen, setDirOpen] = useState(false);
  const [dirSwitchNotice, setDirSwitchNotice] = useState<string | null>(null);
  // 编辑的是已有实例，工作目录已存在；显式勾选才尝试创建新目录，避免重复创建同名目录。
  const [createDirectory, setCreateDirectory] = useState(false);
  const dirAppliedRef = useRef('');
  const dirDirtyRef = useRef(false);
  const options = useInstanceOptions(visible ? instance.nodeId : '');
  const imageList = imageListStateFromOptions(options, instance.nodeId);
  const directoryRoot = directoryRootOf(options.data);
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
  const [submitting, setSubmitting] = useState<'save' | 'restart' | 'preset' | 'quota' | null>(null);
  const [gamePresetId, setGamePresetId] = useState(instance.gamePresetId ?? '');
  const [storageQuotaText, setStorageQuotaText] = useState(() =>
    storageQuotaInputValue(savedStorageQuotaMb),
  );

  const loadPresets = useCallback(() => gamePresetsApi.list(), []);
  const presetsResource = useApiResource(loadPresets, 'edit-game-presets');
  const presets = presetsResource.data?.presets ?? [];

  const modeMeta = instanceModeMeta(instance.mode);
  const savedNativeMode: NativeMode | undefined =
    instance.mode === 'native' || instance.mode === 'pty' ? instance.mode : undefined;
  /** 表单当前的目标方式；Docker 实例不参与切换，目标恒为 Docker */
  const targetMode: InstanceMode | string = config?.mode ?? instance.mode;
  /**
   * 运行环境绑定：saved 是打开时读到的保存值，selection 是本次表单选择。
   * 保存时按「省略/保留/null/绑定」换算，读取失败或 Runner 不可绑定都不清空原值。
   * Docker 目标不需要宿主 JDK，不为此发环境请求。
   */
  const savedEnvironment = savedEnvironmentId(instance.mode, instance.config);
  const [environmentSelection, setEnvironmentSelection] = useState(savedEnvironment);
  const envResource = useNodeEnvironments(
    visible ? instance.nodeId : '',
    visible && targetMode !== 'docker',
  );
  const envAppliedRef = useRef(false);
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
      ? '当前节点未声明资源限额能力；已保存的限额仅回显，更新节点插件后可修改。'
      : undefined;
  const running = isRunningState(instance.state);
  const quotaOnly = storageLocked;
  const quotaModeEligible = storageQuotaModeSupported(options.data, targetMode);
  const quotaFieldVisible = quotaOnly || quotaModeEligible;
  const quotaCanEdit = quotaOnly
    ? storage?.canSetQuota === true
    : quotaModeEligible && storage?.canSetQuota !== false;
  const quotaParse = storageQuotaEditValue(savedStorageQuotaMb, storageQuotaText);
  const quotaChanged =
    quotaCanEdit && quotaParse.ok && quotaParse.changed;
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
    setWorkDirView('host');
    setDirectoryGeneration(undefined);
    setDirOpen(false);
    setDirSwitchNotice(null);
    dirAppliedRef.current = '';
    dirDirtyRef.current = false;
    setCreateDirectory(false);
    setConfig(instance.config);
    setNativeDrafts(nativeDraftsOf(instance.config));
    setStopInput(instance.stopInput ?? '');
    setCpuCores(cpuCoresText(instance.config?.cpuCores));
    setErrors({});
    setPortErrors({});
    setPortDrafts(draftsFromAssignments(instance.portAssignments ?? []));
    setFailure(null);
    setGamePresetId(instance.gamePresetId ?? '');
    setStorageQuotaText(storageQuotaInputValue(savedStorageQuotaMb));
    setEnvironmentSelection(savedEnvironment);
    envAppliedRef.current = false;
    // 只在打开、实例身份或版本变化时重置；父页面轮询刷新（同一版本）不能冲掉正在编辑的内容
  }, [visible, instance.id, instance.version, savedEnvironment, savedStorageQuotaMb]);

  /**
   * 环境快照到达后校正一次初始选择：已保存绑定仍就绪就保持选中，
   * 不在就绪清单里则转为「保持原绑定」，绝不静默清空。
   */
  useEffect(() => {
    if (!visible || envAppliedRef.current) {
      return;
    }
    const data = envResource.data;
    if (envResource.phase !== 'ready' || data === undefined) {
      return;
    }
    envAppliedRef.current = true;
    setEnvironmentSelection((previous) =>
      previous !== savedEnvironment
        ? previous
        : initialEnvironmentSelection(savedEnvironment, data.java.installations),
    );
  }, [visible, envResource.phase, envResource.data, savedEnvironment]);

  /**
   * 目录能力到达后，把授权根内的旧实例宿主路径确定性映射为 / 路径；
   * 只应用一次，用户已开始编辑时不覆盖。根外路径保持宿主视图，不伪造映射。
   */
  useEffect(() => {
    if (!visible || options.phase !== 'ready' || options.data === undefined) {
      return;
    }
    const key = [
      instance.id,
      instance.version,
      options.data.hostBasePath ?? '',
      options.data.directoryGeneration ?? '',
    ].join(':');
    if (dirAppliedRef.current === key) {
      return;
    }
    dirAppliedRef.current = key;
    if (dirDirtyRef.current) {
      return;
    }
    const initial = editableInstanceDirectory(instance.workDir ?? '', options.data);
    setWorkDir(initial.path);
    setWorkDirView(initial.view);
    setDirectoryGeneration(initial.generation);
  }, [
    visible,
    instance.id,
    instance.version,
    instance.workDir,
    options.phase,
    options.data,
  ]);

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

  // 当前编辑视图对应的真实宿主目录；代次不一致/无法确认时为 undefined，不参与静默映射。
  const effectiveEditHostDir = effectiveHostDirectory(
    workDir,
    workDirView,
    directoryGeneration,
    options.data,
  );
  // 只改预设：保存只更新面板元数据，不写节点配置、不改节点 revision、不重启。
  // 目录用真实宿主路径比较：/game 在同代次下映射回 /srv/gsm-root/game 不算变化。
  // 运行环境绑定不写在 config 里，必须单独计入运行参数变化，否则「只改预设 + 改 JDK」会漏写绑定。
  const environmentBinding = environmentBindingPayload({
    mode: targetMode,
    selection: environmentSelection,
    saved: savedEnvironment,
    bindable: envResource.data?.java.bindingReady === true,
  });
  const environmentCapability = environmentSelectState({
    bindingReady: envResource.data?.java.bindingReady === true,
    phase: envResource.phase,
    ...(envResource.error === undefined ? {} : { error: envResource.error }),
    ...(envResource.data === undefined ? {} : { statusReady: envResource.data.java.status === 'ready' }),
  });
  const presetDiff = presetEditDiff(
    {
      gamePresetId: instance.gamePresetId,
      name: instance.name,
      workDir: instance.workDir ?? '',
      // 编辑弹窗默认不勾选创建（目录已存在），基线必须与表单初值一致。
      createDirectory: false,
      config: instance.config,
      stopInput: instance.stopInput ?? '',
      portChanges: [],
      // 基线：按打开时的原绑定计算，未改动时同样是「省略」
      environmentBinding: environmentBindingPayload({
        mode: instance.mode,
        selection: savedEnvironment,
        saved: savedEnvironment,
        bindable: true,
      }),
    },
    {
      gamePresetId,
      name,
      workDir: effectiveEditHostDir,
      createDirectory,
      config: configWithCores,
      stopInput,
      portChanges: liveChanges !== undefined && liveChanges.ok ? liveChanges.changes : [],
      environmentBinding,
    },
  );
  const quotaInvalid = quotaCanEdit && !quotaParse.ok;
  const presetOnlyAction =
    presetDiff.presetOnly && !quotaChanged && !quotaInvalid;
  // 原值未改选时（含实例原绑定的是已归档预设）不提交该字段，避免把旧 ID 当成新绑定
  const presetDelta = presetBindingPayload(instance.gamePresetId, gamePresetId);

  const changeWorkDirView = (nextView: DirectoryViewMode) => {
    if (nextView === workDirView) {
      return;
    }
    dirDirtyRef.current = true;
    setDirSwitchNotice(null);
    setErrors((previous) => {
      if (previous.workDir === undefined) {
        return previous;
      }
      const nextErrors = { ...previous };
      delete nextErrors.workDir;
      return nextErrors;
    });
    const switched = switchDirectoryView(
      { path: workDir, view: workDirView, generation: directoryGeneration },
      nextView,
      options.data,
    );
    setWorkDir(switched.path);
    setWorkDirView(switched.view);
    setDirectoryGeneration(switched.generation);
    if (switched.reset || switched.path === '') {
      setCreateDirectory(false);
    }
    const notice = directoryViewSwitchNotice(switched);
    if (notice !== undefined) {
      setDirSwitchNotice(notice);
    }
  };

  const validate = (): { errors: Record<string, string>; changes: PortChange[] } => {
    const next: Record<string, string> = {};
    const nameError = validateInstanceName(name);
    if (nameError !== undefined) {
      next.name = nameError;
    }
    if (quotaCanEdit && !quotaParse.ok) {
      next.storageQuotaMb = quotaParse.error;
    }
    if (workDirView === 'file') {
      const linux = /^linux/i.test((options.data?.os ?? '').trim());
      const generation = (directoryGeneration ?? '').trim();
      const current = (directoryRoot?.generation ?? '').trim();
      const bindingOk = options.phase !== 'ready' || options.data?.directoryBinding === true;
      if (!bindingOk) {
        next.workDir = '目录预览依赖的文件绑定能力已不可用；请重新选择，或切到宿主绝对路径（高级）';
      } else if (workDir.trim() === '') {
        next.workDir = '请选择或填写授权根内的工作目录';
      } else if (directoryRoot !== undefined) {
        const pathError = validateVirtualDirectory(workDir);
        if (pathError !== undefined) {
          next.workDir = pathError;
        }
      } else if (options.phase === 'error') {
        next.workDir = '读取节点目录能力失败，无法核实 / 路径；请重试或切到宿主绝对路径（高级）';
      } else if (options.phase !== 'ready') {
        next.workDir = '正在读取节点目录能力；请稍后重试，或切到宿主绝对路径（高级）';
      } else if (linux) {
        // 旧版 Options 不返回根上下文；显式取得的预览代次仍可交给后端核实，不伪造宿主映射。
        if (generation === '') {
          next.workDir =
            '节点授权根当前不可核实，也没有可用的目录授权代次；请重新读取节点能力，或切到宿主绝对路径（高级）';
        } else {
          const pathError = validateVirtualDirectory(workDir);
          if (pathError !== undefined) {
            next.workDir = pathError;
          }
        }
      } else {
        const pathError = validateWorkDir(workDir, options.data?.os);
        if (pathError !== undefined) {
          next.workDir = pathError;
        }
      }
      if (next.workDir === undefined) {
        if (generation === '') {
          next.workDir = '目录视图缺少授权代次，请重新选择目录或重新读取节点能力';
        } else if (current !== '' && generation !== current) {
          next.workDir = '节点文件授权代次已变化，请重新选择目录，或切到宿主绝对路径（高级）';
        }
      }
    } else {
      const workDirError = validateWorkDir(workDir, options.data?.os);
      if (workDirError !== undefined) {
        next.workDir = workDirError;
      }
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
      // Docker 既有 mounts 可能是具体 host source：同代次可映射时按真实宿主目录/manual 匹配，
      // 避免无目录更改也被误报缺少工作目录挂载；无法确认映射时仍按 preview 要求 useWorkDir。
      const validatedWorkDir =
        workDirView === 'file' && effectiveEditHostDir !== undefined ? effectiveEditHostDir : workDir;
      const validatedSource =
        workDirView === 'file' && effectiveEditHostDir === undefined ? 'preview' : 'manual';
      Object.assign(
        next,
        validateEditConfig(config, name, features, validatedWorkDir, validatedSource),
      );
      // 限额表单可见可改时才在本地按方式校验；能力未声明时已保存限额只回显，不因旧值阻塞其他编辑。
      if (config.limits !== undefined && features.limits === true) {
        Object.assign(next, validateInstanceLimits(config.mode, config.limits));
      }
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
    // 选了 JDK 但当前无法确认可绑定：明确阻止保存，不静默丢掉该选择
    const selectedEnvironment = environmentSelection.trim();
    if (
      targetMode !== 'docker' &&
      selectedEnvironment !== '' &&
      selectedEnvironment !== ENVIRONMENT_KEEP &&
      !environmentCapability.canBind
    ) {
      next.environmentId =
        '所选 JDK 当前无法确认可绑定（节点环境读取失败或 Runner 未就绪）；请刷新后重新确认，或把运行环境改为「不指定」。';
    }
    return { errors: next, changes };
  };

  const resolvedHostHint =
    workDirView === 'file' && workDir.trim() !== '' ? effectiveEditHostDir : undefined;
  const generationStale =
    workDirView === 'file' &&
    directoryRoot !== undefined &&
    (directoryGeneration ?? '').trim() !== '' &&
    directoryGeneration !== directoryRoot.generation;
  const hostPathMisplaced =
    workDirView === 'file' &&
    directoryRoot !== undefined &&
    looksLikeHostPath(workDir, directoryRoot.hostRoot);
  const editNodeLinux = /^linux/i.test((options.data?.os ?? '').trim());
  const canBrowseDirectory =
    options.data?.directoryPreview === true &&
    options.data?.directoryBinding === true &&
    (options.data?.fileRoot ?? '').trim() !== '' &&
    (editNodeLinux || instance.mode === 'docker');
  const pickerStart =
    workDirView === 'file' && workDir.trim() !== ''
      ? workDir
      : (options.data?.fileRoot ?? '');

  const submit = async (restart: boolean) => {
    const result = validate();
    setErrors(result.errors);
    setFailure(null);
    if (Object.keys(result.errors).length > 0 || config === undefined || configWithCores === undefined) {
      return;
    }
    // 只改了预设时不重启：面板只更新元数据，节点配置与运行代次都不变
    const effectiveRestart = presetOnlyAction ? false : restart;
    // 未编辑/保持原值的宿主目录提交原始字符串，避免把合法的尾随空白静默去掉；
    // 已编辑的宿主路径维持既有校验后的 trim 行为。file 视图始终提交 / 路径+代次。
    const submittedWorkDir =
      workDirView === 'file'
        ? workDir
        : submittedHostWorkDir(workDir, instance.workDir ?? '');
    setSubmitting(effectiveRestart ? 'restart' : 'save');
    try {
      await onSave(
        {
          name: name.trim(),
          workDir: submittedWorkDir,
          ...(workDirView === 'file'
            ? {
                directoryView: 'file' as const,
                ...((directoryGeneration ?? '').trim() === ''
                  ? {}
                  : { directoryGeneration: (directoryGeneration ?? '').trim() }),
              }
            : {}),
          createDirectory,
          config: submissionConfig(
            withEnvironmentBinding(configWithCores, {
              mode: targetMode,
              selection: environmentSelection,
              saved: savedEnvironment,
              bindable: envResource.data?.java.bindingReady === true,
            }),
          ),
          stopInput: editStopInputValue(targetMode, stopInput),
          ...(result.changes.length === 0 ? {} : { portChanges: result.changes }),
          ...(presetDelta === undefined ? {} : { gamePresetId: presetDelta }),
          ...(quotaCanEdit && quotaChanged && quotaParse.ok
            ? { storageQuotaMb: quotaParse.value }
            : {}),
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
        `保存游戏预设未完成：${messageOf(error)}。可核对版本后重试。`,
      );
    } finally {
      setSubmitting(null);
    }
  };

  // 磁盘锁定期间只保存配额：不提交名称、目录、运行参数或重启意图
  const saveStorageQuota = async () => {
    if (!quotaCanEdit) {
      return;
    }
    setFailure(null);
    setErrors({});
    if (!quotaParse.ok) {
      setErrors({ storageQuotaMb: quotaParse.error });
      return;
    }
    if (!quotaChanged) {
      return;
    }
    setSubmitting('quota');
    try {
      await onSaveStorageQuota(quotaParse.value);
    } catch (error: unknown) {
      setFailure(
        `保存磁盘配额未完成：${messageOf(error)}。保留当前输入，可刷新实例核对版本、配额与同步状态后再试。`,
      );
    } finally {
      setSubmitting(null);
    }
  };

  if (quotaOnly) {
    const lockedReason =
      (storage?.reason ?? '').trim() || '磁盘占用已超出配额或尚未核实。';
    return (
      <>
        <Modal
          title={`调整磁盘配额：${instance.name}`}
          visible={visible}
          className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mcDetail)}
          width={620}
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
              <Button
                theme="solid"
                type="primary"
                loading={submitting === 'quota'}
                disabled={
                  submitting !== null ||
                  !quotaCanEdit ||
                  (quotaParse.ok && !quotaChanged)
                }
                onClick={() => void saveStorageQuota()}
              >
                保存配额
              </Button>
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
            <Tag size="small" type="light" color="amber">
              磁盘使用受限
            </Tag>
          </div>

          <InlineNotice
            type="warning"
            title="当前仅可调整磁盘配额"
            description={`${lockedReason} 此操作只保存磁盘配额，不提交运行参数，也不会启动或重启实例；是否解除限制以节点同步后的详情为准。`}
          />

          {failure === null ? null : (
            <InlineNotice type="danger" description={failure} />
          )}

          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="edit-storage-quota">
              磁盘配额（MB）
            </label>
            <Input
              id="edit-storage-quota"
              value={storageQuotaText}
              disabled={submitting !== null || !quotaCanEdit}
              inputMode="numeric"
              suffix="MB"
              autoComplete="off"
              spellCheck={false}
              placeholder="留空表示不限制"
              validateStatus={errors.storageQuotaMb === undefined ? 'default' : 'error'}
              aria-invalid={errors.storageQuotaMb !== undefined}
              aria-describedby={
                errors.storageQuotaMb === undefined
                  ? 'edit-storage-quota-help'
                  : 'edit-storage-quota-help edit-storage-quota-error'
              }
              onChange={(value) => setStorageQuotaText(value)}
            />
            <p className={styles.fieldHint} id="edit-storage-quota-help">
              留空表示不限制；填写 1–9223372036854 的整数 MB（1 MB = 1,000,000 字节）。保存后不会自动启动实例。
            </p>
            {quotaCanEdit ? null : (
              <p className={styles.fieldHint}>
                当前不能设置配额；可删除文件释放空间，或刷新详情后重试。
              </p>
            )}
            {errors.storageQuotaMb === undefined ? null : (
              <p className={styles.fieldError} role="alert" id="edit-storage-quota-error">
                {errors.storageQuotaMb}
              </p>
            )}
          </div>
        </Modal>
      </>
    );
  }

  return (
    <>
    <Modal
      title={`编辑实例：${instance.name}`}
      visible={visible}
      className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mcDetail)}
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
          {presetOnlyAction ? (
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
          description="实例正在运行：新配置在下次运行生效；「保存并重启」会在保存成功后重启实例。"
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

      {presetOnlyAction ? (
        <InlineNotice
          type="info"
          description="已保存游戏预设，仅更新面板元数据。"
        />
      ) : presetDiff.presetChanged ? (
        <InlineNotice
          type="info"
          description={
            quotaChanged && !presetDiff.runtimeChanged
              ? '已同时保存游戏预设与磁盘配额。'
              : '已同时保存游戏预设与运行参数。'
          }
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

      {quotaFieldVisible ? (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="edit-storage-quota">
            磁盘配额（MB）
          </label>
          <Input
            id="edit-storage-quota"
            value={storageQuotaText}
            disabled={submitting !== null || !quotaCanEdit}
            inputMode="numeric"
            suffix="MB"
            autoComplete="off"
            spellCheck={false}
            placeholder="留空表示不限制"
            validateStatus={errors.storageQuotaMb === undefined ? 'default' : 'error'}
            aria-invalid={errors.storageQuotaMb !== undefined}
            aria-describedby={
              errors.storageQuotaMb === undefined
                ? 'edit-storage-quota-help'
                : 'edit-storage-quota-help edit-storage-quota-error'
            }
            onChange={(value) => setStorageQuotaText(value)}
          />
          <p className={styles.fieldHint} id="edit-storage-quota-help">
            留空表示不限制；填写 1–9223372036854 的整数 MB（1 MB = 1,000,000 字节）。保存后按新配额执行，无需重启实例。
          </p>
          {storage?.canSetQuota === false ? (
            <p className={styles.fieldHint}>
              后端当前不允许从面板设置配额；已保存值保持不变，可刷新详情后重试。
            </p>
          ) : null}
          {errors.storageQuotaMb === undefined ? null : (
            <p className={styles.fieldError} role="alert" id="edit-storage-quota-error">
              {errors.storageQuotaMb}
            </p>
          )}
        </div>
      ) : null}

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="edit-workdir">
          工作目录
          <Tooltip
            content={
              workDirView === 'file'
                ? '授权根内路径，提交时由面板解析为宿主目录；下次运行生效'
                : '节点宿主上的绝对路径，下次运行生效'
            }
            trigger="hover"
          >
            <span className={styles.nextRunMark} tabIndex={0} role="note" aria-label="该字段下次运行才生效">
              <IconAlertCircle aria-hidden="true" /> 下次运行生效
            </span>
          </Tooltip>
        </label>
        {directoryRoot === undefined ? (
          workDirView === 'file' ? (
            <div>
              <Button
                size="small"
                disabled={submitting !== null}
                onClick={() => changeWorkDirView('host')}
              >
                改用宿主绝对路径
              </Button>
            </div>
          ) : null
        ) : (
          <>
            <RadioGroup
              type="button"
              buttonSize="small"
              value={workDirView}
              aria-label="工作目录路径类型"
              disabled={submitting !== null}
              onChange={(event) =>
                changeWorkDirView(String(event.target.value) === 'file' ? 'file' : 'host')
              }
            >
              <Radio value="file">授权根内（/）</Radio>
              <Radio value="host">宿主绝对路径（高级）</Radio>
            </RadioGroup>
            <p className={styles.fieldHint}>
              切换只改本窗口草稿；根内可确定映射的路径会同时给出宿主路径，根外路径不冒充映射。
            </p>
          </>
        )}
        <Input
          id="edit-workdir"
          value={workDir}
          placeholder={
            workDirView === 'file'
              ? '/instance-a1b2'
              : (options.data?.os ?? '').toLowerCase().startsWith('win')
                ? 'D:\\GSM\\instance-a1b2'
                : '/srv/gsm/instance-a1b2'
          }
          onChange={(value) => {
            dirDirtyRef.current = true;
            setDirSwitchNotice(null);
            setWorkDir(value);
            // 不因后台 Options 刷新而静默改绑到新代次；切视图或重新选择才确认。
            setDirectoryGeneration(
              workDirView === 'file' ? directoryGeneration : undefined,
            );
          }}
          validateStatus={errors.workDir === undefined ? 'default' : 'error'}
        />
        {canBrowseDirectory ? (
          <div>
            <Button disabled={submitting !== null} onClick={() => setDirOpen(true)}>
              {directoryRoot === undefined ? '浏览远端目录' : '浏览授权根目录'}
            </Button>
          </div>
        ) : null}
        <p className={styles.fieldHint}>
          {workDirView === 'file'
            ? '当前为授权根内路径；提交时按授权代次解析为宿主目录，完成后在详情显示。'
            : '当前填写的是宿主目录，不经过文件授权。'}
          {resolvedHostHint === undefined ? null : (
            <span>
              {' '}预计宿主目录：
              <span className={`${styles.mono} ${styles.wrapAny}`}>{resolvedHostHint}</span>
              （提交时再次核实）。
            </span>
          )}
          {options.phase === 'ready' && !canBrowseDirectory
            ? ' 节点未提供可用的目录预览与绑定能力；请手填宿主目录。'
            : ''}
        </p>
        {generationStale ? (
          <InlineNotice
            type="warning"
            title="文件授权代次已变化"
            description="当前 / 路径来自旧代次，不能继续提交。请重新选择目录、重新读取节点能力，或切到宿主绝对路径（高级）。"
          />
        ) : null}
        {hostPathMisplaced ? (
          <InlineNotice
            type="warning"
            title="路径类型可能不匹配"
            description="当前输入以宿主授权根开头，但路径类型是授权根内（/）。若这是宿主路径，请切换为宿主绝对路径（高级）；否则它会按 / 视图解析。"
          />
        ) : null}
        {dirSwitchNotice === null ? null : (
          <InlineNotice
            type="info"
            description={dirSwitchNotice}
            onClose={() => setDirSwitchNotice(null)}
          />
        )}
        {options.phase === 'error' ? (
          <p className={styles.fieldError}>
            读取目录能力失败：{options.error}。可重试或手填宿主目录。
            <Button size="small" onClick={options.reload}>
              重试
            </Button>
          </p>
        ) : null}
        {errors.workDir === undefined ? null : (
          <p className={styles.fieldError} role="alert">
            {errors.workDir}
          </p>
        )}
        <Checkbox
          checked={createDirectory}
          onChange={(event) => setCreateDirectory(event.target.checked === true)}
        >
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
            workDirSource={workDirView === 'file' ? 'preview' : 'manual'}
            imageList={imageList}
            onReloadImages={options.reload}
            disabled={submitting !== null}
            idPrefix="edit-config"
            selectDropdownClassName={mc.active ? mc.dropdownClass : undefined}
            limitsUnsupportedReason={limitsUnsupportedReason}
            {...(targetMode === 'docker'
              ? {}
              : {
                  environment: {
                    selection: environmentSelection,
                    saved: savedEnvironment,
                    installations: envResource.data?.java.installations,
                    providers: envResource.data?.java.providers,
                    phase: envResource.phase,
                    ...(envResource.error === undefined ? {} : { loadError: envResource.error }),
                    ...(errors.environmentId === undefined ? {} : { error: errors.environmentId }),
                    bindingReady: envResource.data?.java.bindingReady === true,
                    statusReady:
                      envResource.data === undefined
                        ? undefined
                        : envResource.data.java.status === 'ready',
                    onChange: setEnvironmentSelection,
                  },
                })}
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
                            '当前节点未声明 CPU 核心绑定能力；更新节点插件后可修改。',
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
              ? '正常停机时发送到原容器主进程终端；超时需手动强制停止。留空使用 Docker 原停止方式。'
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
                ? `普通进程不使用停止命令；已保存的原命令（${retainedStopBytes} 字节）保留，仅在 PTY 下生效。`
                : '普通进程不使用停止命令。'}
            </p>
          ) : null}
        </div>
      ) : null}
    </Modal>
    {options.data ? <DirectoryPicker
      visible={dirOpen}
      modalClassName={mc.active ? mc.modalClass : undefined}
      nodeId={instance.nodeId}
      nodeName={instance.nodeName ?? instance.nodeId}
      os={options.data.os}
      virtual={directoryRoot !== undefined}
      initialPath={pickerStart}
      onCancel={() => setDirOpen(false)}
      onSelect={(path, generation) => {
        dirDirtyRef.current = true;
        setDirSwitchNotice(null);
        setWorkDir(path);
        setWorkDirView('file');
        setDirectoryGeneration(generation);
        setCreateDirectory(false);
        setDirOpen(false);
      }}
    /> : null}
    </>
  );
}
