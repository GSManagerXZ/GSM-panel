export const USERNAME_MAX = 64;
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

const LOWER = 'abcdefghijkmnpqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*-_=+';
const ALL = `${LOWER}${UPPER}${DIGITS}${SYMBOLS}`;

function randomIndex(max: number): number {
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues !== undefined) {
    const buf = new Uint32Array(1);
    const limit = Math.floor(0x1_0000_0000 / max) * max;
    let value = 0;
    do {
      window.crypto.getRandomValues(buf);
      value = buf[0] ?? 0;
    } while (value >= limit);
    return value % max;
  }
  return Math.floor(Math.random() * max);
}

/** 生成 16 位不含易混淆字符的随机强密码，保证包含大小写、数字与符号 */
export function generateStrongPassword(length = 16): string {
  const safeLen = Math.max(PASSWORD_MIN, Math.min(PASSWORD_MAX, length));
  const chars: string[] = [
    LOWER[randomIndex(LOWER.length)] ?? 'a',
    UPPER[randomIndex(UPPER.length)] ?? 'A',
    DIGITS[randomIndex(DIGITS.length)] ?? '2',
    SYMBOLS[randomIndex(SYMBOLS.length)] ?? '!',
  ];
  while (chars.length < safeLen) {
    chars.push(ALL[randomIndex(ALL.length)] ?? 'x');
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j] ?? tmp;
    chars[j] = tmp;
  }
  return chars.join('');
}

export interface PasswordEvaluation {
  length: number;
  validLength: boolean;
  hasUpper: boolean;
  hasLower: boolean;
  hasDigit: boolean;
  hasSymbol: boolean;
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  tone: 'idle' | 'danger' | 'warning' | 'primary' | 'success';
}

/** 纯前端实时视觉提示，后端仍以 12–128 字符长度契约为准 */
export function evaluatePassword(value: string): PasswordEvaluation {
  const length = value.length;
  const validLength = length >= PASSWORD_MIN && length <= PASSWORD_MAX;
  const hasUpper = /[A-Z]/.test(value);
  const hasLower = /[a-z]/.test(value);
  const hasDigit = /\d/.test(value);
  const hasSymbol = /[^A-Za-z0-9]/.test(value);

  if (length === 0) {
    return {
      length,
      validLength: false,
      hasUpper,
      hasLower,
      hasDigit,
      hasSymbol,
      score: 0,
      label: '未输入',
      tone: 'idle',
    };
  }

  if (length < PASSWORD_MIN) {
    return {
      length,
      validLength: false,
      hasUpper,
      hasLower,
      hasDigit,
      hasSymbol,
      score: 1,
      label: `还差 ${PASSWORD_MIN - length} 位`,
      tone: 'danger',
    };
  }

  const varieties = [hasUpper, hasLower, hasDigit, hasSymbol].filter(Boolean).length;
  if (varieties <= 1) {
    return {
      length,
      validLength,
      hasUpper,
      hasLower,
      hasDigit,
      hasSymbol,
      score: 2,
      label: '一般（建议混合字符）',
      tone: 'warning',
    };
  }
  if (varieties === 2 || length < 14) {
    return {
      length,
      validLength,
      hasUpper,
      hasLower,
      hasDigit,
      hasSymbol,
      score: 3,
      label: '良好',
      tone: 'primary',
    };
  }
  return {
    length,
    validLength,
    hasUpper,
    hasLower,
    hasDigit,
    hasSymbol,
    score: 4,
    label: '强',
    tone: 'success',
  };
}
