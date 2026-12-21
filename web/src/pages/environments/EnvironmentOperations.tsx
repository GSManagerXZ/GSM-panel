import { useMemo, useState } from 'react';
import { Button, Progress, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconCopy } from '@douyinfe/semi-icons';
import type {
  EnvironmentOperation,
  JavaProvider,
  ProjectDockerImage,
} from '../../api/environments';
import { copyWithNotice } from '../../lib/clipboard';
import {
  downloadChannelLabel,
  operationKindLabel,
  operationMessage,
  operationPhaseMeta,
  operationProgress,
  operationTitle,
} from './model';
import styles from './environments.module.css';

interface EnvironmentOperationsProps {
  operations: EnvironmentOperation[];
  providers: JavaProvider[] | undefined;
  images: ProjectDockerImage[] | undefined;
}

/**
 * 环境页最近操作：节点按登记身份返回的进行中与最近终态记录。
 * 不提供单独的操作查询接口，核对方式是重新读取环境快照；页面不显示估算百分比。
 */
export function EnvironmentOperations({ operations, providers, images }: EnvironmentOperationsProps) {
  const [copyNote, setCopyNote] = useState('');
  const titles = useMemo(() => {
    const map = new Map<string, string>();
    for (const operation of operations) {
      map.set(operation.operationId, operationTitle(operation, { providers, images }));
    }
    return map;
  }, [operations, providers, images]);

  if (operations.length === 0) {
    return (
      <div className={styles.emptyBox}>
        <p className={styles.rowMeta}>
          该节点近期没有环境操作记录。提交 JDK、项目镜像或 Windows 受管 SteamCMD 的安装、核验、更新、卸载后，这里会显示进行中的阶段、可信字节与最终结果。
        </p>
      </div>
    );
  }

  return (
    <>
      <div className={styles.operationsList}>
        {operations.map((operation) => {
          const meta = operationPhaseMeta(operation.phase);
          const progress = operationProgress(operation);
          const channel = downloadChannelLabel(operation.downloadChannel);
          const fallback = (operation.fallbackReason ?? '').trim();
          const error = (operation.error ?? '').trim();
          return (
            <article
              key={operation.operationId}
              className={styles.operationCard}
              aria-live={meta.active ? 'polite' : undefined}
            >
              <div className={styles.operationHead}>
                <div className={styles.rowTitleGroup}>
                  <span className={styles.rowTitle}>{titles.get(operation.operationId) ?? '环境操作'}</span>
                  <Tag size="small" type="ghost" color="grey">
                    {operationKindLabel(operation.kind, operation.action)}
                  </Tag>
                  <Tag size="small" type="light" color={meta.tone}>
                    {meta.label}
                  </Tag>
                </div>
                <Tooltip content="复制操作编号" trigger="hover">
                  <Button
                    theme="borderless"
                    size="small"
                    icon={<IconCopy />}
                    aria-label={`复制操作编号 ${operation.operationId}`}
                    onClick={() => {
                      void copyWithNotice(operation.operationId, '操作编号', null).then(setCopyNote);
                    }}
                  />
                </Tooltip>
              </div>

              <p className={styles.rowMeta}>
                操作编号 <span className={styles.monoId}>{operation.operationId}</span>
                {operation.taskId === undefined || operation.taskId.trim() === '' ? null : (
                  <>
                    {' '}· 任务号 <span className={styles.monoId}>{operation.taskId}</span>
                  </>
                )}
              </p>

              {meta.active && progress.percent === undefined ? (
                <Progress indeterminate size="small" aria-label={`${titles.get(operation.operationId) ?? '环境操作'}进行中`} />
              ) : null}
              {progress.percent === undefined ? null : (
                <Progress
                  percent={progress.percent}
                  showInfo
                  size="small"
                  aria-label={`${titles.get(operation.operationId) ?? '环境操作'}下载进度`}
                />
              )}

              <p className={styles.rowMeta}>
                {operationMessage(operation)}
                {progress.sizes === undefined ? '' : ` · ${progress.sizes}`}
                {channel === '' ? '' : ` · ${channel}`}
              </p>

              {fallback === '' ? null : (
                <p className={styles.rowMeta}>未使用加速通道的原因：{fallback}</p>
              )}
              {error === '' ? null : <p className={styles.fieldError}>{error}</p>}
              {meta.needsReview ? (
                <p className={styles.rowMeta}>
                  节点没有给出确定的成功或失败；请按操作编号与任务号核对节点实际状态，不要重放本次操作。
                </p>
              ) : null}
            </article>
          );
        })}
      </div>
      {copyNote === '' ? null : (
        <p className={styles.rowMeta} role="status">
          {copyNote}
        </p>
      )}
    </>
  );
}
