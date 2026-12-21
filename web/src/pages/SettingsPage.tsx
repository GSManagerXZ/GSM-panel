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
import { InlineNotice } from '../components/InlineNotice';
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
    description: '登记与维护节点连接、下线/恢复状态及节点本地插件生命周期。',
    icon: <IconServer />,
  },
  {
    route: 'upgrade',
    title: '升级/安装插件',
    description: '上传发行包预检，分别确认面板升级、节点升级或插件安装。',
    icon: <IconVersionStroked />,
  },
  {
    route: 'audit',
    title: '操作审计',
    description: '按用户与时间范围检索全站操作审计记录，支持流式导出 JSONL。',
    icon: <IconHistory />,
  },
  {
    route: 'logs',
    title: '面板日志',
    description: '查看并下载保留期内的按日归档面板运行日志（北京时间）。',
    icon: <IconFile />,
  },
  {
    route: 'tasks',
    title: '异步任务',
    description: '实时查看本人或全站异步任务执行进度与状态说明。',
    icon: <IconOrderedList />,
  },
  {
    route: 'users',
    title: '用户管理',
    description: '创建超级管理与普通用户，重置密码及封禁/解禁账号。',
    icon: <IconUserGroup />,
  },
  {
    route: 'about',
    title: '关于项目',
    description: '查看项目技术栈、参考开源组件、Panel/Agent 开源协议与官方链接。',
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
        description="汇总面板运维快捷入口与当前运行环境事实。可管理星辰加速源与 Minecraft 默认备份数量；节点级设置（如文件传输代理、节点与面板下载限速）在各节点详情中维护；监听地址、TLS 证书、数据目录与可信反向代理仍由安装程序或环境变量维护。"
      />

      <InlineNotice
        type="info"
        title="系统运行参数仍只读"
        description="监听地址、TLS 证书、数据目录与可信反向代理由安装入口或环境变量管理，本页不提供在线修改。"
      />

      <StarDownloadKeyCard />
      {state.user?.role === 'admin' && <BackupLimitCard />}

      <section className={styles.section} aria-label="运维快捷入口">
        <div className={styles.surfaceHead}>
          <h2 className={styles.surfaceTitle}>运维快捷入口</h2>
          <span className={styles.metaText}>按超级管理权限快速进入常用运维页面</span>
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
