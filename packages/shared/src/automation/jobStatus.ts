/** 맥에 맡긴 작업 한 건(PR-17 `list_agent_jobs` 응답 한 줄). */
export type AgentJobStatus =
  | 'queued'
  | 'leased'
  | 'running'
  | 'waiting_limit'
  | 'succeeded'
  | 'failed'
  | 'canceled'
  | 'needs_review';

export interface AgentJob {
  id: string;
  request_id: string;
  device_id: string;
  project_id: string | null;
  provider: 'claude';
  prompt: string;
  session_id: string | null;
  status: AgentJobStatus;
  not_before: string | null;
  attempt_count: number;
  cancel_requested: boolean;
  result_summary: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  device_name?: string;
  project_alias?: string | null;
}

export type JobTone = 'scheduled' | 'waiting' | 'active' | 'done' | 'attention' | 'muted';

export interface JobStatusView {
  /** 목록에 한 줄로 보이는 상태. */
  label: string;
  /** 이유나 다음 시각. 없으면 null. */
  detail: string | null;
  tone: JobTone;
  /** 사용자가 지금 누를 수 있는 동작. */
  canCancel: boolean;
  canResume: boolean;
}

const FAILURE_REASONS: Record<string, string> = {
  PROJECT_REMOVED: '프로젝트 등록이 지워졌습니다.',
  DEVICE_REVOKED: '맥 연결이 해지되었습니다.',
  PROJECT_MISSING: '맥에서 프로젝트 폴더를 찾지 못했습니다.',
  AUTH_EXPIRED: '맥의 CLI 로그인이 만료되었습니다. 맥에서 다시 로그인하세요.',
  TIMEOUT: '실행 시간이 제한을 넘었습니다.',
  PERMISSION_DENIED: '읽기 전용 범위를 벗어난 권한 요청이 있어 멈췄습니다.',
  CLI_NOT_FOUND: '맥에서 Claude Code CLI를 찾지 못했습니다.',
  CLI_ERROR: 'Claude Code가 오류로 끝났습니다.',
  CLI_OUTPUT_UNREADABLE: 'Claude Code의 출력을 읽지 못했습니다.',
  AGENT_STOPPED: '맥의 실행기가 꺼져 실행을 멈췄습니다.',
  UNSUPPORTED_PROVIDER: '이 맥의 실행기가 지원하지 않는 작업입니다.',
};

function failureReason(code: string | null): string {
  return (code && FAILURE_REASONS[code]) ?? '실행이 실패했습니다.';
}

/**
 * 서버 상태를 사용자 표시값으로 바꾼다. 시각 문구는 `formatTime`(현지 시각 표시)을 거친다.
 * queued라도 시각이 지났으면 서버가 아니라 맥을 기다리는 것이므로 '맥 연결 대기'로 보인다.
 */
export function describeAgentJob(job: AgentJob, now: Date, formatTime: (iso: string) => string): JobStatusView {
  const device = job.device_name ?? '맥';
  switch (job.status) {
    case 'queued': {
      const due = job.not_before !== null && Date.parse(job.not_before) > now.getTime();
      return due
        ? { label: '예약됨', detail: `${formatTime(job.not_before as string)}에 실행`, tone: 'scheduled', canCancel: true, canResume: false }
        : { label: `${device} 연결 대기`, detail: '맥에서 실행기가 켜지면 시작합니다.', tone: 'waiting', canCancel: true, canResume: false };
    }
    case 'leased':
      return { label: '실행 준비 중', detail: null, tone: 'active', canCancel: true, canResume: false };
    case 'running':
      return job.cancel_requested
        ? { label: '취소 중', detail: '맥이 실행을 멈추면 취소됩니다.', tone: 'active', canCancel: false, canResume: false }
        : { label: '실행 중', detail: job.started_at ? `${formatTime(job.started_at)} 시작` : null, tone: 'active', canCancel: true, canResume: false };
    case 'waiting_limit':
      return job.not_before
        ? { label: '제한 해제 대기', detail: `${formatTime(job.not_before)} 이후 다시 시도`, tone: 'waiting', canCancel: true, canResume: true }
        : { label: '제한 해제 대기', detail: '해제 시각을 알 수 없어 재개를 기다립니다.', tone: 'waiting', canCancel: true, canResume: true };
    case 'needs_review':
      return {
        label: '확인 필요',
        detail: '실행 중 맥과 연결이 끊겨 실행 여부를 알 수 없습니다. 맥에서 확인한 뒤 다시 실행할 수 있습니다.',
        tone: 'attention',
        canCancel: true,
        canResume: true,
      };
    case 'succeeded':
      return { label: '완료', detail: job.finished_at ? `${formatTime(job.finished_at)} 종료` : null, tone: 'done', canCancel: false, canResume: false };
    case 'failed':
      return { label: '실패', detail: failureReason(job.error_code), tone: 'attention', canCancel: false, canResume: job.project_id !== null };
    case 'canceled':
      return { label: '취소됨', detail: null, tone: 'muted', canCancel: false, canResume: false };
  }
}
