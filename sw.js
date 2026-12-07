// 복약 체크 서비스 워커 — 앱 셸 캐싱(오프라인 지원)
// 파일을 수정하면 CACHE_VERSION을 올려야 기존 사용자에게 새 버전이 배포됩니다.
const CACHE_VERSION = 'pill-tracker-v14';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './cloud.js',
  './rx.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_VERSION).then(c => c.addAll(SHELL))
    // skipWaiting은 여기서 부르지 않는다. 기존 워커가 있으면 새 워커는 대기하고,
    // 사용자가 배너의 "새로고침"을 눌러 페이지가 SKIP_WAITING을 보낼 때만 교체한다.
    // (기존 워커가 없는 첫 설치는 대기 없이 바로 activate 된다.)
  );
});

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 네트워크 우선, 실패 시 캐시 — 항상 최신을 받되 오프라인에서도 동작
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  // 외부 도메인(Firebase SDK/Firestore 등)은 가로채지 않고 그대로 네트워크로 보낸다
  if (new URL(e.request.url).origin !== location.origin) return;
  // 빌드 번호 파일은 캐시하지 않는다(SHELL에도 넣지 않는다). 옛 번호를 보여 주느니
  // 오프라인에서는 번호 없이 버전만 보인다. no-store는 브라우저 HTTP 캐시도 건너뛴다.
  if (new URL(e.request.url).pathname.endsWith('/build.js')) {
    e.respondWith(fetch(e.request, { cache: 'no-store' }));
    return;
  }
  e.respondWith(
    fetch(e.request)
      .then(res => {
        const copy = res.clone();
        caches.open(CACHE_VERSION).then(c => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
