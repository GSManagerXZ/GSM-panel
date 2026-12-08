import type { ReactNode } from 'react';
import { Card, Tag } from '@douyinfe/semi-ui';
import {
  IconChevronRight,
  IconFile,
  IconHistory,
  IconOrderedList,
  IconServer,
  IconSetting,
  IconUserGroup,
  IconVersionStroked,
} from '@douyinfe/semi-icons';
import { PageHeader } from '../components/PageHeader';
import { useStatus } from '../status/StatusProvider';
import { statusText } from '../status/labels';
import type { PanelRoute } from '../routes';
import styles from './page.module.css';

interface SettingsPageProps {
  onNavigate?: (route: PanelRoute) => void;
}

interface HubEntry {
  route: PanelRoute;
  title: string;
  desc: string;
  icon: ReactNode;
}

const HUB_ENTRIES: HubEntry[] = [
  {
    route: 'nodes',
    title: '节点管理',
    desc: '维护接入节点、验证连接指纹、管理节点插件配置与运行状态。',
    icon: <IconServer />,
  },
  {
    route: 'tasks',
    title: '任务中心',
    desc: '查看面板异步任务的排队、执行进度与终态诊断记录。',
    icon: <IconOrderedList />,
  },
  {
    route: 'upgrade',
    title: '系统升级',
    desc: '上传官方发行包做只读预检，分别确认面板自升级与节点 Agent 升级。',
    icon: <IconVersionStroked />,
  },
  {
    route: 'audit',
    title: '操作审计',
    desc: '按用户 ID 与 UTC 时间范围检索操作记录，流式导出 JSON Lines 审计日志。',
    icon: <IconHistory />,
  },
  {
    route: 'logs',
    title: '面板日志',
    desc: '查看并流式下载保留期内的每日 UTC 面板进程运行日志归档。',
    icon: <IconFile />,
  },
  {
    route: 'users',
    title: '用户管理',
    desc: '维护超级管理与普通用户账号，管理密码重置与封禁状态。',
    icon: <IconUserGroup />,
  },
];

const STARTUP_ENVS = [
  'GSM_PANEL_LISTEN',
  'GSM_PANEL_DATA_DIR',
  'GSM_PANEL_TLS_CERT',
  'GSM_PANEL_TLS_KEY',
  'GSM_PANEL_EXTERNAL_HTTPS',
  'GSM_PANEL_TRUSTED_PROXIES',
  'GSM_PANEL_AUDIT_RETENTION_DAYS',
  'GSM_PANEL_LOG_RETENTION_DAYS',
];

/**
 * 面板设置（只读总览 + 真实管理入口）。
 * 启动配置（监听地址、TLS、数据目录、可信反代）由安装入口或环境变量管理，
 * 这里不提供表单、保存按钮或写接口，避免把安装器配置伪装成 Web 设置。
 */
export function SettingsPage({ onNavigate }: SettingsPageProps) {
  const { status } = useStatus();

  const runtimeFacts = [
    { key: '面板版本', value: <span className={styles.mono}>{statusText(status?.version)}</span> },
    {
      key: '服务就绪',
      value:
        status?.ready === true ? (
          <Tag size="small" color="green">
            就绪
          </Tag>
        ) : status?.ready === false ? (
          <Tag size="small" color="amber">
            未就绪
          </Tag>
        ) : (
          <Tag size="small" color="grey">
            未返回
          </Tag>
        ),
    },
    {
      key: '传输协议',
      value:
        status?.transport?.https === true
          ? 'HTTPS'
          : status?.transport?.https === false
            ? 'HTTP'
            : '未返回',
    },
    {
      key: '当前访问源',
      value: <span className={styles.mono}>{window.location.origin}</span>,
    },
    {
      key: 'MCP 端点',
      value: <span className={styles.mono}>{status?.components?.mcp?.endpoint ?? '未返回'}</span>,
    },
    {
      key: 'Remote 入口',
      value: <span className={styles.mono}>{status?.components?.federation?.endpoint ?? '未返回'}</span>,
    },
  ];

  const handleJump = (route: PanelRoute) => {
    if (onNavigate !== undefined) {
      onNavigate(route);
    } else {
      window.location.hash = `#/${route}`;
    }
  };

  return (
    <div className={styles.page}>
      <PageHeader
        title="面板设置"
        icon={<IconSetting />}
        badge={
          <Tag size="small" type="ghost" color="grey">
            只读环境概览
          </Tag>
        }
        description="查看面板当前只读运行事实与常用运维入口。监听地址、TLS 证书、数据目录与可信反代均由统一安装入口或环境变量管理，不在网页提供伪配置表单。"
      />

      <section className={styles.hubGrid} aria-label="常用管理入口">
        {HUB_ENTRIES.map((item) => (
          <button
            key={item.route}
            type="button"
            className={styles.hubCard}
            onClick={() => handleJump(item.route)}
          >
            <div className={styles.hubCardTop}>
              <span className={styles.hubIcon} aria-hidden="true">
                {item.icon}
              </span>
              <IconChevronRight className={styles.hubArrow} aria-hidden="true" />
            </div>
            <span className={styles.hubTitle}>{item.title}</span>
            <p className={styles.hubDesc}>{item.desc}</p>
          </button>
        ))}
      </section>

      <div className={styles.gridTwo}>
        <Card className={styles.card} title="当前运行环境">
          <div className={styles.factGrid}>
            {runtimeFacts.map((fact) => (
              <div key={fact.key} className={styles.factRow}>
                <span className={styles.factKey}>{fact.key}</span>
                <div className={styles.factVal}>{fact.value}</div>
              </div>
            ))}
          </div>
        </Card>

        <Card className={styles.card} title="启动参数与配置边界">
          <p className={styles.sectionHint}>
            为保证服务进程权限隔离与变更可追溯，面板启动参数通过本机统一安装程序或系统服务环境变量配置，修改后重启生效；网页不直接改写宿主机配置或证书文件。
          </p>
          <span className={styles.filterLabel}>受支持的环境变量</span>
          <div className={styles.envGrid}>
            {STARTUP_ENVS.map((name) => (
              <code key={name} className={styles.envChip}>
                {name}
              </code>
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}
