// React 19：Semi 的 Modal/Toast/Notification 等需要先注入 createRoot，必须放在任何 Semi 组件之前
import '@douyinfe/semi-ui/react19-adapter';
// Semi 全局样式与色盘只由宿主引入一次；Remote 不再导入
import '@douyinfe/semi-ui/dist/css/semi.min.css';
import './styles/global.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyStoredTheme } from './theme/ThemeProvider';

// 首帧渲染前先落主题，避免亮暗闪变
applyStoredTheme();

const container = document.getElementById('root');
if (container === null) {
  throw new Error('页面缺少 #root 容器，无法挂载面板前端');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
