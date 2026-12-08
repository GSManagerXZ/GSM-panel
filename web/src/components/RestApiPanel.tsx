import { useCallback, useMemo, useRef, useState } from 'react';
import {
  Banner,
  Button,
  Card,
  Collapse,
  Empty,
  Input,
  Radio,
  RadioGroup,
  Skeleton,
  Tag,
  Typography,
} from '@douyinfe/semi-ui';
import { IconCopy, IconDownload, IconRefresh, IconSearch } from '@douyinfe/semi-icons';
import { OPENAPI_DOC_PATH, OPENAPI_DOWNLOAD_NAME, fetchOpenAPIDocument } from '../api/docs';
import { useApiResource } from '../hooks/useApiResource';
import { copyWithNotice } from '../lib/clipboard';
import {
  filterApiOperations,
  groupApiOperations,
  operationMatchesKeyword,
  parseOpenAPIDocument,
  type ApiAuthFilter,
} from '../lib/openapi';
import { ApiOperationBody, ApiOperationHeader } from './ApiOperation';
import styles from '../pages/page.module.css';

const REST_BASE_PATH = '/api/v1';
const REST_HEADER_SAMPLE = 'Authorization: Bearer <API_KEY>';

const AUTH_FILTERS: { value: ApiAuthFilter; label: string }[] = [
  { value: 'apiKey', label: '对接接口' },
  { value: 'public', label: '公开' },
  { value: 'sessionCookie', label: '浏览器会话' },
  { value: 'all', label: '全部' },
];

const PLACEHOLDER_NOTE =
  '示例里的 <API_KEY> 是占位符，请替换为已签发的密钥；不要把密钥放进 URL 或提交到版本库。';

interface RestApiPanelProps {
  /** 独立 API 页面已将 REST/MCP 接入地址单独置顶时，本卡片只专注展示 OpenAPI 接口文档 */
  docsOnly?: boolean;
}

/**
 * REST API 对接与 OpenAPI 接口文档面板。
 * 文档来自面板编译时嵌入的 /api/v1/openapi.json，页面只读展示，
 * 不在这里发起接口调用，也不请求文档里出现的外部链接。
 */
export function RestApiPanel({ docsOnly = false }: RestApiPanelProps) {
  const load = useCallback(async () => parseOpenAPIDocument(await fetchOpenAPIDocument()), []);
  const resource = useApiResource(load);
  const doc = resource.data;

  const [notice, setNotice] = useState<string | null>(null);
  const [authFilter, setAuthFilter] = useState<ApiAuthFilter | null>(null);
  const [keyword, setKeyword] = useState('');
  const baseRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const sampleRef = useRef<HTMLDivElement | null>(null);

  const baseURL = `${window.location.origin}${REST_BASE_PATH}`;
  const sample = `curl -sS -H "${REST_HEADER_SAMPLE}" ${baseURL}/version`;

  const apiKeyCount = doc === undefined ? 0 : filterApiOperations(doc.operations, 'apiKey').length;
  const activeFilter: ApiAuthFilter = authFilter ?? (apiKeyCount > 0 ? 'apiKey' : 'all');

  const filtered = useMemo(() => {
    if (doc === undefined) {
      return [];
    }
    return filterApiOperations(doc.operations, activeFilter).filter((operation) =>
      operationMatchesKeyword(operation, keyword),
    );
  }, [doc, activeFilter, keyword]);
  const groups = useMemo(() => groupApiOperations(filtered), [filtered]);

  const copy = async (text: string, label: string, node: HTMLElement | null) => {
    setNotice(await copyWithNotice(text, label, node));
  };

  const downloadDocument = () => {
    const link = document.createElement('a');
    link.href = OPENAPI_DOC_PATH;
    link.download = OPENAPI_DOWNLOAD_NAME;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setNotice('已向浏览器发起原始 OpenAPI JSON 下载；完成情况以浏览器下载列表为准。');
  };

  const firstLoading = doc === undefined && resource.error === undefined;
  const firstFailed = doc === undefined && resource.error !== undefined;
  const metaLine =
    doc === undefined
      ? `来源 GET ${OPENAPI_DOC_PATH}`
      : `来源 GET ${OPENAPI_DOC_PATH} · OpenAPI ${doc.specVersion} · 文档版本 ${doc.version} · 共 ${doc.operations.length} 个接口`;

  return (
    <Card
      className={styles.card}
      title={docsOnly ? 'OpenAPI 接口文档' : 'REST API 对接'}
      headerExtraContent={
        <Tag size="small" type="ghost" color="grey">
          {doc === undefined ? 'OpenAPI 3.1' : `OpenAPI ${doc.specVersion}`}
        </Tag>
      }
    >
      {docsOnly ? null : (
        <>
          <p className={styles.sectionHint}>
            REST 与 MCP 共用同一把 API Key，撤销后两边立即失效；这里不显示、不保存密钥明文。
          </p>

          <div className={styles.codeGroup}>
            <div className={styles.codeRow}>
              <span className={styles.codeLabel}>基地址</span>
              <div className={styles.codeBox} ref={baseRef}>
                <code translate="no">{baseURL}</code>
              </div>
              <Button
                size="small"
                icon={<IconCopy />}
                aria-label="复制 REST 基地址"
                onClick={() => copy(baseURL, 'REST 基地址', baseRef.current)}
              >
                复制
              </Button>
            </div>

            <div className={styles.codeRow}>
              <span className={styles.codeLabel}>请求头</span>
              <div className={styles.codeBox} ref={headerRef}>
                <code translate="no">{REST_HEADER_SAMPLE}</code>
              </div>
              <Button
                size="small"
                icon={<IconCopy />}
                aria-label="复制 REST Authorization 请求头示例"
                onClick={() => copy(REST_HEADER_SAMPLE, '请求头示例', headerRef.current)}
              >
                复制
              </Button>
            </div>

            <div className={styles.codeRow}>
              <span className={styles.codeLabel}>示例</span>
              <div className={styles.codeBox} ref={sampleRef}>
                <code translate="no">{sample}</code>
              </div>
              <Button
                size="small"
                icon={<IconCopy />}
                aria-label="复制带 Bearer 的版本查询示例"
                onClick={() => copy(sample, '调用示例', sampleRef.current)}
              >
                复制
              </Button>
            </div>
          </div>

          <p className={styles.downloadStatus} role="status" aria-live="polite">
            {notice ?? PLACEHOLDER_NOTE}
          </p>

          <p className={styles.note} style={{ marginTop: 6 }}>
            示例调用 GET /api/v1/version，只读且不改变面板状态。浏览器会话接口（用户管理、审计、日志等）需要登录后的会话
            Cookie，并按要求具备相应角色；API Key 不能替代浏览器会话。登录和写操作还要求 Origin 与面板地址同源，GET
            查询不校验 Origin。这些接口见下方「浏览器会话」分组。
          </p>
        </>
      )}

      <div className={docsOnly ? styles.stack : styles.docsBlock}>
        {docsOnly ? (
          <div className={styles.docsHead}>
            <div className={styles.stackTight}>
              <span className={styles.metaText}>{metaLine}</span>
              {notice === null ? null : (
                <span className={styles.metaText} role="status" aria-live="polite">
                  {notice}
                </span>
              )}
            </div>
            <div className={styles.actions}>
              <Button
                size="small"
                theme="borderless"
                type="tertiary"
                icon={<IconRefresh />}
                loading={resource.phase === 'loading'}
                onClick={resource.reload}
              >
                刷新文档
              </Button>
            </div>
          </div>
        ) : (
          <div className={styles.docsHead}>
            <div className={styles.stackTight}>
              <Typography.Title heading={5} component="h2" className={styles.sectionTitle}>
                接口文档
              </Typography.Title>
              <span className={styles.metaText}>{metaLine}</span>
            </div>
            <div className={styles.actions}>
              <Button
                size="small"
                theme="borderless"
                type="tertiary"
                icon={<IconRefresh />}
                loading={resource.phase === 'loading'}
                onClick={resource.reload}
              >
                刷新
              </Button>
              <Button
                size="small"
                theme="light"
                icon={<IconDownload />}
                onClick={downloadDocument}
              >
                下载 OpenAPI JSON
              </Button>
            </div>
          </div>
        )}

        {resource.error === undefined ? null : (
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            title="读取接口文档失败"
            description={`${resource.error}${
              doc === undefined ? '' : '；当前显示上一次成功读取的文档，可刷新重试。'
            }`}
          />
        )}

        {firstFailed ? (
          <div className={styles.actions}>
            <Button icon={<IconRefresh />} onClick={resource.reload}>
              重试读取
            </Button>
          </div>
        ) : null}

        {firstLoading ? (
          <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
            <span className={styles.metaText}>正在读取接口文档…</span>
          </div>
        ) : null}

        {doc === undefined ? null : (
          <>
            {doc.description === undefined ? null : (
              <p className={styles.docsIntro}>{doc.description}</p>
            )}

            <div className={styles.docsToolbar}>
              <RadioGroup
                type="button"
                value={activeFilter}
                aria-label="按鉴权方式筛选接口"
                onChange={(event) => setAuthFilter(event.target.value as ApiAuthFilter)}
              >
                {AUTH_FILTERS.map((item) => (
                  <Radio value={item.value} key={item.value}>
                    {`${item.label}（${filterApiOperations(doc.operations, item.value).length}）`}
                  </Radio>
                ))}
              </RadioGroup>
              <Input
                className={styles.docsSearch}
                prefix={<IconSearch />}
                showClear
                spellCheck={false}
                autoComplete="off"
                aria-label="按路径、名称或说明筛选接口"
                placeholder="搜索路径、名称或说明"
                value={keyword}
                onChange={setKeyword}
              />
            </div>

            {filtered.length === 0 ? (
              <Empty
                title="当前筛选下没有接口"
                description={
                  keyword.trim() === ''
                    ? '切换上方分组查看其他鉴权方式，或选择「全部」。'
                    : `没有匹配「${keyword.trim()}」的接口，可清空搜索或切换分组。`
                }
              />
            ) : (
              <div className={styles.docsList}>
                {groups.map((group) => (
                  <section
                    className={styles.docsGroup}
                    key={group.name}
                    aria-label={`${group.name} 接口`}
                  >
                    <h3 className={styles.docsGroupTitle}>
                      <span className={styles.mono} translate="no">
                        {group.name}
                      </span>
                      <Tag size="small" type="ghost" color="grey">
                        {group.operations.length} 个接口
                      </Tag>
                    </h3>
                    <Collapse
                      defaultActiveKey={filterApiOperations(group.operations, 'apiKey').map(
                        (operation) => operation.key,
                      )}
                    >
                      {group.operations.map((operation) => (
                        <Collapse.Panel
                          key={operation.key}
                          itemKey={operation.key}
                          header={<ApiOperationHeader operation={operation} />}
                        >
                          <ApiOperationBody operation={operation} />
                        </Collapse.Panel>
                      ))}
                    </Collapse>
                  </section>
                ))}
              </div>
            )}

            <p className={styles.note}>
              文档在面板编译时嵌入，随面板版本更新；页面只读，不在这里发起接口调用，也不请求文档里的外部链接。下载得到的是原始 OpenAPI JSON，与这里展示的是同一份文档。
            </p>
          </>
        )}
      </div>
    </Card>
  );
}
