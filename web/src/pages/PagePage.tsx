import { Typography } from '@douyinfe/semi-ui';
import { SlotPanel } from '../components/SlotPanel';
import styles from './page.module.css';

export function PagePage() {
  return (
    <div className={styles.page}>
      <div className={styles.head}>
        <div className={styles.headText}>
          <Typography.Title heading={3} component="h1" className={styles.title}>
            页面渲染
          </Typography.Title>
          <p className={styles.lede}>
            页面插槽承载 Remote 的整页内容：它可以读取宿主传入的框架状态，也可以展示自己负责的诊断信息，但仍受宿主主题与协议约束。
          </p>
        </div>
      </div>

      <section className={styles.section} aria-label="页面插槽的验证点">
        <Typography.Title heading={5} component="h2" className={styles.sectionTitle}>
          本页验证
        </Typography.Title>
        <ul className={styles.bullets}>
          <li>整页内容由 Remote 渲染，宿主只提供外壳、会话与状态数据。</li>
          <li>端点等文本可直接复制；浏览器不支持异步剪贴板时（例如明文 HTTP），提示手动选中文本。</li>
          <li>Remote 抛错或版本不兼容时只降级本插槽，顶栏导航与其它页面仍然可用。</li>
        </ul>
      </section>

      <SlotPanel slot="page" title="Page 插槽" />
    </div>
  );
}
