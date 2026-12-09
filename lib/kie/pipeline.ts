import { prisma } from '@/lib/db/prisma';
import { generateVideo, getTaskRecord } from '@/lib/kie/kie-provider';
import { triggerJ2VRender } from '@/lib/kie/trigger-j2v';
import { J2VProvider } from '@/lib/video/j2v-provider';
import { applyJ2VResultToAiReel, mapJ2VStatus } from '@/lib/video/j2v-result';
import { isS3Available, uploadBufferToS3WithPath } from '@/lib/utils/s3';

function kieCallbackBase(): string {
  return (process.env.KIE_WEBHOOK_URL || process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '');
}

async function saveImageToS3(orderId: string, reelId: string, outputUrl: string): Promise<string> {
  if (!isS3Available()) return outputUrl;
  try {
    const resp = await fetch(outputUrl);
    if (!resp.ok) return outputUrl;
    const buf = Buffer.from(await resp.arrayBuffer());
    // nano-banana-3 usually returns JPEG (PNG only when background=transparent).
    const contentType = (resp.headers.get('content-type') || 'image/png').split(';')[0].trim();
    const ext = contentType === 'image/jpeg' ? 'jpg' : contentType === 'image/webp' ? 'webp' : 'png';
    const basePath = `orders/${orderId}/ai-reels`;
    const { fileUrl } = await uploadBufferToS3WithPath(basePath, `twilight-${reelId.slice(0, 8)}.${ext}`, buf, contentType);
    return fileUrl;
  } catch (e) {
    console.warn('Failed to copy twilight image to S3', e);
    return outputUrl;
  }
}

async function saveVideoToS3(orderId: string, reelId: string, outputUrl: string): Promise<string> {
  if (!isS3Available()) return outputUrl;
  try {
    const resp = await fetch(outputUrl);
    if (!resp.ok) return outputUrl;
    const buf = Buffer.from(await resp.arrayBuffer());
    const basePath = `orders/${orderId}/ai-reels`;
    const { fileUrl } = await uploadBufferToS3WithPath(basePath, `transition-${reelId.slice(0, 8)}.mp4`, buf, 'video/mp4');
    return fileUrl;
  } catch (e) {
    console.warn('Failed to copy AI video to S3', e);
    return outputUrl;
  }
}

export async function failImageStep(aiReelId: string, message: string): Promise<boolean> {
  const res = await prisma.orderAiReel.updateMany({
    where: { id: aiReelId, kieImageStatus: 'PROCESSING' },
    data: { kieImageStatus: 'FAILED', error: message },
  });
  return res.count > 0;
}

export async function failVideoStep(aiReelId: string, message: string): Promise<boolean> {
  const res = await prisma.orderAiReel.updateMany({
    where: { id: aiReelId, kieVideoStatus: 'PROCESSING' },
    data: { kieVideoStatus: 'FAILED', error: message },
  });
  return res.count > 0;
}

/**
 * Step 1 complete: persist the twilight image and kick off the video task.
 * Uses an atomic status claim so webhook + reconciler can never submit the
 * same video task twice.
 */
export async function completeImageStep(aiReelId: string, outputUrl: string): Promise<boolean> {
  const aiReel = await prisma.orderAiReel.findUnique({ where: { id: aiReelId } });
  if (!aiReel || aiReel.kieImageStatus !== 'PROCESSING') return false;

  const twilightUrl = await saveImageToS3(aiReel.orderId, aiReelId, outputUrl);

  const claimed = await prisma.orderAiReel.updateMany({
    where: { id: aiReelId, kieImageStatus: 'PROCESSING' },
    data: { kieImageStatus: 'COMPLETE', twilightImageUrl: twilightUrl, kieVideoStatus: 'PROCESSING' },
  });
  if (claimed.count === 0) return false;

  try {
    const videoCallbackUrl = `${kieCallbackBase()}/api/integrations/kie/webhook?aiReelId=${aiReelId}&step=video`;
    const { taskId } = await generateVideo(aiReel.sourceImageUrl, twilightUrl, videoCallbackUrl);
    await prisma.orderAiReel.update({
      where: { id: aiReelId },
      data: { kieVideoTaskId: taskId },
    });
  } catch (err: any) {
    await prisma.orderAiReel.updateMany({
      where: { id: aiReelId, kieVideoStatus: 'PROCESSING' },
      data: { kieVideoStatus: 'FAILED', error: `Video generation failed: ${err?.message}` },
    });
  }

  return true;
}

/**
 * Step 2 complete: persist the transition video and kick off the J2V render.
 * Atomic claim prevents duplicate J2V renders.
 */
export async function completeVideoStep(aiReelId: string, outputUrl: string): Promise<boolean> {
  const aiReel = await prisma.orderAiReel.findUnique({ where: { id: aiReelId } });
  if (!aiReel || aiReel.kieVideoStatus !== 'PROCESSING') return false;

  const videoUrl = await saveVideoToS3(aiReel.orderId, aiReelId, outputUrl);

  const claimed = await prisma.orderAiReel.updateMany({
    where: { id: aiReelId, kieVideoStatus: 'PROCESSING' },
    data: { kieVideoStatus: 'COMPLETE', videoUrl, j2vStatus: 'PROCESSING' },
  });
  if (claimed.count === 0) return false;

  try {
    await triggerJ2VRender(aiReelId);
  } catch (err: any) {
    await prisma.orderAiReel.updateMany({
      where: { id: aiReelId, j2vStatus: 'PROCESSING' },
      data: { j2vStatus: 'FAILED', error: `J2V render failed: ${err?.message}` },
    });
  }

  return true;
}

/**
 * Step 3 poll: resolve the J2V render status and finish the reel.
 */
export async function reconcileJ2VStep(aiReelId: string): Promise<boolean> {
  const aiReel = await prisma.orderAiReel.findUnique({ where: { id: aiReelId } });
  if (!aiReel || aiReel.j2vStatus !== 'PROCESSING' || !aiReel.j2vRenderId) return false;

  const provider = new J2VProvider();
  const st = await provider.getStatus(aiReel.j2vRenderId);
  const status = mapJ2VStatus(st.status);

  if (status === 'COMPLETE' && st.url) {
    await applyJ2VResultToAiReel({
      renderId: aiReel.j2vRenderId,
      status,
      url: st.url,
      width: st.width,
      height: st.height,
    });
    return true;
  }
  if (status === 'FAILED') {
    await applyJ2VResultToAiReel({ renderId: aiReel.j2vRenderId, status });
    return true;
  }
  return false;
}

/**
 * Poll Kie.ai / JSON2Video for the next in-flight step of a reel and advance
 * the pipeline. Safe to call repeatedly and concurrently.
 */
export async function reconcileAiReel(aiReelId: string): Promise<boolean> {
  const aiReel = await prisma.orderAiReel.findUnique({ where: { id: aiReelId } });
  if (!aiReel) return false;

  if (aiReel.kieImageStatus === 'PROCESSING' && aiReel.kieImageTaskId) {
    const record = await getTaskRecord(aiReel.kieImageTaskId);
    if (record.state === 'success' && record.resultUrls[0]) {
      return completeImageStep(aiReelId, record.resultUrls[0]);
    }
    if (record.state === 'fail') {
      const detail = [record.failCode ? `code ${record.failCode}` : '', record.failMsg || ''].filter(Boolean).join(': ');
      return failImageStep(aiReelId, `Image transform failed: ${detail || 'unknown'}`);
    }
    return false;
  }

  if (aiReel.kieVideoStatus === 'PROCESSING' && aiReel.kieVideoTaskId) {
    const record = await getTaskRecord(aiReel.kieVideoTaskId);
    if (record.state === 'success' && record.resultUrls[0]) {
      return completeVideoStep(aiReelId, record.resultUrls[0]);
    }
    if (record.state === 'fail') {
      const detail = [record.failCode ? `code ${record.failCode}` : '', record.failMsg || ''].filter(Boolean).join(': ');
      return failVideoStep(aiReelId, `Video generation failed: ${detail || 'unknown'}`);
    }
    return false;
  }

  if (aiReel.j2vStatus === 'PROCESSING' && aiReel.j2vRenderId) {
    return reconcileJ2VStep(aiReelId);
  }

  return false;
}
