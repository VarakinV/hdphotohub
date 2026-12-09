import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/auth';
import { prisma } from '@/lib/db/prisma';
import { reconcileAiReel } from '@/lib/kie/pipeline';

// Give webhooks a head start before polling Kie.ai / JSON2Video ourselves.
const RECONCILE_AFTER_MS = 15_000;

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { id } = await params;
    const user = session.user as any;

    // Admin/superadmin only
    const isAdmin = user?.role === 'ADMIN' || user?.role === 'SUPERADMIN';
    if (!isAdmin) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

    const order = await prisma.order.findUnique({ where: { id }, select: { id: true } });
    if (!order) return NextResponse.json({ error: 'Order not found' }, { status: 404 });

    const query = () => prisma.orderAiReel.findMany({
      where: { orderId: id },
      orderBy: { createdAt: 'desc' },
    });

    let aiReels = await query();

    // Self-heal reels whose webhook never arrived: poll the provider directly.
    const now = Date.now();
    const stale = aiReels.filter((r) =>
      now - r.updatedAt.getTime() > RECONCILE_AFTER_MS && (
        (r.kieImageStatus === 'PROCESSING' && !!r.kieImageTaskId) ||
        (r.kieVideoStatus === 'PROCESSING' && !!r.kieVideoTaskId) ||
        (r.j2vStatus === 'PROCESSING' && !!r.j2vRenderId)
      )
    );

    if (stale.length) {
      await Promise.allSettled(stale.map((r) => reconcileAiReel(r.id)));
      aiReels = await query();
    }

    return NextResponse.json(aiReels);
  } catch (e) {
    console.error(e);
    return NextResponse.json({ error: 'Failed to fetch AI reels' }, { status: 500 });
  }
}
