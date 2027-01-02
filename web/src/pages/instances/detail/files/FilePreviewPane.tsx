import { Button, Spin, Tag, Tooltip } from '@douyinfe/semi-ui';
import {
  IconArchive,
  IconBox,
  IconClose,
  IconCopy,
  IconDelete,
  IconDownload,
  IconEdit,
  IconEyeOpened,
  IconFolderOpen,
  IconScissors,
} from '@douyinfe/semi-icons';
import { FileVisual } from './FileVisual';
import { formatChinaTime } from '../../../../lib/format';
import {
  archiveFormatForName,
  buildTextPreview,
  canTryTextPreviewEntry,
  describeFileEntry,
  formatExactBytes,
  formatFileSize,
  joinPath,
  MAX_TEXT_PREVIEW_BYTES,
  parseEntrySize,
  textFormat,
  type FileEntry,
} from './model';
import { isPermissionMode, modeSymbolic } from './permissionsModel';
import styles from './files.module.css';

export interface PreviewState {
  path: string;
  status: 'idle' | 'loading' | 'ready' | 'error';
  text?: string;
  revision?: string;
  message?: string;
}

export interface FilePreviewPaneProps {
  currentPath: string;
  directoryCount: number;
  fileCount: number;
  hasMore: boolean;
  entry: FileEntry | null;
  preview: PreviewState | null;
  busy: boolean;
  loading: boolean;
  /** 磁盘锁定：保留读取与删除，禁用复制/剪切/重命名/压缩/解压与保存 */
  storageLocked: boolean;
  onClosePane: () => void;
  onOpenDirectory: (entry: FileEntry) => void;
  onRequestTextPreview: (entry: FileEntry) => void;
  onOpenEditor: (entry: FileEntry) => void;
  onDownload: (entry: FileEntry) => void;
  onCopy: (entry: FileEntry) => void;
  onCut: (entry: FileEntry) => void;
  onRename: (entry: FileEntry) => void;
  onArchive: (entry: FileEntry) => void;
  onExtract: (entry: FileEntry) => void;
  onDelete: (entry: FileEntry) => void;
}

function lineEndingLabel(mode: 'lf' | 'crlf' | 'mixed'): string {
  if (mode === 'crlf') return 'CRLF';
  if (mode === 'mixed') return '混合换行（只读）';
  return 'LF';
}

export function FilePreviewPane({
  currentPath,
  directoryCount,
  fileCount,
  hasMore,
  entry,
  preview,
  busy,
  loading,
  storageLocked,
  onClosePane,
  onOpenDirectory,
  onRequestTextPreview,
  onOpenEditor,
  onDownload,
  onCopy,
  onCut,
  onRename,
  onArchive,
  onExtract,
  onDelete,
}: FilePreviewPaneProps) {
  const disabled = busy || loading;
  const writeDisabled = disabled || storageLocked;

  if (!entry) {
    const folderLabel = currentPath === '' ? '工作目录' : currentPath.split('/').pop() ?? '工作目录';
    return (
      <aside className={styles.previewPane} aria-label="文件预览面板">
        <div className={styles.previewHeader}>
          <span className={styles.previewHeaderTitle}>文件预览</span>
          <Tooltip content="隐藏预览面板" trigger="hover">
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              icon={<IconClose />}
              aria-label="隐藏预览面板"
              onClick={onClosePane}
            />
          </Tooltip>
        </div>

        <div className={styles.previewBody}>
          <div className={styles.previewHero}>
            <FileVisual entry={{ name: folderLabel, kind: 'directory' }} variant="preview" />
            <div className={styles.previewName}>{folderLabel}</div>
            <div className={styles.previewSubPath}>{currentPath === '' ? '/' : `/${currentPath}`}</div>
          </div>

          <div className={styles.previewStatRow}>
            <div className={styles.previewStatCard}>
              <span className={styles.previewStatValue}>{directoryCount}</span>
              <span className={styles.previewStatLabel}>目录</span>
            </div>
            <div className={styles.previewStatCard}>
              <span className={styles.previewStatValue}>{fileCount}</span>
              <span className={styles.previewStatLabel}>文件</span>
            </div>
          </div>

          {hasMore ? (
            <p className={styles.previewHint}>当前列表仅统计已加载条目，可点击底部「加载更多」继续读取。</p>
          ) : null}

          <div className={styles.previewTips}>
            <div className={styles.previewTipsTitle}>快捷操作说明</div>
            <ul>
              <li>单击文件即可在此查看属性与文本内容预览。</li>
              <li>双击目录进入下级，双击文件打开独立编辑器窗口。</li>
              <li>右键卡片或点击右上角菜单，执行复制、剪切、压缩与删除。</li>
              <li>支持将本地文件直接拖入当前目录触发上传。</li>
            </ul>
          </div>
        </div>
      </aside>
    );
  }

  const descriptor = describeFileEntry(entry);
  const entryPath = joinPath(currentPath, entry.name);
  const archiveFmt = entry.kind === 'file' ? archiveFormatForName(entry.name) : undefined;
  const entryBytes = entry.kind === 'file' ? parseEntrySize(entry.size) : null;
  const tooLargeForText = entryBytes !== null && entryBytes > MAX_TEXT_PREVIEW_BYTES;
  const matchedPreview = preview && preview.path === entryPath ? preview : null;
  const textSummary =
    matchedPreview?.status === 'ready' && matchedPreview.text !== undefined
      ? buildTextPreview(matchedPreview.text)
      : null;
  const textMode =
    matchedPreview?.status === 'ready' && matchedPreview.text !== undefined
      ? textFormat(matchedPreview.text)
      : null;

  return (
    <aside className={styles.previewPane} aria-label="文件预览面板">
      <div className={styles.previewHeader}>
        <span className={styles.previewHeaderTitle}>文件预览</span>
        <Tooltip content="隐藏预览面板" trigger="hover">
          <Button
            size="small"
            theme="borderless"
            type="tertiary"
            icon={<IconClose />}
            aria-label="隐藏预览面板"
            onClick={onClosePane}
          />
        </Tooltip>
      </div>

      <div className={styles.previewBody}>
        <div className={styles.previewHero}>
          {entry.kind === 'file' && matchedPreview?.status === 'loading' ? (
            <div className={styles.previewCodeStage} aria-busy="true">
              <div className={styles.previewCodeLoading}>
                <Spin size="middle" />
                <span>正在读取文本预览…</span>
              </div>
            </div>
          ) : entry.kind === 'file' && matchedPreview?.status === 'ready' && textSummary ? (
            <div className={styles.previewCodeStage}>
              <div className={styles.previewCodeBar}>
                <Tag size="small" color="blue" type="light">
                  {descriptor.badge}
                </Tag>
                {textMode ? (
                  <Tag size="small" color={textMode === 'mixed' ? 'amber' : 'grey'} type="light">
                    {lineEndingLabel(textMode)}
                  </Tag>
                ) : null}
                <span className={styles.previewCodeCount}>{textSummary.totalLines} 行</span>
              </div>
              {textSummary.lines.length === 0 ? (
                <div className={styles.previewCodeEmpty}>空文本文件（0 字节）</div>
              ) : (
                <div className={styles.previewCodeScroll} tabIndex={0} aria-label={`${entry.name} 文本预览`}>
                  <ol className={styles.previewCodeLines}>
                    {textSummary.lines.map((line, index) => (
                      <li key={index} className={styles.previewCodeLine}>
                        <span className={styles.previewLineNum} aria-hidden="true">
                          {index + 1}
                        </span>
                        <span className={styles.previewLineText}>{line || ' '}</span>
                      </li>
                    ))}
                  </ol>
                </div>
              )}
              {textSummary.truncated ? (
                <div className={styles.previewCodeFooter}>
                  已预览前 {textSummary.lines.length} 行（共 {textSummary.totalLines} 行），打开编辑器可查看全文
                </div>
              ) : null}
            </div>
          ) : (
            <div className={styles.previewVisualStage}>
              <FileVisual entry={entry} variant="preview" />
              {entry.kind === 'file' ? (
                <div className={styles.previewStageNote}>
                  {tooLargeForText ? (
                    <span>文件超过 256 KiB 文本预览上限，可下载后查看。</span>
                  ) : matchedPreview?.status === 'error' ? (
                    <span>{matchedPreview.message ?? '无法作为文本预览（可能为二进制文件），可下载原文件。'}</span>
                  ) : descriptor.likelyBinary ? (
                    <span>{descriptor.typeLabel}，支持直接下载{archiveFmt ? '或解压' : ''}。</span>
                  ) : canTryTextPreviewEntry(entry) ? (
                    <Button
                      size="small"
                      theme="light"
                      icon={<IconEyeOpened />}
                      disabled={disabled}
                      onClick={() => onRequestTextPreview(entry)}
                    >
                      尝试文本预览
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}

          <div className={styles.previewName} title={entry.name}>
            {entry.name}
          </div>
          <div className={styles.previewTagRow}>
            <Tag size="small" type="light" color={entry.kind === 'directory' ? 'amber' : entry.kind === 'other' ? 'grey' : 'blue'}>
              {descriptor.typeLabel}
            </Tag>
            {entry.kind === 'file' ? (
              <Tag size="small" type="light" color="grey">
                {formatFileSize(entry.size)}
              </Tag>
            ) : null}
          </div>
        </div>

        {entry.kind === 'other' ? (
          <p className={styles.previewHint}>
            该条目为特殊类型（如符号链接、管道或设备文件），面板按安全边界禁止对其执行读写与管理操作。
          </p>
        ) : (
          <>
            <div className={styles.previewPrimaryActions}>
              {entry.kind === 'directory' ? (
                <Button
                  theme="solid"
                  type="primary"
                  block
                  icon={<IconFolderOpen />}
                  disabled={disabled}
                  onClick={() => onOpenDirectory(entry)}
                >
                  打开目录
                </Button>
              ) : (
                <>
                  {!tooLargeForText && !descriptor.likelyBinary ? (
                    <Button
                      theme="solid"
                      type="primary"
                      icon={storageLocked ? <IconEyeOpened /> : <IconEdit />}
                      disabled={disabled}
                      onClick={() => onOpenEditor(entry)}
                    >
                      {storageLocked ? '查看文本' : '编辑文本'}
                    </Button>
                  ) : null}
                  <Button
                    theme={tooLargeForText || descriptor.likelyBinary ? 'solid' : 'light'}
                    type="primary"
                    icon={<IconDownload />}
                    disabled={disabled}
                    onClick={() => onDownload(entry)}
                  >
                    下载
                  </Button>
                  {archiveFmt ? (
                    <Button
                      theme="light"
                      icon={<IconBox />}
                      disabled={writeDisabled}
                      onClick={() => onExtract(entry)}
                    >
                      解压
                    </Button>
                  ) : null}
                </>
              )}
            </div>

            <div className={styles.previewQuickGrid}>
              <Button size="small" theme="light" icon={<IconCopy />} disabled={writeDisabled} onClick={() => onCopy(entry)}>
                复制
              </Button>
              <Button size="small" theme="light" icon={<IconScissors />} disabled={writeDisabled} onClick={() => onCut(entry)}>
                剪切
              </Button>
              <Button size="small" theme="light" icon={<IconEdit />} disabled={writeDisabled} onClick={() => onRename(entry)}>
                重命名
              </Button>
              <Button size="small" theme="light" icon={<IconArchive />} disabled={writeDisabled} onClick={() => onArchive(entry)}>
                压缩
              </Button>
              {entry.kind === 'file' && (tooLargeForText || descriptor.likelyBinary) ? (
                <Button size="small" theme="light" icon={<IconEyeOpened />} disabled={disabled} onClick={() => onOpenEditor(entry)}>
                  尝试打开
                </Button>
              ) : null}
              <Button size="small" theme="light" type="danger" icon={<IconDelete />} disabled={disabled} onClick={() => onDelete(entry)}>
                删除
              </Button>
            </div>
          </>
        )}

        <dl className={styles.previewMetaList}>
          <div>
            <dt>类型</dt>
            <dd>{descriptor.typeLabel}</dd>
          </div>
          {entry.kind !== 'other' && isPermissionMode(entry.mode) ? (
            <div>
              <dt>权限</dt>
              <dd className={styles.mono}>
                {entry.mode}（{modeSymbolic(entry.mode)}）
              </dd>
            </div>
          ) : null}
          {entry.kind === 'file' ? (
            <div>
              <dt>大小</dt>
              <dd className={styles.mono}>
                {formatFileSize(entry.size)}（{formatExactBytes(entry.size)}）
              </dd>
            </div>
          ) : null}
          <div>
              <dt>修改时间（北京时间）</dt>
              <dd className={styles.mono}>
                {entry.modifiedMs === undefined || !Number.isFinite(entry.modifiedMs)
                  ? '未返回'
                  : formatChinaTime(new Date(entry.modifiedMs).toISOString())}
              </dd>
          </div>
          <div>
            <dt>相对路径</dt>
            <dd className={`${styles.mono} ${styles.wrapAny}`}>{entryPath}</dd>
          </div>
        </dl>
      </div>
    </aside>
  );
}
