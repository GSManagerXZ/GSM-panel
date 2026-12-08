import { Dropdown, Button } from '@douyinfe/semi-ui';
import { IconMoon, IconSun } from '@douyinfe/semi-icons';
import { useTheme, type ThemeMode } from '../theme/ThemeProvider';

const MODE_LABEL: Record<ThemeMode, string> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};

/**
 * 主题入口：只调用宿主 ThemeProvider，由它增删 body 的 theme-mode。
 * 桌面显示当前模式文案，窄屏只留图标，但始终带可读的 aria-label。
 */
export function ThemeMenu({ compact = false }: { compact?: boolean }) {
  const { mode, resolved, setMode } = useTheme();
  const label = MODE_LABEL[mode];
  const description = mode === 'system' ? `跟随系统（当前${resolved === 'dark' ? '深色' : '浅色'}）` : label;

  return (
    <Dropdown
      trigger="click"
      position="bottomRight"
      showTick
      closeOnEsc
      clickToHide
      render={
        <Dropdown.Menu>
          <Dropdown.Title>界面主题</Dropdown.Title>
          <Dropdown.Item active={mode === 'system'} onClick={() => setMode('system')}>
            跟随系统
          </Dropdown.Item>
          <Dropdown.Item active={mode === 'light'} onClick={() => setMode('light')}>
            浅色
          </Dropdown.Item>
          <Dropdown.Item active={mode === 'dark'} onClick={() => setMode('dark')}>
            深色
          </Dropdown.Item>
        </Dropdown.Menu>
      }
    >
      <Button
        theme="borderless"
        type="tertiary"
        icon={resolved === 'dark' ? <IconMoon /> : <IconSun />}
        title={`界面主题：${description}`}
        aria-label={`界面主题：${description}，点击切换`}
      >
        {compact ? null : label}
      </Button>
    </Dropdown>
  );
}
