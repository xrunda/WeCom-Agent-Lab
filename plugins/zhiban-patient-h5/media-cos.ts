/**
 * 腾讯云 COS 媒体存储（MM-01 #282）。
 *
 * 两条域名：
 * - 内网 `cos-internal.<region>.myqcloud.com`：服务端 put/get/head/delete，
 *   与 CVM 同地域，不走公网流量；
 * - 公网 `cos.<region>.myqcloud.com`：只用来**签**预签名 URL。签名本身是本地的，
 *   但如果用内网域名签，浏览器拿到地址也访问不了。
 *
 * 凭据来自进程环境变量（systemd EnvironmentFile 注入），不读文件、不落日志。
 */
import COS from 'cos-nodejs-sdk-v5';

import type {
  MediaObjectInfo,
  MediaStore,
  PresignedUpload,
} from '../../src/p1/media-store.ts';

export interface CosConfig {
  region: string;
  bucket: string;
  publicEndpoint: string;
  internalEndpoint: string;
  secretId: string;
  secretKey: string;
}

/** 从环境变量读 COS 配置；缺任何一项都返回 undefined，由调用方回退到本地存储 */
export function readCosConfig(env: NodeJS.ProcessEnv = process.env): CosConfig | undefined {
  const get = (key: string): string => (env[key] ?? '').trim();
  const region = get('COS_REGION');
  const bucket = get('COS_BUCKET');
  const secretId = get('COS_SECRET_ID');
  const secretKey = get('COS_SECRET_KEY');
  if (region === '' || bucket === '' || secretId === '' || secretKey === '') return undefined;
  return {
    region,
    bucket,
    secretId,
    secretKey,
    publicEndpoint: get('COS_PUBLIC_ENDPOINT') || `cos.${region}.myqcloud.com`,
    // 默认也用公网域名：腾讯云 CVM 内访问 COS 公网域名会自动解析到
    // 169.254.0.47 内网网关，不产生公网流量；`cos-internal.*` 只在部分
    // 地域存在（ap-tokyo 没有，解析会得到 0.0.0.1），需要时再显式配置。
    internalEndpoint: get('COS_INTERNAL_ENDPOINT') || `cos.${region}.myqcloud.com`,
  };
}

/** COS SDK 里我们用到的方法；测试注入假实现，不联网 */
export interface CosClientLike {
  putObject(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  getObject(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  headObject(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteObject(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  getObjectUrl(params: Record<string, unknown>): Promise<{ Url: string }>;
}

export type CosClientFactory = (domain: string, config: CosConfig) => CosClientLike;

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { statusCode?: unknown }).statusCode;
  return status === 404;
}

const sdkFactory: CosClientFactory = (domain, config) => {
  const cos = new COS({
    SecretId: config.secretId,
    SecretKey: config.secretKey,
    Domain: domain,
  });
  const call = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const fn = (cos as unknown as Record<string, unknown>)[method] as (
        input: Record<string, unknown>,
        callback: (error: unknown, data: Record<string, unknown>) => void,
      ) => void;
      fn.call(cos, params, (error, data) => {
        if (error) reject(error);
        else resolve(data);
      });
    });
  return {
    putObject: (params) => call('putObject', params),
    getObject: (params) => call('getObject', params),
    headObject: (params) => call('headObject', params),
    deleteObject: (params) => call('deleteObject', params),
    getObjectUrl: (params) => call('getObjectUrl', params) as Promise<{ Url: string }>,
  };
};

const DEFAULT_EXPIRES_SECONDS = 600;
const MIN_EXPIRES_SECONDS = 60;
const MAX_EXPIRES_SECONDS = 3600;

export class CosMediaStore implements MediaStore {
  readonly kind = 'cos';
  private readonly internal: CosClientLike;
  private readonly public: CosClientLike;
  private readonly config: CosConfig;

  constructor(config: CosConfig, factory: CosClientFactory = sdkFactory) {
    this.config = config;
    // SDK 的 Domain 是完整主机名，不会自动拼存储桶；配置里给的是地域域名
    this.internal = factory(hostFor(config.bucket, config.internalEndpoint), config);
    this.public = factory(hostFor(config.bucket, config.publicEndpoint), config);
  }

  private base(): Record<string, unknown> {
    return { Bucket: this.config.bucket, Region: this.config.region };
  }

  async put(key: string, data: Buffer, contentType?: string): Promise<void> {
    await this.internal.putObject({
      ...this.base(),
      Key: key,
      Body: data,
      ...(contentType ? { ContentType: contentType } : {}),
    });
  }

  async get(key: string): Promise<Buffer | undefined> {
    try {
      const data = await this.internal.getObject({ ...this.base(), Key: key });
      const body = data.Body;
      if (Buffer.isBuffer(body)) return body;
      if (body instanceof Uint8Array) return Buffer.from(body);
      return undefined;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  async head(key: string): Promise<MediaObjectInfo | undefined> {
    try {
      const data = await this.internal.headObject({ ...this.base(), Key: key });
      // COS 的 HEAD 把长度放在 headers 里（小写），部分封装版本会给 ContentLength
      const headers = (data.headers ?? {}) as Record<string, unknown>;
      const rawLength = data.ContentLength ?? headers['content-length'];
      const length = Number(rawLength ?? 0);
      const rawType = data.ContentType ?? headers['content-type'];
      return {
        bytes: Number.isFinite(length) ? length : 0,
        ...(typeof rawType === 'string' ? { contentType: rawType } : {}),
      };
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.internal.deleteObject({ ...this.base(), Key: key });
  }

  /** 浏览器直传：签名用公网域名，浏览器才能访问 */
  async presignPut(
    key: string,
    contentType: string,
    expiresSeconds = DEFAULT_EXPIRES_SECONDS,
  ): Promise<PresignedUpload> {
    const expires = clampExpires(expiresSeconds);
    const data = await this.public.getObjectUrl({
      ...this.base(),
      Key: key,
      Method: 'PUT',
      Sign: true,
      Expires: expires,
      Headers: { 'Content-Type': contentType },
    });
    return {
      url: data.Url,
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      expiresAt: Date.now() + expires * 1000,
    };
  }

  async presignGet(
    key: string,
    expiresSeconds = DEFAULT_EXPIRES_SECONDS,
  ): Promise<string> {
    const expires = clampExpires(expiresSeconds);
    const data = await this.public.getObjectUrl({
      ...this.base(),
      Key: key,
      Sign: true,
      Expires: expires,
    });
    return data.Url;
  }
}

function clampExpires(seconds: number): number {
  if (!Number.isFinite(seconds)) return DEFAULT_EXPIRES_SECONDS;
  return Math.min(Math.max(Math.round(seconds), MIN_EXPIRES_SECONDS), MAX_EXPIRES_SECONDS);
}

/** 地域域名 → 存储桶的完整主机名；已经带了桶前缀的不重复拼 */
function hostFor(bucket: string, endpoint: string): string {
  return endpoint.startsWith(`${bucket}.`) ? endpoint : `${bucket}.${endpoint}`;
}
