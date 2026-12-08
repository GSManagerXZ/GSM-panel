import { Tag } from '@douyinfe/semi-ui';
import { IconLayers, IconSetting, IconShield, IconSun } from '@douyinfe/semi-icons';
import { PageHeader } from '../components/PageHeader';
import { SlotPanel } from '../components/SlotPanel';
import styles from './page.module.css';

const BOUNDARY_SPECS = [
  {
    icon: <IconSun />,
    title: '单源主题治理',
    desc: '宿主统一维护 body[theme-mode]，明暗双套色盘由 Semi 提供，Remote 只消费语义变量。',
  },
  {
    icon: <IconLayers />,
    title: '实时计算采样',
    desc: '下方色板由 Remote 在挂载与主题切换时从 document.body 读取计算样式，证明令牌穿透生效。',
  },
  {
    icon: <IconShield />,
    title: '构建隔离边界',
    desc: 'Remote 仅允许 CSS Modules 产物，禁止写入 --semi-*、theme-mode 或加载外部任意脚本。',
  },
];

export function ConfigPage() {
  return (
    <div className={styles.page}>
      <PageHeader
        title="配置验证"
        icon={<IconSetting />}
        badge={
          <Tag size="small" type="ghost" color="grey">
            Config 插槽
          </Tag>
        }
        description={
          <>
            验证宿主主题与协议对 Remote 配置插槽的约束：Remote 仅只读消费{' '}
            <span className={styles.mono}>--semi-*</span> 语义变量，不写 Token、不切 theme-mode、不污染全局选择器。
          </>
        }
      />

      <section className={styles.specGrid} aria-label="宿主与 Remote 的边界">
        {BOUNDARY_SPECS.map((spec) => (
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

      <SlotPanel slot="config" title="Config 插槽" />
    </div>
  );
}
