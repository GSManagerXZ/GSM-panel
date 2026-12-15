/**
 * 关于项目路由、开源协议元数据与 24 小时首次再访全局弹窗纯逻辑测试：
 * node --test tests/about-project.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ROUTE_HASH, ROUTE_TITLES, canAccess, resolveLocation } from '../src/routes.ts';
import {
  ADMIN_PITY_MESSAGE,
  ADMIN_WAIT_SECONDS,
  FIRST_VISIT_DELAY_MS,
  FIRST_VISIT_STORAGE_KEY,
  PROJECT_LICENSES,
  PROJECT_LINKS,
  SPONSOR_TIERS,
  TECH_STACK_GROUPS,
  USER_WAIT_SECONDS,
  closeSponsorTierPicker,
  createInitialNoticeState,
  evaluateGlobalNoticeVisit,
  finishGlobalNotice,
  handlePrimaryCancel,
  markGlobalNoticeShown,
  noticeShownKey,
  openSponsorTierPicker,
  tickNoticeCountdown,
} from '../src/lib/projectInfo.ts';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
  };
}

/* ------------------------------ 路由与权限 ------------------------------ */

test('关于项目路由对超级管理与普通用户均开放，且不影响管理专用路由', () => {
  assert.equal(ROUTE_HASH.about, '#/about');
  assert.equal(ROUTE_TITLES.about, '关于项目');
  assert.equal(canAccess('about', 'admin'), true);
  assert.equal(canAccess('about', 'user'), true);
  assert.deepEqual(resolveLocation('#/about', 'admin'), { route: 'about' });
  assert.deepEqual(resolveLocation('#/about', 'user'), { route: 'about' });

  // 确认现有管理专用路由仍拒绝普通用户
  assert.equal(canAccess('settings', 'user'), false);
  assert.equal(canAccess('users', 'user'), false);
  assert.deepEqual(resolveLocation('#/settings', 'user'), { route: 'dashboard' });
});

/* ------------------------------ 链接与协议核对 ------------------------------ */

test('项目核心链接、赞助规格、技术栈与双端开源协议完整准确', () => {
  assert.equal(PROJECT_LINKS.github, 'https://github.com/GSManagerXZ/GameServerManager');
  assert.equal(PROJECT_LINKS.docs, 'https://docs.gsm.xiaozhuhouses.asia/');
  assert.equal(PROJECT_LINKS.website, 'https://www.gsmanager.cn/');
  assert.equal(PROJECT_LINKS.sponsorPersonal, 'https://ifdian.net/a/xiaozhuhouses');
  assert.equal(
    PROJECT_LINKS.sponsorBenefits,
    'https://afdian.com/item/989e6b6cf79711f183de52540083324c?utm_source=copylink&utm_medium=link',
  );

  assert.equal(SPONSOR_TIERS.length, 2);
  assert.equal(SPONSOR_TIERS[0].url, PROJECT_LINKS.sponsorPersonal);
  assert.equal(SPONSOR_TIERS[1].url, PROJECT_LINKS.sponsorBenefits);

  const panelLicense = PROJECT_LICENSES.find((item) => item.id === 'panel');
  const agentLicense = PROJECT_LICENSES.find((item) => item.id === 'agent');
  assert.ok(panelLicense?.licenseName.includes('Apache License 2.0'));
  assert.ok(agentLicense?.licenseName.includes('GPL-3.0'));
  assert.ok(agentLicense?.notice?.includes('3354416548'));

  assert.equal(TECH_STACK_GROUPS.length, 3);
  assert.ok(ADMIN_PITY_MESSAGE.includes('500左右'));
  assert.ok(ADMIN_PITY_MESSAGE.includes('100左右'));
});

/* ------------------------------ 24 小时触发与去重 ------------------------------ */

test('首次访问仅记录时间，未满 24 小时不弹窗，满 24 小时后再次访问触发且只弹一次', () => {
  const storage = createMemoryStorage();
  const t0 = 1_800_000_000_000;

  const first = evaluateGlobalNoticeVisit(storage, 'admin', t0);
  assert.equal(first.shouldShow, false);
  assert.equal(first.waitSeconds, ADMIN_WAIT_SECONDS);
  assert.equal(storage.getItem(FIRST_VISIT_STORAGE_KEY), String(t0));

  const before24h = evaluateGlobalNoticeVisit(storage, 'admin', t0 + FIRST_VISIT_DELAY_MS - 1);
  assert.equal(before24h.shouldShow, false);

  const at24h = evaluateGlobalNoticeVisit(storage, 'admin', t0 + FIRST_VISIT_DELAY_MS);
  assert.equal(at24h.shouldShow, true);
  assert.equal(at24h.role, 'admin');
  assert.equal(at24h.waitSeconds, 5);

  markGlobalNoticeShown(storage, 'admin');
  const afterDismiss = evaluateGlobalNoticeVisit(storage, 'admin', t0 + FIRST_VISIT_DELAY_MS + 60_000);
  assert.equal(afterDismiss.shouldShow, false);

  // 普通用户角色在满 24 小时后仍会按普通用户规则弹出一次（3 秒）
  const userAt24h = evaluateGlobalNoticeVisit(storage, 'user', t0 + FIRST_VISIT_DELAY_MS + 60_000);
  assert.equal(userAt24h.shouldShow, true);
  assert.equal(userAt24h.role, 'user');
  assert.equal(userAt24h.waitSeconds, USER_WAIT_SECONDS);

  markGlobalNoticeShown(storage, 'user');
  assert.equal(storage.getItem(noticeShownKey('user')), '1');
  const userAfterDismiss = evaluateGlobalNoticeVisit(storage, 'user', t0 + FIRST_VISIT_DELAY_MS * 2);
  assert.equal(userAfterDismiss.shouldShow, false);
});

test('损坏的时间戳或存储异常时安全降级，不报错也不误弹', () => {
  const t0 = 1_800_000_000_000;
  const corrupted = createMemoryStorage({ [FIRST_VISIT_STORAGE_KEY]: 'not-a-timestamp' });
  const resetRes = evaluateGlobalNoticeVisit(corrupted, 'admin', t0);
  assert.equal(resetRes.shouldShow, false);
  assert.equal(corrupted.getItem(FIRST_VISIT_STORAGE_KEY), String(t0));

  const future = createMemoryStorage({ [FIRST_VISIT_STORAGE_KEY]: String(t0 + 999_999) });
  const futureRes = evaluateGlobalNoticeVisit(future, 'user', t0);
  assert.equal(futureRes.shouldShow, false);
  assert.equal(future.getItem(FIRST_VISIT_STORAGE_KEY), String(t0));

  const throwingStorage = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('QuotaExceededError');
    },
  };
  assert.equal(evaluateGlobalNoticeVisit(throwingStorage, 'admin', t0).shouldShow, false);
  assert.doesNotThrow(() => markGlobalNoticeShown(throwingStorage, 'admin'));
  assert.equal(evaluateGlobalNoticeVisit(null, 'user', t0).shouldShow, false);
});

/* ------------------------------ 管理员弹窗状态流转 ------------------------------ */

test('管理员弹窗强制等待 5 秒，点击取消不关闭原弹窗而叠加二次挽留弹窗，支持选择赞助规格', () => {
  let state = createInitialNoticeState('admin', true);
  assert.equal(state.primaryOpen, true);
  assert.equal(state.pityOpen, false);
  assert.equal(state.remainingSeconds, 5);

  // 倒计时期间点击取消被拦截
  state = handlePrimaryCancel(state);
  assert.equal(state.primaryOpen, true);
  assert.equal(state.pityOpen, false);
  assert.equal(state.completed, false);

  // 倒计时期间可直接点击赞助打开规格选择，关闭规格选择仍停留在主弹窗
  state = openSponsorTierPicker(state);
  assert.equal(state.tierOpen, true);
  state = closeSponsorTierPicker(state);
  assert.equal(state.tierOpen, false);
  assert.equal(state.primaryOpen, true);

  // 走完 5 秒倒计时
  for (let i = 0; i < 5; i += 1) {
    state = tickNoticeCountdown(state);
  }
  assert.equal(state.remainingSeconds, 0);

  // 点击取消：原弹窗保持打开，继续弹出第二个挽留弹窗
  state = handlePrimaryCancel(state);
  assert.equal(state.primaryOpen, true);
  assert.equal(state.pityOpen, true);
  assert.equal(state.completed, false);

  // 二次弹窗内仍可打开赞助规格选择
  state = openSponsorTierPicker(state);
  assert.equal(state.tierOpen, true);
  assert.equal(state.pityOpen, true);

  // 最终完成后全部关闭并标记完成
  state = finishGlobalNotice(state);
  assert.equal(state.primaryOpen, false);
  assert.equal(state.pityOpen, false);
  assert.equal(state.tierOpen, false);
  assert.equal(state.completed, true);
});

/* ------------------------------ 普通用户弹窗状态流转 ------------------------------ */

test('普通用户弹窗强制等待 3 秒，不弹赞助与二次挽留弹窗，3 秒后可直接关闭', () => {
  let state = createInitialNoticeState('user', true);
  assert.equal(state.primaryOpen, true);
  assert.equal(state.remainingSeconds, 3);

  // 普通用户不能触发赞助规格弹窗
  assert.equal(openSponsorTierPicker(state).tierOpen, false);

  // 3 秒内不可关闭
  state = handlePrimaryCancel(state);
  assert.equal(state.primaryOpen, true);
  assert.equal(state.completed, false);

  // 走完 3 秒倒计时
  state = tickNoticeCountdown(state);
  state = tickNoticeCountdown(state);
  state = tickNoticeCountdown(state);
  assert.equal(state.remainingSeconds, 0);

  // 点击关闭直接结束，无二次弹窗
  state = handlePrimaryCancel(state);
  assert.equal(state.primaryOpen, false);
  assert.equal(state.pityOpen, false);
  assert.equal(state.completed, true);
});
