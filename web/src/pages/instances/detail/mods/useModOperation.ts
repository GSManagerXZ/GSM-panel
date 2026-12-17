import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiError } from '../../../../api/http';
import { messageOf } from '../../../../lib/format';
import { createRequestId } from '../../model';
import type { ModApi, ModVersionQuery } from './api';
import {
  checkedOperation, claimInstall, installRejected, pending, release, validId,
  type Install, type Operation, type Selection, type Target,
} from './model';

export function useModOperation(
  api: ModApi, target: Target, key: string, saved: Install | undefined,
  history: Operation[], refresh: () => void, open: boolean,
) {
  const active = useRef(false);
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [expected, setExpected] = useState(saved);
  const [op, setOp] = useState<Operation>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useLayoutEffect(() => {
    active.current = open;
    return () => { active.current = false; };
  }, [open]);

  const unresolved = history.find(item => pending(item) || item.status === 'needsReview');
  const original = expected ?? unresolved ?? (op && (pending(op) || op.status === 'needsReview') ? op : undefined);
  const id = original?.requestId ?? op?.operationId;

  const check = useCallback(async (input: Install | string, cancel = false) => {
    if (locked.current || !active.current) return;
    const requestId = typeof input === 'string' ? input : input.requestId;
    if (!validId(requestId)) {
      setError('操作编号应为完整的 UUID，请核对后再查证。');
      return;
    }
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      const result = checkedOperation(target, requestId,
        await (cancel ? api.cancel(requestId) : api.get(requestId)), typeof input === 'string' ? undefined : input);
      if (!active.current) return;
      setOp(result);
      setNotice('');
      if (!pending(result) && result.status !== 'needsReview') {
        if (original) {
          setExpected(undefined);
          refresh();
        }
        if (expected) release(key, requestId);
      }
    } catch (cause) {
      if (!active.current) return;
      setError(`${requestId} ${cancel ? '取消回执未确认' : '查证失败'}：${messageOf(cause)}。请按原号重新查证，不要重复安装。`);
    } finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }, [api, expected, key, refresh, target, original]);

  // 只轮询已核对的在办操作。超时、未知结果和取消异常都留给用户按原号查证。
  useEffect(() => {
    if (!open || busy || error) return;
    if (original && original.requestId !== op?.operationId) {
      void check(original);
    } else if (op && pending(op)) {
      const timer = window.setTimeout(() => void check(op), 2500);
      return () => window.clearTimeout(timer);
    }
  }, [open, busy, check, error, op, original]);

  async function install(selection: Selection & ModVersionQuery, verify: () => Promise<{ ok: boolean; reason?: string }>) {
    if (!active.current || locked.current || original) return;
    locked.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    // 目标 Minecraft 版本随发行标识一起保存和提交；断线后按同一原号查证，不重发。
    const input: Install = { requestId: createRequestId(), ...selection };
    try {
      await claimInstall(key, input, verify, () => active.current);
      if (!active.current) return;
      setExpected(input);
      setOp(undefined);
      try {
        // 即使 POST 已返回，终态也走同一个 GET 查证路径；绝不重发安装。
        checkedOperation(target, input.requestId, await api.install(input), input);
      } catch (cause) {
        if (cause instanceof ApiError && installRejected(cause.status)) {
          release(key, input.requestId);
          if (!active.current) return;
          setExpected(undefined);
          setError(`安装请求 ${input.requestId} 被拒绝：${messageOf(cause)}。请重新核对清单和历史操作。`);
          refresh();
        } else if (active.current) {
          setNotice(`安装回执未确认：${messageOf(cause)}。已保留原操作编号，请按原号或在任务中心查证，不要重复安装。`);
        }
      }
    } catch (cause) {
      if (active.current) setError(`核对目标或保存操作编号失败：${messageOf(cause)}。请核实后重试。`);
    } finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }

  return { id, op, original, busy, error, notice, check, install };
}
