import { useCallback, useMemo, useState } from 'react';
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
} from '@douyinfe/semi-ui';
import { IconDownload, IconRefresh, IconSearch } from '@douyinfe/semi-icons';
import { OPENAPI_DOC_PATH, OPENAPI_DOWNLOAD_NAME, fetchOpenAPIDocument } from '../api/docs';
import { useApiResource } from '../hooks/useApiResource';
import {
  filterApiOperations,
  groupApiOperations,
  operationMatchesKeyword,
  parseOpenAPIDocument,
  type ApiAuthFilter,
} from '../lib/openapi';
import { ApiOperationBody, ApiOperationHeader } from './ApiOperation';
import styles from '../pages/page.module.css';

const AUTH_FILTERS: { value: ApiAuthFilter; label: string }[] = [
  { value: 'apiKey', label: '对接接口' },
  { value: 'public', label: '公开' },
  { value: 'sessionCookie', label: '浏览器会话' },
  { value: 'all', label: '全部' },
];

/**
 * OpenAPI 3.1 只读接口文档面板。
 * 文档来自面板编译时嵌入的 GET /api/v1/openapi.json，页面只读展示，
 * 不在这里发起接口调用，也不请求文档里出现的外部链接。
 */
export function RestApiPanel() {
  const load = useCallback(async () => parseOpenAPIDocument(await fetchOpenAPIDocument()), []);
  const resource = useApiResource(load);
  const doc = resource.data;

  const [notice, setNotice] = useState<string | null>(null);
  const [authFilter, setAuthFilter] = useState<ApiAuthFilter | null>(null);
  const [keyword, setKeyword] = useState('');

  // 默认只看需要 API Key 的对接接口；文档里暂时没有这类接口时退回全部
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
      title="OpenAPI 接口文档"
      headerExtraContent={
        <div className={styles.actions}>
          <Tag size="small" type="ghost" color="grey">
            {doc === undefined ? 'OpenAPI 3.1' : `OpenAPI ${doc.specVersion}`}
          </Tag>
          <Button
            size="small"
            theme="borderless"
            icon={<IconRefresh />}
            loading={resource.phase === 'loading'}
            onClick={resource.reload}
          >
            刷新
          </Button>
          <Button
            size="small"
            theme="borderless"
            icon={<IconDownload />}
            onClick={downloadDocument}
          >
            下载 OpenAPI JSON
          </Button>
        </div>
      }
    >
      <div className={styles.docsBlock}>
        <span className={styles.metaText}>{metaLine}</span>

        {notice === null ? null : (
          <p className={styles.downloadStatus} role="status" aria-live="polite">
            {notice}
          </p>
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
                buttonSize="small"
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
              <div className={styles.emptyBlock}>
                <Empty
                  title="当前筛选下没有接口"
                  description={
                    keyword.trim() === ''
                      ? '切换上方分组查看其他鉴权方式，或选择「全部」。'
                      : `没有匹配「${keyword.trim()}」的接口，可清空搜索或切换分组。`
                  }
                />
              </div>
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
                      <span className={styles.countBadge}>{group.operations.length}</span>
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
