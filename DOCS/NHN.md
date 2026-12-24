# NHN Cloud에서 Supabase 직접 운영

**상태** · 이 절차는 한 번도 실행된 적이 없다. 서버에 접속하거나 Docker를 돌릴 수 없는 환경에서 문서와 검색만으로 썼다. `deploy/nhn/`의 스크립트도 문법 검사만 했다. Supabase와 NHN Cloud의 공식 문서로 확인한 사실에는 출처를 붙였고, 확인하지 못한 것은 **미확인**으로 표시했다. 미확인 항목은 실제 서비스로 쓰기 전에 이 서버에서 먼저 확인한다.

코드는 바꾸지 않는다([인프라 교체 안내](BACKEND.md)의 경로 (가)). 일반 절차와 그 근거는 [Supabase 직접 운영](SELF_HOSTING.md)에 있고, 이 문서는 NHN Cloud에 맞춘 순서다. 두 문서가 다르면 SELF_HOSTING.md의 출처 달린 사실이 우선한다.

서버를 만들고 바꾸는 명령과 콘솔 조작은 사용자가 직접 한다. 비밀값(DB 비밀번호, 키페어의 개인 키, secret·service role 키, 트리거 비밀값, 암호화 문구)은 저장소·문서·대화에 넣지 않는다.

## 무엇을 만들게 되는가

가상 서버 한 대에 Supabase 전체(Postgres, Auth, PostgREST, Storage, Realtime, Edge Runtime, 풀러)를 Docker로 올리고, 같은 서버의 Caddy가 HTTPS를 맡는다. 주소는 두 개가 필요하다.

| 주소 | 가리키는 곳 | 쓰임 |
|---|---|---|
| 백엔드 도메인 (예: `api.<도메인>`) | 서버의 플로팅 IP | 웹 빌드의 `VITE_SUPABASE_URL`. API와 웹소켓이 이 한 출처로 간다 |
| 웹앱 도메인 (예: `app.<도메인>`) | 아래 둘 중 하나 | 브라우저가 여는 주소. Supabase의 `SITE_URL` |

웹앱(정적 파일)을 어디서 내보낼지는 둘 중 고른다.

| | (가) Vercel | (나) 같은 서버의 Caddy |
|---|---|---|
| 준비 상태 | `vercel.json`이 빌드·보안 헤더·캐시 규칙을 이미 담고 있다 | `deploy/nhn/Caddyfile.example`을 Supabase가 제공하는 Caddy 설정에 손으로 합쳐야 한다. 합치는 방법은 **미확인** |
| 서버 부하 | 없음 | 거의 없음 |
| 관리할 곳 | 두 곳(NHN, Vercel) | 한 곳 |
| 서버가 죽으면 | 로그인 화면은 뜨고 연결 오류를 보여 준다 | 화면도 안 뜬다 |
| 미확인 단계 | 적다 | 많다 |

**권장은 (가)다.** 준비가 끝나 있고 확인 안 된 단계가 적다. 서버 한 곳으로 모으고 싶으면 백엔드가 안정된 뒤 (나)로 옮긴다. 주소만 유지하면 사용자 쪽에서는 달라지는 것이 없다.

어느 쪽이든 지킬 것:

- 빌드는 `VITE_SUPABASE_URL`의 출처 하나로 CSP의 `connect-src`를 만든다(`apps/web/vite.config.js`). 백엔드 주소를 바꾸면 다시 빌드한다. API와 웹소켓, 파일 업로드가 모두 그 한 출처여야 한다.
- `frame-ancestors 'none'`, `X-Content-Type-Options`, HSTS, `Referrer-Policy`, `Permissions-Policy`는 응답 헤더로만 보낼 수 있다. (가)는 `vercel.json`이 보내고, (나)는 Caddy에 직접 넣어야 한다. 빠지면 앱 안의 프레임 거부 코드만 남는다.
- 웹앱 주소는 처음부터 최종 도메인으로 한다. 로그인 세션, 기기에 남긴 키, 홈 화면 아이콘이 주소에 묶인다.

## 사양 선택

Supabase 문서의 기준은 전체 구성에 최소 RAM 4 GB·CPU 2코어·SSD 40 GB, 권장 8 GB·4코어·80 GB다. [출처](https://supabase.com/docs/guides/self-hosting/docker#system-requirements)

NHN Cloud의 인스턴스 타입은 용도별 계열로 나뉜다. m2는 CPU와 메모리를 균형 있게 둔 계열, t2는 부하가 높지 않은 서버용 저가 계열이다. [출처](https://docs.nhncloud.com/ko/Compute/Instance/ko/overview/) 계열 안의 규격(vCPU·메모리)은 공식 문서 검색으로 확인하지 못했다. 가격 비교 사이트들은 `m2.c2m4`를 2 vCPU·4 GB, `m2.c4m8`을 4 vCPU·8 GB로 적는다. 콘솔의 타입 선택 화면에서 확인한다(**미확인**).

| 선택 | 타입 | 판단 |
|---|---|---|
| 시작 | `m2.c2m4` (2 vCPU·4 GB로 알려짐) | 문서의 최소 사양. 스왑을 두고 메모리를 지켜본다 |
| 여유 | `m2.c4m8` (4 vCPU·8 GB로 알려짐) | 문서의 권장 사양. 크레딧이 넉넉하면 처음부터 이쪽이 편하다 |
| 피할 것 | t2 계열 | 항상 켜 두는 DB에는 맞지 않는다고 본다. 성능을 재 본 것은 아니다 |

**권장은 `m2.c2m4`로 시작해 필요하면 올리는 것이다.** 사용자가 한 명이고 올리는 절차가 단순하다. 크레딧이 끝난 뒤의 월 비용도 낮다.

- 타입 변경은 인스턴스를 중지한 뒤 콘솔에서 한다. m2·c2·r2·t2 사이는 서로 바꿀 수 있고, 변경 시점부터 새 타입으로 과금된다. 변경 뒤에는 인스턴스를 다시 시작해야 한다. [출처](https://docs.nhncloud.com/ko/Compute/Instance/ko/console-guide/) 중지하는 동안 서비스는 멈춘다.
- **루트 블록 스토리지는 타입 변경으로 바뀌지 않는다.** [출처](https://docs.nhncloud.com/ko/Compute/Instance/ko/console-guide/) 나중에 늘릴 수 있는지는 **미확인**이므로 처음에 80 GB 이상 SSD로 만든다. DB와 파일이 같은 디스크를 쓰고, 백업도 임시로 같은 디스크에 놓인다.
- 4 GB에서 줄일 수 있는 것: 문서는 쓰지 않는 서비스의 구역과 의존 관계를 `docker-compose.yml`에서 빼라고 한다. [출처](https://supabase.com/docs/guides/self-hosting/docker#system-requirements) DTSync가 쓰지 않는 것은 imgproxy(이미지 변환)뿐이다. Auth, PostgREST, Storage, Realtime, Edge Runtime, 풀러는 남긴다. imgproxy를 뺄 때 Storage의 의존 설정을 어떻게 고치는지는 **미확인**이다. 로그·분석은 기본 구성에 없으니 켜지 않는다.
- 스왑 4 GiB를 둔다(`deploy/nhn/harden.sh --swap-gb 4`). 순간적인 메모리 부족에 Postgres가 죽는 것을 막는 용도이고 메모리를 대신하지는 못한다.
- 올릴 때: `free -m`에서 스왑이 계속 쓰이거나, `docker compose ps`에서 컨테이너가 재시작을 반복하거나, 문서 실시간 편집이 눈에 띄게 느려질 때.

**비용**은 확인한 견적이 아니다. 가격 비교 사이트 기준으로 `m2.c2m4`가 월 7만 원대쯤, `m2.c4m8`이 월 16만 원쯤(부가세 포함)이고, 루트 블록 스토리지·플로팅 IP·트래픽은 따로 과금된다고 한다. NHN Cloud 요금 계산기에서 리전과 타입을 넣어 확인한다.

## 미리 정할 것

1. **도메인.** 아직 정하지 않았다. 백엔드용과 웹앱용 이름 두 개가 필요하다(같은 도메인의 하위 주소 둘이면 된다). Let's Encrypt 인증서를 받으려면 도메인이 서버의 공인 IP를 가리켜야 하고 80·443이 열려 있어야 한다. [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https#before-you-begin) 도메인 없이는 HTTPS를 붙일 수 없고, HTTPS 없이는 앱의 암호화 기능이 브라우저에서 동작하지 않는다.
2. **리전.** KR1(판교), KR2(평촌), KR3(광주), JP1(도쿄)이 있다. [출처](https://docs.nhncloud.com/ko/Storage/Object%20Storage/ko/s3-api-guide/) 한국에서 쓰면 한국 리전을 고른다. 리전마다 쓸 수 있는 타입과 가격이 같은지는 **미확인**이다.
3. **크레딧.** "12개월 무료 크레딧"의 조건을 검색으로 확인하지 못했다. 찾은 것은 법인 스타트업 대상 프로모션뿐이었다. 콘솔에서 내 크레딧의 잔액, 만료일, 적용 대상(인스턴스·블록 스토리지·플로팅 IP·트래픽·Object Storage가 모두 포함되는지)을 확인한다. 만료 뒤에는 위 비용이 매달 나간다.
4. **웹앱 위치.** (가) Vercel 또는 (나) 같은 서버.

## 절차

각 단계의 "확인"이 통과한 뒤 다음으로 간다. 막히면 그 단계의 출력을 남긴다. 비밀값이 섞인 출력은 가린다.

### 1. 보안 그룹과 네트워크

할 일: 이 서버 전용 보안 그룹을 만든다. 들어오는 규칙은 셋뿐이다.

| 포트 | 원격 | 이유 |
|---|---|---|
| TCP 22 | 내 공인 IP 하나(`/32`) | SSH. 전체(`0.0.0.0/0`)로 열지 않는다 |
| TCP 80 | 전체 | 인증서 발급과 HTTPS로의 이동 |
| TCP 443 | 전체 | 서비스 |

**열지 않는 것: 5432·6543(Postgres 풀러), 8000(API 게이트웨이), 그 밖의 모든 포트.** Docker는 호스트에 게시한 컨테이너 포트에 대해 자체 패킷 규칙을 쓰므로 서버 안의 방화벽(ufw)이 막아 주지 못할 수 있다. 이 보안 그룹이 실제 경계다.

콘솔: 인스턴스 생성 화면에서 보안 그룹을 새로 만들 수 있다. [출처](https://docs.nhncloud.com/ko/quickstarts/ko/network-setup/) 보안 그룹만 따로 만드는 메뉴 경로는 **미확인**이다.

집 인터넷의 IP가 바뀌면 SSH가 막힌다. 그때는 콘솔에서 22번 규칙의 IP를 고친다.

확인: 규칙이 위 셋뿐이다.

### 2. 인스턴스, 디스크, 플로팅 IP

할 일: Ubuntu LTS 이미지로 인스턴스를 만든다. 타입은 위에서 고른 것, 루트 블록 스토리지는 SSD 80 GB 이상, 보안 그룹은 1단계의 것.

- 키페어: 생성 화면에서 새로 만들거나 내 공개 키를 등록한다. 새로 만들면 개인 키(`.pem`)를 한 번만 내려받을 수 있고 다시 발급되지 않는다. [출처](https://docs.nhncloud.com/ko/Compute/Instance/ko/overview/) 개인 키는 `chmod 600`으로 두고 어디에도 붙여넣지 않는다.
- 플로팅 IP: 없으면 외부에서 접속할 수 없다. 생성 화면의 네트워크 설정에서 켜거나, 만든 뒤 Network > Floating IP에서 연결한다. [출처](https://docs.nhncloud.com/ko/quickstarts/ko/network-setup/)
- 블록 스토리지 종류의 이름과 선택지는 **미확인**이다. SSD를 고른다.

확인: 인스턴스가 실행 중이고 플로팅 IP가 붙어 있다.

### 3. DNS

할 일: 백엔드 도메인의 A 레코드를 플로팅 IP로 둔다. (나)를 골랐으면 웹앱 도메인도 같은 IP로 둔다.

확인: 맥에서 `dig +short api.<도메인>`이 플로팅 IP를 돌려준다. 전파에 시간이 걸릴 수 있다.

### 4. 첫 접속과 서버 보안

할 일:

```sh
ssh -i <키페어>.pem ubuntu@<플로팅 IP>
```

Ubuntu 이미지의 기본 계정은 `ubuntu`로 보인다. NHN Cloud 사용자 가이드의 다른 설치 예시가 `ubuntu@<floating ip>`를 쓰는 것을 검색으로 봤을 뿐이고, 인스턴스 가이드에서 직접 확인하지는 못했다(**미확인**). 접속이 안 되면 콘솔의 인스턴스 접속 안내를 본다.

맥에서 스크립트를 올리고 서버에서 실행한다. 실행 전에 내용을 읽는다.

```sh
scp -i <키페어>.pem deploy/nhn/harden.sh ubuntu@<플로팅 IP>:~
```

```sh
sudo apt-get update && sudo apt-get -y upgrade
sudo ./harden.sh --swap-gb 4
```

스크립트가 하는 일: SSH를 키 전용으로 바꾸고 root 로그인을 막는다(내 계정에 공개 키가 없으면 거부하고 아무것도 바꾸지 않는다), ufw로 22·80·443만 허용한다, 보안 업데이트를 자동으로 받게 한다, 스왑이 없으면 만든다. 여러 번 실행해도 된다.

확인: **지금 세션을 닫지 말고** 새 터미널에서 다시 접속해 본다. 들어가지면 성공이다. `sudo ufw status`에 22·80·443만 보이고 `free -m`에 스왑이 보인다.

### 5. Supabase 설치

할 일: 서버에서 공식 설치 스크립트를 쓴다. 먼저 내려받아 읽는다.

```sh
curl -fsSL https://supabase.link/setup.sh -o setup.sh
less setup.sh
sh setup.sh
```

스크립트는 Docker 설치, 설정 내려받기, 비밀값과 키 생성, 주소 입력을 한다. 묻는 주소에는 6단계의 값을 넣는다. Docker를 새로 설치했으면 로그아웃했다가 다시 들어와야 `docker` 명령이 `sudo` 없이 된다. [출처](https://supabase.com/docs/guides/self-hosting/docker#quick-start-linux)

아직 시작하지 않는다. 6단계를 먼저 한다.

붙여넣지 말 것: `.env` 전체, `sh run.sh secrets`의 출력. 여기에 DB 비밀번호, secret 키, JWT 서명 키, Studio 비밀번호가 모두 들어 있다.

확인: `supabase-project/` 아래에 `docker-compose.yml`과 `.env`가 있다.

### 6. 주소와 HTTPS

할 일: `supabase-project/.env`에서 아래 넷을 확인하고 고친다. [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https)

```sh
SUPABASE_PUBLIC_URL=https://api.<도메인>
API_EXTERNAL_URL=https://api.<도메인>/auth/v1
SITE_URL=https://app.<도메인>
PROXY_DOMAIN=api.<도메인>
```

Caddy 구성을 켜고 시작한다. Caddy가 인증서 발급과 갱신, 웹소켓 업그레이드를 맡는다.

```sh
cd supabase-project
sh run.sh config add caddy
sh run.sh start
```

프록시가 같은 Docker 네트워크에 있으면 게이트웨이의 호스트 포트 바인딩(8000)을 `docker-compose.yml`에서 주석 처리한다. [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https) 풀러의 5432·6543 바인딩은 9단계의 SSH 터널이 쓰므로 남기되, 보안 그룹이 밖에서 막고 있는지 반드시 확인한다. 바인딩을 `127.0.0.1`로만 묶을 수 있는지는 **미확인**이다.

확인:

```sh
docker compose ps
curl -I https://api.<도메인>/auth/v1/
```

컨테이너가 모두 healthy이고, `curl`이 `401`을 돌려주면 Auth까지 HTTPS로 닿은 것이다. [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https) 맥에서 `nc -vz <플로팅 IP> 8000`과 `nc -vz <플로팅 IP> 5432`가 **실패해야** 한다.

인증서가 안 나오면 80·443 규칙, DNS, `PROXY_DOMAIN` 값, `docker logs supabase-caddy`를 본다. Let's Encrypt에는 발급 횟수 제한이 있으니 원인을 고치기 전에 반복해서 재시도하지 않는다. [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https#certificate-not-issued)

### 7. Studio 잠그기

Studio(관리 화면)는 게이트웨이를 통해 HTTP 기본 인증만으로 열린다. Studio를 얻으면 DB 전체를 얻는다. 설치 스크립트가 무작위 `DASHBOARD_PASSWORD`를 만든다. [출처](https://supabase.com/docs/guides/self-hosting/docker#studio-authentication)

할 일: 그 비밀번호를 비밀번호 관리자에 넣는다. Studio 경로를 내 IP에서만 열리게 Caddy에서 제한하는 방법은 **미확인**이다. 확인되기 전에는 Studio를 쓸 때만 SSH 터널로 접근하는 방식을 검토한다.

확인: `https://api.<도메인>/`을 열면 비밀번호를 묻는다.

### 8. 가입 차단과 계정 하나

DTSync의 용량 한도는 가입이 닫혀 있다는 전제로 잡혀 있다. 열려 있으면 누구나 저장소를 채울 수 있다.

할 일:

1. 가입을 끈다. `.env`의 변수 이름은 **미확인**이다. `.env`와 `.env.example`의 Auth 구역에서 가입(signup) 관련 변수를 찾아 끄고 `sh run.sh recreate`로 반영한다.
2. 이메일 확인 없이 로그인되게 한다. `.env`의 `ENABLE_EMAIL_AUTOCONFIRM`. [출처](https://supabase.com/docs/guides/auth/passwords) 메일 서버를 두지 않으므로 필요하다.
3. 계정 하나를 만든다. 방법은 직접 운영에서 **미확인**이다. Studio의 사용자 화면에서 만들 수 있는지 먼저 본다. 로컬 스택에서는 관리자 API(`POST /auth/v1/admin/users`, secret 키)로 만들어졌다. 그 방법을 쓰면 secret 키가 셸 기록에 남지 않게 서버 안에서 `.env`를 읽어 실행한다.

로그인 비밀번호와 앱에서 정할 암호화 문구는 서로 다른 값이어야 한다. 비밀번호는 인증 서버로 전송되는 값이다.

확인: 가입이 막혔는지. `signup_disabled`가 나와야 한다. publishable 키는 공개되어도 되는 값이다.

```sh
curl -s -X POST "https://api.<도메인>/auth/v1/signup" \
  -H "apikey: <publishable key>" -H "Content-Type: application/json" \
  -d '{"email":"nobody@example.test","password":"synthetic-value-0000"}'
```

### 9. 마이그레이션 19개 적용 (맥에서)

DB 포트를 밖으로 열지 않았으므로 SSH 터널로 닿는다. 맥의 다른 Postgres와 겹치지 않게 로컬 포트는 6432를 쓴다.

할 일: 터미널 하나에서 터널을 연다.

```sh
ssh -i <키페어>.pem -N -L 6432:127.0.0.1:5432 ubuntu@<플로팅 IP>
```

직접 운영의 기본 접속은 풀러(Supavisor)의 세션 모드 5432이고, 사용자 이름은 `postgres.<POOLER_TENANT_ID>`다. `POOLER_TENANT_ID`의 기본값은 `your-tenant-id`이며 `.env`에 있다. [출처](https://supabase.com/docs/guides/self-hosting/accessing-postgres)

다른 터미널에서, 저장소 루트에서 실행한다. 비밀번호는 화면과 셸 기록에 남지 않게 입력받는다(zsh 기준).

```sh
read -rs "PGPW?DB password: "; echo
supabase db push --remote="postgres://postgres.<POOLER_TENANT_ID>:${PGPW}@127.0.0.1:6432/postgres" --dry-run
```

`001`~`019` 열아홉 개가 나열되는지, 출력의 대상이 `127.0.0.1:6432`인지 확인한 뒤 `--dry-run`을 빼고 적용한다. 끝나면 `unset PGPW`.

CLI v3의 `db push`는 기본 대상이 로컬이고 원격은 `--remote="<DB_URL>"`로 지정한다. [출처](https://supabase.com/docs/guides/local-development/cli/migrating-to-v3) 이 명령이 직접 운영 인스턴스의 풀러 접속으로 동작하는지는 **미확인**이다. 비밀번호에 특수문자가 있으면 URL 인코딩이 필요하다. 문서는 글자와 숫자만 쓰기를 권한다. [출처](https://supabase.com/docs/guides/self-hosting/docker#setting-database-password)

안 되면 `psql`로 `supabase/migrations/`의 파일을 이름순으로 하나씩 적용한다. 그 경우 CLI의 적용 기록이 남지 않으므로 이후에도 계속 `psql`로 적용한다.

확인: 같은 터널에서 `psql`로 본다.

```sql
\dt public.*
select tablename from pg_publication_tables where pubname = 'supabase_realtime';
select policyname from pg_policies where schemaname = 'realtime' and tablename = 'messages';
select id, public, file_size_limit from storage.buckets;
\dp public.*
```

- 테이블 `items`, `inbox_versions`, `account_keys`, `docs`, `doc_updates`, `doc_versions`, `file_cleanup_tasks`가 있다.
- 게시에 `inbox_versions`, `doc_versions`만 있다. 게시가 없으면 마이그레이션이 조용히 건너뛴다.
- `dtsync_doc_live_read`, `dtsync_doc_live_write` 정책이 있다. 없으면 문서의 실시간 중계가 닫힌 채로 남고 저장 경로만으로 동작한다(직접 운영에서 **미확인**).
- `inbox-files` 버킷이 비공개이고 한도가 20971584다.
- 함수에 `anon` 실행 권한이 남아 있지 않다. 직접 운영의 기본 권한은 설치 시점에 따라 넓을 수 있다. [출처](https://supabase.com/docs/guides/self-hosting/restore-from-platform#step-3-prepare-your-self-hosted-instance)

### 10. 검증: 무엇을 돌릴 수 있고 무엇을 못 돌리는가

- `npm run verify`는 **이 서버를 검증하지 않는다.** 로컬 스택 전용이며 Supabase 주소가 로컬이 아니면 실행을 거부한다(`scripts/verify.sh`). 종단 테스트 설정도 `supabase status`에서 로컬 키를 읽는다. 배포할 커밋이 로컬에서 통과하는지 확인하는 용도로만 쓴다.
- 이 서버를 대상으로 자동 테스트를 돌리는 방법은 지금 없다. 관리자 키로 가상 계정을 만들고 지우는 테스트를 운영 서버에 돌리지 않는다.
- 그래서 이 서버의 검증은 아래를 손으로 한 번씩 하는 것이다. 11단계 뒤에 한다.

| 확인 | 기대 |
|---|---|
| 두 브라우저 프로필로 로그인, 암호화 문구 만들기와 잠금 해제 | 둘 다 인박스가 열린다 |
| 한쪽에서 텍스트 전송 | 다른 쪽에 새로고침 없이 뜬다. "실시간 연결이 끊겨" 안내가 없다 |
| 7 MiB 이상 파일 전송과 다운로드 | 이어 올리기 경로가 프록시를 거쳐 동작한다(**미확인**). 받은 파일이 원본과 같다 |
| 문서를 두 프로필에서 열어 타자와 펜 | 상단에 "실시간"이 뜨고 상대 화면에 바로 보인다. "실시간 연결 중"에 머물면 016 정책이나 비공개 채널 문제다 |
| 삭제 | 상대 화면에서 사라진다 |
| 브라우저 콘솔 | CSP 위반이 없다 |
| 서버의 DB 행 | `select enc_meta from public.items limit 1`이 암호문이다 |

### 11. 웹앱 빌드와 공개

웹 빌드에 들어가는 값은 둘뿐이고 둘 다 공개되어도 된다.

- `VITE_SUPABASE_URL` = `https://api.<도메인>`
- `VITE_SUPABASE_PUBLISHABLE_KEY` = 서버 `.env`의 `SUPABASE_PUBLISHABLE_KEY` [출처](https://supabase.com/docs/guides/self-hosting/docker#where-to-find-your-credentials)

`SUPABASE_SECRET_KEY`와 service role 키는 웹앱·저장소·호스팅 설정 어디에도 넣지 않는다.

(가) Vercel: [배포 절차](DEPLOY.md)의 3단계를 그대로 따르되 위 두 값을 넣는다. 웹앱 도메인을 Vercel 프로젝트에 연결한다.

(나) 같은 서버: 맥에서 두 값을 환경 변수로 주고 `npm run build`를 실행한 뒤 `apps/web/dist/`를 서버로 올리고, `deploy/nhn/Caddyfile.example`의 웹앱 구역을 Supabase의 `volumes/proxy/caddy/Caddyfile`에 합친다. 빌드 결과를 Caddy 컨테이너에 연결하는 방법과 게이트웨이의 서비스 이름은 **미확인**이다.

확인: `https://app.<도메인>`에서 로그인 화면이 뜬다. 개발자 도구 Network에서 문서 응답에 `content-security-policy: frame-ancestors 'none'`과 `strict-transport-security`가 있다. 그다음 10단계의 표를 한다.

### 12. 정리 워커와 스케줄

삭제한 파일의 객체를 지우고, 자동 삭제 수명이 지난 항목을 삭제 처리하는 함수다. 켜기 전에는 삭제한 파일의 암호문이 디스크에 남고(읽기 권한은 닫혀 있다), 수명이 지난 항목은 숨겨지기만 한다.

할 일: [Supabase 직접 운영](SELF_HOSTING.md)의 7절을 따른다. 요약하면 함수 파일을 서버의 `volumes/functions/cleanup-storage/index.ts`에 두고, 32자 이상의 무작위 `CLEANUP_TRIGGER_SECRET`을 `.env.functions`에 넣어 `functions` 서비스에 연결한 뒤 `sh run.sh recreate functions`를 한다. [출처](https://supabase.com/docs/guides/self-hosting/self-hosted-functions)

비밀값은 서버에서 만든다. 화면에 출력하지 않고 파일로만 보낸다.

**미확인이며 손볼 가능성이 높다.**

- 게이트웨이가 함수 호출에 `apikey` 헤더를 요구하는지. DTSync의 스케줄은 `Authorization: Bearer <트리거 비밀값>`만 보낸다. 막히면 호출에 `apikey`(publishable 키)를 더해야 한다.
- 직접 운영 이미지에서 `pg_cron`·`pg_net`·Vault를 켜는 절차. 안 되면 서버의 cron이 주기적으로 함수를 `curl`로 부르게 한다. 그때 비밀값은 root만 읽는 파일에서 읽는다.
- 주기. 자동 삭제의 최소 수명이 10분이라 기본 15분은 길다.

확인: 비밀값 없이 부르면 `401`, 맞는 값으로 부르면 `200`이다. 파일 항목 하나를 지운 뒤 한 번 돌리면 `volumes/storage` 아래의 그 객체가 없어진다.

### 13. 백업

잃으면 복구할 수 없는 것은 Postgres(`./volumes/db/data`), 파일(`./volumes/storage`), Vault 키(`db-config` 볼륨)다. Postgres에는 **감싼 계정 키**가 있다. 이것을 잃으면 남은 암호문을 열 수 없다. [위치의 출처](https://supabase.com/docs/guides/self-hosting/postgres-upgrade-17)

할 일: 스크립트를 서버에 올려 root의 cron에 건다. 실행 전에 내용을 읽는다.

```sh
sudo install -m 700 -D backup.sh /opt/dtsync/backup.sh
sudo /opt/dtsync/backup.sh --project-dir /home/ubuntu/supabase-project --dest /var/backups/dtsync --keep-days 14
```

스크립트는 `docker exec supabase-db pg_dumpall -h localhost -U supabase_admin`으로 덤프하고(문서의 명령), 파일 볼륨을 묶고, Vault 키를 복사해 날짜별 디렉터리에 둔다. 어느 하나라도 실패하면 0이 아닌 값으로 끝나고 그 회차의 결과를 남기지 않는다. 한 번 손으로 돌려 본 뒤 cron에 건다.

```
17 3 * * * /opt/dtsync/backup.sh --project-dir /home/ubuntu/supabase-project --dest /var/backups/dtsync --keep-days 14 >> /var/log/dtsync-backup.log 2>&1
```

**백업을 서버 밖으로 옮긴다.** 같은 디스크의 복사본은 디스크나 인스턴스를 잃으면 함께 사라진다. NHN Cloud Object Storage는 S3 호환 API를 제공하고, S3 API 자격 증명(액세스 키·시크릿 키)을 콘솔에서 발급해 AWS CLI에 `--endpoint-url https://kr1-api-object-storage.nhncloudservice.com`(판교)처럼 엔드포인트를 지정해 쓴다. [출처](https://docs.nhncloud.com/ko/Storage/Object%20Storage/ko/s3-api-guide/) · [자격 증명](https://docs.nhncloud.com/ko/nhncloud/ko/public-api/s3-api-credential/) 업로드 명령과 컨테이너 생성까지의 정확한 절차는 **미확인**이다. 같은 계정·같은 리전의 Object Storage는 계정이 정리되면 함께 사라지므로, 주기적으로 맥에도 한 벌 받는다.

백업은 비밀로 다룬다. 덤프에는 로그인 비밀번호 해시와 세션 토큰이 있다. 항목 내용은 암호문이다. [출처](https://supabase.com/docs/guides/self-hosting/restore-from-platform#step-2-back-up-your-platform-database)

**복구 연습.** 해 보지 않은 백업은 백업이 아니다. 별도의 시험 인스턴스를 만들어 Supabase를 새로 설치하고, 덤프를 넣고, 파일 볼륨을 풀고, 로그인과 암호화 문구로 항목이 열리는지 본다. `pg_dumpall` 결과를 새 직접 운영 인스턴스에 넣는 정확한 명령은 **미확인**이다(문서의 복구 예시는 `supabase db dump`로 만든 파일 기준이다). 연습에서 정한 명령을 이 문서에 적는다.

암호화 문구는 어디에도 백업되지 않는다. 문구를 잊으면 백업이 있어도 내용을 열 수 없다.

### 14. 업데이트

- OS: 보안 업데이트는 자동이다. 재부팅이 필요한 업데이트는 `/var/run/reboot-required`가 생긴다. 재부팅 뒤 `docker compose ps`를 본다.
- Supabase: 구성의 안정 스냅샷이 대략 한 달에 한 번 나오고 `update.sh`가 내 파일에 병합한다. [출처](https://supabase.com/docs/guides/self-hosting/updating) 업데이트 전에 백업을 한 번 돌리고, 끝나면 10단계의 표를 다시 한다.
- DTSync: 새 마이그레이션은 9단계의 방법으로 적용하고 웹앱을 다시 빌드해 올린다. DB와 웹앱을 함께 올려야 하는 변경(함수 시그니처 변경)은 인수인계에 적혀 있다.

### 15. 지켜볼 것

- 디스크: `df -h`. DB·파일·백업이 같은 디스크다. 차면 업로드와 DB 쓰기가 실패한다.
- 메모리와 스왑: `free -m`.
- 컨테이너: `docker compose ps`의 healthy, 재시작 횟수.
- 인증서: `docker logs supabase-caddy`.
- 백업: `/var/log/dtsync-backup.log`의 마지막 줄이 `backup complete`인가.
- 정리 실패: `select object_key, attempts from public.file_cleanup_tasks where attempts > 3`.
- 크레딧 잔액과 만료일(콘솔).

알림은 없다. 달력에 주 1회 확인을 넣는다.

## 되돌리기

**서버만 잠시 내릴 때.** `sh run.sh stop`. 데이터는 `volumes/`와 named volume에 남는다. `docker compose down -v`와 `sh reset.sh`는 쓰지 않는다. 앞의 것은 Vault 키가 있는 볼륨을, 뒤의 것은 DB와 파일 전부를 지운다. [출처](https://supabase.com/docs/guides/self-hosting/postgres-upgrade-17) · [출처](https://supabase.com/docs/guides/self-hosting/docker#uninstalling)

**인스턴스를 없앨 때.** 먼저 백업을 돌려 서버 밖으로 옮기고 복구가 되는 것을 확인한다. 그다음 인스턴스, 블록 스토리지, 플로팅 IP를 지운다. 플로팅 IP와 스토리지는 인스턴스와 따로 과금될 수 있으니 남았는지 콘솔에서 본다(**미확인**).

**Supabase 클라우드로 옮길 때.** 코드는 그대로다.

1. 클라우드 프로젝트를 만들고 [배포 절차](DEPLOY.md)대로 같은 마이그레이션 19개를 적용한다.
2. 데이터를 옮긴다. 방법은 **미확인**이다. 문서에는 클라우드에서 직접 운영으로 가는 절차만 있다. 항목이 적으면 새 프로젝트에서 암호화 문구를 새로 정하고 필요한 것만 다시 보내는 편이 단순하다. 그대로 옮기려면 `account_keys`, `items`, `docs`, `doc_updates`, `auth.users`와 파일 객체가 함께 가야 하고, 계정의 사용자 ID가 같아야 암호문이 열린다(암호문이 사용자 ID에 묶여 있다).
3. 웹 빌드의 두 값을 새 프로젝트의 주소와 publishable 키로 바꿔 다시 빌드한다.
4. 기기마다 다시 로그인한다. 웹앱 주소가 같으면 기기에 남긴 키는 그대로 쓰인다.

## 미확인 목록

이 서버에서 확인할 것을 모았다. 1~7은 [Supabase 직접 운영](SELF_HOSTING.md)의 목록과 같다.

1. 가입을 끄는 `.env` 변수 이름.
2. 계정을 만드는 방법(Studio 또는 관리자 API).
3. `supabase db push --remote="<DB_URL>"`가 풀러를 거쳐 동작하는지.
4. 016의 `realtime.messages` 정책이 만들어지고 비공개 채널이 인증되는지.
5. 6 MiB 초과 파일의 이어 올리기가 프록시를 거쳐 동작하는지.
6. 게이트웨이가 함수 호출에 `apikey`를 요구하는지.
7. `pg_cron`·`pg_net`·Vault를 켜는 절차.
8. NHN Cloud 인스턴스 타입의 정확한 규격과 가격, 리전별 차이.
9. 크레딧의 조건, 적용 대상, 만료일.
10. 루트 블록 스토리지를 나중에 늘릴 수 있는지, 블록 스토리지 종류의 이름.
11. 보안 그룹만 따로 만드는 콘솔 메뉴 경로, Ubuntu 이미지별 기본 계정 이름.
12. imgproxy를 뺄 때 Storage의 의존 설정.
13. 풀러의 호스트 포트를 `127.0.0.1`로만 묶는 방법, Studio 경로를 내 IP로 제한하는 방법.
14. (나)에서 빌드 결과를 Caddy 컨테이너에 연결하는 방법과 게이트웨이의 서비스 이름.
15. Object Storage로 백업을 올리는 정확한 명령.
16. `pg_dumpall` 결과를 새 인스턴스에 복구하는 명령.
17. 직접 운영에서 Supabase 클라우드로 데이터를 옮기는 방법.
18. 인스턴스를 지운 뒤 따로 남아 과금되는 자원.

## 공개 전 점검표

- [ ] 보안 그룹의 들어오는 규칙이 22(내 IP)·80·443뿐이다. 맥에서 8000·5432·6543이 닫혀 있다.
- [ ] SSH가 키로만 되고 root 로그인이 막혀 있다. 개인 키와 `.env`가 저장소·대화·메신저 어디에도 없다.
- [ ] `curl -I https://api.<도메인>/auth/v1/`이 `401`이다. 인증서가 유효하다.
- [ ] 가입 요청이 `signup_disabled`다. 계정이 하나다.
- [ ] 로그인 비밀번호와 암호화 문구가 서로 다르고, 둘 다 비밀번호 관리자에 있다.
- [ ] 마이그레이션 19개가 적용됐고 9단계의 확인 다섯 가지가 맞다.
- [ ] 10단계의 표를 두 브라우저 프로필로 통과했다.
- [ ] 웹앱 응답에 `frame-ancestors 'none'`과 HSTS가 있고 콘솔에 CSP 위반이 없다.
- [ ] 웹 빌드에 publishable 키만 들어 있다.
- [ ] 백업이 한 번 성공했고, 서버 밖에 복사본이 있고, 복구를 해 봤다.
- [ ] Studio 비밀번호가 강하고 관리자에 저장돼 있다.
- [ ] 크레딧 만료일을 달력에 적었다.
- [ ] 정리 워커를 켰거나, 켜지 않았다는 사실과 그 결과(삭제 파일의 암호문이 남는다, 자동 삭제가 숨김에 그친다)를 알고 있다.

[Supabase 직접 운영](SELF_HOSTING.md) · [인프라 교체 안내](BACKEND.md) · [배포 절차](DEPLOY.md) · [데이터·API 계약](CONTRACTS.md)
