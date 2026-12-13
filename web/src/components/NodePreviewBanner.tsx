import { Button, Tag } from '@douyinfe/semi-ui';
import { IconAlertTriangle, IconEyeOpened } from '@douyinfe/semi-icons';
import { useNodeMode } from '../state/nodeMode/NodeModeProvider';
import { targetDisplayName, targetSourceLabel } from '../state/nodeMode/model';
import styles from './NodePreviewBanner.module.css';

/**
 * 常驻的临时预览状态条：始终写出预览目标与「提交会实际执行」。
 * 目标被撤销或进入失败时保留原因并暂停提交说明；退出按钮和控制台 exit() 都能退出。
 * 只使用 Semi 语义变量；不改变任何授权或接口行为。
 */
export function NodePreviewBanner() {
  const { preview, target, exitPreview } = useNodeMode();
  if (!preview.active && (preview.reason ?? '') === '') {
    return null;
  }
  const active = preview.active;
  const revoked = active && target.revoked;
  const nodeId = (target.nodeId ?? preview.nodeId ?? '').trim();

  if (!active) {
    return (
      <section
        className={`${styles.banner} ${styles.bannerWarning}`}
        role="status"
        aria-live="polite"
        aria-label="临时预览未生效"
      >
        <span className={styles.icon} aria-hidden="true">
          <IconAlertTriangle />
        </span>
        <div className={styles.body}>
          <div className={styles.head}>
            <strong className={styles.title}>临时预览未生效</strong>
          </div>
          <p className={styles.desc}>{preview.reason}</p>
          <p className={styles.hint}>
            默认入口为 <span className={styles.mono}>await window.gsmNodePreview.enter()</span>；
            也可用 <span className={styles.mono}>await window.gsmNodePreview.enter(&#39;节点ID&#39;)</span>{' '}
            显式指定已登记节点。
          </p>
        </div>
        <Button size="small" onClick={exitPreview}>
          关闭提示
        </Button>
      </section>
    );
  }

  return (
    <section
      className={`${styles.banner} ${revoked ? styles.bannerDanger : styles.bannerWarning}`}
      role="status"
      aria-live="polite"
      aria-label="临时预览状态"
    >
      <span className={styles.icon} aria-hidden="true">
        <IconEyeOpened />
      </span>
      <div className={styles.body}>
        <div className={styles.head}>
          <strong className={styles.title}>临时预览：单节点</strong>
          <Tag size="small" type="light" color={revoked ? 'red' : 'amber'}>
            提交会实际执行
          </Tag>
          <Tag size="small" type="ghost" color="grey">
            {targetSourceLabel(target.source)}
          </Tag>
        </div>
        <p className={styles.desc}>
          目标节点：
          <strong>{targetDisplayName(target)}</strong>
          {nodeId === '' ? null : (
            <>
              {' '}
              <span className={styles.mono}>{nodeId}</span>
            </>
          )}
          。这只是本标签页的呈现与默认值，所有提交仍按正式接口、权限、确认与审计执行；
          切换目标不会自动发生。
        </p>
        {revoked ? (
          <p className={styles.dangerText}>
            {preview.reason ??
              '目标节点已不在登记名册中；页面保留原目标并暂停提交，不会自动换目标。'}
          </p>
        ) : (
          <p className={styles.hint}>
            退出：右侧按钮、控制台 <span className={styles.mono}>window.gsmNodePreview.exit()</span>；
            刷新、关闭标签页、退出登录或失去超级管理权限时也会退出。
          </p>
        )}
      </div>
      <Button size="small" onClick={exitPreview}>
        退出预览
      </Button>
    </section>
  );
}
