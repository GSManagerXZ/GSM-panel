/**
 * 内置 AI 助手前端纯逻辑与源码约定测试：
 * node --test tests/assistant.test.mjs
 *
 * 覆盖：HTTP/HTTPS 地址预检（含本机与内网）、按账号配置校验与密钥保留规则、turn 响应运行时校验、
 * 输入/单选/多选的提交与跳过、高风险审批不接受跳过与聊天文本、审批派发后封存且失败不解锁、
 * 自动续发不设上限、临时失败延迟重试、手动停止后保留记录并直接发送新消息（abandonPending）、
 * 受理竞争 409 回填草稿与迟到旧驱动隔离、同轮工具进度聚合、请求体精确形状、
 * 对话记录跟随真实底部（近底公式、内容不压缩、内容/可视区双路观察、向上阅读不强拉）、
 * 不写浏览器存储与不注入 HTML 的源码约定。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ASSISTANT_PROTOCOLS,
  DEFAULT_RETRY_MESSAGE,
  DEFAULT_REQUEST_URLS,
  applyProtocolChange,
  buildContinueRequest,
  buildInteractionRequest,
  buildMessageRequest,
  canResetConversation,
  canSendMessage,
  canStopConversation,
  conversationReducer,
  draftFromSettings,
  initialConversationState,
  isApprovalReady,
  isAssistantBusyConflict,
  isConnectionChanged,
  isInteractionLocked,
  isRetryResponse,
  isTaskWaitResponse,
  historyDetailToEntries,
  normalizeHistoryDetail,
  normalizeHistoryList,
  normalizeSettingsView,
  normalizeTaskWait,
  normalizeTurnResponse,
  planAfterResponse,
  reconcileAfterHistoryDelete,
  requiresApiKey,
  retryDisplayText,
  retryWaitPhrase,
  resolveInteractionSubmission,
  runAssistantTurn,
  taskPhaseLabel,
  toolProgressView,
  toolStatusView,
  toolWaitingMode,
  validateRequestUrl,
  validateSettingsDraft,
  waitForRetry,
} from '../src/assistant/model.ts';
import { parseAssistantMarkdown } from '../src/assistant/markdown.ts';
import { TRANSCRIPT_BOTTOM_TOLERANCE, isTranscriptAtBottom } from '../src/assistant/scrollFollow.ts';
import { sanitizeToolName, sanitizeToolTitle, toolActivityTitle, toolDisplayName } from '../src/assistant/toolLabels.ts';

const SAVED_BASE = {
  configured: true,
  protocol: 'openai',
  requestUrl: DEFAULT_REQUEST_URLS.openai,
  model: 'gpt-x',
  hasApiKey: true,
  mcpReady: true,
};

function draftOf(overrides = {}) {
  return {
    protocol: 'openai',
    requestUrl: DEFAULT_REQUEST_URLS.openai,
    model: 'gpt-x',
    apiKey: '',
    ...overrides,
  };
}

function riskOf(overrides = {}) {
  return {
    id: 'i-1',
    kind: 'risk',
    prompt: '申请重启实例',
    target: '实例 生存服（节点 node-a / 实例 inst-1）',
    operation: '重启',
    consequence: '中断在线玩家，重启期间无法连接',
    ...overrides,
  };
}

function taskWaitOf(overrides = {}) {
  return {
    title: '部署 Minecraft Java 服务端 生存服',
    requestId: '1c4d4a52-9e3b-4f60-9d8a-2b6e5c7f1a34',
    phase: 'running',
    progress: '正在下载 · 126599424 / 221611465 字节',
    pollAfterMs: 5000,
    ...overrides,
  };
}

/** 进入“交互待处理、非忙碌”状态 */
function withInteraction(interaction) {
  let state = initialConversationState();
  state = conversationReducer(state, { type: 'message', text: '处理一下' });
  state = conversationReducer(state, {
    type: 'response',
    response: { conversationId: 'c1', messages: ['请处理下面的交互'], interaction },
    awaitingContinue: false,
  });
  return conversationReducer(state, { type: 'finish' });
}

// ---------------------------------------------------------------------------
// 请求地址预检
// ---------------------------------------------------------------------------

test('请求地址预检：接受 HTTP 与 HTTPS 完整地址（含路径与端口）', () => {
  assert.equal(validateRequestUrl('https://api.openai.com/v1/chat/completions'), null);
  assert.equal(validateRequestUrl('  https://api.anthropic.com/v1/messages  '), null);
  assert.equal(validateRequestUrl('https://gateway.example.com:8443/openai/v1/chat/completions'), null);
  assert.equal(validateRequestUrl('https://8.8.8.8/v1/chat/completions'), null);
  assert.equal(validateRequestUrl('https://[2606:4700:4700::1111]/v1/messages'), null);
  assert.equal(validateRequestUrl('https://172.32.0.1/v1'), null);
  assert.equal(validateRequestUrl('https://100.128.0.1/v1'), null);
  assert.equal(validateRequestUrl('http://api.openai.com/v1/chat/completions'), null);
  assert.equal(validateRequestUrl('http://localhost:11434/v1/chat/completions'), null);
  assert.equal(validateRequestUrl('http://127.0.0.1:11434/v1/chat/completions'), null);
  assert.equal(validateRequestUrl('http://192.168.1.20:8080/v1/messages'), null);
  assert.equal(validateRequestUrl('http://10.0.0.5/v1'), null);
  assert.equal(validateRequestUrl('http://[::1]:8000/v1/chat'), null);
  assert.equal(validateRequestUrl('https://nas.home.arpa/v1'), null);
});

test('请求地址预检：拒绝非 HTTP(S)、相对地址、空白字符、查询参数/片段、非 ASCII 与内嵌凭据', () => {
  const rejected = [
    '',
    '   ',
    'ftp://api.openai.com/v1',
    'file:///v1/chat/completions',
    '/v1/chat/completions',
    'api.openai.com/v1',
    'not a url',
    'https://user:pass@api.openai.com/v1/chat/completions',
    'https://user@api.openai.com/v1/chat/completions',
    'https://api.openai.com/v1 /chat/completions',
    'https://api.openai.com/v1/chat\ncompletions',
    // 后端只接受无查询参数、无片段、ASCII/Punycode 主机名的完整地址，前端先给出同样的提示
    'https://gateway.example.com/v1/chat/completions?api-version=2024-10-21',
    'https://gateway.example.com/v1/chat/completions#frag',
    'https://例子.测试/v1/chat/completions',
    'https://api.openai.com/v1/chat/completions\u0000',
  ];
  for (const url of rejected) {
    assert.notEqual(validateRequestUrl(url), null, `应拒绝：${JSON.stringify(url)}`);
  }
});

test('请求地址预检：拒绝非法主机名与 IP 字面量', () => {
  const hosts = [
    'api.openai.com.',
    'bad_label.example.com',
    '-bad.example.com',
    'api..example.com',
    '999.999.999.999',
    '[fe80::1%25eth0]',
  ];
  for (const host of hosts) {
    assert.notEqual(validateRequestUrl(`https://${host}/v1/chat/completions`), null, `应拒绝主机：${host}`);
  }
});

// ---------------------------------------------------------------------------
// 设置草稿
// ---------------------------------------------------------------------------

test('设置草稿：首次配置必须填写密钥，保存载荷只包含契约字段并去掉首尾空白', () => {
  const fresh = validateSettingsDraft(null, {
    protocol: 'anthropic',
    requestUrl: ` ${DEFAULT_REQUEST_URLS.anthropic} `,
    model: '  claude-x  ',
    apiKey: '  sk-ant-test  ',
  });
  assert.equal(fresh.ok, true);
  assert.deepEqual(fresh.payload, {
    protocol: 'anthropic',
    requestUrl: DEFAULT_REQUEST_URLS.anthropic,
    model: 'claude-x',
    apiKey: 'sk-ant-test',
  });

  const withoutKey = validateSettingsDraft(null, draftOf({ apiKey: '   ' }));
  assert.equal(withoutKey.ok, false);
  assert.ok(withoutKey.errors.apiKey);
  assert.equal(withoutKey.errors.requestUrl, undefined);
  assert.equal(withoutKey.errors.model, undefined);
});

test('设置草稿：已保存且协议与地址未变时留空保留密钥；改动协议或地址必须重填', () => {
  assert.equal(requiresApiKey(SAVED_BASE, draftOf()), false);
  assert.equal(
    requiresApiKey(SAVED_BASE, draftOf({ requestUrl: ` ${DEFAULT_REQUEST_URLS.openai} ` })),
    false,
    '地址首尾空白不算变更',
  );
  assert.equal(isConnectionChanged(SAVED_BASE, draftOf({ requestUrl: `${DEFAULT_REQUEST_URLS.openai}/` })), true);
  assert.equal(isConnectionChanged(SAVED_BASE, draftOf({ protocol: 'anthropic' })), true);

  const keep = validateSettingsDraft(SAVED_BASE, draftOf({ model: 'gpt-y', apiKey: '' }));
  assert.equal(keep.ok, true);
  assert.equal('apiKey' in keep.payload, false, '留空时不得发送 apiKey 字段');
  assert.equal(keep.payload.model, 'gpt-y');
  assert.equal(keep.payload.requestUrl, DEFAULT_REQUEST_URLS.openai);

  const replaced = validateSettingsDraft(SAVED_BASE, draftOf({ apiKey: '  sk-new  ' }));
  assert.equal(replaced.ok, true);
  assert.equal(replaced.payload.apiKey, 'sk-new');

  const changedProtocol = validateSettingsDraft(
    SAVED_BASE,
    draftOf({ protocol: 'anthropic', requestUrl: DEFAULT_REQUEST_URLS.anthropic, apiKey: '' }),
  );
  assert.equal(changedProtocol.ok, false);
  assert.match(changedProtocol.errors.apiKey, /变更/);

  const changedUrl = validateSettingsDraft(
    SAVED_BASE,
    draftOf({ requestUrl: 'https://gateway.example.com/v1/chat/completions', apiKey: '' }),
  );
  assert.equal(changedUrl.ok, false);
  assert.match(changedUrl.errors.apiKey, /变更/);

  const noStoredKey = validateSettingsDraft({ ...SAVED_BASE, hasApiKey: false }, draftOf({ apiKey: '' }));
  assert.equal(noStoredKey.ok, false);
  assert.ok(noStoredKey.errors.apiKey);

  // 已保存过配置但模型主密钥缺失（备份缺失）且内部 MCP 接入未就绪：必须重新填写模型密钥并重新保存
  const missingBackup = { ...SAVED_BASE, hasApiKey: false, mcpReady: false };
  assert.equal(requiresApiKey(missingBackup, draftOf()), true);
  const missingBackupResult = validateSettingsDraft(missingBackup, draftOf({ apiKey: '   ' }));
  assert.equal(missingBackupResult.ok, false);
  assert.ok(missingBackupResult.errors.apiKey);
  const restored = validateSettingsDraft(missingBackup, draftOf({ apiKey: 'sk-restored' }));
  assert.equal(restored.ok, true);
  assert.equal(restored.payload.apiKey, 'sk-restored');
  assert.equal(restored.payload.protocol, missingBackup.protocol);
  assert.equal(restored.payload.requestUrl, missingBackup.requestUrl);
});

test('设置草稿：非法地址、空模型与未知协议在提交前被拦截', () => {
  const badUrl = validateSettingsDraft(
    null,
    draftOf({ requestUrl: 'ftp://api.openai.com/v1/chat/completions', apiKey: 'k' }),
  );
  assert.equal(badUrl.ok, false);
  assert.ok(badUrl.errors.requestUrl);

  const noModel = validateSettingsDraft(null, draftOf({ model: '   ', apiKey: 'k' }));
  assert.equal(noModel.ok, false);
  assert.ok(noModel.errors.model);

  const badProtocol = validateSettingsDraft(null, { ...draftOf({ apiKey: 'k' }), protocol: 'gemini' });
  assert.equal(badProtocol.ok, false);
  assert.ok(badProtocol.errors.protocol);
});

test('协议切换：默认地址随官方默认切换，自定义地址保留', () => {
  assert.deepEqual(
    ASSISTANT_PROTOCOLS.map((item) => item.value),
    ['openai', 'anthropic'],
  );
  assert.equal(DEFAULT_REQUEST_URLS.openai, 'https://api.openai.com/v1/chat/completions');
  assert.equal(DEFAULT_REQUEST_URLS.anthropic, 'https://api.anthropic.com/v1/messages');

  const switched = applyProtocolChange(draftOf(), 'anthropic');
  assert.equal(switched.protocol, 'anthropic');
  assert.equal(switched.requestUrl, DEFAULT_REQUEST_URLS.anthropic);

  const custom = draftOf({ requestUrl: 'https://gateway.example.com/v1/chat' });
  const kept = applyProtocolChange(custom, 'anthropic');
  assert.equal(kept.protocol, 'anthropic');
  assert.equal(kept.requestUrl, 'https://gateway.example.com/v1/chat');

  const fresh = draftFromSettings(null);
  assert.equal(fresh.protocol, 'openai');
  assert.equal(fresh.requestUrl, DEFAULT_REQUEST_URLS.openai);
  assert.equal(fresh.apiKey, '');

  const edited = draftFromSettings(SAVED_BASE);
  assert.equal(edited.apiKey, '', '草稿永不回填密钥');
  assert.equal(edited.requestUrl, SAVED_BASE.requestUrl);
  assert.equal(edited.model, 'gpt-x');

  const anthropicView = draftFromSettings({
    configured: false,
    protocol: 'anthropic',
    model: '',
    hasApiKey: false,
    mcpReady: false,
  });
  assert.equal(anthropicView.requestUrl, DEFAULT_REQUEST_URLS.anthropic);
});

// ---------------------------------------------------------------------------
// 响应校验
// ---------------------------------------------------------------------------

test('配置视图与 turn 响应只保留契约字段，忽略未知字段且不接收密钥字段', () => {
  const view = normalizeSettingsView({
    configured: true,
    protocol: 'anthropic',
    requestUrl: 'https://api.anthropic.com/v1/messages',
    model: 'm',
    hasApiKey: true,
    mcpReady: true,
    apiKey: 'should-not-survive',
    extra: 1,
  });
  assert.deepEqual(view, {
    configured: true,
    protocol: 'anthropic',
    requestUrl: 'https://api.anthropic.com/v1/messages',
    model: 'm',
    hasApiKey: true,
    mcpReady: true,
  });
  assert.equal('apiKey' in view, false);
  assert.deepEqual(normalizeSettingsView({ configured: false, hasApiKey: false }), {
    configured: false,
    hasApiKey: false,
    mcpReady: false,
  });
  assert.throws(() => normalizeSettingsView(null));
  assert.throws(() => normalizeSettingsView([]));

  const parsed = normalizeTurnResponse({
    conversationId: ' c1 ',
    messages: ['回执一', 2, '', '   ', '回执二'],
    continue: true,
    notice: '当步提示',
    interaction: null,
    extra: 'ignored',
  });
  assert.deepEqual(parsed, {
    conversationId: 'c1',
    messages: ['回执一', '回执二'],
    continue: true,
    notice: '当步提示',
  });

  assert.deepEqual(normalizeTurnResponse({ conversationId: 'c1', continue: false, messages: 'no' }), {
    conversationId: 'c1',
  });
  assert.deepEqual(normalizeTurnResponse({ conversationId: 'c1', continue: 'yes', notice: '   ' }), {
    conversationId: 'c1',
  });
});

test('交互响应校验：清洗选项并保留风险字段；缺编号、未知类型、缺对话编号均报错', () => {
  const select = normalizeTurnResponse({
    conversationId: 'c1',
    interaction: {
      id: 'i1',
      kind: 'select',
      prompt: '选择目标',
      options: [
        { value: 'a', label: 'A' },
        { value: '', label: '空值丢弃' },
        { value: 'b' },
        null,
        { value: 'c', label: '   ' },
      ],
      multiple: true,
    },
  }).interaction;
  assert.deepEqual(select, {
    id: 'i1',
    kind: 'select',
    prompt: '选择目标',
    options: [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'b' },
      { value: 'c', label: 'c' },
    ],
    multiple: true,
  });

  const input = normalizeTurnResponse({
    conversationId: 'c1',
    interaction: { id: 'i2', kind: 'input', prompt: '实例名称是什么？', options: [{ value: 'x', label: 'X' }] },
  }).interaction;
  assert.deepEqual(input, { id: 'i2', kind: 'input', prompt: '实例名称是什么？' });

  const risk = normalizeTurnResponse({
    conversationId: 'c1',
    interaction: {
      id: 'r1',
      kind: 'risk',
      prompt: '请重启',
      target: '生存服',
      operation: '重启',
      consequence: '中断玩家',
      options: [{ value: 'skip', label: '跳过' }],
    },
  }).interaction;
  assert.deepEqual(risk, {
    id: 'r1',
    kind: 'risk',
    prompt: '请重启',
    target: '生存服',
    operation: '重启',
    consequence: '中断玩家',
  });
  assert.equal(isApprovalReady(risk), true);

  assert.throws(() => normalizeTurnResponse({ messages: ['没有对话编号'] }), /对话编号/);
  assert.throws(() => normalizeTurnResponse('text'), /响应/);
  assert.throws(
    () => normalizeTurnResponse({ conversationId: 'c1', interaction: { id: 'i', kind: 'unknown', prompt: 'x' } }),
    /交互类型/,
  );
  assert.throws(
    () => normalizeTurnResponse({ conversationId: 'c1', interaction: { id: '', kind: 'input', prompt: 'x' } }),
    /交互缺少编号/,
  );
  assert.throws(() => normalizeTurnResponse({ conversationId: 'c1', interaction: 'skip' }), /交互格式/);
});

test('高风险审批的完整信息：编号、对象、操作、影响任一为空都不能批准', () => {
  assert.equal(isApprovalReady(riskOf()), true);
  const broken = [
    riskOf({ target: '' }),
    riskOf({ target: '   ' }),
    riskOf({ target: undefined }),
    riskOf({ operation: '  ' }),
    riskOf({ operation: undefined }),
    riskOf({ consequence: '' }),
    riskOf({ consequence: undefined }),
  ];
  for (const interaction of broken) {
    assert.equal(isApprovalReady(interaction), false);
  }
  assert.equal(isApprovalReady({ ...riskOf(), kind: 'input' }), false);
  assert.equal(
    isApprovalReady({
      id: 'r1',
      kind: 'risk',
      prompt: 'p',
      target: 't',
      operation: 'o',
      consequence: 'c',
    }),
    true,
  );
});

// ---------------------------------------------------------------------------
// 状态机
// ---------------------------------------------------------------------------

test('对话状态机：消息入队、回执与 notice 追加、提示留在记录内、忙碌时不能再发', () => {
  let state = initialConversationState();
  assert.equal(conversationReducer(state, { type: 'message', text: '   ' }), state);
  assert.equal(canSendMessage(state, true), true);
  assert.equal(canSendMessage(state, false), false, 'MCP 未就绪时不能发送');

  state = conversationReducer(state, { type: 'message', text: ' 查看实例 ' });
  assert.equal(state.busy, true);
  assert.equal(state.error, null);
  assert.deepEqual(state.entries, [{ id: 1, kind: 'user', text: '查看实例' }]);
  assert.equal(conversationReducer(state, { type: 'message', text: 'again' }), state);

  const responded = conversationReducer(state, {
    type: 'response',
    response: { conversationId: 'c1', messages: ['回执一', '回执二'], continue: true, notice: '当步提示' },
    awaitingContinue: false,
  });
  assert.equal(responded.busy, true, '自动续发期间保持忙碌，直到整轮结束');
  assert.equal(responded.conversationId, 'c1');
  assert.deepEqual(
    responded.entries.map((entry) => [entry.kind, entry.text]),
    [
      ['user', '查看实例'],
      ['assistant', '回执一'],
      ['assistant', '回执二'],
      ['notice', '当步提示'],
    ],
  );
  assert.equal(responded.interaction, null);

  let done = conversationReducer(responded, {
    type: 'response',
    response: { conversationId: 'c1', messages: ['完成'] },
    awaitingContinue: false,
  });
  done = conversationReducer(done, { type: 'finish' });
  assert.equal(done.busy, false);
  assert.equal(canSendMessage(done, true), true);
  assert.equal(done.entries.at(-1).text, '完成');
  assert.equal(conversationReducer(done, { type: 'finish' }), done, '重复 finish 不改变状态');
});

test('自动续发策略：不设次数上限，出现交互或结束才停；临时失败只规划延迟重试 continue', () => {
  // 连续 60 次 continue=true 仍应继续，不存在旧的 8 次上限或自动转等待
  for (let index = 0; index < 60; index += 1) {
    assert.deepEqual(planAfterResponse({ conversationId: 'c1', continue: true }), { kind: 'continue' });
  }
  assert.deepEqual(planAfterResponse({ conversationId: 'c1', messages: ['完毕'] }), { kind: 'done' });
  assert.deepEqual(
    planAfterResponse({ conversationId: 'c1', continue: true, interaction: riskOf() }),
    { kind: 'interaction' },
  );
  // 临时失败：服务端给 retryAfterMs 与脱敏 retryMessage，先等待再仅续发 continue:true
  assert.deepEqual(
    planAfterResponse({ conversationId: 'c1', continue: true, retryAfterMs: 5000, retryMessage: '模型服务暂时不可用，5 秒后重试。' }),
    { kind: 'retry', delayMs: 5000, message: '模型服务暂时不可用，5 秒后重试。' },
  );
  assert.deepEqual(
    planAfterResponse({ conversationId: 'c1', continue: true, retryAfterMs: 15000 }),
    { kind: 'retry', delayMs: 15000, message: DEFAULT_RETRY_MESSAGE },
  );
  assert.deepEqual(
    planAfterResponse({ conversationId: 'c1', continue: true, retryAfterMs: 0, retryMessage: '服务恢复后立即继续' }),
    { kind: 'retry', delayMs: 0, message: '服务恢复后立即继续' },
  );
  // retryAfterMs 只在 continue=true 时生效；单独出现不改变结束判定
  assert.deepEqual(planAfterResponse({ conversationId: 'c1', messages: ['完毕'], retryAfterMs: 5000 }), { kind: 'done' });
  assert.deepEqual(
    planAfterResponse({ conversationId: 'c1', continue: true, retryAfterMs: 5000, interaction: riskOf() }),
    { kind: 'interaction' },
  );

  // 手动停止只结束本轮：不再进入“等待继续处理”，保留记录并可直接在同一对话发送新消息
  let state = initialConversationState();
  state = conversationReducer(state, { type: 'message', text: '继续任务' });
  state = conversationReducer(state, {
    type: 'response',
    response: { conversationId: 'c1', continue: true },
  });
  assert.equal(state.busy, true);
  assert.equal(canStopConversation(state), true);
  state = conversationReducer(state, { type: 'stop' });
  state = conversationReducer(state, { type: 'finish' });
  assert.equal(state.busy, false);
  assert.equal(state.stopped, true);
  assert.equal(canSendMessage(state, true), true, '停止后可直接发送新消息，不再被「继续处理」占用');
  const next = conversationReducer(state, { type: 'message', text: '换个问题' });
  assert.equal(next.busy, true);
  assert.equal(next.stopped, false);
  assert.equal(next.conversationId, 'c1');
  assert.deepEqual(next.entries.map((entry) => entry.kind), ['user', 'notice', 'user']);
});

test('普通交互：输入可提交（非空）或跳过；待交互时聊天消息不能代替回复', () => {
  const input = withInteraction({ id: 'in-1', kind: 'input', prompt: '实例名称是什么？' });
  assert.equal(canResetConversation(input), true);
  assert.equal(canSendMessage(input, true), false);
  assert.equal(canSendMessage(input, false), false);
  assert.equal(conversationReducer(input, { type: 'message', text: '绕过输入' }), input);
  assert.equal(isInteractionLocked(input), false);

  assert.equal(buildInteractionRequest(input, 'submit', '   '), null);
  assert.equal(buildInteractionRequest(input, 'approve', '批准'), null, '输入交互不能批准');
  assert.equal(buildInteractionRequest(input, 'deny'), null);
  assert.equal(conversationReducer(input, { type: 'interact', action: 'submit', value: '  ' }), input);

  assert.deepEqual(buildInteractionRequest(input, 'submit', ' 生存服 '), {
    conversationId: 'c1',
    interactionId: 'in-1',
    action: 'submit',
    value: '生存服',
  });
  assert.deepEqual(buildInteractionRequest(input, 'skip'), {
    conversationId: 'c1',
    interactionId: 'in-1',
    action: 'skip',
  });

  const submitting = conversationReducer(input, { type: 'interact', action: 'submit', value: ' 生存服 ' });
  assert.equal(submitting.busy, true);
  assert.deepEqual(submitting.dispatched, { interactionId: 'in-1', action: 'submit' });
  assert.equal(isInteractionLocked(submitting), true);
  assert.equal(conversationReducer(submitting, { type: 'interact', action: 'skip' }), submitting, '派发后不能再跳过');
  assert.equal(buildInteractionRequest(submitting, 'submit', '改写'), null);

  // 失败后同样封存，只能新建对话
  const failed = conversationReducer(submitting, { type: 'fail', error: '请求被拒绝：409（状态不符）' });
  const failedIdle = conversationReducer(failed, { type: 'finish' });
  assert.equal(failedIdle.error, '请求被拒绝：409（状态不符）');
  assert.equal(isInteractionLocked(failedIdle), true);
  assert.equal(conversationReducer(failedIdle, { type: 'interact', action: 'submit', value: '重试' }), failedIdle);
  assert.equal(conversationReducer(failedIdle, { type: 'interact', action: 'skip' }), failedIdle);
  assert.equal(conversationReducer(failedIdle, { type: 'message', text: '再试' }), failedIdle);
  assert.deepEqual(conversationReducer(failedIdle, { type: 'reset' }), initialConversationState());

  // 跳过在途时同样封存
  const skipping = conversationReducer(input, { type: 'interact', action: 'skip' });
  assert.equal(skipping.busy, true);
  assert.deepEqual(skipping.dispatched, { interactionId: 'in-1', action: 'skip' });
  assert.equal(conversationReducer(skipping, { type: 'interact', action: 'submit', value: '后补' }), skipping);
});

test('单选与多选：只提交选项内的 value，多选去重保序，空选择不能提交但可跳过', () => {
  const single = withInteraction({
    id: 'sel-1',
    kind: 'select',
    prompt: '选择目标实例',
    options: [
      { value: 'a', label: '实例 A' },
      { value: 'b', label: '实例 B' },
    ],
    multiple: false,
  });
  assert.equal(buildInteractionRequest(single, 'submit', undefined, []), null);
  assert.equal(buildInteractionRequest(single, 'submit', undefined, ['不在选项内']), null);
  assert.equal(buildInteractionRequest(single, 'submit', 'a', undefined), null, 'select 只读取 selected，不读取 value');
  const ignoredValue = buildInteractionRequest(single, 'submit', 'a', ['a']);
  assert.equal('value' in ignoredValue, false);
  assert.deepEqual(ignoredValue, {
    conversationId: 'c1',
    interactionId: 'sel-1',
    action: 'submit',
    selected: ['a'],
  });
  assert.deepEqual(buildInteractionRequest(single, 'submit', undefined, ['b', 'a']), {
    conversationId: 'c1',
    interactionId: 'sel-1',
    action: 'submit',
    selected: ['b'],
  });
  assert.deepEqual(buildInteractionRequest(single, 'skip'), {
    conversationId: 'c1',
    interactionId: 'sel-1',
    action: 'skip',
  });
  assert.equal(conversationReducer(single, { type: 'interact', action: 'submit', selected: [] }), single);
  assert.equal(buildInteractionRequest(single, 'approve', undefined, ['a']), null);

  const multi = withInteraction({
    id: 'sel-2',
    kind: 'select',
    prompt: '选择要检查的项目',
    options: [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
      { value: 'c', label: 'C' },
    ],
    multiple: true,
  });
  assert.deepEqual(buildInteractionRequest(multi, 'submit', undefined, ['c', 'a', 'c', 'bad', 7]), {
    conversationId: 'c1',
    interactionId: 'sel-2',
    action: 'submit',
    selected: ['c', 'a'],
  });
  assert.equal(buildInteractionRequest(multi, 'submit', undefined, ['bad']), null);
  assert.equal(buildInteractionRequest(multi, 'skip')?.action, 'skip');

  const singleNormalized = { ...multi.interaction, multiple: false };
  assert.deepEqual(resolveInteractionSubmission(singleNormalized, 'submit', undefined, ['a', 'b']), {
    action: 'submit',
    selected: ['a'],
  });

  const empty = withInteraction({ id: 'sel-3', kind: 'select', prompt: '没有选项', options: [], multiple: true });
  assert.equal(buildInteractionRequest(empty, 'submit', undefined, ['a']), null);
  assert.equal(buildInteractionRequest(empty, 'skip')?.action, 'skip');
});

test('高风险审批：只接受批准/拒绝，聊天文字与跳过不能代替；派发即封存，失败不解锁', () => {
  const pending = withInteraction(riskOf());
  assert.equal(pending.busy, false);
  assert.equal(pending.interaction.kind, 'risk');
  assert.equal(isApprovalReady(pending.interaction), true);
  assert.equal(isInteractionLocked(pending), false);
  assert.equal(canResetConversation(pending), true, '尚未批准时可放弃待处理审批');

  // 跳过与普通提交都不是合法动作，reducer 与请求构造器双重拒绝
  for (const action of ['submit', 'skip']) {
    assert.equal(buildInteractionRequest(pending, action), null);
    assert.equal(conversationReducer(pending, { type: 'interact', action, value: '批准', selected: ['approve'] }), pending);
    assert.equal(resolveInteractionSubmission(pending.interaction, action, '批准', ['approve']), null);
  }
  assert.equal(
    conversationReducer(pending, { type: 'message', text: '我批准了，请重启吧' }),
    pending,
    '聊天文字不能代替审批',
  );
  assert.equal(canSendMessage(pending, true), false);

  assert.deepEqual(buildInteractionRequest(pending, 'approve'), {
    conversationId: 'c1',
    interactionId: 'i-1',
    action: 'approve',
  });
  assert.deepEqual(buildInteractionRequest(pending, 'deny'), {
    conversationId: 'c1',
    interactionId: 'i-1',
    action: 'deny',
  });
  assert.equal('value' in buildInteractionRequest(pending, 'approve'), false);
  assert.equal('selected' in buildInteractionRequest(pending, 'approve'), false);

  // 点击批准的同步时刻即封存
  const approving = conversationReducer(pending, { type: 'interact', action: 'approve' });
  assert.equal(approving.busy, true);
  assert.deepEqual(approving.dispatched, { interactionId: 'i-1', action: 'approve' });
  assert.equal(isInteractionLocked(approving), true);
  assert.equal(canResetConversation(approving), false, '审批在途禁止新建对话');
  assert.equal(conversationReducer(approving, { type: 'interact', action: 'approve' }), approving, '重复批准无效');
  assert.equal(conversationReducer(approving, { type: 'interact', action: 'deny' }), approving, '批准在途不能再拒绝');
  assert.equal(buildInteractionRequest(approving, 'approve'), null);

  // 请求失败/超时：封存保留，任何再次派发都被拒绝
  let failed = conversationReducer(approving, { type: 'fail', error: '请求 /api/v1/assistant/turn 超时' });
  failed = conversationReducer(failed, { type: 'finish' });
  assert.equal(failed.busy, false);
  assert.equal(failed.error, '请求 /api/v1/assistant/turn 超时');
  assert.equal(isInteractionLocked(failed), true, '失败后仍封存');
  assert.equal(canResetConversation(failed), true);
  assert.equal(conversationReducer(failed, { type: 'interact', action: 'approve' }), failed, '失败后不能重复批准');
  assert.equal(conversationReducer(failed, { type: 'interact', action: 'deny' }), failed);
  assert.equal(buildInteractionRequest(failed, 'approve'), null);
  assert.equal(buildInteractionRequest(failed, 'deny'), null);
  assert.equal(conversationReducer(failed, { type: 'message', text: '重试' }), failed, '失败态不能绕过新建对话');

  // 拒绝同样封存
  const denying = conversationReducer(pending, { type: 'interact', action: 'deny' });
  assert.equal(denying.busy, true);
  assert.deepEqual(denying.dispatched, { interactionId: 'i-1', action: 'deny' });
  const denyFailed = conversationReducer(denying, { type: 'fail', error: '网络中断' });
  assert.equal(conversationReducer(denyFailed, { type: 'interact', action: 'deny' }), denyFailed);
  assert.equal(conversationReducer(denyFailed, { type: 'interact', action: 'approve' }), denyFailed);

  // 信息不完整：不能批准，只能拒绝
  const broken = [
    riskOf({ target: '' }),
    riskOf({ target: undefined }),
    riskOf({ operation: '  ' }),
    riskOf({ consequence: undefined }),
    riskOf({ target: undefined, operation: undefined, consequence: undefined }),
  ];
  for (const interaction of broken) {
    const state = withInteraction(interaction);
    assert.equal(isApprovalReady(state.interaction), false);
    assert.equal(buildInteractionRequest(state, 'approve'), null);
    assert.equal(conversationReducer(state, { type: 'interact', action: 'approve' }), state);
    assert.equal(buildInteractionRequest(state, 'deny')?.action, 'deny');
  }

  // 成功后新交互到达：封存清除，新的交互才能操作
  const nextRound = conversationReducer(approving, {
    type: 'response',
    response: {
      conversationId: 'c1',
      messages: ['已批准', '操作已提交'],
      interaction: {
        id: 'i-2',
        kind: 'select',
        prompt: '还要继续吗',
        options: [{ value: 'y', label: '继续' }],
        multiple: false,
      },
    },
    awaitingContinue: false,
  });
  assert.equal(nextRound.busy, true);
  assert.equal(nextRound.dispatched, null);
  assert.equal(nextRound.interaction.id, 'i-2');
  assert.equal(isInteractionLocked(nextRound), false);

  // 带 interaction 的响应停下等待用户处理，不进入自动续发
  const withContinue = conversationReducer(initialConversationState(), {
    type: 'response',
    response: { conversationId: 'c1', continue: true, interaction: riskOf() },
  });
  assert.equal(withContinue.interaction.kind, 'risk');
  assert.equal(planAfterResponse({ conversationId: 'c1', continue: true, interaction: riskOf() }).kind, 'interaction');
});

test('重置与失败：reset 清空全部状态，普通失败后可重置恢复；重置打断在途消息不会阻止新对话', () => {
  let state = initialConversationState();
  state = conversationReducer(state, { type: 'message', text: '开始' });
  assert.equal(canResetConversation(state), true, '普通消息在途允许新建对话');
  let reset = conversationReducer(state, { type: 'reset' });
  assert.deepEqual(reset, initialConversationState());
  // reset 后 nextEntryId 从头计数，旧响应若被消费会带旧状态；由 Provider 代次丢弃
  reset = conversationReducer(reset, { type: 'message', text: '新的开始' });
  assert.deepEqual(reset.entries, [{ id: 1, kind: 'user', text: '新的开始' }]);

  // 普通消息失败：不再允许发消息/继续，重置后恢复
  let failed = conversationReducer(state, { type: 'fail', error: '无法连接面板后端' });
  failed = conversationReducer(failed, { type: 'finish' });
  assert.equal(failed.error, '无法连接面板后端');
  assert.equal(canSendMessage(failed, true), false);
  assert.equal(conversationReducer(failed, { type: 'message', text: '重试' }), failed);
  assert.equal(canSendMessage(conversationReducer(failed, { type: 'reset' }), true), true);
});

test('请求体构造：新对话省略 conversationId，后续消息携带；续发只带 continue', () => {
  const fresh = buildMessageRequest(null, ' 你好 ');
  assert.deepEqual(fresh, { message: '你好' });
  assert.equal('conversationId' in fresh, false);

  assert.deepEqual(buildMessageRequest('c1', '下一步'), { conversationId: 'c1', message: '下一步' });
  assert.deepEqual(buildMessageRequest('c1', '停止后的新消息', true), {
    conversationId: 'c1',
    message: '停止后的新消息',
    abandonPending: true,
  });
  assert.deepEqual(buildMessageRequest(null, '首次已停止后的新对话', true), { message: '首次已停止后的新对话' }, '没有对话编号时不带放弃字段');
  assert.deepEqual(Object.keys(buildMessageRequest('c1', '停止后的新消息', true)).sort(), [
    'abandonPending',
    'conversationId',
    'message',
  ]);
  assert.deepEqual(buildContinueRequest('c1'), { conversationId: 'c1', continue: true });
  assert.deepEqual(Object.keys(buildContinueRequest('c1')).sort(), ['continue', 'conversationId']);

  const input = withInteraction({ id: 'in-1', kind: 'input', prompt: 'p' });
  assert.deepEqual(buildInteractionRequest(input, 'skip'), {
    conversationId: 'c1',
    interactionId: 'in-1',
    action: 'skip',
  });

  const orphan = { ...input, conversationId: null };
  assert.equal(buildInteractionRequest(orphan, 'skip'), null, '缺少对话编号不能派发交互');
});

// ---------------------------------------------------------------------------
// 源码约定与样式检查
// ---------------------------------------------------------------------------

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (relativePath) => readFileSync(join(webRoot, relativePath), 'utf8');

const ASSISTANT_SOURCE_FILES = [
  'src/assistant/AssistantProvider.tsx',
  'src/assistant/AssistantDock.tsx',
  'src/assistant/AssistantChat.tsx',
  'src/assistant/AssistantMarkdown.tsx',
  'src/assistant/AssistantTranscript.tsx',
  'src/assistant/AssistantToolProgress.tsx',
  'src/assistant/AssistantTaskWait.tsx',
  'src/assistant/AssistantHistory.tsx',
  'src/assistant/AssistantInteractionCard.tsx',
  'src/assistant/AssistantRiskApproval.tsx',
  'src/assistant/AssistantSettingsForm.tsx',
  'src/assistant/context.ts',
  'src/assistant/model.ts',
  'src/assistant/markdown.ts',
  'src/assistant/toolLabels.ts',
  'src/api/assistant.ts',
];

test('源码约定：助手不写浏览器存储、不注入 HTML、不动态求值，密钥输入不回显', () => {
  const banned = ['localStorage', 'sessionStorage', 'dangerouslySetInnerHTML', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function'];
  for (const file of ASSISTANT_SOURCE_FILES) {
    const source = readSource(file);
    for (const token of banned) {
      assert.equal(source.includes(token), false, `${file} 不应包含 ${token}`);
    }
  }
  const chat = readSource('src/assistant/AssistantChat.tsx');
  const transcript = readSource('src/assistant/AssistantTranscript.tsx');
  // 用户消息与后端 notice 仍只以文本节点渲染，不借助任何 HTML 渲染入口
  assert.match(transcript, /\{entry\.text\}/);
  assert.match(transcript, /\{entry\.text\}\s*<\/p>/);
  assert.match(transcript, /<p className=\{styles\.userBubble\}>\{entry\.text\}<\/p>/);
  // 只有助手消息进入安全 Markdown 渲染
  assert.equal((transcript.match(/<AssistantMarkdown\b/g) ?? []).length, 1);
  assert.match(transcript, /<AssistantMarkdown text=\{entry\.text\} \/>/);
  assert.match(chat, /<AssistantTranscript entries=\{entries\} live=\{conversation\} onOpenInstance=\{openInstanceLink\} \/>/);

  // 项目约定：说明与警告统一经 InlineNotice（内部封装 Semi Banner），助手不直接写 Banner
  for (const file of ASSISTANT_SOURCE_FILES.filter((item) => item.endsWith('.tsx'))) {
    const source = readSource(file);
    assert.equal(/<Banner\b/.test(source), false, `${file} 不应直接使用 Banner`);
    assert.equal(/\bBanner\b/.test(source.replace(/InlineNotice/g, '')), false, `${file} 不应直接导入 Banner`);
  }
  assert.match(chat, /<InlineNotice[\s\S]*?type="warning"/);
  assert.match(readSource('src/assistant/AssistantDock.tsx'), /<InlineNotice[\s\S]*?type="danger"/);

  const form = readSource('src/assistant/AssistantSettingsForm.tsx');
  assert.match(form, /mode="password"/);
  assert.match(form, /autoComplete="new-password"/);
  assert.equal((form.match(/draft\.apiKey/g) ?? []).length, 1, '密钥值只绑定到密码输入框，不渲染为可见文本');
  assert.match(form, /<Input[\s\S]*?mode="password"[\s\S]*?value=\{draft\.apiKey\}[\s\S]*?\/>/);
  assert.equal(form.includes('{settings.hasApiKey}'), false);
  // 表单只展示 hasApiKey 布尔值与“已保存/留空保留”说明，不读取或渲染密钥值
  assert.match(form, /hasApiKey/);
  assert.match(form, /留空则保持不变/);
  // 主密钥缺失且 mcpReady=false：提示重新填写模型密钥并重新保存以重新签发内部访问密钥
  assert.match(form, /mcpReady === false/);
  assert.match(form, /重新填写模型密钥并保存配置/);
  assert.match(form, /重新签发内部访问密钥/);
});

test('源码约定：接口路径、方法与同源 cookie 走既有 requestJson', () => {
  const api = readSource('src/api/assistant.ts');
  assert.match(api, /'\/api\/v1\/assistant\/settings'/);
  assert.match(api, /'\/api\/v1\/assistant\/turn'/);
  assert.match(api, /method: 'PUT'/);
  assert.match(api, /method: 'POST'/);
  assert.match(api, /requestJson<unknown>/);
  assert.match(api, /JSON\.stringify\(input\)/);
  assert.match(api, /JSON\.stringify\(body\)/);
  assert.match(api, /silent: true/);
  const http = readSource('src/api/http.ts');
  assert.match(http, /credentials: 'same-origin'/);
  assert.match(http, /for \(const key of \['error', 'message', 'detail'\]\)/);
});

test('源码约定：助手只在已认证分支挂载，跨页不卸载，退出/切换账号重新挂载', () => {
  const app = readSource('src/App.tsx');
  const anonymousIndex = app.indexOf("state.phase === 'anonymous'");
  const authenticatedIndex = app.indexOf('state.user !== undefined');
  const providerIndex = app.indexOf('<AssistantProvider');
  assert.ok(anonymousIndex > 0, '应保留匿名分支');
  assert.ok(authenticatedIndex > 0, '应保留已认证分支');
  assert.ok(providerIndex > authenticatedIndex, 'AssistantProvider 只能在已认证分支之后渲染');
  assert.equal(app.slice(anonymousIndex, authenticatedIndex).includes('<AssistantProvider'), false, '登录前不渲染助手');
  assert.match(
    app,
    /<AssistantProvider\s+key=\{`\$\{user\.username\}:\$\{user\.role\}`\}\s+dockVisible=\{user\.assistantDockVisible !== false\}\s+onOpenInstance=\{handleOpenInstance\}\s*>/,
  );
  assert.match(app, /<AsyncTasksProvider onNavigate=\{handleNavigate\}>\s*(?:\{\/\*[\s\S]*?\*\/\}\s*)?<AssistantProvider/);
  // Provider 在 AppShell 外、路由内容之外：切换页面只替换 children，不卸载 Provider
  assert.ok(app.indexOf('<AssistantProvider') < app.indexOf('<AppShell'));
  const dock = readSource('src/assistant/AssistantDock.tsx');
  assert.equal(/user\.role|role\s*===|isAdmin/.test(dock), false, '入口不按用户组区分');
  // 标题区复用项目 DocsGuideButton，两个用户组都显式可见「使用指南」，且不受配置/加载状态影响
  assert.match(dock, /import \{ DocsGuideButton \} from '\.\.\/components\/docsGuide\/DocsGuideButton';/);
  assert.match(
    dock,
    /<DocsGuideButton\s+articleId="ai-assistant"\s+variant="text"\s+label="使用指南"\s+size="small"/,
  );
  assert.ok(
    dock.indexOf('articleId="ai-assistant"') < dock.indexOf('{showChatActions ? ('),
    '使用指南入口应位于已配置才显示的新建/设置按钮之前，任何状态下都可打开',
  );
  assert.match(dock, /aria-expanded=\{open\}/);
  assert.match(dock, /aria-label=\{open \? '收起 AI 助手' : '打开 AI 助手'\}/);
  assert.match(dock, /role="dialog"/);
  assert.match(dock, /aria-modal="false"/);
  assert.match(dock, /event\.key === 'Escape'/);
});

test('源码约定：审批区独立于聊天记录，不提供跳过；审批提交期间禁止新建对话', () => {
  const chat = readSource('src/assistant/AssistantChat.tsx');
  const risk = readSource('src/assistant/AssistantRiskApproval.tsx');
  assert.match(chat, /interaction\.kind === 'risk' \? \(\s*<AssistantRiskApproval/);
  assert.match(risk, /批准执行/);
  assert.match(risk, /拒绝/);
  assert.equal(/>\s*跳过\s*</.test(risk), false, '高风险审批区不提供跳过按钮');
  assert.equal(/onClick=\{onSkip\}/.test(risk), false);
  const riskButtons = [...risk.matchAll(/<Button[\s\S]*?<\/Button>/g)].map((match) => match[0]);
  assert.equal(riskButtons.length, 2, '审批区只有拒绝与批准执行两个按钮');
  assert.ok(riskButtons.some((button) => button.includes('拒绝')));
  assert.ok(riskButtons.some((button) => button.includes('批准执行')));
  assert.equal(risk.includes('来自模型'), false, '确认提醒来自面板后端，不得标为模型文本');
  assert.match(risk, /确认提醒/);
  assert.match(risk, /由面板后端核实/);
  assert.match(risk, /批准后，面板会重新核对权限与目标，再提交操作/);
  assert.match(risk, /受理不等于执行完成/);
  assert.match(risk, /interaction\.target/);
  assert.match(risk, /interaction\.operation/);
  assert.match(risk, /interaction\.consequence/);
  assert.match(risk, /isApprovalReady\(interaction\)/);
  assert.match(chat, /打开任务中心/);
  assert.match(chat, /新建对话/);
  const provider = readSource('src/assistant/AssistantProvider.tsx');
  assert.match(provider, /if \(inFlightRef\.current\) return;/);
  assert.match(provider, /const next = conversationReducer\(current, \{ type: 'interact', action, value, selected \}\);/);
  // 驱动循环迁到纯逻辑 runAssistantTurn：显式中止信号、等待与续发都集中在 model 内
  assert.match(provider, /await runAssistantTurn\(\{/);
  assert.match(provider, /callTurn: \(request, signal\) => assistantApi\.turn\(request, signal\)/);
  assert.match(provider, /wait: waitForRetry/);
  assert.equal(provider.includes('MAX_AUTO_CONTINUES'), false, '不再保留前端自动续步次数上限');
  assert.equal(provider.includes('autoContinues'), false, '不再累计自动续发次数');
  assert.match(provider, /if \(!settings\.mcpReady\)|canSendMessage\(conversation, settings\.mcpReady\)/);
});

test('样式约定：只用 Semi 变量、不写全局选择器与硬编码颜色，覆盖窄屏与减弱动效', () => {
  const css = readSource('src/assistant/assistant.module.css');
  const withoutGlobal = css.replace(/:global\([^)]*\)/g, '');
  assert.equal(/(^|[\s,>+~])(html|body|:root)\b/m.test(withoutGlobal), false, '不应出现全局标签选择器');
  const hardColors = withoutGlobal.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g) ?? [];
  assert.deepEqual(hardColors, [], '颜色必须来自 Semi 变量');
  assert.match(css, /var\(--semi-color-/);
  assert.match(css, /var\(--semi-shadow-elevated\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /@media \(max-width: 640px\)/);
  assert.match(css, /100dvh/);
  assert.match(css, /env\(safe-area-inset-bottom/);

  // 组件引用的每个样式类都必须在 CSS Modules 里定义
  for (const file of ASSISTANT_SOURCE_FILES) {
    const source = readSource(file);
    for (const match of source.matchAll(/styles\.([A-Za-z0-9_]+)/g)) {
      const className = match[1];
      assert.match(css, new RegExp(`\\.${className}\\b`), `${file} 引用的 .${className} 未在样式中定义`);
    }
  }
});

// ---------------------------------------------------------------------------
// 模型回复的安全 Markdown
// ---------------------------------------------------------------------------

const inlineText = (nodes) =>
  nodes
    .map((node) => {
      if (node.type === 'text' || node.type === 'inlineCode') return node.value;
      if (node.type === 'break') return '\n';
      return inlineText(node.children);
    })
    .join('');

const blockTypes = (blocks) => blocks.map((block) => block.type);

test('Markdown：紧邻中文的 **加粗** 正确解析（截图中 Minecraft Bedrock 与文件管理回归）', () => {
  const blocks = parseAssistantMarkdown(
    '我核实到这台实例是 **Minecraft Bedrock**（位于 Linux 节点，当前状态已退出 / 停止）。\n\n请到面板中打开该实例的**文件管理**页面。也可以使用 **文件管理**页面或 这是**加粗**文本。',
  );
  assert.equal(blocks.length, 2);
  const first = blocks[0];
  assert.equal(first.type, 'paragraph');
  assert.deepEqual(first.children, [
    { type: 'text', value: '我核实到这台实例是 ' },
    { type: 'strong', children: [{ type: 'text', value: 'Minecraft Bedrock' }] },
    { type: 'text', value: '（位于 Linux 节点，当前状态已退出 / 停止）。' },
  ]);
  const second = blocks[1];
  assert.equal(second.type, 'paragraph');
  assert.deepEqual(second.children, [
    { type: 'text', value: '请到面板中打开该实例的' },
    { type: 'strong', children: [{ type: 'text', value: '文件管理' }] },
    { type: 'text', value: '页面。也可以使用 ' },
    { type: 'strong', children: [{ type: 'text', value: '文件管理' }] },
    { type: 'text', value: '页面或 这是' },
    { type: 'strong', children: [{ type: 'text', value: '加粗' }] },
    { type: 'text', value: '文本。' },
  ]);
  assert.equal(parseAssistantMarkdown('   ').length, 0);
});

test('Markdown：原始 HTML 只按字面文本显示，不生成任何 HTML 节点', () => {
  const source =
    '前文 <img src="https://evil.example/x.png" onerror="alert(1)"> 后文\n\n<script>alert(1)</script>\n\n<div>\n块级 HTML\n</div>';
  const blocks = parseAssistantMarkdown(source);
  const flat = JSON.stringify(blocks);
  assert.equal(blocks.every((block) => block.type === 'paragraph'), true);
  const text = blocks.map((block) => inlineText(block.children)).join('\n');
  assert.match(text, /<img src="https:\/\/evil\.example\/x\.png" onerror="alert\(1\)">/);
  assert.match(text, /<script>alert\(1\)<\/script>/);
  assert.match(text, /<div>/);
  assert.equal(/"(type)":"(html|link|image|linkReference|imageReference)"/.test(flat), false);
  assert.equal(flat.includes('"url":'), false);
});

test('Markdown：链接只保留文字且丢弃 URL，图片不加载远程资源只保留 alt', () => {
  const blocks = parseAssistantMarkdown(
    '[点我](javascript:alert(1)) 和 [官网](https://evil.example/path) 以及 https://auto.example/x\n\n![远程图](https://evil.example/a.png) 和 ![](https://evil.example/b.png)\n\n[引用][r]\n\n[r]: https://evil.example/ref',
  );
  assert.equal(blockTypes(blocks).every((type) => type === 'paragraph'), true);
  const flat = JSON.stringify(blocks);
  assert.equal(flat.includes('javascript:'), false);
  assert.equal(flat.includes('evil.example/path'), false);
  assert.equal(flat.includes('evil.example/a.png'), false);
  assert.equal(flat.includes('evil.example/b.png'), false);
  assert.equal(flat.includes('evil.example/ref'), false);
  assert.equal(/"(type)":"(link|linkReference|image|imageReference|definition)"/.test(flat), false);
  assert.equal(inlineText(blocks[0].children), '点我 和 官网 以及 https://auto.example/x');
  assert.equal(inlineText(blocks[1].children), '[图片：远程图] 和 [图片]');
  assert.equal(inlineText(blocks[2].children), '引用');
});

test('Markdown：标题、列表、任务、表格、引用与代码块生成安全结构', () => {
  const source = [
    '## 标题',
    '',
    '使用 `npm test` 即可。',
    '',
    '- 项一',
    '- [x] 已完成',
    '- [ ] 未完成',
    '',
    '1. 第一',
    '2. 第二',
    '',
    '| 名称 | 状态 |',
    '| --- | :-: |',
    '| 生存服 | 运行中 |',
    '',
    '> 引用 **重点**',
    '',
    '```json',
    '{"a":1}',
    '```',
    '',
    '---',
  ].join('\n');
  const blocks = parseAssistantMarkdown(source);
  assert.deepEqual(blockTypes(blocks), [
    'heading',
    'paragraph',
    'list',
    'list',
    'table',
    'blockquote',
    'code',
    'thematicBreak',
  ]);
  assert.deepEqual(blocks[0], { type: 'heading', depth: 2, children: [{ type: 'text', value: '标题' }] });
  assert.deepEqual(inlineText(blocks[1].children), '使用 npm test 即可。');
  assert.equal(blocks[1].children[1].type, 'inlineCode');

  const unordered = blocks[2];
  assert.equal(unordered.ordered, false);
  assert.equal(unordered.items.length, 3);
  assert.equal(unordered.items[0].checked, undefined);
  assert.equal(unordered.items[1].checked, true);
  assert.equal(unordered.items[2].checked, false);
  assert.equal(inlineText(unordered.items[1].blocks[0].children), '已完成');

  const ordered = blocks[3];
  assert.equal(ordered.ordered, true);
  assert.equal(ordered.start, 1);
  assert.equal(ordered.items.length, 2);

  const table = blocks[4];
  assert.deepEqual(table.align, [undefined, 'center']);
  assert.equal(table.head.length, 2);
  assert.equal(inlineText(table.head[0]), '名称');
  assert.equal(table.rows.length, 1);
  assert.equal(inlineText(table.rows[0][1]), '运行中');

  const quote = blocks[5];
  assert.equal(quote.children[0].type, 'paragraph');
  assert.equal(inlineText(quote.children[0].children), '引用 重点');
  assert.equal(quote.children[0].children[1].type, 'strong');

  assert.equal(blocks[6].lang, 'json');
  assert.ok(blocks[6].value.includes('{"a":1}'));
  assert.equal(blocks[7].type, 'thematicBreak');
  // 异常深嵌套不交给标准解析器递归展开，原样安全文本呈现
  const deep = `${'>'.repeat(200)} 深层引用`;
  assert.deepEqual(parseAssistantMarkdown(deep), [
    { type: 'paragraph', children: [{ type: 'text', value: deep }] },
  ]);
});

// ---------------------------------------------------------------------------
// 工具活动、结构化实例入口与风险操作详情
// ---------------------------------------------------------------------------

test('工具展示名：已知面板工具显示中文，未收录的已注册工具回退安全纯文本，控制字符被清理', () => {
  const cases = {
    listInstances: '查询实例列表',
    getInstance: '查询实例详情',
    actOnInstancePower: '控制实例电源',
    getInstanceOperation: '查询实例操作回执',
    getInstanceLogs: '查询实例日志',
    listNodePlugins: '查询节点插件列表',
    installMinecraftMod: '安装 Minecraft 模组或插件',
    deleteMinecraftSave: '删除 Minecraft 存档',
    listUsers: '查询用户列表',
    find_panel_tools: '查找面板工具',
    ask_input: '请求补充输入',
    ask_selection: '请求选择',
    unsupported: '未支持的工具',
  };
  for (const [name, label] of Object.entries(cases)) {
    assert.equal(toolDisplayName(name), label, `工具 ${name} 应显示中文名`);
  }
  assert.equal(toolDisplayName('futurePanelTool'), 'futurePanelTool', '未收录的已注册工具名原样安全显示');
  assert.equal(toolDisplayName('  future.tool-2  '), 'future.tool-2');
  for (const inherited of ['constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(typeof toolDisplayName(inherited), 'string', `原型属性 ${inherited} 不应作为工具名标签返回`);
    assert.equal(toolDisplayName(inherited), inherited);
  }
  assert.equal(toolDisplayName('__proto__'), '未知工具');
  assert.equal(toolDisplayName('listInstances\u0007'), '查询实例列表');
  assert.equal(toolDisplayName('\u0000ev\u202eil'), '未知工具');
  assert.equal(toolDisplayName('<script>'), '未知工具');
  assert.equal(toolDisplayName(''), '未知工具');
  assert.equal(sanitizeToolName('\u0000a\u202eb\tc'), 'a b c');
  assert.ok(sanitizeToolName('a'.repeat(128)).endsWith('…'));
  assert.ok(toolDisplayName('a'.repeat(128)).length <= 8);

  // 后端可选中文标题：优先显示实际调用标题；旧数据/非法标题回退现有工具名中文标签
  assert.equal(toolActivityTitle({ name: 'getMinecraftCatalog', title: '查询 Minecraft Java 版本目录' }), '查询 Minecraft Java 版本目录');
  assert.equal(toolActivityTitle({ name: 'getMinecraftCatalog' }), '查询 Minecraft Java 版本目录');
  assert.equal(toolActivityTitle({ name: 'patchLocalGamePreset' }), '修改游戏预设分区');
  assert.equal(toolActivityTitle({ name: 'getInstanceBackupOptions' }), '查询实例备份选项');
  assert.equal(toolActivityTitle({ name: 'createInstanceBackup' }), '创建实例备份');
  assert.equal(toolActivityTitle({ name: 'recheckInstanceBackupOperation' }), '重新核对备份操作');
  assert.equal(toolActivityTitle({ name: 'futurePanelTool' }), 'futurePanelTool');
  assert.equal(toolActivityTitle({ name: 'getInstance', title: '  ' }), '查询实例详情');
  assert.equal(toolActivityTitle({ name: 'getInstance', title: '\u0000\u202e' }), '查询实例详情');
  assert.equal(toolActivityTitle({ name: 'getInstance', title: '读取实例\n状态' }), '读取实例 状态');
  assert.equal(toolActivityTitle({ name: 'getInstance', title: '<b>实例</b>' }), '<b>实例</b>', '标题只作为纯文本使用');
  assert.equal(sanitizeToolTitle(123), undefined);
  assert.equal(sanitizeToolTitle('   '), undefined);
  assert.ok(Array.from(sanitizeToolTitle('长'.repeat(200))).length <= 121);
  assert.ok(sanitizeToolTitle('长'.repeat(200)).endsWith('…'));
});

test('turn 响应校验：工具活动只保留 id/name/status 与可选纯文本 title，同 ID 后值覆盖；结构化链接只接受实例并去重', () => {
  const parsed = normalizeTurnResponse({
    conversationId: 'c1',
    tools: [
      { id: ' t1 ', name: 'getInstance', status: 'waiting', title: ' 查询实例详情 inst-1 ', arguments: '{"id":"inst-1"}' },
      { id: 't2', name: 'unsupported', status: 'error', title: '读取实例\u0000日志\u202e摘要' },
      { id: 't1', name: 'getInstance', status: 'success', title: '查询实例详情 inst-1' },
      { id: 't3', name: 'listInstances', status: 'rejected' },
      { id: 't4', name: 'getMinecraftCatalog', status: 'success', title: '查询 Minecraft Java 版本目录' },
      { id: 't5', name: 'getInstance', status: 'success', title: '   ' },
      { id: 't6', name: 'getInstance', status: 'success', title: 42 },
      { id: 'bad-status', name: 'listInstances', status: 'running' },
      { id: '', name: 'listInstances', status: 'success' },
      { id: 'bad-name', name: 'bad\nname', status: 'success' },
      null,
      'x',
    ],
    links: [
      { kind: 'instance', instanceId: ' inst-1 ', label: ' 生存服 ', nodeName: ' 节点甲 ', url: 'https://evil.example/a' },
      { kind: 'instance', instanceId: 'inst-1', label: '另一个标签', nodeName: '节点甲' },
      { kind: 'url', instanceId: 'x', label: '外部链接', href: 'https://evil.example/b' },
      { kind: 'instance', instanceId: 'inst-2', label: '   ' },
      { kind: 'instance', instanceId: '', label: '坏实例' },
      { kind: 'instance', instanceId: 'inst-3', label: '实例三', nodeName: '' },
    ],
    historyWarning: '本步结果已返回，但保存历史失败；请勿因此重复提交已确认的操作。',
  });
  assert.deepEqual(parsed.tools, [
    { id: 't1', name: 'getInstance', status: 'success', title: '查询实例详情 inst-1' },
    { id: 't2', name: 'unsupported', status: 'error', title: '读取实例 日志 摘要' },
    { id: 't3', name: 'listInstances', status: 'rejected' },
    { id: 't4', name: 'getMinecraftCatalog', status: 'success', title: '查询 Minecraft Java 版本目录' },
    { id: 't5', name: 'getInstance', status: 'success' },
    { id: 't6', name: 'getInstance', status: 'success' },
  ]);
  assert.deepEqual(parsed.links, [
    { kind: 'instance', instanceId: 'inst-1', label: '生存服', nodeName: '节点甲' },
    { kind: 'instance', instanceId: 'inst-2', label: 'inst-2' },
    { kind: 'instance', instanceId: 'inst-3', label: '实例三' },
  ]);
  assert.equal(parsed.historyWarning, '本步结果已返回，但保存历史失败；请勿因此重复提交已确认的操作。');
  assert.equal(JSON.stringify(parsed).includes('evil.example'), false);
  assert.equal(JSON.stringify(parsed).includes('arguments'), false);
  const longTitle = normalizeTurnResponse({
    conversationId: 'c1',
    tools: [{ id: 't1', name: 'getInstance', status: 'success', title: '长'.repeat(200) }],
  }).tools[0].title;
  assert.equal(Array.from(longTitle).length, 121, '过长标题截断并加省略号');
  assert.ok(longTitle.endsWith('…'));
  assert.deepEqual(
    normalizeTurnResponse({
      conversationId: 'c1',
      messages: Array.from({ length: 140 }, () => '长').join(''),
    }).messages?.[0]?.length,
    undefined,
    'messages 仍是字符串数组，不把长文本当作工具/链接结构',
  );
  assert.deepEqual(
    normalizeTurnResponse({
      conversationId: 'c1',
      tools: [],
      links: [{ kind: 'other' }],
      historyWarning: '  ',
    }),
    { conversationId: 'c1' },
  );

  // 临时失败重试字段：只认 continue=true 响应里的非负有限毫秒数；retryMessage 清洗为纯文本
  assert.deepEqual(
    normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      retryAfterMs: 5000,
      retryMessage: ' 模型服务暂时不可用\n5 秒后重试 ',
      extra: 'ignored',
    }),
    { conversationId: 'c1', continue: true, retryAfterMs: 5000, retryMessage: '模型服务暂时不可用 5 秒后重试' },
  );
  assert.deepEqual(
    normalizeTurnResponse({ conversationId: 'c1', continue: true, retryAfterMs: 15000 }),
    { conversationId: 'c1', continue: true, retryAfterMs: 15000 },
    '遵守上游更长的等待，不截成 5 秒',
  );
  assert.deepEqual(
    normalizeTurnResponse({ conversationId: 'c1', continue: true, retryAfterMs: 0, retryMessage: '立即继续' }),
    { conversationId: 'c1', continue: true, retryAfterMs: 0, retryMessage: '立即继续' },
  );
  assert.deepEqual(
    normalizeTurnResponse({ conversationId: 'c1', retryAfterMs: 5000, retryMessage: '非继续响应' }),
    { conversationId: 'c1' },
    '非 continue=true 响应里的重试字段被忽略',
  );
  for (const bad of ['5000', -1, Number.NaN, Number.POSITIVE_INFINITY, null]) {
    assert.deepEqual(
      normalizeTurnResponse({ conversationId: 'c1', continue: true, retryAfterMs: bad, retryMessage: '无效等待' }),
      { conversationId: 'c1', continue: true },
      `非法 retryAfterMs=${String(bad)} 不应驱动等待`,
    );
  }
  assert.equal(isRetryResponse({ conversationId: 'c1', continue: true, retryAfterMs: 5000 }), true);
  assert.equal(isRetryResponse({ conversationId: 'c1', continue: true }), false);
  assert.equal(isRetryResponse({ conversationId: 'c1', retryAfterMs: 5000 }), false);
});

test('taskWait 响应校验：仅随 continue=true 非交互响应生效；清洗文本、校验原编号与间隔、独立于 retry', () => {
  const rawTask = taskWaitOf();
  const parsed = normalizeTurnResponse({ conversationId: 'c1', continue: true, taskWait: rawTask });
  assert.deepEqual(parsed.taskWait, rawTask);
  assert.equal(isTaskWaitResponse(parsed), true);
  assert.equal(isRetryResponse(parsed), false, 'taskWait 不写入 retry 字段');
  assert.deepEqual(planAfterResponse(parsed), { kind: 'taskWait', delayMs: 5000, taskWait: rawTask });

  // 标题/阶段/进度只作为纯文本展示：清理控制字符与双向控制符，折叠空白并限制长度
  const cleaned = normalizeTaskWait(
    taskWaitOf({
      title: '  部署\n Minecraft \u0000 Java \u202e 服务端 ',
      phase: ' running ',
      progress: ' 正在下载\n 126599424 / 221611465 字节 ',
      pollAfterMs: 5000.6,
    }),
  );
  assert.deepEqual(cleaned, {
    title: '部署 Minecraft Java 服务端',
    requestId: rawTask.requestId,
    phase: 'running',
    progress: '正在下载 126599424 / 221611465 字节',
    pollAfterMs: 5001,
  });
  assert.equal(normalizeTaskWait(taskWaitOf({ title: '长'.repeat(200), phase: '阶'.repeat(100), progress: '进'.repeat(400) })).title.length, 161);
  assert.equal(normalizeTaskWait(taskWaitOf({ progress: '进'.repeat(400) })).progress.length, 301);
  const withoutProgress = normalizeTaskWait(taskWaitOf({ progress: ' \n ' }));
  assert.equal('progress' in withoutProgress, false, '没有可用进度时省略，不显示空进度行');
  assert.equal(normalizeTaskWait(taskWaitOf({ pollAfterMs: 0 })).pollAfterMs, 0);
  assert.equal(normalizeTaskWait(taskWaitOf({ pollAfterMs: 99_999_999_999 })).pollAfterMs, 2_147_483_647);
  assert.equal(taskPhaseLabel('pending'), '待执行');
  assert.equal(taskPhaseLabel('queued'), '待执行');
  assert.equal(taskPhaseLabel('running'), '执行中');
  assert.equal(taskPhaseLabel('savingInstance'), '正在登记实例');
  assert.equal(taskPhaseLabel('futurePhase'), 'futurePhase', '未知阶段原样显示，不猜测语义');
  assert.equal(taskPhaseLabel('constructor'), 'constructor');

  // 缺任一必填信息或非法间隔都不进入等待，避免编造任务状态或紧循环
  const invalid = [
    null,
    'task',
    taskWaitOf({ title: '   ' }),
    taskWaitOf({ title: 42 }),
    taskWaitOf({ phase: '' }),
    taskWaitOf({ requestId: '' }),
    taskWaitOf({ requestId: 'has space' }),
    taskWaitOf({ requestId: 'op\nnext' }),
    taskWaitOf({ requestId: 'a'.repeat(129) }),
    taskWaitOf({ pollAfterMs: -1 }),
    taskWaitOf({ pollAfterMs: Number.NaN }),
    taskWaitOf({ pollAfterMs: Number.POSITIVE_INFINITY }),
    taskWaitOf({ pollAfterMs: '5000' }),
    (() => {
      const task = taskWaitOf();
      delete task.pollAfterMs;
      return task;
    })(),
  ];
  for (const task of invalid) {
    assert.equal(normalizeTaskWait(task), undefined, `非法 taskWait 应被忽略：${JSON.stringify(task)}`);
  }

  // 只认 continue=true 且没有 interaction 的响应
  for (const raw of [
    { conversationId: 'c1', taskWait: rawTask },
    { conversationId: 'c1', continue: false, taskWait: rawTask },
    { conversationId: 'c1', continue: true, interaction: riskOf(), taskWait: rawTask },
  ]) {
    assert.equal('taskWait' in normalizeTurnResponse(raw), false);
  }
  const withInteraction = normalizeTurnResponse({
    conversationId: 'c1',
    continue: true,
    interaction: riskOf(),
    taskWait: rawTask,
  });
  assert.equal(isTaskWaitResponse(withInteraction), false);
  assert.deepEqual(planAfterResponse(withInteraction), { kind: 'interaction' });

  // retry 字段保持独立：可分别出现；同时出现时先遵守模型临时失败的重试间隔
  const retryOnly = normalizeTurnResponse({
    conversationId: 'c1',
    continue: true,
    retryAfterMs: 5000,
    retryMessage: '模型服务暂时不可用。',
  });
  assert.deepEqual(retryOnly, {
    conversationId: 'c1',
    continue: true,
    retryAfterMs: 5000,
    retryMessage: '模型服务暂时不可用。',
  });
  const both = normalizeTurnResponse({
    conversationId: 'c1',
    continue: true,
    retryAfterMs: 5000,
    retryMessage: '模型服务暂时不可用。',
    taskWait: rawTask,
  });
  assert.equal(both.retryAfterMs, 5000);
  assert.deepEqual(both.taskWait, rawTask);
  assert.equal(isRetryResponse(both), true);
  assert.equal(isTaskWaitResponse(both), true);
  assert.equal(planAfterResponse(both).kind, 'retry');
  assert.equal(isTaskWaitResponse({ conversationId: 'c1', continue: true }), false);
  assert.equal(isTaskWaitResponse({ conversationId: 'c1', continue: true, retryAfterMs: 5000 }), false);
});

test('对话状态机：工具紧随模型中间文字成组，同 ID 在原组原位更新，连续新调用并入当前组；链接去重且警告不改变业务结果', () => {
  let state = initialConversationState();
  state = conversationReducer(state, { type: 'message', text: '查看生存服' });
  assert.equal(state.toolEntryId, null);
  state = conversationReducer(state, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      messages: ['我先查询实例。'],
      tools: [
        { id: 't1', name: 'getInstance', status: 'waiting', title: '查询实例详情 inst-1' },
        { id: 't2', name: 'listInstances', status: 'skipped' },
      ],
      links: [{ kind: 'instance', instanceId: 'inst-1', label: '生存服', nodeName: '节点甲' }],
      continue: true,
    }),
    awaitingContinue: false,
  });
  assert.deepEqual(state.entries.map((entry) => entry.kind), ['user', 'assistant', 'tools', 'links']);
  const toolsEntryId = state.entries[2].id;
  assert.equal(toolsEntryId, 3);
  assert.equal(state.toolEntryId, toolsEntryId);
  assert.deepEqual(state.entries[2].tools, [
    { id: 't1', name: 'getInstance', status: 'waiting', title: '查询实例详情 inst-1' },
    { id: 't2', name: 'listInstances', status: 'skipped' },
  ]);
  const linksEntryId = state.entries[3].id;

  const afterUpdate = conversationReducer(state, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      tools: [
        { id: 't1', name: 'getInstance', status: 'success', title: '查询实例详情 inst-1' },
        { id: 't3', name: 'unsupported', status: 'error' },
      ],
      links: [
        { kind: 'instance', instanceId: 'inst-1', label: '生存服', nodeName: '节点甲' },
        { kind: 'instance', instanceId: 'inst-2', label: '创造服', nodeName: '节点乙' },
      ],
      messages: ['已核对实例。'],
      notice: '实例列表来自最近一次读取。',
      historyWarning: '本步结果已返回，但保存历史失败；请勿因此重复提交已确认的操作。',
    }),
    awaitingContinue: false,
  });
  assert.deepEqual(afterUpdate.entries.map((entry) => entry.kind), [
    'user',
    'assistant',
    'tools',
    'links',
    'assistant',
    'tools',
    'links',
    'notice',
    'notice',
  ]);
  assert.equal(afterUpdate.entries[2].id, toolsEntryId, '原工具组留在原位，不因续发移动');
  const secondToolsEntryId = afterUpdate.entries[5].id;
  assert.equal(afterUpdate.toolEntryId, secondToolsEntryId, '模型中间文字后的新调用另起一组并紧随文字');
  assert.notEqual(secondToolsEntryId, toolsEntryId);
  assert.deepEqual(afterUpdate.entries[2].tools, [
    { id: 't1', name: 'getInstance', status: 'success', title: '查询实例详情 inst-1' },
    { id: 't2', name: 'listInstances', status: 'skipped' },
  ]);
  assert.deepEqual(afterUpdate.entries[5].tools, [{ id: 't3', name: 'unsupported', status: 'error' }]);
  assert.equal(afterUpdate.entries[3].id, linksEntryId, '重复链接不新增入口');
  assert.deepEqual(afterUpdate.entries[3].links.map((link) => link.instanceId), ['inst-1']);
  assert.equal(afterUpdate.entries[4].text, '已核对实例。');
  assert.deepEqual(afterUpdate.entries[6].links.map((link) => link.instanceId), ['inst-2']);
  assert.equal(afterUpdate.entries[7].text, '实例列表来自最近一次读取。');
  assert.equal(afterUpdate.entries[8].text, '本步结果已返回，但保存历史失败；请勿因此重复提交已确认的操作。');
  assert.equal(afterUpdate.error, null, '归档失败不把业务结果标为失败');
  assert.equal(afterUpdate.interaction, null);
  assert.equal(afterUpdate.busy, true, '归档警告不影响继续处理状态');
  assert.equal(
    planAfterResponse(normalizeTurnResponse({ conversationId: 'c1', historyWarning: '保存历史失败', continue: true })).kind,
    'continue',
  );

  // 后续自动续发没有新的模型中间文字：新调用并入当前连续工具组，同 ID 仍在原组更新
  const continuedTurn = conversationReducer(afterUpdate, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      tools: [{ id: 't4', name: 'getInstance', status: 'success', title: '查询实例详情 inst-2' }],
      continue: true,
    }),
    awaitingContinue: false,
  });
  assert.equal(continuedTurn.toolEntryId, secondToolsEntryId);
  assert.equal(continuedTurn.entries.filter((entry) => entry.kind === 'tools').length, 2);
  assert.deepEqual(continuedTurn.entries[2].tools.map((tool) => tool.id), ['t1', 't2']);
  assert.deepEqual(continuedTurn.entries[5].tools.map((tool) => tool.id), ['t3', 't4']);
  const finished = conversationReducer(continuedTurn, { type: 'finish' });
  assert.equal(finished.error, null);
  assert.equal(canSendMessage(finished, true), true);

  // 同一对话中的下一条用户消息是新轮次：上一轮工具组保持原位置与内容，新调用另起组
  let nextTurn = conversationReducer(finished, { type: 'message', text: '再查一次' });
  assert.equal(nextTurn.toolEntryId, null);
  nextTurn = conversationReducer(nextTurn, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      tools: [{ id: 'n1', name: 'listInstances', status: 'success' }],
    }),
    awaitingContinue: false,
  });
  const toolEntries = nextTurn.entries.filter((entry) => entry.kind === 'tools');
  assert.equal(toolEntries.length, 3);
  assert.equal(toolEntries[0].id, toolsEntryId);
  assert.deepEqual(toolEntries[0].tools.map((tool) => tool.id), ['t1', 't2']);
  assert.equal(toolEntries[1].id, secondToolsEntryId);
  assert.deepEqual(toolEntries[1].tools.map((tool) => tool.id), ['t3', 't4']);
  assert.equal(toolEntries[2].id, nextTurn.toolEntryId);
  assert.deepEqual(toolEntries[2].tools, [{ id: 'n1', name: 'listInstances', status: 'success' }]);
});

test('工具组随时间线分步落位：审批与任务轮询原位更新原工具 ID、不丢进度；等待中不误提示再次批准；第二条消息保留旧组', () => {
  let state = initialConversationState();
  state = conversationReducer(state, { type: 'message', text: '部署服务端' });
  state = conversationReducer(state, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      messages: ['先读取并核对环境。'],
      tools: [{ id: 't1', name: 'getMinecraftEnvironment', status: 'success', title: '读取 Minecraft 环境' }],
      continue: true,
    }),
    awaitingContinue: false,
  });
  let groups = state.entries.filter((entry) => entry.kind === 'tools');
  assert.equal(groups.length, 1);
  const firstGroupId = groups[0].id;

  // 同一步的模型中间文字后出现新工具：新组紧随该文字，而不是回到本轮顶端
  state = conversationReducer(state, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      messages: ['环境就绪，向你申请部署。'],
      tools: [{ id: 't2', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft Java 服务端 生存服' }],
      interaction: riskOf({ id: 'risk-deploy', operation: '部署 Minecraft Java 服务端' }),
    }),
    awaitingContinue: false,
  });
  state = conversationReducer(state, { type: 'finish' });
  assert.deepEqual(state.entries.map((entry) => entry.kind), ['user', 'assistant', 'tools', 'assistant', 'tools']);
  groups = state.entries.filter((entry) => entry.kind === 'tools');
  assert.deepEqual(groups.map((entry) => entry.id), [firstGroupId, state.toolEntryId]);
  const waitingGroupId = state.toolEntryId;
  assert.equal(state.entries[4].id, waitingGroupId, '新工具组紧随中间文字');
  assert.equal(toolProgressView(groups[1].tools, { live: state }).status.label, '等待你的处理');

  // 批准提交在途：工具组不消失、不移动，仍封存该审批
  let approving = conversationReducer(state, { type: 'interact', action: 'approve' });
  assert.equal(isInteractionLocked(approving), true);
  assert.equal(approving.toolEntryId, waitingGroupId);
  assert.equal(approving.entries.filter((entry) => entry.kind === 'tools').length, 2);

  // 受理回执：原工具 ID 仍在原组改成 waiting，并带 taskWait；通知只追加一条，不新增工具组
  let waiting = conversationReducer(approving, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      tools: [{ id: 't2', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft Java 服务端 生存服' }],
      notice: '面板已受理「部署 Minecraft Java 服务端」，原编号：op-1。请按原编号核对，受理不代表已完成。',
      taskWait: taskWaitOf({ requestId: 'op-1', phase: 'pending', progress: '正在检查 · 0 字节', pollAfterMs: 4800 }),
    }),
    awaitingContinue: false,
  });
  assert.equal(waiting.dispatched, null);
  assert.deepEqual(waiting.entries.map((entry) => entry.kind), ['user', 'assistant', 'tools', 'assistant', 'tools', 'notice']);
  groups = waiting.entries.filter((entry) => entry.kind === 'tools');
  assert.equal(groups.length, 2, '受理回执不新增工具组');
  assert.equal(groups[1].id, waitingGroupId, '原工具组位置不变');
  assert.deepEqual(groups[1].tools, [
    { id: 't2', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft Java 服务端 生存服' },
  ]);
  assert.equal(waiting.toolEntryId, waitingGroupId);
  assert.equal(waiting.taskWait.requestId, 'op-1');
  assert.equal(waiting.taskWait.title, '部署 Minecraft Java 服务端 生存服');
  assert.equal(waiting.taskWait.progress, '正在检查 · 0 字节');
  assert.equal(waiting.retry, null);
  const waitingView = toolProgressView(groups[1].tools, { live: waiting });
  assert.deepEqual(waitingView.status, { icon: 'taskWait', label: '等待中', tone: 'blue' });
  assert.match(waitingView.counts, /等待任务 1/);
  assert.equal(waitingView.counts.includes('等待你的处理'), false, '任务等待中不提示再次批准');
  assert.deepEqual(toolStatusView('waiting', 'task'), { label: '等待任务', tone: 'blue' });
  assert.deepEqual(toolStatusView('waiting'), { label: '等待你的处理', tone: 'amber' });

  // 多次轮询只更新同一个 taskWait 状态，不把检查灌进时间线，工具组始终保留
  const entriesBeforePoll = waiting.entries;
  waiting = conversationReducer(waiting, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      taskWait: taskWaitOf({ requestId: 'op-1', phase: 'running', progress: '正在下载 · 126 / 240 字节', pollAfterMs: 3000 }),
    }),
    awaitingContinue: false,
  });
  assert.equal(waiting.entries, entriesBeforePoll, '纯任务轮询响应不新增或改动时间线条目');
  assert.equal(waiting.entries.filter((entry) => entry.kind === 'tools').length, 2);
  assert.equal(waiting.toolEntryId, waitingGroupId);
  assert.equal(waiting.taskWait.phase, 'running');
  assert.equal(waiting.taskWait.progress, '正在下载 · 126 / 240 字节');
  assert.equal(waiting.taskWait.pollAfterMs, 3000);
  assert.equal(toolProgressView(groups[1].tools, { live: waiting }).status.label, '等待中');
  waiting = conversationReducer(waiting, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      taskWait: taskWaitOf({ requestId: 'op-1', phase: 'running', progress: '正在下载 · 200 / 240 字节', pollAfterMs: 2500 }),
    }),
    awaitingContinue: false,
  });
  assert.equal(waiting.entries, entriesBeforePoll);
  assert.equal(waiting.taskWait.progress, '正在下载 · 200 / 240 字节');
  assert.equal(waiting.taskWait.pollAfterMs, 2500);

  // 终态响应不带 taskWait：离开任务等待，同一原工具 ID 在原组改成 success，链接与提示追加在其后
  let terminal = conversationReducer(waiting, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      tools: [{ id: 't2', name: 'deployMinecraftGame', status: 'success', title: '部署 Minecraft Java 服务端 生存服' }],
      links: [{ kind: 'instance', instanceId: 'inst-deploy', label: 'vanilla-26.4.1', nodeName: '本机 Windows' }],
      notice: '原编号核对完成。',
    }),
    awaitingContinue: false,
  });
  assert.equal(terminal.taskWait, null, '后续不带 taskWait 的响应立即离开任务等待');
  assert.equal(terminal.toolEntryId, waitingGroupId);
  groups = terminal.entries.filter((entry) => entry.kind === 'tools');
  assert.equal(groups.length, 2);
  assert.equal(groups[1].id, waitingGroupId, '原工具组仍在原位置');
  assert.equal(groups[1].tools[0].status, 'success', '原工具 ID 终态状态原位更新');
  assert.deepEqual(terminal.entries.map((entry) => entry.kind), [
    'user',
    'assistant',
    'tools',
    'assistant',
    'tools',
    'notice',
    'links',
    'notice',
  ]);
  assert.equal(terminal.entries[4].id, waitingGroupId, '终态链接和提示追加在工具组之后');
  assert.equal(terminal.entries[6].links[0].instanceId, 'inst-deploy');

  // 模型继续输出：工具组保留为静态进度，新文字追加在最后
  state = conversationReducer(terminal, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      messages: ['部署已完成并登记实例 vanilla-26.4.1，实例保持停止。'],
    }),
    awaitingContinue: false,
  });
  assert.equal(state.taskWait, null);
  assert.equal(state.toolEntryId, null, '模型文字之后旧工具组不再承担实时状态');
  groups = state.entries.filter((entry) => entry.kind === 'tools');
  assert.deepEqual(groups.map((entry) => entry.id), [firstGroupId, waitingGroupId]);
  assert.equal(groups[1].tools[0].status, 'success');
  assert.equal(state.entries.at(-1).text, '部署已完成并登记实例 vanilla-26.4.1，实例保持停止。');
  state = conversationReducer(state, { type: 'finish' });
  assert.equal(canSendMessage(state, true), true);

  // 发送第二条消息：旧工具组不消失，新组紧随新文字
  state = conversationReducer(state, { type: 'message', text: '再查看一下实例状态' });
  assert.equal(state.toolEntryId, null);
  assert.deepEqual(
    state.entries.filter((entry) => entry.kind === 'tools').map((entry) => entry.id),
    [firstGroupId, waitingGroupId],
    '发送第二条消息时旧工具进度仍在记录中',
  );
  state = conversationReducer(state, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      messages: ['我再核对一次实例状态。'],
      tools: [{ id: 't3', name: 'getInstance', status: 'success', title: '查询实例详情 vanilla-26.4.1' }],
    }),
    awaitingContinue: false,
  });
  groups = state.entries.filter((entry) => entry.kind === 'tools');
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.slice(0, 2).map((entry) => entry.id), [firstGroupId, waitingGroupId]);
  assert.equal(groups[2].id, state.toolEntryId);
  assert.ok(state.entries.indexOf(groups[2]) > state.entries.findIndex((entry) => entry.kind === 'assistant' && entry.text === '我再核对一次实例状态。'));
});

test('工具进度标题：处理中显示最近实际工具与数量；重试/等待审批/失败/拒绝/停止均不伪报成功；旧标题回退', () => {
  const tools = [
    { id: 't1', name: 'getMinecraftEnvironment', status: 'success' },
    { id: 't2', name: 'getMinecraftCatalog', status: 'success', title: '查询 Minecraft Java 版本目录' },
    { id: 't3', name: 'deployMinecraftGame', status: 'skipped' },
  ];
  const running = toolProgressView(tools, {
    live: { busy: true, stopped: false, error: null, retry: null, interaction: null },
  });
  assert.equal(running.title, '查询 Minecraft Java 版本目录', '最近实际执行的工具，不被 skipped 占位盖住');
  assert.deepEqual(running.status, { icon: 'running', label: '处理中', tone: 'blue' });
  assert.equal(running.counts, '共 3 次调用 · 调用成功 2 · 已跳过 1');
  assert.equal(running.retryMessage, null);

  const retrying = toolProgressView(tools, {
    live: { busy: true, stopped: false, error: null, retry: { message: '模型服务暂时不可用。', delayMs: 5000 }, interaction: null },
  });
  assert.equal(retrying.title, '查询 Minecraft Java 版本目录');
  assert.deepEqual(retrying.status, { icon: 'retry', label: '等待重试', tone: 'amber' });
  assert.equal(retrying.retryMessage, '约 5 秒后自动重试 · 模型服务暂时不可用。');
  // 重试显示按 retryAfterMs 上取整为秒，不设 5 秒上限；无循环倒计时
  assert.equal(retryWaitPhrase(5000), '约 5 秒后自动重试');
  assert.equal(retryWaitPhrase(5001), '约 6 秒后自动重试');
  assert.equal(retryWaitPhrase(15_300), '约 16 秒后自动重试');
  assert.equal(retryWaitPhrase(0), '即将自动重试');
  assert.equal(retryWaitPhrase(-10), '即将自动重试');
  assert.equal(retryDisplayText({ message: '上游限流。', delayMs: 5200 }), '约 6 秒后自动重试 · 上游限流。');
  const longRetrying = toolProgressView(tools, {
    live: { busy: true, stopped: false, error: null, retry: { message: '上游限流。', delayMs: 12_400 }, interaction: null },
  });
  assert.equal(longRetrying.retryMessage, '约 13 秒后自动重试 · 上游限流。');

  // 停止/取消优先于上一步工具结果：即使最后一个真实调用成功，也不能把已停止的轮次显示成成功
  const stopped = toolProgressView(tools, {
    live: { busy: false, stopped: true, error: null, retry: null, interaction: null },
  });
  assert.deepEqual(stopped.status, { icon: 'stopped', label: '已停止', tone: 'grey' });
  assert.equal(stopped.retryMessage, null);

  // 等待审批：标题取等待中的那次真实调用，状态为等待你的处理，不是成功
  const waitingTools = [
    ...tools,
    { id: 't4', name: 'actOnInstancePower', status: 'waiting', title: '控制实例电源 重启 生存服' },
  ];
  const waiting = toolProgressView(waitingTools, {
    live: { busy: false, stopped: false, error: null, retry: null, interaction: riskOf() },
  });
  assert.equal(waiting.title, '控制实例电源 重启 生存服');
  assert.deepEqual(waiting.status, { icon: 'waiting', label: '等待你的处理', tone: 'amber' });
  assert.match(waiting.counts, /等待处理 1/);

  // 请求失败后即使留有上一步成功调用，轮次标题也显示未完成
  const failed = toolProgressView(tools, {
    live: { busy: false, stopped: false, error: '请求失败', retry: null, interaction: null },
  });
  assert.deepEqual(failed.status, { icon: 'error', label: '未完成', tone: 'red' });

  // 已完成轮次按所有真实调用汇总：成功、部分失败、拒绝、全部跳过都不伪装
  const done = toolProgressView(tools);
  assert.deepEqual(done.status, { icon: 'success', label: '调用成功', tone: 'green' });
  assert.equal(done.title, '查询 Minecraft Java 版本目录');
  assert.equal(done.retryMessage, null);
  const withError = toolProgressView([...tools, { id: 't5', name: 'getInstanceLogs', status: 'error' }]);
  assert.equal(withError.title, '查询实例日志', '旧数据无 title 时回退工具名中文标签');
  assert.deepEqual(withError.status, { icon: 'error', label: '部分调用未成功', tone: 'red' });
  assert.match(withError.counts, /未成功 1/);
  const rejectedOnly = toolProgressView([{ id: 'r1', name: 'actOnInstancePower', status: 'rejected' }]);
  assert.deepEqual(rejectedOnly.status, { icon: 'rejected', label: '已拒绝', tone: 'orange' });
  const skippedOnly = toolProgressView([
    { id: 's1', name: 'listInstances', status: 'skipped' },
    { id: 's2', name: 'getNode', status: 'skipped' },
  ]);
  assert.equal(skippedOnly.title, '查询节点详情');
  assert.deepEqual(skippedOnly.status, { icon: 'skipped', label: '已跳过', tone: 'grey' });
  assert.equal(skippedOnly.counts, '共 2 次调用 · 已跳过 2');

  // 单个工具的状态文案：不把工具回执说成业务完成；历史 waiting 不显示为仍在等待
  assert.deepEqual(toolStatusView('success'), { label: '调用成功', tone: 'green' });
  assert.deepEqual(toolStatusView('error'), { label: '调用未成功', tone: 'red' });
  assert.deepEqual(toolStatusView('waiting'), { label: '等待你的处理', tone: 'amber' });
  assert.deepEqual(toolStatusView('waiting', 'static'), { label: '当时等待处理', tone: 'grey' });
  assert.deepEqual(toolStatusView('waiting', 'task'), { label: '等待任务', tone: 'blue' });
  assert.deepEqual(toolStatusView('waiting', 'stopped'), { label: '等待已停止', tone: 'grey' });
  assert.deepEqual(toolStatusView('rejected'), { label: '已拒绝', tone: 'orange' });
  assert.deepEqual(toolStatusView('skipped'), { label: '已跳过', tone: 'grey' });
  assert.deepEqual(toolStatusView('unexpected'), { label: '状态未知', tone: 'grey' });
  // 已脱离当前实时工具组的 waiting 与历史归档同样静态显示「当时等待处理」，不暗示仍在等待审批或处理中
  const abandoned = toolProgressView(
    [{ id: 't9', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft Java 服务端 生存服' }],
    { live: null },
  );
  assert.deepEqual(abandoned.status, { icon: 'waiting', label: '当时等待处理', tone: 'grey' });
  assert.equal(abandoned.counts, '共 1 次调用 · 当时等待处理 1');
  assert.equal(abandoned.counts.includes('等待你的处理'), false);
  assert.equal(toolWaitingMode(false, null), 'static');
  assert.equal(toolWaitingMode(true, null), 'static');
});

test('停止状态机：保留已展示记录并直接允许同会话新消息；任务等待停止写明原编号；交互提交在途不可停止', () => {
  // 首次请求尚未取得对话编号：停止后可以输入新消息开始新对话，不带 abandonPending
  let fresh = conversationReducer(initialConversationState(), { type: 'message', text: '开始' });
  assert.equal(canStopConversation(fresh), true);
  let stoppedFresh = conversationReducer(fresh, { type: 'stop' });
  assert.equal(stoppedFresh.busy, false);
  assert.equal(stoppedFresh.stopped, true);
  assert.equal(stoppedFresh.error, null, '停止不是错误');
  assert.equal(stoppedFresh.conversationId, null);
  assert.equal(canSendMessage(stoppedFresh, true), true, '首次中止未得到编号：可以输入新消息开始新对话');
  assert.equal(conversationReducer(stoppedFresh, { type: 'finish' }), stoppedFresh, '停止后的迟到 finish 不改变状态');
  assert.equal(conversationReducer(stoppedFresh, { type: 'stop' }), stoppedFresh, '重复停止为空操作');
  assert.deepEqual(stoppedFresh.entries.map((entry) => entry.kind), ['user', 'notice'], '停止只写入一条本地说明');
  assert.match(stoppedFresh.entries[1].text, /首次请求还没有取得对话编号/);
  assert.match(stoppedFresh.entries[1].text, /不会取消已提交任务/);
  assert.deepEqual(buildMessageRequest(stoppedFresh.conversationId, '重新开始', stoppedFresh.stopped), { message: '重新开始' });
  const nextMessage = conversationReducer(stoppedFresh, { type: 'message', text: '重新开始' });
  assert.equal(nextMessage.busy, true);
  assert.equal(nextMessage.stopped, false);
  assert.equal(nextMessage.toolEntryId, null);
  assert.deepEqual(nextMessage.entries.map((entry) => entry.kind), ['user', 'notice', 'user'], '本地停止说明保留在记录中');
  assert.equal(nextMessage.entries[2].text, '重新开始');

  // 已取得对话编号：重试等待中停止 → 清掉重试与忙碌、保留工具条目，可直接发送新消息
  let withId = conversationReducer(initialConversationState(), { type: 'message', text: '开始' });
  withId = conversationReducer(withId, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      tools: [{ id: 't1', name: 'listInstances', status: 'success' }],
    }),
  });
  const toolEntryId = withId.toolEntryId;
  withId = conversationReducer(withId, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      retryAfterMs: 5000,
      retryMessage: '模型暂时不可用。',
    }),
  });
  assert.deepEqual(withId.retry, { message: '模型暂时不可用。', delayMs: 5000 });
  const stopped = conversationReducer(withId, { type: 'stop' });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.busy, false);
  assert.equal(stopped.retry, null, '停止取消重试等待状态');
  assert.equal(stopped.toolEntryId, toolEntryId, '停止仍沿用同一轮进度标题');
  assert.equal(canStopConversation(stopped), false);
  assert.equal(canSendMessage(stopped, true), true, '有编号的对话停止后也可直接发送新消息');
  assert.match(stopped.entries.at(-1).text, /已停止自动重试/);
  assert.equal('awaitingContinue' in stopped, false, '不再有强制“等待继续处理”状态');
  // 停止后、新消息受理前，工具组仍实时显示已停止（即使最近一步调用成功，也不说成成功或等待中）
  assert.deepEqual(toolProgressView(stopped.entries.find((entry) => entry.kind === 'tools').tools, { live: stopped }).status, {
    icon: 'stopped',
    label: '已停止',
    tone: 'grey',
  });
  // 停止后的首条新消息在原对话提交 abandonPending；请求只带新消息，不重放旧问题、审批或写入
  assert.deepEqual(buildMessageRequest(stopped.conversationId, '新问题', stopped.stopped), {
    conversationId: 'c1',
    message: '新问题',
    abandonPending: true,
  });
  assert.deepEqual(Object.keys(buildMessageRequest(stopped.conversationId, '新问题', stopped.stopped)).sort(), [
    'abandonPending',
    'conversationId',
    'message',
  ]);
  // 发送后 stopped 清除，后续普通消息不再带 abandonPending
  let sent = conversationReducer(stopped, { type: 'message', text: '新问题' });
  assert.equal(sent.busy, true);
  assert.equal(sent.stopped, false);
  assert.equal(sent.conversationId, 'c1');
  assert.equal(sent.toolEntryId, null);
  assert.deepEqual(sent.entries.filter((entry) => entry.kind === 'tools').map((entry) => entry.id), [toolEntryId], '旧工具组不重建不清空');
  assert.deepEqual(sent.entries.find((entry) => entry.id === toolEntryId).tools, [{ id: 't1', name: 'listInstances', status: 'success' }]);
  assert.deepEqual(sent.entries.at(-1), { id: sent.nextEntryId - 1, kind: 'user', text: '新问题' });
  assert.deepEqual(buildMessageRequest(sent.conversationId, '再问一句', sent.stopped), { conversationId: 'c1', message: '再问一句' });
  // 脱离实时的旧等待组：与归档一样静态显示「当时等待处理」，不再提示等待审批
  const staleWaitingView = toolProgressView(
    [{ id: 't-old', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft 服务端' }],
    { live: null },
  );
  assert.deepEqual(staleWaitingView.status, { icon: 'waiting', label: '当时等待处理', tone: 'grey' });
  assert.equal(staleWaitingView.counts.includes('等待你的处理'), false);
  // 新响应：旧组原位保留，新工具另起新组并位于新用户消息之后
  let answered = conversationReducer(sent, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      tools: [{ id: 't2', name: 'getInstance', status: 'success', title: '查询实例详情 生存服' }],
    }),
  });
  const newGroupId = answered.toolEntryId;
  assert.notEqual(newGroupId, null);
  assert.notEqual(newGroupId, toolEntryId);
  assert.deepEqual(answered.entries.filter((entry) => entry.kind === 'tools').map((entry) => entry.id), [toolEntryId, newGroupId]);
  assert.deepEqual(answered.entries.find((entry) => entry.id === toolEntryId).tools.map((tool) => tool.id), ['t1']);
  assert.deepEqual(answered.entries.find((entry) => entry.id === newGroupId).tools.map((tool) => tool.id), ['t2']);
  assert.ok(answered.entries.indexOf(answered.entries.find((entry) => entry.id === newGroupId)) > answered.entries.findIndex((entry) => entry.kind === 'user' && entry.text === '新问题'));
  // 自然的自动续步：当前组仍为实时，同 ID 原位更新，不丢旧工具记录
  answered = conversationReducer(answered, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      tools: [{ id: 't2', name: 'getInstance', status: 'success', title: '查询实例详情 生存服' }],
      taskWait: taskWaitOf({ requestId: 'op-2', title: '部署 Minecraft 服务端', phase: 'running' }),
    }),
  });
  assert.equal(answered.toolEntryId, newGroupId);
  assert.deepEqual(answered.entries.filter((entry) => entry.kind === 'tools').map((entry) => entry.id), [toolEntryId, newGroupId]);
  assert.equal(toolProgressView(answered.entries.find((entry) => entry.id === newGroupId).tools, { live: answered }).status.label, '等待中');

  // 任务等待中停止：清除等待卡与自动续步，但本地说明写明任务标题与原编号，不声称任务被取消
  let waitingTools = initialConversationState();
  waitingTools = conversationReducer(waitingTools, { type: 'message', text: '部署服务端' });
  waitingTools = conversationReducer(waitingTools, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      tools: [{ id: 't-wait', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft Java 服务端 生存服' }],
      notice: '面板已受理「部署 Minecraft Java 服务端」，原编号：op-9。请按原编号核对，受理不代表已完成。',
      taskWait: taskWaitOf({ requestId: 'op-9', title: '部署 Minecraft Java 服务端 生存服', phase: 'running' }),
    }),
  });
  const waitingGroupId = waitingTools.toolEntryId;
  const stoppedWaiting = conversationReducer(waitingTools, { type: 'stop' });
  assert.equal(stoppedWaiting.taskWait, null);
  assert.equal(stoppedWaiting.busy, false);
  assert.equal(stoppedWaiting.stopped, true);
  assert.equal(stoppedWaiting.toolEntryId, waitingGroupId, '停止不移动或重建工具组');
  assert.equal(canSendMessage(stoppedWaiting, true), true);
  const stopText = stoppedWaiting.entries.at(-1).text;
  assert.match(stopText, /已停止自动等待「部署 Minecraft Java 服务端 生存服」/);
  assert.match(stopText, /原操作编号：op-9/);
  assert.match(stopText, /不会取消已提交的任务/);
  assert.equal(stoppedWaiting.entries.filter((entry) => entry.text === stopText).length, 1);
  assert.ok(stoppedWaiting.entries.some((entry) => entry.kind === 'notice' && entry.text.includes('面板已受理')), '原受理提示仍保留');
  const stoppedWaitingView = toolProgressView(stoppedWaiting.entries.find((entry) => entry.id === waitingGroupId).tools, {
    live: stoppedWaiting,
  });
  assert.deepEqual(stoppedWaitingView.status, { icon: 'stopped', label: '已停止', tone: 'grey' });
  assert.match(stoppedWaitingView.counts, /等待已停止 1/, '停止后原 waiting 工具改成中性已停止措辞');
  assert.equal(stoppedWaitingView.counts.includes('等待处理'), false, '停止后不再提示等待用户处理或再次批准');
  // 停止后发新消息：旧等待组脱离 live，与归档同口径静态显示；新响应不把旧 waiting 改成成功
  const waitingNext = conversationReducer(stoppedWaiting, { type: 'message', text: '先查下实例列表' });
  const oldWaitingGroup = waitingNext.entries.find((entry) => entry.id === waitingGroupId);
  assert.deepEqual(oldWaitingGroup.tools, [{ id: 't-wait', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft Java 服务端 生存服' }]);
  assert.deepEqual(toolProgressView(oldWaitingGroup.tools, { live: null }).status, { icon: 'waiting', label: '当时等待处理', tone: 'grey' });
  assert.equal(toolWaitingMode(false, null), 'static');
  const waitingAnswered = conversationReducer(waitingNext, {
    type: 'response',
    response: normalizeTurnResponse({ conversationId: 'c1', tools: [{ id: 't-list', name: 'listInstances', status: 'success' }] }),
  });
  assert.deepEqual(waitingAnswered.entries.find((entry) => entry.id === waitingGroupId).tools[0].status, 'waiting', '旧组状态不被新响应改写');
  assert.notEqual(waitingAnswered.toolEntryId, waitingGroupId, '新工具另起一组');
  assert.equal(waitingAnswered.taskWait, null);

  // 等待用户审批（尚未提交）：没有在途请求可停，停止为空操作
  const pendingRisk = withInteraction(riskOf());
  assert.equal(canStopConversation(pendingRisk), false, '等待审批时没有运行中的请求可停');
  assert.equal(conversationReducer(pendingRisk, { type: 'stop' }), pendingRisk);

  // 交互提交在途（批准/拒绝/回复/跳过）：canStop 为假，停止不改变状态，也不解除封存或重复派发
  for (const action of ['approve', 'deny']) {
    const submitting = conversationReducer(pendingRisk, { type: 'interact', action });
    assert.equal(submitting.busy, true);
    assert.equal(canStopConversation(submitting), false, action + ' 提交在途不能停止');
    assert.equal(conversationReducer(submitting, { type: 'stop' }), submitting);
    assert.deepEqual(submitting.dispatched, { interactionId: 'i-1', action });
    assert.equal(isInteractionLocked(submitting), true);
  }
  const input = withInteraction({ id: 'in-1', kind: 'input', prompt: '名称？' });
  for (const [action, value] of [
    ['submit', '生存服'],
    ['skip', undefined],
  ]) {
    const submitting = conversationReducer(input, { type: 'interact', action, value });
    assert.equal(canStopConversation(submitting), false, `${action} 提交在途不能停止`);
    assert.equal(conversationReducer(submitting, { type: 'stop' }), submitting);
  }

  // 批准收到回执进入自动续发后可停止；停止不重新派发批准，同会话新消息只带新消息与 abandonPending
  const approving = conversationReducer(pendingRisk, { type: 'interact', action: 'approve' });
  const approvalReceipt = conversationReducer(approving, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      tools: [{ id: 't-wait', name: 'actOnInstancePower', status: 'success', title: '控制实例电源 重启 生存服' }],
      continue: true,
    }),
  });
  assert.equal(approvalReceipt.dispatched, null);
  assert.equal(canStopConversation(approvalReceipt), true);
  const stoppedAfterApprove = conversationReducer(approvalReceipt, { type: 'stop' });
  assert.equal(stoppedAfterApprove.stopped, true);
  assert.equal(canSendMessage(stoppedAfterApprove, true), true);
  assert.equal(stoppedAfterApprove.dispatched, null);
  const receiptTools = stoppedAfterApprove.entries.find((entry) => entry.kind === 'tools').tools;
  assert.equal(toolProgressView(receiptTools, { live: stoppedAfterApprove }).status.label, '已停止');
  const nextAfterApprove = buildMessageRequest(stoppedAfterApprove.conversationId, '新的问题', stoppedAfterApprove.stopped);
  assert.deepEqual(nextAfterApprove, { conversationId: 'c1', message: '新的问题', abandonPending: true });
  assert.equal('interactionId' in nextAfterApprove, false);
  // 审批提交失败时仍保持封存与错误态，不会把未确认批准当成功
  const approvalFailed = conversationReducer(approving, { type: 'fail', error: '请求失败' });
  assert.equal(approvalFailed.stopped, false);
  assert.equal(isInteractionLocked(approvalFailed), true);
  assert.equal(canSendMessage(approvalFailed, true), false);
  const failedView = toolProgressView([{ id: 't-wait', name: 'actOnInstancePower', status: 'waiting' }], {
    live: approvalFailed,
  });
  assert.equal(failedView.status.label, '未完成');
  assert.notEqual(failedView.status.label, '调用成功');
});

test('轮次驱动：自动续发不设次数上限；临时失败等待后仅续发 continue:true；同轮只保留一个进度与最新重试状态', async () => {
  const calls = [];
  const waits = [];
  const waitSnapshots = [];
  const responses = [];
  for (let index = 0; index < 25; index += 1) {
    responses.push({
      conversationId: 'c1',
      continue: true,
      tools: [{ id: `t${index}`, name: 'getInstance', status: 'success' }],
    });
  }
  responses.push({
    conversationId: 'c1',
    continue: true,
    retryAfterMs: 5000,
    retryMessage: '模型服务繁忙。',
    notice: '这条临时失败提示不应堆叠',
    historyWarning: '也不应堆叠归档提示',
  });
  responses.push({
    conversationId: 'c1',
    continue: true,
    retryAfterMs: 15000,
    retryMessage: '仍在限流。',
  });
  responses.push({ conversationId: 'c1', messages: ['完成'], continue: false });
  let state = initialConversationState();
  const controller = new AbortController();
  const dispatch = (action) => {
    state = conversationReducer(state, action);
  };
  dispatch({ type: 'message', text: '请查询实例' });
  await runAssistantTurn({
    initialRequest: buildMessageRequest(null, '请查询实例'),
    signal: controller.signal,
    isActive: () => true,
    callTurn: async (request) => {
      calls.push(request);
      return responses.shift();
    },
    wait: async (delayMs) => {
      waits.push(delayMs);
      const toolEntries = state.entries.filter((entry) => entry.kind === 'tools');
      waitSnapshots.push({
        retry: state.retry,
        entries: state.entries.length,
        toolEntries: toolEntries.length,
        tools: toolEntries[0]?.tools.length,
      });
      return true;
    },
    dispatch,
  });
  state = conversationReducer(state, { type: 'finish' });
  assert.equal(calls.length, 28, '25 次继续 + 2 次延迟重试 + 1 次最终回复；没有在旧上限处停下');
  assert.deepEqual(calls[0], { message: '请查询实例' }, '只有首个请求带用户消息');
  for (const request of calls.slice(1)) {
    assert.deepEqual(request, { conversationId: 'c1', continue: true });
    assert.deepEqual(Object.keys(request).sort(), ['continue', 'conversationId'], '续发/重试不带原消息、审批或交互回复');
  }
  assert.deepEqual(waits, [5000, 15000], '延迟完全按服务端给出的剩余等待，超过 5 秒仍遵守');
  assert.deepEqual(
    waitSnapshots.map((item) => item.retry),
    [
      { message: '模型服务繁忙。', delayMs: 5000 },
      { message: '仍在限流。', delayMs: 15000 },
    ],
    '连续失败只在同一个 retry 状态上更新为最新说明',
  );
  assert.deepEqual(
    waitSnapshots.map((item) => retryDisplayText(item.retry)),
    ['约 5 秒后自动重试 · 模型服务繁忙。', '约 15 秒后自动重试 · 仍在限流。'],
    '每次失败都在同一条状态上按剩余等待显示约多少秒后重试',
  );
  assert.deepEqual(waitSnapshots.map((item) => item.toolEntries), [1, 1], '等待重试期间仍只有一个进度条目');
  assert.deepEqual(waitSnapshots.map((item) => item.entries), [2, 2], '不追加 notice / historyWarning 等提示条目');
  assert.deepEqual(waitSnapshots.map((item) => item.tools), [25, 25]);
  assert.equal(state.busy, false);
  assert.equal(state.error, null);
  const toolsEntries = state.entries.filter((entry) => entry.kind === 'tools');
  assert.equal(toolsEntries.length, 1, '25 个不同 ID 的调用聚合在同一进度条目');
  assert.equal(toolsEntries[0].tools.length, 25);
  assert.equal(state.toolEntryId, null, '最终模型文字之后旧工具组保留，但不再承担实时状态');
  assert.equal(state.entries.filter((entry) => entry.kind === 'notice').length, 0, '临时失败不堆叠提示');
  assert.equal(state.retry, null, '最终成功后清除重试状态');
  assert.equal(state.entries.at(-1).text, '完成');
  const view = toolProgressView(toolsEntries[0].tools, { live: state });
  assert.equal(view.status.label, '调用成功');
  assert.equal(view.title, '查询实例详情');
  assert.equal(view.counts, '共 25 次调用');
});

test('轮次驱动：taskWait 多次轮询按剩余 pollAfterMs 只续发原会话 continue，终态恢复模型输出；停止取消循环并保留旧工具组，新消息另起一轮不重发审批', async () => {
  const calls = [];
  const waits = [];
  const waitSnapshots = [];
  let state = initialConversationState();
  const dispatch = (action) => {
    state = conversationReducer(state, action);
  };
  dispatch({ type: 'message', text: '部署 Minecraft Java 服务端' });
  state = conversationReducer(state, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      messages: ['环境核对通过，申请部署。'],
      tools: [{ id: 't-wait', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft Java 服务端 生存服' }],
      interaction: riskOf({ id: 'risk-deploy', operation: '部署 Minecraft Java 服务端' }),
    }),
    awaitingContinue: false,
  });
  state = conversationReducer(state, { type: 'finish' });
  const approvalRequest = buildInteractionRequest(state, 'approve');
  state = conversationReducer(state, { type: 'interact', action: 'approve' });
  const initialRequest = approvalRequest;
  assert.deepEqual(initialRequest, { conversationId: 'c1', interactionId: 'risk-deploy', action: 'approve' });
  const toolGroupId = state.toolEntryId;
  const activeTool = {
    id: 't-wait',
    name: 'deployMinecraftGame',
    status: 'waiting',
    title: '部署 Minecraft Java 服务端 生存服',
  };
  const responses = [
    {
      conversationId: 'c1',
      continue: true,
      tools: [activeTool],
      notice: '面板已受理「部署 Minecraft Java 服务端」，原编号：op-9。请按原编号核对，受理不代表已完成。',
      taskWait: taskWaitOf({ requestId: 'op-9', phase: 'pending', progress: '正在检查 · 0 字节', pollAfterMs: 4000 }),
    },
    {
      conversationId: 'c1',
      continue: true,
      taskWait: taskWaitOf({ requestId: 'op-9', phase: 'running', progress: '正在下载 · 126 / 240 字节', pollAfterMs: 3000 }),
    },
    {
      conversationId: 'c1',
      continue: true,
      taskWait: taskWaitOf({ requestId: 'op-9', phase: 'savingInstance', progress: '正在校验', pollAfterMs: 2500 }),
    },
    {
      conversationId: 'c1',
      continue: true,
      tools: [{ id: 't-wait', name: 'deployMinecraftGame', status: 'success', title: '部署 Minecraft Java 服务端 生存服' }],
      links: [{ kind: 'instance', instanceId: 'inst-9', label: 'vanilla-26.4.1', nodeName: '本机 Windows' }],
      notice: '原编号核对完成。',
    },
    { conversationId: 'c1', messages: ['部署已完成并登记实例，实例保持停止。'], continue: false },
  ];
  await runAssistantTurn({
    initialRequest,
    signal: new AbortController().signal,
    isActive: () => true,
    callTurn: async (request) => {
      calls.push(request);
      return responses.shift();
    },
    wait: async (delayMs) => {
      waits.push(delayMs);
      const groups = state.entries.filter((entry) => entry.kind === 'tools');
      waitSnapshots.push({
        taskWait: state.taskWait,
        entries: state.entries.length,
        groups: groups.length,
        statuses: groups.flatMap((group) => group.tools.map((tool) => tool.status)),
      });
      return true;
    },
    dispatch,
  });
  assert.equal(calls.length, 5, '批准请求 + 3 次 taskWait 续步 + 终态后的模型恢复 continue');
  assert.deepEqual(calls[0], { conversationId: 'c1', interactionId: 'risk-deploy', action: 'approve' });
  for (const request of calls.slice(1)) {
    assert.deepEqual(request, { conversationId: 'c1', continue: true });
    assert.deepEqual(
      Object.keys(request).sort(),
      ['continue', 'conversationId'],
      '轮询与恢复只续发原会话，不带原消息、交互或批准',
    );
  }
  assert.deepEqual(waits, [4000, 3000, 2500], '每次按服务端返回的剩余 pollAfterMs 等待，不假定固定频率');
  assert.deepEqual(waitSnapshots.map((snapshot) => snapshot.taskWait?.phase), ['pending', 'running', 'savingInstance']);
  assert.deepEqual(
    waitSnapshots.map((snapshot) => snapshot.taskWait?.progress),
    ['正在检查 · 0 字节', '正在下载 · 126 / 240 字节', '正在校验'],
  );
  assert.deepEqual(waitSnapshots.map((snapshot) => snapshot.entries), [4, 4, 4], '多次轮询不追加时间线条目');
  assert.deepEqual(waitSnapshots.map((snapshot) => snapshot.groups), [1, 1, 1], '工具组在轮询期间始终保留');
  assert.deepEqual(waitSnapshots.map((snapshot) => snapshot.statuses), [['waiting'], ['waiting'], ['waiting']]);
  for (const snapshot of waitSnapshots) {
    const view = toolProgressView([activeTool], {
      live: { busy: true, stopped: false, error: null, retry: null, interaction: null, taskWait: snapshot.taskWait },
    });
    assert.equal(view.status.label, '等待中');
    assert.equal(view.counts.includes('等待你的处理'), false, '等待任务时不应提示再次批准');
  }

  state = conversationReducer(state, { type: 'finish' });
  assert.equal(state.taskWait, null);
  assert.equal(state.busy, false);
  assert.equal(state.error, null);
  assert.deepEqual(state.entries.map((entry) => entry.kind), [
    'user',
    'assistant',
    'tools',
    'notice',
    'links',
    'notice',
    'assistant',
  ]);
  const groups = state.entries.filter((entry) => entry.kind === 'tools');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, toolGroupId, '原工具组位置不变');
  assert.equal(groups[0].tools[0].status, 'success', '原工具 ID 原位从 waiting 更新为 success');
  assert.equal(state.toolEntryId, null, '最终模型文字后旧组保留并退出实时状态');
  assert.equal(state.entries.at(-1).text, '部署已完成并登记实例，实例保持停止。');

  // 停止场景：等待自动核对时停止只取消本地循环，任务本身不被撤回或取消
  let stopped = initialConversationState();
  const stopDispatch = (action) => {
    stopped = conversationReducer(stopped, action);
  };
  stopDispatch({ type: 'message', text: '开始部署' });
  const stopController = new AbortController();
  let waitStarted;
  const waitStartedPromise = new Promise((resolve) => {
    waitStarted = resolve;
  });
  let waitAborted = false;
  let stopCalls = 0;
  const stoppedRun = runAssistantTurn({
    initialRequest: { message: '开始部署' },
    signal: stopController.signal,
    isActive: () => true,
    callTurn: async (request) => {
      stopCalls += 1;
      assert.deepEqual(request, { message: '开始部署' });
      return {
        conversationId: 'c1',
        continue: true,
        tools: [{ id: 't-stop', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft 服务端' }],
        taskWait: taskWaitOf({ requestId: 'op-stop', phase: 'running', pollAfterMs: 5000 }),
      };
    },
    wait: (_delayMs, signal) => {
      waitStarted();
      return new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            waitAborted = true;
            resolve(false);
          },
          { once: true },
        );
      });
    },
    dispatch: stopDispatch,
  });
  await waitStartedPromise;
  assert.equal(stopped.taskWait.requestId, 'op-stop');
  assert.equal(stopped.busy, true);
  assert.equal(canStopConversation(stopped), true);
  // 与 Provider.stopConversation 相同：先中止当前等待，再记录停止
  stopController.abort();
  stopDispatch({ type: 'stop' });
  await stoppedRun;
  assert.equal(waitAborted, true);
  assert.equal(stopCalls, 1, '停止后不再派发 continue');
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.busy, false);
  assert.equal(stopped.error, null, '停止不是请求失败');
  assert.equal(stopped.taskWait, null, '停止后清除等待状态，取消自动循环');
  assert.equal(canSendMessage(stopped, true), true, '停止任务等待后可直接发送新消息');
  const stopGroupId = stopped.toolEntryId;
  assert.notEqual(stopGroupId, null);
  assert.equal(stopped.entries.filter((entry) => entry.kind === 'tools').length, 1);
  const stoppedView = toolProgressView(stopped.entries.find((entry) => entry.kind === 'tools').tools, {
    live: stopped,
  });
  assert.equal(stoppedView.status.label, '已停止');
  assert.notEqual(stoppedView.status.label, '等待中');
  assert.notEqual(stoppedView.status.label, '调用成功');
  assert.match(stoppedView.counts, /等待已停止 1/, '停止后原 waiting 工具改成中性已停止措辞');
  assert.equal(stoppedView.counts.includes('等待处理'), false, '停止后不再提示等待用户处理或再次批准');
  assert.deepEqual(toolStatusView('waiting', 'stopped'), { label: '等待已停止', tone: 'grey' });
  assert.equal(stopped.entries.at(-1).kind, 'notice');
  assert.match(stopped.entries.at(-1).text, /原操作编号：op-stop/);
  assert.match(stopped.entries.at(-1).text, /不会取消已提交的任务/);
  assert.equal(stopped.taskWait, null, '停止后不再展示任务等待卡');

  // 停止后直接发新消息：在原会话提交新消息与 abandonPending，不是 continue，不重放原消息或批准；
  // 旧工具组原位保留（状态不被后续响应改写），新工具另起新组，随后自然自动续步照常工作
  const requestAfterStop = buildMessageRequest(stopped.conversationId, '顺便查一下别的实例', stopped.stopped);
  assert.deepEqual(requestAfterStop, { conversationId: 'c1', message: '顺便查一下别的实例', abandonPending: true });
  assert.equal('continue' in requestAfterStop, false);
  assert.equal('interactionId' in requestAfterStop, false);
  assert.equal(JSON.stringify(requestAfterStop).includes('开始部署'), false, '不重放旧问题');
  stopped = conversationReducer(stopped, { type: 'message', text: '顺便查一下别的实例' });
  assert.equal(stopped.busy, true);
  assert.equal(stopped.stopped, false);
  assert.equal(stopped.toolEntryId, null);
  const followUpCalls = [];
  const followUpResponses = [
    {
      conversationId: 'c1',
      continue: true,
      tools: [{ id: 't-next', name: 'listInstances', status: 'success', title: '查询实例列表' }],
    },
    { conversationId: 'c1', messages: ['其他实例列表如下。'] },
  ];
  await runAssistantTurn({
    initialRequest: requestAfterStop,
    signal: new AbortController().signal,
    isActive: () => true,
    callTurn: async (request) => {
      followUpCalls.push(request);
      return followUpResponses.shift();
    },
    wait: async () => true,
    dispatch: (action) => {
      stopped = conversationReducer(stopped, action);
    },
  });
  stopped = conversationReducer(stopped, { type: 'finish' });
  assert.deepEqual(followUpCalls, [requestAfterStop, { conversationId: 'c1', continue: true }], '新消息只发一次原样请求，自动续步只续发原会话 continue');
  assert.equal(followUpCalls.some((request) => 'interactionId' in request || 'action' in request), false, '新消息不重放审批或交互回复');
  assert.equal(stopped.taskWait, null);
  assert.equal(stopped.error, null);
  assert.equal(stopped.busy, false);
  assert.equal(canSendMessage(stopped, true), true);
  const afterStopGroups = stopped.entries.filter((entry) => entry.kind === 'tools');
  assert.equal(afterStopGroups.length, 2);
  assert.equal(afterStopGroups[0].id, stopGroupId, '停止前的工具组原位保留，不重建');
  assert.deepEqual(afterStopGroups[0].tools, [
    { id: 't-stop', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft 服务端' },
  ], '旧 waiting 工具不被新响应改写或丢失');
  assert.notEqual(afterStopGroups[1].id, stopGroupId, '新工具另起新组');
  assert.deepEqual(afterStopGroups[1].tools.map((tool) => tool.id), ['t-next']);
  assert.ok(
    stopped.entries.indexOf(afterStopGroups[1]) > stopped.entries.findIndex((entry) => entry.kind === 'user' && entry.text === '顺便查一下别的实例'),
    '新工具组在新用户消息之后',
  );
  assert.equal(stopped.entries.at(-1).text, '其他实例列表如下。');
  assert.equal(toolProgressView(afterStopGroups[0].tools, { live: null }).status.label, '当时等待处理');
});

test('轮次驱动：停止取消重试等待与后续派发且不记为失败；停止后新消息带 abandonPending 且不重放旧问题或审批；首次无编号可新建', async () => {
  const calls = [];
  const controller = new AbortController();
  let state = initialConversationState();
  const dispatch = (action) => {
    state = conversationReducer(state, action);
  };
  dispatch({ type: 'message', text: '重启生存服' });
  let waitStarted;
  const waitStartedPromise = new Promise((resolve) => {
    waitStarted = resolve;
  });
  let retrySignalAborted = false;
  let callIndex = 0;
  const run = runAssistantTurn({
    initialRequest: { message: '重启生存服' },
    signal: controller.signal,
    isActive: () => true,
    callTurn: async (request) => {
      calls.push(request);
      callIndex += 1;
      if (callIndex === 1) {
        return {
          conversationId: 'c1',
          continue: true,
          tools: [{ id: 't1', name: 'actOnInstancePower', status: 'success', title: '控制实例电源 重启 生存服' }],
        };
      }
      return {
        conversationId: 'c1',
        continue: true,
        retryAfterMs: 5000,
        retryMessage: '模型服务暂时不可用。',
      };
    },
    wait: (_delayMs, signal) => {
      waitStarted();
      return new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            retrySignalAborted = true;
            resolve(false);
          },
          { once: true },
        );
      });
    },
    dispatch,
  });
  await waitStartedPromise;
  assert.deepEqual(state.retry, { message: '模型服务暂时不可用。', delayMs: 5000 });
  assert.equal(retryDisplayText(state.retry), '约 5 秒后自动重试 · 模型服务暂时不可用。');
  assert.equal(state.busy, true);
  assert.equal(canStopConversation(state), true);
  // 与 Provider.stopConversation 相同：先中止当前请求与等待，再记录停止
  controller.abort();
  dispatch({ type: 'stop' });
  await run;
  assert.equal(retrySignalAborted, true, '停止中止重试等待');
  assert.equal(calls.length, 2, '停止后不再派发后续步骤');
  assert.deepEqual(calls[1], { conversationId: 'c1', continue: true });
  assert.equal(state.stopped, true);
  assert.equal(state.error, null, '停止不是失败');
  assert.equal(state.busy, false);
  assert.equal(state.retry, null);
  assert.equal(canSendMessage(state, true), true);
  const tools = state.entries.find((entry) => entry.kind === 'tools').tools;
  const stoppedView = toolProgressView(tools, { live: state });
  assert.equal(stoppedView.status.label, '已停止', '即使上一步工具调用成功，停止后的标题也不显示成功');
  assert.equal(stoppedView.title, '控制实例电源 重启 生存服');

  assert.match(state.entries.at(-1).text, /已停止自动重试/);
  // 停止后直接发送新消息：请求只带新消息与 abandonPending，不重放旧问题、审批或 continue；旧工具组原位保留
  const nextRequest = buildMessageRequest(state.conversationId, '先看看实例列表', state.stopped);
  assert.deepEqual(nextRequest, { conversationId: 'c1', message: '先看看实例列表', abandonPending: true });
  assert.equal(JSON.stringify(nextRequest).includes('重启生存服'), false, '新消息不重放旧问题');
  assert.equal('continue' in nextRequest, false);
  const oldGroup = state.entries.find((entry) => entry.kind === 'tools');
  let nextState = conversationReducer(state, { type: 'message', text: '先看看实例列表' });
  assert.equal(nextState.stopped, false);
  assert.equal(nextState.toolEntryId, null);
  const nextCalls = [];
  const nextResponses = [
    {
      conversationId: 'c1',
      continue: true,
      tools: [{ id: 't-list', name: 'listInstances', status: 'success', title: '查询实例列表' }],
    },
    { conversationId: 'c1', messages: ['实例列表如下。'] },
  ];
  await runAssistantTurn({
    initialRequest: nextRequest,
    signal: new AbortController().signal,
    isActive: () => true,
    callTurn: async (request) => {
      nextCalls.push(request);
      return nextResponses.shift();
    },
    wait: async () => true,
    dispatch: (action) => {
      nextState = conversationReducer(nextState, action);
    },
  });
  nextState = conversationReducer(nextState, { type: 'finish' });
  assert.deepEqual(nextCalls, [nextRequest, { conversationId: 'c1', continue: true }], '新消息原样只发一次，随后的自然续步只发 continue');
  assert.equal(nextState.stopped, false);
  assert.equal(nextState.busy, false);
  assert.equal(nextState.error, null);
  assert.equal(canSendMessage(nextState, true), true);
  const nextGroups = nextState.entries.filter((entry) => entry.kind === 'tools');
  assert.equal(nextGroups.length, 2);
  assert.equal(nextGroups[0].id, oldGroup.id, '停止前的工具组原位保留，不重建');
  assert.deepEqual(nextGroups[0].tools, [
    { id: 't1', name: 'actOnInstancePower', status: 'success', title: '控制实例电源 重启 生存服' },
  ]);
  assert.notEqual(nextGroups[1].id, oldGroup.id);
  assert.deepEqual(nextGroups[1].tools.map((tool) => tool.id), ['t-list']);
  assert.equal(nextState.entries.at(-1).text, '实例列表如下。');

  // 首次请求在途被停止且未取得对话编号：不记为失败、允许新消息，迟到的中止不算请求错误
  let fresh = initialConversationState();
  const dispatchFresh = (action) => {
    fresh = conversationReducer(fresh, action);
  };
  dispatchFresh({ type: 'message', text: '第一句' });
  const freshController = new AbortController();
  let callStarted;
  const startedPromise = new Promise((resolve) => {
    callStarted = resolve;
  });
  const freshRun = runAssistantTurn({
    initialRequest: { message: '第一句' },
    signal: freshController.signal,
    isActive: () => true,
    callTurn: (_request, signal) =>
      new Promise((_resolve, reject) => {
        callStarted();
        signal.addEventListener('abort', () => reject(new Error('请求被取消')), { once: true });
      }),
    wait: async () => true,
    dispatch: dispatchFresh,
  });
  await startedPromise;
  assert.equal(canStopConversation(fresh), true);
  freshController.abort();
  dispatchFresh({ type: 'stop' });
  await freshRun;
  assert.equal(fresh.stopped, true);
  assert.equal(fresh.error, null);
  assert.equal(fresh.conversationId, null);
  assert.equal('awaitingContinue' in fresh, false);
  assert.equal(canSendMessage(fresh, true), true, '未取得编号允许输入新消息开始新对话');
  const restart = conversationReducer(fresh, { type: 'message', text: '第二句' });
  assert.equal(restart.stopped, false);
  assert.equal(restart.busy, true);

  // 非中止的请求失败仍按失败停下且只记录一次错误
  let failed = initialConversationState();
  const failActions = [];
  const dispatchFailed = (action) => {
    failActions.push(action.type);
    failed = conversationReducer(failed, action);
  };
  dispatchFailed({ type: 'message', text: '失败示例' });
  await runAssistantTurn({
    initialRequest: { message: '失败示例' },
    signal: new AbortController().signal,
    isActive: () => true,
    callTurn: async () => {
      throw new Error('请求 /api/v1/assistant/turn 超时');
    },
    wait: async () => true,
    dispatch: dispatchFailed,
  });
  assert.equal(failed.error, '请求 /api/v1/assistant/turn 超时');
  assert.equal(failed.stopped, false);
  assert.equal('awaitingContinue' in failed, false);
  assert.deepEqual(failActions, ['message', 'fail']);

  // waitForRetry：中止立即结束返回 false；未中止到点返回 true；已中止信号不再等待
  const waitingController = new AbortController();
  const waiting = waitForRetry(60_000, waitingController.signal);
  waitingController.abort();
  assert.equal(await waiting, false, '中止立即取消重试计时');
  assert.equal(await waitForRetry(5, new AbortController().signal), true);
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  assert.equal(await waitForRetry(5000, alreadyAborted.signal), false);
});

test('风险操作详情：details 原样保留为后端预览文本，空白省略且不改变批准门槛', () => {
  const details = '{\n  "pathParams": {"id": "inst-1"},\n  "body": {"action": "restart"}\n}';
  const parsed = normalizeTurnResponse({
    conversationId: 'c1',
    interaction: riskOf({ details, options: [{ value: 'x', label: 'X' }] }),
  }).interaction;
  assert.equal(parsed.details, details, '保持完整多行文本，不截断不改写');
  assert.equal('options' in parsed, false);
  assert.equal(isApprovalReady(parsed), true);
  const blank = normalizeTurnResponse({ conversationId: 'c1', interaction: riskOf({ details: '   ' }) }).interaction;
  assert.equal('details' in blank, false);
  const missing = normalizeTurnResponse({ conversationId: 'c1', interaction: riskOf({ target: '' }) }).interaction;
  assert.equal(isApprovalReady(missing), false, '仍要求对象/操作/影响三项可信信息');
});

// ---------------------------------------------------------------------------
// 历史对话：校验、合并、只读与删除
// ---------------------------------------------------------------------------

test('历史对话：列表与详情响应校验、增量条目合并同 ID 工具并去重链接', () => {
  const list = normalizeHistoryList({
    conversations: [
      { id: ' c2 ', title: ' ', updatedAt: '2026-12-21T09:00:00Z', entries: [{ userMessage: '忽略多余字段' }] },
      { id: 'c1', title: '旧对话', updatedAt: '2026-12-20T09:00:00Z' },
      { id: 'c2', title: '重复编号', updatedAt: '2026-12-19T09:00:00Z' },
      { id: '', title: '坏编号' },
      null,
      { id: 'c3', title: '缺时间' },
    ],
  });
  assert.deepEqual(list, [
    { id: 'c2', title: '未命名对话', updatedAt: '2026-12-21T09:00:00Z' },
    { id: 'c1', title: '旧对话', updatedAt: '2026-12-20T09:00:00Z' },
    { id: 'c3', title: '缺时间', updatedAt: '' },
  ]);
  assert.deepEqual(normalizeHistoryList({ conversations: [] }), []);
  assert.throws(() => normalizeHistoryList({ conversations: 'no' }), /格式/);
  assert.throws(() => normalizeHistoryList(null), /格式/);

  const detail = normalizeHistoryDetail({
    id: ' c1 ',
    title: '查看实例',
    updatedAt: '2026-12-21T08:00:00Z',
    extra: 'ignored',
    entries: [
      {
        userMessage: '查看生存服',
        messages: ['我先查询实例。', '', 7],
        tools: [{ id: 't1', name: 'getInstance', status: 'waiting', arguments: '{"secret":"x"}' }],
        links: [
          { kind: 'instance', instanceId: 'inst-1', label: '生存服', nodeName: '节点甲' },
          { kind: 'url', href: 'https://evil.example' },
        ],
        unknown: 'x',
      },
      { tools: [{ id: 't1', name: 'getInstance', status: 'success' }], messages: ['已核对实例。'] },
      { notice: '归档提示' },
      {
        userMessage: '   ',
        messages: ['  ', 3],
        tools: [{ id: 't1', status: 'success' }],
        links: [{ kind: 'instance', instanceId: '', label: 'bad' }],
      },
    ],
  });
  assert.equal(detail.id, 'c1');
  assert.equal(detail.title, '查看实例');
  assert.equal(detail.entries.length, 3, '空条目被丢弃');
  assert.deepEqual(detail.entries[0], {
    userMessage: '查看生存服',
    messages: ['我先查询实例。'],
    tools: [{ id: 't1', name: 'getInstance', status: 'waiting' }],
    links: [{ kind: 'instance', instanceId: 'inst-1', label: '生存服', nodeName: '节点甲' }],
  });

  const entries = historyDetailToEntries(detail);
  assert.deepEqual(entries.map((entry) => entry.kind), ['user', 'assistant', 'tools', 'links', 'assistant', 'notice']);
  assert.deepEqual(entries[2].tools, [{ id: 't1', name: 'getInstance', status: 'success' }], '同 ID 取最后状态且不重复');
  assert.deepEqual(entries[3].links.map((link) => link.instanceId), ['inst-1']);
  assert.equal(entries[4].text, '已核对实例。');
  assert.equal(entries[5].text, '归档提示');
  assert.equal(entries[0].text, '查看生存服');
  assert.equal(entries[1].text, '我先查询实例。');

  const mergedAgain = historyDetailToEntries({
    ...detail,
    entries: [...detail.entries, { tools: [{ id: 't1', name: 'getInstance', status: 'error' }] }],
  });
  assert.equal(mergedAgain.filter((entry) => entry.kind === 'tools').length, 1);
  assert.equal(mergedAgain.find((entry) => entry.kind === 'tools').tools[0].status, 'error');
  assert.equal(mergedAgain.filter((entry) => entry.kind === 'links').length, 1);

  assert.throws(() => normalizeHistoryDetail(null), /格式/);
  assert.throws(() => normalizeHistoryDetail({ id: 'c1', entries: 'no' }), /格式/);
  assert.throws(() => normalizeHistoryDetail({ id: '', entries: [] }), /编号/);
});

test('历史兼容与同轮聚合：旧归档无 title 回退工具名；同轮 continue/审批回执并入一个进度；新用户消息另起一组', () => {
  const detail = normalizeHistoryDetail({
    id: 'h1',
    title: '旧归档兼容',
    updatedAt: '2026-12-21T08:00:00Z',
    entries: [
      {
        userMessage: '帮我查 Java 版本并部署',
        messages: ['先查询环境。'],
        tools: [{ id: 'a1', name: 'getMinecraftEnvironment', status: 'success' }],
      },
      { tools: [{ id: 'a2', name: 'getMinecraftCatalog', status: 'error' }] },
      {
        tools: [
          { id: 'a3', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft Java 服务端 生存服' },
        ],
        notice: '等待你确认部署。',
      },
      {
        tools: [
          { id: 'a3', name: 'deployMinecraftGame', status: 'success', title: '部署 Minecraft Java 服务端 生存服' },
          { id: 'a4', name: 'getMinecraftOperation', status: 'success', title: '查询 Minecraft 部署进度' },
        ],
      },
      { messages: ['部署操作已提交，请按编号核对。'] },
      {
        userMessage: '再查询一次部署进度',
        tools: [{ id: 'b1', name: 'getMinecraftOperation', status: 'skipped' }],
      },
    ],
  });

  const entries = historyDetailToEntries(detail);
  assert.deepEqual(entries.map((entry) => entry.kind), [
    'user',
    'assistant',
    'tools',
    'notice',
    'assistant',
    'user',
    'tools',
  ]);
  const firstTurnTools = entries[2].tools;
  assert.deepEqual(firstTurnTools.map((tool) => tool.id), ['a1', 'a2', 'a3', 'a4'], '同一轮四个独立调用只出现在一个进度里');
  assert.deepEqual(firstTurnTools.map((tool) => tool.status), ['success', 'error', 'success', 'success'], '同 ID 取最后状态');
  assert.equal(firstTurnTools[0].title, undefined, '旧归档没有 title 时保持缺省，界面改用工具名中文标签');
  assert.equal(firstTurnTools[2].title, '部署 Minecraft Java 服务端 生存服');
  const secondTurnTools = entries[6].tools;
  assert.deepEqual(secondTurnTools.map((tool) => tool.id), ['b1'], '新用户消息另起一个进度，不并入上一轮');

  // 历史只读视图的进度语义：聚合后的两个轮次各自计算标题、状态与数量
  const firstView = toolProgressView(firstTurnTools, { readOnly: true });
  assert.equal(firstView.title, '查询 Minecraft 部署进度', '优先取最近的真实结果，旧 title 缺失时回退中文工具名');
  assert.equal(firstView.status.label, '部分调用未成功');
  assert.equal(firstView.status.tone, 'red');
  assert.match(firstView.counts, /共 4 次调用/);
  assert.match(firstView.counts, /未成功 1/);
  assert.equal(firstView.retryMessage, null, '历史不呈现处理中或重试状态');
  const waitingArchive = toolProgressView(
    [
      { id: 'w1', name: 'getInstance', status: 'waiting' },
      { id: 'w2', name: 'getInstance', status: 'success' },
    ],
    { readOnly: true },
  );
  assert.equal(waitingArchive.status.label, '当时等待处理', '归档中 waiting 不显示成仍在等待');
  assert.equal(waitingArchive.status.tone, 'grey');
});

test('历史兼容：模型中间文字分隔连续工具组，同 ID 仍原位更新，旧归档无 title 回退且不出现即时等待状态', () => {
  const detail = normalizeHistoryDetail({
    id: 'h-new',
    title: '部署与继续查询',
    updatedAt: '2026-12-21T12:00:00Z',
    entries: [
      {
        userMessage: '部署 Java 服务端',
        messages: ['先读取环境。'],
        tools: [{ id: 'h1', name: 'getMinecraftEnvironment', status: 'success' }],
      },
      { tools: [{ id: 'h2', name: 'getMinecraftCatalog', status: 'success' }] },
      {
        messages: ['环境就绪，申请部署。'],
        tools: [{ id: 'h3', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft Java 服务端 生存服' }],
      },
      {
        tools: [
          { id: 'h3', name: 'deployMinecraftGame', status: 'success', title: '部署 Minecraft Java 服务端 生存服' },
        ],
        notice: '部署已完成并登记实例。',
      },
      {
        userMessage: '再看实例状态',
        tools: [{ id: 'h4', name: 'getInstance', status: 'waiting' }],
      },
    ],
  });
  const entries = historyDetailToEntries(detail);
  assert.deepEqual(entries.map((entry) => entry.kind), [
    'user',
    'assistant',
    'tools',
    'assistant',
    'tools',
    'notice',
    'user',
    'tools',
  ]);
  const groups = entries.filter((entry) => entry.kind === 'tools');
  assert.equal(groups.length, 3);
  assert.deepEqual(groups[0].tools.map((tool) => tool.id), ['h1', 'h2'], '无中间文字的连续调用同组');
  assert.equal(groups[0].tools[0].title, undefined, '旧归档缺少 title 时保留缺省，由界面回退中文工具名');
  assert.deepEqual(groups[1].tools.map((tool) => tool.id), ['h3']);
  assert.equal(groups[1].tools[0].status, 'success', '同 ID 终态在历史原组原位更新');
  assert.ok(entries.indexOf(groups[1]) > entries.findIndex((entry) => entry.kind === 'assistant' && entry.text === '环境就绪，申请部署。'));
  assert.equal(groups[2].tools[0].status, 'waiting');
  const archived = toolProgressView(groups[2].tools, { readOnly: true });
  assert.equal(archived.status.label, '当时等待处理');
  assert.equal(archived.status.tone, 'grey');
  assert.equal(archived.retryMessage, null);
  assert.notEqual(archived.status.label, '等待中');
  assert.notEqual(archived.status.label, '等待你的处理');
});

test('删除历史后的活跃对话：只有被删的是当前对话才清空待处理交互和输入', () => {
  const pending = withInteraction(riskOf());
  assert.equal(pending.conversationId, 'c1');
  assert.notEqual(pending.interaction, null);
  const other = reconcileAfterHistoryDelete(pending, 'c2');
  assert.equal(other.activeCleared, false);
  assert.equal(other.state, pending);

  const cleared = reconcileAfterHistoryDelete(pending, 'c1');
  assert.equal(cleared.activeCleared, true);
  assert.deepEqual(cleared.state, initialConversationState());
  assert.equal(cleared.state.interaction, null, '挂起审批被关闭，界面不能再操作');
  assert.equal(buildInteractionRequest(cleared.state, 'approve'), null);
  assert.equal(cleared.state.busy, false);

  const fresh = reconcileAfterHistoryDelete(initialConversationState(), 'c1');
  assert.equal(fresh.activeCleared, false);
  assert.equal(fresh.state.conversationId, null);
});

// ---------------------------------------------------------------------------
// 本轮新增：源码约定
// ---------------------------------------------------------------------------

test('源码约定：历史接口走同源 requestJson，编码对话 ID，删除用 DELETE；历史视图只读且可确认删除', () => {
  const api = readSource('src/api/assistant.ts');
  assert.match(api, /'\/api\/v1\/assistant\/history'/);
  assert.match(api, /`\/api\/v1\/assistant\/history\/\$\{encodeURIComponent\(id\)\}`/);
  assert.match(api, /method: 'DELETE'/);
  assert.match(api, /listHistory: \(signal\?: AbortSignal\)/);
  assert.match(api, /getHistory: \(id: string, signal\?: AbortSignal\)/);
  assert.match(api, /deleteHistory: \(id: string\)/);
  assert.match(api, /requestJson<void>\(historyPath\(id\), \{/);
  assert.match(
    api,
    /export interface AssistantHistoryEntry \{[\s\S]*?userMessage\?: string;[\s\S]*?messages\?: string\[\];[\s\S]*?tools\?: AssistantToolActivity\[\];[\s\S]*?links\?: AssistantPanelLink\[\];[\s\S]*?notice\?: string;/,
  );
  assert.match(api, /export type AssistantToolStatus = 'success' \| 'error' \| 'waiting' \| 'skipped' \| 'rejected';/);

  const history = readSource('src/assistant/AssistantHistory.tsx');
  assert.match(
    history,
    /<Modal[\s\S]*?title="删除历史对话"[\s\S]*?okText=\{deleteError !== null \? '重试删除' : '删除'\}[\s\S]*?okType="danger"[\s\S]*?confirmLoading=\{deleteBusy\}/,
  );
  assert.match(history, /pendingDelete\.id === conversation\.conversationId/);
  assert.match(history, /已提交的实例操作不会因删除历史而撤回/);
  assert.match(history, /<AssistantTranscript entries=\{entries\} onOpenInstance=\{openInstanceLink\} readOnly \/>/);
  for (const forbidden of ['<TextArea', 'AssistantRiskApproval', 'AssistantInteractionCard', 'sendMessage(', 'interact(']) {
    assert.equal(history.includes(forbidden), false, `历史视图不应包含活跃对话操作：${forbidden}`);
  }
  assert.match(history, /<Skeleton/);
  assert.match(history, /<Empty/);
  assert.match(history, /<InlineNotice/);
  assert.match(history, /onClick=\{reloadHistory\}/);
  assert.match(history, /onClick=\{reloadHistoryDetail\}/);
  assert.match(history, /返回列表/);
  assert.match(history, /role="document"/);
  assert.match(history, /历史记录只读/);
  assert.match(history, /归档中“当时等待处理”的工具仅表示当时状态，不可继续处理/);
  assert.match(history, /刷新历史对话失败/);
  assert.match(history, /读取历史对话失败/);
});

test('源码约定：历史读取有票号与中止控制，删除成功后同步清理当前对话与迟到列表', () => {
  const provider = readSource('src/assistant/AssistantProvider.tsx');
  assert.match(provider, /historyLoadRef\.current !== ticket/);
  assert.match(provider, /historyDetailLoadRef\.current !== ticket/);
  assert.match(provider, /historyAbortRef\.current\?\.abort\(\)/);
  assert.match(provider, /historyDetailAbortRef\.current\?\.abort\(\)/);
  assert.match(provider, /historyLoadRef\.current \+= 1/);
  assert.match(provider, /reconcileAfterHistoryDelete\(conversationRef\.current, id\)/);
  assert.match(provider, /deleteInFlightRef\.current = true/);
  assert.match(provider, /status === 404/);
  assert.match(provider, /status === 409/);
  assert.match(provider, /await assistantApi\.deleteHistory\(id\)/);
  assert.match(provider, /if \(status === 404\) \{/);
  assert.match(provider, /setFullscreen\(false\)/);
  assert.match(provider, /onOpenInstance\(target\)/);
  assert.match(provider, /skipDockFocusRef\.current = true/);
  assert.match(
    provider,
    /<AssistantDock skipFocusOnCloseRef=\{skipDockFocusRef\} showFab=\{dockVisible\} \/>/,
    '面板始终挂载，常驻入口只控制按钮显示，场景入口仍可打开面板',
  );
  assert.match(provider, /setHistoryDetail\(EMPTY_HISTORY_DETAIL\)/);
  assert.match(
    provider,
    /useEffect\(\(\) => \{[\s\S]*?mountedRef\.current = false;[\s\S]*?historyAbortRef\.current\?\.abort\(\);[\s\S]*?historyDetailAbortRef\.current\?\.abort\(\);[\s\S]*?deleteInFlightRef\.current = false;[\s\S]*?\}, \[\]\);/,
  );
});

test('源码约定：个人中心控制 AI 助手常驻入口，默认开启，关闭只隐藏入口并保留会话状态', () => {
  const profile = readSource('src/pages/ProfilePage.tsx');
  const provider = readSource('src/assistant/AssistantProvider.tsx');
  const session = readSource('src/auth/SessionProvider.tsx');
  const adminApi = readSource('src/api/admin.ts');
  const contract = readSource('src/federation/contract.ts');
  const app = readSource('src/App.tsx');

  assert.match(contract, /assistantDockVisible: boolean;/);
  assert.match(app, /dockVisible=\{user\.assistantDockVisible !== false\}/);
  assert.match(provider, /dockVisible = true/);
  assert.match(provider, /if \(!dockVisible\) \{\s*setOpen\(false\);\s*setFullscreen\(false\);\s*\}/);
  assert.match(provider, /<AssistantDock skipFocusOnCloseRef=\{skipDockFocusRef\} showFab=\{dockVisible\} \/>/);
  assert.match(profile, /const assistantDockVisible = user\.assistantDockVisible !== false;/);
  assert.match(profile, /<Switch[\s\S]*?checked=\{assistantDockVisible\}[\s\S]*?loading=\{assistantDockSaving\}[\s\S]*?aria-label="显示右下角 AI 助手常驻入口"/);
  assert.match(profile, /默认开启。关闭后右下角不再显示常驻的 AI 助手/);
  assert.match(profile, /已保存的模型配置、历史对话、专用 MCP Key 和已提交任务不受影响/);
  assert.match(adminApi, /setAssistantDockVisible: \(visible: boolean\)/);
  assert.match(adminApi, /'\/api\/v1\/me\/assistant-dock'/);
  assert.match(session, /setState\(\(previous\) => \{[\s\S]*?assistantDockVisible: saved\.visible/);
});

test('源码约定：只对助手消息做安全 Markdown，无 HTML 注入、无远程资源与模型链接导航', () => {
  const md = readSource('src/assistant/AssistantMarkdown.tsx');
  const parser = readSource('src/assistant/markdown.ts');
  const transcript = readSource('src/assistant/AssistantTranscript.tsx');
  assert.match(parser, /import \{ unified \} from 'unified';/);
  assert.match(parser, /import remarkParse from 'remark-parse';/);
  assert.match(parser, /import remarkGfm from 'remark-gfm';/);
  assert.equal(/<(a|img)\b/.test(md), false, 'Markdown 渲染器不生成链接或图片元素');
  assert.equal(/(href|src)=/.test(md), false);
  assert.equal(/window\.open|location\.hash|href=/.test(transcript), false, '模型文本与记录区不直接导航');
  assert.equal(transcript.includes('useEffect'), false, '实例入口不自动导航');
  assert.match(transcript, /onClick=\{\(\) => onOpenInstance\(link\.instanceId\)\}/);
  assert.match(transcript, /role="group" aria-label="可前往的实例"/);
  // 工具进度由 AssistantToolProgress 呈现：同一轮一个标题、默认折叠、可展开核对独立真实调用
  assert.match(transcript, /<AssistantToolProgress/);
  assert.match(transcript, /tools=\{entry\.tools\}/);
  assert.match(transcript, /readOnly=\{readOnly\}/);
  assert.match(transcript, /live=\{!readOnly && live !== null && live\.toolEntryId === entry\.id \? live : null\}/);
  const progress = readSource('src/assistant/AssistantToolProgress.tsx');
  const modelSource = readSource('src/assistant/model.ts');
  assert.match(progress, /useState\(false\)/, '进度明细默认折叠');
  assert.match(progress, /<h4 className=\{styles\.toolProgressHeading\}>/);
  assert.match(progress, /aria-expanded=\{expanded\}/);
  assert.match(progress, /aria-controls=\{detailsId\}/);
  assert.match(progress, /id=\{detailsId\} className=\{styles\.toolDetails\} hidden=\{!expanded\}/);
  assert.match(progress, /aria-label=\{readOnly \? '工具调用记录（历史）' : '工具调用记录'\}/);
  assert.match(progress, /\{view\.title\}/);
  assert.match(progress, /color=\{view\.status\.tone\}/);
  assert.match(progress, /\{view\.status\.label\}/);
  assert.match(progress, /\{view\.counts\}/);
  assert.match(progress, /\{view\.retryMessage\}/);
  assert.match(progress, /toolActivityTitle\(tool\)/);
  assert.match(progress, /sanitizeToolName\(tool\.name\)/);
  assert.match(progress, /toolWaitingMode\(readOnly, live\)/);
  assert.match(progress, /toolStatusView\(tool\.status, waiting\)/);
  assert.match(progress, /color=\{meta\.tone\}/);
  assert.equal(progress.includes('dangerouslySetInnerHTML'), false);
  // 工具状态不把调用回执说成业务完成或失败；历史中的 waiting 不显示成仍在等待
  assert.match(modelSource, /success: \{ label: '调用成功', tone: 'green' \}/);
  assert.match(modelSource, /error: \{ label: '调用未成功', tone: 'red' \}/);
  assert.match(modelSource, /pending: \{ label: '等待你的处理', tone: 'amber' \}/);
  assert.match(modelSource, /static: \{ label: '当时等待处理', tone: 'grey' \}/);
  assert.match(modelSource, /stopped: \{ label: '等待已停止', tone: 'grey' \}/);
  assert.match(modelSource, /icon: 'stopped', label: '已停止', tone: 'grey'/);
  assert.match(modelSource, /icon: 'retry', label: '等待重试', tone: 'amber'/);
  assert.match(modelSource, /DEFAULT_RETRY_MESSAGE = '模型服务暂时不可用。'/);
  assert.match(modelSource, /return `约 \$\{Math\.ceil\(delayMs \/ 1000\)\} 秒后自动重试`;/);
  assert.match(modelSource, /retryMessage: live !== null && live\.busy && live\.retry !== null \? retryDisplayText\(live\.retry\) : null/);
  // 实例入口可见展示实例编号（长编号可折行，title 保留完整值）
  assert.match(transcript, /title=\{link\.instanceId\}/);
  assert.match(transcript, /编号：\{link\.instanceId\}/);
  assert.match(transcript, /aria-label=\{`前往实例详情：\$\{link\.label\}（实例编号 \$\{link\.instanceId\}/);
  const pkg = JSON.parse(readSource('package.json'));
  assert.ok(pkg.dependencies['remark-parse']);
  assert.ok(pkg.dependencies['remark-gfm']);
  assert.ok(pkg.dependencies['unified']);
  const lock = JSON.parse(readSource('package-lock.json'));
  assert.ok(lock.packages[''].dependencies['remark-parse']);
  assert.ok(lock.packages[''].dependencies['remark-gfm']);
  assert.ok(lock.packages[''].dependencies['unified']);
  assert.equal(lock.packages['node_modules/remark-parse'].dev, undefined, '解析器随生产依赖安装');
});

test('源码约定：风险卡在决定按钮之前完整展示后端操作详情；参数不设内部滚动，随审批区整体折行滚动', () => {
  const risk = readSource('src/assistant/AssistantRiskApproval.tsx');
  const css = readSource('src/assistant/assistant.module.css');
  assert.match(risk, /typeof interaction\.details === 'string' && interaction\.details\.trim\(\) !== ''/);
  assert.match(risk, /<pre className=\{styles\.riskDetails\}>\s+\{interaction\.details\}\s+<\/pre>/);
  const factsIndex = risk.indexOf('styles.riskFacts');
  const detailsIndex = risk.indexOf('styles.riskDetails');
  const actionsIndex = risk.indexOf('styles.riskActions');
  const approveIndex = risk.lastIndexOf('批准执行');
  assert.ok(
    factsIndex > 0 && factsIndex < detailsIndex && detailsIndex < actionsIndex && actionsIndex < approveIndex,
    '对象/操作/影响 → 请求预览 → 决定按钮按顺序展示',
  );
  assert.equal(/<pre[^>]*tabIndex/.test(risk), false, '参数不再另设独立滚动焦点，统一由外层审批区滚动');
  assert.equal(risk.includes('AssistantMarkdown'), false, '详情保持纯文本，不按 Markdown 渲染');
  const detailsRule = css.match(/\.riskDetails \{([\s\S]*?)\}/)?.[1] ?? '';
  assert.match(
    detailsRule,
    /white-space: pre-wrap;[\s\S]*?overflow-wrap: anywhere;[\s\S]*?word-break: break-word;[\s\S]*?tab-size: 2;/,
  );
  assert.equal(/max-height|overflow-x|overflow-y|overscroll/.test(detailsRule), false, '参数不设高度上限、内部滚动或嵌套滚动隔离');
  assert.equal(css.includes('.riskDetails:focus-visible'), false);
});

test('源码约定：助手全屏与历史视图交互可达，键盘 Esc 先退出全屏，导航后目标页可见', () => {
  const dock = readSource('src/assistant/AssistantDock.tsx');
  assert.match(
    dock,
    /className=\{fullscreen \? `\$\{styles\.panel\} \$\{styles\.panelFullscreen\}` : styles\.panel\}/,
  );
  assert.match(dock, /aria-pressed=\{fullscreen\}/);
  assert.match(dock, /content=\{fullscreen \? '退出全屏，回到浮动面板' : '全屏显示助手'\}/);
  assert.match(
    dock,
    /if \(fullscreen\) \{\s*event\.preventDefault\(\);\s*exitFullscreen\(\);\s*\} else \{\s*closePanel\(\);\s*\}/,
  );
  assert.match(dock, /<AssistantHistoryList \/>/);
  assert.match(dock, /<AssistantHistoryDetail \/>/);
  assert.match(dock, /历史只读/);
  assert.match(dock, /showFab && !\(open && fullscreen\) \? \(/);
  assert.match(dock, /showFab\?: boolean;/);
  assert.match(dock, /if \(!skipFocus\) \{\s*document\.getElementById\(FAB_ID\)\?\.focus/);
  assert.match(dock, /aria-label="历史对话"/);
  assert.match(dock, /aria-label="返回当前对话"/);

  const css = readSource('src/assistant/assistant.module.css');
  assert.match(
    css,
    /\.panel\.panelFullscreen \{[\s\S]*?top: 0;[\s\S]*?right: 0;[\s\S]*?bottom: 0;[\s\S]*?left: 0;[\s\S]*?z-index: 950;/,
  );
  assert.match(css, /padding-left: max\(16px, calc\(\(100% - 920px\) \/ 2\)\);/);
  assert.match(css, /\.historyOpen:focus-visible/);
  assert.match(css, /\.historyScroll \{[\s\S]*?overflow-y: auto;/);
  assert.match(css, /\.mdCodeBlock:focus-visible,\s*\.mdTableWrap:focus-visible/);
  assert.match(css, /\.mdTableWrap \{[\s\S]*?overflow-x: auto;/);
  assert.match(css, /\.toolStatus \{[\s\S]*?white-space: nowrap;/);
});

test('源码约定：工具进度标题可访问且默认折叠，停止只在可停止时出现、不中断交互提交，接口保留单请求超时', () => {
  const chat = readSource('src/assistant/AssistantChat.tsx');
  const provider = readSource('src/assistant/AssistantProvider.tsx');
  const api = readSource('src/api/assistant.ts');
  const transcript = readSource('src/assistant/AssistantTranscript.tsx');
  const progress = readSource('src/assistant/AssistantToolProgress.tsx');
  const modelSource = readSource('src/assistant/model.ts');
  const css = readSource('src/assistant/assistant.module.css');

  // 工具进度标题：原生 button + aria-expanded/aria-controls，标题层级 h4，明细区默认 hidden，焦点可见
  assert.match(progress, /<Tag size="small" type="light" color=\{view\.status\.tone\} className=\{styles\.toolStatus\}>/);
  assert.match(progress, /aria-label="本组工具调用明细"/);
  assert.match(progress, /IconChevronDown[\s\S]*IconChevronRight|IconChevronRight[\s\S]*IconChevronDown/);
  assert.match(css, /\.toolProgressToggle:focus-visible \{[\s\S]*?outline: 2px solid var\(--semi-color-focus-border\);/);
  assert.match(css, /\.toolDetails\[hidden\] \{[\s\S]*?display: none;/);
  assert.match(css, /\.toolProgressTitle \{[\s\S]*?overflow-wrap: anywhere;[\s\S]*?word-break: break-word;/);
  assert.match(css, /\.toolRawName \{[\s\S]*?overflow-wrap: anywhere;/);
  assert.match(css, /\.stopNotice \{[\s\S]*?overflow-wrap: anywhere;/);
  // 工具组跟随模型中间文字的实际位置，不再固定吸顶；历史只读不传 live
  assert.equal(progress.includes('toolProgressPinned'), false);
  assert.equal(css.includes('.toolProgressPinned'), false);
  assert.match(progress, /className=\{styles\.toolProgress\}/);
  // 历史只读不传 live；活跃对话只把实时状态给当前轮次的进度标题
  assert.match(transcript, /live=\{!readOnly && live !== null && live\.toolEntryId === entry\.id \? live : null\}/);
  // 停止按钮：只有 canStop（模型/继续请求在途、重试或任务等待）时显示，带可见「停止」文字与停止图标
  assert.match(
    chat,
    /\{canStop \? \([\s\S]*?<Tooltip[\s\S]*?<Button[\s\S]*?icon=\{<IconStop aria-hidden="true" \/>\}[\s\S]*?onClick=\{stopConversation\}[\s\S]*?停止[\s\S]*?<\/Button>[\s\S]*?<\/Tooltip>[\s\S]*?\) : null\}/,
  );
  assert.match(chat, /停止当前处理、重试或任务等待；不会撤回消息、审批或取消任务/);
  // 手动停止后不再有「继续处理」按钮或强制继续态：输入与发送恢复，停止说明与忙冲突提示各只渲染一处
  assert.equal(chat.includes('>继续处理<'), false);
  assert.equal(chat.includes('continueConversation'), false);
  assert.equal(chat.includes('awaitingContinue'), false);
  assert.match(chat, /\{sendNotice !== null \? \([\s\S]*?role="status"[\s\S]*?\{sendNotice\}[\s\S]*?\) : null\}/);
  assert.equal((chat.match(/role="status"/g) ?? []).length >= 1, true);
  assert.equal(chat.includes('已停止等待。首次请求'), false, '无编号停止说明只在 reducer 记录里出现一次，避免重复播报');
  assert.match(modelSource, /首次请求还没有取得对话编号，可以输入新消息开始新对话/);
  assert.match(modelSource, /已停止自动等待「\$\{state\.taskWait\.title\}」，原操作编号：\$\{state\.taskWait\.requestId\}/);
  assert.match(modelSource, /不会取消已提交的任务/);
  assert.match(chat, /{busy && !hasTurnTools && conversation\.taskWait === null \? \(/);
  assert.match(chat, /if \(conversation\.retry !== null\) return retryDisplayText\(conversation\.retry\);/);
  assert.match(chat, /document\.activeElement === document\.body/);
  // 停止后取消重试等待与后续派发：Provider 先校验 canStopConversation（交互提交在途为假），推进代次、清引用再中止请求，状态只派发一次 stop
  assert.match(
    provider,
    /if \(!canStopConversation\(current\)\) return;\s*generationRef\.current \+= 1;\s*const controller = abortRef\.current;\s*abortRef\.current = null;\s*inFlightRef\.current = false;\s*controller\?\.abort\(\);\s*setSendNotice\(null\);\s*applyConversationAction\(\{ type: 'stop' \}\);/,
  );
  assert.equal((provider.match(/applyConversationAction\(\{ type: 'stop' \}\)/g) ?? []).length, 1);
  // 旧驱动收尾受代次保护：停止后迟到的 finally 不能解开新一轮的 busy 或清掉新请求的 abortRef
  assert.match(provider, /if \(generationRef\.current === generation\) \{\s*if \(abortRef\.current === controller\) abortRef\.current = null;\s*inFlightRef\.current = false;/);
  // 手动停止后首条新消息用停止意图构造 abandonPending，不另存状态；成功响应前 stopped 已清，但请求在发送时已构造
  assert.match(
    provider,
    /const withDetail = activeInstanceDetailMessage\(detailScopeRef\.current, draft\);\s*const outbound = withDetail \?\? messageDraft;/,
  );
  assert.match(provider, /buildMessageRequest\(current\.conversationId, outbound, current\.stopped\)/);
  assert.match(modelSource, /return abandonPending \? \{ conversationId, message, abandonPending: true \} : \{ conversationId, message \};/);
  // 受理竞争 409：只在首请求调用失败时交给 recover，回滚到停止后的状态并回填草稿，不自动重发、不改写旧工具记录
  assert.match(modelSource, /if \(request === runner\.initialRequest && runner\.recover !== undefined && runner\.recover\(error\) === true\) \{\s*return;\s*\}/);
  assert.match(provider, /if \(!isAssistantBusyConflict\(error\)\) return false;\s*commitConversation\(current\);/);
  assert.match(provider, /setSendNotice\('上一条处理还没有结束，这条消息没有被受理，也没有自动重发。消息已放回输入框，请稍候手动再次发送。'\)/);
  assert.equal(provider.includes('continueConversation'), false);
  assert.match(provider, /wait: waitForRetry/);
  assert.match(provider, /callTurn: \(request, signal\) => assistantApi\.turn\(request, signal\)/);
  assert.match(provider, /stopConversation,/);
  assert.match(provider, /canStopConversation\(conversation\)/);
  assert.match(provider, /if \(!canResetConversation\(conversationRef\.current\)\) return;/);
  // 既有重试等待的计时器在 signal 中止时清理，不再续发
  assert.match(modelSource, /clearTimeout\(timer\)/);
  assert.match(modelSource, /signal\.addEventListener\('abort', onAbort, \{ once: true \}\)/);
  assert.equal(modelSource.includes('MAX_AUTO_CONTINUES'), false, '前端不再保留自动续步次数上限');
  assert.equal(modelSource.includes('maxAutoContinues'), false);
  // 接口：单次请求仍为 120s 超时；turn 传 AbortSignal；新增字段保持可选以兼容旧响应/归档
  assert.match(api, /const TURN_TIMEOUT_MS = 120_000;/);
  assert.match(api, /title\?: string;/);
  assert.match(api, /retryAfterMs\?: number;/);
  assert.match(api, /retryMessage\?: string;/);
  assert.match(api, /taskWait\?: AssistantTaskWait;/);
  assert.match(api, /pollAfterMs: number;/);
  assert.match(api, /turn: \(body: AssistantTurnRequest, signal\?: AbortSignal\)/);
  assert.match(api, /requestJson<unknown>\('\/api\/v1\/assistant\/turn'/);
});

test('源码约定：审批区在小窗与全屏都能滚动读全详情，决定按钮在正常文档流不吸底覆盖，键盘可达且安全门禁不变', () => {
  const chat = readSource('src/assistant/AssistantChat.tsx');
  const risk = readSource('src/assistant/AssistantRiskApproval.tsx');
  const css = readSource('src/assistant/assistant.module.css');
  const actionsRule = css.match(/\.riskActions \{([\s\S]*?)\}/)?.[1] ?? '';
  const factsRule = css.match(/\.riskFact dd \{([\s\S]*?)\}/)?.[1] ?? '';

  // 有交互时切换布局类；交互区本身可聚焦、可滚动，具备区域语义与可见焦点
  assert.match(
    chat,
    /className=\{interaction !== null \? `\$\{styles\.chat\} \$\{styles\.chatWithInteraction\}` : styles\.chat\}/,
  );
  assert.match(
    chat,
    /className=\{styles\.interactionAnchor\}[\s\S]*?tabIndex=\{0\}[\s\S]*?role="region"[\s\S]*?aria-label=\{interaction\.kind === 'risk' \? '操作审批区，可滚动查看完整内容' : '交互回复区，可滚动查看完整内容'\}/,
  );
  assert.match(
    css,
    /\.interactionAnchor \{[\s\S]*?min-height: 0;[\s\S]*?max-height: 58%;[\s\S]*?overflow-y: auto;[\s\S]*?overscroll-behavior: contain;[\s\S]*?padding: 10px 12px 12px;[\s\S]*?scroll-padding-block: 12px;/,
  );
  assert.match(css, /\.interactionAnchor:focus-visible \{[\s\S]*?outline: 2px solid var\(--semi-color-focus-border\);/);
  // 待交互时记录区让出高度（basis 0、可收到 0）：审批/提问区按内容占满可用空间，小窗最多 58%、全屏最多 78%，超出由交互区自身滚动
  assert.match(css, /\.chatWithInteraction \.transcript \{\s*flex: 1 1 0;\s*min-height: 0;\s*\}/);
  assert.match(css, /\.panelFullscreen \.chatWithInteraction \.interactionAnchor \{[\s\S]*?max-height: 78%;/);
  assert.equal(css.includes('.panelFullscreen .riskDetails'), false, '全屏不再给参数另设内部高度上限');
  // 标题/提醒/事实/详情均可换行完整阅读，不省略、不设内部裁剪
  assert.match(css, /\.riskZone \{[\s\S]*?min-width: 0;/);
  assert.match(css, /\.riskTitle \{[\s\S]*?overflow-wrap: anywhere;[\s\S]*?word-break: break-word;/);
  assert.match(css, /\.riskHint \{[\s\S]*?overflow-wrap: anywhere;[\s\S]*?word-break: break-word;/);
  assert.match(css, /\.riskSection \{[\s\S]*?min-width: 0;/);
  assert.match(factsRule, /white-space: pre-wrap;[\s\S]*?overflow-wrap: anywhere;[\s\S]*?word-break: break-word;/);
  // 决定按钮排在全部详情之后走正常文档流：不再 sticky 吸底遮住对象/影响/参数，滚动到末尾即可见/可点/可 Tab
  assert.match(risk, /className=\{`\$\{styles\.cardActions\} \$\{styles\.riskActions\}`\}/);
  assert.match(actionsRule, /flex: none;/);
  assert.equal(/position: sticky|z-index|bottom:/.test(actionsRule), false, '决定按钮不吸底覆盖详情');
  const detailsRule = css.match(/\.riskDetails \{([\s\S]*?)\}/)?.[1] ?? '';
  assert.match(detailsRule, /white-space: pre-wrap;/);
  assert.equal(/max-height|overflow-x|overflow-y|overscroll/.test(detailsRule), false, '参数随审批区整体滚动，不形成嵌套滚动');
  assert.match(risk, /详情较长时，请在本区内滚动查看完整的目标、影响与参数/, '审批区可见文案提示可在本区内滚动查看完整详情');
  // 触屏滚动到审批区两端不带动外页；键盘焦点到按钮时按 scroll-padding 留出可见边距
  assert.match(css, /\.interactionAnchor \{[\s\S]*?overscroll-behavior: contain;[\s\S]*?scroll-padding-block: 12px;/);

  // 固定审批安全逻辑：仅信息齐全才可批准，提交后 busy/locked 锁定两键且按钮不自动聚焦
  assert.match(risk, /const ready = isApprovalReady\(interaction\);/);
  assert.match(risk, /const approveDisabled = busy \? !approveLoading : locked \|\| !ready;/);
  assert.match(risk, /const denyDisabled = busy \? !denyLoading : locked;/);
  assert.match(risk, /onClick=\{onApprove\}/);
  assert.match(risk, /onClick=\{onDeny\}/);
  assert.equal(risk.includes('autoFocus'), false, '审批区出现时不自动聚焦危险按钮');
  assert.equal(risk.includes('skip'), false, '风险审批不提供跳过');
});

test('源码约定：任务等待卡显示等待中/标题/进度/原编号与中文阶段，不提供再次批准，第二阶段只续发原会话', () => {
  const task = readSource('src/assistant/AssistantTaskWait.tsx');
  const chat = readSource('src/assistant/AssistantChat.tsx');
  const modelSource = readSource('src/assistant/model.ts');
  const css = readSource('src/assistant/assistant.module.css');

  assert.match(task, /role="status" aria-live="polite" aria-label="后台任务等待状态"/);
  assert.match(task, /<Tag size="small" type="light" color="blue" className=\{styles\.taskWaitTag\}>\s*等待中\s*<\/Tag>/);
  assert.match(task, /<span className=\{styles\.taskWaitTitle\}>\{task\.title\}<\/span>/);
  assert.match(
    task,
    /task\.progress !== undefined \? <p className=\{styles\.taskWaitProgress\}>\{task\.progress\}<\/p> : null/,
  );
  assert.match(task, /<span>阶段：\{taskPhaseLabel\(task\.phase\)\}<\/span>/);
  assert.match(task, /原编号：\{task\.requestId\}/);
  assert.match(task, /无需再次批准或提交/);
  assert.match(task, /「停止」只停止自动核对，不取消任务/);
  assert.equal(/<Button|<input|onClick|interact\(/.test(task), false, '任务等待卡没有批准、提交或重试入口');
  assert.match(chat, /\{conversation\.taskWait !== null \? <AssistantTaskWait task=\{conversation\.taskWait\} \/> : null\}/);
  assert.match(chat, /\{busy && !hasTurnTools && conversation\.taskWait === null \? \(/);
  assert.match(modelSource, /taskWait: response\.taskWait \?\? null/);
  assert.match(modelSource, /if \(plan\.kind === 'retry' \|\| plan\.kind === 'taskWait'\)/);
  assert.match(modelSource, /kind: 'retry',\s*delayMs: response\.retryAfterMs,/);
  assert.match(
    css,
    /\.taskWaitBar \{[\s\S]*?border: 1px solid color-mix\(in srgb, var\(--semi-color-primary\) 30%, var\(--semi-color-border\)\);[\s\S]*?background-color: color-mix\(in srgb, var\(--semi-color-primary-light-default\) 24%, var\(--semi-color-bg-1\)\);/,
  );
  assert.match(css, /\.taskWaitTitle \{[\s\S]*?overflow-wrap: anywhere;[\s\S]*?word-break: break-word;/);
  assert.match(css, /\.taskWaitProgress \{[\s\S]*?white-space: pre-wrap;[\s\S]*?overflow-wrap: anywhere;/);
  assert.match(css, /\.taskWaitId \{[\s\S]*?font-family: ui-monospace/);
  assert.match(css, /\.taskWaitHint \{[\s\S]*?overflow-wrap: anywhere;/);
  assert.match(css, /\.panelFullscreen \.recoveryBox,\s*\.panelFullscreen \.taskWaitBar \{/);
});

// ---------------------------------------------------------------------------
// 手动停止后的新消息：受理竞争 409、错误分类与迟到旧响应
// ---------------------------------------------------------------------------

test('受理竞争 409：只认“助手仍在处理请求”；首请求失败回填草稿且不自动重发，其他错误不回填', async () => {
  assert.equal(isAssistantBusyConflict({ status: 409, reason: '助手仍在处理请求，请等待结果；不要重新提交已确认的操作' }), true);
  assert.equal(isAssistantBusyConflict({ status: 409, reason: '对话已过期、不属于当前登录会话或配置已更新；请新建对话，已提交的操作请到任务中心核对' }), false);
  assert.equal(isAssistantBusyConflict({ status: 409, reason: '助手会话、设置或专用 MCP Key 已失效，请重新核对后新建对话' }), false);
  assert.equal(isAssistantBusyConflict({ status: 400, reason: '助手仍在处理请求' }), false);
  assert.equal(isAssistantBusyConflict(new SyntaxError('Unexpected token <')), false);

  // 停止后的状态：旧工具组、原受理提示与停止说明都在；新消息发出后首请求遇忙 409
  let stopped = conversationReducer(initialConversationState(), { type: 'message', text: '部署服务端' });
  stopped = conversationReducer(stopped, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      tools: [{ id: 't1', name: 'deployMinecraftGame', status: 'waiting', title: '部署 Minecraft Java 服务端' }],
      taskWait: taskWaitOf({ requestId: 'op-1', title: '部署 Minecraft Java 服务端', phase: 'running' }),
    }),
  });
  stopped = conversationReducer(stopped, { type: 'stop' });
  const draft = '查一下实例列表';
  const request = buildMessageRequest(stopped.conversationId, draft, stopped.stopped);
  assert.deepEqual(request, { conversationId: 'c1', message: draft, abandonPending: true });
  assert.equal(conversationReducer(stopped, { type: 'message', text: draft }).busy, true);
  const busy = Object.assign(
    new Error('请求被拒绝：/api/v1/assistant/turn 返回 409（助手仍在处理请求，请等待结果；不要重新提交已确认的操作）'),
    { status: 409, reason: '助手仍在处理请求，请等待结果；不要重新提交已确认的操作' },
  );
  let restored = conversationReducer(stopped, { type: 'message', text: draft });
  let draftBack = '';
  let notice = null;
  const calls = [];
  let waits = 0;
  await runAssistantTurn({
    initialRequest: request,
    signal: new AbortController().signal,
    isActive: () => true,
    callTurn: async (turn) => {
      calls.push(turn);
      throw busy;
    },
    wait: async () => {
      waits += 1;
      return true;
    },
    dispatch: (action) => {
      restored = conversationReducer(restored, action);
    },
    recover: (error) => {
      if (!isAssistantBusyConflict(error)) return false;
      restored = stopped;
      draftBack = draft;
      notice = '消息已放回输入框，请稍候手动再次发送。';
      return true;
    },
  });
  assert.deepEqual(calls, [request], '只发一次首请求，不自动重发也不续发 continue');
  assert.equal(waits, 0);
  assert.equal(restored, stopped, '回滚到停止后的同一状态：旧工具、原编号与停止意图都在');
  assert.equal(restored.entries.some((entry) => entry.kind === 'user' && entry.text === draft), false, '未受理的消息不留在记录里');
  assert.equal(draftBack, draft);
  assert.match(notice, /手动再次发送/);
  assert.equal(canSendMessage(restored, true), true);
  assert.equal(buildMessageRequest(restored.conversationId, draftBack, restored.stopped).abandonPending, true, '手动重发仍带放弃标记');

  // 其他 409：按实际原因失败，不交给受理竞争恢复（不回填草稿）
  const expired = Object.assign(new Error('请求被拒绝：/api/v1/assistant/turn 返回 409（对话已过期、不属于当前登录会话或配置已更新；请新建对话，已提交的操作请到任务中心核对）'), {
    status: 409,
    reason: '对话已过期、不属于当前登录会话或配置已更新；请新建对话，已提交的操作请到任务中心核对',
  });
  let expiredRecover = 0;
  const expiredActions = [];
  await runAssistantTurn({
    initialRequest: request,
    signal: new AbortController().signal,
    isActive: () => true,
    callTurn: async () => {
      throw expired;
    },
    wait: async () => true,
    dispatch: (action) => expiredActions.push(action),
    recover: (error) => {
      if (!isAssistantBusyConflict(error)) return false;
      expiredRecover += 1;
      return true;
    },
  });
  assert.equal(expiredRecover, 0);
  assert.deepEqual(expiredActions.map((action) => action.type), ['fail']);
  assert.match(expiredActions[0].error, /对话已过期/);

  // 响应解析错误不是 409：不交给 recover、不重试
  let parseRecover = 0;
  const parseActions = [];
  await runAssistantTurn({
    initialRequest: { message: '解析出错示例' },
    signal: new AbortController().signal,
    isActive: () => true,
    callTurn: async () => ({ conversationId: '', tools: 'not-an-array' }),
    wait: async () => true,
    dispatch: (action) => parseActions.push(action),
    recover: (error) => {
      parseRecover += 1;
      return isAssistantBusyConflict(error);
    },
  });
  assert.equal(parseRecover, 0);
  assert.deepEqual(parseActions.map((action) => action.type), ['fail']);
  assert.match(parseActions[0].error, /缺少对话编号/);

  // 只有首请求的调用失败可恢复：自然续步时才出现的忙 409 仍记为失败，不回填草稿
  let laterRecover = 0;
  const laterActions = [];
  let step = 0;
  await runAssistantTurn({
    initialRequest: { message: '第一步' },
    signal: new AbortController().signal,
    isActive: () => true,
    callTurn: async () => {
      step += 1;
      if (step === 1) return { conversationId: 'c1', continue: true, tools: [{ id: 't1', name: 'listInstances', status: 'success' }] };
      throw busy;
    },
    wait: async () => true,
    dispatch: (action) => laterActions.push(action),
    recover: () => {
      laterRecover += 1;
      return true;
    },
  });
  assert.equal(laterRecover, 0);
  assert.equal(step, 2);
  assert.deepEqual(laterActions.map((action) => action.type), ['response', 'fail']);
});

test('停止后的迟到旧响应不污染记录：中止后旧请求才返回的新工具不写入停止状态，新消息另起新组', async () => {
  const controller = new AbortController();
  let state = initialConversationState();
  const dispatch = (action) => {
    state = conversationReducer(state, action);
  };
  dispatch({ type: 'message', text: '先读取实例' });
  state = conversationReducer(state, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      messages: ['正在核对。'],
      tools: [{ id: 't-old', name: 'getInstance', status: 'success', title: '查询实例详情 生存服' }],
      continue: true,
    }),
  });
  let start;
  const started = new Promise((resolve) => {
    start = resolve;
  });
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  let generation = 0;
  const run = runAssistantTurn({
    initialRequest: { conversationId: 'c1', continue: true },
    signal: controller.signal,
    isActive: () => generation === 0,
    callTurn: () => {
      start();
      return pending;
    },
    wait: waitForRetry,
    dispatch,
  });
  await started;
  // Provider.stopConversation 的结果：推进代次使旧驱动失效，中止请求并记为停止（其收尾守卫由源码约定回归覆盖）
  generation += 1;
  controller.abort();
  dispatch({ type: 'stop' });
  const stoppedSnapshot = state;
  // 旧请求此刻才返回服务器已完成的一步
  release({ conversationId: 'c1', continue: true, tools: [{ id: 't-ghost', name: 'listInstances', status: 'success', title: '幽灵工具' }] });
  await run;
  assert.equal(state, stoppedSnapshot, '迟到响应不写入停止状态');
  assert.equal(JSON.stringify(state.entries).includes('t-ghost'), false);
  assert.equal(state.stopped, true);
  assert.equal(state.busy, false);
  assert.equal(state.entries.at(-1).kind, 'notice', '只有一条停止说明，不追加幽灵条目');
  assert.equal(stoppedSnapshot.entries.filter((entry) => entry.kind === 'tools').length, 1, '旧工具组原样保留');
  // 停止后的新消息与自然续步：旧工具组原位保留，新工具永远另起新组
  const nextRequest = buildMessageRequest(state.conversationId, '换个问题', state.stopped);
  assert.deepEqual(nextRequest, { conversationId: 'c1', message: '换个问题', abandonPending: true });
  let after = conversationReducer(state, { type: 'message', text: '换个问题' });
  after = conversationReducer(after, {
    type: 'response',
    response: normalizeTurnResponse({
      conversationId: 'c1',
      continue: true,
      tools: [{ id: 't-new', name: 'listInstances', status: 'success' }],
    }),
  });
  assert.deepEqual(
    after.entries.filter((entry) => entry.kind === 'tools').map((entry) => entry.tools.map((tool) => tool.id)),
    [['t-old'], ['t-new']],
  );
});

// ---------------------------------------------------------------------------
// 对话记录自动跟随真实底部（聊天滚动与布局，零 DOM 纯逻辑 + 源码约定）
// ---------------------------------------------------------------------------

test('滚动跟随判定：可滚动余量不超过容差即在底部，短内容与过冲也视为底部，向上阅读返回 false', () => {
  assert.equal(TRANSCRIPT_BOTTOM_TOLERANCE, 24);
  const at = (scrollTop, scrollHeight, clientHeight) => isTranscriptAtBottom({ scrollTop, scrollHeight, clientHeight });
  assert.equal(at(0, 100, 400), true, '内容不足一屏（余量为负）仍在底部');
  assert.equal(at(0, 500, 500), true);
  assert.equal(at(600, 1000, 400), true, '恰好底部');
  assert.equal(at(576, 1000, 400), true, '距底 24px 容差内仍跟随');
  assert.equal(at(575, 1000, 400), false, '距底 25px：已向上阅读，不强拉');
  assert.equal(at(575.5, 1000, 400), false, '高 DPI 亚像素不越过容差');
  assert.equal(at(900, 1000, 400), true, '内容刚变短或 scrollTop 过冲（浏览器夹取）时视为底部');
  assert.equal(at(-12, 120, 400), true, '短内容回弹越界仍在底部');
  assert.equal(at(0, 2000, 400), false, '长内容顶部阅读中');
  assert.equal(at(560, 2000, 400), false, '距底 40px 向上阅读中');
  assert.equal(at(1580, 2000, 400), true, '用户回到底部容差内（距底 20px）恢复跟随');
  // 同一 scrollTop 下可视区变矮会增大余量；布局跟随会先重贴到底，之后判定才重新在底部
  assert.equal(at(600, 1000, 300), false, '可视区变矮而未重贴时余量 100px');
  assert.equal(at(700, 1000, 300), true, '贴底后余量为 0');
});

test('源码约定：跟随真实底部——内容不压缩、双路尺寸观察、向上阅读不强拉、仅发送非空新消息恢复跟随、不滚外页不抢焦点', () => {
  const chat = readSource('src/assistant/AssistantChat.tsx');
  const css = readSource('src/assistant/assistant.module.css');
  const follow = readSource('src/assistant/scrollFollow.ts');
  // 近底公式只有一处；组件不复制容差或自己再算一遍可滚动高度
  assert.match(follow, /return metrics\.scrollHeight - metrics\.clientHeight - metrics\.scrollTop <= TRANSCRIPT_BOTTOM_TOLERANCE;/);
  assert.match(chat, /import \{ isTranscriptAtBottom \} from '\.\/scrollFollow';/);
  assert.equal(/TRANSCRIPT_BOTTOM_TOLERANCE\s*=|scrollHeight\s*-\s*(?:element|metrics)\.clientHeight/.test(chat), false);

  // 布局：记录区仍是唯一滚动容器；内容是不可压缩的一列，工具组在聊天与历史记录里都不再被 flex 压缩裁剪
  assert.match(css, /\.transcript \{[\s\S]*?overflow-y: auto;/);
  assert.match(css, /\.transcriptContent \{\s*flex: 0 0 auto;[\s\S]*?display: flex;[\s\S]*?flex-direction: column;[\s\S]*?gap: 10px;[\s\S]*?min-width: 0;\s*\}/);
  assert.match(css, /\.transcriptContent > \* \{\s*flex: none;\s*\}/);
  assert.match(css, /\.toolProgress \{\s*flex: none;[\s\S]*?overflow: hidden;/);
  assert.match(chat, /className=\{styles\.transcriptContent\} ref=\{transcriptContentRef\}/);
  assert.match(chat, /onScroll=\{handleTranscriptScroll\}/);

  // 跟随标记仅由记录区滚动位置与发送非空新消息更新；贴底前先看标记，且只写记录区自身 scrollTop
  assert.match(chat, /const followBottomRef = useRef\(true\)/);
  assert.match(chat, /followBottomRef\.current = isTranscriptAtBottom\(element\)/);
  assert.match(
    chat,
    /const pinTranscriptToBottom = \(\) => \{\s*if \(!followBottomRef\.current\) return;\s*const element = transcriptRef\.current;\s*(?:\/\/[^\n]*\n\s*)?if \(element !== null\) element\.scrollTop = element\.scrollHeight;\s*\};/,
  );
  assert.equal((chat.match(/followBottomRef\.current = true;/g) ?? []).length, 1, '只有真正发送非空新消息才恢复跟随，停止/审批/交互不拉回');
  assert.match(
    chat,
    /const submitMessage = \(\) => \{\s*if \(!canSend \|\| messageDraft\.trim\(\) === ''\) return;\s*followBottomRef\.current = true;\s*sendMessage\(\);\s*\};/,
  );
  assert.match(chat, /const handleFormSubmit = \(event: FormEvent<HTMLFormElement>\) => \{\s*event\.preventDefault\(\);\s*submitMessage\(\);\s*\};/);
  assert.match(chat, /if \(!canSend\) return;\s*event\.preventDefault\(\);\s*submitMessage\(\);/, '发送按钮与 Enter 复用同一处理');

  // React 更新（新文字、工具组、待处理行等）后布局完成、绘制前贴底；旧的手挑依赖 useEffect 滚动已移除
  assert.match(chat, /useLayoutEffect\(\(\) => \{\s*if \(!transcriptReady\) return;\s*pinTranscriptToBottom\(\);\s*\}\);/);
  assert.equal(/useEffect\(\(\) => \{\s*const element = transcriptRef\.current;\s*if \(element !== null\) \{\s*element\.scrollTop/.test(chat), false);

  // 两路尺寸变化：观察记录区（可视区缩小：等待条/审批/输入区增高、窗口与全屏）与内容列（内容增长：工具明细展开等）
  assert.match(chat, /new ResizeObserver\(onResize\)/);
  assert.match(chat, /observer\.observe\(element\);\s*observer\.observe\(content\);\s*return \(\) => observer\.disconnect\(\);/);
  assert.match(chat, /const onResize = \(\) => \{\s*if \(followBottomRef\.current\) element\.scrollTop = element\.scrollHeight;\s*\};/);
  assert.match(chat, /window\.addEventListener\('resize', onResize\);\s*return \(\) => window\.removeEventListener\('resize', onResize\);/);

  // 只滚记录区自身：不滚动外页、不用 scrollIntoView；既有三处 preventScroll 焦点约束全部保留
  assert.equal(/scrollIntoView|window\.scroll|window\.scrollTo|scrollBy\(|documentElement\.scroll|document\.body\.scroll/.test(chat), false);
  assert.equal((chat.match(/preventScroll: true/g) ?? []).length, 3);
});
