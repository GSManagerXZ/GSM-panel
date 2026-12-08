import { useRef, useState } from 'react';
import { Button, Card, Tag } from '@douyinfe/semi-ui';
import { IconCode, IconCopy, IconDownload, IconKey } from '@douyinfe/semi-icons';
import { OPENAPI_DOC_PATH, OPENAPI_DOWNLOAD_NAME } from '../api/docs';
import { PageHeader } from '../components/PageHeader';
import { RestApiPanel } from '../components/RestApiPanel';
import { copyWithNotice } from '../lib/clipboard';
import type { PanelRoute } from '../routes';
import styles from './page.module.css';

const REST_BASE_PATH = '/api/v1';
const AUTH_HEADER_SAMPLE = 'Authorization: Bearer <API_KEY>';
const REST_PLACEHOLDER_NOTE =
  '示例里的 <API_KEY> 是占位符，请替换为已签发的密钥；不要把密钥放进 URL 或提交到版本库。';
const MCP_PLACEHOLDER_NOTE =
  '请求头里的 <API_KEY> 是占位符，请替换为已签发的密钥；不要把密钥粘贴到 URL 或共享给他人。';

interface ApiDocsPageProps {
  onNavigate?: (route: PanelRoute) => void;
}

/**
 * 独立 API 接口页：集中展示 REST API 基地址、MCP 连接地址与完整 OpenAPI 3.1 只读文档。
 * 密钥签发与撤销仍在「个人中心」完成，本页不保存、不回显任何密钥明文。
 */
export function ApiDocsPage({ onNavigate }: ApiDocsPageProps) {
  const [restNotice, setRestNotice] = useState<string | null>(null);
  const [mcpNotice, setMcpNotice] = useState<string | null>(null);

  const restBaseRef = useRef<HTMLDivElement | null>(null);
  const restHeaderRef = useRef<HTMLDivElement | null>(null);
  const restSampleRef = useRef<HTMLDivElement | null>(null);
  const mcpEndpointRef = useRef<HTMLDivElement | null>(null);
  const mcpHeaderRef = useRef<HTMLDivElement | null>(null);

  const origin = window.location.origin;
  const protocolLabel = window.location.protocol === 'https:' ? 'HTTPS' : 'HTTP';
  const restBaseURL = `${origin}${REST_BASE_PATH}`;
  const restSample = `curl -sS -H "${AUTH_HEADER_SAMPLE}" ${restBaseURL}/version`;
  const mcpEndpoint = `${origin}/mcp`;

  const copyRest = async (text: string, label: string, node: HTMLElement | null) => {
    setRestNotice(await copyWithNotice(text, label, node));
  };

  const copyMcp = async (text: string, label: string, node: HTMLElement | null) => {
    setMcpNotice(await copyWithNotice(text, label, node));
  };

  const openProfileKeys = () => {
    if (onNavigate !== undefined) {
      onNavigate('me');
    } else {
      window.location.hash = '#/me';
    }
  };

  const downloadOpenAPI = () => {
    const link = document.createElement('a');
    link.href = OPENAPI_DOC_PATH;
    link.download = OPENAPI_DOWNLOAD_NAME;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setRestNotice('已向浏览器发起原始 OpenAPI JSON 下载；完成情况以浏览器下载列表为准。');
  };

  return (
    <div className={styles.page}>
      <PageHeader
        title="API 接口"
        icon={<IconCode />}
        badge={
          <>
            <Tag size="small" type="ghost" color="blue">
              REST &amp; MCP
            </Tag>
            <Tag size="small" type="ghost" color="grey">
              {protocolLabel}
            </Tag>
          </>
        }
        description="集中查看 REST API 接口地址、MCP Streamable HTTP 接入地址与面板随包 OpenAPI 3.1 只读文档。REST 与 MCP 共用同一把 API Key，撤销后两边立即失效。"
        actions={
          <>
            <Button icon={<IconDownload />} onClick={downloadOpenAPI}>
              下载 OpenAPI JSON
            </Button>
            <Button theme="solid" type="primary" icon={<IconKey />} onClick={openProfileKeys}>
              管理我的 API Key
            </Button>
          </>
        }
      />

      <div className={styles.gridTwo}>
        <Card
          className={styles.card}
          title="REST API 接入地址"
          headerExtraContent={
            <Tag size="small" type="ghost" color="grey">
              OpenAPI 3.1
            </Tag>
          }
        >
          <p className={styles.sectionHint}>
            当前访问：{protocolLabel} · 鉴权方式：Bearer Token（仅标记为 API Key 的对接接口）
          </p>

          <div className={styles.codeGroup}>
            <div className={styles.codeRow}>
              <span className={styles.codeLabel}>基地址</span>
              <div className={styles.codeBox} ref={restBaseRef}>
                <code translate="no">{restBaseURL}</code>
              </div>
              <Button
                size="small"
                icon={<IconCopy />}
                aria-label="复制 REST 基地址"
                onClick={() => copyRest(restBaseURL, 'REST 基地址', restBaseRef.current)}
              >
                复制
              </Button>
            </div>

            <div className={styles.codeRow}>
              <span className={styles.codeLabel}>请求头</span>
              <div className={styles.codeBox} ref={restHeaderRef}>
                <code translate="no">{AUTH_HEADER_SAMPLE}</code>
              </div>
              <Button
                size="small"
                icon={<IconCopy />}
                aria-label="复制 REST Authorization 请求头示例"
                onClick={() => copyRest(AUTH_HEADER_SAMPLE, '请求头示例', restHeaderRef.current)}
              >
                复制
              </Button>
            </div>

            <div className={styles.codeRow}>
              <span className={styles.codeLabel}>示例</span>
              <div className={styles.codeBox} ref={restSampleRef}>
                <code translate="no">{restSample}</code>
              </div>
              <Button
                size="small"
                icon={<IconCopy />}
                aria-label="复制带 Bearer 的版本查询示例"
                onClick={() => copyRest(restSample, '调用示例', restSampleRef.current)}
              >
                复制
              </Button>
            </div>
          </div>

          <p className={styles.downloadStatus} role="status" aria-live="polite">
            {restNotice ?? REST_PLACEHOLDER_NOTE}
          </p>

          <p className={styles.note} style={{ marginTop: 6 }}>
            示例调用 GET /api/v1/version，只读且不改变面板状态。浏览器会话接口（用户管理、审计、日志等）需要登录后的会话
            Cookie 与对应角色，API Key 不能替代浏览器会话；登录与写操作还要求 Origin 同源。
          </p>
        </Card>

        <Card
          className={styles.card}
          title="MCP 连接地址"
          headerExtraContent={
            <Tag size="small" type="ghost" color="grey">
              Streamable HTTP
            </Tag>
          }
        >
          <p className={styles.sectionHint}>
            当前访问：{protocolLabel} · MCP 传输：Streamable HTTP · 与 REST 共用 API Key
          </p>

          <div className={styles.codeGroup}>
            <div className={styles.codeRow}>
              <span className={styles.codeLabel}>地址</span>
              <div className={styles.codeBox} ref={mcpEndpointRef}>
                <code translate="no">{mcpEndpoint}</code>
              </div>
              <Button
                size="small"
                icon={<IconCopy />}
                aria-label="复制 MCP 地址"
                onClick={() => copyMcp(mcpEndpoint, 'MCP 地址', mcpEndpointRef.current)}
              >
                复制
              </Button>
            </div>

            <div className={styles.codeRow}>
              <span className={styles.codeLabel}>请求头</span>
              <div className={styles.codeBox} ref={mcpHeaderRef}>
                <code translate="no">{AUTH_HEADER_SAMPLE}</code>
              </div>
              <Button
                size="small"
                icon={<IconCopy />}
                aria-label="复制 MCP Authorization 请求头示例"
                onClick={() => copyMcp(AUTH_HEADER_SAMPLE, '请求头示例', mcpHeaderRef.current)}
              >
                复制
              </Button>
            </div>
          </div>

          <p className={styles.downloadStatus} role="status" aria-live="polite">
            {mcpNotice ?? MCP_PLACEHOLDER_NOTE}
          </p>

          <p className={styles.note} style={{ marginTop: 6 }}>
            面板 MCP 使用 Streamable HTTP，当前开放只读工具{' '}
            <code className={styles.mono}>get_panel_version</code>；账号、审计和日志端点不注册为 MCP
            工具。需要签发或撤销密钥请点击右上角「管理我的 API Key」。
          </p>
        </Card>
      </div>

      <RestApiPanel docsOnly />
    </div>
  );
}
