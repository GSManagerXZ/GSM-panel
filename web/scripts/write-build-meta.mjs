import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const files = ['index.html', 'package.json'];

for (const name of files) {
  if (!lstatSync(join(root, name)).isFile()) throw new Error(`不是普通文件: ${name}`);
}
if (!lstatSync(join(root, 'src')).isDirectory()) throw new Error('不是目录: src');

function collect(dir) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const name = dir + '/' + entry.name;
    if (entry.isDirectory()) collect(name);
    else if (!entry.isFile()) throw new Error(`不是普通文件: ${name}`);
    else if (entry.name !== '.DS_Store') files.push(name);
  }
}

// 保留 UTF-8 BOM，与 Go 端的逐字节换行替换一致。
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function normalizeSource(raw) {
  if (raw.includes(0)) return raw;
  let text;
  try {
    text = decoder.decode(raw);
  } catch (error) {
    if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
    return raw;
  }
  return Buffer.from(text.replaceAll('\r\n', '\n'));
}

collect('src');
// 与 TestEmbeddedWebDistMatchesSource 一致，按 UTF-8 字节排序，每段以字节长度和冒号开头。
const hash = createHash('sha256');
for (const name of files.map((file) => Buffer.from(file)).sort(Buffer.compare)) {
  const data = normalizeSource(readFileSync(join(root, name.toString())));
  hash.update(name.length + ':').update(name).update(data.length + ':').update(data);
}

const meta = {
  uiContractVersion: 2,
  srcSha256: hash.digest('hex'),
  builtAt: new Date().toISOString(),
};
writeFileSync(join(root, 'dist/build-meta.json'), JSON.stringify(meta, null, 2) + '\n');
