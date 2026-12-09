import {
  IconAlertTriangle,
  IconArchive,
  IconArticle,
  IconCode,
  IconFile,
  IconFolder,
  IconImage,
  IconLayers,
  IconMusic,
  IconSetting,
  IconTerminal,
  IconVideo,
} from '@douyinfe/semi-icons';
import { describeFileEntry, type FileCategory, type FileEntry } from './model';
import styles from './files.module.css';

const CATEGORY_CLASS: Record<FileCategory, string> = {
  directory: styles.catDirectory,
  config: styles.catConfig,
  code: styles.catCode,
  log: styles.catLog,
  text: styles.catText,
  archive: styles.catArchive,
  image: styles.catImage,
  audio: styles.catAudio,
  video: styles.catVideo,
  data: styles.catData,
  binary: styles.catBinary,
  generic: styles.catGeneric,
  other: styles.catOther,
};

function categoryIcon(category: FileCategory, size: 'small' | 'default' | 'large' | 'extra-large') {
  switch (category) {
    case 'directory':
      return <IconFolder size={size} />;
    case 'config':
      return <IconSetting size={size} />;
    case 'code':
      return <IconCode size={size} />;
    case 'log':
      return <IconArticle size={size} />;
    case 'text':
      return <IconFile size={size} />;
    case 'archive':
      return <IconArchive size={size} />;
    case 'image':
      return <IconImage size={size} />;
    case 'audio':
      return <IconMusic size={size} />;
    case 'video':
      return <IconVideo size={size} />;
    case 'data':
      return <IconLayers size={size} />;
    case 'binary':
      return <IconTerminal size={size} />;
    case 'other':
      return <IconAlertTriangle size={size} />;
    default:
      return <IconFile size={size} />;
  }
}

export interface FileVisualProps {
  entry: Pick<FileEntry, 'name' | 'kind'>;
  variant: 'tile' | 'preview' | 'list';
}

/**
 * 文件与文件夹视觉预览图形：
 * - tile：预览网格卡片里的文件夹造型 / 折角文档预览缩略图 + 扩展名角标
 * - preview：右侧预览面板的大尺寸文件图标卡片
 * - list：详细列表行内的紧凑语义图标徽章
 */
export function FileVisual({ entry, variant }: FileVisualProps) {
  const descriptor = describeFileEntry(entry);
  const toneClass = CATEGORY_CLASS[descriptor.category];

  if (variant === 'list') {
    return (
      <span className={`${styles.listIcon} ${toneClass}`} aria-hidden="true">
        {categoryIcon(descriptor.category, 'default')}
      </span>
    );
  }

  const isPreview = variant === 'preview';

  if (descriptor.category === 'directory') {
    return (
      <div className={`${styles.folderVisual} ${isPreview ? styles.folderVisualLarge : ''}`} aria-hidden="true">
        <span className={styles.folderTab} />
        <span className={styles.folderBack} />
        <span className={styles.folderPaper} />
        <span className={styles.folderFront}>
          <IconFolder size={isPreview ? 'extra-large' : 'large'} />
        </span>
      </div>
    );
  }

  const isTextLike =
    descriptor.category === 'config' ||
    descriptor.category === 'code' ||
    descriptor.category === 'log' ||
    descriptor.category === 'text';

  return (
    <div
      className={`${styles.sheetVisual} ${toneClass} ${isPreview ? styles.sheetVisualLarge : ''}`}
      aria-hidden="true"
    >
      <span className={styles.sheetFold} />
      <div className={styles.sheetGlyph}>
        {categoryIcon(descriptor.category, isPreview ? 'extra-large' : 'large')}
      </div>
      {isTextLike ? (
        <div className={styles.sheetLines}>
          <span className={styles.sheetLineLong} />
          <span className={styles.sheetLineMid} />
          <span className={styles.sheetLineShort} />
        </div>
      ) : null}
      <span className={styles.sheetBadge}>{descriptor.badge}</span>
    </div>
  );
}
