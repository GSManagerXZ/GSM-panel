import type { ReactNode } from 'react';
import {
  Button,
  Checkbox,
  Input,
  TextArea,
  InputNumber,
  Radio,
  RadioGroup,
  Select,
  Tag,
  Typography,
} from '@douyinfe/semi-ui';
import { IconPlus, IconDelete } from '@douyinfe/semi-icons';
import type {
  DockerInstanceConfig,
  DockerNetworkMode,
  InstanceConfig,
  InstanceFeatures,
  InstanceLimits,
  InstanceMode,
  NativeInstanceConfig,
} from '../../api/instances';
import {
  memoryBytesFromMiB,
  trimTrailingSeparators,
  type FieldErrors,
  type WorkDirSource,
} from './model';
import { autoPortHint } from './portModel';
import { EnvironmentBindingField, type EnvironmentBindingFieldProps } from './EnvironmentBindingField';
import styles from './instances.module.css';

/** CPU 核心绑定的输入区：原文留在调用方，提交时才解析成数组 */
export interface CpuCoresFieldProps {
  /** 已输入的核心序号原文，空格分隔 */
  text: string;
  onChange: (next: string) => void;
  /** 节点未声明运行时能力（旧 Runner）时的原因；给出后字段锁定为只读 */
  unsupportedReason?: string;
}

/**
 * 由调用方提供、不在本表单里改动的字段。
 * 部署流程会自己决定镜像、启动命令、容器内工作目录与运行环境，只借用其余可选参数。
 */
export interface InstanceConfigFieldVisibility {
  image?: boolean;
  command?: boolean;
  workingDir?: boolean;
  environment?: boolean;
}

export interface InstanceConfigFieldsProps {
  mode: InstanceMode;
  value: InstanceConfig;
  onChange: (next: InstanceConfig) => void;
  features: InstanceFeatures;
  disabled?: boolean;
  idPrefix?: string;
  /** 提交前校验结果；字段组件只负责显示，不在内部发请求 */
  errors?: FieldErrors;
  /** 创建时用于“工作目录加为挂载”的便捷入口；编辑可不传 */
  workDir?: string;
  workDirSource?: WorkDirSource;
  /** Docker 镜像候选：节点本机已有镜像；不传时仍可手填 */
  imageOptions?: string[];
  /** 当前方式是否提供 CPU 核心绑定；PTY 不适用，不传即不渲染 */
  cpuCores?: CpuCoresFieldProps;
  /**
   * 节点未确认当前方式的资源限额能力、但实例已保存限额：给出原因后按只读回显，
   * 不改值也不在保存时丢掉已保存的限额。
   */
  limitsUnsupportedReason?: string;
  /**
   * 运行环境（仅原生与 PTY）：由调用方持有选择值并在提交时换算成
   * 「省略/保留/null/绑定」，字段组件自己不发请求。
   */
  environment?: Omit<EnvironmentBindingFieldProps, 'idPrefix' | 'mode' | 'disabled'>;
  /** 这些字段由调用方在表单外提供；不渲染对应输入，避免与部署预设冲突 */
  hide?: InstanceConfigFieldVisibility;
}

interface FieldProps {
  id: string;
  label: ReactNode;
  help?: ReactNode;
  error?: string;
  children: ReactNode;
  className?: string;
}

function Field({ id, label, help, error, children, className }: FieldProps) {
  return (
    <div className={className === undefined ? styles.field : `${styles.field} ${className}`}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      {children}
      {help === undefined ? null : <p className={styles.fieldHelp}>{help}</p>}
      {error === undefined ? null : (
        <p className={styles.fieldError} id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

function numberOrUndefined(value: string): number | undefined {
  const text = value.trim();
  if (!/^\d+$/.test(text)) {
    return undefined;
  }
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function RowErrors({
  errors,
  prefix,
  label,
}: {
  errors: FieldErrors;
  prefix: 'ports' | 'mounts' | 'env';
  label: string;
}) {
  const items = Object.entries(errors).filter(([key]) => key.startsWith(`${prefix}.`));
  if (items.length === 0) {
    return null;
  }
  return (
    <ul className={styles.rowErrorList}>
      {items.map(([key, message]) => {
        const index = Number(key.split('.')[1]);
        return (
          <li key={key} className={styles.fieldError}>
            {label}第 {Number.isFinite(index) ? index + 1 : ''} 项：{message}
          </li>
        );
      })}
    </ul>
  );
}

function updateNative(
  value: InstanceConfig,
  mode: InstanceMode,
  patch: Partial<NativeInstanceConfig>,
): NativeInstanceConfig {
  const base: NativeInstanceConfig =
    value.mode === 'docker'
      ? { mode: mode === 'pty' ? 'pty' : 'native', startCommand: '' }
      : value;
  return {
    ...base,
    ...patch,
    mode: mode === 'pty' ? 'pty' : 'native',
  };
}

function updateDocker(
  value: InstanceConfig,
  patch: Partial<DockerInstanceConfig>,
): DockerInstanceConfig {
  const base: DockerInstanceConfig =
    value.mode === 'docker'
      ? value
      : { mode: 'docker', image: '', startCommand: '', ports: [], mounts: [] };
  return { ...base, ...patch, mode: 'docker' };
}

/**
 * 创建与编辑共用的运行参数表单：纯受控、不发请求、不依赖 Semi Form 内部状态。
 * 只渲染当前方式与节点能力允许的字段；旧节点缺少的能力不显示假字段。
 */
export function InstanceConfigFields({
  mode,
  value,
  onChange,
  features,
  disabled = false,
  idPrefix = 'instance-config',
  errors = {},
  workDir,
  workDirSource,
  imageOptions = [],
  cpuCores,
  limitsUnsupportedReason,
  environment,
  hide,
}: InstanceConfigFieldsProps) {
  const nativeValue = mode === 'docker' ? undefined : (value as NativeInstanceConfig);
  const dockerValue = mode === 'docker' ? (value as DockerInstanceConfig) : undefined;
  const prefix = idPrefix;
  const hideImage = hide?.image === true;
  const hideCommand = hide?.command === true;
  const hideWorkingDir = hide?.workingDir === true;
  const hideEnvironment = hide?.environment === true;

  // CPU 核心绑定：输入原文由调用方持有，这里只负责显示、禁用与错误
  const renderCpuCores = () => {
    if (cpuCores === undefined) {
      return null;
    }
    const locked = disabled || cpuCores.unsupportedReason !== undefined;
    return (
      <fieldset className={styles.fieldGroup}>
        <legend className={styles.sectionTitle}>CPU 核心绑定（可选）</legend>
        <p className={styles.sectionHint}>
          填写要绑定的宿主 CPU 核心序号，用空格分隔，例如 0 2 4；留空表示不绑定。
          只在下一次启动时生效，序号是否可用由节点按宿主的实际核心核对。
        </p>
        <Field
          id={`${prefix}-cpu-cores`}
          label="核心序号"
          help={
            cpuCores.unsupportedReason === undefined
              ? '清空输入并保存会对未绑定过的实例省略该字段；已绑定的实例清空后提交空数组，解除绑定。'
              : cpuCores.unsupportedReason
          }
          error={errors.cpuCores}
        >
          <Input
            id={`${prefix}-cpu-cores`}
            value={cpuCores.text}
            disabled={locked}
            autoComplete="off"
            spellCheck={false}
            placeholder="例如 0 2 4"
            aria-invalid={errors.cpuCores !== undefined}
            validateStatus={errors.cpuCores === undefined ? 'default' : 'error'}
            onChange={(next) => cpuCores.onChange(next)}
          />
        </Field>
      </fieldset>
    );
  };

  // 网络类型：节点声明能力时可在 bridge/host 之间切换，未声明时只展示已保存值
  const renderNetworkMode = (
    networkMode: DockerNetworkMode | undefined,
    portCount: number,
    supported: boolean,
    onSelect: (next: DockerNetworkMode) => void,
  ) => {
    const selected: DockerNetworkMode = networkMode === 'host' ? 'host' : 'bridge';
    const labelId = `${prefix}-network-label`;
    const helpId = `${prefix}-network-help`;
    if (!supported) {
      return (
        <div className={styles.field}>
          <span className={styles.fieldLabel} id={labelId}>
            网络类型
          </span>
          <div>
            <Tag size="small" color={selected === 'host' ? 'amber' : 'grey'}>
              {selected === 'host' ? 'host 主机网络' : 'bridge 桥接网络'}
            </Tag>
          </div>
          <p className={styles.fieldHelp} id={helpId}>
            {selected === 'host'
              ? '该实例已保存为 host 主机网络；未读到节点的网络类型能力，本表单不提供切换，保存时按已保存的值原样提交。host 模式不允许端口映射。'
              : '未读到节点的网络类型能力：本表单不提供切换，保存时不提交该字段，由节点按默认桥接网络运行。'}
          </p>
        </div>
      );
    }
    const conflict = selected === 'host' && portCount > 0;
    const error = errors.networkMode;
    return (
      <div className={styles.field}>
        <span className={styles.fieldLabel} id={labelId}>
          网络类型
        </span>
        <RadioGroup
          id={`${prefix}-network`}
          type="button"
          name={`${prefix}-network-mode`}
          aria-labelledby={labelId}
          aria-describedby={helpId}
          aria-invalid={error !== undefined}
          disabled={disabled}
          value={selected}
          onChange={(event) => onSelect(event.target.value === 'host' ? 'host' : 'bridge')}
        >
          <Radio value="bridge">桥接（bridge）</Radio>
          <Radio value="host">主机（host）</Radio>
        </RadioGroup>
        <p className={styles.fieldHelp} id={helpId}>
          {selected === 'host'
            ? '容器直接使用宿主网络，不能配置端口映射；选择后须删除下方全部端口映射才能保存。'
            : '容器使用独立的桥接网络，端口按下方映射发布到宿主。'}
        </p>
        {conflict ? (
          <p
            className={error === undefined ? styles.fieldWarning : styles.fieldError}
            role={error === undefined ? undefined : 'alert'}
          >
            host 主机网络不允许端口映射，当前仍保留 {portCount} 条：请删除这些映射，或把网络类型切回桥接。
          </p>
        ) : null}
      </div>
    );
  };

  const renderCommand = (command: string, update: (next: string) => void, optional: boolean) => (
    <>
      <Field
        id={`${prefix}-command`}
        label="启动命令"
        help={optional
          ? "留空使用镜像默认命令；填写时保留镜像 ENTRYPOINT。单双引号可将含空格的路径或参数分组；默认不经过 Shell，需要时显式使用 /bin/sh -c '…'。"
          : "填写程序及参数；单双引号可将含空格的路径或参数分组。默认不经过 Shell；如需使用 Shell，请显式指定对应系统的 Shell，例如 Linux 的 /bin/sh -c '…'。"}
        error={errors.startCommand}
      >
        <TextArea id={`${prefix}-command`} value={command} disabled={disabled} autoComplete="off" rows={1} autosize={{ minRows: 1, maxRows: 5 }}
          spellCheck={false} aria-invalid={errors.startCommand !== undefined}
          validateStatus={errors.startCommand === undefined ? 'default' : 'error'}
          onChange={update} />
      </Field>
      <div className={styles.commandVars} aria-label="启动命令端口变量说明">
        <p className={styles.commandVarsTitle}>端口变量（可选，不写则不分配端口）</p>
        <ul className={styles.commandVarsList}>
          <li>
            <code className={styles.varCode}>{'{gsm_portN}'}</code> 申请一个同时用于 TCP 与 UDP 的同号端口。
          </li>
          <li>
            <code className={styles.varCode}>{'{gsm_portN_tcp}'}</code> 或{' '}
            <code className={styles.varCode}>{'{gsm_portN_udp}'}</code> 只申请对应协议；同一编号优先共用同号，不能共用时拆成两个。
          </li>
          <li>
            N 是 1–65535 的变量编号（无前导零），不是端口范围；变量只替换成十进制端口号，不解释其他花括号、通配或 Shell 语法。
            双协议变量要求严格同号，端口池没有共同空闲端口时会请求失败，可改用专用变量。
            端口池由超级管理在「节点 → 端口池」中按协议配置；没有对应范围时申请会失败。
          </li>
        </ul>
        <p className={styles.commandVarsExample}>
          示例：<code className={styles.varCode}>{'--port {gsm_port25565}'}</code>
          {' · '}
          <code className={styles.varCode}>{'--tcp {gsm_port25565_tcp} --udp {gsm_port25565_udp}'}</code>
        </p>
      </div>
    </>
  );

  if (mode === 'docker') {
    const docker = dockerValue ?? {
      mode: 'docker' as const,
      image: '',
      startCommand: '',
      ports: [],
      mounts: [],
    };
    const patch = (next: Partial<DockerInstanceConfig>) =>
      onChange(updateDocker(value, next));
    const workDirText = (workDir ?? '').trim();
    const hasWorkDirMount =
      workDirText !== '' &&
      docker.mounts.some(
        (mount) => mount.useWorkDir === true || (workDirSource !== 'preview' &&
          mount.source !== undefined && trimTrailingSeparators(mount.source) === trimTrailingSeparators(workDirText)),
      );

    return (
      <div className={styles.configFields}>
        {hideImage ? null : (
          <Field
            id={`${prefix}-image`}
            label="镜像"
            help="只使用节点本机已有镜像，提交不会自动拉取；镜像名不能包含空格。"
            error={errors.image}
          >
            <Select
              id={`${prefix}-image`}
              value={docker.image}
              disabled={disabled}
              filter
              allowCreate
              showClear
              placeholder="选择本机已有镜像，或输入完整镜像名"
              style={{ width: '100%' }}
              optionList={imageOptions.map((image) => ({ value: image, label: image }))}
              emptyContent="节点没有列出镜像；仍可输入本机已有的完整镜像名"
              onChange={(next) => patch({ image: String(next ?? '') })}
            />
          </Field>
        )}

        {hideCommand
          ? null
          : renderCommand(docker.startCommand ?? '', (next) => patch({ startCommand: next }), true)}

        {renderNetworkMode(docker.networkMode, docker.ports.length, features.networkMode === true, (next) =>
          patch({ networkMode: next }),
        )}

        <fieldset className={styles.fieldGroup}>
          <legend className={styles.sectionTitle}>端口映射</legend>
          <p className={styles.sectionHint}>
            宿主端口与容器端口都是 1–65535。主机地址留空表示不绑定指定地址；协议按节点能力显示。
            宿主端口默认按填写值提交；勾选「自动分配宿主端口」后才从节点对应协议组申请，提交时省略宿主端口。
            容器端口相同的一条 TCP 与一条 UDP 视为一个双协议请求，优先共用一个宿主号码。
          </p>
          {docker.networkMode === 'host' ? (
            <p className={styles.fieldWarning}>
              host 主机网络不发布端口映射：请删除下列映射，或把上方网络类型切回桥接。
            </p>
          ) : null}
          {docker.ports.length === 0 ? (
            <Typography.Text type="tertiary" size="small">
              还没有端口映射；不添加时容器只能通过节点本机访问。
            </Typography.Text>
          ) : (
            <div className={styles.portList} role="group" aria-label="端口映射">
              <div className={styles.portHead} aria-hidden="true">
                <span>主机地址</span>
                <span>宿主端口</span>
                <span>容器端口</span>
                <span>协议</span>
                <span>操作</span>
              </div>
              {docker.ports.map((port, index) => {
                const auto = port.autoHostPort === true;
                const hint = autoPortHint(docker.ports, index);
                return (
                  <div className={styles.portRow} key={`port-${index}`}>
                    <Input
                      value={port.hostIp ?? ''}
                      disabled={disabled}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="留空不绑定"
                      aria-label={`端口映射 ${index + 1} 的主机地址`}
                      onChange={(next) => {
                        const ports = [...docker.ports];
                        ports[index] = { ...port, hostIp: next.trim() === '' ? undefined : next };
                        patch({ ports });
                      }}
                    />
                    <InputNumber
                      value={numberOrUndefined(port.hostPort === undefined ? '' : String(port.hostPort))}
                      disabled={disabled || auto}
                      min={1}
                      max={65535}
                      innerButtons
                      placeholder={auto ? '自动分配' : '宿主端口'}
                      aria-label={
                        auto
                          ? `端口映射 ${index + 1} 的宿主端口（自动分配）`
                          : `端口映射 ${index + 1} 的宿主端口`
                      }
                      style={{ width: '100%' }}
                      onChange={(next) => {
                        const ports = [...docker.ports];
                        ports[index] = {
                          ...port,
                          hostPort: typeof next === 'number' ? next : Number(next) || 0,
                        };
                        patch({ ports });
                      }}
                    />
                    <InputNumber
                      value={numberOrUndefined(String(port.containerPort))}
                      disabled={disabled}
                      min={1}
                      max={65535}
                      innerButtons
                      placeholder="容器端口"
                      aria-label={`端口映射 ${index + 1} 的容器端口`}
                      style={{ width: '100%' }}
                      onChange={(next) => {
                        const ports = [...docker.ports];
                        ports[index] = {
                          ...port,
                          containerPort: typeof next === 'number' ? next : Number(next) || 0,
                        };
                        patch({ ports });
                      }}
                    />
                    {features.udp ? (
                      <Select
                        value={port.protocol ?? 'tcp'}
                        disabled={disabled}
                        aria-label={`端口映射 ${index + 1} 的协议`}
                        style={{ width: '100%' }}
                        optionList={[
                          { value: 'tcp', label: 'TCP' },
                          { value: 'udp', label: 'UDP' },
                        ]}
                        onChange={(next) => {
                          const ports = [...docker.ports];
                          ports[index] = {
                            ...port,
                            protocol: next === 'udp' ? 'udp' : 'tcp',
                          };
                          patch({ ports });
                        }}
                      />
                    ) : (
                      <Tag size="small" color="grey">
                        TCP
                      </Tag>
                    )}
                    <Button
                      icon={<IconDelete />}
                      theme="borderless"
                      type="danger"
                      disabled={disabled}
                      aria-label={`删除端口映射 ${index + 1}`}
                      onClick={() => patch({ ports: docker.ports.filter((_, i) => i !== index) })}
                    />
                    <div className={styles.portRowFoot}>
                      <Checkbox
                        checked={auto}
                        disabled={disabled}
                        aria-label={`端口映射 ${index + 1} 自动分配宿主端口`}
                        onChange={(event) => {
                          const next = event.target.checked === true;
                          const ports = [...docker.ports];
                          ports[index] = {
                            ...port,
                            autoHostPort: next,
                            hostPort: next ? undefined : port.hostPort,
                          };
                          patch({ ports });
                        }}
                      >
                        自动分配宿主端口
                      </Checkbox>
                      {auto ? (
                        <span className={styles.portAutoHint}>
                          {hint.dedicated === undefined ? (
                            '先填写 1–65535 的容器端口，变量编号取自它。'
                          ) : (
                            <>
                              命令中可用 <code className={styles.varCode}>{hint.dedicated}</code>
                              {hint.generic === undefined ? null : (
                                <>
                                  ；两协议同目标共用号码时还可用{' '}
                                  <code className={styles.varCode}>{hint.generic}</code>
                                </>
                              )}
                              。{port.hostPort === undefined
                                ? '提交时省略宿主端口，由面板按端口池分配。'
                                : `当前分配 ${port.hostPort}；提交时省略宿主端口，按现有归属保留。`}
                            </>
                          )}
                        </span>
                      ) : (
                        <span className={styles.portAutoHint}>
                          宿主端口按填写值提交；勾选后由面板在端口池中分配。
                        </span>
                      )}
                      {hint.bothProtocols ? (
                        <span className={styles.portAutoNote}>
                          通用变量要求 TCP/UDP 严格同号；拆分时请改用各协议专用变量。
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {errors.ports === undefined ? null : <p className={styles.fieldError}>{errors.ports}</p>}
          <RowErrors errors={errors} prefix="ports" label="端口映射" />
          <div>
            <Button
              icon={<IconPlus />}
              disabled={disabled}
              onClick={() =>
                patch({
                  ports: [
                    ...docker.ports,
                    { hostPort: 0, containerPort: 0, protocol: 'tcp' },
                  ],
                })
              }
            >
              添加端口映射
            </Button>
          </div>
        </fieldset>

        <fieldset className={styles.fieldGroup}>
          <legend className={styles.sectionTitle}>数据挂载</legend>
          <p className={styles.sectionHint}>
            引用工作目录时由后端确定实际宿主目录；其他来源填写节点宿主绝对路径，不按授权根 /
            解析，目标填写容器内绝对路径。容器内工作目录不由挂载自动改变。
          </p>
          {docker.mounts.length === 0 ? (
            <Typography.Text type="tertiary" size="small">
              还没有挂载；Docker 实例需要至少一个持久数据挂载。
            </Typography.Text>
          ) : (
            <div className={styles.mountList} role="group" aria-label="数据挂载">
              <div className={styles.mountHead} aria-hidden="true">
                <span>宿主路径</span>
                <span>容器内路径</span>
                <span>只读</span>
                <span>操作</span>
              </div>
              {docker.mounts.map((mount, index) => (
                <div className={styles.mountRow} key={`mount-${index}`}>
                  {mount.useWorkDir ? (
                    <Typography.Text>使用工作目录：{workDirText || '未填写'}{workDirSource === 'preview' ? '（授权根内路径，宿主目录提交后核实）' : '（宿主目录）'}</Typography.Text>
                  ) : <Input
                    value={mount.source ?? ''}
                    disabled={disabled}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="/srv/gsm/data"
                    aria-label={`挂载 ${index + 1} 的宿主路径`}
                    onChange={(next) => {
                      const mounts = [...docker.mounts];
                      mounts[index] = { ...mount, source: next };
                      patch({ mounts });
                    }}
                  />}
                  <Input
                    value={mount.target}
                    disabled={disabled}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="/data"
                    aria-label={`挂载 ${index + 1} 的容器内路径`}
                    onChange={(next) => {
                      const mounts = [...docker.mounts];
                      mounts[index] = { ...mount, target: next };
                      patch({ mounts });
                    }}
                  />
                  <Checkbox
                    checked={mount.readOnly === true}
                    disabled={disabled}
                    aria-label={`挂载 ${index + 1} 是否只读`}
                    onChange={(event) => {
                      const mounts = [...docker.mounts];
                      mounts[index] = { ...mount, readOnly: Boolean(event.target.checked) };
                      patch({ mounts });
                    }}
                  />
                  <Button
                    icon={<IconDelete />}
                    theme="borderless"
                    type="danger"
                    disabled={disabled}
                    aria-label={`删除挂载 ${index + 1}`}
                    onClick={() => patch({ mounts: docker.mounts.filter((_, i) => i !== index) })}
                  />
                </div>
              ))}
            </div>
          )}
          {errors.mounts === undefined ? null : <p className={styles.fieldError}>{errors.mounts}</p>}
          <RowErrors errors={errors} prefix="mounts" label="挂载" />
          <div className={styles.rowActions}>
            <Button
              icon={<IconPlus />}
              disabled={disabled}
              onClick={() =>
                patch({
                  mounts: [...docker.mounts, { source: '', target: '', readOnly: false }],
                })
              }
            >
              添加挂载
            </Button>
            {workDirText === '' || hasWorkDirMount ? null : (
              <Button
                disabled={disabled}
                onClick={() =>
                  patch({
                    mounts: [
                      ...docker.mounts,
                      { useWorkDir: true, target: '', readOnly: false },
                    ],
                  })
                }
              >
                把工作目录添加为挂载
              </Button>
            )}
          </div>
          {workDirSource === 'preview' ? (
            <p className={styles.fieldHelp}>
              工作目录是授权根内路径；引用该目录时，提交后由后端核实实际宿主目录并在详情回显。
            </p>
          ) : null}
        </fieldset>

        {features.env ? (
          <fieldset className={styles.fieldGroup}>
            <legend className={styles.sectionTitle}>环境变量</legend>
            <p className={styles.sectionHint}>
              名称不能为空或含等号；值原样传入。普通用户、审计与客户端日志不会看到这些值。
            </p>
            {docker.env !== undefined && Object.keys(docker.env).length > 0 ? (
              <div className={styles.envList} role="group" aria-label="环境变量">
                {Object.entries(docker.env).map(([key, envValue], index) => (
                  <div className={styles.envRow} key={`env-${key}`}>
                    <Input
                      value={key}
                      disabled={disabled}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="变量名"
                      aria-label={`环境变量 ${index + 1} 的名称`}
                      onChange={(next) => {
                        const entries = Object.entries(docker.env ?? {});
                        entries[index] = [next, envValue];
                        patch({ env: Object.fromEntries(entries.filter(([k]) => k !== '')) });
                      }}
                    />
                    <Input
                      value={envValue}
                      disabled={disabled}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="变量值"
                      aria-label={`环境变量 ${index + 1} 的值`}
                      onChange={(next) => {
                        const entries = Object.entries(docker.env ?? {});
                        entries[index] = [key, next];
                        patch({ env: Object.fromEntries(entries.filter(([k]) => k !== '')) });
                      }}
                    />
                    <Button
                      icon={<IconDelete />}
                      theme="borderless"
                      type="danger"
                      disabled={disabled}
                      aria-label={`删除环境变量 ${index + 1}`}
                      onClick={() =>
                        patch({
                          env: Object.fromEntries(
                            Object.entries(docker.env ?? {}).filter(([item]) => item !== key),
                          ),
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            ) : (
              <Typography.Text type="tertiary" size="small">
                还没有环境变量。
              </Typography.Text>
            )}
            {errors['env.0.key'] === undefined ? null : (
              <p className={styles.fieldError}>{errors['env.0.key']}</p>
            )}
            <RowErrors errors={errors} prefix="env" label="环境变量" />
            <div>
              <Button
                icon={<IconPlus />}
                disabled={disabled}
                onClick={() => {
                  const entries = Object.entries(docker.env ?? {});
                  let candidate = 'VAR';
                  let suffix = 1;
                  while (entries.some(([key]) => key === candidate)) {
                    suffix += 1;
                    candidate = `VAR${suffix}`;
                  }
                  patch({ env: { ...(docker.env ?? {}), [candidate]: '' } });
                }}
              >
                添加环境变量
              </Button>
            </div>
          </fieldset>
        ) : null}

        {features.workingDir && !hideWorkingDir ? (
          <Field
            id={`${prefix}-container-workdir`}
            label="容器内工作目录（可选）"
            help="容器内的绝对路径；留空保留镜像默认。它不会因为挂载而自动改变，也不等于宿主工作目录。"
            error={errors.workingDir}
          >
            <Input
              id={`${prefix}-container-workdir`}
              value={docker.workingDir ?? ''}
              disabled={disabled}
              autoComplete="off"
              spellCheck={false}
              placeholder="/data"
              onChange={(next) => patch({ workingDir: next.trim() === '' ? undefined : next })}
            />
          </Field>
        ) : null}

        {features.limits ? renderLimits(docker, patch, undefined, disabled, prefix, errors) : null}

        {renderCpuCores()}
      </div>
    );
  }

  const native = nativeValue ?? {
    mode: mode === 'pty' ? ('pty' as const) : ('native' as const),
    startCommand: '',
  };
  const patchNative = (next: Partial<NativeInstanceConfig>) =>
    onChange(updateNative(value, mode, next));

  return (
    <div className={styles.configFields}>
      {hideCommand
        ? null
        : renderCommand(native.startCommand, (next) => patchNative({ startCommand: next }), false)}

      {environment === undefined || hideEnvironment ? null : (
        <EnvironmentBindingField {...environment} idPrefix={prefix} mode={mode} disabled={disabled} />
      )}

      {mode === 'native' ? (
        <div className={styles.inlineCheck}>
          <Checkbox
            checked={native.recordLogs !== false}
            disabled={disabled}
            onChange={(event) => patchNative({ recordLogs: Boolean(event.target.checked) })}
          >
            记录进程日志
          </Checkbox>
          <p className={styles.fieldHelp}>
            只影响下一次运行；不勾选仍会持续排空输出，但不新增该运行的落盘日志。普通进程不提供网页终端。
          </p>
        </div>
      ) : null}

      {/* 受管 stdin 只对普通原生进程有意义：PTY 与 Docker 走终端输入，不显示该开关 */}
      {mode === 'native' && features.managedStdin === true ? (
        <div className={styles.inlineCheck}>
          <Checkbox
            checked={native.managedStdin === true}
            disabled={disabled}
            onChange={(event) => patchNative({ managedStdin: event.target.checked === true })}
          >
            启用受管 stdin（供定时任务发送命令）
          </Checkbox>
          <p className={styles.fieldHelp}>
            仅普通进程生效，且只在下一次启动时接入受管 stdin；当前运行的代次不受影响，定时任务的「发送命令」
            也要等新代次启动后才能写入。节点未声明该能力时不显示本项，已保存的值原样保留。
          </p>
        </div>
      ) : null}

      {mode === 'native' && (features.limits || limitsUnsupportedReason !== undefined)
        ? renderLimits(native, patchNative, limitsUnsupportedReason, disabled, prefix, errors)
        : null}

      {renderCpuCores()}
    </div>
  );
}

function renderLimits(
  value: { limits?: InstanceLimits },
  patch: (next: { limits?: InstanceLimits }) => void,
  unsupportedReason: string | undefined,
  disabled: boolean,
  prefix: string,
  errors: FieldErrors,
) {
  const limits = value.limits ?? {};
  // 节点未确认限额能力时只回显已保存的值：不回写、不丢值
  const locked = disabled || unsupportedReason !== undefined;
  const memoryRaw = limits.memoryBytes;
  const memoryMiB =
    memoryRaw === undefined ? undefined : Math.round(Number(memoryRaw) / (1024 * 1024));
  const update = (next: InstanceLimits) => {
    const cleaned = Object.fromEntries(
      Object.entries(next).filter(([, item]) => item !== undefined && item !== ''),
    );
    // 三项都清空即整体不提交：普通进程的完整保存中省略 limits 等于解除限额
    patch({
      limits: Object.keys(cleaned).length === 0 ? undefined : (cleaned as InstanceLimits),
    });
  };
  /** 已保存的字节数不是整 MiB 时，未改动就保留原值，避免只因显示取整而改写用户的限额 */
  const memoryBytesFor = (mib: number): string => memoryBytesFromMiB(mib, memoryRaw);

  return (
    <fieldset className={styles.fieldGroup}>
      <legend className={styles.sectionTitle}>资源限额（可选）</legend>
      <p className={styles.sectionHint}>
        节点声明可提交这些限额；实际能否生效由 Agent 在保存/启动时结合宿主能力核对。
        留空表示不设置，不能填 0；已保存的项清空后保存即解除该项，三项都清空则不再提交限额。
        全部在下一次启动时生效。
      </p>
      {unsupportedReason === undefined ? null : <p className={styles.fieldHelp}>{unsupportedReason}</p>}
      <div className={styles.limitsGrid}>
        <Field id={`${prefix}-cpu`} label="CPU（毫核）" error={errors.cpuMillicores}>
          <InputNumber
            id={`${prefix}-cpu`}
            value={limits.cpuMillicores}
            disabled={locked}
            min={1}
            precision={0}
            innerButtons
            suffix="毫核"
            style={{ width: '100%' }}
            placeholder="1000 = 1 核"
            onChange={(next) =>
              update({
                ...limits,
                cpuMillicores: typeof next === 'number' ? next : undefined,
              })
            }
          />
        </Field>
        <Field id={`${prefix}-memory`} label="内存（MiB）" error={errors.memoryMiB}>
          <InputNumber
            id={`${prefix}-memory`}
            value={Number.isFinite(memoryMiB) ? memoryMiB : undefined}
            disabled={locked}
            min={1}
            max={1048576}
            precision={0}
            innerButtons
            suffix="MiB"
            style={{ width: '100%' }}
            placeholder="例如 2048"
            onChange={(next) =>
              update({
                ...limits,
                memoryBytes:
                  typeof next === 'number' && Number.isFinite(next)
                    ? memoryBytesFor(next)
                    : undefined,
              })
            }
          />
        </Field>
        <Field id={`${prefix}-tasks`} label="任务数" error={errors.taskLimit}>
          <InputNumber
            id={`${prefix}-tasks`}
            value={limits.taskLimit}
            disabled={locked}
            min={1}
            precision={0}
            innerButtons
            suffix="个"
            style={{ width: '100%' }}
            placeholder="进程/任务上限"
            onChange={(next) =>
              update({ ...limits, taskLimit: typeof next === 'number' ? next : undefined })
            }
          />
        </Field>
      </div>
    </fieldset>
  );
}
