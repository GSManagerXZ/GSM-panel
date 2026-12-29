import { useEffect, useRef, useState } from 'react';
import { useClaimPageBackdrop } from '../userBackground/UserBackgroundContext';
import { SteamWallBackdrop } from './SteamWallBackdrop';
import type { GameBackdropSpec } from './model';
import styles from './GameBackdropLayer.module.css';

function backdropKey(spec: GameBackdropSpec): string {
  switch (spec.kind) {
    case 'none':
      return 'none';
    case 'steam-wall':
      return 'steam-wall';
    case 'minecraft-cave':
      return `minecraft-cave:${spec.variant}:${spec.imageUrl}`;
    case 'game-cover':
      return `game-cover:${spec.imageUrl}:${spec.fallbackUrl ?? ''}`;
  }
}

/** 桌面端轻柔鼠标视差：遵循 prefers-reduced-motion，不影响滚动或点击 */
function useSubtleParallax(
  ref: React.RefObject<HTMLDivElement | null>,
  maxX: number,
  maxY: number,
): void {
  useEffect(() => {
    const node = ref.current;
    if (node === null) {
      return;
    }
    const reducedMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const finePointer =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(hover: hover) and (pointer: fine)').matches;

    if (reducedMotion || !finePointer) {
      return;
    }

    let rafId = 0;
    let currentX = 0;
    let currentY = 0;
    let targetX = 0;
    let targetY = 0;
    let animating = false;

    const tick = () => {
      currentX += (targetX - currentX) * 0.08;
      currentY += (targetY - currentY) * 0.08;
      node.style.setProperty('--bg-px', `${currentX.toFixed(2)}px`);
      node.style.setProperty('--bg-py', `${currentY.toFixed(2)}px`);
      if (Math.abs(targetX - currentX) > 0.06 || Math.abs(targetY - currentY) > 0.06) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        animating = false;
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      const nx = (event.clientX / Math.max(window.innerWidth, 1) - 0.5) * 2;
      const ny = (event.clientY / Math.max(window.innerHeight, 1) - 0.5) * 2;
      targetX = -nx * maxX;
      targetY = -ny * maxY;
      if (!animating) {
        animating = true;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [ref, maxX, maxY]);
}

function MinecraftCaveBackdrop({
  imageUrl,
  variant,
}: {
  imageUrl: string;
  variant: 'deploy' | 'detail';
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [loaded, setLoaded] = useState(false);

  useSubtleParallax(rootRef, 10, 6);

  useEffect(() => {
    const img = imgRef.current;
    if (img !== null && img.complete && img.naturalWidth > 0) {
      setLoaded(true);
    }
  }, [imageUrl]);

  return (
    <div ref={rootRef} className={styles.mcBackdrop} aria-hidden="true">
      <img
        ref={imgRef}
        src={imageUrl}
        alt=""
        decoding="async"
        draggable={false}
        className={`${styles.mcBgImg} ${loaded ? styles.mcBgImgLoaded : ''}`}
        onLoad={() => setLoaded(true)}
      />
      <div className={variant === 'deploy' ? styles.mcVeilDeploy : styles.mcVeilDetail} />
      <div className={styles.mcEmeraldGlow} />
    </div>
  );
}

function GameCoverBackdrop({
  imageUrl,
  fallbackUrl,
  steamFallbackWall,
}: {
  imageUrl: string;
  fallbackUrl?: string;
  steamFallbackWall: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const heroImgRef = useRef<HTMLImageElement | null>(null);
  const [src, setSrc] = useState(imageUrl);
  const [stage, setStage] = useState<'primary' | 'fallback' | 'failed'>('primary');
  const [loaded, setLoaded] = useState(false);

  useSubtleParallax(rootRef, 8, 5);

  useEffect(() => {
    setSrc(imageUrl);
    setStage('primary');
    setLoaded(false);
  }, [imageUrl, fallbackUrl]);

  useEffect(() => {
    const img = heroImgRef.current;
    if (img !== null && img.complete && img.naturalWidth > 0) {
      setLoaded(true);
    }
  }, [src]);

  const handleError = () => {
    if (stage === 'primary' && fallbackUrl !== undefined && fallbackUrl !== '' && fallbackUrl !== src) {
      setStage('fallback');
      setLoaded(false);
      setSrc(fallbackUrl);
      return;
    }
    setStage('failed');
  };

  if (stage === 'failed') {
    return steamFallbackWall ? <SteamWallBackdrop /> : null;
  }

  return (
    <div ref={rootRef} className={styles.coverBackdrop} aria-hidden="true">
      <img
        src={src}
        alt=""
        decoding="async"
        referrerPolicy="no-referrer"
        draggable={false}
        className={`${styles.coverAmbientImg} ${loaded ? styles.coverAmbientLoaded : ''}`}
      />
      <div className={styles.coverHeroWrap}>
        <img
          ref={heroImgRef}
          src={src}
          alt=""
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          className={`${styles.coverHeroImg} ${loaded ? styles.coverHeroLoaded : ''}`}
          onLoad={() => setLoaded(true)}
          onError={handleError}
        />
      </div>
      <div className={styles.coverVeil} />
    </div>
  );
}

function renderBackdrop(spec: GameBackdropSpec) {
  switch (spec.kind) {
    case 'none':
      return null;
    case 'steam-wall':
      return <SteamWallBackdrop />;
    case 'minecraft-cave':
      return <MinecraftCaveBackdrop imageUrl={spec.imageUrl} variant={spec.variant} />;
    case 'game-cover':
      return (
        <GameCoverBackdrop
          imageUrl={spec.imageUrl}
          fallbackUrl={spec.fallbackUrl}
          steamFallbackWall={spec.steamFallbackWall}
        />
      );
  }
}

export interface GameBackdropLayerProps {
  spec: GameBackdropSpec;
}

/**
 * 统一的游戏沉浸背景层：
 * - 部署页：在 Steam 斜面游戏墙与我的世界洞穴背景间平滑淡入淡出切换；
 * - 实例详情页：按所部署游戏展示专属封面（如幻兽帕鲁封面）、Steam 斜面墙或我的世界洞穴背景；
 * - 全层 pointer-events: none、aria-hidden="true"，不阻挡任何交互且不影响页面键盘焦点流。
 */
export function GameBackdropLayer({ spec }: GameBackdropLayerProps) {
  const nextKey = backdropKey(spec);
  const [active, setActive] = useState<{ key: string; spec: GameBackdropSpec }>({
    key: nextKey,
    spec,
  });
  const [exiting, setExiting] = useState<{ key: string; spec: GameBackdropSpec } | null>(null);
  const ownsPageBackdrop = spec.kind !== 'none' || active.spec.kind !== 'none' || exiting !== null;
  useClaimPageBackdrop(ownsPageBackdrop);

  useEffect(() => {
    if (nextKey === active.key) {
      return;
    }
    if (active.spec.kind !== 'none') {
      setExiting(active);
    }
    setActive({ key: nextKey, spec });
  }, [nextKey, spec, active]);

  useEffect(() => {
    if (exiting === null) {
      return;
    }
    const timer = window.setTimeout(() => setExiting(null), 440);
    return () => window.clearTimeout(timer);
  }, [exiting]);

  if (active.spec.kind === 'none' && exiting === null) {
    return null;
  }

  return (
    <div className={styles.root} aria-hidden="true">
      {exiting !== null && exiting.spec.kind !== 'none' ? (
        <div key={`exit:${exiting.key}`} className={`${styles.slot} ${styles.slotExiting}`}>
          {renderBackdrop(exiting.spec)}
        </div>
      ) : null}
      {active.spec.kind !== 'none' ? (
        <div key={`active:${active.key}`} className={`${styles.slot} ${styles.slotActive}`}>
          {renderBackdrop(active.spec)}
        </div>
      ) : null}
    </div>
  );
}
