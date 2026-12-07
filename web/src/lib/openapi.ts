/**
 * 解析面板自带的 OpenAPI 3.1 文档，供个人中心的接口文档展示。
 *
 * - 只解析文档内的局部引用（#/components/...）；外部引用只标记为「未解析引用」，
 *   页面不会为了展示去请求任何外部地址。
 * - OpenAPI 3.1 允许 $ref 带同级字段（例如具体响应覆盖公共错误结构的 description），
 *   同级字段覆盖被引用结构里的同名值。
 * - 鉴权按本项目契约解释：security 缺省或为空数组表示公开，apiKey 为 Bearer Key，
 *   sessionCookie 为浏览器会话。
 * - 文档结构异常时抛出带中文原因的错误，由调用方作为读取失败展示，不静默吞掉。
 */

export type ApiAuth = 'public' | 'apiKey' | 'sessionCookie' | 'other';

export type ApiAuthFilter = 'apiKey' | 'public' | 'sessionCookie' | 'all';

export interface ApiField {
  /** 字段路径；嵌套对象用 . 连接，数组元素以 [] 结尾 */
  name: string;
  /** 类型的紧凑表示，例如 string·date-time、array<UserSummary> */
  type: string;
  required: boolean;
  description?: string;
  /** 枚举、长度、取值、默认值、只写等可见约束 */
  constraints: string[];
}

export interface ApiParameter extends ApiField {
  /** path、query、header 或 cookie */
  location: string;
}

export interface ApiRequestBody {
  required: boolean;
  mediaType: string;
  fields: ApiField[];
}

export interface ApiResponse {
  status: string;
  description: string;
  mediaTypes: string[];
  /** 响应结构的组件名或类型；没有响应体时为空字符串 */
  schema: string;
  fields: ApiField[];
  headers: string[];
}

export interface ApiOperation {
  /** `GET /api/v1/version`，同时用作折叠面板的稳定 key */
  key: string;
  method: string;
  path: string;
  summary: string;
  description?: string;
  auth: ApiAuth;
  authDetail: string;
  parameters: ApiParameter[];
  requestBody?: ApiRequestBody;
  responses: ApiResponse[];
}

export interface ApiDoc {
  specVersion: string;
  version: string;
  /** 整份文档的使用约定，例如 Origin 同源与请求体上限 */
  description?: string;
  operations: ApiOperation[];
}

export interface ApiOperationGroup {
  /** 去掉公共路径前缀后的第一段，例如 users、audit */
  name: string;
  operations: ApiOperation[];
}

export const AUTH_LABELS: Record<ApiAuth, string> = {
  public: '公开',
  apiKey: 'API Key',
  sessionCookie: '浏览器会话',
  other: '其他认证',
};

export const PARAMETER_LOCATION_LABELS: Record<string, string> = {
  path: '路径参数',
  query: '查询参数',
  header: '请求头参数',
  cookie: 'Cookie 参数',
};

type Json = Record<string, unknown>;

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/** 引用链上限，避免文档里自引用的结构把解析拖死 */
const MAX_REF_DEPTH = 8;

/** 字段展开层数：顶层之外再展开两层，足够读请求体，又不会把页面撑爆 */
const MAX_FIELD_DEPTH = 2;

const PARAMETER_ORDER = ['path', 'query', 'header', 'cookie'];

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  const serialized = JSON.stringify(value);
  return typeof serialized === 'string' ? serialized : String(value);
}

function decodePointerSegment(segment: string): string {
  const raw = segment.replace(/~1/g, '/').replace(/~0/g, '~');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** 取 #/components/... 引用的最后一段作为组件名；外部引用返回 undefined */
function localRefName(ref: string): string | undefined {
  if (!ref.startsWith('#/')) {
    return undefined;
  }
  const segments = ref.slice(2).split('/');
  const last = segments[segments.length - 1];
  return last === undefined || last === '' ? undefined : decodePointerSegment(last);
}
function lookupLocalRef(root: Json, ref: string): unknown {
  if (!ref.startsWith('#/')) {
    return undefined;
  }
  let current: unknown = root;
  for (const segment of ref.slice(2).split('/')) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[decodePointerSegment(segment)];
  }
  return current;
}

/**
 * 跟随局部 $ref，并把 $ref 同级字段浅合并到被引用结构上。
 * 引用指向非对象、越界或外部地址时返回 undefined。
 */
function derefNode(root: Json, input: unknown, depth = 0): ResolvedNode | undefined {
  if (depth > MAX_REF_DEPTH || !isRecord(input)) {
    return undefined;
  }
  const ref = input.$ref;
  if (typeof ref !== 'string') {
    return { node: input };
  }
  const resolved = derefNode(root, lookupLocalRef(root, ref), depth + 1);
  if (resolved === undefined) {
    return undefined;
  }
  const siblings: Json = { ...input };
  delete siblings.$ref;
  return {
    node: Object.keys(siblings).length === 0 ? resolved.node : { ...resolved.node, ...siblings },
  };
}

interface ResolvedNode {
  node: Json;
}

/** 类型的紧凑表示：本地 $ref 用组件名，数组展开元素类型，带 format 的用 · 连接 */
function typeLabel(input: unknown, depth = 0): string {
  if (depth > MAX_FIELD_DEPTH + 1 || !isRecord(input)) {
    return '任意';
  }
  if (typeof input.$ref === 'string') {
    return localRefName(input.$ref) ?? '未解析引用';
  }
  const declared = typeof input.type === 'string' ? input.type : undefined;
  if (declared === 'array') {
    return `array<${typeLabel(input.items, depth + 1)}>`;
  }
  if (declared === 'object' || (declared === undefined && isRecord(input.properties))) {
    return 'object';
  }
  if (declared === undefined) {
    return '任意';
  }
  const format = textOf(input.format);
  return format === undefined ? declared : `${declared}·${format}`;
}

function constraintLabels(schema: Json): string[] {
  const labels: string[] = [];
  if (Array.isArray(schema.enum)) {
    const values = schema.enum.map(formatValue);
    labels.push(
      values.length > 6
        ? `枚举 ${values.slice(0, 6).join('、')} 等 ${values.length} 项`
        : `枚举 ${values.join('、')}`,
    );
  }
  const minLength = numberOf(schema.minLength);
  const maxLength = numberOf(schema.maxLength);
  if (minLength !== undefined || maxLength !== undefined) {
    labels.push(`长度 ${minLength ?? 0}–${maxLength ?? '不限'}`);
  }
  const pattern = textOf(schema.pattern);
  if (pattern !== undefined) {
    labels.push(`匹配 ${pattern}`);
  }
  const minimum = numberOf(schema.minimum);
  const maximum = numberOf(schema.maximum);
  if (minimum !== undefined || maximum !== undefined) {
    labels.push(`取值 ${minimum ?? '不限'}–${maximum ?? '不限'}`);
  }
  if (schema.default !== undefined) {
    labels.push(`默认 ${formatValue(schema.default)}`);
  }
  if (schema.writeOnly === true) {
    labels.push('只写');
  }
  return labels;
}

function collectFields(
  root: Json,
  input: unknown,
  prefix: string,
  depth: number,
  maxDepth: number,
): ApiField[] {
  const resolved = derefNode(root, input);
  if (resolved === undefined || !isRecord(resolved.node.properties)) {
    return [];
  }
  const properties = resolved.node.properties;
  const required = Array.isArray(resolved.node.required)
    ? resolved.node.required.filter(isString)
    : [];
  const fields: ApiField[] = [];
  for (const [property, rawSchema] of Object.entries(properties)) {
    const node = derefNode(root, rawSchema)?.node ?? {};
    const name = prefix === '' ? property : `${prefix}.${property}`;
    fields.push({
      name,
      type: typeLabel(rawSchema),
      required: required.includes(property),
      description: textOf(node.description),
      constraints: constraintLabels(node),
    });
    if (depth >= maxDepth) {
      continue;
    }
    if (typeof node.type === 'string' && node.type === 'array') {
      const items = derefNode(root, node.items)?.node;
      if (items !== undefined && (items.type === 'object' || isRecord(items.properties))) {
        fields.push(...collectFields(root, node.items, `${name}[]`, depth + 1, maxDepth));
      }
    } else if (node.type === 'object' || isRecord(node.properties)) {
      fields.push(...collectFields(root, rawSchema, name, depth + 1, maxDepth));
    }
  }
  return fields;
}

function collectParameters(
  root: Json,
  pathLevel: unknown,
  operationLevel: unknown,
): ApiParameter[] {
  const merged = new Map<string, Json>();
  for (const source of [pathLevel, operationLevel]) {
    if (!Array.isArray(source)) {
      continue;
    }
    for (const raw of source) {
      const node = derefNode(root, raw)?.node;
      const name = textOf(node?.name);
      const location = textOf(node?.in);
      if (node === undefined || name === undefined || location === undefined) {
        continue;
      }
      // 同名同位置的参数以操作级声明为准
      merged.set(`${location}:${name}`, node);
    }
  }
  const rank = (node: Json): number => {
    const index = PARAMETER_ORDER.indexOf(textOf(node.in) ?? '');
    return index === -1 ? PARAMETER_ORDER.length : index;
  };
  return [...merged.values()]
    .sort((left, right) => rank(left) - rank(right))
    .map((node) => {
      const schema = isRecord(node.schema) ? node.schema : {};
      return {
        name: String(node.name ?? ''),
        location: String(node.in ?? ''),
        type: typeLabel(schema),
        required: node.required === true,
        description: textOf(node.description) ?? textOf(schema.description),
        constraints: constraintLabels(schema),
      };
    });
}

function pickMediaType(content: Json): string | undefined {
  const keys = Object.keys(content);
  if (keys.length === 0) {
    return undefined;
  }
  if (keys.includes('application/json')) {
    return 'application/json';
  }
  const jsonLike = keys.find((key) => key.toLowerCase().includes('json'));
  return jsonLike ?? keys[0];
}

function collectRequestBody(root: Json, input: unknown): ApiRequestBody | undefined {
  const resolved = derefNode(root, input);
  if (resolved === undefined || !isRecord(resolved.node.content)) {
    return undefined;
  }
  const mediaType = pickMediaType(resolved.node.content);
  if (mediaType === undefined) {
    return undefined;
  }
  const schema = derefNode(root, resolved.node.content[mediaType])?.node.schema;
  return {
    required: resolved.node.required === true,
    mediaType,
    fields: schema === undefined ? [] : collectFields(root, schema, '', 0, MAX_FIELD_DEPTH),
  };
}

/** 三位状态码按数值升序，default 与其他通配状态码排最后 */
function statusRank(status: string): number {
  return /^\d{3}$/.test(status) ? Number(status) : 1000;
}

function collectResponses(root: Json, input: unknown): ApiResponse[] {
  if (!isRecord(input)) {
    return [];
  }
  return Object.entries(input)
    .sort(([left], [right]) => statusRank(left) - statusRank(right))
    .flatMap(([status, raw]) => {
      const resolved = derefNode(root, raw);
      if (resolved === undefined) {
        return [];
      }
      const node = resolved.node;
      const content = isRecord(node.content) ? node.content : {};
      const mediaTypes = Object.keys(content);
      const schema = mediaTypes.length === 0 ? undefined : derefNode(root, content[mediaTypes[0]])?.node.schema;
      return [
        {
          status,
          description: textOf(node.description) ?? '文档未提供说明',
          mediaTypes,
          schema: schema === undefined ? '' : typeLabel(schema),
          fields: schema === undefined ? [] : collectFields(root, schema, '', 0, 0),
          headers: isRecord(node.headers) ? Object.keys(node.headers) : [],
        },
      ];
    });
}

function classifyScheme(name: string): ApiAuth {
  if (name === 'apiKey') {
    return 'apiKey';
  }
  if (name === 'sessionCookie') {
    return 'sessionCookie';
  }
  return 'other';
}

function schemeDetail(name: string, scheme: Json, kind: ApiAuth): string {
  if (kind === 'apiKey') {
    return 'Authorization: Bearer <API_KEY>';
  }
  if (kind === 'sessionCookie') {
    const cookieName = textOf(scheme.name);
    return cookieName === undefined ? '登录后的会话 Cookie' : `会话 Cookie：${cookieName}`;
  }
  return `认证方案 ${name}`;
}

interface AuthResolution {
  auth: ApiAuth;
  detail: string;
}

function resolveAuth(root: Json, documentSecurity: unknown, operation: Json): AuthResolution {
  const own = operation.security;
  const requirements = Array.isArray(own)
    ? own
    : Array.isArray(documentSecurity)
      ? documentSecurity
      : [];
  const components = isRecord(root.components) ? root.components : {};
  const schemes = isRecord(components.securitySchemes) ? components.securitySchemes : {};

  const kinds = new Set<ApiAuth>();
  const alternatives: string[] = [];
  for (const requirement of requirements) {
    if (!isRecord(requirement)) {
      continue;
    }
    const parts: string[] = [];
    for (const name of Object.keys(requirement)) {
      const kind = classifyScheme(name);
      kinds.add(kind);
      parts.push(schemeDetail(name, derefNode(root, schemes[name])?.node ?? {}, kind));
    }
    if (parts.length > 0) {
      alternatives.push(parts.join(' + '));
    }
  }

  if (alternatives.length === 0) {
    return { auth: 'public', detail: '无需凭据' };
  }
  const auth: ApiAuth = kinds.has('apiKey')
    ? 'apiKey'
    : kinds.has('sessionCookie')
      ? 'sessionCookie'
      : 'other';
  return { auth, detail: alternatives.join(' 或 ') };
}

function buildOperation(
  root: Json,
  documentSecurity: unknown,
  path: string,
  method: string,
  node: Json,
  pathLevelParameters: unknown,
): ApiOperation {
  const { auth, detail } = resolveAuth(root, documentSecurity, node);
  const requestBody =
    node.requestBody === undefined ? undefined : collectRequestBody(root, node.requestBody);
  return {
    key: `${method.toUpperCase()} ${path}`,
    method: method.toUpperCase(),
    path,
    summary:
      textOf(node.summary) ??
      textOf(node.description) ??
      textOf(node.operationId) ??
      '文档未提供接口说明',
    description: textOf(node.description),
    auth,
    authDetail: detail,
    parameters: collectParameters(root, pathLevelParameters, node.parameters),
    ...(requestBody === undefined ? {} : { requestBody }),
    responses: collectResponses(root, node.responses),
  };
}

/** 解析文档；结构不可用时抛出中文原因，由页面作为读取失败展示 */
export function parseOpenAPIDocument(input: unknown): ApiDoc {
  if (!isRecord(input)) {
    throw new Error('接口文档不是 JSON 对象，无法解析。');
  }
  if (!isRecord(input.paths)) {
    throw new Error('接口文档缺少 paths 对象，无法列出接口。');
  }
  const info = isRecord(input.info) ? input.info : {};
  const operations: ApiOperation[] = [];
  for (const [path, pathItem] of Object.entries(input.paths)) {
    if (!isRecord(pathItem)) {
      continue;
    }
    for (const method of HTTP_METHODS) {
      const node = pathItem[method];
      if (isRecord(node)) {
        operations.push(
          buildOperation(input, input.security, path, method, node, pathItem.parameters),
        );
      }
    }
  }
  if (operations.length === 0) {
    throw new Error('接口文档里没有任何接口（paths 为空），可能嵌入的文档不完整。');
  }
  return {
    specVersion: textOf(input.openapi) ?? '3.1',
    version: textOf(info.version) ?? '—',
    description: textOf(info.description),
    operations,
  };
}

/** 按鉴权方式筛选；只按文档给出的方案分类，不做额外推断 */
export function filterApiOperations(
  operations: ApiOperation[],
  filter: ApiAuthFilter,
): ApiOperation[] {
  if (filter === 'all') {
    return operations;
  }
  return operations.filter((operation) => operation.auth === filter);
}

/** 关键词匹配方法、路径、名称、说明和鉴权名称；只做本地字符串匹配 */
export function operationMatchesKeyword(operation: ApiOperation, keyword: string): boolean {
  const query = keyword.trim().toLowerCase();
  if (query === '') {
    return true;
  }
  return [
    operation.method,
    operation.path,
    operation.summary,
    operation.description ?? '',
    AUTH_LABELS[operation.auth],
  ].some((text) => text.toLowerCase().includes(query));
}

function commonPathPrefix(paths: string[]): string {
  const segments = paths.map((path) => path.split('/'));
  const first = segments[0];
  if (first === undefined || first.length <= 1) {
    return '';
  }
  // 至少给分组留一段，所以公共前缀不超过最短路径的段数减一
  const limit = Math.min(...segments.map((parts) => parts.length)) - 1;
  const common: string[] = [];
  for (let index = 0; index < first.length && index < limit; index += 1) {
    const segment = first[index];
    if (!segments.every((parts) => parts[index] === segment)) {
      break;
    }
    common.push(segment);
  }
  return common.join('/');
}

/** 按路径资源段分组，例如 /api/v1/users/{userID}/ban 归到 users */
export function groupApiOperations(operations: ApiOperation[]): ApiOperationGroup[] {
  if (operations.length === 0) {
    return [];
  }
  const prefix = commonPathPrefix(operations.map((operation) => operation.path));
  const groups = new Map<string, ApiOperation[]>();
  for (const operation of operations) {
    const relative =
      prefix !== '' && operation.path.startsWith(`${prefix}/`)
        ? operation.path.slice(prefix.length + 1)
        : operation.path.replace(/^\//, '');
    const name = relative.split('/').filter((segment) => segment !== '')[0] ?? 'root';
    const list = groups.get(name);
    if (list === undefined) {
      groups.set(name, [operation]);
    } else {
      list.push(operation);
    }
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, groupOperations]) => ({ name, operations: groupOperations }));
}
