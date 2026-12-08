import styles from './StatusDot.module.css';

export type StatusDotTone = 'green' | 'amber' | 'red' | 'blue' | 'violet' | 'grey';

interface StatusDotProps {
  tone: StatusDotTone;
  /** 仅用于运行中/进行中等明确活跃态；系统开启减少动态效果时自动静止 */
  pulse?: boolean;
  className?: string;
}

const TONE_CLASS: Record<StatusDotTone, string> = {
  green: styles.green,
  amber: styles.amber,
  red: styles.red,
  blue: styles.blue,
  violet: styles.violet,
  grey: styles.grey,
};

/** 7px 语义发光微点：只使用 Semi 语义色，明暗主题自动跟随 */
export function StatusDot({ tone, pulse = false, className }: StatusDotProps) {
  const classes = [
    styles.dot,
    TONE_CLASS[tone],
    pulse ? styles.pulse : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  return <span className={classes} aria-hidden="true" />;
}
