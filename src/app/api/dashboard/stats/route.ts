import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';
import {
  classifyUserBucket,
  computeBucketStats,
  isSandboxEmail,
  isSandboxTransaction,
} from '@/lib/billing-metrics';
import { startOfMonth, subDays, format } from 'date-fns';

const PRODUCT_PRICES: Record<string, number> = {
  'com.aimeal.pro': 10.99,
  'com.aimeal.vip': 14.99,
  'com.aimeal.pro.monthly': 10.99,
  'com.aimeal.pro.yearly': 89.99,
  'com.aimeal.vip.monthly': 14.99,
  'com.aimeal.vip.yearly': 125.91,
};

const getAndroidPrice = (productId?: string | null, basePlanId?: string | null) => {
  if (basePlanId) {
    const b = basePlanId.toLowerCase();
    if (b.includes('year') || b.includes('annual')) {
      return (productId || '').toLowerCase().includes('vip') ? 125.91 : 89.99;
    }
  }
  if (productId && PRODUCT_PRICES[productId]) {
    return PRODUCT_PRICES[productId];
  }
  return 10.99;
};

export const GET = withAdminAuth(async (_req: NextRequest) => {
  try {
    const firstOfCurrentMonth = startOfMonth(new Date()).toISOString();
    const thirtyDaysAgo = subDays(new Date(), 30).toISOString();

    const [
      { data: allUsers, error: usersErr },
      { data: allSubs, error: subsErr },
      { data: plans },
      { data: storePurchases },
      { data: currentMonthPayments },
      { data: latestUsers },
      { data: phRecent },
    ] = await Promise.all([
      supabaseAdmin
        .from('users')
        .select(
          'id, email, name, device_platform, subscription_tier, subscription_status, billing_cycle, plan_end_date, trial_status, trial_provider, trial_started_at, trial_ends_at, trial_redemption_id, current_subscription_id, account_origin, created_at'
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
        .select(
          'id, user_id, provider, environment, product_id, base_plan_id, order_id, purchase_state, safe_metadata, created_at, users(email)'
        )
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('payment_history')
        .select(
          'id, amount, currency, status, platform, environment, event_type, store_order_id, provider_transaction_id, store_purchase_id, areeba_transaction_id, metadata, created_at, users(email)'
        )
        .in('status', ['succeeded', 'success'])
        .gte('created_at', firstOfCurrentMonth),
      supabaseAdmin
        .from('users')
        .select(
          'id, email, name, subscription_tier, subscription_status, trial_status, trial_ends_at, trial_provider, plan_end_date, current_subscription_id, account_origin, created_at'
        )
        .order('created_at', { ascending: false })
        .limit(5),
      supabaseAdmin
        .from('payment_history')
        .select(
          'id, amount, currency, status, platform, environment, event_type, store_order_id, provider_transaction_id, store_purchase_id, metadata, created_at, users(email)'
        )
        .order('created_at', { ascending: false })
        .limit(10),
    ]);

    if (usersErr) throw usersErr;
    if (subsErr) throw subsErr;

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

    // 1. Canonical 5-Bucket Funnel & Real MRR (100% consistent with Users & Subscriptions)
    const buckets = computeBucketStats(
      allUsers || [],
      subsById,
      planMap,
      storeEnvByUserId
    );

    // 2. Current Month Production Revenue (deduplicated between payment_history and legacy store_purchases)
    let currentMonthRevenue = 0;
    const seenOrderIds = new Set<string>();
    const seenStorePurchaseIds = new Set<string>();

    (currentMonthPayments || []).forEach((p: any) => {
      if (p.store_order_id) seenOrderIds.add(String(p.store_order_id));
      if (p.provider_transaction_id) seenOrderIds.add(String(p.provider_transaction_id));
      if (p.store_purchase_id) seenStorePurchaseIds.add(String(p.store_purchase_id));
      if (String(p.event_type || '').toLowerCase() === 'trial_start') return;
      if (isSandboxTransaction(p, p.users?.email)) return;
      currentMonthRevenue += Number(p.amount) || 0;
    });

    // Fallback for any production Google Play store_purchases not yet mirrored in payment_history
    (storePurchases || []).forEach((s: any) => {
      if (!s.created_at || s.created_at < firstOfCurrentMonth) return;
      if (seenStorePurchaseIds.has(String(s.id))) return;
      if (s.order_id && seenOrderIds.has(String(s.order_id))) return;
      if (isSandboxTransaction(s, s.users?.email)) return;
      const state = String(s.purchase_state || '').toLowerCase();
      const isPaidState =
        state === '0' || state === 'purchased' || state === 'active' || state === 'expired';
      if (isPaidState) {
        currentMonthRevenue += getAndroidPrice(s.product_id, s.base_plan_id);
      }
    });

    currentMonthRevenue = Number(currentMonthRevenue.toFixed(2));

    // 3. Platform Split
    const platformCounts: Record<string, number> = { ios: 0, android: 0, other: 0 };
    (allUsers || []).forEach((u: any) => {
      const platform = (u.device_platform || 'other').toLowerCase();
      if (platform === 'ios') platformCounts.ios++;
      else if (platform === 'android') platformCounts.android++;
      else platformCounts.other++;
    });

    const platformSplit = [
      { name: 'iOS', value: platformCounts.ios },
      { name: 'Android', value: platformCounts.android },
      { name: 'Other', value: platformCounts.other },
    ];

    // 4. Canonical Funnel / Tier Split
    const tierSplit = [
      { name: 'Active Paying (Pro)', value: buckets.active_paid_pro },
      { name: 'Active Paying (VIP)', value: buckets.active_paid_vip },
      { name: 'Active Trial', value: buckets.active_trial },
      { name: 'Trial Churned', value: buckets.trial_churned },
      { name: 'Signed Up Only', value: buckets.signed_up_only },
      { name: 'Back Office', value: buckets.back_office },
    ].filter((d) => d.value > 0);

    // 5. Growth over last 30 days
    const signupTrendMap = new Map<string, number>();
    for (let i = 29; i >= 0; i--) {
      signupTrendMap.set(format(subDays(new Date(), i), 'yyyy-MM-dd'), 0);
    }

    (allUsers || []).forEach((u: any) => {
      if (u.created_at && u.created_at >= thirtyDaysAgo) {
        const dateStr = format(new Date(u.created_at), 'yyyy-MM-dd');
        if (signupTrendMap.has(dateStr)) {
          signupTrendMap.set(dateStr, signupTrendMap.get(dateStr)! + 1);
        }
      }
    });

    const signupTrend = Array.from(signupTrendMap.entries()).map(([date, count]) => ({
      date: format(new Date(date), 'MMM dd'),
      Signups: count,
    }));

    // 6. Recent Signups with canonical bucket tag
    const decoratedRecentUsers = (latestUsers || []).map((u: any) => {
      const activeSub = u.current_subscription_id
        ? subsById.get(u.current_subscription_id)
        : null;
      const bucket = classifyUserBucket(u, activeSub);
      return {
        ...u,
        bucket,
        is_back_office: bucket === 'back_office',
      };
    });

    // 7. Recent Production Payments (fallback to all if none)
    const recentPhNormalized = (phRecent || []).map((p: any) => ({
      id: p.id,
      amount: Number(p.amount) || 0,
      currency: p.currency || 'USD',
      status: String(p.status || 'succeeded').toLowerCase(),
      platform: p.metadata?.provider || p.platform || 'ios',
      event_type: p.event_type || null,
      order_id: p.store_order_id || p.provider_transaction_id || null,
      is_sandbox: isSandboxTransaction(p, p.users?.email),
      created_at: p.created_at,
      users: p.users,
    }));

    const prodRecent = recentPhNormalized.filter((p) => !p.is_sandbox);
    const combinedRecentPayments = (prodRecent.length > 0 ? prodRecent : recentPhNormalized).slice(0, 5);

    return NextResponse.json({
      stats: {
        totalUsers: buckets.total,
        activeSubs: buckets.active_paying,
        currentMonthRevenue,
        realMrr: buckets.real_mrr,
        buckets,
      },
      charts: {
        platformSplit,
        tierSplit,
        signupTrend,
      },
      recentActivity: {
        users: decoratedRecentUsers,
        payments: combinedRecentPayments,
      },
    });
  } catch (err: any) {
    console.error('Error fetching dashboard stats:', err);
    return NextResponse.json(
      { error: err.message || 'Internal Server Error' },
      { status: 500 }
    );
  }
});
