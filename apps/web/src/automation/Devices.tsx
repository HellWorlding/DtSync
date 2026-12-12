import { useCallback, useEffect, useState } from 'react';
import {
  describeDevicesError, type AgentDevice, type DevicesApi, type PairingCode,
} from '../../../../packages/shared/src/automation/devices';
import './devices.css';

function when(value: string | null): string {
  return value ? new Date(value).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' }) : '아직 없음';
}

/** 작업을 맡길 맥 등록·해지. 프로젝트 폴더는 맥에서 고르고, 여기서는 별칭만 보인다. */
export function Devices({ api }: { api: DevicesApi }) {
  const [devices, setDevices] = useState<AgentDevice[] | null>(null);
  const [code, setCode] = useState<PairingCode | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setDevices(await api.list());
    } catch (cause) {
      setError(describeDevicesError(cause));
    }
  }, [api]);
  useEffect(() => { void reload(); }, [reload]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(describeDevicesError(cause));
    } finally {
      setBusy(false);
    }
  }

  const createCode = () => run(async () => { setCode(await api.createCode()); });
  const revoke = (id: string) => run(async () => {
    setConfirmRevoke(null);
    const revoked = await api.revoke(id);
    setDevices(current => current?.map(device => device.id === id ? revoked : device) ?? null);
  });

  return <section className="panel devices-panel" aria-label="실행 기기">
    <p className="eyebrow">실행 기기</p>
    <h2>작업을 맡길 맥</h2>
    <p className="description">맥에서 <code>dtsync-agent pair</code>에 아래 코드를 넣으면 등록됩니다. 프로젝트 폴더는 맥에서 고릅니다.</p>
    {code && <div className="pairing-code" role="status">
      <strong>{code.code}</strong>
      <span>{when(code.expires_at)}까지, 한 번만 쓸 수 있습니다.</span>
      <pre>dtsync-agent pair {code.code}</pre>
    </div>}
    <button type="button" onClick={createCode} disabled={busy}>등록 코드 만들기</button>
    {error && <p className="error" role="alert">{error}</p>}
    {devices === null ? <p role="status">기기 목록을 불러오는 중입니다.</p>
      : devices.length === 0 ? <p className="description">등록한 맥이 없습니다.</p>
      : <ul className="device-list">
        {devices.map(device => <li key={device.id} className={device.revoked_at ? 'revoked' : undefined}>
          <div>
            <strong>{device.name}</strong>
            <span>{device.revoked_at ? `해지됨 · ${when(device.revoked_at)}` : `마지막 연결 · ${when(device.last_seen_at)}`}</span>
          </div>
          {device.projects.length > 0
            ? <ul aria-label={`${device.name} 프로젝트`}>{device.projects.map(project => <li key={project.id}>{project.alias}</li>)}</ul>
            : <p className="description">등록한 프로젝트가 없습니다.</p>}
          {!device.revoked_at && (confirmRevoke === device.id
            ? <p className="confirm">
              이 맥은 더 이상 작업을 받지 못합니다. 해지할까요?
              <button type="button" className="danger" onClick={() => revoke(device.id)} disabled={busy}>해지</button>
              <button type="button" className="secondary" onClick={() => setConfirmRevoke(null)}>취소</button>
            </p>
            : <button type="button" className="secondary" onClick={() => setConfirmRevoke(device.id)}>{device.name} 해지</button>)}
        </li>)}
      </ul>}
  </section>;
}
