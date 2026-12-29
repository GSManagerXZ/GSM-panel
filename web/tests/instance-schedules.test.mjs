/**
 * 定时任务前端逻辑测试：npm run test:schedules
 * 覆盖规则表单映射、时区换算、次数与动作校验、能力判定、请求体形状与状态文案。
 * 只测纯函数；不启动浏览器、不请求后端。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_SCHEDULE_ACTIONS,
  actionDraftFromAction,
  actionFromDraft,
  actionLabel,
  actionSupport,
  actionSummary,
  actionTypesOf,
  buildCreateSchedulePayload,
  buildDeleteSchedulePayload,
  buildSchedulePayload,
  buildUpdateSchedulePayload,
  canCreateSchedule,
  dateFromString,
  daysInMonth,
  defaultTimeZone,
  delayText,
  draftFromRule,
  draftFromSchedule,
  durationText,
  emptyRuleDraft,
  formatInTimeZone,
  isPastWallClock,
  isValidDateString,
  isValidTimeZone,
  lastRunMeta,
  localDateString,
  nextRunText,
  parseTimeText,
  remainingRunsText,
  ruleFromDraft,
  rulePreviewText,
  ruleSummary,
  ruleTypeOf,
  ruleWithZone,
  runPointText,
  runStatusMeta,
  scheduleStatusMeta,
  splitSeconds,
  unsupportedActionTypes,
  validateScheduleDraft,
  weekdayLabel,
  zoneNowParts,
} from '../src/pages/instances/detail/schedules/model.ts';

const ALL_SUPPORTED = {
  actions: {
    delay: { supported: true },
    command: { supported: true },
    stop: { supported: true },
    start: { supported: true },
    restart: { supported: true },
    kill: { supported: true },
    backup: { supported: true },
  },
};

const NOW_MS = Date.parse('2026-06-01T00:00:00Z');

function draftOf(patch = {}) {
  return {
    name: '每日重启',
    rule: { ...emptyRuleDraft('Asia/Shanghai'), ...(patch.rule ?? {}) },
    unlimited: true,
    remainingRuns: undefined,
    actions: [{ type: 'delay', delayMs: 5000, text: '' }],
    ...patch,
  };
}

function contextOf(patch = {}) {
  return {
    capabilities: ALL_SUPPORTED,
    schedules: [],
    nowMs: NOW_MS,
    expired: false,
    deleting: false,
    ...patch,
  };
}

test('规则表单映射：五种判别值与后端字段名一致', () => {
  const base = emptyRuleDraft('Asia/Shanghai');

  assert.deepEqual(
    ruleFromDraft({ ...base, kind: 'interval', hours: 1, minutes: 2, seconds: 3 }),
    { type: 'interval', timeZone: 'Asia/Shanghai', intervalSeconds: 3723 },
  );

  // 每周：界面展示按周一到周日，提交时仍按后端口径 0=周日 … 6=周六
  assert.deepEqual(
    ruleFromDraft({ ...base, kind: 'weekly', weekdays: [0, 3, 1], time: { hour: 9, minute: 5, second: 7 } }),
    { type: 'weekly', timeZone: 'Asia/Shanghai', weekdays: [1, 3, 0], time: '09:05:07' },
  );

  assert.deepEqual(
    ruleFromDraft({ ...base, kind: 'date', dateMode: 'once', date: '2026-09-01', time: { hour: 8, minute: 0, second: 0 } }),
    { type: 'once', timeZone: 'Asia/Shanghai', date: '2026-09-01', time: '08:00:00' },
  );

  assert.deepEqual(
    ruleFromDraft({ ...base, kind: 'date', dateMode: 'annual', month: 2, day: 29, time: { hour: 0, minute: 0, second: 30 } }),
    { type: 'annual', timeZone: 'Asia/Shanghai', month: 2, day: 29, time: '00:00:30' },
  );

  assert.deepEqual(
    ruleFromDraft({ ...base, kind: 'cron', expression: '  */5 * * * *  ' }),
    { type: 'cron', timeZone: 'Asia/Shanghai', expression: '*/5 * * * *' },
  );

  assert.equal(ruleTypeOf({ ...base, kind: 'date', dateMode: 'annual' }), 'annual');
  assert.equal(ruleTypeOf({ ...base, kind: 'date', dateMode: 'once' }), 'once');
});

test('已在表单调过的规则能原样回填', () => {
  const interval = draftFromRule({ type: 'interval', timeZone: 'UTC', intervalSeconds: 3723 });
  assert.equal(interval.kind, 'interval');
  assert.deepEqual([interval.hours, interval.minutes, interval.seconds], [1, 2, 3]);

  const weekly = draftFromRule({ type: 'weekly', timeZone: 'UTC', weekdays: [0, 2], time: '23:59:58' });
  assert.equal(weekly.kind, 'weekly');
  assert.deepEqual(weekly.weekdays, [0, 2]);
  assert.deepEqual(weekly.time, { hour: 23, minute: 59, second: 58 });

  const once = draftFromRule({ type: 'once', timeZone: 'UTC', date: '2026-12-31', time: '10:00:00' });
  assert.equal(once.kind, 'date');
  assert.equal(once.dateMode, 'once');
  assert.equal(once.date, '2026-12-31');

  const annual = draftFromRule({ type: 'annual', timeZone: 'UTC', month: 3, day: 15, time: '06:30:00' });
  assert.equal(annual.dateMode, 'annual');
  assert.equal(annual.month, 3);
  assert.equal(annual.day, 15);

  const cron = draftFromRule({ type: 'cron', timeZone: 'Europe/Berlin', expression: '0 4 * * *' });
  assert.equal(cron.kind, 'cron');
  assert.equal(cron.timeZone, 'Europe/Berlin');
  assert.equal(cron.expression, '0 4 * * *');

  // 未知规则不猜：退回固定间隔但保留时区
  const unknown = draftFromRule({ type: 'mystery', timeZone: 'Asia/Tokyo' });
  assert.equal(unknown.kind, 'interval');
  assert.equal(unknown.timeZone, 'Asia/Tokyo');
});

test('间隔合成与时长文案', () => {
  assert.equal(rulePreviewText({ ...emptyRuleDraft('UTC'), kind: 'interval', hours: 0, minutes: 0, seconds: 2 }), '每 2 秒 · UTC');
  assert.equal(splitSeconds(3723).hours, 1);
  assert.equal(durationText(0), '0 秒');
  assert.equal(durationText(90), '1 分 30 秒');
  assert.equal(durationText(3600), '1 小时');
  assert.equal(durationText(3723), '1 小时 2 分 3 秒');
  assert.equal(delayText(800), '800 毫秒');
  assert.equal(delayText(1500), '1.5 秒');
});

test('时间与日期字段：解析严格、闰日按闰年', () => {
  assert.deepEqual(parseTimeText('09:05:07'), { hour: 9, minute: 5, second: 7 });
  assert.equal(parseTimeText('9:05:07'), null);
  assert.equal(parseTimeText('24:00:00'), null);
  assert.equal(parseTimeText(undefined), null);

  assert.equal(isValidDateString('2026-02-29'), false);
  assert.equal(isValidDateString('2028-02-29'), true);
  assert.equal(isValidDateString('2026-02-30'), false);
  assert.equal(isValidDateString('2026-13-01'), false);
  assert.equal(isValidDateString('2026-1-01'), false);

  assert.equal(daysInMonth(1), 31);
  assert.equal(daysInMonth(2), 29);
  assert.equal(daysInMonth(2, 2026), 28);
  assert.equal(daysInMonth(4), 30);

  // 本地日历日期往返不因时区偏移错一天
  const date = dateFromString('2026-09-01');
  assert.ok(date instanceof Date);
  assert.equal(localDateString(date), '2026-09-01');
  assert.equal(dateFromString('2026-02-30'), undefined);
});

test('时区：校验、墙上时间与夏令时两侧换算', () => {
  assert.equal(isValidTimeZone('Asia/Shanghai'), true);
  assert.equal(isValidTimeZone('UTC'), true);
  assert.equal(isValidTimeZone('Mars/Base'), false);
  assert.equal(isValidTimeZone(''), false);
  assert.equal(isValidTimeZone(undefined), false);
  assert.equal(defaultTimeZone(), 'Asia/Shanghai');

  const wall = zoneNowParts('Asia/Shanghai', Date.parse('2026-06-01T00:00:00Z'));
  assert.deepEqual(wall, { year: 2026, month: 6, day: 1, hour: 8, minute: 0, second: 0 });

  // 纽约 2026-03-08 02:00 起进入夏令时：06:59Z 是 01:59 EST，07:30Z 是 03:30 EDT
  assert.equal(formatInTimeZone('2026-03-08T06:59:00Z', 'America/New_York'), '2026-03-08 01:59:00');
  assert.equal(formatInTimeZone('2026-03-08T07:30:00Z', 'America/New_York'), '2026-03-08 03:30:00');
  assert.equal(formatInTimeZone('2026-03-08T07:30:00Z', 'Asia/Shanghai'), '2026-03-08 15:30:00');

  // 非法输入原样返回，不编造时间
  assert.equal(formatInTimeZone('not-a-time', 'UTC'), 'not-a-time');
  assert.equal(formatInTimeZone('', 'UTC'), '');
  assert.equal(zoneNowParts('Mars/Base', NOW_MS), null);
});

test('单次任务：过去时刻拒绝，边界按所选时区比较', () => {
  const base = emptyRuleDraft('Asia/Shanghai');
  assert.equal(isPastWallClock('2026-06-01', { hour: 7, minute: 59, second: 59 }, 'Asia/Shanghai', NOW_MS), true);
  assert.equal(isPastWallClock('2026-06-01', { hour: 8, minute: 0, second: 0 }, 'Asia/Shanghai', NOW_MS), false);
  assert.equal(isPastWallClock('2026-06-02', { hour: 0, minute: 0, second: 0 }, 'Asia/Shanghai', NOW_MS), false);
  // 同一时刻在不同时区结论不同：UTC 仍是 06-01 00:00
  assert.equal(isPastWallClock('2026-06-01', { hour: 0, minute: 0, second: 0 }, 'UTC', NOW_MS), false);
  // 时区不可信时不据此拦截
  assert.equal(isPastWallClock('2026-06-01', { hour: 0, minute: 0, second: 0 }, 'Mars/Base', NOW_MS), null);
  assert.equal(base.timeZone, 'Asia/Shanghai');

  const past = validateScheduleDraft(
    draftOf({ rule: { ...base, kind: 'date', dateMode: 'once', date: '2026-05-01', time: { hour: 8, minute: 0, second: 0 } } }),
    contextOf(),
  );
  assert.match(past.fields.date, /已经过去/);
});

test('规则校验：间隔最短 3 秒、每周至少一天、每年闰日、Cron 字段数', () => {
  const shortInterval = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'interval', hours: 0, minutes: 0, seconds: 2 } }),
    contextOf(),
  );
  assert.match(shortInterval.fields.interval, /最短 3 秒/);

  const okInterval = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'interval', hours: 0, minutes: 0, seconds: 3 } }),
    contextOf(),
  );
  assert.equal(okInterval.ok, true, JSON.stringify(okInterval.fields));

  const noWeekday = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'weekly', weekdays: [], time: { hour: 9, minute: 0, second: 0 } } }),
    contextOf(),
  );
  assert.match(noWeekday.fields.weekdays, /至少选择一个星期/);

  const badTime = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'weekly', weekdays: [1], time: { hour: 24, minute: 0, second: 0 } } }),
    contextOf(),
  );
  assert.match(badTime.fields.time, /时须为 0–23/);

  const feb30 = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'date', dateMode: 'annual', month: 2, day: 30, time: { hour: 0, minute: 0, second: 0 } } }),
    contextOf(),
  );
  assert.match(feb30.fields.monthDay, /2 月的日期须为 1–29/);

  const feb29 = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'date', dateMode: 'annual', month: 2, day: 29, time: { hour: 0, minute: 0, second: 0 } } }),
    contextOf(),
  );
  assert.equal(feb29.ok, true, JSON.stringify(feb29.fields));

  const badZone = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('Mars/Base'), kind: 'interval', hours: 0, minutes: 1, seconds: 0 } }),
    contextOf(),
  );
  assert.match(badZone.fields.timeZone, /不是有效的 IANA 时区/);

  const cronFive = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'cron', expression: '*/15 9-17 * * 1-5' } }),
    contextOf(),
  );
  assert.equal(cronFive.ok, true, JSON.stringify(cronFive.fields));

  const cronSix = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'cron', expression: '30 */5 * * * *' } }),
    contextOf(),
  );
  assert.equal(cronSix.ok, true, JSON.stringify(cronSix.fields));

  const cronSixWildcard = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'cron', expression: '* */5 * * * *' } }),
    contextOf(),
  );
  assert.match(cronSixWildcard.fields.expression, /秒位不能是 \*/);

  const cronFour = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'cron', expression: '* * * *' } }),
    contextOf(),
  );
  assert.match(cronFour.fields.expression, /5 或 6 个字段/);

  const cronEmpty = validateScheduleDraft(
    draftOf({ rule: { ...emptyRuleDraft('UTC'), kind: 'cron', expression: '  ' } }),
    contextOf(),
  );
  assert.match(cronEmpty.fields.expression, /请填写 Cron 表达式/);
});

test('次数与名称：不限次数为 null，有限次数必须正整数，重名排除自己', () => {
  const unlimited = validateScheduleDraft(draftOf({ unlimited: true }), contextOf());
  assert.equal(unlimited.ok, true, JSON.stringify(unlimited.fields));

  const zero = validateScheduleDraft(draftOf({ unlimited: false, remainingRuns: 0 }), contextOf());
  assert.match(zero.fields.remainingRuns, /正整数/);

  const okRuns = validateScheduleDraft(draftOf({ unlimited: false, remainingRuns: 3 }), contextOf());
  assert.equal(okRuns.ok, true, JSON.stringify(okRuns.fields));

  const emptyName = validateScheduleDraft(draftOf({ name: '   ' }), contextOf());
  assert.match(emptyName.fields.name, /请填写任务名称/);

  const duplicate = validateScheduleDraft(
    draftOf({ name: '备份' }),
    contextOf({ schedules: [{ id: 's-1', name: '备份' }] }),
  );
  assert.match(duplicate.fields.name, /同名/);

  // 编辑自己不算重名
  const self = validateScheduleDraft(
    draftOf({ name: '备份' }),
    contextOf({ schedules: [{ id: 's-1', name: '备份' }], selfId: 's-1' }),
  );
  assert.equal(self.ok, true, JSON.stringify(self.fields));
});

test('动作校验：1–10 步、延迟毫秒、命令单行、能力不足分新建与历史', () => {
  const none = validateScheduleDraft(draftOf({ actions: [] }), contextOf());
  assert.match(none.fields.actions, /至少需要 1 个动作/);

  const tooMany = validateScheduleDraft(
    draftOf({ actions: Array.from({ length: MAX_SCHEDULE_ACTIONS + 1 }, () => ({ type: 'stop', text: '' })) }),
    contextOf(),
  );
  assert.match(tooMany.fields.actions, new RegExp(`最多 ${MAX_SCHEDULE_ACTIONS} 个动作`));

  const ten = validateScheduleDraft(
    draftOf({ actions: Array.from({ length: MAX_SCHEDULE_ACTIONS }, () => ({ type: 'stop', text: '' })) }),
    contextOf(),
  );
  assert.equal(ten.ok, true, JSON.stringify(ten.fields));

  const emptyDelay = validateScheduleDraft(
    draftOf({ actions: [{ type: 'delay', delayMs: undefined, text: '' }] }),
    contextOf(),
  );
  assert.match(emptyDelay.fields['action.0.delay'], /非负整数毫秒/);

  const negativeDelay = validateScheduleDraft(
    draftOf({ actions: [{ type: 'delay', delayMs: -1, text: '' }] }),
    contextOf(),
  );
  assert.match(negativeDelay.fields['action.0.delay'], /非负整数毫秒/);

  const zeroDelay = validateScheduleDraft(
    draftOf({ actions: [{ type: 'delay', delayMs: 0, text: '' }] }),
    contextOf(),
  );
  assert.equal(zeroDelay.ok, true, JSON.stringify(zeroDelay.fields));

  const emptyCommand = validateScheduleDraft(
    draftOf({ actions: [{ type: 'command', text: '  ' }] }),
    contextOf(),
  );
  assert.match(emptyCommand.fields['action.0.text'], /请填写要发送的命令/);

  const multiline = validateScheduleDraft(
    draftOf({ actions: [{ type: 'command', text: 'say hi\nsay bye' }] }),
    contextOf(),
  );
  assert.match(multiline.fields['action.0.text'], /只支持单行/);

  const noKillCapability = {
    actions: {
      ...ALL_SUPPORTED.actions,
      kill: { supported: false, reason: '节点插件版本较旧，缺少运行中直接终止' },
    },
  };
  const newKill = validateScheduleDraft(
    draftOf({ actions: [{ type: 'kill', text: '' }] }),
    contextOf({ capabilities: noKillCapability }),
  );
  assert.match(newKill.fields['action.0.type'], /终止实例/);
  assert.equal(newKill.ok, false);

  // 历史任务里已经存在的动作：保存允许，但要给出原因提示
  const keepKill = validateScheduleDraft(
    draftOf({ actions: [{ type: 'kill', text: '' }] }),
    contextOf({ capabilities: noKillCapability, originalActionTypes: ['kill'] }),
  );
  assert.equal(keepKill.ok, true, JSON.stringify(keepKill.fields));
  assert.equal(keepKill.warnings.length, 1);
  assert.match(keepKill.warnings[0], /运行中直接终止|版本较旧/);
});

test('能力判定：缺能力不冒充可执行，入口按配额与实例状态收口', () => {
  assert.deepEqual(actionSupport(ALL_SUPPORTED, 'stop'), { state: 'supported' });
  assert.equal(actionSupport(undefined, 'stop').state, 'unknown');
  // 能力表存在但没有该动作：节点没有声明，按不可用处理
  assert.equal(actionSupport({}, 'stop').state, 'unknown');
  assert.equal(actionSupport({ actions: {} }, 'stop').state, 'unsupported');
  assert.equal(
    actionSupport({ actions: { stop: { supported: false } } }, 'stop').reason,
    '节点声明该动作不可用',
  );
  assert.equal(
    actionSupport({ actions: { stop: { supported: false, reason: '旧 Runner' } } }, 'stop').reason,
    '旧 Runner',
  );

  const missing = unsupportedActionTypes({ actions: { delay: { supported: true } } });
  assert.deepEqual(
    missing.map((item) => item.type),
    ['command', 'stop', 'start', 'restart', 'kill', 'backup'],
  );
  assert.equal(unsupportedActionTypes(ALL_SUPPORTED).length, 0);
  assert.equal(unsupportedActionTypes(undefined).every((item) => item.unknown), true);

  const gate = (patch = {}) => ({
    count: 0,
    maxActive: 8,
    capabilities: ALL_SUPPORTED,
    expired: false,
    deleting: false,
    ...patch,
  });
  assert.equal(canCreateSchedule(gate()).allowed, true);
  assert.match(canCreateSchedule(gate({ count: 8 })).reason, /上限（8 个）/);
  assert.match(canCreateSchedule(gate({ expired: true })).reason, /已到期/);
  assert.match(canCreateSchedule(gate({ deleting: true })).reason, /删除流程/);
  assert.match(canCreateSchedule(gate({ capabilities: undefined })).reason, /动作能力/);
  assert.match(
    canCreateSchedule(gate({ capabilities: { actions: { delay: { supported: false } } } })).reason,
    /没有声明可执行的定时动作/,
  );

  // 能力未知时阻断保存，但名称与规则照常报错，便于逐项修正
  const blocked = validateScheduleDraft(
    draftOf({ name: '' }),
    contextOf({ capabilities: undefined }),
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.blocked, /动作能力/);
  assert.match(blocked.fields.name, /请填写任务名称/);

  const expiredDraft = validateScheduleDraft(draftOf(), contextOf({ expired: true }));
  assert.match(expiredDraft.blocked, /已到期/);
  const deletingDraft = validateScheduleDraft(draftOf(), contextOf({ deleting: true }));
  assert.match(deletingDraft.blocked, /删除流程/);
});

test('请求体：新建带请求号，编辑带版本，删除只带版本', () => {
  const draft = draftOf({
    name: '  每日重启  ',
    rule: { ...emptyRuleDraft('Asia/Shanghai'), kind: 'weekly', weekdays: [0, 1], time: { hour: 9, minute: 0, second: 0 } },
    unlimited: false,
    remainingRuns: 5,
    actions: [
      { type: 'command', text: 'say restart', text2: 'ignored' },
      { type: 'delay', delayMs: 5000, text: '' },
      { type: 'restart', text: '' },
    ],
  });

  const payload = buildSchedulePayload(draft);
  assert.deepEqual(payload, {
    name: '每日重启',
    rule: { type: 'weekly', timeZone: 'Asia/Shanghai', weekdays: [1, 0], time: '09:00:00' },
    remainingRuns: 5,
    actions: [
      { type: 'command', text: 'say restart' },
      { type: 'delay', delayMs: 5000 },
      { type: 'restart' },
    ],
  });
  // 草稿里的辅助字段不能进入请求体
  assert.equal(JSON.stringify(payload).includes('ignored'), false);

  const created = buildCreateSchedulePayload(draft, 'req-1');
  assert.equal(created.requestId, 'req-1');
  assert.equal(JSON.parse(JSON.stringify(created)).requestId, 'req-1');

  const updated = buildUpdateSchedulePayload(draft, 7);
  assert.equal(updated.version, 7);
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(updated))).sort(), [
    'actions',
    'name',
    'remainingRuns',
    'rule',
    'version',
  ]);

  assert.deepEqual(buildDeleteSchedulePayload(9), { version: 9 });
  assert.equal(JSON.stringify(buildDeleteSchedulePayload(9)), '{"version":9}');

  // 不限次数必须是 null，不能省略成 undefined
  const unlimitedPayload = buildSchedulePayload(draftOf({ unlimited: true, remainingRuns: 4 }));
  assert.equal(unlimitedPayload.remainingRuns, null);
  assert.equal(JSON.stringify(unlimitedPayload).includes('remainingRuns":null'), true);
});

test('动作草稿与提交值互转，顺序保持界面顺序', () => {
  assert.deepEqual(actionFromDraft({ type: 'delay', delayMs: 0, text: '' }), { type: 'delay', delayMs: 0 });
  assert.deepEqual(actionFromDraft({ type: 'command', text: 'stop' }), { type: 'command', text: 'stop' });
  assert.deepEqual(actionFromDraft({ type: 'kill', text: '' }), { type: 'kill' });

  assert.deepEqual(actionDraftFromAction({ type: 'delay', delayMs: 1200 }), {
    type: 'delay',
    delayMs: 1200,
    text: '',
  });
  assert.deepEqual(actionDraftFromAction({ type: 'command', text: 'stop' }), {
    type: 'command',
    text: 'stop',
    delayMs: undefined,
  });
  assert.deepEqual(actionDraftFromAction({ type: 'start' }), { type: 'start', text: '' });
  // 旧数据漏了 delayMs：按 0 回显，不能变成空值让编辑无法保存
  assert.deepEqual(actionDraftFromAction({ type: 'delay' }), { type: 'delay', delayMs: 0, text: '' });
  assert.deepEqual(actionDraftFromAction({ type: 'delay', delayMs: 0 }), { type: 'delay', delayMs: 0, text: '' });

  const schedule = {
    id: 'sch-1',
    version: 3,
    name: '停止后强停',
    rule: { type: 'interval', timeZone: 'UTC', intervalSeconds: 60 },
    remainingRuns: null,
    actions: [{ type: 'stop' }, { type: 'delay', delayMs: 30000 }, { type: 'kill' }],
    status: 'active',
  };
  const draft = draftFromSchedule(schedule);
  assert.equal(draft.unlimited, true);
  assert.deepEqual(
    draft.actions.map((action) => action.type),
    ['stop', 'delay', 'kill'],
  );
  assert.deepEqual(actionTypesOf(schedule.actions), ['stop', 'delay', 'kill']);
});

test('列表文案：规则摘要、下次执行、剩余次数与最近结果', () => {
  assert.equal(ruleSummary({ type: 'interval', timeZone: 'UTC', intervalSeconds: 90 }), '每 1 分 30 秒');
  assert.equal(
    ruleSummary({ type: 'weekly', timeZone: 'UTC', weekdays: [1, 3], time: '09:00:00' }),
    '每周一、周三 09:00:00',
  );
  assert.equal(
    ruleSummary({ type: 'weekly', timeZone: 'UTC', weekdays: [0, 1, 2, 3, 4, 5, 6], time: '09:00:00' }),
    '每天 09:00:00',
  );
  assert.equal(ruleSummary({ type: 'once', timeZone: 'UTC', date: '2026-09-01', time: '08:00:00' }), '仅在 2026-09-01 08:00:00');
  assert.equal(ruleSummary({ type: 'annual', timeZone: 'UTC', month: 2, day: 29, time: '00:00:00' }), '每年 2 月 29 日 00:00:00');
  assert.equal(ruleSummary({ type: 'cron', timeZone: 'UTC', expression: '*/5 * * * *' }), 'Cron */5 * * * *');
  assert.match(ruleWithZone({ type: 'cron', timeZone: 'Asia/Shanghai', expression: '0 4 * * *' }), /· Asia\/Shanghai$/);
  assert.equal(ruleSummary(undefined), '未知触发规则');
  assert.match(ruleSummary({ type: 'mystery' }), /未知触发规则（mystery）/);

  assert.equal(remainingRunsText(null), '不限次数');
  assert.equal(remainingRunsText(3), '剩余 3 次');
  assert.equal(remainingRunsText(0), '已无剩余次数');
  assert.equal(remainingRunsText(0, 'exhausted'), '已用尽');
  assert.equal(remainingRunsText(undefined), '不限次数');

  const base = {
    id: 's-1',
    version: 1,
    name: '任务',
    rule: { type: 'interval', timeZone: 'Asia/Shanghai', intervalSeconds: 60 },
    remainingRuns: 2,
    actions: [{ type: 'stop' }],
    status: 'active',
  };
  assert.equal(
    nextRunText({ ...base, nextRunAt: '2026-06-01T00:00:00Z' }),
    '2026-06-01 08:00:00（Asia/Shanghai）',
  );
  assert.equal(nextRunText({ ...base, nextRunAt: null }), '没有下一时点');
  assert.equal(nextRunText({ ...base, nextRunAt: '2026-06-01T00:00:00Z', status: 'exhausted' }), '已用尽，不再执行');

  const none = lastRunMeta({ ...base, lastRun: null });
  assert.equal(none.has, false);
  assert.equal(none.label, '还没有执行记录');

  const done = lastRunMeta({
    ...base,
    lastRun: { status: 'completed', finishedAt: '2026-06-01T00:01:00Z', message: '全部动作完成' },
  });
  assert.equal(done.has, true);
  assert.equal(done.label, '已完成');
  assert.equal(done.tone, 'green');
  assert.equal(done.time, '2026-06-01 08:01:00');
  assert.equal(done.message, '全部动作完成');

  const reviewing = lastRunMeta({ ...base, lastRun: { status: 'needsReview', scheduledAt: '2026-06-01T00:00:00Z' } });
  assert.equal(reviewing.label, '待核查');
  assert.equal(reviewing.tone, 'amber');
  assert.equal(reviewing.time, '2026-06-01 08:00:00');

  const unknown = lastRunMeta({ ...base, lastRun: { status: 'weird' } });
  assert.equal(unknown.label, 'weird');
  assert.equal(unknown.tone, 'grey');
  assert.equal(unknown.time, '');
});

test('状态与文案：任务、执行、动作', () => {
  assert.deepEqual(scheduleStatusMeta('active'), { status: 'active', label: '已启用', tone: 'green' });
  assert.equal(scheduleStatusMeta('paused').label, '已暂停');
  assert.equal(scheduleStatusMeta('paused').tone, 'amber');
  assert.equal(scheduleStatusMeta('exhausted').label, '已用尽');
  assert.equal(scheduleStatusMeta('weird').label, 'weird');
  assert.equal(scheduleStatusMeta('weird').tone, 'grey');
  assert.equal(scheduleStatusMeta(undefined).label, '状态未知');

  assert.equal(runStatusMeta('pending').label, '等待开始');
  assert.equal(runStatusMeta('running').tone, 'amber');
  assert.equal(runStatusMeta('waiting').tone, 'amber');
  assert.equal(runStatusMeta('needsReview').tone, 'amber');
  assert.equal(runStatusMeta('completed').tone, 'green');
  assert.equal(runStatusMeta('failed').tone, 'red');
  assert.equal(runStatusMeta('skipped').tone, 'grey');
  assert.equal(runStatusMeta('weird').label, 'weird');

  assert.equal(actionLabel('delay'), '延迟');
  assert.equal(actionLabel('kill'), '终止实例');
  assert.equal(actionLabel('mystery'), 'mystery');
  assert.equal(actionLabel('backup'), '备份存档');
  assert.equal(actionLabel('backup', true), '备份游戏');
  assert.equal(actionSummary({ type: 'delay', delayMs: 5000 }), '延迟 5 秒');
  // 零延迟由服务端显式返回 0；旧数据缺字段也按 0 毫秒回显
  assert.equal(actionSummary({ type: 'delay', delayMs: 0 }), '延迟 0 毫秒');
  assert.equal(actionSummary({ type: 'delay' }), '延迟 0 毫秒');
  assert.equal(delayText(0), '0 毫秒');
  assert.equal(delayText(undefined), '0 毫秒');
  assert.equal(delayText(-1), '—');
  assert.equal(actionSummary({ type: 'command', text: 'stop' }), '发送命令「stop」');
  assert.match(actionSummary({ type: 'command', text: 'x'.repeat(60) }), /…」$/);
  assert.equal(actionSummary({ type: 'restart' }), '重启实例');
  assert.equal(actionSummary({ type: 'backup', mode: 'stopped' }, true), '备份游戏 · 仅停服');

  assert.equal(weekdayLabel(0), '周日');
  assert.equal(weekdayLabel(6), '周六');

  assert.equal(rulePreviewText({ ...emptyRuleDraft('Asia/Shanghai'), kind: 'weekly', weekdays: [] }), '每周规则未填写完整');
  assert.equal(rulePreviewText({ ...emptyRuleDraft('Asia/Shanghai'), kind: 'cron', expression: ' ' }), 'Cron 表达式未填写');
  assert.equal(
    rulePreviewText({ ...emptyRuleDraft('Asia/Shanghai'), kind: 'interval', hours: 0, minutes: 1, seconds: 30 }),
    '每 1 分 30 秒 · Asia/Shanghai',
  );
});

test('跳过记录：离线、忙碌与错过的跳过会记录，合并跨度按区间显示', () => {
  const zone = 'Asia/Shanghai';
  const merged = {
    status: 'skipped',
    scheduledAt: '2026-06-01T00:00:00Z',
    finishedAt: '2026-06-01T06:00:00Z',
    message: '离线期间错过的时点已合并记录',
  };
  assert.deepEqual(runPointText(merged, zone), {
    text: '2026-06-01 08:00:00 ～ 2026-06-01 14:00:00',
    span: true,
  });
  // 只有一个时刻的跳过仍显示单点
  assert.deepEqual(runPointText({ status: 'skipped', scheduledAt: '2026-06-01T00:00:00Z' }, zone), {
    text: '2026-06-01 08:00:00',
    span: false,
  });
  // 起止相同（同一时点）不算跨度
  assert.deepEqual(
    runPointText({ status: 'skipped', scheduledAt: '2026-06-01T00:00:00Z', finishedAt: '2026-06-01T00:00:00Z' }, zone),
    { text: '2026-06-01 08:00:00', span: false },
  );
  // 非跳过状态即使计划与结束不同，也按单点（结束时刻）展示，不冒充跳过区间
  assert.deepEqual(
    runPointText(
      { status: 'completed', scheduledAt: '2026-06-01T00:00:00Z', finishedAt: '2026-06-01T00:00:30Z' },
      zone,
    ),
    { text: '2026-06-01 08:00:30', span: false },
  );
  assert.deepEqual(runPointText(null, zone), { text: '', span: false });
  assert.deepEqual(runPointText(undefined, zone), { text: '', span: false });

  const base = {
    id: 's-1',
    version: 1,
    name: '任务',
    rule: { type: 'interval', timeZone: zone, intervalSeconds: 60 },
    remainingRuns: 2,
    actions: [{ type: 'stop' }],
    status: 'active',
  };
  const last = lastRunMeta({ ...base, lastRun: merged });
  assert.equal(last.label, '已跳过');
  assert.equal(last.tone, 'grey');
  assert.equal(last.span, true);
  assert.match(last.time, /～/);
  assert.equal(last.message, '离线期间错过的时点已合并记录');
  assert.equal(lastRunMeta({ ...base, lastRun: null }).span, false);
  assert.equal(lastRunMeta({ ...base, lastRun: { status: 'skipped', scheduledAt: '2026-06-01T00:00:00Z' } }).span, false);
});

test('旧数据兼容：缺 delayMs 的零延迟步骤仍可回显、校验并原样提交 0', () => {
  const legacy = {
    id: 's-legacy',
    version: 4,
    name: '旧任务',
    rule: { type: 'interval', timeZone: 'UTC', intervalSeconds: 60 },
    remainingRuns: 1,
    actions: [{ type: 'delay' }, { type: 'stop' }],
    status: 'active',
  };
  const draft = draftFromSchedule(legacy);
  assert.equal(draft.actions[0].delayMs, 0);
  const validation = validateScheduleDraft(draft, contextOf());
  assert.equal(validation.ok, true, JSON.stringify(validation.fields));
  assert.equal(buildSchedulePayload(draft).actions[0].delayMs, 0);
  assert.equal(JSON.stringify(buildSchedulePayload(draft).actions[0]), '{"type":"delay","delayMs":0}');
  // 服务端零延迟显式返回 0 时不丢
  const explicitZero = { ...legacy, actions: [{ type: 'delay', delayMs: 0 }, { type: 'stop' }] };
  assert.equal(draftFromSchedule(explicitZero).actions[0].delayMs, 0);
  assert.equal(buildSchedulePayload(draftFromSchedule(explicitZero)).actions[0].delayMs, 0);
});

test('定时备份回显与缺省停服',()=>{
 assert.deepEqual(actionFromDraft({type:'backup',text:''}),{type:'backup',mode:'stopped'});
 const hot={type:'backup',mode:'javaBestEffort'};
 assert.deepEqual(actionFromDraft(actionDraftFromAction(hot)),hot);
  assert.match(actionSummary(hot),/可能不一致/);
});

test('定时备份方式按 allowedModes 校验，通用实例不接受热备模式', () => {
  const backupDraft = draftOf({ actions: [{ type: 'backup', mode: 'stopped', text: '' }] });
  const allowed = {
    actions: {
      ...ALL_SUPPORTED.actions,
      backup: { supported: true, allowedModes: ['stopped', 'stopAndResume'] },
    },
  };
  assert.equal(validateScheduleDraft(backupDraft, contextOf({ capabilities: allowed })).ok, true);
  const hotDraft = draftOf({ actions: [{ type: 'backup', mode: 'javaBestEffort', text: '' }] });
  const invalid = validateScheduleDraft(hotDraft, contextOf({ capabilities: allowed }));
  assert.equal(invalid.ok, false);
  assert.match(invalid.fields['action.0.mode'], /不允许该备份方式/);
  const legacy = validateScheduleDraft(hotDraft, contextOf());
  assert.equal(legacy.ok, true);
});
