---
status: current
owner: maintainers
last_reviewed: 2026-12-25
---

# 현재 아키텍처

Beluga는 웹 Client와 Node Host가 각각 플러그인을 조립하는 모노레포다. 현재는 저장소 내부의 신뢰된 플러그인을 시작 시 정적으로 선택한다. 설치형 플러그인 플랫폼이나 보안 샌드박스는 아니다. [제품 결정](decisions/0001-independent-plugin-product.md)과 [다음 단계](roadmap.md)는 별도로 관리한다.

## 패키지 경계

- [apps/desktop](../apps/desktop/src-tauri/src/lib.rs): Windows 설치와 창·트레이·로컬 Host 수명. 동봉된 Node로 기존 Host를 시작하고 WebView2에 그 Host의 웹 화면을 연다. [host/](../apps/desktop/host/main.ts)에서 데스크톱 전용 Node 시작과 원격 연결을 담당한다.
- [apps/web](../apps/web/src/main.tsx): Vite/React 시작, ThemeProvider·TooltipProvider·Router, 클라이언트 조립과 React 루트 수명. [App](../apps/web/src/App.tsx)은 `main` 슬롯을 렌더링한다.
- [apps/site](../apps/site/src/pages/index.astro): 설치 경로와 기능을 소개하는 정적 제품 사이트. AstroWind 레이아웃에 공유 Client가 렌더링하는 [완료된 샘플 대화](../apps/site/src/pages/demo.astro)를 삽입한다.
- [apps/cli](../apps/cli/src/main.ts): npm과 Docker가 공유하는 공개 `beluga` 명령과 도움말. CLI 입력을 Host 실행 옵션으로 변환한다. [systemd 어댑터](../apps/cli/src/service.ts)가 사용자 서비스 등록과 리스너 준비 통지를 맡는다.
- [packages/host-server](../packages/host-server/src/index.ts): 공통 Host 제품 조립과 라우팅, 웹 자산과 접근 코드 관리, CLI의 TCP 리스너. CLI의 기본 수신 주소는 loopback이다. Docker 이미지가 명시적으로 `--bind`를 지정하며, [Docker 배포 예시](hosting.md#docker)는 호스트의 loopback 포트만 게시한다. 각 실행 진입점은 리스너 종료 후 Host 플러그인을 해제한다.
- [protocol](../packages/protocol/src/host.ts)은 HTTP 요청·응답과 검증 스키마를 공유한다. React, Node 구현, Cordis에 의존하지 않는다.
- [runtime](../packages/runtime/src/index.ts): 의존성 검증과 서비스·자원 수명. 제품 계약과 엔진을 모른다. [React 슬롯 어댑터](../packages/runtime/src/react.tsx)는 별도 `@workspace/runtime/react` 진입점이다.
- [ui](../packages/ui/components.json): 공식 shadcn 기본 요소, 테마와 재사용 표현 조합. 기능 명령·URL·ConversationClient를 소유하지 않는다.
- [client](../packages/client/package.json)은 브라우저 플러그인과 연결·샘플 조립을 갖는다. Vite가 TS/TSX 소스를 소비한다.
- [host-plugins](../packages/host-plugins/package.json)은 Node로 컴파일되는 Host 플러그인과 공급자 어댑터를 갖는다.

앱이 제품 패키지의 공개 진입점에서 플러그인을 골라 조립한다. 브라우저와 Host는 HTTP로 통신하고 제품 패키지는 protocol과 runtime을 사용할 수 있다. Client는 UI를 추가로 사용한다. 공용 패키지는 제품 구현을 참조하지 않는다. 브라우저 기능은 다른 기능 및 Workbench의 공개 계약과 `hostTransport` 계약만 사용하며 조립 모듈이 전송과 초기 카탈로그를 연결한다. Host 플러그인도 서로 `contract`·`services` 계약과 공유 도구 정책 경계만 참조한다. 패키지 간 import는 선언된 의존성과 공개 진입점을 사용한다. [경계 검사](../scripts/check-boundaries.mjs)는 앱·패키지의 소스, 테스트, 최상위 설정 파일에서 정적 import, 재수출과 문자열 경로의 동적 import를 검사한다. 계산된 모듈 경로와 CSS는 검사 범위 밖이다.

[TypeScript 공용 설정](../packages/typescript-config/base.json)은 NodeNext와 브라우저용 Bundler 설정을 나눈다. [Runtime](../packages/runtime/tsconfig.json)도 공용 설정의 `verbatimModuleSyntax`와 `isolatedModules`를 적용한다. 플러그인 활성화는 Cordis 핸들의 시작 작업을 기다린 뒤 의존 서비스의 확정 상태로 확인한다.

기능 계약은 runtime의 `Services` 인터페이스를 확장한다. HTTP 계약은 protocol에, React를 사용하는 목적지·대화 뷰 계약은 그 기능에 둔다. 같은 실행 이름의 기능도 Host의 `trajectory`·`hostAgentPresets`·`hostModelProviders`와 브라우저의 `trajectoryClient`·`agentPresets`·`modelProviders`처럼 서로 다른 서비스 키를 선언하며, [경계 검사](../scripts/check-boundaries.mjs)가 `Services` 키 충돌을 자동으로 차단한다.

## 실행 그래프와 화면 등록

[웹 조립](../apps/web/src/product.ts)은 샘플 또는 연결 초기화를 선택하고, 연결 모드에서 Providers와 Agent presets를 추가한다. 웹과 사이트는 [공유 진입점](../packages/client/src/bootstrap/product.ts)에서 Workbench, Conversation, Chat, Files, Trajectory를 조립한다. 연결 모드에서는 [전송 플러그인](../packages/client/src/transport/plugin.ts)이 `hostTransport` 수명과 인증 요청을 제공하고, 연결 조립은 초기 대화 카탈로그와 프리셋을 병렬 조회해 서비스에 나눠 준다. 연결 모드의 Trajectory는 `hostTransport`를 직접 소비해 자기 `trajectoryClient`를 제공한다. runtime이 서비스 의존성을 정렬하고, 형제 플러그인은 앱이 선언한 순서로 뷰와 설정을 등록한다.

웹 진입점은 연결 모드에서 로그인 문서에 필요한 코드부터 실행하고, 인증된 앱 진입에서 Workbench와 제품 플러그인을 가져온다. 제품 조립은 실행 모드에 맞는 대화 어댑터만 불러온다. Chat과 Trajectory는 탭을 먼저 등록하고 뷰를 처음 표시할 때 구현을 가져온다. 열린 뷰는 탭을 바꿔도 유지하며, 공통 Composer와 초안은 뷰 로딩 경계 바깥에 둔다. Chat은 답변을 표시할 때 Markdown을, 코드 펜스를 표시할 때 강조 엔진과 지원 언어의 문법을 가져온다.

Chat에 저장된 답변 본문이 있으면 뷰와 Markdown 렌더러를 같은 시점에 요청한다. 두 모듈은 각각 한 요청을 공유하며 준비되면 표시한다. Chat의 모듈 로딩은 React Suspense의 재표시 간격에 의존하지 않는다.

대화 뷰는 전환에 필요한 모듈을 준비하는 함수를 등록할 수 있다. 탭을 활성화하면 준비를 즉시 시작한다. 마우스를 올리거나 키보드로 포커스한 상태가 50 ms 이어져도 준비를 시작하고, 그전에 벗어나면 예약을 취소한다. Trajectory에 직접 진입하면 Chat 탭과 상호작용하기 전까지 Chat 모듈을 요청하지 않는다.

Workbench는 `views`와 `destinations`를 제공하고 `main`을 등록한다. 목적지 registry는 경로·탐색 항목·선택적 sidebar, 문맥 패널과 설정 섹션을 관리한다. Workbench는 전역 `Ctrl/Cmd+,`(Settings), `Ctrl/Cmd+B`(사이드바 토글), `Ctrl/Cmd+Shift+E`(Files 문맥 패널 토글) 단축키를 소유하며, `ViewRegistry` 슬롯(`workbench-overlay`, `settings-general-busy-send`, `settings-general-default-permission`, `settings-general-notifications`)으로 기능 오버레이와 일반 설정 컨트롤을 역방향 의존성 없이 합성한다. Conversation은 Chats 목적지·sidebar와 [Command Palette](../packages/client/src/features/conversation/shell/command-palette.tsx)(`Ctrl/Cmd+K`, 새 세션 `Ctrl/Cmd+Shift+O`·`Ctrl+N`, 안전 중단 `Esc` 2회, 활성 유휴 세션의 `Compact conversation`·`Branch conversation`) 및 일반 설정 슬롯을 등록하고 `conversationViews`를 제공한다. Chat과 Trajectory는 각각 자기 뷰를 등록한다. Files는 문맥 패널을 등록하며, 연결 모드에서는 `conversation`·`workspaces`·`hostTransport`를 소비해 [연결 Files·Git Diff 패널](../packages/client/src/features/files/connected-panel.tsx)을 제공하고 `@pierre/diffs/react` 뷰어는 패널에서 파일/Diff를 열 때만 지연 로드한다. 연결 모드의 Providers와 Agent presets는 각각 자기 설정 섹션을 등록한다.

sidebar는 component와 description을 함께 등록하며 제목은 목적지 label을 사용한다. 문맥 패널도 label·description을 등록한다. Workbench는 이 정보를 화면과 모달의 접근 가능한 이름·설명에 사용하고 Chats·Files의 문구를 직접 소유하지 않는다. 기능 간 연결은 기능의 `contract.ts`에 선언한 서비스와 Workbench의 레이아웃 훅을 통해 이루어진다.

전역 Settings는 섹션 선택과 표현을 관리하며, 프리셋과 모델 공급자 상태·명령은 각각 해당 기능에 있다. 섹션은 같은 우선순위에서 등록 순서를 따르며, 기능은 필요한 경우 탐색의 우선순위를 등록할 수 있다. 브라우저는 연결 여부를 HTML의 모드 표시로 구분하고, 연결 모드에서 인증 방문 확인 후 제품을 조립한다.

[Host 조립](../packages/host-server/src/product.ts)은 [HTTP 라우터 플러그인](../packages/host-plugins/src/http/host.ts)과 상태 라우트를 기본으로 두고, 연결 설정이 있을 때 인증·인증 라우트 래퍼(`apiRoutes`), Workspace, Trajectory, 모델 공급자, 에이전트 기능 플러그인, Agent presets와 Flue 하네스를 추가한다. 각 Host 플러그인은 자기 API 라우트를 `httpRoutes` 또는 `apiRoutes`에 등록하고 종료 시 해제한다. Workspace는 인증된 폴더 API와 소비자별 계약을 제공한다. 하네스는 세션 실행과 대화 API, 도구 플러그인은 세션의 경로·프리셋 기능·권한 조회, Trajectory는 세션 존재 조회를 사용한다. 필요한 서비스가 빠지면 시작을 거부한다. `/api/status`는 Host 가용성만 보고한다.

[카탈로그 모듈](../packages/host-plugins/src/workspace/catalog.ts)이 파일 경로, 현재 스키마 초기화(기존 DB의 `workspaces.archived_at`, `sessions.pinned_at`, `sessions.archived_at` 컬럼 자동 마이그레이션 포함), 세션의 모델·Effort·고정·보관 상태와 `model_preferences` JSON의 기본 모델·기본 실행 권한(`defaultAccessMode`) 저장을 소유한다. Host는 플러그인 수명 동안 연결을 유지한다. 기본값 변경은 새 대화에 적용되며 저장된 세션 설정은 세션의 명령으로 바꾼다.

[모델 공급자 플러그인](../packages/host-plugins/src/model-providers/host.ts)은 공급자 연결 수명과 `/api/providers` 라우트를 소유하고 [공급자 계약](../packages/host-plugins/src/model-providers/contract.ts)을 통해 Flue 공급자 등록과 Trajectory 모델 컨텍스트 조회를 연결한다.

두 runtime은 HTTP로 연결한다. Host는 인증 전 대화 경로를 로그인으로 보내고, 대화·카탈로그 API도 인증으로 보호한다. 공개 경로는 로그인 문서와 그에 필요한 빌드 자산, 상태·인증 API로 한정된다. 샘플 개발 서버는 별도 진입점이다.

[Host 웹 자산 제공](../packages/host-server/src/web.ts)은 정적 JS·CSS·SVG에 요청 헤더에 따른 압축을 적용한다. 내용 해시가 포함된 자산에는 장기 캐시를 적용하고, HTML은 저장하지 않도록 응답한다.

[접속 코드 플러그인](../packages/host-plugins/src/auth/host.ts)은 Host 데이터 폴더의 auth.sqlite에 세션 토큰 해시·만료 시각·접속 코드 리비전을 저장하고 HttpOnly, SameSite Strict 쿠키를 발급한다. HTTPS에서는 Secure를 붙인다. 로그인과 인증된 사이트 진입 시 만료 시각을 그 시점으로부터 24시간 뒤로 설정하고, 스트림·이력 조회는 만료를 연장하지 않는다. 로컬 운영 명령이 무작위 코드를 발급하고 데이터 폴더에는 salt와 해시만 기록한다. 같은 데이터 폴더와 사이트 주소로 Host를 재시작하면 기존 세션이 이어진다. 로그아웃, 만료, 접속 코드 교체 시 세션은 무효화된다. 모델 인증은 [공급자 어댑터](../packages/host-plugins/src/model-providers/adapter.ts)가 별도로 소유한다.

독립 Host의 수신 주소와 사용자가 여는 사이트 주소는 별도로 설정한다. HTTP와 HTTPS 모두 설정한 사이트 주소로 로그인과 변경 요청의 Origin을 검사한다. TLS 종료와 네트워크 접근 범위는 배포 환경이 관리한다. [Host 운영](hosting.md#access-the-host)

## Windows 데스크톱 수명

데스크톱은 Tauri 2와 WebView2로 창과 트레이를 관리한다. 설치본에는 공식 Node 24, Host의 운영 의존성([패키징 스크립트](../apps/desktop/scripts/prepare-windows.mjs)에서 Host 진입점 `main.js`와 `web_fetch`용 `extract-worker.js`·`extract-html.js`를 Vite/Rolldown `minify: false` 표준 코드 스플리팅으로 번들링해 지연 로드 공급자 SDK를 별도 청크로 분리하고, `@earendil-works/pi-coding-agent`도 별도 단일 지연 ESM 파일로 번들링해 첫 도구 실행 시 수백 개 낱개 파일 스캔을 없애며, 이미 번들된 `node_modules` 코드는 제거하되 외부 WASM 패키지와 모든 라이선스·고지 파일은 보존), 웹 자산이 함께 들어간다. 앱 시작 시 네이티브 셸은 [Host 시작 경로](../apps/desktop/host/desktop.ts) 스레드를 먼저 띄우고, 동시에 숨김 상태(`visible: false`)·OS 테마 배경색(`#ffffff`/`#0a0a0a`)의 `about:blank` 메인 창을 병렬 초기화해 창 크기·위치·최대화 상태(`tauri-plugin-window-state`, `VISIBLE` 플래그·오류 대화상자 제외)를 조용히 복원한다. Host가 임의의 루프백 포트에서 준비 신호와 로컬 세션을 전용 파이프로 돌려주면, 네이티브 셸이 탐색 허용 origin을 갱신하고 WebView2에 HttpOnly 세션 쿠키를 넣은 뒤 로컬 Host 주소로 바로 이동하며 창을 표시한다. 데스크톱 웹 응답([web.ts](../packages/host-server/src/web.ts))은 주요 JS 청크의 `<link rel="modulepreload">`를 주입하고, 클라이언트는 불필요한 인증 방문 왕복을 생략하며 입력·선택·커스텀 컨텍스트 메뉴 외의 기본 브라우저 우클릭 메뉴를 억제한다. 네이티브 셸은 `on_document_title_changed`로 OS 타이틀바 제목을 `document.title`과 동기화하고, 외부 `http`/`https` 링크는 웹 화면에 Tauri JS 권한(`capabilities: []`)을 열지 않은 채 Rust 측 `tauri-plugin-opener`로 기본 브라우저에서 연다. 또한 Windows 기동 시 프로세스 AUMID(`io.github.nbsp1221.beluga`)와 `HKCU\Software\Classes\AppUserModelId` 메타데이터를 등록해 NSIS 설치본과 포터블 `.exe` 모두에서 Rust 전용 `tauri-plugin-notification`으로 네이티브 완료·실패 알림을 표시한다. 알림 설정은 임의 포트와 무관하게 로컬 Host의 `desktop-notifications.json`에 저장한다. 최초 조회 중 발생한 완료는 설정이 확인된 뒤 판정한다. 파일이 없으면 기본값을 사용하고, 손상됐거나 읽기 실패 시 알림을 보류하고 사용자가 모드를 다시 선택할 수 있게 한다. 일반 클라이언트 UI 선호도(`theme`, `beluga:busy-send-behavior`, `beluga.trajectory.duration`, `beluga:last-workspace` 및 원격 호스트별 마지막 워크스페이스 최대 32개 LRU)도 임의 포트 변경에 초기화되지 않도록 로컬 Host의 `GET/PATCH /api/desktop/preferences`(`desktop-preferences.json`, `0600` 원자적 쓰기, 화이트리스트 스키마 검증)로 영속화하며, 웹 부트스트랩([desktop-preferences.ts](../apps/web/src/desktop/desktop-preferences.ts))이 렌더 전에 [browser-storage.ts](../packages/ui/src/lib/browser-storage.ts) 어댑터를 수화하고 연속 쓰기를 직렬 병합한다. 세션·워크스페이스별 미전송 텍스트 초안도 별도 `GET/PATCH /api/desktop/drafts`(`desktop-drafts.json`, `0600` 원자적 쓰기, 최대 50개 LRU·항목당 최대 32 KiB, 로컬/원격 호스트 식별자별 키 격리)로 분리 영속화하며 [desktop-drafts.ts](../apps/web/src/desktop/desktop-drafts.ts)가 부트스트랩 시 병렬 수화하고 `pagehide`/종료 시 `keepalive` 청크로 플러시한다. 첫 Activity 서버 스냅샷은 비교 기준으로만 사용한다. 알림은 WebView2가 인증된 `POST /api/desktop/notify` → Host→Tauri stdout 제어 파이프로 전달하며, 활성 토스트 클릭 시 Rust `on_action`이 창을 복원·포커스하고 Host stdin → `GET /api/desktop/events` SSE로 대상 호스트·세션 경로를 연다. [데스크톱 인증 플러그인](../packages/host-plugins/src/auth/desktop.ts)은 해당 Host 프로세스가 발급한 세션과 정확한 요청 Origin을 검사한다.

창을 닫으면 창 위치를 저장한 뒤 화면과 Host를 트레이에 유지한다. 트레이의 **Exit**는 창 상태를 저장하고 모든 창과 트레이 아이콘을 즉시 숨긴 뒤 백그라운드에서 새 요청 차단·진행 중 변경 정리·Flue 실행 취소 기록·SSH 터널 종료를 수행한다. Windows Job Object가 앱이 시작한 Node와 그 자식 프로세스의 수명을 제한한다. 강제 종료로 취소를 기록하지 못한 경우 Flue의 기존 복구 규칙이 적용된다. 독립 실행 Host는 이 수명에 포함되지 않는다.

기존 React **Settings → Connections**에서 HTTP/HTTPS Host 또는 OpenSSH 원격 호스트를 연결한다. 화면과 설정은 하나의 로컬 WebView2에 남고, [데스크톱 Host의 연결 어댑터](../apps/desktop/host/desktop-connections.ts)가 여러 원격 Host를 ID별로 동시 유지하며 제품 API·Flue 스트림·허용된 바이너리 첨부 다운로드(`image/png`, `image/jpeg`, `image/webp`, `image/gif`, `application/pdf`)를 전달한다. 각 연결의 요청 경로·`transportOrigin`/`remoteOrigin`·인증 값은 해당 Host에만 결합된다. SSH 연결은 `~/.ssh/config`의 구체 호스트 별칭(`Include` 포함, 와일드카드 제외)을 읽기 전용으로 탐색하고, 시스템 OpenSSH(`shell: false`, `--` 종결자, 호스트 키 검증 유지)로 원격 POSIX `sh -s` 부트스트랩(`PATH`·`mise`·`nvm`·`fnm`·`volta`의 Node 24+ 탐색, 미설치 시 사용자 동의 후 `~/.local/share/beluga/cli` 격리 설치, 실행 중 서버 재시작 금지, `beluga.service`의 `BELUGA_BIND`·`BELUGA_ORIGIN` 반영, `beluga auth ssh-session` 무복사 24시간 세션 발급)과 로컬 루프백 포트 포워딩(`-N -T -L`)을 수행한다. WebView2의 HttpOnly 쿠키에는 `Server URL` 원격 세션 값만 저장한다. [저장 연결 저장소](../apps/desktop/host/saved-connections.ts)는 성공한 SSH 연결의 메타데이터(`host`, `remotePort`, `lastConnectedAt`)만 데이터 폴더의 `desktop-connections.json`(`0600`, 원자적 쓰기)에 기록하고 토큰·쿠키·액세스 코드·개인키 경로는 절대 저장하지 않는다. 앱 시작 시 데스크톱 Host는 저장된 SSH 항목을 `connecting` 상태로 등록해 초기 부팅을 지연시키지 않고 백그라운드에서 1회 비대화형(`allowInstall: false`, 15초 타임아웃) 자동 재연결을 시도하며, 호스트·포트·설치 권한이 같은 요청은 진행 상황과 SSH 작업을 공유한다. 호출별 기한과 취소는 독립적이며 마지막 호출자가 떠나거나 연결을 해제하면 작업을 중단한다. 설치 권한이 다른 요청은 기존 작업이 끝난 뒤 연결을 재사용하거나 자체 권한으로 실행한다. 추가 요청은 인증과 터널 검증까지 같은 SSE에서 진행하고 연결 요약만 반환한다. 명시적 연결 해제(`DELETE /:id`)는 저장 목록에서 제거한 뒤 연결을 닫는다. 저장 실패 시 오류를 반환하고 재시도를 허용한다. 클라이언트는 연결별로 재연결·해제와 런타임 초기화 작업을 각 화면에서 공유하며 초기화 실패 후 명시적 재시도까지 기다린다. 재시도 시 URL은 기존 세션을 사용하고 SSH는 Host가 터널 상태를 확인한 뒤 필요할 때만 다시 연결한다. 연결 변경보다 앞서 시작한 목록 요청의 응답은 폐기한다. [데스크톱 제품 조립](../apps/web/src/desktop/desktop-product.tsx)은 로컬과 여러 원격 런타임을 동시에 보관해 0ms 전환·백그라운드 활동 관찰·오프라인 호스트 원클릭 재연결(`POST /:id/reconnect`)·호스트 전환을 방해하지 않는 조용한 백그라운드 런타임 마운트를 지원한다. 앱에서 로컬로 돌아오거나 연결을 해제·종료해도 원격 Host의 작업은 계속된다.

## 플러그인과 등록 수명

플러그인은 `id`, 필요한 `requires`, 제공할 `provides`, 비동기 가능한 `setup`을 선언한다. setup에 전달되는 `PluginContext.get`은 선언한 의존성/자기 서비스만 읽고, `provide`는 선언한 서비스를 등록한다. 앱 조립용 `Runtime.get`은 그 선언 검사 대신 서비스 가용성과 종료 여부를 확인한다. 모든 제공 선언은 setup 종료 전에 실제 등록돼야 한다.

runtime은 setup 전 중복 ID·중복 제공자·누락 의존성·순환을 거부한다. 자원을 얻는 즉시 `onDispose`에 해제를 등록한다. 시작 실패는 등록된 자원을 정리하며, 종료는 소비자를 제공자보다 먼저 해제하고 비동기 cleanup을 기다린다. 반복 호출은 같은 종료 작업으로 처리한다. Cordis 버전은 [manifest](../packages/runtime/package.json)에 고정돼 있으므로 업그레이드 시 이 계약을 재검증한다.

화면 등록 역시 remover를 반환하고 해당 플러그인이 해제를 소유한다. [목적지](../packages/client/src/workbench/destinations.ts)는 중복 ID/경로, 패널과 설정 섹션은 중복 ID, [대화 뷰](../packages/client/src/features/conversation/view-registry.ts)는 중복 ID를 거부한다. 오래된 remover가 후속 등록을 지우지 않도록 등록 객체를 구분한다. HMR은 React 루트를 unmount한 뒤 product를 dispose한다.

대화 뷰는 Session을 받아 표시하고 composer 노출 여부를 선언한다. 선택은 URL의 `view` 파라미터이며 미등록 값이면 Chat, Chat도 없으면 첫 등록 뷰로 fallback한다. Conversation이 헤더·탭·Composer 수명을 소유한다. 기능 뷰가 Workbench 배치를 직접 변경하지 않는다.

## 데이터와 상태 소유권

[ConversationClient](../packages/client/src/features/conversation/contract.ts)는 snapshot/subscribe를 갖는 클라이언트 투영 계약이다. 세션·초안·전송과 스토어 소유 Single-Flight 수동 압축(`compactSession`)·비파괴 분기(`branchSession`)를 소유한다. 미전송 텍스트 초안은 [draft-store.ts](../packages/client/src/features/conversation/data/draft-store.ts)가 UUIDv5 해시 호스트 스코프 아래 저장 세션별 키(`session:<id>`)와 단일 새 대화 스크래치패드 키(`draft`)로 최대 50개 LRU·항목당 UTF-8 32 KiB 한도 내에서 300ms 디바운스 영속화(웹 `localStorage` `beluga:drafts:v1`, 데스크톱 `desktop-drafts.json` 및 `pagehide` 단일 60 KiB 이하 `keepalive` 플러시)한다. 앱 기동 시 초기 새 대화 초안만 `draft`를 복원하고, 이후 `createSession`으로 여는 새 대화는 항상 빈 입력창으로 시작하며, 새 대화의 워크스페이스 전환은 작성 중인 텍스트·첨부를 그대로 유지하고 저장소를 덮어쓰지 않는다. 새 대화 `201` 커밋 시 해당 텍스트 소유권을 `session:<id>`로 전환하고 자신이 현재 `draft` 작성자일 때만 `draft`를 비운다. 전송 수락·입력 비움·세션 삭제 시 즉시 제거한다(첨부와 `blob:` URL은 영속화하지 않는다). Workspace, Agent presets, Model providers는 각자 목록과 명령을 제공한다. 공급자 설정과 Chat 모델 선택기는 같은 스냅샷을 읽고, 공급자 변경이 끝나면 변경 전에 시작한 조회는 그 스냅샷을 덮지 못한다. Conversation은 새 세션을 처음 저장할 때 이 서비스에서 선택한 프리셋 버전과 기본 모델을 읽는다. [연결 어댑터](../packages/client/src/bootstrap/connected.ts)는 활성 세션의 Flue 관찰을 화면 메시지로 변환하고, 세션 전환 시 구독을 닫는다. 전송 응답을 받기 전에 연결이 끊긴 경우 같은 입력의 재시도에는 같은 제출 키를 사용한다.

[Host의 대화 상태](../packages/host-plugins/src/harness/activity.ts)는 Flue 실행·종료 이벤트를 받아 실행 중인 제출과 최근 실패 제출(`lastFailure`, 메모리 한정)을 관리하고 마지막 활동 시각과 읽지 않은 최신 성공 제출을 카탈로그에 저장한다. Chats는 인증된 SSE 연결 하나에서 활성 작업·미확인 완료·최근 `Idle`의 최초 상태와 갱신을 받는다. 활성 Chat에 표시된 제출 ID를 확인하면 Host는 같은 ID의 미확인 표시만 지운다. 작업 시각은 Flue 실행·종료 이벤트에서만 갱신하고 새로고침이나 Host 재시작에도 보존한다. [DSH의 상태 스트림](https://github.com/deepseek-ai/deepseek-harness/blob/d98f5d68519215da48f3002da2cb9c9d2068d81d/packages/client/ui-session-status/src/index.ts#L84-L104) · [Herdr의 스냅샷과 이벤트 구독](https://github.com/herdrdev/herdr-app/blob/317e673f1f1568b876cbaa0b41dabeb9153ecbea/src/hc.rs#L484-L495)

다른 창에서 만든 대화의 활동이 도착하면 연결 클라이언트는 기존 카탈로그를 한 번에 하나씩 조회하고 빠진 대화와 워크스페이스를 합친다. 이미 열린 대화의 메시지와 작성 중인 초안은 유지한다.

새 대화의 워크스페이스는 현재 화면에서 지정한 폴더를 우선한다. 지정이 없으면 브라우저에 기억한 마지막 선택, 가장 최근에 생성된 저장 세션의 폴더, 가장 최근에 등록된 폴더 순으로 고른다. 기억한 폴더가 현재 Host 목록에 있을 때만 사용하며, 저장 위치는 브라우저별 로컬 환경설정이다.

[Workspace Host](../packages/host-plugins/src/workspace/host.ts)는 로그인한 사용자에게 Host 홈에서 시작하는 폴더 탐색과 절대 경로 입력, 등록된 워크스페이스의 파일·폴더 멘션 탐색(`GET /api/workspaces/:id/files`), 읽기 전용 Git 변경 목록·파일 Diff 조회(`GET /api/workspaces/:id/changes`, `GET /api/workspaces/:id/diff`), 그리고 워크스페이스 파일 읽기(`GET /api/workspaces/:id/file`)를 제공한다. [파일 탐색 모듈](../packages/host-plugins/src/workspace/files.ts)은 `git ls-files`를 우선 사용하고 비-Git 환경에서는 `ignore` 라이브러리 기반 BFS 탐색으로 폴백하며, 5초 TTL `LRUCache`와 `fuzzysort`로 퍼지 랭킹을 계산한다. [Git Diff 모듈](../packages/host-plugins/src/workspace/git-diff.ts)은 `execFile('git', ...)`(`shell: false`, `GIT_TERMINAL_PROMPT=0`, `-c core.quotepath=false`, `--` pathspec 종결자)로 `HEAD` 대비 통합 변경(Modified/Staged/Untracked/Deleted/Renamed, 미커밋 unborn HEAD 포함, 비-Git 폴더는 빈 상태 반환)과 파일별 Unified Diff를 제공하고, [파일 읽기 모듈](../packages/host-plugins/src/workspace/file-content.ts)은 `.git` 내부·경로 탈출·`realpath` 심볼릭 링크 탈출을 차단하며 512 KiB 상한과 NUL 바이트 바이너리 판별을 강제한다. 별도 허용 목록은 두지 않는다. 목록은 하위 폴더만 반환하며 링크는 입력 경로로 검증할 수 있다. Host에서 확인 가능한 기존 디렉터리를 정규 경로로 등록한다. 동일 경로는 같은 ID를 반환하고 이름이 같아도 경로가 다르면 별개다. 카탈로그는 실제 폴더 경로를 필수로 저장한다. 새 대화에서 폴더를 고르기 전 상태는 웹 초안에만 존재한다. 연결된 폴더가 사라지거나 다른 경로로 바뀌면 새 세션 생성을 거절하고 이력은 보존한다.

[하네스 Host](../packages/host-plugins/src/harness/host.ts)는 카탈로그로 세션을 확인하고, Flue SQLite에 대화와 제출 기록·첨부 바이트를 저장한다. 세션 제목은 첫 입력이 수락될 때까지 NULL이며 화면에서 기본 문구를 표시하고, 텍스트 없이 첨부만 보낸 첫 입력은 첫 첨부 파일명(또는 유형 기본 문구)을 제목으로 사용한다. 세션·워크스페이스 수명 주기 API(`PATCH /api/conversations/:id`로 이름 변경·고정·보관·복원, `DELETE /api/conversations/:id`로 실행 중이 아닌 보관 세션의 카탈로그 원자 삭제 + `deleted_sessions` 대기 톰스톤 기록 후 세션별 경량 `trajectory_input_ref (hash, session_id)` 인덱스 기반 고아 입력 정리 및 완료 표시, `PUT /api/conversations/:id/unread`로 수동 안 읽음 표시, `POST /api/conversations/:id/compact`로 유휴 활성 세션의 수동 컨텍스트 압축, `POST /api/conversations/:id/branch`로 [branch.ts](../packages/host-plugins/src/harness/branch.ts)를 통한 대화 전체·특정 턴까지(`upToSubmissionId`)·특정 사용자 턴 직전(`beforeSubmissionId`) 비파괴 분기 및 첨부 바이트 복제, `DELETE /api/workspaces/:id`로 디스크 파일을 건드리지 않는 워크스페이스 소프트 제거 및 소속 세션 보관)도 함께 소유한다. 분기된 새 세션은 원본 대화와 워크스페이스 디스크 파일을 수정하지 않으며, 요청 진입 시 동기 고정한 `min(원본 세션 권한, Host defaultAccessMode)` 상한에서 하향 재검증만 허용해 처리 중 권한 상승을 방지하고, 미완료·합류(joined) 턴 경계에서의 불완전한 분기는 `409`로 거부한다. 기존 Trajectory v1/v2 DB는 기동 시 차단 없이 v3 경량 인덱스로 전환하고 첫 세션 삭제 시 1회 지연 백필한다. 영구 삭제된 세션 ID의 `POST /api/conversations` 재사용은 Host 재시작 후나 동시 삭제 경합에서도 `409`로 거부하며, Catalog 삭제 실패 시에는 Trajectory를 건드리지 않고, Trajectory 정리 실패 시에는 `deleted_sessions` 대기 항목을 남기고 명시적 500 JSON 오류를 반환해 동일 `DELETE` 재시도나 Host 재기동 시 자동 완료한다(클라이언트는 `DELETE` 실패 시 권위 카탈로그 `GET`으로 재동기화하며, 하위 Flue 이벤트 로그는 append-only 계약을 유지한다). 영구 삭제되어 카탈로그에서 사라진 세션은 해당 세션에 종속된 미전송 로컬 답장과 미리보기 첨부(`blob:` URL)를 함께 정리하며, 독립 새 초안과 살아 있는 다른 대화의 미전송 입력은 그대로 유지한다. `GET /api/conversations` 단일 카탈로그가 활성·보관 세션 요약과 SQLite 생성 순번(`createdOrder`)을 함께 반환한다. 보관된 세션 복원 시 제거된 부모 워크스페이스도 함께 복원해 고아 세션을 방지하며, 같은 폴더를 다시 추가하면 워크스페이스가 복원된다. 실행 중이거나 메시지 접수(admission) 중인 세션의 보관·영구 삭제·워크스페이스 제거, 활성 세션의 직접 영구 삭제, 보관된 세션으로의 메시지 전송·안 읽음 전환은 모두 `409`로 거부하고, 워크스페이스 제거 시 클라이언트의 미전송 초안은 삭제하지 않고 폴더 연결만 해제한다. 연결 Host는 플러그인을 시작하기 전에 프로세스 소유권을 획득한다. 이 경계는 Trajectory의 시작 복구와 Flue의 프로세스 전역 공급자 등록을 함께 보호한다. 종료 시 런타임과 공급자를 정리한 뒤 소유권을 반환한다. 워크스페이스 등록은 세션의 소속을 정한다.

사용자 메시지는 텍스트와 함께 최대 5개(파일당 10 MiB, 요청 본문 최대 32 MiB)의 이미지(`image/png`, `image/jpeg`, `image/webp`, `image/gif`)와 PDF(`application/pdf`) 첨부를 지원한다. [첨부 검증 모듈](../packages/host-plugins/src/harness/attachments.ts)이 전송 시 MIME과 디코딩된 바이트의 매직 바이트 시그니처를 검증해 위조·스크립트 실행 가능 형식을 차단한다. Flue의 `AttachmentStore`가 첨부를 영속 저장하고 인증된 `GET /api/conversations/:id/attachments/:attachmentId` 라우트(`X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`)로 서빙하며, 모델 입력 관찰(`turn_request`)에서는 원본 base64를 `IMAGE_DATA_OMITTED`로 치환해 Trajectory 저장소가 비대해지지 않게 유지한다. 클라이언트 초안 첨부는 [ConversationClient](../packages/client/src/features/conversation/contract.ts)의 `Session.draftAttachments`가 소유하므로 세션 전환·탭 전환·모바일 목록 왕복 동안 초안 텍스트와 함께 유지되고, 전송 완료·제거·클라이언트 종료 시 미리보기 Object URL을 해제한다. 샘플 모드 선택은 실행 설정과 별개다.

### 에이전트 프리셋과 실행

**Agent preset(에이전트 프리셋)**은 여러 세션에서 재사용하는 이름, 설명, 지침, 기능 ID 목록이다. [프리셋 Host 플러그인](../packages/host-plugins/src/agent-presets/host.ts)은 [배포 선언](../packages/host-server/src/initial-agent-preset.json)의 **Standard**를 카탈로그 초기화에서 한 번 등록하고 그 ID를 새 대화의 기본 선택으로 저장한다. 등록과 기본 선택은 한 트랜잭션에 들어간다. [프리셋 카탈로그](../packages/host-plugins/src/workspace/preset-catalog.ts)의 SQLite가 이후 정의·버전·기본 선택을 소유한다. 기본 제공 프리셋도 웹과 개발자 도구가 공유하는 [인증 API](development.md#agent-presets-api)로 편집한다. 저장 시 새 버전을 추가하고 기존 버전을 보존한다. 새 초안과 프리셋을 생략한 API 요청은 Host의 기본 선택을 사용한다. 기본 선택이 없으면 프리셋을 지정한다.

**세션**은 프리셋 ID·버전과 워크스페이스를 연결한다. 첫 전송 또는 API 생성에서 버전을 고정하고 재시작 후에도 그 버전을 사용한다. **에이전트**는 이 세션에서 실행되는 Flue 인스턴스다. 모델·Effort는 프리셋과 별개인 세션 설정이다. Host가 제공하는 모델과 Pi 카탈로그가 보고한 Effort로 제한한다. 새 대화는 첫 전송에서 저장하고, 진행 중인 대화는 `PUT /api/conversations/:id/run-settings`로 변경해 다음 전송부터 반영한다. [Flue의 제출 단위 설정](https://flueframework.com/docs/guide/models/)을 사용한다.

[Host 제공자 어댑터](../packages/host-plugins/src/model-providers/adapter.ts)는 인증된 `/api/providers`에서 연결을 관리한다. 연결 설정과 새 대화의 기본 모델은 SQLite에 저장하며, 호환 API 키는 Host 데이터 디렉터리의 별도 파일에 저장한다. 세션은 연결 ID가 포함된 모델 ID를 보존한다. Pi와 Flue는 같은 제공자 객체를 사용한다. 연결 해제 후에는 모델이 선택기에서 빠지고 새 요청이 거부된다. 이미 시작된 요청은 완료될 수 있다. Codex 연결을 다시 켜면 같은 ID를 사용한다. 삭제한 호환 연결을 새로 추가하면 새 ID를 사용하므로 해당 모델을 쓰던 대화에서 다시 선택해야 한다.

[MCP Host 플러그인](../packages/host-plugins/src/mcp/host.ts)은 인증된 `/api/mcp-servers`에서 로컬 `stdio`와 원격 `streamable-http` MCP 서버 연결을 관리한다. 공식 `@modelcontextprotocol/client`에 프로토콜 협상·도구 목록 페이지네이션·호출·`listChanged` 알림 수신을 위임하되 도구 목록 갱신은 연결 세대별 단일 직렬 큐로 병합해 역전을 막는다. 서버 설정은 SQLite에, 환경변수·HTTP 헤더 비밀값은 UUID 기반 버전 파일 `mcp-credentials/<credentialsId>.json`(`0o700`/`0o600`, Copy-on-Write 교체)에 분리 저장해 대소문자 구분이 없는 파일시스템 충돌과 중단된 갱신의 엔드포인트/비밀값 불일치를 차단하며, 저장된 비밀 파일을 읽을 수 없으면 fail-closed 오류로 전환하고 클라이언트 응답에는 키 이름(`envKeys`/`headerKeys`)만 노출하며 오류 진단에서는 비어 있지 않은 모든 비밀값을 `[redacted]`로 치환한다. `stdio` 자식 프로세스는 비밀값이 Host 로그나 SSH 진단으로 유출되지 않도록 `stderr: 'ignore'`로 기동하고 기본 환경에서 민감 키 패턴과 `BELUGA_*`를 제거한 뒤 명시 `env`만 덮어써 실행하며, 서버별 직렬화 큐(Single-Flight)로 연결·수정·토글·재연결·삭제 경합을 막고 시작 중 취소 시 프로브 트랜스포트를 즉시 닫아 2차 프로세스 기동을 차단하며, 종료·비활성화 시 Stateful Streamable HTTP 세션 종료(`terminateSession`)와 모든 트랜스포트·자식 프로세스를 정리한다. [MCP 도구 기능 플러그인](../packages/host-plugins/src/mcp/capability.ts)(`mcp.tools`, `access: 'shell'`)은 연결 세대(`generation`)가 고정된 도구 스냅샷을 동기적으로 읽어 `mcp__<serverName>__<rawName>`(`__` 모호성·길이·문자 초과 시 결정적 SHA-256 접미사, wire 호출은 원문 이름)으로 Flue에 등록하며, 서버 교체 시 이전 세대 도구 호출을 거부하고 `Full access` 대화에서만 실행을 허용하며 `isError`와 SDK 오류도 가시적 오류로 전파하고 성공·오류 출력 모두 64 KiB로 제한한다. `/api/mcp-servers`는 `productRoutes`에 등록되어 데스크톱 원격 URL/SSH 프록시에서도 동일하게 전달된다.

**제품 플러그인**은 Host나 웹의 시작 시점에 서비스와 자원 수명을 연결한다. 프리셋에서 고르는 **에이전트 기능**은 제품 플러그인이 제공하는 [서비스 계약](../packages/host-plugins/src/agent-capabilities/host.ts)이다. 기능은 안정적인 ID와 편집기용 메타데이터를 제공하고, 선택한 에이전트에 도구 또는 컨텍스트를 등록한다. Host 조립이 플러그인과 서비스 이름을 한 목록에서 선택한다.

[하네스 Host](../packages/host-plugins/src/harness/host.ts)는 세션에 고정된 프리셋과 접근 모드에 따라 도구를 골라 Flue `useTool`로 등록한다. 기능 플러그인의 `host.ts`가 모델 이름을 정하고 [공통 등록 함수](../packages/host-plugins/src/agent-capabilities/tool.ts)에서 [Pi 어댑터](../packages/host-plugins/src/pi/tool.ts)와 [세션 권한](../packages/host-plugins/src/workspace/tool-access.ts)을 연결한다. 어댑터는 Pi의 스키마·인자 준비·실행 결과를 변환하고, 등록 함수는 호출 ID와 중단 신호를 넘긴다. 현재 연결은 텍스트 결과를 지원한다. 중복 기능 ID는 Host 시작 시 거절하고, 필요한 기능이 빠진 세션의 새 생성·전송도 거절한다. [Flue 도구 등록](https://flueframework.com/docs/guide/tools/)

[웹 서비스 플러그인](../packages/host-plugins/src/web/host.ts)은 공급자 중립 검색·페치 [계약](../packages/host-plugins/src/web/contract.ts)과 공급자 등록·선택·결과 상한 정책을 소유하며 자체 네트워크 호출을 하지 않는다. [Exa 검색 공급자 플러그인](../packages/host-plugins/src/web/providers/exa/host.ts)이 `web` 서비스에 기본 검색 백엔드를 등록하고(기본값은 키 없는 Exa 공개 MCP, `EXA_API_KEY`가 설정되면 Exa REST API 사용), [HTTP Fetch 공급자 플러그인](../packages/host-plugins/src/web/providers/http/host.ts)이 기본 페이지 읽기 백엔드를 등록한다. HTTP Fetch 공급자는 `undici` 연결 시점 DNS 조회와 IP 차단 목록(클라우드 메타데이터·Azure 플랫폼 가상 IP 포함)·수동 리다이렉트 검증으로 사설·루프백·링크로컬 네트워크 접근(SSRF/DNS 리바인딩)을 차단하고, 허용된 텍스트·Markdown·JSON·XML은 원문 공백을 보존해 반환하며 HTML은 별도 Node 워커 스레드에서 WHATWG 인코딩 스니핑(`html-encoding-sniffer`)과 `linkedom`·`defuddle`로 본문 Markdown을 추출해 요청 데드라인을 강제한다. [Web search 기능 플러그인](../packages/host-plugins/src/agent-capabilities/web/search/host.ts)(`web.search`)과 [Web fetch 기능 플러그인](../packages/host-plugins/src/agent-capabilities/web/fetch/host.ts)(`web.fetch`)은 각각 프리셋에 포함된 세션에서만 `web_search`·`web_fetch` 도구와 비신뢰 데이터·출처 인용 지침(`useInstruction`)을 등록한다. 두 기능 모두 파일·셸 권한과 독립이므로 모든 실행 모드에서 사용할 수 있으며, 외부 통신·보안 경계와 선택 환경변수는 [Host 운영](hosting.md#web-search)에 둔다.

[프로젝트 지침 플러그인](../packages/host-plugins/src/agent-instructions/host.ts)은 프리셋에 포함된 세션에서만 전역·프로젝트 지침을 읽는다. 첫 요청에서 초기 지침을, 성공한 파일 작업 뒤에는 변경된 지침을 출처가 붙은 Flue 신호로 추가한다. 파일 작업은 병렬로 실행하고, 같은 대화의 지침 탐색·상태 반영·신호 발행은 순서대로 처리한다. 모델은 신호를 사용자 역할의 컨텍스트로 받고, SDK 이력의 신호는 Chat에 표시한다. [Flue 2.3.1 패치](../patches/@flue__runtime@2.3.1.patch)는 시작 훅의 상태 반영과 요청에 포함되는 지침 신호 관찰을 지원한다. 재시작과 압축 뒤에는 모델에 보이는 이력과 전송 대기열의 지침 신호에서 적용 중인 경로와 버전을 복원한다. 저장 상태는 압축에서 빠진 범위와 읽었던 본문을 다시 확인하는 데 사용한다. 재시작·압축과 파일 작업은 같은 코드로 지침 범위를 읽고 추가·변경·제거를 계산한다. 읽을 수 없는 범위에서는 모델에 보이는 버전을 유지하고, 컨텍스트 초과 재시도를 포함한 다음 요청에 확인된 변경만 보낸다. Trajectory는 해당 요청의 출처를 기록하고 파일명과 본문을 기존 서버 검색에 포함한다. 파일 위치와 사용 규칙은 [Host 운영](hosting.md#project-instructions)에 둔다.

[Agent Skills 플러그인](../packages/host-plugins/src/agent-skills/host.ts)은 사용자 제출 시작과 컨텍스트 초과 후 재시도에서 현재 목록을 갱신한다. Flue의 `useInstruction`이 [문맥 예산](../packages/host-plugins/src/agent-skills/prompt.ts)에 맞춘 목록을 다음 요청에 넣고 불완전한 탐색을 알린다. 메뉴 선택과 직접 입력은 같은 `/이름` 텍스트를 보내며 Host는 호출 시 현재 출처와 호출 정책을 확인한다. 완전한 목록은 알려지지 않은 이름의 조회를 생략하는 데 사용한다. 실제 호출 후보는 정확한 이름으로 다시 조회하며 목록 상한과 독립적이다.

모델 호출은 본문을 일반 도구 결과로 받고, 사용자 호출은 출처가 붙은 컨텍스트로 받는다. 사용자 호출의 본문은 해당 응답에서 사용하고, 이후 요청에는 같은 응답에서 본문 뒤에 정상 모델 단계가 기록된 경우에 포함한다. 정상 모델 단계가 사용한 본문은 일반 대화 이력과 함께 압축된다. 압축 경계는 Flue 기본 규칙으로 정한다. 아직 사용되지 않은 본문은 요약 입력에서 제외하고, 보존된 이력에 있으면 같은 응답의 재시도에서 사용한다. 압축 후에는 현재 목록으로 스킬을 다시 호출할 수 있다. Trajectory는 확정된 모델 입력과 도구 결과를 기록한다. [DSH 스킬 동작](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/subsystems/skills.md#L198-L204) · [Host 운영](hosting.md#agent-skills)

모든 세션은 같은 Flue 라우터를 사용한다. 웹의 새 대화 목록은 카탈로그의 최신 프리셋을 표시한다. 새 대화의 기본 권한은 Host가 `PUT /api/conversations/default-access-mode`로 저장하는 `defaultAccessMode`(초기값 `read-only`)를 따르며, 선택한 프리셋이 해당 모드를 지원하지 않으면 자동으로 `read-only`로 폴백한다. [세션 카탈로그](../packages/host-plugins/src/workspace/catalog.ts)는 고정된 프리셋 버전과 선택한 실행 권한을 세션별로 SQLite에 저장한다. 웹에서 Full access를 개별 세션이나 기본 권한으로 선택할 때는 명시적 확인이 필요하다. 저장된 권한은 브라우저를 닫거나 같은 데이터 디렉터리로 Host를 재시작해도 유지되며, 낮은 권한으로 변경하면 그 값이 저장된다. Host는 프리셋과 실행 모드의 교집합을 모델에 노출하고, 변경·셸 호출 직전에도 권한을 확인한다.

Flue 관찰의 가장 먼저 미완료인 사용자 제출(`activeSubmissionId`)을 실행 중 호스트 제출로 투영해, 대기 메시지가 턴 경계 스티어링(`applyQueuedJoins`)으로 합류해도 실행 중 응답의 상태를 유지한다. 응답 중 사용자가 새 메시지를 보내면 클라이언트 로컬 설정(`Send behavior while busy`: 기본 `Queue` 또는 `Stop and send`)에 따라 Flue의 영속 대기열로 바로 접수(스트림 반영 전까지 Composer 위 `Queued` 스트립 표시)하거나 현재 실행을 중단한 뒤 전송한다. 첫 텍스트가 보이면 대기 표시를 없애고, 중단 버튼은 제출 종료까지 유지한다. [Flue의 중단 API](https://flueframework.com/docs/reference/agent-api/)는 인증된 세션 라우트를 통해 현재 실행과 그 대화의 대기열을 중단한다. 제출 종료는 Flue가 기록한 결과로 확인한다. Host는 인증과 Flue 제출에 동일한 외부 origin을 전달한다. Flue가 반환하는 스트림 주소는 프록시 내부 연결과 무관하게 이 origin을 사용한다.

Host의 [Trajectory 플러그인](../packages/host-plugins/src/trajectory/host.ts)은 Flue가 시작 중 미완료 제출을 정리하기 전에 관찰을 등록한다. 종료 시 Harness의 Flue runtime을 먼저 멈추고 관찰을 해제한 뒤 DB를 닫는다. Trajectory는 [Flue 관찰 어댑터](../packages/host-plugins/src/trajectory/flue-recorder.ts)에서 공개 실행 이벤트를 정규화하고, [Beluga SQLite 기록](../packages/host-plugins/src/trajectory/store.ts)에 전송·모델 요청·도구 호출을 보관한다. Trajectory가 이력·모델 입력·사용량 [라우트](../packages/host-plugins/src/trajectory/http.ts)를 소유하고 `apiRoutes`에 Harness의 대화 위임 라우트보다 먼저 매칭되도록 등록한다. 화면은 [HTTP 계약](../packages/protocol/src/host.ts)으로 기록을 읽는다. 새 실행부터 기록하고 예전 Flue 이력을 Trajectory로 변환하지 않는다. 제출 결과와 개별 도구 결과를 분리한다. 관찰 가능한 첫 출력의 시간은 공급자의 내부 첫 토큰 시각과 구분한다.

이력은 최신 50턴을 반환하며, 커서로 이전 페이지를 가져온다. 브라우저는 요청을 시작한 목록에만 이전 페이지를 붙인다. 검색은 Host에서 대화 전체를 대상으로 실행하고 원래 턴·모델 요청 번호를 유지한다. 검색어는 공통 HTTP 계약으로 검증하며, 길이 제한을 넘으면 입력을 유지하고 조회를 중지한다. 타임라인은 불러온 기록만 사용한다. 모델 입력 전문은 개별 요청을 검사할 때 별도로 조회한다. 이력과 사용량이 같으면 Host는 ETag 조건부 요청에 본문 없이 응답한다. 모델 변경은 해당 세션의 사용량만 무효화한다.

컨텍스트 구성은 사용량 표본과 같은 요청의 저장된 시스템 프롬프트·도구 정의·메시지에서 계산한다. Host는 텍스트와 JSON의 UTF-8 크기를 4바이트당 약 1토큰으로 추정하고, 추정 합계만 사용량 응답에 더한다. 공급자 보고 입력 토큰은 그대로 사용하며 상세 본문은 기존 인증된 Trajectory 입력 라우트가 제공한다.

공통 Conversation은 보이는 세션의 사용량을 관찰한다. Host는 같은 Trajectory 저장소에서 턴·스텝·토큰·캐시 읽기를 집계하며, 상세 기록은 Trajectory 서비스가 열린 저장 세션에 대해서만 관찰한다. 탭을 닫거나 세션을 바꾸면 진행 중인 조회를 취소하며, 다시 열 때 같은 세션의 마지막 기록을 표시한다.

Flue가 자동·수동 압축과 원본 대화 저장을 맡는다. [Flue 패치](../patches/@flue__runtime@2.3.1.patch)는 접수한 입력을 Chat에 기록하고, 새 입력의 텍스트 토큰을 더해 모델의 압축 기준을 넘는지 확인한다. 기준을 넘으면 그 입력 직전까지의 이력만 압축한다. 수동 압축(`POST /api/conversations/:id/compact`, 선택 `instructions` 포커스 지시어를 일반 요약과 분할 턴 앞부분 요약 모두에 전달)은 최신 사용자 턴 경계 직전까지의 이전 이력을 단일 요약 호출로 압축(단일 초대형 턴은 기존 `keepRecentTokens` 규칙으로 폴백)하고 압축할 이전 턴이 없으면 실행 이벤트를 남기지 않고 `{ compacted: false, reason: 'nothing-to-compact' }`를 반환하며, 실행 중·압축 중·보관 세션에서는 `409`로 거부한다. 수동 압축 텔레메트리(`kind: 'manual-compact'`)는 Trajectory에 기록되지만 `activity.ts`의 미확인 완료 알림은 발생시키지 않는다. 압축 중에도 자동 압축에서는 사용자가 새 입력을 확인하고 응답을 중지할 수 있다. 진행 중인 응답에 합치기 어려운 입력은 기존 대기열에서 순서를 유지하고 자기 차례에 같은 검사를 거친다.

비어 있거나 모델 출력 한도로 잘린 요약은 압축 실패로 처리하고 기존 이력을 보존한다. 한 턴을 나눠 압축할 때 새로 요약할 이전 이력이 없으면 기존 요약의 본문을 이어받고, 파일 작업 목록은 저장된 기록에서 합쳐 한 번만 붙인다. 요약이 두 개 필요하면 이전 이력 요약을 검증한 뒤 해당 턴의 앞부분을 요약한다.

Host는 공개 관측 경계에서 압축 시작·종료와 요약 호출을 기록하고, 다음 일반 모델 요청의 실제 입력을 기존 Input 검사기에 제공한다. 하단 컨텍스트 사용률은 마지막 성공한 일반 요청의 입력과 캐시 토큰을 그 요청의 등록 모델 한도로 나눈 값이다. 누적 토큰 집계와 독립적이며, 모델 변경이나 성공한 압축 뒤에는 새 측정이 올 때까지 비워 둔다. 공급자 레지스트리의 한도가 미확인이면 비율을 제공하지 않는다.

Chat은 Flue의 보이는 메시지를 공통 계약의 텍스트·추론·도구 결과로 변환해 순서대로 렌더링한다. 턴 상태와 종료 경과 시간도 같은 관찰 계약에서 입력·종료 시각을 연결해 얻는다. 라이브·재접속·이력은 같은 변환을 사용하며, Trajectory 상세 기록을 추가로 요청할 필요가 없다. Markdown과 Trace는 이 메시지의 표현을 맡는다.
텍스트·추론 블록의 화면 식별자는 Flue 메시지 ID와 필터링 전 순서로 정한다. 빈 블록에 스트리밍 내용이 들어와도 뒤에 있던 블록의 식별자는 유지된다. 도구 호출은 Flue의 호출 ID를 사용한다.

Trajectory는 모델 단계 시작과 입력 확정을 구분한다. Flue의 `turn_request`에서 시스템 프롬프트·순서가 보존된 메시지·도구 정의를 메모리에 보관한다. 모델 실행 인터셉터를 통과한 요청이 Pi의 공급자 인증 콜백에 진입할 때 입력을 저장한다. 이 콜백을 거치지 않는 공급자는 스트림 호출을 기준으로 한다. 확정 전에 취소된 단계에는 종료 상태만 남고, 인증 중 취소된 단계는 확정된 입력도 유지한다. 같은 내용은 SQLite에서 해시로 중복 제거하며, 입력 본문은 인증된 요청별 검사 API에서만 조회한다. 검사 API는 메시지와 같은 순서로 `messageIds`를 제공한다. 식별자는 저장된 해시와 같은 내용의 등장 순번을 조합해, 중복 메시지도 화면에서 구분한다. Trajectory는 공급자의 HTTP 요청 헤더나 자격증명을 수집하지 않는다. 입력 본문에는 민감한 값이 포함될 수 있다.

파일 읽기·검색·쓰기·편집·셸 실행의 동작은 [Pi Coding Agent SDK](https://pi.dev/docs/latest/sdk)의 공식 도구를 따른다. 상대 경로의 기본 시작점은 세션 워크스페이스다. Read only에서도 프리셋이 허용한 `read`, `glob`, `grep`으로 Host 계정이 읽을 수 있는 외부 대상을 지정할 수 있다. `glob`은 Pi의 `find`를 실행한다. Pi의 검색 도구는 `fd`와 `rg`를 사용한다. 도구 결과는 모델 입력과 대화·Trajectory 기록에 포함될 수 있다.

[일반 파일 읽기](../packages/host-plugins/src/filesystem/read.ts)는 해석된 절대 경로에서 원본 바이트를 스트리밍하며 프리셋·엔진·모델 출력 계약에 의존하지 않는다. [Pi 읽기 어댑터](../packages/host-plugins/src/pi/read.ts)는 일반 읽기를 주입하고 Pi의 경로 해석과 `offset`·`limit`에 따라 텍스트를 반환한다. 요청한 줄 하나가 Pi의 50 KiB 한도를 넘으면 두 OS에서 한도만 알리며, 일반 페이지와 이어 읽기 안내는 Pi가 처리한다.

[glob](../packages/host-plugins/src/filesystem/glob.ts), [grep](../packages/host-plugins/src/filesystem/grep.ts), [write](../packages/host-plugins/src/filesystem/write.ts), [edit](../packages/host-plugins/src/filesystem/edit.ts), [셸](../packages/host-plugins/src/process/shell.ts)의 일반 함수 계약은 Pi와 Flue를 참조하지 않는다. 일반 호출과 모델 등록은 각각 `pi/`의 같은 이름을 가진 구현을 사용한다. 검색과 파일 변경은 Pi의 공개 구현과 텍스트 결과·오류 동작을 따른다. 직접 호출에는 에이전트 세션 권한이 자동 적용되지 않는다. 경계 검사는 일반 계약이나 Host 권한에서 Pi·Flue로 역방향 의존성이 생기는 것을 막는다.

[Pi 연결부](../packages/host-plugins/src/pi/tool.ts)는 첫 도구 등록 시(데스크톱 Host는 준비 신호를 보낸 직후 `setImmediate` 백그라운드 예열로) Pi의 공개 모듈을 동기로 불러오고, 이후 도구를 구성할 때는 Node가 프로세스에 이미 로드한 모듈을 재사용한다. Flue는 모델 요청 전 도구 설명과 스키마를 동기로 등록하며, 중단된 작업을 복구할 때도 같은 경로를 사용한다. Pi를 갱신할 때는 새 프로세스에서 Host 시작과 첫 도구 호출을 확인한다.

Workspace write와 Full access의 직접 파일 변경은 [Host 파일 접근 정책](../packages/host-plugins/src/workspace/file-mutations/operations.ts)을 거친다. Pi가 경로를 해석한 뒤 Host가 실제 파일·폴더 작업에서 워크스페이스 경계, 링크, 세션 권한을 검사한다. 그 범위 안에서 Pi `write`는 폴더를 만들고 파일을 덮어쓸 수 있으며, Pi `edit`는 정확한 치환을 적용한다. 파일 시스템을 동시에 변경하는 다른 프로세스까지 OS 수준으로 격리하는 정책은 아니다.

Full access에서만 Windows Host의 `pwsh` 또는 그 외 지원 Host의 `bash`를 등록한다. `pwsh`는 Pi의 `powershell`을 실행한다. 셸은 워크스페이스에서 시작하며 Host 계정 권한과 환경변수를 상속한다. 명령 시간 제한, 출력 처리, 중단은 Pi 기본 동작을 따른다. 실행 환경의 격리는 운영체제나 별도 실행 환경에서 관리한다. [Pi의 실행 권한](https://pi.dev/docs/latest/security) · [Pi의 Windows 셸](https://pi.dev/docs/latest/windows)

[Pi 셸 어댑터](../packages/host-plugins/src/pi/shell.ts)의 일반 실행 함수는 출력 스트림과 종료 코드를 제공한다. 모델 호출은 같은 함수를 Pi 도구에 연결해 출력 제한을 적용하고, 프로세스 시작 직전에 전달받은 권한 검사 함수를 호출한다.

[demo 어댑터](../packages/client/src/features/conversation/data/demo.ts)는 워크스페이스·세션·메시지·세션별 draft와 초안 첨부를 메모리에 둔다. 모델을 호출하지 않고 고정 응답을 추가한다. 권한·모드 선택은 화면에서 미리 볼 수 있다.

[Conversation](../packages/client/src/features/conversation/shell/conversation.tsx)의 샘플 mode는 뷰 컴포넌트 상태다. [Composer](../packages/client/src/features/conversation/composer/composer.tsx)의 샘플 권한은 `key=session.id`에 따른 세션 전환 때 초기화되며, 초안 텍스트와 초안 첨부는 `ConversationClient`가 세션별로 유지한다. 같은 세션의 첫 전송·탭 변경·모바일 목록 왕복에서는 Composer를 유지한다.

[ConversationSidebar](../packages/client/src/features/conversation/shell/sidebar.tsx)는 검색·정렬·폴더 접힘을 로컬 상태로 갖는다. [워크스페이스 등록 폼](../packages/client/src/features/conversation/shell/workspace-form.tsx)은 사이드바와 첫 대화 입력창에서 재사용한다. [Files 패널](../packages/client/src/features/files/panel.tsx)은 플러그인이 만든 closure store로 선택/접힘을 보관해 패널 재개방·레이아웃 전환에도 유지한다. 샘플 파일 텍스트는 이 모듈에 포함되며 실제 저장소 파일을 읽지 않는다.

Workbench는 sidebar 폭/접힘, 활성 패널, 포커스 반환과 반응형 배치를 소유하며, 사용자가 조작한 사이드바 폭(`beluga:sidebar-width`)과 접힘 상태(`beluga:sidebar-collapsed`)를 통합 클라이언트 설정 저장소(웹 `localStorage`, 데스크톱 `desktop-preferences.json`)에 영속화한다. 사용자 resize 선호는 반응형 자동 축소로 덮어쓰지 않는다. [ThemeProvider](../packages/ui/src/components/theme-provider.tsx)는 테마 선호를 저장하고 System은 OS 변경을 추종한다. 초안·패널 상태와 샘플 대화는 reload 시 초기화된다.

## 반응형 경계

[use-mobile](../packages/client/src/workbench/ui/use-mobile.ts)은 창 너비로 모바일을 판정한다. [columns](../packages/client/src/workbench/ui/columns.ts)는 전역 레일을 제외한 프레임의 열 수용량을 계산한다. 두 측정 기준은 서로 다르며 정확한 치수와 UX는 [디자인 시스템](design-system.md)에 둔다.

모바일과 데스크톱은 같은 registry·서비스·컴포넌트를 사용한다. shell이 목록/대화와 Sheet 전환을 소유하고 Composer가 입력 높이를 제한한다. 별도 모바일 데이터 계층이나 엔진을 만들지 않는다.

## 변경 시 확인

서비스 선언·등록 위치·상태 수명·앱 조립·전송 경계가 바뀌면 이 문서를 검토한다. 검증할 불변식은 runtime 시작 실패/종료, 중복 등록, 뷰 fallback과 등록 해제다. [연결 모드 통합 테스트](../test/connected-product.test.ts)는 실제 Host 라우터와 웹 제품 조립을 HTTP 요청으로 연결하고, 로컬 Flue fixture로 로그인 복귀·초기 데이터·도구 기록·재시작 복원을 검사한다. 소스 빌드와 검사 명령은 [개발 문서](development.md), 실시간 전송·저장·파일 어댑터에 대한 미결정 사항은 [로드맵](roadmap.md)이 소유한다.
