import { Tag } from '@douyinfe/semi-ui';
import { IconCopy, IconGlobe, IconListView, IconShield } from '@douyinfe/semi-icons';
import { PageHeader } from '../components/PageHeader';
import { SlotPanel } from '../components/SlotPanel';
import styles from './page.module.css';

const VERIFY_SPECS = [
  {
    icon: <IconGlobe />,
    title: '整页托管渲染',
    desc: '整页业务区由随包 Remote 独立渲染，宿主仅透传框架状态、会话身份与主题上下文。',
  },
  {
    icon: <IconCopy />,
    title: '明文复制降级',
    desc: '端点支持一键复制；非安全上下文（HTTP）自动退回兼容路径，仍失败时引导手动选中。',
  },
  {
    icon: <IconShield />,
    title: '故障局部隔离',
    desc: 'Remote 抛错或协议版本不兼容时仅降级当前插槽，顶栏导航与其余系统页面持续可用。',
  },
];

export function PagePage() {
  return (
    <div className={styles.page}>
      <PageHeader
        title="页面渲染"
        icon={<IconListView />}
        badge={
          <Tag size="small" type="ghost" color="grey">
            Page 插槽
          </Tag>
        }
        description="验证 Remote 整页插槽的挂载、宿主状态透传、剪贴板兼容与错误边界隔离。"
      />

      <section className={styles.specGrid} aria-label="页面插槽的验证点">
        {VERIFY_SPECS.map((spec) => (
          <article key={spec.title} className={styles.specCard}>
            <span className={styles.specIcon} aria-hidden="true">
              {spec.icon}
            </span>
            <div className={styles.specBody}>
              <span className={styles.specTitle}>{spec.title}</span>
              <p className={styles.specDesc}>{spec.desc}</p>
            </div>
          </article>
        ))}
      </section>

      <SlotPanel slot="page" title="Page 插槽" />
    </div>
  );
}
