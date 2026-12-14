import { Button, Skeleton, Switch, Tag } from '@douyinfe/semi-ui';
import { IconRefresh, IconShieldStroked } from '@douyinfe/semi-icons';
import type { PluginSigningPolicy } from '../../api/systemUpgrade';
import { InlineNotice } from '../../components/InlineNotice';
import {
  pluginSigningPolicyEditable,
  pluginSigningPolicyMeta,
  type PluginSigningPolicyPhase,
} from '../../lib/pluginSigning';
import { shortId } from '../../lib/systemUpgradeNode';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface PluginSigningPolicyCardProps {
  policy: PluginSigningPolicy | undefined;
  phase: PluginSigningPolicyPhase;
  error?: string;
  /** 开关或读取进行中；不影响错误说明的显示。 */
  busy: boolean;
  blockEnable: boolean;
  onRefresh: () => void;
  onEnable: () => void;
  onDisable: () => void;
}

/**
 * 面板级插件签名策略：只控制网页普通插件安装的未签名例外。
 * 节点锁与节点例外由目标列表的 reason 展示，不在这里把所有节点一起锁住。
 */
export function PluginSigningPolicyCard({
  policy,
  phase,
  error,
  busy,
  blockEnable,
  onRefresh,
  onEnable,
  onDisable,
}: PluginSigningPolicyCardProps) {
  const meta = policy === undefined ? undefined : pluginSigningPolicyMeta(policy);
  const switchDisabled = (blockEnable && !policy?.allowUnsigned) || !pluginSigningPolicyEditable(policy, phase, busy);
  const noteId = 'plugin-signing-policy-note';

  return (
    <section
      className={styles.signingPolicyCard}
      aria-labelledby="plugin-signing-policy-title"
      aria-busy={phase === 'loading' || busy}
    >
      <div className={styles.signingPolicyHead}>
        <div className={styles.signingPolicyMain}>
          <span className={styles.signingPolicyIcon} aria-hidden="true">
            <IconShieldStroked />
          </span>
          <div className={styles.signingPolicyText}>
            <div className={styles.signingPolicyTitleRow}>
              <h2 id="plugin-signing-policy-title" className={styles.signingPolicyTitle}>
                插件安装签名策略
              </h2>
              <Tag size="small" color={meta?.tone ?? 'grey'}>
                {meta?.label ?? (phase === 'error' ? '读取失败' : '读取中')}
              </Tag>
            </div>
            <p id={noteId} className={styles.signingPolicyDesc}>
              {meta?.note ??
                (phase === 'error'
                  ? '未能读取面板签名策略；未签名插件暂不能提交。'
                  : '正在读取面板签名策略…')}
            </p>
          </div>
        </div>

        <div className={styles.signingPolicySide}>
          <span className={styles.signingPolicySwitchLabel}>允许未签名</span>
          <Switch
            checked={policy?.allowUnsigned ?? false}
            disabled={switchDisabled}
            loading={busy}
            aria-label="允许安装未签名插件"
            aria-describedby={noteId}
            onChange={(checked) => {
              if (checked) {
                onEnable();
              } else {
                onDisable();
              }
            }}
          />
          <Button
            size="small"
            theme="borderless"
            icon={<IconRefresh />}
            aria-label="刷新插件签名策略"
            title="刷新插件签名策略"
            disabled={busy}
            onClick={onRefresh}
          />
        </div>
      </div>

      {policy === undefined && phase === 'loading' ? (
        <div className={styles.signingPolicySkeleton} aria-hidden="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={2} />} loading />
        </div>
      ) : null}

      {policy !== undefined ? (
        <div className={styles.signingPolicyMeta}>
          {policy.trustedKeyId === undefined ? (
            <span>受信作者 Key：未返回</span>
          ) : (
            <span title={policy.trustedKeyId}>
              受信作者 Key：<span className={pageStyles.mono}>{shortId(policy.trustedKeyId, 16)}</span>
            </span>
          )}
          <span>仅影响网页普通插件安装；此例外不适用于 Panel 自更新、Agent 本体和 Linux 特权文件执行器。</span>
          <span>策略更改不会取消已受理批次；服务端仍会在派发前复核。</span>
        </div>
      ) : null}

      {error === undefined ? null : (
        <InlineNotice
          type="danger"
          title="签名策略读取或更新失败"
          description={
            <div className={styles.signingPolicyErrorBody}>
              <p>{error}</p>
              <Button size="small" onClick={onRefresh} disabled={busy}>
                重新读取
              </Button>
            </div>
          }
        />
      )}
    </section>
  );
}
