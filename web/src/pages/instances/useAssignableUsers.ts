import { useCallback, useEffect, useRef, useState } from 'react';
import { adminApi, type UserSummary } from '../../api/admin';
import { messageOf } from '../../lib/format';

interface UsersState {
  phase: 'idle' | 'loading' | 'ready' | 'error';
  items: UserSummary[];
  nextBefore?: number;
  error?: string;
}

/**
 * 可分配的普通用户候选。只在创建向导最后一步挂载；
 * 分页沿用用户接口的 id 游标（before），已加载项按 id 去重。
 */
export function useAssignableUsers(enabled: boolean) {
  const [state, setState] = useState<UsersState>({ phase: 'idle', items: [] });
  const generation = useRef(0);

  const load = useCallback(
    (before?: number) => {
      const current = ++generation.current;
      setState((previous) => ({
        ...previous,
        phase: 'loading',
        error: undefined,
      }));
      adminApi
        .listUsers({ role: 'user', before, limit: 50 })
        .then((page) => {
          if (generation.current !== current) {
            return;
          }
          setState((previous) => {
            const seen = new Set(previous.items.map((user) => user.id));
            const appended = page.items.filter((user) => !seen.has(user.id));
            return {
              phase: 'ready',
              items: before === undefined ? page.items : [...previous.items, ...appended],
              nextBefore: page.nextBefore,
            };
          });
        })
        .catch((error: unknown) => {
          if (generation.current !== current) {
            return;
          }
          setState((previous) => ({
            ...previous,
            phase: 'error',
            error: messageOf(error),
          }));
        });
    },
    [],
  );

  useEffect(() => {
    if (!enabled) {
      generation.current += 1;
      return;
    }
    if (state.phase === 'idle') {
      load();
    }
    return () => {
      generation.current += 1;
    };
    // state.phase 只作为首次挂载的判定，不订阅后续变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, load]);

  return {
    ...state,
    reload: () => load(),
    loadMore: () => {
      if (state.nextBefore !== undefined && state.phase !== 'loading') {
        load(state.nextBefore);
      }
    },
  };
}
