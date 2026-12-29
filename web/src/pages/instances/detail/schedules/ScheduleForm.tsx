import { backupModeLabel, backupOptions } from '../saves/model';
import {
  Button,
  Checkbox,
  DatePicker,
  Input,
  InputNumber,
  Radio,
  RadioGroup,
  Select,
} from '@douyinfe/semi-ui';
import { IconChevronDown, IconChevronUp, IconDelete, IconPlus } from '@douyinfe/semi-icons';
import { dateFromPicker } from '../../../../lib/format';
import { useMinecraftTheme } from '../../../../components/minecraftTheme/MinecraftThemeContext';
import {
  COMMON_TIME_ZONES,
  MAX_SCHEDULE_ACTIONS,
  SCHEDULE_ACTION_TYPES,
  WEEKDAY_VALUES,
  actionLabel,
  actionSupport,
  blankAction,
  dateFromString,
  defaultTimeZone,
  localDateString,
  rulePreviewText,
  unsupportedActionTypes,
  weekdayLabel,
  type ActionDraft,
  type RuleDraft,
  type ScheduleActionType,
  type ScheduleCapabilities,
  type ScheduleDraft,
  type TimerParts,
} from './model';
import styles from './schedules.module.css';

export interface ScheduleFormProps {
  edition?: 'java' | 'bedrock';
  draft: ScheduleDraft;
  onChange: (next: ScheduleDraft) => void;
  capabilities?: ScheduleCapabilities;
  /** 同一实例已有的任务名：用于同名提示，最终以服务端校验为准 */
  existing: Array<{ id: string; name: string }>;
  /** 编辑时的任务编号 */
  selfId?: string;
  /** 编辑前任务已有的动作类型：允许原样保留暂不支持的动作 */
  originalActionTypes: ScheduleActionType[];
  /** 已提交过一次之后的字段错误；未提交时为空对象 */
  errors: Record<string, string>;
  /** 已存在但节点不支持的动作，保存仍允许，由执行结果说明 */
  warnings: string[];
  maxActive: number;
  maxSteps: number;
  /** 当前实例未结束任务数 */
  count: number;
  disabled: boolean;
}

const ACTION_HINTS: Record<ScheduleActionType, string> = {
  delay: '到点后再继续下一步；等待期间释放资源，派发前会重新核对权限、实例状态与运行代次。',
  command: '仅发送给正在运行的实例：PTY 与 Docker 走终端输入，普通进程需要先在编辑实例里开启受管 stdin。',
  stop: '按正常停机处理（已填停止命令则发送，否则提交节点停止）；结果以原运行代次的回执为准。',
  start: '仅在已核实停止时启动实例，使用已保存的配置。',
  restart: '先正常停止并核实原代次退出，再按已保存配置启动；已停止时直接开启。',
  backup: '备份成功后自动回收超过上限的最早备份，含手动备份。导入和切换保护不参与。',
  kill: '强制结束原运行代次，可能丢失未保存的游戏进度；要求节点插件支持运行中直接终止。',
};

const RULE_KINDS: Array<{ value: RuleDraft['kind']; label: string }> = [
  { value: 'interval', label: '固定间隔' },
  { value: 'weekly', label: '每周' },
  { value: 'date', label: '指定日期' },
  { value: 'cron', label: 'Cron' },
];

function timeZoneOptions(current: string): Array<{ value: string; label: string }> {
  const fallback = defaultTimeZone();
  const values = [current.trim(), fallback, ...COMMON_TIME_ZONES].filter((value) => value !== '');
  const unique = [...new Set(values)];
  return unique.map((value) => ({
    value,
    label: value === fallback ? `${value}（北京时间）` : value,
  }));
}

/** 字段级错误：只在提交过一次之后展示，输入时随草稿更新 */
function FieldError({ id, message }: { id: string; message?: string }) {
  if (message === undefined) {
    return null;
  }
  return (
    <p className={styles.fieldError} id={id} role="alert">
      {message}
    </p>
  );
}

interface TimeFieldsProps {
  value: TimerParts;
  disabled: boolean;
  onChange: (next: TimerParts) => void;
  idPrefix: string;
  /** 与执行时刻字段绑定的错误 */
  error?: string;
  errorId: string;
}

/** 时刻三输入：精确到秒；不用 TimePicker 是为了让「秒」显式且可校验 */
function TimeFields({ value, disabled, onChange, idPrefix, error, errorId }: TimeFieldsProps) {
  const patch = (next: Partial<TimerParts>) => onChange({ ...value, ...next });
  const numberFrom = (input: number | string, fallback: number): number => {
    if (typeof input === 'number' && Number.isFinite(input)) {
      return Math.trunc(input);
    }
    if (typeof input === 'string' && input.trim() !== '') {
      const parsed = Number(input);
      if (Number.isFinite(parsed)) {
        return Math.trunc(parsed);
      }
    }
    return fallback;
  };
  return (
    <>
      <div className={styles.timeRow}>
        <InputNumber
          id={`${idPrefix}-hour`}
          value={value.hour}
          disabled={disabled}
          min={0}
          max={23}
          precision={0}
          innerButtons
          suffix="时"
          aria-label="执行时刻的时（0–23）"
          style={{ width: 104 }}
          validateStatus={error === undefined ? 'default' : 'error'}
          onChange={(next) => patch({ hour: numberFrom(next, value.hour) })}
        />
        <InputNumber
          id={`${idPrefix}-minute`}
          value={value.minute}
          disabled={disabled}
          min={0}
          max={59}
          precision={0}
          innerButtons
          suffix="分"
          aria-label="执行时刻的分（0–59）"
          style={{ width: 104 }}
          validateStatus={error === undefined ? 'default' : 'error'}
          onChange={(next) => patch({ minute: numberFrom(next, value.minute) })}
        />
        <InputNumber
          id={`${idPrefix}-second`}
          value={value.second}
          disabled={disabled}
          min={0}
          max={59}
          precision={0}
          innerButtons
          suffix="秒"
          aria-label="执行时刻的秒（0–59）"
          style={{ width: 104 }}
          validateStatus={error === undefined ? 'default' : 'error'}
          onChange={(next) => patch({ second: numberFrom(next, value.second) })}
        />
      </div>
      <FieldError id={errorId} message={error} />
    </>
  );
}

/**
 * 定时任务规则与动作表单：纯受控、不发请求。
 * 只显示当前触发方式需要的字段；节点不支持的动作在新建时可选项里禁用并给出原因。
 */
export function ScheduleForm({
  edition,
  draft,
  onChange,
  capabilities,
  existing,
  selfId,
  originalActionTypes,
  errors,
  warnings,
  maxActive,
  maxSteps,
  count,
  disabled,
}: ScheduleFormProps) {
  const mc = useMinecraftTheme();
  const genericBackup = edition === undefined;
  const rule = draft.rule;
  const stepLimit = Math.min(maxSteps > 0 ? maxSteps : MAX_SCHEDULE_ACTIONS, MAX_SCHEDULE_ACTIONS);
  const nameError = errors.name;
  const unsupported = unsupportedActionTypes(capabilities);
  const allUnknown = unsupported.length > 0 && unsupported.every((item) => item.unknown);
  const allowedBackupModes = backupOptions(
    edition,
    capabilities?.actions?.backup?.allowedModes,
  );
  const backupHint = genericBackup
    ? '通用目录备份只生成可下载的 ZIP，不提供原位恢复和运行中热备；成功后按上限回收较早备份。'
    : ACTION_HINTS.backup;
  const duplicate = (() => {
    const name = draft.name.trim();
    if (name === '') {
      return undefined;
    }
    return existing.some((item) => item.id !== selfId && item.name.trim() === name)
      ? '本实例已有同名任务；未结束任务名必须唯一。'
      : undefined;
  })();

  const patchRule = (patch: Partial<RuleDraft>) => onChange({ ...draft, rule: { ...rule, ...patch } });
  const patchActions = (actions: ActionDraft[]) => onChange({ ...draft, actions });

  const setAction = (index: number, next: ActionDraft) => {
    const actions = [...draft.actions];
    actions[index] = next;
    patchActions(actions);
  };

  const moveAction = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= draft.actions.length) {
      return;
    }
    const actions = [...draft.actions];
    const [item] = actions.splice(index, 1);
    actions.splice(target, 0, item);
    patchActions(actions);
  };

  const addAction = () => {
    if (draft.actions.length >= stepLimit) {
      return;
    }
    patchActions([...draft.actions, blankAction(capabilities)]);
  };

  const removeAction = (index: number) => {
    patchActions(draft.actions.filter((_, item) => item !== index));
  };

  return (
    <div>
      <div className={styles.formSection}>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="schedule-name">
            任务名称
          </label>
          <Input
            id="schedule-name"
            value={draft.name}
            disabled={disabled}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            placeholder="例如：每日重启"
            aria-invalid={nameError !== undefined || duplicate !== undefined}
            aria-describedby="schedule-name-help"
            validateStatus={nameError !== undefined || duplicate !== undefined ? 'error' : 'default'}
            onChange={(value) => onChange({ ...draft, name: value })}
          />
          <p className={styles.fieldHint} id="schedule-name-help">
            必填，且在本实例未结束的任务中唯一。
          </p>
          <FieldError id="schedule-name-error" message={nameError ?? duplicate} />
        </div>
      </div>

      <div className={styles.formSection}>
        <div className={styles.formSectionHead}>
          <h3 className={styles.formSectionTitle}>触发方式</h3>
          <p className={styles.formSectionHint}>
            保存后由面板按时区计算触发点；同一时点的任务按稳定顺序认领。
          </p>
        </div>
        <RadioGroup
          type="button"
          aria-label="触发方式"
          name="schedule-rule-kind"
          disabled={disabled}
          value={rule.kind}
          onChange={(event) => patchRule({ kind: event.target.value as RuleDraft['kind'] })}
        >
          {RULE_KINDS.map((item) => (
            <Radio key={item.value} value={item.value}>
              {item.label}
            </Radio>
          ))}
        </RadioGroup>

        {rule.kind === 'interval' ? (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>执行间隔</span>
            <div className={styles.timeRow}>
              <InputNumber
                id="schedule-interval-hours"
                value={rule.hours}
                disabled={disabled}
                min={0}
                precision={0}
                innerButtons
                suffix="时"
                aria-label="间隔的小时"
                style={{ width: 104 }}
                validateStatus={errors.interval === undefined ? 'default' : 'error'}
                onChange={(next) =>
                  patchRule({ hours: typeof next === 'number' && Number.isFinite(next) ? Math.trunc(next) : 0 })
                }
              />
              <InputNumber
                id="schedule-interval-minutes"
                value={rule.minutes}
                disabled={disabled}
                min={0}
                max={59}
                precision={0}
                innerButtons
                suffix="分"
                aria-label="间隔的分钟（0–59）"
                style={{ width: 104 }}
                validateStatus={errors.interval === undefined ? 'default' : 'error'}
                onChange={(next) =>
                  patchRule({ minutes: typeof next === 'number' && Number.isFinite(next) ? Math.trunc(next) : 0 })
                }
              />
              <InputNumber
                id="schedule-interval-seconds"
                value={rule.seconds}
                disabled={disabled}
                min={0}
                max={59}
                precision={0}
                innerButtons
                suffix="秒"
                aria-label="间隔的秒（0–59）"
                style={{ width: 104 }}
                validateStatus={errors.interval === undefined ? 'default' : 'error'}
                onChange={(next) =>
                  patchRule({ seconds: typeof next === 'number' && Number.isFinite(next) ? Math.trunc(next) : 0 })
                }
              />
            </div>
            <p className={styles.fieldHint}>
              时、分、秒合成整数秒，最短 3 秒。保存生效后先等一个完整间隔再首次执行，之后沿原时间序列计算。
            </p>
            <FieldError id="schedule-interval-error" message={errors.interval} />
          </div>
        ) : null}

        {rule.kind === 'weekly' ? (
          <>
            <div className={styles.field}>
              <span className={styles.fieldLabel}>星期</span>
              <div className={styles.weekdayRow} role="group" aria-label="每周执行的星期">
                {WEEKDAY_VALUES.map((value) => (
                  <Checkbox
                    key={value}
                    checked={rule.weekdays.includes(value)}
                    disabled={disabled}
                    onChange={(event) => {
                      const checked = event.target.checked === true;
                      const next = checked
                        ? [...rule.weekdays.filter((item) => item !== value), value]
                        : rule.weekdays.filter((item) => item !== value);
                      patchRule({ weekdays: next });
                    }}
                  >
                    {weekdayLabel(value)}
                  </Checkbox>
                ))}
              </div>
              <p className={styles.fieldHint}>可多选；七个都选中即每天执行。</p>
              <FieldError id="schedule-weekdays-error" message={errors.weekdays} />
            </div>
            <div className={styles.field}>
              <span className={styles.fieldLabel}>执行时刻（精确到秒）</span>
              <TimeFields
                idPrefix="schedule-weekly"
                value={rule.time}
                disabled={disabled}
                error={errors.time}
                errorId="schedule-weekly-time-error"
                onChange={(time) => patchRule({ time })}
              />
            </div>
          </>
        ) : null}

        {rule.kind === 'date' ? (
          <>
            <div className={styles.field}>
              <span className={styles.fieldLabel}>重复方式</span>
              <RadioGroup
                aria-label="日期规则重复方式"
                name="schedule-date-mode"
                disabled={disabled}
                value={rule.dateMode}
                onChange={(event) => patchRule({ dateMode: event.target.value as RuleDraft['dateMode'] })}
              >
                <Radio value="once">仅一次</Radio>
                <Radio value="annual">每年</Radio>
              </RadioGroup>
              <p className={styles.fieldHint}>
                「仅一次」保存完整的年月日与时刻，过去时刻会被拒绝；「每年」只保存月、日与时刻，
                2 月 29 日只在闰年执行。
              </p>
            </div>

            {rule.dateMode === 'once' ? (
              <div className={styles.field}>
                <span className={styles.fieldLabel} id="schedule-date-label">
                  执行日期
                </span>
                <DatePicker
                  type="date"
                  format="yyyy-MM-dd"
                  dropdownClassName={mc.active ? mc.datePickerClass : undefined}
                  disabled={disabled}
                  placeholder="选择执行日期"
                  style={{ width: 220 }}
                  aria-labelledby="schedule-date-label"
                  value={dateFromString(rule.date)}
                  validateStatus={errors.date === undefined ? 'default' : 'error'}
                  onChange={(value) => {
                    const picked = dateFromPicker(value);
                    patchRule({ date: picked === undefined ? '' : localDateString(picked) });
                  }}
                />
                <p className={styles.fieldHint}>日期按下面选择的时区解释，与浏览器所在时区可以不同。</p>
                <FieldError id="schedule-date-error" message={errors.date} />
              </div>
            ) : (
              <div className={styles.field}>
                <span className={styles.fieldLabel}>月与日</span>
                <div className={styles.inlineRow}>
                  <InputNumber
                    id="schedule-annual-month"
                    value={rule.month}
                    disabled={disabled}
                    min={1}
                    max={12}
                    precision={0}
                    innerButtons
                    suffix="月"
                    aria-label="每年的月份（1–12）"
                    style={{ width: 128 }}
                    validateStatus={errors.monthDay === undefined ? 'default' : 'error'}
                    onChange={(next) =>
                      patchRule({ month: typeof next === 'number' && Number.isFinite(next) ? Math.trunc(next) : 1 })
                    }
                  />
                  <InputNumber
                    id="schedule-annual-day"
                    value={rule.day}
                    disabled={disabled}
                    min={1}
                    max={31}
                    precision={0}
                    innerButtons
                    suffix="日"
                    aria-label="每年的日期（1–31）"
                    style={{ width: 128 }}
                    validateStatus={errors.monthDay === undefined ? 'default' : 'error'}
                    onChange={(next) =>
                      patchRule({ day: typeof next === 'number' && Number.isFinite(next) ? Math.trunc(next) : 1 })
                    }
                  />
                </div>
                <FieldError id="schedule-annual-error" message={errors.monthDay} />
              </div>
            )}

            <div className={styles.field}>
              <span className={styles.fieldLabel}>执行时刻（精确到秒）</span>
              <TimeFields
                idPrefix="schedule-date-time"
                value={rule.time}
                disabled={disabled}
                error={errors.time}
                errorId="schedule-date-time-error"
                onChange={(time) => patchRule({ time })}
              />
            </div>
          </>
        ) : null}

        {rule.kind === 'cron' ? (
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="schedule-cron">
              Cron 表达式
            </label>
            <Input
              id="schedule-cron"
              value={rule.expression}
              disabled={disabled}
              autoComplete="off"
              spellCheck={false}
              className={styles.mono}
              placeholder="*/5 * * * *"
              aria-invalid={errors.expression !== undefined}
              aria-describedby="schedule-cron-help"
              validateStatus={errors.expression === undefined ? 'default' : 'error'}
              onChange={(value) => patchRule({ expression: value })}
            />
            <p className={styles.fieldHint} id="schedule-cron-help">
              支持五个或六个字段：五字段从第 0 秒计算；六字段的秒位不能写通配 *；
              服务端会拒绝算不出下一时点的表达式。
            </p>
            <FieldError id="schedule-cron-error" message={errors.expression} />
          </div>
        ) : null}

        <p className={styles.rulePreview} aria-live="polite">
          当前规则：{rulePreviewText(rule)}
        </p>
      </div>

      <div className={styles.formSection}>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="schedule-timezone">
            时区
          </label>
          <div className={styles.zoneRow}>
            <Select
              id="schedule-timezone"
              dropdownClassName={mc.active ? mc.dropdownClass : undefined}
              value={rule.timeZone}
              disabled={disabled}
              filter
              allowCreate
              showClear
              placeholder="选择或输入 IANA 时区"
              style={{ width: 300, maxWidth: '100%' }}
              optionList={timeZoneOptions(rule.timeZone)}
              emptyContent="没有匹配的常用时区；继续输入完整 IANA 名称即可"
              validateStatus={errors.timeZone === undefined ? 'default' : 'error'}
              onChange={(next) => patchRule({ timeZone: String(next ?? '').trim() })}
            />
          </div>
          <p className={styles.fieldHint}>
            新规则默认使用 Asia/Shanghai（北京时间），也可手动选择其它 IANA 时区。日历与 Cron 规则都按所选时区计算，服务端保存对应的 UTC 触发点；
            夏令时跳过的时刻不补执行，重复的时刻只取较早一次。
          </p>
          <FieldError id="schedule-timezone-error" message={errors.timeZone} />
        </div>

        <div className={styles.field}>
          <span className={styles.fieldLabel}>执行次数</span>
          <div className={styles.inlineRow}>
            <Checkbox
              checked={draft.unlimited}
              disabled={disabled}
              onChange={(event) => onChange({ ...draft, unlimited: event.target.checked === true })}
            >
              不限次数
            </Checkbox>
            <InputNumber
              id="schedule-remaining"
              value={draft.unlimited ? undefined : draft.remainingRuns}
              disabled={disabled || draft.unlimited}
              min={1}
              precision={0}
              innerButtons
              suffix="次"
              aria-label="剩余执行次数"
              placeholder="正整数"
              style={{ width: 148 }}
              validateStatus={errors.remainingRuns === undefined ? 'default' : 'error'}
              onChange={(next) =>
                onChange({
                  ...draft,
                  remainingRuns: typeof next === 'number' && Number.isFinite(next) ? Math.trunc(next) : undefined,
                })
              }
            />
          </div>
          <p className={styles.fieldHint}>
            一轮实际开始执行就消耗一次（动作失败或因运行状态跳过也算）。次数用尽后任务停止排程并保留最近结果。
          </p>
          <FieldError id="schedule-remaining-error" message={errors.remainingRuns} />
        </div>
      </div>

      <div className={styles.formSection}>
        <div className={styles.formSectionHead}>
          <h3 className={styles.formSectionTitle}>动作（按下列顺序执行）</h3>
          <p className={styles.formSectionHint}>
            1–{stepLimit} 步；前一步拿到所需回执后继续，明确失败会停止后续动作。
          </p>
        </div>

        {unsupported.length === 0 ? null : (
          <p className={styles.fieldHint}>
            {allUnknown
              ? '没有取得节点动作能力：无法确认任何动作可执行，请刷新或更新节点插件后再保存。'
              : `当前节点不支持这些动作，新建时不可选：${unsupported
                  .map((item) => `${actionLabel(item.type, genericBackup)}（${item.reason}）`)
                  .join('；')}。`}
          </p>
        )}

        {warnings.map((warning) => (
          <p className={styles.warnBox} key={warning} role="status">
            {warning}
          </p>
        ))}

        <div className={styles.actionsEditor} role="group" aria-label="动作序列">
          {draft.actions.map((action, index) => {
            const support = actionSupport(capabilities, action.type);
            const canKeepType = support.state === 'supported' || originalActionTypes.includes(action.type);
            const typeError = errors[`action.${index}.type`];
            const delayError = errors[`action.${index}.delay`];
            const textError = errors[`action.${index}.text`];
            const modeError = errors[`action.${index}.mode`];
            const selectedMode = action.mode ?? 'stopped';
            const backupModeOptionList = allowedBackupModes.some((item) => item.value === selectedMode)
              ? allowedBackupModes
              : [
                  ...allowedBackupModes,
                  {
                    value: selectedMode,
                    label: `${backupModeLabel(selectedMode)}（当前节点未允许）`,
                    disabled: true,
                  },
                ];
            return (
              <div className={styles.actionRow} key={`action-${index}`}>
                <span className={styles.actionIndex} aria-hidden="true">
                  {index + 1}
                </span>
                <div className={styles.actionBody}>
                  <Select
                    className={styles.actionTypeSelect}
                    dropdownClassName={mc.active ? mc.dropdownClass : undefined}
                    value={action.type}
                    disabled={disabled}
                    aria-label={`第 ${index + 1} 个动作的类型`}
                    optionList={SCHEDULE_ACTION_TYPES.map((item) => {
                      const itemSupport = actionSupport(capabilities, item);
                      const usable =
                        itemSupport.state === 'supported' ||
                        originalActionTypes.includes(item) ||
                        item === action.type;
                      return {
                        value: item,
                        label: usable
                          ? actionLabel(item, genericBackup)
                          : `${actionLabel(item, genericBackup)}（节点不支持）`,
                        disabled: !usable,
                      };
                    })}
                    validateStatus={typeError === undefined ? 'default' : 'error'}
                    onChange={(next) => {
                      const nextType = next as ScheduleActionType;
                      if (nextType === action.type) {
                        return;
                      }
                      setAction(index, { type: nextType, text: '', delayMs: undefined });
                    }}
                  />

                  {action.type === 'backup' && (
                    <>
                      <Select
                        className={styles.actionParam}
                        dropdownClassName={mc.active ? mc.dropdownClass : undefined}
                        aria-label="备份方式"
                        disabled={disabled}
                        optionList={backupModeOptionList}
                        value={selectedMode}
                        validateStatus={modeError === undefined ? 'default' : 'error'}
                        onChange={(value) =>
                          setAction(index, { ...action, mode: value as typeof action.mode })
                        }
                      />
                      {modeError === undefined ? null : (
                        <p
                          className={styles.actionErrorRow}
                          id={`schedule-action-${index}-mode-error`}
                          role="alert"
                        >
                          {modeError}
                        </p>
                      )}
                    </>
                  )}
                  {action.type === 'delay' ? (
                    <InputNumber
                      className={styles.actionParam}
                      value={action.delayMs}
                      disabled={disabled}
                      min={0}
                      precision={0}
                      innerButtons
                      suffix="毫秒"
                      aria-label={`第 ${index + 1} 个动作的延迟毫秒`}
                      placeholder="例如 5000"
                      validateStatus={delayError === undefined ? 'default' : 'error'}
                      onChange={(next) =>
                        setAction(index, {
                          ...action,
                          delayMs: typeof next === 'number' && Number.isFinite(next) ? Math.trunc(next) : undefined,
                        })
                      }
                    />
                  ) : null}

                  {action.type === 'command' ? (
                    <Input
                      className={styles.actionParam}
                      value={action.text}
                      disabled={disabled}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="提交一行作为终端输入，例如 stop"
                      aria-label={`第 ${index + 1} 个动作的命令文本`}
                      validateStatus={textError === undefined ? 'default' : 'error'}
                      onChange={(value) => setAction(index, { ...action, text: value })}
                    />
                  ) : null}

                  <div className={styles.actionRowButtons}>
                    <Button
                      theme="borderless"
                      size="small"
                      disabled={disabled || index === 0}
                      icon={<IconChevronUp />}
                      aria-label={`第 ${index + 1} 个动作上移`}
                      onClick={() => moveAction(index, -1)}
                    />
                    <Button
                      theme="borderless"
                      size="small"
                      disabled={disabled || index === draft.actions.length - 1}
                      icon={<IconChevronDown />}
                      aria-label={`第 ${index + 1} 个动作下移`}
                      onClick={() => moveAction(index, 1)}
                    />
                    <Button
                      theme="borderless"
                      type="danger"
                      size="small"
                      disabled={disabled}
                      icon={<IconDelete />}
                      aria-label={`删除第 ${index + 1} 个动作`}
                      onClick={() => removeAction(index)}
                    />
                  </div>

                  {support.state === 'supported' ? null : (
                    <p className={styles.actionErrorRow}>
                      {support.state === 'unknown'
                        ? '没有取得节点动作能力，无法确认该动作可执行；保存后以执行结果为准。'
                        : canKeepType
                          ? `当前节点不支持这个动作：${support.reason ?? '原因未给出'}；仍可保存，执行时会按结果记录。`
                          : `节点不支持这个动作：${support.reason ?? '原因未给出'}`}
                    </p>
                  )}
                  {typeError === undefined ? null : <p className={styles.actionErrorRow}>{typeError}</p>}
                  {delayError === undefined ? null : <p className={styles.actionErrorRow}>{delayError}</p>}
                  {textError === undefined ? null : <p className={styles.actionErrorRow}>{textError}</p>}
                  <p className={styles.actionHint}>
                    {action.type === 'backup' ? backupHint : ACTION_HINTS[action.type]}
                  </p>
                  {action.type === 'backup' && selectedMode === 'stopAndResume' ? (
                    <p className={styles.actionHint}>
                      复开风险：会先正常停服，备份完成后尝试复开；打包期间服务不可用，
                      失败或结果不明时实例可能保持停服，需要手动核对并启动。
                    </p>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

        <FieldError id="schedule-actions-error" message={errors.actions} />
        <div className={styles.addRow}>
          <Button
            icon={<IconPlus />}
            disabled={disabled || draft.actions.length >= stepLimit}
            onClick={addAction}
          >
            添加动作
          </Button>
          <p className={styles.fieldHint}>
            {draft.actions.length >= stepLimit
              ? `已达上限 ${stepLimit} 步；如需调整请先删除一步。`
              : `还可以添加 ${stepLimit - draft.actions.length} 步。`}
          </p>
        </div>
      </div>

      <p className={styles.fieldHint}>
        本实例未结束的定时任务 {count}/{maxActive} 个；新建与保存都按提交时的实例版本与任务版本校验，
        冲突时保留当前输入并提示回列表刷新。
      </p>
    </div>
  );
}
