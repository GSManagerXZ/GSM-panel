import { useEffect, useRef } from 'react';
import type { ResolvedTheme } from '../theme/ThemeProvider';

/**
 * 登录页背景：鼠标跟随的点阵波纹。
 * 只画在 canvas 上，不接管任何指针事件；颜色全部取自 --semi-* 设计变量，
 * 明暗切换时重新取色，因此不使用任何硬编码色值。
 */

interface RippleWave {
  x: number;
  y: number;
  bornAt: number;
  maxRadius: number;
  strength: number;
  speed: number;
  bandWidth: number;
  hue: 'accent' | 'info';
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function parseRgb(raw: string, fallback: Rgb): Rgb {
  const text = raw.trim();
  if (text.startsWith('#')) {
    const hex = text.slice(1);
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
      };
    }
    if (hex.length === 6) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
      };
    }
  }
  const matched = text.match(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/);
  if (matched !== null) {
    return { r: Number(matched[1]), g: Number(matched[2]), b: Number(matched[3]) };
  }
  return fallback;
}

/**
 * 自定义属性在计算值里可能仍是 rgba(var(--semi-blue-5), 1) 这样的引用，
 * 因此挂一个探针元素让浏览器把它解析成真实颜色再读回。
 */
function readTokenColor(host: HTMLElement, token: string, fallback: Rgb): Rgb {
  const probe = document.createElement('span');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.color = `var(${token})`;
  probe.style.display = 'none';
  host.appendChild(probe);
  const resolved = window.getComputedStyle(probe).color;
  probe.remove();
  return parseRgb(resolved, fallback);
}

function lerp(from: number, to: number, t: number): number {
  return from + (to - from) * t;
}

export function LoginDotRippleCanvas({ theme, className }: { theme: ResolvedTheme; className?: string }) {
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

    const dark = theme === 'dark';
    const baseDot = readTokenColor(stage, '--semi-color-text-2', dark ? { r: 148, g: 163, b: 184 } : { r: 71, g: 85, b: 105 });
    const accent = readTokenColor(stage, '--semi-color-primary', dark ? { r: 59, g: 130, b: 246 } : { r: 37, g: 99, b: 235 });
    const info = readTokenColor(stage, '--semi-color-info', dark ? { r: 34, g: 211, b: 238 } : { r: 6, g: 182, b: 212 });
    const green = readTokenColor(stage, '--semi-color-success', dark ? { r: 61, g: 196, b: 121 } : { r: 31, g: 163, b: 90 });

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    let width = 0;
    let height = 0;
    let spacing = 36;

    const resize = () => {
      width = stage.clientWidth;
      height = stage.clientHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // 大屏放大点距，保证每帧的圆点数量可控
      spacing = width > 1680 ? 40 : 36;
    };
    resize();

    const pointer = {
      x: width * 0.5,
      y: height * 0.5,
      smoothX: width * 0.5,
      smoothY: height * 0.5,
      active: false,
      lastRippleX: -9999,
      lastRippleY: -9999,
      lastRippleAt: 0,
    };

    const ripples: RippleWave[] = [];

    const spawnRipple = (
      x: number,
      y: number,
      options: Partial<Pick<RippleWave, 'maxRadius' | 'strength' | 'speed' | 'bandWidth' | 'hue'>> = {},
    ) => {
      if (reducedMotion) {
        return;
      }
      ripples.push({
        x,
        y,
        bornAt: performance.now(),
        maxRadius: options.maxRadius ?? 340,
        strength: options.strength ?? 0.7,
        speed: options.speed ?? 0.22,
        bandWidth: options.bandWidth ?? 80,
        hue: options.hue ?? (ripples.length % 2 === 0 ? 'accent' : 'info'),
      });
      if (ripples.length > 5) {
        ripples.shift();
      }
    };

    // 进入时只放一圈很淡的欢迎波
    spawnRipple(width * 0.5, height * 0.5, {
      maxRadius: Math.min(Math.max(width, height) * 0.5, 520),
      strength: 0.72,
      speed: 0.2,
      bandWidth: 92,
      hue: 'accent',
    });

    const onPointerMove = (event: PointerEvent) => {
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      pointer.active = true;
      const now = performance.now();
      const distance = Math.hypot(event.clientX - pointer.lastRippleX, event.clientY - pointer.lastRippleY);
      // 拖尾要稀疏：每移动约 120px 且间隔 200ms 才补一圈
      if (distance > 120 && now - pointer.lastRippleAt > 200) {
        pointer.lastRippleX = event.clientX;
        pointer.lastRippleY = event.clientY;
        pointer.lastRippleAt = now;
        spawnRipple(event.clientX, event.clientY, {
          maxRadius: 300,
          strength: 0.66,
          speed: 0.22,
          bandWidth: 74,
        });
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      pointer.active = true;
      spawnRipple(event.clientX, event.clientY, {
        maxRadius: 460,
        strength: 1,
        speed: 0.28,
        bandWidth: 92,
        hue: 'info',
      });
    };

    const onPointerLeave = () => {
      pointer.active = false;
    };

    const onResize = () => {
      resize();
      pointer.smoothX = width * 0.5;
      pointer.smoothY = height * 0.5;
    };

    window.addEventListener('resize', onResize);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointerleave', onPointerLeave);

    // 空闲且没有波纹时，偶尔放一圈环境波纹，画面不会完全静止
    const idleTimer = window.setInterval(() => {
      if (document.hidden || reducedMotion || pointer.active || ripples.length > 0) {
        return;
      }
      spawnRipple(width * (0.3 + Math.random() * 0.4), height * (0.3 + Math.random() * 0.4), {
        maxRadius: 400,
        strength: 0.52,
        speed: 0.18,
        bandWidth: 92,
      });
    }, 5200);

    const cursorRadius = 170;
    const baseRadius = 1.5;
    const baseAlpha = dark ? 0.3 : 0.26;
    let frame = 0;

    const render = (now: number) => {
      if (!document.hidden) {
        pointer.smoothX = lerp(pointer.smoothX, pointer.x, 0.14);
        pointer.smoothY = lerp(pointer.smoothY, pointer.y, 0.14);

        ctx.clearRect(0, 0, width, height);

        for (let index = ripples.length - 1; index >= 0; index -= 1) {
          const ripple = ripples[index];
          if ((now - ripple.bornAt) * ripple.speed > ripple.maxRadius + ripple.bandWidth) {
            ripples.splice(index, 1);
          }
        }

        // 光标附近的柔光只作底衬，不抢卡片
        if (pointer.active) {
          const glow = ctx.createRadialGradient(pointer.smoothX, pointer.smoothY, 0, pointer.smoothX, pointer.smoothY, 200);
          const haloAlpha = dark ? 0.12 : 0.08;
          glow.addColorStop(0, `rgba(${accent.r}, ${accent.g}, ${accent.b}, ${haloAlpha})`);
          glow.addColorStop(0.55, `rgba(${info.r}, ${info.g}, ${info.b}, ${haloAlpha * 0.36})`);
          glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = glow;
          ctx.fillRect(0, 0, width, height);
        }

        const cols = Math.ceil(width / spacing) + 1;
        const rows = Math.ceil(height / spacing) + 1;
        const offsetX = (width - (cols - 1) * spacing) * 0.5;
        const offsetY = (height - (rows - 1) * spacing) * 0.5;
        const seconds = now * 0.001;

        for (let row = 0; row < rows; row += 1) {
          const gy = offsetY + row * spacing;
          for (let col = 0; col < cols; col += 1) {
            const gx = offsetX + col * spacing;

            const ambient = reducedMotion ? 0 : Math.sin(gx * 0.009 + gy * 0.008 - seconds * 1.15) * 0.5 + 0.5;
            let energy = ambient * 0.12;
            let infoMix = 0;
            let greenMix = 0;
            let dispX = 0;
            let dispY = 0;

            if (pointer.active) {
              const dx = gx - pointer.smoothX;
              const dy = gy - pointer.smoothY;
              const distanceSq = dx * dx + dy * dy;
              if (distanceSq < cursorRadius * cursorRadius) {
                const distance = Math.sqrt(distanceSq);
                const t = 1 - distance / cursorRadius;
                const eased = t * t * (3 - 2 * t);
                energy += eased * 0.84;
                infoMix += eased * 0.46;
                if (distance > 0.5) {
                  const push = eased * 6.2;
                  dispX += (dx / distance) * push;
                  dispY += (dy / distance) * push;
                }
              }
            }

            for (let rippleIndex = 0; rippleIndex < ripples.length; rippleIndex += 1) {
              const ripple = ripples[rippleIndex];
              const waveRadius = (now - ripple.bornAt) * ripple.speed;
              if (waveRadius > ripple.maxRadius + ripple.bandWidth) {
                continue;
              }
              const dx = gx - ripple.x;
              const dy = gy - ripple.y;
              const distance = Math.sqrt(dx * dx + dy * dy);
              const delta = Math.abs(distance - waveRadius);
              if (delta >= ripple.bandWidth) {
                continue;
              }
              const decay = Math.max(0, 1 - waveRadius / ripple.maxRadius);
              const crest = Math.cos((delta / ripple.bandWidth) * Math.PI * 0.5);
              const power = crest * crest * decay * ripple.strength;
              energy += power * 1.02;
              if (ripple.hue === 'info') {
                infoMix += power * 0.76;
              } else {
                greenMix += power * 0.3;
              }
              if (distance > 0.5) {
                const radialPush = power * 7.6;
                dispX += (dx / distance) * radialPush;
                dispY += (dy / distance) * radialPush;
              }
            }

            const clamped = Math.min(1.2, energy);
            const norm = Math.min(1, clamped);

            let r = lerp(baseDot.r, accent.r, norm);
            let g = lerp(baseDot.g, accent.g, norm);
            let b = lerp(baseDot.b, accent.b, norm);

            const infoAmount = Math.min(0.78, infoMix);
            if (infoAmount > 0.01) {
              r = lerp(r, info.r, infoAmount);
              g = lerp(g, info.g, infoAmount);
              b = lerp(b, info.b, infoAmount);
            }

            const greenAmount = Math.min(0.45, greenMix);
            if (greenAmount > 0.01) {
              r = lerp(r, green.r, greenAmount);
              g = lerp(g, green.g, greenAmount);
              b = lerp(b, green.b, greenAmount);
            }

            const alpha = Math.min(0.9, baseAlpha + norm * (dark ? 0.62 : 0.58));

            ctx.beginPath();
            ctx.arc(gx + dispX, gy + dispY, baseRadius + clamped * 1.8, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${alpha.toFixed(3)})`;
            ctx.fill();
          }
        }
      }

      frame = window.requestAnimationFrame(render);
    };

    frame = window.requestAnimationFrame(render);

    return () => {
      window.cancelAnimationFrame(frame);
      window.clearInterval(idleTimer);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerleave', onPointerLeave);
    };
  }, [theme]);

  return <canvas ref={canvasRef} className={className} aria-hidden="true" />;
}
