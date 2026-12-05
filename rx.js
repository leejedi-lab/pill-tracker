/* rx.js — 약봉투 읽기: 질문문 만들기, AI 답 읽기와 검증, 앱의 약으로 바꾸기.
 * 화면·네트워크를 건드리지 않는 순수 함수만 둔다. 브라우저는 window.Rx, Node는 module.exports.
 * 명세: docs/specs/0002-rx-sheet-import.md */
(function (root) {
  'use strict';

  // ── 상수 ────────────────────────────────────────────────────
  var UNITS = ['정', '캡슐', '포', 'ml', '회분'];
  var SLOT_IDS = ['morning', 'noon', 'evening', 'night'];
  var PASS_UNITS = ['정', '캡슐', '포', 'ml'];           // 그대로 옮기는 단위('회분' 제외)
  var SCHEDULES = ['daily', 'prn', 'other'];
  var UNSURE_FIELDS = ['name', 'amount', 'unit', 'timesPerDay', 'slots', 'days', 'caution'];
  var SLOTS_BY_TIMES = {
    1: ['morning'],
    2: ['morning', 'evening'],
    3: ['morning', 'noon', 'evening'],
    4: ['morning', 'noon', 'evening', 'night']
  };
  var DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  var MAX_ITEMS = 20;
  var MAX_SCAN = 200;            // 거대한 배열이 와도 이만큼만 훑는다
  var MAX_REPLY = 200000;        // 붙여 넣은 글의 최대 길이
  var LIM = { name: 100, unit: 20, usageText: 200, note: 500, caution: 500 };
  var DOSE_MAX = 100000, STOCK_MAX = 10000000, DAYS_MAX = 365, AMOUNT_MAX = 1000;
  var DISPENSE_WINDOW = 60;      // 조제일은 오늘 이전 60일 안

  var hasOwn = Object.prototype.hasOwnProperty;
  // ── 기본 도구 ───────────────────────────────────────────────
  function isObj(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }
  /** 자기 속성만 읽는다(상속된 constructor·__proto__ 등은 무시) */
  function own(o, k) {
    return isObj(o) && hasOwn.call(o, k) ? o[k] : undefined;
  }
  /** 길이를 자른다. 끝에 반쪽 서로게이트가 남으면 뗀다 */
  function cut(s, n) {
    if (s.length <= n) return s;
    s = s.slice(0, n);
    var c = s.charCodeAt(s.length - 1);
    if (c >= 0xd800 && c <= 0xdbff) s = s.slice(0, -1);
    return s;
  }
  /** 한 줄 글: 제어 문자·줄 바꿈을 공백으로, 앞뒤 공백 제거 */
  function line(v, n) {
    if (typeof v !== 'string') return '';
    v = cut(v, n * 4);
    v = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
    return cut(v, n).trim();
  }
  /** 여러 줄 글: 줄 바꿈은 \n으로 남기고 나머지 제어 문자 제거 */
  function multi(v, n) {
    if (typeof v !== 'string') return '';
    v = cut(v, n * 4);
    v = v.replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n')
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
      .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return cut(v, n).trim();
  }
  /** 숫자 또는 숫자 글 → 유한한 수. 아니면 null */
  function num(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string') {
      var s = v.trim();
      if (s.length > 30 || !/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
      var n = Number(s);
      return isFinite(n) ? n : null;
    }
    return null;
  }
  /** lo..hi의 정수. 아니면 null (반올림하지 않는다) */
  function intIn(v, lo, hi) {
    var n = num(v);
    return n !== null && Math.floor(n) === n && n >= lo && n <= hi ? n : null;
  }
  /** 화면 입력용: 반올림한 뒤 lo..hi로 맞춘다. 수가 아니면 null */
  function clampInt(v, lo, hi) {
    var n = num(v);
    if (n === null) return null;
    n = Math.round(n);
    return n < lo ? lo : n > hi ? hi : n;
  }
  function slotList(v) {
    if (!Array.isArray(v)) return [];
    var seen = {};
    var len = Math.min(v.length, MAX_SCAN);
    for (var i = 0; i < len; i++) {
      var s = v[i];
      if (typeof s === 'string' && SLOT_IDS.indexOf(s) >= 0) seen[s] = true;
    }
    return SLOT_IDS.filter(function (s) { return seen[s] === true; });
  }
  function unsureList(v) {
    if (!Array.isArray(v)) return [];
    var seen = {};
    var len = Math.min(v.length, MAX_SCAN);
    for (var i = 0; i < len; i++) {
      var s = v[i];
      if (typeof s === 'string' && UNSURE_FIELDS.indexOf(s) >= 0) seen[s] = true;
    }
    return UNSURE_FIELDS.filter(function (s) { return seen[s] === true; });
  }

  // ── 날짜(로컬 날짜만, UTC 변환 없음) ────────────────────────
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function keyOf(d) {
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  /** 'YYYY-MM-DD' → [y, m, d]. 없는 날짜(2026-02-30)는 null */
  function parseKey(v) {
    if (typeof v !== 'string') return null;
    var m = DATE_RE.exec(v);
    if (!m) return null;
    var y = +m[1], mo = +m[2], d = +m[3];
    if (y < 1900 || y > 2999) return null;
    var dt = new Date(y, mo - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return [y, mo, d];
  }
  function addDays(p, n) {
    return keyOf(new Date(p[0], p[1] - 1, p[2] + n));
  }

  /** 시작일 + days − 1. days가 null이거나 시작일이 잘못이면 null */
  function endDateFor(startDate, days) {
    var p = parseKey(startDate);
    var d = intIn(days, 1, DAYS_MAX);
    if (!p || d === null) return null;
    return addDays(p, d - 1);
  }

  // ── 질문문 ──────────────────────────────────────────────────
  function buildPrompt() {
    var example = {
      dispensedDate: '2026-12-01',
      meds: [
        {
          name: '예시정10밀리그램',
          amount: 1, unit: '정', timesPerDay: 3, slots: [], days: 5,
          schedule: 'daily',
          usageText: '1회 1정 1일 3회 5일분 식후 30분',
          caution: '소염진통제. 위장장애가 나타날 수 있어요. 실온보관',
          unsure: []
        },
        {
          name: '예시캡슐',
          amount: 0.5, unit: '정', timesPerDay: 2, slots: ['morning', 'night'], days: 7,
          schedule: 'daily',
          usageText: '1회 0.5정 1일 2회(아침, 자기 전) 7일분',
          caution: '졸음이 올 수 있으니 운전에 주의하세요.',
          unsure: ['amount']
        },
        {
          name: '예시시럽',
          amount: 5, unit: 'ml', timesPerDay: null, slots: [], days: null,
          schedule: 'prn',
          usageText: '열이 날 때 1회 5ml',
          caution: '',
          unsure: []
        }
      ]
    };
    return [
      '[이 메시지는 앞의 대화와 관계없는 새 요청입니다.]',
      '',
      '첨부한 사진은 약국에서 받은 약봉투(또는 복약안내문)입니다.',
      '사진에 적힌 내용만 읽어 아래 형식의 JSON으로 옮겨 주세요.',
      '',
      '규칙',
      '- 사진에 적힌 것만 옮깁니다. 적혀 있지 않으면 추측하지 말고 null이나 빈 값으로 둡니다.',
      '- 환자 이름·나이, 주민등록번호, 병원·약국·약사 이름, 사업자등록번호, 전화번호, 금액은 답에 넣지 않습니다.',
      '- 약은 "약품명 / 투약량 / 횟수 / 일수" 표의 한 줄이 하나입니다. 같은 약이 영수증 쪽에 한 번 더 적혀 있어도 한 번만 넣습니다.',
      '- 표에 약이 적힌 줄인데 약 이름을 읽을 수 없으면 그 줄을 빼지 말고 name을 빈 글("")로 두고 넣습니다.',
      '- 투약량·횟수·일수는 그 약의 줄에 적힌 값을 씁니다. 위쪽의 "1일 ○회 ○일분"과 다르면 줄의 값이 우선입니다.',
      '- 위쪽에 손글씨나 동그라미로 표시한 복용 시간(아침·점심·저녁·취침 전)과 식전·식후가 있으면, 하루 횟수가 그 표시와 맞는 약의 slots와 usageText에 넣습니다.',
      '- caution에는 약봉투에 인쇄된 내용만 옮깁니다. 알고 있는 일반 지식은 넣지 않습니다.',
      '- 글자가 흐리거나 가려져 확실하지 않은 항목은 unsure에 그 필드 이름을 넣습니다.',
      '- JSON 코드 블록 하나로만 답합니다. 코드 블록 밖에는 아무것도 쓰지 않습니다.',
      '',
      '[필드 설명]',
      '- dispensedDate: 조제일. "YYYY-MM-DD" 형식. 적혀 있지 않으면 null',
      '- meds: 약마다 하나씩 넣는 배열',
      '- meds[].name: 약 이름. 약봉투 표기 그대로. 앞의 "*", "비)" 같은 표시는 뺍니다. 이름이 ".."으로 잘려 있으면 보이는 데까지만 적고 나머지를 채우지 않습니다',
      '- meds[].amount: 1회 투약량(숫자). 예: 0.5',
      '- meds[].unit: 투약량의 단위. 정, 캡슐, 포, ml 등. 단위가 따로 적혀 있지 않으면 약 이름과 모양 설명(정제, 캡슐, 시럽, 주사 등)으로 정합니다',
      '- meds[].timesPerDay: 하루 횟수(숫자). 매일 먹는 약이 아니면 null',
      '- meds[].slots: 약봉투에 복용 시간이 적혀 있을 때만 "morning"(아침), "noon"(점심), "evening"(저녁), "night"(자기 전) 중에서 넣는 배열. 적혀 있지 않으면 빈 배열',
      '- meds[].days: 총 투약일수(숫자). 적혀 있지 않으면 null',
      '- meds[].schedule: 매일 먹으면 "daily", 필요할 때만 먹으면 "prn", 격일·주 1회 등이면 "other". 주사·바르는 약·넣는 약처럼 먹는 약이 아니어도 "other"',
      '- meds[].usageText: 용법 원문. 예: "1회 1정 1일 3회 5일분 식후 30분"',
      '- meds[].caution: 그 약의 줄에 인쇄된 약효 분류(예: 소염진통제), 주의사항, 보관 방법(예: 냉장보관)을 이 순서로 옮긴 글. 없으면 빈 글',
      '- meds[].unsure: 확실하지 않은 필드 이름의 배열. name, amount, unit, timesPerDay, slots, days, caution 중에서',
      '',
      '[예시] 형식만 보여 주는 예시입니다. 값은 사진에서 읽으세요.',
      '```json',
      JSON.stringify(example, null, 2),
      '```'
    ].join('\n');
  }

  // ── 답에서 JSON 찾기 (HomeFlora prompts.ts에서 옮김) ────────
  /** start 위치의 { 또는 [ 와 짝이 맞는 닫는 위치까지 잘라 낸다. 문자열 안의 괄호는 무시 */
  function sliceBalanced(text, start) {
    var stack = [];
    var inStr = false, esc = false;
    for (var i = start; i < text.length; i++) {
      var c = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') stack.push(c === '{' ? '}' : ']');
      else if (c === '}' || c === ']') {
        if (stack.pop() !== c) return null;
        if (stack.length === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  }

  /** json 표시 코드 블록 → 다른 코드 블록 → 본문의 첫 객체/배열 */
  function extractJsonCandidates(text) {
    var out = [];
    var fence = /```[ \t]*([A-Za-z]*)[ \t]*\r?\n?([\s\S]*?)```/g;
    var blocks = [];
    var m;
    while ((m = fence.exec(text)) !== null) {
      blocks.push({ lang: m[1].toLowerCase(), body: m[2].trim() });
      if (blocks.length > 50) break;
    }
    var i;
    for (i = 0; i < blocks.length; i++) if (blocks[i].lang === 'json') out.push(blocks[i].body);
    for (i = 0; i < blocks.length; i++) {
      if (blocks[i].lang !== 'json' && /^[[{]/.test(blocks[i].body)) out.push(blocks[i].body);
    }
    var first = text.search(/[[{]/);
    if (first >= 0) {
      var s = sliceBalanced(text, first);
      if (s) out.push(s);
    }
    return out;
  }

  // ── 답 읽기 ─────────────────────────────────────────────────
  function fmtAmount(n) {
    // 0.5 → "0.5", 0.333333 → "0.333"
    return String(Math.round(n * 1000) / 1000);
  }

  /** 읽은 약 하나 → Item. 이름이 비면 null */
  function readMed(m) {
    if (!isObj(m)) return null;
    var name = line(own(m, 'name'), LIM.name);
    if (!name) return null;

    var unsure = unsureList(own(m, 'unsure'));
    function flag(f) { if (unsure.indexOf(f) < 0) unsure.push(f); }
    if (/(\.{2,}|…)$/.test(name)) flag('name');   // 약봉투에서 이름이 ".."으로 잘림: 확인 필요 표시

    var amountRaw = num(own(m, 'amount'));
    var amount = amountRaw !== null && amountRaw > 0 && amountRaw <= AMOUNT_MAX ? amountRaw : null;
    var unitRead = line(own(m, 'unit'), LIM.unit);
    var unitKey = unitRead.toLowerCase() === 'ml' ? 'ml' : unitRead;
    var timesPerDay = intIn(own(m, 'timesPerDay'), 1, 4);
    var slotsRead = slotList(own(m, 'slots'));
    var days = intIn(own(m, 'days'), 1, DAYS_MAX);
    var sch = own(m, 'schedule');
    var schedule = typeof sch === 'string' && SCHEDULES.indexOf(sch) >= 0 ? sch : 'other';
    var usageText = line(own(m, 'usageText'), LIM.usageText);
    var caution = multi(own(m, 'caution'), LIM.caution);

    // dose, unit
    var dose, unit, prefix = '';
    if (amount !== null && Math.floor(amount) === amount && PASS_UNITS.indexOf(unitKey) >= 0) {
      dose = amount;
      unit = unitKey;
    } else {
      dose = 1;
      unit = '회분';
      if (amount !== null) prefix = '1회 ' + fmtAmount(amount) + unitRead;
      else flag('amount');               // 투약량을 못 읽음: 1회분으로 두고 확인 필요 표시
    }

    // slots
    var slots, irregular = false;
    if (schedule !== 'daily') {
      slots = [];
      irregular = true;
    } else if (slotsRead.length) {
      slots = slotsRead;
      if (timesPerDay !== null && timesPerDay !== slots.length) flag('slots');
    } else if (timesPerDay !== null) {
      slots = SLOTS_BY_TIMES[timesPerDay].slice();
      // 하루 1·2회는 어느 시간인지 약봉투에 없으면 앱이 고른 것이다(아침, 아침·저녁): 확인 필요 표시.
      // 3·4회는 고를 여지가 거의 없어 표시하지 않는다(모든 약에 표시가 붙으면 표시를 안 보게 된다)
      if (timesPerDay <= 2) flag('slots');
    } else {
      slots = [];
      irregular = true;
    }

    var note = prefix && caution ? prefix + '\n' + caution : prefix || caution;
    // 매일 먹는 약인데 투약일수를 못 읽음: 끝나는 날 없이 들어가므로 확인 필요 표시.
    // 복용 시간이 없는 약(주사·필요시)은 끝나는 날을 두지 않으므로 표시하지 않는다
    if (days === null && slots.length) flag('days');

    var item = {
      on: true,
      name: name,
      slots: slots,
      dose: dose,
      unit: unit,
      days: days,
      stock: null,
      stockEdited: false,
      note: multi(note, LIM.note),
      usageText: usageText,
      unsure: UNSURE_FIELDS.filter(function (f) { return unsure.indexOf(f) >= 0; }),
      irregular: irregular
    };
    item.stock = calcStock(item);
    return item;
  }

  function readDispensed(v, todayKey) {
    if (typeof v !== 'string') return null;
    var s = v.trim().replace(/[./]/g, '-');
    var p = parseKey(s);
    var t = parseKey(todayKey);
    if (!p || !t) return null;
    var key = keyOf(new Date(p[0], p[1] - 1, p[2]));
    var today = keyOf(new Date(t[0], t[1] - 1, t[2]));
    var oldest = addDays(t, -DISPENSE_WINDOW);
    return key >= oldest && key <= today ? key : null;
  }

  function parseReply(text, todayKey) {
    try {
      if (typeof text !== 'string' || !text.trim()) {
        return { ok: false, message: '붙여 넣은 답이 비어 있어요.' };
      }
      if (text.length > MAX_REPLY) {
        return { ok: false, message: '붙여 넣은 글이 너무 길어요. AI의 답만 붙여 넣어 주세요.' };
      }
      var cands = extractJsonCandidates(text);
      var data, found = false;
      for (var i = 0; i < cands.length; i++) {
        try { data = JSON.parse(cands[i]); found = true; break; } catch (e) { /* 다음 후보 */ }
      }
      if (!found) {
        return {
          ok: false,
          message: /[{[]/.test(text)
            ? '답의 JSON이 중간에 잘렸거나 형식이 맞지 않아요. AI의 답을 처음부터 끝까지 다시 복사해 붙여 넣어 주세요.'
            : '답에서 JSON을 찾지 못했어요. AI의 답 전체를 그대로 붙여 넣어 주세요.'
        };
      }
      var meds = Array.isArray(data) ? data : own(data, 'meds');
      if (!Array.isArray(meds) || meds.length === 0) {
        return { ok: false, message: '답에 약 목록(meds)이 없어요. 사진이 잘 보이는지 확인하고 다시 물어봐 주세요.' };
      }
      var items = [];
      var skipped = 0;             // 이름이 비어 뺀 약의 수
      var len = Math.min(meds.length, MAX_SCAN);
      var j = 0;
      for (; j < len && items.length < MAX_ITEMS; j++) {
        var it = readMed(meds[j]);
        if (it) items.push(it);
        else skipped++;
      }
      var over = meds.length - j;  // 개수 제한에 걸려 보지 못한 나머지
      if (!items.length) {
        return { ok: false, message: '약 이름을 하나도 읽지 못했어요. 사진이 잘 보이는지 확인하고 다시 물어봐 주세요.' };
      }
      return {
        ok: true,
        dispensedDate: readDispensed(own(data, 'dispensedDate'), todayKey),
        items: items,
        skipped: skipped,
        over: over
      };
    } catch (e) {
      return { ok: false, message: '답을 읽는 중에 문제가 생겼어요. 답 전체를 다시 붙여 넣어 주세요.' };
    }
  }

  // ── 초안 검증과 계산 ────────────────────────────────────────
  /** sessionStorage·화면에서 온 초안을 검증한다. 객체가 아니면 null. 예외를 던지지 않는다 */
  function normalizeItem(raw) {
    try {
      if (!isObj(raw)) return null;
      var on = own(raw, 'on');
      var unit = own(raw, 'unit');
      var se = own(raw, 'stockEdited');
      var irr = own(raw, 'irregular');
      var dose = clampInt(own(raw, 'dose'), 1, DOSE_MAX);
      var days = clampInt(own(raw, 'days'), -1, DAYS_MAX + 1);
      var stock = clampInt(own(raw, 'stock'), 0, STOCK_MAX);
      return {
        on: typeof on === 'boolean' ? on : true,
        name: line(own(raw, 'name'), LIM.name),
        slots: slotList(own(raw, 'slots')),
        dose: dose === null ? 1 : dose,
        unit: typeof unit === 'string' && UNITS.indexOf(unit) >= 0 ? unit : '회분',
        days: days !== null && days >= 1 && days <= DAYS_MAX ? days : null,
        stock: stock,
        stockEdited: se === true,
        note: multi(own(raw, 'note'), LIM.note),
        usageText: line(own(raw, 'usageText'), LIM.usageText),
        unsure: unsureList(own(raw, 'unsure')),
        irregular: irr === true
      };
    } catch (e) {
      return null;
    }
  }

  function normalizeItems(arr) {
    var out = [];
    try {
      if (!Array.isArray(arr)) return out;
      var len = Math.min(arr.length, MAX_SCAN);
      for (var i = 0; i < len && out.length < MAX_ITEMS; i++) {
        var it = normalizeItem(arr[i]);
        if (it) out.push(it);
      }
    } catch (e) { /* 지금까지 읽은 것만 */ }
    return out;
  }

  /** 1회 복용량 × 복용 시간 수 × 투약일수. 복용 시간이 없으면 0, 일수가 없으면 null */
  function calcStock(item) {
    if (!isObj(item)) return null;
    var slots = slotList(own(item, 'slots'));
    if (!slots.length) return 0;
    var days = intIn(own(item, 'days'), 1, DAYS_MAX);
    if (days === null) return null;
    var dose = clampInt(own(item, 'dose'), 1, DOSE_MAX);
    if (dose === null) dose = 1;
    return Math.min(dose * slots.length * days, STOCK_MAX);
  }

  /** 확인을 마친 Item → state.meds에 넣을 약. 시작일이 잘못이거나 item이 객체가 아니면 null */
  function toMed(item, startDate) {
    var it = normalizeItem(item);
    var p = parseKey(startDate);
    if (!it || !p) return null;
    var start = keyOf(new Date(p[0], p[1] - 1, p[2]));
    return {
      name: it.name,
      dose: it.dose,
      unit: it.unit,
      slots: it.slots.slice(),
      stock: it.stock === null ? 0 : it.stock,
      lowDays: 3,
      // 복용 시간이 없는 약(주사·필요시)은 매일 세지 않으므로 끝나는 날을 두지 않는다
      endDate: it.slots.length ? endDateFor(start, it.days) : null,
      note: it.note,
      active: true,
      created: start
    };
  }

  var Rx = {
    UNITS: UNITS.slice(),
    SLOT_IDS: SLOT_IDS.slice(),
    buildPrompt: buildPrompt,
    parseReply: parseReply,
    normalizeItem: normalizeItem,
    normalizeItems: normalizeItems,
    calcStock: calcStock,
    endDateFor: endDateFor,
    toMed: toMed
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Rx;
  else root.Rx = Rx;
})(typeof window !== 'undefined' ? window : this);
