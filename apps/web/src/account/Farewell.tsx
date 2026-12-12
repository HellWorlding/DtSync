import type { ErasureReceipt } from '../../../../packages/shared/src/inbox/account';
import { BACKUP_RETENTION_DAYS, CLEANUP_WITHIN_HOURS } from './erasurePolicy';

export function Farewell({ receipt, onDone }: { receipt: ErasureReceipt; onDone(): void }) {
  return <section className="panel">
    <p className="eyebrow">계정 삭제</p>
    <h1>계정을 삭제했습니다.</h1>
    <p className="description">
      {receipt.objects > 0
        ? `파일 원본 ${receipt.objects}개는 ${CLEANUP_WITHIN_HOURS}시간 안팎에 정리됩니다. `
        : ''}
      백업 사본은 최대 {BACKUP_RETENTION_DAYS}일 뒤 사라집니다. 이 브라우저에서는 로그아웃했습니다.
    </p>
    <button className="secondary" type="button" onClick={onDone}>처음 화면으로</button>
  </section>;
}
