/**
 * 定时任务的纯逻辑：规则与表单互相映射、时区换算、动作能力判定、请求体与状态文案。
 * 与 power.ts 同一口径：不 import 任何模块，`node --test` 直接按 ESM 加载做回归。
 * 契约以 docs/development.md 本轮任务区为准：
 * - 规则判别值只认 interval / weekly / once / annual / cron；
 * - weekly 的 weekdays 采用周日=0 … 周六=6；
 * - 时间戳是 RFC 3339，次数 null 表示不限，动作 1–10 步按数组顺序执行。
 */

export type ScheduleRuleType = 'interval' | 'weekly' | 'once' | 'annual' | 'cron';

export interface IntervalRule {
  type: 'interval';
  timeZone: string;
  intervalSeconds: number;
}

export interface WeeklyRule {
  type: 'weekly';
  timeZone: string;
  /** 0=周日 … 6=周六 */
  weekdays: number[];
  /** HH:mm:ss */
  time: string;
}

export interface OnceRule {
  type: 'once';
  timeZone: string;
  /** YYYY-MM-DD */
  date: string;
  /** HH:mm:ss */
  time: string;
}

export interface AnnualRule {
  type: 'annual';
  timeZone: string;
  /** 1–12 */
  month: number;
  /** 1–31，2 月允许 29（只在闰年执行） */
  day: number;
  /** HH:mm:ss */
  time: string;
}

export interface CronRule {
  type: 'cron';
  timeZone: string;
  expression: string;
}

export type ScheduleRule = IntervalRule | WeeklyRule | OnceRule | AnnualRule | CronRule;

export type ScheduleActionType = 'delay' | 'command' | 'stop' | 'start' | 'restart' | 'kill' | 'backup';

export interface DelayAction {
  type: 'delay';
  /** 非负整数毫秒 */
  delayMs: number;
}

export interface CommandAction {
  type: 'command';
  text: string;
}

export interface SimpleAction {
  type: 'stop' | 'start' | 'restart' | 'kill';
}

export type BackupMode = 'stopped' | 'stopAndResume' | 'javaBestEffort';
export type ScheduleAction = { type: 'backup'; mode?: BackupMode } | DelayAction | CommandAction | SimpleAction;

export interface ActionCapability {
  supported: boolean;
  reason?: string;
  /** 后端声明当前可用的备份方式；缺省时兼容旧后端按 edition 判断 */
  allowedModes?: BackupMode[];
}

export interface ScheduleCapabilities {
  actions?: Partial<Record<ScheduleActionType, ActionCapability>>;
}

export type ScheduleStatus = 'active' | 'paused' | 'exhausted' | string;

export interface ScheduleStep {
  index?: number;
  type: ScheduleActionType | string;
  status: string;
  message?: string;
  requestId?: string;
  taskId?: string;
  operationId?: string;
  saveId?: string;
  saveOperationId?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface ScheduleRun {
  id?: string;
  status: string;
  /** 计划触发点（UTC RFC 3339）；后端字段名未在契约中固定，缺哪个就依次退到下一个 */
  scheduledAt?: string;
  startedAt?: string;
  finishedAt?: string;
  message?: string;
  steps?: ScheduleStep[];
}

/** 列表里随任务返回的最近一次执行摘要 */
export type ScheduleRunSummary = ScheduleRun;

export interface Schedule {
  id: string;
  instanceId?: string;
  version: number;
  name: string;
  rule: ScheduleRule;
  /** null 表示不限次数 */
  remainingRuns: number | null;
  actions: ScheduleAction[];
  status: ScheduleStatus;
  pauseReason?: string;
  /** RFC 3339；null 表示没有下一时点 */
  nextRunAt?: string | null;
  lastRun?: ScheduleRunSummary | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface ScheduleList {
  instanceId?: string;
  maxActive?: number;
  maxSteps?: number;
  capabilities?: ScheduleCapabilities;
  schedules?: Schedule[];
}

/** GET .../schedules/{id}/runs 的形状；后端回显任务编号用于核对 */
export interface ScheduleRuns {
  scheduleId?: string;
  runs?: ScheduleRun[];
}

export interface SchedulePayload {
  name: string;
  rule: ScheduleRule;
  remainingRuns: number | null;
  actions: ScheduleAction[];
}

export interface CreateSchedulePayload extends SchedulePayload {
  requestId: string;
}

export interface UpdateSchedulePayload extends SchedulePayload {
  version: number;
}

export interface TimerParts {
  hour: number;
  minute: number;
  second: number;
}

/** 界面上的四个页签；「指定日期」再分仅一次与每年 */
export type RuleKind = 'interval' | 'weekly' | 'date' | 'cron';
export type DateMode = 'once' | 'annual';

export interface RuleDraft {
  kind: RuleKind;
  /** 仅 kind === 'date' 时有效 */
  dateMode: DateMode;
  timeZone: string;
  /** 固定间隔，合成秒后最短 3 秒 */
  hours: number;
  minutes: number;
  seconds: number;
  /** 每周，0=周日 … 6=周六 */
  weekdays: number[];
  /** 指定日期「仅一次」，YYYY-MM-DD */
  date: string;
  /** 指定日期「每年」 */
  month: number;
  day: number;
  /** 每周 / 仅一次 / 每年 的时刻 */
  time: TimerParts;
  /** Cron 原文 */
  expression: string;
}

export interface ActionDraft {
  mode?: BackupMode;
  type: ScheduleActionType;
  /** 延迟动作的毫秒数；未填为 undefined，不用 0 冒充 */
  delayMs?: number;
  /** 命令动作文本 */
  text: string;
}

export interface ScheduleDraft {
  name: string;
  rule: RuleDraft;
  /** true 表示不限次数（remainingRuns 为 null） */
  unlimited: boolean;
  remainingRuns?: number;
  actions: ActionDraft[];
}

export const SCHEDULE_ACTION_TYPES: ScheduleActionType[] = ['delay', 'command', 'stop', 'start', 'restart', 'kill', 'backup'];

/** 界面上按周一到周日展示；值仍是后端口径（周日=0） */
export const WEEKDAY_VALUES: number[] = [1, 2, 3, 4, 5, 6, 0];

export const MIN_INTERVAL_SECONDS = 3;
export const MAX_SCHEDULE_ACTIONS = 10;
export const FALLBACK_MAX_ACTIVE = 8;
export const FALLBACK_MAX_STEPS = 10;

/** 常用 IANA 时区候选；仍可搜索并手填其他合法时区 */
export const COMMON_TIME_ZONES: string[] = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Singapore',
  'Asia/Kolkata',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Europe/Moscow',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Sao_Paulo',
  'Australia/Sydney',
  'Pacific/Auckland',
];

const WEEKDAY_LABELS: Record<number, string> = {
  0: '周日',
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
};

const ACTION_LABELS: Record<ScheduleActionType, string> = {
  delay: '延迟',
  command: '发送命令',
  stop: '停止实例',
  start: '开启实例',
  restart: '重启实例',
  kill: '终止实例',
  backup: '备份存档',
};

const STATUS_LABELS: Record<string, string> = {
  pending: '等待开始',
  running: '执行中',
  waiting: '等待中',
  needsReview: '待核查',
  completed: '已完成',
  failed: '失败',
  skipped: '已跳过',
};

export interface ToneMeta {
  label: string;
  /** 与 Semi Tag 同名颜色；未知状态一律灰色 */
  tone: 'green' | 'amber' | 'red' | 'grey';
}

export interface ActionSupport {
  state: 'supported' | 'unsupported' | 'unknown';
  reason?: string;
}

export function weekdayLabel(value: number): string {
  return WEEKDAY_LABELS[value] ?? `星期${value}`;
}

export function actionLabel(type: string, genericBackup = false): string {
  if (type === 'backup' && genericBackup) {
    return '备份游戏';
  }
  return ACTION_LABELS[type as ScheduleActionType] ?? type;
}

export function timeText(parts: TimerParts): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
}

/** 「HH:mm:ss」转三段时间；非法或缺失返回 null，不用 0 冒充 */
export function parseTimeText(text: string | undefined): TimerParts | null {
  if (typeof text !== 'string') {
    return null;
  }
  const match = /^(\d{2}):(\d{2}):(\d{2})$/.exec(text.trim());
  if (match === null) {
    return null;
  }
  const parts: TimerParts = { hour: Number(match[1]), minute: Number(match[2]), second: Number(match[3]) };
  if (!isValidTimeParts(parts)) {
    return null;
  }
  return parts;
}

export function isValidTimeParts(parts: TimerParts): boolean {
  return (
    isInt(parts.hour) && parts.hour >= 0 && parts.hour <= 23 &&
    isInt(parts.minute) && parts.minute >= 0 && parts.minute <= 59 &&
    isInt(parts.second) && parts.second >= 0 && parts.second <= 59
  );
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

export function daysInMonth(month: number, year?: number): number {
  const leapYear = year === undefined || !isInt(year) ? 2000 : year;
  const isLeap = (leapYear % 4 === 0 && leapYear % 100 !== 0) || leapYear % 400 === 0;
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      // 每年规则允许 2 月 29 日：只在闰年执行，这里按闰年校验
      return isLeap ? 29 : 28;
    default:
      return 0;
  }
}

export function isValidDateString(text: string | undefined): boolean {
  if (typeof text !== 'string') {
    return false;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  return day <= daysInMonth(month, year);
}

/** 本地日历日期转 YYYY-MM-DD；用本地年月日，避免 toISOString 把日期推前/推后一天 */
export function localDateString(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** YYYY-MM-DD 转成本地 noon 的 Date，避开部分地区午夜夏令时切换造成的跳变 */
export function dateFromString(text: string | undefined): Date | undefined {
  if (!isValidDateString(text)) {
    return undefined;
  }
  const [year, month, day] = (text as string).split('-').map((item) => Number(item));
  const date = new Date(year, month - 1, day, 12, 0, 0, 0);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export function isValidTimeZone(timeZone: string | undefined): boolean {
  if (typeof timeZone !== 'string' || timeZone.trim() === '') {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

/** 新规则默认使用中国标准时间；仍可在表单中手动选择其它 IANA 时区 */
export function defaultTimeZone(): string {
  return 'Asia/Shanghai';
}

export interface ZoneWallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** 某一时刻在指定时区的墙上时间；时区非法返回 null */
export function zoneNowParts(timeZone: string, nowMs: number): ZoneWallClock | null {
  if (!isValidTimeZone(timeZone)) {
    return null;
  }
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(new Date(nowMs));
    const pick = (type: string): number => {
      const found = parts.find((part) => part.type === type);
      return found === undefined ? Number.NaN : Number(found.value);
    };
    const result: ZoneWallClock = {
      year: pick('year'),
      month: pick('month'),
      day: pick('day'),
      hour: pick('hour'),
      minute: pick('minute'),
      second: pick('second'),
    };
    if (Object.values(result).some((value) => !Number.isFinite(value))) {
      return null;
    }
    // 少数运行环境在 h23 下给出 24 时，归到 0 时同一天
    if (result.hour === 24) {
      result.hour = 0;
    }
    return result;
  } catch {
    return null;
  }
}

/** RFC 3339 时刻按指定时区显示为 YYYY-MM-DD HH:mm:ss */
export function formatInTimeZone(value: string | undefined | null, timeZone: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    return '';
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return value;
  }
  const wall = zoneNowParts(timeZone, parsed);
  if (wall === null) {
    return value;
  }
  const pad = (item: number): string => String(item).padStart(2, '0');
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)} ${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}`;
}

/** 指定时区下的墙上时刻是否已经过去；时区不可信时返回 null（不据此拦截提交） */
export function isPastWallClock(
  date: string,
  time: TimerParts,
  timeZone: string,
  nowMs: number,
): boolean | null {
  const now = zoneNowParts(timeZone, nowMs);
  if (now === null || !isValidDateString(date) || !isValidTimeParts(time)) {
    return null;
  }
  const pad = (value: number): string => String(value).padStart(2, '0');
  const candidate = `${date}T${pad(time.hour)}:${pad(time.minute)}:${pad(time.second)}`;
  const current = `${now.year}-${pad(now.month)}-${pad(now.day)}T${pad(now.hour)}:${pad(now.minute)}:${pad(now.second)}`;
  return candidate < current;
}

/** 固定间隔合计秒；时分秒非法返回 null */
export function intervalTotalSeconds(draft: Pick<RuleDraft, 'hours' | 'minutes' | 'seconds'>): number | null {
  if (!isInt(draft.hours) || draft.hours < 0) {
    return null;
  }
  if (!isInt(draft.minutes) || draft.minutes < 0 || draft.minutes > 59) {
    return null;
  }
  if (!isInt(draft.seconds) || draft.seconds < 0 || draft.seconds > 59) {
    return null;
  }
  const total = draft.hours * 3600 + draft.minutes * 60 + draft.seconds;
  return Number.isSafeInteger(total) ? total : null;
}

export function splitSeconds(total: number): { hours: number; minutes: number; seconds: number } {
  if (!isInt(total) || total < 0) {
    return { hours: 0, minutes: 0, seconds: 0 };
  }
  return {
    hours: Math.floor(total / 3600),
    minutes: Math.floor((total % 3600) / 60),
    seconds: total % 60,
  };
}

/** 秒数转中文时长：1 小时 5 分 30 秒 */
export function durationText(totalSeconds: number): string {
  if (!isInt(totalSeconds) || totalSeconds < 0) {
    return '—';
  }
  const { hours, minutes, seconds } = splitSeconds(totalSeconds);
  const parts: string[] = [];
  if (hours > 0) {
    parts.push(`${hours} 小时`);
  }
  if (minutes > 0) {
    parts.push(`${minutes} 分`);
  }
  if (seconds > 0 || parts.length === 0) {
    parts.push(`${seconds} 秒`);
  }
  return parts.join(' ');
}

/** 毫秒转中文时长：1500 → 1.5 秒，800 → 800 毫秒；旧数据缺 delayMs 时按 0 毫秒回显 */
export function delayText(delayMs: number | undefined | null): string {
  if (delayMs === undefined || delayMs === null) {
    return '0 毫秒';
  }
  if (!isInt(delayMs) || delayMs < 0) {
    return '—';
  }
  if (delayMs < 1000) {
    return `${delayMs} 毫秒`;
  }
  const seconds = delayMs / 1000;
  const rounded = Math.round(seconds * 1000) / 1000;
  return `${rounded} 秒`;
}

export function ruleTypeOf(rule: RuleDraft): ScheduleRuleType {
  if (rule.kind === 'date') {
    return rule.dateMode === 'annual' ? 'annual' : 'once';
  }
  return rule.kind;
}

/** 表单草稿转提交规则；调用前必须先通过 validateScheduleDraft */
export function ruleFromDraft(draft: RuleDraft): ScheduleRule {
  const timeZone = draft.timeZone.trim();
  const type = ruleTypeOf(draft);
  if (type === 'interval') {
    return {
      type: 'interval',
      timeZone,
      intervalSeconds: intervalTotalSeconds(draft) ?? 0,
    };
  }
  if (type === 'weekly') {
    return {
      type: 'weekly',
      timeZone,
      weekdays: [...draft.weekdays].sort((left, right) => weekdayRank(left) - weekdayRank(right)),
      time: timeText(draft.time),
    };
  }
  if (type === 'once') {
    return { type: 'once', timeZone, date: draft.date.trim(), time: timeText(draft.time) };
  }
  if (type === 'annual') {
    return { type: 'annual', timeZone, month: draft.month, day: draft.day, time: timeText(draft.time) };
  }
  return { type: 'cron', timeZone, expression: draft.expression.trim() };
}

/** 按界面展示顺序（周一 → 周日）排列星期，周日最后 */
export function weekdayRank(value: number): number {
  return value === 0 ? 7 : value;
}

export function emptyRuleDraft(timeZone: string = defaultTimeZone()): RuleDraft {
  return {
    kind: 'interval',
    dateMode: 'once',
    timeZone,
    hours: 0,
    minutes: 10,
    seconds: 0,
    weekdays: [1],
    date: '',
    month: 1,
    day: 1,
    time: { hour: 9, minute: 0, second: 0 },
    expression: '*/5 * * * *',
  };
}

/** 已有规则回填表单；未知类型退回固定间隔，但保留时区 */
export function draftFromRule(rule: ScheduleRule | undefined): RuleDraft {
  const timeZone = typeof rule?.timeZone === 'string' && rule.timeZone.trim() !== ''
    ? rule.timeZone
    : defaultTimeZone();
  const draft = emptyRuleDraft(timeZone);
  if (rule === undefined) {
    return draft;
  }
  switch (rule.type) {
    case 'interval': {
      const split = splitSeconds(rule.intervalSeconds);
      return { ...draft, kind: 'interval', hours: split.hours, minutes: split.minutes, seconds: split.seconds };
    }
    case 'weekly':
      return {
        ...draft,
        kind: 'weekly',
        weekdays: Array.isArray(rule.weekdays) ? [...rule.weekdays] : [],
        time: parseTimeText(rule.time) ?? draft.time,
      };
    case 'once':
      return {
        ...draft,
        kind: 'date',
        dateMode: 'once',
        date: rule.date,
        time: parseTimeText(rule.time) ?? draft.time,
      };
    case 'annual':
      return {
        ...draft,
        kind: 'date',
        dateMode: 'annual',
        month: rule.month,
        day: rule.day,
        time: parseTimeText(rule.time) ?? draft.time,
      };
    case 'cron':
      return { ...draft, kind: 'cron', expression: rule.expression };
    default:
      return draft;
  }
}

export function draftFromSchedule(schedule: Schedule): ScheduleDraft {
  return {
    name: schedule.name,
    rule: draftFromRule(schedule.rule),
    unlimited: schedule.remainingRuns === null || schedule.remainingRuns === undefined,
    remainingRuns: schedule.remainingRuns ?? undefined,
    actions: Array.isArray(schedule.actions) ? schedule.actions.map(actionDraftFromAction) : [],
  };
}

export function actionDraftFromAction(action: ScheduleAction): ActionDraft {
  if (action.type === 'delay') {
    // 服务端零延迟会显式返回 0；旧数据漏字段时按 0 回显，避免编辑时把这一步做成空值
    const delayMs =
      typeof action.delayMs === 'number' && Number.isSafeInteger(action.delayMs) && action.delayMs >= 0
        ? action.delayMs
        : 0;
    return { type: 'delay', delayMs, text: '' };
  }
  if (action.type === 'command') {
    return { type: 'command', text: action.text, delayMs: undefined };
  }
  if (action.type === 'backup') return { ...action, text: '' };
  return { type: action.type, text: '' };
}

export function actionFromDraft(draft: ActionDraft): ScheduleAction {
  if (draft.type === 'delay') {
    return { type: 'delay', delayMs: draft.delayMs ?? 0 };
  }
  if (draft.type === 'command') {
    return { type: 'command', text: draft.text };
  }
  if (draft.type === 'backup') return { type: 'backup', mode: draft.mode ?? 'stopped' };
  return { type: draft.type };
}

/** 新建动作的默认类型：取第一个可用动作，避免默认落在当前节点不支持的动作上 */
export function defaultActionType(capabilities: ScheduleCapabilities | undefined): ScheduleActionType {
  for (const type of SCHEDULE_ACTION_TYPES) {
    if (actionSupport(capabilities, type).state === 'supported') {
      return type;
    }
  }
  return 'delay';
}

export function blankAction(capabilities: ScheduleCapabilities | undefined): ActionDraft {
  return { type: defaultActionType(capabilities), text: '', delayMs: undefined };
}

/** 动作能力：后端没给能力表时按「未知」处理，不冒充可执行 */
export function actionSupport(
  capabilities: ScheduleCapabilities | undefined,
  type: ScheduleActionType,
): ActionSupport {
  const actions = capabilities?.actions;
  if (actions === undefined || actions === null) {
    return { state: 'unknown', reason: '节点没有返回动作能力表' };
  }
  const entry = actions[type];
  if (entry === undefined || entry === null) {
    return { state: 'unsupported', reason: '节点没有声明该动作' };
  }
  if (entry.supported === true) {
    return { state: 'supported' };
  }
  return {
    state: 'unsupported',
    reason: typeof entry.reason === 'string' && entry.reason.trim() !== '' ? entry.reason.trim() : '节点声明该动作不可用',
  };
}

/** 列表顶部提示用：逐项列出不可用动作与原因（能力未知时列出全部并标明未知） */
export function unsupportedActionTypes(
  capabilities: ScheduleCapabilities | undefined,
): Array<{ type: ScheduleActionType; reason: string; unknown: boolean }> {
  const result: Array<{ type: ScheduleActionType; reason: string; unknown: boolean }> = [];
  for (const type of SCHEDULE_ACTION_TYPES) {
    const support = actionSupport(capabilities, type);
    if (support.state !== 'supported') {
      result.push({
        type,
        reason: support.reason ?? '节点声明该动作不可用',
        unknown: support.state === 'unknown',
      });
    }
  }
  return result;
}

function truncate(text: string, max: number): string {
  const value = text.trim();
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

export function actionSummary(action: ScheduleAction, genericBackup = false): string {
  if (action.type === 'delay') {
    return `延迟 ${delayText(action.delayMs)}`;
  }
  if (action.type === 'command') {
    return `发送命令「${truncate(action.text, 40)}」`;
  }
  if (action.type === 'backup') {
    return `${actionLabel(action.type, genericBackup)} · ${
      { stopped: '仅停服', stopAndResume: '正常停服并自动复开', javaBestEffort: '运行中热备，可能不一致'}[
        action.mode ?? 'stopped'
      ]
    }`;
  }
  return actionLabel(action.type, genericBackup);
}

function weekdayListText(weekdays: number[]): string {
  const unique = [...new Set(weekdays)].filter((value) => WEEKDAY_LABELS[value] !== undefined);
  const sorted = unique.sort((left, right) => weekdayRank(left) - weekdayRank(right));
  if (sorted.length === 0) {
    return '未选择星期';
  }
  if (sorted.length === 7) {
    return '每天';
  }
  return sorted.map((value) => weekdayLabel(value)).join('、');
}

/** 规则摘要（不含时区，便于表单预览与列表中分两行展示） */
export function ruleSummary(rule: ScheduleRule | undefined): string {
  if (rule === undefined || rule === null) {
    return '未知触发规则';
  }
  switch (rule.type) {
    case 'interval':
      return `每 ${durationText(rule.intervalSeconds)}`;
    case 'weekly': {
      const days = weekdayListText(rule.weekdays);
      return days === '每天' ? `每天 ${rule.time}` : `每${days} ${rule.time}`;
    }
    case 'once':
      return `仅在 ${rule.date} ${rule.time}`;
    case 'annual':
      return `每年 ${rule.month} 月 ${rule.day} 日 ${rule.time}`;
    case 'cron':
      return `Cron ${rule.expression}`;
    default:
      return typeof (rule as { type?: string }).type === 'string'
        ? `未知触发规则（${(rule as { type: string }).type}）`
        : '未知触发规则';
  }
}

export function ruleWithZone(rule: ScheduleRule | undefined): string {
  const zone = typeof rule?.timeZone === 'string' && rule.timeZone.trim() !== '' ? rule.timeZone.trim() : '未知时区';
  return `${ruleSummary(rule)} · ${zone}`;
}

/** 表单里的规则预览：字段未填完整时说明缺什么，不编造一条看似有效的规则 */
export function rulePreviewText(rule: RuleDraft): string {
  const type = ruleTypeOf(rule);
  const zone = rule.timeZone.trim();
  const suffix = zone === '' ? '' : ` · ${zone}`;
  if (type === 'interval') {
    const total = intervalTotalSeconds(rule);
    if (total === null) {
      return '间隔未填写完整';
    }
    return `每 ${durationText(total)}${suffix}`;
  }
  if (type === 'weekly') {
    if (rule.weekdays.length === 0 || !isValidTimeParts(rule.time)) {
      return '每周规则未填写完整';
    }
  }
  if (type === 'once') {
    if (!isValidDateString(rule.date) || !isValidTimeParts(rule.time)) {
      return '日期规则未填写完整';
    }
  }
  if (type === 'annual') {
    if (!isInt(rule.month) || !isInt(rule.day) || !isValidTimeParts(rule.time)) {
      return '每年规则未填写完整';
    }
  }
  if (type === 'cron' && rule.expression.trim() === '') {
    return 'Cron 表达式未填写';
  }
  return `${ruleSummary(ruleFromDraft(rule))}${suffix}`;
}

export interface ScheduleStatusMeta extends ToneMeta {
  /** 状态码原样保留，便于排查未识别值 */
  status: string;
}

export function scheduleStatusMeta(status: string | undefined): ScheduleStatusMeta {
  const raw = typeof status === 'string' ? status : '';
  switch (raw) {
    case 'active':
      return { status: raw, label: '已启用', tone: 'green' };
    case 'paused':
      return { status: raw, label: '已暂停', tone: 'amber' };
    case 'exhausted':
      return { status: raw, label: '已用尽', tone: 'grey' };
    default:
      return { status: raw, label: raw === '' ? '状态未知' : raw, tone: 'grey' };
  }
}

export function runStatusMeta(status: string | undefined): ToneMeta {
  const raw = typeof status === 'string' ? status : '';
  const label = STATUS_LABELS[raw] ?? (raw === '' ? '状态未知' : raw);
  switch (raw) {
    case 'completed':
      return { label, tone: 'green' };
    case 'running':
    case 'waiting':
    case 'needsReview':
      return { label, tone: 'amber' };
    case 'failed':
      return { label, tone: 'red' };
    default:
      return { label, tone: 'grey' };
  }
}

export function remainingRunsText(remainingRuns: number | null | undefined, status?: string): string {
  if (status === 'exhausted') {
    return '已用尽';
  }
  if (remainingRuns === null || remainingRuns === undefined) {
    return '不限次数';
  }
  if (!isInt(remainingRuns) || remainingRuns < 0) {
    return '次数未知';
  }
  return remainingRuns === 0 ? '已无剩余次数' : `剩余 ${remainingRuns} 次`;
}

/** 下次执行：按规则时区展示；已用尽或没有下一时点时说明原因，不显示假时间 */
export function nextRunText(schedule: Schedule): string {
  if (schedule.status === 'exhausted') {
    return '已用尽，不再执行';
  }
  if (typeof schedule.nextRunAt !== 'string' || schedule.nextRunAt.trim() === '') {
    return '没有下一时点';
  }
  const zone = typeof schedule.rule?.timeZone === 'string' ? schedule.rule.timeZone : 'UTC';
  const formatted = formatInTimeZone(schedule.nextRunAt, zone);
  return formatted === '' ? '没有下一时点' : `${formatted}（${zone}）`;
}

/** 执行记录里取一个可信时刻：结束 → 开始 → 计划触发点 */
export function pickRunTime(run: ScheduleRun | null | undefined): string {
  if (run === null || run === undefined) {
    return '';
  }
  for (const value of [run.finishedAt, run.startedAt, run.scheduledAt]) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  return '';
}

export interface RunPointText {
  text: string;
  /** 服务端合并跨度的跳过记录：显示「开始 ～ 结束」 */
  span: boolean;
}

/**
 * 执行记录的时刻文案。跳过记录（离线、实例忙碌、错过时点）由服务端保存，连续跳过可能合并成一段跨度，
 * 此时用计划时点与结束时刻显示为区间；其余状态仍按「结束 → 开始 → 计划」取单点。
 */
export function runPointText(run: ScheduleRun | null | undefined, timeZone: string): RunPointText {
  if (run === null || run === undefined) {
    return { text: '', span: false };
  }
  if (run.status === 'skipped') {
    const start = typeof run.scheduledAt === 'string' ? run.scheduledAt.trim() : '';
    const endCandidate = typeof run.finishedAt === 'string' && run.finishedAt.trim() !== ''
      ? run.finishedAt.trim()
      : typeof run.startedAt === 'string'
        ? run.startedAt.trim()
        : '';
    if (start !== '' && endCandidate !== '' && start !== endCandidate) {
      const from = formatInTimeZone(start, timeZone);
      const to = formatInTimeZone(endCandidate, timeZone);
      if (from !== '' && to !== '') {
        return { text: `${from} ～ ${to}`, span: true };
      }
    }
  }
  const point = pickRunTime(run);
  return { text: point === '' ? '' : formatInTimeZone(point, timeZone), span: false };
}

export interface LastRunMeta extends ToneMeta {
  time: string;
  message: string;
  has: boolean;
  /** 合并跨度的跳过记录：时刻是区间 */
  span: boolean;
}

/** 最近结果：没有记录时明说没有，不填「成功」；跳过记录可能是一段错过区间 */
export function lastRunMeta(schedule: Schedule): LastRunMeta {
  const run = schedule.lastRun ?? null;
  if (run === null || run === undefined) {
    return { has: false, label: '还没有执行记录', tone: 'grey', time: '', message: '', span: false };
  }
  const meta = runStatusMeta(run.status);
  const zone = typeof schedule.rule?.timeZone === 'string' ? schedule.rule.timeZone : 'UTC';
  const point = runPointText(run, zone);
  return {
    has: true,
    label: meta.label,
    tone: meta.tone,
    time: point.text,
    message: typeof run.message === 'string' ? run.message : '',
    span: point.span,
  };
}

/** 名称在本实例未结束任务中唯一；编辑时排除自己 */
export function duplicateNameError(
  name: string,
  schedules: Array<{ id: string; name: string }>,
  selfId?: string,
): string | undefined {
  const target = name.trim();
  if (target === '') {
    return undefined;
  }
  const found = schedules.some((item) => item.id !== selfId && item.name.trim() === target);
  return found ? '本实例已有同名任务；未结束任务名必须唯一。' : undefined;
}

export interface CreateGate {
  count: number;
  maxActive: number;
  capabilities: ScheduleCapabilities | undefined;
  expired: boolean;
  deleting: boolean;
}

/** 新建入口是否可用：给出具体原因，不只靠禁用 */
export function canCreateSchedule(gate: CreateGate): { allowed: boolean; reason?: string } {
  if (gate.deleting) {
    return { allowed: false, reason: '实例正在删除流程中，不能新建定时任务。' };
  }
  if (gate.expired) {
    return { allowed: false, reason: '实例已到期，不再派发新的定时任务；可以查看和删除已有任务。' };
  }
  if (gate.capabilities?.actions === undefined || gate.capabilities?.actions === null) {
    return { allowed: false, reason: '没有取得节点动作能力，无法确认任务可执行；请刷新或更新节点插件。' };
  }
  if (SCHEDULE_ACTION_TYPES.every((type) => actionSupport(gate.capabilities, type).state !== 'supported')) {
    return { allowed: false, reason: '当前节点没有声明可执行的定时动作。' };
  }
  const limit = isInt(gate.maxActive) && gate.maxActive > 0 ? gate.maxActive : FALLBACK_MAX_ACTIVE;
  if (gate.count >= limit) {
    return { allowed: false, reason: `本实例未结束的定时任务已达上限（${limit} 个）；请先删除不再使用的任务。` };
  }
  return { allowed: true };
}

export interface DraftContext {
  capabilities?: ScheduleCapabilities;
  /** 同一实例已有的任务名，用于同名检查 */
  schedules?: Array<{ id: string; name: string }>;
  /** 编辑时的任务编号 */
  selfId?: string;
  /** 编辑时已经存在的动作类型：允许原样保留这些暂不支持的动作 */
  originalActionTypes?: ScheduleActionType[];
  nowMs: number;
  expired: boolean;
  deleting: boolean;
  /** 通用实例的备份动作使用「备份游戏」文案；Minecraft 保持「备份存档」 */
  genericBackup?: boolean;
}

export interface DraftValidation {
  ok: boolean;
  /** 字段级错误：name / timeZone / interval / weekdays / time / date / monthDay / expression / remainingRuns / action.N.* */
  fields: Record<string, string>;
  /** 顶层阻断：能力未知、实例已到期或删除中 */
  blocked?: string;
  /** 已存在但节点不支持的动作提示（保存仍允许，交给执行结果说明） */
  warnings: string[];
}

function validateTimerParts(parts: TimerParts, fields: Record<string, string>, key: string): void {
  if (!isInt(parts.hour) || parts.hour < 0 || parts.hour > 23) {
    fields[key] = '时须为 0–23 的整数';
    return;
  }
  if (!isInt(parts.minute) || parts.minute < 0 || parts.minute > 59) {
    fields[key] = '分须为 0–59 的整数';
    return;
  }
  if (!isInt(parts.second) || parts.second < 0 || parts.second > 59) {
    fields[key] = '秒须为 0–59 的整数';
  }
}

function validateRule(rule: RuleDraft, nowMs: number): Record<string, string> {
  const fields: Record<string, string> = {};
  const zone = rule.timeZone.trim();
  if (zone === '') {
    fields.timeZone = '请选择或填写 IANA 时区，例如 Asia/Shanghai';
  } else if (!isValidTimeZone(zone)) {
    fields.timeZone = `「${zone}」不是有效的 IANA 时区`;
  }

  if (rule.kind === 'interval') {
    const total = intervalTotalSeconds(rule);
    if (total === null) {
      fields.interval = '间隔须由整数时、分、秒组成，分和秒为 0–59';
    } else if (total < MIN_INTERVAL_SECONDS) {
      fields.interval = `间隔最短 ${MIN_INTERVAL_SECONDS} 秒，当前为 ${total} 秒`;
    }
    return fields;
  }

  if (rule.kind === 'weekly') {
    const days = Array.isArray(rule.weekdays) ? [...new Set(rule.weekdays)] : [];
    if (days.length === 0) {
      fields.weekdays = '请至少选择一个星期';
    } else if (days.some((value) => !isInt(value) || value < 0 || value > 6)) {
      fields.weekdays = '星期取值须为 0（周日）到 6（周六）';
    }
    validateTimerParts(rule.time, fields, 'time');
    return fields;
  }

  if (rule.kind === 'date') {
    if (rule.dateMode === 'annual') {
      if (!isInt(rule.month) || rule.month < 1 || rule.month > 12) {
        fields.monthDay = '月份须为 1–12 的整数';
      } else if (!isInt(rule.day) || rule.day < 1 || rule.day > daysInMonth(rule.month)) {
        fields.monthDay = rule.month === 2
          ? '2 月的日期须为 1–29（29 日只在闰年执行）'
          : `${rule.month} 月的日期须为 1–${daysInMonth(rule.month)}`;
      }
    } else if (!isValidDateString(rule.date)) {
      fields.date = '请选择有效日期（YYYY-MM-DD）';
    }
    validateTimerParts(rule.time, fields, 'time');
    if (fields.date === undefined && rule.dateMode === 'once') {
      const past = isPastWallClock(rule.date.trim(), rule.time, zone, nowMs);
      if (past === true) {
        fields.date = '所选时刻已经过去；单次任务请选择将来的日期与时刻，或改用每年';
      }
    }
    return fields;
  }

  const expression = rule.expression.trim();
  if (expression === '') {
    fields.expression = '请填写 Cron 表达式';
  } else {
    const parts = expression.split(/\s+/);
    if (parts.length !== 5 && parts.length !== 6) {
      fields.expression = 'Cron 表达式应为 5 或 6 个字段';
    } else if (parts.length === 6 && parts[0] === '*') {
      fields.expression = '六字段表达式的秒位不能是 *（服务端不接受显式通配秒）';
    }
  }
  return fields;
}

/**
 * 提交前唯一校验入口：名称、规则、次数、动作逐项给中文原因。
 * 能力不足 / 实例已到期 / 删除中不给字段错误，而是 blocked，界面用常驻说明展示。
 */
export function validateScheduleDraft(draft: ScheduleDraft, context: DraftContext): DraftValidation {
  const fields: Record<string, string> = {};
  const warnings: string[] = [];
  let blocked: string | undefined;

  if (context.deleting) {
    blocked = '实例正在删除流程中，不能新建或修改定时任务。';
  } else if (context.expired) {
    blocked = '实例已到期，不再派发新的定时任务；可以查看和删除已有任务。';
  } else if (context.capabilities?.actions === undefined || context.capabilities?.actions === null) {
    blocked = '没有取得节点动作能力，无法确认任务可执行；请刷新或更新节点插件后再保存。';
  }

  const name = draft.name.trim();
  if (name === '') {
    fields.name = '请填写任务名称';
  } else {
    const duplicate = duplicateNameError(name, context.schedules ?? [], context.selfId);
    if (duplicate !== undefined) {
      fields.name = duplicate;
    }
  }

  Object.assign(fields, validateRule(draft.rule, context.nowMs));

  if (!draft.unlimited) {
    if (!isInt(draft.remainingRuns) || draft.remainingRuns < 1) {
      fields.remainingRuns = '执行次数须为正整数；不限次数请勾选「不限次数」';
    }
  }

  if (draft.actions.length === 0) {
    fields.actions = '至少需要 1 个动作';
  } else if (draft.actions.length > MAX_SCHEDULE_ACTIONS) {
    fields.actions = `每个任务最多 ${MAX_SCHEDULE_ACTIONS} 个动作，当前 ${draft.actions.length} 个`;
  }

  const originalTypes = context.originalActionTypes ?? [];
  draft.actions.forEach((action, index) => {
    const support = actionSupport(context.capabilities, action.type);
    if (support.state === 'unknown') {
      // 能力未知已经由 blocked 说明；这里不再逐个重复
    } else if (support.state === 'unsupported') {
      const keepable = originalTypes.includes(action.type);
      if (keepable) {
        warnings.push(`第 ${index + 1} 步「${actionLabel(action.type, context.genericBackup)}」当前节点不支持：${support.reason ?? '原因未给出'}；仍会保存，执行时会按结果说明。`);
      } else {
        fields[`action.${index}.type`] = `节点不支持「${actionLabel(action.type, context.genericBackup)}」：${support.reason ?? '原因未给出'}`;
      }
    }
    if (action.type === 'delay') {
      if (!isInt(action.delayMs) || (action.delayMs as number) < 0) {
        fields[`action.${index}.delay`] = '延迟须为非负整数毫秒';
      }
    } else if (action.type === 'command') {
      const text = action.text.trim();
      if (text === '') {
        fields[`action.${index}.text`] = '请填写要发送的命令';
      } else if (/[\r\n]/.test(action.text)) {
        fields[`action.${index}.text`] = '命令只支持单行，请去掉换行';
      }
    } else if (action.type === 'backup') {
      const allowed = context.capabilities?.actions?.backup?.allowedModes;
      const selected = action.mode ?? 'stopped';
      if (Array.isArray(allowed) && !allowed.includes(selected)) {
        fields[`action.${index}.mode`] = '当前节点不允许该备份方式，请选择可用方式';
      }
    }
  });

  return { ok: blocked === undefined && Object.keys(fields).length === 0, fields, blocked, warnings };
}

export function buildSchedulePayload(draft: ScheduleDraft): SchedulePayload {
  return {
    name: draft.name.trim(),
    rule: ruleFromDraft(draft.rule),
    remainingRuns: draft.unlimited ? null : (draft.remainingRuns ?? null),
    actions: draft.actions.map(actionFromDraft),
  };
}

export function buildCreateSchedulePayload(draft: ScheduleDraft, requestId: string): CreateSchedulePayload {
  return { requestId, ...buildSchedulePayload(draft) };
}

export function buildUpdateSchedulePayload(draft: ScheduleDraft, version: number): UpdateSchedulePayload {
  return { version, ...buildSchedulePayload(draft) };
}

/** DELETE 只需要版本；后端据此拒绝基于旧版本的删除 */
export function buildDeleteSchedulePayload(version: number): { version: number } {
  return { version };
}

/** 规则里出现的动作类型，按出现顺序去重 */
export function actionTypesOf(actions: ScheduleAction[]): ScheduleActionType[] {
  const result: ScheduleActionType[] = [];
  for (const action of actions) {
    if (!result.includes(action.type)) {
      result.push(action.type);
    }
  }
  return result;
}
