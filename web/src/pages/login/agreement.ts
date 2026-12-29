/** 登录页《用户使用协议》勾选状态的浏览器持久化。 */

export const AGREEMENT_STORAGE_KEY = 'gsm-panel-user-agreement-accepted';

export interface AgreementStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 隐私模式或存储受限时返回 null，不阻断登录页渲染 */
export function agreementStorage(): AgreementStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readAgreementAccepted(storage: AgreementStorage | null): boolean {
  if (storage === null) {
    return false;
  }
  try {
    return storage.getItem(AGREEMENT_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveAgreementAccepted(storage: AgreementStorage | null, accepted: boolean): void {
  if (storage === null) {
    return;
  }
  try {
    if (accepted) {
      storage.setItem(AGREEMENT_STORAGE_KEY, '1');
    } else {
      storage.removeItem(AGREEMENT_STORAGE_KEY);
    }
  } catch {
    // 存储写入失败时仅本次会话有效
  }
}
