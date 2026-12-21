import { createElement, useMemo, type ReactNode } from 'react';
import { parseAssistantMarkdown, type MarkdownBlock, type MarkdownInline } from './markdown';
import styles from './assistant.module.css';

const HEADING_CLASS: Record<number, string> = {
  1: styles.mdH1,
  2: styles.mdH2,
  3: styles.mdH3,
  4: styles.mdH4,
  5: styles.mdH5,
  6: styles.mdH6,
};

function renderInline(nodes: MarkdownInline[], prefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${prefix}-${index}`;
    switch (node.type) {
      case 'text':
        return node.value;
      case 'strong':
        return <strong key={key}>{renderInline(node.children, key)}</strong>;
      case 'emphasis':
        return <em key={key}>{renderInline(node.children, key)}</em>;
      case 'delete':
        return <del key={key}>{renderInline(node.children, key)}</del>;
      case 'inlineCode':
        return (
          <code key={key} className={styles.mdInlineCode}>
            {node.value}
          </code>
        );
      case 'break':
        return <br key={key} />;
    }
  });
}

function renderBlocks(blocks: MarkdownBlock[], prefix: string): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${prefix}-${index}`;
    switch (block.type) {
      case 'paragraph':
        return (
          <p key={key} className={styles.mdParagraph}>
            {renderInline(block.children, key)}
          </p>
        );
      case 'heading':
        return createElement(
          `h${block.depth}`,
          { key, className: HEADING_CLASS[block.depth] ?? styles.mdH6 },
          renderInline(block.children, key),
        );
      case 'code':
        return (
          <pre
            key={key}
            className={styles.mdCodeBlock}
            tabIndex={0}
            aria-label={block.lang !== undefined ? `${block.lang} 代码块` : '代码块'}
          >
            <code>{block.value}</code>
          </pre>
        );
      case 'blockquote':
        return (
          <blockquote key={key} className={styles.mdBlockquote}>
            {renderBlocks(block.children, key)}
          </blockquote>
        );
      case 'list': {
        const items = block.items.map((item, itemIndex) => {
          const itemKey = `${key}-${itemIndex}`;
          if (item.checked === undefined) {
            return <li key={itemKey}>{renderBlocks(item.blocks, itemKey)}</li>;
          }
          return (
            <li key={itemKey} className={styles.mdTaskItem}>
              <input
                type="checkbox"
                className={styles.mdTaskCheckbox}
                checked={item.checked}
                disabled
                readOnly
                tabIndex={-1}
                aria-hidden="true"
              />
              <div className={styles.mdTaskContent}>
                <span className={styles.srOnly}>{item.checked ? '已完成：' : '未完成：'}</span>
                {renderBlocks(item.blocks, itemKey)}
              </div>
            </li>
          );
        });
        if (block.ordered) {
          return (
            <ol key={key} className={styles.mdList} start={block.start !== undefined && block.start !== 1 ? block.start : undefined}>
              {items}
            </ol>
          );
        }
        return (
          <ul key={key} className={styles.mdList}>
            {items}
          </ul>
        );
      }
      case 'table': {
        const columnCount = Math.max(
          block.head.length,
          ...block.rows.map((row) => row.length),
          1,
        );
        const alignAt = (column: number) => block.align[column];
        return (
          <div key={key} className={styles.mdTableWrap} tabIndex={0} role="region" aria-label="表格">
            <table className={styles.mdTable}>
              {block.head.length > 0 ? (
                <thead>
                  <tr>
                    {Array.from({ length: columnCount }, (_, column) => (
                      <th key={column} scope="col" style={{ textAlign: alignAt(column) }}>
                        {renderInline(block.head[column] ?? [], `${key}-h-${column}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
              ) : null}
              {block.rows.length > 0 ? (
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {Array.from({ length: columnCount }, (_, column) => (
                        <td key={column} style={{ textAlign: alignAt(column) }}>
                          {renderInline(row[column] ?? [], `${key}-${rowIndex}-${column}`)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              ) : null}
            </table>
          </div>
        );
      }
      case 'thematicBreak':
        return <hr key={key} className={styles.mdHr} />;
    }
  });
}

/**
 * 模型回复 Markdown：只渲染解析后的安全节点，不使用 HTML 注入入口，不生成链接或图片。
 * 用户消息和后端通知不经过本组件。
 */
export function AssistantMarkdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseAssistantMarkdown(text), [text]);
  if (blocks.length === 0) return null;
  return <div className={styles.md}>{renderBlocks(blocks, 'md')}</div>;
}
