import { defineConfig } from 'wxt';

// 권한은 확장 전용 로그인(identity), 세션 저장(storage), 우클릭 메뉴(contextMenus),
// 알람 시각 예약(alarms), OS 알림(notifications)만 쓴다. 알람 창은 windows API를 쓰지만 별도 권한이 필요 없다.
// 우클릭 전송은 메뉴 이벤트에 담긴 선택 텍스트만 쓰고 페이지 스크립트를 넣지 않는다.
// 서비스 호출은 CORS로 열린 HTTPS 요청이라 host_permissions가 필요 없고, 페이지 내용도 읽지 않는다.
export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'DTSync',
    description: '내 기기 사이에 텍스트를 보내고 최근 항목을 복사합니다.',
    permissions: ['identity', 'storage', 'contextMenus', 'alarms', 'notifications'],
    commands: {
      // 팝업 열기. 다른 확장과 겹치면 Chrome이 지정하지 않으므로 팝업이 설정 위치를 안내한다.
      _execute_action: { suggested_key: { default: 'Ctrl+Shift+Y', mac: 'Command+Shift+Y' } },
    },
    action: { default_title: 'DTSync' },
  },
});
