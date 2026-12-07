/**
 * OpenAPI 文档解析的纯逻辑测试。
 * 用 Node 自带的测试运行器执行：npm run test:openapi（Node 22+ 直接加载 TypeScript 源码）。
 * 最后一组用例读取后端嵌入的唯一事实源 api/openapi.json，确认页面能解析真实契约。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  filterApiOperations,
  groupApiOperations,
  operationMatchesKeyword,
  parseOpenAPIDocument,
} from '../src/lib/openapi.ts';

function documentWith({ paths, schemas = {}, parameters = {}, responses = {}, security }) {
  return {
    openapi: '3.1.0',
    info: { title: '测试文档', version: '1.2.3' },
    ...(security === undefined ? {} : { security }),
    paths,
    components: {
      schemas,
      parameters,
      responses,
      securitySchemes: {
        sessionCookie: { type: 'apiKey', in: 'cookie', name: 'gsm_session' },
        apiKey: { type: 'http', scheme: 'bearer', bearerFormat: 'opaque API Key' },
      },
    },
  };
}

test('鉴权：缺省或空数组为公开，apiKey 为 Bearer，sessionCookie 为浏览器会话', () => {
  const parsed = parseOpenAPIDocument(
    documentWith({
      paths: {
        '/api/v1/public': {
          get: { summary: '公开', responses: { '200': { description: 'ok' } } },
        },
        '/api/v1/explicit-public': {
          get: { summary: '显式公开', security: [], responses: { '200': { description: 'ok' } } },
        },
        '/api/v1/key': {
          get: {
            summary: 'Key',
            security: [{ apiKey: [] }],
            responses: { '200': { description: 'ok' } },
          },
        },
        '/api/v1/session': {
          get: {
            summary: '会话',
            security: [{ sessionCookie: [] }],
            responses: { '200': { description: 'ok' } },
          },
        },
        '/api/v1/either': {
          get: {
            summary: '二选一',
            security: [{ apiKey: [] }, { sessionCookie: [] }],
            responses: { '200': { description: 'ok' } },
          },
        },
        '/api/v1/other': {
          get: {
            summary: '未知方案',
            security: [{ oauth: [] }],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    }),
  );
  const byPath = (path) => parsed.operations.find((operation) => operation.path === path);

  assert.equal(byPath('/api/v1/public').auth, 'public');
  assert.equal(byPath('/api/v1/explicit-public').auth, 'public');
  assert.equal(byPath('/api/v1/key').auth, 'apiKey');
  assert.equal(byPath('/api/v1/key').authDetail, 'Authorization: Bearer <API_KEY>');
  assert.equal(byPath('/api/v1/session').auth, 'sessionCookie');
  assert.match(byPath('/api/v1/session').authDetail, /会话 Cookie：gsm_session/);
  // 两条 security 需求是二选一：只要含 API Key 就归到对接接口，说明里并列两种凭据
  assert.equal(byPath('/api/v1/either').auth, 'apiKey');
  assert.match(byPath('/api/v1/either').authDetail, /Bearer <API_KEY> 或 会话 Cookie/);
  assert.equal(byPath('/api/v1/other').auth, 'other');
});

test('鉴权：文档级 security 作为缺省，操作级 security 覆盖它', () => {
  const parsed = parseOpenAPIDocument(
    documentWith({
      security: [{ apiKey: [] }],
      paths: {
        '/api/v1/inherited': {
          get: { summary: '继承', responses: { '200': { description: 'ok' } } },
        },
        '/api/v1/overridden': {
          get: {
            summary: '覆盖',
            security: [{ sessionCookie: [] }],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    }),
  );
  assert.equal(parsed.operations[0].auth, 'apiKey');
  assert.equal(parsed.operations[1].auth, 'sessionCookie');
});

test('参数：合并路径级与操作级声明，同名同位置以操作级为准，并解析局部 $ref', () => {
  const parsed = parseOpenAPIDocument(
    documentWith({
      parameters: {
        ThingID: {
          name: 'thingID',
          in: 'path',
          required: true,
          description: '对象编号',
          schema: { type: 'integer', format: 'int64', minimum: 1 },
        },
      },
      paths: {
        '/api/v1/things/{thingID}': {
          parameters: [
            { $ref: '#/components/parameters/ThingID' },
            {
              name: 'limit',
              in: 'query',
              description: '页大小（路径级）',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            },
          ],
          get: {
            summary: '列出',
            parameters: [
              {
                name: 'limit',
                in: 'query',
                description: '页大小（操作级）',
                schema: { type: 'integer', minimum: 1, maximum: 200 },
              },
              { name: 'role', in: 'query', schema: { type: 'string', enum: ['admin', 'user'] } },
            ],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    }),
  );
  const operation = parsed.operations[0];
  assert.deepEqual(
    operation.parameters.map((parameter) => parameter.name),
    ['thingID', 'limit', 'role'],
  );
  const [thingID, limit, role] = operation.parameters;
  assert.equal(thingID.type, 'integer·int64');
  assert.equal(thingID.required, true);
  assert.equal(thingID.description, '对象编号');
  assert.deepEqual(thingID.constraints, ['取值 1–不限']);
  assert.equal(limit.description, '页大小（操作级）');
  assert.deepEqual(limit.constraints, ['取值 1–200']);
  assert.deepEqual(role.constraints, ['枚举 admin、user']);
});

test('请求体：展开嵌套对象与对象数组，保留必填、说明和约束', () => {
  const parsed = parseOpenAPIDocument(
    documentWith({
      schemas: {
        CreateThing: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 64, description: '名称' },
            password: { type: 'string', writeOnly: true, minLength: 12 },
            profile: {
              type: 'object',
              required: ['tag'],
              properties: { tag: { type: 'string', enum: ['a', 'b'] } },
            },
            items: {
              type: 'array',
              items: {
                type: 'object',
                required: ['id'],
                properties: {
                  id: { type: 'integer' },
                  at: { type: 'string', format: 'date-time' },
                },
              },
            },
          },
        },
      },
      paths: {
        '/api/v1/things': {
          post: {
            summary: '创建',
            requestBody: {
              required: true,
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/CreateThing' } },
              },
            },
            responses: { '201': { description: '已创建' } },
          },
        },
      },
    }),
  );
  const body = parsed.operations[0].requestBody;
  assert.equal(body.mediaType, 'application/json');
  assert.equal(body.required, true);
  const fields = new Map(body.fields.map((field) => [field.name, field]));
  assert.deepEqual(
    [...fields.keys()],
    ['name', 'password', 'profile', 'profile.tag', 'items', 'items[].id', 'items[].at'],
  );
  assert.equal(fields.get('name').required, true);
  assert.equal(fields.get('name').description, '名称');
  assert.deepEqual(fields.get('name').constraints, ['长度 1–64']);
  assert.deepEqual(fields.get('password').constraints, ['长度 12–不限', '只写']);
  assert.deepEqual(fields.get('profile.tag').constraints, ['枚举 a、b']);
  assert.equal(fields.get('items').type, 'array<object>');
  assert.equal(fields.get('items[].at').type, 'string·date-time');
  assert.equal(fields.get('items[].id').required, true);
});

test('响应：按状态码升序、default 排最后，$ref 响应可解析结构与字段', () => {
  const parsed = parseOpenAPIDocument(
    documentWith({
      schemas: { ErrorResponse: { type: 'object', required: ['error'], properties: { error: { type: 'string' } } } },
      responses: {
        Error: { $ref: '#/components/responses/ErrorBody' },
        ErrorBody: {
          description: '请求失败',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } },
          },
        },
      },
      paths: {
        '/api/v1/export': {
          get: {
            summary: '导出',
            responses: {
              default: { $ref: '#/components/responses/Error' },
              '409': { description: '冲突' },
              '200': {
                description: '附件',
                headers: { 'Cache-Control': { schema: { type: 'string' } } },
                content: {
                  'application/x-ndjson': { schema: { type: 'string', format: 'binary' } },
                },
              },
            },
          },
        },
      },
    }),
  );
  const responses = parsed.operations[0].responses;
  assert.deepEqual(
    responses.map((response) => response.status),
    ['200', '409', 'default'],
  );
  assert.deepEqual(responses[0].mediaTypes, ['application/x-ndjson']);
  assert.equal(responses[0].schema, 'string·binary');
  assert.deepEqual(responses[0].headers, ['Cache-Control']);
  assert.equal(responses[1].description, '冲突');
  assert.equal(responses[2].description, '请求失败');
  assert.equal(responses[2].schema, 'ErrorResponse');
  assert.deepEqual(
    responses[2].fields.map((field) => `${field.name}:${field.type}`),
    ['error:string'],
  );
});

test('引用：外部 $ref 只标记不解析，自引用结构不会递归失控', () => {
  const parsed = parseOpenAPIDocument(
    documentWith({
      schemas: {
        Node: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            children: { type: 'array', items: { $ref: '#/components/schemas/Node' } },
          },
        },
      },
      paths: {
        '/api/v1/tree': {
          post: {
            summary: '树',
            requestBody: {
              required: true,
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Node' } },
              },
            },
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { link: { $ref: 'https://example.com/s.json#/Link' } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    }),
  );
  const operation = parsed.operations[0];
  const fields = new Map(operation.requestBody.fields.map((field) => [field.name, field]));
  assert.equal(fields.get('children').type, 'array<Node>');
  assert.ok(fields.has('children[].id'));
  assert.equal(operation.responses[0].fields[0].type, '未解析引用');
});

test('全局说明：文档级 description 原样提供给页面', () => {
  const description =
    '浏览器登录和写操作要求 Origin 与面板地址同源。所有 JSON 请求体上限为 16 KiB。';
  const parsed = parseOpenAPIDocument(
    documentWith({
      paths: {
        '/api/v1/health': { get: { summary: '健康', responses: { '200': { description: 'ok' } } } },
      },
    }),
  );
  assert.equal(parsed.description, undefined);
  const withDescription = parseOpenAPIDocument({
    ...documentWith({
      paths: {
        '/api/v1/health': { get: { summary: '健康', responses: { '200': { description: 'ok' } } } },
      },
    }),
    info: { title: '测试文档', version: '1.2.3', description },
  });
  assert.equal(withDescription.description, description);
});

test('$ref 同级字段：具体响应覆盖公共错误结构的说明', () => {
  const parsed = parseOpenAPIDocument({
    openapi: '3.1.0',
    info: { title: '测试文档', version: '1.2.3' },
    paths: {
      '/api/v1/openapi.json': {
        get: {
          summary: '读取文档',
          security: [{ sessionCookie: [] }],
          responses: {
            '200': { description: '契约' },
            '401': { $ref: '#/components/responses/SessionRequired' },
            default: { $ref: '#/components/responses/Error' },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        sessionCookie: { type: 'apiKey', in: 'cookie', name: 'gsm_session' },
      },
      responses: {
        Error: {
          description: '请求失败',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } },
          },
        },
        SessionRequired: {
          $ref: '#/components/responses/Error',
          description: '需要有效的浏览器会话，请重新登录',
        },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          required: ['error'],
          properties: { error: { type: 'string' } },
        },
      },
    },
  });
  const responses = parsed.operations[0].responses;
  assert.deepEqual(
    responses.map((response) => response.status),
    ['200', '401', 'default'],
  );
  assert.equal(responses[1].description, '需要有效的浏览器会话，请重新登录');
  assert.equal(responses[1].schema, 'ErrorResponse');
  assert.deepEqual(
    responses[1].fields.map((field) => field.name),
    ['error'],
  );
  assert.equal(responses[2].description, '请求失败');
});

test('异常文档给出可读原因', () => {
  assert.throws(() => parseOpenAPIDocument(null), /不是 JSON 对象/);
  assert.throws(() => parseOpenAPIDocument({ openapi: '3.1.0' }), /缺少 paths/);
  assert.throws(
    () => parseOpenAPIDocument({ openapi: '3.1.0', paths: {} }),
    /没有任何接口/,
  );
});

test('分组、筛选与关键词匹配', () => {
  const parsed = parseOpenAPIDocument(
    documentWith({
      paths: {
        '/api/v1/health': { get: { summary: '健康', responses: { '200': { description: 'ok' } } } },
        '/api/v1/users': {
          get: {
            summary: '超级管理查看账号',
            security: [{ sessionCookie: [] }],
            responses: { '200': { description: 'ok' } },
          },
          post: {
            summary: '超级管理创建普通用户',
            security: [{ sessionCookie: [] }],
            responses: { '201': { description: 'ok' } },
          },
        },
        '/api/v1/users/{userID}/ban': {
          put: {
            summary: '超级管理封禁普通用户',
            security: [{ sessionCookie: [] }],
            parameters: [{ name: 'userID', in: 'path', required: true, schema: { type: 'integer' } }],
            responses: { '204': { description: 'ok' } },
          },
        },
        '/api/v1/audit/export': {
          get: {
            summary: '超级管理导出审计',
            security: [{ sessionCookie: [] }],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    }),
  );

  const groups = groupApiOperations(parsed.operations);
  assert.deepEqual(
    groups.map((group) => `${group.name}:${group.operations.length}`),
    ['audit:1', 'health:1', 'users:3'],
  );

  assert.equal(filterApiOperations(parsed.operations, 'all').length, 5);
  assert.equal(filterApiOperations(parsed.operations, 'public').length, 1);
  assert.equal(filterApiOperations(parsed.operations, 'apiKey').length, 0);
  assert.equal(filterApiOperations(parsed.operations, 'sessionCookie').length, 4);

  const createUser = parsed.operations.find((operation) => operation.summary.includes('创建普通用户'));
  assert.equal(operationMatchesKeyword(createUser, '用户'), true);
  assert.equal(operationMatchesKeyword(createUser, 'users'), true);
  assert.equal(operationMatchesKeyword(createUser, '浏览器'), true);
  assert.equal(operationMatchesKeyword(createUser, '不存在'), false);
  assert.equal(operationMatchesKeyword(createUser, '   '), true);
});

test('真实契约：页面能解析 api/openapi.json，并区分公开、Key 与浏览器会话', () => {
  const source = JSON.parse(
    readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'),
  );
  const parsed = parseOpenAPIDocument(source);
  assert.ok(parsed.operations.length >= 10);
  assert.match(parsed.specVersion, /^3\.1/);
  assert.match(parsed.version, /^\d+\.\d+\.\d+/);

  const health = parsed.operations.find(
    (operation) => operation.method === 'GET' && operation.path === '/api/v1/health',
  );
  assert.equal(health.auth, 'public');

  const version = parsed.operations.find(
    (operation) => operation.method === 'GET' && operation.path === '/api/v1/version',
  );
  assert.equal(version.auth, 'apiKey');
  assert.match(version.authDetail, /Bearer <API_KEY>/);

  // 用户管理是一组浏览器会话接口，页面必须能把它们归到 users 分组
  const userOperations = parsed.operations.filter((operation) =>
    operation.path.startsWith('/api/v1/users'),
  );
  assert.ok(userOperations.length >= 4, `用户管理接口数量异常：${userOperations.length}`);
  for (const operation of userOperations) {
    assert.equal(operation.auth, 'sessionCookie');
  }
  const usersGroup = groupApiOperations(parsed.operations).find((group) => group.name === 'users');
  assert.ok(usersGroup !== undefined);
  assert.equal(usersGroup.operations.length, userOperations.length);

  // 默认视图只呈现可用 API Key 对接的接口，其余接口仍能通过「全部」找到
  assert.ok(filterApiOperations(parsed.operations, 'apiKey').includes(version));
  assert.ok(filterApiOperations(parsed.operations, 'all').length > userOperations.length);

  // 全局说明里必须带着 Origin 同源与请求体上限，页面会原样呈现
  assert.match(parsed.description ?? '', /Origin/);
  assert.match(parsed.description ?? '', /16 KiB/);

  // 文档接口本身也列在契约里，并且 401 使用公共错误结构加同级说明
  const documentOperation = parsed.operations.find(
    (operation) => operation.method === 'GET' && operation.path === '/api/v1/openapi.json',
  );
  assert.equal(documentOperation.auth, 'sessionCookie');
  const sessionRequired = documentOperation.responses.find((response) => response.status === '401');
  assert.match(sessionRequired.description, /浏览器会话/);
});
