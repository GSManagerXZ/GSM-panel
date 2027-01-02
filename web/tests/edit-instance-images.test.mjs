import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  imageFieldStatus,
  imageListKey,
  imageListStateFromOptions,
  isImageListed,
  normalizeImageReference,
} from '../src/pages/instances/imageOptions.ts';

const root = new URL('../', import.meta.url);
const source = (path) => readFileSync(new URL(path, root), 'utf8');

const readyOptions = (nodeId, extra = {}) => ({
  phase: 'ready',
  nodeId,
  data: { nodeId, modes: ['native', 'docker'], images: ['ubuntu:22.04', 'ghcr.io/acme/game:1'], ...extra },
});

test('镜像引用归一化只用于比较：短名与 Docker Hub 等价长名一致，其他仓库不误配', () => {
  assert.equal(normalizeImageReference('ubuntu:22.04'), 'docker.io/library/ubuntu:22.04');
  assert.equal(normalizeImageReference('docker.io/library/ubuntu:22.04'), 'docker.io/library/ubuntu:22.04');
  assert.equal(normalizeImageReference('index.docker.io/library/ubuntu:22.04'), 'docker.io/library/ubuntu:22.04');
  assert.equal(normalizeImageReference('ubuntu'), 'docker.io/library/ubuntu:latest');
  assert.equal(normalizeImageReference('acme/game'), 'docker.io/acme/game:latest');
  assert.equal(normalizeImageReference('acme/game:1'), 'docker.io/acme/game:1');
  assert.equal(normalizeImageReference('ghcr.io/acme/game'), 'ghcr.io/acme/game:latest');
  assert.equal(normalizeImageReference('localhost:5000/acme/game:1'), 'localhost:5000/acme/game:1');
  assert.equal(normalizeImageReference('ghcr.io/library/ubuntu:22.04'), 'ghcr.io/library/ubuntu:22.04');
  assert.notEqual(normalizeImageReference('ghcr.io/library/ubuntu:22.04'), normalizeImageReference('ubuntu:22.04'));
  const digest = `repo@sha256:${'a'.repeat(64)}`;
  assert.equal(normalizeImageReference(digest), digest);
  assert.equal(normalizeImageReference(`sha256:${'b'.repeat(64)}`), `sha256:${'b'.repeat(64)}`);
  assert.equal(normalizeImageReference('c'.repeat(64)), `sha256:${'c'.repeat(64)}`);
});

test('已列出的镜像按精确或等价短长名匹配，空值不算未列出', () => {
  const images = ['ubuntu:22.04', 'docker.io/library/alpine:3.20', 'ghcr.io/acme/game:1'];
  assert.equal(isImageListed(images, ''), true);
  assert.equal(isImageListed(images, 'ubuntu:22.04'), true);
  assert.equal(isImageListed(images, 'docker.io/library/ubuntu:22.04'), true);
  assert.equal(isImageListed(images, 'index.docker.io/library/ubuntu:22.04'), true);
  assert.equal(isImageListed(images, 'alpine:3.20'), true);
  assert.equal(isImageListed(images, 'ghcr.io/acme/game:1'), true);
  assert.equal(isImageListed(images, 'ghcr.io/acme/game'), false);
  assert.equal(isImageListed(images, 'ubuntu:24.04'), false);
  assert.equal(isImageListed(images, 'acme/ubuntu:22.04'), false);
});

test('未加载、失败、节点未确认都不当作未列出；只有确认后的确实缺失才是 unlisted', () => {
  const node = 'node-a';
  const loading = imageListStateFromOptions({ phase: 'loading' }, node);
  assert.deepEqual(loading, { status: 'loading', images: [] });
  assert.equal(imageFieldStatus('ubuntu:22.04', loading), 'loading');
  assert.notEqual(imageFieldStatus('ubuntu:22.04', loading), 'unlisted');

  const failed = imageListStateFromOptions({ phase: 'error', nodeId: node, error: '节点离线' }, node);
  assert.deepEqual(failed, { status: 'error', images: [], reason: '节点离线' });
  assert.equal(imageFieldStatus('ubuntu:22.04', failed), 'error');

  // 节点就绪但 Docker 镜像探测失败：modes 不含 docker，images 仍是空数组——不能当成“没有镜像”
  const unconfirmed = imageListStateFromOptions(
    {
      phase: 'ready',
      nodeId: node,
      data: {
        nodeId: node,
        modes: ['native'],
        images: [],
        reasons: ['无法读取原生实例，暂不提供原生创建', '无法核实 Docker Engine 和本机镜像；检查节点后重试'],
      },
    },
    node,
  );
  assert.equal(unconfirmed.status, 'unavailable');
  assert.deepEqual(unconfirmed.images, []);
  assert.match(unconfirmed.reason, /Docker Engine 和本机镜像/);
  assert.doesNotMatch(unconfirmed.reason, /原生/);
  assert.equal(imageFieldStatus('ubuntu:22.04', unconfirmed), 'unavailable');

  // 声明了 docker 却没有可用的 images 数组（旧节点/畸形回执）同样不能确认
  const malformed = imageListStateFromOptions(
    { phase: 'ready', nodeId: node, data: { nodeId: node, modes: ['docker'] } },
    node,
  );
  assert.equal(malformed.status, 'unavailable');

  // images 含非字符串项：同样视为不可用，不能归一化时抛错，也不能当成“确认没有”
  for (const images of [['ubuntu:22.04', 42], [null], [{}], ['ubuntu:22.04', undefined]]) {
    const badImages = imageListStateFromOptions(
      { phase: 'ready', nodeId: node, data: { nodeId: node, modes: ['docker'], images } },
      node,
    );
    assert.equal(badImages.status, 'unavailable');
    assert.deepEqual(badImages.images, []);
    assert.equal(imageFieldStatus('ubuntu:22.04', badImages), 'unavailable');
  }

  // 探测成功且空清单：ready + [] 才能确认确实没有镜像
  const confirmedEmpty = imageListStateFromOptions(
    { phase: 'ready', nodeId: node, data: { nodeId: node, modes: ['docker'], images: [] } },
    node,
  );
  assert.deepEqual(confirmedEmpty, { status: 'ready', images: [] });
  assert.equal(imageFieldStatus('ubuntu:22.04', confirmedEmpty), 'unlisted');

  const ready = imageListStateFromOptions(readyOptions(node), node);
  assert.equal(ready.status, 'ready');
  assert.equal(imageFieldStatus('', ready), 'empty');
  assert.equal(imageFieldStatus('ubuntu:22.04', ready), 'listed');
  assert.equal(imageFieldStatus('index.docker.io/library/ubuntu:22.04', ready), 'listed');
  assert.equal(imageFieldStatus('ghcr.io/acme/game:1', ready), 'listed');
  assert.equal(imageFieldStatus('ubuntu:24.04', ready), 'unlisted');
});

test('只接纳实例所属节点的回执：旧节点、切换前状态与旧后端缺 nodeId 的兼容边界', () => {
  // 上一个节点的就绪数据被带进新节点渲染：不接受，也不显示“未列出”
  const oldData = imageListStateFromOptions(readyOptions('node-old'), 'node-a');
  assert.equal(oldData.status, 'loading');
  assert.deepEqual(oldData.images, []);

  // hook 已记录旧请求归属：即便 data 缺失也拒绝
  const oldTag = imageListStateFromOptions({ phase: 'ready', nodeId: 'node-old', data: readyOptions('node-a').data }, 'node-a');
  assert.equal(oldTag.status, 'loading');

  // 后端回执里的 nodeId 与实例所属节点不一致：拒绝
  const mismatched = imageListStateFromOptions(readyOptions('node-b'), 'node-a');
  assert.equal(mismatched.status, 'loading');

  // 请求已归属当前节点，但成功回执带另一个非空 data.nodeId：给可重试 error，不当列表也不当未列出
  const mismatchedResponse = imageListStateFromOptions(
    { phase: 'ready', nodeId: 'node-a', data: { ...readyOptions('node-b').data } },
    'node-a',
  );
  assert.equal(mismatchedResponse.status, 'error');
  assert.deepEqual(mismatchedResponse.images, []);
  assert.match(mismatchedResponse.reason, /重试/);
  assert.equal(imageFieldStatus('ubuntu:22.04', mismatchedResponse), 'error');

  // 旧后端省略 nodeId 时按请求归属接受（hook 仍会校验代次）
  const legacy = imageListStateFromOptions(
    { phase: 'ready', nodeId: 'node-a', data: { modes: ['docker'], images: ['ubuntu:22.04'] } },
    'node-a',
  );
  assert.deepEqual(legacy, { status: 'ready', images: ['ubuntu:22.04'] });

  // 空节点不伪造列表
  const missing = imageListStateFromOptions({ phase: 'idle' }, '');
  assert.equal(missing.status, 'error');
  assert.deepEqual(missing.images, []);
});

test('挂载 key 随列表状态与内容变化，列表就绪后重新挂载 Semi Select 刷新选中标签', () => {
  const loading = { status: 'loading', images: [] };
  const ready = { status: 'ready', images: ['ubuntu:22.04'] };
  const readyMore = { status: 'ready', images: ['ubuntu:22.04', 'alpine:3.20'] };
  const failed = { status: 'error', images: [], reason: '节点离线' };
  assert.notEqual(imageListKey(loading), imageListKey(ready));
  assert.notEqual(imageListKey(ready), imageListKey(readyMore));
  assert.notEqual(imageListKey(failed), imageListKey(loading));
  assert.equal(imageListKey({ status: 'ready', images: ['ubuntu:22.04'] }), imageListKey(ready));
});

test('编辑路径按实例所属节点取数并把状态传给共享表单，不再用空数组兜底', () => {
  const dialog = source('src/pages/instances/detail/dialogs/EditInstanceDialog.tsx');
  assert.match(dialog, /useInstanceOptions\(visible \? instance\.nodeId : ''\)/);
  assert.match(dialog, /imageListStateFromOptions\(options, instance\.nodeId\)/);
  assert.match(dialog, /imageList=\{imageList\}/);
  assert.match(dialog, /onReloadImages=\{options\.reload\}/);
  assert.doesNotMatch(dialog, /imageOptions=\{options\.data\?\.images \?\? \[\]\}/);
  // 原保存值经受控 value 提交，不在前端改写
  assert.match(dialog, /setConfig\(instance\.config\)/);

  const hook = source('src/pages/instances/useInstanceOptions.ts');
  assert.match(hook, /phase: OptionsPhase/);
  assert.match(hook, /setState\(\{ phase: 'loading', nodeId \}\)/);
  assert.match(hook, /setState\(\{ phase: 'ready', data, nodeId \}\)/);
  assert.match(hook, /setState\(\{ phase: 'error', error: messageOf\(error\), nodeId \}\)/);
  assert.match(hook, /if \(generation\.current !== current\)/);
  assert.match(hook, /setState\(\{ phase: 'idle' \}\)/);
});

test('共享表单仅在确认未列出时标注后缀，保留原引用、手填与改选本机镜像', () => {
  const fields = source('src/pages/instances/InstanceConfigFields.tsx');
  assert.match(fields, /const imageSelectKey = imageList === undefined \? undefined : imageListKey\(effectiveImageList\)/);
  assert.match(fields, /key=\{imageSelectKey\}/);
  // 未显式传 imageList 的模板/创建等旧调用方不挂 key，不因普通重渲染重挂载
  assert.doesNotMatch(fields, /key=\{imageListKey\(effectiveImageList\)\}/);
  assert.match(fields, /imageState === 'unlisted' \? `\$\{imageValue\}（节点当前未列出）` : imageValue/);
  assert.match(fields, /label: imageState === 'unlisted'/);
  assert.match(fields, /value=\{docker\.image\}/);
  assert.match(fields, /onChange=\{\(next\) => patch\(\{ image: String\(next \?\? ''\) \}\)\}/);
  assert.match(fields, /allowCreate/);
  assert.match(fields, /filter/);
  assert.match(fields, /loading=\{effectiveImageList\.status === 'loading'\}/);
  assert.doesNotMatch(fields, /imageOptions\.includes\(imageValue\)/);
  assert.doesNotMatch(fields, /normalizeImageReference/);
  assert.match(fields, /重试读取镜像/);
  assert.match(fields, /onReloadImages/);
  // 只有 ready 的镜像列表能进入候选项；读取中/失败的 images 恒为空，不会把原引用以外的值当本机镜像
  assert.match(fields, /const listedImages = effectiveImageList\.status === 'ready' \? effectiveImageList\.images : \[\]/);
});
