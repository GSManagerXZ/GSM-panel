import { Button } from '@douyinfe/semi-ui';
import { IconInfoCircle, IconLink } from '@douyinfe/semi-icons';
import type { ChatEntry, ConversationState } from './model';
import { AssistantMarkdown } from './AssistantMarkdown';
import { AssistantToolProgress } from './AssistantToolProgress';
import styles from './assistant.module.css';

interface AssistantTranscriptProps {
  entries: ChatEntry[];
  /** 实例入口：仅在用户点击后调用；不传时只显示文字，不生成可导航控件 */
  onOpenInstance?: (instanceId: string) => void;
  /** 历史只读：不把归档时的 waiting 显示成仍在等待用户操作 */
  readOnly?: boolean;
  /** 活跃对话状态：只用于当前用户轮次的工具进度标题；历史只读视图不传 */
  live?: ConversationState | null;
}

/**
 * 活跃对话与历史记录共用的记录区：
 * - 用户消息、后端 notice 与历史警告保持纯文本；
 * - 模型回复助手消息用安全 Markdown 渲染（无 HTML、无远程资源、无链接导航）；
 * - 工具活动交 AssistantToolProgress：同一用户轮次聚合为一个默认折叠的进度标题；
 * - 实例入口只来自后端结构化 links，用户点击后才导航。
 */
export function AssistantTranscript({
  entries,
  onOpenInstance,
  readOnly = false,
  live = null,
}: AssistantTranscriptProps) {
  return (
    <>
      {entries.map((entry) => {
        if (entry.kind === 'user') {
          return (
            <div key={entry.id} className={styles.entryUser}>
              <span className={styles.srOnly}>我：</span>
              <p className={styles.userBubble}>{entry.text}</p>
            </div>
          );
        }
        if (entry.kind === 'assistant') {
          return (
            <div key={entry.id} className={styles.entryAssistant}>
              <span className={styles.srOnly}>助手：</span>
              <div className={styles.assistantBubble}>
                <AssistantMarkdown text={entry.text} />
              </div>
            </div>
          );
        }
        if (entry.kind === 'tools') {
          return (
            <AssistantToolProgress
              key={entry.id}
              tools={entry.tools}
              readOnly={readOnly}
              live={!readOnly && live !== null && live.toolEntryId === entry.id ? live : null}
            />
          );
        }
        if (entry.kind === 'links') {
          return (
            <div key={entry.id} className={styles.entryLinks} role="group" aria-label="可前往的实例">
              {entry.links.map((link) =>
                onOpenInstance === undefined ? (
                  <span key={`${link.instanceId}:${link.nodeName ?? ''}`} className={styles.linkStatic}>
                    {link.label}
                    {`（实例编号：${link.instanceId}${link.nodeName !== undefined ? `，节点：${link.nodeName}` : ''}）`}
                  </span>
                ) : (
                  <Button
                    key={`${link.instanceId}:${link.nodeName ?? ''}`}
                    className={styles.linkButton}
                    size="small"
                    theme="light"
                    type="primary"
                    icon={<IconLink aria-hidden="true" />}
                    aria-label={`前往实例详情：${link.label}（实例编号 ${link.instanceId}${link.nodeName !== undefined ? `，节点 ${link.nodeName}` : ''}）`}
                    onClick={() => onOpenInstance(link.instanceId)}
                  >
                    <span
                      className={styles.linkText}
                      title={`${link.label}（实例编号：${link.instanceId}${link.nodeName !== undefined ? `，节点：${link.nodeName}` : ''}）`}
                    >
                      <span className={styles.linkLabel}>{link.label}</span>
                      <span className={styles.linkMeta}>
                        {link.nodeName !== undefined ? (
                          <span className={styles.linkNode}>节点：{link.nodeName}</span>
                        ) : null}
                        <span className={styles.linkId} title={link.instanceId}>
                          编号：{link.instanceId}
                        </span>
                      </span>
                    </span>
                  </Button>
                ),
              )}
            </div>
          );
        }
        return (
          <div key={entry.id} className={styles.entryNotice} role="note">
            <IconInfoCircle size="small" aria-hidden="true" className={styles.noticeIcon} />
            <p>
              <span className={styles.srOnly}>提示：</span>
              {entry.text}
            </p>
          </div>
        );
      })}
    </>
  );
}
