import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { DocsGuideId } from '../../lib/docsGuide';
import { DocsGuideSheet } from './DocsGuideSheet';

export interface DocsGuideContextValue {
  open: boolean;
  articleId: DocsGuideId;
  openGuide: (articleId?: DocsGuideId) => void;
  closeGuide: () => void;
  selectArticle: (articleId: DocsGuideId) => void;
}

const DocsGuideContext = createContext<DocsGuideContextValue | null>(null);

export interface DocsGuideProviderProps {
  children: ReactNode;
}

/**
 * 全局使用指南提供者：统一托管内嵌文档抽屉，
 * 允许任意页面、浮层窗口、弹窗或顶栏一键打开对应功能的使用指南网页。
 */
export function DocsGuideProvider({ children }: DocsGuideProviderProps) {
  const [open, setOpen] = useState(false);
  const [articleId, setArticleId] = useState<DocsGuideId>('deploy-overview');

  const openGuide = useCallback((nextId: DocsGuideId = 'deploy-overview') => {
    setArticleId(nextId);
    setOpen(true);
  }, []);

  const closeGuide = useCallback(() => {
    setOpen(false);
  }, []);

  const selectArticle = useCallback((nextId: DocsGuideId) => {
    setArticleId(nextId);
  }, []);

  const value = useMemo<DocsGuideContextValue>(
    () => ({
      open,
      articleId,
      openGuide,
      closeGuide,
      selectArticle,
    }),
    [open, articleId, openGuide, closeGuide, selectArticle],
  );

  return (
    <DocsGuideContext.Provider value={value}>
      {children}
      <DocsGuideSheet
        visible={open}
        articleId={articleId}
        onSelectArticle={selectArticle}
        onClose={closeGuide}
      />
    </DocsGuideContext.Provider>
  );
}

export function useDocsGuide(): DocsGuideContextValue {
  const ctx = useContext(DocsGuideContext);
  if (ctx === null) {
    throw new Error('useDocsGuide 必须在 DocsGuideProvider 内使用');
  }
  return ctx;
}
