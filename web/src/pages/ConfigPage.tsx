import { Tag, Typography } from '@douyinfe/semi-ui';
import { PageHeader } from '../components/PageHeader';
import { NoteBlock } from '../components/NoteBlock';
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
        description="Remote 配置插槽的主题与样式隔离验证。"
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
        <NoteBlock title="主题与变量由宿主统一提供">
          <p>宿主设置 body 的 theme-mode 并下发 Semi 变量，Remote 通过 CSS Modules 只消费变量。</p>
          <p>下方采样在挂载与主题切换时读取，用于核验变量来源。</p>
        </NoteBlock>
      </section>

      <SlotPanel slot="config" title="Config 插槽" />
    </div>
  );
}
