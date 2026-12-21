import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth, logAdminAction } from '@/lib/auth-helpers';

export const POST = withAdminAuth(async (req: NextRequest, admin) => {
  try {
    const {
      userId,
      mode = 'standard',
      userNotes = '',
      forceRegenerate = true,
    } = await req.json();

    if (!userId) {
      return NextResponse.json({ error: 'User ID is required' }, { status: 400 });
    }

    const authHeader = req.headers.get('authorization');
    if (!authHeader) {
      return NextResponse.json({ error: 'Authorization token is required' }, { status: 401 });
    }

    const baseUrl = (process.env.BACKEND_API_URL || '').replace(/\/+$/, '');
    if (!baseUrl) {
      return NextResponse.json({ error: 'BACKEND_API_URL is not configured' }, { status: 500 });
    }

    const backendUrl = `${baseUrl}/api/v1/admin/meals/trigger`;

    const backendRes = await fetch(backendUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': authHeader,
      },
      body: JSON.stringify({
        userId,
        mode: mode === 'redo' ? 'redo' : 'standard',
        userNotes,
        forceRegenerate: Boolean(forceRegenerate),
      }),
    });

    const result = await backendRes.json().catch(() => ({}));

    if (!backendRes.ok) {
      return NextResponse.json(
        { error: result.error || 'Backend failed to trigger meal plan generation' },
        { status: backendRes.status }
      );
    }

    await logAdminAction(
      admin.id,
      mode === 'redo' ? 'meal_plan.redo' : 'meal_plan.trigger',
      'user',
      userId,
      { mode, userNotes, forceRegenerate, result },
      req
    );

    return NextResponse.json(result);
  } catch (err: any) {
    console.error('Error triggering meal plan:', err);
    return NextResponse.json(
      { error: err.message || 'Internal Server Error' },
      { status: 500 }
    );
  }
});
