import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Banner,
  Button,
  Checkbox,
  DatePicker,
  Input,
  InputNumber,
  Modal,
  Spin,
  Tag,
} from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import type { InstanceDetail } from '../../../../api/instances';
import { adminApi, type UserSummary } from '../../../../api/admin';
import { ApiError } from '../../../../api/http';
import { dateFromPicker, formatUtc, messageOf } from '../../../../lib/format';
import { instanceDetailApi, memberIdsAsNumbers, requireInstanceVersion } from '../api';
import styles from '../detail.module.css';

interface AssignDialogProps {
  visible: boolean;
  instance: InstanceDetail;
  onClose: () => void;
  onSaved: (updated: InstanceDetail) => void;
}

type ExpiryMode = 'none' | 'date';

interface UserOption {
  id: string;
  username: string;
  banned: boolean;
  /** 已分配但当前用户列表里没有（可能已删除），仍允许撤销 */
  missing?: boolean;
}

function memberIdsOf(instance: InstanceDetail): string[] {
  return (instance.memberIds ?? []).map((id) => String(id));
}

/**
 * 分配实例：一次选多个普通用户，共享同一个可选到期时间与自动删除策略。
 * 只做管理员用；普通用户没有此入口，也不请求用户列表。
 */
export function AssignDialog({ visible, instance, onClose, onSaved }: AssignDialogProps) {
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [nextBefore, setNextBefore] = useState<number | undefined>(undefined);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [userError, setUserError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const [selected, setSelected] = useState<string[]>(memberIdsOf(instance));
  const [expiryMode, setExpiryMode] = useState<ExpiryMode>(
    instance.expiresAt === undefined ? 'none' : 'date',
  );
  const [expiry, setExpiry] = useState<Date | undefined>(() => {
    if (instance.expiresAt === undefined) {
      return undefined;
    }
    const parsed = new Date(instance.expiresAt);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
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
      const page = await adminApi.listUsers({ role: 'user', before });
      setUsers((previous) => {
        const merged = before === undefined ? page.items : [...previous, ...page.items];
        const seen = new Set<string>();
        return merged.filter((user) => {
          const key = String(user.id);
          if (seen.has(key)) {
            return false;
          }
          seen.add(key);
          return true;
        });
      });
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
    const parsed = instance.expiresAt === undefined ? undefined : new Date(instance.expiresAt);
    setExpiry(parsed !== undefined && !Number.isNaN(parsed.getTime()) ? parsed : undefined);
    setAutoDelete(instance.autoDelete === true);
    setDays(
      typeof instance.deleteAfterDays === 'number' && instance.deleteAfterDays > 0
        ? instance.deleteAfterDays
        : 7,
    );
    setFailure(null);
    setQuery('');
    setUsers([]);
    setNextBefore(undefined);
    void loadUsers(undefined);
    // 只在实例身份或版本变化时重置；instance 对象每次刷新都会变，不能作为依赖
  }, [visible, instance.id, instance.version, loadUsers]);

  const options = useMemo<UserOption[]>(() => {
    const known = users.map((user) => ({
      id: String(user.id),
      username: user.username,
      banned: user.banned,
    }));
    const knownIds = new Set(known.map((user) => user.id));
    const missing = selected
      .filter((id) => !knownIds.has(id))
      .map((id) => ({ id, username: '', banned: false, missing: true }));
    return [...known, ...missing];
  }, [selected, users]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (keyword === '') {
      return options;
    }
    return options.filter(
      (option) =>
        option.username.toLowerCase().includes(keyword) ||
        option.id === keyword ||
        `#${option.id}`.includes(keyword),
    );
  }, [options, query]);

  const expiryIso = expiryMode === 'date' && expiry !== undefined ? expiry.toISOString() : null;

  const validate = (): string | null => {
    if (expiryMode === 'date') {
      if (expiry === undefined) {
        return '到期时间已选但还没有值；请选择时间或改为不限期。';
      }
      if (expiry.getTime() <= Date.now()) {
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

  return (
    <Modal
      title="分配实例"
      visible={visible}
      width={620}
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
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          className={styles.dialogBanner}
          description={failure}
        />
      )}

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="assign-search">
          普通用户
        </label>
        <Input
          id="assign-search"
          value={query}
          placeholder="按用户名或用户 ID 过滤"
          onChange={(value) => setQuery(value)}
        />
      </div>

      <fieldset className={styles.memberBox}>
        <legend className={styles.fieldLabel}>
          已选 {selected.length} 人{selected.length === 0 ? '（未分配时仅超级管理可访问）' : ''}
        </legend>
        {userError === null ? null : (
          <p className={styles.fieldError} role="alert">
            {userError}{' '}
            <button type="button" className={styles.linkButton} onClick={() => void loadUsers(undefined)}>
              重试
            </button>
          </p>
        )}
        {loadingUsers && options.length === 0 ? (
          <div className={styles.memberLoading} role="status" aria-live="polite">
            <Spin size="small" /> 正在读取普通用户…
          </div>
        ) : filtered.length === 0 ? (
          <p className={styles.note}>没有匹配的普通用户。可以先在用户管理里创建普通账号。</p>
        ) : (
          <ul className={styles.memberList}>
            {filtered.map((option) => {
              const checked = selected.includes(option.id);
              return (
                <li key={option.id} className={styles.memberRow}>
                  <Checkbox
                    checked={checked}
                    disabled={option.banned}
                    onChange={(event) => {
                      const next = event.target.checked
                        ? [...selected, option.id]
                        : selected.filter((id) => id !== option.id);
                      setSelected(next);
                    }}
                  >
                    <span className={styles.memberName}>
                      {option.missing ? `用户 #${option.id}（不在当前用户列表）` : option.username}
                      <span className={styles.mono}>#{option.id}</span>
                    </span>
                  </Checkbox>
                  {option.banned ? (
                    <Tag size="small" color="grey">
                      已封禁
                    </Tag>
                  ) : null}
                  {option.missing ? (
                    <Tag size="small" color="amber">
                      未核实账号
                    </Tag>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {nextBefore === undefined ? null : (
          <Button
            theme="borderless"
            size="small"
            icon={<IconRefresh />}
            loading={loadingUsers}
            onClick={() => void loadUsers(nextBefore)}
          >
            加载更多用户
          </Button>
        )}
      </fieldset>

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
            disabled={expiryMode !== 'date'}
            value={expiry}
            placeholder="选择到期时刻"
            style={{ width: 240 }}
            onChange={(value) => setExpiry(dateFromPicker(value))}
          />
        </div>
        <p className={styles.fieldHint}>
          到期时间按实例保存为 UTC，界面按 UTC 显示。到点会阻止普通用户操作、关闭相关长连接并立即发起停机。
          {expiryIso === null ? '' : `当前选择：${formatUtc(expiryIso)}`}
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
