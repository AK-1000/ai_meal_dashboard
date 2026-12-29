import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth, logAdminAction } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';

const ALLOWED_PAYMENT_STATUSES = new Set([
  'succeeded',
  'pending',
  'failed',
  'refunded',
  'canceled',
]);

export const PATCH = withAdminAuth(async (req: NextRequest, admin) => {
  try {
    const paymentId = req.nextUrl.pathname.split('/').slice(-1)[0];
    if (!paymentId) {
      return NextResponse.json({ error: 'Payment ID is required' }, { status: 400 });
    }

    const body = await req.json();
    const rawStatus = String(body?.status || '').toLowerCase().trim();
    const normalizedStatus = rawStatus === 'success' ? 'succeeded' : rawStatus;

    if (!ALLOWED_PAYMENT_STATUSES.has(normalizedStatus)) {
      return NextResponse.json(
        { error: `Invalid payment status '${rawStatus}'. Allowed: ${Array.from(ALLOWED_PAYMENT_STATUSES).join(', ')}` },
        { status: 400 }
      );
    }

    // 1. Check payment_history first
    const { data: oldPayment } = await supabaseAdmin
      .from('payment_history')
      .select('id, user_id, amount, currency, status, platform, store_order_id, provider_transaction_id, event_type, environment')
      .eq('id', paymentId)
      .maybeSingle();

    if (oldPayment) {
      const { data: payment, error } = await supabaseAdmin
        .from('payment_history')
        .update({ status: normalizedStatus })
        .eq('id', paymentId)
        .select('id, user_id, amount, currency, status, platform, store_order_id, provider_transaction_id, event_type, environment')
        .single();

      if (error) throw error;

      await logAdminAction(
        admin.id,
        'payment.update_status',
        'payment',
        paymentId,
        { before: oldPayment, after: payment },
        req
      );

      return NextResponse.json({ payment });
    }

    // 2. Legacy store_purchases fallback (never select or log purchase_token_encrypted!)
    const { data: oldStorePurchase } = await supabaseAdmin
      .from('store_purchases')
      .select('id, user_id, provider, environment, product_id, base_plan_id, order_id, purchase_state')
      .eq('id', paymentId)
      .maybeSingle();

    if (oldStorePurchase) {
      const mappedState = normalizedStatus === 'refunded' ? 'revoked' : normalizedStatus;
      const { data: storePurchase, error } = await supabaseAdmin
        .from('store_purchases')
        .update({ purchase_state: mappedState })
        .eq('id', paymentId)
        .select('id, user_id, provider, environment, product_id, base_plan_id, order_id, purchase_state')
        .single();

      if (error) throw error;

      await logAdminAction(
        admin.id,
        'payment.update_store_purchase_status',
        'store_purchase',
        paymentId,
        { before: oldStorePurchase, after: storePurchase },
        req
      );

      return NextResponse.json({ payment: storePurchase });
    }

    return NextResponse.json({ error: 'Transaction not found in records' }, { status: 404 });
  } catch (err: any) {
    console.error('Error updating payment:', err);
    return NextResponse.json({ error: err.message || 'Failed to update payment' }, { status: 500 });
  }
}, ['super_admin', 'content_manager']);
