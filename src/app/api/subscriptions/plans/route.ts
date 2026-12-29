import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth, logAdminAction } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';

const ALLOWED_PLAN_FIELDS = [
  'name',
  'description',
  'price_monthly',
  'price_yearly',
  'price_monthly_vat',
  'price_yearly_vat',
  'vat_percentage',
  'currency',
  'features',
  'rank',
  'active',
  'is_active',
  'areeba_product_code',
  'apple_product_id_monthly',
  'apple_product_id_yearly',
  'google_product_id',
];

function sanitizePlanPayload(body: Record<string, any>): Record<string, any> {
  // Never pass Postgres GENERATED ALWAYS columns (price_monthly_total, price_yearly_total)
  const clean: Record<string, any> = {};
  for (const key of ALLOWED_PLAN_FIELDS) {
    if (body[key] !== undefined) {
      clean[key] = body[key];
    }
  }
  return clean;
}

export const GET = withAdminAuth(async (_req: NextRequest) => {
  try {
    const { data: plans, error } = await supabaseAdmin
      .from('subscription_plans')
      .select('*')
      .order('rank', { ascending: true });

    if (error) throw error;

    return NextResponse.json({ plans });
  } catch (err: any) {
    console.error('Error fetching subscription plans:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to fetch subscription plans' },
      { status: 500 }
    );
  }
});

export const POST = withAdminAuth(
  async (req: NextRequest, admin) => {
    try {
      const body = await req.json();
      const payload = sanitizePlanPayload(body || {});

      if (!payload.name) {
        return NextResponse.json({ error: 'Plan name is required' }, { status: 400 });
      }

      const { data: plan, error } = await supabaseAdmin
        .from('subscription_plans')
        .insert(payload)
        .select()
        .single();

      if (error) throw error;

      await logAdminAction(
        admin.id,
        'plan.create',
        'subscription_plan',
        plan.id,
        plan,
        req
      );

      return NextResponse.json({ plan });
    } catch (err: any) {
      console.error('Error creating plan:', err);
      return NextResponse.json(
        { error: err.message || 'Failed to create plan' },
        { status: 500 }
      );
    }
  },
  ['super_admin']
);
