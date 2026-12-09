export interface RequestProgressSnapshot {
  /** 加载条是否处于展示态（包含全部请求完成后的短暂 100% 收尾期） */
  visible: boolean;
  /** 0 ~ 100 的展示百分比 */
  progress: number;
  /** 当前仍在进行中的请求数量 */
  activeCount: number;
  /** 所有请求是否已完成并正在收尾隐藏 */
  completing: boolean;
}

export interface RequestProgressHandle {
  /** 上报当前请求的已知进度（0 ~ 1），如上传字节进度 */
  setProgress: (ratio: number) => void;
  /** 标记当前请求结束（幂等，重复调用安全） */
  finish: () => void;
}

export interface TimerDriver {
  setInterval: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (id: ReturnType<typeof setInterval>) => void;
  setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

interface ActiveEntry {
  explicitRatio: number | null;
}

const INITIAL_PROGRESS = 12;
const MAX_TRICKLE_PROGRESS = 88;
const MAX_EXPLICIT_PROGRESS = 95;
const TRICKLE_INTERVAL_MS = 180;
const COMPLETE_HOLD_MS = 220;
const RESET_AFTER_HIDE_MS = 260;

const DEFAULT_TIMERS: TimerDriver = {
  setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
  clearInterval: (id) => globalThis.clearInterval(id),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * 全局请求进度状态机：用引用计数聚合并发请求，支持未知进度平滑推进与已知上传进度映射。
 * 保持纯逻辑无 DOM 依赖，便于脱离浏览器做确定性单测。
 */
export function createRequestProgressStore(timers: TimerDriver = DEFAULT_TIMERS) {
  const entries = new Map<number, ActiveEntry>();
  const listeners = new Set<() => void>();
  let nextId = 1;
  let trickleTimer: ReturnType<typeof setInterval> | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let resetTimer: ReturnType<typeof setTimeout> | null = null;

  let snapshot: RequestProgressSnapshot = {
    visible: false,
    progress: 0,
    activeCount: 0,
    completing: false,
  };

  const emit = (next: RequestProgressSnapshot) => {
    if (
      snapshot.visible === next.visible &&
      snapshot.progress === next.progress &&
      snapshot.activeCount === next.activeCount &&
      snapshot.completing === next.completing
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  };

  const clearTimers = () => {
    if (trickleTimer !== null) {
      timers.clearInterval(trickleTimer);
      trickleTimer = null;
    }
    if (hideTimer !== null) {
      timers.clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (resetTimer !== null) {
      timers.clearTimeout(resetTimer);
      resetTimer = null;
    }
  };

  const computeExplicitTarget = (): number | null => {
    let sum = 0;
    let count = 0;
    for (const entry of entries.values()) {
      if (entry.explicitRatio !== null) {
        sum += entry.explicitRatio;
        count += 1;
      }
    }
    if (count === 0) {
      return null;
    }
    const average = sum / count;
    return INITIAL_PROGRESS + average * (MAX_EXPLICIT_PROGRESS - INITIAL_PROGRESS);
  };

  const startTrickle = () => {
    if (trickleTimer !== null) {
      return;
    }
    trickleTimer = timers.setInterval(() => {
      if (entries.size === 0) {
        return;
      }
      const explicitTarget = computeExplicitTarget();
      if (explicitTarget !== null && entries.size === [...entries.values()].filter((e) => e.explicitRatio !== null).length) {
        // 所有活跃请求都在上报真实进度时，不再靠估算把进度条推过实际值
        const target = Math.max(snapshot.progress, Math.round(explicitTarget * 10) / 10);
        emit({
          visible: true,
          progress: target,
          activeCount: entries.size,
          completing: false,
        });
        return;
      }
      if (snapshot.progress >= MAX_TRICKLE_PROGRESS) {
        return;
      }
      const step = Math.max(0.8, (90 - snapshot.progress) * 0.14);
      const nextProgress = Math.min(MAX_TRICKLE_PROGRESS, Math.round((snapshot.progress + step) * 10) / 10);
      emit({
        visible: true,
        progress: nextProgress,
        activeCount: entries.size,
        completing: false,
      });
    }, TRICKLE_INTERVAL_MS);
  };

  const begin = (): RequestProgressHandle => {
    const id = nextId;
    nextId += 1;
    const wasIdle = entries.size === 0;
    entries.set(id, { explicitRatio: null });

    if (wasIdle) {
      clearTimers();
      emit({
        visible: true,
        progress: INITIAL_PROGRESS,
        activeCount: entries.size,
        completing: false,
      });
      startTrickle();
    } else {
      emit({
        visible: true,
        progress: snapshot.progress,
        activeCount: entries.size,
        completing: false,
      });
    }

    let finished = false;
    return {
      setProgress(ratio: number) {
        if (finished) {
          return;
        }
        const entry = entries.get(id);
        if (entry === undefined) {
          return;
        }
        entry.explicitRatio = clamp(ratio, 0, 1);
        const explicitTarget = computeExplicitTarget();
        if (explicitTarget === null) {
          return;
        }
        const nextProgress = Math.max(
          snapshot.progress,
          Math.min(MAX_EXPLICIT_PROGRESS, Math.round(explicitTarget * 10) / 10),
        );
        emit({
          visible: true,
          progress: nextProgress,
          activeCount: entries.size,
          completing: false,
        });
      },
      finish() {
        if (finished) {
          return;
        }
        finished = true;
        entries.delete(id);

        if (entries.size > 0) {
          emit({
            visible: true,
            progress: snapshot.progress,
            activeCount: entries.size,
            completing: false,
          });
          return;
        }

        clearTimers();
        emit({
          visible: true,
          progress: 100,
          activeCount: 0,
          completing: true,
        });

        hideTimer = timers.setTimeout(() => {
          hideTimer = null;
          if (entries.size > 0) {
            return;
          }
          emit({
            visible: false,
            progress: 100,
            activeCount: 0,
            completing: true,
          });
          resetTimer = timers.setTimeout(() => {
            resetTimer = null;
            if (entries.size > 0) {
              return;
            }
            emit({
              visible: false,
              progress: 0,
              activeCount: 0,
              completing: false,
            });
          }, RESET_AFTER_HIDE_MS);
        }, COMPLETE_HOLD_MS);
      },
    };
  };

  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    const handle = begin();
    try {
      return await fn();
    } finally {
      handle.finish();
    }
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = (): RequestProgressSnapshot => snapshot;

  const reset = () => {
    clearTimers();
    entries.clear();
    emit({
      visible: false,
      progress: 0,
      activeCount: 0,
      completing: false,
    });
  };

  return {
    begin,
    track,
    subscribe,
    getSnapshot,
    reset,
  };
}

export const requestProgressStore = createRequestProgressStore();

export const beginRequestProgress = requestProgressStore.begin;
export const trackRequestProgress = requestProgressStore.track;
export const subscribeRequestProgress = requestProgressStore.subscribe;
export const getRequestProgressSnapshot = requestProgressStore.getSnapshot;
