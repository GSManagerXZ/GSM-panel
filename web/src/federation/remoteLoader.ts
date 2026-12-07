import { init, loadRemote, registerRemotes, satisfy } from '@module-federation/enhanced/runtime';
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as SemiIcons from '@douyinfe/semi-icons';
import * as SemiUI from '@douyinfe/semi-ui';
import {
  HOST_PROTOCOL_VERSION,
  HOST_SUPPORTED_REMOTE_RANGE,
  REMOTE_EXPORT,
  REMOTE_ID,
  type HostRuntime,
  type RemoteComponent,
  type RemoteMeta,
} from './contract';
import { HOST_RUNTIME_NAME, HOST_RUNTIME_VERSION, SEMI_ICONS_VERSION, SEMI_UI_VERSION } from './versions';

export type RemoteLoadErrorCode = 'entry' | 'timeout' | 'compatible' | 'invalid' | 'unknown';

export class RemoteLoadError extends Error {
  readonly code: RemoteLoadErrorCode;
  /** 面向诊断的原始信息，不与用户提示混用 */
  readonly detail?: string;

  constructor(code: RemoteLoadErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'RemoteLoadError';
    this.code = code;
    this.detail = detail;
  }
}

const LOAD_TIMEOUT_MS = 8_000;

function resolveEntryUrl(): string {
  const override = import.meta.env.VITE_REMOTE_ENTRY;
  if (typeof override === 'string' && override.trim() !== '') {
    return override.trim();
  }
  // 与后端静态挂载一致：同源相对，不依赖 CDN 或绝对地址
  return new URL('remote/remoteEntry.js', document.baseURI).href;
}

export const REMOTE_ENTRY_URL = resolveEntryUrl();

/**
 * 宿主运行时描述：把本进程真正在用的共享模块引用交给 Remote。
 * Remote 拿它与自己 import 到的模块逐引用比较，报告单例是否真的复用同一份实现。
 */
export const HOST_RUNTIME: HostRuntime = {
  name: HOST_RUNTIME_NAME,
  protocolVersion: HOST_PROTOCOL_VERSION,
  shared: {
    react: React,
    reactDom: ReactDOM,
    semi: SemiUI,
    semiIcons: SemiIcons,
  },
};

let runtimeInitialized = false;

function ensureRuntime(): void {
  if (runtimeInitialized) {
    return;
  }
  init({
    name: HOST_RUNTIME_NAME,
    version: HOST_RUNTIME_VERSION,
    remotes: [],
    shared: {
      react: {
        version: React.version,
        lib: () => React,
        shareConfig: { singleton: true, eager: true, requiredVersion: `^${React.version}`, strictVersion: false },
      },
      'react-dom': {
        version: ReactDOM.version,
        lib: () => ReactDOM,
        shareConfig: { singleton: true, eager: true, requiredVersion: `^${ReactDOM.version}`, strictVersion: false },
      },
      '@douyinfe/semi-ui': {
        version: SEMI_UI_VERSION,
        lib: () => SemiUI,
        shareConfig: { singleton: true, requiredVersion: SEMI_UI_VERSION, strictVersion: false },
      },
      '@douyinfe/semi-icons': {
        version: SEMI_ICONS_VERSION,
        lib: () => SemiIcons,
        shareConfig: { singleton: true, requiredVersion: SEMI_ICONS_VERSION, strictVersion: false },
      },
    },
  });
  runtimeInitialized = true;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function withTimeout<T>(task: Promise<T>, timeoutMs: number, description: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new RemoteLoadError('timeout', `${description}超时（${timeoutMs / 1000} 秒未完成）`, REMOTE_ENTRY_URL));
    }, timeoutMs);
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface RemoteModuleShape {
  default?: unknown;
  remoteMeta?: RemoteMeta;
}

function unwrapComponent(exported: unknown): { component: RemoteComponent; meta?: RemoteMeta } {
  const unwrapMeta = (value: unknown): RemoteMeta | undefined => {
    if (typeof value === 'object' && value !== null && 'remoteMeta' in value) {
      return (value as RemoteModuleShape).remoteMeta;
    }
    return undefined;
  };

  if (typeof exported === 'function') {
    return { component: exported as RemoteComponent, meta: unwrapMeta(exported) };
  }
  if (typeof exported === 'object' && exported !== null) {
    const module = exported as RemoteModuleShape;
    if (typeof module.default === 'function') {
      return { component: module.default as RemoteComponent, meta: module.remoteMeta ?? unwrapMeta(module.default) };
    }
    if (typeof module.default === 'object' && module.default !== null) {
      const nested = module.default as RemoteModuleShape;
      if (typeof nested.default === 'function') {
        return { component: nested.default as RemoteComponent, meta: module.remoteMeta ?? nested.remoteMeta };
      }
    }
    return { component: exported as RemoteComponent, meta: module.remoteMeta };
  }
  throw new RemoteLoadError('invalid', 'Remote 导出的组件不是可渲染的 React 组件', typeof exported);
}

function assertCompatible(meta: RemoteMeta | undefined): RemoteMeta {
  if (meta === undefined) {
    throw new RemoteLoadError('invalid', `Remote 未导出 remoteMeta，无法核对 ID 与协议版本，已拒绝挂载`);
  }
  if (meta.id !== REMOTE_ID) {
    throw new RemoteLoadError('invalid', `Remote 声明的 ID 为 ${String(meta.id)}，与宿主约定的 ${REMOTE_ID} 不一致`);
  }
  if (!Array.isArray(meta.exports) || !meta.exports.includes(REMOTE_EXPORT)) {
    throw new RemoteLoadError(
      'invalid',
      `Remote 声明的导出组件为 ${JSON.stringify(meta.exports)}，缺少宿主所需的 ${REMOTE_EXPORT}`,
    );
  }
  if (typeof meta.protocolVersion !== 'string' || !satisfy(meta.protocolVersion, HOST_SUPPORTED_REMOTE_RANGE)) {
    throw new RemoteLoadError(
      'compatible',
      `Remote 插槽协议 ${String(meta.protocolVersion)} 不在宿主接受范围 ${HOST_SUPPORTED_REMOTE_RANGE} 内`,
      JSON.stringify(meta),
    );
  }
  if (typeof meta.compatibleHostRange !== 'string' || !satisfy(HOST_PROTOCOL_VERSION, meta.compatibleHostRange)) {
    throw new RemoteLoadError(
      'compatible',
      `Remote 不支持宿主插槽协议 ${HOST_PROTOCOL_VERSION}（Remote 声明的宿主兼容范围：${String(meta.compatibleHostRange)}）`,
      JSON.stringify(meta),
    );
  }
  return meta;
}

export interface LoadedRemote {
  component: RemoteComponent;
  meta: RemoteMeta;
  entryUrl: string;
}

let loadCache: Promise<LoadedRemote> | null = null;

async function performLoad(): Promise<LoadedRemote> {
  ensureRuntime();

  try {
    registerRemotes([{ name: REMOTE_ID, entry: REMOTE_ENTRY_URL, type: 'module' }], { force: true });
  } catch (error) {
    throw new RemoteLoadError('entry', `注册 Remote ${REMOTE_ID} 失败：${messageOf(error)}`, REMOTE_ENTRY_URL);
  }

  let exported: unknown;
  try {
    exported = await withTimeout(
      loadRemote(`${REMOTE_ID}/${REMOTE_EXPORT}`) as Promise<unknown>,
      LOAD_TIMEOUT_MS,
      `加载 ${REMOTE_ID}/${REMOTE_EXPORT} `,
    );
  } catch (error) {
    if (error instanceof RemoteLoadError) {
      throw error;
    }
    throw new RemoteLoadError(
      'entry',
      `无法从 ${REMOTE_ENTRY_URL} 加载 Remote 组件：${messageOf(error)}`,
      messageOf(error),
    );
  }

  const { component, meta } = unwrapComponent(exported);
  const checkedMeta = assertCompatible(meta);
  return { component, meta: checkedMeta, entryUrl: REMOTE_ENTRY_URL };
}

/** 加载随包 Remote；force 用于错误后的重试 */
export function loadVerificationRemote(force = false): Promise<LoadedRemote> {
  if (!force && loadCache !== null) {
    return loadCache;
  }
  const task = performLoad();
  loadCache = task;
  task.catch(() => {
    if (loadCache === task) {
      loadCache = null;
    }
  });
  return task;
}

export type { RemoteComponent, RemoteMeta };