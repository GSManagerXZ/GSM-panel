import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveFormatForName, joinPath, languageForPath, listQuery, parentPath, preserveTextFormat, requestId, scopeChanged, textFormat, transferUrl, validName } from '../src/pages/instances/detail/files/model.ts';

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
  assert.equal(transferUrl('http://node.example:8000/file?ticket=abc'), 'http://node.example:8000/file?ticket=abc');
  assert.throws(() => transferUrl('javascript:alert(1)'));
  assert.throws(() => transferUrl('http://user:pass@node.example/'));
  assert.throws(() => transferUrl('http://node.example/#secret'));
  assert.throws(() => transferUrl('http://node.example/ bad'));
  assert.throws(() => transferUrl('http:\\node.example/path'));
  globalThis.location = { protocol: 'https:' };
  assert.throws(() => transferUrl('http://node.example/'));
  assert.equal(transferUrl('https://node.example/file'), 'https://node.example/file');
});
