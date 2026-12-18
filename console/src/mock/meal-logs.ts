/**
 * 饮食记录 mock：数据来自 P1 fixtures；mock 模式统一返回内联占位图。
 * 真实模式走 GET /patients/{id}/meal-logs（docs/P1-api.md §5）。
 */
import mealLogsFixture from './fixtures/meal-logs.json';
import { API_BASE, ApiError, isMockMode } from './http.ts';
import { mediaUrl } from './media.ts';

export type MealType = 'breakfast' | 'lunch' | 'dinner' | 'snack';

export interface MealFood {
  name: string;
  portion: string;
}

export interface MealLog {
  id: string;
  patientId: string;
  groupId: string;
  messageId: string;
  mediaId: string;
  photoUrl: string;
  /** 一条记录关联的全部原图（如主食 + 饮品）；旧数据没有该字段时退回 photoUrl */
  photoUrls?: string[];
  mealType: MealType;
  foods: MealFood[];
  notes: string;
  agentComment: string;
  confidence: number;
  sandbox: boolean;
  /** 来源：群消息提取 或 患者端 H5 记录 */
  source?: 'wecom_archive' | 'h5';
  /** 群聊或单聊提取；老数据缺省按群 */
  channel?: 'group' | 'dm';
  /** 记录媒体来源：普通晒图 / 视频截图；老数据缺省按图片 */
  mediaKind?: 'image' | 'video';
  /** 视频来源时的原件回读地址（鉴权接口） */
  videoUrl?: string | null;
  /** H5 音视频（COS 预签名地址），控制台可直接回放 */
  media?: Array<{
    id: string;
    kind: 'image' | 'audio' | 'video';
    mimeType: string;
    durationMs?: number;
    url: string;
    transcript?: string;
  }>;
  createdAt: number;
}

const seed = mealLogsFixture as unknown as MealLog[];

export async function listMealLogs(patientId: string): Promise<MealLog[]> {
  if (!isMockMode) {
    const response = await fetch(
      `${API_BASE}/patients/${encodeURIComponent(patientId)}/meal-logs`,
      { credentials: 'include' },
    );
    const payload = (await response.json().catch(() => null)) as
      | { items?: MealLog[] }
      | { error?: { code?: string; message?: string } }
      | null;
    if (!response.ok) {
      const error = payload && 'error' in payload ? payload.error : undefined;
      throw new ApiError(
        error?.code || 'INTERNAL',
        error?.message || `请求失败（HTTP ${response.status}）`,
        response.status,
      );
    }
    return (payload as { items: MealLog[] }).items;
  }

  return seed
    .filter((item) => item.patientId === patientId && !item.sandbox)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((item) => ({
      ...item,
      photoUrl: mediaUrl(item.mediaId, 'meal', MEAL_TYPE_LABELS[item.mealType]),
    }));
}

export const MEAL_TYPE_LABELS: Record<MealType, string> = {
  breakfast: '早餐',
  lunch: '午餐',
  dinner: '晚餐',
  snack: '加餐',
};
