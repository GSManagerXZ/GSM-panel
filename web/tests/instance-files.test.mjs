import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  archiveFormatForName,
  buildTextPreview,
  canAutoPreviewEntry,
  canTryTextPreviewEntry,
  clampWindowRect,
  defaultWindowRect,
  describeFileEntry,
  directTransferUrl,
  filterAndSortEntries,
  formatExactBytes,
  formatFileSize,
  joinPath,
  languageForPath,
  listQuery,
  MAX_TEXT_PREVIEW_BYTES,
  parentPath,
  parseEntrySize,
  preserveTextFormat,
  requestId,
  resizeWindowRect,
  resolveTransferUrl,
  scopeChanged,
  textFormat,
  transferUploadInit,
  validName,
} from '../src/pages/instances/detail/files/model.ts';

test('实例相对路径保持层级，名称不接受分隔符或上级', () => {
  assert.equal(joinPath('', '数据'), '数据');
  assert.equal(joinPath('目录', '文件.txt'), '目录/文件.txt');
  assert.equal(parentPath('目录/文件.txt'), '目录');
  assert.equal(parentPath('目录'), '');
  for (const name of ['', '.', '..', 'a/b', 'a\\b', 'a\0b']) assert.equal(validName(name), false);
  for (const name of ['hello world', '数据.zip', '.env']) assert.equal(validName(name), true);
});

test('压缩格式按长后缀识别，tgz 映射到 tar.gz', () => {
  for (const format of ['zip', '7z', 'tar', 'tar.gz', 'tar.xz', 'tar.bz2', 'gz', 'rar']) assert.equal(archiveFormatForName(`name.${format.toUpperCase()}`), format);
  assert.equal(archiveFormatForName('backup.tgz'), 'tar.gz');
  assert.equal(archiveFormatForName('backup.txt'), undefined);
});

test('根目录参数省略空值，仅明确的版本错误触发重置', () => {
  assert.equal(listQuery('', ''), '');
  assert.equal(listQuery('目录/a', '', 'v+1'), '?path=%E7%9B%AE%E5%BD%95%2Fa&scopeVersion=v%2B1');
  assert.equal(scopeChanged(409, '[FILE_SCOPE_CHANGED] 目录变化'), true);
  assert.equal(scopeChanged(409, '节点维护'), false);
  assert.equal(scopeChanged(500, '[FILE_SCOPE_CHANGED]'), false);
});

test('正文保留 BOM 和统一换行，混合换行仅供只读', () => {
  assert.equal(textFormat('\ufeffa\r\nb\r\n'), 'crlf');
  assert.equal(textFormat('a\nb'), 'lf');
  assert.equal(textFormat('a\r\nb\nc'), 'mixed');
  assert.equal(textFormat('a\rb'), 'mixed');
  assert.equal(preserveTextFormat('a\nb\nc', '\ufeffa\r\nb'), '\ufeffa\r\nb\r\nc');
  assert.equal(preserveTextFormat('a\r\nb', 'a\nb'), 'a\nb');
  assert.equal(languageForPath('server.properties'), 'ini');
  assert.equal(languageForPath('config.JSON'), 'javascript');
  assert.equal(languageForPath('unknown.bin'), 'plaintext');
});

test('操作编号是独立的 UUID v4', () => {
  const first = requestId();
  const second = requestId();
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(first, second);
});

test('节点票据仅接受明确的 HTTP(S)，HTTPS 页面不降级', () => {
  globalThis.location = { protocol: 'http:' };
  assert.equal(directTransferUrl('http://node.example:8000/file?ticket=abc'), 'http://node.example:8000/file?ticket=abc');
  assert.throws(() => directTransferUrl('javascript:alert(1)'));
  assert.throws(() => directTransferUrl('http://user:pass@node.example/'));
  assert.throws(() => directTransferUrl('http://node.example/#secret'));
  assert.throws(() => directTransferUrl('http://node.example/ bad'));
  assert.throws(() => directTransferUrl('http:\\node.example/path'));
  assert.throws(() => directTransferUrl('http://['));
  globalThis.location = { protocol: 'https:' };
  assert.throws(() => directTransferUrl('http://node.example/'));
  assert.equal(directTransferUrl('https://node.example/file'), 'https://node.example/file');
});

test('面板代理票据只接受绑定当前实例与本次编号的严格同源路径', () => {
  const binding = { instanceId: 'inst-1', transferId: 'op-2' };
  const path = '/api/v1/instances/inst-1/files/transfers/op-2/content';
  assert.deepEqual(resolveTransferUrl(path, binding), { mode: 'proxy', url: path });

  globalThis.location = { protocol: 'http:' };
  assert.deepEqual(resolveTransferUrl('http://node.example/ticket?ticket=abc', binding), {
    mode: 'direct',
    url: 'http://node.example/ticket?ticket=abc',
  });

  for (const bad of [
    '/api/v1/instances/inst-2/files/transfers/op-2/content',
    '/api/v1/instances/inst-1/files/transfers/op-3/content',
    '/api/v1/instances/inst-1/files/transfers/op-2/content/',
    '/api/v1/instances/inst-1/files/transfers/op-2/content?download=1',
    '/api/v1/instances/inst-1/files/transfers/op-2/content#frag',
    '//api/v1/instances/inst-1/files/transfers/op-2/content',
    '/api/v1/instances/inst-1/files/transfers/op-2/content/../content',
    '/api/v1/instances/inst-1/files/transfers/op-2/content%2F',
    '/API/v1/instances/inst-1/files/transfers/op-2/content',
    '/api/v1/instances/inst-1/files/other/op-2/content',
    '/api/v1/instances/inst-1/files/transfers/op-2/content\t',
    '/api/v1/instances/inst-1/files/transfers/op-2/content\\x',
    '/api/v1/instances/inst-1/files/transfers/%6fp-2/content',
  ]) {
    assert.throws(() => resolveTransferUrl(bad, binding), /编号|不匹配|无效/);
  }

  assert.throws(() => resolveTransferUrl(path, { instanceId: '', transferId: 'op-2' }), /编号/);
  assert.throws(() => resolveTransferUrl(path, { instanceId: 'inst-1', transferId: 'op/2' }), /编号/);
  assert.throws(() => resolveTransferUrl(path, { instanceId: 'inst-1', transferId: 'op?2' }), /编号/);
  assert.throws(
    () =>
      resolveTransferUrl('/api/v1/instances/../files/transfers/op-2/content', {
        instanceId: '..',
        transferId: 'op-2',
      }),
    /编号/,
  );
});

test('代理上传携带同源会话 Cookie，直连上传仍不带凭据且禁止重定向', () => {
  assert.deepEqual(transferUploadInit({ mode: 'proxy', url: '/api/v1/instances/inst-1/files/transfers/op-2/content' }), {
    method: 'PUT',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
  });
  assert.deepEqual(transferUploadInit({ mode: 'direct', url: 'http://node.example/ticket' }), {
    method: 'PUT',
    credentials: 'omit',
    mode: 'cors',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  });
});

test('文件大小解析与人类可读格式化处理非法值和单位边界', () => {
  assert.equal(parseEntrySize('0'), 0);
  assert.equal(parseEntrySize('1536'), 1536);
  assert.equal(parseEntrySize('-1'), null);
  assert.equal(parseEntrySize('abc'), null);
  assert.equal(formatFileSize('512'), '512 B');
  assert.equal(formatFileSize('1536'), '1.5 KiB');
  assert.equal(formatFileSize(String(120 * 1024)), '120 KiB');
  assert.equal(formatFileSize(String(2 * 1024 * 1024)), '2.0 MiB');
  assert.equal(formatFileSize(''), '—');
  assert.equal(formatExactBytes('12718'), '12,718 B');
});

test('文件类型分类与自动文本预览策略遵守 256 KiB 边界', () => {
  assert.equal(describeFileEntry({ name: 'world', kind: 'directory' }).category, 'directory');
  assert.equal(describeFileEntry({ name: 'link', kind: 'other' }).category, 'other');
  assert.equal(describeFileEntry({ name: 'server.properties', kind: 'file' }).category, 'config');
  assert.equal(describeFileEntry({ name: 'Dockerfile', kind: 'file' }).category, 'code');
  assert.equal(describeFileEntry({ name: 'latest.log', kind: 'file' }).category, 'log');
  assert.equal(describeFileEntry({ name: 'backup.tar.gz', kind: 'file' }).badge, 'TGZ');
  assert.equal(describeFileEntry({ name: 'icon.png', kind: 'file' }).likelyBinary, true);
  assert.equal(describeFileEntry({ name: 'logo.svg', kind: 'file' }).autoTextPreview, true);

  assert.equal(canAutoPreviewEntry({ name: 'config.yml', kind: 'file', size: '1024' }), true);
  assert.equal(canAutoPreviewEntry({ name: 'config.yml', kind: 'file', size: String(MAX_TEXT_PREVIEW_BYTES + 1) }), false);
  assert.equal(canAutoPreviewEntry({ name: 'server.jar', kind: 'file', size: '1024' }), false);
  assert.equal(canTryTextPreviewEntry({ name: 'custom.xyz', kind: 'file', size: '2048' }), true);
  assert.equal(canTryTextPreviewEntry({ name: 'custom.xyz', kind: 'file', size: String(MAX_TEXT_PREVIEW_BYTES + 1) }), false);
});

test('文本预览摘要规范化换行并按行与字符上限截断', () => {
  const empty = buildTextPreview('');
  assert.deepEqual(empty.lines, []);
  assert.equal(empty.totalLines, 0);
  assert.equal(empty.truncated, false);

  const summary = buildTextPreview('\ufeffline1\r\nline2\r\nline3\r\nline4', 2, 100);
  assert.deepEqual(summary.lines, ['line1', 'line2']);
  assert.equal(summary.totalLines, 4);
  assert.equal(summary.truncated, true);
});

test('筛选与排序保持目录在前、特殊条目在后并支持自然序与大小时间排序', () => {
  const entries = [
    { name: 'world10', kind: 'directory', size: '0', modifiedMs: 200 },
    { name: 'world2', kind: 'directory', size: '0', modifiedMs: 100 },
    { name: 'b.txt', kind: 'file', size: '200', modifiedMs: 300 },
    { name: 'a.txt', kind: 'file', size: '50', modifiedMs: 500 },
    { name: 'fifo', kind: 'other', size: '0' },
  ];

  const byName = filterAndSortEntries(entries, '', 'name', 'asc');
  assert.deepEqual(byName.map((e) => e.name), ['world2', 'world10', 'a.txt', 'b.txt', 'fifo']);

  const bySizeDesc = filterAndSortEntries(entries, '', 'size', 'desc');
  assert.deepEqual(bySizeDesc.map((e) => e.name), ['world10', 'world2', 'b.txt', 'a.txt', 'fifo']);

  const filtered = filterAndSortEntries(entries, 'TXT', 'modified', 'desc');
  assert.deepEqual(filtered.map((e) => e.name), ['a.txt', 'b.txt']);
});

test('独立浮动窗口几何约束与八向缩放保持视口边界与对边锚定', () => {
  const viewport = { width: 1280, height: 800 };
  const initial = defaultWindowRect(viewport, { width: 1000, height: 640 });
  assert.deepEqual(initial, { x: 140, y: 80, width: 1000, height: 640 });

  const clamped = clampWindowRect({ x: -50, y: 900, width: 2000, height: 900 }, viewport, {
    minWidth: 560,
    minHeight: 380,
    margin: 12,
  });
  assert.deepEqual(clamped, { x: 12, y: 12, width: 1256, height: 776 });

  const start = { x: 200, y: 120, width: 800, height: 500 };
  const resizedRight = resizeWindowRect(start, { width: 920, height: 560 }, 'bottomRight', viewport);
  assert.deepEqual(resizedRight, { x: 200, y: 120, width: 920, height: 560 });

  const resizedTopLeft = resizeWindowRect(start, { width: 900, height: 560 }, 'topLeft', viewport);
  assert.deepEqual(resizedTopLeft, { x: 100, y: 60, width: 900, height: 560 });
  assert.equal(resizedTopLeft.x + resizedTopLeft.width, start.x + start.width);
  assert.equal(resizedTopLeft.y + resizedTopLeft.height, start.y + start.height);
});

test('文件窗口磁盘写锁：上传与保存停用、保留草稿只读，删除继续可用', () => {
  const filesDialog = readFileSync(
    new URL('../src/pages/instances/detail/files/FilesDialog.tsx', import.meta.url),
    'utf8',
  );
  const previewPane = readFileSync(
    new URL('../src/pages/instances/detail/files/FilePreviewPane.tsx', import.meta.url),
    'utf8',
  );
  const uploads = readFileSync(
    new URL('../src/pages/instances/detail/files/useFileUploads.ts', import.meta.url),
    'utf8',
  );
  const batches = readFileSync(
    new URL('../src/pages/instances/detail/files/useFileBatches.ts', import.meta.url),
    'utf8',
  );
  const terminal = readFileSync(
    new URL('../src/pages/instances/detail/terminal/TerminalPanel.tsx', import.meta.url),
    'utf8',
  );
  // 打开/双击文本仍允许查看，但编辑器只读；保存按钮与 Ctrl+S 都不提交
  assert.match(
    filesDialog,
    /const editorReadOnly =[\s\S]{0,220}\|\| storageLocked\);/,
  );
  assert.match(filesDialog, /const save = async \(\) => \{[\s\S]{0,260}if \(storageLocked\)/);
  assert.match(filesDialog, /if \(storageLocked\) \{\s*setError\(storageBlockMessage\);\s*\} else if \(!editorReadOnly/);
  assert.match(
    filesDialog,
    /disabled=\{busy \|\| loading \|\| storageLocked \|\| !dirty \|\| editor\.stale/,
  );
  // 上传、拖放与批量发布走同一锁，且钩子层仍拒绝新提交
  assert.match(filesDialog, /event\.dataTransfer\.dropEffect = storageLocked \? 'none' : 'copy'/);
  assert.match(filesDialog, /if \(storageLocked\) \{\s*setError\(storageBlockMessage\);/);
  assert.match(uploads, /if \(h\.storageLocked\) return h\.storageBlockMessage;/);
  assert.match(batches, /if \(action !== 'delete' && h\.storageLocked\)/);
  // 删除入口与删除提交不附加磁盘锁条件
  assert.match(
    previewPane,
    /type="danger" icon=\{<IconDelete \/>\} disabled=\{disabled\} onClick=\{\(\) => onDelete\(entry\)\}/,
  );
  assert.match(batches, /const runDirect = useCallback\([\s\S]{0,260}if \(action !== 'delete' && h\.storageLocked\)/);
  // 终端仍可附着看输出，但输入在发送前被锁，不能写入
  assert.match(terminal, /if \(storageLockedRef\.current\) \{\s*setStatusNotice\(/);
  assert.match(terminal, /term\.options\.disableStdin = storageLocked/);
});
