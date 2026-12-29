import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Button, TextArea, Tooltip } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconCommentStroked,
  IconHistory,
  IconInfoCircle,
  IconPlus,
  IconSend,
  IconSpin,
  IconStop,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../components/InlineNotice';
import { useAssistant } from './context';
import { AssistantInteractionCard } from './AssistantInteractionCard';
import { AssistantRiskApproval } from './AssistantRiskApproval';
import { AssistantTaskWait } from './AssistantTaskWait';
import { AssistantTranscript } from './AssistantTranscript';
import { retryDisplayText, type ConversationState, type InteractionAction } from './model';
import { SCENARIO_MESSAGE_MAX_BYTES, scenarioByteLength } from './scenario';
import { isTranscriptAtBottom } from './scrollFollow';
import styles from './assistant.module.css';

function pendingText(conversation: ConversationState): string {
  if (conversation.retry !== null) return retryDisplayText(conversation.retry);
  if (conversation.dispatched?.action === 'approve') return '正在提交批准…';
  if (conversation.dispatched?.action === 'deny') return '正在提交拒绝…';
  if (conversation.dispatched !== null) return '正在提交你的回复…';
  const last = conversation.entries[conversation.entries.length - 1];
  return last !== undefined && last.kind === 'user' ? '助手正在处理…' : '助手正在继续处理…';
}

function ChatWelcome() {
  return (
    <div className={styles.welcome}>
      <p className={styles.welcomeTitle}>可以帮你核对和操作实例</p>
      <p className={styles.welcomeText}>
        直接说明需求。助手会先读取你有权限访问的实例；开服、停服、重启等操作会在独立区域由你核对对象与影响后批准或拒绝。批准后面板会重新核对权限与目标再提交，受理不等于执行完成。
      </p>
      <p className={styles.welcomeText}>
        助手的输入与选择请求可以跳过；需要审批的操作只在独立区域由你批准或拒绝。
      </p>
    </div>
  );
}

/**
 * 对话视图：消息记录、普通交互卡片、高风险审批独立区、恢复区与输入区。
 * 模型回复用安全 Markdown 渲染（不解析原始 HTML、不加载远程资源、链接不可导航）；
 * 用户消息与后端 notice / historyWarning 保持纯文本；工具活动按模型中间文字分组并紧随实际位置；
 * 处理中/等待重试/任务等待时输入区旁提供明显可访问的「停止」，交互提交在途时不显示，避免中断或重复发送；
 * 手动停止后保留全部记录并直接恢复输入与发送，不再提供「继续处理」，新消息在同一对话内提交。
 */
export function AssistantChat() {
  const {
    settings,
    conversation,
    messageDraft,
    setMessageDraft,
    sendMessage,
    stopConversation,
    interact,
    resetConversation,
    openTaskCenter,
    openInstanceLink,
    flowNotice,
    sendNotice,
    canSend,
    canReset,
    canStop,
    interactionLocked,
    pendingScenarios,
    sendPendingScenario,
    discardPendingScenario,
    instanceDetailScope,
  } = useAssistant();

  const [interactionValue, setInteractionValue] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const transcriptContentRef = useRef<HTMLDivElement | null>(null);
  /** 是否跟随对话末尾：只由记录区滚动与用户的发送/交互动作更新；向上阅读旧内容时保持 false，不强拉回底部 */
  const followBottomRef = useRef(true);
  const interactionFocusRef = useRef<HTMLDivElement | null>(null);
  const hadInteractionRef = useRef(false);
  const stopWasAvailableRef = useRef(false);

  const { interaction, busy, dispatched, error, entries } = conversation;
  const transcriptReady = settings !== null;

  /** 仅在仍跟随底部时把记录区滚到真实底部；只改记录区自身 scrollTop，不滚动外页、不移动焦点 */
  const pinTranscriptToBottom = () => {
    if (!followBottomRef.current) return;
    const element = transcriptRef.current;
    // 赋值为 scrollHeight 时由浏览器自行夹取到真实上限，不另算一遍可滚动高度
    if (element !== null) element.scrollTop = element.scrollHeight;
  };

  /** 用户滚动（滚轮、触控、键盘、拖动滚动条）或程序贴底后，按真实位置更新是否继续跟随 */
  const handleTranscriptScroll = () => {
    const element = transcriptRef.current;
    if (element !== null) followBottomRef.current = isTranscriptAtBottom(element);
  };

  // 新的交互对象出现时清空上一轮的输入与选择；同一交互在提交中/失败后对象引用不变，草稿得以保留
  useEffect(() => {
    setInteractionValue('');
    setSelected([]);
  }, [interaction]);

  // 交互或审批出现时把焦点移到区块容器（不直接聚焦危险按钮），由读屏按标题播报；
  // 交互处理完消失（提交成功、跳过成功或新建对话）后把焦点放回对话记录，避免焦点落到 body。
  useEffect(() => {
    if (interaction !== null) {
      hadInteractionRef.current = true;
      interactionFocusRef.current?.focus({ preventScroll: true });
      return;
    }
    if (hadInteractionRef.current) {
      hadInteractionRef.current = false;
      transcriptRef.current?.focus({ preventScroll: true });
    }
  }, [interaction]);

  // 每次 React 更新（新文字、工具组、待处理行、等待条、错误区等）完成布局后，在绘制前贴底；
  // 仅跟随底部时执行，用户已向上阅读则保留位置；不做平滑动画，不改动外页或焦点。
  useLayoutEffect(() => {
    if (!transcriptReady) return;
    pinTranscriptToBottom();
  });

  // 不触发 AssistantChat 重渲染的高度变化也需要跟随：
  // - 记录区自身尺寸变化（任务等待条、审批/交互区、恢复区或 Composer 变高，窗口缩放与全屏切换）；
  // - 记录内容高度增长（展开/收起工具明细、子组件内部更新等）。
  // ResizeObserver 回调发生在布局之后、绘制之前；不可用时退回窗口尺寸监听，React 更新仍由上面的布局效果处理。
  useEffect(() => {
    if (!transcriptReady) return undefined;
    const element = transcriptRef.current;
    const content = transcriptContentRef.current;
    if (element === null || content === null) return undefined;
    const onResize = () => {
      if (followBottomRef.current) element.scrollTop = element.scrollHeight;
    };
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(onResize);
      observer.observe(element);
      observer.observe(content);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [transcriptReady]);

  // 点击「停止」后按钮随状态收起；若焦点因此落回 body，则交给对话记录，便于接下来阅读或 Tab 到输入框
  useEffect(() => {
    const wasAvailable = stopWasAvailableRef.current;
    stopWasAvailableRef.current = canStop;
    if (wasAvailable && !canStop && (document.activeElement === null || document.activeElement === document.body)) {
      transcriptRef.current?.focus({ preventScroll: true });
    }
  }, [canStop]);

  if (settings === null) return null;

  const riskFailed = error !== null && interaction?.kind === 'risk' && interactionLocked;
  const composerDisabled = interaction !== null || error !== null || !settings.mcpReady;
  const hasTurnTools = conversation.toolEntryId !== null;

  /** 保留请求当前为何仍不能手动发送（与 Provider 的 canSend 条件一致）；未保留或可发送时为 null */
  let pendingBlockedHint: string | null = null;
  if (pendingScenarios.length > 0 && !canSend) {
    if (!settings.configured) {
      pendingBlockedHint = '先在助手设置中保存模型配置；请求不会丢失。';
    } else if (!settings.mcpReady) {
      pendingBlockedHint = '内部 MCP 接入未就绪，请到设置中重新保存配置。';
    } else if (conversation.busy) {
      pendingBlockedHint = '助手正在处理当前请求；可等待完成或点「停止」后再手动发送。';
    } else if (conversation.interaction !== null) {
      pendingBlockedHint = '请先处理上方的回复或审批。';
    } else if (conversation.error !== null) {
      pendingBlockedHint = '上一次请求未完成；请先点「新建对话」，再手动发送保留的请求。';
    }
  }

  let placeholder = '输入消息，Enter 发送，Shift+Enter 换行';
  if (interaction !== null) {
    placeholder = interaction.kind === 'risk' ? '请先处理上方的操作审批' : '请先完成上方的回复或跳过';
  } else if (error !== null) {
    placeholder = '本次对话已停止，请先新建对话';
  } else if (!settings.mcpReady) {
    placeholder = '内部 MCP 接入未就绪，请先到设置中重新保存配置';
  } else if (conversation.stopped) {
    placeholder = '已停止本轮等待，可直接输入新消息';
  }

  /** 发送按钮与 Enter 共用：只有确实发出非空新消息才恢复跟随；空输入、停止/审批等其它动作不改阅读位置 */
  const submitMessage = () => {
    if (!canSend || messageDraft.trim() === '') return;
    followBottomRef.current = true;
    sendMessage();
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitMessage();
  };

  const handleInteractionAction = (action: InteractionAction) => {
    if (interaction === null) return;
    if (action === 'submit') {
      if (interaction.kind === 'input') {
        interact('submit', { value: interactionValue });
      } else if (interaction.kind === 'select') {
        interact('submit', { selected });
      }
      return;
    }
    if (action === 'skip') {
      interact('skip');
      return;
    }
    interact(action);
  };

  return (
    <div className={interaction !== null ? `${styles.chat} ${styles.chatWithInteraction}` : styles.chat}>
      {!settings.mcpReady ? (
        <div className={styles.chatBanner}>
          <InlineNotice
            type="warning"
            title="内部 MCP 接入未就绪"
            description="助手暂时无法查询或操作实例。请到助手设置中重新保存配置；仍不可用时请查看面板日志。"
          />
        </div>
      ) : null}

      <div
        className={styles.transcript}
        ref={transcriptRef}
        role="log"
        aria-live="polite"
        aria-relevant="additions text"
        aria-label="对话记录"
        tabIndex={0}
        onScroll={handleTranscriptScroll}
      >
        <div className={styles.transcriptContent} ref={transcriptContentRef}>
          {flowNotice !== null ? (
            <div className={styles.entryNotice} role="note">
              <IconTickCircle size="small" aria-hidden="true" className={styles.noticeIcon} />
              <p>
                <span className={styles.srOnly}>提示：</span>
                {flowNotice}
              </p>
            </div>
          ) : null}

          {entries.length === 0 && flowNotice === null ? <ChatWelcome /> : null}

          <AssistantTranscript entries={entries} live={conversation} onOpenInstance={openInstanceLink} />

          {busy && !hasTurnTools && conversation.taskWait === null ? (
            <div className={styles.pendingRow} role="status" aria-live="polite">
              <IconSpin spin size="small" aria-hidden="true" className={styles.pendingIcon} />
              <span>{pendingText(conversation)}</span>
            </div>
          ) : null}
        </div>
      </div>

      {conversation.taskWait !== null ? <AssistantTaskWait task={conversation.taskWait} /> : null}

      {interaction !== null ? (
        <div
          ref={interactionFocusRef}
          className={styles.interactionAnchor}
          tabIndex={0}
          role="region"
          aria-label={interaction.kind === 'risk' ? '操作审批区，可滚动查看完整内容' : '交互回复区，可滚动查看完整内容'}
        >
          {interaction.kind === 'risk' ? (
            <AssistantRiskApproval
              interaction={interaction}
              busy={busy}
              locked={interactionLocked}
              pendingAction={dispatched?.action ?? null}
              onApprove={() => interact('approve')}
              onDeny={() => interact('deny')}
            />
          ) : (
            <AssistantInteractionCard
              interaction={interaction}
              busy={busy}
              locked={interactionLocked}
              pendingAction={dispatched?.action ?? null}
              value={interactionValue}
              selected={selected}
              onValueChange={setInteractionValue}
              onSelectedChange={setSelected}
              onSubmit={() => handleInteractionAction('submit')}
              onSkip={() => handleInteractionAction('skip')}
            />
          )}
        </div>
      ) : null}

      {error !== null ? (
        <div className={styles.recoveryBox} role="alert">
          <div className={styles.recoveryHead}>
            <IconAlertCircle aria-hidden="true" className={styles.recoveryIcon} />
            <span>{riskFailed ? '审批结果未确认' : '本次请求未完成'}</span>
          </div>
          <p className={styles.recoveryReason}>{error}</p>
          <p className={styles.recoveryGuide}>
            {riskFailed
              ? '操作可能已经执行，请不要重复批准。请打开任务中心，按原操作编号或实例状态核对；也可以新建对话重新开始。'
              : '本次请求没有自动重试，助手已停止继续处理。请新建对话重新开始；如果此前已发起实例操作，请打开任务中心按原操作编号核对。'}
          </p>
          <div className={styles.recoveryActions}>
            <Button
              size="small"
              theme="light"
              type="primary"
              icon={<IconHistory aria-hidden="true" />}
              onClick={openTaskCenter}
            >
              打开任务中心
            </Button>
            <Button
              size="small"
              theme="solid"
              type="primary"
              icon={<IconPlus aria-hidden="true" />}
              disabled={!canReset}
              onClick={resetConversation}
            >
              新建对话
            </Button>
          </div>
        </div>
      ) : null}

      {pendingScenarios.length === 0 ? null : (
        <section className={styles.pendingQueue} aria-label="保留的助手请求">
          {pendingScenarios.map((item, index) => (
            <article key={`${item.request.kind}:${index}:${item.request.text.length}`} className={styles.pendingCard}>
              <div className={styles.pendingHead}>
                <IconCommentStroked size="small" aria-hidden="true" className={styles.pendingIcon} />
                <span className={styles.pendingTitle}>保留的请求：{item.request.title}</span>
                {pendingScenarios.length > 1 ? (
                  <span className={styles.pendingCount}>
                    {index + 1} / {pendingScenarios.length}
                  </span>
                ) : null}
              </div>
              <p className={styles.pendingReason}>{item.reason}</p>
              {pendingBlockedHint === null ? null : (
                <p className={styles.pendingReason}>当前还不能发送：{pendingBlockedHint}</p>
              )}
              <details className={styles.pendingDetails}>
                <summary>
                  查看将发送的完整内容（{scenarioByteLength(item.request.text)} / {SCENARIO_MESSAGE_MAX_BYTES} 字节）
                </summary>
                <pre className={styles.pendingPreview} tabIndex={0} role="region" aria-label="保留请求将发送的完整内容">
                  {item.request.text}
                </pre>
              </details>
              <div className={styles.pendingActions}>
                <Button
                  size="small"
                  theme="solid"
                  type="primary"
                  disabled={!canSend}
                  onClick={() => sendPendingScenario(index)}
                >
                  发送保留的请求
                </Button>
                <Button
                  size="small"
                  theme="borderless"
                  type="tertiary"
                  onClick={() => discardPendingScenario(index)}
                >
                  丢弃
                </Button>
              </div>
            </article>
          ))}
        </section>
      )}

      <div className={styles.composerArea}>
        {instanceDetailScope === null ? null : (
          <p className={styles.detailScopeHint} role="status">
            <IconCommentStroked size="small" aria-hidden="true" className={styles.detailScopeIcon} />
            {instanceDetailScope.snapshot === null ? (
              <span>当前实例详情尚未核实成功，普通消息暂不附带实例上下文。</span>
            ) : (
              <span>
                默认实例：
                {instanceDetailScope.snapshot.name ?? instanceDetailScope.snapshot.id}
                {instanceDetailScope.snapshot.nodeName !== undefined
                  ? `（${instanceDetailScope.snapshot.nodeName}）`
                  : ''}
                · 普通消息仅在本轮附带该实例的标识与已知状态，不发送配置、路径或日志。
              </span>
            )}
          </p>
        )}
        {sendNotice !== null ? (
          <div className={styles.stopNotice} role="status">
            <IconInfoCircle size="small" aria-hidden="true" className={styles.stopNoticeIcon} />
            <span>{sendNotice}</span>
          </div>
        ) : null}

        <form className={styles.composerForm} onSubmit={handleFormSubmit}>
          <TextArea
            className={styles.composerInput}
            value={messageDraft}
            placeholder={placeholder}
            aria-label="输入消息"
            autosize={{ minRows: 1, maxRows: 4 }}
            disabled={composerDisabled}
            onChange={(value) => setMessageDraft(value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey) return;
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              // 当前不可发送时保留 TextArea 的默认换行，不吞掉回车，也不派发请求
              if (!canSend) return;
              event.preventDefault();
              submitMessage();
            }}
          />
          {canStop ? (
            <Tooltip content="停止当前处理、重试或任务等待；不会撤回消息、审批或取消任务" position="top">
              <Button
                className={styles.stopBtn}
                theme="light"
                type="danger"
                icon={<IconStop aria-hidden="true" />}
                onClick={stopConversation}
              >
                停止
              </Button>
            </Tooltip>
          ) : null}
          <Button
            className={styles.sendBtn}
            htmlType="submit"
            theme="solid"
            type="primary"
            icon={<IconSend aria-hidden="true" />}
            disabled={!canSend}
          >
            发送
          </Button>
        </form>
        <p className={styles.privacyHint}>
          请勿输入密码、API Key 等秘密。对话与完成操作所需的实例状态、回执会发送到所配置的模型服务。
        </p>
      </div>
    </div>
  );
}
