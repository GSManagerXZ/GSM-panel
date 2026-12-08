import * as React from 'react';
import * as SemiUI from '@douyinfe/semi-ui';
import { Button, Empty, Tag, Typography } from '@douyinfe/semi-ui';
import { IconCopy } from '@douyinfe/semi-icons';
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
import { statusTone, statusText, roleLabel, type StatusTone } from '../status/labels';
import styles from './Remote.module.css';

export const remoteMeta: RemoteMeta = {
  id: REMOTE_ID,
  protocolVersion: HOST_PROTOCOL_VERSION,
  compatibleHostRange: HOST_SUPPORTED_REMOTE_RANGE,
  exports: [REMOTE_EXPORT],
};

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

const DOT_CLASS: Record<StatusTone, string> = {
  green: styles.dotGreen,
  amber: styles.dotAmber,
  red: styles.dotRed,
  grey: styles.dotGrey,
};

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

function DashboardView({ status, session }: SlotProps) {
  const components = status.components;
  const keys = components === undefined ? [] : (Object.keys(components) as (keyof PanelComponents)[]);

  return (
    <>
      <section className={styles.section} aria-label="Remote 挂载报告">
        <Typography.Title heading={5} className={styles.sectionTitle}>
          Remote 已接管 Dashboard 插槽
        </Typography.Title>
        <p className={styles.note}>
          以下信息由 Remote 自己生成；组件状态来自宿主传入的 status，Remote 不额外请求接口。
        </p>
        <div className={styles.factGrid}>
          <div className={styles.factItem}>
            <span className={styles.factKey}>Remote ID</span>
            <span className={`${styles.factVal} ${styles.mono}`}>{remoteMeta.id}</span>
          </div>
          <div className={styles.factItem}>
            <span className={styles.factKey}>插槽协议</span>
            <span className={`${styles.factVal} ${styles.mono}`}>{remoteMeta.protocolVersion}</span>
          </div>
          <div className={styles.factItem}>
            <span className={styles.factKey}>兼容宿主范围</span>
            <span className={`${styles.factVal} ${styles.mono}`}>{remoteMeta.compatibleHostRange}</span>
          </div>
          <div className={styles.factItem}>
            <span className={styles.factKey}>导出组件</span>
            <span className={`${styles.factVal} ${styles.mono}`}>{remoteMeta.exports.join('、')}</span>
          </div>
          <div className={styles.factItem}>
            <span className={styles.factKey}>当前会话</span>
            <span className={styles.factVal}>{`${session.username} · ${roleLabel(session.role)}`}</span>
          </div>
        </div>
      </section>

      <section className={styles.section} aria-label="后端组件状态">
        <Typography.Title heading={5} className={styles.sectionTitle}>
          后端组件状态（宿主透传）
        </Typography.Title>
        {keys.length === 0 ? (
          <Empty
            title="宿主没有传入组件状态"
            description="宿主可能还没读取成功，或接口没有返回 components 字段。请到「概览」查看原始响应。"
          />
        ) : (
          <ul className={styles.statusList}>
            {keys.map((key) => {
              const entry = components?.[key];
              const meta = componentMeta(entry);
              const tone = statusTone(entry?.status);
              return (
                <li key={key} className={styles.statusRow}>
                  <span className={styles.statusName}>{COMPONENT_LABELS[key] ?? key}</span>
                  <span className={styles.statusPill}>
                    <span className={`${styles.dot} ${DOT_CLASS[tone]}`} aria-hidden="true" />
                    <Tag size="small" type="light" color={tone}>
                      {statusText(entry?.status)}
                    </Tag>
                  </span>
                  <span className={styles.statusMeta}>
                    {meta === '' ? '未提供版本或端点' : <span className={styles.mono}>{meta}</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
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
      <Typography.Title heading={5} className={styles.sectionTitle}>
        主题由宿主持有，Remote 只读取变量
      </Typography.Title>
      <p className={styles.note}>
        body 的 theme-mode 当前为 {themeMode === '' ? '未设置（浅色）' : `「${themeMode}」`}。Remote 不写 token、不改 theme-mode、不覆盖 Semi 选择器。
      </p>
      <ul className={styles.tokenList}>
        {samples.map((sample) => (
          <li key={sample.name} className={styles.tokenRow}>
            <span
              className={styles.swatch}
              style={{ backgroundColor: `var(${sample.name})` }}
              aria-hidden="true"
            />
            <div className={styles.tokenInfo}>
              <span className={styles.tokenName}>{sample.name}</span>
              <code className={styles.tokenValue}>{sample.value === '' ? '未定义' : sample.value}</code>
            </div>
          </li>
        ))}
      </ul>
      <p className={styles.note}>
        左列色块直接用 var() 绘制；右列是自定义属性的原始值，可能仍是 rgba(var(...)) 形式，这属于 Semi 的正常写法。
      </p>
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
    <div className={styles.copyRow}>
      <span className={styles.copyLabel}>{label}</span>
      <code className={styles.copyValue}>{value}</code>
      <Button
        theme="borderless"
        size="small"
        icon={<IconCopy />}
        aria-label={`复制${label}`}
        onClick={() => {
          void copyText(value).then((ok) => setState(ok ? 'copied' : 'failed'));
        }}
      >
        复制
      </Button>
      {state === 'idle' ? null : (
        <span className={styles.copyState} role="status" aria-live="polite">
          {state === 'copied' ? '已复制' : '复制失败，请手动选中文本复制'}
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

  return (
    <>
      <section className={styles.section} aria-label="端点与复制">
        <Typography.Title heading={5} className={styles.sectionTitle}>
          端点与复制
        </Typography.Title>
        <p className={styles.note}>
          端点取自宿主读取的 status。复制优先用异步剪贴板；明文 HTTP 或权限被拒时退回旧式复制，仍失败会提示手动选中文本。
        </p>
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
        <Typography.Title heading={5} className={styles.sectionTitle}>
          浏览器与传输
        </Typography.Title>
        <div className={styles.factGrid}>
          <div className={styles.factItem}>
            <span className={styles.factKey}>页面来源</span>
            <span className={`${styles.factVal} ${styles.mono}`}>{window.location.origin}</span>
          </div>
          <div className={styles.factItem}>
            <span className={styles.factKey}>传输协议</span>
            <span className={`${styles.factVal} ${styles.mono}`}>{window.location.protocol}</span>
          </div>
          <div className={styles.factItem}>
            <span className={styles.factKey}>安全上下文</span>
            <span className={styles.factVal}>{window.isSecureContext ? '是' : '否'}</span>
          </div>
          <div className={styles.factItem}>
            <span className={styles.factKey}>实时连接预期</span>
            <span className={`${styles.factVal} ${styles.mono}`}>{wsProtocol}</span>
          </div>
          <div className={styles.factItem}>
            <span className={styles.factKey}>异步剪贴板 API</span>
            <span className={styles.factVal}>{clipboardAvailable ? '可用' : '不可用，复制走降级路径'}</span>
          </div>
          <div className={styles.factItem}>
            <span className={styles.factKey}>当前会话</span>
            <span className={styles.factVal}>{`${session.username} · ${roleLabel(session.role)}`}</span>
          </div>
          <div className={`${styles.factItem} ${styles.factItemWide}`}>
            <span className={styles.factKey}>document.baseURI</span>
            <span className={`${styles.factVal} ${styles.mono}`}>{document.baseURI}</span>
          </div>
        </div>
        <p className={styles.note}>
          明文 HTTP 是可正式使用的部署方式；上表只描述浏览器事实，不代表功能被禁用。
        </p>
      </section>
    </>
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
