import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db/prisma';
import {
  completeImageStep,
  completeVideoStep,
  failImageStep,
  failVideoStep,
} from '@/lib/kie/pipeline';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const aiReelId = url.searchParams.get('aiReelId');
    const step = url.searchParams.get('step'); // 'image' or 'video'

    if (!aiReelId || !step) {
      return NextResponse.json({ error: 'Missing aiReelId or step' }, { status: 400 });
    }

    const body: any = await req.json().catch(() => ({}));
    console.log('Kie webhook raw:', { aiReelId, step, body });

    const aiReel = await prisma.orderAiReel.findUnique({
      where: { id: aiReelId },
      select: { id: true },
    });

    if (!aiReel) {
      console.warn('Kie webhook: AI reel not found', aiReelId);
      return NextResponse.json({ error: 'AI reel not found' }, { status: 404 });
    }

    // Determine success/failure from Kie callback payload
    // Kie.ai returns output URLs inside data.resultJson (a JSON string)
    // Image tasks: {"resultUrls":["https://..."]}
    // Video tasks: may use different keys like resultUrl, videoUrl, etc.
    let outputUrl: string | undefined;
    if (body?.data?.resultJson) {
      try {
        const parsed = typeof body.data.resultJson === 'string'
          ? JSON.parse(body.data.resultJson)
          : body.data.resultJson;
        console.log('Kie webhook parsed resultJson:', parsed);
        outputUrl = parsed?.resultUrls?.[0]
          || parsed?.resultUrl
          || parsed?.videoUrl
          || parsed?.videoUrls?.[0]
          || parsed?.url
          || parsed?.output
          || parsed?.mediaUrl;
        // If parsed is a string (direct URL)
        if (!outputUrl && typeof parsed === 'string' && parsed.startsWith('http')) {
          outputUrl = parsed;
        }
      } catch { /* ignore parse error */ }
    }
    // Veo video callbacks return the URL inside data.info object
    if (!outputUrl && body?.data?.info) {
      const info = body.data.info;
      console.log('Kie webhook data.info:', JSON.stringify(info));
      outputUrl = info?.videoUrl || info?.url || info?.resultUrl
        || info?.mediaUrl || info?.resultUrls?.[0] || info?.videoUrls?.[0]
        || info?.output;
      // If info has a nested results/videos array
      if (!outputUrl && Array.isArray(info?.videos)) outputUrl = info.videos[0]?.url || info.videos[0];
      if (!outputUrl && Array.isArray(info?.results)) outputUrl = info.results[0]?.url || info.results[0];
    }
    // Fallback to other common fields on the data object itself
    if (!outputUrl) {
      outputUrl = body?.data?.resultUrl || body?.data?.videoUrl || body?.data?.output || body?.output || body?.data?.url || body?.url || body?.data?.result;
    }
    console.log('Kie webhook extracted outputUrl:', outputUrl);
    const taskStatus = (body?.data?.state || body?.data?.status || body?.status || '').toLowerCase();
    const isFailed = taskStatus.includes('fail') || taskStatus.includes('error') || (body?.code && body.code !== 200 && !outputUrl);

    if (step === 'image') {
      if (isFailed || !outputUrl) {
        await failImageStep(aiReelId, `Image transform failed: ${describeFailure(body)}`);
        return NextResponse.json({ ok: true, step: 'image', status: 'FAILED' });
      }
      await completeImageStep(aiReelId, outputUrl);
      return NextResponse.json({ ok: true, step: 'image', status: 'COMPLETE' });
    }

    if (step === 'video') {
      if (isFailed || !outputUrl) {
        await failVideoStep(aiReelId, `Video generation failed: ${describeFailure(body)}`);
        return NextResponse.json({ ok: true, step: 'video', status: 'FAILED' });
      }
      await completeVideoStep(aiReelId, outputUrl);
      return NextResponse.json({ ok: true, step: 'video', status: 'COMPLETE' });
    }

    return NextResponse.json({ error: 'Unknown step' }, { status: 400 });
  } catch (e) {
    console.error('Kie webhook error:', e);
    return NextResponse.json({ error: 'Webhook handling failed' }, { status: 500 });
  }
}

function describeFailure(body: any): string {
  const data = body?.data || {};
  const parts: string[] = [];
  if (data.failCode) parts.push(`code ${data.failCode}`);
  const detail = data.failMsg || data.error || body?.msg;
  if (detail) parts.push(String(detail));
  return parts.length ? parts.join(': ') : 'unknown';
}
