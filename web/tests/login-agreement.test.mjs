/**
 * 登录页协议勾选：勾选状态按浏览器保存，下次进入登录页自动视为已同意；
 * 存储不可用或读写抛错时降级为本次未勾选，不阻断登录页。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGREEMENT_STORAGE_KEY,
  readAgreementAccepted,
  saveAgreementAccepted,
} from '../src/pages/login/agreement.ts';

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  };
}

test('登录协议：勾选后保存到浏览器，再次进入自动视为已同意；取消勾选后不再记住', () => {
  const storage = memoryStorage();
  assert.equal(readAgreementAccepted(storage), false);

  saveAgreementAccepted(storage, true);
  assert.equal(storage.getItem(AGREEMENT_STORAGE_KEY), '1');
  assert.equal(readAgreementAccepted(storage), true);

  saveAgreementAccepted(storage, false);
  assert.equal(readAgreementAccepted(storage), false);
});

test('登录协议：存储不可用或读写抛错时按未勾选处理且不抛错', () => {
  assert.equal(readAgreementAccepted(null), false);
  assert.doesNotThrow(() => saveAgreementAccepted(null, true));

  const broken = {
    getItem() {
      throw new Error('storage denied');
    },
    setItem() {
      throw new Error('storage denied');
    },
    removeItem() {
      throw new Error('storage denied');
    },
  };
  assert.equal(readAgreementAccepted(broken), false);
  assert.doesNotThrow(() => saveAgreementAccepted(broken, true));
  assert.doesNotThrow(() => saveAgreementAccepted(broken, false));
});
