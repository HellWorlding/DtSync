import { defineConfig } from 'wxt';

// 권한은 확장 전용 로그인(identity)과 세션 저장(storage)만 쓴다.
// 서비스 호출은 CORS로 열린 HTTPS 요청이라 host_permissions가 필요 없고, 페이지 내용도 읽지 않는다.
export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'DTSync',
    description: '내 기기 사이에 텍스트를 보내고 최근 항목을 복사합니다.',
    permissions: ['identity', 'storage'],
    action: { default_title: 'DTSync' },
  },
});
