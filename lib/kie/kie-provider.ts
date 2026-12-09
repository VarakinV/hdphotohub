/**
 * Kie.ai API client for AI image transformation and video generation.
 *
 * Step 1: Transform daytime photo → twilight using nano-banana-3 model
 * Step 2: Generate day→twilight transition video using Veo 3.1 (veo-3-1, veo3_lite tier)
 *
 * Model IDs and request shapes follow the live Kie.ai catalog/schema:
 * - https://api.kie.ai/api/v1/models/nano-banana-3/schema
 * - https://api.kie.ai/api/v1/models/veo-3-1/schema
 */

const KIE_BASE_URL = 'https://api.kie.ai/api/v1';

export const KIE_IMAGE_MODEL = 'nano-banana-3';
export const KIE_VIDEO_MODEL = 'veo-3-1';
export const KIE_VIDEO_TIER = 'veo3_lite';
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;

async function withRetry<T>(fn: () => Promise<T>, retries = MAX_RETRIES, delay = RETRY_DELAY_MS): Promise<T> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      const isServerError = err?.message?.includes('500') || err?.message?.includes('Internal');
      if (!isServerError || attempt === retries) throw err;
      console.warn(`Kie.ai retry ${attempt + 1}/${retries} after error:`, err.message);
      await new Promise((r) => setTimeout(r, delay * (attempt + 1)));
    }
  }
  throw lastError;
}

function getApiKey(): string {
  const key = process.env.KIE_API_KEY;
  if (!key) throw new Error('Missing KIE_API_KEY environment variable');
  return key;
}

function headers(): Record<string, string> {
  return {
    Authorization: `Bearer ${getApiKey()}`,
    'Content-Type': 'application/json',
  };
}

export interface KieTaskResult {
  taskId: string;
}

/**
 * Step 1: Transform a daytime real estate photo into a twilight version
 * using the nano-banana-3 (image-to-image) model.
 */
export async function transformToTwilight(
  imageUrl: string,
  callbackUrl: string
): Promise<KieTaskResult> {
  return withRetry(async () => {
    const body = {
      model: KIE_IMAGE_MODEL,
      callBackUrl: callbackUrl,
      input: {
        prompt:
          'Transform this daytime real estate photo into a realistic twilight version. CRITICAL: Preserve the exact architectural structure of the house — do not add, remove, or modify any windows, doors, walls, roof, chimneys, columns, steps, railings, light fixtures, or any other structural elements. Preserve all existing landscaping exactly — do not add, remove, or modify any trees, bushes, plants, fences, walkways, driveways, or yard features. Only change the lighting to simulate natural twilight conditions: add warm interior light glow through existing windows, realistic dusk sky colors, and subtle ambient lighting. The house structure, landscaping, and all visible elements must remain pixel-identical to the original photo.',
        image_input: [imageUrl],
        aspect_ratio: '4:3',
        resolution: '2K',
      },
    };

    const res = await fetch(`${KIE_BASE_URL}/jobs/createTask`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Kie.ai image transform error: ${res.status} ${txt}`);
    }

    const json: any = await res.json().catch(() => ({}));
    if (json.code !== 200 || !json.data?.taskId) {
      throw new Error(`Kie.ai image transform failed: ${JSON.stringify(json)}`);
    }
    return { taskId: json.data.taskId };
  });
}

/**
 * Step 2: Generate a cinematic day-to-twilight transition video
 * using the Veo 3.1 unified task API (veo3_lite tier) with
 * REFERENCE_2_VIDEO generation type.
 *
 * REFERENCE_2_VIDEO supports 1–3 reference images and requires duration 8.
 */
export async function generateVideo(
  dayImageUrl: string,
  twilightImageUrl: string,
  callbackUrl: string
): Promise<KieTaskResult> {
  return withRetry(async () => {
    const body = {
      model: KIE_VIDEO_MODEL,
      callBackUrl: callbackUrl,
      input: {
        prompt:
          'Create a cinematic real estate transition video. CRITICAL: Preserve the exact architectural structure and all elements of the house throughout the entire transition — no windows, doors, walls, roof, landscaping, trees, bushes, fences, or any other elements should appear, disappear, or change shape at any point during the video. Only the lighting and sky should change. Start with the daytime image, smoothly transition into the twilight version over the first 3-5 seconds. Add a subtle slow zoom effect. Duration 8 seconds total.',
        model: KIE_VIDEO_TIER,
        image_urls: [dayImageUrl, twilightImageUrl],
        generation_type: 'REFERENCE_2_VIDEO',
        aspect_ratio: '16:9',
        duration: 8,
      },
    };

    const res = await fetch(`${KIE_BASE_URL}/jobs/createTask`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Kie.ai video generate error: ${res.status} ${txt}`);
    }

    const json: any = await res.json().catch(() => ({}));
    if (json.code !== 200 || !json.data?.taskId) {
      throw new Error(`Kie.ai video generate failed: ${JSON.stringify(json)}`);
    }
    return { taskId: json.data.taskId };
  });
}

/**
 * Fetch a task record (used to reconcile tasks whose webhook never arrived).
 * Unified task interface: https://api.kie.ai/api/v1/jobs/recordInfo
 */
export interface KieTaskRecord {
  state: string; // waiting | queuing | generating | success | fail
  resultUrls: string[];
  failCode?: string;
  failMsg?: string;
}

export async function getTaskRecord(taskId: string): Promise<KieTaskRecord> {
  const res = await fetch(`${KIE_BASE_URL}/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`, {
    method: 'GET',
    headers: headers(),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Kie.ai record error: ${res.status} ${txt}`);
  }

  const json: any = await res.json().catch(() => ({}));
  if (json.code !== 200 || !json.data) {
    throw new Error(`Kie.ai record failed: ${JSON.stringify(json)}`);
  }

  const data = json.data;
  let parsed: any = {};
  try {
    parsed = typeof data.resultJson === 'string' ? JSON.parse(data.resultJson) : data.resultJson || {};
  } catch { /* ignore parse error */ }

  return {
    state: String(data.state || '').toLowerCase(),
    resultUrls: parsed?.resultUrls || data?.response?.resultUrls || [],
    failCode: data.failCode || undefined,
    failMsg: data.failMsg || undefined,
  };
}
