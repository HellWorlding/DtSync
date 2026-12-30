# 배포 절차 (개인용)

운영 DB 변경과 배포는 에이전트가 실행하지 않는다. 아래 명령은 사용자가 직접 실행한다. 비밀값은 저장소·문서·대화에 붙여넣지 않는다.

**상태** · 이 절차는 한 번도 실행된 적이 없다. `vercel.json`과 클라우드 Supabase에서의 마이그레이션은 첫 실행에서 손볼 곳이 나올 수 있다.

## 0. 사전 확인

```sh
npm run verify
```

로컬에서 전부 통과한 커밋만 배포한다.

## 1. Supabase 클라우드 프로젝트

1. 대시보드에서 프로젝트를 만든다. DB 비밀번호는 비밀번호 관리자에 둔다.
2. 로컬 저장소를 연결하고, 적용될 내용을 먼저 본다.

   ```sh
   supabase login
   supabase link --project-ref <프로젝트 ref>
   supabase db push --remote --dry-run
   ```

   CLI v3에서 DB 명령의 기본 대상은 로컬 스택이다. 연결한 클라우드 프로젝트에 적용하려면 `--remote`가 있어야 하고, `--remote` 없이 실행하면 로컬 DB에만 적용된다. 출력 첫 줄의 `Target:`이 클라우드 프로젝트인지 확인한다.

   `001`~`020` 스무 개가 나열되는지 확인한 뒤 적용한다. 새 프로젝트의 빈 DB에만 실행한다.

   ```sh
   supabase db push --remote
   ```

   `016`은 Realtime 권한 테이블(`realtime.messages`)에 정책을 만든다. 로컬에서는 됐지만 호스팅에서 거부되면 여기서 멈춘다. 그 오류 메시지를 그대로 남긴다.
3. 대시보드 Authentication 설정. `supabase config push`는 쓰지 않는다(로컬 주소가 Site URL로 올라간다).
   - 이메일 제공자: 켬. 새 사용자 가입 허용: **끔**. 초대제 가입을 쓸 때는 6단계에서 훅과 함께 켠다.
   - Site URL: 3단계에서 받는 HTTPS 주소.
   - 비밀번호 최소 길이 12 이상, 유출 비밀번호 차단을 켤 수 있으면 켠다.
4. Authentication → Users에서 계정 하나를 만든다(이메일 확인 건너뛰기). 이 비밀번호와 앱에서 정할 암호화 문구는 서로 다른 값이어야 한다.
5. 확인: 가입이 막혔는지.

   ```sh
   curl -s -X POST "https://<프로젝트 ref>.supabase.co/auth/v1/signup" \
     -H "apikey: <publishable key>" -H "Content-Type: application/json" \
     -d '{"email":"nobody@example.test","password":"synthetic-value-0000"}'
   ```

   `signup_disabled`가 나와야 한다.

## 2. 공개 설정 두 개

웹앱에 들어가는 값은 프로젝트 URL과 publishable key뿐이다. 둘 다 공개되어도 되는 값이다. service role 키와 secret key는 어디에도 넣지 않는다.

## 3. Vercel

GitHub에 올리지 않고 로컬에서 바로 배포할 수 있다.

```sh
npm install --global vercel
vercel login
vercel link
vercel env add VITE_SUPABASE_URL production
vercel env add VITE_SUPABASE_PUBLISHABLE_KEY production
vercel deploy --prod
```

`vercel.json`이 정하는 것: 저장소 루트에서 빌드해 `apps/web/dist`를 내보낸다. `main` 외 브랜치의 자동 배포를 끈다(`"**": false`). 응답 헤더로 프레임 삽입 차단(`frame-ancestors 'none'`), `nosniff`, HSTS, 리퍼러 차단을 보낸다. 스크립트·통신 제한은 빌드가 `index.html`에 넣는 CSP 메타 태그가 맡는다.

배포 뒤 확인:

- 브라우저 개발자 도구 Network에서 문서 응답에 위 헤더가 있는지.
- 콘솔에 CSP 위반이 없는지. 로그인, 암호화 문구, 텍스트·파일 전송, PDF 열기, 문서 편집과 펜을 한 번씩 해 본다.
- 저장소를 Git으로 연결했다면, `main`이 아닌 브랜치에 푸시했을 때 배포가 생기지 않는지. 프리뷰 배포가 생기면 프로젝트 설정에서 끈다.
- Supabase Site URL을 배포 주소로 바꿨는지.

## 4. 실기기 검수

[PR-11](PRD/PR-11-personal-release.md)의 완료 조건을 따른다. 자동 테스트가 대신하지 못하는 것:

- 아이폰·아이패드 Safari: 복사, 파일 선택과 저장, Apple Pencil 필압·손바닥·지연, 한글 조합 중 동시 편집.
- Windows Chrome: 한글 파일명, 줄바꿈, 문서의 글자 위치.
- 공용 PC 시크릿 창: 로그인, 문구 입력(‘잠금 해제 유지’ 끔), PDF가 뷰어에 실제로 그려지고 인쇄되는지, 로그아웃 뒤 흔적.
- 서로 다른 네트워크에서의 지연.

## 5. 나중에: 파일 정리 워커

삭제한 파일의 Storage 객체를 지우는 워커는 아직 실제 런타임에서 검증하지 않았다. 켜기 전에는 삭제한 파일의 암호문이 Storage에 남는다(읽기 권한은 닫혀 있다). 절차는 `supabase/tests/README.md`에 있다.

## 6. 초대제 가입 켜기

마이그레이션 `020`이 초대 표와 판정 함수를 만든다. 적용만으로는 아무것도 바뀌지 않는다. 가입은 아래 순서를 끝내야 열린다. **순서를 바꾸지 않는다.** 훅보다 가입 허용을 먼저 켜면 그 사이에 누구나 가입할 수 있다.

1. 마이그레이션 적용.

   ```sh
   supabase db push --remote --dry-run
   supabase db push --remote
   ```

2. 관리자 지정. 대시보드 SQL Editor에서 본인 계정을 넣는다.

   ```sql
   insert into public.admins (user_id) select id from auth.users where email = '<본인 로그인 주소>';
   ```

3. 훅 켜기. Authentication → Hooks → **Before User Created** → Postgres 함수 `public.hook_before_user_created` 선택 후 저장.
4. Authentication → Sign In / Providers에서 **Confirm email을 끄고**, 비밀번호 최소 길이를 12로 둔 다음, 마지막으로 **Allow new users to sign up을 켠다**.
5. 확인: 코드 없는 가입이 거절되는지.

   ```sh
   curl -s -X POST "https://<프로젝트 ref>.supabase.co/auth/v1/signup" \
     -H "apikey: <publishable key>" -H "Content-Type: application/json" \
     -d '{"email":"nobody@example.test","password":"synthetic-value-0000"}'
   ```

   `INVITE_INVALID`가 나와야 한다. 계정이 만들어졌다는 응답이 나오면 즉시 가입 허용을 끄고, 만들어진 계정을 지운 뒤 3번을 다시 확인한다.
6. 웹앱을 다시 배포한 뒤 계정 화면의 "초대 코드"에서 코드를 만들어 본다.

확인 메일을 끄는 이유는 메일 발송 수단이 없기 때문이다. 기본 발송기는 조직 구성원 주소로만, 시간당 몇 통만 보낸다. 나중에 자체 SMTP를 붙이면 다시 켤 수 있다.
