import { useEffect, useMemo, useState } from 'react';
import {
  Banner,
  Button,
  Checkbox,
  Input,
  Modal,
  TextArea,
  Tag,
  Tooltip,
} from '@douyinfe/semi-ui';
import { IconAlertCircle } from '@douyinfe/semi-icons';
import type { InstanceConfig, InstanceDetail } from '../../../../api/instances';
import { messageOf } from '../../../../lib/format';
import {
  featuresFromCapabilities,
  featuresForMode,
  validateEditConfig,
  instanceModeMeta,
  utf8Length,
  validateInstanceName,
  validateWorkDir,
} from '../../model';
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
}

interface EditInstanceDialogProps {
  visible: boolean;
  instance: InstanceDetail;
  onClose: () => void;
  /** 由页面执行 PUT（可选随后重启）；失败时抛出错误，弹窗保留输入并显示原因 */
  onSave: (draft: EditDraft, restart: boolean) => Promise<void>;
}

/** 下次运行才生效的字段分组：逐项可聚焦地说明，不只放在一句总提示里 */
const NEXT_RUN_FIELDS: Array<{ key: string; text: string }> = [
  { key: 'program', text: '镜像与启动命令' },
  { key: 'ports', text: '端口映射与协议（Docker）' },
  { key: 'mounts', text: '宿主与容器挂载、只读开关（Docker）' },
  { key: 'env', text: '环境变量键值（Docker）' },
  { key: 'workdir', text: '容器内工作目录与实例工作目录' },
  { key: 'limits', text: 'CPU / 内存 / 任务数启动限额' },
  { key: 'stop', text: '正常停止时写入的输入（PTY）' },
];

/**
 * 编辑实例：复用创建参数表单，只提交「该实例的完整定义」。
 * 运行中保存不影响当前代次；「保存并重启」先确认保存成功再停原运行，
 * 重启失败单独报告「配置已保存」，不把两者混成一句话。
 */
export function EditInstanceDialog({ visible, instance, onClose, onSave }: EditInstanceDialogProps) {
  const [name, setName] = useState(instance.name);
  const [workDir, setWorkDir] = useState(instance.workDir);
  const [directoryGeneration, setDirectoryGeneration] = useState<string | undefined>();
  const [dirOpen, setDirOpen] = useState(false);
  const options = useInstanceOptions(visible && instance.mode === 'docker' ? instance.nodeId : '');
  const [createDirectory, setCreateDirectory] = useState(instance.createDirectory === true);
  const [config, setConfig] = useState<InstanceConfig | undefined>(instance.config);
  const [stopInput, setStopInput] = useState(instance.stopInput ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<'save' | 'restart' | null>(null);

  const modeMeta = instanceModeMeta(instance.mode);
  const features = useMemo(
    () => instance.mode === 'docker' && options.data !== undefined
      ? featuresForMode(options.data, 'docker')
      : featuresFromCapabilities(instance.capabilities),
    [instance.mode, instance.capabilities, options.data],
  );
  const running = isRunningState(instance.state);
  const pty = instance.mode === 'pty';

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
    setStopInput(instance.stopInput ?? '');
    setErrors({});
    setFailure(null);
    // 只在打开、实例身份或版本变化时重置；父页面轮询刷新（同一版本）不能冲掉正在编辑的内容
  }, [visible, instance.id, instance.version]);

  const validate = (): Record<string, string> => {
    const next: Record<string, string> = {};
    const nameError = validateInstanceName(name);
    if (nameError !== undefined) {
      next.name = nameError;
    }
    const workDirError = directoryGeneration === undefined ? validateWorkDir(workDir) : workDir.trim() === '' ? '请选择工作目录' : undefined;
    if (workDirError !== undefined) {
      next.workDir = workDirError;
    }
    if (config === undefined) {
      next.config = '没有读到已保存的运行参数，无法提交编辑；请刷新实例后重试。';
    } else {
      Object.assign(next, validateEditConfig(config, name, features, workDir, directoryGeneration === undefined ? 'manual' : 'preview'));
    }
    if (pty && stopInput !== '' && utf8Length(stopInput) > 4096) {
      next.stopInput = '正常停止输入最多 4096 字节（按 UTF-8 计算）。';
    }
    return next;
  };

  const submit = async (restart: boolean) => {
    const nextErrors = validate();
    setErrors(nextErrors);
    setFailure(null);
    if (Object.keys(nextErrors).length > 0 || config === undefined) {
      return;
    }
    setSubmitting(restart ? 'restart' : 'save');
    try {
      await onSave(
        {
          name: name.trim(),
          workDir: directoryGeneration === undefined ? workDir.trim() : workDir,
          ...(directoryGeneration === undefined ? {} : { directoryView: 'file' as const, directoryGeneration }),
          createDirectory,
          config,
          stopInput: pty && stopInput !== '' ? stopInput : undefined,
        },
        restart,
      );
    } catch (error: unknown) {
      setFailure(
        `保存请求未完成：${messageOf(error)}。如果无法确认服务端是否已生效，请关闭窗口刷新实例，核对版本与配置后再决定是否重试。`,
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
        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          className={styles.dialogBanner}
          description="实例正在运行：保存不会影响当前运行代次。只有「保存并重启」会在保存成功后正常停止原运行，再按新配置启动新代次。"
        />
      ) : null}

      {failure === null ? null : (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          className={styles.dialogBanner}
          description={failure}
        />
      )}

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

      <div className={styles.nextRunBox} tabIndex={0} role="note" aria-label="以下字段下次运行才生效">
        <p className={styles.nextRunTitle}>
          <IconAlertCircle aria-hidden="true" /> 运行参数：以下字段都要等下次运行才生效
        </p>
        <ul className={styles.nextRunList}>
          {NEXT_RUN_FIELDS.filter((item) => item.key !== 'stop' || pty).map((item) => (
            <li key={item.key}>{item.text}</li>
          ))}
        </ul>
      </div>

      {config === undefined ? (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          description="没有读到已保存的运行参数（普通用户不返回配置字段）。因此本窗口不能提交编辑。"
        />
      ) : (
        <div className={styles.configFields}>
          <InstanceConfigFields
            mode={instance.mode as 'native' | 'pty' | 'docker'}
            value={config}
            onChange={(next) => setConfig(next)}
            features={features}
            errors={errors}
            workDir={workDir}
            workDirSource={directoryGeneration === undefined ? 'manual' : 'preview'}
            disabled={submitting !== null}
            idPrefix="edit-config"
          />
        </div>
      )}
      {errors.config === undefined ? null : (
        <p className={styles.fieldError} role="alert">
          {errors.config}
        </p>
      )}

      {pty ? (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="edit-stopinput">
            正常停止时写入的输入（1–4096 字节，按 UTF-8 计算；换行需显式输入）
          </label>
          <TextArea
            id="edit-stopinput"
            value={stopInput}
            rows={2}
            placeholder="例如 stop 后跟回车；留空表示按平台的默认方式停止"
            onChange={(value) => setStopInput(value)}
            validateStatus={errors.stopInput === undefined ? 'default' : 'error'}
          />
          <p className={styles.fieldHint}>
            当前 {utf8Length(stopInput)} 字节。这里的内容只用于正常停止，不会显示在审计里。
          </p>
          {errors.stopInput === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {errors.stopInput}
            </p>
          )}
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
