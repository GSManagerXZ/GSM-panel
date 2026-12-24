import { useEffect, useRef, useState } from 'react';
import {
  Breadcrumb,
  Button,
  Empty,
  Modal,
  Skeleton,
  Spin,
  Typography,
} from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import { IconChevronLeft, IconFolder, IconRefresh } from '@douyinfe/semi-icons';
import { instancesApi, type InstanceDirectoryPage } from '../../api/instances';
import { messageOf } from '../../lib/format';
import {
  directoryEntries,
  mergeDirectoryPage,
  parentDirectoryPath,
  pathCrumbs,
  trimTrailingSeparators,
} from './model';
import styles from './instances.module.css';

interface DirectoryPickerProps {
  visible: boolean;
  nodeId: string;
  nodeName: string;
  /** 节点 OS，只用于路径分段展示 */
  os?: string;
  /** Linux 授权根文件视图：路径以 / 为根，提交时由面板解析为宿主目录 */
  virtual?: boolean;
  /** 打开时的起始目录：优先节点文件视图根 */
  initialPath: string;
  onCancel: () => void;
  /** 选择已有目录：回传文件视图路径与授权代次，由创建请求原样提交 */
  onSelect: (path: string, generation: string) => void;
  /** 可选附加样式类，用于局部主题（如 Minecraft 部署体素弹窗） */
  modalClassName?: string;
}

interface DirectoryState {
  phase: 'loading' | 'ready' | 'error';
  data?: InstanceDirectoryPage;
  error?: string;
  loadingMore: boolean;
}

/**
 * 远端目录预览：只读、只列目录、cursor 加载更多。
 * 取消不改草稿；这里不创建目录，也不读面板本机或浏览器本地目录。
 */
export function DirectoryPicker({
  visible,
  nodeId,
  nodeName,
  os,
  virtual = false,
  initialPath,
  onCancel,
  onSelect,
  modalClassName,
}: DirectoryPickerProps) {
  const [path, setPath] = useState(initialPath);
  const [state, setState] = useState<DirectoryState>({ phase: 'loading', loadingMore: false });
  const generation = useRef(0);

  useEffect(() => {
    if (visible) {
      setPath(initialPath);
      setState({ phase: 'loading', loadingMore: false });
    } else {
      generation.current += 1;
    }
  }, [visible, initialPath, nodeId]);

  const load = (target: string, cursor?: string) => {
    const current = ++generation.current;
    setState((previous) => ({
      phase: cursor === undefined ? 'loading' : previous.phase,
      data: cursor === undefined ? undefined : previous.data,
      error: undefined,
      loadingMore: cursor !== undefined,
    }));
    instancesApi
      .directories(nodeId, target, cursor)
      .then((data) => {
        if (generation.current !== current) {
          return;
        }
        setState((previous) => ({
          phase: 'ready',
          data:
            previous.data === undefined
              ? data
              : mergeDirectoryPage(previous.data, data, cursor !== undefined),
          loadingMore: false,
        }));
      })
      .catch((error: unknown) => {
        if (generation.current !== current) {
          return;
        }
        setState((previous) => ({
          phase: 'error',
          data: cursor === undefined ? undefined : previous.data,
          error: messageOf(error),
          loadingMore: false,
        }));
      });
  };

  useEffect(() => {
    if (!visible || nodeId === '' || path.trim() === '') {
      return;
    }
    load(path);
    return () => {
      generation.current += 1;
    };
    // load 只依赖当前 path 与节点，不参与依赖数组，避免每帧重读
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, nodeId, path]);

  const data = state.data;
  const entries = directoryEntries(data?.entries);
  const currentPath = data?.path ?? path;
  const parent =
    data?.parent !== undefined && data.parent.trim() !== ''
      ? data.parent
      : parentDirectoryPath(currentPath, os);
  const crumbs = pathCrumbs(currentPath, os);
  const generationText = (data?.generation ?? '').trim();
  const selectable = generationText !== '';

  const handleSelectCurrent = () => {
    if (selectable) {
      onSelect(currentPath, generationText);
    }
  };

  return (
    <Modal
      className={modalClassName}
      visible={visible}
      title={virtual ? '选择授权根内的目录' : '选择远端目录'}
      width={760}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      onCancel={onCancel}
      footer={
        <div className={styles.dialogFooter}>
          <span className={styles.dialogFooterNote}>
            {selectable
              ? virtual
                ? '只读预览；选择后回填 / 路径与本次授权代次，提交时由面板解析为宿主目录。'
                : '只读预览；选择后回填文件视图路径与本次授权代次。'
              : '节点没有返回目录授权代次，无法回填；可关闭后手填已有宿主目录。'}
          </span>
          <Button onClick={onCancel}>取消</Button>
          <Button type="primary" theme="solid" disabled={!selectable} onClick={handleSelectCurrent}>
            选择当前目录
          </Button>
        </div>
      }
    >
      <div className={styles.dirMeta}>
        <span className={styles.dirNode}>{nodeName}</span>
        {virtual ? <span className={styles.dirHint}>授权根 /</span> : null}
        <span className={styles.dirPath} title={currentPath}>
          {currentPath}
        </span>
      </div>

      <div className={styles.dirToolbar}>
        <div className={styles.dirToolbarLeft}>
          <Button
            icon={<IconChevronLeft />}
            disabled={parent === undefined || state.phase === 'loading'}
            onClick={() => {
              if (parent !== undefined) {
                setPath(parent);
              }
            }}
          >
            上一级
          </Button>
          <Button
            icon={<IconRefresh />}
            loading={state.phase === 'loading'}
            onClick={() => load(path)}
          >
            刷新
          </Button>
        </div>
        <span className={styles.dirHint}>只显示目录；加载更多按游标继续</span>
      </div>

      <div className={styles.dirCrumbs}>
        <Breadcrumb
          compact
          maxItemCount={5}
          routes={crumbs.map((crumb) => ({ name: crumb.label, path: crumb.path }))}
          onClick={(item) => {
            if (item.path !== undefined && item.path !== currentPath) {
              setPath(item.path);
            }
          }}
        />
      </div>

      {state.error === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取远端目录失败"
          description={state.error}
        />
      )}

      {state.phase === 'loading' && data === undefined ? (
        <div className={styles.dirSkeleton} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
        </div>
      ) : entries.length === 0 && state.error === undefined && state.phase !== 'loading' ? (
        <div className={styles.dirEmpty}>
          <Empty
            title="当前目录没有子目录"
            description={
              virtual
                ? '可以返回上一级，或选择当前目录作为授权根内路径。'
                : '可以返回上一级，或直接选择当前目录作为实例工作目录。'
            }
          />
        </div>
      ) : (
        <ul className={styles.dirList} aria-label={`${currentPath} 下的目录`}>
          {entries.map((entry) => (
            <li key={entry.path} className={styles.dirRow}>
              <IconFolder className={styles.dirIcon} aria-hidden="true" />
              <button
                type="button"
                className={styles.dirName}
                aria-label={`进入目录 ${entry.name}`}
                onClick={() => setPath(entry.path)}
              >
                {entry.name}
              </button>
              <span className={styles.dirPathSmall} title={entry.path}>
                {trimTrailingSeparators(entry.path)}
              </span>
              <Button
                size="small"
                theme="borderless"
                type="primary"
                disabled={!selectable}
                aria-label={`选择目录 ${entry.name}`}
                onClick={() => onSelect(entry.path, generationText)}
              >
                选择
              </Button>
            </li>
          ))}
        </ul>
      )}

      <div className={styles.dirMore}>
        {state.loadingMore ? <Spin size="small" /> : null}
        {data?.nextCursor !== undefined && data.nextCursor.trim() !== '' ? (
          <Button loading={state.loadingMore} onClick={() => load(currentPath, data.nextCursor)}>
            加载更多
          </Button>
        ) : (
          <Typography.Text type="tertiary">已到当前目录的最后一页</Typography.Text>
        )}
      </div>
    </Modal>
  );
}
