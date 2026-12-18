/**
 * 拖放文件与目录的读取：保留可读取的目录层级（含空目录）。
 * 目录遍历逻辑与浏览器接口分离，便于用可控夹具回归。
 */
import { relativePath } from './batchModel.ts';
import { joinPath } from './model.ts';
import { entriesFromFiles, type UploadEntry } from './uploadModel.ts';

export interface EntryLike {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
}

export interface TreeIo<E extends EntryLike> {
  file(entry: E): Promise<File>;
  /** 读取目录的一批直接子项；读尽时返回空数组 */
  children(entry: E): Promise<E[]>;
}

export interface CollectedEntry {
  kind: 'file' | 'directory';
  relativePath: string;
  file?: File;
}

/**
 * 递归收集一个拖入条目。读取失败的文件或目录不包含并记一条说明；
 * 空目录也保留为目录项，浏览器读不到的内容不会被凭空补上。
 */
export async function collectEntryTree<E extends EntryLike>(
  entry: E,
  prefix: string,
  io: TreeIo<E>,
  out: CollectedEntry[],
  notes: string[],
): Promise<void> {
  const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
  if (entry.isFile) {
    try {
      out.push({ kind: 'file', relativePath: relative, file: await io.file(entry) });
    } catch {
      notes.push(`「${relative}」读取失败，未包含`);
    }
    return;
  }
  if (!entry.isDirectory) {
    notes.push(`「${relative}」不是文件或目录，未包含`);
    return;
  }
  const nested: CollectedEntry[] = [];
  const seen = new Set<string>();
  try {
    for (;;) {
      const batch = await io.children(entry);
      // 只处理尚未见过的子项：读尽时返回空数组；实现异常反复返回同一批时也不会无限累积
      const fresh = batch.filter((child) => !seen.has(child.name));
      if (fresh.length === 0) break;
      for (const child of fresh) seen.add(child.name);
      for (const child of fresh) await collectEntryTree(child, relative, io, nested, notes);
    }
  } catch {
    notes.push(`「${relative}」的目录内容读取失败，整个目录未包含`);
    return;
  }
  out.push({ kind: 'directory', relativePath: relative }, ...nested);
}

/** 浏览器是否支持读取拖入条目的目录结构 */
export function droppedEntriesSupported(): boolean {
  return typeof DataTransferItem !== 'undefined' && 'webkitGetAsEntry' in DataTransferItem.prototype;
}

/**
 * 浏览器目录读取适配：每个目录只创建一个 reader 并复用，分批读尽。
 * Chromium 的 readEntries 每次最多返回约 100 项，每次新建 reader 只会拿到第一页。
 */
export function browserTreeIo(): TreeIo<FileSystemEntry> {
  const readers = new WeakMap<FileSystemDirectoryEntry, FileSystemDirectoryReader>();
  return {
    file: (entry) =>
      new Promise<File>((resolve, reject) => {
        (entry as FileSystemFileEntry).file(resolve, reject);
      }),
    children: (entry) =>
      new Promise<FileSystemEntry[]>((resolve, reject) => {
        const directory = entry as FileSystemDirectoryEntry;
        let reader = readers.get(directory);
        if (!reader) {
          reader = directory.createReader();
          readers.set(directory, reader);
        }
        reader.readEntries(resolve, reject);
      }),
  };
}

/** 把一次拖放转成上传条目；浏览器不支持目录读取时只保留文件并明确提示 */
export async function readDroppedEntries(
  transfer: DataTransfer,
  directory: string,
): Promise<{ entries: UploadEntry[]; notes: string[] }> {
  const notes: string[] = [];
  // 事件结束后浏览器会清空 DataTransfer：先同步取出条目与文件
  const items = Array.from(transfer.items ?? []);
  const files = Array.from(transfer.files ?? []);
  if (droppedEntriesSupported()) {
    const roots: FileSystemEntry[] = [];
    for (const item of items) {
      const entry = item.webkitGetAsEntry?.();
      if (entry) roots.push(entry);
    }
    if (roots.length > 0) {
      const collected: CollectedEntry[] = [];
      const io = browserTreeIo();
      for (const root of roots) await collectEntryTree(root, '', io, collected, notes);
      const entries: UploadEntry[] = [];
      for (const item of collected) {
        const path = joinPath(directory, item.relativePath);
        if (!relativePath(path) || (item.kind === 'file' && !item.file)) {
          notes.push(`「${item.relativePath}」路径包含不支持的字符或上级目录，未包含`);
        } else if (item.kind === 'file' && item.file) {
          entries.push({ kind: 'file', path, file: item.file });
        } else {
          entries.push({ kind: 'directory', path });
        }
      }
      return { entries, notes };
    }
  }
  const { entries, rejected } = entriesFromFiles(files, directory);
  notes.push(
    droppedEntriesSupported()
      ? '未能读取拖入条目的目录结构，只按普通文件处理；目录内容未包含。'
      : '当前浏览器不支持读取拖入的目录，目录内容未包含；请改用「选择文件夹」，或只拖入文件。',
  );
  for (const item of rejected) notes.push(`「${item.name}」${item.reason}，未包含`);
  return { entries, notes };
}
