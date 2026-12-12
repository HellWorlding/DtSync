import { useCallback, useEffect, useRef, useState } from 'react';
import {
  describeSummaryError, describeSummaryFailure, isSummaryPending, type SummaryApi, type SummaryJob,
} from '../../../../packages/shared/src/inbox/summary';

export const SUMMARY_POLL_MS = 3000;

/** 텍스트 한 건의 AI 설명. 사용자가 확인한 뒤에만 원문을 보내고, 결과가 나올 때까지 상태를 다시 읽는다. */
export function SummaryAction({ itemId, api, pollMs = SUMMARY_POLL_MS }: {
  itemId: string;
  api: SummaryApi;
  pollMs?: number;
}) {
  const [job, setJob] = useState<SummaryJob | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // 요청을 보낼 때마다 올린다. 그 전에 시작한 조회의 응답은 요청 결과를 덮지 못한다.
  const epoch = useRef(0);
  const load = useCallback(() => {
    const started = epoch.current;
    api.get(itemId).then(found => { if (alive.current && epoch.current === started) setJob(found); }, () => {});
  }, [api, itemId]);

  useEffect(() => { load(); }, [load]);

  const pending = isSummaryPending(job);
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(load, pollMs);
    return () => clearInterval(timer);
  }, [load, pending, pollMs]);

  const request = useCallback(async () => {
    setConfirming(false);
    setBusy(true);
    setError(null);
    epoch.current += 1;
    const started = epoch.current;
    try {
      const next = await api.request(itemId);
      if (alive.current && epoch.current === started) setJob(next);
    } catch (cause) {
      if (alive.current) setError(describeSummaryError(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [api, itemId]);

  const label = job?.status === 'failed' ? '다시 요청' : '설명 만들기';
  return <div className="item-summary">
    {job?.status === 'succeeded' && <section aria-label="AI 설명">
      <strong>{job.title}</strong>
      <p>{job.summary}</p>
      {job.tags.length > 0 && <ul className="summary-tags">{job.tags.map(tag => <li key={tag}>{tag}</li>)}</ul>}
    </section>}
    {pending && <p className="hint" role="status">설명을 만드는 중입니다…</p>}
    {job?.status === 'failed' && <p className="error" role="alert">{describeSummaryFailure(job.error_code)}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {(!job || job.status === 'failed') && !confirming &&
      <button type="button" className="secondary" disabled={busy} onClick={() => setConfirming(true)}>{label}</button>}
    {confirming && <div role="group" aria-label="설명 요청 확인">
      <p>이 텍스트의 원문이 외부 AI 모델로 전송됩니다. 계속할까요?</p>
      <button type="button" onClick={request}>보내고 설명 만들기</button>
      <button type="button" className="secondary" onClick={() => setConfirming(false)}>취소</button>
    </div>}
  </div>;
}
