import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildPermissionRequest,
  isPermissionMode,
  modeSymbolic,
  openPermissionDraft,
  permissionBit,
  permissionEditable,
  permissionFieldIssues,
  permissionToggleEnabled,
  permissionsCapable,
  revokesExecutePermission,
  togglePermissionMode,
} from '../src/pages/instances/detail/files/permissionsModel.ts';
import { taskTypeLabel } from '../src/lib/tasks.ts';

const fileEntry = {
  name: 'start.sh',
  kind: 'file',
  size: '10',
  mode: '750',
  revision: 'rev-file',
};
const directoryEntry = {
  name: 'plugins',
  kind: 'directory',
  size: '0',
  mode: '755',
  revision: 'rev-dir',
};

test('仅权限能力 1 且普通文件/目录带三位 mode 与非空 revision 才开放编辑', () => {
  assert.equal(permissionsCapable({ permissionsVersion: 1 }), true);
  for (const version of [undefined, 0, 2, '1', null, true]) {
    assert.equal(permissionsCapable({ permissionsVersion: version }), false);
  }
  assert.equal(permissionsCapable({}), false);

  assert.equal(permissionEditable({ kind: 'file', mode: '755', revision: 'r1' }, true), true);
  assert.equal(permissionEditable({ kind: 'directory', mode: '000', revision: 'r1' }, true), true);
  // 旧节点、Windows 未声明能力时一律不开放
  assert.equal(permissionEditable({ kind: 'file', mode: '755', revision: 'r1' }, false), false);
  assert.equal(permissionEditable({ kind: 'directory', mode: '755', revision: 'r1' }, false), false);
  // 特殊条目、缺字段、非三位八进制或空白修订号都不开放
  assert.equal(permissionEditable({ kind: 'other', mode: '777', revision: 'r1' }, true), false);
  for (const mode of [undefined, '', '75', '7555', '0755', '758', ' 755', 'rwx']) {
    assert.equal(permissionEditable({ kind: 'file', mode, revision: 'r1' }, true), false);
  }
  for (const revision of [undefined, '', '   ']) {
    assert.equal(permissionEditable({ kind: 'file', mode: '755', revision }, true), false);
  }

  assert.equal(openPermissionDraft('link', { name: 'link', kind: 'other', size: '0', mode: '777', revision: 'r1' }), null);
  assert.equal(openPermissionDraft('a.txt', { name: 'a.txt', kind: 'file', size: '0', mode: '755' }), null);
  assert.equal(openPermissionDraft('', fileEntry), null);
});

test('当前权限按列表回填；单文件只提交 fileMode 且不带递归', () => {
  const draft = openPermissionDraft('scripts/start.sh', fileEntry);
  assert.deepEqual(draft, {
    target: { name: 'start.sh', path: 'scripts/start.sh', kind: 'file', revision: 'rev-file', mode: '750' },
    targetMode: '750',
    targetIncluded: true,
    recursive: false,
    fileIncluded: false,
    fileMode: '',
  });

  assert.deepEqual(buildPermissionRequest(draft), {
    ok: true,
    body: {
      action: 'setPermissions',
      path: 'scripts/start.sh',
      kind: 'file',
      revision: 'rev-file',
      fileMode: '750',
    },
  });

  const changed = buildPermissionRequest({ ...draft, targetMode: '700' });
  assert.equal(changed.ok, true);
  assert.equal(changed.body.fileMode, '700');
  assert.equal('directoryMode' in changed.body, false);
  assert.equal('recursive' in changed.body, false);

  // 文件目标即使草稿残留递归标记与文件子项值，也只生成单项 fileMode
  const tampered = buildPermissionRequest({ ...draft, recursive: true, fileIncluded: true, fileMode: '644' });
  assert.deepEqual(tampered, {
    ok: true,
    body: { action: 'setPermissions', path: 'scripts/start.sh', kind: 'file', revision: 'rev-file', fileMode: '750' },
  });
});

test('目录默认不递归，仅提交 directoryMode；未启用类型与残留值不提交', () => {
  const draft = openPermissionDraft('plugins', directoryEntry);
  assert.equal(draft.target.mode, '755');
  assert.equal(draft.targetMode, '755');
  assert.equal(draft.recursive, false);
  assert.equal(draft.targetIncluded, true);
  assert.equal(draft.fileIncluded, false);

  assert.deepEqual(buildPermissionRequest(draft), {
    ok: true,
    body: { action: 'setPermissions', path: 'plugins', kind: 'directory', revision: 'rev-dir', directoryMode: '755' },
  });

  // 非递归目录即使带着子项文件草稿，也只提交目录自身权限
  const withStaleFile = buildPermissionRequest({ ...draft, fileIncluded: true, fileMode: '644' });
  assert.deepEqual(withStaleFile, {
    ok: true,
    body: { action: 'setPermissions', path: 'plugins', kind: 'directory', revision: 'rev-dir', directoryMode: '755' },
  });
});

test('目录递归按类型分别启用：仅文件、仅目录、两者都选', () => {
  const draft = openPermissionDraft('plugins', directoryEntry);

  const filesOnly = buildPermissionRequest({
    ...draft,
    recursive: true,
    targetIncluded: false,
    targetMode: '75',
    fileIncluded: true,
    fileMode: '644',
  });
  assert.deepEqual(filesOnly, {
    ok: true,
    body: { action: 'setPermissions', path: 'plugins', kind: 'directory', revision: 'rev-dir', fileMode: '644', recursive: true },
  });

  const dirsOnly = buildPermissionRequest({
    ...draft,
    recursive: true,
    targetIncluded: true,
    targetMode: '750',
    fileIncluded: false,
    fileMode: '99',
  });
  assert.deepEqual(dirsOnly, {
    ok: true,
    body: { action: 'setPermissions', path: 'plugins', kind: 'directory', revision: 'rev-dir', directoryMode: '750', recursive: true },
  });

  const both = buildPermissionRequest({
    ...draft,
    recursive: true,
    targetIncluded: true,
    targetMode: '750',
    fileIncluded: true,
    fileMode: '640',
  });
  assert.deepEqual(both, {
    ok: true,
    body: {
      action: 'setPermissions',
      path: 'plugins',
      kind: 'directory',
      revision: 'rev-dir',
      directoryMode: '750',
      fileMode: '640',
      recursive: true,
    },
  });

  for (const body of [filesOnly.body, dirsOnly.body, both.body]) {
    assert.equal(body.kind, 'directory');
    assert.equal(body.recursive, true);
  }
  assert.equal('directoryMode' in filesOnly.body, false);
  assert.equal('fileMode' in dirsOnly.body, false);
  assert.equal('fileMode' in both.body, true);
});

test('递归至少选择一种类型；输入不完整、非法或不勾选时不生成请求', () => {
  const draft = openPermissionDraft('plugins', directoryEntry);

  const none = buildPermissionRequest({
    ...draft,
    recursive: true,
    targetIncluded: false,
    fileIncluded: false,
    fileMode: '644',
  });
  assert.equal(none.ok, false);
  assert.equal(none.field, 'recursive');
  assert.match(none.message, /至少选择/);

  for (const targetMode of ['', '7', '75', '758', '7555', 'abc']) {
    const invalid = buildPermissionRequest({ ...draft, targetMode });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.field, 'target');
    assert.match(invalid.message, /三位八进制/);
  }

  const invalidDirRecursive = buildPermissionRequest({
    ...draft,
    recursive: true,
    targetIncluded: true,
    targetMode: '75',
    fileIncluded: true,
    fileMode: '644',
  });
  assert.equal(invalidDirRecursive.ok, false);
  assert.equal(invalidDirRecursive.field, 'target');

  for (const fileMode of ['', '6', '64', '649', '0644']) {
    const invalid = buildPermissionRequest({
      ...draft,
      recursive: true,
      targetIncluded: true,
      targetMode: '755',
      fileIncluded: true,
      fileMode,
    });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.field, 'file');
    assert.match(invalid.message, /文件权限/);
    assert.match(invalid.message, /三位八进制/);
  }

  // 目标目录勾选但权限合法、只缺文件权限时，错误定位到文件输入
  const fileOnlyIssue = buildPermissionRequest({
    ...draft,
    recursive: true,
    targetIncluded: true,
    targetMode: '755',
    fileIncluded: true,
    fileMode: '',
  });
  assert.equal(fileOnlyIssue.field, 'file');

  // 文件目标当前值非法时也不生成请求
  const fileDraft = openPermissionDraft('start.sh', fileEntry);
  for (const targetMode of ['', '75', '789']) {
    const invalid = buildPermissionRequest({ ...fileDraft, targetMode });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.field, 'target');
  }
  // 目标身份信息缺失时拒绝组装
  const stale = buildPermissionRequest({ ...fileDraft, target: { ...fileDraft.target, revision: '  ' } });
  assert.equal(stale.ok, false);
  assert.equal(stale.field, 'target');
  assert.match(stale.message, /目标信息不完整/);
});

test('九项权限位与三位八进制双向联动，勾选不改写未校验输入', () => {
  for (const mode of ['000', '600', '644', '750', '755', '777']) assert.equal(isPermissionMode(mode), true);
  for (const mode of ['', '7', '75', '0755', '0785', '758', '0x7', ' 755', '755 ', '７５５', null, undefined]) {
    assert.equal(isPermissionMode(mode), false);
  }

  assert.equal(modeSymbolic('754'), 'rwxr-xr--');
  assert.equal(modeSymbolic('600'), 'rw-------');
  assert.equal(modeSymbolic('000'), '---------');
  assert.equal(modeSymbolic('75'), '—');

  assert.equal(permissionBit('755', 0, 4), true);
  assert.equal(permissionBit('755', 0, 2), true);
  assert.equal(permissionBit('755', 1, 2), false);
  assert.equal(permissionBit('755', 2, 1), true);
  assert.equal(permissionBit('750', 2, 4), false);
  assert.equal(permissionBit('75', 2, 1), false);

  assert.equal(togglePermissionMode('755', 1, 2, true), '775');
  assert.equal(togglePermissionMode('775', 1, 2, false), '755');
  assert.equal(togglePermissionMode('755', 0, 1, false), '655');
  assert.equal(togglePermissionMode('755', 2, 1, false), '754');
  assert.equal(togglePermissionMode('750', 2, 4, true), '754');
  assert.equal(togglePermissionMode('644', 0, 1, true), '744');
  // 空输入从 000 起步，按本次勾选得到三位结果
  assert.equal(togglePermissionMode('', 2, 4, true), '004');
  assert.equal(togglePermissionMode('004', 0, 4, true), '404');
  // 未通过校验的非空输入原样保留，勾选不静默删字符、前导位或截断
  for (const raw of ['7', '75', '0755', '0785', '99', '75 5', '７５５']) {
    assert.equal(togglePermissionMode(raw, 0, 1, true), raw);
    assert.equal(togglePermissionMode(raw, 1, 2, true), raw);
  }

  assert.equal(permissionToggleEnabled(''), true);
  assert.equal(permissionToggleEnabled('755'), true);
  for (const raw of ['7', '75', '0755', '0785', '758', '75 5']) {
    assert.equal(permissionToggleEnabled(raw), false);
  }
});

test('粘贴的前导零与非法字符不截断、不自动清理，0755 与 0785 均无法提交', () => {
  const fileDraft = openPermissionDraft('start.sh', fileEntry);
  for (const raw of ['0755', '0785', '0755 ', ' 755', '75a', '7555', '888']) {
    const built = buildPermissionRequest({ ...fileDraft, targetMode: raw });
    assert.equal(built.ok, false, `文件目标应拒绝 ${raw}`);
    assert.equal(built.field, 'target');
    assert.match(built.message, /恰好三位八进制数/);
    assert.match(built.message, /不写前导 0/);
    // 逐字段校验同样给出错误，输入框可据此标红
    assert.equal(permissionFieldIssues({ ...fileDraft, targetMode: raw }).target, built.message);
  }

  const directoryDraft = openPermissionDraft('plugins', directoryEntry);
  for (const raw of ['0755', '0785']) {
    const nonRecursive = buildPermissionRequest({ ...directoryDraft, targetMode: raw });
    assert.equal(nonRecursive.ok, false);
    assert.equal(nonRecursive.field, 'target');
    assert.match(nonRecursive.message, /三位八进制/);

    const recursiveDir = buildPermissionRequest({
      ...directoryDraft,
      recursive: true,
      targetIncluded: true,
      targetMode: raw,
      fileIncluded: true,
      fileMode: '644',
    });
    assert.equal(recursiveDir.ok, false);
    assert.equal(recursiveDir.field, 'target');

    const recursiveFile = buildPermissionRequest({
      ...directoryDraft,
      recursive: true,
      targetIncluded: true,
      targetMode: '755',
      fileIncluded: true,
      fileMode: raw,
    });
    assert.equal(recursiveFile.ok, false);
    assert.equal(recursiveFile.field, 'file');
    assert.match(recursiveFile.message, /文件权限格式无效/);
    assert.match(recursiveFile.message, /三位八进制/);
  }

  // 两个字段都不合法时逐字段都给出问题，提交仍被拒绝
  const bothBad = { ...directoryDraft, recursive: true, targetIncluded: true, targetMode: '0755', fileIncluded: true, fileMode: '0785' };
  const bothIssues = permissionFieldIssues(bothBad);
  assert.match(bothIssues.target, /三位八进制/);
  assert.match(bothIssues.file, /文件权限/);
  assert.equal(buildPermissionRequest(bothBad).ok, false);

  // 未勾选的类型不参与校验，也不阻止提交
  const fileUnchecked = buildPermissionRequest({
    ...directoryDraft,
    recursive: true,
    targetIncluded: true,
    targetMode: '755',
    fileIncluded: false,
    fileMode: '0755',
  });
  assert.equal(fileUnchecked.ok, true);
  assert.equal('fileMode' in fileUnchecked.body, false);
});

test('撤销目录执行位会提示，常见非撤销修改不误报', () => {
  assert.equal(revokesExecutePermission('755', '754'), true);
  assert.equal(revokesExecutePermission('755', '655'), true);
  assert.equal(revokesExecutePermission('755', '705'), true);
  assert.equal(revokesExecutePermission('711', '611'), true);

  assert.equal(revokesExecutePermission('755', '775'), false);
  assert.equal(revokesExecutePermission('755', '755'), false);
  assert.equal(revokesExecutePermission('644', '744'), false);
  assert.equal(revokesExecutePermission('750', '700'), true);
  assert.equal(revokesExecutePermission('750', '770'), false);
  assert.equal(revokesExecutePermission('75', '70'), false);
  assert.equal(revokesExecutePermission('755', '758'), false);
});

test('递归任务类型显示为「递归修改文件权限」，旧类型标签保持', () => {
  assert.equal(taskTypeLabel('instance-file.permissions'), '递归修改文件权限');
  assert.equal(taskTypeLabel(' instance-file.permissions '), '递归修改文件权限');
  assert.equal(taskTypeLabel('instance-file.copy'), '复制文件');
  assert.equal(taskTypeLabel('instance-file.unknown'), 'instance-file.unknown');
});

test('文件窗口仅在可编辑条目上显示「编辑权限」，禁用与提交复用原有写入保护', () => {
  const filesDialog = readFileSync(
    new URL('../src/pages/instances/detail/files/FilesDialog.tsx', import.meta.url),
    'utf8',
  );
  const permissionModal = readFileSync(
    new URL('../src/pages/instances/detail/files/PermissionModal.tsx', import.meta.url),
    'utf8',
  );
  const previewPane = readFileSync(
    new URL('../src/pages/instances/detail/files/FilePreviewPane.tsx', import.meta.url),
    'utf8',
  );

  assert.match(filesDialog, /setPermissionCapable\(permissionsCapable\(result\)\);/);
  assert.match(
    filesDialog,
    /permissionEditable\(entry, permissionCapable\) \? \(\s*<Dropdown\.Item\s+icon=\{<IconLock \/>\}\s+disabled=\{busy \|\| loading \|\| writeBusy \|\| storageLocked\}\s+onClick=\{\(\) => openPermissions\(entry\)\}\s*>\s*编辑权限\s*<\/Dropdown\.Item>/,
  );
  // 打开与提交前再核对一次：只读/配额与共享写锁都不放行
  assert.match(
    filesDialog,
    /const openPermissions = \(entry: FileEntry\) => \{[\s\S]{0,520}if \(storageLocked\) \{\s*setError\(storageBlockMessage\);\s*return;\s*\}[\s\S]{0,260}openPermissionDraft\(joinPath\(path, entry\.name\), entry\)/,
  );
  assert.match(
    filesDialog,
    /const submitPermissions = async \(body: PermissionOperation\) => \{[\s\S]{0,620}if \(storageLocked\) \{[\s\S]{0,140}if \(writeLock\.current\.owner !== null\) \{[\s\S]{0,180}setPermissionDraft\(null\);\s*await run\(body\);/,
  );
  // 作用域换代与撤销时关闭弹窗，旧目标草稿不带到新作用域
  assert.ok((filesDialog.match(/setPrompt\(null\);\s*setPermissionDraft\(null\);/g) ?? []).length >= 2);
  assert.match(
    filesDialog,
    /onSubmit=\{\(body\) => void submitPermissions\(body\)\}/,
  );
  // 只读预览元信息展示列表返回的权限
  assert.match(previewPane, /entry\.kind !== 'other' && isPermissionMode\(entry\.mode\)/);
  assert.match(previewPane, /\{entry\.mode\}（\{modeSymbolic\(entry\.mode\)\}）/);
  // 弹窗自身不发请求，只提交经校验的正文
  assert.doesNotMatch(permissionModal, /\b(fetch|requestJson|api\.operation|useFileBatches|useFileUploads)\b/);
  assert.match(permissionModal, /if \(!result\.ok\) \{[\s\S]{0,420}return;\s*\}\s*onSubmit\(result\.body\);/);
  // 输入原样交给校验：不截断、不删非法字符或前导位；未校验时勾选禁用
  assert.match(permissionModal, /onChange=\{\(next\) => onChange\(next\)\}/);
  assert.doesNotMatch(permissionModal, /normalizePermissionInput|maxLength=|pattern="\[0-7\]|\.replace\(/);
  assert.match(permissionModal, /permissionToggleEnabled\(value\)/);
  assert.match(permissionModal, /disabled=\{!toggleEnabled\}/);
  assert.match(permissionModal, /onBlur=\{\(\) => markTouched\(/);
});

test('权限提交沿用既有回执链路：异常不重发、失败原因可见、未终态提示按原编号核对', () => {
  const filesDialog = readFileSync(
    new URL('../src/pages/instances/detail/files/FilesDialog.tsx', import.meta.url),
    'utf8',
  );

  // 单次提交生成新的原操作编号与 scopeVersion
  assert.match(filesDialog, /result = await api\.operation\(\{ \.\.\.body, requestId: id, scopeVersion \}\);/);
  // 网络/5xx 或回执编号不符时按原编号查询，不再次 POST
  assert.match(filesDialog, /setNotice\(`操作回执未知，正在按原编号 \$\{id\} 查询；不会重新提交。`\);/);
  assert.match(filesDialog, /result = await follow\(id, result\);/);
  assert.match(filesDialog, /if \(response\.id !== id\) throw new Error\('操作查询回执编号不匹配或缺失，不能确认结果。'\);/);
  // 失败保留节点原因，未终态保留原编号提示；完成后才刷新列表
  assert.match(filesDialog, /`操作失败：\$\{result\.message \?\? '节点未返回原因'\}（\$\{id\}）`/);
  assert.match(filesDialog, /请核对原操作，不要重复提交/);
  assert.match(filesDialog, /按编号核对操作/);
  assert.match(filesDialog, /if \(result\?\.status === 'completed'\) \{[\s\S]{0,260}void load\(pathRef\.current\);/);
});

test('弹窗说明撤销目录执行位的进入风险、递归实际影响与修改范围', () => {
  const permissionModal = readFileSync(
    new URL('../src/pages/instances/detail/files/PermissionModal.tsx', import.meta.url),
    'utf8',
  );
  assert.match(permissionModal, /title="编辑权限"/);
  assert.match(permissionModal, /okText="应用权限"/);
  assert.match(permissionModal, /递归应用到子项/);
  assert.match(permissionModal, /仅修改当前目录本身的权限，不处理子项。/);
  assert.match(permissionModal, /分别选择要修改的类型；未选中的类型保持不变。/);
  assert.match(permissionModal, /包含当前目录和所有子目录。/);
  assert.match(permissionModal, /仅作用于子项中的普通文件。/);
  assert.match(permissionModal, /节点按持久任务执行，可能只完成一部分/);
  assert.match(permissionModal, /无法自动回滚或重试/);
  assert.match(permissionModal, /revokesExecutePermission\(draft\.target\.mode, directoryMode\)/);
  assert.match(permissionModal, /可能无法进入/);
  assert.match(permissionModal, /只修改 Linux 的九项读、写、执行权限位/);
  assert.match(permissionModal, /文件内容、属主、所属组保持不变，不编辑 ACL 或特殊权限位/);
  assert.match(permissionModal, /不写前导 0/);
  assert.match(permissionModal, /填写完整后可直接勾选下方权限/);
  assert.match(permissionModal, /role="alert"/);
});
