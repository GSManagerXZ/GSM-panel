import { useEffect, useRef, type ReactNode } from 'react';
import {
  acquireManagedToast,
  extractNoticeText,
  releaseManagedToast,
  type NoticeTone,
} from '../lib/notify';
import { mapNoticeToneToToastMethod } from '../lib/toastLevel';

export interface ToastNoticeProps {
  /** 对应 Semi Toast 等级：info / success / warning / danger(error) */
  type?: NoticeTone;
  title?: ReactNode;
  description?: ReactNode;
  /** 可选自定义停留时长（秒）；默认按等级设置 */
  duration?: number;
  /** Toast 主题；light 为按等级着色的多色样式 */
  theme?: 'normal' | 'light';
  /** 手动关闭或超时消失时触发，便于同步清理页面本地提示状态 */
  onClose?: () => void;
  /** 显式区分文案相同但语境不同的提示 */
  noticeKey?: string;
}

/**
 * 声明式 Toast 提示组件：只用于一次性的操作结果反馈（保存成功、提交失败等），
 * 挂载或内容变化时以对应等级的 Semi Toast 展示，随后自动消失。
 * 说明、限制条件、加载失败与持续状态属于页面内容，请用 InlineNotice 在页面中常驻展示。
 */
export function ToastNotice({
  type = 'info',
  title,
  description,
  duration,
  theme,
  onClose,
  noticeKey,
}: ToastNoticeProps) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const titleRef = useRef(title);
  titleRef.current = title;
  const descriptionRef = useRef(description);
  descriptionRef.current = description;

  const method = mapNoticeToneToToastMethod(type);
  const titleText = extractNoticeText(title).trim();
  const descriptionText = extractNoticeText(description).trim();
  const hasContent = titleText !== '' || descriptionText !== '';
  const fingerprint = `${noticeKey ?? ''}::${method}::${titleText}::${descriptionText}`;

  useEffect(() => {
    if (!hasContent) {
      return;
    }
    const token = acquireManagedToast(fingerprint, {
      type,
      title: titleRef.current,
      description: descriptionRef.current,
      duration,
      theme,
      onClose: () => onCloseRef.current?.(),
    });
    return () => {
      releaseManagedToast(fingerprint, token);
    };
  }, [duration, fingerprint, hasContent, theme, type]);

  return null;
}
