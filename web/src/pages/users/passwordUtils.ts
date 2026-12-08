/**
 * 用户管理弹窗的密码强度评估与随机强密码生成工具。
 * 后端要求密码长度 12–128 个字符；生成逻辑只用浏览器加密随机数，不落盘、不外传。
 */

export type StrengthTone = 'grey' | 'red' | 'amber' | 'blue' | 'green';

export interface PasswordStrength {
  /** 0 = 未输入，1 = 弱，2 = 一般，3 = 较强，4 = 强 */
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  tone: StrengthTone;
  meetsLength: boolean;
}

export function evaluatePasswordStrength(password: string): PasswordStrength {
  if (password.length === 0) {
    return { score: 0, label: '未设置', tone: 'grey', meetsLength: false };
  }
  const meetsLength = password.length >= 12 && password.length <= 128;
  let classes = 0;
  if (/[a-z]/.test(password)) classes += 1;
  if (/[A-Z]/.test(password)) classes += 1;
  if (/[0-9]/.test(password)) classes += 1;
  if (/[^a-zA-Z0-9]/.test(password)) classes += 1;

  if (!meetsLength) {
    return { score: 1, label: '过短（至少 12 位）', tone: 'red', meetsLength: false };
  }
  if (classes <= 1) {
    return { score: 2, label: '一般（建议混合多种字符）', tone: 'amber', meetsLength: true };
  }
  if (classes === 2 || (classes === 3 && password.length < 16)) {
    return { score: 3, label: '较强', tone: 'blue', meetsLength: true };
  }
  return { score: 4, label: '强', tone: 'green', meetsLength: true };
}

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*()-_=+[]{}';
const ALL = `${UPPER}${LOWER}${DIGITS}${SYMBOLS}`;

function randomIndex(max: number): number {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.getRandomValues === 'function') {
    const limit = Math.floor(0x100000000 / max) * max;
    const buffer = new Uint32Array(1);
    for (;;) {
      cryptoApi.getRandomValues(buffer);
      if (buffer[0] < limit) {
        return buffer[0] % max;
      }
    }
  }
  return Math.floor(Math.random() * max);
}

/** 生成 18 位包含大小写、数字与符号的随机强密码，避开易混淆字形 */
export function generateStrongPassword(length = 18): string {
  const safeLength = Math.max(12, Math.min(64, length));
  const chars: string[] = [
    UPPER[randomIndex(UPPER.length)],
    LOWER[randomIndex(LOWER.length)],
    DIGITS[randomIndex(DIGITS.length)],
    SYMBOLS[randomIndex(SYMBOLS.length)],
  ];
  while (chars.length < safeLength) {
    chars.push(ALL[randomIndex(ALL.length)]);
  }
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const swap = randomIndex(index + 1);
    const tmp = chars[index];
    chars[index] = chars[swap];
    chars[swap] = tmp;
  }
  return chars.join('');
}
