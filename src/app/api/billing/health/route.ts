import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';

export const GET = withAdminAuth(async (req: NextRequest) => {
  try {
    const limitParam = parseInt(req.nextUrl.searchParams.get('limit') || '40', 10);
    const limit = Math.max(1, Math.min(limitParam || 40, 100));

    const { data, error } = await supabaseAdmin.rpc('rpc_get_billing_health', {
      p_limit: limit,
    });

    if (error) {
      // Safe degraded fallback if Migration 02 has not been applied yet
      console.warn('rpc_get_billing_health unavailable:', error.message);
      return NextResponse.json({
        health: {
          provider_events: [],
          subscription_events: [],
          store_summary: [],
          drift_count: 0,
          checked_at: new Date().toISOString(),
          warning: error.message,
        },
      });
    }

    return NextResponse.json({ health: data });
  } catch (err: any) {
    console.error('Error fetching billing health:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to fetch billing health' },
      { status: 500 }
    );
  }
});
