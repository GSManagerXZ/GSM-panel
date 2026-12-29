import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Button, Skeleton, Tag, Tooltip } from '@douyinfe/semi-ui';
import {
  IconArrowLeft,
  IconClose,
  IconCommentStroked,
  IconExpand,
  IconHistory,
  IconPlus,
  IconRefresh,
  IconSetting,
  IconShrink,
} from '@douyinfe/semi-icons';
import type { AssistantSettingsView } from '../api/assistant';
import { InlineNotice } from '../components/InlineNotice';
import { DocsGuideButton } from '../components/docsGuide/DocsGuideButton';
import { useAssistant, type AssistantSettingsPhase } from './context';
import { AssistantChat } from './AssistantChat';
import { AssistantHistoryDetail, AssistantHistoryList } from './AssistantHistory';
import { AssistantSettingsForm } from './AssistantSettingsForm';
import styles from './assistant.module.css';

const FAB_ID = 'gsm-assistant-fab';
const PANEL_ID = 'gsm-assistant-panel';
const TITLE_ID = 'gsm-assistant-title';

function statusBadge(phase: AssistantSettingsPhase, settings: AssistantSettingsView | null): ReactNode {
  if (phase === 'ready' && settings !== null) {
    if (!settings.configured) {
      return (
        <Tag size="small" type="light" color="amber">
          未配置
        </Tag>
      );
    }
    if (!settings.mcpReady) {
      return (
        <Tag size="small" type="light" color="amber">
          工具未就绪
        </Tag>
      );
    }
    return (
      <Tag size="small" type="light" color="green">
        已配置
      </Tag>
    );
  }
  if (phase === 'error') {
    return (
      <Tag size="small" type="light" color="red">
        读取失败
      </Tag>
    );
  }
  return (
    <Tag size="small" type="light" color="grey">
      读取中
    </Tag>
  );
}

/**
 * 登录后常驻右下角的 AI 助手入口与浮动面板。
 * 非模态：不抢页面、不阻断导航；Esc 收起并把焦点还给入口按钮，面板内状态由 Provider 持有。
 * 全屏只放大同一条助手面板（不改路由），Esc 先退出全屏再收起；历史视图与活跃对话分区显示。
 */
export function AssistantDock({
  skipFocusOnCloseRef,
  showFab = true,
}: {
  /** 点击实例入口导航时置位：关闭面板后不把焦点从目标页标题抢回入口按钮 */
  skipFocusOnCloseRef?: { current: boolean };
  /** 个人中心关闭常驻入口后只隐藏右下角按钮；场景入口仍可打开同一面板 */
  showFab?: boolean;
}) {
  const {
    open,
    togglePanel,
    closePanel,
    viewMode,
    fullscreen,
    toggleFullscreen,
    exitFullscreen,
    settingsPhase,
    settings,
    settingsError,
    reloadSettings,
    beginEditSettings,
    conversation,
    resetConversation,
    canReset,
    toggleHistory,
  } = useAssistant();
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const wasOpenRef = useRef(false);

  const ready = settingsPhase === 'ready' && settings !== null;
  const effectiveView =
    ready && settings !== null ? (settings.configured ? viewMode : 'settings') : settingsPhase;
  const historyView = effectiveView === 'history' || effectiveView === 'historyDetail';

  // 打开或视图切换（骨架屏 → 表单/对话、设置 ↔ 对话）后把焦点放回面板标题，避免焦点落到 body；
  // 收起后把焦点还给右下角入口，保证纯键盘可往返。
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      const frame = window.requestAnimationFrame(() => {
        titleRef.current?.focus({ preventScroll: true });
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      const skipFocus = skipFocusOnCloseRef?.current === true;
      if (skipFocusOnCloseRef !== undefined) skipFocusOnCloseRef.current = false;
      if (!skipFocus) {
        document.getElementById(FAB_ID)?.focus({ preventScroll: true });
      }
    }
    return undefined;
  }, [open, effectiveView, skipFocusOnCloseRef]);

  // 面板只在打开时挂载；输入草稿等状态在 Provider 中，不受挂载影响
  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
      event.stopPropagation();
      if (fullscreen) {
        event.preventDefault();
        exitFullscreen();
      } else {
        closePanel();
      }
    }
  };

  let body: ReactNode;
  if (settingsPhase === 'idle' || settingsPhase === 'loading') {
    body = (
      <div className={styles.loadingBody} role="status" aria-live="polite" aria-busy="true">
        <span className={styles.srOnly}>正在读取助手配置</span>
        <Skeleton
          loading
          active
          placeholder={
            <div className={styles.skeletonInner}>
              <Skeleton.Title style={{ width: 148, marginBottom: 14 }} />
              <Skeleton.Paragraph rows={5} />
            </div>
          }
        />
      </div>
    );
  } else if (settingsPhase === 'error' || settings === null) {
    body = (
      <div className={styles.stateBody}>
        <InlineNotice
          type="danger"
          title="读取助手配置失败"
          description={settingsError ?? '后端没有返回配置信息。'}
        />
        <div className={styles.stateActions}>
          <Button theme="solid" type="primary" icon={<IconRefresh aria-hidden="true" />} onClick={reloadSettings}>
            重试
          </Button>
        </div>
      </div>
    );
  } else if (effectiveView === 'settings') {
    body = <AssistantSettingsForm />;
  } else if (effectiveView === 'history') {
    body = <AssistantHistoryList />;
  } else if (effectiveView === 'historyDetail') {
    body = <AssistantHistoryDetail />;
  } else {
    body = <AssistantChat />;
  }

  const showChatActions = ready && settings?.configured === true;
  const inSettings = effectiveView === 'settings';

  return (
    <>
      {open ? (
        <section
          id={PANEL_ID}
          className={fullscreen ? `${styles.panel} ${styles.panelFullscreen}` : styles.panel}
          role="dialog"
          aria-modal="false"
          aria-labelledby={TITLE_ID}
          tabIndex={-1}
          onKeyDown={handlePanelKeyDown}
        >
          <header className={styles.header}>
            <div className={styles.headerMain}>
              <IconCommentStroked size="large" aria-hidden="true" className={styles.headerIcon} />
              <h2 id={TITLE_ID} ref={titleRef} tabIndex={-1} className={styles.title}>
                AI 助手
              </h2>
              {historyView ? (
                <Tag size="small" type="light" color="grey">
                  历史只读
                </Tag>
              ) : (
                statusBadge(settingsPhase, settings)
              )}
            </div>
            <div className={styles.headerActions}>
              <DocsGuideButton
                articleId="ai-assistant"
                variant="text"
                label="使用指南"
                size="small"
                className={styles.headerGuideBtn}
              />
              {showChatActions ? (
                historyView ? (
                  <Tooltip content="回到当前对话（历史记录保持只读）" position="bottom">
                    <Button
                      theme="borderless"
                      type="tertiary"
                      size="small"
                      icon={<IconArrowLeft aria-hidden="true" />}
                      aria-label="返回当前对话"
                      onClick={toggleHistory}
                    >
                      <span className={styles.headerActionLabel}>返回对话</span>
                    </Button>
                  </Tooltip>
                ) : (
                  <>
                    <Tooltip content="查看当前账号最近保存的历史对话（只读）" position="bottom">
                      <Button
                        theme="borderless"
                        type="tertiary"
                        size="small"
                        icon={<IconHistory aria-hidden="true" />}
                        aria-label="历史对话"
                        onClick={toggleHistory}
                      >
                        <span className={styles.headerActionLabel}>历史</span>
                      </Button>
                    </Tooltip>
                    <Tooltip
                      content={canReset ? '开始新对话，清空当前记录' : conversation.busy ? '审批提交处理中，请稍候' : '开始新对话'}
                      position="bottom"
                    >
                      <Button
                        theme="borderless"
                        type="tertiary"
                        size="small"
                        icon={<IconPlus aria-hidden="true" />}
                        aria-label="新建对话"
                        disabled={!canReset}
                        onClick={resetConversation}
                      >
                        <span className={styles.headerBtnLabel}>新建</span>
                      </Button>
                    </Tooltip>
                    <Tooltip content="修改协议、请求地址、模型或密钥" position="bottom">
                      <Button
                        theme="borderless"
                        type="tertiary"
                        size="small"
                        icon={<IconSetting aria-hidden="true" />}
                        aria-label="助手设置"
                        aria-pressed={inSettings}
                        disabled={!ready}
                        onClick={beginEditSettings}
                      >
                        <span className={styles.headerBtnLabel}>设置</span>
                      </Button>
                    </Tooltip>
                  </>
                )
              ) : null}
              <Tooltip content={fullscreen ? '退出全屏，回到浮动面板' : '全屏显示助手'} position="bottom">
                <Button
                  theme="borderless"
                  type="tertiary"
                  size="small"
                  icon={fullscreen ? <IconShrink aria-hidden="true" /> : <IconExpand aria-hidden="true" />}
                  aria-label={fullscreen ? '退出全屏' : '全屏显示助手'}
                  aria-pressed={fullscreen}
                  onClick={toggleFullscreen}
                >
                  <span className={styles.headerActionLabel}>{fullscreen ? '退出全屏' : '全屏'}</span>
                </Button>
              </Tooltip>
              <Tooltip content="收起助手" position="bottom">
                <Button
                  theme="borderless"
                  type="tertiary"
                  size="small"
                  icon={<IconClose aria-hidden="true" />}
                  aria-label="收起 AI 助手"
                  aria-controls={PANEL_ID}
                  onClick={closePanel}
                />
              </Tooltip>
            </div>
          </header>
          <div className={styles.body}>{body}</div>
        </section>
      ) : null}

      {showFab && !(open && fullscreen) ? (
        <div className={styles.fabWrap}>
          <Button
            id={FAB_ID}
            className={styles.fab}
            theme="solid"
            type="primary"
            size="large"
            icon={<IconCommentStroked aria-hidden="true" />}
            aria-expanded={open}
            aria-controls={open ? PANEL_ID : undefined}
            aria-label={open ? '收起 AI 助手' : '打开 AI 助手'}
            onClick={togglePanel}
          >
            AI 助手
          </Button>
        </div>
      ) : null}
    </>
  );
}
