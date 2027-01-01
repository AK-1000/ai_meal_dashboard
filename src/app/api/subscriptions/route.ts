import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';
import {
  classifyUserBucket,
  computeBucketStats,
  isBackOfficeUser,
  PRO_PLAN_ID,
  VIP_PLAN_ID,
} from '@/lib/billing-metrics';

export const GET = withAdminAuth(async (req: NextRequest) => {
  try {
    const searchParams = req.nextUrl.searchParams;
    const page = parseInt(searchParams.get('page') || '1', 10);
    const limit = parseInt(searchParams.get('limit') || '10', 10);
    const search = searchParams.get('search') || '';
    const status = searchParams.get('status') || '';
    const planName = searchParams.get('plan') || '';
    const platform = searchParams.get('platform') || '';
    const cycle = searchParams.get('cycle') || '';

    const offset = (page - 1) * limit;

    let query = supabaseAdmin
      .from('user_subscriptions')
      .select(
        '*, users:user_id(id, email, name, device_platform, trial_status, trial_provider, trial_ends_at, subscription_status, subscription_tier, plan_end_date, account_origin, current_subscription_id), subscription_plans:plan_id(id, name, price_monthly, price_yearly)',
        { count: 'exact' }
      );

    // 1. Filter by search (match email or name in users table)
    if (search) {
      const { data: matchedUsers } = await supabaseAdmin
        .from('users')
        .select('id')
        .or(`email.ilike.%${search}%,name.ilike.%${search}%`);

      const userIds = (matchedUsers || []).map((u) => u.id);
      if (userIds.length > 0) {
        query = query.in('user_id', userIds);
      } else {
        query = query.in('user_id', ['00000000-0000-0000-0000-000000000000']);
      }
    }

    // 2. Filter by status
    if (status) {
      if (status === 'trialing') {
        query = query.or('status.eq.trialing,billing_mode.eq.trial');
      } else if (status === 'back_office') {
        const { data: boUsers } = await supabaseAdmin
          .from('users')
          .select('id')
          .neq('account_origin', 'self_signup');
        const boIds = (boUsers || []).map((u) => u.id);
        if (boIds.length > 0) {
          query = query.or(`billing_mode.eq.complimentary,user_id.in.(${boIds.join(',')})`);
        } else {
          query = query.eq('billing_mode', 'complimentary');
        }
      } else {
        query = query.eq('status', status);
      }
    }

    // 3. Filter by plan
    if (planName) {
      const p = planName.toLowerCase();
      if (p === 'pro_trial' || p === 'trial') {
        query = query.or('billing_mode.eq.trial,status.eq.trialing');
      } else if (p === 'pro' || p === 'pro_paid') {
        query = query
          .eq('plan_id', PRO_PLAN_ID)
          .neq('billing_mode', 'trial')
          .neq('status', 'trialing');
      } else if (p === 'vip') {
        query = query.eq('plan_id', VIP_PLAN_ID);
      }
    }

    // 4. Filter by platform
    if (platform) {
      if (platform === 'ios') {
        query = query.eq('billing_provider', 'apple');
      } else if (platform === 'android') {
        query = query.eq('billing_provider', 'google');
      } else if (platform === 'admin' || platform === 'web' || platform === 'back_office') {
        query = query.in('billing_provider', ['admin', 'manual']);
      } else {
        query = query.eq('billing_provider', platform);
      }
    }

    // 5. Filter by billing cycle
    if (cycle) {
      query = query.eq('billing_cycle', cycle);
    }

    const [
      { data: subscriptions, count, error },
      { count: totalSubs },
      { data: allUsers },
      { data: allSubs },
      { data: plans },
      { data: storePurchases },
      { count: canceledSubs },
    ] = await Promise.all([
      query.order('updated_at', { ascending: false }).range(offset, offset + limit - 1),
      supabaseAdmin.from('user_subscriptions').select('*', { count: 'exact', head: true }),
      supabaseAdmin
        .from('users')
        .select(
          'id, email, subscription_tier, subscription_status, billing_cycle, plan_end_date, trial_status, trial_provider, trial_started_at, trial_ends_at, trial_redemption_id, current_subscription_id, account_origin'
        ),
      supabaseAdmin
        .from('user_subscriptions')
        .select(
          'id, user_id, plan_id, status, billing_cycle, billing_provider, billing_mode, current_period_end, grace_period_ends_at'
        ),
      supabaseAdmin
        .from('subscription_plans')
        .select('id, name, price_monthly, price_yearly'),
      supabaseAdmin
        .from('store_purchases')
        .select('user_id, environment')
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('user_subscriptions')
        .select('*', { count: 'exact', head: true })
        .in('status', ['canceled', 'expired']),
    ]);

    if (error) throw error;

    const subsById = new Map<string, any>();
    (allSubs || []).forEach((s) => subsById.set(s.id, s));

    const planMap = new Map<string, any>();
    (plans || []).forEach((p) => planMap.set(p.id, p));

    const storeEnvByUserId = new Map<string, string>();
    (storePurchases || []).forEach((sp: any) => {
      if (sp.user_id && !storeEnvByUserId.has(sp.user_id)) {
        storeEnvByUserId.set(sp.user_id, sp.environment || 'production');
      }
    });

    const buckets = computeBucketStats(
      allUsers || [],
      subsById,
      planMap,
      storeEnvByUserId
    );

    const decoratedSubs = (subscriptions || []).map((sub: any) => {
      const u = sub.users;
      const backOffice = isBackOfficeUser(u, sub);
      const bucket = u ? classifyUserBucket(u, sub) : (backOffice ? 'back_office' : 'trial_churned');
      return {
        ...sub,
        is_back_office: backOffice,
        bucket,
      };
    });

    return NextResponse.json({
      subscriptions: decoratedSubs,
      stats: {
        total: totalSubs || 0,
        activePaid: buckets.active_paying,
        activePaidPro: buckets.active_paid_pro,
        activePaidVip: buckets.active_paid_vip,
        activeTrials: buckets.active_trial,
        trialChurned: buckets.trial_churned,
        backOffice: buckets.back_office,
        signedUpOnly: buckets.signed_up_only,
        canceled: canceledSubs || 0,
        estimatedMrr: buckets.real_mrr,
        realMrr: buckets.real_mrr,
        sandboxPaying: buckets.sandbox_paying,
      },
      pagination: {
        page,
        limit,
        total: count || 0,
        pages: Math.ceil((count || 0) / limit) || 1,
      },
    });
  } catch (err: any) {
    console.error('Error fetching subscriptions:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to fetch subscriptions' },
      { status: 500 }
    );
  }
});
