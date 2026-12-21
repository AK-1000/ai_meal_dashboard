import { NextRequest, NextResponse } from 'next/server';
import { withAdminAuth } from '@/lib/auth-helpers';
import { supabaseAdmin } from '@/lib/supabase-admin';

function computeDurationSec(job: any): number | null {
  if (!job?.created_at) return null;
  if (job?.metrics?.total_ms) {
    return Math.round(Number(job.metrics.total_ms) / 1000);
  }
  const endTs = job.completed_at || (job.status === 'done' || job.status === 'failed' ? job.updated_at : null);
  if (!endTs) return null;
  const diffMs = new Date(endTs).getTime() - new Date(job.created_at).getTime();
  return diffMs >= 0 ? Math.round(diffMs / 1000) : null;
}

export const GET = withAdminAuth(async (req: NextRequest) => {
  try {
    const searchParams = req.nextUrl.searchParams;
    const statusFilter = searchParams.get('status') || 'all';
    const kindFilter = searchParams.get('kind') || 'meal_plan'; // meal_plan | manual_meal | free_meal | all
    const search = (searchParams.get('search') || '').trim().toLowerCase();

    const fetchMealPlanJobs = async () => {
      let q = supabaseAdmin
        .from('job_status')
        .select('*, users(email, name, subscription_tier, trial_status)')
        .order('created_at', { ascending: false })
        .limit(80);
      if (statusFilter !== 'all') q = q.eq('status', statusFilter);
      const { data, error } = await q;
      if (error) throw error;
      return (data || []).map((j: any) => ({
        ...j,
        job_kind: j.result?.mode === 'redo' || j.request_payload?.mode === 'redo' ? 'redo_plan' : 'meal_plan',
        duration_sec: computeDurationSec(j),
      }));
    };

    const fetchManualJobs = async () => {
      let q = supabaseAdmin
        .from('manual_meal_jobs')
        .select('*, users(email, name, subscription_tier, trial_status)')
        .order('created_at', { ascending: false })
        .limit(50);
      if (statusFilter !== 'all') q = q.eq('status', statusFilter);
      const { data, error } = await q;
      if (error) throw error;
      return (data || []).map((j: any) => ({
        ...j,
        type: 'manual_meal',
        job_kind: 'manual_meal',
        stage: j.status === 'done' ? 'completed' : j.status,
        duration_sec: computeDurationSec(j),
      }));
    };

    const fetchFreeJobs = async () => {
      let q = supabaseAdmin
        .from('free_meal_jobs')
        .select('*, users(email, name, subscription_tier, trial_status)')
        .order('created_at', { ascending: false })
        .limit(50);
      if (statusFilter !== 'all') q = q.eq('status', statusFilter);
      const { data, error } = await q;
      if (error) throw error;
      return (data || []).map((j: any) => ({
        ...j,
        type: 'free_meal',
        job_kind: 'free_meal',
        stage: j.status === 'done' ? 'completed' : j.status,
        duration_sec: computeDurationSec(j),
      }));
    };

    let jobs: any[] = [];
    if (kindFilter === 'all') {
      const [mp, mm, fm] = await Promise.all([
        fetchMealPlanJobs(),
        fetchManualJobs(),
        fetchFreeJobs(),
      ]);
      jobs = [...mp, ...mm, ...fm].sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );
    } else if (kindFilter === 'manual_meal') {
      jobs = await fetchManualJobs();
    } else if (kindFilter === 'free_meal') {
      jobs = await fetchFreeJobs();
    } else {
      jobs = await fetchMealPlanJobs();
    }

    if (search) {
      jobs = jobs.filter((j) => {
        const email = String(j.users?.email || '').toLowerCase();
        const name = String(j.users?.name || '').toLowerCase();
        const err = String(j.error_message || '').toLowerCase();
        return email.includes(search) || name.includes(search) || err.includes(search) || String(j.id).includes(search);
      });
    }

    const doneJobs = jobs.filter((j) => j.status === 'done');
    const failedJobs = jobs.filter((j) => j.status === 'failed');
    const activeJobs = jobs.filter((j) => j.status === 'pending' || j.status === 'processing');
    const completedTotal = doneJobs.length + failedJobs.length;
    const durations = doneJobs.map((j) => j.duration_sec).filter((d): d is number => typeof d === 'number' && d > 0);
    const avgDurationSec = durations.length > 0
      ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
      : null;

    let totalCacheHits = 0;
    let totalImgLookups = 0;
    for (const j of doneJobs) {
      const hits = Number(j.metrics?.image_cache_hits || 0);
      const calls = Number(j.metrics?.image_api_calls || 0);
      totalCacheHits += hits;
      totalImgLookups += hits + calls;
    }

    const summary = {
      total: jobs.length,
      done: doneJobs.length,
      failed: failedJobs.length,
      active: activeJobs.length,
      successRate: completedTotal > 0 ? Math.round((doneJobs.length / completedTotal) * 100) : null,
      avgDurationSec,
      imageCacheHitRate: totalImgLookups > 0 ? Math.round((totalCacheHits / totalImgLookups) * 100) : null,
    };

    return NextResponse.json({ jobs, summary });
  } catch (err: any) {
    console.error('Error fetching jobs:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to fetch jobs' },
      { status: 500 }
    );
  }
});
