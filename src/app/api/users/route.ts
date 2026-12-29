import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth, logAdminAction } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';
import {
  classifyUserBucket,
  computeBucketStats,
  getDisplayTier,
  PRO_PLAN_ID,
  VIP_PLAN_ID,
  UserBucket,
} from '@/lib/billing-metrics';
import nodemailer from 'nodemailer';

function normalizeTab(rawTab: string): 'all' | UserBucket {
  switch (rawTab) {
    case 'active_paying':
    case 'paid':
    case 'converted':
      return 'active_paying';
    case 'active_trial':
    case 'trial':
      return 'active_trial';
    case 'trial_churned':
    case 'cancelled_trial':
      return 'trial_churned';
    case 'signed_up_only':
      return 'signed_up_only';
    case 'back_office':
      return 'back_office';
    default:
      return 'all';
  }
}

export const GET = withAdminAuth(async (req: NextRequest) => {
  try {
    const searchParams = req.nextUrl.searchParams;
    const page = parseInt(searchParams.get('page') || '1', 10);
    const limit = parseInt(searchParams.get('limit') || '10', 10);
    const search = (searchParams.get('search') || '').trim().toLowerCase();
    const tier = (searchParams.get('tier') || '').trim().toLowerCase();
    const status = (searchParams.get('status') || '').trim().toLowerCase();
    const tab = normalizeTab((searchParams.get('tab') || 'all').trim().toLowerCase());

    const [{ data: allUsers, error: usersErr }, { data: allSubs }, { data: plans }, { data: storePurchases }] =
      await Promise.all([
        supabaseAdmin
          .from('users')
          .select('*, sponsors:referred_by_sponsor_id(name, code_prefix)')
          .order('created_at', { ascending: false }),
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
      ]);

    if (usersErr) throw usersErr;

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

    const nowMs = Date.now();
    const bucketStats = computeBucketStats(allUsers || [], subsById, planMap, storeEnvByUserId);

    const decoratedUsers = (allUsers || []).map((u: any) => {
      const activeSub = u.current_subscription_id
        ? subsById.get(u.current_subscription_id)
        : null;
      const bucket = classifyUserBucket(u, activeSub, nowMs);
      return {
        ...u,
        bucket,
        is_back_office: bucket === 'back_office',
        billing_provider: activeSub?.billing_provider || u.trial_provider || null,
        billing_mode: activeSub?.billing_mode || null,
        display_tier: getDisplayTier(u, bucket),
        is_pro_trial: bucket === 'active_trial',
      };
    });

    // Apply filters consistently against canonical buckets
    let filtered = decoratedUsers;

    if (tab !== 'all') {
      filtered = filtered.filter((u) => u.bucket === tab);
    }

    if (search) {
      filtered = filtered.filter(
        (u) =>
          (u.email || '').toLowerCase().includes(search) ||
          (u.name || '').toLowerCase().includes(search)
      );
    }

    if (tier) {
      if (tier === 'pro_trial' || tier === 'trial') {
        filtered = filtered.filter((u) => u.bucket === 'active_trial');
      } else if (tier === 'pro_paid' || tier === 'pro') {
        filtered = filtered.filter(
          (u) =>
            (u.subscription_tier || '').toLowerCase() === 'pro' &&
            u.bucket === 'active_paying'
        );
      } else if (tier === 'vip') {
        filtered = filtered.filter(
          (u) => (u.subscription_tier || '').toLowerCase() === 'vip'
        );
      } else if (tier === 'all_pro') {
        filtered = filtered.filter(
          (u) => (u.subscription_tier || '').toLowerCase() === 'pro'
        );
      }
    }

    if (status) {
      filtered = filtered.filter(
        (u) => (u.subscription_status || '').toLowerCase() === status
      );
    }

    const totalFiltered = filtered.length;
    const offset = (page - 1) * limit;
    const paginated = filtered.slice(offset, offset + limit);

    return NextResponse.json({
      users: paginated,
      funnelCounts: {
        total: bucketStats.total,
        active_paying: bucketStats.active_paying,
        active_trial: bucketStats.active_trial,
        trial_churned: bucketStats.trial_churned,
        signed_up_only: bucketStats.signed_up_only,
        back_office: bucketStats.back_office,
        real_mrr: bucketStats.real_mrr,
        // Legacy aliases for backwards compatibility
        trial: bucketStats.active_trial,
        paid: bucketStats.active_paying,
        cancelled: bucketStats.trial_churned,
      },
      pagination: {
        page,
        limit,
        total: totalFiltered,
        pages: Math.ceil(totalFiltered / limit) || 1,
      },
    });
  } catch (err: any) {
    console.error('Error fetching users:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to fetch users' },
      { status: 500 }
    );
  }
});

export const POST = withAdminAuth(
  async (req: NextRequest, admin) => {
    try {
      const body = await req.json();
      const {
        name,
        email,
        password,
        phone,
        country,
        accountType = 'pro_trial', // 'pro_trial' | 'paid'
        trialDays = 7,
        trialStartDate,
        trialEndDate,
        planId,
        planStartDate,
        planEndDate,
        billingCycle = 'monthly',
        sponsorId,
        sendWelcomeEmail = true,
      } = body;

      if (!email || !password) {
        return NextResponse.json(
          { error: 'Email and password are required' },
          { status: 400 }
        );
      }

      // 1. Create user in Supabase Auth using Admin API (always email_confirm: true)
      const { data: userData, error: createError } =
        await supabaseAdmin.auth.admin.createUser({
          email,
          password,
          email_confirm: true,
          user_metadata: {
            name: name || '',
            phone_number: phone || '',
            country: country || '',
          },
        });

      if (createError || !userData?.user) {
        throw createError || new Error('Failed to create user in Auth');
      }

      const userId = userData.user.id;

      // Wait briefly for handle_new_user trigger to create public.users row
      for (let attempt = 0; attempt < 4; attempt++) {
        const { data } = await supabaseAdmin
          .from('users')
          .select('id')
          .eq('id', userId)
          .maybeSingle();
        if (data) break;
        await new Promise((r) => setTimeout(r, 200));
      }

      const isPaidGrant =
        accountType === 'paid' ||
        (!accountType &&
          (planId === PRO_PLAN_ID || planId === VIP_PLAN_ID) &&
          !trialDays);
      const isProTrial = !isPaidGrant;

      const effectivePlanId = isPaidGrant
        ? planId === VIP_PLAN_ID
          ? VIP_PLAN_ID
          : PRO_PLAN_ID
        : PRO_PLAN_ID;
      const effectiveTier = effectivePlanId === VIP_PLAN_ID ? 'vip' : 'pro';
      const effectiveBillingCycle = billingCycle || 'monthly';
      const effectiveStatus = isProTrial ? 'trialing' : 'active';
      const effectiveBillingMode = isProTrial ? 'trial' : 'complimentary';

      const start = isPaidGrant
        ? planStartDate
          ? new Date(planStartDate)
          : new Date()
        : trialStartDate
          ? new Date(trialStartDate)
          : new Date();

      let end: Date;
      if (isPaidGrant) {
        if (planEndDate) {
          end = new Date(planEndDate);
        } else if (effectiveBillingCycle === 'yearly') {
          end = new Date(start.getTime() + 365 * 24 * 60 * 60 * 1000);
        } else {
          end = new Date(start.getTime() + 30 * 24 * 60 * 60 * 1000);
        }
      } else {
        if (trialEndDate) {
          end = new Date(trialEndDate);
        } else {
          const days = Number(trialDays) || 7;
          end = new Date(start.getTime() + days * 24 * 60 * 60 * 1000);
        }
      }

      // 2. Provision subscription via atomic store-safe RPC (tags account_origin = 'back_office' & billing_mode = 'complimentary'|'trial')
      const { error: rpcErr } = await supabaseAdmin.rpc('rpc_admin_manage_subscription', {
        p_user_id: userId,
        p_plan_id: effectivePlanId,
        p_status: effectiveStatus,
        p_billing_cycle: effectiveBillingCycle,
        p_period_end: end.toISOString(),
        p_billing_mode: effectiveBillingMode,
        p_admin_id: admin.id,
        p_reason: 'Admin back-office account creation',
        p_force_override_store: true,
        p_mark_back_office: true,
      });

      if (rpcErr) {
        console.warn('rpc_admin_manage_subscription fallback:', rpcErr.message);
        // Safe fallback if Migration 02 is not yet applied
        const { data: newSub } = await supabaseAdmin
          .from('user_subscriptions')
          .insert({
            user_id: userId,
            plan_id: effectivePlanId,
            status: effectiveStatus,
            billing_cycle: effectiveBillingCycle,
            billing_mode: effectiveBillingMode,
            billing_provider: 'admin',
            current_period_start: start.toISOString(),
            current_period_end: end.toISOString(),
            cancel_at_period_end: false,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .select('id')
          .maybeSingle();

        await supabaseAdmin
          .from('users')
          .update({
            subscription_tier: effectiveTier,
            subscription_status: effectiveStatus,
            billing_cycle: effectiveBillingCycle,
            plan_end_date: end.toISOString(),
            current_subscription_id: newSub?.id || null,
            trial_status: isProTrial ? 'active' : 'not_started',
            trial_provider: isProTrial ? 'admin' : null,
            trial_started_at: isProTrial ? start.toISOString() : null,
            trial_ends_at: isProTrial ? end.toISOString() : null,
            trial_verified_at: isProTrial ? new Date().toISOString() : null,
          })
          .eq('id', userId);
      }

      // 3. Update profile fields & back-office origin tag
      const userUpdate: any = {
        name: name || '',
        email_verified: true,
        device_platform: 'web',
        account_origin: 'back_office',
        updated_at: new Date().toISOString(),
      };

      if (country) userUpdate.country = country;
      if (phone) {
        userUpdate.phone_number = phone;
        userUpdate.phone_verified = true;
        userUpdate.phone_verified_at = new Date().toISOString();
      }

      if (sponsorId) {
        userUpdate.referred_by_sponsor_id = sponsorId;
        userUpdate.referral_date = new Date().toISOString();

        const { data: promoCodeRow } = await supabaseAdmin
          .from('promo_codes')
          .select('id')
          .eq('sponsor_id', sponsorId)
          .limit(1)
          .maybeSingle();

        if (promoCodeRow) {
          userUpdate.first_promo_code_id = promoCodeRow.id;
        }

        await supabaseAdmin.from('referral_tracking').insert({
          sponsor_id: sponsorId,
          referral_code_id: promoCodeRow?.id || null,
          referred_user_id: userId,
          referral_type: 'signup',
          payment_status: 'unpaid',
          commission_amount: 0,
          metadata: {
            created_by_admin: true,
            admin_id: admin.id,
            created_at: new Date().toISOString(),
          },
        });
      }

      const { error: userUpdateError } = await supabaseAdmin
        .from('users')
        .update(userUpdate)
        .eq('id', userId);

      if (userUpdateError) {
        console.error('Error updating back-office user profile:', userUpdateError);
      }

      // 4. Audit Log
      await logAdminAction(
        admin.id,
        'user.create',
        'user',
        userId,
        {
          email,
          name,
          phone,
          country,
          account_origin: 'back_office',
          accountType: isProTrial ? 'pro_trial' : 'paid_complimentary',
          subscription_tier: effectiveTier,
          trial_days: isProTrial ? Number(trialDays) || 7 : null,
          period_end: end.toISOString(),
          sponsor_id: sponsorId || null,
        },
        req
      );

      // 5. Optional Welcome Email
      if (sendWelcomeEmail && process.env.SMTP_HOST && process.env.SMTP_USER) {
        try {
          const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: Number(process.env.SMTP_PORT) || 465,
            secure: Number(process.env.SMTP_PORT) === 465,
            auth: {
              user: process.env.SMTP_USER,
              pass: process.env.SMTP_PASS,
            },
            tls: { rejectUnauthorized: false },
            connectionTimeout: 10000,
            greetingTimeout: 10000,
            socketTimeout: 10000,
          });

          const planDescription = isProTrial
            ? `Pro Plan Trial (${Number(trialDays) || 7} Days Free Trial)`
            : `${effectiveTier.toUpperCase()} Plan (${effectiveBillingCycle})`;

          await transporter.sendMail({
            from: `"AI Meal" <${process.env.SMTP_USER}>`,
            to: email,
            replyTo: process.env.SMTP_USER,
            subject: 'Welcome to AI Meal - Your Account Details',
            text: `Welcome to AI Meal!\n\nYour account has been created with ${planDescription}.\n\nEmail: ${email}\nPassword: ${password}\n\nPlease change this password after your first login.`,
            html: `
<!DOCTYPE html>
<html>
<head>
  <style>
    body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f4f7f6; margin: 0; padding: 0; }
    .container { max-width: 600px; margin: 40px auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.05); }
    .header { background: linear-gradient(135deg, #4CAF50 0%, #26A69A 100%); padding: 30px 20px; text-align: center; color: white; }
    .header h1 { margin: 0; font-size: 24px; font-weight: 700; letter-spacing: 1px; }
    .content { padding: 40px 30px; color: #333333; line-height: 1.6; }
    .badge { display: inline-block; padding: 6px 14px; background: #e8f5e9; color: #2e7d32; border-radius: 20px; font-weight: 600; font-size: 14px; margin-bottom: 20px; }
    .credentials { background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 20px; margin: 25px 0; }
    .label { font-size: 12px; color: #64748b; text-transform: uppercase; font-weight: 700; display: block; }
    .value { font-size: 18px; color: #0f172a; font-weight: 600; font-family: monospace; }
    .footer { text-align: center; padding: 20px; color: #94a3b8; font-size: 13px; border-top: 1px solid #f1f5f9; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header"><h1>Welcome to AI MEAL</h1></div>
    <div class="content">
      <p>Hello${name ? ` ${name}` : ''},</p>
      <p>We're thrilled to have you on board!</p>
      <div class="badge">${planDescription}</div>
      <p>You can now log in to the AI Meal mobile app using the credentials below:</p>
      <div class="credentials">
        <div style="margin-bottom: 12px;"><span class="label">Email Address</span><span class="value">${email}</span></div>
        <div><span class="label">Temporary Password</span><span class="value">${password}</span></div>
      </div>
      <p style="font-size: 14px; color: #64748b;">For your security, please update your password after your initial sign in.</p>
    </div>
    <div class="footer"><p>&copy; ${new Date().getFullYear()} AI Meal. All rights reserved.</p></div>
  </div>
</body>
</html>`,
          });
        } catch (emailErr) {
          console.error('Failed to send welcome email:', emailErr);
        }
      }

      return NextResponse.json(
        {
          success: true,
          user: {
            id: userId,
            email,
            name,
            account_origin: 'back_office',
            subscription_tier: effectiveTier,
            subscription_status: effectiveStatus,
            trial_status: isProTrial ? 'active' : 'not_started',
            trial_ends_at: isProTrial ? end.toISOString() : null,
          },
        },
        { status: 201 }
      );
    } catch (err: any) {
      console.error('Error creating user:', err);
      return NextResponse.json(
        { error: err.message || 'Failed to create user' },
        { status: 500 }
      );
    }
  },
  ['super_admin', 'content_manager']
);
