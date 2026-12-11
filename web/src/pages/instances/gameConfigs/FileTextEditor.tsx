import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useState,
  type ReactNode,
} from 'react';
import { Spin, TextArea } from '@douyinfe/semi-ui';
import { textEolKind, unifyTextEol } from './model';
import styles from './gameConfigs.module.css';

const MonacoEditor = lazy(() => import('../detail/files/MonacoEditor'));

class EditorBoundary extends Component<{ children: ReactNode; onFailure: () => void }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {
    this.props.onFailure();
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

export interface FileTextEditorProps {
  /** 只在挂载时作为初始文本；切换文件由调用方用 key 重建 */
  initialText: string;
  language: string;
  readOnly: boolean;
  dark: boolean;
  onChange: (text: string) => void;
}

/**
 * 原始文本编辑器：优先使用按需加载的 Monaco；Worker 不可用（含非安全上下文下的策略限制）时
 * 自动降级为 Semi TextArea，保证 HTTP 部署仍能编辑并保存文本。
 *
 * 注意：共有 MonacoEditor 的 useEffect 依赖 `onFailure`，这里必须给稳定引用；
 * 否则父组件每次输入导致的重新渲染都会 dispose 重建编辑器，把草稿重置回原文件。
 */
export function FileTextEditor({ initialText, language, readOnly, dark, onChange }: FileTextEditorProps) {
  const [fallback, setFallback] = useState(false);
  const handleFailure = useCallback(() => setFallback(true), []);
  const eol = textEolKind(initialText);
  const mixedNote =
    eol === 'mixed' ? (
      <p className={styles.presetHint}>
        原文件包含混合换行（CRLF 与 LF 混用）；编辑保存后可能统一为一种换行。需要逐字保持原文时请用「文件管理」下载或上传。
      </p>
    ) : null;

  if (fallback) {
    return (
      <div>
        <p className={styles.presetHint}>
          文本编辑器不可用，已改用普通文本框；保存时会按原文件的换行风格写回。
        </p>
        {mixedNote}
        <div className={styles.rawStage}>
          <TextArea
            className={styles.rawFallback}
            defaultValue={initialText}
            rows={16}
            readOnly={readOnly}
            spellCheck={false}
            autoComplete="off"
            aria-label="配置文件原始文本"
            // 浏览器文本框会把换行读成 LF；原文件统一 CRLF 时换回来，避免保存时改写整个文件
            onChange={(value) => onChange(unifyTextEol(value, eol))}
          />
        </div>
      </div>
    );
  }

  return (
    <div>
      {mixedNote}
      <div className={styles.rawStage}>
        <EditorBoundary onFailure={handleFailure}>
          <Suspense
            fallback={
              <div className={styles.emptyDoc} role="status" aria-live="polite" aria-busy="true">
                <Spin size="small" />
                <span>正在准备文本编辑器…</span>
              </div>
            }
          >
            <MonacoEditor
              initialText={initialText}
              dark={dark}
              language={language}
              readOnly={readOnly}
              onChange={onChange}
              onFailure={handleFailure}
            />
          </Suspense>
        </EditorBoundary>
      </div>
    </div>
  );
}
