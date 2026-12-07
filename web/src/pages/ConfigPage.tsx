import { Typography } from '@douyinfe/semi-ui';
import { SlotPanel } from '../components/SlotPanel';
import styles from './page.module.css';

export function ConfigPage() {
  return (
    <div className={styles.page}>
      <div className={styles.head}>
        <div className={styles.headText}>
          <Typography.Title heading={3} component="h1" className={styles.title}>
            配置验证
          </Typography.Title>
          <p className={styles.lede}>
            配置插槽承载 Remote 提供的配置界面。宿主只交付主题与协议：Remote 读取{' '}
            <span className={styles.mono}>--semi-*</span> 变量，不写 token、不切 theme-mode、不改全局选择器。
          </p>
        </div>
      </div>

      <section className={styles.section} aria-label="宿主与 Remote 的边界">
        <Typography.Title heading={5} component="h2" className={styles.sectionTitle}>
          本轮边界
        </Typography.Title>
        <ul className={styles.bullets}>
          <li>主题只有一份：宿主负责设置 body 的 theme-mode，明暗两套色盘由 Semi 提供，Remote 只消费变量。</li>
          <li>下面的采样由 Remote 在挂载与主题变化时从 document.body 读取计算样式，用于证明变量确实来自宿主。</li>
          <li>P1 不提供真实业务配置项，也不做插件市场或远端任意脚本加载。</li>
        </ul>
      </section>

      <SlotPanel slot="config" title="Config 插槽" />
    </div>
  );
}
