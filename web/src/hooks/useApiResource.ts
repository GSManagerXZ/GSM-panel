import { useCallback, useEffect, useRef, useState } from 'react';
import { messageOf } from '../lib/format';

export type ResourcePhase = 'loading' | 'ready' | 'error';

export interface ResourceState<T> {
  phase: ResourcePhase;
  data?: T;
  /** 这份 data 对应的查询标识；分页或筛选变化后，旧数据不能再当作新查询的结果 */
  dataKey?: string;
  /** 最近一次失败原因；成功读取后清空 */
  error?: string;
  updatedAt?: number;
}

export interface ApiResource<T> extends ResourceState<T> {
  reload: () => void;
}

/**
 * 只读接口的加载状态机：刷新时保留上一次的数据，失败时给出原因，
 * 并用代次号丢弃过期响应（筛选条件快速变化、组件卸载时不会回写旧数据）。
 * load 必须由调用方用 useCallback 固定引用，条件变化时换一个新函数即可触发重读；
 * key 描述这次查询的身份，页面据此判断手里的数据是否仍属于当前筛选与游标。
 */
export function useApiResource<T>(load: () => Promise<T>, key = ''): ApiResource<T> {
  const [state, setState] = useState<ResourceState<T>>({ phase: 'loading' });
  const generation = useRef(0);

  const run = useCallback(() => {
    const current = ++generation.current;
    setState((previous) => ({
      phase: 'loading',
      data: previous.data,
      dataKey: previous.dataKey,
      updatedAt: previous.updatedAt,
    }));
    load()
      .then((data) => {
        if (generation.current !== current) {
          return;
        }
        setState({ phase: 'ready', data, dataKey: key, updatedAt: Date.now() });
      })
      .catch((error: unknown) => {
        if (generation.current !== current) {
          return;
        }
        setState((previous) => ({
          phase: 'error',
          data: previous.data,
          dataKey: previous.dataKey,
          updatedAt: previous.updatedAt,
          error: messageOf(error),
        }));
      });
  }, [key, load]);

  useEffect(() => {
    run();
    return () => {
      generation.current += 1;
    };
  }, [run]);

  return { ...state, reload: run };
}
