/**
 * 浏览器内的 SHA-256 增量计算。
 *
 * 节点直传前要按服务端记录的整包摘要核对本地文件。Web Crypto 在普通 HTTP
 * 面板（非安全上下文）不可用，因此这里用内置实现，不新增第三方依赖。
 * 文件按块读取，计算期间主动让出事件循环，避免大包把页面卡死。
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const CHUNK_BYTES = 4 * 1024 * 1024;

export interface HashProgress {
  loaded: number;
  total: number;
  /** 摘要尚未全部算完时最多 99，避免把「还在计算」显示成已完成 */
  percent: number;
}

function rotateRight(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift));
}

function compress(state: Uint32Array, block: Uint8Array, offset: number): void {
  const words = new Uint32Array(64);
  for (let index = 0; index < 16; index += 1) {
    const position = offset + index * 4;
    words[index] =
      ((block[position] << 24) |
        (block[position + 1] << 16) |
        (block[position + 2] << 8) |
        block[position + 3]) >>>
      0;
  }
  for (let index = 16; index < 64; index += 1) {
    const s0 =
      rotateRight(words[index - 15], 7) ^
      rotateRight(words[index - 15], 18) ^
      (words[index - 15] >>> 3);
    const s1 =
      rotateRight(words[index - 2], 17) ^
      rotateRight(words[index - 2], 19) ^
      (words[index - 2] >>> 10);
    words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0;
  }

  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];

  for (let index = 0; index < 64; index += 1) {
    const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
    const choice = (e & f) ^ (~e & g);
    const temp1 = (h + s1 + choice + K[index] + words[index]) >>> 0;
    const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
    const majority = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (s0 + majority) >>> 0;

    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

/** 可增量喂入字节的 SHA-256；digestHex 不会破坏已有状态。 */
export class Sha256 {
  private readonly state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  private readonly block = new Uint8Array(64);
  private blockLength = 0;
  private totalBytes = 0;

  update(data: Uint8Array): this {
    let offset = 0;
    this.totalBytes += data.length;

    if (this.blockLength > 0) {
      const take = Math.min(64 - this.blockLength, data.length);
      this.block.set(data.subarray(0, take), this.blockLength);
      this.blockLength += take;
      offset += take;
      if (this.blockLength === 64) {
        compress(this.state, this.block, 0);
        this.blockLength = 0;
      }
    }

    while (offset + 64 <= data.length) {
      compress(this.state, data, offset);
      offset += 64;
    }

    if (offset < data.length) {
      this.block.set(data.subarray(offset));
      this.blockLength = data.length - offset;
    }
    return this;
  }

  digestHex(): string {
    // bytes * 8 / 2^32；文件长度在 Number 安全范围内
    const bitLengthHigh = Math.floor(this.totalBytes / 0x20000000);
    const bitLengthLow = (this.totalBytes * 8) >>> 0;
    const paddingLength = this.blockLength < 56 ? 64 : 128;
    const padding = new Uint8Array(paddingLength);
    padding.set(this.block.subarray(0, this.blockLength));
    padding[this.blockLength] = 0x80;
    const view = new DataView(padding.buffer);
    view.setUint32(paddingLength - 8, bitLengthHigh, false);
    view.setUint32(paddingLength - 4, bitLengthLow, false);

    const state = this.state.slice();
    for (let offset = 0; offset < paddingLength; offset += 64) {
      compress(state, padding, offset);
    }

    let hex = '';
    for (const value of state) {
      hex += value.toString(16).padStart(8, '0');
    }
    return hex;
  }
}

function abortError(): Error {
  const error = new Error('已取消本地摘要计算');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function normalizeSha256(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * 按 4 MiB 分块计算文件摘要。onProgress 的 percent 在算完前最多 99；
 * signal 被取消时抛出 name 为 AbortError 的错误，调用方不应把它当成校验失败。
 * 参数按 Blob 取，因此完整发行包里的原签名子包（File.slice 得到的区间）用同一份实现核对。
 */
export async function hashFileSha256(
  file: Blob,
  onProgress?: (progress: HashProgress) => void,
  signal?: AbortSignal,
): Promise<string> {
  const total = file.size;
  const sha = new Sha256();
  onProgress?.({ loaded: 0, total, percent: total === 0 ? 100 : 0 });

  let offset = 0;
  while (offset < total) {
    if (signal?.aborted) {
      throw abortError();
    }
    const end = Math.min(offset + CHUNK_BYTES, total);
    let buffer: ArrayBuffer;
    try {
      buffer = await file.slice(offset, end).arrayBuffer();
    } catch (error: unknown) {
      if (isAbortError(error)) {
        throw error;
      }
      throw new Error(
        `读取本地文件失败：${error instanceof Error ? error.message : String(error)}。文件没有被上传。`,
      );
    }
    if (signal?.aborted) {
      throw abortError();
    }
    sha.update(new Uint8Array(buffer));
    offset = end;
    onProgress?.({
      loaded: offset,
      total,
      percent: total === 0 ? 100 : Math.min(99, Math.round((offset / total) * 100)),
    });
    // 给浏览器一次处理输入与重绘的机会；大文件计算期间页面仍可响应
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }

  if (signal?.aborted) {
    throw abortError();
  }
  const digest = sha.digestHex();
  onProgress?.({ loaded: total, total, percent: 100 });
  return digest;
}

export interface FileDigestCheck {
  digest: string;
  matches: boolean;
}

export async function verifyFileSha256(
  file: Blob,
  expected: string,
  onProgress?: (progress: HashProgress) => void,
  signal?: AbortSignal,
): Promise<FileDigestCheck> {
  const digest = await hashFileSha256(file, onProgress, signal);
  return { digest, matches: normalizeSha256(digest) === normalizeSha256(expected) };
}
