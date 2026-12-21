import { Tag, Typography } from '@douyinfe/semi-ui';
import { PageHeader } from '../components/PageHeader';
import { SlotPanel } from '../components/SlotPanel';
import styles from './page.module.css';

export function PagePage() {
  return (
    <div className={styles.page}>
      <PageHeader
        title="页面渲染"
        badge={
          <Tag size="small" type="light" color="blue">
            Page 插槽
          </Tag>
        }
        description="Remote 页面插槽的渲染验证页。"
        help="Remote 读取宿主传入的框架状态与主题变量。"
      />

      <section className={styles.surfaceCard} aria-label="页面插槽的验证点">
        <div className={styles.surfaceHead}>
          <Typography.Title heading={5} component="h2" className={styles.surfaceTitle}>
            整页插槽验证点
          </Typography.Title>
          <Tag size="small" type="ghost" color="grey">
            组件级错误隔离
          </Tag>
        </div>
        <ul className={styles.bullets}>
          <li>整页内容由随包 Remote 渲染，宿主仅提供外壳、会话与状态透传。</li>
          <li>端点等文本支持一键复制；浏览器不支持异步剪贴板时（例如明文 HTTP），显式退回并提示手动选中文本。</li>
          <li>Remote 抛错或协议版本不兼容时只降级本插槽，顶栏导航与其他业务页面继续可用。</li>
        </ul>
      </section>

      <SlotPanel slot="page" title="Page 插槽" />
    </div>
  );
}
