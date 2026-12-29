import { useEffect, useMemo, useState, type ComponentProps } from 'react';
import { Button, Card, Input, Select, Spin, Tag, Toast } from '@douyinfe/semi-ui';
import {
  IconImageStroked,
  IconLink,
  IconRefresh,
  IconSave,
  IconTick,
  IconUndo,
} from '@douyinfe/semi-icons';
import { useSession } from '../../auth/SessionProvider';
import { InlineNotice } from '../../components/InlineNotice';
import {
  BACKGROUND_PROVIDERS,
  DEFAULT_BACKGROUND_PROVIDER_ID,
  MAX_PAGE_BACKGROUND_URL_LENGTH,
  buildBackgroundPreviewSrc,
  findBackgroundProvider,
  matchBuiltinBackground,
  validatePageBackgroundUrl,
} from '../../components/userBackground/model';
import { messageOf } from '../../lib/format';
import pageStyles from '../page.module.css';
import styles from './pageBackground.module.css';

type SelectOptionRender = NonNullable<ComponentProps<typeof Select>['renderOptionItem']>;
type SelectFilterFn = Exclude<ComponentProps<typeof Select>['filter'], boolean | undefined>;

interface PresetOptionItem {
  value: string;
  label: string;
  description: string;
  url: string;
}

/**
 * 个人中心「页面背景」设置卡片：
 * - 仅作用于当前登录账号，用于面板中本身没有专属背景的页面；
 * - 支持选择内置供应商（当前为栗次元，除最下方动图外共 17 项）或输入任意合规 http(s) 图片 URL；
 * - 保存后写入后端 user_preferences，并实时更新当前会话的背景展示。
 */
export function PageBackgroundCard() {
  const { state: sessionState, setPageBackgroundUrl } = useSession();
  const user = sessionState.user;
  const savedUrl = (user?.pageBackgroundUrl ?? '').trim();

  const [draftUrl, setDraftUrl] = useState(savedUrl);
  const [providerId, setProviderId] = useState<string>(
    () => matchBuiltinBackground(savedUrl)?.provider.id ?? DEFAULT_BACKGROUND_PROVIDER_ID,
  );
  const [previewTick, setPreviewTick] = useState(0);
  const [previewReloadKey, setPreviewReloadKey] = useState(0);
  const [previewStatus, setPreviewStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>(
    savedUrl === '' ? 'idle' : 'loading',
  );
  const [savingMode, setSavingMode] = useState<'save' | 'reset' | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setDraftUrl(savedUrl);
    setSaveError(null);
    setPreviewTick(0);
    const matched = matchBuiltinBackground(savedUrl);
    if (matched !== null) {
      setProviderId(matched.provider.id);
    }
  }, [savedUrl, user?.username]);

  const provider = useMemo(
    () => findBackgroundProvider(providerId) ?? BACKGROUND_PROVIDERS[0],
    [providerId],
  );

  const providerOptions = useMemo(
    () => BACKGROUND_PROVIDERS.map((item) => ({ value: item.id, label: item.name })),
    [],
  );

  const presetOptionList = useMemo<PresetOptionItem[]>(
    () =>
      provider.presets.map((preset) => ({
        value: preset.url,
        label: preset.label,
        description: preset.description,
        url: preset.url,
      })),
    [provider],
  );

  const savedMatch = useMemo(() => matchBuiltinBackground(savedUrl), [savedUrl]);
  const draftMatch = useMemo(() => matchBuiltinBackground(draftUrl), [draftUrl]);
  const selectedPresetUrl =
    draftMatch !== null && draftMatch.provider.id === provider.id
      ? draftMatch.preset.url
      : undefined;

  const validation = useMemo(() => validatePageBackgroundUrl(draftUrl), [draftUrl]);
  const normalizedDraft = validation.ok ? validation.normalized : '';
  const validationError = validation.ok ? null : validation.error;
  const dirty = validation.ok ? normalizedDraft !== savedUrl : draftUrl.trim() !== savedUrl;

  const previewSrc = useMemo(
    () =>
      validation.ok
        ? buildBackgroundPreviewSrc(normalizedDraft, draftMatch?.provider ?? null, previewTick)
        : '',
    [validation.ok, normalizedDraft, draftMatch, previewTick],
  );

  useEffect(() => {
    if (previewSrc === '') {
      setPreviewStatus('idle');
      return;
    }
    setPreviewStatus('loading');
  }, [previewSrc, previewReloadKey]);

  const filterPresetOption: SelectFilterFn = (sugInput, option) => {
    const keyword = sugInput.trim().toLowerCase();
    if (keyword === '') {
      return true;
    }
    const labelText = typeof option.label === 'string' ? option.label.toLowerCase() : '';
    const descText =
      typeof option.description === 'string' ? option.description.toLowerCase() : '';
    const urlText = typeof option.value === 'string' ? option.value.toLowerCase() : '';
    return labelText.includes(keyword) || descText.includes(keyword) || urlText.includes(keyword);
  };

  const renderPresetOption: SelectOptionRender = (renderProps) => {
    const {
      disabled,
      selected,
      focused,
      label,
      value,
      style,
      className,
      onMouseEnter,
      onClick,
      description,
    } = renderProps;
    const descText = typeof description === 'string' ? description : '';
    const urlText = typeof value === 'string' ? value : '';
    const itemClassName = [
      className,
      styles.presetOption,
      focused ? styles.presetOptionFocused : '',
      selected ? styles.presetOptionSelected : '',
    ]
      .filter((part) => typeof part === 'string' && part !== '')
      .join(' ');

    return (
      <div
        role="option"
        aria-selected={selected ? 'true' : 'false'}
        aria-disabled={disabled ? 'true' : 'false'}
        style={style}
        className={itemClassName}
        onClick={(event) => onClick?.(event)}
        onMouseEnter={(event) => onMouseEnter?.(event)}
      >
        <span className={styles.presetOptionTick} aria-hidden="true">
          {selected ? <IconTick size="small" /> : null}
        </span>
        <div className={styles.presetOptionBody}>
          <div className={styles.presetOptionTitleRow}>
            <span className={styles.presetOptionTitle}>{label}</span>
            <span className={styles.presetOptionUrl} translate="no">
              {urlText.replace(/^https?:\/\//i, '')}
            </span>
          </div>
          {descText === '' ? null : <span className={styles.presetOptionDesc}>{descText}</span>}
        </div>
      </div>
    );
  };

  const saveBackground = async () => {
    if (savingMode !== null || !validation.ok) {
      return;
    }
    setSavingMode('save');
    setSaveError(null);
    try {
      const saved = await setPageBackgroundUrl(validation.normalized);
      setDraftUrl(saved);
      Toast.success({
        content: saved === '' ? '已恢复默认页面背景' : '已保存页面背景设置，仅对当前账号生效',
        duration: 2.5,
      });
    } catch (error: unknown) {
      setSaveError(
        `保存页面背景设置失败：${messageOf(error)}。当前页面继续使用面板已确认的背景，请刷新核对后再重试。`,
      );
    } finally {
      setSavingMode(null);
    }
  };

  const resetBackground = async () => {
    if (savingMode !== null) {
      return;
    }
    setSaveError(null);
    if (savedUrl === '') {
      setDraftUrl('');
      setPreviewTick(0);
      return;
    }
    setSavingMode('reset');
    try {
      await setPageBackgroundUrl('');
      setDraftUrl('');
      setPreviewTick(0);
      Toast.success({ content: '已恢复默认页面背景', duration: 2.5 });
    } catch (error: unknown) {
      setSaveError(
        `恢复默认页面背景失败：${messageOf(error)}。请刷新个人中心核对当前状态后再重试。`,
      );
    } finally {
      setSavingMode(null);
    }
  };

  const refreshPreview = () => {
    if (previewSrc === '') {
      return;
    }
    if (draftMatch?.provider.random) {
      setPreviewTick((tick) => tick + 1);
      return;
    }
    setPreviewReloadKey((count) => count + 1);
  };

  if (user === undefined) {
    return null;
  }

  const saving = savingMode !== null;
  const headerTag =
    savedUrl === '' ? (
      <Tag size="small" type="light" color="grey">
        默认背景
      </Tag>
    ) : savedMatch !== null ? (
      <Tag size="small" type="light" color="blue">
        {`${savedMatch.provider.name} · ${savedMatch.preset.label}`}
      </Tag>
    ) : (
      <Tag size="small" type="light" color="cyan">
        自定义 URL
      </Tag>
    );

  return (
    <Card className={pageStyles.card} title="页面背景" headerExtraContent={headerTag}>
      <div className={styles.layout}>
        <div className={styles.controls}>
          <p className={styles.scopeHint}>
            仅作用于当前账号（{user.username}），用于本身没有专属背景的页面；登录页、游戏部署页与带游戏封面的实例详情页仍保留原有背景。
          </p>

          <div className={styles.selectorGrid}>
            <div className={styles.field}>
              <div className={styles.fieldHead}>
                <label className={styles.fieldLabel} htmlFor="profile-bg-provider">
                  壁纸供应商
                </label>
                <span className={styles.fieldMeta}>内置</span>
              </div>
              <Select
                id="profile-bg-provider"
                aria-label="选择壁纸供应商"
                style={{ width: '100%' }}
                value={provider.id}
                optionList={providerOptions}
                disabled={saving}
                onChange={(value) => {
                  if (typeof value === 'string') {
                    setProviderId(value);
                  }
                }}
              />
            </div>

            <div className={styles.field}>
              <div className={styles.fieldHead}>
                <label className={styles.fieldLabel} htmlFor="profile-bg-preset">
                  内置背景图
                </label>
                <span className={styles.fieldMeta}>{`共 ${provider.presets.length} 项（不含动图）`}</span>
              </div>
              <Select
                id="profile-bg-preset"
                aria-label="选择内置背景图"
                style={{ width: '100%' }}
                dropdownClassName={styles.presetDropdown}
                placeholder={`选择${provider.name}壁纸分类，或在下方输入自定义 URL`}
                value={selectedPresetUrl}
                optionList={presetOptionList}
                filter={filterPresetOption}
                showClear
                disabled={saving}
                maxHeight={300}
                renderOptionItem={renderPresetOption}
                onChange={(value) => {
                  setSaveError(null);
                  setPreviewTick(0);
                  if (typeof value === 'string') {
                    setDraftUrl(value);
                  } else {
                    setDraftUrl('');
                  }
                }}
              />
            </div>
          </div>

          <div className={styles.field}>
            <div className={styles.fieldHead}>
              <label className={styles.fieldLabel} htmlFor="profile-bg-url">
                背景图片 URL
              </label>
              <span className={styles.fieldMeta}>支持 http:// 或 https://，留空为默认背景</span>
            </div>
            <Input
              id="profile-bg-url"
              aria-label="页面背景图片 URL"
              prefix={<IconLink />}
              placeholder="输入 http(s):// 图片地址，或从上方选择内置背景图；留空恢复默认背景"
              maxLength={MAX_PAGE_BACKGROUND_URL_LENGTH}
              spellCheck={false}
              showClear
              disabled={saving}
              validateStatus={validationError === null ? 'default' : 'error'}
              value={draftUrl}
              onChange={(value) => {
                setSaveError(null);
                setDraftUrl(value);
                setPreviewTick(0);
                const matched = matchBuiltinBackground(value);
                if (matched !== null) {
                  setProviderId(matched.provider.id);
                }
              }}
              onEnterPress={() => {
                if (dirty && validation.ok && !saving) {
                  void saveBackground();
                }
              }}
            />
            {validationError === null ? null : (
              <p className={pageStyles.fieldError} role="alert">
                {validationError}
              </p>
            )}
          </div>

          <div className={styles.actions}>
            <Button
              theme="solid"
              type="primary"
              icon={<IconSave />}
              loading={savingMode === 'save'}
              disabled={saving || !dirty || !validation.ok}
              onClick={() => {
                void saveBackground();
              }}
            >
              保存背景设置
            </Button>
            <Button
              theme="light"
              type="tertiary"
              icon={<IconUndo />}
              loading={savingMode === 'reset'}
              disabled={saving || (savedUrl === '' && draftUrl.trim() === '')}
              onClick={() => {
                void resetBackground();
              }}
            >
              恢复默认
            </Button>
            {dirty && savedUrl !== '' ? (
              <Button
                theme="borderless"
                disabled={saving}
                onClick={() => {
                  setDraftUrl(savedUrl);
                  setSaveError(null);
                  setPreviewTick(0);
                  const matched = matchBuiltinBackground(savedUrl);
                  if (matched !== null) {
                    setProviderId(matched.provider.id);
                  }
                }}
              >
                撤销修改
              </Button>
            ) : null}
          </div>

          {saveError === null ? null : (
            <InlineNotice
              type="danger"
              title="保存页面背景设置失败"
              description={saveError}
              onClose={() => setSaveError(null)}
            />
          )}
        </div>

        <div className={styles.previewCol}>
          <div className={styles.previewHead}>
            <span className={styles.previewTitle}>
              {dirty && validation.ok ? '效果预览（未保存）' : '效果预览'}
            </span>
            {previewSrc === '' ? null : (
              <Button
                theme="borderless"
                size="small"
                icon={<IconRefresh />}
                disabled={previewStatus === 'loading'}
                onClick={refreshPreview}
              >
                {draftMatch?.provider.random ? '换一张预览' : '重新加载预览'}
              </Button>
            )}
          </div>

          <div className={styles.previewFrame} aria-live="polite">
            {previewSrc !== '' ? (
              <>
                <img
                  key={`${previewSrc}:${previewReloadKey}`}
                  src={previewSrc}
                  alt="页面背景预览"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  draggable={false}
                  className={`${styles.previewImg} ${previewStatus === 'loaded' ? styles.previewImgLoaded : ''}`}
                  onLoad={() => setPreviewStatus('loaded')}
                  onError={() => setPreviewStatus('error')}
                />
                {previewStatus === 'loaded' ? <div className={styles.previewVeil} /> : null}
              </>
            ) : null}

            <div className={styles.previewMockChrome} aria-hidden="true">
              <div className={styles.previewMockTopbar}>
                <span className={styles.previewMockDots}>
                  <span className={styles.previewMockDot} />
                  <span className={styles.previewMockDot} />
                  <span className={styles.previewMockDot} />
                </span>
                <span className={styles.previewMockPill} />
              </div>
              <div className={styles.previewMockCards}>
                <div className={styles.previewMockCard}>
                  <span className={styles.previewMockLineWide} />
                  <span className={styles.previewMockLineShort} />
                </div>
                <div className={styles.previewMockCard}>
                  <span className={styles.previewMockLineWide} />
                  <span className={styles.previewMockLineShort} />
                </div>
              </div>
            </div>

            {previewSrc === '' ? (
              <div className={styles.previewCenterState}>
                <span className={styles.previewDefaultIcon} aria-hidden="true">
                  <IconImageStroked />
                </span>
                <span>{validationError === null ? '当前为面板默认纯色背景' : '地址格式无效，暂无法预览'}</span>
              </div>
            ) : previewStatus === 'loading' ? (
              <div className={styles.previewCenterState}>
                <Spin size="small" />
                <span>正在加载背景预览</span>
              </div>
            ) : previewStatus === 'error' ? (
              <div className={styles.previewCenterState}>
                <span className={styles.previewErrorBadge}>预览图片加载失败</span>
                <span>请检查图片地址是否可访问，或目标站点是否允许外链</span>
              </div>
            ) : null}
          </div>

          <p className={styles.previewCaption}>
            {draftMatch !== null
              ? `当前选择：${draftMatch.provider.name} · ${draftMatch.preset.label}（${draftMatch.preset.description}）。`
              : normalizedDraft !== ''
                ? '使用自定义 URL；页面加载失败时将自动回落为默认背景。'
                : '未设置自定义背景时，各页面保持当前亮/暗主题的纯色底面。'}
          </p>
        </div>
      </div>
    </Card>
  );
}
