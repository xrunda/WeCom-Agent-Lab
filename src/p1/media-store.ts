/**
 * 媒体存储端口（MM-01 #282）：本地磁盘与对象存储共用一套接口。
 *
 * 两类用法：
 * - 服务端读写：`put` / `get`，用于本地上传路径、识别 worker 取文件；
 * - 浏览器直传：`presignPut` / `presignGet` / `head`，H5 不经过应用服务器。
 *
 * 不支持直传的存储（本地磁盘）不实现 `presignPut`，路由据此回退到服务端上传，
 * 前端只认接口返回的 `mode`，不感知后端是哪种存储。
 */
import type { Buffer } from 'node:buffer';

export interface PresignedUpload {
  url: string;
  method: 'PUT';
  /** 浏览器必须原样带上的请求头（参与签名） */
  headers?: Record<string, string>;
  expiresAt: number;
}

export interface MediaObjectInfo {
  bytes: number;
  contentType?: string;
}

export interface MediaStore {
  /** 存储类型，用于日志与接口回显（local / cos） */
  readonly kind: string;
  /** 服务端写入；COS 直传模式下只在测试/兜底路径使用 */
  put(key: string, data: Buffer, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer | undefined>;
  /** 浏览器直传地址；不支持时返回 undefined */
  presignPut?(key: string, contentType: string, expiresSeconds?: number): Promise<PresignedUpload | undefined>;
  /** 播放地址；不支持时由 /media/:id 代理读取 */
  presignGet?(key: string, expiresSeconds?: number): Promise<string | undefined>;
  /** 直传完成后确认对象存在与大小 */
  head?(key: string): Promise<MediaObjectInfo | undefined>;
  delete?(key: string): Promise<void>;
}
