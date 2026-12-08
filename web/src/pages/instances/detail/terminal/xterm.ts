/**
 * xterm 按需加载：只有真的显示终端时才把 xterm 与 fit 扩展拉进来，
 * 避免没有实例的页面也背上这部分体积。样式随同一批次加载（仅作用于 .xterm*）。
 *
 * @xterm/xterm 6.0.0 与 @xterm/addon-fit 0.11.0 均为 MIT；许可证原文随
 * web/public/licenses/ 一起进入构建产物：
 *   /licenses/xterm-LICENSE.txt
 *   /licenses/xterm-addon-fit-LICENSE.txt
 */
import type { FitAddon as FitAddonType } from '@xterm/addon-fit';
import type { Terminal as TerminalType } from '@xterm/xterm';

export interface TerminalModules {
  Terminal: typeof TerminalType;
  FitAddon: typeof FitAddonType;
}

let loading: Promise<TerminalModules> | null = null;

export function loadTerminalModules(): Promise<TerminalModules> {
  if (loading === null) {
    loading = Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
      import('@xterm/xterm/css/xterm.css'),
    ]).then(([terminal, fit]) => ({ Terminal: terminal.Terminal, FitAddon: fit.FitAddon }));
  }
  return loading;
}
