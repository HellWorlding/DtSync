import { useEffect, useState } from 'react';
import { describeJobsError, type JobAttempt, type JobsApi } from '../../../../packages/shared/src/automation/jobs';
import { describeAgentJob, type AgentJob } from '../../../../packages/shared/src/automation/jobStatus';

const formatTime = (iso: string) => new Date(iso).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' });

const ATTEMPT_LABEL: Record<JobAttempt['status'], string> = {
  leased: '실행 준비', running: '실행 중', succeeded: '완료', failed: '실패', limited: '사용량 제한',
  canceled: '취소', expired: '시작 전 만료(실행 안 함)', lost: '연결 끊김(실행 여부 모름)',
};

function preview(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

function JobRow({ job, api, now, onChange }: { job: AgentJob; api: JobsApi; now: Date; onChange(job: AgentJob, notice?: string): void }) {
  const view = describeAgentJob(job, now, formatTime);
  // 실행 기록은 읽은 시점의 시도 수·상태와 함께 둔다. 새 시도가 생기거나 확인 필요로 바뀌면 낡은 기록으로 본다.
  const historyKey = `${job.attempt_count}:${job.status}`;
  const [loaded, setLoaded] = useState<{ key: string; attempts: JobAttempt[] } | null>(null);
  const history = loaded?.key === historyKey ? loaded.attempts : null;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 확인 필요는 실행 여부를 모르므로, 지금 시도까지 담은 실행 기록을 먼저 본 뒤에 다시 실행할 수 있다.
  const needsHistoryFirst = job.status === 'needs_review' && history === null;

  async function loadHistory(key: string) {
    setError(null);
    try {
      const attempts = await api.attempts(job.id);
      setLoaded({ key, attempts });
    } catch (cause) {
      setError(describeJobsError(cause));
    }
  }

  // 기록을 펼친 채 시도가 바뀌면 바로 다시 읽는다.
  useEffect(() => {
    if (open && loaded && loaded.key !== historyKey) void loadHistory(historyKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, historyKey, loaded?.key]);

  async function act(kind: 'cancel' | 'resume') {
    setBusy(true);
    setError(null);
    try {
      const next = kind === 'cancel' ? await api.cancel(job.id) : await api.resume(job.id);
      const finished = kind === 'cancel' && (next.status === 'succeeded' || next.status === 'failed');
      onChange(next, finished ? '이미 끝난 작업이라 취소하지 않았습니다.' : undefined);
      setLoaded(null);
      setOpen(false);
    } catch (cause) {
      setError(describeJobsError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function toggleHistory() {
    if (open) { setOpen(false); return; }
    setOpen(true);
    await loadHistory(historyKey);
  }

  return <li className={`job tone-${view.tone}`}>
    <div className="job-head">
      <strong>{view.label}</strong>
      <span>{job.device_name ?? '맥'} · {job.project_alias ?? '지워진 프로젝트'}</span>
    </div>
    <p className="job-prompt">{preview(job.prompt)}</p>
    {view.detail && <p className="job-detail">{view.detail}</p>}
    {job.result_summary && <pre className="job-result">{job.result_summary}</pre>}
    <div className="job-actions">
      {job.attempt_count > 0 && <button type="button" className="secondary" onClick={toggleHistory} aria-expanded={open}>
        {open ? '실행 기록 닫기' : '실행 기록'}
      </button>}
      {view.canResume && <button type="button" onClick={() => act('resume')} disabled={busy || needsHistoryFirst}
        title={needsHistoryFirst ? '실행 기록을 먼저 확인하세요' : undefined}>다시 실행</button>}
      {view.canCancel && <button type="button" className="secondary" onClick={() => act('cancel')} disabled={busy}>취소</button>}
    </div>
    {open && history && (history.length === 0 ? <p className="job-detail">아직 실행한 적이 없습니다.</p>
      : <ol className="job-history" aria-label="실행 기록">{history.map(attempt => <li key={attempt.attempt_no}>
        {attempt.attempt_no}회 · {ATTEMPT_LABEL[attempt.status]}
        {attempt.started_at ? ` · ${formatTime(attempt.started_at)} 시작` : ''}
        {attempt.finished_at ? ` · ${formatTime(attempt.finished_at)} 끝남` : ''}
        {attempt.error_code ? ` · ${attempt.error_code}` : ''}
      </li>)}</ol>)}
    {error && <p className="error" role="alert">{error}</p>}
  </li>;
}

export function JobList({ jobs, api, now, onChange }: { jobs: AgentJob[]; api: JobsApi; now: Date; onChange(job: AgentJob, notice?: string): void }) {
  if (jobs.length === 0) return <p className="description">예약한 작업이 없습니다.</p>;
  return <ul className="job-list">{jobs.map(job => <JobRow key={job.id} job={job} api={api} now={now} onChange={onChange} />)}</ul>;
}
