/**
 * 普通进程只读日志的纯逻辑测试：npm run test:logs
 * 覆盖分页契约解析、按流的跨块 UTF-8、序号去重、控制序列剥离、限长缓冲与状态文案。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  appendLogPage,
  createLogBuffer,
  describeLogs,
  logErrorText,
  logText,
  logsQueryString,
  parseLogPage,
  readableLogText,
  LOG_TEXT_LIMIT,
} from '../src/pages/instances/detail/logs/model.ts';

function base64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

function base64Text(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** 一页日志的默认形状：enabled、游标与分页标志都能按用例覆盖 */
function pageOf(chunks, patch = {}) {
  return {
    enabled: true,
    complete: false,
    nextAfterSequence: '100',
    gap: false,
    hasMore: false,
    unavailable: false,
    droppedChunks: '0',
    chunks,
    ...patch,
  };
}

test('日志分页契约：字段严格校验，runId 可省略，droppedChunks 缺失按 0', () => {
  const full = {
    runId: 'r-1',
    enabled: true,
    complete: false,
    nextAfterSequence: '9',
    gap: true,
    hasMore: true,
    unavailable: false,
    droppedChunks: '2',
    chunks: [
      { sequence: '8', stream: 'stdout', dataBase64: 'aGk=' },
      { sequence: '9', stream: 'stderr', dataBase64: 'aGk=' },
    ],
  };
  assert.deepEqual(parseLogPage(full), full);

  // 空 runId 等于没有代次
  assert.equal('runId' in parseLogPage({ ...full, runId: '' }), false);

  // droppedChunks 缺失不影响已读内容
  const { droppedChunks: _ignored, ...withoutDropped } = full;
  assert.equal(parseLogPage(withoutDropped).droppedChunks, '0');

  // 缺布尔位、序号非法、流未知、chunks 不是数组都整页拒绝
  for (const broken of [
    { ...full, enabled: undefined },
    { ...full, hasMore: 'yes' },
    { ...full, nextAfterSequence: '' },
    { ...full, nextAfterSequence: 9 },
    { ...full, chunks: {} },
    { ...full, chunks: [{ sequence: 8, stream: 'stdout', dataBase64: '' }] },
    { ...full, chunks: [{ sequence: '8', stream: 'stderr2', dataBase64: '' }] },
    { ...full, chunks: [{ sequence: '8', stream: 'stdout' }] },
    { ...full, runId: 5 },
  ]) {
    assert.equal(parseLogPage(broken), null, JSON.stringify(broken).slice(0, 80));
  }
  assert.equal(parseLogPage(null), null);
  assert.equal(parseLogPage('not json'), null);
});

test('日志缓冲：按流各自跨块解码，stdout/stderr 互不串字节，按序号去重', () => {
  const buffer = createLogBuffer();
  const text = Buffer.from('中文日志', 'utf8');
  appendLogPage(
    buffer,
    pageOf([{ sequence: '1', stream: 'stdout', dataBase64: base64(text.subarray(0, 4)) }]),
  );
  assert.equal(logText(buffer), '中', '被切开的第二个字符先不显示，等后续块');

  appendLogPage(
    buffer,
    pageOf([{ sequence: '2', stream: 'stdout', dataBase64: base64(text.subarray(4)) }]),
  );
  assert.equal(logText(buffer), '中文日志');
  assert.equal(buffer.lastSequence, '2');

  // 两条流各有自己的解码状态：stderr 的半截字符不会污染 stdout，也不会互相等待
  const mixed = createLogBuffer();
  const stderrText = Buffer.from('错误', 'utf8');
  appendLogPage(
    mixed,
    pageOf([{ sequence: '1', stream: 'stderr', dataBase64: base64(stderrText.subarray(0, 2)) }]),
  );
  appendLogPage(mixed, pageOf([{ sequence: '2', stream: 'stdout', dataBase64: base64Text('OK\n') }]));
  appendLogPage(
    mixed,
    pageOf([{ sequence: '3', stream: 'stderr', dataBase64: base64(stderrText.subarray(2)) }]),
  );
  assert.equal(logText(mixed), 'OK\n错误', '按到达顺序合并，两条流分别解码');

  // 重复回放的块不再显示
  appendLogPage(mixed, pageOf([{ sequence: '3', stream: 'stderr', dataBase64: base64Text('重复') }]));
  assert.equal(logText(mixed), 'OK\n错误');
  assert.equal(mixed.skippedChunks, 1);

  // 非法 Base64 的块跳过，但不阻断后续序号
  const broken = createLogBuffer();
  appendLogPage(broken, pageOf([{ sequence: '1', stream: 'stdout', dataBase64: '!!!' }]));
  assert.equal(broken.skippedChunks, 1);
  appendLogPage(broken, pageOf([{ sequence: '2', stream: 'stdout', dataBase64: base64Text('后续') }]));
  assert.equal(logText(broken), '后续');
});

test('日志只按纯文本：颜色等控制序列与不可见控制字符剥离，CRLF 归一', () => {
  assert.equal(readableLogText('\u001b[31mred\u001b[0m\r\nnext'), 'red\nnext');
  assert.equal(readableLogText('a\rb'), 'ab', '单独回车不换成换行');
  assert.equal(readableLogText('bell\u0007tab\tend'), 'belltab\tend');
  assert.equal(readableLogText('\u001b[1;32mok\u001b[0m'), 'ok');
  // 未闭合的 OSC 只去掉转义引导，剩余部分按普通文本显示，不吞掉后续日志
  assert.equal(readableLogText('\u001b]0;title'), '0;title');
  // HTML 不解释：原样保留为文本，由渲染端转义
  assert.equal(readableLogText('<b>x</b>'), '<b>x</b>');
});

test('日志缓冲限长：超出上限丢最早的段并记账，不无限占内存', () => {
  const buffer = createLogBuffer();
  appendLogPage(
    buffer,
    pageOf([{ sequence: '1', stream: 'stdout', dataBase64: base64Text('0123456789') }]),
    6,
  );
  assert.equal(logText(buffer), '', '单段就超限时整段丢弃，不截断半行');
  assert.equal(buffer.droppedChars, 10);

  appendLogPage(buffer, pageOf([{ sequence: '2', stream: 'stdout', dataBase64: base64Text('abc') }]), 6);
  assert.equal(logText(buffer), 'abc');

  appendLogPage(buffer, pageOf([{ sequence: '3', stream: 'stdout', dataBase64: base64Text('defg') }]), 6);
  assert.equal(logText(buffer), 'defg', '只保留最近的段');
  assert.equal(buffer.droppedChars, 13);
  assert.equal(LOG_TEXT_LIMIT, 200_000, '默认上限按浏览器内存取整，不随用例变化');
});

test('日志收尾：代次日志结束时收尾解码，残缺尾部按替换字符显示而不是静默消失', () => {
  const buffer = createLogBuffer();
  const text = Buffer.from('尾部', 'utf8');
  // 只给到「尾」+ 「部」的首字节：第二个字符不完整
  appendLogPage(buffer, pageOf([{ sequence: '1', stream: 'stdout', dataBase64: base64(text.subarray(0, 4)) }]));
  assert.equal(logText(buffer), '尾');

  // 还有后续页时不收尾，半截字节继续等
  appendLogPage(buffer, pageOf([], { complete: true, hasMore: true, nextAfterSequence: '1' }));
  assert.equal(logText(buffer), '尾');

  // 最后一页（complete 且没有下一页）：收尾解码，把残缺字节显示为替换字符
  appendLogPage(buffer, pageOf([], { complete: true, hasMore: false, nextAfterSequence: '1' }));
  assert.equal(logText(buffer), '尾\uFFFD');
});

test('日志状态：首次读取、未记录、无代次、空输出、跟随与末尾分别有口径', () => {
  const base = {
    ready: true,
    error: null,
    runId: 'r-1',
    enabled: true,
    complete: false,
    hasMore: false,
    segments: 1,
    live: true,
  };
  assert.equal(describeLogs({ ...base, ready: false }).phase, 'loading');
  assert.equal(describeLogs({ ...base, error: '读取失败' }).phase, 'error');
  assert.equal(describeLogs({ ...base, runId: undefined }).phase, 'noRun', '没有代次优先于未记录');
  assert.equal(describeLogs({ ...base, enabled: false }).phase, 'notRecorded');
  assert.equal(describeLogs({ ...base, hasMore: true, live: false }).phase, 'following');
  assert.match(describeLogs({ ...base, hasMore: true, live: false }).headline, /补读/);
  assert.equal(describeLogs({ ...base, segments: 0 }).phase, 'following');
  assert.match(describeLogs({ ...base, segments: 0 }).headline, /等待输出/);
  assert.equal(describeLogs({ ...base, segments: 0, live: false }).phase, 'empty');
  assert.equal(describeLogs(base).phase, 'following');

  const ended = describeLogs({ ...base, live: false, complete: true });
  assert.equal(ended.phase, 'ended');
  assert.match(ended.note, /保留最后读取到的内容/);
  assert.match(describeLogs({ ...base, live: false, complete: false }).note, /仍在写/);
});

test('日志错误文案：登录/权限、代次不存在、节点暂不可读、网络与未知状态分开说', () => {
  assert.match(logErrorText(401, ''), /登录状态已失效/);
  assert.match(logErrorText(403, '无权访问'), /没有这个实例的日志权限/);
  assert.match(logErrorText(404, ''), /指定的运行代次不存在/);
  assert.match(logErrorText(503, ''), /暂不能读取日志/);
  assert.match(logErrorText(0, ''), /无法连接面板后端/);
  assert.match(logErrorText(undefined, ''), /无法连接面板后端/);
  assert.match(logErrorText(500, '内部错误'), /HTTP 500（内部错误）/);
  assert.match(logErrorText(500, ''), /不会重放任何操作/);
});

test('日志查询串：首次不带参数，之后固定代次并原样传十进制游标', () => {
  assert.equal(logsQueryString(), '');
  assert.equal(logsQueryString({ runId: '', afterSeq: '' }), '');
  assert.equal(logsQueryString({ afterSeq: '0' }), '?afterSeq=0', '游标 0 是有效值，不能省略');
  assert.equal(
    logsQueryString({ runId: '9f1c2f3a-7a1b-4c3d-8e5f-0a1b2c3d4e5f', afterSeq: '18446744073709551615' }),
    '?runId=9f1c2f3a-7a1b-4c3d-8e5f-0a1b2c3d4e5f&afterSeq=18446744073709551615',
    'uint64 游标按字符串原样传递，不转 number',
  );
});

test('真实契约：日志分页与查询参数和 api/openapi.json 一致', () => {
  const openapi = JSON.parse(readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'));
  const get = openapi.paths['/api/v1/instances/{id}/logs'].get;
  assert.deepEqual(
    get.parameters.map((parameter) => parameter.name).sort(),
    ['afterSeq', 'runId'],
    '只接受代次与游标两个查询参数',
  );
  assert.equal(
    get.parameters.find((parameter) => parameter.name === 'afterSeq').schema.pattern,
    '^[0-9]{1,20}$',
    '游标是无符号十进制字符串，与解析器一致',
  );

  const page = openapi.components.schemas.InstanceLogPage;
  assert.deepEqual([...page.required].sort(), [
    'chunks',
    'complete',
    'droppedChunks',
    'enabled',
    'gap',
    'hasMore',
    'nextAfterSequence',
    'unavailable',
  ]);
  assert.equal(page.properties.runId.type, 'string');
  assert.equal(page.properties.nextAfterSequence.pattern, '^[0-9]{1,20}$');
  assert.equal(page.properties.droppedChunks.pattern, '^[0-9]{1,20}$');

  const chunk = openapi.components.schemas.InstanceLogChunk;
  assert.deepEqual([...chunk.required].sort(), ['dataBase64', 'sequence', 'stream']);
  assert.deepEqual(chunk.properties.stream.enum, ['stdout', 'stderr']);

  // 手写解析的字段集合与 openapi 必填项一一对应；可选 runId 未返回时不出现
  const parsed = parseLogPage({
    enabled: true,
    complete: false,
    nextAfterSequence: '0',
    gap: false,
    hasMore: false,
    unavailable: false,
    droppedChunks: '0',
    chunks: [],
  });
  assert.deepEqual(Object.keys(parsed).sort(), [...page.required].sort());
});
