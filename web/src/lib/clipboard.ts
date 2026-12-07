/**
 * 复制文本。HTTP（非安全上下文）下 navigator.clipboard 不可用，
 * 必须退回隐藏 textarea + execCommand；两者都失败时由调用方提示手动选中。
 */
export type CopyOutcome = 'copied' | 'manual';

export async function copyText(text: string): Promise<CopyOutcome> {
  if (window.isSecureContext && navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return 'copied';
    } catch {
      // 权限被拒或浏览器策略不允许时继续走降级路径
    }
  }
  return fallbackCopy(text) ? 'copied' : 'manual';
}

function fallbackCopy(text: string): boolean {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.left = '0';
  area.style.opacity = '0';
  document.body.appendChild(area);
  try {
    area.select();
    area.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

/** 复制失败的兜底：选中整段文本，让用户自己按复制快捷键 */
export function selectNodeText(node: HTMLElement | null): boolean {
  if (node === null) {
    return false;
  }
  const selection = window.getSelection();
  if (selection === null) {
    return false;
  }
  const range = document.createRange();
  range.selectNodeContents(node);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

/**
 * 复制并按真实结果给出中文提示：成功提示已复制，失败则选中整段文本并提示手动复制。
 * 返回值直接放进页面的状态行（role="status"）。
 */
export async function copyWithNotice(
  text: string,
  label: string,
  node: HTMLElement | null,
): Promise<string> {
  const outcome = await copyText(text);
  if (outcome === 'copied') {
    return `已复制${label}。`;
  }
  if (selectNodeText(node)) {
    return `无法自动复制，已选中${label}；请按 Ctrl+C（macOS 为 ⌘C）复制。`;
  }
  return `无法自动复制${label}，请手动选中文本后复制。`;
}
