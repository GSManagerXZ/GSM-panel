import * as React from 'react';
import * as SemiUI from '@douyinfe/semi-ui';
import { Button, Empty, Tag, Typography } from '@douyinfe/semi-ui';
import { IconCopy, IconTick } from '@douyinfe/semi-icons';
import {
  HOST_PROTOCOL_VERSION,
  HOST_SUPPORTED_REMOTE_RANGE,
  REMOTE_EXPORT,
  REMOTE_ID,
  type ComponentStatus,
  type PanelComponents,
  type RemoteMeta,
  type SlotProps,
} from '../federation/contract';
import { SEMI_UI_VERSION } from '../federation/versions';
import { statusTone, statusText, roleLabel } from '../status/labels';
import styles from './Remote.module.css';

export const remoteMeta: RemoteMeta = {
  id: REMOTE_ID,
  protocolVersion: HOST_PROTOCOL_VERSION,
  compatibleHostRange: HOST_SUPPORTED_REMOTE_RANGE,
  exports: [REMOTE_EXPORT],
};

const COMPONENT_ORDER: (keyof PanelComponents)[] = [
  'panel',
  'database',
  'rest',
  'mcp',
  'federation',
];

const COMPONENT_LABELS: Record<keyof PanelComponents, string> = {
  panel: '面板进程',
  database: '数据库',
  rest: 'REST 适配器',
  mcp: 'MCP 服务',
  federation: '前端 Remote',
};

const TOKEN_NAMES = [
  '--semi-color-primary',
  '--semi-color-bg-0',
  '--semi-color-bg-1',
  '--semi-color-text-0',
  '--semi-color-text-2',
  '--semi-color-border',
  '--semi-color-success',
  '--semi-color-warning',
  '--semi-color-danger',
] as const;

interface Identity {
  reactVersion: string;
  semiVersion: string;
  sameReactInstance: boolean;
  sameSemiInstance: boolean;
}

/** 用共享模块与本模块 import 到的实现逐引用比较，判断单例是否真的复用 */
function useIdentity(host: SlotProps['host']): Identity {
  return React.useMemo(() => {
    const sharedReact = host.shared.react as Partial<typeof React> | undefined;
    const sharedSemi = host.shared.semi as { Button?: unknown } | undefined;
    return {
      reactVersion: React.version,
      semiVersion: SEMI_UI_VERSION,
      sameReactInstance: sharedReact !== undefined && sharedReact.useState === React.useState,
      sameSemiInstance: sharedSemi !== undefined && sharedSemi.Button === (SemiUI as { Button?: unknown }).Button,
    };
  }, [host.shared.react, host.shared.semi]);
}

function mono(value: string): React.ReactNode {
  return <span className={styles.mono}>{value}</span>;
}

function componentMeta(entry: ComponentStatus | undefined): string {
  if (entry === undefined) {
    return '';
  }
  const parts: string[] = [];
  if (entry.version !== undefined && entry.version.trim() !== '') {
    parts.push(`版本 ${entry.version}`);
  }
  if (entry.endpoint !== undefined && entry.endpoint.trim() !== '') {
    parts.push(entry.endpoint);
  }
  if (entry.remoteId !== undefined && entry.remoteId.trim() !== '') {
    parts.push(entry.remoteId);
  }
  if (entry.tools !== undefined && entry.tools.length > 0) {
    parts.push(`工具 ${entry.tools.join('、')}`);
  }
  return parts.join(' · ');
}

/** 与宿主服务接线链保持一致的依赖顺序，额外未知键附在末尾 */
function orderedComponentKeys(components: PanelComponents | undefined): (keyof PanelComponents)[] {
  if (components === undefined) {
    return [];
  }
  const present = new Set(Object.keys(components) as (keyof PanelComponents)[]);
  const ordered = COMPONENT_ORDER.filter((key) => present.has(key));
  for (const key of present) {
    if (!ordered.includes(key)) {
      ordered.push(key);
    }
  }
  return ordered;
}

function DashboardView({ status, session }: SlotProps) {
  const components = status.components;
  const keys = orderedComponentKeys(components);

  const metaFacts = [
    { key: 'Remote ID', value: mono(remoteMeta.id) },
    { key: '插槽协议', value: mono(remoteMeta.protocolVersion) },
    { key: '兼容宿主范围', value: mono(remoteMeta.compatibleHostRange) },
    { key: '导出组件', value: mono(remoteMeta.exports.join('、')) },
    { key: '透传会话', value: `${session.username} · ${roleLabel(session.role)}` },
  ];

  return (
    <div className={styles.dashboardLayout}>
      <section className={styles.section} aria-label="Remote 挂载报告">
        <div className={styles.sectionHead}>
          <Typography.Title heading={6} className={styles.sectionTitle}>
            Remote 挂载报告
          </Typography.Title>
          <span className={styles.sectionSub}>由 Remote 自报，不额外请求接口</span>
        </div>
        <div className={styles.factList}>
          {metaFacts.map((item) => (
            <div key={item.key} className={styles.factRow}>
              <span className={styles.factKey}>{item.key}</span>
              <span className={styles.factValue}>{item.value}</span>
            </div>
          ))}
        </div>
      </section>

      <section className={styles.section} aria-label="后端组件状态">
        <div className={styles.sectionHead}>
          <Typography.Title heading={6} className={styles.sectionTitle}>
            宿主透传组件态
          </Typography.Title>
          <span className={styles.sectionSub}>按依赖顺序与宿主接线链对齐</span>
        </div>
        {keys.length === 0 ? (
          <Empty
            title="宿主没有传入组件状态"
            description="宿主可能还没读取成功，或接口没有返回 components 字段。请到「框架概览」查看原始响应。"
          />
        ) : (
          <ul className={styles.statusList}>
            {keys.map((key) => {
              const entry = components?.[key];
              const meta = componentMeta(entry);
              return (
                <li key={key} className={styles.statusRow}>
                  <div className={styles.statusLeft}>
                    <span className={styles.statusName}>{COMPONENT_LABELS[key] ?? key}</span>
                    <Tag size="small" color={statusTone(entry?.status)}>
                      {statusText(entry?.status)}
                    </Tag>
                  </div>
                  <span className={styles.statusMeta}>
                    {meta === '' ? '未提供版本或端点' : mono(meta)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

function readTokenSamples(): { name: string; value: string }[] {
  const computed = window.getComputedStyle(document.body);
  return TOKEN_NAMES.map((name) => ({ name, value: computed.getPropertyValue(name).trim() }));
}

function ConfigView() {
  const [themeMode, setThemeMode] = React.useState(() => document.body.getAttribute('theme-mode') ?? '');
  const [samples, setSamples] = React.useState<{ name: string; value: string }[]>(readTokenSamples);

  React.useEffect(() => {
    const observer = new MutationObserver(() => {
      setThemeMode(document.body.getAttribute('theme-mode') ?? '');
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ['theme-mode'] });
    return () => observer.disconnect();
  }, []);

  React.useEffect(() => {
    // 主题变化后重新读一次计算样式，证明变量确实跟着宿主走
    setSamples(readTokenSamples());
  }, [themeMode]);

  return (
    <section className={styles.section} aria-label="主题变量采样">
      <div className={styles.sectionHead}>
        <Typography.Title heading={6} className={styles.sectionTitle}>
          Semi 语义令牌实时采样
        </Typography.Title>
        <Tag size="small" type="ghost" color="grey">
          {themeMode === '' ? 'theme-mode: 浅色（默认）' : `theme-mode: ${themeMode}`}
        </Tag>
      </div>
      <p className={styles.note}>
        色块直接消费宿主提供的 CSS 变量，Remote 不写 token、不改 theme-mode、不覆盖 Semi 选择器；切换顶栏主题可即时观察下方 9 组令牌联动。
      </p>
      <ul className={styles.tokenGrid}>
        {samples.map((sample) => (
          <li key={sample.name} className={styles.tokenCard}>
            <span
              className={styles.swatch}
              style={{ backgroundColor: `var(${sample.name})` }}
              aria-hidden="true"
            />
            <div className={styles.tokenBody}>
              <span className={styles.tokenName}>{sample.name}</span>
              <code className={styles.tokenValue}>{sample.value === '' ? '未定义' : sample.value}</code>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * 复制文本：优先异步剪贴板（仅安全上下文可用），失败退回隐藏 textarea + execCommand。
 * 明文 HTTP 下走的是第二条路径，返回值就是真实成败，用来给用户可执行的提示。
 */
async function copyText(value: string): Promise<boolean> {
  if (typeof navigator.clipboard?.writeText === 'function' && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // 权限被拒或浏览器策略拦截，继续走降级路径
    }
  }

  const previouslyFocused = document.activeElement;
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-1000px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  textarea.setSelectionRange(0, value.length);

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }

  document.body.removeChild(textarea);
  if (previouslyFocused instanceof HTMLElement) {
    previouslyFocused.focus();
  }
  return copied;
}

function CopyableEndpoint({ label, value }: { label: string; value: string }) {
  const [state, setState] = React.useState<'idle' | 'copied' | 'failed'>('idle');

  return (
    <div className={styles.copyCard}>
      <span className={styles.copyLabel}>{label}</span>
      <code className={styles.copyValue}>{value}</code>
      <div className={styles.copyAction}>
        <Button
          size="small"
          theme="light"
          icon={state === 'copied' ? <IconTick /> : <IconCopy />}
          aria-label={`复制${label}`}
          onClick={() => {
            void copyText(value).then((ok) => setState(ok ? 'copied' : 'failed'));
          }}
        >
          {state === 'copied' ? '已复制' : '复制'}
        </Button>
      </div>
      {state === 'failed' ? (
        <span className={styles.copyState} role="status" aria-live="polite">
          复制失败，请手动选中文本复制
        </span>
      ) : (
        <span className={styles.srOnly} role="status" aria-live="polite">
          {state === 'copied' ? `${label}已复制` : ''}
        </span>
      )}
    </div>
  );
}

function PageView({ status, session }: SlotProps) {
  const mcpEndpoint = status.components?.mcp?.endpoint;
  const remoteEndpoint = status.components?.federation?.endpoint;
  const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const clipboardAvailable = typeof navigator.clipboard?.writeText === 'function';

  const envFacts = [
    { key: '页面来源', value: mono(window.location.origin) },
    { key: 'document.baseURI', value: mono(document.baseURI) },
    { key: '传输协议', value: mono(window.location.protocol) },
    { key: '安全上下文', value: window.isSecureContext ? '是（SecureContext）' : '否（明文 HTTP 兼容模式）' },
    { key: '实时连接预期', value: mono(wsProtocol) },
    { key: '异步剪贴板 API', value: clipboardAvailable ? '可用' : '不可用（已启用降级复制）' },
    { key: '当前会话', value: `${session.username} · ${roleLabel(session.role)}` },
  ];

  return (
    <div className={styles.pageLayout}>
      <section className={styles.section} aria-label="端点与复制">
        <div className={styles.sectionHead}>
          <Typography.Title heading={6} className={styles.sectionTitle}>
            服务端点快捷复制
          </Typography.Title>
          <span className={styles.sectionSub}>支持 HTTPS 剪贴板与明文 HTTP 降级路径</span>
        </div>
        <div className={styles.copyList}>
          {mcpEndpoint === undefined ? (
            <p className={styles.note}>宿主没有提供 MCP 端点。</p>
          ) : (
            <CopyableEndpoint label="MCP 端点" value={mcpEndpoint} />
          )}
          {remoteEndpoint === undefined ? (
            <p className={styles.note}>宿主没有提供 Remote 入口。</p>
          ) : (
            <CopyableEndpoint label="Remote 入口" value={remoteEndpoint} />
          )}
        </div>
      </section>

      <section className={styles.section} aria-label="浏览器与传输">
        <div className={styles.sectionHead}>
          <Typography.Title heading={6} className={styles.sectionTitle}>
            浏览器运行环境
          </Typography.Title>
          <span className={styles.sectionSub}>明文 HTTP 为受支持部署方式，不禁用功能</span>
        </div>
        <div className={styles.factList}>
          {envFacts.map((fact) => (
            <div key={fact.key} className={styles.factRow}>
              <span className={styles.factKey}>{fact.key}</span>
              <span className={styles.factValue}>{fact.value}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

/** 随包框架验证 Remote：三个插槽共用同一个组件，按 slot 分发内容 */
export default function Remote(props: SlotProps) {
  const identity = useIdentity(props.host);
  const { report, slot } = props;

  React.useEffect(() => {
    report({
      slot,
      id: remoteMeta.id,
      protocolVersion: remoteMeta.protocolVersion,
      reactVersion: identity.reactVersion,
      semiVersion: identity.semiVersion,
      sameReactInstance: identity.sameReactInstance,
      sameSemiInstance: identity.sameSemiInstance,
    });
  }, [report, slot, identity]);

  return (
    <div className={styles.root}>
      {props.slot === 'dashboard' ? <DashboardView {...props} /> : null}
      {props.slot === 'config' ? <ConfigView /> : null}
      {props.slot === 'page' ? <PageView {...props} /> : null}
    </div>
  );
}
