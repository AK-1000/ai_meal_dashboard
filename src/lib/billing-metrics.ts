export type UserBucket =
  | 'active_paying'
  | 'active_trial'
  | 'trial_churned'
  | 'signed_up_only'
  | 'back_office';

export interface BucketStats {
  total: number;
  active_paying: number;
  active_trial: number;
  trial_churned: number;
  signed_up_only: number;
  back_office: number;
  active_paid_pro: number;
  active_paid_vip: number;
  sandbox_paying: number;
  real_mrr: number;
}

const DEFAULT_MONTHLY_PRICES: Record<string, number> = {
  pro: 10.99,
  vip: 14.99,
};

const DEFAULT_YEARLY_PRICES: Record<string, number> = {
  pro: 89.99,
  vip: 125.91,
};

export const PRO_PLAN_ID = 'e203edfc-8109-4f44-af32-12b5723c1f15';
export const VIP_PLAN_ID = '7080e55e-0002-494b-ada6-763d74325040';

export function isSandboxEmail(email?: string | null): boolean {
  if (!email) return false;
  const e = email.toLowerCase().trim();
  return (
    e.includes('mindmatrix') ||
    e.includes('hero12') ||
    e.includes('71630545') ||
    e.includes('kassabb1996') ||
    e.includes('kassab.ai') ||
    e.includes('elkhatib.work') ||
    e.includes('ttest.com') ||
    e.includes('testt.com') ||
    e.includes('@test.') ||
    e.includes('cloudtestlabaccounts') ||
    e.includes('aimeal.internal') ||
    e === 'trt@trt.com' ||
    e.startsWith('test')
  );
}

export function isSandboxTransaction(row: any, email?: string | null): boolean {
  const env = String(row?.environment || row?.metadata?.environment || row?.safe_metadata?.environment || '').toLowerCase();
  if (env === 'sandbox' || env === 'test') return true;
  if (row?.metadata?.is_sandbox === true || row?.metadata?.test === true) return true;
  if (row?.safe_metadata?.is_sandbox === true || row?.safe_metadata?.test === true) return true;
  if (row?.areeba_transaction_id === '1') return true;
  if (String(row?.purchase_state || '').toLowerCase() === 'test') return true;
  if (isSandboxEmail(email || row?.users?.email)) return true;
  return false;
}

export function isBackOfficeUser(user: any, activeSub?: any | null): boolean {
  const origin = String(user?.account_origin || '').toLowerCase();
  if (origin && origin !== 'self_signup') return true;

  const subProvider = String(activeSub?.billing_provider || '').toLowerCase();
  const subMode = String(activeSub?.billing_mode || '').toLowerCase();
  const subStatus = String(activeSub?.status || user?.subscription_status || '').toLowerCase();
  const trialProvider = String(user?.trial_provider || '').toLowerCase();

  if (subMode === 'complimentary') return true;

  // Only treat an admin/manual subscription as Back Office when it is an active/trialing grant
  // (historical self-signup expired legacy trials had billing_provider='admin' + trial_provider='legacy').
  if (
    (subProvider === 'admin' || subProvider === 'manual') &&
    (subStatus === 'active' || subStatus === 'trialing') &&
    trialProvider !== 'legacy'
  ) {
    return true;
  }

  if (trialProvider === 'admin' && !subProvider) return true;

  return false;
}

export function classifyUserBucket(
  user: any,
  activeSub?: any | null,
  nowMs: number = Date.now()
): UserBucket {
  if (isBackOfficeUser(user, activeSub)) {
    return 'back_office';
  }

  const subStatus = String(
    activeSub?.status || user?.subscription_status || 'unpaid'
  ).toLowerCase();
  const trialStatus = String(user?.trial_status || 'not_started').toLowerCase();
  const billingMode = String(activeSub?.billing_mode || '').toLowerCase();

  const planEndMs = activeSub?.current_period_end
    ? new Date(activeSub.current_period_end).getTime()
    : user?.plan_end_date
      ? new Date(user.plan_end_date).getTime()
      : null;

  const graceEndMs = activeSub?.grace_period_ends_at
    ? new Date(activeSub.grace_period_ends_at).getTime()
    : null;

  const trialEndMs = user?.trial_ends_at
    ? new Date(user.trial_ends_at).getTime()
    : null;

  const isPeriodUnexpired =
    (planEndMs !== null && !Number.isNaN(planEndMs) && planEndMs > nowMs) ||
    (graceEndMs !== null && !Number.isNaN(graceEndMs) && graceEndMs > nowMs);

  // Active Trial check (must precede active_paying because store trials may have trial_status='active')
  const isTrialCurrentlyActive =
    (subStatus === 'trialing' ||
      billingMode === 'trial' ||
      (trialStatus === 'active' && subStatus !== 'expired' && subStatus !== 'canceled')) &&
    (trialEndMs === null || Number.isNaN(trialEndMs) || trialEndMs > nowMs || isPeriodUnexpired);

  if (isTrialCurrentlyActive && trialStatus !== 'converted') {
    return 'active_trial';
  }

  // Active Paying check: real non-trial paid entitlement (active, grace_period, or canceled with remaining paid period)
  const isPaidStatus =
    subStatus === 'active' ||
    subStatus === 'grace_period' ||
    (subStatus === 'canceled' && isPeriodUnexpired);

  const hasValidPaidPeriod =
    planEndMs === null || Number.isNaN(planEndMs) ? subStatus === 'active' : isPeriodUnexpired;

  if (isPaidStatus && hasValidPaidPeriod) {
    return 'active_paying';
  }

  // Trial Churned / Former Subscriber check
  const everHadTrialOrSub =
    trialStatus === 'expired' ||
    trialStatus === 'canceled' ||
    trialStatus === 'active' ||
    trialStatus === 'converted' ||
    Boolean(user?.trial_started_at) ||
    Boolean(user?.trial_ends_at) ||
    Boolean(user?.trial_redemption_id) ||
    Boolean(user?.current_subscription_id) ||
    Boolean(activeSub) ||
    subStatus === 'expired' ||
    subStatus === 'canceled' ||
    subStatus === 'past_due';

  if (everHadTrialOrSub) {
    return 'trial_churned';
  }

  return 'signed_up_only';
}

export function getMonthlyMrrContribution(
  user: any,
  activeSub?: any | null,
  planMap?: Map<string, any>
): number {
  const tier = String(
    activeSub?.subscription_plans?.name || user?.subscription_tier || 'pro'
  ).toLowerCase();
  const isVip = tier.includes('vip');
  const cycle = String(
    activeSub?.billing_cycle || user?.billing_cycle || 'monthly'
  ).toLowerCase();

  const plan =
    (activeSub?.plan_id && planMap?.get(activeSub.plan_id)) ||
    (planMap &&
      Array.from(planMap.values()).find(
        (p) => String(p?.name || '').toLowerCase() === (isVip ? 'vip' : 'pro')
      ));

  if (cycle === 'yearly') {
    const yearly = Number(plan?.price_yearly) || (isVip ? DEFAULT_YEARLY_PRICES.vip : DEFAULT_YEARLY_PRICES.pro);
    return yearly / 12;
  }

  return Number(plan?.price_monthly) || (isVip ? DEFAULT_MONTHLY_PRICES.vip : DEFAULT_MONTHLY_PRICES.pro);
}

export function computeBucketStats(
  users: any[],
  subsById: Map<string, any>,
  planMap?: Map<string, any>,
  storeEnvByUserId?: Map<string, string>
): BucketStats {
  const nowMs = Date.now();
  const stats: BucketStats = {
    total: users.length,
    active_paying: 0,
    active_trial: 0,
    trial_churned: 0,
    signed_up_only: 0,
    back_office: 0,
    active_paid_pro: 0,
    active_paid_vip: 0,
    sandbox_paying: 0,
    real_mrr: 0,
  };

  for (const user of users) {
    const activeSub = user.current_subscription_id
      ? subsById.get(user.current_subscription_id)
      : null;
    const bucket = classifyUserBucket(user, activeSub, nowMs);
    stats[bucket]++;

    if (bucket === 'active_paying') {
      const tier = String(user.subscription_tier || 'pro').toLowerCase();
      if (tier.includes('vip')) stats.active_paid_vip++;
      else stats.active_paid_pro++;

      const storeEnv = String(storeEnvByUserId?.get(user.id) || '').toLowerCase();
      const isSandbox = isSandboxEmail(user.email) || storeEnv === 'sandbox' || storeEnv === 'test';
      if (isSandbox) {
        stats.sandbox_paying++;
      } else {
        stats.real_mrr += getMonthlyMrrContribution(user, activeSub, planMap);
      }
    }
  }

  stats.real_mrr = Number(stats.real_mrr.toFixed(2));
  return stats;
}

export function getBucketLabel(bucket: UserBucket): string {
  switch (bucket) {
    case 'active_paying':
      return 'Active Paying';
    case 'active_trial':
      return 'Active Trial';
    case 'trial_churned':
      return 'Trial Churned';
    case 'signed_up_only':
      return 'Signed Up Only';
    case 'back_office':
      return 'Back Office';
  }
}

export function getDisplayTier(user: any, bucket: UserBucket): string {
  const tier = String(user?.subscription_tier || '').toLowerCase();
  if (bucket === 'back_office') {
    return tier === 'vip' ? 'VIP (Back Office)' : 'PRO (Back Office)';
  }
  if (bucket === 'signed_up_only') return 'NO PLAN';
  if (bucket === 'active_trial') return 'PRO TRIAL';
  if (tier === 'vip') return 'VIP';
  if (bucket === 'trial_churned') return 'PRO (CHURNED)';
  return 'PRO';
}
