#!/usr/bin/env node
/**
 * 一键修改面板版本号。
 *
 * 同时更新两处必须一致的版本：
 *   internal/config/config.go 的 var Version
 *   api/openapi.json 的 info.version
 * 原文件的换行与排版保持不变，写入后回读核对。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import process from 'node:process';

const root = resolve(import.meta.dirname, '..');
const configFile = { path: join(root, 'internal', 'config', 'config.go'), name: 'internal/config/config.go' };
const openapiFile = { path: join(root, 'api', 'openapi.json'), name: 'api/openapi.json' };
const versionPattern = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const releasePattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

const usage = [
  '一键修改面板版本号',
  '',
  '用法：',
  '  node scripts/set-version.mjs              打开交互菜单',
  '  node scripts/set-version.mjs <版本号>     直接设置版本号，例如 1.0 或 1.2.3',
  '  node scripts/set-version.mjs --check      只校验两处版本号是否一致',
  '',
  '选项：',
  '  --dry-run    只显示将要做的修改，不写文件',
  '  -h, --help   显示本帮助',
  '',
  `脚本同时修改 ${configFile.name} 的 Version 与 ${openapiFile.name} 的 info.version。`,
].join('\n');

// 只用于定位版本字符串本身，替换时保留该行之前的全部字节。
function locateGo(text) {
  const match = /(?:^|\n)var Version = "([^"\r\n]*)"/.exec(text);
  if (!match) throw new Error(`读取 ${configFile.name} 失败：未找到 var Version 定义，请检查文件格式`);
  const start = match.index + match[0].length - match[1].length - 1;
  return { version: match[1], start, end: start + match[1].length };
}

function locateOpenapi(text) {
  const info = text.indexOf('"info":');
  if (info < 0) throw new Error(`读取 ${openapiFile.name} 失败：未找到 info 对象，请检查文件格式`);
  const match = /"version":\s*"([^"\r\n]*)"/.exec(text.slice(info));
  if (!match) throw new Error(`读取 ${openapiFile.name} 失败：info 中没有 version 字段，请检查文件格式`);
  const start = info + match.index + match[0].length - match[1].length - 1;
  return { version: match[1], start, end: start + match[1].length };
}

function readState() {
  const goText = readFileSync(configFile.path, 'utf8');
  const openapiText = readFileSync(openapiFile.path, 'utf8');
  return {
    goText,
    openapiText,
    go: locateGo(goText),
    openapi: locateOpenapi(openapiText),
  };
}

function check(state) {
  const same = state.go.version === state.openapi.version;
  console.log(`${configFile.name}：${state.go.version}`);
  console.log(`${openapiFile.name}：${state.openapi.version}`);
  console.log(same ? '两处版本号一致。' : '两处版本号不一致，请修改后再运行校验。');
  return same;
}

function validate(version) {
  if (!versionPattern.test(version)) {
    throw new Error(`版本号格式无效：${version}。只允许英文字母、数字和 . + _ -，以字母或数字开头，最长 64 个字符。`);
  }
}

function apply(version, { dryRun = false } = {}) {
  validate(version);
  const state = readState();
  const nextGo = state.goText.slice(0, state.go.start) + version + state.goText.slice(state.go.end);
  const nextOpenapi = state.openapiText.slice(0, state.openapi.start) + version + state.openapiText.slice(state.openapi.end);
  const changes = [];
  if (state.go.version !== version) changes.push({ file: configFile, from: state.go.version, text: nextGo });
  if (state.openapi.version !== version) changes.push({ file: openapiFile, from: state.openapi.version, text: nextOpenapi });

  if (changes.length === 0) {
    console.log(`面板版本号已是 ${version}，无需修改。`);
    return;
  }
  if (dryRun) {
    console.log(`预览（未写入）：面板版本号将改为 ${version}`);
    for (const change of changes) console.log(`  - ${change.file.name}：${change.from} → ${version}`);
    return;
  }
  try {
    for (const change of changes) writeFileSync(change.file.path, change.text);
  } catch (error) {
    // 两个文件要么都改，要么尽量恢复原样，避免版本号只改了一半。
    try {
      writeFileSync(configFile.path, state.goText);
      writeFileSync(openapiFile.path, state.openapiText);
    } catch {
      // 恢复失败时保留下方错误提示，不掩盖最初原因。
    }
    throw new Error(`写入版本号失败：${error.message}。已尝试恢复原文件，请核对文件权限后重试。`);
  }
  const after = readState();
  if (after.go.version !== version || after.openapi.version !== version) {
    throw new Error(`写入后核对失败：${configFile.name} 为 ${after.go.version}，${openapiFile.name} 为 ${after.openapi.version}，请检查文件后重试。`);
  }
  console.log(`已将面板版本号改为 ${version}：`);
  for (const change of changes) console.log(`  - ${change.file.name}：${change.from} → ${version}`);
  if (!releasePattern.test(version)) {
    console.log('提示：版本号不是“主.次.修订”三段式，面板升级时不会默认勾选新版本；需要预选时请改用三段式版本号。');
  }
}

async function interactive() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const state = readState();
      console.log('\nGSManager 面板版本号');
      console.log(`当前：${configFile.name} = ${state.go.version}，${openapiFile.name} = ${state.openapi.version}${state.go.version === state.openapi.version ? '（一致）' : '（不一致）'}`);
      console.log('1) 修改版本号');
      console.log('2) 只校验一致性');
      console.log('0) 退出');
      const choice = (await rl.question('请选择 [1]：')).trim() || '1';
      if (choice === '0') return;
      if (choice === '2') {
        check(state);
        continue;
      }
      if (choice !== '1') {
        console.log('无效选择，请重新输入。');
        continue;
      }
      const version = (await rl.question('新版本号（如 1.0 或 1.2.3）：')).trim();
      if (version === '') {
        console.log('未输入版本号，已取消。');
        continue;
      }
      try {
        apply(version);
        console.log('可运行以下命令核对：go test ./internal/config/ 与 go test -run TestOpenAPIReflectsRegisteredREST .');
        return;
      } catch (error) {
        console.log(`错误：${error.message}`);
      }
    }
  } finally {
    rl.close();
  }
}

let help = false;
let checkOnly = false;
let dryRun = false;
let version = '';
try {
  for (const arg of process.argv.slice(2)) {
    if (arg === '-h' || arg === '--help') help = true;
    else if (arg === '--check') checkOnly = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('-')) throw new Error(`未知参数：${arg}。使用 --help 查看用法。`);
    else if (version === '') version = arg;
    else throw new Error(`多余的参数：${arg}。只能指定一个版本号。`);
  }
  if (help) {
    console.log(usage);
  } else if (checkOnly) {
    if (version) throw new Error('--check 不能与版本号同时使用。');
    if (!check(readState())) process.exitCode = 1;
  } else if (version) {
    apply(version, { dryRun });
  } else if (process.stdin.isTTY && process.stdout.isTTY) {
    await interactive();
  } else {
    console.error('缺少版本号参数。使用 --help 查看用法。');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`错误：${error.message}`);
  process.exitCode = 1;
}
