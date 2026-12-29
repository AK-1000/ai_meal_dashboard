import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth, logAdminAction } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';

export const GET = withAdminAuth(async (req: NextRequest) => {
  try {
    const nowMs = Date.now();
    const [
      { data: sponsors, error: sponsorsErr },
      { data: allReferrals, error: refErr },
      { data: referredUsers, error: usersErr },
      { data: allCodes, error: codesErr }
    ] = await Promise.all([
      supabaseAdmin.from('sponsors').select('*').order('created_at', { ascending: false }),
      supabaseAdmin.from('referral_tracking').select('sponsor_id, payment_status, commission_amount, referral_type'),
      supabaseAdmin
        .from('users')
        .select('id, referred_by_sponsor_id, subscription_status, trial_status, trial_ends_at')
        .not('referred_by_sponsor_id', 'is', null),
      supabaseAdmin.from('promo_codes').select('id, sponsor_id, code, status, free_days, expires_at, never_expires, total_uses').order('created_at', { ascending: true })
    ]);

    if (sponsorsErr) throw sponsorsErr;

    // Aggregate statistics per sponsor
    const enhancedSponsors = (sponsors || []).map((s) => {
      const sponsorRefs = (allReferrals || []).filter(r => r.sponsor_id === s.id);
      const sponsorUsers = (referredUsers || []).filter(u => u.referred_by_sponsor_id === s.id);
      const sponsorCodes = (allCodes || []).filter(c => c.sponsor_id === s.id);
      const primaryCode = sponsorCodes.find(c => c.code === s.code_prefix)?.code || s.code_prefix || sponsorCodes[0]?.code || '—';
      
      const totalReferrals = sponsorUsers.length || s.total_referrals || sponsorRefs.length;
      
      const paidUsers = sponsorUsers.filter(u => u.subscription_status === 'active');
      const inTrialUsers = sponsorUsers.filter(u => 
        u.subscription_status !== 'active' && 
        (u.trial_status === 'active' || u.subscription_status === 'trialing') &&
        (!u.trial_ends_at || new Date(u.trial_ends_at).getTime() > nowMs)
      );
      const expiredUnconvertedUsers = sponsorUsers.filter(u => 
        u.subscription_status !== 'active' && 
        !inTrialUsers.some(tu => tu.id === u.id)
      );

      const paidCount = paidUsers.length;
      const inTrialCount = inTrialUsers.length;
      const expiredCount = expiredUnconvertedUsers.length;
      const conversionRate = totalReferrals > 0 ? Number(((paidCount / totalReferrals) * 100).toFixed(1)) : 0;

      let qualityStatus: 'high_performing' | 'active_converting' | 'evaluating_trials' | 'scam_risk' | 'no_traffic' = 'no_traffic';
      let qualityReason = 'No referred signups';

      if (totalReferrals === 0) {
        qualityStatus = 'no_traffic';
        qualityReason = 'No signups';
      } else if (paidCount > 0 && conversionRate >= 20) {
        qualityStatus = 'high_performing';
        qualityReason = `${conversionRate}% converted (${paidCount} paid)`;
      } else if (paidCount > 0) {
        qualityStatus = 'active_converting';
        qualityReason = `${conversionRate}% converted (${paidCount} paid)`;
      } else if (inTrialCount > 0 && expiredCount === 0) {
        qualityStatus = 'evaluating_trials';
        qualityReason = `${inTrialCount} in trial evaluation`;
      } else if (expiredCount > 0 && paidCount === 0) {
        qualityStatus = 'scam_risk';
        qualityReason = `0% converted • All ${expiredCount} dropped`;
      } else {
        qualityStatus = 'evaluating_trials';
        qualityReason = `${inTrialCount} evaluating, ${expiredCount} dropped`;
      }

      const unpaidCommission = sponsorRefs
        .filter(r => r.payment_status === 'unpaid')
        .reduce((sum, r) => sum + (Number(r.commission_amount) || 0), 0);

      const paidCommission = sponsorRefs
        .filter(r => r.payment_status === 'paid')
        .reduce((sum, r) => sum + (Number(r.commission_amount) || 0), 0);

      return {
        ...s,
        referral_codes: sponsorCodes,
        primary_code: primaryCode,
        total_referrals_count: totalReferrals,
        paid_count: paidCount,
        in_trial_count: inTrialCount,
        expired_count: expiredCount,
        conversion_rate: conversionRate,
        quality_status: qualityStatus,
        quality_reason: qualityReason,
        active_users_count: paidCount + inTrialCount,
        unpaid_commission: Number(unpaidCommission.toFixed(2)),
        paid_commission: Number(paidCommission.toFixed(2)),
        total_commission: Number((unpaidCommission + paidCommission).toFixed(2))
      };
    });

    const activePartners = enhancedSponsors.filter(s => s.status === 'active' || s.is_active === true).length;
    const totalReferredAccounts = enhancedSponsors.reduce((sum, s) => sum + s.total_referrals_count, 0);
    const totalUnpaidOwed = enhancedSponsors.reduce((sum, s) => sum + s.unpaid_commission, 0);

    return NextResponse.json({ 
      sponsors: enhancedSponsors,
      stats: {
        totalPartners: enhancedSponsors.length,
        activePartners,
        totalReferredAccounts,
        totalUnpaidOwed: Number(totalUnpaidOwed.toFixed(2))
      }
    });
  } catch (err: any) {
    console.error('Error fetching sponsors:', err);
    return NextResponse.json({ error: err.message || 'Failed to fetch sponsors' }, { status: 500 });
  }
});

export const POST = withAdminAuth(async (req: NextRequest, admin) => {
  try {
    const body = await req.json();
    if (!body.type) {
      body.type = 'partner';
    }

    const { data: sponsor, error } = await supabaseAdmin
      .from('sponsors')
      .insert(body)
      .select()
      .single();

    if (error) throw error;

    // Automatically create the permanent referral code for the sponsor
    if (sponsor.code_prefix) {
      const cleanCode = sponsor.code_prefix.trim().toUpperCase();
      const { error: promoError } = await supabaseAdmin
        .from('promo_codes')
        .insert({
          code: cleanCode,
          sponsor_id: sponsor.id,
          status: sponsor.status === 'active' ? 'active' : 'inactive',
          free_days: sponsor.default_free_days || 7,
          never_expires: true,
          expires_at: null
        });
        
      if (promoError) {
        console.error('Warning: Failed to auto-create promo code for sponsor', promoError);
      }
    }

    await logAdminAction(
      admin.id,
      'sponsor.create',
      'sponsor',
      sponsor.id,
      sponsor,
      req
    );

    return NextResponse.json({ sponsor });
  } catch (err: any) {
    console.error('Error creating sponsor:', err);
    return NextResponse.json({ error: err.message || 'Failed to create sponsor' }, { status: 500 });
  }
}, ['super_admin', 'content_manager']);
