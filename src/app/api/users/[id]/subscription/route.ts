import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth, logAdminAction } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';
import {
  classifyUserBucket,
  isBackOfficeUser,
  PRO_PLAN_ID,
  VIP_PLAN_ID,
} from '@/lib/billing-metrics';

export const GET = withAdminAuth(async (req: NextRequest) => {
  try {
    const urlParts = req.nextUrl.pathname.split('/');
    const userId = urlParts[urlParts.indexOf('users') + 1];

    if (!userId) {
      return NextResponse.json({ error: 'User ID is required' }, { status: 400 });
    }

    const { data: user, error: userErr } = await supabaseAdmin
      .from('users')
      .select(
        'id, email, name, subscription_tier, subscription_status, billing_cycle, plan_end_date, trial_status, trial_provider, trial_started_at, trial_ends_at, trial_verified_at, current_subscription_id, device_platform, account_origin'
      )
      .eq('id', userId)
      .single();

    if (userErr || !user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    const [{ data: subscriptions }, { data: plans }] = await Promise.all([
      supabaseAdmin
        .from('user_subscriptions')
        .select('*, subscription_plans(name, price_monthly, price_yearly)')
        .eq('user_id', userId)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('subscription_plans')
        .select('*')
        .order('rank', { ascending: true }),
    ]);

    const activeSub =
      (subscriptions || []).find((s: any) => s.id === user.current_subscription_id) ||
      (subscriptions || [])[0] ||
      null;
    const isStoreOwned =
      activeSub &&
      ['apple', 'google'].includes(String(activeSub.billing_provider || '').toLowerCase()) &&
      ['active', 'trialing', 'grace_period'].includes(String(activeSub.status || '').toLowerCase()) &&
      (!activeSub.current_period_end ||
        new Date(activeSub.current_period_end).getTime() > Date.now());

    return NextResponse.json({
      user: {
        ...user,
        bucket: classifyUserBucket(user, activeSub),
        is_back_office: isBackOfficeUser(user, activeSub),
        is_store_owned: Boolean(isStoreOwned),
        active_billing_provider: activeSub?.billing_provider || null,
      },
      subscriptions: subscriptions || [],
      plans: plans || [],
    });
  } catch (err: any) {
    console.error('Error fetching subscription details:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to fetch subscription' },
      { status: 500 }
    );
  }
});

export const PATCH = withAdminAuth(
  async (req: NextRequest, admin) => {
    try {
      const urlParts = req.nextUrl.pathname.split('/');
      const userId = urlParts[urlParts.indexOf('users') + 1];

      if (!userId) {
        return NextResponse.json({ error: 'User ID is required' }, { status: 400 });
      }

      const body = await req.json();
      const {
        action, // 'grant_trial' | 'extend_trial' | 'change_tier' | 'convert_to_paid' | 'cancel'
        trialDays,
        trialEndDate,
        tier, // 'pro' | 'vip'
        billingCycle, // 'monthly' | 'yearly'
        planEndDate,
        status, // 'active' | 'trialing' | 'grace_period' | 'past_due' | 'canceled' | 'expired'
        forceOverrideStore = false,
        markBackOffice = false,
        reason,
      } = body;

      const { data: user, error: fetchErr } = await supabaseAdmin
        .from('users')
        .select('*')
        .eq('id', userId)
        .single();

      if (fetchErr || !user) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 });
      }

      const now = new Date();
      let targetPlanId = tier === 'vip' ? VIP_PLAN_ID : PRO_PLAN_ID;
      let targetStatus = status || 'active';
      let targetCycle = billingCycle || user.billing_cycle || 'monthly';
      let targetMode: 'complimentary' | 'trial' = 'complimentary';
      let targetPeriodEnd: Date | null = null;
      let actionReason = reason || `Admin action: ${action}`;

      if (action === 'grant_trial' || action === 'extend_trial') {
        const days = Number(trialDays) || 7;
        targetPlanId = PRO_PLAN_ID;
        targetStatus = 'trialing';
        targetMode = 'trial';
        if (trialEndDate) {
          targetPeriodEnd = new Date(trialEndDate);
        } else if (
          action === 'extend_trial' &&
          user.trial_ends_at &&
          new Date(user.trial_ends_at) > now
        ) {
          targetPeriodEnd = new Date(
            new Date(user.trial_ends_at).getTime() + days * 24 * 60 * 60 * 1000
          );
        } else {
          targetPeriodEnd = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
        }
      } else if (action === 'convert_to_paid') {
        targetPlanId = tier === 'vip' ? VIP_PLAN_ID : PRO_PLAN_ID;
        targetStatus = 'active';
        targetMode = 'complimentary';
        targetCycle = billingCycle || 'monthly';
        targetPeriodEnd = planEndDate
          ? new Date(planEndDate)
          : targetCycle === 'yearly'
            ? new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000)
            : new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
      } else if (action === 'change_tier') {
        targetPlanId = tier === 'vip' ? VIP_PLAN_ID : PRO_PLAN_ID;
        targetStatus = status || 'active';
        targetMode = targetStatus === 'trialing' ? 'trial' : 'complimentary';
        targetPeriodEnd = planEndDate
          ? new Date(planEndDate)
          : targetCycle === 'yearly'
            ? new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000)
            : new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
      } else if (action === 'cancel') {
        targetPlanId = user.subscription_tier === 'vip' ? VIP_PLAN_ID : PRO_PLAN_ID;
        targetStatus = 'canceled';
        targetMode = 'complimentary';
        targetPeriodEnd = now;
        actionReason = reason || 'Cancelled by administrator in dashboard';
      } else {
        return NextResponse.json({ error: `Unknown subscription action '${action}'` }, { status: 400 });
      }

      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc(
        'rpc_admin_manage_subscription',
        {
          p_user_id: userId,
          p_plan_id: targetPlanId,
          p_status: targetStatus,
          p_billing_cycle: targetCycle,
          p_period_end: targetPeriodEnd ? targetPeriodEnd.toISOString() : null,
          p_billing_mode: targetMode,
          p_admin_id: admin.id,
          p_reason: actionReason,
          p_force_override_store: Boolean(forceOverrideStore),
          p_mark_back_office: Boolean(markBackOffice),
        }
      );

      if (rpcErr) {
        if (rpcErr.message && rpcErr.message.includes('STORE_OWNED_SUBSCRIPTION')) {
          return NextResponse.json(
            {
              code: 'STORE_OWNED_SUBSCRIPTION',
              error: rpcErr.message.replace('STORE_OWNED_SUBSCRIPTION: ', ''),
            },
            { status: 409 }
          );
        }
        throw rpcErr;
      }

      const { data: updatedUser } = await supabaseAdmin
        .from('users')
        .select('*')
        .eq('id', userId)
        .single();

      await logAdminAction(
        admin.id,
        'user_subscription.modify',
        'user_subscription',
        userId,
        {
          action,
          targetPlanId,
          targetStatus,
          targetCycle,
          targetMode,
          periodEnd: targetPeriodEnd?.toISOString() || null,
          forceOverrideStore: Boolean(forceOverrideStore),
          markBackOffice: Boolean(markBackOffice),
          admin_email: admin.email,
        },
        req
      );

      return NextResponse.json({
        success: true,
        result: rpcResult,
        user: updatedUser,
      });
    } catch (err: any) {
      console.error('Error updating subscription:', err);
      return NextResponse.json(
        { error: err.message || 'Failed to update subscription' },
        { status: 500 }
      );
    }
  },
  ['super_admin', 'content_manager']
);
