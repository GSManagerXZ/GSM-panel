import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_EVENT_POLICY,
  eventKindLabel,
  eventOutcomeMeta,
  hasEventChanges,
  normalizeEventPolicy,
  validateEventPolicy,
} from '../src/pages/instances/detail/dialogs/eventsModel.ts';

test('默认策略符合后端默认值', () => {
  assert.deepEqual(DEFAULT_EVENT_POLICY, {
    crashRestart: {
      enabled: false,
      condition: 'on_failure',
      delaySeconds: 3,
      maxRetries: 3,
      stableWindowSeconds: 60,
    },
    autoStart: { enabled: false, delaySeconds: 0 },
  });
});

test('归一化：缺省、null 与零值都退回默认，不猜测', () => {
  assert.deepEqual(normalizeEventPolicy(undefined), DEFAULT_EVENT_POLICY);
  assert.deepEqual(normalizeEventPolicy(null), DEFAULT_EVENT_POLICY);
  assert.deepEqual(normalizeEventPolicy({}), DEFAULT_EVENT_POLICY);
  // supported=false 的零值不会变成「合法且开启」的策略
  assert.equal(normalizeEventPolicy({ crashRestart: { enabled: false, delaySeconds: 0 } }).crashRestart.delaySeconds, 3);
  const partial = normalizeEventPolicy({
    crashRestart: { enabled: true, condition: 'always', delaySeconds: 30, maxRetries: 5, stableWindowSeconds: 600 },
    autoStart: { enabled: true, delaySeconds: 15 },
  });
  assert.deepEqual(partial, {
    crashRestart: { enabled: true, condition: 'always', delaySeconds: 30, maxRetries: 5, stableWindowSeconds: 600 },
    autoStart: { enabled: true, delaySeconds: 15 },
  });
  // 非安全整数字段退回默认，未知 condition 落到 on_failure
  const bad = normalizeEventPolicy({ crashRestart: { delaySeconds: Number.NaN, condition: /** @type {never} */ ('sometimes') } });
  assert.equal(bad.crashRestart.delaySeconds, 3);
  assert.equal(bad.crashRestart.condition, 'on_failure');
});

test('校验：崩溃重启延迟 1–300', () => {
  const policy = () => normalizeEventPolicy(DEFAULT_EVENT_POLICY);
  for (const value of [1, 3, 300]) {
    const draft = policy();
    draft.crashRestart.delaySeconds = value;
    assert.equal(validateEventPolicy(draft), null);
  }
  for (const value of [0, -1, 301, 3.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const draft = policy();
    draft.crashRestart.delaySeconds = value;
    assert.notEqual(validateEventPolicy(draft), null);
  }
});

test('校验：最大重试 0–20（0 表示不限）', () => {
  const draft = normalizeEventPolicy(DEFAULT_EVENT_POLICY);
  for (const value of [0, 1, 20]) {
    draft.crashRestart.maxRetries = value;
    assert.equal(validateEventPolicy(draft), null);
  }
  for (const value of [-1, 21, 2.5]) {
    draft.crashRestart.maxRetries = value;
    assert.notEqual(validateEventPolicy(draft), null);
  }
});

test('校验：稳定窗口 10–3600、自启动延迟 0–300', () => {
  const draft = normalizeEventPolicy(DEFAULT_EVENT_POLICY);
  for (const value of [10, 60, 3600]) {
    draft.crashRestart.stableWindowSeconds = value;
    assert.equal(validateEventPolicy(draft), null);
  }
  for (const value of [9, 3601]) {
    draft.crashRestart.stableWindowSeconds = value;
    assert.notEqual(validateEventPolicy(draft), null);
  }
  draft.crashRestart.stableWindowSeconds = 60;
  for (const value of [0, 1, 300]) {
    draft.autoStart.delaySeconds = value;
    assert.equal(validateEventPolicy(draft), null);
  }
  for (const value of [-1, 301, 1.5]) {
    draft.autoStart.delaySeconds = value;
    assert.notEqual(validateEventPolicy(draft), null);
  }
});

test('校验：condition 只接受 on_failure / always', () => {
  const draft = normalizeEventPolicy(DEFAULT_EVENT_POLICY);
  assert.equal(validateEventPolicy(draft), null);
  draft.crashRestart.condition = 'always';
  assert.equal(validateEventPolicy(draft), null);
  draft.crashRestart.condition = /** @type {never} */ ('weekly');
  assert.notEqual(validateEventPolicy(draft), null);
});

test('结果文案与色调映射', () => {
  assert.deepEqual(eventOutcomeMeta('restarted'), { label: '已重启', tone: 'green' });
  assert.deepEqual(eventOutcomeMeta('started'), { label: '已启动', tone: 'green' });
  assert.deepEqual(eventOutcomeMeta('circuit_open'), { label: '熔断暂停', tone: 'amber' });
  assert.deepEqual(eventOutcomeMeta('failed'), { label: '失败', tone: 'red' });
  assert.deepEqual(eventOutcomeMeta('skipped'), { label: '已跳过', tone: 'grey' });
  assert.deepEqual(eventOutcomeMeta('something_new'), { label: 'something_new', tone: 'grey' });
});

test('类型文案：已知映射，未知原样', () => {
  assert.equal(eventKindLabel('crash_restart'), '崩溃重启');
  assert.equal(eventKindLabel('auto_start'), '随 Agent 自启动');
  assert.equal(eventKindLabel('future_kind'), 'future_kind');
  assert.equal(eventKindLabel(''), '');
});

test('变更检测：逐字段比较并包含 resetCircuit', () => {
  const base = normalizeEventPolicy(DEFAULT_EVENT_POLICY);
  assert.equal(hasEventChanges(base, normalizeEventPolicy(base), false), false);
  assert.equal(hasEventChanges(base, normalizeEventPolicy(base), true), true);

  const toggled = normalizeEventPolicy(base);
  toggled.crashRestart.enabled = true;
  assert.equal(hasEventChanges(base, toggled, false), true);

  const condition = normalizeEventPolicy(base);
  condition.crashRestart.condition = 'always';
  assert.equal(hasEventChanges(base, condition, false), true);

  const delay = normalizeEventPolicy(base);
  delay.crashRestart.delaySeconds = 5;
  assert.equal(hasEventChanges(base, delay, false), true);

  const retries = normalizeEventPolicy(base);
  retries.crashRestart.maxRetries = 0;
  assert.equal(hasEventChanges(base, retries, false), true);

  const window = normalizeEventPolicy(base);
  window.crashRestart.stableWindowSeconds = 120;
  assert.equal(hasEventChanges(base, window, false), true);

  const auto = normalizeEventPolicy(base);
  auto.autoStart.enabled = true;
  assert.equal(hasEventChanges(base, auto, false), true);

  const autoDelay = normalizeEventPolicy(base);
  autoDelay.autoStart.delaySeconds = 30;
  assert.equal(hasEventChanges(base, autoDelay, false), true);
});
