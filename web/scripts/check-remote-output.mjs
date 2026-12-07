/**
 * Remote 构建产物检查（在 build:remote 之后、宿主构建之前运行）。
 *
 * 一、产物卫生：dist/remote 只允许 remoteEntry.js 与运行时 assets/，
 *     不允许构建入口占位（remote.html 等 .html）与 MF 类型声明（@mf-types*）。
 * 二、样式边界：产物 CSS 不能出现全局选择器（:root / html / body / * / [theme-mode]）、
 *     Semi 全局类名或 @import；源码 CSS 不能使用 :global(...)；
 *     Remote 源码不能写 theme-mode 属性，也不能直接设置 --semi-* 变量。
 *
 * 样式检查是污染最低门槛，不是 JS 执行隔离：同页 Remote 仍是受信代码。
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const remoteDist = join(root, 'dist', 'remote');
const remoteSrc = join(root, 'src', 'remote');

const ALLOWED_TOP_LEVEL = new Set(['remoteEntry.js', 'assets']);

const GLOBAL_CSS_RULES = [
  { pattern: /:root\b/, label: ':root 全局选择器' },
  { pattern: /(^|[\s,{}])(html|body)(?=[\s,{:.#[]|$)/, label: 'html/body 全局选择器' },
  { pattern: /(^|[\s,{}])\*(?=[\s,{:.#[]|$)/, label: '* 全局选择器' },
  { pattern: /\[theme-mode/, label: '[theme-mode] 属性选择器' },
  { pattern: /\.semi-/, label: 'Semi 全局类名' },
  { pattern: /@import\b/, label: '@import 外部样式' },
];

const findings = [];

function report(message) {
  findings.push(message);
}

async function walk(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(path)));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

function baseName(path) {
  return path.split(/[\\/]/).pop() ?? path;
}

function display(path) {
  return relative(root, path).replaceAll('\\', '/');
}

const distFiles = await walk(remoteDist);
const distCss = distFiles
  .filter((file) => file.endsWith('.css'))
  // MF 为 shared 依赖生成的 fallback 预构建包自带 Semi 的全局样式，不属于 Remote 作者编写的样式
  .filter((file) => !baseName(file).startsWith('_virtual_mf_'));

if (!distFiles.some((file) => file.endsWith('remoteEntry.js'))) {
  report('dist/remote/remoteEntry.js 不存在，请先执行 npm run build:remote');
}

if (distCss.length === 0) {
  report('dist/remote 下没有 CSS 产物，请先执行 npm run build:remote');
}

// —— 一、产物卫生 ——
let topLevel = [];
try {
  topLevel = await readdir(remoteDist, { withFileTypes: true });
} catch {
  report('dist/remote 不存在，请先执行 npm run build:remote');
}

for (const entry of topLevel) {
  if (!ALLOWED_TOP_LEVEL.has(entry.name)) {
    report(`dist/remote 顶层出现非运行时文件「${entry.name}」，只允许 remoteEntry.js 与 assets/`);
  }
}

for (const file of distFiles) {
  const name = baseName(file);
  if (name.endsWith('.html')) {
    report(`${display(file)} 是构建入口占位，不应进入生产产物`);
  }
  if (name.startsWith('@mf-types')) {
    report(`${display(file)} 是 MF 类型声明产物（dts:false 已关闭），不应进入生产产物`);
  }
}

// —— 二、样式边界 ——
for (const file of distCss) {
  const content = await readFile(file, 'utf8');
  for (const rule of GLOBAL_CSS_RULES) {
    if (rule.pattern.test(content)) {
      report(`${display(file)} 含${rule.label}`);
    }
  }
}

const srcFiles = await walk(remoteSrc);
for (const file of srcFiles) {
  const content = await readFile(file, 'utf8');
  if (file.endsWith('.css') && content.includes(':global')) {
    report(`${display(file)} 使用了 :global(...)，Remote 不允许全局样式`);
  }
  if (/\.(ts|tsx)$/.test(file)) {
    if (/setAttribute\(\s*['"]theme-mode/.test(content) || /removeAttribute\(\s*['"]theme-mode/.test(content)) {
      report(`${display(file)} 写入了 body 的 theme-mode，主题只能由宿主切换`);
    }
    if (/setProperty\(\s*['"]--semi-/.test(content)) {
      report(`${display(file)} 直接设置了 --semi-* 变量，Token 只能由宿主提供`);
    }
  }
}

if (findings.length > 0) {
  console.error('Remote 产物检查未通过：');
  for (const finding of findings) {
    console.error(`  - ${finding}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `Remote 产物检查通过：顶层仅 remoteEntry.js 与 assets（${distFiles.length} 个文件）；` +
      `${distCss.length} 个产物 CSS、${srcFiles.length} 个源码文件无全局选择器或主题写入。`,
  );
}
