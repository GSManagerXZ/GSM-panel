import {
  Banner,
  Button,
  Checkbox,
  DatePicker,
  InputNumber,
  Select,
  Skeleton,
  Typography,
} from '@douyinfe/semi-ui';
import type { UserSummary } from '../../api/admin';
import type { InstanceFeatures, InstanceMode } from '../../api/instances';
import {
  assignmentWithoutLimits,
  formatUtcTimestamp,
  hasResourceLimits,
  type FieldErrors,
  type WizardDraft,
} from './model';
import styles from './instances.module.css';

export interface AssignmentStepProps {
  draft: WizardDraft;
  onChange: (next: WizardDraft) => void;
  errors: FieldErrors;
  users: UserSummary[];
  usersPhase: 'idle' | 'loading' | 'ready' | 'error';
  usersError?: string;
  hasMoreUsers: boolean;
  onLoadMoreUsers: () => void;
  onReloadUsers: () => void;
  mode: InstanceMode | '';
  features: InstanceFeatures;
}

function pickDate(value: Date | Date[] | string | string[] | undefined): Date | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  if (first === undefined) {
    return undefined;
  }
  if (first instanceof Date) {
    return Number.isNaN(first.getTime()) ? undefined : first;
  }
  const date = new Date(first);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * 第 5 步：分配对象、共享到期时间与自动删除策略。
 * 默认仅超级管理；允许提交未设限额的分配，但提示一次实际影响。
 */
export function AssignmentStep({
  draft,
  onChange,
  errors,
  users,
  usersPhase,
  usersError,
  hasMoreUsers,
  onLoadMoreUsers,
  onReloadUsers,
  mode,
  features,
}: AssignmentStepProps) {
  const activeUsers = users.filter((user) => !user.banned);
  const bannedCount = users.length - activeUsers.length;
  const optionList = activeUsers.map((user) => ({
    value: String(user.id),
    label: `${user.username}（#${user.id}）`,
  }));
  const unselectedIds = draft.memberIds.filter(
    (id) => !activeUsers.some((user) => String(user.id) === String(id)),
  );
  const warning = assignmentWithoutLimits(draft);

  return (
    <div className={styles.assignment}>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="assignment-members">
          实例分配
        </label>
        <Select
          id="assignment-members"
          multiple
          filter
          maxTagCount={6}
          showClear
          value={draft.memberIds}
          optionList={optionList}
          disabled={usersPhase === 'idle' || (usersPhase === 'loading' && users.length === 0)}
          placeholder="默认仅超级管理；可多选普通用户"
          emptyContent="没有可分配的普通用户"
          style={{ width: '100%' }}
          onChange={(next) => {
            const values = Array.isArray(next) ? next.map(String) : next === undefined ? [] : [String(next)];
            onChange({ ...draft, memberIds: values });
          }}
        />
        <p className={styles.fieldHelp}>
          被分配的用户共享同一个到期时间；未分配时只有超级管理能访问。撤销单个用户不会停止其他人在用的实例。
        </p>
        {errors.memberIds === undefined ? null : (
          <p className={styles.fieldError}>{errors.memberIds}</p>
        )}
        {unselectedIds.length === 0 ? null : (
          <p className={styles.fieldWarning}>
            有 {unselectedIds.length} 个已选用户不在当前候选列表中（可能已封禁或已被删除）；提交时按账号 ID 交给服务端核对。
          </p>
        )}
      </div>

      {usersPhase === 'loading' && users.length === 0 ? (
        <div className={styles.usersSkeleton} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={1} />} loading />
        </div>
      ) : null}

      {usersPhase === 'error' ? (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          title="读取普通用户失败"
          description={`${usersError ?? '面板没有返回原因'}；可以重试，或先提交「仅超级管理」再在详情里分配。`}
        />
      ) : null}

      <div className={styles.usersToolbar}>
        <Typography.Text type="tertiary" size="small">
          {bannedCount > 0
            ? `已排除 ${bannedCount} 个封禁账号；解禁后才会出现在候选列表。`
            : '候选来自面板的用户管理，只有普通用户可分配。'}
        </Typography.Text>
        <span className={styles.rowActions}>
          <Button size="small" loading={usersPhase === 'loading'} onClick={onReloadUsers}>
            刷新用户
          </Button>
          {hasMoreUsers ? (
            <Button size="small" onClick={onLoadMoreUsers}>
              加载更多
            </Button>
          ) : null}
        </span>
      </div>

      <div className={styles.expiryRow}>
        <div className={styles.field}>
          <span className={styles.fieldLabel} id="assignment-expiry-label">
            到期时间（可选）
          </span>
          <DatePicker
            type="dateTime"
            value={draft.expiresAt}
            placeholder="不限期"
            showClear
            aria-label="到期时间"
            style={{ width: '100%' }}
            onChange={(value) => {
              const nextDate = pickDate(value);
              onChange({
                ...draft,
                expiresAt: nextDate,
                ...(nextDate === undefined ? { autoDelete: false } : {}),
              });
            }}
          />
          <p className={styles.fieldHelp}>
            按本地时间选择，提交为 UTC；界面显示时区。同一实例的受配用户共享这个截止时刻，管理员续期不会自动开机。
          </p>
          {draft.expiresAt === undefined ? null : (
            <p className={styles.fieldMeta}>
              提交值：{formatUtcTimestamp(draft.expiresAt.toISOString())}
            </p>
          )}
          {errors.expiresAt === undefined ? null : (
            <p className={styles.fieldError}>{errors.expiresAt}</p>
          )}
        </div>

        <div className={styles.field}>
          <span className={styles.fieldLabel}>到期后处理</span>
          <div className={styles.inlineCheck}>
            <Checkbox
              checked={draft.autoDelete}
              disabled={draft.expiresAt === undefined}
              onChange={(event) => {
                const checked = Boolean(event.target.checked);
                onChange({
                  ...draft,
                  autoDelete: checked,
                  deleteAfterDays:
                    checked && draft.deleteAfterDays.trim() === ''
                      ? '7'
                      : draft.deleteAfterDays,
                });
              }}
            >
              到期后自动彻底删除（默认关闭）
            </Checkbox>
          </div>
          {draft.expiresAt === undefined ? (
            <p className={styles.fieldHelp}>先设置到期时间，才能启用自动删除。</p>
          ) : (
            <p className={styles.fieldHelp}>
              启用后固定走彻底删除，不是仅删实例；未启用则到期只停机，保留数据。删除起点是实例截止时刻。
            </p>
          )}
          {draft.autoDelete ? (
            <div className={styles.deleteAfter}>
              <span className={styles.fieldLabel}>到期后延迟</span>
              <InputNumber
                value={Number(draft.deleteAfterDays) || undefined}
                min={1}
                max={3650}
                precision={0}
                innerButtons
                suffix="天"
                aria-label="到期后多少天彻底删除"
                style={{ width: 168 }}
                onChange={(next) =>
                  onChange({
                    ...draft,
                    deleteAfterDays:
                      typeof next === 'number' && Number.isFinite(next) ? String(next) : '',
                  })
                }
              />
            </div>
          ) : null}
          {errors.autoDelete === undefined ? null : (
            <p className={styles.fieldError}>{errors.autoDelete}</p>
          )}
          {errors.deleteAfterDays === undefined ? null : (
            <p className={styles.fieldError}>{errors.deleteAfterDays}</p>
          )}
        </div>
      </div>

      {draft.memberIds.length === 0 ? null : hasResourceLimits(draft.config) ? null : mode === 'pty' ? (
        <Banner
          type="info"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          description="PTY 实例不支持普通进程资源限额；分配用户只影响访问、电源与终端权限，不显示假限额字段。"
        />
      ) : features.limits ? (
        <Banner
          type={warning ? 'warning' : 'info'}
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          description="这些普通用户没有任何资源限额；分配后他们只能使用电源和适用的终端，实例仍可能占满节点资源。可以返回上一步补充限额，也可以按当前配置继续提交。"
        />
      ) : (
        <Banner
          type="info"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          description="该节点/方式没有声明可提交的资源限额；分配用户后仍只有访问与电源权限，不能在本轮设置限额。"
        />
      )}
    </div>
  );
}
