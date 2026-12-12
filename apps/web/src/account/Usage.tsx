import { useCallback, useEffect, useRef, useState } from 'react';
import { formatResetTime, formatUsageBytes, type Usage as UsageData } from '../../../../packages/shared/src/inbox/usage';
import './usage.css';

export interface UsageApi {
  getUsage(): Promise<UsageData>;
}

function percent(used: number, limit: number) {
  if (limit <= 0) return 100;
  return Math.min(100, Math.round((used / limit) * 100));
}

/**
 * 내 계정의 저장 공간·오늘 받기·오늘 AI 설명 사용량. 한도를 다 써도 이 화면과 텍스트 읽기·삭제는 된다.
 * 하루 한도는 서버의 하루 경계(UTC 0시)에 다시 채워지고, 그 시각을 이 기기 시간대로 보여 준다.
 */
export function Usage({ api, showAi }: { api: UsageApi; showAi: boolean }) {
  const [usage, setUsage] = useState<UsageData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setLoading(true);
    setError('');
    try {
      const next = await api.getUsage();
      if (mine === generation.current) setUsage(next);
    } catch {
      if (mine === generation.current) setError('사용량을 불러오지 못했습니다. 다시 시도해 주세요.');
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
    return () => { generation.current += 1; };
  }, [load]);

  const storageFull = usage !== null && usage.storage.used >= usage.storage.limit;
  const downloadFull = usage !== null && usage.download.used >= usage.download.limit;
  const aiFull = usage !== null && showAi && usage.ai.used >= usage.ai.limit;

  return <section className="usage" aria-labelledby="usage-heading">
    <div className="usage-heading">
      <h2 id="usage-heading">사용량</h2>
      <button type="button" className="secondary" onClick={() => void load()} disabled={loading}>새로고침</button>
    </div>
    {error && <p role="alert" className="error">{error}</p>}
    {!usage && loading && <p role="status">사용량을 확인하는 중입니다.</p>}
    {usage && <dl>
      <div>
        <dt>저장 공간</dt>
        <dd>{formatUsageBytes(usage.storage.used)} / {formatUsageBytes(usage.storage.limit)}</dd>
        <progress max={100} value={percent(usage.storage.used, usage.storage.limit)} aria-label="저장 공간 사용률" />
      </div>
      <div>
        <dt>오늘 받은 파일</dt>
        <dd>{formatUsageBytes(usage.download.used)} / {formatUsageBytes(usage.download.limit)}</dd>
        <progress max={100} value={percent(usage.download.used, usage.download.limit)} aria-label="오늘 받기 사용률" />
      </div>
      {showAi && <div>
        <dt>오늘 AI 설명</dt>
        <dd>{usage.ai.used} / {usage.ai.limit}회</dd>
      </div>}
    </dl>}
    {usage && (storageFull || downloadFull || aiFull) && <ul className="usage-notes">
      {storageFull && <li>저장 공간이 가득 찼습니다. 지난 항목을 지우면 다시 보낼 수 있습니다.</li>}
      {downloadFull && <li>오늘 받기 한도를 다 썼습니다. {formatResetTime(usage.download.resets_at)}부터 다시 받을 수 있습니다.</li>}
      {aiFull && <li>오늘 AI 설명 한도를 다 썼습니다. {formatResetTime(usage.ai.resets_at)}부터 다시 요청할 수 있습니다.</li>}
    </ul>}
    {usage && <p className="hint">텍스트 읽기·복사와 항목 삭제는 한도와 상관없이 됩니다.</p>}
  </section>;
}
