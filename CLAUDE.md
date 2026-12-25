# CLAUDE.md

이 파일은 Claude Code가 이 저장소에서 작업할 때 참고하는 지침입니다.
사용자 기능 설명·Firebase 설정 절차는 [README.md](README.md)에 있으니 중복 기술하지 않습니다.

## 문서

문서는 [문서 표준](../../docs-standard/README.md)을 따릅니다. 프로젝트 단계는 **중**(혼자 쓰는 앱)입니다. **`docs/`는 `.gitignore` 대상입니다.** 이 저장소는 공개이고 `main`이 그대로 배포되므로 기획 문서는 이 컴퓨터에만 둡니다. `docs/`를 git에 넣지 마세요.

- **먼저 읽을 문서:** [docs/status.md](docs/status.md) (지금 상태와 다음 할 일), [docs/README.md](docs/README.md) (문서 안내)
- **작업을 마치면:** `docs/status.md`를 고칩니다. 배포했으면 `CHANGELOG.md` 맨 위에 추가합니다. 결정했으면 `docs/decisions/`에 새 파일을 만들고 `docs/README.md`의 목록에 넣습니다.
- **기능 명세를 쓰는 때:** 화면이 새로 생기거나, 저장하는 데이터의 구조가 바뀌거나, 외부 서비스가 새로 붙거나, 핵심 로직이 바뀔 때 `docs/specs/`에 쓰고 승인받은 뒤 구현합니다.

## 프로젝트 개요

개인용 복약 기록·재고 관리 PWA. 아이폰 홈 화면에 설치해 쓰는 것이 주 사용 형태입니다.

- **배포:** GitHub Pages — https://leejedi-lab.github.io/pill-tracker/ (`main` 브랜치 push = 배포)
- **저장소:** github.com/leejedi-lab/pill-tracker (public)
- **개발 환경:** Windows PC. 네이티브 iOS 빌드 불가 → PWA를 선택한 배경입니다.

## 빌드 시스템 없음

번들러·패키지 매니저·프레임워크가 없습니다. 순수 HTML/CSS/JS를 브라우저가 그대로 실행합니다.
`npm install`·빌드 단계를 도입하지 마세요. 로컬 확인은 `npx serve .` 또는 `index.html` 직접 열기(서비스 워커만 비활성).

## 아키텍처

파일 구성, 데이터 구조, 저장 위치는 [docs/architecture/overview.md](docs/architecture/overview.md)에 있습니다. 아래는 코드를 고칠 때 지켜야 하는 규칙입니다.

- `pill-tracker-ui`(sessionStorage)는 iOS가 앱 전환 후 웹앱을 다시 로드해도 입력이 날아가지 않게 하는 장치입니다. 없애지 마세요.

- 날짜별 복용 대상은 `slotsOn(med, 날짜)`로만 판단합니다. `med.slots`·`active`·`endDate`를 바꾸면 반드시 `replan(med)`을 부르세요. 빠뜨리면 달력에 반영되지 않습니다.
- 삭제한 약도 `state.meds`에 남습니다(`deleted: true`). 기록 탭 말고는 `liveMeds()`를 쓰세요.

### 렌더링·이벤트 패턴

- 상태가 바뀌면 `render()`가 현재 탭 전체를 문자열 HTML로 다시 그립니다. 가상 DOM·부분 갱신 없음. 새 UI를 붙일 때도 이 방식을 따르세요.
- 사용자 입력은 `document`에 건 **단일 클릭 위임**(`app.js`의 `document.addEventListener('click'`)에서 `data-action` 속성으로 분기합니다. 개별 요소에 `addEventListener`를 달지 마세요 — 다시 그리는 순간 사라집니다.
- 사용자 입력값을 HTML에 넣을 때는 반드시 `esc()`를 거칩니다.
- 템플릿은 숫자·id·날짜·slots를 이스케이프 없이 넣습니다. 이게 안전한 근거는 **외부에서 들어오는 모든 데이터가 `normalizeState()`/`normalizeMed()`를 거친다**는 점입니다(`loadState`·`importData`·`applyRemote`·모달 초안 복원·약봉투 등록). 새 입력 경로를 만들면 반드시 여기를 거치게 하세요.
- 정규화용 상수(`DATE_RE`·`ID_RE`·`SLOT_IDS`)는 파일 맨 위 상수 섹션에 둡니다. `loadState()`가 선언 직후 실행되므로 아래쪽에 `const`로 두면 TDZ 오류가 나고, try/catch에 묻혀 **데이터가 빈 상태로 초기화**됩니다.

### 콘텐츠 보안 정책(CSP)

`index.html`의 `<meta http-equiv="Content-Security-Policy">`가 인라인 스크립트와 `eval`/`Function`을 차단합니다. 그래서 다음은 쓰면 안 됩니다.

- `onclick=` 같은 인라인 이벤트 핸들러, `<script>` 인라인 블록 → `data-action` 위임을 쓰세요
- `eval`, `new Function`, 문자열 `setTimeout`
- 새 외부 도메인 → 필요하면 CSP의 해당 지시어에 추가

인라인 `style=` 속성은 허용돼 있습니다(`style-src 'unsafe-inline'`). Firebase용 도메인(`gstatic`·`googleapis`·`firebaseapp`)은 클라우드 동기화가 실기기에서 검증되지 않아 함께 검증되지 않은 상태입니다.

### 클라우드 동기화 계약

- 로컬 전용 모드에서는 Firebase 코드가 **네트워크를 전혀 타지 않습니다.** SDK는 `Cloud.start()` 시점에 CDN에서 동적 import 됩니다. 이 지연 로딩을 깨지 마세요.
- Firestore 구조: `syncs/{32자리 동기화 코드}` 단일 문서. 익명 로그인 사용.
- **단일 문서 접근(getDoc/onSnapshot/setDoc)만 사용합니다.** 컬렉션 조회(list)를 도입하면 보안 모델이 무너집니다 — 동기화 코드가 비밀키 역할을 하는 근거가 "코드를 모르면 문서를 나열조차 못 한다"는 규칙이기 때문입니다.
- `saveState()`는 400ms 디바운스로 push하고, 원격 반영 중에는 `applyingRemote` 플래그로 되쏘기를 막습니다. 이 루프를 건드릴 때 주의하세요.

## 배포 시 반드시 지킬 것

코드를 고치고 push하기 전에 **세 값을 함께 올립니다.** 하나라도 빠지면 이미 설치한 아이폰에 새 버전이 반영되지 않습니다.

1. `sw.js` — `CACHE_VERSION` (현재 `pill-tracker-v18`)
2. `app.js` — `APP_VERSION` (현재 `1.5.0`)
3. `app.js` — `BUILD_DATE` (현재 `2026-12-26`)

버전은 앱 모든 화면 하단에 표시되므로, 기기에서 반영 여부를 눈으로 확인할 수 있습니다.

`sw.js`의 `SHELL` 배열에 캐시할 파일 목록이 있습니다. **새 파일을 추가하면 이 배열에도 넣어야** 오프라인에서 동작합니다(`build.js`만 예외).

### 빌드 번호

화면에는 `v1.4.2 (20)`처럼 버전 뒤에 빌드 번호가 붙습니다. `build.js`는 `.githooks/pre-commit`이 커밋할 때마다 만들므로 **손으로 고치지 않습니다.** 새로 클론한 곳에서는 한 번 `git config core.hooksPath .githooks`를 실행해야 합니다. `build.js`는 `sw.js`에서 캐시하지 않습니다. 배경은 [결정 0008](docs/decisions/0008-build-number-by-git-hook.md).

## 커밋 규약

- 브랜치는 `main` 하나. push 즉시 배포됩니다.
- 커밋 author는 저장소 로컬 설정으로 `leejedi-lab <leejedi-lab@users.noreply.github.com>` 고정 — 공개 저장소에 실제 이메일이 노출되지 않도록 한 조치입니다. 전역 git 설정으로 덮어쓰지 마세요.

## 디자인 규칙

기준 시안과 배경은 [결정 0007](docs/decisions/0007-design-timeline-amber.md)에 있습니다.

- 색은 `style.css` 맨 위 `:root`의 변수만 씁니다. 어두운 화면은 같은 변수를 `prefers-color-scheme: dark`에서 바꿉니다. 새 색을 직접 적지 마세요.
- 이모지를 쓰지 않습니다. 아이콘은 `app.js`의 인라인 선 SVG 상수(`CHECK_SVG` 등)를 씁니다.
- 숫자에는 `.num` 클래스를 붙입니다(숫자 글꼴을 나중에 넣을 자리).

## 알아둘 결정 사항

결정의 배경과 결과는 [docs/decisions/](docs/README.md)에 있습니다. 코드를 고칠 때 바로 걸리는 것만 여기에 둡니다.

- **푸시 알림을 구현하지 않습니다** ([결정 0003](docs/decisions/0003-shortcuts-instead-of-push.md)). 단축어에서 "URL 열기"는 Safari 탭으로 열려 localStorage가 분리되므로 쓰면 안 됩니다.
- **AI 연동은 "AI 앱으로 넘기기"만 씁니다** ([결정 0005](docs/decisions/0005-ai-handoff-without-api-key.md)). 앱이 AI를 직접 호출하지 않습니다. 사진은 공유 창으로 넘기기만 하고 저장하지 않습니다([결정 0006](docs/decisions/0006-rx-photo-share.md)). AI의 답은 `rx.js`에서 검증하고, 확인 화면을 거친 뒤 `normalizeMed()`로 저장합니다. 자동 저장으로 바꾸지 마세요.
- **Firebase 연결은 아직 실사용 검증 전입니다** ([결정 0004](docs/decisions/0004-optional-firebase-sync.md)). 이 영역을 수정하면 실기기 검증이 안 된다는 점을 전제하세요.
