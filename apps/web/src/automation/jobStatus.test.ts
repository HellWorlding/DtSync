import { describe, expect, it } from 'vitest';
import { describeAgentJob, type AgentJob } from '../../../../packages/shared/src/automation/jobStatus';

const now = new Date('2026-12-12T05:00:00Z');
const fmt = (iso: string) => `[${iso}]`;
const job = (extra: Partial<AgentJob>): AgentJob => ({
  id: 'job-1', request_id: 'req-1', device_id: 'device-1', project_id: 'project-1', provider: 'claude',
  prompt: '가짜 프롬프트', session_id: null, status: 'queued', not_before: '2026-12-12T06:00:00Z', attempt_count: 0,
  cancel_requested: false, result_summary: null, error_code: null, created_at: '2026-12-12T04:00:00Z',
  updated_at: '2026-12-12T04:00:00Z', started_at: null, finished_at: null, device_name: '가짜 맥북', ...extra,
});

describe('describeAgentJob', () => {
  it('시각 전이면 예약됨, 시각이 지났으면 맥 연결 대기로 보인다', () => {
    expect(describeAgentJob(job({}), now, fmt)).toMatchObject({ label: '예약됨', detail: '[2026-12-12T06:00:00Z]에 실행', canCancel: true });
    expect(describeAgentJob(job({ not_before: '2026-12-12T04:59:00Z' }), now, fmt)).toMatchObject({ label: '가짜 맥북 연결 대기', tone: 'waiting' });
  });

  it('제한 대기는 해제 시각을 알면 그 시각을, 모르면 재개가 필요하다고 보인다', () => {
    expect(describeAgentJob(job({ status: 'waiting_limit', not_before: '2026-12-12T08:00:00Z' }), now, fmt))
      .toMatchObject({ label: '제한 해제 대기', detail: '[2026-12-12T08:00:00Z] 이후 다시 시도', canResume: true });
    expect(describeAgentJob(job({ status: 'waiting_limit', not_before: null }), now, fmt).detail).toContain('재개를 기다립니다');
  });

  it('실행 중 취소 요청은 취소 중으로 보이고 다시 누를 수 없다', () => {
    expect(describeAgentJob(job({ status: 'running', started_at: '2026-12-12T04:30:00Z' }), now, fmt))
      .toMatchObject({ label: '실행 중', canCancel: true });
    expect(describeAgentJob(job({ status: 'running', cancel_requested: true }), now, fmt))
      .toMatchObject({ label: '취소 중', canCancel: false, canResume: false });
  });

  it('실행 여부가 불명확하면 확인 필요로 두고 사용자가 고를 수 있다', () => {
    expect(describeAgentJob(job({ status: 'needs_review', error_code: 'LEASE_LOST' }), now, fmt))
      .toMatchObject({ label: '확인 필요', tone: 'attention', canResume: true, canCancel: true });
  });

  it('실패 이유를 문구로 보이고, 프로젝트가 지워졌으면 재개를 막는다', () => {
    expect(describeAgentJob(job({ status: 'failed', error_code: 'AUTH_EXPIRED' }), now, fmt).detail).toContain('다시 로그인');
    expect(describeAgentJob(job({ status: 'failed', error_code: 'SOMETHING_NEW' }), now, fmt).detail).toBe('실행이 실패했습니다.');
    expect(describeAgentJob(job({ status: 'failed', error_code: 'PROJECT_REMOVED', project_id: null }), now, fmt))
      .toMatchObject({ canResume: false });
  });

  it('끝난 작업은 취소·재개할 수 없다', () => {
    for (const status of ['succeeded', 'canceled'] as const) {
      expect(describeAgentJob(job({ status, finished_at: '2026-12-12T04:40:00Z' }), now, fmt))
        .toMatchObject({ canCancel: false, canResume: false });
    }
  });
});
