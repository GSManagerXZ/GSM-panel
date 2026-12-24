import { useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import {
  Button,
  Checkbox,
  Collapse,
  Empty,
  Input,
  InputNumber,
  Select,
  Switch,
  Tag,
  TextArea,
  Tooltip,
  Typography,
} from '@douyinfe/semi-ui';
import {
  IconChevronDown,
  IconChevronRight,
  IconSearch,
  IconUndo,
} from '@douyinfe/semi-icons';
import type { GameConfigDocumentNode, GamePresetField } from '../../../api/gamePresets';
import {
  countGroupChanges,
  documentRows,
  formatInputNumberChange,
  isSafeInputNumber,
  matchChangedPaths,
  matchDocumentPaths,
  type FieldRow,
} from './model';
import { useMinecraftTheme } from '../../../components/minecraftTheme/MinecraftThemeContext';
import styles from './gameConfigs.module.css';

export interface StructuredEditorProps {
  nodes: GameConfigDocumentNode[];
  fields?: GamePresetField[];
  /** 当前文件的解析格式（properties | line-kv | yaml | toml | json） */
  parser?: string;
  /** 未保存的改动：editId → 新值 */
  changed: Record<string, string | boolean | null>;
  /** 按 editId 的字段级错误 */
  errors: Record<string, string>;
  disabled: boolean;
  onChange: (
    editId: string,
    value: string | boolean | null,
    originalValue: string | boolean | null | undefined,
  ) => void;
  onRevert: (editId: string) => void;
}

function textValue(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  return typeof value === 'string' ? value : String(value);
}

function booleanValue(value: unknown): boolean {
  return value === true || value === 'true';
}

function isGroupNode(node: GameConfigDocumentNode): boolean {
  return Array.isArray(node.children) || node.type === 'object' || node.type === 'array';
}

function collectGroupPaths(nodes: GameConfigDocumentNode[], maxDepth?: number): string[] {
  const paths: string[] = [];
  const walk = (list: GameConfigDocumentNode[], depth: number): void => {
    for (const node of list) {
      if (isGroupNode(node)) {
        if (maxDepth === undefined || depth <= maxDepth) {
          paths.push(node.path);
        }
        if (Array.isArray(node.children) && node.children.length > 0) {
          walk(node.children, depth + 1);
        }
      }
    }
  };
  walk(nodes, 0);
  return paths;
}

/**
 * 配置文件结构化大表单：
 * - 字段说明作为主要显示，字段名称/路径作为次要显示；
 * - 值控件对齐 Semi Design 组件库（Switch / InputNumber / Select / Input / TextArea）；
 * - 标量字段按双列响应网格排布，嵌套对象与数组按折叠分组呈现；
 * - 仅修改后端标记了 editId 的标量，未标记片段以只读态展示。
 */
export function StructuredEditor({
  nodes,
  fields,
  parser,
  changed,
  errors,
  disabled,
  onChange,
  onRevert,
}: StructuredEditorProps) {
  const mc = useMinecraftTheme();
  const [query, setQuery] = useState('');
  const [changedOnly, setChangedOnly] = useState(false);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});

  const rows = useMemo(() => documentRows(nodes, fields, parser), [nodes, fields, parser]);
  const rowByPath = useMemo(() => {
    const map = new Map<string, FieldRow>();
    for (const row of rows) {
      if (!map.has(row.path)) {
        map.set(row.path, row);
      }
    }
    return map;
  }, [rows]);

  const scalarCount = useMemo(() => rows.filter((row) => !row.isGroup).length, [rows]);
  const editableCount = useMemo(() => rows.filter((row) => row.editable).length, [rows]);
  const allGroupPaths = useMemo(() => collectGroupPaths(nodes), [nodes]);
  const hasGroups = allGroupPaths.length > 0;
  const changeCount = Object.keys(changed).length;
  const activeChangedOnly = changedOnly && changeCount > 0;

  const queryPaths = useMemo(
    () => (query.trim() === '' ? undefined : matchDocumentPaths(nodes, fields, query)),
    [nodes, fields, query],
  );
  const changedPaths = useMemo(
    () => (activeChangedOnly ? matchChangedPaths(nodes, changed) : undefined),
    [activeChangedOnly, nodes, changed],
  );
  const visiblePaths = useMemo(() => {
    if (queryPaths === undefined && changedPaths === undefined) {
      return undefined;
    }
    if (queryPaths === undefined) {
      return changedPaths;
    }
    if (changedPaths === undefined) {
      return queryPaths;
    }
    const intersection = new Set<string>();
    for (const path of queryPaths) {
      if (changedPaths.has(path)) {
        intersection.add(path);
      }
    }
    return intersection;
  }, [queryPaths, changedPaths]);

  const filtering = visiblePaths !== undefined;
  const matchedScalarCount = useMemo(() => {
    if (visiblePaths === undefined) {
      return scalarCount;
    }
    return rows.filter((row) => !row.isGroup && visiblePaths.has(row.path)).length;
  }, [rows, scalarCount, visiblePaths]);

  const isExpanded = (path: string, depth: number): boolean => {
    if (filtering) {
      return true;
    }
    if (path in expandedOverrides) {
      return expandedOverrides[path];
    }
    const defaultDepth = allGroupPaths.length > 24 ? 1 : 2;
    return depth < defaultDepth;
  };

  const setAllGroups = (open: boolean) => {
    const next: Record<string, boolean> = {};
    for (const path of allGroupPaths) {
      next[path] = open;
    }
    setExpandedOverrides(next);
  };

  const renderControl = (node: GameConfigDocumentNode, row: FieldRow | undefined): ReactElement => {
    const editId = row?.editId ?? '';
    const current = editId !== '' && editId in changed ? changed[editId] : node.value;
    const accessibleLabel = row?.primaryText ?? (node.path === '' ? '配置值' : node.path);
    const invalid = editId !== '' && errors[editId] !== undefined;

    if (editId === '' || row === undefined || !row.editable) {
      const displayVal = node.type === 'null' ? 'null' : textValue(node.value);
      if (displayVal.includes('\n') || displayVal.length > 100) {
        return (
          <TextArea
            value={displayVal}
            disabled
            autosize={{ minRows: 2, maxRows: 6 }}
            aria-label={accessibleLabel}
          />
        );
      }
      return (
        <Input
          value={displayVal}
          disabled
          placeholder="空值"
          aria-label={accessibleLabel}
        />
      );
    }

    if (row.type === 'boolean') {
      // 键值文本格式（如 Properties）按布尔开关编辑，仍写回字符串 "true"/"false"
      const textNode = node.type !== 'boolean';
      const checked = booleanValue(current);
      return (
        <div className={styles.switchControl}>
          <Switch
            checked={checked}
            disabled={disabled}
            aria-label={accessibleLabel}
            onChange={(nextChecked) =>
              onChange(
                editId,
                textNode ? (nextChecked ? 'true' : 'false') : nextChecked,
                node.value,
              )
            }
          />
          <Typography.Text
            size="small"
            strong={checked}
            type={checked ? 'primary' : 'tertiary'}
          >
            {checked ? '已开启' : '已关闭'}
          </Typography.Text>
          <Typography.Text code size="small" type="tertiary">
            {checked ? 'true' : 'false'}
          </Typography.Text>
        </div>
      );
    }

    if (row.type === 'select') {
      const options = row.options ?? [];
      const text = textValue(current);
      const optionList = options.map((option) => ({ label: option, value: option }));
      if (text !== '' && !options.includes(text)) {
        optionList.unshift({ label: `${text}（当前值）`, value: text });
      }
      return (
        <Select
          value={text === '' ? undefined : text}
          disabled={disabled}
          aria-label={accessibleLabel}
          aria-invalid={invalid}
          validateStatus={invalid ? 'error' : 'default'}
          style={{ width: '100%' }}
          dropdownClassName={mc.active ? mc.dropdownClass : undefined}
          filter={optionList.length > 8}
          optionList={optionList}
          placeholder="请选择"
          onChange={(next) =>
            onChange(
              editId,
              typeof next === 'string' ? next : String(next ?? ''),
              node.value,
            )
          }
        />
      );
    }

    if (row.type === 'number') {
      const bounds =
        row.minimum === undefined && row.maximum === undefined
          ? ''
          : row.minimum !== undefined && row.maximum !== undefined
            ? `允许范围：${row.minimum} ~ ${row.maximum}`
            : row.minimum !== undefined
              ? `最小值：${row.minimum}`
              : `最大值：${row.maximum}`;
      const currentText = textValue(current);
      // 是否使用 InputNumber 按读取时的原值决定，避免清空或键入负号时切换控件导致失焦
      const useStepper = isSafeInputNumber(node.value);

      if (useStepper) {
        const origNumeric = Number(textValue(node.value));
        // 若文件原值已超出元数据上下界，不让 InputNumber 在首次挂载时悄悄改写显示值；保存校验仍按元数据把关
        const effectiveMin =
          row.minimum !== undefined && (!Number.isFinite(origNumeric) || origNumeric >= row.minimum)
            ? row.minimum
            : undefined;
        const effectiveMax =
          row.maximum !== undefined && (!Number.isFinite(origNumeric) || origNumeric <= row.maximum)
            ? row.maximum
            : undefined;
        return (
          <div className={styles.controlStack}>
            <InputNumber
              value={currentText === '' ? '' : currentText}
              disabled={disabled}
              innerButtons
              min={effectiveMin}
              max={effectiveMax}
              aria-label={accessibleLabel}
              aria-invalid={invalid}
              validateStatus={invalid ? 'error' : 'default'}
              placeholder={bounds === '' ? '请输入数值' : bounds}
              style={{ width: '100%' }}
              onChange={(next) =>
                onChange(editId, formatInputNumberChange(next, node.value, parser), node.value)
              }
            />
            {bounds === '' ? null : (
              <Typography.Text type="tertiary" size="small">
                {bounds}
              </Typography.Text>
            )}
          </div>
        );
      }

      return (
        <div className={styles.controlStack}>
          <Input
            value={currentText}
            disabled={disabled}
            spellCheck={false}
            aria-label={accessibleLabel}
            aria-invalid={invalid}
            validateStatus={invalid ? 'error' : 'default'}
            placeholder={bounds === '' ? '十进制数字，例如 25565' : bounds}
            onChange={(next) => onChange(editId, next, node.value)}
          />
          <Typography.Text type="tertiary" size="small">
            {bounds === '' ? '按十进制文本保留完整数值精度' : `${bounds} · 按十进制文本保留完整精度`}
          </Typography.Text>
        </div>
      );
    }

    const text = textValue(current);
    const origText = textValue(node.value);
    const multiline = origText.includes('\n') || origText.length > 100 || text.includes('\n');
    if (multiline) {
      return (
        <TextArea
          value={text}
          disabled={disabled}
          autosize={{ minRows: 3, maxRows: 8 }}
          spellCheck={false}
          aria-label={accessibleLabel}
          aria-invalid={invalid}
          validateStatus={invalid ? 'error' : 'default'}
          placeholder="请输入内容"
          onChange={(next) => onChange(editId, next, node.value)}
        />
      );
    }
    return (
      <Input
        value={text}
        disabled={disabled}
        showClear={!disabled && text !== ''}
        spellCheck={false}
        aria-label={accessibleLabel}
        aria-invalid={invalid}
        validateStatus={invalid ? 'error' : 'default'}
        placeholder="留空或输入文本"
        onChange={(next) => onChange(editId, next, node.value)}
      />
    );
  };

  const renderScalarItem = (node: GameConfigDocumentNode, index: number): ReactElement => {
    const row = rowByPath.get(node.path);
    const primaryText = row?.primaryText ?? (node.path === '' ? '（根）' : node.path);
    const secondaryText = row?.secondaryText;
    const extraHelp = row?.extraHelp;
    const editId = row?.editId ?? '';
    const isChanged = editId !== '' && editId in changed;
    const error = editId === '' ? undefined : errors[editId];
    const current = editId !== '' && editId in changed ? changed[editId] : node.value;
    const text = textValue(current);
    const origText = textValue(node.value);
    const wide =
      row?.type !== 'boolean' &&
      row?.type !== 'number' &&
      row?.type !== 'select' &&
      (origText.includes('\n') || origText.length > 100 || text.includes('\n'));
    const isSwitch = row?.type === 'boolean' && row.editable;
    const key = `${editId || node.path}#${index}`;

    return (
      <div
        key={key}
        className={`${styles.formItem} ${wide ? styles.formItemWide : ''} ${isSwitch ? styles.formItemSwitch : ''} ${isChanged ? styles.formItemChanged : ''} ${error !== undefined ? styles.formItemError : ''}`}
      >
        <div className={styles.formItemHeader}>
          <div className={styles.formItemTitleBlock}>
            <span className={styles.formItemPrimary}>{primaryText}</span>
            <div className={styles.formItemSubRow}>
              {secondaryText === undefined ? null : (
                <code className={styles.formItemKey}>{secondaryText}</code>
              )}
              {row?.editable === false ? (
                <Tag size="small" type="ghost" color="grey">
                  只读
                </Tag>
              ) : null}
              {row?.known === false ? (
                <Tag size="small" type="ghost" color="grey">
                  未定义说明
                </Tag>
              ) : null}
            </div>
          </div>
          {isChanged ? (
            <div className={styles.formItemBadges}>
              <Tag size="small" type="light" color="amber">
                已修改
              </Tag>
              <Tooltip content="还原此项修改" trigger="hover">
                <span>
                  <Button
                    size="small"
                    theme="borderless"
                    type="tertiary"
                    icon={<IconUndo />}
                    disabled={disabled}
                    aria-label={`还原「${primaryText}」`}
                    onClick={() => onRevert(editId)}
                  />
                </span>
              </Tooltip>
            </div>
          ) : null}
        </div>

        <div className={styles.formItemControl}>
          {renderControl(node, row)}
          {extraHelp === undefined ? null : (
            <Typography.Text type="tertiary" size="small" className={styles.formItemExtra}>
              {extraHelp}
            </Typography.Text>
          )}
          {error === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
    );
  };

  /**
   * 混合列表渲染：连续的标量项排入同一响应双列网格，
   * 遇到对象/数组分组时自然起一行展示，保持大表单节奏整齐。
   */
  const renderNodeList = (list: GameConfigDocumentNode[], depth: number): ReactElement[] => {
    const filtered = list.filter((node) => visiblePaths === undefined || visiblePaths.has(node.path));
    const blocks: ReactElement[] = [];
    let scalarBuffer: Array<{ node: GameConfigDocumentNode; index: number }> = [];
    let groupBuffer: Array<{ node: GameConfigDocumentNode; index: number }> = [];

    const flushScalars = (cursor: number) => {
      if (scalarBuffer.length === 0) {
        return;
      }
      blocks.push(
        <div className={styles.formGrid} key={`grid-${depth}-${cursor}`}>
          {scalarBuffer.map(({ node, index }) => renderScalarItem(node, index))}
        </div>,
      );
      scalarBuffer = [];
    };

    const flushTopGroups = (cursor: number) => {
      if (groupBuffer.length === 0) {
        return;
      }
      if (depth === 0) {
        const activeKeys = groupBuffer
          .filter(({ node }) => isExpanded(node.path, depth))
          .map(({ node }) => node.path);
        const batchPaths = groupBuffer.map(({ node }) => node.path);
        blocks.push(
          <Collapse
            key={`collapse-${depth}-${cursor}`}
            className={styles.sectionCollapse}
            motion={false}
            activeKey={activeKeys}
            onChange={(nextKeys) => {
              if (filtering) {
                return;
              }
              const nextSet = new Set(
                Array.isArray(nextKeys) ? nextKeys : nextKeys === undefined ? [] : [nextKeys],
              );
              setExpandedOverrides((previous) => {
                const updated = { ...previous };
                for (const path of batchPaths) {
                  updated[path] = nextSet.has(path);
                }
                return updated;
              });
            }}
          >
            {groupBuffer.map(({ node }) => {
              const row = rowByPath.get(node.path);
              const primaryText = row?.primaryText ?? (node.path === '' ? '（根）' : node.path);
              const secondaryText = row?.secondaryText;
              const children = node.children ?? [];
              const modifiedInGroup = countGroupChanges(node, changed);
              return (
                <Collapse.Panel
                  key={node.path}
                  itemKey={node.path}
                  header={
                    <div className={styles.sectionHeader}>
                      <div className={styles.sectionTitleBlock}>
                        <span className={styles.sectionPrimary}>{primaryText}</span>
                        {secondaryText === undefined ? null : (
                          <code className={styles.sectionKey}>{secondaryText}</code>
                        )}
                      </div>
                      <div className={styles.sectionMeta}>
                        {modifiedInGroup > 0 ? (
                          <Tag size="small" type="light" color="amber">
                            已修改 {modifiedInGroup} 项
                          </Tag>
                        ) : null}
                        <Tag size="small" type="ghost" color="grey">
                          {children.length} 项
                        </Tag>
                      </div>
                    </div>
                  }
                >
                  {row?.extraHelp === undefined ? null : (
                    <Typography.Paragraph type="tertiary" size="small" className={styles.sectionHelp}>
                      {row.extraHelp}
                    </Typography.Paragraph>
                  )}
                  <div className={styles.sectionContent}>
                    {children.length === 0 ? (
                      <Typography.Text type="tertiary" size="small">
                        此分组内暂无配置项。
                      </Typography.Text>
                    ) : (
                      renderNodeList(children, depth + 1)
                    )}
                  </div>
                </Collapse.Panel>
              );
            })}
          </Collapse>,
        );
      } else {
        for (const { node, index } of groupBuffer) {
          const row = rowByPath.get(node.path);
          const primaryText = row?.primaryText ?? (node.path === '' ? '（根）' : node.path);
          const secondaryText = row?.secondaryText;
          const children = node.children ?? [];
          const expanded = isExpanded(node.path, depth);
          const modifiedInGroup = countGroupChanges(node, changed);
          const bodyId = `game-config-subgroup-${depth}-${index}`;
          blocks.push(
            <section className={styles.subGroup} key={`${node.path}#${index}`}>
              <button
                type="button"
                className={styles.subGroupToggle}
                aria-expanded={expanded}
                aria-controls={bodyId}
                onClick={() => {
                  if (filtering) {
                    return;
                  }
                  setExpandedOverrides((previous) => ({
                    ...previous,
                    [node.path]: !isExpanded(node.path, depth),
                  }));
                }}
              >
                <span className={styles.subGroupArrow} aria-hidden="true">
                  {expanded ? <IconChevronDown size="small" /> : <IconChevronRight size="small" />}
                </span>
                <span className={styles.subGroupTitleBlock}>
                  <span className={styles.subGroupPrimary}>{primaryText}</span>
                  {secondaryText === undefined ? null : (
                    <code className={styles.formItemKey}>{secondaryText}</code>
                  )}
                </span>
                <span className={styles.sectionMeta}>
                  {modifiedInGroup > 0 ? (
                    <Tag size="small" type="light" color="amber">
                      已修改 {modifiedInGroup} 项
                    </Tag>
                  ) : null}
                  <Tag size="small" type="ghost" color="grey">
                    {children.length} 项
                  </Tag>
                </span>
              </button>
              {expanded ? (
                <div className={styles.subGroupBody} id={bodyId}>
                  {row?.extraHelp === undefined ? null : (
                    <Typography.Paragraph type="tertiary" size="small" className={styles.sectionHelp}>
                      {row.extraHelp}
                    </Typography.Paragraph>
                  )}
                  {children.length === 0 ? (
                    <Typography.Text type="tertiary" size="small">
                      此分组内暂无配置项。
                    </Typography.Text>
                  ) : (
                    renderNodeList(children, depth + 1)
                  )}
                </div>
              ) : null}
            </section>,
          );
        }
      }
      groupBuffer = [];
    };

    filtered.forEach((node, index) => {
      if (isGroupNode(node)) {
        flushScalars(index);
        groupBuffer.push({ node, index });
      } else {
        flushTopGroups(index);
        scalarBuffer.push({ node, index });
      }
    });
    flushScalars(filtered.length);
    flushTopGroups(filtered.length);
    return blocks;
  };

  return (
    <div className={styles.structuredForm}>
      <div className={styles.formToolbar}>
        <div className={styles.formToolbarLeft}>
          <Input
            prefix={<IconSearch />}
            showClear
            value={query}
            onChange={setQuery}
            placeholder="搜索字段说明或字段名称…"
            aria-label="搜索配置字段"
            className={styles.formSearchInput}
          />
          {changeCount > 0 ? (
            <Checkbox
              checked={activeChangedOnly}
              onChange={(event) => setChangedOnly(event.target.checked === true)}
            >
              仅看已修改（{changeCount}）
            </Checkbox>
          ) : null}
        </div>
        <div className={styles.formToolbarRight}>
          <Typography.Text type="tertiary" size="small">
            {filtering
              ? `匹配 ${matchedScalarCount} / ${scalarCount} 项配置`
              : `共 ${scalarCount} 项配置${editableCount < scalarCount ? `（${editableCount} 项可编辑）` : ''}`}
          </Typography.Text>
          {hasGroups && !filtering ? (
            <div className={styles.groupBatchButtons}>
              <Button size="small" theme="borderless" onClick={() => setAllGroups(true)}>
                展开全部
              </Button>
              <Button size="small" theme="borderless" onClick={() => setAllGroups(false)}>
                折叠全部
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      {nodes.length === 0 ? (
        <Empty
          className={styles.emptyBlock}
          title="这份文件没有可展示的结构化配置项"
          description="可切换到「原始文本」查看或编辑；面板需手动创建缺失文件或补写默认值。"
        />
      ) : filtering && matchedScalarCount === 0 ? (
        <Empty
          className={styles.emptyBlock}
          title="没有匹配的配置项"
          description="请尝试其他关键词，或清空筛选条件查看全部配置。"
        >
          <Button
            size="small"
            onClick={() => {
              setQuery('');
              setChangedOnly(false);
            }}
          >
            清空筛选
          </Button>
        </Empty>
      ) : (
        <div className={styles.formSections} role="region" aria-label="配置文件表单">
          {renderNodeList(nodes, 0)}
        </div>
      )}
    </div>
  );
}
