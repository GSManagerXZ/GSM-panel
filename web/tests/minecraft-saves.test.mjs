import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupOptions, nextRetirement, orphanHint } from '../src/pages/instances/detail/saves/model.ts';
test('仅 Java 可选热备，默认停服', () => {
  assert.equal(backupOptions('java')[0].value, 'stopped');
  assert.deepEqual(
    backupOptions('bedrock').map((x) => x.value),
    ['stopped', 'stopAndResume'],
  );
  assert.equal(backupOptions('java')[2].value, 'javaBestEffort');
});
test('备份方式尊重后端 allowedModes，旧后端缺字段时保留原有 edition 口径', () => {
  assert.deepEqual(
    backupOptions('java', ['stopped', 'stopAndResume']).map((item) => item.value),
    ['stopped', 'stopAndResume'],
  );
  assert.deepEqual(
    backupOptions('java', ['javaBestEffort', 'stopped']).map((item) => item.value),
    ['stopped', 'javaBestEffort'],
  );
  assert.deepEqual(
    backupOptions('bedrock', ['stopped', 'stopAndResume', 'javaBestEffort']).map((item) => item.value),
    ['stopped', 'stopAndResume'],
  );
  assert.deepEqual(backupOptions(undefined).map((item) => item.value), ['stopped', 'stopAndResume']);
  assert.deepEqual(backupOptions('java', []), []);
});
test('滚动提示排除导入、保护与待回收项', () => {
  const items = ['import', 'manual', 'switchGuard', 'scheduled'].map((source) => ({
    source,
    state: 'ready',
  }));
  assert.deepEqual(nextRetirement([{ state: 'retiring', source: 'manual' }, ...items], 2), [items[1]]);
});

test('孤儿存档提示列出数量与编号且不声称自动删除', () => {
  assert.equal(orphanHint([]), '');
  const hint = orphanHint(['aaa', 'bbb']);
  assert.match(hint, /2 个/);
  assert.match(hint, /aaa、bbb/);
  assert.match(hint, /需手动删除/);
});
