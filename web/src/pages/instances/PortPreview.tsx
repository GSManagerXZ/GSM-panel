import { useEffect, useMemo, useState } from 'react';
import { Button, Tag } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import { portPoolApi, type PortPreviewResult } from '../../api/portPool';
import { messageOf } from '../../lib/format';
import type { InstanceConfig, PortChange } from '../../api/instances';
import { protocolsLabel, submissionConfig } from './portModel';
import styles from './instances.module.css';

interface PortPreviewProps {
  nodeId: string;
  config: InstanceConfig;
  /** 编辑已有实例时带上，预览会保留其现有归属 */
  instanceId?: string;
  version?: number;
  portChanges?: PortChange[];
  disabled?: boolean;
  idPrefix: string;
}

type Phase = 'idle' | 'loading' | 'ready' | 'error';

/**
 * 端口分配预览：只读模拟，不占用端口、不记审计。
 * 结果只在当前配置签名下有效；配置一改就回到未预览状态，避免拿旧号码做决定。
 */
export function PortPreview({
  nodeId,
  config,
  instanceId,
  version,
  portChanges,
  disabled = false,
  idPrefix,
}: PortPreviewProps) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [result, setResult] = useState<PortPreviewResult | undefined>();
  const [error, setError] = useState<string | undefined>();

  const payload = useMemo(
    () => ({
      config: submissionConfig(config),
      ...(instanceId === undefined || instanceId === '' ? {} : { instanceId }),
      ...(version === undefined ? {} : { version }),
      ...(portChanges === undefined || portChanges.length === 0 ? {} : { portChanges }),
    }),
    [config, instanceId, version, portChanges],
  );
  const signature = useMemo(() => JSON.stringify(payload), [payload]);

  useEffect(() => {
    setPhase('idle');
    setResult(undefined);
    setError(undefined);
  }, [signature]);

  const run = async () => {
    if (phase === 'loading') {
      return;
    }
    setPhase('loading');
    setError(undefined);
    try {
      const preview = await portPoolApi.preview(nodeId, payload);
      setResult(preview);
      setPhase('ready');
    } catch (caught: unknown) {
      setError(messageOf(caught));
      setPhase('error');
    }
  };

  return (
    <section className={styles.portPreview} aria-labelledby={`${idPrefix}-port-preview-title`}>
      <div className={styles.portPreviewHead}>
        <div>
          <h4 className={styles.portPreviewTitle} id={`${idPrefix}-port-preview-title`}>
            端口分配预览
          </h4>
          <p className={styles.sectionHint}>
            只读模拟：按当前启动命令变量、自动宿主端口与端口处置计算号码，不占用端口、不记审计，也不保证最终号码。
            提交时服务端仍会重新分配。
          </p>
        </div>
        <Button
          disabled={disabled}
          loading={phase === 'loading'}
          onClick={() => void run()}
        >
          {result === undefined ? '预览端口分配' : '重新预览'}
        </Button>
      </div>

      <div aria-live="polite" aria-busy={phase === 'loading'}>
        {phase === 'error' ? (
          <InlineNotice
            type="danger"
            title="预览失败"
            description={`${error ?? '没有返回原因'}。可修正配置或端口处置后重试；预览失败不影响保存，最终结果以服务端分配为准。`}
          />
        ) : null}

        {phase === 'ready' && result !== undefined ? (
          <>
            {result.assignments.length === 0 ? (
              <p className={styles.portPreviewEmpty}>
                当前配置没有使用端口变量，也没有启用自动宿主端口；提交时不会申请池端口。
              </p>
            ) : (
              <ul className={styles.portPreviewList} aria-label="预览的端口分配">
                {result.assignments.map((assignment, index) => (
                  <li
                    className={styles.portPreviewRow}
                    key={`${assignment.port}:${assignment.protocols.join('+')}:${index}`}
                  >
                    <span className={`${styles.mono} ${styles.portPreviewPort}`}>
                      {assignment.port}
                    </span>
                    <Tag size="small" type="ghost" color="grey">
                      {protocolsLabel(assignment.protocols)}
                    </Tag>
                    {assignment.split === true ? (
                      <Tag size="small" type="light" color="amber">
                        协议端口已拆分
                      </Tag>
                    ) : null}
                    {assignment.variables === undefined || assignment.variables.length === 0 ? null : (
                      <span className={styles.portPreviewVars}>
                        变量
                        {(assignment.variables ?? []).map((variable) => (
                          <code className={styles.varCode} key={variable}>
                            {variable}
                          </code>
                        ))}
                      </span>
                    )}
                    {assignment.purpose === undefined || assignment.purpose === '' ? null : (
                      <span className={styles.portPreviewPurpose}>{assignment.purpose}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {(result.warnings ?? []).length === 0 ? null : (
              <InlineNotice
                type="warning"
                title="预览提示"
                description={
                  <ul className={styles.portPreviewWarnings}>
                    {(result.warnings ?? []).map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                }
              />
            )}
            <p className={styles.portPreviewNote}>
              预览只反映当前输入；改配置或端口处置后需要重新预览。最终归属以保存回执和实例详情为准。
            </p>
          </>
        ) : null}
      </div>
    </section>
  );
}
