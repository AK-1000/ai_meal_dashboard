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
  // Strip Postgres GENERATED ALWAYS columns (price_monthly_total, price_yearly_total) to prevent 428C9 errors
  const clean: Record<string, any> = {};
  for (const key of ALLOWED_PLAN_FIELDS) {
    if (body[key] !== undefined) {
      clean[key] = body[key];
    }
  }
  return clean;
}

export const PATCH = withAdminAuth(
  async (req: NextRequest, admin) => {
    try {
      const planId = req.nextUrl.pathname.split('/').slice(-1)[0];
      if (!planId) {
        return NextResponse.json({ error: 'Plan ID is required' }, { status: 400 });
      }

      const body = await req.json();
      const payload = sanitizePlanPayload(body || {});

      if (Object.keys(payload).length === 0) {
        return NextResponse.json({ error: 'No valid updatable fields provided' }, { status: 400 });
      }

      const { data: oldPlan } = await supabaseAdmin
        .from('subscription_plans')
        .select('*')
        .eq('id', planId)
        .single();

      const { data: plan, error } = await supabaseAdmin
        .from('subscription_plans')
        .update(payload)
        .eq('id', planId)
        .select()
        .single();

      if (error) throw error;

      await logAdminAction(
        admin.id,
        'plan.update',
        'subscription_plan',
        planId,
        { before: oldPlan, after: plan },
        req
      );

      return NextResponse.json({ plan });
    } catch (err: any) {
      console.error('Error updating plan:', err);
      return NextResponse.json(
        { error: err.message || 'Failed to update plan' },
        { status: 500 }
      );
    }
  },
  ['super_admin']
);

export const DELETE = withAdminAuth(
  async (req: NextRequest, admin) => {
    try {
      const planId = req.nextUrl.pathname.split('/').slice(-1)[0];
      if (!planId) {
        return NextResponse.json({ error: 'Plan ID is required' }, { status: 400 });
      }

      const { data: plan } = await supabaseAdmin
        .from('subscription_plans')
        .select('name')
        .eq('id', planId)
        .single();

      const { error } = await supabaseAdmin
        .from('subscription_plans')
        .delete()
        .eq('id', planId);

      if (error) throw error;

      await logAdminAction(
        admin.id,
        'plan.delete',
        'subscription_plan',
        planId,
        { name: plan?.name || '' },
        req
      );

      return NextResponse.json({ success: true });
    } catch (err: any) {
      console.error('Error deleting plan:', err);
      return NextResponse.json(
        { error: err.message || 'Failed to delete plan' },
        { status: 500 }
      );
    }
  },
  ['super_admin']
);
