import type { MouseEvent } from 'react';
import { Button, Tooltip } from '@douyinfe/semi-ui';
import { IconHelpCircleStroked } from '@douyinfe/semi-icons';
import { docsGuideArticle, type DocsGuideId } from '../../lib/docsGuide';
import { useDocsGuide } from './DocsGuideProvider';
import styles from './DocsGuideButton.module.css';

export type DocsGuideButtonVariant = 'icon' | 'pill' | 'text';

export interface DocsGuideButtonProps {
  /** 目标使用指南文章 ID */
  articleId: DocsGuideId;
  /**
   * 展现样式：
   * - `icon`: 轻量问号图标按钮（适合弹窗标题、工具栏、卡片头部、顶栏紧凑区）
   * - `pill`: 问号图标 + 短文案胶囊（适合页面主标题行，桌面与触屏均一眼可见）
   * - `text`: 轻量无边框文字按钮（适合表单小节或次级操作区）
   */
  variant?: DocsGuideButtonVariant;
  /** 自定义可见文案（仅 pill / text 生效，默认「使用指南」） */
  label?: string;
  /** 覆盖悬停提示文本 */
  tooltip?: string;
  /** 按钮尺寸 */
  size?: 'small' | 'default';
  /** 放置在高于普通 Modal 的容器内时传入 */
  tooltipZIndex?: number;
  className?: string;
}

/**
 * 统一使用指南触发入口：
 * 悬停/聚焦显示对应的指南标题提示，点击在内嵌侧边网页中直接打开该文章。
 */
export function DocsGuideButton({
  articleId,
  variant = 'icon',
  label = '使用指南',
  tooltip,
  size = 'small',
  tooltipZIndex,
  className,
}: DocsGuideButtonProps) {
  const { openGuide } = useDocsGuide();
  const article = docsGuideArticle(articleId);
  const hint = tooltip ?? `使用指南：${article.title}`;
  const ariaLabel = `打开使用指南：${article.title}`;

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    openGuide(articleId);
  };

  if (variant === 'pill') {
    return (
      <Tooltip content={hint} trigger="hover" zIndex={tooltipZIndex}>
        <Button
          theme="borderless"
          type="tertiary"
          size={size}
          icon={<IconHelpCircleStroked aria-hidden="true" />}
          className={className ? `${styles.pillBtn} ${className}` : styles.pillBtn}
          aria-label={ariaLabel}
          onClick={handleClick}
        >
          {label}
        </Button>
      </Tooltip>
    );
  }

  if (variant === 'text') {
    return (
      <Tooltip content={hint} trigger="hover" zIndex={tooltipZIndex}>
        <Button
          theme="borderless"
          type="tertiary"
          size={size}
          icon={<IconHelpCircleStroked size="small" aria-hidden="true" />}
          className={className ? `${styles.textBtn} ${className}` : styles.textBtn}
          aria-label={ariaLabel}
          onClick={handleClick}
        >
          {label}
        </Button>
      </Tooltip>
    );
  }

  return (
    <Tooltip content={hint} trigger="hover" zIndex={tooltipZIndex}>
      <Button
        theme="borderless"
        type="tertiary"
        size={size}
        icon={<IconHelpCircleStroked aria-hidden="true" />}
        className={className ? `${styles.iconBtn} ${className}` : styles.iconBtn}
        aria-label={ariaLabel}
        onClick={handleClick}
      />
    </Tooltip>
  );
}
