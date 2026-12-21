/**
 * 助手对话记录滚动跟随的唯一判定（零 React / DOM 依赖，可用 `node --test` 直接回归）：
 * 记录区自身是否仍在真实底部附近。只读记录区的滚动指标，不读取窗口、外页或焦点。
 */

/** 距真实底部不超过该像素数视为仍在跟随；容忍高 DPI 亚像素取整与滚动条吸附误差。 */
export const TRANSCRIPT_BOTTOM_TOLERANCE = 24;

export interface TranscriptScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/**
 * 可滚动余量不超过容差即在底部：内容不足一屏或 scrollTop 过冲（被浏览器夹取）时差值为负，同样视为在底部；
 * 返回 false 表示用户已向上离开底部，应暂停自动跟随并保留其阅读位置。
 */
export function isTranscriptAtBottom(metrics: TranscriptScrollMetrics): boolean {
  return metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop <= TRANSCRIPT_BOTTOM_TOLERANCE;
}
