/**
 * 实例「运行环境」绑定的纯逻辑：选择值、提交值与回显文本。
 * 不依赖 React、不发请求，便于 `node --test` 直接覆盖。
 *
 * 提交语义（后端契约）：
 * - 省略 environmentId：创建默认不指定，编辑保留原绑定；
 * - 显式 null：明确清除已有绑定；
 * - 字符串：绑定该节点已安装且就绪的 JDK。
 * Docker 配置不接受该字段；节点未就绪、Runner 不可绑定或读取失败时不得新增绑定，
 * 也不得把已保存的绑定静默清空。
 */
import type { InstanceConfig, InstanceMode, NativeInstanceConfig } from '../../api/instances';
import type { JavaInstallation, JavaProvider } from '../../api/environments';
import { providerLabelOf, shortId } from '../environments/model.ts';

/** 编辑时保持原绑定：提交时省略字段，由后端保留 */
export const ENVIRONMENT_KEEP = 'keep';

export interface EnvironmentBindingOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface EnvironmentSelectState {
  bindingReady: boolean;
  phase: 'idle' | 'loading' | 'ready' | 'error';
  error?: string;
  /** 节点 Java 环境状态是否就绪（ready）；未提供时按环境快照可读处理 */
  statusReady?: boolean;
}

/** 从实例配置读回已保存的绑定；Docker 或缺失都视为未绑定 */
export function savedEnvironmentId(
  mode: InstanceMode | string,
  config: InstanceConfig | undefined,
): string {
  if (mode === 'docker' || config === undefined || config.mode === 'docker') {
    return '';
  }
  const value = config.environmentId;
  return typeof value === 'string' ? value.trim() : '';
}

function readyIds(installations: JavaInstallation[] | undefined): string[] {
  return (installations ?? [])
    .filter((item) => item.state.trim() === 'ready')
    .map((item) => item.environmentId.trim())
    .filter((item) => item !== '');
}

/**
 * 初始选择：已保存的绑定仍就绪时直接选中它；不可用或不在清单里时用「保持原绑定」，
 * 既不把旧值丢掉，也不把它当成可再次选择的新绑定。
 */
export function initialEnvironmentSelection(
  saved: string | undefined,
  installations: JavaInstallation[] | undefined,
): string {
  const id = (saved ?? '').trim();
  if (id === '') {
    return '';
  }
  return readyIds(installations).includes(id) ? id : ENVIRONMENT_KEEP;
}

/** 选项：不指定、就绪项，以及需要保留原绑定时的一条说明项 */
export function environmentBindingOptions(
  installations: JavaInstallation[] | undefined,
  providers: JavaProvider[] | undefined,
  selection: string,
  options: { allowSelect?: boolean } = {},
): EnvironmentBindingOption[] {
  const result: EnvironmentBindingOption[] = [
    { value: '', label: '不指定（未绑定 JDK，按节点默认环境运行）' },
  ];
  // 节点清单未就绪时不列出旧清单里的 JDK，避免把已失效项当成可安装选择
  for (const item of options.allowSelect === false ? [] : (installations ?? [])) {
    if (item.state.trim() !== 'ready') {
      continue;
    }
    const parts: string[] = [];
    if (item.major !== undefined) {
      parts.push(`Java ${item.major}`);
    }
    if ((item.provider ?? '').trim() !== '') {
      parts.push(providerLabelOf(providers, item.provider ?? ''));
    }
    const version = (item.version ?? '').trim();
    if (version !== '') {
      parts.push(version);
    }
    const label = parts.length === 0 ? `已就绪 · ${shortId(item.environmentId)}` : parts.join(' · ');
    result.push({ value: item.environmentId, label });
  }
  if (selection === ENVIRONMENT_KEEP) {
    result.push({ value: ENVIRONMENT_KEEP, label: '保持原绑定（当前节点未返回该项的就绪信息）' });
  } else if (
    selection !== '' &&
    !result.some((item) => item.value === selection)
  ) {
    // 旧清单或不可用项仍保留为可读标签，明确它只是原值，不是可选的新绑定
    result.push({ value: selection, label: '保持原绑定（清单未就绪或该项已不可用）' });
  }
  return result;
}

export interface EnvironmentBindingInput {
  mode: InstanceMode | string;
  /** 当前选择：''、ENVIRONMENT_KEEP 或 JDK UUID */
  selection: string;
  /** 打开编辑时读到的已保存绑定；新建为空 */
  saved?: string;
  /** 节点声明的 Runner 绑定能力；false 时不得新增绑定 */
  bindable: boolean;
}

/**
 * 提交值：undefined=省略，null=显式清除，字符串=绑定。
 * Docker 一律省略；未就绪或不可绑定时省略，绝不因读取失败清掉原值。
 */
export function environmentBindingPayload(
  input: EnvironmentBindingInput,
): string | null | undefined {
  if (input.mode === 'docker') {
    return undefined;
  }
  const selection = input.selection.trim();
  const saved = (input.saved ?? '').trim();
  if (selection === ENVIRONMENT_KEEP) {
    return undefined;
  }
  if (selection === '') {
    return saved === '' ? undefined : null;
  }
  // 编辑时原值未变：省略字段由后端保留，不把同一个 UUID 重新提交一次
  if (saved !== '' && selection === saved) {
    return undefined;
  }
  if (!input.bindable) {
    return undefined;
  }
  return selection;
}

/** 把绑定写进配置：省略时删除字段，null 与字符串原样写入 */
export function withEnvironmentBinding<T extends InstanceConfig>(
  config: T,
  input: EnvironmentBindingInput,
): T {
  const payload = environmentBindingPayload(input);
  const next: NativeInstanceConfig = { ...(config as NativeInstanceConfig) };
  if (payload === undefined) {
    delete next.environmentId;
  } else {
    next.environmentId = payload;
  }
  return next as T;
}

/**
 * 字段能力。`bindingReady` 由 Runner 独立声明：Runner 就绪时即使 Java 插件停用或 JDK 已坏，
 * 仍允许「不指定」显式清除；旧 Runner 或读取失败时字段只读，保留原值，不冒充已保存新选择。
 */
export function environmentSelectState(input: EnvironmentSelectState): {
  /** 可以选择该节点清单里的就绪 JDK */
  canBind: boolean;
  /** 可以选择「不指定」显式清除 */
  canClear: boolean;
  /** 字段整体只读：只能看到并保留原值 */
  readOnly: boolean;
  reason?: string;
} {
  if (input.phase === 'loading' || input.phase === 'idle') {
    return {
      canBind: false,
      canClear: false,
      readOnly: true,
      reason: '正在读取该节点的 JDK 清单；读取完成前不会改动已有绑定。',
    };
  }
  if (input.phase === 'error') {
    return {
      canBind: false,
      canClear: false,
      readOnly: true,
      reason: `${input.error ?? '读取节点环境失败'}。已保存的绑定保持不变；这里只显示原值，不会提交新的绑定。`,
    };
  }
  if (!input.bindingReady) {
    return {
      canBind: false,
      canClear: false,
      readOnly: true,
      reason:
        '当前原生 Runner 不支持绑定 JDK（可能是旧版）；本项只读保留原值。排空运行并重载原生插件后可重新读取。',
    };
  }
  if (input.statusReady === false) {
    return {
      canBind: false,
      canClear: true,
      readOnly: false,
      reason:
        '该节点的 Java 运行环境未就绪（插件停用、JDK 损坏或版本不兼容）；仍可显式选择「不指定」清除已有绑定，但不能选择清单里的 JDK。',
    };
  }
  return { canBind: true, canClear: true, readOnly: false };
}

/** 字段下方的补充说明：把「下次启动才生效」和「Docker 用镜像内 Java」说清楚 */
export function environmentBindingHelp(mode: InstanceMode | string): string {
  if (mode === 'docker') {
    return 'Docker 实例使用镜像内的 Java，不展示也不能绑定宿主 JDK。';
  }
  return '仅下一次启动或重启生效：新运行会把所选 JDK 的 bin 添加在原 PATH 之前，并设置 JAVA_HOME；未绑定或旧 Runner 保持原启动体验，不会回退成别的 JDK。';
}
