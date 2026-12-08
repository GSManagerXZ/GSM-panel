import { Tag } from '@douyinfe/semi-ui';
import {
  AUTH_LABELS,
  PARAMETER_LOCATION_LABELS,
  type ApiAuth,
  type ApiField,
  type ApiOperation,
  type ApiResponse,
} from '../lib/openapi';
import styles from '../pages/page.module.css';

/** 响应结构最多列出这么多字段，其余只报数量，避免一行拉得过长 */
const RESPONSE_FIELD_LIMIT = 8;

/** 只使用 Semi 已有的语义色，不自定义色值 */
type TagTone = 'grey' | 'amber' | 'blue' | 'violet' | 'red' | 'green';

const AUTH_TAG_COLOR: Record<ApiAuth, TagTone> = {
  public: 'grey',
  apiKey: 'amber',
  sessionCookie: 'blue',
  other: 'grey',
};

/** 方法只按「只读 / 写入 / 删除」着色，其余用中性灰；不用装饰性配色 */
function methodClassName(method: string): string {
  if (method === 'DELETE') {
    return styles.methodDelete;
  }
  if (method === 'GET') {
    return styles.methodRead;
  }
  return styles.methodWrite;
}

function statusColor(status: string): TagTone {
  if (status.startsWith('2')) {
    return 'green';
  }
  if (status.startsWith('3')) {
    return 'blue';
  }
  if (status.startsWith('4') || status.startsWith('5')) {
    return 'red';
  }
  return 'grey';
}

/** 折叠面板标题：方法、路径、用途与鉴权方式，收起时也能比对 */
export function ApiOperationHeader({ operation }: { operation: ApiOperation }) {
  return (
    <div className={styles.opHead}>
      <span className={`${styles.mono} ${styles.opMethod} ${methodClassName(operation.method)}`}>
        {operation.method}
      </span>
      <code className={styles.opPath} translate="no">
        {operation.path}
      </code>
      <span className={styles.opSummary}>{operation.summary}</span>
      <Tag size="small" type="ghost" color={AUTH_TAG_COLOR[operation.auth]}>
        {AUTH_LABELS[operation.auth]}
      </Tag>
    </div>
  );
}

function FieldRow({ field }: { field: ApiField }) {
  return (
    <li className={styles.fieldItem}>
      <div className={styles.fieldHead}>
        <code className={styles.fieldName} translate="no">
          {field.name}
        </code>
        <span className={styles.fieldType}>{field.type}</span>
        {field.required ? (
          <Tag size="small" color="amber">
            必填
          </Tag>
        ) : (
          <span className={styles.metaText}>可选</span>
        )}
      </div>
      {field.description === undefined ? null : (
        <p className={styles.fieldDesc}>{field.description}</p>
      )}
      {field.constraints.length === 0 ? null : (
        <p className={styles.note}>{field.constraints.join(' · ')}</p>
      )}
    </li>
  );
}

function ResponseRow({ response }: { response: ApiResponse }) {
  const fields =
    response.fields.length === 0
      ? ''
      : `字段 ${response.fields
          .slice(0, RESPONSE_FIELD_LIMIT)
          .map((field) => `${field.name}（${field.type}）`)
          .join('、')}${
          response.fields.length > RESPONSE_FIELD_LIMIT
            ? ` 等 ${response.fields.length} 个`
            : ''
        }`;
  const meta = [
    response.mediaTypes.join('、'),
    response.schema,
    response.headers.length === 0 ? '' : `响应头 ${response.headers.join('、')}`,
    fields,
  ]
    .filter((part) => part !== '')
    .join(' · ');

  return (
    <li className={styles.responseItem}>
      <div className={styles.responseHead}>
        <Tag size="small" color={statusColor(response.status)}>
          {response.status}
        </Tag>
        <span className={styles.responseDesc}>{response.description}</span>
      </div>
      {meta === '' ? null : <p className={styles.responseMeta}>{meta}</p>}
    </li>
  );
}

/** 单个接口的展开内容：用途、鉴权、参数、请求体与响应，全部来自文档本身 */
export function ApiOperationBody({ operation }: { operation: ApiOperation }) {
  const requestBody = operation.requestBody;

  return (
    <div className={styles.opBody}>
      {operation.description === undefined ? null : (
        <p className={styles.opDesc}>{operation.description}</p>
      )}

      <p className={styles.opAuthLine}>
        <span className={styles.filterLabel}>鉴权</span>
        <span className={styles.mono} translate="no">
          {operation.authDetail}
        </span>
      </p>

      <h4 className={styles.opSectionTitle}>参数</h4>
      {operation.parameters.length === 0 ? (
        <p className={styles.note}>该接口没有 path、query、header 或 cookie 参数。</p>
      ) : (
        <ul className={styles.fieldList}>
          {operation.parameters.map((parameter) => (
            <li className={styles.fieldItem} key={`${parameter.location}:${parameter.name}`}>
              <div className={styles.fieldHead}>
                <code className={styles.fieldName} translate="no">
                {parameter.name}
              </code>
                <span className={styles.fieldType}>{parameter.type}</span>
                <span className={styles.metaText}>
                  {PARAMETER_LOCATION_LABELS[parameter.location] ?? parameter.location}
                </span>
                {parameter.required ? (
                  <Tag size="small" color="amber">
                    必填
                  </Tag>
                ) : (
                  <span className={styles.metaText}>可选</span>
                )}
              </div>
              {parameter.description === undefined ? null : (
                <p className={styles.fieldDesc}>{parameter.description}</p>
              )}
              {parameter.constraints.length === 0 ? null : (
                <p className={styles.note}>{parameter.constraints.join(' · ')}</p>
              )}
            </li>
          ))}
        </ul>
      )}

      <h4 className={styles.opSectionTitle}>请求体</h4>
      {requestBody === undefined ? (
        <p className={styles.note}>该接口没有请求体。</p>
      ) : (
        <>
          <p className={styles.metaText}>
            {requestBody.mediaType} · {requestBody.required ? '必填' : '可选'} ·{' '}
            {requestBody.fields.length === 0
              ? '文档没有列出字段结构'
              : `${requestBody.fields.length} 个字段`}
          </p>
          {requestBody.fields.length === 0 ? null : (
            <ul className={styles.fieldList}>
              {requestBody.fields.map((field) => (
                <FieldRow field={field} key={field.name} />
              ))}
            </ul>
          )}
        </>
      )}

      <h4 className={styles.opSectionTitle}>响应</h4>
      {operation.responses.length === 0 ? (
        <p className={styles.note}>文档未提供响应说明。</p>
      ) : (
        <ul className={styles.responseList}>
          {operation.responses.map((response) => (
            <ResponseRow response={response} key={response.status} />
          ))}
        </ul>
      )}
    </div>
  );
}
