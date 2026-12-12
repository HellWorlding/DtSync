import { useEffect, useState } from 'react';
import type { AgentDevice } from '../../../../packages/shared/src/automation/devices';
import { describeJobsError, localInputToUtc, MAX_PROMPT, type JobsApi } from '../../../../packages/shared/src/automation/jobs';
import type { AgentJob } from '../../../../packages/shared/src/automation/jobStatus';

const newRequestId = () => crypto.randomUUID();

/**
 * 맥·프로젝트·프롬프트·시각을 골라 예약한다.
 * 요청 ID는 같은 입력을 다시 보내는 동안만 유지해, 두 번 누르거나 연결이 끊긴 뒤 다시 보내도 한 건만 생긴다.
 * 실패한 뒤 맥·프로젝트·프롬프트·시각 중 하나라도 바꾸면 새 요청이므로 새 ID를 쓴다(같은 ID면 서버가 앞의 예약을 돌려준다).
 */
export function JobForm({ api, devices, onScheduled }: { api: JobsApi; devices: AgentDevice[]; onScheduled(job: AgentJob): void }) {
  const usable = devices.filter(device => !device.revoked_at && device.projects.length > 0);
  const [deviceId, setDeviceId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [when, setWhen] = useState<'now' | 'later'>('now');
  const [at, setAt] = useState('');
  const [pending, setPending] = useState<{ key: string; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const device = usable.find(item => item.id === deviceId) ?? usable[0] ?? null;
  const project = device?.projects.find(item => item.id === projectId) ?? device?.projects[0] ?? null;
  useEffect(() => { setProjectId(''); }, [deviceId]);

  if (usable.length === 0) {
    return <p className="description">작업을 맡기려면 먼저 맥을 등록하고, 맥에서 <code>dtsync-agent project add</code>로 프로젝트를 추가하세요.</p>;
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !device || !project) return;
    setError(null);
    const text = prompt.trim();
    if (!text) { setError('프롬프트를 입력해 주세요.'); return; }
    let notBefore: string | null = null;
    if (when === 'later') {
      notBefore = localInputToUtc(at);
      if (!notBefore) { setError('실행 시각을 골라 주세요.'); return; }
    }
    const key = JSON.stringify([device.id, project.id, prompt, notBefore]);
    const retry = pending?.key === key;
    // 지난 시각 검사는 새 요청에만 한다. 앞서 보낸 요청이 서버에 닿았는데 응답만 잃었다면,
    // 시각이 지난 뒤에도 같은 입력·같은 ID로 다시 보내야 서버가 그 예약을 돌려준다(새 ID면 두 번 실행될 수 있다).
    if (!retry && notBefore && Date.parse(notBefore) <= Date.now()) {
      setError('지난 시각입니다. 지금 실행하려면 ‘바로’를 고르세요.');
      return;
    }
    const requestId = retry ? pending.id : newRequestId();
    setPending({ key, id: requestId });
    setBusy(true);
    try {
      const job = await api.schedule({ requestId, deviceId: device.id, projectId: project.id, prompt, notBefore });
      onScheduled(job);
      setPrompt('');
      setAt('');
      setWhen('now');
      setPending(null);
    } catch (cause) {
      setError(describeJobsError(cause));
    } finally {
      setBusy(false);
    }
  }

  return <form className="job-form" onSubmit={submit}>
    <label>맥
      <select value={device?.id ?? ''} onChange={event => setDeviceId(event.target.value)} disabled={busy}>
        {usable.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    <label>프로젝트
      <select value={project?.id ?? ''} onChange={event => setProjectId(event.target.value)} disabled={busy}>
        {device?.projects.map(item => <option key={item.id} value={item.id}>{item.alias}</option>)}
      </select>
    </label>
    <label>프롬프트
      <textarea value={prompt} onChange={event => setPrompt(event.target.value)} maxLength={MAX_PROMPT} rows={4} disabled={busy}
        placeholder="예: README를 읽고 설치 순서를 세 줄로 정리해 줘" />
    </label>
    <fieldset disabled={busy}>
      <legend>언제</legend>
      <label className="inline"><input type="radio" name="when" checked={when === 'now'} onChange={() => setWhen('now')} /> 바로</label>
      <label className="inline"><input type="radio" name="when" checked={when === 'later'} onChange={() => setWhen('later')} /> 시각 지정</label>
      {when === 'later' && <input type="datetime-local" aria-label="실행 시각" value={at} onChange={event => setAt(event.target.value)} />}
    </fieldset>
    <p className="hint">맥에서 읽기 전용으로 실행합니다. 파일을 고치거나 명령을 실행하지 않습니다.</p>
    {error && <p className="error" role="alert">{error}</p>}
    <button type="submit" disabled={busy}>{busy ? '예약하는 중…' : '예약'}</button>
  </form>;
}
