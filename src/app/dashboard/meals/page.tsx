'use client';

import React, { useEffect, useState, useCallback } from 'react';
import {
  Utensils,
  Play,
  RefreshCw,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Search,
  RotateCcw,
  Clock,
  Activity,
} from 'lucide-react';
import { toast } from 'sonner';
import { createClient } from '@/lib/supabase-browser';

interface JobSummary {
  total: number;
  done: number;
  failed: number;
  active: number;
  successRate: number | null;
  avgDurationSec: number | null;
  imageCacheHitRate: number | null;
}

export default function MealsPage() {
  const [jobs, setJobs] = useState<any[]>([]);
  const [summary, setSummary] = useState<JobSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [triggering, setTriggering] = useState(false);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);

  // Filters
  const [kindFilter, setKindFilter] = useState<'meal_plan' | 'manual_meal' | 'free_meal' | 'all'>('meal_plan');
  const [statusFilter, setStatusFilter] = useState<'all' | 'processing' | 'pending' | 'done' | 'failed'>('all');
  const [jobSearch, setJobSearch] = useState('');

  // Selector form state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<any[]>([]);
  const [selectedUser, setSelectedUser] = useState<any | null>(null);
  const [triggerMode, setTriggerMode] = useState<'standard' | 'redo'>('standard');
  const [redoNotes, setRedoNotes] = useState('');
  const [searching, setSearching] = useState(false);

  const getToken = async () => {
    const supabase = createClient();
    const { data: { session } } = await supabase.auth.getSession();
    return session?.access_token || null;
  };

  const fetchJobs = useCallback(async () => {
    try {
      const token = await getToken();
      if (!token) return;

      const params = new URLSearchParams({
        kind: kindFilter,
        status: statusFilter,
      });
      if (jobSearch.trim()) params.set('search', jobSearch.trim());

      const res = await fetch(`/api/meals/jobs?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        setJobs(data.jobs || []);
        setSummary(data.summary || null);
      }
    } catch (err) {
      console.error('Error fetching jobs:', err);
    } finally {
      setLoading(false);
    }
  }, [kindFilter, statusFilter, jobSearch]);

  useEffect(() => {
    fetchJobs();
    const interval = setInterval(fetchJobs, 10000);
    return () => clearInterval(interval);
  }, [fetchJobs]);

  const handleSearchUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) return;

    setSearching(true);
    try {
      const token = await getToken();
      if (!token) {
        toast.error('Admin session expired. Please sign in again.');
        return;
      }

      const params = new URLSearchParams({
        search: searchQuery.trim(),
        limit: '5',
        page: '1',
      });
      const res = await fetch(`/api/users?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || 'Failed to search users.');
        return;
      }

      const found = data.users || [];
      setSearchResults(found);
      if (found.length === 0) {
        toast.error('No user found matching that email or name.');
        setSelectedUser(null);
      } else {
        setSelectedUser(found[0]);
        toast.success(`Selected ${found[0].name || found[0].email}`);
      }
    } catch (err) {
      console.error(err);
      toast.error('Error searching users.');
    } finally {
      setSearching(false);
    }
  };

  const handleTriggerMealPlan = async () => {
    if (!selectedUser) return;
    setTriggering(true);

    try {
      const token = await getToken();
      if (!token) return;

      const res = await fetch('/api/meals/trigger', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          userId: selectedUser.id,
          mode: triggerMode,
          userNotes: triggerMode === 'redo' ? redoNotes.trim() : '',
          forceRegenerate: true,
        }),
      });

      const result = await res.json();
      if (res.ok) {
        if (result.resumed) {
          toast.info(`Resumed existing in-flight job (${result.progress || 0}%).`);
        } else {
          toast.success(
            triggerMode === 'redo'
              ? '14-Day Redo Meal Plan job triggered!'
              : '14-Day Meal Plan generation triggered!'
          );
        }
        fetchJobs();
      } else {
        toast.error(result.error || 'Failed to trigger meal plan generation.');
      }
    } catch (err) {
      console.error(err);
      toast.error('Error triggering meal plan.');
    } finally {
      setTriggering(false);
    }
  };

  const handleRetryJob = async (jobId: string) => {
    setRetryingJobId(jobId);
    try {
      const token = await getToken();
      if (!token) return;

      const res = await fetch(`/api/meals/jobs/${jobId}/retry`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const result = await res.json();
      if (res.ok) {
        toast.success('Replacement 14-day meal plan job queued!');
        fetchJobs();
      } else {
        toast.error(result.error || 'Failed to retry job.');
      }
    } catch (err) {
      console.error(err);
      toast.error('Error retrying job.');
    } finally {
      setRetryingJobId(null);
    }
  };

  return (
    <div style={styles.container}>
      <div className="flex-between">
        <div>
          <h1 className="title-large">Meal Plan Generator & Monitor</h1>
          <p style={styles.subtitle}>
            Trigger 14-day AI meal plans, inspect stage-by-stage telemetry, and retry failed jobs
          </p>
        </div>
        <button className="btn btn-outline" onClick={fetchJobs} style={{ padding: '0.5rem 0.75rem' }}>
          <RefreshCw size={16} />
        </button>
      </div>

      {/* KPI Summary Bar */}
      {summary && (
        <div style={styles.kpiRow}>
          <div className="card" style={styles.kpiCard}>
            <span style={styles.kpiLabel}>Success Rate</span>
            <strong style={{ ...styles.kpiValue, color: 'var(--success)' }}>
              {summary.successRate !== null ? `${summary.successRate}%` : '—'}
            </strong>
            <span style={styles.kpiHint}>
              {summary.done} done / {summary.failed} failed
            </span>
          </div>
          <div className="card" style={styles.kpiCard}>
            <span style={styles.kpiLabel}>In Progress</span>
            <strong style={{ ...styles.kpiValue, color: 'var(--primary)' }}>
              {summary.active}
            </strong>
            <span style={styles.kpiHint}>Active jobs right now</span>
          </div>
          <div className="card" style={styles.kpiCard}>
            <span style={styles.kpiLabel}>Avg Duration</span>
            <strong style={styles.kpiValue}>
              {summary.avgDurationSec !== null ? `${summary.avgDurationSec}s` : '—'}
            </strong>
            <span style={styles.kpiHint}>Completed jobs</span>
          </div>
          <div className="card" style={styles.kpiCard}>
            <span style={styles.kpiLabel}>Image Cache Hit</span>
            <strong style={{ ...styles.kpiValue, color: '#0284C7' }}>
              {summary.imageCacheHitRate !== null ? `${summary.imageCacheHitRate}%` : '—'}
            </strong>
            <span style={styles.kpiHint}>DataForSEO cache savings</span>
          </div>
        </div>
      )}

      <div style={styles.grid}>
        {/* Trigger Generator Card */}
        <div className="card" style={{ flexGrow: 1, alignSelf: 'flex-start' }}>
          <h3 className="title-medium" style={{ marginBottom: '1.25rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Utensils size={20} style={{ color: 'var(--primary)' }} />
            <span>Trigger 14-Day Plan</span>
          </h3>

          <form onSubmit={handleSearchUser} style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem' }}>
            <div style={{ position: 'relative', flexGrow: 1 }}>
              <Search
                size={16}
                style={{
                  position: 'absolute',
                  left: '12px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-muted)',
                }}
              />
              <input
                type="text"
                placeholder="Search user by email or name..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="input-field"
                style={{ paddingLeft: '2.25rem' }}
                required
              />
            </div>
            <button type="submit" className="btn btn-secondary" disabled={searching}>
              {searching ? 'Finding...' : 'Find'}
            </button>
          </form>

          {searchResults.length > 1 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', marginBottom: '1rem' }}>
              {searchResults.map((u) => (
                <button
                  key={u.id}
                  type="button"
                  onClick={() => setSelectedUser(u)}
                  style={{
                    textAlign: 'left',
                    padding: '0.45rem 0.65rem',
                    borderRadius: '6px',
                    border: selectedUser?.id === u.id ? '1px solid var(--primary)' : '1px solid #E2E8F0',
                    background: selectedUser?.id === u.id ? '#ECFDF5' : '#fff',
                    fontSize: '0.8rem',
                    cursor: 'pointer',
                  }}
                >
                  <strong>{u.name || 'Unnamed'}</strong> — {u.email} ({u.display_tier || u.subscription_tier})
                </button>
              ))}
            </div>
          )}

          {selectedUser && (
            <div style={styles.userSummaryCard}>
              <h4 style={{ fontWeight: 700, marginBottom: '0.75rem', fontSize: '0.9rem' }}>
                User Context Details
              </h4>
              <div style={styles.contextGrid}>
                <div><span style={styles.clabel}>Name:</span> <span style={styles.cval}>{selectedUser.name || 'Unnamed'}</span></div>
                <div><span style={styles.clabel}>Tier:</span> <span style={styles.cval}>{selectedUser.display_tier || selectedUser.subscription_tier || 'N/A'}</span></div>
                <div><span style={styles.clabel}>Goal:</span> <span style={styles.cval}>{selectedUser.diet_type || selectedUser.preferred_diet || 'Balanced'}</span></div>
                <div><span style={styles.clabel}>Country:</span> <span style={styles.cval}>{selectedUser.country || 'N/A'}</span></div>
                <div><span style={styles.clabel}>Weight:</span> <span style={styles.cval}>{selectedUser.weight || 'N/A'} kg</span></div>
                <div><span style={styles.clabel}>Height:</span> <span style={styles.cval}>{selectedUser.height || 'N/A'} cm</span></div>
              </div>

              <div style={{ marginTop: '1rem', display: 'flex', gap: '0.5rem' }}>
                <button
                  type="button"
                  onClick={() => setTriggerMode('standard')}
                  className={triggerMode === 'standard' ? 'btn btn-primary' : 'btn btn-outline'}
                  style={{ flex: 1, fontSize: '0.8rem', padding: '0.45rem' }}
                >
                  Standard 14-Day Plan
                </button>
                <button
                  type="button"
                  onClick={() => setTriggerMode('redo')}
                  className={triggerMode === 'redo' ? 'btn btn-primary' : 'btn btn-outline'}
                  style={{ flex: 1, fontSize: '0.8rem', padding: '0.45rem' }}
                >
                  Redo With Notes
                </button>
              </div>

              {triggerMode === 'redo' && (
                <textarea
                  placeholder="Optional user instructions (e.g., no chicken, earlier dinner by 19:00)..."
                  value={redoNotes}
                  onChange={(e) => setRedoNotes(e.target.value)}
                  className="input-field"
                  rows={3}
                  style={{ marginTop: '0.75rem', width: '100%', resize: 'vertical' }}
                />
              )}

              <button
                className="btn btn-primary"
                style={{ marginTop: '1rem', width: '100%', gap: '8px' }}
                onClick={handleTriggerMealPlan}
                disabled={triggering}
              >
                <Play size={16} />
                <span>
                  {triggering
                    ? 'Triggering...'
                    : triggerMode === 'redo'
                      ? 'Trigger 14-Day Redo Plan'
                      : 'Trigger 14-Day Meal Plan'}
                </span>
              </button>
            </div>
          )}
        </div>

        {/* Job Monitor Card */}
        <div className="card" style={{ flexGrow: 2 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
            <h3 className="title-medium" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Activity size={18} style={{ color: 'var(--primary)' }} />
              <span>Generation Jobs</span>
            </h3>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              <select
                value={kindFilter}
                onChange={(e) => setKindFilter(e.target.value as any)}
                className="input-field"
                style={{ padding: '0.35rem 0.6rem', fontSize: '0.8rem' }}
              >
                <option value="meal_plan">14-Day Meal Plans</option>
                <option value="manual_meal">Manual AI Meals</option>
                <option value="free_meal">Waiting Quick Meals</option>
                <option value="all">All Job Types</option>
              </select>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as any)}
                className="input-field"
                style={{ padding: '0.35rem 0.6rem', fontSize: '0.8rem' }}
              >
                <option value="all">All Statuses</option>
                <option value="processing">Processing</option>
                <option value="pending">Pending</option>
                <option value="done">Done</option>
                <option value="failed">Failed</option>
              </select>
              <input
                type="text"
                placeholder="Filter email / error..."
                value={jobSearch}
                onChange={(e) => setJobSearch(e.target.value)}
                className="input-field"
                style={{ padding: '0.35rem 0.6rem', fontSize: '0.8rem', width: '165px' }}
              />
            </div>
          </div>

          {loading ? (
            <div style={styles.loadingContainer}>
              <div style={styles.spinner}></div>
              <p>Loading job telemetry...</p>
            </div>
          ) : jobs.length === 0 ? (
            <p style={styles.emptyText}>No matching generation jobs found.</p>
          ) : (
            <div style={styles.jobList}>
              {jobs.map((job) => {
                const canRetry =
                  (job.job_kind === 'meal_plan' || job.job_kind === 'redo_plan') &&
                  job.status !== 'done';
                const mealsCount =
                  job.result?.meal_count ?? job.result?.meals_generated ?? job.metrics?.unique_meals ?? null;
                const avgKcal = job.result?.avg_daily_calories ?? job.metrics?.avg_daily_calories ?? null;
                const targetKcal = job.result?.target_calories ?? job.metrics?.target_calories ?? null;

                return (
                  <div key={`${job.job_kind}-${job.id}`} style={styles.jobItem}>
                    <div style={styles.jobHeader}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        {job.status === 'done' ? (
                          <CheckCircle2 size={16} style={{ color: 'var(--success)' }} />
                        ) : job.status === 'failed' ? (
                          <XCircle size={16} style={{ color: 'var(--error)' }} />
                        ) : (
                          <div style={styles.miniSpinner}></div>
                        )}
                        <strong style={{ fontSize: '0.85rem' }}>
                          {job.users?.email || job.user_id?.slice(0, 8)}
                        </strong>
                        <span style={styles.badge}>
                          {String(job.job_kind || job.type || 'meal_plan').toUpperCase()}
                        </span>
                        {job.stage && (
                          <span style={{ ...styles.badge, backgroundColor: '#EEF2FF', color: '#4338CA' }}>
                            {job.stage}
                          </span>
                        )}
                        {job.error_code && (
                          <span style={{ ...styles.badge, backgroundColor: '#FEE2E2', color: '#B91C1C' }}>
                            {job.error_code}
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        {typeof job.duration_sec === 'number' && (
                          <span style={styles.jobTime}>
                            <Clock size={12} style={{ display: 'inline', marginRight: '3px' }} />
                            {job.duration_sec}s
                          </span>
                        )}
                        <span style={styles.jobTime}>
                          {new Date(job.created_at).toLocaleString()}
                        </span>
                        {canRetry && (
                          <button
                            type="button"
                            className="btn btn-outline"
                            style={{ padding: '0.25rem 0.55rem', fontSize: '0.72rem', gap: '4px' }}
                            onClick={() => handleRetryJob(job.id)}
                            disabled={retryingJobId === job.id}
                          >
                            <RotateCcw size={12} />
                            <span>{retryingJobId === job.id ? 'Retrying...' : 'Retry'}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div style={styles.jobBody}>
                      <div style={styles.progressRow}>
                        <span style={{ fontSize: '0.75rem', fontWeight: 600 }}>
                          Progress {job.attempt_count ? `(Attempt ${job.attempt_count})` : ''}
                        </span>
                        <span style={{ fontSize: '0.75rem', fontWeight: 700 }}>
                          {job.progress ?? 0}%
                        </span>
                      </div>
                      <div style={styles.progressBarBg}>
                        <div
                          style={{
                            ...styles.progressBarFill,
                            width: `${job.progress ?? 0}%`,
                            backgroundColor: job.status === 'failed' ? 'var(--error)' : 'var(--primary)',
                          }}
                        />
                      </div>

                      {job.error_message && (
                        <div style={styles.errorAlert}>
                          <AlertCircle size={14} />
                          <span>
                            {job.error_message}
                            {job.metrics?.raw_error ? ` — (${job.metrics.raw_error})` : ''}
                          </span>
                        </div>
                      )}

                      {job.status === 'done' && (
                        <div style={styles.resultDetails}>
                          {mealsCount !== null && (
                            <span>Unique Meals: <strong>{mealsCount}</strong></span>
                          )}
                          {targetKcal !== null && (
                            <span>
                              Calories: <strong>{avgKcal ?? '—'} / {targetKcal} kcal</strong>
                            </span>
                          )}
                          {job.result?.start_date && job.result?.end_date && (
                            <span>
                              Window: <strong>{job.result.start_date} → {job.result.end_date}</strong>
                            </span>
                          )}
                          {job.metrics?.image_cache_hits !== undefined && (
                            <span>
                              Img Cache: <strong>{job.metrics.image_cache_hits}/{job.metrics.unique_meals || 0}</strong>
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    display: 'flex',
    flexDirection: 'column',
    gap: '1.5rem',
  },
  subtitle: {
    fontSize: '0.9rem',
    color: 'var(--text-secondary)',
    marginTop: '0.25rem',
  },
  kpiRow: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
    gap: '1rem',
  },
  kpiCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.25rem',
    padding: '1rem 1.25rem',
  },
  kpiLabel: {
    fontSize: '0.75rem',
    fontWeight: 600,
    color: 'var(--text-muted)',
    textTransform: 'uppercase',
  },
  kpiValue: {
    fontSize: '1.6rem',
    fontWeight: 800,
    color: 'var(--text-dark)',
  },
  kpiHint: {
    fontSize: '0.75rem',
    color: 'var(--text-secondary)',
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1.6fr',
    gap: '1.5rem',
  },
  userSummaryCard: {
    padding: '1.25rem',
    borderRadius: 'var(--radius-sm)',
    border: '1px dashed #CBD5E1',
    backgroundColor: '#F8F9FA',
  },
  contextGrid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: '0.75rem',
  },
  clabel: {
    fontSize: '0.75rem',
    color: 'var(--text-muted)',
    fontWeight: 600,
    textTransform: 'uppercase',
  },
  cval: {
    fontSize: '0.85rem',
    fontWeight: 600,
    color: 'var(--text-dark)',
  },
  jobList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '1rem',
    maxHeight: '640px',
    overflowY: 'auto',
  },
  jobItem: {
    padding: '1rem',
    borderRadius: 'var(--radius-sm)',
    border: '1px solid #E2E8F0',
    backgroundColor: '#FFFFFF',
    display: 'flex',
    flexDirection: 'column',
    gap: '0.75rem',
  },
  jobHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '0.5rem',
    borderBottom: '1px solid #F1F5F9',
    paddingBottom: '0.5rem',
  },
  badge: {
    fontSize: '0.68rem',
    fontWeight: 700,
    padding: '0.15rem 0.45rem',
    borderRadius: '999px',
    backgroundColor: '#F1F5F9',
    color: '#334155',
  },
  jobTime: {
    fontSize: '0.72rem',
    color: 'var(--text-muted)',
  },
  jobBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '0.5rem',
  },
  progressRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  progressBarBg: {
    height: '6px',
    backgroundColor: '#E2E8F0',
    borderRadius: '3px',
    overflow: 'hidden',
  },
  progressBarFill: {
    height: '100%',
    borderRadius: '3px',
    transition: 'width var(--transition-normal)',
  },
  errorAlert: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    padding: '0.5rem 0.75rem',
    borderRadius: '4px',
    backgroundColor: 'rgba(244, 67, 54, 0.1)',
    color: 'var(--error)',
    fontSize: '0.75rem',
    fontWeight: 600,
    marginTop: '0.25rem',
  },
  resultDetails: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '1rem',
    fontSize: '0.75rem',
    color: 'var(--text-secondary)',
    marginTop: '0.25rem',
  },
  emptyText: {
    fontSize: '0.875rem',
    color: 'var(--text-secondary)',
    textAlign: 'center',
    padding: '3rem 0',
  },
  loadingContainer: {
    padding: '4rem 0',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '1rem',
    color: 'var(--text-secondary)',
  },
  spinner: {
    width: '30px',
    height: '30px',
    borderRadius: '50%',
    border: '3px solid #CBD5E1',
    borderTopColor: 'var(--primary)',
    animation: 'spin 1s linear infinite',
  },
  miniSpinner: {
    width: '14px',
    height: '14px',
    borderRadius: '50%',
    border: '2px solid #CBD5E1',
    borderTopColor: 'var(--primary)',
    animation: 'spin 1s linear infinite',
  },
};
