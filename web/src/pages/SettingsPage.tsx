import { PageHeader } from '../components/PageHeader';
import styles from './page.module.css';

/**
 * 面板设置本轮只有入口与标题。
 * 启动配置（监听地址、TLS、数据目录、可信反代）由安装入口或环境变量管理，
 * 这里不提供表单、保存按钮或写接口，避免把安装器配置伪装成 Web 设置。
 */
export function SettingsPage() {
  return (
    <div className={styles.page}>
      <PageHeader title="面板设置" />
    </div>
  );
}
