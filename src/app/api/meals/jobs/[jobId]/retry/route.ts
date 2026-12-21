import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth, logAdminAction } from '@/lib/auth-helpers';

export const POST = withAdminAuth(async (req: NextRequest, admin) => {
  try {
    const parts = req.nextUrl.pathname.split('/');
    const jobId = parts[parts.length - 2]; // /api/meals/jobs/[jobId]/retry

    if (!jobId) {
      return NextResponse.json({ error: 'Job ID is required' }, { status: 400 });
    }

    const authHeader = req.headers.get('authorization');
    if (!authHeader) {
      return NextResponse.json({ error: 'Authorization token is required' }, { status: 401 });
    }

    const baseUrl = (process.env.BACKEND_API_URL || '').replace(/\/+$/, '');
    if (!baseUrl) {
      return NextResponse.json({ error: 'BACKEND_API_URL is not configured' }, { status: 500 });
    }

    const backendRes = await fetch(`${baseUrl}/api/v1/admin/meals/jobs/${jobId}/retry`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': authHeader,
      },
    });

    const result = await backendRes.json().catch(() => ({}));
    if (!backendRes.ok) {
      return NextResponse.json(
        { error: result.error || 'Failed to retry job' },
        { status: backendRes.status }
      );
    }

    await logAdminAction(admin.id, 'meal_plan.retry', 'job_status', jobId, { result }, req);
    return NextResponse.json(result);
  } catch (err: any) {
    console.error('Error retrying meal plan job:', err);
    return NextResponse.json(
      { error: err.message || 'Internal Server Error' },
      { status: 500 }
    );
  }
});
