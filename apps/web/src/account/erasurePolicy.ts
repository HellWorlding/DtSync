/**
 * 계정 삭제 화면이 사용자에게 약속하는 시간. 서버 설정과 맞아야 한다(PR-24).
 * - CLEANUP_WITHIN_HOURS: cleanup-storage 정리 작업이 매시 17분에 돌고 실패는 간격을 늘려 다시 시도한다.
 * - BACKUP_RETENTION_DAYS: 호스팅 제공자의 데이터베이스 백업 보관 기간. 요금제에 따라 다르므로
 *   운영자가 실제 값을 확인해 바꿔야 한다(HANDOFF의 남은 일 참고).
 */
export const CLEANUP_WITHIN_HOURS = 1;
export const BACKUP_RETENTION_DAYS = 7;
