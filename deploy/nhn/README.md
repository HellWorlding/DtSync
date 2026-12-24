# NHN Cloud 배포 도구

DTSync의 백엔드(Supabase)를 NHN Cloud의 가상 서버 한 대에서 직접 운영하기 위한 파일이다. 순서와 설명은 [DOCS/NHN.md](../../DOCS/NHN.md)에 있다. 이 디렉터리의 어떤 파일도 실제 서버에서 실행된 적이 없다. 실행 전에 내용을 읽는다.

- `harden.sh` · 서버에서 한 번 실행하는 Ubuntu 기본 보안 설정(SSH 키 전용, 방화벽, 자동 보안 업데이트, 스왑). 여러 번 실행해도 된다.
- `backup.sh` · 서버의 cron이 실행하는 백업(DB 덤프, 파일 볼륨, Vault 키). 결과를 서버 밖으로 옮기는 것은 따로 해야 한다.
- `Caddyfile.example` · 참고용 프록시 설정. Supabase가 제공하는 Caddy 설정에 손으로 합쳐야 하며 그대로 쓰는 파일이 아니다.
