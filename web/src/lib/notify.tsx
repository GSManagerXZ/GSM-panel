import { isValidElement, type ReactNode } from 'react';
import { Toast } from '@douyinfe/semi-ui';
import {
  defaultDurationForToastMethod,
  mapNoticeToneToToastMethod,
  type NoticeTone,
} from './toastLevel';
import styles from '../components/ToastNotice.module.css';

export type { NoticeTone };

export interface ToastNoticeOptions {
  type?: NoticeTone;
  title?: ReactNode;
  description?: ReactNode;
  duration?: number;
  /** 固定 Toast 编号：同编号仍在屏幕上时原位更新，不重复叠加 */
  id?: string;
  /** Semi Toast 主题：normal 白底；light 为按等级着色的浅色填充（异步任务反馈使用） */
  theme?: 'normal' | 'light';
  onClose?: () => void;
}

interface ManagedEntry {
  toastId: string;
  refCount: number;
  closeTimer: ReturnType<typeof setTimeout> | null;
  onCloseHandlers: Map<number, () => void>;
}

const UNMOUNT_CLOSE_DELAY_MS = 80;
const managedToasts = new Map<string, ManagedEntry>();
let nextTokenId = 1;
let toastConfigured = false;

function ensureToastConfig(): void {
  if (toastConfigured) {
    return;
  }
  toastConfigured = true;
  // 高于普通 Modal 与嵌套文件弹层（1100/1200），低于顶部 6px 彩色加载条（2100）
  Toast.config({ top: 18, zIndex: 2050 });
}

function hasRenderableContent(node: ReactNode): boolean {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return false;
  }
  if (typeof node === 'string') {
    return node.trim() !== '';
  }
  return true;
}

/** 递归提取可读文本，用于给声明式 ToastNotice 生成稳定去重指纹 */
export function extractNoticeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((item) => extractNoticeText(item)).join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNoticeText(node.props.children);
  }
  return '';
}

function renderToastContent(title: ReactNode, description: ReactNode): ReactNode {
  const hasTitle = hasRenderableContent(title);
  const hasDescription = hasRenderableContent(description);
  if (hasTitle && hasDescription) {
    return (
      <div className={styles.content}>
        <div className={styles.title}>{title}</div>
        <div className={styles.description}>{description}</div>
      </div>
    );
  }
  return (
    <div className={styles.content}>
      <div className={styles.description}>{hasTitle ? title : description}</div>
    </div>
  );
}

/** 命令式弹出 Semi Toast，按等级映射 info / success / warning / error */
export function showToastNotice(options: ToastNoticeOptions): string | null {
  if (!hasRenderableContent(options.title) && !hasRenderableContent(options.description)) {
    return null;
  }
  ensureToastConfig();
  const method = mapNoticeToneToToastMethod(options.type);
  const duration = options.duration ?? defaultDurationForToastMethod(method);
  const toastId = Toast[method]({
    content: renderToastContent(options.title, options.description),
    duration,
    id: options.id,
    theme: options.theme ?? 'normal',
    stack: true,
    showClose: true,
    textMaxWidth: 480,
    onClose: options.onClose,
  });
  return toastId;
}

/**
 * 声明式组件使用的受管 Toast：
 * - React 19 StrictMode 同步卸载再挂载时复用同一条 Toast，避免重复弹窗；
 * - 同屏相同指纹去重；
 * - 卸载或状态清空时平滑关闭旧提示，用户手动关闭或超时消失时同步通知调用方。
 */
export function acquireManagedToast(
  fingerprint: string,
  options: ToastNoticeOptions,
): number | null {
  if (!hasRenderableContent(options.title) && !hasRenderableContent(options.description)) {
    return null;
  }

  const token = nextTokenId;
  nextTokenId += 1;

  const existing = managedToasts.get(fingerprint);
  if (existing !== undefined) {
    if (existing.closeTimer !== null) {
      clearTimeout(existing.closeTimer);
      existing.closeTimer = null;
    }
    existing.refCount += 1;
    if (options.onClose !== undefined) {
      existing.onCloseHandlers.set(token, options.onClose);
    }
    return token;
  }

  const onCloseHandlers = new Map<number, () => void>();
  if (options.onClose !== undefined) {
    onCloseHandlers.set(token, options.onClose);
  }

  let entryRef: ManagedEntry | null = null;
  const toastId = showToastNotice({
    ...options,
    onClose: () => {
      if (entryRef !== null && managedToasts.get(fingerprint) === entryRef) {
        if (entryRef.closeTimer !== null) {
          clearTimeout(entryRef.closeTimer);
          entryRef.closeTimer = null;
        }
        managedToasts.delete(fingerprint);
        const callbacks = [...entryRef.onCloseHandlers.values()];
        entryRef.onCloseHandlers.clear();
        for (const callback of callbacks) {
          callback();
        }
      }
    },
  });

  if (toastId === null) {
    return null;
  }

  entryRef = {
    toastId,
    refCount: 1,
    closeTimer: null,
    onCloseHandlers,
  };
  managedToasts.set(fingerprint, entryRef);
  return token;
}

export function releaseManagedToast(fingerprint: string, token: number | null): void {
  if (token === null) {
    return;
  }
  const entry = managedToasts.get(fingerprint);
  if (entry === undefined) {
    return;
  }
  entry.onCloseHandlers.delete(token);
  entry.refCount = Math.max(0, entry.refCount - 1);
  if (entry.refCount > 0 || entry.closeTimer !== null) {
    return;
  }

  entry.closeTimer = setTimeout(() => {
    entry.closeTimer = null;
    if (managedToasts.get(fingerprint) !== entry || entry.refCount > 0) {
      return;
    }
    managedToasts.delete(fingerprint);
    Toast.close(entry.toastId);
  }, UNMOUNT_CLOSE_DELAY_MS);
}
