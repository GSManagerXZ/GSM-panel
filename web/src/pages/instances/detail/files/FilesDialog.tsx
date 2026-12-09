import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Dropdown, Input, Modal, Radio, RadioGroup, TextArea } from '@douyinfe/semi-ui';
import { IconMore, IconRefresh } from '@douyinfe/semi-icons';
import { ApiError } from '../../../../api/http';
import { ToastNotice } from '../../../../components/ToastNotice';
import { messageOf } from '../../../../lib/format';
import { trackRequestProgress } from '../../../../lib/requestProgress';
import { useTheme } from '../../../../theme/ThemeProvider';
import { fileApi, type Transfer } from './api';
import { archiveFormatForName, joinPath, languageForPath, parentPath, preserveTextFormat, requestId, scopeChanged, textFormat, transferUrl, validName, type FileEntry, type FileOperation, type Receipt } from './model';
import styles from './files.module.css';

const MonacoEditor = lazy(() => import('./MonacoEditor'));
type Clipboard = { path: string; name: string; action: 'copy' | 'move' };
type Prompt = { action: 'create' | 'rename' | 'delete' | 'archive' | 'extract'; entry?: FileEntry; kind?: 'file' | 'directory' };
type Editor = { path: string; original: string; text: string; revision: string; stale?: boolean };

class EditorBoundary extends Component<{ children: ReactNode; onFailure: () => void }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override componentDidCatch() { this.props.onFailure(); }
  override render() { return this.state.failed ? null : this.props.children; }
}

export function FilesDialog({ instanceId, instanceName, onClose }: { instanceId: string; instanceName: string; onClose: () => void }) {
  const api = useMemo(() => fileApi(instanceId), [instanceId]);
  const { resolved } = useTheme();
  const [path, setPath] = useState('');
  const pathRef = useRef('');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [clipboard, setClipboard] = useState<Clipboard | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [name, setName] = useState('');
  const [format, setFormat] = useState<'zip' | '7z' | 'tar' | 'tar.gz'>('zip');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [fallback, setFallback] = useState(() => /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/i.test(navigator.userAgent)));
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [transfer, setTransfer] = useState<{ id: string; value?: Transfer } | null>(null);
  const live = useRef(true);
  const loadGeneration = useRef(0);
  const busyRef = useRef(false);
  const loadingRef = useRef(false);
  const scope = useRef<string | undefined>(undefined);
  const [scopeReset, setScopeReset] = useState(0);
  const upload = useRef<AbortController | null>(null);
  const transferContext = useRef<{ id: string; direction: 'upload' | 'download'; directory: string; scopeVersion: string; completed: boolean } | null>(null);
  const pendingCut = useRef<{ id: string; source: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [confirmDiscard, setConfirmDiscard] = useState<'editor' | 'window' | null>(null);
  const dirty = editor !== null && editor.text !== editor.original;
  const fallbackEditor = useCallback(() => setFallback(true), []);
  const revoke = useCallback(() => {
    live.current = false;
    loadGeneration.current++;
    upload.current?.abort();
    scope.current = undefined;
    setEntries([]); setClipboard(null); setEditor(null); setPrompt(null); setReceipt(null); setTransfer(null);
    onClose();
  }, [onClose]);
  const handleError = useCallback((reason: unknown, prefix: string, allowScopeReset = true) => {
    if (!live.current) return;
    if (reason instanceof ApiError && reason.status === 401) { revoke(); return; }
    if (reason instanceof ApiError && [403, 404].includes(reason.status)) {
      setError(`${prefix}：${messageOf(reason)}。正在复核访问权限。`);
      void api.access().then((result) => { if (live.current && !result.available) revoke(); }).catch((accessError: unknown) => {
        if (live.current && accessError instanceof ApiError && [401, 403, 404].includes(accessError.status)) revoke();
        else if (live.current) setError(`${prefix}：${messageOf(reason)}。复核访问权限失败，请重试读取。`);
      });
      return;
    }
    if (allowScopeReset && scope.current && reason instanceof ApiError && scopeChanged(reason.status, reason.reason)) {
      loadGeneration.current++; loadingRef.current = true; setLoading(true); scope.current = undefined; pendingCut.current = null; upload.current?.abort();
      pathRef.current = '';
      setEntries([]); setClipboard(null); setPrompt(null); setCursor(undefined); setPath('');
      setEditor((current) => current ? { ...current, stale: true } : null);
      setScopeReset((value) => value + 1);
      setError('工作目录版本已变化。旧剪贴已清除，正在重新读取根目录；编辑稿已保留为只读，请手动复制后关闭，不能向新目录保存。');
      return;
    }
    setError(`${prefix}：${messageOf(reason)}`);
  }, [api, revoke]);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; loadGeneration.current++; upload.current?.abort(); scope.current = undefined; };
  }, []);
  useEffect(() => {
    let active = true;
    let checking = false;
    let timer: number | undefined;
    const check = async () => {
      if (!active || checking || document.visibilityState !== 'visible') return;
      checking = true;
      try {
        const result = await api.access();
        if (active && !result.available) revoke();
      } catch (reason) { if (active) handleError(reason, '复核文件访问权限失败', false); }
      finally { checking = false; }
      if (active && live.current) timer = window.setTimeout(check, 4000);
    };
    const visibility = () => { if (timer !== undefined) clearTimeout(timer); if (document.visibilityState === 'visible') void check(); };
    void check();
    document.addEventListener('visibilitychange', visibility);
    return () => { active = false; if (timer !== undefined) clearTimeout(timer); document.removeEventListener('visibilitychange', visibility); };
  }, [api, handleError, revoke]);
  const load = useCallback(async (directory: string, next = '') => {
    const generation = ++loadGeneration.current;
    loadingRef.current = true; setLoading(true);
    try {
      const expected = scope.current;
      if (!expected && directory !== '') throw new Error('尚未读取工作目录版本，请返回根目录重试。');
      const result = await api.list(directory, next, expected);
      if (!live.current || generation !== loadGeneration.current) return;
      if (!result.scopeVersion) throw new Error('目录响应缺少工作目录版本，不能执行文件操作。');
      if (expected && expected !== result.scopeVersion) throw new ApiError('工作目录版本已变化', { status: 409, path: '', retryable: false, reason: '[FILE_SCOPE_CHANGED] 工作目录版本已变化' });
      scope.current = result.scopeVersion;
      setEntries((previous) => next ? [...previous, ...result.entries] : result.entries);
      setCursor(result.nextCursor);
    } catch (reason) { if (generation === loadGeneration.current) handleError(reason, '读取目录失败'); }
    finally { if (live.current && generation === loadGeneration.current) { loadingRef.current = false; setLoading(false); } }
  }, [api, handleError]);
  useEffect(() => { setEntries([]); setCursor(undefined); void load(path); }, [path, load, scopeReset]);
  const navigate = (next: string) => {
    if (busyRef.current || loadingRef.current || next === path) return;
    loadGeneration.current++; loadingRef.current = true; pathRef.current = next;
    setLoading(true); setEntries([]); setCursor(undefined); setPath(next);
  };
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const closeWindow = () => { if (dirty) setConfirmDiscard('window'); else onClose(); };
  const closeEditor = () => { if (dirty) setConfirmDiscard('editor'); else setEditor(null); };

  const follow = useCallback(async (id: string, initial?: Receipt): Promise<Receipt | undefined> => {
    let result = initial;
    for (let count = 0; count < 30 && live.current; count++) {
      if (result && ['completed', 'failed', 'needsReview'].includes(result.status)) {
        if (result.status === 'completed' && pendingCut.current?.id === id) {
          const source = pendingCut.current.source;
          setClipboard((current) => current?.action === 'move' && current.path === source ? null : current);
          pendingCut.current = null;
        }
        return result;
      }
      if (count) await new Promise((resolve) => setTimeout(resolve, 1500));
      try {
        const response = await api.operationStatus(id);
        if (response.id !== id) throw new Error('操作查询回执编号不匹配或缺失，不能确认结果。');
        result = response;
        if (live.current) setReceipt(result);
      }
      catch (reason) { handleError(reason, `读取操作 ${id} 失败，结果未知，请按原编号核对`); return undefined; }
    }
    return result;
  }, [api, handleError]);
  const checkOperation = async (id: string) => {
    if (busyRef.current || loadingRef.current) return;
    busyRef.current = true; setBusy(true);
    try {
      const result = await follow(id);
      if (!live.current) return;
      if (result?.status === 'completed') { setNotice(`操作已完成（${id}）。`); void load(path); }
      else if (result?.status === 'failed') setNotice(`操作失败：${result.message ?? '节点未返回原因'}（${id}）。`);
      else setNotice(`操作尚未确认完成（${id}，${result?.status ?? '结果未知'}），不要重复提交。`);
    } finally { busyRef.current = false; if (live.current) setBusy(false); }
  };
  const run = async (body: Omit<FileOperation, 'requestId' | 'scopeVersion'>, afterSuccess?: () => Promise<void>): Promise<boolean> => {
    if (busyRef.current || loadingRef.current) return false;
    if (!scope.current) { setError('尚未取得工作目录版本，请刷新根目录后重试。'); return false; }
    busyRef.current = true;
    const scopeVersion = scope.current;
    let id: string;
    try { id = requestId(); } catch { busyRef.current = false; setError('无法生成安全操作编号，操作未提交。'); return false; }
    if (body.action === 'move' && clipboard?.action === 'move' && body.path === clipboard.path) pendingCut.current = { id, source: body.path };
    setBusy(true); setError(''); setNotice('正在提交操作…'); setReceipt(null);
    try {
      let result: Receipt | undefined;
      try { result = await api.operation({ ...body, requestId: id, scopeVersion }); }
      catch (reason) {
        if (reason instanceof ApiError && reason.status > 0 && reason.status < 500) { handleError(reason, '提交操作失败'); return false; }
        setNotice(`操作回执未知，正在按原编号 ${id} 查询；不会重新提交。`);
      }
      if (!live.current) return false;
      if (result?.id && result.id !== id) { setError(`操作回执编号不匹配，请按原编号 ${id} 核对。`); result = undefined; }
      if (result && !result.id) { setNotice(`操作回执缺少编号，正在按原编号 ${id} 核对。`); result = undefined; }
      setReceipt(result ?? { id, status: 'pending' });
      result = await follow(id, result);
      if (!live.current) return false;
      if (result?.status === 'completed') { setNotice(`操作已完成（${id}）。`); if (afterSuccess) await afterSuccess(); void load(path); return true; }
      setNotice(result?.status === 'failed' ? `操作失败：${result.message ?? '节点未返回原因'}（${id}）` : `操作尚未确认完成（${id}，${result?.status ?? '结果未知'}）；请核对原操作，不要重复提交。`);
      return false;
    } finally { busyRef.current = false; if (live.current) setBusy(false); }
  };
  const showPrompt = (value: Prompt) => {
    if (busyRef.current || loadingRef.current) return;
    setError(''); setPrompt(value); setFormat('zip');
    setName(value.action === 'rename' ? value.entry?.name ?? '' : value.action === 'archive' ? `${value.entry?.name ?? 'archive'}.zip` : '');
  };
  const submitPrompt = async () => {
    if (!prompt || busyRef.current || loadingRef.current) return;
    const source = prompt.entry ? joinPath(path, prompt.entry.name) : '';
    if (prompt.action !== 'delete' && !validName(name)) { setError('名称必须是单个文件名，不能留空或包含路径分隔符。'); return; }
    let body: Omit<FileOperation, 'requestId' | 'scopeVersion'>;
    if (prompt.action === 'create') body = { action: 'create', path: joinPath(path, name), kind: prompt.kind };
    else if (prompt.action === 'rename') body = { action: 'move', path: source, target: joinPath(path, name) };
    else if (prompt.action === 'archive') body = { action: 'archive', path: source, target: joinPath(path, name), format };
    else if (prompt.action === 'extract') {
      const archiveFormat = archiveFormatForName(prompt.entry?.name ?? '');
      if (!archiveFormat) { setError('无法识别压缩格式，请选择支持的压缩文件。'); return; }
      body = { action: 'extract', path: source, target: joinPath(path, name), format: archiveFormat };
    }
    else {
      const kind = prompt.entry?.kind;
      if (kind !== 'file' && kind !== 'directory') { setError('删除对象类型未知，请刷新目录后重试。'); return; }
      body = { action: 'delete', path: source, kind };
    }
    setPrompt(null);
    await run(body);
  };
  const openText = async (entry: FileEntry) => {
    if (busyRef.current || loadingRef.current) return;
    busyRef.current = true; setBusy(true); setError('');
    try { const filePath = joinPath(path, entry.name); const version = scope.current; if (!version) throw new Error('尚未取得工作目录版本，请刷新后重试。'); const result = await api.text(filePath, version); if (live.current && scope.current === version) setEditor({ path: filePath, original: result.text, text: result.text, revision: result.revision }); }
    catch (reason) { handleError(reason, '读取文本失败；二进制或超过 256 KiB 的文件可下载'); }
    finally { busyRef.current = false; if (live.current) setBusy(false); }
  };
  const save = async () => {
    if (!editor || editor.stale || textFormat(editor.original) === 'mixed') return;
    if (new TextEncoder().encode(editor.text).length > 256 * 1024) { setError('文本超过 256 KiB，不能保存。'); return; }
    await run({ action: 'writeText', path: editor.path, text: editor.text, revision: editor.revision }, async () => {
      try { const version = scope.current; if (!version) throw new Error('工作目录版本已失效'); const result = await api.text(editor.path, version); if (live.current && scope.current === version) setEditor({ ...editor, original: result.text, text: result.text, revision: result.revision }); }
      catch (reason) { if (live.current) setEditor((current) => current ? { ...current, stale: true } : null); handleError(reason, '保存已完成，但重新读取版本失败；请复制草稿并重新打开'); }
    });
  };
  const readTransfer = async (id: string) => {
    try {
      const value = await api.transferStatus(id);
      const current = transferContext.current;
      if (!live.current || current?.id !== id) return;
      setTransfer({ id, value });
      if (value.status === 'completed' && !current.completed) {
        current.completed = true;
        if (current.direction === 'upload' && pathRef.current === current.directory && scope.current === current.scopeVersion) {
          void load(current.directory);
        }
      }
    }
    catch (reason) { handleError(reason, `读取传输 ${id} 状态失败，请按原编号核对`); }
  };
  useEffect(() => {
    if (!transfer || !['ready', 'running'].includes(transfer.value?.status ?? 'ready')) return;
    const timer = window.setTimeout(() => void readTransfer(transfer.id), 2000);
    return () => clearTimeout(timer);
  }, [transfer]);
  const startTransfer = async (direction: 'upload' | 'download', filePath: string, file?: File) => {
    if (busyRef.current || loadingRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setNotice('正在申请节点传输…');
    try {
      const version = scope.current;
      if (!version) throw new Error('尚未取得工作目录版本，请刷新根目录后重试。');
      const ticket = await api.transfer(direction, filePath, version);
      if (!live.current || scope.current !== version) return;
      const url = transferUrl(ticket.url);
      if (!ticket.id || !Number.isFinite(Date.parse(ticket.expiresAt)) || Date.parse(ticket.expiresAt) <= Date.now()) throw new Error('节点票据缺少编号或已过期，请重新申请。');
      transferContext.current = { id: ticket.id, direction, directory: parentPath(filePath), scopeVersion: version, completed: false };
      setTransfer({ id: ticket.id });
      if (direction === 'download') {
        const anchor = document.createElement('a'); anchor.href = url; anchor.referrerPolicy = 'no-referrer'; anchor.rel = 'noreferrer'; anchor.click();
        setNotice(`已交给浏览器下载。节点传输 ${ticket.id} 的完成状态只表示节点已发送，不代表浏览器已保存到磁盘。`);
      } else if (file) {
        setNotice(`正在向节点发送文件（${ticket.id}）；发送不等于节点已提交。`);
        const controller = new AbortController(); upload.current = controller;
        const response = await trackRequestProgress(() =>
          fetch(url, { method: 'PUT', body: file, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal }),
        );
        upload.current = null;
        if (!response.ok) throw new Error(`节点返回 HTTP ${response.status}；请先核对传输 ${ticket.id}，不要直接重传。`);
        setNotice(`文件字节已发送，正在核对节点提交状态（${ticket.id}）。`);
      }
      await readTransfer(ticket.id);
    } catch (reason) { handleError(reason, '传输未确认完成；请先核对原传输状态'); }
    finally { busyRef.current = false; if (live.current) setBusy(false); }
  };
  const menu = (entry: FileEntry) => <Dropdown.Menu>
    {entry.kind === 'file' ? <Dropdown.Item disabled={busy || loading} onClick={() => void openText(entry)}>预览 / 编辑</Dropdown.Item> : null}
    {entry.kind === 'file' ? <Dropdown.Item disabled={busy || loading} onClick={() => void startTransfer('download', joinPath(path, entry.name))}>下载</Dropdown.Item> : null}
    <Dropdown.Item disabled={busy || loading} onClick={() => { if (!busyRef.current && !loadingRef.current) setClipboard({ path: joinPath(path, entry.name), name: entry.name, action: 'copy' }); }}>复制</Dropdown.Item>
    <Dropdown.Item disabled={busy || loading} onClick={() => { if (!busyRef.current && !loadingRef.current) setClipboard({ path: joinPath(path, entry.name), name: entry.name, action: 'move' }); }}>剪切</Dropdown.Item>
    <Dropdown.Item disabled={busy || loading} onClick={() => showPrompt({ action: 'rename', entry })}>重命名</Dropdown.Item>
    <Dropdown.Item disabled={busy || loading} onClick={() => showPrompt({ action: 'archive', entry })}>压缩</Dropdown.Item>
    {entry.kind === 'file' && archiveFormatForName(entry.name) ? <Dropdown.Item disabled={busy || loading} onClick={() => showPrompt({ action: 'extract', entry })}>解压</Dropdown.Item> : null}
    <Dropdown.Item disabled={busy || loading} type="danger" onClick={() => showPrompt({ action: 'delete', entry })}>删除</Dropdown.Item>
  </Dropdown.Menu>;
  const paste = async () => {
    if (!clipboard) return;
    const saved = clipboard;
    const ok = await run({ action: saved.action, path: saved.path, target: joinPath(path, saved.name) });
    if (ok && saved.action === 'move') setClipboard((current) => current === saved ? null : current);
  };
  const segments = path === '' ? [] : path.split('/');
  return <>
    <Modal title={`文件管理：${instanceName}`} visible width={960} style={{ maxWidth: 'calc(100vw - 24px)' }} bodyStyle={{ maxHeight: '72vh', overflowY: 'auto', overscrollBehavior: 'contain' }} footer={null} maskClosable={false} onCancel={closeWindow} motion={false}>
      <div className={styles.body}>
        <div className={styles.path} aria-label="当前目录">
          <Button size="small" theme="borderless" disabled={busy || loading} onClick={() => navigate('')}>工作目录</Button>
          {segments.map((part, index) => <Button key={index} size="small" theme="borderless" disabled={busy || loading} onClick={() => navigate(segments.slice(0, index + 1).join('/'))}>/ {part}</Button>)}
        </div>
        <div className={styles.toolbar}>
          <Button disabled={!path || busy || loading} onClick={() => navigate(parentPath(path))}>返回上级</Button>
          <Button icon={<IconRefresh />} loading={loading} disabled={busy || loading} onClick={() => { if (!busyRef.current && !loadingRef.current) void load(path); }}>刷新</Button>
          <Button disabled={busy || loading} onClick={() => showPrompt({ action: 'create', kind: 'file' })}>新建文件</Button>
          <Button disabled={busy || loading} onClick={() => showPrompt({ action: 'create', kind: 'directory' })}>新建目录</Button>
          <Button disabled={busy || loading} onClick={() => fileInput.current?.click()}>上传文件</Button>
          <input ref={fileInput} type="file" hidden onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void startTransfer('upload', joinPath(path, file.name), file); }} />
          {clipboard ? <Button theme="solid" disabled={busy || loading} onClick={() => void paste()}>粘贴</Button> : null}
        </div>
        {clipboard ? <div className={styles.clip}>已{clipboard.action === 'copy' ? '复制' : '剪切'}：{clipboard.path} <Button size="small" theme="borderless" onClick={() => setClipboard(null)}>取消</Button></div> : null}
        {error ? <ToastNotice type="danger" description={error} onClose={() => setError('')} /> : null}
        {notice ? <p className={styles.message} role="status">{notice}</p> : null}
        {receipt?.id && !['completed', 'failed'].includes(receipt.status) ? <Button size="small" disabled={busy || loading} onClick={() => void checkOperation(receipt.id!)}>按编号核对操作 {receipt.id}</Button> : null}
        {transfer ? <p className={styles.message} role="status">传输 {transfer.id}：{transfer.value?.status ?? '查询中'}，已传 {transfer.value?.bytesTransferred ?? '—'}{transfer.value?.totalSize ? ` / ${transfer.value.totalSize}` : ''} 字节 {transfer.value?.message ?? ''} <Button size="small" onClick={() => void readTransfer(transfer.id)}>核对传输</Button></p> : null}
        <div className={styles.list} aria-busy={loading}>
          {entries.length === 0 ? <p className={styles.row}>{loading ? '正在读取目录…' : '此目录没有可显示的文件。'}</p> : entries.map((entry) => entry.kind === 'other' ? <div className={styles.row} key={entry.name}><span className={styles.name}>{entry.name}</span><span className={styles.meta}>其他类型，不支持操作</span></div> : <Dropdown key={entry.name} trigger="contextMenu" render={menu(entry)}><div className={styles.row}>
            <Button className={styles.name} theme="borderless" disabled={busy || loading} onClick={() => entry.kind === 'directory' ? navigate(joinPath(path, entry.name)) : void openText(entry)}>{entry.kind === 'directory' ? '目录' : '文件'} · {entry.name}</Button>
            <span className={styles.meta}>{entry.kind === 'file' ? `${entry.size} 字节` : ''}{entry.modifiedMs === undefined ? '' : ` · ${new Date(entry.modifiedMs).toLocaleString()}`}</span>
            <Dropdown trigger="click" position="bottomRight" render={menu(entry)}><Button aria-label={`${entry.name} 的操作`} icon={<IconMore />} disabled={busy || loading} /></Dropdown>
          </div></Dropdown>)}
        </div>
        {cursor ? <Button loading={loading} onClick={() => void load(path, cursor)}>加载更多</Button> : null}
      </div>
    </Modal>
    <Modal title={prompt?.action === 'delete' ? '确认删除' : prompt?.action === 'create' ? `新建${prompt.kind === 'file' ? '文件' : '目录'}` : prompt?.action === 'rename' ? '重命名' : prompt?.action === 'archive' ? '压缩' : '解压文件'} visible={prompt !== null} zIndex={1100} maskClosable={false} onCancel={() => setPrompt(null)} onOk={() => void submitPrompt()} okText={prompt?.action === 'delete' ? '删除' : '确定'} okType={prompt?.action === 'delete' ? 'danger' : 'primary'}>
      {prompt?.action === 'delete' ? <p>确定删除{prompt.entry?.kind === 'directory' ? '目录' : '文件'}「{prompt.entry?.name}」？{prompt.entry?.kind === 'directory' ? '目录及其中内容将被删除。' : ''}此操作不能撤销。</p> : <div className={styles.field}><label htmlFor="file-action-name">{prompt?.action === 'extract' ? '目标目录名（不覆盖同名文件）' : prompt?.action === 'archive' ? '压缩文件名称' : '名称'}</label><Input id="file-action-name" value={name} onChange={setName} autoComplete="off" />{prompt?.action === 'extract' ? <p className={styles.message}>目标目录已存在时可能合并内容；不会覆盖同名条目。</p> : null}{prompt?.action === 'archive' ? <RadioGroup value={format} onChange={(event) => { const next = event.target.value as 'zip' | '7z' | 'tar' | 'tar.gz'; setFormat(next); if (prompt.entry && name === `${prompt.entry.name}.${format}`) setName(`${prompt.entry.name}.${next}`); }}><Radio value="zip">ZIP</Radio><Radio value="7z">7Z</Radio><Radio value="tar">TAR</Radio><Radio value="tar.gz">TAR.GZ</Radio></RadioGroup> : null}</div>}
      {error ? <p role="alert">{error}</p> : null}
    </Modal>
    {editor ? <Modal title={`编辑文本：${editor.path}`} visible width={900} zIndex={1100} style={{ maxWidth: 'calc(100vw - 24px)' }} maskClosable={false} onCancel={closeEditor} footer={<div className={styles.editorActions}><Button onClick={closeEditor}>关闭</Button><Button theme="solid" disabled={busy || loading || !dirty || editor.stale || textFormat(editor.original) === 'mixed'} loading={busy} onClick={() => void save()}>保存</Button></div>}>
      {error ? <ToastNotice type="danger" description={error} onClose={() => setError('')} /> : null}
      <p>{editor.stale ? '文件版本或工作目录已失效，编辑稿只读；请手动选择并复制文本，不能继续保存。' : textFormat(editor.original) === 'mixed' ? '文件包含混合换行或单独的 CR，为避免改写，仅可预览；可下载原文件。' : dirty ? '有未保存的修改；保存时检查文件版本，最多 256 KiB。' : '内容与读取版本一致；保存时检查文件版本，最多 256 KiB。'}</p>
      <div className={styles.editor}>{fallback ? <TextArea aria-label="文件文本编辑器" value={editor.text} readonly={busy || editor.stale || textFormat(editor.original) === 'mixed'} onChange={(text) => setEditor((current) => current ? { ...current, text: preserveTextFormat(text, current.original) } : current)} rows={18} /> : <EditorBoundary onFailure={fallbackEditor}><Suspense fallback={<p>正在加载编辑器…</p>}><MonacoEditor key={`${editor.path}:${editor.revision}`} initialText={editor.text} language={languageForPath(editor.path)} dark={resolved === 'dark'} readOnly={busy || !!editor.stale || textFormat(editor.original) === 'mixed'} onFailure={fallbackEditor} onChange={(text) => setEditor((current) => current ? { ...current, text: preserveTextFormat(text, current.original) } : current)} /></Suspense></EditorBoundary>}</div>
    </Modal> : null}
    <Modal title="放弃未保存的修改" visible={confirmDiscard !== null} zIndex={1200} maskClosable={false} okText="放弃修改" okType="danger" onCancel={() => setConfirmDiscard(null)} onOk={() => { const target = confirmDiscard; setConfirmDiscard(null); if (target === 'window') onClose(); else setEditor(null); }}><p>文本尚未保存，关闭后修改将丢失。</p></Modal>
  </>;
}
