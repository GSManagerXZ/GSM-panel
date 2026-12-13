import { Select, Tag } from '@douyinfe/semi-ui';
import type { JavaInstallation, JavaProvider } from '../../api/environments';
import type { InstanceMode } from '../../api/instances';
import {
  environmentBindingHelp,
  environmentBindingOptions,
  environmentSelectState,
} from './environmentBinding';
import { shortId } from '../environments/model';
import styles from './instances.module.css';

export interface EnvironmentBindingFieldProps {
  idPrefix: string;
  mode: InstanceMode | string;
  /** 当前选择：''、ENVIRONMENT_KEEP 或 JDK UUID */
  selection: string;
  /** 打开表单时读到的已保存绑定；新建为空串 */
  saved: string;
  installations: JavaInstallation[] | undefined;
  providers: JavaProvider[] | undefined;
  phase: 'idle' | 'loading' | 'ready' | 'error';
  /** 读取节点环境失败的原因；只用于说明，不改动已保存值 */
  loadError?: string;
  /** 字段校验错误（例如选了 JDK 但当前无法确认可绑定） */
  error?: string;
  /** 节点声明的 Runner 绑定能力；它独立于 Java 插件状态 */
  bindingReady: boolean;
  /** 节点 Java 环境状态是否就绪；false 时只能清除、不能选清单里的 JDK */
  statusReady?: boolean;
  disabled?: boolean;
  onChange: (next: string) => void;
}

/**
 * 实例「运行环境」字段（仅原生与 PTY）：
 * 只列出该节点已安装且就绪的 JDK；保存时按「省略/保留/null/绑定」语义提交。
 * Runner 就绪时即使 Java 插件停用或清单不可用也允许「不指定」显式清除；
 * 旧 Runner 或读取失败时字段只读保留原值，不把无效选择显示成已保存。
 */
export function EnvironmentBindingField({
  idPrefix,
  mode,
  selection,
  saved,
  installations,
  providers,
  phase,
  loadError,
  error,
  bindingReady,
  statusReady,
  disabled = false,
  onChange,
}: EnvironmentBindingFieldProps) {
  const id = `${idPrefix}-environment`;
  const capability = environmentSelectState({
    bindingReady,
    phase,
    ...(loadError === undefined ? {} : { error: loadError }),
    ...(statusReady === undefined ? {} : { statusReady }),
  });
  const options = environmentBindingOptions(installations, providers, selection, {
    allowSelect: capability.canBind,
  });
  const keepSaved = saved !== '' && saved === selection;

  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        运行环境
      </label>
      <Select
        id={id}
        value={selection}
        disabled={disabled || capability.readOnly}
        loading={phase === 'loading'}
        style={{ width: '100%' }}
        optionList={options}
        placeholder="不指定"
        emptyContent="该节点还没有已安装且就绪的 JDK"
        aria-describedby={`${id}-help`}
        onChange={(value) => onChange(String(value ?? ''))}
      />
      {keepSaved ? (
        <Tag size="small" type="light" color="amber">
          当前绑定 {shortId(saved)}（保存时保持原值）
        </Tag>
      ) : null}
      <p className={styles.fieldHelp} id={`${id}-help`}>
        {environmentBindingHelp(mode)}
        {capability.reason === undefined ? '' : ` ${capability.reason}`}
      </p>
      {error === undefined ? null : <p className={styles.fieldError}>{error}</p>}
    </div>
  );
}
