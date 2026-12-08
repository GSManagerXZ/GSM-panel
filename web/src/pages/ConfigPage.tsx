import { Tag, Typography } from '@douyinfe/semi-ui';
import { PageHeader } from '../components/PageHeader';
import { SlotPanel } from '../components/SlotPanel';
import styles from './page.module.css';

export function ConfigPage() {
  return (
    <div className={styles.page}>
      <PageHeader
        title="配置验证"
        badge={
          <Tag size="small" type="light" color="blue">
            Config 插槽
          </Tag>
        }
        description={
          <>
            配置插槽承载 Remote 提供的配置界面。宿主只交付主题与协议：Remote 读取{' '}
            <span className={styles.mono}>--semi-*</span> 变量，不写 token、不切 theme-mode、不改全局选择器。
          </>
        }
      />

      <section className={styles.surfaceCard} aria-label="宿主与 Remote 的边界">
        <div className={styles.surfaceHead}>
          <Typography.Title heading={5} component="h2" className={styles.surfaceTitle}>
            主题与样式边界
          </Typography.Title>
          <Tag size="small" type="ghost" color="grey">
            CSS Modules 隔离
          </Tag>
        </div>
        <ul className={styles.bullets}>
          <li>主题只有一份：宿主负责设置 body 的 theme-mode，明暗两套色盘由 Semi 提供，Remote 只消费变量。</li>
          <li>下方采样由 Remote 在挂载与主题切换时从 document.body 读取计算样式，用于核验变量确实由宿主下发。</li>
          <li>本页仅用于验证插件插槽契约与主题隔离，不提供业务写配置，也不加载远端任意脚本。</li>
        </ul>
      </section>

      <SlotPanel slot="config" title="Config 插槽" />
    </div>
  );
}
