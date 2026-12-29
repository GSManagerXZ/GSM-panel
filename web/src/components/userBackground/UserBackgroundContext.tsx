import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { shouldShowUserBackground } from './model';

interface UserBackgroundContextValue {
  /** 当前已登录账号已保存的背景图片 URL；空字符串表示默认背景 */
  url: string;
  /** 当前页面是否已声明自身拥有专属背景（如游戏部署页、游戏封面/MC 实例详情页） */
  hasPageBackdrop: boolean;
  /** 是否应在当前无专属背景的页面上渲染个人背景层 */
  active: boolean;
  /** 声明当前页面拥有专属背景，返回幂等的释放函数 */
  claimPageBackdrop: () => () => void;
}

const UserBackgroundContext = createContext<UserBackgroundContextValue | null>(null);

interface UserBackgroundProviderProps {
  url: string;
  children: ReactNode;
}

/**
 * 当前登录账号的页面背景协调上下文：
 * - 持有当前账号的背景图片 URL；
 * - 记录页面专属背景层（GameBackdropLayer 或实例详情首载等待期）的引用计数；
 * - 仅当页面本身没有专属背景且当前账号配置了 URL 时，才展示个人背景层。
 */
export function UserBackgroundProvider({ url, children }: UserBackgroundProviderProps) {
  const [pageClaimCount, setPageClaimCount] = useState(0);
  const normalizedUrl = url.trim();

  const claimPageBackdrop = useCallback(() => {
    let released = false;
    setPageClaimCount((count) => count + 1);
    return () => {
      if (released) {
        return;
      }
      released = true;
      setPageClaimCount((count) => Math.max(0, count - 1));
    };
  }, []);

  const value = useMemo<UserBackgroundContextValue>(
    () => ({
      url: normalizedUrl,
      hasPageBackdrop: pageClaimCount > 0,
      active: shouldShowUserBackground(normalizedUrl, pageClaimCount),
      claimPageBackdrop,
    }),
    [normalizedUrl, pageClaimCount, claimPageBackdrop],
  );

  return (
    <UserBackgroundContext.Provider value={value}>
      {children}
    </UserBackgroundContext.Provider>
  );
}

/**
 * 在拥有专属背景的页面或组件内调用：
 * 传入 true 时在绘制前同步声明页面已有背景，避免切页时闪现个人兜底背景。
 * 在无 Provider 环境（如局部单元测试）下静默忽略。
 */
export function useClaimPageBackdrop(active: boolean): void {
  const context = useContext(UserBackgroundContext);
  const claim = context?.claimPageBackdrop;

  useLayoutEffect(() => {
    if (!active || claim === undefined) {
      return;
    }
    return claim();
  }, [active, claim]);
}

export function useUserBackground(): UserBackgroundContextValue {
  const context = useContext(UserBackgroundContext);
  if (context !== null) {
    return context;
  }
  return {
    url: '',
    hasPageBackdrop: false,
    active: false,
    claimPageBackdrop: () => () => undefined,
  };
}
