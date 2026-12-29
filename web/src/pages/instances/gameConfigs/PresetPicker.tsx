import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { Button, Select, Tag, Typography } from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import type { GamePreset, GamePresetSummary } from '../../../api/gamePresets';
import type { ResourcePhase } from '../../../hooks/useApiResource';
import { InlineNotice } from '../../../components/InlineNotice';
import { DocsGuideButton } from '../../../components/docsGuide/DocsGuideButton';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../components/minecraftTheme/MinecraftThemeContext';
import {
  duplicatePresetFilePaths,
  matchesPresetQuery,
  parserLabel,
  presetBackupDirectories,
  presetBackupDirectoryCount,
  presetDocumentCount,
  presetLabel,
  presetSearchText,
  visiblePresets,
} from './model';
import styles from './gameConfigs.module.css';

export interface PresetPickerProps {
  /** 生成 label / help 的元素 ID 前缀，同一页面可出现多个选择器 */
  idPrefix: string;
  /** 当前预设 ID；空串表示通用（未选择预设） */
  value: string;
  onChange: (presetId: string) => void;
  presets: GamePreset[];
  phase: ResourcePhase;
  error?: string;
  onReload: () => void;
  /** 实例已绑定但可能已归档、已从可选项移除的预设摘要 */
  current?: GamePresetSummary;
  disabled?: boolean;
  /** 追加说明，例如编辑时「只改预设不会重启」 */
  hint?: string;
  /** 外部的字段级错误 */
  errorText?: string;
}

interface PresetOption {
  value: string;
  label: ReactNode;
  searchText: string;
}

function archivedSummary(value: GamePresetSummary): GamePreset {
  return {
    id: value.id,
    source: value.source,
    typeName: value.typeName,
    displayName: value.displayName,
    version: value.version ?? '',
    ...(value.archived === undefined ? {} : { archived: value.archived }),
    files: [],
  };
}

function optionLabel(preset: GamePreset): ReactNode {
  const local = preset.source === 'local';
  const files = presetDocumentCount(preset);
  const backups = presetBackupDirectoryCount(preset);
  return (
    <span className={styles.presetOption}>
      <span className={styles.presetOptionTitle}>
        <span className={styles.presetOptionName}>{presetLabel(preset)}</span>
        {local ? (
          <Tag size="small" type="light" color="blue">
            本地
          </Tag>
        ) : null}
        {preset.archived === true ? (
          <Tag size="small" type="light" color="grey">
            已归档
          </Tag>
        ) : null}
      </span>
      <span className={styles.presetOptionMeta}>
        {preset.typeName === preset.displayName || preset.typeName === ''
          ? `${files} 个配置文件${backups > 0 ? ` · ${backups} 个备份目录` : ''}`
          : `${preset.typeName} · ${files} 个配置文件${backups > 0 ? ` · ${backups} 个备份目录` : ''}`}
        {preset.version.trim() === '' ? '' : ` · 定义 ${preset.version}`}
      </span>
    </span>
  );
}

/**
 * 可输入搜索的游戏/核心类型预设选择器：创建向导第 4 步与编辑实例共用。
 * 一个选项代表一个游戏/核心类型（可关联多份配置文件），搜索覆盖游戏名、核心类型、预设版本与配置文件名。
 * 预设不进入节点配置，也不改变运行方式；未选择时保持「通用」。
 */
export function PresetPicker({
  idPrefix,
  value,
  onChange,
  presets,
  phase,
  error,
  onReload,
  current,
  disabled,
  hint,
  errorText,
}: PresetPickerProps) {
  const labelId = `${idPrefix}-preset-label`;
  const helpId = `${idPrefix}-preset-help`;
  const errorId = `${idPrefix}-preset-error`;
  const mc = useMinecraftTheme();

  const options = useMemo<PresetOption[]>(() => {
    const list = visiblePresets(presets);
    const result: PresetOption[] = list.map((preset) => ({
      value: preset.id,
      label: optionLabel(preset),
      searchText: presetSearchText(preset),
    }));
    // 已归档或已不可选的既有绑定：仍要能显示当前值，不伪造文件清单
    if (value !== '' && current !== undefined && !result.some((item) => item.value === value)) {
      const fallback = archivedSummary(current);
      result.unshift({
        value: fallback.id,
        label: optionLabel(fallback),
        searchText: presetSearchText(fallback),
      });
    }
    return result;
  }, [presets, value, current]);

  const selected = useMemo(
    () => visiblePresets(presets).find((preset) => preset.id === value),
    [presets, value],
  );
  const selectedBackupDirectories = selected === undefined ? [] : presetBackupDirectories(selected);
  const duplicates = selected === undefined ? [] : duplicatePresetFilePaths(selected);
  const loading = phase === 'loading' && presets.length === 0;
  const selectedMissing = value !== '' && selected === undefined;

  return (
    <div
      className={joinClassNames(styles.presetField, mc.active && styles.mc)}
      role="group"
      aria-labelledby={labelId}
    >
      <span
        className={styles.fieldLabelText}
        id={labelId}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
      >
        <span>游戏预设（可选）</span>
        <DocsGuideButton articleId="game-config" variant="icon" tooltipZIndex={1100} />
      </span>
      <Select
        aria-labelledby={labelId}
        aria-describedby={errorText === undefined ? helpId : `${helpId} ${errorId}`}
        aria-invalid={errorText !== undefined}
        style={{ width: '100%' }}
        dropdownClassName={mc.active ? mc.dropdownClass : undefined}
        value={value === '' ? undefined : value}
        placeholder="通用（未选择游戏预设）"
        optionList={options}
        filter={(input, option) =>
          matchesPresetQuery((option as unknown as { searchText?: string }).searchText ?? '', input)
        }
        renderSelectedItem={(option: Record<string, unknown>) => {
          const picked = typeof option.value === 'string' ? option.value : '';
          const matched = visiblePresets(presets).find((item) => item.id === picked);
          if (matched !== undefined) {
            return presetLabel(matched);
          }
          return current === undefined ? picked : presetLabel(current);
        }}
        emptyContent="没有匹配的预设。可清空搜索改用「通用」；本地预设需先由超级管理通过 MCP 创建。"
        searchPosition="dropdown"
        maxHeight={320}
        showClear={!disabled}
        loading={loading}
        disabled={disabled}
        onChange={(next) => {
          const picked =
            typeof next === 'string' ? next : next === undefined || next === null ? '' : String(next);
          onChange(picked);
        }}
        onClear={() => onChange('')}
      />

      <p className={styles.presetHint} id={helpId}>
        默认「通用」，不按名称、镜像或启动命令猜游戏。预设只作为面板元数据保存，不改变运行方式、启动命令或节点配置；
        关联的配置文件在实例详情的「游戏配置」中查看和编辑；声明的备份目录在「游戏备份」中手动或定时备份。
        {hint === undefined ? '' : ` ${hint}`}
      </p>

      {errorText === undefined ? null : (
        <p className={styles.presetWarn} id={errorId} role="alert">
          {errorText}
        </p>
      )}

      {phase === 'error' ? (
        <InlineNotice
          type="danger"
          title="读取游戏预设失败"
          description={`${error ?? '后端没有给出原因'}；未读取成功时仍可选择「通用」，或重试读取。`}
        />
      ) : null}
      {phase === 'error' ? (
        <div>
          <Button size="small" icon={<IconRefresh />} onClick={onReload}>
            重新读取预设
          </Button>
        </div>
      ) : null}

      {selectedMissing ? (
        <InlineNotice
          type="warning"
          description={
            current === undefined
              ? `当前绑定的预设 ${value} 不在可选项里，也无法读取摘要；保存前请重新选择，避免绑定失效的预设标识。`
              : `当前绑定的预设已归档或不再出现在新选项中（${presetLabel(current)}）；已绑定实例仍按原定义解析，保存不会改动它，除非你重新选择。`
          }
        />
      ) : null}

      {selected === undefined ? null : (
        <div className={styles.presetFiles}>
          <div className={styles.presetFilesHead}>
            <Typography.Text strong>关联配置文件（{presetDocumentCount(selected)}）</Typography.Text>
            {(selected.files ?? []).length === 0 ? null : (
              <Typography.Text type="tertiary" size="small">
                相对实例工作目录
              </Typography.Text>
            )}
          </div>
          {(selected.files ?? []).length === 0 ? (
            <p className={styles.presetHint}>
              {selectedBackupDirectories.length > 0
                ? '该预设只声明了备份目录；仍可绑定，配置编辑请使用「文件管理」。'
                : '该预设没有声明配置文件或备份目录；仍可绑定，但不会提供「游戏配置」或「游戏备份」入口。'}
            </p>
          ) : (
            <ul className={styles.presetFileList}>
              {(selected.files ?? []).map((file) => (
                <li className={styles.presetFileRow} key={`${file.id}-${file.path}`}>
                  <span className={styles.presetFilePath}>{file.path}</span>
                  <Tag size="small" type="ghost" color="grey">
                    {parserLabel(file.parser)}
                  </Tag>
                  {file.group === undefined || file.group === '' ? null : (
                    <span className={styles.presetFileMeta}>{file.group}</span>
                  )}
                  {file.description === undefined || file.description === '' ? null : (
                    <span className={styles.presetFileMeta}>{file.description}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {selectedBackupDirectories.length === 0 ? null : (
            <>
              <div className={styles.presetFilesHead}>
                <Typography.Text strong>
                  备份目录（{selectedBackupDirectories.length}）
                </Typography.Text>
                <Typography.Text type="tertiary" size="small">
                  相对实例工作目录
                </Typography.Text>
              </div>
              <ul className={styles.presetFileList}>
                {selectedBackupDirectories.map((directory, index) => (
                  <li className={styles.presetFileRow} key={`${directory}-${index}`}>
                    <span className={styles.presetFilePath}>{directory}</span>
                    <Tag size="small" type="ghost" color="grey">
                      备份目录
                    </Tag>
                  </li>
                ))}
              </ul>
            </>
          )}
          {duplicates.length === 0 ? null : (
            <p className={styles.presetWarn} role="alert">
              预设定义里有重复路径：{duplicates.join('、')}。保存这类文件会被拒绝，请先修正预设定义。
            </p>
          )}
        </div>
      )}
    </div>
  );
}
