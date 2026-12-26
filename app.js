'use strict';

/* ── 상수 ─────────────────────────── */
const SLOTS = [
  { id: 'morning', label: '아침' },
  { id: 'noon',    label: '점심' },
  { id: 'evening', label: '저녁' },
  { id: 'night',   label: '취침 전' },
];
const UNITS = ['정', '캡슐', '포', 'ml', '회분'];
const STORE_KEY = 'pill-tracker-v1';
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
// 외부 데이터 정규화(normalizeState)용 — loadState()보다 먼저 선언돼 있어야 한다
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SLOT_IDS = SLOTS.map(s => s.id);

/* 앱 버전 / 배포일 — 새로 배포할 때마다 함께 갱신하세요.
   (sw.js의 CACHE_VERSION도 같이 올려야 기기에 새 버전이 반영됩니다.) */
const APP_VERSION = '1.6.0';
const BUILD_DATE = '2026-12-26';
// 빌드 번호는 build.js가 정한다(손으로 고치지 않는다). 읽지 못하면 버전만 보인다.
const VERSION_LABEL = Number.isInteger(window.BUILD_NUMBER)
  ? `${APP_VERSION} (${window.BUILD_NUMBER})` : APP_VERSION;

/* ── 상태 ─────────────────────────── */
// state.meds: [{ id, name, dose, unit, slots:[], stock, lowDays, endDate, note, active, created, periods, deleted }]
//   note: 주의점(500자까지). slots가 비면 '필요할 때' 약 — 오늘 탭 아래에 따로 나온다.
// state.log:  { 'YYYY-MM-DD': { 'medId|slotId': timestamp } }
// med.periods: [{ from, to|null, slots }] 언제 어느 시간에 먹었는지. 날짜별 대상 판단은 여기만 본다.
//   slots·active·endDate를 바꾸면 반드시 replan(med)을 부른다. 지난 구간은 그대로 남는다.
// med.deleted: 삭제한 약. 지난 기록을 보여 주려고 남겨 두며, 그 밖의 화면에서는 liveMeds()로 거른다.
// state.used: { 'YYYY-MM-DD': { 'medId|slotId': 체크할 때 재고에서 실제로 뺀 수량 } }
// state.prn:  { 'YYYY-MM-DD': { medId: [{ at: 먹은 시각, used: 재고에서 실제로 뺀 수량 }] } } '필요할 때' 약의 기록
let state = loadState();

/* UI 상태(보던 탭, 입력 중이던 모달)를 sessionStorage에 보존.
   페이지가 새로고침돼도 — iOS가 앱 전환 후 웹앱을 다시 로드하는 경우 포함 —
   입력하던 내용이 사라지지 않도록 한다. */
const UI_KEY = 'pill-tracker-ui';
function loadUi() {
  try { return JSON.parse(sessionStorage.getItem(UI_KEY)) || {}; } catch (e) { return {}; }
}
let ui = loadUi();
function saveUi() {
  sessionStorage.setItem(UI_KEY, JSON.stringify(ui));
}

let currentTab = ui.tab || 'today';
let calCursor = startOfMonth(new Date());
let selectedDate = dateKey(new Date());

function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const norm = normalizeState(JSON.parse(raw));
      if (norm) return norm;
    }
  } catch (e) { /* 손상된 데이터는 초기화 */ }
  return { meds: [], log: {}, used: {}, prn: {} };
}

/* ── 동기화 설정 ───────────────────────
   sync = { mode: 'local'|'cloud', config: {firebaseConfig}, code: '동기화코드' }
   로컬 전용이 기본값. 클라우드는 사용자가 명시적으로 켤 때만 동작한다. */
const SYNC_KEY = 'pill-tracker-sync';
let sync = loadSync();
let syncStatus = 'local';     // Cloud 모듈이 알려주는 현재 상태
let applyingRemote = false;   // 원격 데이터 적용 중에는 다시 push하지 않도록
let pushTimer = null;

function loadSync() {
  try { return JSON.parse(localStorage.getItem(SYNC_KEY)) || { mode: 'local' }; }
  catch (e) { return { mode: 'local' }; }
}
function saveSync() {
  localStorage.setItem(SYNC_KEY, JSON.stringify(sync));
}

function saveState() {
  localStorage.setItem(STORE_KEY, JSON.stringify(state));
  // 클라우드 모드면 변경분을 잠시 모았다가 한 번에 올린다 (디바운스)
  if (sync.mode === 'cloud' && !applyingRemote && window.Cloud && Cloud.status !== 'local') {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => Cloud.push(state), 400);
  }
}

/* 다른 기기(또는 클라우드)에서 받은 데이터를 로컬에 반영 */
function applyRemote(data) {
  const norm = normalizeState(data);
  if (!norm) return;
  applyingRemote = true;
  state = norm;
  localStorage.setItem(STORE_KEY, JSON.stringify(state));
  applyingRemote = false;
  render();
}

/* Cloud 모듈 상태 변화 → 화면 갱신 */
function onCloudStatus(s) {
  syncStatus = s;
  if (currentTab === 'meds') render();
}

/* 앱 시작 시 이미 클라우드로 설정돼 있으면 자동 연결 */
async function resumeCloud() {
  if (sync.mode !== 'cloud' || !sync.config || !sync.code || !window.Cloud) return;
  const res = await Cloud.start(sync.config, sync.code, {
    onStatus: onCloudStatus,
    onRemote: applyRemote,
  });
  if (!res.ok) {
    onCloudStatus('error');
    return;
  }
  // 클라우드에 데이터가 있으면 그것을 받고, 없으면 이 기기 데이터를 올림
  if (res.existed && res.data) applyRemote(res.data);
  else Cloud.push(state);
}

/* ── 유틸 ─────────────────────────── */
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
function dateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function startOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}
function shiftDate(baseKey, n) {
  const [y, m, d] = baseKey.split('-').map(Number);
  return dateKey(new Date(y, m - 1, d + n));
}
// 날짜 사이의 일수를 셀 때 쓰는 번호
function dayNo(k) {
  const [y, m, d] = k.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
function slotLabel(id) {
  const s = SLOTS.find(s => s.id === id);
  return s ? s.label : esc(id);
}

/* ── 외부 데이터 정규화 ─────────────────
   localStorage·백업 파일·클라우드에서 들어오는 데이터는 형식을 믿을 수 없다.
   화면 템플릿은 숫자·id·날짜를 이스케이프 없이 HTML에 넣으므로, 들어오는
   모든 경로(loadState / importData / applyRemote / 모달 초안)에서 여기를
   거쳐 타입과 형식을 강제한다. 이 함수를 우회하는 입력 경로를 만들지 말 것.
   (사용하는 정규식 상수는 파일 맨 위 상수 섹션에 있다 — loadState()가
    선언 직후 실행되므로 여기서 const로 두면 TDZ 오류로 데이터가 초기화된다.) */
function toInt(v, min, max, fallback) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
function normalizeMed(m) {
  if (!m || typeof m !== 'object') return null;
  const slots = Array.isArray(m.slots)
    ? [...new Set(m.slots.filter(s => SLOT_IDS.includes(s)))] : [];
  return {
    id: (typeof m.id === 'string' && ID_RE.test(m.id)) ? m.id : uid(),
    name: String(m.name ?? '').slice(0, 100),
    dose: toInt(m.dose, 1, 100000, 1),
    unit: String(m.unit ?? '정').slice(0, 20),
    slots,
    stock: toInt(m.stock, 0, 10000000, 0),
    note: typeof m.note === 'string' ? m.note.slice(0, 500) : '',
    lowDays: toInt(m.lowDays, 1, 3650, 3),
    endDate: (typeof m.endDate === 'string' && DATE_RE.test(m.endDate)) ? m.endDate : null,
    active: m.active !== false,
    created: (typeof m.created === 'string' && DATE_RE.test(m.created)) ? m.created : null,
    periods: Array.isArray(m.periods) ? m.periods.map(normalizePeriod).filter(Boolean) : null,
    deleted: m.deleted === true,
  };
}
function normalizePeriod(p) {
  const isDate = v => typeof v === 'string' && DATE_RE.test(v);
  if (!p || typeof p !== 'object' || !isDate(p.from) || !Array.isArray(p.slots)) return null;
  if (p.to != null && (!isDate(p.to) || p.to < p.from)) return null;
  const slots = SLOT_IDS.filter(s => p.slots.includes(s));
  return slots.length ? { from: p.from, to: p.to ?? null, slots } : null;
}
// 형식이 맞지 않으면 null (호출 측에서 거부/초기화 처리)
function normalizeState(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.meds)) return null;
  const meds = data.meds.map(normalizeMed).filter(Boolean);
  const log = {};
  if (data.log && typeof data.log === 'object') {
    for (const [dk, day] of Object.entries(data.log)) {
      if (!DATE_RE.test(dk) || !day || typeof day !== 'object') continue;
      const clean = {};
      for (const [k, ts] of Object.entries(day)) {
        const [mid, sid] = k.split('|');
        if (ID_RE.test(mid || '') && SLOT_IDS.includes(sid) && Number.isFinite(Number(ts)) && ts) {
          clean[k] = Number(ts);
        }
      }
      if (Object.keys(clean).length) log[dk] = clean;
    }
  }
  const used = {};
  if (data.used && typeof data.used === 'object') {
    for (const dk of Object.keys(log)) {
      const day = data.used[dk];
      if (!day || typeof day !== 'object') continue;
      const clean = {};
      for (const k of Object.keys(log[dk])) {
        if (Number.isFinite(day[k])) clean[k] = toInt(day[k], 0, 10000000, 0);
      }
      if (Object.keys(clean).length) used[dk] = clean;
    }
  }
  const prn = {};
  if (data.prn && typeof data.prn === 'object') {
    for (const [dk, day] of Object.entries(data.prn)) {
      if (!DATE_RE.test(dk) || !day || typeof day !== 'object') continue;
      const clean = {};
      for (const [mid, list] of Object.entries(day)) {
        if (!ID_RE.test(mid) || !Array.isArray(list)) continue;
        const ok = list
          .filter(r => r && typeof r === 'object' && Number.isFinite(r.at) && r.at > 0)
          .map(r => ({ at: r.at, used: toInt(r.used, 0, 10000000, 0) }));
        if (ok.length) clean[mid] = ok;
      }
      if (Object.keys(clean).length) prn[dk] = clean;
    }
  }
  // 복용 구간이 없던 예전 데이터(1.4.x 이하, 옛 백업)는 지금 설정으로 구간을 만든다
  for (const m of meds) if (!m.periods) m.periods = firstPeriods(m, log);
  return { meds, log, used, prn };
}

/* ── 복용 구간 ─────────────────────── */
function takenSlots(med, dk, log) {
  return SLOT_IDS.filter(s => log[dk] && log[dk][`${med.id}|${s}`]);
}
/* 새 약, 또는 구간 기록이 없던 예전 약의 첫 구간.
   비활성인 약은 언제 껐는지 알 수 없어 마지막으로 체크한 날까지 먹은 것으로 본다. */
function firstPeriods(med, log) {
  const slots = SLOT_IDS.filter(s => med.slots.includes(s));
  const from = med.created || '0000-00-00';
  let to = med.endDate;
  if (med.active === false) {
    const last = Object.keys(log).filter(dk => takenSlots(med, dk, log).length).sort().pop();
    if (!last) return [];
    if (!to || last < to) to = last;
  }
  if (!slots.length || (to && to < from)) return [];
  const periods = [{ from, to, slots }];
  return med.active === false ? planFromToday({ ...med, periods }, log) : periods;
}
/* 어제까지의 구간은 두고, 오늘부터는 약의 지금 설정(slots·active·endDate·deleted)으로 다시 만든다.
   오늘 이미 체크한 시간은 설정에서 빠져도 오늘까지는 남긴다. */
function planFromToday(med, log, oldEnd) {
  const today = dateKey(new Date());
  const yesterday = shiftDate(today, -1);
  const end = med.endDate;
  let out = med.periods.filter(p => p.from < today)
    .map(p => ({ ...p, to: !p.to || p.to > yesterday ? yesterday : p.to }));
  if (end && end < today) {
    // 종료일을 지난 날짜로 고친 경우: 뒤로 미뤘으면 늘리고, 당겼으면 그 뒤는 체크한 것만 남긴다
    const last = out[out.length - 1];
    if (oldEnd && oldEnd < end && last && last.to === oldEnd) last.to = end;
    out = out.filter(p => p.from <= end).map(p => ({ ...p, to: p.to > end ? end : p.to }));
    for (const dk of Object.keys(log).sort()) {
      const slots = takenSlots(med, dk, log);
      if (dk > end && dk < today && slots.length) out.push({ from: dk, to: dk, slots });
    }
  }
  const start = med.created && med.created > today ? med.created : today;
  const on = !med.deleted && med.active !== false && (!end || end >= start);
  const plan = on ? SLOT_IDS.filter(s => med.slots.includes(s)) : [];
  const planToday = start === today ? plan : [];
  const taken = takenSlots(med, today, log);
  let from = start;
  if (taken.some(s => !planToday.includes(s))) {
    out.push({ from: today, to: today, slots: SLOT_IDS.filter(s => planToday.includes(s) || taken.includes(s)) });
    if (start === today) from = shiftDate(today, 1);
  }
  if (plan.length && (!end || end >= from)) out.push({ from, to: end, slots: plan });
  // 이어지는 같은 구간은 합친다
  return out.reduce((acc, p) => {
    const prev = acc[acc.length - 1];
    if (prev && prev.to && shiftDate(prev.to, 1) === p.from && prev.slots.join() === p.slots.join()) prev.to = p.to;
    else acc.push(p);
    return acc;
  }, []);
}
function replan(med, oldEnd) {
  med.periods = planFromToday(med, state.log, oldEnd);
}
/* 그날 먹기로 한 시간들. 대상이 아닌 날이면 빈 배열 */
function slotsOn(med, dk) {
  const p = med.periods.find(p => p.from <= dk && (!p.to || dk <= p.to));
  return p ? p.slots : [];
}
function liveMeds() {
  return state.meds.filter(m => !m.deleted);
}
function dailyUse(med) {
  return med.dose * med.slots.length;
}
function daysLeft(med) {
  const use = dailyUse(med);
  if (use <= 0) return Infinity;
  return Math.floor(med.stock / use);
}
/* 종료일까지 앞으로 먹을 수량(오늘 이미 체크한 만큼은 뺀다). 종료일이 없으면 Infinity */
function remainingNeed(med) {
  if (!med.endDate) return Infinity;
  const today = dateKey(new Date());
  const start = med.created && med.created > today ? med.created : today;
  const days = Math.max(0, dayNo(med.endDate) - dayNo(start) + 1);
  const dayLog = state.log[today] || {};
  const taken = start === today ? med.slots.filter(s => dayLog[`${med.id}|${s}`]).length : 0;
  return Math.max(0, days * med.slots.length - taken) * med.dose;
}
/* 재고 부족: 남은 일수가 기준 이하이고, 종료일이 있으면 그날까지 먹을 양에도 모자랄 때 */
function isLow(med) {
  return daysLeft(med) <= (med.lowDays ?? 3) && med.stock < remainingNeed(med);
}

/* 약의 현재 상태: 'active'(복용 중) | 'paused'(수동 비활성) | 'ended'(기간 만료) */
function medStatus(med) {
  if (med.active === false) return 'paused';
  if (med.endDate && dateKey(new Date()) > med.endDate) return 'ended';
  return 'active';
}

/* ── 복용 체크 토글 ──────────────────
   dk 생략 시 오늘. 기록 탭에서 지난 날짜를 dk로 넘기면 소급 기록.
   소급 기록도 재고를 동일하게 차감/복구한다(그날 실제로 약을 먹었으면
   재고가 줄어 있어야 맞으므로). */
function toggleDose(medId, slotId, dk) {
  const med = state.meds.find(m => m.id === medId);
  if (!med) return;
  dk = dk || dateKey(new Date());
  if (!state.log[dk]) state.log[dk] = {};
  const k = `${medId}|${slotId}`;
  if (state.log[dk][k]) {
    // 체크 해제 → 체크할 때 실제로 뺀 만큼만 복구 (뺀 수량을 저장하지 않던 예전 기록은 1회 복용량)
    const day = state.used[dk] || {};
    med.stock += day[k] ?? med.dose;
    delete day[k];
    delete state.log[dk][k];
    if (dk === dateKey(new Date())) replan(med); // 지금 설정에 없는 시간이면 오늘에서 뺀다
  } else {
    state.log[dk][k] = Date.now();
    const amount = Math.min(med.stock, med.dose);   // 체크 → 재고 차감
    med.stock -= amount;
    (state.used[dk] = state.used[dk] || {})[k] = amount;
  }
  saveState();
  render();
}

/* ── 필요할 때 먹는 약의 기록 ──────────
   시간을 정하지 않은 약은 log가 아니라 state.prn에 먹은 시각을 쌓는다. */
function prnOf(medId, dk) {
  return (state.prn[dk] && state.prn[dk][medId]) || [];
}
function hasPrn(medId) {
  return Object.keys(state.prn).some(dk => prnOf(medId, dk).length);
}
function prnTimes(list) {
  return list.map(r => {
    const d = new Date(r.at);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  });
}
function takePrn(medId) {
  const med = state.meds.find(m => m.id === medId);
  if (!med) return false;
  const dk = dateKey(new Date());
  const list = prnOf(medId, dk);
  const last = list[list.length - 1];
  if (last && Math.abs(Date.now() - last.at) < 1500) return false; // 잘못 두 번 눌린 것은 한 번으로 친다
  const amount = Math.min(med.stock, med.dose);
  med.stock -= amount;
  (state.prn[dk] = state.prn[dk] || {})[medId] = [...list, { at: Date.now(), used: amount }];
  saveState();
  render();
  return true;
}
function undoPrn(medId) {
  const med = state.meds.find(m => m.id === medId);
  const dk = dateKey(new Date());
  const list = prnOf(medId, dk);
  if (!med || !list.length) return false;
  med.stock += list.pop().used;
  if (!list.length) delete state.prn[dk][medId];
  if (!Object.keys(state.prn[dk]).length) delete state.prn[dk];
  saveState();
  render();
  return true;
}

/* ── 마지막 백업 날짜 ──────────────────
   이 기기에서 백업한 날이므로 state·백업 파일·클라우드에 넣지 않고 따로 저장한다.
   backup = { last: 'YYYY-MM-DD'|null, snoozeUntil: 'YYYY-MM-DD'|null } */
const BACKUP_KEY = 'pill-tracker-backup';
const BACKUP_DAYS = 30;
const SNOOZE_DAYS = 7;
let backup = loadBackup();

function loadBackup() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(BACKUP_KEY)); } catch (e) { /* 없는 것으로 본다 */ }
  const date = v => (typeof v === 'string' && DATE_RE.test(v)) ? v : null;
  return { last: date(raw && raw.last), snoozeUntil: date(raw && raw.snoozeUntil) };
}
function saveBackup(last, snoozeUntil) {
  backup = { last, snoozeUntil };
  localStorage.setItem(BACKUP_KEY, JSON.stringify(backup));
  render();
}
function daysSince(dk) {
  return Math.max(0, dayNo(dateKey(new Date())) - dayNo(dk));
}
/* 마지막 백업(없으면 가장 오래된 기록)에서 30일이 지났는지 */
function backupDue() {
  if (!liveMeds().length) return false;
  if (backup.snoozeUntil && dateKey(new Date()) < backup.snoozeUntil) return false;
  const base = backup.last || [...Object.keys(state.log).filter(dk => Object.keys(state.log[dk]).length), ...Object.keys(state.prn)].sort()[0];
  return !!base && daysSince(base) >= BACKUP_DAYS;
}
function backupText() {
  if (!backup.last) return '아직 백업하지 않았어요';
  const [, m, d] = backup.last.split('-').map(Number);
  const n = daysSince(backup.last);
  return `마지막 백업: ${m}월 ${d}일 (${n === 0 ? '오늘' : `${n}일 전`})`;
}

/* ── 날짜별 복용 현황 ──────────────── */
function dayStatus(dk) {
  const todayK = dateKey(new Date());
  let expected = 0, taken = 0;
  const dayLog = state.log[dk] || {};
  for (const m of state.meds) {
    for (const s of slotsOn(m, dk)) {
      expected++;
      if (dayLog[`${m.id}|${s}`]) taken++;
    }
  }
  if (expected === 0) return 'none';
  if (dk > todayK) return 'future';
  if (taken === expected) return 'full';
  if (taken > 0) return 'partial';
  if (dk === todayK) return 'pending';
  return 'missed';
}

/* ── 렌더링: 공통 ──────────────────── */
const view = document.getElementById('view');
const headerTitle = document.getElementById('header-title');
const headerSub = document.getElementById('header-sub');

function render() {
  // 다시 그리면 삭제 버튼이 처음 모양으로 돌아가므로, 삭제 대기도 함께 푼다
  if (deleteArm) { clearTimeout(deleteArm.timer); deleteArm = null; }
  document.querySelectorAll('.tab-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === currentTab));
  if (currentTab === 'today') renderToday();
  else if (currentTab === 'meds') renderMeds();
  else renderHistory();
  // 화면 하단에 버전·배포일 표시
  view.insertAdjacentHTML('beforeend',
    `<div class="app-version">v${VERSION_LABEL} · ${BUILD_DATE}</div>`);
}

/* ── 렌더링: 시간선 (오늘·기록 공용) ─────
   시간대마다 마디 하나. kind: done(모두 복용) | next(다음 차례) | later(아직) | miss(못 먹은 날) */
const CHECK_SVG = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 7.5l3 3 6-7"/></svg>';
const CHEV_L = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg>';
const CHEV_R = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg>';
const CHEV_D = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6l5 5 5-5"/></svg>';
const PLUS_SVG = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M8 2.5v11M2.5 8h11"/></svg>';
const CAMERA_SVG = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.5a1.5 1.5 0 0 1 1.5-1.5h1.6l1.2-1.8h4.4l1.2 1.8H14a1.5 1.5 0 0 1 1.5 1.5v6.5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5z"/><circle cx="9" cy="9.6" r="2.6"/></svg>';

function tlSection(o) {
  return `
    <section class="tl-sec ${o.kind}${o.first ? ' first' : ''}${o.last ? ' last' : ''}">
      <div class="tl-rail">
        <span class="tl-up${o.upDone ? ' d' : ''}"></span>
        <span class="tl-dot"></span>
        <span class="tl-down${o.downDone ? ' d' : ''}"></span>
      </div>
      <div class="tl-main">
        ${o.foldSlot
          ? `<button class="tl-head fold" data-action="fold-slot" data-slot="${o.foldSlot}" aria-expanded="${o.open}">
               <span class="tl-label">${o.label}</span><span class="tl-right">${o.right}${CHEV_D}</span></button>`
          : `<div class="tl-head"><span class="tl-label">${o.label}</span>${o.right ? `<span class="tl-right">${o.right}</span>` : ''}</div>`}
        ${o.rows}
      </div>
    </section>`;
}

function doseRowHtml(m, slotId, done, dk) {
  const low = isLow(m);
  return `
    <button class="tl-row${done ? ' done' : ''}" data-action="toggle" data-med="${m.id}" data-slot="${slotId}" data-date="${dk}"
            role="checkbox" aria-checked="${done}">
      <span class="tl-body">
        <span class="tl-info">
          <span class="tl-name">${esc(m.name)}</span>
          ${m.note ? `<span class="tl-note">${esc(m.note)}</span>` : ''}
        </span>
        <span class="tl-meta${low ? ' low' : ''}">${m.dose}${esc(m.unit)} · <span class="num">${m.stock}</span>${esc(m.unit)} 남음</span>
      </span>
      <span class="tl-box${done ? ' on' : ''}">${done ? CHECK_SVG : ''}</span>
    </button>`;
}

// 체크하면 화면을 통째로 다시 그리므로, 화면 읽기 기능에 결과를 따로 알리고 포커스를 되돌린다
function toggleWithNotice(el, dk) {
  const { action, med, slot } = el.dataset;
  const hadFocus = document.activeElement === el;
  const name = el.querySelector('.tl-name').textContent;
  const checked = el.getAttribute('aria-checked') !== 'true';
  toggleDose(med, slot, dk);
  // 지금 설정에 없는 시간의 체크를 풀면 줄이 사라진다
  const row = view.querySelector(`[data-action="${action}"][data-med="${med}"][data-slot="${slot}"]`);
  if (row && hadFocus) row.focus({ preventScroll: true });
  document.getElementById('sr-status').textContent = `${name}, ${checked ? '체크함' : '체크 해제함'}`;
}

const ADD_BTNS = `
      <div class="add-btns">
         <button class="btn-accent" data-action="add">${PLUS_SVG}약 추가</button>
         <button class="btn-outline" data-action="rx-open">${CAMERA_SVG}약봉투로 추가</button>
       </div>`;

/* ── 렌더링: 필요할 때 먹는 약 ─────────── */
function prnSectionHtml(dk) {
  const meds = liveMeds().filter(m => !m.slots.length && medStatus(m) === 'active' && !(m.created && m.created > dk));
  if (!meds.length) return '';
  return `
    <section class="prn">
      <h2>필요할 때</h2>
      ${meds.map(m => {
        const times = prnTimes(prnOf(m.id, dk));
        return `
          <div class="prn-item">
            <div class="prn-row">
              <span class="tl-body">
                <span class="tl-info">
                  <span class="tl-name">${esc(m.name)}</span>
                  ${m.note ? `<span class="tl-note">${esc(m.note)}</span>` : ''}
                </span>
                <span class="tl-meta">${m.dose}${esc(m.unit)} · <span class="num">${m.stock}</span>${esc(m.unit)} 남음</span>
              </span>
              <button class="pill primary" data-action="prn-take" data-med="${m.id}" data-date="${dk}" aria-label="${esc(m.name)} 지금 먹음">지금 먹음</button>
            </div>
            ${times.length ? `
              <div class="prn-log">
                <span>오늘 <span class="num">${times.length}</span>회 · <span class="num">${times.join(', ')}</span></span>
                <button class="prn-undo" data-action="prn-undo" data-med="${m.id}" data-date="${dk}">마지막 기록 취소</button>
              </div>` : ''}
          </div>`;
      }).join('')}
    </section>`;
}

/* ── 렌더링: 오늘 탭 ───────────────── */
// 다 먹은 시간대는 접는다. 여기 든 시간대만 펴 둔다.
// 방금 체크한 시간대도 넣는다 — 누르자마자 접히면 다음 약이 손가락 밑으로 올라와 잘못 눌린다.
const openSlots = new Set();

function renderToday() {
  const now = new Date();
  headerTitle.textContent = '오늘';
  headerSub.className = 'header-sub';
  headerSub.textContent = `${now.getMonth() + 1}월 ${now.getDate()}일 ${WEEKDAYS[now.getDay()]}요일`;

  if (liveMeds().length === 0) {
    view.innerHTML = `
      <div class="empty-state">
        아직 등록된 약이 없습니다.<br>
        복용 중인 약을 추가해 주세요.
        ${ADD_BTNS}
      </div>`;
    return;
  }

  const tk = dateKey(now);
  const dayLog = state.log[tk] || {};

  // 오늘 복용 대상(활성 + 기간 내) 약만 집계
  const todayMeds = liveMeds().filter(m => slotsOn(m, tk).length);
  const prnHtml = prnSectionHtml(tk);
  if (todayMeds.length === 0) {
    view.innerHTML = prnHtml ? `<div class="empty-state small">오늘 정해진 시간에 먹을 약은 없어요.</div>${prnHtml}` : `
      <div class="empty-state">
        오늘 복용 예정인 약이 없어요.<br>
        <b>내 약</b> 탭에서 약을 추가하거나 활성화해 주세요.
      </div>`;
    return;
  }

  let expected = 0, taken = 0;
  for (const m of todayMeds) {
    for (const s of slotsOn(m, tk)) {
      expected++;
      if (dayLog[`${m.id}|${s}`]) taken++;
    }
  }

  // 진행 카드: 복용 1회마다 한 칸. 재고 부족은 카드 아래 한 줄(적게 남은 약부터)
  const lowMeds = todayMeds.filter(m => medStatus(m) === 'active' && isLow(m)).sort((a, b) => daysLeft(a) - daysLeft(b));
  const bar = Array.from({ length: expected }, (_, i) => `<i${i < taken ? ' class="on"' : ''}></i>`).join('');
  const prog = `
    <div class="prog">
      <div class="prog-top">
        <div class="prog-count">
          <span class="num prog-big">${taken}</span>
          <span class="num prog-of">/ ${expected}</span>
          <span class="prog-unit">${taken === expected ? '모두 복용 완료' : '회 복용'}</span>
        </div>
      </div>
      <div class="prog-bar" style="grid-template-columns:repeat(${expected},minmax(0,1fr))">${bar}</div>
    </div>
    ${lowMeds.length ? `<div class="low-line"><b>재고 부족 <span class="num">${lowMeds.length}</span></b><span class="low-names">${
      lowMeds.map(m => `${esc(m.name)} ${daysLeft(m)}일치`).join(', ')}</span></div>` : ''}`;

  // 시간선: 시간대마다 마디 하나
  const groups = SLOTS
    .map(slot => ({ slot, meds: todayMeds.filter(m => slotsOn(m, tk).includes(slot.id)) }))
    .filter(g => g.meds.length);
  const doneOf = g => g.meds.every(m => dayLog[`${m.id}|${g.slot.id}`]);
  const nextIdx = groups.findIndex(g => !doneOf(g));
  const tl = groups.map((g, i) => {
    const done = doneOf(g);
    const next = i === nextIdx;
    const open = !done || openSlots.has(g.slot.id);
    return tlSection({
      foldSlot: done ? g.slot.id : null,
      open,
      kind: done ? 'done' : next ? 'next' : 'later',
      label: g.slot.label,
      right: done ? `${g.meds.length}개 모두 복용` : next ? '다음 차례' : '',
      rows: open ? g.meds.map(m => doseRowHtml(m, g.slot.id, !!dayLog[`${m.id}|${g.slot.id}`], tk)).join('') : '',
      first: i === 0,
      last: i === groups.length - 1,
      upDone: i > 0 && doneOf(groups[i - 1]),
      downDone: done,
    });
  }).join('');

  view.innerHTML = `${prog}<div class="tl tl-today">${tl}</div>${prnHtml}`;
}

/* ── 렌더링: 내 약 탭 ──────────────── */
let expandedMed = null; // 펼쳐 둔 약 id (한 번에 하나)

function renderMeds() {
  headerTitle.textContent = '내 약';
  headerSub.className = 'header-sub';
  const meds = liveMeds();
  headerSub.textContent = `${meds.length}개 등록됨`;

  // 복용 중인 약과 쉬는 약(비활성·기간 만료)을 나눠 그린다
  let html = '', restHtml = '', restCount = 0;
  for (const m of meds) {
    const left = daysLeft(m);
    const low = isLow(m);
    const status = medStatus(m);
    const open = expandedMed === m.id;

    // 상태 칩
    const statusChip =
      status === 'paused' ? `<span class="chip off">비활성</span>` :
      status === 'ended'  ? `<span class="chip off">기간 만료</span>` : '';
    // 복용 기간 칩
    const periodChip = m.endDate
      ? `<span class="chip">~${m.endDate.slice(5).replace('-', '/')}까지</span>` : '';

    // 남은 수량: 복용 중이면 며칠치, 부족하면 경고 색
    const qty = status !== 'active' || left === Infinity
      ? `<span class="med-qty"><span class="num">${m.stock}</span>${esc(m.unit)} 남음</span>`
      : `<span class="med-qty${low ? ' low' : ''}"><span class="num">${m.stock}</span>${esc(m.unit)} · ${left}일치${low ? ' 남음' : ''}</span>`;

    // 상태별 액션 버튼
    let actions = '';
    if (status === 'active') {
      actions = `
        <button class="pill primary" data-action="refill" data-med="${m.id}">재고 조정</button>
        <button class="pill" data-action="edit" data-med="${m.id}">수정</button>
        <button class="pill" data-action="set-active" data-med="${m.id}" data-val="0">비활성화</button>
        <button class="pill danger" data-action="delete" data-med="${m.id}">삭제</button>`;
    } else if (status === 'paused') {
      actions = `
        <button class="pill" data-action="edit" data-med="${m.id}">수정</button>
        <button class="pill primary" data-action="set-active" data-med="${m.id}" data-val="1">활성화</button>
        <button class="pill danger" data-action="delete" data-med="${m.id}">삭제</button>`;
    } else { // ended
      actions = `
        <button class="pill" data-action="edit" data-med="${m.id}">수정</button>
        <button class="pill primary" data-action="restart-med" data-med="${m.id}">다시 시작</button>
        <button class="pill danger" data-action="delete" data-med="${m.id}">삭제</button>`;
    }

    const item = `
      <div class="med-item${open ? ' open' : ''}${status !== 'active' ? ' inactive' : ''}">
        <button class="med-row" data-action="med-expand" data-med="${m.id}" aria-expanded="${open}">
          <span class="med-line">
            <span class="med-name">${esc(m.name)}</span>
            ${qty}
          </span>
          <span class="med-chips">
            ${statusChip}
            ${m.slots.length
              ? m.slots.map(s => `<span class="chip${status === 'active' ? ' slot' : ''}">${slotLabel(s)}</span>`).join('')
              : `<span class="chip">필요할 때</span>`}
            <span class="chip">1회 ${m.dose}${esc(m.unit)}</span>
            ${periodChip}
          </span>
        </button>
        ${open ? `
          <div class="med-body">
            ${m.note ? `<div class="med-note">${esc(m.note)}</div>` : ''}
            <div class="med-actions">${actions}</div>
          </div>` : ''}
      </div>`;
    if (status === 'active') html += item;
    else { restHtml += item; restCount++; }
  }

  html = meds.length === 0
    ? `<div class="empty-state">복용 중인 약을 등록해 보세요.</div>`
    : (html ? `<div class="med-list">${html}</div>` : '')
      + (restCount
        ? `<div class="med-list rest">
             <div class="med-group-head">지금 먹지 않는 약 <span class="num">${restCount}</span></div>
             ${restHtml}
           </div>` : '');

  const backupNotice = backupDue() ? `
      <section class="notice">
        <b>${backup.last ? `백업한 지 ${daysSince(backup.last)}일이 지났어요` : '아직 백업하지 않았어요'}</b>
        <span>복약 기록은 이 기기에만 있어요. 백업 파일을 만들어 두세요.</span>
        <div class="sec-btns">
          <button class="pill primary" data-action="export-data">백업 내보내기</button>
          <button class="pill" data-action="backup-later">나중에</button>
        </div>
      </section>` : '';

  view.innerHTML =
      backupNotice
    + ADD_BTNS
    + html
    + syncCardHtml()
    + `<section class="sec">
         <h2>데이터 백업</h2>
         <div class="desc">
           복약 기록은 이 기기에만 저장됩니다. 가끔 백업 파일을 만들어
           <b>iCloud Drive(파일 앱)</b>에 저장해 두면, 기기를 바꾸거나
           실수로 데이터가 지워져도 안전하게 복원할 수 있어요.
         </div>
         <div class="backup-last">${backupText()}</div>
         <div class="sec-btns">
           <button class="pill" data-action="export-data">백업 내보내기</button>
           <button class="pill" data-action="import-data">백업 가져오기</button>
         </div>
       </section>`;
}

/* ── 렌더링: 기록 탭 ───────────────── */
function histRowHtml(m, slotId, took, past) {
  const missed = past && !took;
  const locked = past === null || m.deleted; // 앞날과 삭제한 약은 누를 수 없다
  const attrs = locked ? '' : ` data-action="toggle-history" data-med="${m.id}" data-slot="${slotId}"`;
  const inner = `
      <span class="tl-info"><span class="tl-name">${esc(m.name)}</span>${m.deleted ? '<span class="tl-note">삭제한 약</span>' : ''}</span>
      ${past === null ? '<span class="tl-status">예정</span>' : missed ? '<span class="tl-status no">안 먹음</span>' : ''}
      <span class="tl-box${took ? ' on' : missed ? ' warn' : ''}">${took ? CHECK_SVG : ''}</span>`;
  const cls = `tl-row${missed ? ' bold' : ''}`;
  const aria = ` role="checkbox" aria-checked="${took}"`;
  return locked ? `<div class="${cls}"${aria} aria-disabled="true">${inner}</div>` : `<button class="${cls}"${attrs}${aria}>${inner}</button>`;
}

function renderHistory() {
  const y = calCursor.getFullYear();
  const mo = calCursor.getMonth();
  headerTitle.textContent = '기록';
  headerSub.className = 'header-sub nav';
  headerSub.innerHTML =
    `<button class="hdr-nav" data-action="cal-prev" aria-label="이전 달">${CHEV_L}</button>
     <span><span class="num">${y}</span>년 <span class="num">${mo + 1}</span>월</span>
     <button class="hdr-nav" data-action="cal-next" aria-label="다음 달">${CHEV_R}</button>`;

  const firstWd = new Date(y, mo, 1).getDay();
  const lastDay = new Date(y, mo + 1, 0).getDate();
  const todayK = dateKey(new Date());

  let cells = WEEKDAYS.map(w => `<div class="cal-wd">${w}</div>`).join('');
  for (let i = 0; i < firstWd; i++) cells += `<div></div>`;
  for (let d = 1; d <= lastDay; d++) {
    const dk = dateKey(new Date(y, mo, d));
    const st = dayStatus(dk);
    const dotCls = { full: 'full', partial: 'part', missed: 'miss' }[st];
    const stText = { full: ', 모두 복용', partial: ', 일부 복용', missed: ', 안 먹음' }[st] || '';
    cells += `
      <button class="cal-day${dk > todayK ? ' future' : ''}${dk === selectedDate ? ' selected' : ''}${dk === todayK ? ' today-mark' : ''}"
              data-action="pick-day" data-date="${dk}"
              aria-label="${mo + 1}월 ${d}일${dk === todayK ? ', 오늘' : ''}${stText}" aria-pressed="${dk === selectedDate}">
        <span class="cn">${d}</span><span class="ct${dotCls ? ' ' + dotCls : ''}"></span>
      </button>`;
  }

  // 선택한 날짜 상세: 오늘 탭과 같은 시간선, 시간대별로 묶는다
  const selMeds = state.meds.filter(m => slotsOn(m, selectedDate).length);
  const selLog = state.log[selectedDate] || {};
  const isFuture = selectedDate > todayK;
  const isPast = selectedDate < todayK;
  const prnMeds = state.meds.filter(m => prnOf(m.id, selectedDate).length);
  let detail = '';
  if (selMeds.length === 0 && prnMeds.length === 0) {
    detail = `<div class="empty-state small">이 날짜의 기록이 없습니다.</div>`;
  } else if (selMeds.length) {
    const groups = SLOTS
      .map(slot => ({ slot, meds: selMeds.filter(m => slotsOn(m, selectedDate).includes(slot.id)) }))
      .filter(g => g.meds.length);
    detail = `<div class="tl">${groups.map((g, i) => {
      const allTaken = g.meds.every(m => selLog[`${m.id}|${g.slot.id}`]);
      return tlSection({
        kind: allTaken ? 'done' : (isPast ? 'miss' : 'later'),
        label: g.slot.label,
        right: allTaken ? '모두 복용' : '',
        rows: g.meds.map(m => histRowHtml(m, g.slot.id, !!selLog[`${m.id}|${g.slot.id}`], isFuture ? null : isPast)).join(''),
        first: i === 0,
        last: i === groups.length - 1,
        upDone: false,
        downDone: false,
      });
    }).join('')}</div>`;
  }
  // 필요할 때 먹은 약은 보여 주기만 한다. 달력의 점에는 넣지 않는다
  if (prnMeds.length) {
    detail += `
      <section class="prn">
        <h3>필요할 때</h3>
        ${prnMeds.map(m => {
          const times = prnTimes(prnOf(m.id, selectedDate));
          return `
            <div class="tl-row">
              <span class="tl-info"><span class="tl-name">${esc(m.name)}</span>${m.deleted ? '<span class="tl-note">삭제한 약</span>' : ''}</span>
              <span class="prn-times"><span class="num">${times.length}</span>회 · <span class="num">${times.join(', ')}</span></span>
            </div>`;
        }).join('')}
      </section>`;
  }

  const wd = WEEKDAYS[new Date(selectedDate + 'T00:00:00').getDay()];
  const [, sm, sd] = selectedDate.split('-').map(Number);
  view.innerHTML = `
    <div class="cal-grid">${cells}</div>
    <div class="cal-legend">
      <span><span class="ct full"></span>모두 복용</span>
      <span><span class="ct part"></span>일부 복용</span>
      <span><span class="ct miss"></span>안 먹음</span>
      <span class="today-key"><i></i>오늘</span>
    </div>
    <div class="day-detail">
      <h2>${sm}월 ${sd}일 ${wd}요일</h2>
      ${selMeds.some(m => !m.deleted) && !isFuture ? `<p class="detail-hint">항목을 누르면 복용 여부를 바꿀 수 있어요.</p>` : ''}
      ${detail}
    </div>`;
}

/* ── 모달: 약 추가/수정 ─────────────── */
const modalRoot = document.getElementById('modal-root');
// 약봉투 등록 창에서 고른 사진. 메모리에만 두고 저장하지 않는다(앱을 다시 불러오면 사라진다).
let rxPhoto = null;

function openMedForm(med, draft) {
  const isEdit = !!med;
  // sessionStorage에서 복원한 초안도 외부 데이터로 취급해 정규화
  const m = (draft && normalizeMed(draft)) || med
    || { name: '', dose: 1, unit: '정', slots: ['morning'], stock: 30, lowDays: 3, note: '' };

  ui.modal = { kind: 'med', medId: isEdit ? med.id : null, draft: { ...m } };
  saveUi();

  // 바깥을 눌러도 닫지 않는다(입력한 내용이 사라지지 않게). 닫기는 취소 버튼으로만
  modalRoot.innerHTML = `
    <div class="modal-overlay">
      <div class="modal-sheet pinned">
        <h2>${isEdit ? '약 정보 수정' : '새 약 추가'}</h2>
        <div class="field">
          <label for="f-name">약 이름</label>
          <input type="text" id="f-name" value="${esc(m.name)}" placeholder="예: 혈압약, 오메가3">
          <div class="slot-hint" id="name-hint" role="alert"></div>
        </div>
        <div class="field">
          <label>복용 시간 (해당하는 시간 모두 선택)</label>
          <div class="slot-picker">
            ${SLOTS.map(s => `
              <button type="button" class="slot-opt${m.slots.includes(s.id) ? ' on' : ''}"
                      data-action="slot-toggle" data-slot="${s.id}">${s.label}</button>
            `).join('')}
          </div>
          <div class="slot-hint" id="slot-hint"${m.slots.length ? ' style="display:none"' : ''}>복용 시간을 고르지 않으면 "필요할 때" 먹는 약으로 저장돼요</div>
        </div>
        <div class="field-row">
          <div class="field">
            <label for="f-dose">1회 복용량</label>
            <input type="number" class="num" id="f-dose" value="${m.dose}" min="1" inputmode="numeric">
          </div>
          <div class="field">
            <label for="f-unit">단위</label>
            <select id="f-unit">
              ${UNITS.map(u => `<option value="${u}"${u === m.unit ? ' selected' : ''}>${u}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="field-row">
          <div class="field">
            <label for="f-stock">현재 보유 수량</label>
            <input type="number" class="num" id="f-stock" value="${m.stock}" min="0" inputmode="numeric">
          </div>
          <div class="field">
            <label for="f-lowdays">며칠치 남으면 경고?</label>
            <input type="number" class="num" id="f-lowdays" value="${m.lowDays ?? 3}" min="1" inputmode="numeric">
          </div>
        </div>
        <div class="field">
          <label>복용 기간</label>
          <div class="slot-picker">
            <button type="button" class="slot-opt period-opt${m.endDate ? '' : ' on'}"
                    data-action="period-mode" data-mode="ongoing">계속 복용</button>
            <button type="button" class="slot-opt period-opt${m.endDate ? ' on' : ''}"
                    data-action="period-mode" data-mode="fixed">기간 지정</button>
          </div>
          <div id="period-detail"${m.endDate ? '' : ' style="display:none"'}>
            <div class="period-chips">
              ${[3, 5, 7, 14, 30].map(n =>
                `<button type="button" class="chip-btn" data-action="period-days" data-days="${n}">${n}일</button>`
              ).join('')}
            </div>
            <label class="period-label" for="f-enddate">복용 종료일 (이 날까지 복용)</label>
            <input type="date" class="num" id="f-enddate" value="${m.endDate || ''}">
          </div>
        </div>
        <div class="field">
          <label for="f-note">주의점</label>
          <textarea id="f-note" rows="3" maxlength="500" placeholder="예: 식후 30분, 졸음 주의">${esc(m.note || '')}</textarea>
        </div>
        <div class="modal-btns">
          <button class="btn-cancel" data-action="modal-close">취소</button>
          <button class="btn-save" data-action="med-save" data-med="${isEdit ? med.id : ''}">저장</button>
        </div>
      </div>
    </div>`;
}

/* 재고 조정 창: "추가"와 "줄이기"를 골라 수량만큼 늘리거나 줄인다. 0 아래로는 내려가지 않는다. */
const REFILL_DEFAULT = { add: 30, sub: 1 };

function refillResult(med, mode, amt) {
  return mode === 'sub' ? Math.max(0, med.stock - amt) : med.stock + amt;
}

function refillPreview(med, mode, amt) {
  return `조정 후 <span class="num">${refillResult(med, mode, amt)}</span>${esc(med.unit)}`;
}

function openRefillModal(med, mode = 'add', value) {
  if (mode !== 'sub') mode = 'add';
  const amt = value != null ? toInt(value, 0, 10000000, REFILL_DEFAULT[mode]) : REFILL_DEFAULT[mode];
  ui.modal = { kind: 'refill', medId: med.id, mode, value: amt };
  saveUi();
  modalRoot.innerHTML = `
    <div class="modal-overlay" data-action="modal-dismiss">
      <div class="modal-sheet">
        <h2>재고 조정 — ${esc(med.name)}</h2>
        <div class="field">
          <div class="slot-picker">
            <button type="button" class="slot-opt${mode === 'add' ? ' on' : ''}"
                    data-action="refill-mode" data-mode="add" data-med="${med.id}">추가</button>
            <button type="button" class="slot-opt${mode === 'sub' ? ' on' : ''}"
                    data-action="refill-mode" data-mode="sub" data-med="${med.id}">줄이기</button>
          </div>
        </div>
        <div class="field">
          <label for="f-refill">${mode === 'sub' ? '줄일' : '추가할'} 수량 (현재 <span class="num">${med.stock}</span>${esc(med.unit)})</label>
          <input type="number" class="num" id="f-refill" value="${amt}" min="1"${mode === 'sub' ? ` max="${med.stock}"` : ''} inputmode="numeric">
          <p class="detail-hint" id="refill-preview">${refillPreview(med, mode, amt)}</p>
        </div>
        <div class="modal-btns">
          <button class="btn-cancel" data-action="modal-close">취소</button>
          <button class="btn-save" data-action="refill-save" data-med="${med.id}">${mode === 'sub' ? '줄이기' : '추가'}</button>
        </div>
      </div>
    </div>`;
}

/* 수량을 입력할 때마다 "조정 후" 줄을 고치고, 새로고침 대비로 입력값을 저장한다. */
function refillInput() {
  const med = state.meds.find(m => m.id === ui.modal.medId);
  const input = document.getElementById('f-refill');
  if (!med || !input) return;
  const amt = Math.max(0, parseInt(input.value, 10) || 0);
  const pv = document.getElementById('refill-preview');
  if (pv) pv.innerHTML = refillPreview(med, ui.modal.mode, amt);
  ui.modal.value = amt;
  saveUi();
}

function closeModal() {
  rxPhoto = null;
  modalRoot.innerHTML = '';
  ui.modal = null;
  saveUi();
}

/* 입력 중인 모달 내용을 UI 상태에 저장 (새로고침 대비) */
function captureMedDraft() {
  if (!ui.modal || ui.modal.kind !== 'med') return;
  const get = id => document.getElementById(id);
  if (!get('f-name')) return;
  if (get('f-name').value.trim()) get('name-hint').textContent = '';
  const fixed = modalRoot.querySelector('.period-opt.on[data-mode="fixed"]');
  const endInput = get('f-enddate');
  ui.modal.draft = {
    name: get('f-name').value,
    dose: parseInt(get('f-dose').value, 10) || 1,
    unit: get('f-unit').value,
    stock: parseInt(get('f-stock').value, 10) || 0,
    lowDays: parseInt(get('f-lowdays').value, 10) || 3,
    slots: [...modalRoot.querySelectorAll('.slot-opt.on:not(.period-opt)')].map(b => b.dataset.slot),
    endDate: (fixed && endInput && endInput.value) ? endInput.value : null,
    note: get('f-note') ? get('f-note').value : '',
  };
  saveUi();
}

function saveMedForm(medId) {
  const name = document.getElementById('f-name').value.trim();
  const dose = Math.max(1, parseInt(document.getElementById('f-dose').value, 10) || 1);
  const unit = document.getElementById('f-unit').value;
  const stock = Math.max(0, parseInt(document.getElementById('f-stock').value, 10) || 0);
  const lowDays = Math.max(1, parseInt(document.getElementById('f-lowdays').value, 10) || 3);
  const slots = [...modalRoot.querySelectorAll('.slot-opt.on:not(.period-opt)')].map(b => b.dataset.slot);
  const fixed = modalRoot.querySelector('.period-opt.on[data-mode="fixed"]');
  const endInput = document.getElementById('f-enddate');
  const endDate = (fixed && endInput && endInput.value) ? endInput.value : null;
  const note = document.getElementById('f-note').value.slice(0, 500);

  if (!name) {
    document.getElementById('name-hint').textContent = '약 이름을 입력해 주세요.';
    document.getElementById('f-name').focus();
    return;
  }

  if (medId) {
    const med = state.meds.find(m => m.id === medId);
    const oldEnd = med.endDate;
    Object.assign(med, { name, dose, unit, stock, lowDays, slots, endDate, note });
    replan(med, oldEnd);
  } else {
    const med = normalizeMed({
      id: uid(), name, dose, unit, stock, lowDays, slots, endDate, note,
      active: true,
      created: dateKey(new Date()),
    });
    med.periods = firstPeriods(med, state.log);
    state.meds.push(med);
  }
  saveState();
  closeModal();
  render();
}

/* ── 모달: 약봉투로 약 등록 (rx.js 사용) ─────────
   ui.modal = { kind:'rx', step:'ask'|'review', reply, startDate, dispensedDate, items, skipped, over }
   skipped: 이름을 못 읽어 뺀 약의 수, over: 20개를 넘어 가져오지 못한 약의 수
   입력 도중에는 창 전체를 다시 그리지 않는다(포커스 유지). 토글·재고·종료일은 해당 요소만 고친다. */
const RX_UNSURE_FIELD = {
  name: 'name', amount: 'dose', unit: 'unit', timesPerDay: 'slots', slots: 'slots', days: 'days', caution: 'note',
};

function rxWarnTag(item, field) {
  const hit = (item.unsure || []).some(k => RX_UNSURE_FIELD[k] === field);
  return hit ? ' <span class="rx-warn-tag">확인 필요</span>' : '';
}

function rxEndText(item, startDate) {
  if (!item.slots || !item.slots.length) return '끝나는 날 없음';
  if (item.days == null) return '계속 복용';
  const end = window.Rx ? Rx.endDateFor(startDate, item.days) : null;
  return end ? `~${end.slice(5).replace('-', '/')}까지` : '계속 복용';
}

function openRxModal() {
  if (!window.Rx) { alert('등록 기능을 불러오지 못했어요. 앱을 다시 열어 주세요.'); return; }
  rxPhoto = null;
  ui.modal = { kind: 'rx', step: 'ask', reply: '', startDate: dateKey(new Date()), dispensedDate: null, items: [], skipped: 0, over: 0 };
  saveUi();
  renderRx();
}

function renderRx() {
  const md = ui.modal;
  if (!md || md.kind !== 'rx') return;
  modalRoot.innerHTML = md.step === 'review' ? rxReviewHtml(md) : rxAskHtml(md);
}

function rxAskHtml(md) {
  return `
    <div class="modal-overlay">
      <div class="modal-sheet">
        <h2>약봉투로 약 추가하기</h2>
        <section class="rx-step">
          <div class="rx-rail"><span class="rx-num num">1</span><span class="rx-line"></span></div>
          <div class="rx-body">
            <div class="rx-step-title">약봉투 사진을 찍거나 고르세요</div>
            <button type="button" class="rx-wide" data-action="rx-photo-pick">${CAMERA_SVG}사진 찍기 · 고르기</button>
            <div class="rx-photo-name" id="rx-photo-name">${esc(rxPhotoText())}</div>
            <p class="rx-guide">이름과 주민등록번호 부분은 가리고 찍어도 됩니다. 사진은 앱에 저장되지 않습니다.</p>
          </div>
        </section>
        <section class="rx-step">
          <div class="rx-rail"><span class="rx-num num">2</span><span class="rx-line"></span></div>
          <div class="rx-body">
            <div class="rx-step-title">AI 앱으로 보내세요</div>
            ${rxCanShare()
              ? `<button type="button" class="rx-share-btn" data-action="rx-share">사진과 함께 AI 앱으로 보내기</button>
                 <p class="rx-guide">공유 창에서 AI 앱(Claude, ChatGPT, Gemini 등)을 고르세요. 질문도 함께 복사됩니다. AI 앱이 안 보이면 앱 줄 끝의 "더 보기"에서 추가할 수 있습니다.</p>`
              : `<p class="rx-guide">이 기기에서는 사진을 바로 보낼 수 없습니다. 아래 질문을 복사한 뒤 AI 앱에서 사진을 첨부해 함께 보내세요.</p>`}
            <label class="lb" for="rx-prompt">보내기가 안 되면: 질문을 복사해 AI 앱에서 사진과 함께 직접 보내세요</label>
            <textarea id="rx-prompt" class="plain" rows="3" readonly>${esc(Rx.buildPrompt())}</textarea>
            <button type="button" class="rx-wide" data-action="rx-copy">질문 복사</button>
          </div>
        </section>
        <section class="rx-step">
          <div class="rx-rail"><span class="rx-num num">3</span></div>
          <div class="rx-body">
            <label class="rx-step-title" for="rx-reply">AI의 답을 붙여 넣으세요</label>
            <textarea id="rx-reply" class="plain" rows="6" maxlength="20000" placeholder="여기에 답을 붙여 넣기">${esc(md.reply)}</textarea>
            <button type="button" class="rx-wide" data-action="rx-paste">붙여 넣기</button>
          </div>
        </section>
        <div class="rx-msg" id="rx-msg" role="status"></div>
        <div class="rx-err" id="rx-err" role="alert"></div>
        <div class="modal-btns">
          <button class="btn-cancel" data-action="modal-close">취소</button>
          <button class="btn-save btn-ink" data-action="rx-parse">읽어 오기</button>
        </div>
      </div>
    </div>`;
}

function rxCardHtml(it, i, md) {
  const dup = it.name.trim() && liveMeds().some(m => m.name.trim() === it.name.trim());
  const units = UNITS.includes(it.unit) ? UNITS : [...UNITS, it.unit];
  return `
    <section class="rx-item" id="rx-card-${i}">
      <div class="rx-head">
        <label class="rx-on"><input type="checkbox" data-idx="${i}" data-f="on"${it.on ? ' checked' : ''}>등록</label>
        <span class="num rx-count">${i + 1} / ${md.items.length}</span>
      </div>
      <div class="rx-usage">약봉투: ${esc(it.usageText) || '(적힌 용법 없음)'}</div>
      ${dup ? '<div class="rx-warn">같은 이름의 약이 이미 있어요.</div>' : ''}
      <div class="field">
        <label for="rx-name-${i}">약 이름${rxWarnTag(it, 'name')}</label>
        <input type="text" id="rx-name-${i}" data-idx="${i}" data-f="name" value="${esc(it.name)}">
      </div>
      <div class="field">
        <label>복용 시간${rxWarnTag(it, 'slots')}</label>
        <div class="slot-picker">
          ${SLOTS.map(s => `
            <button type="button" class="slot-opt${it.slots.includes(s.id) ? ' on' : ''}"
                    data-action="slot-toggle" data-idx="${i}" data-slot="${s.id}">${s.label}</button>
          `).join('')}
        </div>
        ${it.irregular ? '<div class="rx-warn">매일 먹는 약이 아닐 수 있어요. 복용 시간을 직접 골라 주세요.</div>' : ''}
      </div>
      <div class="field-row">
        <div class="field">
          <label>1회 복용량${rxWarnTag(it, 'dose')}</label>
          <input type="number" class="num" data-idx="${i}" data-f="dose" value="${Number(it.dose)}" min="1" inputmode="numeric">
        </div>
        <div class="field">
          <label>단위${rxWarnTag(it, 'unit')}</label>
          <select data-idx="${i}" data-f="unit">
            ${units.map(u => `<option value="${esc(u)}"${u === it.unit ? ' selected' : ''}>${esc(u)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label>투약일수${rxWarnTag(it, 'days')} <span class="rx-end" id="rx-end-${i}">${esc(rxEndText(it, md.startDate))}</span></label>
          <input type="number" class="num" data-idx="${i}" data-f="days" value="${it.days == null ? '' : Number(it.days)}" min="1" max="365" inputmode="numeric" placeholder="비우면 계속 복용">
        </div>
        <div class="field">
          <label>재고</label>
          <input type="number" class="num" id="rx-stock-${i}" data-idx="${i}" data-f="stock" value="${it.stock == null ? '' : Number(it.stock)}" min="0" inputmode="numeric">
        </div>
      </div>
      <div class="field">
        <label>주의점${rxWarnTag(it, 'note')}</label>
        <textarea class="plain" rows="3" maxlength="500" data-idx="${i}" data-f="note">${esc(it.note)}</textarea>
      </div>
    </section>`;
}

function rxReviewHtml(md) {
  const n = md.items.filter(it => it.on).length;
  return `
    <div class="modal-overlay">
      <div class="modal-sheet">
        <h2>약봉투와 비교해 확인</h2>
        ${md.skipped ? `<div class="rx-warn rx-warn-top">AI가 이름을 읽지 못한 약 <span class="num">${md.skipped}</span>개는 뺐어요. 약봉투의 약 개수와 아래 <span class="num">${md.items.length}</span>개를 비교하고, 빠진 약은 사진을 다시 찍어 물어보거나 직접 추가해 주세요.</div>` : ''}
        ${md.over ? `<div class="rx-warn rx-warn-top">약이 <span class="num">${md.items.length}</span>개를 넘어, 뒤의 <span class="num">${md.over}</span>개는 가져오지 못했어요.</div>` : ''}
        <div class="field rx-start">
          <label for="rx-start">복용 시작일${md.dispensedDate ? ` <span class="rx-end">(조제일 <span class="num">${esc(md.dispensedDate)}</span>)</span>` : ''}</label>
          <input type="date" class="num" id="rx-start" value="${esc(md.startDate)}">
        </div>
        ${md.items.map((it, i) => rxCardHtml(it, i, md)).join('')}
        <div class="rx-btns">
          <button class="btn-save" id="rx-submit" data-action="rx-register">약봉투와 대조했어요 · ${n}개 등록</button>
          <div class="rx-btns-row">
            <button class="btn-cancel" data-action="modal-close">취소</button>
            <button class="btn-cancel" data-action="rx-back">다시 붙여 넣기</button>
          </div>
        </div>
      </div>
    </div>`;
}

function rxSetMsg(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function rxPhotoText() {
  return rxPhoto ? `선택한 사진: ${rxPhoto.name || '사진 1장'}` : '아직 고른 사진이 없어요.';
}

/* 이 기기가 파일 공유(공유 창)를 지원하는지. 실제 가능 여부는 보낼 때 사진으로 다시 확인한다 */
function rxCanShare() {
  return typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
}

function rxPhotoPicked(file) {
  if (!file || !ui.modal || ui.modal.kind !== 'rx') return;
  if (!/^image\//.test(file.type || '')) { rxSetMsg('rx-msg', '사진 파일을 골라 주세요.'); return; }
  rxPhoto = file;
  rxSetMsg('rx-photo-name', rxPhotoText());
  rxSetMsg('rx-msg', '');
}

/* 사진과 질문을 공유 창으로 넘긴다. 일부 앱은 함께 보낸 글을 버리므로 질문도 복사해 둔다 */
function rxSharePhoto() {
  if (!rxPhoto) { rxSetMsg('rx-msg', '먼저 약봉투 사진을 찍거나 골라 주세요.'); return; }
  const text = Rx.buildPrompt();
  const fail = () => rxSetMsg('rx-msg', '보내지 못했어요. 질문을 복사한 뒤 AI 앱에서 사진을 첨부해 직접 보내 주세요.');
  let can = false;
  try { can = rxCanShare() && navigator.canShare({ files: [rxPhoto] }); } catch (e) { can = false; }
  if (!can) { fail(); return; }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).catch(() => {});
  }
  navigator.share({ files: [rxPhoto], text })
    .then(() => rxSetMsg('rx-msg', '보냈어요. AI의 답을 복사해 돌아온 뒤 아래에 붙여 넣으세요.'))
    .catch(e => { if (!e || e.name !== 'AbortError') fail(); });
}

function rxCopyPrompt() {
  const text = Rx.buildPrompt();
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text)
      .then(() => rxSetMsg('rx-msg', '질문을 복사했어요.'))
      .catch(() => rxSetMsg('rx-msg', '복사하지 못했어요. 위 글 상자를 길게 눌러 복사해 주세요.'));
  } else {
    rxSetMsg('rx-msg', '복사하지 못했어요. 위 글 상자를 길게 눌러 복사해 주세요.');
  }
}

function rxPasteReply() {
  const fail = () => rxSetMsg('rx-msg', '붙여 넣지 못했어요. 칸을 길게 눌러 직접 붙여 넣어 주세요.');
  if (!(navigator.clipboard && navigator.clipboard.readText)) { fail(); return; }
  navigator.clipboard.readText().then(t => {
    const box = document.getElementById('rx-reply');
    if (!box || !ui.modal || ui.modal.kind !== 'rx') return;
    box.value = String(t).slice(0, 20000);
    ui.modal.reply = box.value;
    saveUi();
    rxSetMsg('rx-msg', '');
  }).catch(fail);
}

function rxParseReply() {
  const md = ui.modal;
  const box = document.getElementById('rx-reply');
  if (box) md.reply = box.value;
  const res = Rx.parseReply(md.reply, dateKey(new Date()));
  if (!res || !res.ok) {
    rxSetMsg('rx-err', (res && res.message) || '답을 읽지 못했어요.');
    saveUi();
    return;
  }
  md.dispensedDate = res.dispensedDate || null;
  md.startDate = dateKey(new Date());   // 기본값은 등록하는 날. 조제일은 옆에 참고로만 보여 준다
  md.items = res.items;
  md.skipped = rxCount(res.skipped);
  md.over = rxCount(res.over);
  md.step = 'review';
  saveUi();
  renderRx();
}

function rxRefreshItem(i) {
  const md = ui.modal;
  const it = md.items[i];
  if (!it.stockEdited) {
    it.stock = Rx.calcStock(it);
    const st = document.getElementById(`rx-stock-${i}`);
    if (st) st.value = it.stock == null ? '' : it.stock;
  }
  rxSetMsg(`rx-end-${i}`, rxEndText(it, md.startDate));
}

function rxUpdateCount() {
  const btn = document.getElementById('rx-submit');
  if (btn) btn.textContent = `약봉투와 대조했어요 · ${ui.modal.items.filter(it => it.on).length}개 등록`;
}

function rxSlotToggled(el) {
  const i = parseInt(el.dataset.idx, 10);
  const it = ui.modal.items[i];
  if (!it) return;
  const card = document.getElementById(`rx-card-${i}`);
  it.slots = SLOT_IDS.filter(id => card.querySelector(`.slot-opt.on[data-slot="${id}"]`));
  rxRefreshItem(i);
  saveUi();
}

function rxInput(e) {
  const md = ui.modal;
  const t = e.target;
  if (t.id === 'rx-reply') { md.reply = t.value; saveUi(); return; }
  if (t.id === 'rx-start') {
    if (DATE_RE.test(t.value)) {
      md.startDate = t.value;
      md.items.forEach((_, i) => rxSetMsg(`rx-end-${i}`, rxEndText(md.items[i], md.startDate)));
      saveUi();
    }
    return;
  }
  if (md.step !== 'review' || t.dataset.idx === undefined) return;
  const i = parseInt(t.dataset.idx, 10);
  const it = md.items[i];
  if (!it) return;
  switch (t.dataset.f) {
    case 'on': it.on = t.checked; rxUpdateCount(); break;
    case 'name': it.name = t.value.slice(0, 100); break;
    case 'note': it.note = t.value.slice(0, 500); break;
    case 'unit': it.unit = t.value; break;
    case 'dose': it.dose = toInt(t.value, 1, 100000, 1); rxRefreshItem(i); break;
    case 'days':
      it.days = t.value === '' ? null : toInt(t.value, 1, 365, 1);
      rxRefreshItem(i);
      break;
    case 'stock':
      it.stock = t.value === '' ? null : toInt(t.value, 0, 10000000, 0);
      it.stockEdited = true;
      break;
  }
  saveUi();
}

function rxRegister() {
  const md = ui.modal;
  const on = md.items.map((it, i) => ({ it, i })).filter(x => x.it.on);
  if (on.length === 0) return;
  if (!DATE_RE.test(md.startDate)) { document.getElementById('rx-start').focus(); return; }
  for (const { it, i } of on) {
    if (!it.name.trim()) { document.getElementById(`rx-name-${i}`).focus(); return; }
    if (it.slots.length && it.stock == null) { document.getElementById(`rx-stock-${i}`).focus(); return; }
  }
  // 하나라도 바꾸지 못하면(시작일이 없는 날짜 등) 일부만 저장되지 않게 전체를 멈춘다
  const meds = on.map(({ it }) => normalizeMed(Rx.toMed({ ...it, name: it.name.trim() }, md.startDate)));
  if (meds.some(m => !m)) { document.getElementById('rx-start').focus(); return; }
  for (const m of meds) m.periods = firstPeriods(m, state.log);
  state.meds.push(...meds);
  saveState();
  closeModal();
  render();
}

// 뺀 약의 수: 템플릿에 그대로 넣으므로 0 이상의 정수만 통과시킨다
function rxCount(v) {
  return Number.isInteger(v) && v > 0 && v <= 1000000 ? v : 0;
}

function restoreRxModal(raw) {
  const fallback = () => { ui.modal = null; saveUi(); };
  if (!window.Rx || !raw) { fallback(); return; }
  const today = dateKey(new Date());
  const items = Array.isArray(raw.items) ? Rx.normalizeItems(raw.items) : [];
  const step = (raw.step === 'review' && items.length) ? 'review' : 'ask';
  ui.modal = {
    kind: 'rx',
    step,
    reply: typeof raw.reply === 'string' ? raw.reply.slice(0, 20000) : '',
    startDate: (typeof raw.startDate === 'string' && DATE_RE.test(raw.startDate)) ? raw.startDate : today,
    dispensedDate: (typeof raw.dispensedDate === 'string' && DATE_RE.test(raw.dispensedDate)) ? raw.dispensedDate : null,
    items,
    skipped: step === 'review' ? rxCount(raw.skipped) : 0,
    over: step === 'review' ? rxCount(raw.over) : 0,
  };
  saveUi();
  renderRx();
}

/* ── 삭제 (두 번 탭 확인) ───────────── */
let deleteArm = null; // { medId, timer }

function handleDelete(medId, btn) {
  if (deleteArm && deleteArm.medId === medId) {
    clearTimeout(deleteArm.timer);
    deleteArm = null;
    // 지난 기록을 보여 주려고 약을 남겨 둔다. 보여 줄 날이 하루도 없으면 바로 지운다
    const med = state.meds.find(m => m.id === medId);
    if (med) {
      med.deleted = true;
      replan(med);
      if (!med.periods.length && !hasPrn(med.id)) state.meds = state.meds.filter(m => m !== med);
    }
    saveState();
    render();
    return;
  }
  if (deleteArm) clearTimeout(deleteArm.timer);
  btn.textContent = '한 번 더 누르면 삭제 (기록은 남음)';
  btn.classList.add('confirm-state');
  deleteArm = {
    medId,
    timer: setTimeout(() => { deleteArm = null; render(); }, 3000),
  };
}

/* ── 백업 내보내기 / 가져오기 ───────── */
async function exportData() {
  const json = JSON.stringify(state, null, 2);
  const filename = `복약백업-${dateKey(new Date())}.json`;
  const blob = new Blob([json], { type: 'application/json' });

  // iOS에서는 공유 시트(→ "파일에 저장" → iCloud Drive)가 가장 안정적
  if (navigator.canShare) {
    const file = new File([blob], filename, { type: 'application/json' });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: '복약 백업' });
        saveBackup(dateKey(new Date()), null);
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return; // 사용자가 취소
        // 공유 실패 시 아래 다운로드로 폴백
      }
    }
  }
  // PC 브라우저 등: 파일 다운로드
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  saveBackup(dateKey(new Date()), null);
}

function importData(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let data;
    try {
      data = JSON.parse(reader.result);
    } catch (e) {
      alert('백업 파일을 읽을 수 없습니다. 올바른 백업 파일인지 확인해 주세요.');
      return;
    }
    const norm = normalizeState(data);
    if (!norm) {
      alert('이 파일은 복약 백업 파일이 아닌 것 같습니다.');
      return;
    }
    const count = norm.meds.filter(m => !m.deleted).length;
    if (!confirm(`백업에서 약 ${count}개를 불러옵니다.\n현재 기기의 데이터는 백업 내용으로 덮어쓰여집니다. 계속할까요?`)) {
      return;
    }
    state = norm;
    saveState();
    render();
    alert(`복원 완료! 약 ${count}개를 불러왔습니다.`);
  };
  reader.readAsText(file);
}

// 숨김 파일 입력: 가져오기 버튼이 누르면 파일 선택창을 띄움
// 약봉투 사진 입력. 옛 index.html이 캐시에 남아 요소가 없을 수 있으니 없어도 앱이 멈추지 않게 한다
const rxPhotoInput = document.getElementById('rx-photo-input');
if (rxPhotoInput) {
  rxPhotoInput.addEventListener('change', () => {
    const f = rxPhotoInput.files && rxPhotoInput.files[0];
    rxPhotoInput.value = ''; // 같은 사진을 다시 고를 수 있게
    rxPhotoPicked(f);
  });
}

const importInput = document.getElementById('import-file');
importInput.addEventListener('change', () => {
  if (importInput.files && importInput.files[0]) {
    importData(importInput.files[0]);
  }
  importInput.value = ''; // 같은 파일 다시 선택 가능하도록 초기화
});

/* ── 클라우드 동기화 UI ─────────────── */
function syncCardHtml() {
  if (sync.mode === 'cloud') {
    const badge = {
      connecting: ['연결 중…', ''],
      synced:     ['동기화됨', ' slot'],
      error:      ['연결 오류', ' warn'],
      local:      ['대기 중', ''],
    }[syncStatus] || ['동기화됨', ' slot'];
    return `
      <section class="sec">
        <div class="sec-head">
          <h2>클라우드 동기화</h2>
          <span class="chip${badge[1]}">${badge[0]}</span>
        </div>
        <div class="desc">
          약을 체크할 때마다 클라우드에 자동 저장되고, 같은 동기화 코드를
          넣은 다른 기기와 실시간으로 공유됩니다.
        </div>
        ${syncStatus === 'error' ? `<div class="sec-err">
          연결에 실패했습니다. 인터넷 연결과 Firebase 설정을 확인해 주세요.</div>` : ''}
        <div class="sec-btns">
          <button class="pill" data-action="sync-showcode">동기화 코드 보기</button>
          <button class="pill danger" data-action="sync-off">동기화 끄기</button>
        </div>
      </section>`;
  }
  return `
    <section class="sec">
      <div class="sec-head">
        <h2>클라우드 동기화</h2>
        <span class="chip">로컬 전용</span>
      </div>
      <div class="desc">
        지금은 이 기기에만 데이터가 저장됩니다. 클라우드 동기화를 켜면
        기록할 때마다 자동 저장되고 여러 기기에서 같은 기록을 볼 수 있어요.
        (무료 Firebase 계정이 필요합니다.)
      </div>
      <div class="sec-btns">
        <button class="pill" data-action="sync-setup">클라우드 동기화 설정</button>
      </div>
    </section>`;
}

// Firebase 설정 스니펫(또는 JSON)에서 설정 객체를 추출.
// 붙여넣은 텍스트를 코드로 실행하지 않는다(eval/Function 금지 — CSP에서도 막힘).
// 콘솔이 주는 JS 객체 리터럴 형태는 텍스트 변환으로 JSON에 맞춘 뒤 파싱한다.
const FB_KEYS = ['apiKey', 'authDomain', 'projectId', 'storageBucket',
  'messagingSenderId', 'appId', 'measurementId', 'databaseURL'];
function parseFirebaseConfig(text) {
  let t = (text || '').trim();
  const m = t.match(/\{[\s\S]*\}/);
  if (m) t = m[0];
  let obj = null;
  try { obj = JSON.parse(t); }
  catch (e) {
    const json = t
      .replace(/^\s*\/\/.*$/gm, '')                              // 줄 단위 주석
      .replace(/'([^'\\]*)'/g, '"$1"')                           // 'x' → "x"
      .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')    // 따옴표 없는 키
      .replace(/,\s*}/g, '}');                                   // 끝 쉼표
    try { obj = JSON.parse(json); }
    catch (e2) { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;
  // 알려진 키의 문자열 값만 남긴다
  const config = {};
  for (const k of FB_KEYS) {
    if (typeof obj[k] === 'string' && obj[k]) config[k] = obj[k];
  }
  if (!config.apiKey || !config.projectId) return null;
  return config;
}

function openSyncModal(draft) {
  // 설정값을 복사하러 다른 앱에 다녀와도 남도록 입력 내용을 저장한다(새로고침 대비)
  const text = (k, n) => (draft && typeof draft[k] === 'string' ? draft[k].slice(0, n) : '');
  ui.modal = { kind: 'sync', config: text('config', 5000), code: text('code', 100) };
  saveUi();
  modalRoot.innerHTML = `
    <div class="modal-overlay">
      <div class="modal-sheet">
        <h2>클라우드 동기화 설정</h2>
        <div class="desc" style="margin-bottom:16px">
          Firebase 콘솔에서 복사한 <b>firebaseConfig</b> 값을 붙여넣으세요.
          (설정 방법은 README의 안내를 참고하세요.)
        </div>
        <div class="field">
          <label for="f-fbconfig">Firebase 설정</label>
          <textarea id="f-fbconfig" class="code" rows="6" placeholder='{ "apiKey": "...", "authDomain": "...", "projectId": "...", "appId": "..." }'>${esc(ui.modal.config)}</textarea>
        </div>
        <div class="field">
          <label for="f-synccode">다른 기기에서 쓰던 동기화 코드가 있나요? (없으면 비워두세요)</label>
          <input type="text" id="f-synccode" value="${esc(ui.modal.code)}" placeholder="기존 코드 입력 (선택)">
        </div>
        <div class="modal-btns">
          <button class="btn-cancel" data-action="modal-close">취소</button>
          <button class="btn-save" data-action="sync-connect">연결</button>
        </div>
      </div>
    </div>`;
}

async function connectCloudFromModal() {
  const config = parseFirebaseConfig(document.getElementById('f-fbconfig').value);
  if (!config) {
    alert('Firebase 설정을 읽을 수 없습니다. firebaseConfig 전체를 붙여넣었는지 확인해 주세요.');
    return;
  }
  const existingCode = document.getElementById('f-synccode').value.trim().toLowerCase();
  if (existingCode && !/^[0-9a-f]{32}$/.test(existingCode)) {
    alert('동기화 코드 형식이 올바르지 않습니다. 32자리 코드를 그대로 붙여넣어 주세요.');
    return;
  }
  const joining = !!existingCode;
  if (joining &&
      !confirm('기존 코드로 연결하면 이 기기의 현재 데이터는 클라우드 데이터로 대체됩니다. 계속할까요?')) {
    return;
  }

  const code = existingCode || Cloud.randomCode();
  closeModal();

  const res = await Cloud.start(config, code, {
    onStatus: onCloudStatus,
    onRemote: applyRemote,
  });
  if (!res.ok) {
    alert('연결 실패: ' + (res.error || '알 수 없는 오류') +
          '\n\nFirebase 설정과 Firestore/익명 로그인 활성화 여부를 확인해 주세요.');
    sync = { mode: 'local' };
    saveSync();
    render();
    return;
  }

  sync = { mode: 'cloud', config, code };
  saveSync();

  if (joining) {
    if (res.existed && res.data) applyRemote(res.data);  // 클라우드 데이터 받기
  } else {
    await Cloud.push(state);                              // 이 기기 데이터 올리기
  }
  render();
  if (!joining) showSyncCode();  // 새로 만든 코드는 바로 보여줘서 다른 기기에 입력하게 함
}

function disableCloud() {
  if (!confirm('클라우드 동기화를 끕니다. 이 기기의 데이터는 그대로 남아 있고, 더 이상 자동 저장되지 않습니다. 계속할까요?')) return;
  if (window.Cloud) Cloud.stop();
  sync = { mode: 'local' };
  saveSync();
  syncStatus = 'local';
  render();
}

function showSyncCode() {
  if (!sync.code) return;
  modalRoot.innerHTML = `
    <div class="modal-overlay" data-action="modal-dismiss">
      <div class="modal-sheet">
        <h2>동기화 코드</h2>
        <div class="desc" style="margin-bottom:12px">
          다른 기기(아이패드 등)에서 같은 기록을 보려면, 그 기기의 클라우드
          설정에서 아래 코드를 입력하세요. <b>이 코드는 비밀번호처럼 다루세요.</b>
        </div>
        <div class="sync-code-box" id="sync-code-text">${esc(sync.code)}</div>
        <div class="modal-btns">
          <button class="btn-cancel" data-action="modal-close">닫기</button>
          <button class="btn-save" data-action="sync-copycode">코드 복사</button>
        </div>
      </div>
    </div>`;
}

/* ── 이벤트 위임 ───────────────────── */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;

  switch (action) {
    case 'toggle':
      // 화면을 그린 뒤 날짜가 바뀌었으면 기록하지 않고 새 날짜 화면부터 보여 준다
      if (el.dataset.date !== dateKey(new Date())) {
        refreshIfNewDay();
        alert('날짜가 바뀌어 오늘 화면을 새로 열었어요. 어제 먹은 약은 기록 탭에서 체크해 주세요.');
        break;
      }
      openSlots.add(el.dataset.slot);
      toggleWithNotice(el);
      break;
    case 'prn-take':
    case 'prn-undo': {
      if (el.dataset.date !== dateKey(new Date())) {
        refreshIfNewDay();
        alert('날짜가 바뀌어 오늘 화면을 새로 열었어요.');
        break;
      }
      const name = el.closest('.prn-item').querySelector('.tl-name').textContent;
      const take = action === 'prn-take';
      if (take ? takePrn(el.dataset.med) : undoPrn(el.dataset.med)) {
        document.getElementById('sr-status').textContent = `${name}, ${take ? '먹음으로 기록함' : '마지막 기록 취소함'}`;
      }
      break;
    }
    case 'backup-later':
      saveBackup(backup.last, shiftDate(dateKey(new Date()), SNOOZE_DAYS));
      break;
    case 'fold-slot':
      if (!openSlots.delete(el.dataset.slot)) openSlots.add(el.dataset.slot);
      render();
      break;
    case 'toggle-history':
      toggleWithNotice(el, selectedDate);
      break;
    case 'add':
      openMedForm(null);
      break;
    case 'rx-open': openRxModal(); break;
    case 'med-expand':
      expandedMed = expandedMed === el.dataset.med ? null : el.dataset.med;
      render();
      break;
    case 'rx-photo-pick':
      if (rxPhotoInput) rxPhotoInput.click();
      else rxSetMsg('rx-msg', '사진을 고를 수 없어요. 앱을 다시 열어 주세요.');
      break;
    case 'rx-share': rxSharePhoto(); break;
    case 'rx-copy': rxCopyPrompt(); break;
    case 'rx-paste': rxPasteReply(); break;
    case 'rx-parse': rxParseReply(); break;
    case 'rx-register': rxRegister(); break;
    case 'rx-back':
      ui.modal.step = 'ask';
      saveUi();
      renderRx();
      break;
    case 'export-data':
      exportData();
      break;
    case 'import-data':
      importInput.click();
      break;
    case 'sync-setup':
      openSyncModal();
      break;
    case 'sync-connect':
      connectCloudFromModal();
      break;
    case 'sync-off':
      disableCloud();
      break;
    case 'sync-showcode':
      showSyncCode();
      break;
    case 'sync-copycode':
      if (navigator.clipboard && sync.code) {
        navigator.clipboard.writeText(sync.code)
          .then(() => alert('동기화 코드를 복사했습니다.'))
          .catch(() => alert('복사에 실패했습니다. 코드를 직접 선택해 복사해 주세요.'));
      }
      break;
    case 'edit':
      openMedForm(state.meds.find(m => m.id === el.dataset.med));
      break;
    case 'delete':
      handleDelete(el.dataset.med, el);
      break;
    case 'refill':
      openRefillModal(state.meds.find(m => m.id === el.dataset.med));
      break;
    case 'refill-mode': {
      const med = state.meds.find(m => m.id === el.dataset.med);
      if (med && ui.modal && ui.modal.mode !== el.dataset.mode) openRefillModal(med, el.dataset.mode);
      break;
    }
    case 'refill-save': {
      const med = state.meds.find(m => m.id === el.dataset.med);
      if (!med) { closeModal(); render(); break; }
      const mode = ui.modal && ui.modal.mode === 'sub' ? 'sub' : 'add';
      const amt = Math.max(0, parseInt(document.getElementById('f-refill').value, 10) || 0);
      med.stock = refillResult(med, mode, amt);
      saveState();
      closeModal();
      render();
      break;
    }
    case 'med-save':
      saveMedForm(el.dataset.med || null);
      break;
    case 'modal-close':
      closeModal();
      break;
    case 'modal-dismiss':
      if (e.target === el) closeModal(); // 시트 바깥 탭만 닫기
      break;
    case 'slot-toggle':
      el.classList.toggle('on');
      if (ui.modal && ui.modal.kind === 'rx') { rxSlotToggled(el); break; }
      {
        const hint = document.getElementById('slot-hint');
        if (hint) hint.style.display = modalRoot.querySelector('.slot-opt.on:not(.period-opt)') ? 'none' : '';
      }
      captureMedDraft();
      break;
    case 'period-mode': {
      modalRoot.querySelectorAll('.period-opt').forEach(b => b.classList.remove('on'));
      el.classList.add('on');
      const detail = document.getElementById('period-detail');
      const endInput = document.getElementById('f-enddate');
      if (el.dataset.mode === 'fixed') {
        detail.style.display = '';
        if (!endInput.value) endInput.value = shiftDate(dateKey(new Date()), 4); // 기본 5일치
      } else {
        detail.style.display = 'none';
      }
      captureMedDraft();
      break;
    }
    case 'period-days': {
      const n = parseInt(el.dataset.days, 10) || 1;
      document.getElementById('f-enddate').value = shiftDate(dateKey(new Date()), n - 1);
      captureMedDraft();
      break;
    }
    case 'set-active': {
      const med = state.meds.find(m => m.id === el.dataset.med);
      if (med) { med.active = el.dataset.val === '1'; replan(med); saveState(); render(); }
      break;
    }
    case 'restart-med': {
      const med = state.meds.find(m => m.id === el.dataset.med);
      if (med) { med.active = true; med.endDate = null; replan(med); saveState(); render(); }
      break;
    }
    case 'cal-prev':
      calCursor = new Date(calCursor.getFullYear(), calCursor.getMonth() - 1, 1);
      render();
      break;
    case 'cal-next':
      calCursor = new Date(calCursor.getFullYear(), calCursor.getMonth() + 1, 1);
      render();
      break;
    case 'pick-day':
      selectedDate = el.dataset.date;
      render();
      break;
  }
});

// 모달 안에서 타이핑할 때마다 임시 저장
function onModalInput(e) {
  if (ui.modal && ui.modal.kind === 'rx') rxInput(e);
  else if (ui.modal && ui.modal.kind === 'refill') refillInput();
  else if (ui.modal && ui.modal.kind === 'sync') {
    ui.modal.config = document.getElementById('f-fbconfig').value;
    ui.modal.code = document.getElementById('f-synccode').value;
    saveUi();
  } else captureMedDraft();
}
modalRoot.addEventListener('input', onModalInput);
modalRoot.addEventListener('change', onModalInput);

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    // 탭을 바꾸면 맨 위부터 보여 준다(앞 탭에서 내린 만큼 내려가 있지 않게)
    if (btn.dataset.tab !== currentTab) window.scrollTo(0, 0);
    if (btn.dataset.tab !== currentTab) openSlots.clear();
    currentTab = btn.dataset.tab;
    ui.tab = currentTab;
    saveUi();
    if (currentTab === 'history') {
      calCursor = startOfMonth(new Date());
      selectedDate = dateKey(new Date());
    }
    render();
  });
});

/* ── 자정 넘김 대응: 앱이 떠 있는 채로 날짜가 바뀌면 갱신 ── */
let lastDay = dateKey(new Date());
function refreshIfNewDay() {
  const nowDay = dateKey(new Date());
  if (nowDay === lastDay) return;
  lastDay = nowDay;
  openSlots.clear();
  render();
}
setInterval(refreshIfNewDay, 60 * 1000);
// 다른 앱에 갔다 돌아오면 1분을 기다리지 않고 바로 확인한다
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshIfNewDay();
});

/* ── 서비스 워커 등록 (https/localhost에서만) ── */
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  // 새 버전이 대기 중이면 배너를 띄우고, 사용자가 누르면 교체 후 한 번만 새로고침한다.
  // 배너는 render() 밖(body 직속)에 두어 다시 그려져도 사라지지 않는다.
  let reloading = false;
  // 처음 설치할 때도 clients.claim() 때문에 controllerchange 가 온다. 그때는 새로고침하지 않는다.
  const hadController = !!navigator.serviceWorker.controller;
  const showUpdateBanner = (worker) => {
    if (document.getElementById('update-banner')) return;
    const bar = document.createElement('div');
    bar.id = 'update-banner';
    bar.className = 'update-banner';
    bar.setAttribute('role', 'status');
    const msg = document.createElement('span');
    msg.textContent = '새 버전이 있습니다';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '새로고침';
    btn.addEventListener('click', () => {
      btn.disabled = true;
      worker.postMessage({ type: 'SKIP_WAITING' });
    });
    bar.append(msg, btn);
    document.body.appendChild(bar);
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || !hadController) return;
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register('sw.js').then(reg => {
    if (reg.waiting && navigator.serviceWorker.controller) showUpdateBanner(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) showUpdateBanner(nw);
      });
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch(() => {});
}

render();

/* 새로고침 전에 입력 중이던 모달 복원 */
if (ui.modal) {
  if (ui.modal.kind === 'med') {
    const med = ui.modal.medId ? state.meds.find(m => m.id === ui.modal.medId) : null;
    if (ui.modal.medId && !med) {
      ui.modal = null; saveUi();           // 수정 중이던 약이 삭제된 경우
    } else {
      openMedForm(med, ui.modal.draft);
    }
  } else if (ui.modal.kind === 'rx') {
    restoreRxModal(ui.modal);
  } else if (ui.modal.kind === 'sync') {
    openSyncModal(ui.modal);
  } else if (ui.modal.kind === 'refill') {
    const med = state.meds.find(m => m.id === ui.modal.medId);
    if (med) openRefillModal(med, ui.modal.mode, ui.modal.value);
    else { ui.modal = null; saveUi(); }
  }
}

/* 클라우드 모드로 설정돼 있으면 자동 연결 시도 */
resumeCloud();
