import { useState, type FormEvent } from 'react';
import { DEVICE_NAME_MAX, getDeviceName, setDeviceName } from './session';

/** 선택 사항인 계정별 기기 이름. 저장한 이름은 이 기기에서 보낸 항목의 출처가 된다. */
export function DeviceName({ userId, onSaved }: { userId: string; onSaved: (name: string) => void }) {
  const [name, setName] = useState(() => getDeviceName(userId));
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  function save(event: FormEvent) {
    event.preventDefault();
    try {
      const stored = setDeviceName(userId, name);
      setName(stored);
      onSaved(stored);
      setSaved(true);
      setError('');
    } catch {
      setSaved(false);
      setError('기기 이름을 저장하지 못했습니다.');
    }
  }

  return <form onSubmit={save}>
    <label htmlFor="device">기기 이름 <span className="optional">선택</span></label>
    <p className="hint">이 기기에서 보낸 항목의 출처로 표시됩니다.</p>
    <input id="device" maxLength={DEVICE_NAME_MAX} placeholder="예: 맥북" value={name}
      onChange={event => { setName(event.target.value); setSaved(false); }} />
    <button type="submit">저장</button>
    {saved && <p role="status" className="success">저장했습니다.</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </form>;
}
