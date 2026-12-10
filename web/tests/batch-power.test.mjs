import test from 'node:test';
import assert from 'node:assert/strict';
import { batchInFlight, recoveredBatch, submitPowerBatch, validBatch, validBatchTargets } from '../src/pages/instances/batchPowerModel.ts';
import { taskTypeLabel } from '../src/lib/tasks.ts';

const request = { requestId: 'batch-1', instanceIds: ['a', 'b'], action: 'stop' };
const receipt = { id: 'batch-1', action: 'stop', status: 'failed', items: [
  { instanceId: 'a', name: '甲', status: 'completed', message: '' },
  { instanceId: 'b', name: '乙', status: 'failed', message: '节点离线' },
] };

test('批量目标必须唯一且不超过 50 个', () => {
  assert.equal(validBatchTargets([]), false);
  assert.equal(validBatchTargets(['a', 'a']), false);
  assert.equal(validBatchTargets(Array.from({ length: 51 }, (_, i) => String(i))), false);
  assert.equal(validBatchTargets(Array.from({ length: 50 }, (_, i) => String(i))), true);
});

test('逐项回执须属于原批次且保留部分失败', () => {
  assert.equal(validBatch(receipt, request), true);
  assert.equal(validBatch({ ...receipt, id: 'other' }, request), false);
  assert.equal(validBatch({ ...receipt, items: [receipt.items[0], receipt.items[0]] }, request), false);
  assert.equal(validBatch({ ...receipt, items: [receipt.items[0]] }, request), false);
  assert.equal(batchInFlight('needsReview'), false);
  assert.equal(batchInFlight('running'), true);
});

test('回执丢失只查询原编号，绝不重发 POST', async () => {
  let posts = 0;
  const reads = [];
  const result = await submitPowerBatch(request, async () => { posts++; throw new Error('断线'); }, async (id) => { reads.push(id); return receipt; });
  assert.deepEqual(result, receipt);
  assert.equal(posts, 1);
  assert.deepEqual(reads, ['batch-1']);
});

test('明确拒绝不查询；回执不明后查询 404 仍是未知', async () => {
  const rejection = new Error('拒绝');
  let reads = 0;
  await assert.rejects(submitPowerBatch(request, async () => { throw rejection; }, async () => { reads++; }, (error) => error === rejection), /拒绝/);
  assert.equal(reads, 0);
  await assert.rejects(submitPowerBatch(request, async () => { throw new Error('断线'); }, async () => { reads++; throw rejection; }, (error) => error === rejection), /拒绝/);
  assert.equal(reads, 1);
});

test('按 UUID 找回时核实编号、动作与完整结果', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const instanceId = '00000000-0000-4000-8000-000000000002';
  const batch = { id, action: 'stop', status: 'needsReview', items: [{ instanceId, name: '实例', status: 'needsReview', message: '' }] };
  assert.deepEqual(recoveredBatch(id, batch)?.batch, batch);
  assert.equal(recoveredBatch('invalid', batch), null);
  assert.equal(recoveredBatch(id, { ...batch, action: 'other' }), null);
  assert.equal(recoveredBatch(id, { ...batch, items: [batch.items[0], batch.items[0]] }), null);
  assert.equal(recoveredBatch(id, { ...batch, id: instanceId }), null);
});

test('任务中心显示批量操作中文分类', () => {
  assert.equal(taskTypeLabel('instance.start.batch'), '批量开启实例');
  assert.equal(taskTypeLabel('instance.stop.batch'), '批量停止实例');
  assert.equal(taskTypeLabel('instance.restart.batch'), '批量重启实例');
  assert.equal(taskTypeLabel('instance.force-stop.batch'), '批量立即终止');
});

test('畸形回执也只查原批次，查询失败向调用方报告', async () => {
  let posts = 0;
  let reads = 0;
  await assert.rejects(submitPowerBatch(request, async () => { posts++; return {}; }, async () => { reads++; throw new Error('无法查询'); }), /无法查询/);
  assert.equal(posts, 1);
  assert.equal(reads, 1);
});
