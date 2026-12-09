import { prisma } from '@/lib/db/prisma';
import { isS3Available, uploadBufferToS3WithPath } from '@/lib/utils/s3';
import { extractPosterFromVideoUrl } from '@/lib/video/poster';

export type J2VReelStatus = 'PROCESSING' | 'COMPLETE' | 'FAILED';

export function mapJ2VStatus(s?: string): J2VReelStatus {
  const v = (s || '').toLowerCase();
  if (v.includes('error') || v.includes('fail')) return 'FAILED';
  if (v.includes('done') || v.includes('success') || v.includes('complete')) return 'COMPLETE';
  if (v.includes('running') || v.includes('render')) return 'PROCESSING';
  return 'PROCESSING';
}

/**
 * Apply a JSON2Video render result to the matching OrderAiReel.
 * Shared by the J2V webhook and the reconciliation poller.
 * Returns the number of updated AI reels.
 */
export async function applyJ2VResultToAiReel(params: {
  renderId: string;
  status: J2VReelStatus;
  url?: string;
  width?: number;
  height?: number;
}): Promise<number> {
  const { renderId, status } = params;
  const url = params.url;

  const aiReelData: any = { j2vStatus: status };
  if (url) aiReelData.finalUrl = url;
  if (params.width) aiReelData.width = params.width;
  if (params.height) aiReelData.height = params.height;
  if (status === 'FAILED') aiReelData.error = 'J2V render failed';

  const updated = await prisma.orderAiReel.updateMany({ where: { j2vRenderId: renderId }, data: aiReelData });
  if (updated.count === 0) return 0;

  if (status !== 'COMPLETE' || !url) return updated.count;

  // Poster
  try {
    const aiReel = await prisma.orderAiReel.findFirst({ where: { j2vRenderId: renderId }, select: { id: true, orderId: true, thumbnail: true } });
    if (aiReel && !aiReel.thumbnail && isS3Available()) {
      const buf = await extractPosterFromVideoUrl(url);
      if (buf && buf.length > 0) {
        const basePath = `orders/${aiReel.orderId}/ai-reels/posters`;
        const name = `ai-reel-${aiReel.id.slice(0, 8)}.jpg`;
        const { fileUrl } = await uploadBufferToS3WithPath(basePath, name, buf, 'image/jpeg');
        await prisma.orderAiReel.update({ where: { id: aiReel.id }, data: { thumbnail: fileUrl } });
      }
    }
  } catch (e) {
    console.warn('AI Reel poster generation failed', { renderId, e });
  }

  // Copy the final video from JSON2Video CDN to S3
  if (isS3Available()) {
    try {
      const u = new URL(url);
      if (u.hostname.includes('json2video')) {
        const aiReel = await prisma.orderAiReel.findFirst({ where: { j2vRenderId: renderId }, select: { id: true, orderId: true } });
        if (aiReel) {
          const basePath = `orders/${aiReel.orderId}/ai-reels/final`;
          const name = `ai-reel-${aiReel.id.slice(0, 8)}.mp4`;
          const resp = await fetch(url);
          if (resp.ok) {
            const ab = await resp.arrayBuffer();
            const buf = Buffer.from(ab);
            const { fileUrl } = await uploadBufferToS3WithPath(basePath, name, buf, 'video/mp4');
            await prisma.orderAiReel.update({ where: { id: aiReel.id }, data: { finalUrl: fileUrl } });
          }
        }
      }
    } catch (e) {
      console.warn('AI Reel S3 copy failed', { renderId, e });
    }
  }

  return updated.count;
}
