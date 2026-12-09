import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Button, DragMove, Resizable, Tooltip } from '@douyinfe/semi-ui';
import { IconClose, IconHandle, IconMaximize, IconMinus, IconShrink } from '@douyinfe/semi-icons';
import {
  clampWindowRect,
  defaultWindowRect,
  resizeWindowRect,
  type ViewportSize,
  type WindowRect,
} from './model';
import styles from './files.module.css';

const WINDOW_MARGIN = 12;
const COMPACT_VIEWPORT_WIDTH = 720;
const COMPACT_VIEWPORT_HEIGHT = 460;

const ALL_RESIZE_DIRECTIONS = {
  top: true,
  right: true,
  bottom: true,
  left: true,
  topRight: true,
  bottomRight: true,
  bottomLeft: true,
  topLeft: true,
} as const;

function readViewport(): ViewportSize {
  return {
    width: typeof window === 'undefined' ? 1280 : window.innerWidth,
    height: typeof window === 'undefined' ? 800 : window.innerHeight,
  };
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('button, a, input, textarea, select, [role="button"], [data-no-drag="true"]') !== null
  );
}

export interface FloatingWindowProps {
  ariaLabel: string;
  icon: ReactNode;
  title: string;
  subtitle?: ReactNode;
  headerExtra?: ReactNode;
  initialSize: { width: number; height: number; offsetX?: number; offsetY?: number };
  minWidth?: number;
  minHeight?: number;
  active: boolean;
  zIndex: number;
  minimized: boolean;
  stageRef: RefObject<HTMLDivElement | null>;
  onFocus: () => void;
  onToggleMinimize: () => void;
  onClose: () => void;
  children: ReactNode;
}

/**
 * 独立浮动嵌套窗口：基于 Semi DragMove 与 Resizable，
 * 支持标题栏拖拽移动、八向边界伸缩、双击标题栏最大化/还原、最小化挂起与焦点置顶。
 */
export function FloatingWindow({
  ariaLabel,
  icon,
  title,
  subtitle,
  headerExtra,
  initialSize,
  minWidth = 560,
  minHeight = 380,
  active,
  zIndex,
  minimized,
  stageRef,
  onFocus,
  onToggleMinimize,
  onClose,
  children,
}: FloatingWindowProps) {
  const [viewport, setViewport] = useState<ViewportSize>(() => readViewport());
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const [rect, setRect] = useState<WindowRect>(() =>
    defaultWindowRect(readViewport(), {
      ...initialSize,
      minWidth,
      minHeight,
      margin: WINDOW_MARGIN,
    }),
  );
  const rectRef = useRef(rect);
  rectRef.current = rect;

  const [maximized, setMaximized] = useState(false);
  const maximizedRef = useRef(false);
  maximizedRef.current = maximized;

  const [dragging, setDragging] = useState(false);
  const [resizing, setResizing] = useState(false);

  const titleBarRef = useRef<HTMLDivElement>(null);
  const dragPosRef = useRef<{ x: number; y: number } | null>(null);
  const resizeStartRef = useRef<{ rect: WindowRect; direction: string } | null>(null);

  const compact = viewport.width <= COMPACT_VIEWPORT_WIDTH || viewport.height <= COMPACT_VIEWPORT_HEIGHT;
  const compactRef = useRef(compact);
  compactRef.current = compact;

  useEffect(() => {
    const handleResize = () => {
      const nextViewport = readViewport();
      viewportRef.current = nextViewport;
      setViewport(nextViewport);
      setRect((current) =>
        clampWindowRect(current, nextViewport, {
          minWidth,
          minHeight,
          margin: WINDOW_MARGIN,
        }),
      );
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [minHeight, minWidth]);

  const effectiveRect: WindowRect =
    maximized || compact
      ? {
          x: compact ? 8 : WINDOW_MARGIN,
          y: compact ? 8 : WINDOW_MARGIN,
          width: Math.max(280, viewport.width - (compact ? 16 : WINDOW_MARGIN * 2)),
          height: Math.max(240, viewport.height - (compact ? 16 : WINDOW_MARGIN * 2)),
        }
      : {
          ...rect,
          x: dragPosRef.current?.x ?? rect.x,
          y: dragPosRef.current?.y ?? rect.y,
        };

  const allowMove = useCallback((event: MouseEvent | TouchEvent) => {
    if (maximizedRef.current || compactRef.current) return false;
    if (event instanceof MouseEvent && event.button !== 0) return false;
    return !isInteractiveTarget(event.target);
  }, []);

  const handleCustomMove = useCallback(
    (element: HTMLElement, top: number, left: number) => {
      const clamped = clampWindowRect(
        { ...rectRef.current, x: left, y: top },
        viewportRef.current,
        { minWidth, minHeight, margin: WINDOW_MARGIN },
      );
      dragPosRef.current = { x: clamped.x, y: clamped.y };
      element.style.left = `${clamped.x}px`;
      element.style.top = `${clamped.y}px`;
      setDragging((current) => (current ? current : true));
    },
    [minHeight, minWidth],
  );

  const commitDrag = useCallback(() => {
    setDragging(false);
    const moved = dragPosRef.current;
    dragPosRef.current = null;
    if (moved) {
      setRect((current) =>
        current.x === moved.x && current.y === moved.y ? current : { ...current, x: moved.x, y: moved.y },
      );
    }
  }, []);

  const toggleMaximize = useCallback(() => {
    if (compactRef.current) return;
    onFocus();
    setMaximized((current) => !current);
  }, [onFocus]);

  const canDrag = !maximized && !compact;
  const maxWidth = Math.max(280, viewport.width - WINDOW_MARGIN * 2);
  const maxHeight = Math.max(240, viewport.height - WINDOW_MARGIN * 2);

  return (
    <DragMove
      handler={() => titleBarRef.current as HTMLElement}
      constrainer={() => stageRef.current as HTMLElement}
      allowMove={allowMove}
      customMove={handleCustomMove}
      onMouseUp={commitDrag}
      onTouchEnd={commitDrag}
      onTouchCancel={commitDrag}
    >
      <div
        className={`${styles.windowAnchor} ${minimized ? styles.windowHidden : ''}`}
        style={{
          left: effectiveRect.x,
          top: effectiveRect.y,
          zIndex,
        }}
        onPointerDown={onFocus}
      >
        <Resizable
          className={styles.windowResizable}
          size={{ width: effectiveRect.width, height: effectiveRect.height }}
          minWidth={Math.min(minWidth, maxWidth)}
          minHeight={Math.min(minHeight, maxHeight)}
          maxWidth={maxWidth}
          maxHeight={maxHeight}
          enable={canDrag ? ALL_RESIZE_DIRECTIONS : false}
          onResizeStart={(_event, direction) => {
            onFocus();
            resizeStartRef.current = { rect: rectRef.current, direction };
            setResizing(true);
          }}
          onChange={(nextSize, _event, direction) => {
            const start = resizeStartRef.current?.rect ?? rectRef.current;
            const parsedW = parseFloat(String(nextSize.width));
            const parsedH = parseFloat(String(nextSize.height));
            if (!Number.isFinite(parsedW) || !Number.isFinite(parsedH)) return;
            setRect(
              resizeWindowRect(
                start,
                { width: parsedW, height: parsedH },
                direction,
                viewportRef.current,
                { minWidth, minHeight, margin: WINDOW_MARGIN },
              ),
            );
          }}
          onResizeEnd={() => {
            resizeStartRef.current = null;
            setResizing(false);
          }}
        >
          <section
            role="dialog"
            aria-modal="false"
            aria-label={ariaLabel}
            className={`${styles.windowSurface} ${active ? styles.windowActive : styles.windowInactive} ${dragging || resizing ? styles.windowInteracting : ''}`}
          >
            <header
              ref={titleBarRef}
              className={`${styles.titleBar} ${canDrag ? styles.titleBarDraggable : styles.titleBarStatic}`}
              onDoubleClick={(event) => {
                if (!isInteractiveTarget(event.target)) toggleMaximize();
              }}
            >
              <div className={styles.titleIdentity}>
                {canDrag ? (
                  <span className={styles.dragGrip} aria-hidden="true">
                    <IconHandle size="small" />
                  </span>
                ) : null}
                <span className={styles.titleBadge} aria-hidden="true">
                  {icon}
                </span>
                <span className={styles.titleText}>{title}</span>
                {subtitle ? <span className={styles.titleSubtitle}>{subtitle}</span> : null}
                {headerExtra ? <span className={styles.titleExtra}>{headerExtra}</span> : null}
              </div>

              <div className={styles.windowControls} data-no-drag="true">
                <Tooltip content="最小化窗口" trigger="hover">
                  <Button
                    theme="borderless"
                    type="tertiary"
                    size="small"
                    className={styles.windowControlBtn}
                    icon={<IconMinus />}
                    aria-label={`最小化${title}`}
                    onClick={onToggleMinimize}
                  />
                </Tooltip>
                {!compact ? (
                  <Tooltip content={maximized ? '还原窗口大小' : '最大化窗口'} trigger="hover">
                    <Button
                      theme="borderless"
                      type="tertiary"
                      size="small"
                      className={styles.windowControlBtn}
                      icon={maximized ? <IconShrink /> : <IconMaximize />}
                      aria-label={maximized ? `还原${title}` : `最大化${title}`}
                      onClick={toggleMaximize}
                    />
                  </Tooltip>
                ) : null}
                <Tooltip content="关闭窗口" trigger="hover">
                  <Button
                    theme="borderless"
                    type="tertiary"
                    size="small"
                    className={`${styles.windowControlBtn} ${styles.windowCloseBtn}`}
                    icon={<IconClose />}
                    aria-label={`关闭${title}`}
                    onClick={onClose}
                  />
                </Tooltip>
              </div>
            </header>

            <div className={styles.windowContent}>{children}</div>

            {canDrag ? <span className={styles.resizeCornerHint} aria-hidden="true" /> : null}
          </section>
        </Resizable>
      </div>
    </DragMove>
  );
}
