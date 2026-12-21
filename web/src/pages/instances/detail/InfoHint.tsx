import type { ReactNode } from 'react';
import { HelpTip } from '../../../components/HelpTip';

interface InfoHintProps {
  /** 说明内容，支持简短段落或列表 */
  content: ReactNode;
  /** 可访问名称 */
  label: string;
  /** 深色终端工具栏等暗底环境使用 */
  inverted?: boolean;
}

/**
 * 问号说明触发器：兼容实例详情既有调用，统一使用全站 HelpTip。
 */
export function InfoHint({ content, label, inverted = false }: InfoHintProps) {
  return <HelpTip content={content} label={label} inverted={inverted} />;
}
