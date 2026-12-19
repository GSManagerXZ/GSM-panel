import { useEffect, useState } from 'react';
import { Button, Select, SideSheet, Spin, Tooltip } from '@douyinfe/semi-ui';
import {
  IconBookOpenStroked,
  IconExternalOpen,
  IconMaximize,
  IconRefresh,
  IconShrink,
} from '@douyinfe/semi-icons';
import {
  DOCS_GUIDE_ARTICLES,
  docsGuideArticle,
  docsGuideUrl,
  type DocsGuideId,
} from '../../lib/docsGuide';
import styles from './DocsGuideSheet.module.css';

export interface DocsGuideSheetProps {
  visible: boolean;
  articleId: DocsGuideId;
  onSelectArticle: (articleId: DocsGuideId) => void;
  onClose: () => void;
}

const USAGE_OPTIONS = DOCS_GUIDE_ARTICLES.filter((item) => item.category === 'usage');
const DEPLOY_OPTIONS = DOCS_GUIDE_ARTICLES.filter((item) => item.category === 'deploy');

/** 弹层层级高于普通 Modal(1000..1200) 与浮动文件窗口(901..902)，低于 Toast(2050) */
const SHEET_Z_INDEX = 1350;
/** 抽屉内部 Tooltip 与 Select 下拉菜单层级，避免被抽屉自身遮挡 */
const INNER_POPUP_Z_INDEX = 1400;

/**
 * 内嵌使用指南网页查看器：
 * 以 Semi SideSheet 承载官方在线文档 iframe，支持站内切换全部使用指南文章、
 * 刷新当前页、宽屏/标准宽度切换以及新标签页兜底打开。
 */
export function DocsGuideSheet({
  visible,
  articleId,
  onSelectArticle,
  onClose,
}: DocsGuideSheetProps) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loading, setLoading] = useState(true);
  const [wide, setWide] = useState(false);

  const article = docsGuideArticle(articleId);
  const url = docsGuideUrl(articleId);

  useEffect(() => {
    if (visible) {
      setLoading(true);
    }
  }, [visible, articleId, reloadNonce]);

  const handleReload = () => {
    setLoading(true);
    setReloadNonce((prev) => prev + 1);
  };

  return (
    <SideSheet
      placement="right"
      visible={visible}
      onCancel={onClose}
      closeOnEsc
      mask
      maskClosable
      zIndex={SHEET_Z_INDEX}
      width={wide ? 'min(1360px, 98vw)' : 'min(920px, 94vw)'}
      className={styles.sheet}
      headerStyle={{
        padding: '12px 16px',
        borderBottom: '1px solid var(--semi-color-border)',
      }}
      bodyStyle={{
        padding: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
      title={
        <div className={styles.header}>
          <div className={styles.headerLead}>
            <IconBookOpenStroked className={styles.headerIcon} aria-hidden="true" />
            <span className={styles.headerTitle}>使用指南</span>
          </div>

          <Select
            size="small"
            className={styles.articleSelect}
            value={articleId}
            zIndex={INNER_POPUP_Z_INDEX}
            dropdownMatchSelectWidth={false}
            dropdownStyle={{ minWidth: 260, maxHeight: 360 }}
            aria-label="切换使用指南文章"
            onChange={(value) => {
              if (typeof value === 'string') {
                onSelectArticle(value as DocsGuideId);
              }
            }}
          >
            <Select.OptGroup key="usage" label="使用指南">
              {USAGE_OPTIONS.map((item) => (
                <Select.Option key={item.id} value={item.id} label={item.title}>
                  {item.title}
                </Select.Option>
              ))}
            </Select.OptGroup>
            <Select.OptGroup key="deploy" label="更新、接口与总览">
              {DEPLOY_OPTIONS.map((item) => (
                <Select.Option key={item.id} value={item.id} label={item.title}>
                  {item.title}
                </Select.Option>
              ))}
            </Select.OptGroup>
          </Select>

          <div className={styles.headerActions}>
            <Tooltip content="重新加载文档页" trigger="hover" zIndex={INNER_POPUP_Z_INDEX}>
              <Button
                theme="borderless"
                type="tertiary"
                size="small"
                icon={<IconRefresh />}
                aria-label="重新加载当前使用指南"
                onClick={handleReload}
              />
            </Tooltip>

            <Tooltip
              content={wide ? '还原默认宽度' : '加宽阅读视图'}
              trigger="hover"
              zIndex={INNER_POPUP_Z_INDEX}
            >
              <Button
                theme="borderless"
                type="tertiary"
                size="small"
                icon={wide ? <IconShrink /> : <IconMaximize />}
                aria-label={wide ? '还原默认宽度' : '加宽阅读视图'}
                onClick={() => setWide((prev) => !prev)}
              />
            </Tooltip>

            <Tooltip content="在新标签页打开文档" trigger="hover" zIndex={INNER_POPUP_Z_INDEX}>
              <a
                className={styles.externalLink}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`在新标签页打开「${article.title}」`}
              >
                <IconExternalOpen size="small" aria-hidden="true" />
                <span className={styles.externalLabel}>新标签打开</span>
              </a>
            </Tooltip>
          </div>
        </div>
      }
    >
      <div className={styles.subBar}>
        <span className={styles.urlText} title={url}>
          {url}
        </span>
        <span className={styles.subHint}>如内嵌页面因网络受限未显示，可点右上角新标签打开</span>
      </div>

      <div className={styles.frameWrap}>
        {loading ? (
          <div className={styles.loadingMask} role="status" aria-live="polite" aria-busy="true">
            <Spin size="large" />
            <span className={styles.loadingText}>正在加载「{article.title}」…</span>
          </div>
        ) : null}

        {visible ? (
          <iframe
            key={`${articleId}:${reloadNonce}`}
            src={url}
            title={`GSManager 使用指南：${article.title}`}
            className={styles.iframe}
            referrerPolicy="no-referrer"
            onLoad={() => setLoading(false)}
          />
        ) : null}
      </div>
    </SideSheet>
  );
}
