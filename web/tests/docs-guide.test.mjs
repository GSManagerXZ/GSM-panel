/**
 * 内嵌使用指南文章索引、URL 拼接、全量覆盖校验与路由映射测试：
 * node --test tests/docs-guide.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DOCS_GUIDE_ARTICLES,
  DOCS_GUIDE_BASE_URL,
  USAGE_GUIDE_IDS,
  defaultGuideForRoute,
  docsGuideArticle,
  docsGuideUrl,
} from '../src/lib/docsGuide.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(__dirname, '../src');

function collectTsxFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsxFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

test('使用指南基地址与全部文章 URL 均规范指向 docs4.gsm.xiaozhuhouses.asia 且带末尾斜杠', () => {
  assert.equal(DOCS_GUIDE_BASE_URL, 'https://docs4.gsm.xiaozhuhouses.asia');

  const seenIds = new Set();
  const seenPaths = new Set();
  for (const article of DOCS_GUIDE_ARTICLES) {
    assert.ok(!seenIds.has(article.id), `重复的文章 ID: ${article.id}`);
    assert.ok(!seenPaths.has(article.path), `重复的文章路径: ${article.path}`);
    seenIds.add(article.id);
    seenPaths.add(article.path);

    assert.ok(article.path.startsWith('/docs/deploy/'), `异常路径: ${article.path}`);
    assert.ok(article.path.endsWith('/'), `缺少末尾斜杠: ${article.path}`);

    const url = docsGuideUrl(article.id);
    assert.equal(url, `${DOCS_GUIDE_BASE_URL}${article.path}`);
    assert.deepEqual(docsGuideArticle(article.id), article);
  }
});

test('使用指南分类完整覆盖 GSM-Docs/docs-deploy/usage 全部 14 篇文章', () => {
  const expectedUsageIds = [
    'add-node',
    'node-environment',
    'steam-deploy',
    'minecraft-deploy',
    'minecraft-bedrock-deploy',
    'manage-instances',
    'instance-files',
    'accounts-and-audit',
    'tasks',
    'automation',
    'game-config',
    'panel-settings',
    'ai-assistant',
    'node-maintenance',
  ];

  assert.equal(expectedUsageIds.length, 14);
  assert.equal(USAGE_GUIDE_IDS.length, expectedUsageIds.length);
  for (const id of expectedUsageIds) {
    assert.ok(USAGE_GUIDE_IDS.includes(id), `缺少使用指南文章: ${id}`);
    assert.equal(
      docsGuideUrl(id),
      `https://docs4.gsm.xiaozhuhouses.asia/docs/deploy/usage/${id}/`,
    );
  }
  assert.equal(docsGuideArticle('ai-assistant').title, '使用内置 AI 助手');
  assert.equal(
    docsGuideUrl('ai-assistant'),
    'https://docs4.gsm.xiaozhuhouses.asia/docs/deploy/usage/ai-assistant/',
  );
});

test('全部 14 篇使用指南文章均已在面板前端页面或功能组件中显式挂载入口', () => {
  const pageFiles = collectTsxFiles(WEB_SRC_DIR).filter(
    (file) => !file.includes(`${path.sep}components${path.sep}docsGuide${path.sep}`),
  );
  const allSource = pageFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');

  for (const id of USAGE_GUIDE_IDS) {
    const referenced =
      allSource.includes(`'${id}'`) || allSource.includes(`"${id}"`);
    assert.ok(referenced, `使用指南文章 "${id}" 尚未挂载到任何面板功能页面或组件`);
  }
});

test('顶栏默认指南按当前路由与角色返回对应文章且普通用户不落入管理员专属指南', () => {
  assert.equal(defaultGuideForRoute('nodes', 'admin'), 'add-node');
  assert.equal(defaultGuideForRoute('environments', 'admin'), 'node-environment');
  assert.equal(defaultGuideForRoute('deployments', 'admin'), 'steam-deploy');
  assert.equal(defaultGuideForRoute('instances', 'admin'), 'manage-instances');
  assert.equal(defaultGuideForRoute('tasks', 'admin'), 'tasks');
  assert.equal(defaultGuideForRoute('users', 'admin'), 'accounts-and-audit');
  assert.equal(defaultGuideForRoute('audit', 'admin'), 'accounts-and-audit');
  assert.equal(defaultGuideForRoute('logs', 'admin'), 'accounts-and-audit');
  assert.equal(defaultGuideForRoute('me', 'user'), 'accounts-and-audit');
  assert.equal(defaultGuideForRoute('settings', 'admin'), 'panel-settings');
  assert.equal(defaultGuideForRoute('upgrade', 'admin'), 'update');
  assert.equal(defaultGuideForRoute('api', 'admin'), 'rest-api');
  assert.equal(defaultGuideForRoute('dashboard', 'admin'), 'node-maintenance');
  assert.equal(defaultGuideForRoute('dashboard', 'user'), 'manage-instances');
  assert.equal(defaultGuideForRoute('settings', 'user'), 'deploy-overview');
});
