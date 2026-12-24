# Supabase 직접 운영

**상태** · 이 절차는 실행한 적이 없다. Supabase 공식 문서에서 확인한 사실에는 출처를 붙였고, 확인하지 못한 것은 **미확인**으로 표시했다. 미확인 항목은 시험 인스턴스에서 먼저 확인한다.

개인 계정 하나가 쓰는 작은 인스턴스를 전제로 한다. 코드는 바꾸지 않는다([인프라 교체 안내](BACKEND.md)의 경로 (가)). 운영 서버를 바꾸는 명령은 사용자가 직접 실행한다. 비밀값은 저장소·문서·대화에 넣지 않는다.

## 먼저 알아 둘 것

직접 운영하면 아래가 전부 내 일이 된다. 공식 문서가 명시한 책임이다. [출처](https://supabase.com/docs/guides/self-hosting)

- 서버 준비와 유지, OS와 서비스의 보안 업데이트
- 서비스 설정, Postgres 관리
- 백업과 복구
- 모니터링과 가동 시간

관리형 플랫폼에 있는 것 중 직접 운영에는 없는 것: 관리형 백업과 PITR, 브랜칭, Management API, 여러 프로젝트를 다루는 Studio. [출처](https://supabase.com/docs/guides/self-hosting)

Supabase CLI의 로컬 스택(`supabase start`)은 직접 운영이 아니다. 운영용으로 보강되지 않았으므로 외부에 노출하면 안 된다. [출처](https://supabase.com/docs/guides/self-hosting)

내용은 종단간 암호화돼 있어 서버가 침해돼도 글과 파일은 읽히지 않는다. 그래도 서비스가 멈추거나 데이터가 사라지는 것은 막아 주지 않는다. 백업과 패치는 암호화와 별개로 필요하다.

비용은 서버 임대료가 전부이며 최소 사양 기준 월 5~10달러쯤으로 추정한다. 업체와 시점에 따라 다르고 확인한 견적이 아니다. 도메인 비용은 따로다.

## 1. 서버

| 자원 | 최소 | 권장 |
|---|---|---|
| RAM | 4 GB | 8 GB 이상 |
| CPU | 2코어 | 4코어 이상 |
| 디스크 | 40 GB SSD | 80 GB 이상 SSD |

[출처](https://supabase.com/docs/guides/self-hosting/docker#system-requirements)

필요 없는 서비스(imgproxy 등)는 `docker-compose.yml`에서 빼 자원을 줄일 수 있다. DTSync는 Auth, PostgREST, Storage, Realtime, Edge Runtime을 쓴다. 로그·분석은 기본 구성에 들어 있지 않다. [출처](https://supabase.com/docs/guides/self-hosting/docker#system-requirements)

필요한 것: Linux 서버, Git, Docker Engine과 Docker Compose, 서버의 공인 IP를 가리키는 도메인, 열린 80·443 포트. [출처](https://supabase.com/docs/guides/self-hosting/docker#before-you-begin) · [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https#before-you-begin)

## 2. 설치

Debian/Ubuntu, RHEL 계열 Linux에서는 설치 스크립트가 Docker 설치, 설정 내려받기, 비밀값과 키 생성, URL 입력까지 한다. 실행 전에 스크립트 내용을 읽는다.

```sh
curl -fsSL https://supabase.link/setup.sh | sh
cd supabase-project && sh run.sh start
```

[출처](https://supabase.com/docs/guides/self-hosting/docker#quick-start-linux)

수동 설치는 저장소의 `docker/` 디렉터리를 `supabase-project`로 복사하고 `.env.example`을 `.env`로 만든 뒤 아래를 실행한다. 예시 비밀값으로는 절대 시작하지 않는다.

```sh
sh utils/generate-keys.sh --update-env
sh utils/add-new-auth-keys.sh --update-env
```

[출처](https://supabase.com/docs/guides/self-hosting/docker#configuring-and-securing-supabase)

스크립트는 이전 `.env`를 `.env.old`로 남긴다. 확인한 뒤 지운다. [출처](https://supabase.com/docs/guides/self-hosting/docker#generate-keys-and-secrets)

Studio(대시보드)는 HTTP 기본 인증으로 보호된다. 시작 전에 `.env`의 `DASHBOARD_PASSWORD`를 강한 값으로 둔다(설치 스크립트는 무작위 값을 만든다). [출처](https://supabase.com/docs/guides/self-hosting/docker#studio-authentication)

상태 확인과 로그:

```sh
docker compose ps
sh run.sh logs storage
```

[출처](https://supabase.com/docs/guides/self-hosting/docker#starting-and-stopping)

## 3. 주소와 HTTPS

기본 구성은 API 게이트웨이가 8000번 포트에서 HTTP로 듣는다. 운영에는 리버스 프록시로 HTTPS를 붙인다. [출처](https://supabase.com/docs/guides/self-hosting/docker#configuring-https)

`.env`에 아래를 HTTPS 주소로 넣는다. `SITE_URL`은 Supabase가 아니라 DTSync 웹앱의 주소다.

```sh
SUPABASE_PUBLIC_URL=https://<백엔드 도메인>
API_EXTERNAL_URL=https://<백엔드 도메인>/auth/v1
SITE_URL=https://<웹앱 도메인>
PROXY_DOMAIN=<백엔드 도메인>
```

Caddy를 쓰면 인증서 발급과 갱신, WebSocket 업그레이드가 자동이다.

```sh
sh run.sh config add caddy
sh run.sh start
```

확인: 아래가 `401`을 돌려주면 Auth까지 HTTPS로 닿은 것이다.

```sh
curl -I https://<백엔드 도메인>/auth/v1/
```

[출처](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https)

Realtime은 WebSocket이 필요하다. Nginx를 쓰면 `/realtime/v1/`에 `Upgrade`·`Connection` 헤더를 직접 넣어야 한다. [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https#websocket-connection-failed)

## 4. 가입 차단과 계정 하나

DTSync의 한도는 가입이 닫혀 있다는 전제로 잡혀 있다. 가입이 열려 있으면 누구나 저장소를 채울 수 있다.

- 가입을 끄는 `.env` 변수의 이름은 **미확인**이다. 문서 검색으로 확인하지 못했다. `.env.example`의 Auth 항목에서 가입 관련 변수를 찾아 끄고, 아래 확인으로 검증한다.
- 이메일 확인 없이 로그인하려면 `.env`의 `ENABLE_EMAIL_AUTOCONFIRM`을 쓴다. [출처](https://supabase.com/docs/guides/auth/passwords)
- 계정 생성 방법은 직접 운영 인스턴스에서 **미확인**이다. 로컬 CLI 스택에서는 관리자 API `POST /auth/v1/admin/users`(secret 키, `email_confirm: true`)로 만들어졌다(`apps/web/e2e/device-transfer.spec.ts`).

가입이 막혔는지 확인한다. `signup_disabled`가 나와야 한다.

```sh
curl -s -X POST "https://<백엔드 도메인>/auth/v1/signup" \
  -H "apikey: <publishable key>" -H "Content-Type: application/json" \
  -d '{"email":"nobody@example.test","password":"synthetic-value-0000"}'
```

로그인 비밀번호와 앱에서 정할 암호화 문구는 서로 다른 값이어야 한다.

## 5. 마이그레이션 적용

직접 운영 Postgres의 기본 접속 문자열은 Supavisor를 거치는 아래 형식이다. 비밀번호는 `.env`의 `POSTGRES_PASSWORD`다.

```
postgres://postgres.your-tenant-id:[POSTGRES_PASSWORD]@[도메인]:5432/postgres
```

[출처](https://supabase.com/docs/guides/self-hosting/restore-from-platform#step-4-restore-to-your-self-hosted-database)

CLI v3의 `db push`는 기본 대상이 로컬이고, 원격은 `--remote`로 지정한다. 접속 문자열을 줄 때는 `--remote="<DB_URL>"` 형식이다(`--db-url`은 v3에서 폐기 예정). [출처](https://supabase.com/docs/guides/local-development/cli/migrating-to-v3) · [출처](https://supabase.com/docs/reference/cli/supabase-db-push)

```sh
supabase db push --remote="<접속 문자열>"
```

이 명령이 직접 운영 인스턴스의 풀러 접속으로 동작하는지는 **미확인**이다. 시험 인스턴스에서 먼저 해 본다. 접속 문자열에는 DB 비밀번호가 들어 있으므로 셸 기록에 남지 않게 환경 변수로 넘긴다.

보안 점검표는 5432 포트를 밖으로 열지 않게 한다. 그러면 내 컴퓨터에서 바로 접속할 수 없으므로 SSH 터널을 쓰거나 서버 안에서 실행한다.

대안은 `psql`로 `supabase/migrations/`의 19개 파일을 이름순으로 하나씩 적용하는 것이다. 이 경우 CLI의 마이그레이션 기록 테이블이 채워지지 않으므로 이후에도 계속 `psql`로 적용해야 한다.

적용 뒤 확인할 것(직접 운영에서 **미확인**인 부분):

- 007의 `storage.objects` 정책과 `inbox-files` 버킷이 만들어졌는가.
- 012·015의 `supabase_realtime` 게시에 `inbox_versions`, `doc_versions`가 들어갔는가. 게시가 없으면 마이그레이션은 조용히 건너뛴다.
- 016의 `realtime.messages` 정책 두 개가 만들어졌는가. 테이블이 없으면 NOTICE만 내고 건너뛴다. 정책이 없으면 문서의 실시간 중계가 닫힌 채로 남고, 저장 경로만으로 동작한다.
- 새 함수에 `anon` 실행 권한이 남아 있지 않은가. 직접 운영 인스턴스의 기본 권한은 설치 시점에 따라 다를 수 있다. [출처](https://supabase.com/docs/guides/self-hosting/restore-from-platform#step-3-prepare-your-self-hosted-instance) 마이그레이션은 함수마다 `public`·`anon`에서 회수하지만, `\df+ public.*`와 `\dp public.*`로 한 번 본다.

## 6. 파일 저장

기본 구성에서 Storage는 서버 파일시스템에 저장한다(`docker-compose.yml`의 bind mount). S3 호환 저장소로 바꿀 수도 있다. [출처](https://supabase.com/docs/guides/self-hosting/docker#configuring-s3-storage)

디스크가 차면 업로드가 실패한다. DTSync의 계정 한도는 파일 합계 2 GiB다. DB와 파일이 같은 디스크를 쓴다는 점을 감안해 여유를 둔다.

6 MiB를 넘는 파일은 이어 올리기(TUS)를 쓴다. 직접 운영 인스턴스에서 이 경로가 프록시를 거쳐 동작하는지는 **미확인**이다. 7 MiB 이상의 파일을 한 번 보내 확인한다.

## 7. 정리 워커

삭제한 파일의 객체를 지우고 수명이 지난 항목을 삭제 처리하는 함수다. 켜기 전에는 삭제한 파일의 암호문이 디스크에 남는다(읽기 권한은 닫혀 있다).

1. `supabase/functions/cleanup-storage/index.ts`를 서버의 `volumes/functions/cleanup-storage/index.ts`로 복사한다. [출처](https://supabase.com/docs/guides/self-hosting/docker#accessing-edge-functions)
2. 32자 이상의 무작위 값을 만들어 `.env.functions`에 `CLEANUP_TRIGGER_SECRET`으로 넣고, `docker-compose.yml`의 `functions` 서비스에 `env_file`로 연결한다. 이 파일은 저장소에 올리지 않는다. [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-functions)
3. 환경 변수를 바꿨으므로 컨테이너를 다시 만든다. [출처](https://supabase.com/docs/guides/self-hosting/docker#accessing-edge-functions)

   ```sh
   sh run.sh recreate functions
   ```

함수 안에서 `SUPABASE_URL`은 내부 게이트웨이 주소(`http://api-gw:8000`)이고 `SUPABASE_SERVICE_ROLE_KEY`가 제공된다. 워커는 이 둘을 쓴다. [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-functions)

**미확인이며 손볼 가능성이 높은 부분.** 문서의 예시는 함수를 부를 때 `apikey` 헤더에 publishable 또는 secret 키를 요구한다. [출처](https://supabase.com/docs/guides/self-hosting/docker#accessing-edge-functions) DTSync의 스케줄(`enable_file_cleanup_schedule`)은 `Authorization: Bearer <트리거 비밀값>`만 보낸다. 직접 운영 게이트웨이가 `apikey` 없는 요청을 막으면 스케줄 호출에 `apikey` 헤더를 더해야 한다. `supabase/config.toml`의 `verify_jwt = false`는 CLI·플랫폼 설정이라 여기에는 적용되지 않는다. 손으로 한 번 불러 `401`(비밀값 불일치)과 `200`이 구분되는지 본다.

스케줄을 켜려면 Vault에 `dtsync_project_url`, `dtsync_cleanup_trigger_secret`을 넣고 `public.enable_file_cleanup_schedule()`을 부른다(`supabase/tests/README.md`). 직접 운영 이미지에서 `pg_cron`·`pg_net`·Vault를 켜는 절차는 **미확인**이다. 이 확장들이 이미지에 포함돼 있다는 것은 업그레이드 문서에서 간접적으로만 확인했다. [출처](https://supabase.com/docs/guides/self-hosting/postgres-upgrade-17) 안 되면 서버의 cron이 15분마다 함수를 `curl`로 부르게 한다. 그때 비밀값은 root만 읽는 파일에서 읽는다.

자동 삭제 수명의 최솟값이 10분이므로 15분 주기는 길다. 주기를 줄이려면 스케줄 문자열을 바꾼다.

## 8. 웹앱 연결

웹 빌드에 두 값을 넣는다. 둘 다 공개되어도 되는 값이다.

- `VITE_SUPABASE_URL` = `SUPABASE_PUBLIC_URL`
- `VITE_SUPABASE_PUBLISHABLE_KEY` = `.env`의 `SUPABASE_PUBLISHABLE_KEY` [출처](https://supabase.com/docs/guides/self-hosting/docker#where-to-find-your-credentials)

`SUPABASE_SECRET_KEY`와 service role 키는 웹앱·저장소·호스팅 설정 어디에도 넣지 않는다.

빌드는 이 주소로 CSP의 `connect-src`를 만든다(`apps/web/vite.config.js`). 주소를 바꾸면 다시 빌드해야 한다. 나머지는 [배포 절차](DEPLOY.md)의 3단계 이후와 같다.

## 9. 백업

잃으면 복구할 수 없는 것은 셋이다.

| 대상 | 위치 | 잃으면 |
|---|---|---|
| Postgres | `./volumes/db/data` | 항목·문서의 암호문과 **감싼 계정 키**(`account_keys`)가 사라진다. 계정 키가 없으면 남은 파일 암호문도 열 수 없다 |
| 파일 | `./volumes/storage` | 파일 항목의 내용 |
| pgsodium 루트 키 | Docker named volume `db-config` | Vault에 넣은 비밀값(정리 워커 스케줄용)을 다시 넣어야 한다 |

위치의 출처: [데이터 디렉터리와 저장소 볼륨](https://supabase.com/docs/guides/self-hosting/docker#uninstalling) · [pgsodium 키](https://supabase.com/docs/guides/self-hosting/postgres-upgrade-17)

- 논리 백업은 DB 컨테이너(`supabase-db`) 안에서 `pg_dumpall`을 실행해 만든다. 정확한 인자는 [업그레이드 문서의 백업 절](https://supabase.com/docs/guides/self-hosting/postgres-upgrade-17)을 따른다.
- 백업은 서버 밖에 둔다. 같은 디스크의 복사본은 디스크 고장에 소용이 없다.
- 백업 파일에는 로그인 비밀번호 해시와 세션 토큰이 들어 있다. 항목 내용은 암호문이지만 백업 자체를 비밀로 다룬다. [출처](https://supabase.com/docs/guides/self-hosting/restore-from-platform#step-2-back-up-your-platform-database)
- 복구를 한 번 실제로 해 본다. 해 보지 않은 백업은 백업이 아니다.
- 암호화 문구는 어디에도 백업되지 않는다. 문구를 잊으면 백업이 있어도 내용을 열 수 없다.

`sh reset.sh`는 DB와 파일을 전부 지운다. 운영 서버에서 실행하지 않는다. [출처](https://supabase.com/docs/guides/self-hosting/docker#uninstalling)

## 10. 업데이트

Docker Compose 구성의 안정 스냅샷이 대략 한 달에 한 번 나온다. `update.sh`가 새 구성을 받아 내 파일에 3-way 병합한다. 서비스별로 이미지 태그만 바꿀 수도 있지만 조합의 호환은 보장되지 않는다. [출처](https://supabase.com/docs/guides/self-hosting/docker#updating) · [업데이트 안내](https://supabase.com/docs/guides/self-hosting/updating)

업데이트 전에 백업하고, 끝나면 로그인·텍스트 전송·7 MiB 파일·문서 실시간을 한 번씩 확인한다.

## 11. 지켜볼 것

- 디스크 사용량. DB와 파일이 같은 디스크다.
- `docker compose ps`의 healthy 상태.
- 인증서 만료(프록시 로그).
- `public.file_cleanup_tasks`의 `attempts`가 계속 오르는 행. 정리가 실패하고 있다는 뜻이다.
- Auth 로그의 로그인 실패 급증.

로그·분석 서비스를 켜려면 `sh run.sh config add logs`를 쓴다. 자원이 더 든다. [출처](https://supabase.com/docs/guides/self-hosting/docker#enabling-analytics)

## 보안 점검표

- [ ] 방화벽은 80·443과 SSH만 연다. 8000(게이트웨이)과 5432(Postgres)는 밖으로 열지 않는다. 프록시가 같은 Docker 네트워크에 있으면 게이트웨이의 호스트 포트 바인딩을 주석 처리한다. [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https)
- [ ] Studio는 게이트웨이를 통해 기본 인증만으로 열린다. 강한 `DASHBOARD_PASSWORD`를 쓰고, 가능하면 프록시에서 접근 IP를 제한하거나 VPN 뒤에 둔다. Studio를 얻으면 DB 전체를 얻는다.
- [ ] `.env`, `.env.functions`, `.env.old`는 소유자만 읽게 하고 저장소에 올리지 않는다. 공식 문서는 운영에서 비밀 관리 도구를 권한다. [출처](https://supabase.com/docs/guides/self-hosting/docker#managing-your-secrets)
- [ ] 가입이 막혀 있다(4절의 확인 명령).
- [ ] SSH는 키 인증만, root 로그인 금지.
- [ ] OS 보안 업데이트를 자동으로 받는다. Docker 이미지는 10절대로 올린다.
- [ ] 백업이 서버 밖에 있고 복구를 해 봤다.
- [ ] 웹앱에는 publishable 키만 들어 있다.

## 미확인 목록

시험 인스턴스에서 확인할 것을 모았다.

1. 가입을 끄는 `.env` 변수 이름.
2. 계정을 만드는 방법(관리자 API 또는 Studio).
3. `supabase db push --remote="<DB_URL>"`가 직접 운영 인스턴스에서 동작하는지.
4. 016의 `realtime.messages` 정책이 만들어지고 비공개 채널이 인증되는지.
5. 6 MiB 초과 파일의 이어 올리기가 프록시를 거쳐 동작하는지.
6. 게이트웨이가 함수 호출에 `apikey`를 요구하는지, 트리거 비밀값만으로 부를 수 있는지.
7. `pg_cron`·`pg_net`·Vault를 켜는 절차.

[인프라 교체 안내](BACKEND.md) · [배포 절차](DEPLOY.md) · [데이터·API 계약](CONTRACTS.md)
