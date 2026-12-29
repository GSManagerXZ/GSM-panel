import { useEffect, useRef, useState } from 'react';
import { useUserBackground } from './UserBackgroundContext';
import styles from './UserBackgroundLayer.module.css';

function UserBackgroundCanvas({ url }: { url: string }) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const img = imgRef.current;
    if (img !== null && img.complete && img.naturalWidth > 0) {
      setLoaded(true);
    }
  }, [url]);

  if (failed) {
    return null;
  }

  return (
    <div className={styles.root} aria-hidden="true" data-user-background-layer="true">
      <img
        ref={imgRef}
        src={url}
        alt=""
        decoding="async"
        referrerPolicy="no-referrer"
        draggable={false}
        className={`${styles.image} ${loaded ? styles.imageLoaded : ''}`}
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
      />
      <div className={`${styles.veil} ${loaded ? styles.veilVisible : ''}`} />
    </div>
  );
}

/**
 * 当前账号的兜底页面背景层：
 * - 仅在已配置 URL 且当前页面没有专属背景时渲染；
 * - 使用 <img> + referrerPolicy="no-referrer"，避免外链防盗链与 CSS url() 注入问题；
 * - 全层 pointer-events: none、aria-hidden="true"，不阻挡任何点击或键盘焦点；
 * - 图片加载失败时静默隐藏破损图并回落到 Semi 默认底色，不展示裂图框。
 */
export function UserBackgroundLayer() {
  const { url, active } = useUserBackground();
  if (!active || url === '') {
    return null;
  }
  return <UserBackgroundCanvas key={url} url={url} />;
}
