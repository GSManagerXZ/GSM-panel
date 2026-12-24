import { useEffect, useRef } from 'react';
import type { ResolvedTheme } from '../../theme/ThemeProvider';
import {
  createFusionScene,
  stepFusionScene,
  triggerStageInteraction,
  type FusionScene,
} from './sceneModel';
import { renderFusionScene, resolveFusionPalette } from './renderers';

interface LoginGameServerCanvasProps {
  theme: ResolvedTheme;
  className?: string;
}

/**
 * 登录页 Steam 游戏 + Minecraft 游戏服务器融合交互背景：
 * - 画布不阻挡表单、菜单与页脚交互，仅被动监听全局指针事件实现视差、方块悬停抬升、齿轮加速与点击脉冲
 * - 全部颜色取自 Semi Design 语义变量，随明暗主题自动切换
 * - 遵循 prefers-reduced-motion，开启减弱动态效果时仅绘制静态构图
 */
export function LoginGameServerCanvas({ theme, className }: LoginGameServerCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const stage = canvas?.parentElement ?? null;
    if (canvas === null || stage === null) {
      return;
    }
    const ctx = canvas.getContext('2d');
    if (ctx === null) {
      return;
    }

    const palette = resolveFusionPalette(stage, theme);
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    let scene: FusionScene = createFusionScene(stage.clientWidth || 1280, stage.clientHeight || 720);

    const syncCanvasSize = () => {
      const width = Math.max(1, stage.clientWidth);
      const height = Math.max(1, stage.clientHeight);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const prevPointer = scene.pointer;
      scene = createFusionScene(width, height);
      scene.pointer.x = prevPointer.active ? prevPointer.x : width * 0.5;
      scene.pointer.y = prevPointer.active ? prevPointer.y : height * 0.5;
      scene.pointer.smoothX = scene.pointer.x;
      scene.pointer.smoothY = scene.pointer.y;
      scene.pointer.active = prevPointer.active;
    };

    syncCanvasSize();

    // 初次进入释放一圈柔和欢迎脉冲（非减弱动态模式下）
    if (!reducedMotion) {
      scene.waves.push({
        x: scene.width * 0.5,
        y: scene.height * 0.5,
        bornAt: performance.now(),
        maxRadius: Math.min(Math.max(scene.width, scene.height) * 0.48, 480),
        speed: 0.24,
        theme: 'fusion',
      });
    }

    const toStageCoords = (clientX: number, clientY: number) => {
      const rect = stage.getBoundingClientRect();
      return { x: clientX - rect.left, y: clientY - rect.top };
    };

    const onPointerMove = (event: PointerEvent) => {
      const { x, y } = toStageCoords(event.clientX, event.clientY);
      scene.pointer.x = x;
      scene.pointer.y = y;
      scene.pointer.active = true;
    };

    const onPointerDown = (event: PointerEvent) => {
      const { x, y } = toStageCoords(event.clientX, event.clientY);
      scene.pointer.x = x;
      scene.pointer.y = y;
      scene.pointer.active = true;

      // 点击登录表单、按钮、链接或弹出菜单时不触发背景爆炸波纹，避免干扰输入
      if (
        event.target instanceof Element &&
        event.target.closest('[data-login-surface="true"], button, input, a, [role="menu"]') !== null
      ) {
        return;
      }
      triggerStageInteraction(scene, x, y, performance.now(), reducedMotion);
    };

    const onPointerLeave = () => {
      scene.pointer.active = false;
    };

    const onResize = () => {
      syncCanvasSize();
      if (reducedMotion) {
        renderFusionScene(ctx, scene, palette, performance.now());
      }
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointerleave', onPointerLeave, { passive: true });
    window.addEventListener('resize', onResize, { passive: true });

    if (reducedMotion) {
      renderFusionScene(ctx, scene, palette, performance.now());
      return () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerdown', onPointerDown);
        window.removeEventListener('pointerleave', onPointerLeave);
        window.removeEventListener('resize', onResize);
      };
    }

    let frame = 0;
    let lastTime = performance.now();

    const tick = (now: number) => {
      const dt = (now - lastTime) * 0.001;
      lastTime = now;
      if (!document.hidden) {
        stepFusionScene(scene, dt, now, false);
        renderFusionScene(ctx, scene, palette, now);
      }
      frame = window.requestAnimationFrame(tick);
    };

    frame = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerleave', onPointerLeave);
      window.removeEventListener('resize', onResize);
    };
  }, [theme]);

  return <canvas ref={canvasRef} className={className} aria-hidden="true" />;
}
