import { useRef, useState } from 'react';
import { Button, Card, Tag } from '@douyinfe/semi-ui';
import { IconArrowLeft, IconCopy } from '@douyinfe/semi-icons';
import { PageHeader } from '../components/PageHeader';
import { DocsGuideButton } from '../components/docsGuide/DocsGuideButton';
import { RestApiPanel } from '../components/RestApiPanel';
import { copyWithNotice } from '../lib/clipboard';
import styles from './page.module.css';

const REST_BASE_PATH = '/api/v1';
const AUTH_HEADER_SAMPLE = 'Authorization: Bearer <API_KEY>';

interface ApiDocsPageProps {
  onBack: () => void;
}

/**
 * 独立 API 接口页（#/api，不放入顶栏，仅从个人中心对应卡片一键进入）。
 * 展示 REST / MCP 接入地址、调用示例与随面板编译嵌入的 OpenAPI 3.1 只读文档。
 */
export function ApiDocsPage({ onBack }: ApiDocsPageProps) {
  const [restNotice, setRestNotice] = useState<string | null>(null);
  const [mcpNotice, setMcpNotice] = useState<string | null>(null);

  const restBaseRef = useRef<HTMLDivElement | null>(null);
  const restHeaderRef = useRef<HTMLDivElement | null>(null);
  const restSampleRef = useRef<HTMLDivElement | null>(null);
  const mcpEndpointRef = useRef<HTMLDivElement | null>(null);
  const mcpHeaderRef = useRef<HTMLDivElement | null>(null);

  const baseURL = `${window.location.origin}${REST_BASE_PATH}`;
  const mcpEndpoint = `${window.location.origin}/mcp`;
  const curlSample = `curl -sS -H "${AUTH_HEADER_SAMPLE}" ${baseURL}/version`;

  const copyRest = async (text: string, label: string, node: HTMLElement | null) => {
    setRestNotice(await copyWithNotice(text, label, node));
  };

  const copyMcp = async (text: string, label: string, node: HTMLElement | null) => {
    setMcpNotice(await copyWithNotice(text, label, node));
  };

  return (
    <div className={styles.page}>
      <Button
        theme="borderless"
        icon={<IconArrowLeft />}
        className={styles.backLink}
        onClick={onBack}
      >
        返回个人中心
      </Button>

      <PageHeader
        title="API 接口"
        guideId="rest-api"
        badge={
          <Tag size="small" type="light" color="blue">
            OpenAPI 3.1 · 只读文档
          </Tag>
        }
        description="汇总本面板的 REST API 与 MCP 接入地址、调用示例及运行时嵌入的 OpenAPI 3.1 契约。API Key 在「个人中心」签发与撤销，本页不显示密钥明文，也不发起在线调试请求。"
      />

      <div className={styles.gridTwo}>
        <Card
          className={styles.card}
          title="REST API 接入"
          headerExtraContent={
            <div className={styles.actions}>
              <DocsGuideButton articleId="rest-api" variant="icon" />
              <Tag size="small" type="ghost" color="grey">
                {window.location.protocol === 'https:' ? 'HTTPS' : 'HTTP'}
              </Tag>
            </div>
          }
        >
          <p className={styles.sectionHint}>
            对接接口使用 Bearer API Key 鉴权；浏览器会话接口需登录后的会话 Cookie，写操作要求 Origin 同源。
          </p>

          <div className={styles.codeRow}>
            <span className={styles.codeLabel}>基地址</span>
            <div className={styles.codeBox} ref={restBaseRef}>
              <code translate="no">{baseURL}</code>
            </div>
            <Button
              size="small"
              icon={<IconCopy />}
              aria-label="复制 REST 基地址"
              onClick={() => void copyRest(baseURL, 'REST 基地址', restBaseRef.current)}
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
              onClick={() => void copyRest(AUTH_HEADER_SAMPLE, '请求头示例', restHeaderRef.current)}
            >
              复制
            </Button>
          </div>

          <div className={styles.codeRow}>
            <span className={styles.codeLabel}>示例</span>
            <div className={styles.codeBox} ref={restSampleRef}>
              <code translate="no">{curlSample}</code>
            </div>
            <Button
              size="small"
              icon={<IconCopy />}
              aria-label="复制 curl 调用示例"
              onClick={() => void copyRest(curlSample, '调用示例', restSampleRef.current)}
            >
              复制
            </Button>
          </div>

          <p className={styles.downloadStatus} role="status" aria-live="polite">
            {restNotice ?? '示例调用 GET /api/v1/version，只读且不改变面板状态；请替换 <API_KEY> 为已签发密钥。'}
          </p>
        </Card>

        <Card
          className={styles.card}
          title="MCP 接入"
          headerExtraContent={
            <div className={styles.actions}>
              <DocsGuideButton articleId="mcp-server" variant="icon" />
              <Tag size="small" type="ghost" color="grey">
                Streamable HTTP
              </Tag>
            </div>
          }
        >
          <p className={styles.sectionHint}>
            MCP 与 REST 共用同一把 API Key，撤销后两边立即失效；账号、审计和日志端点不注册为 MCP 工具。
          </p>

          <div className={styles.codeRow}>
            <span className={styles.codeLabel}>端点</span>
            <div className={styles.codeBox} ref={mcpEndpointRef}>
              <code translate="no">{mcpEndpoint}</code>
            </div>
            <Button
              size="small"
              icon={<IconCopy />}
              aria-label="复制 MCP 端点"
              onClick={() => void copyMcp(mcpEndpoint, 'MCP 端点', mcpEndpointRef.current)}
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
              onClick={() => void copyMcp(AUTH_HEADER_SAMPLE, '请求头示例', mcpHeaderRef.current)}
            >
              复制
            </Button>
          </div>

          <p className={styles.downloadStatus} role="status" aria-live="polite">
            {mcpNotice ?? '当前提供只读工具 get_panel_version；不要把密钥拼接进 URL 或提交到代码仓库。'}
          </p>
        </Card>
      </div>

      <RestApiPanel />
    </div>
  );
}
