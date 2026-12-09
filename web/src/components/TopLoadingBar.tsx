import { useSyncExternalStore } from 'react';
import { getRequestProgressSnapshot, subscribeRequestProgress } from '../lib/requestProgress';
import styles from './TopLoadingBar.module.css';

export interface TopLoadingBarProps {
  /** 为 true 时隐藏顶部加载条并跳过进度订阅 */
  hidden?: boolean;
}

function TopLoadingBarTrack() {
  const { visible, progress, completing } = useSyncExternalStore(
    subscribeRequestProgress,
    getRequestProgressSnapshot,
    getRequestProgressSnapshot,
  );
  const ratio = Math.min(1, Math.max(0, progress / 100));

  return (
    <div
      className={visible ? `${styles.track} ${styles.trackVisible}` : styles.track}
      role="progressbar"
      aria-label="请求加载进度"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(progress)}
      aria-hidden={!visible}
    >
      <div
        className={completing ? `${styles.bar} ${styles.barCompleting}` : styles.bar}
        style={{ transform: `scaleX(${ratio})` }}
      />
    </div>
  );
}

/** 全局顶部请求加载条：蓝到黄彩色渐变，由 http.ts 及页面直传请求统一驱动 */
export function TopLoadingBar({ hidden = false }: TopLoadingBarProps) {
  if (hidden) {
    return null;
  }
  return <TopLoadingBarTrack />;
}
