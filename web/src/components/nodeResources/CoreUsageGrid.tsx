import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Tooltip } from '@douyinfe/semi-ui';
import type { NodeResourceCore } from '../../api/nodeResources';
import styles from './nodeResources.module.css';
import { coreAriaLabel, coreCountText, formatPercent } from './model';

interface CoreUsageGridProps {
  cores: NodeResourceCore[];
}

/**
 * 逐逻辑核心占用：每个核心是可聚焦按钮，悬停/聚焦显示提示，触屏点按后在网格下方常显明细。
 * 网格使用 roving tabindex + 方向键，避免几十个核心产生几十个 Tab 停靠点。
 */
export function CoreUsageGrid({ cores }: CoreUsageGridProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (activeIndex >= cores.length && cores.length > 0) {
      setActiveIndex(0);
    }
  }, [activeIndex, cores.length]);

  if (cores.length === 0) {
    return <p className={styles.muted}>节点未提供逐核心占用。</p>;
  }

  const active = cores[Math.min(activeIndex, cores.length - 1)];

  const focusIndex = (index: number) => {
    const next = Math.max(0, Math.min(cores.length - 1, index));
    setActiveIndex(next);
    refs.current[next]?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault();
        focusIndex(index + 1);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault();
        focusIndex(index - 1);
        break;
      case 'Home':
        event.preventDefault();
        focusIndex(0);
        break;
      case 'End':
        event.preventDefault();
        focusIndex(cores.length - 1);
        break;
      default:
        break;
    }
  };

  return (
    <div className={styles.coreBlock}>
      <div className={styles.subhead}>
        <h3 className={styles.subTitle}>逻辑核心占用</h3>
        <span className={styles.subMeta}>{coreCountText(cores)}</span>
      </div>
      <p className={styles.coreHint}>
        悬停查看提示；键盘用方向键移动、Home/End 跳到首尾；触屏点按后在下方常显该核心明细。
      </p>
      <div className={styles.coreGrid} role="group" aria-label="逻辑核心占用">
        {cores.map((core, index) => {
          const usage = core.usagePercent;
          const unknown = usage === null;
          const activeCore = index === activeIndex;
          return (
            <Tooltip
              key={`${core.id}-${index}`}
              content={coreAriaLabel(core)}
              position="top"
              trigger="hover"
              mouseEnterDelay={100}
            >
              <button
                ref={(element) => {
                  refs.current[index] = element;
                }}
                type="button"
                className={
                  activeCore
                    ? `${styles.coreCell} ${styles.coreCellActive}`
                    : styles.coreCell
                }
                data-unknown={unknown ? 'true' : undefined}
                tabIndex={activeCore ? 0 : -1}
                aria-label={coreAriaLabel(core)}
                aria-current={activeCore ? 'true' : undefined}
                onFocus={() => setActiveIndex(index)}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => setActiveIndex(index)}
                onKeyDown={(event) => handleKeyDown(event, index)}
              >
                <span className={styles.coreTop}>
                  <span className={styles.coreId}>{core.id}</span>
                  <span className={styles.corePct}>{formatPercent(usage)}</span>
                </span>
                <span className={styles.coreBar} aria-hidden="true">
                  <span
                    className={styles.coreFill}
                    style={{
                      width:
                        usage === null
                          ? '0%'
                          : `${Math.min(100, Math.max(0, usage))}%`,
                    }}
                  />
                </span>
              </button>
            </Tooltip>
          );
        })}
      </div>
      <p className={styles.coreDetail} aria-live="polite">
        {active.usagePercent === null
          ? `核心 ${active.id}：节点未报告该核心占用`
          : `核心 ${active.id}：${formatPercent(active.usagePercent)}`}
      </p>
    </div>
  );
}
