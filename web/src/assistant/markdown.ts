/**
 * 模型回复的安全 Markdown 解析：只生成受限的块/行内节点树，再由 React 以文本节点渲染。
 * - 使用标准 CommonMark + GFM 解析器（unified + remark-parse + remark-gfm），不解析原始 HTML：
 *   HTML 节点按字面文本保留；
 * - 链接只保留可见文字，丢弃 URL，不生成可导航的地址；自动链接也只留文字；
 * - 图片不加载任何远程资源，只保留 alt 文字；
 * - 用户消息与后端通知不经过这里，保持纯文本。
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

export type MarkdownInline =
  | { type: 'text'; value: string }
  | { type: 'strong' | 'emphasis' | 'delete'; children: MarkdownInline[] }
  | { type: 'inlineCode'; value: string }
  | { type: 'break' };

export interface MarkdownListItem {
  checked?: boolean;
  blocks: MarkdownBlock[];
}

export type MarkdownAlign = 'left' | 'center' | 'right';

export type MarkdownBlock =
  | { type: 'paragraph'; children: MarkdownInline[] }
  | { type: 'heading'; depth: number; children: MarkdownInline[] }
  | { type: 'code'; lang?: string; value: string }
  | { type: 'blockquote'; children: MarkdownBlock[] }
  | { type: 'list'; ordered: boolean; start?: number; items: MarkdownListItem[] }
  | { type: 'table'; align: (MarkdownAlign | undefined)[]; head: MarkdownInline[][]; rows: MarkdownInline[][][] }
  | { type: 'thematicBreak' };

interface MdNode {
  type: string;
  value?: string;
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  checked?: boolean | null;
  align?: (string | null)[] | null;
  lang?: string | null;
  alt?: string | null;
  identifier?: string;
  label?: string;
  children?: MdNode[];
}

const processor = unified().use(remarkParse).use(remarkGfm);
/** 防御异常深嵌套（大量 > 或缩进）拖慢标准解析器；超过上限时按原样纯文本显示 */
const MAX_INDENT_OR_QUOTE_WIDTH = 96;

function hasExcessiveNesting(source: string): boolean {
  for (const line of source.split('\n')) {
    const prefix = /^[ \t>]*/.exec(line)?.[0] ?? '';
    let width = 0;
    for (const char of prefix) width += char === '\t' ? 4 : 1;
    if (width > MAX_INDENT_OR_QUOTE_WIDTH) return true;
  }
  return false;
}

function inlineChildren(nodes: MdNode[] | undefined): MarkdownInline[] {
  const result: MarkdownInline[] = [];
  for (const node of nodes ?? []) {
    switch (node.type) {
      case 'text':
      case 'html':
        // 原始 HTML 不解释，按字面文本显示
        result.push({ type: 'text', value: node.value ?? '' });
        break;
      case 'inlineCode':
        result.push({ type: 'inlineCode', value: node.value ?? '' });
        break;
      case 'break':
        result.push({ type: 'break' });
        break;
      case 'strong':
      case 'emphasis':
      case 'delete':
        result.push({ type: node.type, children: inlineChildren(node.children) });
        break;
      case 'link':
      case 'linkReference':
        // 模型提供的 URL 与引用定义一律丢弃，只保留链接文字
        result.push(...inlineChildren(node.children));
        break;
      case 'image': {
        const alt = node.alt ?? '';
        result.push({ type: 'text', value: alt.trim() === '' ? '[图片]' : `[图片：${alt}]` });
        break;
      }
      case 'imageReference': {
        const alt = node.alt ?? node.label ?? node.identifier ?? '';
        result.push({ type: 'text', value: alt.trim() === '' ? '[图片]' : `[图片：${alt}]` });
        break;
      }
      case 'footnoteReference':
        result.push({ type: 'text', value: `[${node.label ?? node.identifier ?? '注'}]` });
        break;
      default:
        // 未知行内节点只递归其可见文字，不解释属性或地址
        if (node.children !== undefined) {
          result.push(...inlineChildren(node.children));
        } else if (typeof node.value === 'string') {
          result.push({ type: 'text', value: node.value });
        }
    }
  }
  return result;
}

function blockChildren(nodes: MdNode[] | undefined): MarkdownBlock[] {
  const result: MarkdownBlock[] = [];
  for (const node of nodes ?? []) {
    switch (node.type) {
      case 'paragraph':
        result.push({ type: 'paragraph', children: inlineChildren(node.children) });
        break;
      case 'heading':
        result.push({
          type: 'heading',
          depth: Math.min(6, Math.max(1, typeof node.depth === 'number' ? node.depth : 1)),
          children: inlineChildren(node.children),
        });
        break;
      case 'code':
        result.push({
          type: 'code',
          value: node.value ?? '',
          ...(typeof node.lang === 'string' && node.lang.trim() !== '' ? { lang: node.lang.trim() } : {}),
        });
        break;
      case 'blockquote':
        result.push({ type: 'blockquote', children: blockChildren(node.children) });
        break;
      case 'list': {
        const ordered = node.ordered === true;
        const start = ordered && typeof node.start === 'number' ? node.start : undefined;
        const items: MarkdownListItem[] = [];
        for (const item of node.children ?? []) {
          if (item.type !== 'listItem') continue;
          const entry: MarkdownListItem = { blocks: blockChildren(item.children) };
          if (typeof item.checked === 'boolean') entry.checked = item.checked;
          items.push(entry);
        }
        result.push({
          type: 'list',
          ordered,
          items,
          ...(start !== undefined ? { start } : {}),
        });
        break;
      }
      case 'table': {
        const rows = (node.children ?? []).filter((row) => row.type === 'tableRow');
        const cellsOf = (row: MdNode) =>
          (row.children ?? []).filter((cell) => cell.type === 'tableCell').map((cell) => inlineChildren(cell.children));
        const head = rows.length > 0 ? cellsOf(rows[0]) : [];
        const rowsOfCells = rows.slice(1).map(cellsOf);
        const align = (node.align ?? []).map((item) =>
          item === 'left' || item === 'center' || item === 'right' ? item : undefined,
        );
        result.push({ type: 'table', align, head, rows: rowsOfCells });
        break;
      }
      case 'thematicBreak':
        result.push({ type: 'thematicBreak' });
        break;
      case 'html':
        // 块级原始 HTML 按字面文本放进段落，不解析标签
        result.push({ type: 'paragraph', children: [{ type: 'text', value: node.value ?? '' }] });
        break;
      case 'definition':
        break;
      default:
        if (node.children !== undefined) {
          result.push(...blockChildren(node.children));
        } else if (typeof node.value === 'string' && node.value.trim() !== '') {
          result.push({ type: 'paragraph', children: [{ type: 'text', value: node.value }] });
        }
    }
  }
  return result;
}

/** 解析模型回复 Markdown；同步、无 DOM 依赖，可在 node --test 中直接回归 */
export function parseAssistantMarkdown(source: string): MarkdownBlock[] {
  if (typeof source !== 'string' || source.trim() === '') return [];
  if (hasExcessiveNesting(source)) {
    return [{ type: 'paragraph', children: [{ type: 'text', value: source }] }];
  }
  const tree = processor.parse(source) as unknown as MdNode;
  return blockChildren(tree.children);
}
