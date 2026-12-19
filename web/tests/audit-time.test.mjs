/**
 * 操作审计的北京时间展示与筛选换算回归。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { beijingWallClockToIso, formatChinaTime } from '../src/lib/format.ts';

const SRC_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (...parts) => fs.readFileSync(path.join(SRC_ROOT, ...parts), 'utf8');

test('审计筛选把 DatePicker 的本地墙上字段按北京时间解释并换算为 UTC 时刻', () => {
  assert.equal(beijingWallClockToIso(new Date(2026, 11, 19, 20, 0, 0, 0)), '2026-12-19T12:00:00.000Z');
  assert.equal(beijingWallClockToIso(new Date(2027, 0, 1, 0, 0, 0, 0)), '2026-12-31T16:00:00.000Z');
  assert.equal(
    formatChinaTime(beijingWallClockToIso(new Date(2026, 11, 19, 20, 30, 45, 0))),
    '2026-12-19 20:30:45',
  );
});

test('操作审计列表、详情、筛选摘要与提示统一使用北京时间，不再显示 UTC 字段', () => {
  const table = read('components', 'AuditTable.tsx');
  const detail = read('components', 'AuditDetailModal.tsx');
  const page = read('pages', 'AuditPage.tsx');

  assert.match(table, /时间（北京时间）/);
  assert.match(table, /formatChinaTime\(record\.occurredAt\)/);
  assert.doesNotMatch(table, /formatUtc|时间（UTC）/);

  assert.match(detail, /时间（北京时间）/);
  assert.match(detail, /formatChinaTime\(request\.occurredAt\)/);
  assert.doesNotMatch(detail, /formatUtc|时间（UTC）/);

  assert.match(page, /开始 .*（含，北京时间）/);
  assert.match(page, /结束 .*（不含，北京时间）/);
  assert.match(page, /beijingWallClockToIso\(applied\.from\)/);
  assert.match(page, /beijingWallClockToIso\(applied\.to\)/);
  assert.match(page, /开始时间（北京时间，含）/);
  assert.match(page, /结束时间（北京时间，不含）/);
  assert.match(page, /列表、详情与已应用筛选摘要按北京时间显示/);
  assert.doesNotMatch(page, /formatUtc|isoFromDate|时间按浏览器本地时区选择/);
});
