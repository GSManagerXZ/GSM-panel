import { useId, useState } from 'react';
import { Checkbox, Input, Modal, Tag } from '@douyinfe/semi-ui';
import { IconFile, IconFolder } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../../../components/InlineNotice';
import {
  buildPermissionRequest,
  modeSymbolic,
  PERMISSION_BITS,
  PERMISSION_ROLE_LABELS,
  permissionBit,
  permissionFieldIssues,
  permissionToggleEnabled,
  revokesExecutePermission,
  togglePermissionMode,
  type PermissionDraft,
  type PermissionOperation,
  type PermissionRow,
} from './permissionsModel';
import styles from './files.module.css';

const PERMISSION_HINT = '恰好三位，依次对应属主、所属组、其他用户，每位 0–7（例如 755，不写前导 0）；填写完整后可直接勾选下方权限。';

interface ModeEditorProps {
  idPrefix: string;
  title: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  onEnter: () => void;
  invalidMessage?: string;
  /** 传入时由卡片顶部的勾选框决定是否修改该类型；未勾选不展示编辑区，也不提交。 */
  include?: { checked: boolean; onChange: (checked: boolean) => void; description: string };
}

function ModeEditor({ idPrefix, title, value, onChange, onBlur, onEnter, invalidMessage, include }: ModeEditorProps) {
  const inputId = `${idPrefix}-mode`;
  const titleId = `${idPrefix}-title`;
  const hintId = `${idPrefix}-hint`;
  const errorId = `${idPrefix}-error`;
  const invalid = Boolean(invalidMessage);
  const showBody = include === undefined || include.checked;
  const toggleEnabled = permissionToggleEnabled(value);

  return (
    <div className={styles.permCard} role="group" aria-labelledby={titleId}>
      {include ? (
        <Checkbox
          checked={include.checked}
          onChange={(event) => include.onChange(Boolean(event.target.checked))}
        >
          <span id={titleId} className={styles.permCardTitle}>
            {title}
          </span>
        </Checkbox>
      ) : (
        <div id={titleId} className={styles.permCardTitle}>
          {title}
        </div>
      )}
      {include ? <p className={styles.permCardDesc}>{include.description}</p> : null}
      {showBody ? (
        <div className={styles.permCardBody}>
          <div className={styles.permModeRow}>
            <div className={styles.permOctField}>
              <label htmlFor={inputId} className={styles.permFieldLabel}>
                八进制权限
              </label>
              <Input
                id={inputId}
                className={styles.permOctInput}
                value={value}
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                placeholder="如 755（恰好三位）"
                validateStatus={invalid ? 'error' : 'default'}
                aria-invalid={invalid || undefined}
                aria-describedby={invalid ? `${hintId} ${errorId}` : hintId}
                aria-errormessage={invalid ? errorId : undefined}
                onChange={(next) => onChange(next)}
                onBlur={onBlur}
                onEnterPress={onEnter}
              />
            </div>
            <div className={styles.permSymbolic}>
              <span className={styles.permFieldLabel} aria-hidden="true">
                符号预览
              </span>
              <span className={`${styles.permSymbolicValue} ${styles.mono}`} aria-hidden="true">
                {modeSymbolic(value)}
              </span>
            </div>
          </div>

          <table className={styles.permTable}>
            <caption className={styles.permSrOnly}>
              {`${title}：按属主、所属组、其他用户分别设置读、写、执行权限`}
            </caption>
            <thead>
              <tr>
                <th scope="col" aria-hidden="true" />
                {PERMISSION_BITS.map((bit) => (
                  <th key={bit.key} scope="col">
                    {bit.label}
                    <span className={styles.permBitLetter} aria-hidden="true">
                      {bit.letter}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {PERMISSION_ROLE_LABELS.map((role, rowIndex) => (
                <tr key={role}>
                  <th scope="row">{role}</th>
                  {PERMISSION_BITS.map((bit) => (
                    <td key={bit.key}>
                      <Checkbox
                        checked={permissionBit(value, rowIndex as PermissionRow, bit.value)}
                        disabled={!toggleEnabled}
                        aria-label={`${title}：${role}${bit.label}`}
                        onChange={(event) =>
                          onChange(
                            togglePermissionMode(
                              value,
                              rowIndex as PermissionRow,
                              bit.value,
                              Boolean(event.target.checked),
                            ),
                          )
                        }
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>

          <p id={hintId} className={styles.permHint}>
            {PERMISSION_HINT}
          </p>
          {invalid ? (
            <p id={errorId} className={styles.permError} role="alert">
              {invalidMessage}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface PermissionModalProps {
  draft: PermissionDraft;
  onChange: (draft: PermissionDraft) => void;
  onCancel: () => void;
  onSubmit: (body: PermissionOperation) => void;
}

/**
 * 权限编辑弹窗：只负责九项 rwx 选择、三位八进制输入与递归分类型组装；
 * 提交后由文件窗口复用既有受理/回执/原编号核对流程。
 */
export function PermissionModal({ draft, onChange, onCancel, onSubmit }: PermissionModalProps) {
  const uid = useId();
  const [attempted, setAttempted] = useState(false);
  const [touched, setTouched] = useState<{ target: boolean; file: boolean }>({ target: false, file: false });
  const result = buildPermissionRequest(draft);
  const issues = permissionFieldIssues(draft);
  const isDirectory = draft.target.kind === 'directory';
  const targetPrefix = isDirectory ? `${uid}-dir` : `${uid}-file`;
  // 输入到三位及以上仍不合法时立即标红；空值或尚未输完则在失焦或点「应用权限」后标红。
  const showTargetError =
    Boolean(issues.target) && (attempted || touched.target || draft.targetMode.length >= 3);
  const showFileError =
    Boolean(issues.file) && (attempted || touched.file || (draft.recursive && draft.fileMode.length >= 3));
  const targetInvalid = showTargetError ? issues.target : undefined;
  const fileInvalid = showFileError ? issues.file : undefined;
  const recursiveIssue = attempted && issues.recursive ? issues.recursive : null;
  const markTouched = (field: 'target' | 'file') =>
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));

  const trySubmit = () => {
    if (!result.ok) {
      setAttempted(true);
      // 把焦点送回第一处无效输入，键盘与读屏用户不需要自己寻找错误位置。
      const focusId =
        result.field === 'target'
          ? `${targetPrefix}-mode`
          : result.field === 'file'
            ? `${uid}-file-mode`
            : '';
      if (focusId) window.setTimeout(() => document.getElementById(focusId)?.focus(), 0);
      return;
    }
    onSubmit(result.body);
  };

  const directoryMode = draft.recursive
    ? draft.targetIncluded
      ? draft.targetMode
      : draft.target.mode
    : draft.targetMode;
  const revokesDirectoryExecute =
    isDirectory && revokesExecutePermission(draft.target.mode, directoryMode);

  return (
    <Modal
      title="编辑权限"
      visible
      width={540}
      zIndex={1100}
      maskClosable={false}
      onCancel={onCancel}
      onOk={trySubmit}
      okText="应用权限"
      cancelText="取消"
      bodyStyle={{ maxHeight: 'min(620px, calc(100vh - 200px))', overflowY: 'auto', overscrollBehavior: 'contain' }}
    >
      <div className={styles.permDialog}>
        <div className={styles.permSummary}>
          <div className={styles.permSummaryHead}>
            {isDirectory ? (
              <IconFolder size="small" className={styles.permSummaryIcon} aria-hidden="true" />
            ) : (
              <IconFile size="small" className={styles.permSummaryIcon} aria-hidden="true" />
            )}
            <span className={styles.permSummaryName}>{draft.target.name}</span>
            <Tag size="small" type="light" color={isDirectory ? 'amber' : 'blue'}>
              {isDirectory ? '目录' : '普通文件'}
            </Tag>
          </div>
          <div className={styles.permSummaryMeta}>
            <span>
              当前权限{' '}
              <span className={`${styles.mono} ${styles.permCode}`}>{draft.target.mode}</span>（
              {modeSymbolic(draft.target.mode)}）
            </span>
            <span className={`${styles.mono} ${styles.wrapAny} ${styles.permPath}`}>
              {draft.target.path}
            </span>
          </div>
        </div>

        {isDirectory ? (
          <div className={styles.permRecursive}>
            <Checkbox
              checked={draft.recursive}
              onChange={(event) =>
                onChange({ ...draft, recursive: Boolean(event.target.checked), targetIncluded: true })
              }
            >
              递归应用到子项
            </Checkbox>
            <p className={styles.permNote}>
              {draft.recursive
                ? '分别选择要修改的类型；未选中的类型保持不变。'
                : '仅修改当前目录本身的权限，不处理子项。'}
            </p>
          </div>
        ) : null}

        <div className={styles.permEditors}>
          {isDirectory ? (
            <ModeEditor
              idPrefix={targetPrefix}
              title="目录权限"
              value={draft.targetMode}
              onChange={(value) => onChange({ ...draft, targetMode: value })}
              onBlur={() => markTouched('target')}
              onEnter={trySubmit}
              invalidMessage={targetInvalid}
              include={
                draft.recursive
                  ? {
                      checked: draft.targetIncluded,
                      onChange: (checked) => onChange({ ...draft, targetIncluded: checked }),
                      description: '包含当前目录和所有子目录。',
                    }
                  : undefined
              }
            />
          ) : null}
          {!isDirectory || draft.recursive ? (
            <ModeEditor
              idPrefix={`${uid}-file`}
              title="文件权限"
              value={isDirectory ? draft.fileMode : draft.targetMode}
              onChange={(value) =>
                onChange(isDirectory ? { ...draft, fileMode: value } : { ...draft, targetMode: value })
              }
              onBlur={() => markTouched(isDirectory ? 'file' : 'target')}
              onEnter={trySubmit}
              invalidMessage={isDirectory ? fileInvalid : targetInvalid}
              include={
                isDirectory
                  ? {
                      checked: draft.fileIncluded,
                      onChange: (checked) => onChange({ ...draft, fileIncluded: checked }),
                      description: '仅作用于子项中的普通文件。',
                    }
                  : undefined
              }
            />
          ) : null}
        </div>

        {recursiveIssue ? (
          <p className={styles.permError} role="alert">
            {recursiveIssue}
          </p>
        ) : null}

        {draft.recursive ? (
          <InlineNotice
            type="warning"
            title="递归修改的影响"
            description="将遍历当前目录下的所有子项，只修改所选类型的权限。节点按持久任务执行，可能只完成一部分；中途失败时请按操作回执核对已修改的范围，无法自动回滚或重试。"
          />
        ) : null}

        {revokesDirectoryExecute ? (
          <InlineNotice
            type="warning"
            description={
              draft.recursive && draft.targetIncluded
                ? '撤销目录的执行权限后，相应身份的进程可能无法进入当前目录及被修改的子目录，或无法访问其中的内容。请先确认仍有可进入的方式。'
                : '撤销目录的执行权限后，相应身份的进程可能无法进入该目录或访问其中的内容。请先确认仍有可进入的方式。'
            }
          />
        ) : null}

        <p className={styles.permScopeNote}>
          只修改 Linux 的九项读、写、执行权限位；文件内容、属主、所属组保持不变，不编辑 ACL 或特殊权限位。
        </p>
      </div>
    </Modal>
  );
}
