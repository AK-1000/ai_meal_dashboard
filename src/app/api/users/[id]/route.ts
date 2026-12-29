import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth, logAdminAction } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { classifyUserBucket, isBackOfficeUser } from '@/lib/billing-metrics';

const ALLOWED_PROFILE_PATCH_FIELDS = [
  'name',
  'height',
  'weight',
  'target_weight',
  'gender',
  'age',
  'activity_level',
  'preferred_diet',
  'dietary_preference',
  'allergies',
  'health_conditions',
  'country',
  'phone_number',
];

export const GET = withAdminAuth(async (req: NextRequest) => {
  try {
    const userId = req.nextUrl.pathname.split('/').slice(-1)[0];
    if (!userId) {
      return NextResponse.json({ error: 'User ID is required' }, { status: 400 });
    }

    const { data: user, error: userErr } = await supabaseAdmin
      .from('users')
      .select('*')
      .eq('id', userId)
      .single();

    if (userErr || !user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    const [
      { data: subscriptions },
      { data: payments },
      { data: storePurchases },
      { data: auditLogs },
      { data: appLogs },
      { data: waterLogs },
      { data: weightLogs },
      { data: mealPlans },
      { data: mealPlanJobs },
    ] = await Promise.all([
      supabaseAdmin
        .from('user_subscriptions')
        .select('*, subscription_plans(id, name, price_monthly, price_yearly)')
        .eq('user_id', userId)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('payment_history')
        .select(
          'id, amount, currency, status, platform, environment, event_type, store_order_id, provider_transaction_id, store_purchase_id, areeba_transaction_id, areeba_order_id, apple_transaction_id, metadata, created_at'
        )
        .eq('user_id', userId)
        .order('created_at', { ascending: false }),
      // NEVER select purchase_token_encrypted
      supabaseAdmin
        .from('store_purchases')
        .select(
          'id, provider, environment, product_id, base_plan_id, order_id, purchase_state, expires_at, created_at'
        )
        .eq('user_id', userId)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('admin_audit_log')
        .select('*')
        .eq('entity_id', userId)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('app_logs')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(50),
      supabaseAdmin
        .from('water_logs')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(30),
      supabaseAdmin
        .from('weight_logs')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(30),
      supabaseAdmin
        .from('user_meal_plans')
        .select('id, start_date, end_date, completed, created_at')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(10),
      supabaseAdmin
        .from('job_status')
        .select(
          'id, type, status, progress, stage, error_code, error_message, attempt_count, created_at, updated_at, completed_at, result, metrics'
        )
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(15),
    ]);

    const PRODUCT_PRICES: Record<string, number> = {
      'com.aimeal.pro': 10.99,
      'com.aimeal.vip': 14.99,
      'com.aimeal.pro.monthly': 10.99,
      'com.aimeal.pro.yearly': 89.99,
      'com.aimeal.vip.monthly': 14.99,
      'com.aimeal.vip.yearly': 125.91,
    };

    const seenSpIds = new Set<string>();
    const seenOrderIds = new Set<string>();

    const normalizedPh = (payments || []).map((p: any) => {
      if (p.store_purchase_id) seenSpIds.add(String(p.store_purchase_id));
      if (p.store_order_id) seenOrderIds.add(String(p.store_order_id));
      if (p.provider_transaction_id) seenOrderIds.add(String(p.provider_transaction_id));
      return {
        id: p.id,
        amount: Number(p.amount) || 0,
        currency: p.currency || 'USD',
        status: String(p.status || 'succeeded').toLowerCase(),
        platform: p.metadata?.provider || p.platform || 'ios',
        event_type: p.event_type || null,
        environment: p.environment || 'production',
        created_at: p.created_at,
        areeba_transaction_id: p.areeba_transaction_id || p.areeba_order_id,
        apple_transaction_id: p.store_order_id || p.apple_transaction_id || p.provider_transaction_id,
      };
    });

    const normalizedSp = (storePurchases || [])
      .filter((s: any) => {
        if (seenSpIds.has(String(s.id))) return false;
        if (s.order_id && seenOrderIds.has(String(s.order_id))) return false;
        return true;
      })
      .map((s: any) => ({
        id: s.id,
        amount: PRODUCT_PRICES[s.product_id] || 10.99,
        currency: 'USD',
        status:
          s.purchase_state === 'revoked' || s.purchase_state === 'canceled'
            ? 'refunded'
            : 'succeeded',
        platform: s.provider === 'apple' ? 'ios' : 'google_play',
        event_type: 'initial_purchase',
        environment: s.environment || 'production',
        created_at: s.created_at,
        areeba_transaction_id: null,
        apple_transaction_id: s.order_id || null,
      }));

    const combinedPayments = [...normalizedPh, ...normalizedSp].sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );

    const activeSub =
      (subscriptions || []).find((s: any) => s.id === user.current_subscription_id) ||
      (subscriptions || [])[0] ||
      null;
    const bucket = classifyUserBucket(user, activeSub);

    return NextResponse.json({
      user: {
        ...user,
        bucket,
        is_back_office: isBackOfficeUser(user, activeSub),
      },
      subscriptions: subscriptions || [],
      payments: combinedPayments,
      auditLogs: auditLogs || [],
      appLogs: appLogs || [],
      mealPlans: mealPlans || [],
      mealPlanJobs: mealPlanJobs || [],
      healthLogs: {
        waterLogs: waterLogs || [],
        weightLogs: weightLogs || [],
      },
    });
  } catch (err: any) {
    console.error('Error fetching user details:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to fetch user details' },
      { status: 500 }
    );
  }
});

export const PATCH = withAdminAuth(
  async (req: NextRequest, admin) => {
    try {
      const userId = req.nextUrl.pathname.split('/').slice(-1)[0];
      if (!userId) {
        return NextResponse.json({ error: 'User ID is required' }, { status: 400 });
      }

      const body = await req.json();

      // Strictly whitelist profile fields — prevents mass assignment (e.g. is_admin) and
      // prevents accidentally downgrading VIP -> Pro when updating profile details.
      // Subscription changes MUST go through PATCH /api/users/[id]/subscription (rpc_admin_manage_subscription).
      const safePatch: Record<string, any> = {};
      for (const field of ALLOWED_PROFILE_PATCH_FIELDS) {
        if (body[field] !== undefined) {
          safePatch[field] = body[field];
        }
      }

      if (Object.keys(safePatch).length === 0) {
        return NextResponse.json(
          {
            error:
              'No editable profile fields provided. Use /api/users/[id]/subscription for subscription changes.',
          },
          { status: 400 }
        );
      }

      safePatch.updated_at = new Date().toISOString();

      const { data: oldUser } = await supabaseAdmin
        .from('users')
        .select('*')
        .eq('id', userId)
        .single();

      const { data: newUser, error } = await supabaseAdmin
        .from('users')
        .update(safePatch)
        .eq('id', userId)
        .select()
        .single();

      if (error) throw error;

      await logAdminAction(
        admin.id,
        'user.update',
        'user',
        userId,
        { before: oldUser, after: newUser },
        req
      );

      return NextResponse.json({ user: newUser });
    } catch (err: any) {
      console.error('Error updating user:', err);
      return NextResponse.json(
        { error: err.message || 'Failed to update user' },
        { status: 500 }
      );
    }
  },
  ['super_admin', 'content_manager']
);

export const DELETE = withAdminAuth(
  async (req: NextRequest, admin) => {
    try {
      const userId = req.nextUrl.pathname.split('/').slice(-1)[0];
      if (!userId) {
        return NextResponse.json({ error: 'User ID is required' }, { status: 400 });
      }

      const { data: user } = await supabaseAdmin
        .from('users')
        .select('email')
        .eq('id', userId)
        .maybeSingle();

      // 1. Atomic DB cleanup of private.* billing rows, subscriptions, and public.users (prevents FK 23503 crash)
      const { error: rpcErr } = await supabaseAdmin.rpc('rpc_delete_user_account_atomic', {
        p_user_id: userId,
        p_deleted_by: `admin:${admin.email}`,
      });

      if (rpcErr) {
        console.warn('rpc_delete_user_account_atomic fallback:', rpcErr.message);
        const { error: dbErr } = await supabaseAdmin
          .from('users')
          .delete()
          .eq('id', userId);
        if (dbErr) throw dbErr;
      }

      // 2. Delete Supabase Auth user
      const { error: authErr } = await supabaseAdmin.auth.admin.deleteUser(userId);
      if (authErr) {
        console.warn('Auth user delete warning (might already be deleted):', authErr.message);
      }

      await logAdminAction(
        admin.id,
        'user.delete',
        'user',
        userId,
        { email: user?.email || '' },
        req
      );

      return NextResponse.json({ success: true });
    } catch (err: any) {
      console.error('Error deleting user:', err);
      return NextResponse.json(
        { error: err.message || 'Failed to delete user' },
        { status: 500 }
      );
    }
  },
  ['super_admin']
);
