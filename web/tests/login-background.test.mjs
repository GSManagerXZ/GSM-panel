/**
 * 登录背景首帧回归：rAF 时间戳可能早于同一帧创建的欢迎波纹，
 * 不能把负半径传给 Canvas arc（浏览器会抛错并终止动画循环）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFusionScene } from '../src/pages/login/sceneModel.ts';
import { renderFusionScene } from '../src/pages/login/renderers.ts';

function assertNonNegativeRadius(radius) {
  if (!Number.isFinite(radius) || radius < 0) {
    throw new RangeError(`弧线半径为负或无效：${radius}`);
  }
}

function makeContext() {
  const gradient = { addColorStop() {} };
  return {
    arc(_x, _y, radius) {
      assertNonNegativeRadius(radius);
    },
    beginPath() {},
    clearRect() {},
    closePath() {},
    createRadialGradient(_x0, _y0, r0, _x1, _y1, r1) {
      assertNonNegativeRadius(r0);
      assertNonNegativeRadius(r1);
      return gradient;
    },
    fill() {},
    fillRect() {},
    lineTo() {},
    moveTo() {},
    quadraticCurveTo() {},
    restore() {},
    rotate() {},
    save() {},
    scale() {},
    setLineDash() {},
    stroke() {},
    translate() {},
  };
}

test('登录背景：首帧时间戳早于欢迎波纹创建时间时仍可绘制', () => {
  const scene = createFusionScene(1280, 720);
  scene.waves.push({
    x: scene.width * 0.5,
    y: scene.height * 0.5,
    bornAt: 100,
    maxRadius: 480,
    speed: 0.24,
    theme: 'fusion',
  });

  assert.doesNotThrow(() => {
    renderFusionScene(
      makeContext(),
      scene,
      {
        dark: false,
        steamPrimary: { r: 0, g: 100, b: 250 },
        steamCyan: { r: 0, g: 136, b: 224 },
        mcGreen: { r: 34, g: 160, b: 92 },
        amber: { r: 224, g: 122, b: 16 },
        slate: { r: 92, g: 107, b: 128 },
        line: { r: 148, g: 163, b: 184 },
        surface: { r: 247, g: 249, b: 252 },
        ink: { r: 28, g: 34, b: 43 },
      },
      84,
    );
  });
});
