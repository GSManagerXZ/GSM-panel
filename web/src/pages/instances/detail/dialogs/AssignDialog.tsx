import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Button,
  Checkbox,
  DatePicker,
  InputNumber,
  Modal,
  Select,
  Tag,
} from '@douyinfe/semi-ui';
import { IconClose, IconRefresh, IconUser } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../../../components/InlineNotice';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../../components/minecraftTheme/MinecraftThemeContext';
import type { InstanceDetail } from '../../../../api/instances';
import { adminApi, type UserSummary } from '../../../../api/admin';
import { ApiError } from '../../../../api/http';
import {
  beijingWallClockToIso,
  chinaWallClockFromIso,
  dateFromPicker,
  formatChinaTime,
  messageOf,
} from '../../../../lib/format';
import { instanceDetailApi, memberIdsAsNumbers, requireInstanceVersion } from '../api';
import {
  buildAssignableOptions,
  filterAssignableOption,
  mergeUsersById,
  normalizeSelectedMemberIds,
  removeAssignedMember,
  resolveAssignedMembers,
} from './assignModel';
import styles from '../detail.module.css';

interface AssignDialogProps {
  visible: boolean;
  instance: InstanceDetail;
  onClose: () => void;
  onSaved: (updated: InstanceDetail) => void;
}

type ExpiryMode = 'none' | 'date';

const USER_FETCH_LIMIT = 100;

function memberIdsOf(instance: InstanceDetail): string[] {
  return (instance.memberIds ?? []).map((id) => String(id));
}

/**
 * 分配实例：通过可输入多选下拉框选择普通用户，选择后再展示已分配列表，
 * 共享同一个可选到期时间与自动删除策略。只做管理员用；普通用户没有此入口。
 */
export function AssignDialog({ visible, instance, onClose, onSaved }: AssignDialogProps) {
  const mc = useMinecraftTheme();
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [nextBefore, setNextBefore] = useState<number | undefined>(undefined);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [userError, setUserError] = useState<string | null>(null);

  const [selected, setSelected] = useState<string[]>(memberIdsOf(instance));
  const [expiryMode, setExpiryMode] = useState<ExpiryMode>(
    instance.expiresAt === undefined ? 'none' : 'date',
  );
  const [expiry, setExpiry] = useState<Date | undefined>(() => {
    if (instance.expiresAt === undefined) {
      return undefined;
    }
    return chinaWallClockFromIso(instance.expiresAt);
  });
  const [autoDelete, setAutoDelete] = useState(instance.autoDelete === true);
  const [days, setDays] = useState<number | undefined>(
    typeof instance.deleteAfterDays === 'number' && instance.deleteAfterDays > 0
      ? instance.deleteAfterDays
      : 7,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadUsers = useCallback(async (before: number | undefined) => {
    setLoadingUsers(true);
    setUserError(null);
    try {
      const page = await adminApi.listUsers({ role: 'user', before, limit: USER_FETCH_LIMIT });
      setUsers((previous) => mergeUsersById(previous, page.items, before === undefined));
      setNextBefore(page.nextBefore);
    } catch (error: unknown) {
      setUserError(`读取普通用户列表失败：${messageOf(error)}。已选成员与期限仍可提交，只是暂时不能增选。`);
    } finally {
      setLoadingUsers(false);
    }
  }, []);

  // 每次打开都按当前实例重置草稿；父页面轮询刷新（同一版本）不会冲掉用户正在改的内容。
  // 版本变化说明分配已被别人改过，这时重新按最新值初始化并提示重新提交
  useEffect(() => {
    if (!visible) {
      return;
    }
    setSelected(memberIdsOf(instance));
    setExpiryMode(instance.expiresAt === undefined ? 'none' : 'date');
    setExpiry(chinaWallClockFromIso(instance.expiresAt));
    setAutoDelete(instance.autoDelete === true);
    setDays(
      typeof instance.deleteAfterDays === 'number' && instance.deleteAfterDays > 0
        ? instance.deleteAfterDays
        : 7,
    );
    setFailure(null);
    setUsers([]);
    setNextBefore(undefined);
    void loadUsers(undefined);
    // 只在实例身份或版本变化时重置；instance 对象每次刷新都会变，不能作为依赖
  }, [visible, instance.id, instance.version, loadUsers]);

  const selectOptions = useMemo(
    () => buildAssignableOptions(users, selected),
    [users, selected],
  );

  const assignedMembers = useMemo(
    () => resolveAssignedMembers(users, selected),
    [users, selected],
  );

  const expiryIso =
    expiryMode === 'date' && expiry !== undefined ? beijingWallClockToIso(expiry) : null;

  const validate = (): string | null => {
    if (expiryMode === 'date') {
      if (expiry === undefined) {
        return '到期时间已选但还没有值；请选择时间或改为不限期。';
      }
      if (Date.parse(beijingWallClockToIso(expiry)) <= Date.now()) {
        return '到期时间必须晚于当前时间。';
      }
    }
    if (autoDelete && expiryMode === 'none') {
      return '到期自动删除必须有到期时间；请选择到期时间，或取消勾选自动删除。';
    }
    if (autoDelete && (days === undefined || !Number.isInteger(days) || days < 1)) {
      return '到期后删除的天数须为大于 0 的整数。';
    }
    return null;
  };

  const handleSubmit = async () => {
    const invalid = validate();
    if (invalid !== null) {
      setFailure(invalid);
      return;
    }
    setSubmitting(true);
    setFailure(null);
    try {
      const updated = await instanceDetailApi.assignment(instance.id, {
        version: requireInstanceVersion(instance.version),
        memberIds: memberIdsAsNumbers(selected),
        expiresAt: expiryIso,
        autoDelete: expiryIso === null ? false : autoDelete,
        deleteAfterDays: expiryIso !== null && autoDelete ? days : undefined,
      });
      onSaved(updated);
    } catch (error: unknown) {
      const reason =
        error instanceof ApiError && error.status === 409
          ? '实例已被其他人修改（版本不一致），请关闭后重新打开分配窗口再提交。'
          : messageOf(error);
      setFailure(`保存分配失败：${reason}`);
    } finally {
      setSubmitting(false);
    }
  };

  const loadMoreSlot =
    nextBefore === undefined ? undefined : (
      <div
        className={styles.assignSelectSlot}
        onMouseDown={(event) => event.preventDefault()}
      >
        <Button
          theme="borderless"
          size="small"
          icon={<IconRefresh />}
          loading={loadingUsers}
          onClick={() => void loadUsers(nextBefore)}
        >
          加载更多普通用户
        </Button>
      </div>
    );

  return (
    <Modal
      title="分配实例"
      visible={visible}
      className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mcDetail)}
      width={600}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      maskClosable={false}
      closeOnEsc={!submitting}
      onCancel={onClose}
      footer={
        <div className={styles.dialogFooter}>
          <Button onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button theme="solid" type="primary" loading={submitting} onClick={() => void handleSubmit()}>
            保存分配
          </Button>
        </div>
      }
    >
      <p className={styles.dialogNote}>
        分配给普通用户后，他们可以查看本实例状态与可见资源、使用电源和适用的终端；不能编辑、浏览目录、查看用户清单或删除。
        同一实例的所有受配用户共用一个到期时间。
      </p>

      {failure === null ? null : (
        <InlineNotice type="danger" description={failure} />
      )}

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="assign-members-select">
          分配给普通用户
        </label>
        <Select
          id="assign-members-select"
          dropdownClassName={mc.active ? mc.dropdownClass : undefined}
          multiple
          filter={filterAssignableOption}
          showClear
          maxTagCount={4}
          showRestTagsPopover
          style={{ width: '100%' }}
          value={selected}
          optionList={selectOptions}
          loading={loadingUsers && users.length === 0}
          placeholder="输入用户名搜索并多选普通用户"
          emptyContent={loadingUsers ? '正在读取普通用户…' : '没有可匹配的普通用户'}
          outerBottomSlot={loadMoreSlot}
          onChange={(value) => setSelected(normalizeSelectedMemberIds(value))}
        />
        {userError === null ? null : (
          <p className={styles.fieldError} role="alert">
            {userError}{' '}
            <button type="button" className={styles.linkButton} onClick={() => void loadUsers(undefined)}>
              重试
            </button>
          </p>
        )}
        {assignedMembers.length === 0 ? (
          <p className={styles.fieldHint}>未分配时仅超级管理可访问此实例。</p>
        ) : null}
      </div>

      {assignedMembers.length > 0 ? (
        <section className={styles.assignedPanel} aria-label="已分配用户列表">
          <div className={styles.assignedHeader}>
            <span className={styles.fieldLabel}>
              已分配列表（{assignedMembers.length} 人）
            </span>
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              disabled={submitting}
              onClick={() => setSelected([])}
            >
              清空
            </Button>
          </div>
          <ul className={styles.assignedList}>
            {assignedMembers.map((member) => (
              <li key={member.id} className={styles.assignedRow}>
                <span className={styles.assignedUser}>
                  <IconUser size="small" className={styles.assignedUserIcon} aria-hidden="true" />
                  <span className={styles.assignedUserName}>
                    {member.missing && loadingUsers ? '正在读取账号信息…' : member.displayName}
                  </span>
                  {member.banned ? (
                    <Tag size="small" color="grey">
                      已封禁
                    </Tag>
                  ) : null}
                  {member.missing && !loadingUsers ? (
                    <Tag size="small" color="amber">
                      未核实账号
                    </Tag>
                  ) : null}
                </span>
                <Button
                  size="small"
                  theme="borderless"
                  type="danger"
                  icon={<IconClose />}
                  disabled={submitting}
                  aria-label={`移除已分配用户 ${member.displayName}`}
                  onClick={() => setSelected((previous) => removeAssignedMember(previous, member.id))}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className={styles.field}>
        <span className={styles.fieldLabel}>到期时间</span>
        <div className={styles.inlineChoices}>
          <Checkbox
            checked={expiryMode === 'none'}
            onChange={() => {
              setExpiryMode('none');
              setAutoDelete(false);
            }}
          >
            不限期
          </Checkbox>
          <Checkbox
            checked={expiryMode === 'date'}
            onChange={() => setExpiryMode('date')}
          >
            到期时间
          </Checkbox>
          <DatePicker
            type="dateTime"
            dropdownClassName={mc.active ? mc.datePickerClass : undefined}
            disabled={expiryMode !== 'date'}
            value={expiry}
            placeholder="选择到期时刻"
            style={{ width: 240 }}
            onChange={(value) => setExpiry(dateFromPicker(value))}
          />
        </div>
        <p className={styles.fieldHint}>
          到期时间按北京时间选择和显示，服务端以对应的 UTC 时刻保存。到点会阻止普通用户操作、关闭相关长连接并立即发起停机。
          {expiryIso === null ? '' : `当前选择：${formatChinaTime(expiryIso)}（北京时间）`}
        </p>
      </div>

      <div className={styles.field}>
        <Checkbox
          checked={autoDelete}
          disabled={expiryMode === 'none'}
          onChange={(event) => setAutoDelete(event.target.checked === true)}
        >
          到期后彻底删除实例（含数据目录，默认关闭）
        </Checkbox>
        <div className={styles.inlineChoices}>
          <span>到期后第</span>
          <InputNumber
            min={1}
            max={3650}
            step={1}
            precision={0}
            disabled={!autoDelete || expiryMode === 'none'}
            value={days}
            style={{ width: 120 }}
            onChange={(value) => setDays(typeof value === 'number' ? value : undefined)}
          />
          <span>天执行彻底删除</span>
        </div>
        <p className={styles.fieldHint}>
          触发时固定走彻底删除，不会只删实例；需要管理员再次在线确认。取消勾选或续期后，尚未派发的旧删除意图会被撤销，
          已受理的删除不能保证撤回。
        </p>
      </div>
    </Modal>
  );
}
