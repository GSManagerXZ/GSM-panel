import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Tag } from '@douyinfe/semi-ui';
import { IconAlertCircle, IconArrowRight, IconRefresh, IconUpload } from '@douyinfe/semi-icons';
import { listNodeApplications, type NodeApplicationBatch } from '../../api/systemUpgrade';
import { formatChinaTime, messageOf } from '../../lib/format';
import {
  inFlightNodeBatches,
  nodeBatchCountsText,
  nodeBatchSummary,
  nodeSelectionLabel,
  pendingUploadNodes,
  shortId,
} from '../../lib/systemUpgradeNode';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface NodeBatchListProps {
  /** 打开原批次：已领票的节点只核对回执，未领票的节点重新选择原压缩包 */
  onOpen: (batch: NodeApplicationBatch) => void;
  /** 页面发生确认、返回或重置时递增，让列表跟上服务端状态 */
  refreshToken?: number;
  busy?: boolean;
  readOnly: boolean;
}

/**
 * 本人确认的节点在途批次：只从服务端读取，不依赖浏览器缓存。
 * 页面重新进入、换标签页或换浏览器后，都能从这里回到原批次继续或核对。
 */
export function NodeBatchList({ onOpen, refreshToken = 0, busy = false, readOnly }: NodeBatchListProps) {
  const [batches, setBatches] = useState<NodeApplicationBatch[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const generation = useRef(0);

  useEffect(() => {
    const current = ++generation.current;
    setLoading(true);
    listNodeApplications()
      .then((all) => {
        if (generation.current !== current) {
          return;
        }
        setBatches(inFlightNodeBatches(all));
        setError(null);
        setLoaded(true);
      })
      .catch((reason: unknown) => {
        if (generation.current !== current) {
          return;
        }
        setError(messageOf(reason));
        setLoaded(true);
      })
      .finally(() => {
        if (generation.current === current) {
          setLoading(false);
        }
      });
    return () => {
      generation.current += 1;
    };
  }, [reloadToken, refreshToken]);

  const reload = useCallback(() => {
    setReloadToken((value) => value + 1);
  }, []);

  if (error !== null) {
    return (
      <section className={styles.batchCard} aria-label="我的在途批次">
        <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="alert">
          <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>读取在途批次失败</span>
            <p className={styles.inlineAlertText}>
              {error}。这里只读取本人确认的节点批次；如果确认后离开过页面，可稍后重试读取。
            </p>
          </div>
          <Button size="small" icon={<IconRefresh />} loading={loading} onClick={reload}>
            重试
          </Button>
        </div>
      </section>
    );
  }

  if (!loaded || batches.length === 0) {
    return null;
  }

  return (
    <section className={styles.batchCard} aria-labelledby="node-batches-title">
      <div className={styles.sectionHead}>
        <div className={styles.batchTitleGroup}>
          <h2 id="node-batches-title" className={styles.sectionTitle}>
            我的在途批次
          </h2>
          <span className={styles.sectionHint}>
            批次由服务端保存，关闭页面或换浏览器后仍可核对
          </span>
        </div>
        <div className={styles.sectionHeadActions}>
          {busy ? (
            <span className={styles.sectionHint}>正在上传或提交，暂时不能切换批次</span>
          ) : null}
          <Button
            size="small"
            theme="borderless"
            icon={<IconRefresh />}
            aria-label="刷新在途批次"
            title="刷新在途批次"
            loading={loading}
            onClick={reload}
          />
        </div>
      </div>

      <ul className={styles.batchList} aria-label="我的在途批次列表">
        {batches.map((batch) => {
          const summary = nodeBatchSummary(batch.targets);
          const pending = readOnly ? 0 : pendingUploadNodes(batch).length;
          const counts = nodeBatchCountsText(batch.targets);
          const label = nodeSelectionLabel(batch.componentIds);
          return (
            <li key={batch.id} className={styles.batchItem}>
              <div className={styles.batchMain}>
                <div className={styles.batchHead}>
                  <span className={styles.batchName}>{label}</span>
                  <Tag size="small" type="light" color={summary.tone}>
                    {summary.label}
                  </Tag>
                </div>
                <div className={styles.batchMeta}>
                  <span>
                    批次 <span className={pageStyles.mono}>{shortId(batch.id, 16)}</span>
                  </span>
                  <span>{counts}</span>
                  <span>创建 {formatChinaTime(batch.createdAt)}</span>
                </div>
                {pending > 0 ? (
                  <p className={styles.batchHint}>
                    还有 {pending} 台节点没有领取上传票据，继续时需重新选择同一压缩包并按原摘要校验；
                    已领票的节点只核对原任务。
                  </p>
                ) : null}
              </div>
              <Button
                size="small"
                type={pending > 0 ? 'primary' : 'tertiary'}
                theme={pending > 0 ? 'solid' : 'light'}
                icon={pending > 0 ? <IconUpload /> : <IconArrowRight />}
                disabled={busy}
                aria-label={`${
                  pending > 0 ? `继续上传 ${pending} 台节点` : '核对原批次回执'
                }：${label}，批次 ${shortId(batch.id, 8)}`}
                onClick={() => onOpen(batch)}
              >
                {pending > 0 ? `继续上传（${pending} 台）` : '核对回执'}
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
