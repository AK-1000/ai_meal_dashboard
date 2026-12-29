import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { isSandboxEmail, isSandboxTransaction } from '@/lib/billing-metrics';

export { isSandboxEmail };

export const GET = withAdminAuth(async (req: NextRequest) => {
  try {
    const searchParams = req.nextUrl.searchParams;
    const page = parseInt(searchParams.get('page') || '1', 10);
    const limit = parseInt(searchParams.get('limit') || '10', 10);
    const search = (searchParams.get('search') || '').trim();
    let status = (searchParams.get('status') || '').trim().toLowerCase();
    const platform = (searchParams.get('platform') || '').trim().toLowerCase();
    const startDate = searchParams.get('startDate') || '';
    const endDate = searchParams.get('endDate') || '';
    const envFilter = searchParams.get('envFilter') || 'production'; // 'production' | 'sandbox' | 'all'

    if (status === 'success') {
      status = 'succeeded';
    }

    // 1. Fetch Subscription Plans for legacy store_purchases fallback price mapping
    const { data: plans } = await supabaseAdmin
      .from('subscription_plans')
      .select('id, name, price_monthly, price_yearly');

    const getAndroidPrice = (productId?: string | null, basePlanId?: string | null): number => {
      const isYearly = (basePlanId || '').toLowerCase().includes('year');
      const isVip = (productId || '').toLowerCase().includes('vip');
      const plan = plans?.find((p) => p.name?.toLowerCase() === (isVip ? 'vip' : 'pro'));
      if (plan) {
        return isYearly
          ? Number(plan.price_yearly) || (isVip ? 125.91 : 89.99)
          : Number(plan.price_monthly) || (isVip ? 14.99 : 10.99);
      }
      return isVip ? (isYearly ? 125.91 : 14.99) : (isYearly ? 89.99 : 10.99);
    };

    // 2. Fetch unified per-charge ledger from payment_history (Apple, Google Play, & Legacy Areeba)
    let phQuery = supabaseAdmin
      .from('payment_history')
      .select(
        'id, user_id, subscription_id, amount, currency, status, platform, environment, event_type, store_order_id, provider_transaction_id, store_purchase_id, apple_transaction_id, apple_original_transaction_id, areeba_order_id, areeba_merchant_reference, areeba_transaction_id, discount_amount, discount_percentage, metadata, created_at, users(id, email, name, avatar_url), promo_codes(code)'
      );

    if (startDate) {
      phQuery = phQuery.gte('created_at', `${startDate}T00:00:00.000Z`);
    }
    if (endDate) {
      phQuery = phQuery.lte('created_at', `${endDate}T23:59:59.999Z`);
    }

    const { data: phData, error: phErr } = await phQuery.order('created_at', { ascending: false });
    if (phErr) {
      console.error('Error fetching payment_history:', phErr);
    }
    const phList = phData || [];

    // Track already-mirrored store purchases / order IDs to prevent double-counting
    const seenStorePurchaseIds = new Set<string>();
    const seenOrderIds = new Set<string>();
    phList.forEach((p: any) => {
      if (p.store_purchase_id) seenStorePurchaseIds.add(String(p.store_purchase_id));
      if (p.store_order_id) seenOrderIds.add(String(p.store_order_id));
      if (p.provider_transaction_id) seenOrderIds.add(String(p.provider_transaction_id));
    });

    // 3. Fetch safe columns ONLY from store_purchases (NEVER select purchase_token_encrypted!)
    //    for any legacy pre-Stage-2 Google Play rows not yet mirrored in payment_history
    let spList: any[] = [];
    if (platform !== 'ios' && platform !== 'areeba') {
      let spQuery = supabaseAdmin
        .from('store_purchases')
        .select(
          'id, user_id, provider, environment, product_id, base_plan_id, offer_id, order_id, purchase_state, acknowledgement_state, auto_renew_enabled, started_at, expires_at, safe_metadata, created_at, updated_at, users(id, email, name, avatar_url)'
        );

      if (startDate) {
        spQuery = spQuery.gte('created_at', `${startDate}T00:00:00.000Z`);
      }
      if (endDate) {
        spQuery = spQuery.lte('created_at', `${endDate}T23:59:59.999Z`);
      }

      const { data: spData, error: spErr } = await spQuery.order('created_at', { ascending: false });
      if (spErr) {
        console.error('Error fetching store_purchases:', spErr);
      } else {
        spList = (spData || []).filter((s: any) => {
          if (seenStorePurchaseIds.has(String(s.id))) return false;
          if (s.order_id && seenOrderIds.has(String(s.order_id))) return false;
          return true;
        });
      }
    }

    // 4. Normalize & Unify Records
    const normalizedPH = phList.map((p: any) => {
      const email = p.users?.email || '';
      const isSandbox = isSandboxTransaction(p, email);
      const bp = String(p.metadata?.provider || '').toLowerCase();
      const rawPlatform = String(p.platform || '').toLowerCase();

      let displayPlatform = 'areeba';
      if (bp === 'google' || rawPlatform === 'google_play' || rawPlatform === 'android_google_play') {
        displayPlatform = 'android_google_play';
      } else if (bp === 'apple' || rawPlatform === 'ios') {
        displayPlatform = 'ios';
      } else if (rawPlatform === 'android' && !p.areeba_merchant_reference && !p.areeba_order_id && !p.areeba_transaction_id) {
        displayPlatform = 'android_google_play';
      }

      return {
        id: p.id,
        user_id: p.user_id,
        amount: Number(p.amount) || 0,
        currency: p.currency || 'USD',
        status: String(p.status || 'pending').toLowerCase(),
        event_type: p.event_type || (Number(p.amount) === 0 ? 'trial_start' : 'purchase'),
        environment: p.environment || (isSandbox ? 'sandbox' : 'production'),
        created_at: p.created_at,
        platform: displayPlatform,
        billing_provider: bp || displayPlatform,
        apple_transaction_id: p.apple_transaction_id || null,
        apple_original_transaction_id: p.apple_original_transaction_id || null,
        areeba_order_id: p.areeba_order_id || null,
        areeba_merchant_reference: p.areeba_merchant_reference || null,
        order_id:
          p.store_order_id ||
          p.provider_transaction_id ||
          p.apple_transaction_id ||
          p.areeba_order_id ||
          p.areeba_merchant_reference ||
          null,
        product_id: p.metadata?.product_id || null,
        base_plan_id: p.metadata?.base_plan_id || null,
        discount_amount: Number(p.discount_amount) || 0,
        discount_percentage: p.discount_percentage || null,
        promo_codes: p.promo_codes || null,
        metadata: p.metadata || {},
        users: p.users || null,
        is_sandbox: isSandbox,
        source_table: 'payment_history',
      };
    });

    const normalizedSP = spList.map((s: any) => {
      const email = s.users?.email || '';
      const isSandbox = isSandboxTransaction(s, email);
      const amount = getAndroidPrice(s.product_id, s.base_plan_id);

      let mappedStatus = 'succeeded';
      if (s.purchase_state === 'canceled' || s.purchase_state === 'revoked') {
        mappedStatus = 'refunded';
      } else if (s.purchase_state === 'pending') {
        mappedStatus = 'pending';
      }

      return {
        id: s.id,
        user_id: s.user_id,
        amount,
        currency: 'USD',
        status: mappedStatus,
        event_type: 'initial_purchase',
        environment: s.environment || (isSandbox ? 'sandbox' : 'production'),
        raw_purchase_state: s.purchase_state,
        created_at: s.created_at,
        platform: 'android_google_play',
        billing_provider: 'google',
        apple_transaction_id: null,
        apple_original_transaction_id: null,
        areeba_order_id: null,
        areeba_merchant_reference: null,
        order_id: s.order_id || null,
        product_id: s.product_id || null,
        base_plan_id: s.base_plan_id || null,
        discount_amount: 0,
        discount_percentage: null,
        promo_codes: null,
        metadata: s.safe_metadata || {},
        users: s.users || null,
        is_sandbox: isSandbox,
        source_table: 'store_purchases',
      };
    });

    const allTransactions = [...normalizedPH, ...normalizedSP].sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );

    // 5. Compute Stats per Scope (Production, Sandbox, Combined)
    let prodRev = 0, prodSucc = 0, prodPending = 0, prodFailed = 0, prodRef = 0, prodTotal = 0;
    let sandRev = 0, sandSucc = 0, sandPending = 0, sandFailed = 0, sandRef = 0, sandTotal = 0;

    allTransactions.forEach((p) => {
      const isSucc = p.status === 'succeeded' || p.status === 'success';
      const isZeroTrial = String(p.event_type || '').toLowerCase() === 'trial_start';

      if (p.is_sandbox) {
        sandTotal++;
        if (isSucc) {
          sandSucc++;
          if (!isZeroTrial) sandRev += p.amount;
        } else if (p.status === 'pending') {
          sandPending++;
        } else if (p.status === 'failed') {
          sandFailed++;
        } else if (p.status === 'refunded' || p.status === 'canceled') {
          sandRef++;
        }
      } else {
        prodTotal++;
        if (isSucc) {
          prodSucc++;
          if (!isZeroTrial) prodRev += p.amount;
        } else if (p.status === 'pending') {
          prodPending++;
        } else if (p.status === 'failed') {
          prodFailed++;
        } else if (p.status === 'refunded' || p.status === 'canceled') {
          prodRef++;
        }
      }
    });

    let currentRevenue = prodRev;
    let currentTotalCount = prodTotal;
    let currentSucceededCount = prodSucc;
    let currentPendingCount = prodPending;
    let currentFailedCount = prodFailed;
    let currentRefundedCount = prodRef;

    if (envFilter === 'sandbox') {
      currentRevenue = sandRev;
      currentTotalCount = sandTotal;
      currentSucceededCount = sandSucc;
      currentPendingCount = sandPending;
      currentFailedCount = sandFailed;
      currentRefundedCount = sandRef;
    } else if (envFilter === 'all') {
      currentRevenue = prodRev + sandRev;
      currentTotalCount = prodTotal + sandTotal;
      currentSucceededCount = prodSucc + sandSucc;
      currentPendingCount = prodPending + sandPending;
      currentFailedCount = prodFailed + sandFailed;
      currentRefundedCount = prodRef + sandRef;
    }

    // 6. Apply Filters
    let filtered = allTransactions;

    if (envFilter === 'production') {
      filtered = filtered.filter((p) => !p.is_sandbox);
    } else if (envFilter === 'sandbox') {
      filtered = filtered.filter((p) => p.is_sandbox);
    }

    if (status) {
      if (status === 'succeeded') {
        filtered = filtered.filter((p) => p.status === 'succeeded' || p.status === 'success');
      } else if (status === 'refunded') {
        filtered = filtered.filter((p) => p.status === 'refunded' || p.status === 'canceled');
      } else {
        filtered = filtered.filter((p) => p.status === status);
      }
    }

    if (platform) {
      if (platform === 'ios') {
        filtered = filtered.filter((p) => p.platform === 'ios');
      } else if (platform === 'android_google_play' || platform === 'google_play') {
        filtered = filtered.filter((p) => p.platform === 'android_google_play');
      } else if (platform === 'areeba') {
        filtered = filtered.filter((p) => p.platform === 'areeba');
      }
    }

    if (search) {
      const q = search.toLowerCase();
      filtered = filtered.filter((p) => {
        const email = p.users?.email?.toLowerCase() || '';
        const name = p.users?.name?.toLowerCase() || '';
        const txId = (p.id || '').toLowerCase();
        const appleId = (p.apple_transaction_id || '').toLowerCase();
        const areebaId = (p.areeba_order_id || '').toLowerCase();
        const areebaRef = (p.areeba_merchant_reference || '').toLowerCase();
        const orderId = (p.order_id || '').toLowerCase();
        const eventType = (p.event_type || '').toLowerCase();

        return (
          email.includes(q) ||
          name.includes(q) ||
          txId.includes(q) ||
          appleId.includes(q) ||
          areebaId.includes(q) ||
          areebaRef.includes(q) ||
          orderId.includes(q) ||
          eventType.includes(q)
        );
      });
    }

    const totalFiltered = filtered.length;
    const offset = (page - 1) * limit;
    const paginated = filtered.slice(offset, offset + limit);

    return NextResponse.json({
      payments: paginated,
      stats: {
        totalRevenue: Number(currentRevenue.toFixed(2)),
        totalCount: currentTotalCount,
        succeededCount: currentSucceededCount,
        pendingCount: currentPendingCount,
        failedCount: currentFailedCount,
        refundedCount: currentRefundedCount,
        productionRevenue: Number(prodRev.toFixed(2)),
        productionCount: prodTotal,
        productionSucceededCount: prodSucc,
        sandboxRevenue: Number(sandRev.toFixed(2)),
        sandboxCount: sandTotal,
        sandboxSucceededCount: sandSucc,
        combinedRevenue: Number((prodRev + sandRev).toFixed(2)),
        combinedCount: prodTotal + sandTotal,
      },
      pagination: {
        page,
        limit,
        total: totalFiltered,
        pages: Math.ceil(totalFiltered / limit) || 1,
      },
    });
  } catch (err: any) {
    console.error('Error fetching payments:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to fetch payments' },
      { status: 500 }
    );
  }
});
