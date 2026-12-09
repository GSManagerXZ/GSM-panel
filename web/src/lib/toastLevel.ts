export type NoticeTone = 'info' | 'success' | 'warning' | 'danger' | 'error';

export type ToastMethod = 'info' | 'success' | 'warning' | 'error';

/** 把原先 Banner / 状态等级统一映射到 Semi Toast 对应方法 */
export function mapNoticeToneToToastMethod(tone?: NoticeTone): ToastMethod {
  switch (tone) {
    case 'success':
      return 'success';
    case 'warning':
      return 'warning';
    case 'danger':
    case 'error':
      return 'error';
    case 'info':
    default:
      return 'info';
  }
}

/** 按严重等级给出默认停留时长（秒） */
export function defaultDurationForToastMethod(method: ToastMethod): number {
  switch (method) {
    case 'success':
      return 3.5;
    case 'info':
      return 4.5;
    case 'warning':
      return 5;
    case 'error':
      return 6;
  }
}
