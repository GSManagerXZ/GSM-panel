/**
 * 请求取消与超时合成测试：npm run test:abort
 * 覆盖外部取消、本地超时、清理后的行为、预取消与失败文案；无浏览器、无真实网络。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  composeRequestAbort,
  isAbortError,
  requestFailureText,
} from '../src/api/requestAbort.ts';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('外部取消：合成 signal 中止，取消与超时分开报告', () => {
  const external = new AbortController();
  const wait = composeRequestAbort(5_000, external.signal);
  assert.equal(wait.aborted(), false);
  external.abort();
  assert.equal(wait.aborted(), true);
  assert.equal(wait.cancelled(), true);
  assert.equal(wait.timedOut(), false);
  wait.clear();
});

test('本地超时：到点自行中止并标记 timedOut，不算外部取消', async () => {
  const wait = composeRequestAbort(10);
  assert.equal(wait.aborted(), false);
  await sleep(40);
  assert.equal(wait.aborted(), true);
  assert.equal(wait.timedOut(), true);
  assert.equal(wait.cancelled(), false);
  wait.clear();
});

test('清理后不再超时、也不再跟随外部取消；可重复调用', async () => {
  const external = new AbortController();
  const wait = composeRequestAbort(10, external.signal);
  wait.clear();
  wait.clear();
  await sleep(40);
  external.abort();
  assert.equal(wait.aborted(), false, 'clear 之后定时器与外部监听都已摘除');
  assert.equal(wait.timedOut(), false);
  assert.equal(wait.cancelled(), true, '外部 signal 自身的状态仍如实反映');
});

test('已取消的外部 signal：一开始就中止', () => {
  const external = new AbortController();
  external.abort();
  const wait = composeRequestAbort(5_000, external.signal);
  assert.equal(wait.aborted(), true);
  assert.equal(wait.cancelled(), true);
  assert.equal(wait.timedOut(), false);
  wait.clear();
});

test('错误判定与文案：取消、超时、连接失败分别说明', () => {
  assert.equal(isAbortError(new DOMException('x', 'AbortError')), true);
  assert.equal(isAbortError(new Error('boom')), false);
  assert.equal(isAbortError(undefined), false);

  assert.match(requestFailureText('/api/x', 'cancelled', 15_000), /已取消/);
  assert.match(requestFailureText('/api/x', 'cancelled', 15_000), /没有重发/);
  assert.match(requestFailureText('/api/x', 'timeout', 15_000), /超时（15 秒未完成读取）/);
  assert.match(requestFailureText('/api/x', 'network', 15_000), /无法连接面板后端/);
});
