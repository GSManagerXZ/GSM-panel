import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolveTransferUrl } from '../src/pages/instances/detail/files/model.ts';
import { rowMenuItems, withCloneTemplate } from '../src/pages/instances/rowMenuModel.ts';
import { resolveLocation, templateHash } from '../src/routes.ts';
import { buildDeploymentInput } from '../src/pages/deployments/model.ts';
import { minecraftSubmitNotice } from '../src/pages/deployments/minecraftModel.ts';
import { bedrockSubmitNotice, bedrockAcceptedSucceeded } from '../src/pages/deployments/bedrockModel.ts';
import {
  applyTemplateWorkDir,
  buildTemplateCreateDraft,
  buildTemplateSpecConfig,
  preserveTemplateRuntime,
  templateConfigDraft,
  templateExternalMountCount,
  templateMountSummary,
  templateStartCommand,
} from '../src/pages/instanceTemplates/templateDraft.ts';
import {
  buildMaintenancePreviewInput,
  buildReinstallMaintenanceInput,
  buildUpdateMaintenanceInput,
  isTemplateMaintenancePreview,
  maintenancePreviewExpired,
  maintenanceReceiptOutcome,
  previewOperationOutcome,
  previewOperationTrustError,
  reinstallVersionCheck,
  TEMPLATE_UPDATE_PREVIEW_ACTION,
} from '../src/pages/instanceTemplates/maintenanceModel.ts';
import {
  buildSteamTemplateUpdatePayload,
  steamTemplateUpdateOutcome,
  steamUpdateFingerprint,
  steamUpdateReceiptTrustError,
  TEMPLATE_STEAM_UPDATE_ACTION,
} from '../src/pages/instanceTemplates/steamUpdateModel.ts';
import {
  matchesTemplateKeyword,
  mergeTemplateWithDetail,
  orderTemplateIdsForDetailFetch,
  sourceLabel,
  templateCanCreate,
  templateFilesBadge,
  templateStatusMeta,
} from '../src/pages/instanceTemplates/templateListModel.ts';

const root = new URL('../', import.meta.url);
const source = (path) => readFileSync(new URL(path, root), 'utf8');

test('模板与实例文件票据严格隔离：只接受当前节点和当前对象', () => {
  const instance = { instanceId: 'inst-1', transferId: 'tr-1' };
  const template = { nodeId: 'node-1', templateId: 'tpl-1', transferId: 'tr-1' };
  const instanceUrl = '/api/v1/instances/inst-1/files/transfers/tr-1/content';
  const templateUrl = '/api/v1/nodes/node-1/instance-templates/tpl-1/files/transfers/tr-1/content';
  assert.deepEqual(resolveTransferUrl(instanceUrl, instance), { mode: 'proxy', url: instanceUrl });
  assert.deepEqual(resolveTransferUrl(templateUrl, template), { mode: 'proxy', url: templateUrl });
  assert.throws(() => resolveTransferUrl(templateUrl, instance), /不匹配/);
  assert.throws(() => resolveTransferUrl(instanceUrl, template), /不匹配/);
  assert.throws(() => resolveTransferUrl(templateUrl, { ...template, nodeId: 'node-2' }), /不匹配/);
  assert.throws(() => resolveTransferUrl(templateUrl, { ...template, templateId: 'tpl-2' }), /不匹配/);
  assert.throws(() => resolveTransferUrl(templateUrl, { ...template, transferId: 'tr-2' }), /不匹配/);
  assert.throws(() => resolveTransferUrl(templateUrl, { templateId: 'tpl-1', transferId: 'tr-1' }), /编号/);
  assert.throws(() => resolveTransferUrl('/api/v1/nodes/node-1/instance-templates/tpl-1/files/../../x', template), /不匹配/);
});

test('共用文件窗口只有一个作用域适配器，路径与真实接口身份分离', () => {
  const dialog = source('src/pages/instances/detail/files/FilesDialog.tsx');
  const api = source('src/pages/instances/detail/files/api.ts');
  const uploads = source('src/pages/instances/detail/files/useFileUploads.ts');
  assert.match(api, /scope\.kind === 'template'/);
  assert.match(api, /templateFilesPath\(scope\.nodeId, scope\.id\)/);
  assert.match(dialog, /fileScopeKey\(scopeDescriptor\)/);
  assert.match(dialog, /instanceId: scopeId/);
  assert.match(dialog, /resolveTransferUrl\(ticket\.url, transferBinding\(ticket\.id\)\)/);
  assert.doesNotMatch(uploads, /resolveTransferUrl\(ticket\.url, \{ instanceId:/);
});

test('右键与更多共用的克隆为模板项：仅正式多节点显示，插在克隆之后', () => {
  const base = rowMenuItems({ status: 'normal', state: 'stopped' }, 'admin');
  assert.equal(base.some((item) => item.action === 'cloneToTemplate'), false);
  const withTemplate = withCloneTemplate(base, { status: 'normal', state: 'running' }, true);
  assert.deepEqual(withTemplate.map((item) => item.action), ['ask', 'edit', 'clone', 'cloneToTemplate', 'assign', 'delete']);
  assert.equal(withTemplate.find((item) => item.action === 'cloneToTemplate').label, '克隆为模板');
  assert.equal(withTemplate.find((item) => item.action === 'cloneToTemplate').disabled, false);
  const offline = withCloneTemplate(base, { status: 'nodeOffline' }, true);
  assert.match(offline.find((item) => item.action === 'cloneToTemplate').reason, /节点离线/);
  assert.equal(withTemplate.length, 6);
  const page = source('src/pages/instances/InstancesPage.tsx');
  assert.match(page, /withCloneTemplate\(/);
  assert.match(page, /templatesAvailable = isAdmin && !nodeMode\.preview\.active && nodeMode\.view\?\.mode === 'multi'/);
  assert.match(page, /render=\{rowMenuRender\(/);
  const cloneDialog = source('src/pages/instanceTemplates/CloneTemplateDialog.tsx');
  assert.match(cloneDialog, /cloneSourceGates\(source\)/);
  assert.match(cloneDialog, /source\.status === 'deploying'/);
  assert.doesNotMatch(cloneDialog, /bind|绑定到/);
});

test('模板路由按稳定 ID 编码，仅 admin 路由层可达', () => {
  const hash = templateHash('node/1', 'tpl 2');
  assert.equal(hash, '#/instance-templates/node%2F1/tpl%202');
  assert.deepEqual(resolveLocation(hash, 'admin'), {
    route: 'instanceTemplates', templateNodeId: 'node/1', templateId: 'tpl 2',
  });
  assert.deepEqual(resolveLocation(hash, 'user'), { route: 'dashboard' });
  assert.deepEqual(resolveLocation('#/instance-templates/only-one', 'admin'), { route: 'instanceTemplates' });
});

test('模板页从正式多节点状态得权，单页全宽列表内联全部管理动作，空规格/无文件阻断创建，不借用预览目标', () => {
  const page = source('src/pages/instanceTemplates/InstanceTemplatesPage.tsx');
  const card = source('src/pages/instanceTemplates/TemplateListCard.tsx');
  const model = source('src/pages/instanceTemplates/templateListModel.ts');
  const css = source('src/pages/instanceTemplates/templates.module.css');
  const top = source('src/layout/TopNav.tsx');
  assert.match(page, /nodeMode\.view\?\.mode === 'multi'/);
  assert.match(page, /nodeMode\.preview\.active !== true/);
  assert.match(model, /template\.spec === undefined/);
  assert.match(model, /template\.hasFiles !== true/);
  assert.match(page, /成功[^。；\n]*解绑|解除/);
  assert.match(page, /只在对应实例详情维护/);
  assert.match(page, /instanceTemplatesApi\.previewDelete/);
  assert.match(page, /instanceTemplatesApi\.get\(nodeId, templateId\)/);
  assert.match(top, /preview\.active !== true && view\?\.mode === 'multi'/);
  // 不再使用详情子页面与固定 840px 宽度的表格；每个模板项直接呈现全部管理操作并占满容器宽度
  assert.doesNotMatch(page, /返回列表|模板详情未读取成功|正在读取模板详情|scroll=\{\{\s*x:\s*840/);
  assert.match(page, /<List<TemplateView>/);
  assert.match(page, /<TemplateListCard/);
  assert.match(card, /管理模板文件/);
  assert.match(card, /编辑运行规格/);
  assert.match(card, /创建实例并绑定/);
  assert.match(card, /删除模板/);
  assert.match(css, /\.templateList\s*\{[\s\S]*?width:\s*100%/);
  assert.match(css, /\.templateListItem\s*\{[\s\S]*?width:\s*100%/);
  assert.match(css, /\.templateCard\s*\{[\s\S]*?width:\s*100%/);
  const wizard = source('src/pages/instanceTemplates/CreateFromTemplateWizard.tsx');
  assert.match(wizard, /template\.nodeId/);
  assert.match(wizard, /createDirectory: true/);
  assert.match(wizard, /InstanceConfigFields/);
  assert.match(wizard, /verifyTargetContext\(/);
  assert.doesNotMatch(wizard, /boundTarget/);
});

test('模板列表项模型：同节点详情合并、版本保鲜、创建阻断与定位优先顺序正确', () => {
  const base = {
    id: 'tpl-1',
    nodeId: 'node-1',
    name: '原版模板',
    description: '基础存档环境',
    version: 2,
    workDir: '/srv/templates/node-1/tpl-1',
    source: { kind: 'steam' },
    spec: { mode: 'native', config: { mode: 'native', startCommand: './run.sh' } },
    status: 'ready',
    updatedAt: '2027-01-02T00:00:00Z',
    instanceCount: 1,
  };
  const detail = {
    ...base,
    hasFiles: true,
    steam: { appId: '730', branch: 'public', requiresAccount: false },
  };
  assert.deepEqual(mergeTemplateWithDetail(base, { phase: 'ready', nodeId: 'node-1', data: detail }), detail);
  // 跨节点或不同 ID 的详情不会被合并到当前项
  assert.deepEqual(
    mergeTemplateWithDetail(base, { phase: 'ready', nodeId: 'node-2', data: { ...detail, nodeId: 'node-2' } }),
    base,
  );
  // 列表版本更新时不被旧详情覆盖，同时不把旧 hasFiles 当作新版本已核实
  const newerList = { ...base, version: 3, name: '新版模板' };
  const mergedNewer = mergeTemplateWithDetail(newerList, { phase: 'loading', nodeId: 'node-1', data: detail });
  assert.equal(mergedNewer.name, '新版模板');
  assert.equal(mergedNewer.version, 3);
  assert.equal(mergedNewer.hasFiles, undefined);
  assert.deepEqual(mergedNewer.steam, detail.steam);

  // 创建门禁：核实中给出等待提示；无文件/无规格/非 ready 全部阻断；全部满足放行
  assert.match(templateCanCreate(base, 'loading') ?? '', /正在核实模板文件状态/);
  assert.match(templateCanCreate({ ...base, hasFiles: false }, 'ready') ?? '', /尚无可用文件/);
  assert.match(templateCanCreate({ ...detail, spec: undefined }, 'ready') ?? '', /尚未配置启动规格/);
  assert.match(templateCanCreate({ ...detail, status: 'deleting' }, 'ready') ?? '', /模板当前不可用/);
  assert.equal(templateCanCreate(detail, 'ready'), undefined);

  assert.equal(templateFilesBadge(detail, { phase: 'ready', nodeId: 'node-1', data: detail }).label, '已有内容');
  assert.equal(templateFilesBadge(base, { phase: 'loading', nodeId: 'node-1' }).label, '核实文件中…');
  assert.equal(templateFilesBadge(base, { phase: 'error', nodeId: 'node-1', error: '超时' }).label, '文件未核实');
  assert.equal(templateStatusMeta('ready').label, '就绪');
  assert.equal(sourceLabel('steam'), 'Steam 部署');

  assert.deepEqual(
    orderTemplateIdsForDetailFetch([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'b'),
    ['b', 'a', 'c'],
  );
  assert.equal(matchesTemplateKeyword(base, 'Steam'), true);
  assert.equal(matchesTemplateKeyword(base, 'tpl-1'), true);
  assert.equal(matchesTemplateKeyword(base, '不存在'), false);
});

test('部署提交前显式二选一：模板不发送实例目录，不把两种目的地混用', () => {
  const base = {
    requestId: 'req-1',
    nodeId: 'node-1',
    runtime: undefined,
    game: {
      marketGameId: 'steam:1', name: '测试游戏', anonymous: true, mode: 'native',
      networkModes: undefined, defaultNetworkMode: undefined, startCommand: './run.sh',
    },
    name: '模板 A',
    directory: '/srv/instances/a',
    directoryView: 'host',
    basePath: '/srv/instances',
    loginMode: 'anonymous',
    accountId: '',
    startCommand: './run.sh',
    nodeOs: 'linux',
  };
  const asTemplate = buildDeploymentInput({ ...base, destination: 'template' });
  assert.equal(asTemplate.payload?.destination, 'template');
  assert.equal(asTemplate.payload?.directory, undefined);
  const asInstance = buildDeploymentInput({ ...base, destination: 'instance' });
  assert.equal(asInstance.payload?.directory, '/srv/instances/a');
  for (const file of ['DeployGameDialog.tsx', 'MinecraftServerStep.tsx', 'BedrockServerStep.tsx']) {
    const text = source(`src/pages/deployments/${file}`);
    assert.match(text, /DeploymentDestinationChoice/);
  }
});

test('模板部署成功只认 templateId，模板实例维护成功仍认 instanceId', () => {
  const ok = { operationId: 'op-1', phase: 'succeeded', destination: 'template', templateId: 'tpl-1' };
  assert.match(minecraftSubmitNotice(ok, '模板 A').title, /模板部署已完成/);
  assert.match(bedrockSubmitNotice(ok, '模板 A').title, /模板部署已完成/);
  assert.equal(bedrockAcceptedSucceeded(ok), true);
  const missing = { ...ok, templateId: '' };
  assert.match(minecraftSubmitNotice(missing, '模板 A').title, /缺少模板编号/);
  assert.match(bedrockSubmitNotice(missing, '模板 A').title, /缺少模板编号/);
  assert.equal(bedrockAcceptedSucceeded(missing), false);
  const card = source('src/pages/deployments/OperationCard.tsx');
  assert.match(card, /templateDestination/);
  assert.match(card, /打开模板/);
  assert.match(card, /回执缺少模板编号/);
});

test('绑定维护只在实例详情，入口文案为「更新/重装」，确认页复用实例确认布局', () => {
  const page = source('src/pages/instances/detail/InstanceDetailPage.tsx');
  const dialog = source('src/pages/instances/detail/dialogs/TemplateMaintenanceDialog.tsx');
  assert.match(page, /更新\/重装/);
  assert.doesNotMatch(page, /按模板更新 \/ 重装/);
  assert.match(page, /aria-haspopup="dialog"/);
  assert.match(page, /instance\.instanceTemplate !== undefined/);
  assert.match(dialog, /instanceTemplatesApi\.previewMaintenance/);
  assert.match(dialog, /instanceTemplatesApi\.maintainBoundInstance/);
  assert.match(dialog, /\.gsm-game-backups/);
  assert.match(dialog, /\.gsm-mc-saves/);
  assert.match(dialog, /外部挂载/);
  assert.match(dialog, /不会自动停服/);
  assert.doesNotMatch(dialog, /removesManagedBackups/);
  assert.doesNotMatch(dialog, /onOpenTemplate|绑定已有实例/);

  // 模板确认页沿用普通实例确认页的 confirmBox / confirmList / factRow 等类，不再误用不存在的 styles.facts。
  const wizard = source('src/pages/instanceTemplates/CreateFromTemplateWizard.tsx');
  assert.match(wizard, /styles\.confirmBox/);
  assert.match(wizard, /styles\.confirmTitle/);
  assert.match(wizard, /styles\.confirmList/);
  assert.match(wizard, /styles\.factRow/);
  assert.match(wizard, /styles\.confirmNote/);
  assert.doesNotMatch(wizard, /styles\.facts\b/);
  const css = source('src/pages/instances/instances.module.css');
  assert.match(css, /\.confirmBox\s*\{/);
  assert.match(css, /\.confirmList\s*\{/);
  assert.match(css, /\.factRow\s*\{[\s\S]*?grid-template-columns:\s*112px minmax\(0,\s*1fr\)/);
  assert.match(css, /@media[^{]*\{[\s\S]*?\.factRow\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

test('操作查证复用实例操作原路径，不以 202 或未知状态宣称完成', () => {
  const operation = source('src/pages/instanceTemplates/operation.ts');
  const instances = source('src/api/instances.ts');
  assert.match(operation, /instancesApi\.operation\(operationId\)/);
  assert.match(instances, /instanceOperationPath/);
  assert.match(operation, /normalized === 'completed'/);
  assert.doesNotMatch(operation, /normalized === 'succeeded'/);
  assert.match(operation, /kind: 'running'/);
});

test('创建空模板失败分流：真实 ApiError 的 400 说明本次未受理，断线超时与未知结果保留原号核对', async () => {
  // 仅测试进程内为无扩展名相对导入补 .ts；ApiError 与分流函数共用同一模块实例，instanceof 才是真实判定。
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const extensionless =
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !specifier.includes('.', specifier.lastIndexOf('/'));
      return nextResolve(extensionless ? `${specifier}.ts` : specifier, context);
    },
  });
  let ApiError;
  let createEmptyTemplateFailure;
  try {
    ({ ApiError } = await import('../src/api/http.ts'));
    ({ createEmptyTemplateFailure } = await import('../src/pages/instanceTemplates/operation.ts'));
  } finally {
    hook.deregister();
  }
  const page = source('src/pages/instanceTemplates/InstanceTemplatesPage.tsx');
  assert.match(page, /return createEmptyTemplateFailure\(error, requestId\);/);
  assert.doesNotMatch(page, /创建空模板未确认完成/);
  const path = '/api/v1/nodes/node-1/instance-templates';
  const requestId = 'req-empty-template-1';
  const rejected = new ApiError(`请求被拒绝：${path} 返回 400（核对模板目录起点失败：文件授权根无效）`, {
    status: 400, path, retryable: false, reason: '核对模板目录起点失败：文件授权根无效',
  });
  const rejectedText = createEmptyTemplateFailure(rejected, requestId);
  assert.match(rejectedText, /创建空模板未受理/);
  assert.match(rejectedText, /本次没有创建模板/);
  assert.match(rejectedText, /不会产生异步任务/);
  assert.match(rejectedText, /修正后重新提交/);
  assert.ok(rejectedText.includes(requestId));
  assert.ok(rejectedText.includes('文件授权根无效'));
  assert.doesNotMatch(rejectedText, /未确认完成|到异步任务核对/);

  const uncertain = [
    new ApiError(`请求 ${path} 超时（45 秒未完成读取），请检查面板进程与网络是否可用`, { status: 0, path, retryable: true }),
    new ApiError(`请求 ${path} 已取消（页面离开或视图切换）；没有重发`, { status: 0, path, retryable: false }),
    new ApiError(`后端处理失败：${path} 返回 500`, { status: 500, path, retryable: true }),
    new ApiError(`后端处理失败：${path} 返回 502（网关错误）`, { status: 502, path, retryable: true, reason: '网关错误' }),
    new ApiError(`请求被拒绝：${path} 返回 408`, { status: 408, path, retryable: false }),
    new Error('读取回执失败'),
    'unknown failure',
  ];
  for (const error of uncertain) {
    const text = createEmptyTemplateFailure(error, requestId);
    assert.match(text, /创建空模板未确认完成/);
    assert.ok(text.includes(requestId));
    assert.match(text, /请到异步任务核对/);
    assert.doesNotMatch(text, /未受理|修正后重新提交|不会产生异步任务/);
  }
});

const TEMPLATE_ROOT = '/root/Code/test/.gsm-instance-templates/node-1/tpl-1';
const RAW_MEMORY_BYTES = '1612312576';
// 界面按显示口径取整到整 MiB（向下取整），原始字节串不能整除 1 MiB。
const SHOWN_MEMORY_MIB = (1612312576n / 1024n / 1024n).toString();
const DOCKER_SPEC = {
  mode: 'docker',
  gamePresetId: 'preset:1',
  stopInput: 'stop\n',
  config: {
    mode: 'docker',
    image: 'docker.io/library/ubuntu:22.04',
    startCommand: 'java -jar server.jar --port {gsm_port1}',
    ports: [{ containerPort: 25565, autoHostPort: true, protocol: 'tcp' }],
    mounts: [
      { source: TEMPLATE_ROOT, target: '/data', readOnly: false },
      { source: `${TEMPLATE_ROOT}/sub`, target: '/extra', readOnly: true },
      { useWorkDir: true, target: '/wd' },
    ],
    env: { A: '1' },
    workingDir: '/data',
    limits: { cpuMillicores: 500, memoryBytes: RAW_MEMORY_BYTES, taskLimit: 256 },
    cpuCores: [0, 2],
    networkMode: 'host',
  },
};
const TEMPLATE_VIEW = {
  id: 'tpl-1',
  nodeId: 'node-1',
  name: '模板甲',
  version: 2,
  workDir: TEMPLATE_ROOT,
  source: { kind: 'clone' },
  status: 'ready',
  updatedAt: '2027-01-01T00:00:00Z',
  instanceCount: 0,
  spec: DOCKER_SPEC,
};

test('从模板创建：保留镜像与运行参数，主挂载跟随新工作目录、模板内子挂载随新目录重定位，容器路径不变', () => {
  const draft = buildTemplateCreateDraft(TEMPLATE_VIEW);
  assert.equal(draft.nodeId, 'node-1');
  assert.equal(draft.name, '模板甲 实例');
  assert.equal(draft.mode, 'docker');
  assert.equal(draft.gamePresetId, 'preset:1');
  assert.equal(draft.createDirectory, true);
  assert.equal(draft.config.stopInput, 'stop\n');
  // 当前镜像即使不在节点镜像列表中也会被原样预填，不因预填被清空或改写。
  assert.equal(draft.config.image, 'docker.io/library/ubuntu:22.04');
  assert.equal(draft.config.startCommand, 'java -jar server.jar --port {gsm_port1}');
  assert.equal(draft.config.workingDir, '/data');
  assert.equal(draft.config.memoryMiB, SHOWN_MEMORY_MIB);
  assert.equal(draft.config.cpuCores, '0 2');
  assert.equal(draft.config.networkMode, 'host');
  assert.deepEqual(draft.config.env, [{ key: 'A', value: '1' }]);
  assert.deepEqual(draft.config.ports, [
    { hostIp: '', hostPort: '', containerPort: '25565', protocol: 'tcp', autoHostPort: true },
  ]);
  // 主挂载与已声明的 useWorkDir 挂载都跟随新工作目录；子挂载先保留模板内路径（后端可重定位）。
  assert.deepEqual(draft.config.mounts, [
    { source: '', useWorkDir: true, target: '/data', readOnly: false },
    { source: `${TEMPLATE_ROOT}/sub`, useWorkDir: false, target: '/extra', readOnly: true },
    { source: '', useWorkDir: true, target: '/wd', readOnly: false },
  ]);

  const hostOptions = {
    os: 'linux',
    basePath: '/srv/instances',
    suggestedPath: '/srv/instances/new-1',
    directoryPreview: false,
    directoryBinding: true,
  };
  const firstDir = applyTemplateWorkDir(
    draft,
    { ...draft, workDir: '/srv/instances/new-1' },
    TEMPLATE_ROOT,
    hostOptions,
  );
  assert.deepEqual(firstDir.config.mounts, [
    { source: '', useWorkDir: true, target: '/data', readOnly: false },
    { source: '/srv/instances/new-1/sub', useWorkDir: false, target: '/extra', readOnly: true },
    { source: '', useWorkDir: true, target: '/wd', readOnly: false },
  ]);
  // 改到另一个新目录：子挂载从上一次的新宿主目录迁移，不再指向上一个目录。
  const secondDir = applyTemplateWorkDir(
    firstDir,
    { ...firstDir, workDir: '/srv/instances/new-2' },
    TEMPLATE_ROOT,
    hostOptions,
  );
  assert.equal(secondDir.config.mounts[1].source, '/srv/instances/new-2/sub');
  assert.equal(secondDir.config.mounts[0].useWorkDir, true);
  assert.equal(secondDir.config.mounts[0].target, '/data');
  // 清空输入：子挂载回到模板内路径，提交时由后端按新目录重定位，不留在旧目标目录。
  const cleared = applyTemplateWorkDir(secondDir, { ...secondDir, workDir: '' }, TEMPLATE_ROOT, hostOptions);
  assert.equal(cleared.config.mounts[1].source, `${TEMPLATE_ROOT}/sub`);
  // 当前工作目录摘要不出现模板目录；容器路径保持 /data。
  assert.match(templateMountSummary(firstDir), /工作目录（\/srv\/instances\/new-1） → \/data/);
  assert.match(templateMountSummary(firstDir), /\/srv\/instances\/new-1\/sub → \/extra（只读）/);
  assert.doesNotMatch(templateMountSummary(firstDir), /gsm-instance-templates/);
});

test('Linux 文件视图：子挂载按授权代次映射到新宿主目录；代次不符时保留模板内路径', () => {
  const draft = buildTemplateCreateDraft(TEMPLATE_VIEW);
  const fileOptions = {
    os: 'linux',
    basePath: '/srv/gsm',
    suggestedPath: '/srv/gsm/new-abc',
    suggestedFilePath: '/new-abc',
    hostBasePath: '/srv/gsm',
    directoryGeneration: 'gen-1',
    fileRoot: '/',
    directoryPreview: true,
    directoryBinding: true,
  };
  const located = {
    ...draft,
    workDir: '/new-abc',
    workDirView: 'file',
    workDirSource: 'suggested',
    directoryGeneration: 'gen-1',
  };
  const mapped = applyTemplateWorkDir(draft, located, TEMPLATE_ROOT, fileOptions);
  assert.equal(mapped.config.mounts[0].useWorkDir, true);
  assert.equal(mapped.config.mounts[1].source, '/srv/gsm/new-abc/sub');
  assert.equal(mapped.config.mounts[1].target, '/extra');

  const stale = applyTemplateWorkDir(
    draft,
    { ...located, directoryGeneration: 'gen-old' },
    TEMPLATE_ROOT,
    fileOptions,
  );
  assert.equal(stale.config.mounts[1].source, `${TEMPLATE_ROOT}/sub`);
});

test('模板规格编辑：只改有变化的字段，保留未展示的运行时字段，清空与选择更改生效', () => {
  const draft = templateConfigDraft(DOCKER_SPEC, TEMPLATE_ROOT);
  draft.startCommand = 'java -jar app.jar';
  const built = buildTemplateSpecConfig({ mode: 'docker', draft, original: DOCKER_SPEC });
  assert.equal(built.startCommand, 'java -jar app.jar');
  assert.equal('program' in built, false);
  assert.equal('args' in built, false);
  assert.equal(built.image, 'docker.io/library/ubuntu:22.04');
  assert.equal(built.workingDir, '/data');
  assert.equal(built.networkMode, 'host');
  assert.deepEqual(built.cpuCores, [0, 2]);
  assert.deepEqual(built.ports, [{ containerPort: 25565, autoHostPort: true }]);
  assert.deepEqual(built.env, { A: '1' });
  // 未改动内存输入时保留原始字节串，不能只因显示取整被重写。
  assert.equal(built.limits.memoryBytes, RAW_MEMORY_BYTES);
  assert.equal(built.limits.cpuMillicores, 500);
  assert.equal(built.limits.taskLimit, 256);

  // 用户改写为整数 MiB：按新值提交；清空内存后不再带 memoryBytes，其余限额仍在。
  const resized = buildTemplateSpecConfig({
    mode: 'docker',
    draft: { ...draft, memoryMiB: '2048' },
    original: DOCKER_SPEC,
  });
  assert.equal(resized.limits.memoryBytes, String(2048 * 1024 * 1024));
  const clearedMemory = buildTemplateSpecConfig({
    mode: 'docker',
    draft: { ...draft, memoryMiB: '' },
    original: DOCKER_SPEC,
  });
  assert.equal('memoryBytes' in clearedMemory.limits, false);
  assert.equal(clearedMemory.limits.cpuMillicores, 500);
  // 清空 CPU 核心输入：提交体不再带 cpuCores，而不是旧值盲盖。
  const clearedCores = buildTemplateSpecConfig({
    mode: 'docker',
    draft: { ...draft, cpuCores: '' },
    original: DOCKER_SPEC,
  });
  assert.equal('cpuCores' in clearedCores, false);
  // 改选镜像：原样提交输入值，不在客户端改写仓库或标签。
  const changedImage = buildTemplateSpecConfig({
    mode: 'docker',
    draft: { ...draft, image: 'ghcr.io/team/game:1.2' },
    original: DOCKER_SPEC,
  });
  assert.equal(changedImage.image, 'ghcr.io/team/game:1.2');
  // 模板主挂载在编辑表单里以 useWorkDir 表示，保存时不再写死模板目录路径。
  assert.deepEqual(built.mounts, [
    { useWorkDir: true, target: '/data' },
    { source: `${TEMPLATE_ROOT}/sub`, target: '/extra', readOnly: true },
    { useWorkDir: true, target: '/wd' },
  ]);
});

test('模板命令形状可逆：旧 program/args 还原为引用正确的启动命令，空参数、引号与脚本原文不丢', () => {
  const legacyNative = {
    mode: 'native',
    stopInput: '',
    config: {
      mode: 'native',
      program: '/opt/My Game/run.sh',
      args: ['--name', 'a b', '', "it's", 'echo "x y"', '-c', 'ignored'],
      recordLogs: false,
      stopOnStdinEof: true,
      cpuCores: [1],
      limits: { memoryBytes: RAW_MEMORY_BYTES },
    },
  };
  const expected =
    "'/opt/My Game/run.sh' --name 'a b' '' 'it'\"'\"'s' 'echo \"x y\"' -c ignored";
  const nativeDraft = templateConfigDraft(legacyNative, '/tpl');
  assert.equal(nativeDraft.startCommand, expected);
  assert.equal(nativeDraft.recordLogs, false);
  assert.equal(nativeDraft.cpuCores, '1');
  const builtNative = buildTemplateSpecConfig({ mode: 'native', draft: nativeDraft, original: legacyNative });
  assert.equal(builtNative.startCommand, expected);
  assert.equal('program' in builtNative, false);
  assert.equal('args' in builtNative, false);
  assert.equal(builtNative.stopOnStdinEof, true);
  assert.equal(builtNative.recordLogs, false);
  assert.deepEqual(builtNative.cpuCores, [1]);
  assert.equal(builtNative.limits.memoryBytes, RAW_MEMORY_BYTES);

  // 已保存的 startCommand 原文（含引号与 Shell 脚本）原样保留，不重新加引号。
  const script = `bash -c 'echo "a b"'; exit 0`;
  assert.equal(templateStartCommand('native', { mode: 'native', startCommand: script }), script);
  const scriptDraft = { ...nativeDraft, startCommand: script };
  const rebuilt = buildTemplateSpecConfig({ mode: 'native', draft: scriptDraft, original: legacyNative });
  assert.equal(rebuilt.startCommand, script);

  // PTY：列/行、recordLogs 与 stopOnStdinEof 不被重新组装丢掉。
  const legacyPty = {
    mode: 'pty',
    stopInput: '',
    config: {
      mode: 'pty',
      program: '/bin/bash',
      args: ['-lc', 'echo hi'],
      cols: 120,
      rows: 40,
      recordLogs: false,
      stopOnStdinEof: true,
      limits: { memoryBytes: RAW_MEMORY_BYTES },
    },
  };
  const ptyDraft = templateConfigDraft(legacyPty, '/tpl');
  assert.equal(ptyDraft.startCommand, "/bin/bash -lc 'echo hi'");
  assert.equal(ptyDraft.cols, '120');
  assert.equal(ptyDraft.rows, '40');
  const builtPty = buildTemplateSpecConfig({ mode: 'pty', draft: ptyDraft, original: legacyPty });
  assert.equal(builtPty.startCommand, "/bin/bash -lc 'echo hi'");
  assert.equal(builtPty.cols, 120);
  assert.equal(builtPty.rows, 40);
  assert.equal(builtPty.recordLogs, false);
  assert.equal(builtPty.stopOnStdinEof, true);
  assert.equal(builtPty.limits.memoryBytes, RAW_MEMORY_BYTES);

  // 运行环境绑定：原值保留、改选生效、清空即省略、保持原绑定沿用旧值。
  const envSpec = {
    mode: 'native',
    stopInput: '',
    config: { mode: 'native', startCommand: '/bin/run', environmentId: 'jdk-1', recordLogs: true },
  };
  const envDraft = templateConfigDraft(envSpec, '/tpl');
  assert.equal(envDraft.environmentId, 'jdk-1');
  assert.equal(
    buildTemplateSpecConfig({ mode: 'native', draft: { ...envDraft, environmentId: 'jdk-2' }, original: envSpec })
      .environmentId,
    'jdk-2',
  );
  assert.equal(
    'environmentId' in
      buildTemplateSpecConfig({ mode: 'native', draft: { ...envDraft, environmentId: '' }, original: envSpec }),
    false,
  );
  assert.equal(
    buildTemplateSpecConfig({ mode: 'native', draft: { ...envDraft, environmentId: 'keep' }, original: envSpec })
      .environmentId,
    'jdk-1',
  );
});

test('创建载荷保留模板未展示字段：非整 MiB 内存、stopOnStdinEof、PTY 列行与 recordLogs', () => {
  const roundedBytes = String(Number(SHOWN_MEMORY_MIB) * 1024 * 1024);
  const nativePayload = {
    mode: 'native',
    startCommand: '/bin/run',
    recordLogs: true,
    limits: { memoryBytes: roundedBytes },
  };
  const emptySpec = { ...DOCKER_SPEC, mode: 'native', config: { ...DOCKER_SPEC.config } };
  const preserved = preserveTemplateRuntime(
    nativePayload,
    'native',
    { memoryMiB: SHOWN_MEMORY_MIB },
    {
      mode: 'native',
      stopInput: '',
      config: {
        mode: 'native',
        program: '/bin/run',
        stopOnStdinEof: true,
        limits: { memoryBytes: RAW_MEMORY_BYTES },
      },
    },
  );
  assert.equal(preserved.limits.memoryBytes, RAW_MEMORY_BYTES);
  assert.equal(preserved.stopOnStdinEof, true);
  // 用户改了内存：按新值（不改回旧字节）；模板方式不同则不合并旧字段。
  const resized = preserveTemplateRuntime(
    nativePayload,
    'native',
    { memoryMiB: '2048' },
    { mode: 'native', stopInput: '', config: { mode: 'native', stopOnStdinEof: true } },
  );
  assert.equal(resized.limits.memoryBytes, roundedBytes);
  assert.equal(preserveTemplateRuntime(nativePayload, 'docker', { memoryMiB: SHOWN_MEMORY_MIB }, emptySpec), nativePayload);

  const ptyPayload = { mode: 'pty', startCommand: "/bin/bash -lc 'echo hi'", recordLogs: true, limits: { memoryBytes: roundedBytes } };
  const ptyOriginal = {
    mode: 'pty',
    stopInput: '',
    config: {
      mode: 'pty',
      program: '/bin/bash',
      args: ['-lc', 'echo hi'],
      cols: 120,
      rows: 40,
      recordLogs: false,
      stopOnStdinEof: true,
      limits: { memoryBytes: RAW_MEMORY_BYTES },
    },
  };
  const preservedPty = preserveTemplateRuntime(ptyPayload, 'pty', { memoryMiB: SHOWN_MEMORY_MIB }, ptyOriginal);
  assert.equal(preservedPty.cols, 120);
  assert.equal(preservedPty.rows, 40);
  assert.equal(preservedPty.recordLogs, false);
  assert.equal(preservedPty.stopOnStdinEof, true);
  assert.equal(preservedPty.limits.memoryBytes, RAW_MEMORY_BYTES);
});

test('从模板创建不默认共享外部挂载；用户主动新增的外部挂载不被改写，StrictMode 重挂载后继续轮询', () => {
  const external = { source: '/srv/shared', target: '/shared', readOnly: true };
  const template = {
    ...TEMPLATE_VIEW,
    spec: {
      ...DOCKER_SPEC,
      config: { ...DOCKER_SPEC.config, mounts: [...DOCKER_SPEC.config.mounts, external] },
    },
  };
  const draft = buildTemplateCreateDraft(template);
  assert.equal(draft.config.mounts.length, 3);
  assert.equal(draft.config.mounts.some((mount) => mount.source === '/srv/shared'), false);
  assert.equal(templateExternalMountCount(template), 1);
  assert.equal(templateExternalMountCount(TEMPLATE_VIEW), 0);

  // 用户在表单里主动添加外部挂载（与普通实例相同的入口）：改工作目录时原样保留。
  const withExternal = {
    ...draft,
    workDir: '/srv/instances/new-1',
    config: {
      ...draft.config,
      mounts: [...draft.config.mounts, { source: '/srv/shared', target: '/shared', readOnly: true }],
    },
  };
  const moved = applyTemplateWorkDir(draft, withExternal, TEMPLATE_ROOT, {
    os: 'linux',
    basePath: '/srv/instances',
    suggestedPath: '/srv/instances/new-1',
    directoryPreview: false,
    directoryBinding: true,
  });
  assert.deepEqual(moved.config.mounts.at(-1), external);

  const wizard = source('src/pages/instanceTemplates/CreateFromTemplateWizard.tsx');
  assert.match(wizard, /mounted\.current = true/);
  assert.match(wizard, /templateExternalMountCount\(template\)/);
});

test('模板前端复用普通克隆目录规则并修正镜像控件：模板编辑传镜像列表与真实工作目录', () => {
  const wizard = source('src/pages/instanceTemplates/CreateFromTemplateWizard.tsx');
  assert.match(wizard, /buildTemplateCreateDraft\(template\)/);
  assert.match(wizard, /applyTemplateWorkDir\(/);
  assert.match(wizard, /preserveTemplateRuntime\(/);
  assert.match(wizard, /templateMountSummary\(draft\)/);
  assert.match(wizard, /imageOptions=\{options\.images \?\? \[\]\}/);
  assert.doesNotMatch(wizard, /template\.spec\.config\.cpuCores/);

  const specDialog = source('src/pages/instanceTemplates/TemplateSpecDialog.tsx');
  assert.match(specDialog, /templateConfigDraft\(template\.spec, template\.workDir\)/);
  assert.match(specDialog, /buildTemplateSpecConfig\(/);
  assert.match(specDialog, /imageOptions=\{options\.images \?\? \[\]\}/);
  assert.match(specDialog, /workDir=\{template\.workDir\}/);
  assert.match(specDialog, /workDir: template\.workDir/);
  assert.doesNotMatch(specDialog, /\.\.\.template\.spec\.config/);

  const fields = source('src/pages/instances/InstanceConfigFields.tsx');
  assert.match(fields, /imageSelectOptions/);
  assert.match(fields, /节点当前未列出/);
  assert.match(fields, /不代表本机一定不存在/);
  assert.match(fields, /allowCreate/);

  const editDialog = source('src/pages/instances/detail/dialogs/EditInstanceDialog.tsx');
  assert.match(editDialog, /imageListStateFromOptions\(options, instance\.nodeId\)/);
  assert.match(editDialog, /imageList=\{imageList\}/);

  const draftModule = source('src/pages/instanceTemplates/templateDraft.ts');
  assert.match(draftModule, /workDirRelativePart/);
  assert.match(draftModule, /cloneWorkDirHostDirectory/);
});

test('更新影响预览：只认完成且带有效 templatePreview 的原操作，过期/畸形结果不能授权覆盖', () => {
  const operation = (status, extra = {}) => ({
    id: 'op-preview-1',
    instanceId: 'inst-1',
    action: 'previewInstanceTemplateMaintenance',
    status,
    message: '',
    ...extra,
  });
  const validPreview = {
    confirmation: 'conf-1',
    expiresAt: '2027-01-02T20:30:00+08:00',
    templateName: '模板甲',
    workDir: '/srv/instances/a',
  };
  assert.deepEqual(buildMaintenancePreviewInput('req-preview-1'), {
    mode: 'update',
    requestId: 'req-preview-1',
  });
  assert.equal(isTemplateMaintenancePreview(validPreview), true);
  assert.equal(isTemplateMaintenancePreview(null), false);
  assert.equal(isTemplateMaintenancePreview({ ...validPreview, confirmation: '' }), false);
  assert.equal(isTemplateMaintenancePreview({ ...validPreview, expiresAt: undefined }), false);
  assert.equal(isTemplateMaintenancePreview({ ...validPreview, workDir: '  ' }), false);

  assert.deepEqual(previewOperationOutcome(operation('pending')), { kind: 'pending' });
  assert.deepEqual(previewOperationOutcome(operation('running')), { kind: 'pending' });
  // completed 但没有 templatePreview 或结构不完整：不能显示影响，更不能授权覆盖。
  assert.equal(previewOperationOutcome(operation('completed')).kind, 'invalid');
  assert.equal(
    previewOperationOutcome(operation('completed', { templatePreview: { ...validPreview, confirmation: '' } })).kind,
    'invalid',
  );
  const ready = previewOperationOutcome(operation('completed', { templatePreview: validPreview }));
  assert.equal(ready.kind, 'ready');
  assert.deepEqual(ready.preview, validPreview);
  const failed = previewOperationOutcome(operation('failed', { message: '节点目录已变化' }));
  assert.equal(failed.kind, 'failed');
  assert.match(failed.message, /节点目录已变化/);
  const review = previewOperationOutcome(operation('needsReview', { message: '待核查' }));
  assert.equal(review.kind, 'needsReview');

  // 原请求号、动作、当前实例三者任一不一致都不能使用该回执显示确认值，并提示只按原号核对。
  const trusted = operation('completed', {
    id: 'req-preview-1',
    action: TEMPLATE_UPDATE_PREVIEW_ACTION,
    instanceId: 'inst-1',
    templatePreview: validPreview,
  });
  assert.equal(previewOperationTrustError(trusted, 'req-preview-1', 'inst-1'), undefined);
  assert.match(
    previewOperationTrustError({ ...trusted, id: 'other-operation' }, 'req-preview-1', 'inst-1'),
    /响应操作编号 other-operation 与原请求编号 req-preview-1 不一致.*只按原操作编号 req-preview-1 核对/,
  );
  assert.match(
    previewOperationTrustError({ ...trusted, id: '' }, 'req-preview-1', 'inst-1'),
    /（缺失）.*只按原操作编号 req-preview-1 核对/,
  );
  assert.match(
    previewOperationTrustError({ ...trusted, action: 'updateInstanceFromTemplate' }, 'req-preview-1', 'inst-1'),
    /动作与原请求不一致.*未显示确认.*req-preview-1/,
  );
  assert.match(
    previewOperationTrustError({ ...trusted, instanceId: 'inst-2' }, 'req-preview-1', 'inst-1'),
    /关联的实例与当前实例不一致.*未显示确认.*req-preview-1/,
  );

  const now = Date.parse('2027-01-02T20:00:00+08:00');
  assert.equal(maintenancePreviewExpired({ expiresAt: '2027-01-02T20:03:00+08:00' }, now), false);
  assert.equal(maintenancePreviewExpired({ expiresAt: '2027-01-02T19:59:59+08:00' }, now), true);
  assert.equal(maintenancePreviewExpired({ expiresAt: '2027-01-02T20:00:00+08:00' }, now), true);
  assert.equal(maintenancePreviewExpired({ expiresAt: '不是时间' }, now), true);
});

test('重装不经预览：版本只来自实例详情，载荷含 confirmed:true 与两个当前版本；更新保留 confirmation', () => {
  const template = { id: 'tpl-1', nodeId: 'node-1', name: '模板甲', version: 3 };
  const detail = { version: 4, instanceTemplate: template };
  const check = reinstallVersionCheck(detail);
  assert.deepEqual(check, { ok: true, instanceVersion: 4, templateVersion: 3 });
  assert.equal(reinstallVersionCheck({ version: 4, instanceTemplate: undefined }).ok, false);
  assert.equal(reinstallVersionCheck({ version: 0, instanceTemplate: template }).ok, false);
  assert.equal(reinstallVersionCheck({ version: 4, instanceTemplate: { ...template, version: 0 } }).ok, false);
  assert.equal(reinstallVersionCheck({ version: 4.5, instanceTemplate: template }).ok, false);

  const payload = buildReinstallMaintenanceInput('req-reinstall', check);
  assert.deepEqual(payload, {
    requestId: 'req-reinstall',
    mode: 'reinstall',
    confirmed: true,
    instanceVersion: 4,
    templateVersion: 3,
  });
  assert.equal('confirmation' in payload, false);
  assert.equal(buildReinstallMaintenanceInput('', check), null);
  assert.equal(buildReinstallMaintenanceInput('req-reinstall', { ok: false, reason: '版本缺失' }), null);

  const update = buildUpdateMaintenanceInput('req-update', 'conf-1');
  assert.deepEqual(update, { requestId: 'req-update', mode: 'update', confirmation: 'conf-1' });
  assert.equal('confirmed' in update, false);
  assert.equal(buildUpdateMaintenanceInput('req-update', '   '), null);
});

test('维护提交回执：202 受理不报完成；completed 才成功，failed / needsReview 保留原编号且不自动重试', () => {
  const operation = (status, extra = {}) => ({
    id: 'op-1',
    instanceId: 'inst-1',
    action: 'maintainInstanceTemplate',
    status,
    message: '',
    ...extra,
  });
  const acceptedUpdate = maintenanceReceiptOutcome(operation('pending', { id: 'op-pending' }), 'update', 'fallback');
  assert.equal(acceptedUpdate.kind, 'accepted');
  assert.equal(acceptedUpdate.operationId, 'op-pending');
  assert.match(acceptedUpdate.message, /已受理按模板更新/);
  assert.match(acceptedUpdate.message, /op-pending/);
  assert.match(acceptedUpdate.message, /任务中心/);
  assert.doesNotMatch(acceptedUpdate.message, /已完成|成功/);

  const acceptedReinstall = maintenanceReceiptOutcome(operation('running', { id: 'op-r' }), 'reinstall', 'fallback');
  assert.equal(acceptedReinstall.kind, 'accepted');
  assert.match(acceptedReinstall.message, /清空重装/);

  const doneUpdate = maintenanceReceiptOutcome(operation('completed', { id: 'op-done' }), 'update', 'fallback');
  assert.equal(doneUpdate.kind, 'success');
  assert.equal(doneUpdate.operationId, 'op-done');
  assert.match(doneUpdate.message, /完成同路径覆盖/);

  const doneReinstall = maintenanceReceiptOutcome(operation('completed', { id: 'op-done-r' }), 'reinstall', 'fallback');
  assert.equal(doneReinstall.kind, 'success');
  assert.match(doneReinstall.message, /清空重装/);
  assert.match(doneReinstall.message, /外部挂载未被清空/);

  const failed = maintenanceReceiptOutcome(
    operation('failed', { id: 'op-failed', message: '目录对象已变化' }),
    'update',
    'fallback',
  );
  assert.equal(failed.kind, 'failed');
  assert.match(failed.message, /目录对象已变化/);
  assert.match(failed.message, /op-failed/);
  assert.match(failed.message, /没有自动重试/);

  const review = maintenanceReceiptOutcome(
    operation('needsReview', { id: 'op-review', message: '待核查原因' }),
    'reinstall',
    'fallback',
  );
  assert.equal(review.kind, 'needsReview');
  assert.match(review.message, /op-review/);
  assert.match(review.message, /不要重复提交/);
});

test('模板维护弹窗：预览只走 update 异步原号查询；重装零预览；切方式/关闭/连点均有代次与提交隔离', () => {
  const dialog = source('src/pages/instances/detail/dialogs/TemplateMaintenanceDialog.tsx');
  // 预览接口只在 update 的 startPreview 内调用一次，并先检查当前仍为 update。
  assert.equal((dialog.match(/instanceTemplatesApi\.previewMaintenance\(/g) ?? []).length, 1);
  const startIndex = dialog.indexOf('const startPreview');
  const callIndex = dialog.indexOf('instanceTemplatesApi.previewMaintenance(');
  assert.ok(startIndex > 0 && callIndex > startIndex);
  assert.match(dialog, /buildMaintenancePreviewInput\(requestId\)/);
  assert.match(dialog, /modeRef\.current !== 'update'/);
  // 按原号只读等待复用既有操作轮询 helper；查询在 helper 内只读原始操作 ID，不重新 POST。
  assert.match(dialog, /waitTemplateOperationView\(/);
  assert.match(dialog, /previewOperationOutcome\(waited\.view\)/);
  // 预览确认值只接受同时属于原请求号、预览动作与当前实例的终态回执。
  assert.equal(TEMPLATE_UPDATE_PREVIEW_ACTION, 'previewInstanceTemplateMaintenance');
  assert.match(dialog, /previewOperationTrustError\(waited\.view, requestId, instance\.id\)/);
  assert.match(dialog, /maintenancePreviewExpired\(preview, Date\.now\(\)\)/);
  assert.match(dialog, /buildReinstallMaintenanceInput\(createRequestId\(\), latestVersions\)/);
  assert.match(dialog, /buildUpdateMaintenanceInput\(createRequestId\(\), preview\.confirmation\)/);
  assert.match(dialog, /maintenanceReceiptOutcome\(accepted, submittedMode, requestId\)/);
  const operationModule = source('src/pages/instanceTemplates/operation.ts');
  assert.match(operationModule, /export async function waitTemplateOperationView\(/);
  assert.match(operationModule, /instancesApi\.operation\(originalId, \{ signal: controller\.signal \}\)/);
  assert.match(operationModule, /new AbortController\(\)/);
  assert.match(operationModule, /setTimeout\(\(\) => controller\.abort\(\), POLL_GET_ABORT_MS\)/);
  assert.match(operationModule, /clearTimeout\(abortTimer\)/);
  assert.match(operationModule, /viewId !== originalId\) return mismatch\(viewId\)/);
  assert.match(operationModule, /请只按原操作编号 \$\{originalId\} 核对/);
  assert.match(operationModule, /status !== 'pending' && status !== 'running'/);
  assert.match(operationModule, /kind: 'mismatch'/);
  // 不再用回执 id 改写被跟随的编号。
  assert.doesNotMatch(operationModule, /currentId = view\.id|currentId = /);
  const instancesApiSource = source('src/api/instances.ts');
  assert.match(instancesApiSource, /operation: \(operationId: string, options\?: \{ signal\?: AbortSignal \}\)/);
  assert.match(instancesApiSource, /options\?\.signal === undefined \? \{\} : \{ signal: options\.signal \}/);
  // 不阻塞等待终态；202 受理后交给任务中心与原编号查询。
  assert.doesNotMatch(dialog, /waitTemplateOperation\b/);
  // 代次隔离：关闭、切方式、实例/模板版本变化都作废未完成结果；迟到结果必须通过 isCurrentPreviewCall。
  assert.match(dialog, /const isCurrentPreviewCall = \(seq: number\): boolean =>[\s\S]*?generationRef\.current === seq[\s\S]*?modeRef\.current === 'update'/);
  assert.match(dialog, /const close = \(\): void => \{[\s\S]*?generationRef\.current \+= 1;/);
  assert.match(dialog, /const changeMode = \(next: TemplateMaintenanceMode\): void => \{[\s\S]*?generationRef\.current \+= 1;[\s\S]*?resetPreview\(\);/);
  assert.match(dialog, /const objectSignature = [\s\S]*?instance\.version[\s\S]*?template\?\.version/);
  assert.match(dialog, /phase: 'unresolved'/);
  // 重复点击：预览与提交都在首个 await 之前用 ref 占用。
  assert.match(dialog, /previewStartRef\.current = true;[\s\S]*?await nodeMode\.verifyTargetContext/);
  assert.match(dialog, /submittingRef\.current = true;[\s\S]*?await nodeMode\.verifyTargetContext/);
  assert.match(dialog, /previewState\.phase === 'pending'/);
  // 版本变化只清预览，不提前释放提交位；提交位只由 submit 的 finally 释放，不会永久 submitting。
  const signatureEffect = dialog.slice(
    dialog.indexOf('// 实例或绑定模板的版本变化后'),
    dialog.indexOf('const preview = previewState.phase'),
  );
  assert.doesNotMatch(signatureEffect, /setSubmitting\(false\)|submittingRef\.current = false/);
  assert.match(dialog, /finally \{[\s\S]*?submittingRef\.current = false;[\s\S]*?setSubmitting\(false\)/);
  // 断线只按原号查，不重新 POST；startPreview 不使用 accepted.id，严格只追自己生成的 requestId。
  assert.match(dialog, /settlePreview\(seq, requestId, accepted\)/);
  assert.match(dialog, /await settlePreview\(seq, requestId\);/);
  assert.doesNotMatch(dialog, /accepted\.id/);
  assert.doesNotMatch(dialog, /settlePreview\(seq, requestId, requestId\)/);
  assert.match(dialog, /按原编号核对/);
  assert.match(dialog, /const \{ requestId \} = previewUnresolved/);
  // 重装界面不使用预览确认值，给出目标、模板、版本与清空后果并需要显式勾选。
  assert.match(dialog, /title="确认清空实例工作目录内容"/);
  assert.match(dialog, /\.gsm-game-backups 与 \.gsm-mc-saves/);
  assert.match(dialog, /此操作不可撤销/);
  assert.match(dialog, /实例 v\{versions\.instanceVersion\} · 模板 v\{versions\.templateVersion\}/);
  assert.match(dialog, /确认清空该目录内容（含受管备份库与存档索引）并重装/);
});

test('克隆为模板与从模板创建：202 立即回任务，不轮询等待、不提前报完成或跳新对象；断线只查原号', () => {
  const cloneDialog = source('src/pages/instanceTemplates/CloneTemplateDialog.tsx');
  assert.doesNotMatch(cloneDialog, /waitTemplateOperation/);
  assert.match(cloneDialog, /instancesApi\.operation\(requestId\)/);
  assert.match(cloneDialog, /if \(typeof view\.templateId === 'string' && view\.templateId !== ''\)/);
  assert.match(cloneDialog, /onAccepted\(name, operationId\)/);
  assert.match(cloneDialog, /status === 'needsreview'/);
  assert.match(cloneDialog, /settleAccepted\(original, requestId, value\.name\)/);
  assert.doesNotMatch(cloneDialog, /onCompleted\(name\)[\s\S]{0,120}pending/);

  const wizard = source('src/pages/instanceTemplates/CreateFromTemplateWizard.tsx');
  assert.doesNotMatch(wizard, /waitTemplateOperation/);
  assert.doesNotMatch(wizard, /index < 70/);
  assert.doesNotMatch(wizard, /setTimeout\(resolve, 1200\)/);
  assert.match(wizard, /typeof view\.instanceId === 'string' && view\.instanceId !== ''/);
  assert.match(wizard, /onAccepted\(id, draft\.name\.trim\(\)\)/);
  assert.match(wizard, /settleCreation\(accepted, requestId\)/);
  assert.match(wizard, /settleCreation\(original, requestId\)/);
  assert.match(wizard, /status === 'needsreview'/);

  const templatesPage = source('src/pages/instanceTemplates/InstanceTemplatesPage.tsx');
  const acceptedBlock = templatesPage.slice(
    templatesPage.indexOf('onAccepted={(operationId, name)'),
    templatesPage.indexOf('/>', templatesPage.indexOf('onAccepted={(operationId, name)')),
  );
  assert.match(acceptedBlock, /tone: 'info'/);
  assert.match(acceptedBlock, /原操作编号/);
  assert.match(acceptedBlock, /创建完成前不会提前跳转/);
  assert.doesNotMatch(acceptedBlock, /onOpenInstance/);
  assert.match(acceptedBlock, /refreshTasks/);

  const instancesPage = source('src/pages/instances/InstancesPage.tsx');
  const cloneAccepted = instancesPage.slice(
    instancesPage.indexOf('onAccepted={(templateName, operationId)'),
    instancesPage.indexOf('/>', instancesPage.indexOf('onAccepted={(templateName, operationId)')),
  );
  assert.match(cloneAccepted, /已受理克隆为模板/);
  assert.match(cloneAccepted, /原操作编号/);
  assert.doesNotMatch(cloneAccepted, /已创建模板/);
  // 真正的成功回调只在 completed 且带 templateId 时被调用。
  const cloneSuccess = instancesPage.slice(
    instancesPage.indexOf('onCompleted={(templateName)'),
    instancesPage.indexOf('onAccepted={(templateName, operationId)'),
  );
  assert.match(cloneSuccess, /已创建模板/);
});

test('模板 Steam 更新载荷：匿名省略账号，非匿名必须有同节点账号，目标或版本缺失不构造', () => {
  const base = {
    nodeId: 'node-1',
    templateId: 'tpl-1',
    version: 3,
    requiresAccount: false,
    loginMode: 'anonymous',
    accountId: '',
  };
  const anonymous = buildSteamTemplateUpdatePayload(base, 'req-1');
  assert.deepEqual(anonymous, { requestId: 'req-1', version: 3 });
  assert.equal('accountId' in anonymous, false);
  // 可匿名游戏显式选择节点账号时按账号提交，账号两端空白不进入载荷
  assert.deepEqual(
    buildSteamTemplateUpdatePayload({ ...base, loginMode: 'account', accountId: ' acc-1 ' }, 'req-2'),
    { requestId: 'req-2', version: 3, accountId: 'acc-1' },
  );
  // 需要账号的游戏：未选、只有空白或试图匿名都不能提交
  for (const draft of [
    { ...base, requiresAccount: true, loginMode: 'account', accountId: '' },
    { ...base, requiresAccount: true, loginMode: 'account', accountId: '   ' },
    { ...base, requiresAccount: true, loginMode: 'anonymous' },
  ]) {
    assert.equal(buildSteamTemplateUpdatePayload(draft, 'req-3'), null);
  }
  assert.equal(buildSteamTemplateUpdatePayload(base, ' '), null);
  assert.equal(buildSteamTemplateUpdatePayload({ ...base, nodeId: '' }, 'req-4'), null);
  assert.equal(buildSteamTemplateUpdatePayload({ ...base, templateId: '' }, 'req-4'), null);
  assert.equal(buildSteamTemplateUpdatePayload({ ...base, version: 0 }, 'req-4'), null);
  assert.equal(buildSteamTemplateUpdatePayload({ ...base, version: 1.5 }, 'req-4'), null);

  // 同一输入指纹稳定（匿名忽略账号输入）；账号、版本、登录方式变化即换指纹，换号重试用例由原号约束拦截
  const anonymousWithStaleAccount = { ...base, accountId: 'stale-account' };
  assert.equal(steamUpdateFingerprint(base), steamUpdateFingerprint(anonymousWithStaleAccount));
  assert.notEqual(steamUpdateFingerprint(base), steamUpdateFingerprint({ ...base, loginMode: 'account', accountId: 'acc-1' }));
  assert.notEqual(steamUpdateFingerprint(base), steamUpdateFingerprint({ ...base, version: 4 }));
  assert.notEqual(steamUpdateFingerprint(base), steamUpdateFingerprint({ ...base, requiresAccount: true, loginMode: 'account', accountId: 'acc-1' }));
  assert.notEqual(
    steamUpdateFingerprint({ ...base, loginMode: 'account', accountId: 'acc-1' }),
    steamUpdateFingerprint({ ...base, loginMode: 'account', accountId: 'acc-2' }),
  );
});

test('模板 Steam 更新回执：只认原请求号与当前模板，只有 completed 才算完成', () => {
  assert.equal(TEMPLATE_STEAM_UPDATE_ACTION, 'updateInstanceTemplateSteam');
  const completed = { id: 'req-1', action: 'updateInstanceTemplateSteam', status: 'completed', templateId: 'tpl-1' };
  assert.equal(steamUpdateReceiptTrustError(completed, 'req-1', 'tpl-1'), undefined);
  assert.match(steamUpdateReceiptTrustError({ ...completed, id: 'other' }, 'req-1', 'tpl-1'), /不一致/);
  assert.match(steamUpdateReceiptTrustError({ ...completed, id: '' }, 'req-1', 'tpl-1'), /缺失/);
  assert.match(steamUpdateReceiptTrustError({ ...completed, action: 'previewInstanceTemplateMaintenance' }, 'req-1', 'tpl-1'), /动作/);
  assert.match(steamUpdateReceiptTrustError({ ...completed, action: '' }, 'req-1', 'tpl-1'), /动作/);
  assert.match(steamUpdateReceiptTrustError({ ...completed, templateId: 'tpl-2' }, 'req-1', 'tpl-1'), /当前模板/);
  // 回执未带模板编号时不凭此拒绝，仍由原号与原状态决定是否可继续轮询
  assert.equal(
    steamUpdateReceiptTrustError({ id: 'req-1', action: 'updateInstanceTemplateSteam', status: 'pending' }, 'req-1', 'tpl-1'),
    undefined,
  );

  const success = steamTemplateUpdateOutcome(completed, '默认（public）');
  assert.equal(success.kind, 'success');
  assert.match(success.message, /只更新了模板自身目录/);
  assert.match(success.message, /已创建的实例保持原状/);
  assert.match(success.message, /未被清空/);
  assert.match(success.message, /沿用原分支（默认（public））/);

  const failed = steamTemplateUpdateOutcome({ ...completed, status: 'failed', message: '模板目录被占用' }, 'beta');
  assert.equal(failed.kind, 'failed');
  assert.match(failed.message, /模板目录被占用/);
  assert.match(failed.message, /原操作编号 req-1/);
  assert.match(failed.message, /没有自动重试/);

  const review = steamTemplateUpdateOutcome({ ...completed, status: 'needsReview', message: '' }, 'beta');
  assert.equal(review.kind, 'needsReview');
  assert.match(review.message, /原操作编号 req-1/);
  assert.match(review.message, /不要重复提交/);

  for (const status of ['pending', 'running', '']) {
    assert.equal(steamTemplateUpdateOutcome({ ...completed, status }, 'beta').kind, 'running');
  }
});

test('模板 Steam 更新入口：只在后端给出可信目标时出现，更新自身、沿用分支并复用原号回执', () => {
  const card = source('src/pages/instanceTemplates/TemplateListCard.tsx');
  const dialog = source('src/pages/instanceTemplates/SteamTemplateUpdateDialog.tsx');
  const api = source('src/api/instanceTemplates.ts');
  assert.match(api, /export interface TemplateSteamTarget \{[\s\S]*?appId: string;[\s\S]*?branch\?: string;[\s\S]*?requiresAccount: boolean;/);
  assert.match(api, /steam\?: TemplateSteamTarget;/);
  assert.match(api, /`\$\{templatePath\(nodeId, templateId\)\}\/steam-update`/);
  assert.match(api, /steamUpdate: \(nodeId: string, templateId: string, payload: SteamTemplateUpdateInput\)/);
  const steamUpdateApi = api.slice(api.indexOf('steamUpdate: (nodeId'), api.indexOf('\n};', api.indexOf('steamUpdate: (nodeId')));
  assert.match(steamUpdateApi, /requestJson<InstanceOperationView>\(templateSteamUpdatePath\(nodeId, templateId\)/);
  assert.match(steamUpdateApi, /method: 'POST'/);
  assert.match(api, /export interface SteamTemplateUpdateInput \{[\s\S]*?requestId: string;[\s\S]*?version: number;[\s\S]*?accountId\?: string;/);

  // 模板列表卡片只在后端返回 steam 时渲染更新区与弹窗；非 ready 禁用入口
  assert.match(card, /\{template\.steam === undefined \? null : \(\s*<section/);
  assert.match(card, /更新模板游戏/);
  assert.match(card, /只更新模板，已创建实例保持原状，模板目录不会被清空/);
  assert.match(card, /\{template\.steam\.requiresAccount \? '需要节点已认证账号' : '支持匿名更新'\}/);
  assert.match(card, /disabled=\{template\.status !== 'ready'\}/);
  assert.match(card, /steamBranchDisplayLabel\(template\.steam\.branch\)/);
  assert.match(card, /<SteamTemplateUpdateDialog[\s\S]*?visible=\{steamOpen\}/);

  // 弹窗复用已有节点账号面板（列表、选择、添加认证与删除），不自建账号输入，不收集密码
  assert.match(dialog, /<SteamAccountsPanel\s+embedded\s+selectable/);
  assert.match(dialog, /nodeId=\{template\.nodeId\}/);
  assert.match(dialog, /selectedAccountId=\{accountId\}/);
  assert.match(dialog, /steamAuthApi[\s\S]*?\.list\(template\.nodeId\)/);
  assert.doesNotMatch(dialog, /type="password"|setPassword|password:/);
  // 非匿名必须选账号；匿名方式由 requiresAccount 决定且不会带账号
  assert.match(dialog, /const effectiveMode: SteamTemplateLoginMode = steam\.requiresAccount \? 'account' : loginMode;/);
  assert.match(dialog, /const accountMissing = effectiveMode === 'account' && accountId\.trim\(\) === '';/);
  assert.match(dialog, /const accountsNotReady = effectiveMode === 'account' && accountsPhase !== 'ready';/);
  assert.match(dialog, /const canSubmit = blockedReason === undefined && !accountMissing && !accountsNotReady && !formDisabled;/);
  assert.match(dialog, /disabled=\{!canSubmit\}/);
  assert.match(dialog, /buildSteamTemplateUpdatePayload\(draft, requestId\)/);
  // 提交前核对共享节点模式上下文；只提交原请求号、版本与可选账号，不发送 branch
  assert.match(dialog, /nodeMode\.verifyTargetContext\(nodeMode\.contextSignature\(\)\)/);
  assert.match(dialog, /instanceTemplatesApi\.steamUpdate\(template\.nodeId, template\.id, payload\)/);
  const model = source('src/pages/instanceTemplates/steamUpdateModel.ts');
  assert.match(model, /return draft\.requiresAccount \? null : \{ requestId, version: draft\.version \};/);
  assert.match(model, /return \{ requestId, version: draft\.version, accountId \};/);
  assert.doesNotMatch(model, /branch:/);
  // 受理后只按原请求号等待终态；回执要匹配原号与当前模板
  assert.match(dialog, /waitTemplateOperationView\(requestId, \(\) => !current\(\), initialView\)/);
  assert.match(dialog, /steamUpdateReceiptTrustError\(view, requestId, template\.id\)/);
  assert.match(dialog, /isDefiniteRejected\(cause\)/);
  assert.match(dialog, /提交结果未确认/);
  assert.match(dialog, /核对前不换账号、不重复提交/);
  assert.match(dialog, /原请求编号 \$\{requestId\} 仅作诊断/);
  // 核对函数只读：不调用 POST，只按保存的原请求号继续等待
  const recheck = dialog.slice(dialog.indexOf('const recheck = async'), dialog.indexOf('const resetAfterFailure'));
  assert.match(recheck, /track\(receipt\.requestId\)/);
  assert.doesNotMatch(recheck, /steamUpdate\(|instanceTemplatesApi/);
  // 未决/待核查时表单冻结：不再渲染账号面板或可编辑的登录方式，回执跨关闭保留
  assert.match(dialog, /const formDisabled = receipt\.phase !== 'idle';/);
  assert.match(dialog, /if \(terminalOutcome\?\.kind === 'success' \|\| terminalOutcome\?\.kind === 'failed'\)/);
  assert.match(dialog, /打开任务中心/);
  assert.match(dialog, /void refreshTasks\(\)/);
});

test('实例 Steam 维护入口改用后端绑定判据，市场外观仍按展示标识，不显示模板派生的假绑定', () => {
  const page = source('src/pages/instances/detail/InstanceDetailPage.tsx');
  const dialog = source('src/pages/instances/detail/dialogs/GameDeploymentDialog.tsx');
  const api = source('src/api/instances.ts');
  assert.match(api, /steamMaintenanceAvailable\?: boolean;/);
  // 展示标签保持 marketTag；Steam 维护入口、弹窗挂载、实例账号/分支说明统一认 steamMaintenanceAvailable
  assert.match(page, /const marketTag = instance === undefined \? undefined : instanceMarketTag\(instance\);/);
  assert.match(page, /const steamMaintenanceAvailable = isAdmin && marketTag !== undefined && instance\?\.steamMaintenanceAvailable !== false;/);
  assert.match(page, /\{steamMaintenanceAvailable \? \(\s*<Button[\s\S]*?更新 \/ 校验 \/ 重装/);
  assert.match(page, /\{isAdmin && steamMaintenanceAvailable \? \(\s*<GameDeploymentDialog/);
  assert.match(page, /\{steamMaintenanceAvailable \? \(\s*<>\s*<div>\s*<dt>Steam 账号<\/dt>/);
  assert.match(page, /\{steamMaintenanceAvailable \? \(\s*<>\s*<div>\s*<dt>Steam 账号<\/dt>[\s\S]*?<dt>Steam 分支<\/dt>/);
  // 市场游戏行仍由 marketTag 展示（包括模板派生实例恢复的图标/名称）
  assert.match(page, /<dt>市场游戏<\/dt>[\s\S]*?\{marketTag\.label\}[\s\S]*?\{marketTag\.id\}/);
  // 维护弹窗把绑定判据交给可用性检查；旧后端缺省才按市场标识兼容
  assert.match(dialog, /steamMaintenanceAvailable: instance\.steamMaintenanceAvailable/);
  const model = source('src/pages/deployments/model.ts');
  assert.match(model, /if \(instance\.steamMaintenanceAvailable === false\) \{/);
  assert.match(model, /\} else if \(\(instance\.marketGameId \?\? ''\)\.trim\(\) === ''\) \{/);
});
