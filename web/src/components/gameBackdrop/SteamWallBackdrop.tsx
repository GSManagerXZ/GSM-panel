import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { HERO_WALL_ROWS, type HeroWallGame } from './heroGameWall';
import styles from './GameBackdropLayer.module.css';

const REPEAT_GROUPS = [0, 1, 2] as const;

interface WallTileProps {
  game: HeroWallGame;
}

function SteamWallTile({ game }: WallTileProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [src, setSrc] = useState(game.imageUrl);
  const [stage, setStage] = useState<'primary' | 'fallback' | 'failed'>('primary');
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const img = imgRef.current;
    if (img !== null && img.complete && img.naturalWidth > 0) {
      setLoaded(true);
    }
  }, [src]);

  const handleError = () => {
    if (stage === 'primary' && game.fallbackUrl !== '' && game.fallbackUrl !== src) {
      setStage('fallback');
      setSrc(game.fallbackUrl);
      return;
    }
    setStage('failed');
  };

  return (
    <div className={`${styles.steamCard} ${loaded ? styles.steamCardLoaded : ''}`}>
      {stage !== 'failed' ? (
        <img
          ref={imgRef}
          src={src}
          alt=""
          loading="eager"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          className={styles.steamImg}
          onLoad={() => setLoaded(true)}
          onError={handleError}
        />
      ) : (
        <div className={styles.steamFallback}>
          <span>{game.name}</span>
        </div>
      )}
    </div>
  );
}

/**
 * 官网同款 Steam 3D 斜面热门游戏封面墙：
 * - 多行热门游戏封面以 3D 俯仰倾角双向无缝流动；
 * - 切到后台标签页或离屏自动暂停动画，桌面端提供柔和鼠标视差；
 * - 遵循 prefers-reduced-motion，并在面板明暗主题下分别匹配可读性幕布。
 */
export function SteamWallBackdrop() {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    const root = rootRef.current;
    if (root === null) {
      return;
    }

    let hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    let outOfView = false;
    const syncPaused = () => setPaused(hidden || outOfView);

    const onVisibilityChange = () => {
      hidden = document.visibilityState === 'hidden';
      syncPaused();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          outOfView = !(entries[0]?.isIntersecting ?? true);
          syncPaused();
        },
        { threshold: 0.01 },
      );
      observer.observe(root);
    }

    const reducedMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const finePointer =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(hover: hover) and (pointer: fine)').matches;

    if (reducedMotion || !finePointer) {
      return () => {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        observer?.disconnect();
      };
    }

    let rafId = 0;
    let currentX = 0;
    let currentY = 0;
    let targetX = 0;
    let targetY = 0;
    let animating = false;

    const tick = () => {
      currentX += (targetX - currentX) * 0.07;
      currentY += (targetY - currentY) * 0.07;
      root.style.setProperty('--wall-px', `${currentX.toFixed(2)}px`);
      root.style.setProperty('--wall-py', `${currentY.toFixed(2)}px`);

      if (Math.abs(targetX - currentX) > 0.08 || Math.abs(targetY - currentY) > 0.08) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        animating = false;
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      const nx = (event.clientX / Math.max(window.innerWidth, 1) - 0.5) * 2;
      const ny = (event.clientY / Math.max(window.innerHeight, 1) - 0.5) * 2;
      targetX = -nx * 14;
      targetY = -ny * 9;

      if (!animating) {
        animating = true;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      observer?.disconnect();
      window.removeEventListener('pointermove', onPointerMove);
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, []);

  return (
    <div
      ref={rootRef}
      className={`${styles.steamWall} ${paused ? styles.steamWallPaused : ''}`}
      aria-hidden="true"
    >
      <div className={styles.steamStage}>
        <div className={styles.steamPlane}>
          {HERO_WALL_ROWS.map((row) => {
            const trackStyle = {
              '--wall-duration': `${row.durationSec}s`,
              '--wall-delay': `${row.delaySec}s`,
            } as CSSProperties;

            return (
              <div key={row.id} className={styles.steamRow}>
                <div
                  className={`${styles.steamTrack} ${
                    row.direction === 'left' ? styles.steamTrackLeft : styles.steamTrackRight
                  }`}
                  style={trackStyle}
                >
                  {REPEAT_GROUPS.map((groupIdx) => (
                    <div key={`${row.id}-g${groupIdx}`} className={styles.steamGroup}>
                      {row.games.map((item) => (
                        <SteamWallTile key={`${row.id}-g${groupIdx}-${item.key}`} game={item} />
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className={styles.steamVeil} />
      <div className={styles.steamAuroraTint} />
    </div>
  );
}
