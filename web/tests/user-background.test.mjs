/**
 * 个人中心页面背景设置与兜底背景层纯逻辑及源码接线测试：
 * node --test tests/user-background.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BACKGROUND_PROVIDERS,
  DEFAULT_BACKGROUND_PROVIDER_ID,
  MAX_PAGE_BACKGROUND_URL_LENGTH,
  buildBackgroundPreviewSrc,
  findBackgroundProvider,
  matchBuiltinBackground,
  shouldShowUserBackground,
  validatePageBackgroundUrl,
} from '../src/components/userBackground/model.ts';

const EXPECTED_ALCY_PRESETS = [
  ['二次元自适应', 'https://t.alcy.cc/ycy'],
  ['萌版自适应', 'https://t.alcy.cc/moez'],
  ['原神自适应', 'https://t.alcy.cc/ysz'],
  ['PC横图', 'https://t.alcy.cc/pc'],
  ['移动竖图', 'https://t.alcy.cc/mp'],
  ['萌版横图', 'https://t.alcy.cc/moe'],
  ['萌版竖图', 'https://t.alcy.cc/moemp'],
  ['原神横图', 'https://t.alcy.cc/ys'],
  ['原神竖图', 'https://t.alcy.cc/ysmp'],
  ['风景横图', 'https://t.alcy.cc/fj'],
  ['初音未来横图', 'https://t.alcy.cc/miku'],
  ['初音未来竖图', 'https://t.alcy.cc/mikump'],
  ['白底横图', 'https://t.alcy.cc/bd'],
  ['头像方图', 'https://t.alcy.cc/tx'],
  ['七濑胡桃', 'https://t.alcy.cc/lai'],
  ['小狐狸', 'https://t.alcy.cc/xhl'],
  ['初音未来自适应', 'https://t.alcy.cc/mikuz'],
];

test('内置供应商清单：当前唯一为栗次元，包含全部 17 项静态分类并排除 ACG 动图', () => {
  assert.equal(BACKGROUND_PROVIDERS.length, 1);
  const alcy = findBackgroundProvider(DEFAULT_BACKGROUND_PROVIDER_ID);
  assert.ok(alcy);
  assert.equal(alcy.id, 'alcy');
  assert.equal(alcy.name, '栗次元');
  assert.equal(alcy.presets.length, 17);

  const actualPairs = alcy.presets.map((preset) => [preset.label, preset.url]);
  assert.deepEqual(actualPairs, EXPECTED_ALCY_PRESETS);

  // Semi Select 要求 label 与 value 均唯一，且明确排除 https://t.alcy.cc/acg 动图
  const labels = new Set(alcy.presets.map((preset) => preset.label));
  const urls = new Set(alcy.presets.map((preset) => preset.url));
  assert.equal(labels.size, alcy.presets.length);
  assert.equal(urls.size, alcy.presets.length);
  assert.equal(
    alcy.presets.some((preset) => preset.url === 'https://t.alcy.cc/acg' || preset.id === 'acg' || preset.label.includes('动图')),
    false,
    '不应包含最下方的 ACG 动图',
  );
});

test('URL 校验：放行空字符串、http/https 绝对地址（含局域网与查询参数），拦截危险协议、凭据、空白与超长', () => {
  assert.deepEqual(validatePageBackgroundUrl(''), { ok: true, normalized: '' });
  assert.deepEqual(validatePageBackgroundUrl('   '), { ok: true, normalized: '' });
  assert.deepEqual(validatePageBackgroundUrl('  https://t.alcy.cc/ycy  '), {
    ok: true,
    normalized: 'https://t.alcy.cc/ycy',
  });
  assert.deepEqual(validatePageBackgroundUrl('http://192.168.10.20:8080/wallpapers/bg.webp?v=1'), {
    ok: true,
    normalized: 'http://192.168.10.20:8080/wallpapers/bg.webp?v=1',
  });

  const rejected = [
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'file:///etc/passwd',
    'ftp://example.com/bg.jpg',
    'https://user:pass@example.com/bg.jpg',
    'https://user@example.com/bg.jpg',
    'https://:@example.com/bg.jpg',
    'https://example.com/a b.jpg',
    'https://example.com/a\nb.jpg',
    'https://example.com/a\u0000b.jpg',
    '/backgrounds/local.jpg',
    'https://',
    `https://t.alcy.cc/${'a'.repeat(MAX_PAGE_BACKGROUND_URL_LENGTH)}`,
  ];
  for (const raw of rejected) {
    const result = validatePageBackgroundUrl(raw);
    assert.equal(result.ok, false, `应拦截非法地址：${JSON.stringify(raw)}`);
  }
});

test('内置背景匹配、兜底显示条件与预览刷新地址', () => {
  const matched = matchBuiltinBackground(' https://t.alcy.cc/mikuz ');
  assert.ok(matched);
  assert.equal(matched.provider.id, 'alcy');
  assert.equal(matched.preset.label, '初音未来自适应');

  assert.equal(matchBuiltinBackground('https://example.com/custom.jpg'), null);
  assert.equal(matchBuiltinBackground(''), null);

  // 仅当有 URL 且页面本身没有声明专属背景时启用个人兜底背景
  assert.equal(shouldShowUserBackground('', 0), false);
  assert.equal(shouldShowUserBackground('   ', 0), false);
  assert.equal(shouldShowUserBackground('https://t.alcy.cc/ycy', 0), true);
  assert.equal(shouldShowUserBackground('https://t.alcy.cc/ycy', 1), false);
  assert.equal(shouldShowUserBackground('https://t.alcy.cc/ycy', 2), false);

  // 预览刷新仅对随机内置供应商附加 _preview 参数，不改写自定义 URL
  assert.equal(buildBackgroundPreviewSrc('https://t.alcy.cc/ycy', matched.provider, 0), 'https://t.alcy.cc/ycy');
  assert.equal(buildBackgroundPreviewSrc('https://t.alcy.cc/ycy', matched.provider, 3), 'https://t.alcy.cc/ycy?_preview=3');
  assert.equal(buildBackgroundPreviewSrc('https://cdn.example.com/bg.png?sig=abc', null, 3), 'https://cdn.example.com/bg.png?sig=abc');
});

test('源码接线：作用域当前用户、仅用于无专属背景页面，且与 GameBackdropLayer 和个人中心贯通', () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const app = read('../src/App.tsx');
  const shell = read('../src/layout/AppShell.tsx');
  const gameBackdrop = read('../src/components/gameBackdrop/GameBackdropLayer.tsx');
  const detail = read('../src/pages/instances/detail/InstanceDetailPage.tsx');
  const profile = read('../src/pages/ProfilePage.tsx');
  const bgCard = read('../src/pages/profile/PageBackgroundCard.tsx');
  const session = read('../src/auth/SessionProvider.tsx');
  const adminApi = read('../src/api/admin.ts');

  assert.match(app, /<UserBackgroundProvider url=\{user\.pageBackgroundUrl \?\? ''\}>/);
  assert.match(shell, /<UserBackgroundLayer \/>/);
  assert.match(shell, /data-user-backdrop=\{userBackdropActive \? 'true' : undefined\}/);
  assert.match(gameBackdrop, /useClaimPageBackdrop\(ownsPageBackdrop\)/);
  assert.match(detail, /useClaimPageBackdrop\(resolvingInitialBackdrop\)/);
  assert.match(profile, /<PageBackgroundCard \/>/);
  assert.match(bgCard, /aria-label="选择壁纸供应商"/);
  assert.match(bgCard, /aria-label="选择内置背景图"/);
  assert.match(bgCard, /aria-label="页面背景图片 URL"/);
  assert.match(adminApi, /setPageBackground: \(url: string\) =>[\s\S]*?'\/api\/v1\/me\/page-background'/);
  assert.match(session, /setState\(\(previous\) => \{[\s\S]*?pageBackgroundUrl: saved\.url/);
});
