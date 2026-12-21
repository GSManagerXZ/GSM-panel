import { version as reactVersion, type ReactNode } from 'react';
import { Card, Tag } from '@douyinfe/semi-ui';
import {
  IconArrowRight,
  IconFile,
  IconHistory,
  IconInfoCircle,
  IconOrderedList,
  IconServer,
  IconUserGroup,
  IconVersionStroked,
} from '@douyinfe/semi-icons';
import { PageHeader } from '../components/PageHeader';
import { StatusDot } from '../components/StatusDot';
import { NoteBlock } from '../components/NoteBlock';
import { BackupLimitCard } from './instances/detail/saves/SavesDialog';
import { useSession } from '../auth/SessionProvider';
import { StarDownloadKeyCard } from './StarDownloadKeyCard';
import { HOST_PROTOCOL_VERSION } from '../federation/contract';
import { SEMI_UI_VERSION } from '../federation/versions';
import type { PanelRoute } from '../routes';
import { useStatus } from '../status/StatusProvider';
import { statusText } from '../status/labels';
import { useAsyncTasks } from '../tasks/AsyncTasksProvider';
import styles from './page.module.css';

interface SettingsPageProps {
  onNavigate: (route: PanelRoute) => void;
}

interface QuickEntry {
  route: PanelRoute;
  title: string;
  description: string;
  icon: ReactNode;
}

const OPS_ENTRIES: QuickEntry[] = [
  {
    route: 'nodes',
    title: '节点管理',
    description: '连接、状态与节点插件。',
    icon: <IconServer />,
  },
  {
    route: 'upgrade',
    title: '升级/安装插件',
    description: '升级组件或安装插件。',
    icon: <IconVersionStroked />,
  },
  {
    route: 'audit',
    title: '操作审计',
    description: '检索与导出操作记录。',
    icon: <IconHistory />,
  },
  {
    route: 'logs',
    title: '面板日志',
    description: '查看并下载按日归档的日志。',
    icon: <IconFile />,
  },
  {
    route: 'tasks',
    title: '异步任务',
    description: '查看任务进度与结果。',
    icon: <IconOrderedList />,
  },
  {
    route: 'users',
    title: '用户管理',
    description: '管理账号、角色与密码。',
    icon: <IconUserGroup />,
  },
  {
    route: 'about',
    title: '关于项目',
    description: '技术栈、许可与官方链接。',
    icon: <IconInfoCircle />,
  },
];

/**
 * 面板设置：
 * 启动配置（监听地址、TLS、数据目录、可信反代）仍由安装入口或环境变量管理，只读展示；
 * 本页只做运维入口与运行环境事实汇总，支持维护 Minecraft 备份默认值。节点级设置
 * （文件传输代理、节点与面板下载限速、端口池等）在各节点详情中维护，写入绑定具体节点 ID。
 */
export function SettingsPage({ onNavigate }: SettingsPageProps) {
  const { state } = useSession();
  const { status } = useStatus();
  const { openDrawer } = useAsyncTasks();

  const readyTone =
    status?.ready === true ? 'green' : status?.ready === false ? 'amber' : 'grey';
  const readyLabel =
    status?.ready === true ? '就绪' : status?.ready === false ? '未就绪' : '未返回';
  const transportLabel =
    status?.transport?.https === true
      ? 'HTTPS'
      : status?.transport?.https === false
        ? 'HTTP'
        : window.location.protocol === 'https:'
          ? 'HTTPS'
          : 'HTTP';

  return (
    <div className={styles.page}>
      <PageHeader
        title="面板设置"
        guideId="panel-settings"
        badge={
          <Tag size="small" type="ghost" color="grey">
            运行视图与运维入口
          </Tag>
        }
        description="运维入口与运行环境。"
        help="节点级设置在各节点详情中维护。"
      />

      <NoteBlock title="启动参数由安装入口或环境变量管理">
        <p>监听地址、TLS 证书、数据目录与可信反向代理均在此维护，需要修改变更项时请使用安装入口或环境变量。</p>
      </NoteBlock>

      <StarDownloadKeyCard />
      {state.user?.role === 'admin' && <BackupLimitCard />}

      <section className={styles.section} aria-label="运维快捷入口">
        <div className={styles.surfaceHead}>
          <h2 className={styles.surfaceTitle}>运维快捷入口</h2>
          <span className={styles.metaText}>常用管理入口</span>
        </div>
        <div className={styles.quickGrid}>
          {OPS_ENTRIES.map((entry) => (
            <button
              key={entry.route}
              type="button"
              className={styles.quickCard}
              onClick={() => {
                if (entry.route === 'tasks') {
                  openDrawer();
                } else {
                  onNavigate(entry.route);
                }
              }}
            >
              <span className={styles.quickIcon} aria-hidden="true">
                {entry.icon}
              </span>
              <span className={styles.quickBody}>
                <span className={styles.quickTitle}>
                  <span>{entry.title}</span>
                  <IconArrowRight size="small" aria-hidden="true" />
                </span>
                <span className={styles.quickDesc}>{entry.description}</span>
              </span>
            </button>
          ))}
        </div>
      </section>

      <Card
        className={styles.card}
        title="运行环境（只读）"
        headerExtraContent={
          <span className={styles.statusInline}>
            <StatusDot tone={readyTone} pulse={status?.ready === true} />
            <Tag size="small" type="light" color={readyTone}>
              {readyLabel}
            </Tag>
          </span>
        }
      >
        <div className={styles.factGrid}>
          <div className={styles.factCell}>
            <span className={styles.factKey}>面板版本</span>
            <span className={`${styles.factVal} ${styles.mono}`}>{statusText(status?.version)}</span>
          </div>
          <div className={styles.factCell}>
            <span className={styles.factKey}>传输协议</span>
            <span className={styles.factVal}>{transportLabel}</span>
          </div>
          <div className={styles.factCell}>
            <span className={styles.factKey}>访问来源</span>
            <span className={`${styles.factVal} ${styles.mono}`}>{window.location.origin}</span>
          </div>
          <div className={styles.factCell}>
            <span className={styles.factKey}>宿主插槽协议</span>
            <span className={`${styles.factVal} ${styles.mono}`}>v{HOST_PROTOCOL_VERSION}</span>
          </div>
          <div className={styles.factCell}>
            <span className={styles.factKey}>前端运行时</span>
            <span className={`${styles.factVal} ${styles.mono}`}>
              {`React ${reactVersion} · Semi ${SEMI_UI_VERSION}`}
            </span>
          </div>
          <div className={styles.factCell}>
            <span className={styles.factKey}>数据库状态</span>
            <span className={styles.factVal}>{statusText(status?.components?.database?.status)}</span>
          </div>
        </div>
      </Card>
    </div>
  );
}
