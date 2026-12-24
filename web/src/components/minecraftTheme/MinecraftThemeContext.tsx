import { createContext, useContext, useMemo, type ReactNode } from 'react';
import mcStyles from '../../pages/deployments/minecraftTheme.module.css';

export interface MinecraftThemeValue {
  /** 当前子树是否启用 Minecraft 官网体素风格 */
  readonly active: boolean;
  /** 实例详情页根容器作用域类名 */
  readonly detailScopeClass: string;
  /** Semi Modal 弹窗类名（挂在 Modal.className 上） */
  readonly modalClass: string;
  /** Semi Select 下拉弹层类名（挂在 Select.dropdownClassName 上） */
  readonly dropdownClass: string;
  /** Semi DatePicker 下拉面板类名（挂在 DatePicker.dropdownClassName 上） */
  readonly datePickerClass: string;
  /** Semi Popconfirm 气泡确认类名（挂在 Popconfirm.className 上） */
  readonly popconfirmClass: string;
}

const INACTIVE_THEME: MinecraftThemeValue = {
  active: false,
  detailScopeClass: '',
  modalClass: '',
  dropdownClass: '',
  datePickerClass: '',
  popconfirmClass: '',
};

const ACTIVE_THEME: MinecraftThemeValue = {
  active: true,
  detailScopeClass: mcStyles.mcDetailScope,
  modalClass: mcStyles.mcModal,
  dropdownClass: mcStyles.mcDropdown,
  datePickerClass: mcStyles.mcDatePicker,
  popconfirmClass: mcStyles.mcPopconfirm,
};

const MinecraftThemeContext = createContext<MinecraftThemeValue>(INACTIVE_THEME);

/**
 * 拼接可选类名，过滤空串与 falsy 项，避免产出多余空格或 undefined。
 */
export function joinClassNames(
  ...classes: ReadonlyArray<string | false | null | undefined>
): string | undefined {
  const joined = classes.filter((item): item is string => typeof item === 'string' && item.trim() !== '').join(' ');
  return joined === '' ? undefined : joined;
}

/**
 * Minecraft 官网体素风格局部上下文：
 * - 仅包裹需要 MC 风格的页面或子表单树，不污染全局 :root 与非 MC 实例；
 * - 文件管理等保持默认风格的组件可置于 Provider 外部，零侵入且无需层层透传 props。
 */
export function MinecraftThemeProvider({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const value = useMemo(() => (active ? ACTIVE_THEME : INACTIVE_THEME), [active]);
  return (
    <MinecraftThemeContext.Provider value={value}>
      {children}
    </MinecraftThemeContext.Provider>
  );
}

export function useMinecraftTheme(): MinecraftThemeValue {
  return useContext(MinecraftThemeContext);
}
