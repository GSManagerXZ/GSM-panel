/**
 * Docker 镜像候选的纯逻辑：只做比较与状态归类，不改写实例保存的镜像引用。
 * 与后端模板镜像校验的归一化规则保持一致（仅用于比较）
 */
export function normalizeImageReference(ref: string): string {
  if (/^[0-9a-f]{64}$/.test(ref)) {
    return `sha256:${ref}`;
  }
  if (ref.startsWith('sha256:') || ref.includes('@')) {
    return ref;
  }
  let registry = 'docker.io';
  let repo = ref;
  const slash = ref.indexOf('/');
  if (slash > 0) {
    const first = ref.slice(0, slash);
    if (first === 'localhost' || first.includes('.') || first.includes(':')) {
      registry = first;
      repo = ref.slice(slash + 1);
    }
  }
  if (registry === 'index.docker.io') {
    registry = 'docker.io';
  }
  if (registry === 'docker.io' && !repo.includes('/')) {
    repo = `library/${repo}`;
  }
  const last = repo.slice(repo.lastIndexOf('/') + 1);
  if (!last.includes(':')) {
    repo = `${repo}:latest`;
  }
  return `${registry}/${repo}`;
}

/** 节点已确认的镜像列表里是否存在该引用（含 Docker Hub 短名/长名等价） */
export function isImageListed(images: readonly string[], value: string): boolean {
  if (value === '' || images.includes(value)) {
    return true;
  }
  const target = normalizeImageReference(value);
  return images.some((image) => normalizeImageReference(image) === target);
}

export type ImageListStatus = 'loading' | 'ready' | 'error' | 'unavailable';

export interface ImageListState {
  status: ImageListStatus;
  /** 仅在 ready 时是节点确认的本机镜像；其它状态必须为空，不能当作“没有镜像” */
  images: string[];
  /** 读取失败或节点未确认的原因，原样展示 */
  reason?: string;
}

export interface ImageOptionsSource {
  phase: 'idle' | 'loading' | 'ready' | 'error';
  /** 本次状态对应的请求节点（useInstanceOptions 记录），防止接纳切换前的旧回执 */
  nodeId?: string;
  data?: {
    nodeId?: string;
    modes?: string[];
    images?: string[];
    reasons?: string[];
  };
  error?: string;
}

/**
 * 把节点实例选项归为镜像候选状态：
 * - 读取中或归属节点不符：loading，不判断是否在列；
 * - 请求失败：error，保留原因；
 * - 已就绪但节点没有确认 Docker 镜像列表（modes 无 docker，或 images 不是数组）：unavailable，
 *   不能当作空列表；
 * - 已确认：ready，空数组也表示节点确实没有列出镜像。
 */
export function imageListStateFromOptions(
  options: ImageOptionsSource,
  nodeId: string,
): ImageListState {
  if (nodeId === '') {
    return { status: 'error', images: [], reason: '未提供实例所属节点，无法读取本机镜像列表' };
  }
  if (options.nodeId !== undefined && options.nodeId !== nodeId) {
    return { status: 'loading', images: [] };
  }
  if (options.phase === 'error') {
    return {
      status: 'error',
      images: [],
      ...(options.error === undefined ? {} : { reason: options.error }),
    };
  }
  const data = options.data;
  if (options.phase !== 'ready' || data === undefined) {
    return { status: 'loading', images: [] };
  }
  if (data.nodeId !== undefined && data.nodeId !== '' && data.nodeId !== nodeId) {
    // 请求已归属当前节点，成功回执却指向其他节点：不把失配回执当列表，给出可重试的错误。
    return {
      status: 'error',
      images: [],
      reason: '节点返回的实例选项不属于实例所属节点，无法确认本机镜像列表；请重试读取',
    };
  }
  const rawImages: unknown = data.images;
  const stringImages = Array.isArray(rawImages)
    ? rawImages.filter((image): image is string => typeof image === 'string')
    : [];
  if (
    !Array.isArray(data.modes) ||
    !data.modes.includes('docker') ||
    !Array.isArray(rawImages) ||
    stringImages.length !== rawImages.length
  ) {
    const reasons = (Array.isArray(data.reasons) ? data.reasons : []).filter(
      (reason): reason is string => typeof reason === 'string' && reason.trim() !== '',
    );
    const dockerReasons = reasons.filter((reason) => /docker|镜像/i.test(reason));
    return {
      status: 'unavailable',
      images: [],
      ...(dockerReasons.length === 0 ? {} : { reason: dockerReasons.join('；') }),
    };
  }
  return { status: 'ready', images: stringImages };
}

export type ImageFieldStatus = 'empty' | 'listed' | 'unlisted' | ImageListStatus;

/** 当前输入框状态的单一判断：只有 ready 且确实不在列表时才返回 unlisted */
export function imageFieldStatus(image: string, list: ImageListState): ImageFieldStatus {
  if (image === '') {
    return 'empty';
  }
  if (list.status !== 'ready') {
    return list.status;
  }
  return isImageListed(list.images, image) ? 'listed' : 'unlisted';
}

/**
 * Select 的挂载 key：Semi 在 allowCreate 且受控时不会用新 optionList 刷新当前选中标签，
 * 列表状态或内容变化（加载完成、重试成功、节点切换）必须换 key 重新挂载。
 */
export function imageListKey(list: ImageListState): string {
  return list.status === 'ready'
    ? `ready:${list.images.join('\n')}`
    : `${list.status}:${list.reason ?? ''}`;
}
