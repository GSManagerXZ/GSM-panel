/**
 * 批量上传的执行编排：先按父先子建目录并按原号等结果，再逐个文件签票、PUT、按原票核对。
 * 传输细节（签票、PUT、查询）由调用方注入，便于用可控夹具做回归。
 *
 * 不变量：每个文件只签一次票、只发送一次；跳过与排除的条目不签票不发送；
 * 结果不明时只按原票据查询，不重签、不重传；作用域失效或窗口关闭后不再继续。
 */
import { MAX_BATCH_ITEMS, type BatchItem, type BatchReceipt } from './batchModel.ts';
import { chunkEntries, prepareDirectoryItems, transferJobs, type UploadResolution } from './uploadModel.ts';

export type UploadState =
  | 'pending'
  | 'uploading'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'needsReview'
  | 'blocked'
  | 'excluded';

export interface UploadProgressItem {
  path: string;
  kind: 'file' | 'directory';
  state: UploadState;
  message: string;
  /** 用户选择替换同名文件（签票时携带预检版本） */
  replace: boolean;
  ticketId?: string;
  bytes?: string;
}

export interface UploadBatch {
  id: string;
  directory: string;
  phase: 'preparing' | 'transferring' | 'done';
  items: UploadProgressItem[];
}

export interface UploadTicket {
  id: string;
  url: string;
  expiresAt: string;
}

export interface UploadTicketState {
  status: 'ready' | 'running' | 'completed' | 'failed' | 'expired' | 'needsReview';
  bytesTransferred: string;
  totalSize?: string;
  message?: string;
}

export interface DirectoryPrepareResult {
  /** 本批建目录操作的原编号；结果未返回时用它核对，不虚构续传 */
  id: string;
  /** 按原编号查到的终态回执；null 表示结果未确认 */
  receipt: BatchReceipt | null;
}

export interface UploadTransport {
  /** 工作目录版本未变且窗口仍然打开 */
  active(): boolean;
  /** 提交建目录操作并按原编号查到终态 */
  prepareDirectories(items: BatchItem[]): Promise<DirectoryPrepareResult>;
  issueTicket(path: string, revision: string | undefined): Promise<UploadTicket>;
  putFile(ticket: UploadTicket, file: File): Promise<void>;
  ticketStatus(id: string): Promise<UploadTicketState>;
}

export interface UploadRunOptions {
  concurrency?: number;
  wait?: (ms: number) => Promise<void>;
  maxTicketPolls?: number;
}

/** 传输步骤失败；rejected 为真表示节点或面板明确拒绝，不是结果不明 */
export class UploadStepError extends Error {
  readonly rejected: boolean;

  constructor(message: string, rejected: boolean) {
    super(message);
    this.name = 'UploadStepError';
    this.rejected = rejected;
  }
}

export function uploadStateMeta(state: UploadState): { label: string; tone: 'green' | 'grey' | 'red' | 'amber' | 'blue' } {
  switch (state) {
    case 'pending':
      return { label: '等待中', tone: 'grey' };
    case 'uploading':
      return { label: '上传中', tone: 'blue' };
    case 'completed':
      return { label: '已完成', tone: 'green' };
    case 'skipped':
      return { label: '已跳过', tone: 'grey' };
    case 'failed':
      return { label: '未完成', tone: 'red' };
    case 'needsReview':
      return { label: '待核查', tone: 'amber' };
    case 'blocked':
      return { label: '未执行', tone: 'amber' };
    case 'excluded':
      return { label: '未上传', tone: 'grey' };
  }
}

export function uploadCounts(items: UploadProgressItem[]): Record<UploadState, number> {
  const counts: Record<UploadState, number> = {
    pending: 0,
    uploading: 0,
    completed: 0,
    skipped: 0,
    failed: 0,
    needsReview: 0,
    blocked: 0,
    excluded: 0,
  };
  for (const item of items) counts[item.state] += 1;
  return counts;
}

export function uploadBatchSummary(batch: UploadBatch): string {
  const counts = uploadCounts(batch.items);
  if (batch.phase !== 'done') {
    const done = counts.completed + counts.failed + counts.needsReview + counts.skipped + counts.blocked + counts.excluded;
    return `上传进行中：已处理 ${done} / ${batch.items.length} 项`;
  }
  return `上传结束：完成 ${counts.completed} 项，跳过 ${counts.skipped} 项，未完成 ${counts.failed} 项，待核查 ${counts.needsReview} 项，未执行 ${counts.blocked + counts.excluded} 项`;
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : '未知错误';
}

function ticketFinished(status: UploadTicketState['status']): boolean {
  return status !== 'ready' && status !== 'running';
}

/**
 * 执行一次已决定的批量上传。onChange 在每次状态变化后收到当前批次的快照；
 * 调用方按批次编号保存快照，新批次不会覆盖旧批次的进度。
 */
export async function runUploadBatch(
  id: string,
  directory: string,
  resolution: UploadResolution,
  transport: UploadTransport,
  onChange: (batch: UploadBatch) => void,
  options: UploadRunOptions = {},
): Promise<UploadBatch> {
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, 8));
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxTicketPolls = options.maxTicketPolls ?? 30;
  const items: UploadProgressItem[] = resolution.items.map((item) => ({
    path: item.entry.path,
    kind: item.entry.kind,
    state: item.state === 'skip' ? 'skipped' : item.state === 'excluded' ? 'excluded' : 'pending',
    message: item.reason,
    replace: item.state === 'replace',
  }));
  const batch: UploadBatch = { id, directory, phase: 'preparing', items };
  const snapshot = (): UploadBatch => ({ ...batch, items: items.map((item) => ({ ...item })) });
  const emit = () => onChange(snapshot());
  const indexByPath = new Map(items.map((item, index) => [item.path, index]));
  const update = (path: string, patch: Partial<UploadProgressItem>) => {
    const index = indexByPath.get(path);
    if (index === undefined) return;
    items[index] = { ...items[index], ...patch };
    emit();
  };

  // 1. 先建目录：父先子、每批不超过上限，逐批按原号等结果。
  //    某个目录未确认创建后，它在后续块里的后代目录不再提交（不重放），其下文件也不签票。
  const directories = prepareDirectoryItems(resolution).map((item) => item.path);
  const directoryState = new Map<string, UploadState>();
  const unconfirmed = new Map<string, string>();
  const blockerOf = (path: string): { path: string; reason: string } | null => {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join('/');
      const reason = unconfirmed.get(ancestor);
      if (reason !== undefined) return { path: ancestor, reason };
    }
    return null;
  };
  for (const chunk of chunkEntries(directories, MAX_BATCH_ITEMS)) {
    const submit: string[] = [];
    for (const path of chunk) {
      const blocker = blockerOf(path);
      if (blocker) {
        const message = `上级目录「${blocker.path}」未确认创建（${blocker.reason}），未提交此目录`;
        directoryState.set(path, 'blocked');
        unconfirmed.set(path, message);
        update(path, { state: 'blocked', message });
      } else {
        submit.push(path);
      }
    }
    if (submit.length === 0) continue;
    if (!transport.active()) {
      for (const path of submit) {
        const message = '工作目录版本已变化或窗口已关闭，已停止上传';
        directoryState.set(path, 'blocked');
        unconfirmed.set(path, message);
        update(path, { state: 'blocked', message });
      }
      continue;
    }
    let prepared: DirectoryPrepareResult = { id: '', receipt: null };
    let failure = '';
    try {
      prepared = await transport.prepareDirectories(submit.map((path) => ({ path, kind: 'directory' as const })));
    } catch (error) {
      failure = messageOf(error);
    }
    const operationId = prepared.id;
    const withId = operationId === '' ? '' : `（目录操作号 ${operationId}）`;
    submit.forEach((path, index) => {
      const result = prepared.receipt?.results.find((entry) => entry.index === index);
      let state: UploadState;
      let message: string;
      if (failure !== '') {
        state = 'failed';
        message = `创建目录失败：${failure}`;
      } else if (!result) {
        state = 'needsReview';
        message = `目录结果未返回${withId}，请按原编号核对；未向其下文件发送内容`;
      } else if (result.status === 'completed') {
        state = 'completed';
        message = result.message ?? '';
      } else if (result.status === 'failed') {
        state = 'failed';
        message = `${result.message ?? '目录未创建'}${withId}`;
      } else if (result.status === 'needsReview') {
        state = 'needsReview';
        message = `${result.message ?? '目录结果待核查'}${withId}；请按原编号核对`;
      } else {
        state = 'failed';
        message = `${result.message ?? '节点未创建此目录'}${withId}`;
      }
      directoryState.set(path, state);
      if (state !== 'completed') unconfirmed.set(path, message);
      update(path, { state, message });
    });
  }

  // 2. 文件签票与发送：上级目录未确认创建的文件不签票。
  batch.phase = 'transferring';
  emit();
  const queue = transferJobs(resolution).filter((job) => {
    const parts = job.path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const state = directoryState.get(parts.slice(0, i).join('/'));
      if (state !== undefined && state !== 'completed') {
        update(job.path, { state: 'blocked', message: '上级目录未确认创建，未签票也未发送' });
        return false;
      }
    }
    return true;
  });

  const uploadOne = async (job: (typeof queue)[number]) => {
    update(job.path, { state: 'uploading', message: job.replace ? '正在申请替换票据' : '正在申请上传票据' });
    let ticket: UploadTicket;
    try {
      ticket = await transport.issueTicket(job.path, job.revision);
    } catch (error) {
      const rejected = error instanceof UploadStepError && error.rejected;
      update(job.path, {
        state: rejected ? 'failed' : 'needsReview',
        message: rejected
          ? `签票被拒绝：${messageOf(error)}`
          : `签票结果未确认：${messageOf(error)}；没有票据编号，不会发送文件，也不会自动重签`,
      });
      return;
    }
    if (!ticket || typeof ticket.id !== 'string' || ticket.id === '' || typeof ticket.url !== 'string' || ticket.url === '') {
      update(job.path, { state: 'failed', message: '签票未返回票据编号或地址，未发送文件' });
      return;
    }
    update(job.path, { ticketId: ticket.id, message: '已签票，正在发送文件' });
    // 签票等待期间作用域可能已失效或窗口已关闭：保留原票号，不发送正文。
    if (!transport.active()) {
      update(job.path, {
        state: 'needsReview',
        message: `已签票但未发送：工作目录版本已变化或窗口已关闭；请按原票据 ${ticket.id} 核对，不会自动重传`,
      });
      return;
    }
    let sendError = '';
    try {
      await transport.putFile(ticket, job.file);
    } catch (error) {
      sendError = messageOf(error);
    }
    // 只按原票据核对：发送失败或结果不明都不重发。
    let last: UploadTicketState | undefined;
    for (let poll = 0; poll < maxTicketPolls; poll += 1) {
      if (poll > 0) await wait(2000);
      if (!transport.active()) {
        update(job.path, { state: 'needsReview', message: `窗口已关闭或工作目录版本已变化；请按原票据 ${ticket.id} 核对，不会自动重传` });
        return;
      }
      try {
        last = await transport.ticketStatus(ticket.id);
      } catch (error) {
        update(job.path, { state: 'needsReview', message: `按原票据 ${ticket.id} 查询失败：${messageOf(error)}；不会自动重传` });
        return;
      }
      if (ticketFinished(last.status)) break;
      update(job.path, {
        state: 'uploading',
        bytes: last.bytesTransferred,
        message: sendError === '' ? '节点正在处理原票据' : `发送未确认（${sendError}），节点仍在处理原票据`,
      });
    }
    if (!last || !ticketFinished(last.status)) {
      update(job.path, {
        state: 'needsReview',
        message:
          sendError === ''
            ? `节点尚未确认完成；请按原票据 ${ticket.id} 核对，不会自动重传`
            : `发送未确认（${sendError}）；请按原票据 ${ticket.id} 核对，不会自动重传`,
      });
      return;
    }
    const sendNote = sendError === '' ? '' : `发送未确认（${sendError}）；`;
    update(job.path, {
      state: last.status === 'completed' ? 'completed' : last.status === 'needsReview' ? 'needsReview' : 'failed',
      bytes: last.bytesTransferred,
      message:
        last.status === 'needsReview'
          ? `${sendNote}${last.message ?? '节点无法确认传输结果'}；请按原票据 ${ticket.id} 核对，不会自动重传`
          : last.message ?? (last.status === 'expired' ? '票据已过期或已撤销，未确认上传' : sendNote === '' ? '' : `${sendNote}节点未完成传输`),
    });
  };

  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length) {
      const job = queue[cursor];
      cursor += 1;
      if (!transport.active()) {
        update(job.path, { state: 'blocked', message: '工作目录版本已变化或窗口已关闭，未签票' });
        continue;
      }
      await uploadOne(job);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
  batch.phase = 'done';
  emit();
  return snapshot();
}
