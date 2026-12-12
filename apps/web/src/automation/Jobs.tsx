import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentDevice, DevicesApi } from '../../../../packages/shared/src/automation/devices';
import { describeJobsError, type JobsApi } from '../../../../packages/shared/src/automation/jobs';
import type { AgentJob } from '../../../../packages/shared/src/automation/jobStatus';
import { JobForm } from './JobForm';
import { JobList } from './JobList';
import './jobs.css';

const ACTIVE = new Set<AgentJob['status']>(['queued', 'leased', 'running', 'waiting_limit']);

/** 예약 작업: 새 예약과 목록. 진행 중인 작업이 있으면 주기적으로, 창으로 돌아오면 바로 다시 읽는다. */
export function Jobs({ api, devicesApi, pollMs = 10_000 }: { api: JobsApi; devicesApi: DevicesApi; pollMs?: number }) {
  const [jobs, setJobs] = useState<AgentJob[] | null>(null);
  const [devices, setDevices] = useState<AgentDevice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());

  // 다시 읽기를 시작할 때마다 번호를 올린다. 늦게 도착한 앞선 응답이 더 새로운 목록(예약 직후 목록 포함)을 덮지 않게 한다.
  const generation = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const [nextJobs, nextDevices] = await Promise.all([api.list(), devicesApi.list()]);
      if (mine !== generation.current) return;
      setJobs(nextJobs);
      setDevices(nextDevices);
      setNow(new Date());
      setError(null);
    } catch (cause) {
      if (mine === generation.current) setError(describeJobsError(cause));
    }
  }, [api, devicesApi]);

  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    const onFocus = () => { void reload(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [reload]);
  const active = jobs?.some(job => ACTIVE.has(job.status)) ?? false;
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => { void reload(); }, pollMs);
    return () => window.clearInterval(timer);
  }, [active, pollMs, reload]);

  const replace = (job: AgentJob, message?: string) => {
    // 바꾸기 전에 시작한 다시 읽기는 이 변경을 모른다. 그 응답은 버린다(아래 reload가 번호를 올린다).
    generation.current += 1;
    setJobs(current => {
      const rest = (current ?? []).filter(item => item.id !== job.id);
      const previous = current?.find(item => item.id === job.id);
      return [{ ...previous, ...job }, ...rest].sort((a, b) => b.created_at.localeCompare(a.created_at));
    });
    setNotice(message ?? null);
    void reload();
  };

  return <section className="panel jobs-panel">
    <p className="eyebrow">맥에 맡긴 작업</p>
    <h2>예약 작업</h2>
    <JobForm api={api} devices={devices} onScheduled={job => replace(job, '예약했습니다.')} />
    <div className="jobs-toolbar">
      <h3>최근 작업</h3>
      <button type="button" className="secondary" onClick={() => void reload()}>새로 고침</button>
    </div>
    {notice && <p className="notice" role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {jobs === null ? <p role="status">작업을 불러오는 중입니다.</p> : <JobList jobs={jobs} api={api} now={now} onChange={replace} />}
  </section>;
}
