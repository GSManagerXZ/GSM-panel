/**
 * 实例终端尺寸持久化工具：默认更高（520px）、满宽（null=100%），支持宽高自由拖拽调节并保存在浏览器 localStorage。
 * 纯函数设计，无 DOM 副作用时可直接做单元测试；异常存储值安全回退默认值。
 */

export const TERMINAL_HEIGHT_STORAGE_KEY = 'gsm.instance.terminal.height.v1';
export const DEFAULT_TERMINAL_HEIGHT = 520;
export const MIN_TERMINAL_HEIGHT = 280;
export const MAX_TERMINAL_HEIGHT = 960;

export const TERMINAL_WIDTH_STORAGE_KEY = 'gsm.instance.terminal.width.v1';
export const MIN_TERMINAL_WIDTH = 420;
export const MAX_TERMINAL_WIDTH = 2400;
export const TERMINAL_WIDTH_SNAP_THRESHOLD = 12;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** 将高度限制在可用像素区间内；非法值回退默认高度 */
export function clampTerminalHeight(value: number, maxHeight = MAX_TERMINAL_HEIGHT): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_TERMINAL_HEIGHT;
  }
  const upper = Math.max(MIN_TERMINAL_HEIGHT, Math.round(maxHeight));
  return Math.min(upper, Math.max(MIN_TERMINAL_HEIGHT, Math.round(value)));
}

/** 从浏览器存储读取已保存终端高度；读取失败或非法值时返回默认高度 */
export function readSavedTerminalHeight(storage?: StorageLike | null): number {
  const target = storage === undefined ? defaultStorage() : storage;
  if (target === null) {
    return DEFAULT_TERMINAL_HEIGHT;
  }
  try {
    const raw = target.getItem(TERMINAL_HEIGHT_STORAGE_KEY);
    if (raw === null || raw.trim() === '') {
      return DEFAULT_TERMINAL_HEIGHT;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      return DEFAULT_TERMINAL_HEIGHT;
    }
    return clampTerminalHeight(parsed);
  } catch {
    return DEFAULT_TERMINAL_HEIGHT;
  }
}

/** 保存调整后的终端高度到浏览器存储；存储受限时静默降级不抛出异常 */
export function saveTerminalHeight(height: number, storage?: StorageLike | null): number {
  const clamped = clampTerminalHeight(height);
  const target = storage === undefined ? defaultStorage() : storage;
  if (target === null) {
    return clamped;
  }
  try {
    target.setItem(TERMINAL_HEIGHT_STORAGE_KEY, String(clamped));
  } catch {
    // 隐私模式或存储配额受限时忽略写入失败，保持内存态生效
  }
  return clamped;
}

/** 将终端宽度限制在可用像素区间内；非法或非正值回退为 null（自适应满宽） */
export function clampTerminalWidth(value: number, maxWidth = MAX_TERMINAL_WIDTH): number | null {
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  const rawUpper = Number.isFinite(maxWidth) && maxWidth > 0 ? Math.round(maxWidth) : MAX_TERMINAL_WIDTH;
  const upper = Math.min(MAX_TERMINAL_WIDTH, rawUpper);
  const lower = Math.min(MIN_TERMINAL_WIDTH, upper);
  return Math.min(upper, Math.max(lower, Math.round(value)));
}

/** 拖拽调整终端宽度时，贴近容器右边界自动吸附回满宽（null） */
export function resolveDraggedTerminalWidth(rawWidth: number, containerWidth: number): number | null {
  if (!Number.isFinite(rawWidth) || rawWidth <= 0) {
    return null;
  }
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return clampTerminalWidth(rawWidth);
  }
  if (rawWidth >= containerWidth - TERMINAL_WIDTH_SNAP_THRESHOLD) {
    return null;
  }
  return clampTerminalWidth(rawWidth, containerWidth);
}

/** 从浏览器存储读取已保存终端宽度；未设置、满宽或非法��返回 null */
export function readSavedTerminalWidth(storage?: StorageLike | null): number | null {
  const target = storage === undefined ? defaultStorage() : storage;
  if (target === null) {
    return null;
  }
  try {
    const raw = target.getItem(TERMINAL_WIDTH_STORAGE_KEY);
    if (raw === null || raw.trim() === '' || raw.trim() === 'auto') {
      return null;
    }
    const parsed = Number(raw);
    return clampTerminalWidth(parsed);
  } catch {
    return null;
  }
}

/** 保存调整后的终端宽度到浏览器存储；传 null 表示恢复自适应满宽并清理记录 */
export function saveTerminalWidth(width: number | null, storage?: StorageLike | null): number | null {
  const clamped = width === null ? null : clampTerminalWidth(width);
  const target = storage === undefined ? defaultStorage() : storage;
  if (target === null) {
    return clamped;
  }
  try {
    if (clamped === null) {
      if (typeof target.removeItem === 'function') {
        target.removeItem(TERMINAL_WIDTH_STORAGE_KEY);
      } else {
        target.setItem(TERMINAL_WIDTH_STORAGE_KEY, '');
      }
    } else {
      target.setItem(TERMINAL_WIDTH_STORAGE_KEY, String(clamped));
    }
  } catch {
    // 隐私模式或存储配额受限时忽略写入失败，保持内存态生效
  }
  return clamped;
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) {
      return null;
    }
    return window.localStorage;
  } catch {
    return null;
  }
}
