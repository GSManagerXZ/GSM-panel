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
            控制台入口：<span className={styles.mono}>await window.gsmNodePreview.enter()</span>，可传入已登记节点 ID。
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
          。预览仅影响本标签页的呈现与默认值，提交仍走正式接口、权限与审计；切换目标需手动操作。
        </p>
        {revoked ? (
          <p className={styles.dangerText}>
            {preview.reason ?? '目标节点已不在登记名册，页面已暂停提交。'}
          </p>
        ) : (
          <p className={styles.hint}>
            退出：右侧按钮或控制台 <span className={styles.mono}>window.gsmNodePreview.exit()</span>；刷新、关闭标签页或退出登录时同步退出。
          </p>
        )}
      </div>
      <Button size="small" onClick={exitPreview}>
        退出预览
      </Button>
    </section>
  );
}
