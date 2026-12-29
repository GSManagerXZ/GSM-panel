/**
 * 个人中心页面背景设置纯逻辑与内置壁纸源清单。
 * 零 React / DOM 依赖，可直接用 `node --test` 验证。
 */

export const MAX_PAGE_BACKGROUND_URL_LENGTH = 2048;

export const DEFAULT_BACKGROUND_PROVIDER_ID = 'alcy';

export interface BackgroundPreset {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly url: string;
}

export interface BackgroundProvider {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** 是否为每次请求随机返回图片的接口（仅用于预览刷新，不改写保存的 URL） */
  readonly random: boolean;
  readonly presets: readonly BackgroundPreset[];
}

/**
 * 内置壁纸供应商清单：
 * - 当前唯一供应商为「栗次元」（t.alcy.cc）；
 * - 除最下方「ACG动图」（https://t.alcy.cc/acg，随机 mp4 动图）外，其余 17 项均作为下拉选项提供。
 */
export const BACKGROUND_PROVIDERS: readonly BackgroundProvider[] = [
  {
    id: 'alcy',
    name: '栗次元',
    description: '内置随机壁纸接口（支持自适应、横图、竖图等 17 个静态图分类）',
    random: true,
    presets: [
      {
        id: 'ycy',
        label: '二次元自适应',
        description: '自适应设备，桌面横图、移动竖图',
        url: 'https://t.alcy.cc/ycy',
      },
      {
        id: 'moez',
        label: '萌版自适应',
        description: '萌版图片，自适应设备',
        url: 'https://t.alcy.cc/moez',
      },
      {
        id: 'ysz',
        label: '原神自适应',
        description: '原神图片，自适应设备',
        url: 'https://t.alcy.cc/ysz',
      },
      {
        id: 'pc',
        label: 'PC横图',
        description: '桌面端横版壁纸',
        url: 'https://t.alcy.cc/pc',
      },
      {
        id: 'mp',
        label: '移动竖图',
        description: '手机竖版壁纸',
        url: 'https://t.alcy.cc/mp',
      },
      {
        id: 'moe',
        label: '萌版横图',
        description: '萌系横版壁纸',
        url: 'https://t.alcy.cc/moe',
      },
      {
        id: 'moemp',
        label: '萌版竖图',
        description: '萌系竖版壁纸',
        url: 'https://t.alcy.cc/moemp',
      },
      {
        id: 'ys',
        label: '原神横图',
        description: '原神横版壁纸',
        url: 'https://t.alcy.cc/ys',
      },
      {
        id: 'ysmp',
        label: '原神竖图',
        description: '原神竖版壁纸',
        url: 'https://t.alcy.cc/ysmp',
      },
      {
        id: 'fj',
        label: '风景横图',
        description: '风景横版壁纸',
        url: 'https://t.alcy.cc/fj',
      },
      {
        id: 'miku',
        label: '初音未来横图',
        description: '初音未来横版壁纸',
        url: 'https://t.alcy.cc/miku',
      },
      {
        id: 'mikump',
        label: '初音未来竖图',
        description: '初音未来竖版壁纸',
        url: 'https://t.alcy.cc/mikump',
      },
      {
        id: 'bd',
        label: '白底横图',
        description: '白底素材图',
        url: 'https://t.alcy.cc/bd',
      },
      {
        id: 'tx',
        label: '头像方图',
        description: '方形头像图',
        url: 'https://t.alcy.cc/tx',
      },
      {
        id: 'lai',
        label: '七濑胡桃',
        description: '七濑胡桃表情包',
        url: 'https://t.alcy.cc/lai',
      },
      {
        id: 'xhl',
        label: '小狐狸',
        description: '小狐狸图包',
        url: 'https://t.alcy.cc/xhl',
      },
      {
        id: 'mikuz',
        label: '初音未来自适应',
        description: '初音未来图片，自适应设备',
        url: 'https://t.alcy.cc/mikuz',
      },
    ],
  },
];

export interface BuiltinBackgroundMatch {
  readonly provider: BackgroundProvider;
  readonly preset: BackgroundPreset;
}

export type PageBackgroundUrlValidation =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly error: string };

const utf8Encoder = new TextEncoder();

export function findBackgroundProvider(providerId: string): BackgroundProvider | undefined {
  return BACKGROUND_PROVIDERS.find((item) => item.id === providerId);
}

export function matchBuiltinBackground(rawUrl: string): BuiltinBackgroundMatch | null {
  const trimmed = rawUrl.trim();
  if (trimmed === '') {
    return null;
  }
  for (const provider of BACKGROUND_PROVIDERS) {
    const preset = provider.presets.find((item) => item.url === trimmed);
    if (preset !== undefined) {
      return { provider, preset };
    }
  }
  return null;
}

function hasAuthorityUserInfo(trimmedUrl: string): boolean {
  const schemeEnd = trimmedUrl.indexOf('://');
  if (schemeEnd < 0) {
    return false;
  }
  const rest = trimmedUrl.slice(schemeEnd + 3);
  const boundary = rest.search(/[/?#]/);
  const authority = boundary < 0 ? rest : rest.slice(0, boundary);
  return authority.includes('@');
}

/**
 * 与后端 NormalizePageBackgroundURL 对齐的纯前端校验：
 * - 空字符串表示恢复默认背景；
 * - 仅允许 http:// 或 https:// 绝对地址，禁止内嵌凭据、空白与控制字符，限制长度 <= 2048。
 */
export function validatePageBackgroundUrl(raw: string): PageBackgroundUrlValidation {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: true, normalized: '' };
  }
  if (
    trimmed.length > MAX_PAGE_BACKGROUND_URL_LENGTH ||
    utf8Encoder.encode(trimmed).length > MAX_PAGE_BACKGROUND_URL_LENGTH
  ) {
    return {
      ok: false,
      error: `背景图片地址长度不能超过 ${MAX_PAGE_BACKGROUND_URL_LENGTH} 个字符`,
    };
  }
  if (/[\u0000-\u0020\u007f\s]/u.test(trimmed)) {
    return { ok: false, error: '背景图片地址不能包含空白或控制字符' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '请填写合法的 http:// 或 https:// 图片地址' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '仅支持 http:// 或 https:// 协议的图片地址' };
  }
  if (parsed.username !== '' || parsed.password !== '' || hasAuthorityUserInfo(trimmed)) {
    return { ok: false, error: '背景图片地址不能包含用户名或密码凭据' };
  }
  if (parsed.hostname === '') {
    return { ok: false, error: '背景图片地址缺少有效主机名' };
  }
  return { ok: true, normalized: trimmed };
}

/**
 * 仅在已配置 URL 且当前页面没有专属背景（如游戏部署页、带封面的实例详情页）时启用个人背景层。
 */
export function shouldShowUserBackground(url: string, pageClaimedCount: number): boolean {
  return url.trim() !== '' && pageClaimedCount <= 0;
}

/**
 * 生成个人中心预览图的加载地址：
 * - 初次预览始终直接使用原地址；
 * - 对内置随机图源点击「换一张预览」时附加预览专用参数以绕过浏览器缓存，不改动待保存的原始 URL；
 * - 对自定义地址不改写查询参数，避免破坏签名链接。
 */
export function buildBackgroundPreviewSrc(
  normalizedUrl: string,
  provider: BackgroundProvider | null,
  previewTick: number,
): string {
  if (normalizedUrl === '' || previewTick <= 0 || provider === null || !provider.random) {
    return normalizedUrl;
  }
  const separator = normalizedUrl.includes('?') ? '&' : '?';
  return `${normalizedUrl}${separator}_preview=${previewTick}`;
}
