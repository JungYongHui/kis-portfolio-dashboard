/**
 * 리밸런싱 주문 뷰 (v6 계약 — docs/api-contract.md "리밸런싱 v6").
 *
 * ── 안전 설계 ──
 *  1. 흐름: `rebalancePlan`(읽기 전용, planId 발급) → 체크/수량 줄이기 → 커스텀 확인 모달 → `executeOrders`.
 *     `API.apiPost('executeOrders', …)` 호출은 이 파일의 `executeConfirmed()` **단 하나**이고,
 *     그 함수는 `#orderConfirmBtn` click 핸들러에서만 불린다. `global.OrdersView` 로 공개하지 않는다.
 *  2. `pendingApproval` 토큰: `openConfirm()` 만 채우고 `executeConfirmed()` 가 즉시 소비한다(더블탭 방지).
 *     승인 토큰에는 **모달에 표시한 바로 그 요청 바디**(planId + items)가 들어 있고, 전송은 그 바디 그대로다.
 *  3. 네이티브 confirm()/alert() 금지 — 커스텀 모달만.
 *  4. planId 는 1회용·유효시간(expiresAt) 있음. 만료 시각이 지나거나 곧 지나면 실행 버튼을 막고
 *     재조회를 요구한다. 실행을 **시도한 뒤에는**(성공·실패 무관) planId 가 소진되므로 계획을 다시 받는다.
 *     (이전 Phase 5 의 "실행 직전 계획 재조회·대조"는 서버가 실행 시점에 계획을 새로 계산했기 때문에 필요했다.
 *      v6 는 서버가 planId 로 사용자가 본 계획에 묶고 수량은 줄이기만 허용하므로, 재확인은
 *      "만료 재검사 + 모달에 전송 바디 그대로 표시"로 바뀌었다.)
 *  5. 전송 실패: 서버가 JSON 으로 거부했으면 "전송 안 됨", 네트워크 오류·비JSON 응답이면
 *     "주문이 나갔을 수 있음" 경고 + 감사로그 자동 재조회. 실패 후 확인 버튼은 숨긴다.
 *  6. dryRun 이면 화면 상단·확인 모달에 "모의 모드 — 실제 주문 안 나감"을 분명히 표시한다.
 *
 * 금액/회전율 상한은 **서버가 강제한다**. 여기서의 상한 표시는 안내일 뿐이다.
 */
(function (global) {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  var BUY = '매수';
  var SELL = '매도';
  var EXPIRY_MARGIN_MS = 15000;   // 만료 15초 전부터는 실행을 막는다(전송 지연 감안)

  var state = {
    plan: null,            // rebalancePlan data(객체)
    planLoaded: false,
    planError: null,
    planFetchedAt: null,   // Date
    planUsed: false,       // 이 planId 로 실행을 시도함 → 재조회 전까지 실행 불가
    sel: {},               // row 키 -> {checked:Boolean, qty:Number}
    limits: null,          // orderLimits
    results: null,         // executeOrders data
    resultsRequested: null,// 결과와 대조할 요청 items(row -> qty)
    log: [],
    logError: null,
    loading: false,
    executing: false,
    sendFailed: false,
    unknownSend: null      // {at, rows}
  };

  var pendingApproval = null;
  var tickTimer = null;

  /* ── 포맷터 ─────────────────────────────────────────────── */

  function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }

  function won(v) {
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '–';
    return Math.round(Number(v)).toLocaleString('ko-KR');
  }

  function signedWon(v) {
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '–';
    var n = Math.round(Number(v));
    return (n > 0 ? '+' : '') + n.toLocaleString('ko-KR');
  }

  function qtyFmt(v) {
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '–';
    return Number(v).toLocaleString('ko-KR', { maximumFractionDigits: 4 });
  }

  /** 분수 → '12.3%' */
  function pct(v, d) {
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '–';
    return (Number(v) * 100).toFixed(d === undefined ? 1 : d) + '%';
  }

  /** 분수 편차 → '+1.2%p' */
  function pp(v, d) {
    if (v === null || v === undefined || !isFinite(Number(v))) return '–';
    var n = Number(v) * 100;
    return (n > 0 ? '+' : '') + n.toFixed(d === undefined ? 1 : d) + '%p';
  }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function when(iso) {
    if (!iso) return '–';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('ko-KR', { hour12: false });
  }

  function mmss(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function toast(msg) {
    if (global.Dashboard && global.Dashboard.toast) global.Dashboard.toast(msg);
  }

  var STATUS_LABEL = { ok: '정상', warn: '주의', breach: '이탈' };
  function statusChip(st) {
    var s = STATUS_LABEL[st] ? st : 'none';
    return '<span class="band-chip is-' + s + '">' + esc(STATUS_LABEL[st] || '–') + '</span>';
  }

  /* ── 파생값 ─────────────────────────────────────────────── */

  function items() { return (state.plan && Array.isArray(state.plan.items)) ? state.plan.items : []; }
  function isDry() {
    if (state.plan && typeof state.plan.dryRun === 'boolean') return state.plan.dryRun;
    if (state.limits && typeof state.limits.dryRun === 'boolean') return state.limits.dryRun;
    return null;   // 모름
  }
  function poolName(k) {
    var m = /^(\d+)-(KR|US)$/.exec(String(k || ''));
    if (!m) return String(k || '');
    return (m[1] === '1' ? '위탁' : (m[1] === '2' ? 'ISA' : '계좌' + m[1])) + (m[2] === 'US' ? ' USD' : ' 국내');
  }
  function maxQtyOf(p) { var m = num(p.maxQty); return m > 0 ? m : num(p.qty); }
  function poolOf(p) { return p.pool || (String(p.account) + '-' + (p.market === 'US' ? 'US' : 'KR')); }

  function cap() {
    var l = (state.plan && state.plan.limits) || state.limits;
    return l ? num(l.maxOrderAmountPerItem) : 0;
  }

  /** 만료 시각(ms). 서버 expiresAt 과 "받은 시각 + ttl" 중 **이른 쪽**(시계 차이에 보수적으로). */
  function expiryMs() {
    var p = state.plan;
    if (!p || !p.planId) return null;
    var a = Date.parse(p.expiresAt);
    var b = state.planFetchedAt && p.ttlSec ? state.planFetchedAt.getTime() + num(p.ttlSec) * 1000 : NaN;
    if (isFinite(a) && isFinite(b)) return Math.min(a, b);
    if (isFinite(a)) return a;
    if (isFinite(b)) return b;
    return null;
  }
  function remainingMs() { var e = expiryMs(); return e === null ? null : e - Date.now(); }
  function planExecutable() {
    var r = remainingMs();
    return !!(state.plan && state.plan.planId && !state.planUsed && !state.planStale && r !== null && r > EXPIRY_MARGIN_MS);
  }

  /**
   * 실행 epoch(@30): 들고 있는 계획의 createdAt <= execEpoch 이면 서버가 그 계획을 거부한다(다른 탭·기기 실행).
   * epoch 은 portfolio.rebalance.execEpoch(화면 복귀 시) 또는 계획/설정 응답의 execEpoch 로 들어온다.
   */
  function isStaleBy(epochIso) {
    var p = state.plan;
    if (!p || !p.planId || !epochIso) return false;
    var c = Date.parse(p.createdAt), e = Date.parse(epochIso);
    return isFinite(c) && isFinite(e) && c <= e;
  }
  function noteExecEpoch(epochIso) {
    if (!isStaleBy(epochIso) || state.planStale || state.executing) return;
    state.planStale = true;
    state.pendingNotice = '다른 탭·기기에서 리밸런싱 실행이 있어 이전 계획은 무효가 됐습니다 — 새 계획을 다시 조회했습니다. 내용을 다시 확인하세요.';
    setExecNotice(state.pendingNotice);
    renderPlan();
    if (!$('viewOrders').hidden) { if (state.loading) state.reloadAfter = true; else loadPlan(true); }
  }

  /** 체크된(+비활성 아님, 수량>0) 항목을 사용자가 고른 수량으로 복사해 돌려준다. */
  function selectedItems() {
    return items().filter(function (p) {
      var s = state.sel[String(p.row)];
      return s && s.checked && !p.disabled && s.qty > 0;
    }).map(function (p) {
      var c = Object.assign({}, p);
      c.qty = Math.min(state.sel[String(p.row)].qty, maxQtyOf(p));
      return c;
    });
  }

  /**
   * 매도대금 매수(needsSellFunding) 예상 집행 한도(@30 R-1, 서버 강제와 같은 방식의 추정):
   *   풀별 한도 = 선택한 같은 pool 매도대금(예상비용 차감) + 각 매도대금 매수의 selfFundedKrw
   * 선택한 매도대금 매수 합계가 한도를 넘으면 서버가 수량을 줄이거나 SKIP 한다.
   * 계획 시 배정액(sellFundedKrw)과 비교해 "매도를 줄이면 매수도 줄어든다"를 보여준다.
   */
  function fundingEstimate(list) {
    var pools = {};
    function P(k) { return pools[k] || (pools[k] = { sellNet: 0, self: 0, want: 0, planSell: 0, n: 0 }); }
    list.forEach(function (c) {
      var k = poolOf(c), ratio = c.maxQty ? c.qty / c.maxQty : 1;
      if (c.side === SELL) P(k).sellNet += c.qty * num(c.price) - num(c.estCost) * ratio;
      else if (c.needsSellFunding) {
        var x = P(k);
        x.self += num(c.selfFundedKrw);
        x.planSell += num(c.sellFundedKrw) * ratio;
        x.want += c.qty * num(c.price) + num(c.estCost) * ratio;
        x.n++;
      }
    });
    var out = [];
    Object.keys(pools).forEach(function (k) {
      var x = pools[k];
      if (!x.n) return;
      var cap = Math.max(0, x.sellNet) + x.self;
      out.push({ pool: k, want: x.want, cap: cap, expected: Math.min(x.want, cap), short: x.want > cap + 1, noSell: x.sellNet <= 0 });
    });
    return out;
  }

  /** 서버 summarizePlan_ (Rebalance.js) 와 같은 계산 — 체크/수량 변경 시 즉시 재계산. */
  function summarize(list, ctx) {
    var s = { count: list.length, buy: 0, sell: 0, cashflowBuy: 0, turnoverAmt: 0, cost: 0, net: {}, turnover: 0,
      overCap: false, catsAfter: [], usPnl: 0, cgt: 0, usRealizedYtd: 0 };
    if (!ctx || !ctx.cats) return s;
    var catVal = {};
    ctx.cats.forEach(function (c) { catVal[c.name] = c.value; });
    var cashVal = ctx.cash ? ctx.cash.value : 0;
    list.forEach(function (c) {
      var amt = c.qty * c.price, ratio = c.maxQty ? c.qty / c.maxQty : 1;
      if (c.side === BUY) { s.buy += amt; s.net[c.accountName] = (s.net[c.accountName] || 0) - amt; }
      else { s.sell += amt; s.net[c.accountName] = (s.net[c.accountName] || 0) + amt; }
      if (c.side === BUY && c.reason === 'CASHFLOW') s.cashflowBuy += amt; else s.turnoverAmt += amt;
      s.cost += (c.estCost || 0) * ratio;
      if (c.market === 'US' && c.side === SELL && c.estPnl !== null && c.estPnl !== undefined) s.usPnl += c.estPnl * ratio;
      var sign = c.side === BUY ? 1 : -1;
      if (catVal[c.cat] !== undefined) catVal[c.cat] += sign * amt;
      cashVal -= sign * amt;
    });
    s.funding = fundingEstimate(list);
    s.turnover = ctx.T > 0 ? s.turnoverAmt / ctx.T : 0;
    s.overCap = s.turnover > ctx.maxTurnover + 1e-12;
    s.catsAfter = ctx.cats.map(function (c) {
      return { name: c.label || c.name, tgt: c.tgt, before: c.value / ctx.T, after: catVal[c.name] / ctx.T, thr: c.thr };
    });
    if (ctx.cash) s.catsAfter.push({ name: '현금', tgt: ctx.cash.tgt, before: ctx.cash.value / ctx.T, after: cashVal / ctx.T, thr: 0 });
    var y = ctx.usRealizedYtd || 0, ded = ctx.cgtDeduction || 0, rate = ctx.cgtRate || 0;
    s.usRealizedYtd = y;
    s.cgt = Math.max(0, y + s.usPnl - ded) * rate - Math.max(0, y - ded) * rate;
    return s;
  }

  /* ── 상단: 모드·상태·밴드 ───────────────────────────────── */

  function renderMode() {
    var el = $('orderModeBanner');
    var dry = isDry();
    if (dry === null) { el.hidden = true; return; }
    el.hidden = false;
    el.className = 'mode-banner ' + (dry ? 'is-dry' : 'is-live');
    el.innerHTML = dry
      ? '<b>모의 모드 — 실제 주문 안 나감</b><span>실행해도 증권사 주문 API를 호출하지 않고 주문이력에 DRYRUN으로만 기록합니다. ' +
        '실주문 전환은 화면에서 할 수 없습니다(스크립트 속성에서 사용자가 직접).</span>'
      : '<b>실주문 모드</b><span>실행하면 실제 증권 계좌로 매수/매도 주문이 전송됩니다.</span>';
  }

  function renderLimitNote() {
    var el = $('orderLimitNote');
    var c = cap();
    if (!c) {
      el.textContent = '주문 금액 상한을 불러오지 못했습니다 — 상한은 서버에서 그대로 강제됩니다.';
      el.classList.add('is-warn');
      return;
    }
    el.classList.remove('is-warn');
    var l = (state.plan && state.plan.limits) || state.limits || {};
    el.innerHTML =
      '종목당 최대 <b>' + esc(won(c)) + '원</b>' +
      (l.maxSingleOrderPct !== undefined ? ' · 1건 총자산의 <b>' + esc(pct(l.maxSingleOrderPct, 0)) + '</b>' : '') +
      (l.maxTurnoverPct !== undefined ? ' · 1회 합계(현금투입 제외) <b>' + esc(pct(l.maxTurnoverPct, 0)) + '</b>' : '') +
      ' — 넘으면 서버가 주문 API 호출 전에 줄이거나 거부합니다(상한 올리기는 앱에서 불가).';
  }

  function countdownText() {
    var p = state.plan;
    if (!p || !p.planId) return '';
    if (state.planUsed) return '이 계획은 이미 실행에 사용됐습니다 — 계획을 다시 조회하세요.';
    if (state.planStale) return '다른 탭·기기에서 실행이 있어 이 계획은 무효입니다 — 계획을 다시 조회하세요.';
    var r = remainingMs();
    if (r === null) return '계획 유효시간을 알 수 없어 실행할 수 없습니다 — 다시 조회하세요.';
    if (r <= 0) return '계획이 만료됐습니다 — "계획 새로고침"으로 다시 조회하세요.';
    if (r <= EXPIRY_MARGIN_MS) return '계획이 곧 만료됩니다(' + mmss(r) + ') — 다시 조회 후 실행하세요.';
    return '계획 유효 ' + mmss(r) + ' 남음 · 계획 ID ' + String(p.planId).slice(0, 8);
  }

  function renderCountdown() {
    var el = $('orderCountdown');
    var t = countdownText();
    el.hidden = !t;
    el.textContent = t;
    el.classList.toggle('is-warn', !!t && !planExecutable());
    var m = $('orderConfirmCountdown');
    if (m) { m.textContent = t; m.classList.toggle('is-warn', !planExecutable()); }
  }

  function marketLine(name, m) {
    if (!m) return '';
    var txt = m.open ? '주문 가능' : ('주문 불가 — ' + (m.reason || '장 시간 아님'));
    if (m.kstWindow) txt += ' (한국시간 ' + m.kstWindow + ')';
    if (m.note) txt += ' · ' + m.note;
    return '<div class="plan-kv"><span>' + esc(name) + '</span><b class="' + (m.open ? '' : 'is-muted') + '">' + esc(txt) + '</b></div>';
  }

  function bandTableHtml(p) {
    var cats = p.categories || [];
    if (!cats.length && !p.cashBucket) return '';
    var rows = cats.map(function (c) {
      return '<tr>' +
        '<th scope="row">' + esc(c.label || c.name) + '<span class="band-st">' + statusChip(c.status) + '</span></th>' +
        '<td>' + esc(pct(c.tgt)) + '</td>' +
        '<td>' + esc(pct(c.cur)) + '<span class="band-dev">' + esc(pp(c.dev)) + '</span></td>' +
        '<td>' + esc(pct(num(c.tgt) - num(c.thr))) + '~<br>' + esc(pct(num(c.tgt) + num(c.thr))) + '</td>' +
        '</tr>';
    }).join('');
    var cb = p.cashBucket, cashNote = '';
    if (cb) {
      rows += '<tr class="is-cash">' +
        '<th scope="row">현금 버킷<span class="band-dev">밴드 계산 제외</span></th>' +
        '<td>' + esc(pct(cb.tgt)) + '</td>' +
        '<td>' + esc(pct(cb.cur)) + '<span class="band-dev">' + esc(pp(cb.dev)) + '</span></td>' +
        '<td>–</td></tr>';
      cashNote = '<p class="order-note">현금 버킷: ' + (num(cb.excess) > 0
          ? '목표 초과 <b>' + esc(won(cb.excess)) + '원</b>(현금투입 한도)'
          : (num(cb.excess) < 0 ? '목표 대비 부족 <b>' + esc(won(-num(cb.excess))) + '원</b>' : '목표와 같음')) +
        (num(cb.cma) > 0 ? ' · CMA ' + esc(won(cb.cma)) + '원 포함(주문에 못 씀 — 이체 필요)' : '') + '</p>';
    }
    return '<div class="viz-table-scroll"><table class="viz-table band-table">' +
      '<thead><tr><th>카테고리·상태</th><th>목표</th><th>현재</th><th>허용 범위</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>' + cashNote;
  }

  /**
   * 파손 잠금 키(@30 corruptLockKeys). 키가 ORDER_LOCK_<행> 이면 clearOrderLock 으로, 아니면 Script Properties 에서 직접 삭제.
   * corruptLockKeys 가 없는 옛 응답이면 warnings 문구에서 찾는다(폴백).
   */
  function corruptLockRows(plan) {
    var out = { found: false, rows: [], otherKeys: [] };
    var keys = plan && Array.isArray(plan.corruptLockKeys) ? plan.corruptLockKeys : null;
    if (keys) {
      keys.forEach(function (k) {
        out.found = true;
        var m = /^ORDER_LOCK_(\d+)$/.exec(String(k));
        if (m) { if (out.rows.indexOf(m[1]) < 0) out.rows.push(m[1]); } else out.otherKeys.push(String(k));
      });
      return out;
    }
    ((plan && plan.warnings) || []).forEach(function (w) {
      var m = /주문 잠금 데이터 파손\(([^)]*)\)/.exec(String(w));
      if (!m) return;
      out.found = true;
      (m[1].match(/ORDER_LOCK_(\d+)/g) || []).forEach(function (k) {
        var r = k.replace('ORDER_LOCK_', '');
        if (out.rows.indexOf(r) < 0) out.rows.push(r);
      });
    });
    return out;
  }

  function anyBreach(p) {
    return (p.categories || []).some(function (c) { return c.status === 'breach'; });
  }

  function renderHead() {
    var head = $('orderPlanHead');
    var p = state.plan;
    if (!p) { head.innerHTML = ''; return; }
    var h = '';

    // 계획 상태 한 줄 요약
    if (!p.generated) {
      h += '<div class="plan-state is-error"><b>계획을 만들 수 없습니다</b>' +
        (p.errors && p.errors.length ? '<ul>' + p.errors.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>' : '') +
        '</div>';
    } else if (!items().length) {
      if (corruptLockRows(p).found) {
        /* 아래 파손 경고가 설명한다 */
      } else if (anyBreach(p)) {
        h += '<div class="plan-state is-warn"><b>실행할 주문 없음</b>' +
          '<span>허용 범위를 벗어난 카테고리가 있지만 후보가 모두 제외됐습니다(소액·잠금·현금부족 등 — 아래 제외 목록 참고).</span></div>';
      } else {
        h += '<div class="plan-state is-ok"><b>리밸런싱 불필요 — 모든 카테고리가 허용 범위 안</b>' +
          '<span>지금은 거래하지 않는 것이 원칙입니다.</span></div>';
      }
    }

    // 밴드 상태 표
    h += bandTableHtml(p);

    // 계좌 현금·시장·쿨다운
    var kv = '';
    if (p.cash) {
      var c = p.cash;
      kv += '<div class="plan-kv"><span>주문가능 현금</span><b>위탁 ' + esc(won(c['위탁'])) + '원 · ISA ' + esc(won(c.ISA)) + '원' +
        (c.USD ? ' · USD $' + esc(Number(c.USD).toFixed(2)) : '') + '</b></div>';
      if (num(c.CMA) > 0) kv += '<div class="plan-kv"><span>CMA</span><b>' + esc(won(c.CMA)) + '원 (주문 불가 — 이체 필요)</b></div>';
    }
    if (p.minOrder) kv += '<div class="plan-kv"><span>최소 주문금액</span><b>' + esc(won(p.minOrder)) + '원</b></div>';
    if (p.market) { kv += marketLine('국내', p.market.KR); kv += marketLine('미국', p.market.US); }
    var cd = p.cooldown;
    if (cd) {
      kv += '<div class="plan-kv"><span>매도 쿨다운</span><b class="' + (cd.active ? 'is-warnc' : '') + '">' +
        (cd.active
          ? '진행 중 D-' + esc(cd.daysLeft) + ' — 매도 후보는 기본 해제(심한 이탈은 예외)'
          : '없음') +
        (cd.lastDate ? ' · 마지막 매도 리밸런싱 ' + esc(cd.lastDate) + (cd.daysSince !== null && cd.daysSince !== undefined ? '(' + esc(cd.daysSince) + '일 전)' : '') : '') +
        '</b></div>';
    }
    if (kv) h += '<div class="plan-kvs">' + kv + '</div>';

    // 계좌 간 부족 안내
    (p.shortageHints || []).forEach(function (s) {
      h += '<div class="plan-alert is-info">' + esc(s.message || (s.pool + ' 부족 — 약 ' + won(s.amount) + '원 입금 시 해소')) + '</div>';
    });

    // 잠금 데이터 파손(리뷰 N-1): 서버가 모든 종목을 잠금 취급 → 항목 0건. 파손된 행을 해제해야 정상화된다.
    var corrupt = corruptLockRows(p);
    if (corrupt.found) {
      h += '<div class="plan-state is-error"><b>주문 잠금 데이터 파손 — 지금은 모든 종목이 잠금 상태로 취급됩니다</b>' +
        '<span>KIS 앱에서 미체결 주문을 확인한 뒤 파손된 잠금을 해제하세요. 해제 전까지 계획 항목은 0건입니다.</span>' +
        (corrupt.rows.length
          ? '<span class="lock-fix">' + corrupt.rows.map(function (r) {
              return '<button type="button" class="btn btn-secondary ex-unlock" data-kind="CORRUPT" data-row="' + esc(r) + '" data-name="row ' + esc(r) + '(파손된 잠금)">row ' + esc(r) + ' 파손 잠금 해제…</button>';
            }).join('') + '</span>'
          : '') +
        (corrupt.otherKeys.length
          ? '<span>행 번호가 없는 파손 키(' + corrupt.otherKeys.map(esc).join(', ') + ')는 앱에서 지울 수 없습니다 — GAS 스크립트 속성에서 직접 삭제하세요.</span>'
          : '') +
        (!corrupt.rows.length && !corrupt.otherKeys.length ? '<span>파손된 키를 확인하지 못했습니다 — 설정 탭을 확인하세요.</span>' : '') +
        '</div>';
    }

    // 실잔고 불명 → 매수·매도 모두 비활성(리뷰 F-2/N-10). tradeBlocked 우선, 없으면 호환 이름 sellBlocked.
    var tb = p.tradeBlocked || p.sellBlocked || {};
    var tbRows = Object.keys(tb);
    if (tbRows.length) {
      h += '<div class="plan-alert">실잔고 확인 불가 — <b>매수·매도 모두 비활성</b>: ' +
        tbRows.map(function (r) { return 'row ' + esc(r) + '(' + esc(tb[r]) + ')'; }).join(', ') + '</div>';
    }

    // 잠금 중
    var locked = corrupt.found ? [] : (p.lockedRows || []);
    if (locked.length) {
      h += '<div class="plan-alert">주문 잠금 중인 종목 ' + locked.length + '건(row ' + locked.map(esc).join(', ') + ') — 체결/실잔고 반영 전이라 계획에서 제외됩니다. ' +
        '수동 해제는 설정 탭.</div>';
    }

    // 경고 전부 노출
    var w = p.warnings || [];
    if (w.length) {
      h += '<div class="plan-alerts"><div class="plan-alerts-title">경고 ' + w.length + '건</div>' +
        w.map(function (x) { return '<div class="plan-alert">' + esc(x) + '</div>'; }).join('') + '</div>';
    }

    head.innerHTML = h;
  }

  /* ── 항목 ───────────────────────────────────────────────── */

  function tag(text, cls) { return '<span class="otag' + (cls ? ' ' + cls : '') + '">' + esc(text) + '</span>'; }

  function sellCheckedInPool(pool) {
    return items().some(function (q) {
      var s = state.sel[String(q.row)];
      return q.side === SELL && poolOf(q) === pool && !q.disabled && s && s.checked && s.qty > 0;
    });
  }

  function planRowHtml(p) {
    var key = String(p.row);
    var s = state.sel[key] || { checked: false, qty: 0 };
    var isBuy = p.side === BUY;
    var maxQ = maxQtyOf(p);
    var qty = s.qty || maxQ;
    var amt = qty * num(p.price);
    var over = cap() > 0 && amt > cap();
    var dis = !!p.disabled;

    var tags = tag(p.reasonLabel || p.reason || '', p.reason === 'CASHFLOW' ? 'is-cf' : (p.reason === 'FULL_EXIT' ? 'is-exit' : 'is-band')) +
      tag(p.accountName || ('계좌 ' + p.account)) +
      (p.market === 'US' ? tag('미국') : '');
    if (p.cooldown && p.cooldown.active) {
      tags += tag('쿨다운 D-' + p.cooldown.daysLeft + (p.cooldown.exempt
        ? (p.cooldown.exemptReason === 'SEVERE' ? ' · 심한 이탈 예외' : (p.cooldown.exemptReason === 'CASH_FUNDED' ? ' · 현금 매수 예외' : ' · 예외')) : ''), 'is-cool');
    }
    if (p.needsSellFunding) tags += tag('매도대금 필요', 'is-fund');
    if (p.fullExit) tags += tag('전량매도 — 실행 시 별도 확인', 'is-exit');

    var lines = [];
    if (dis) lines.push('<span class="order-row-warn">선택 불가: ' + esc(p.disabledReason || '비활성') + '</span>');
    if (p.needsSellFunding && !sellCheckedInPool(poolOf(p)) && !dis) {
      lines.push('<span class="order-row-warn">같은 계좌 매도가 선택되지 않았습니다 — 매도대금이 필요한 매수라 서버가 건너뜁니다(SKIP).</span>');
    }
    if (p.needsSellFunding && !dis && s.checked) {
      var fe = (fundingEstimate(selectedItems()) || []).filter(function (f) { return f.pool === poolOf(p); })[0];
      if (fe && fe.short && !fe.noSell) lines.push('<span class="order-row-warn">선택한 매도대금(약 ' + esc(won(fe.cap)) + '원)이 이 풀의 매도대금 매수(' + esc(won(fe.want)) + '원)보다 적어 서버가 수량을 줄이거나 건너뜁니다.</span>');
    }
    if (over) lines.push('<span class="order-row-warn">종목당 상한 초과 — 서버가 줄이거나 차단합니다.</span>');
    if (p.sheetMismatch) lines.push('<span class="order-row-note">시트 O열(' + esc(signedWon(p.sheetQty)) + '주)과 방향이 다릅니다 — 계획은 실잔고 기준입니다.</span>');
    (p.notes || []).forEach(function (n) { lines.push('<span class="order-row-note">' + esc(n) + '</span>'); });
    (p.warnings || []).forEach(function (n) { lines.push('<span class="order-row-note is-warn">' + esc(n) + '</span>'); });

    return '' +
      '<div class="order-row' + (dis ? ' is-disabled' : '') + (over ? ' is-over' : '') + '" data-row="' + esc(key) + '">' +
        '<input type="checkbox" class="order-check" aria-label="' + esc(p.name) + ' 선택" data-row="' + esc(key) + '"' +
          (s.checked && !dis ? ' checked' : '') + (dis || state.executing ? ' disabled' : '') + '>' +
        '<div class="order-row-body">' +
          '<div class="order-row-top">' +
            '<span class="order-row-name">' + esc(p.name) + '</span>' +
            '<span class="badge ' + (isBuy ? 'buy' : 'sell') + '">' + esc(p.side) + '</span>' +
          '</div>' +
          '<div class="otags">' + tags + '</div>' +
          '<div class="order-qty">' +
            '<label class="order-qty-field"><span class="sr-only">' + esc(p.name) + ' 수량</span>' +
              '<input type="number" class="order-qty-input" inputmode="numeric" step="1" min="1" max="' + esc(maxQ) + '"' +
              ' value="' + esc(qty) + '" data-row="' + esc(key) + '"' + (dis || state.executing ? ' disabled' : '') + '>' +
              '<span>주</span></label>' +
            '<span class="order-qty-max">최대 ' + esc(qtyFmt(maxQ)) + '주(줄이기만)</span>' +
            '<span class="order-row-amt">약 ' + esc(won(amt)) + '원</span>' +
          '</div>' +
          '<div class="order-row-meta">' +
            '<span>현재가 ' + esc(won(p.price)) + '원 · 예상 지정가 ' + esc(won(p.limitPrice)) + '원' + (p.market === 'US' ? '(환산)' : '') + '</span>' +
          '</div>' +
          '<div class="order-row-meta">' +
            '<span>예상비용 ' + esc(won(p.estCost)) + '원' +
              (p.costDetail && num(p.costDetail.tax) ? '(세금 ' + esc(won(p.costDetail.tax)) + ')' : '') +
              (p.estPnl !== null && p.estPnl !== undefined ? ' · 예상 실현손익 ' + esc(signedWon(p.estPnl)) + '원' : '') +
              (num(p.estCgt) > 0 ? ' · 해외 양도세 +' + esc(won(p.estCgt)) + '원' : '') +
            '</span>' +
          '</div>' +
          '<div class="order-row-meta order-row-faint">' +
            '<span>종목 ' + esc(pp(p.dev)) + '(허용 ±' + esc(pct(p.thr)) + 'p)' +
              (p.cat ? ' · ' + esc(p.cat) + ' ' + esc(pp(p.catDev)) + '(허용 ±' + esc(pct(p.catThr)) + 'p)' : '') + '</span>' +
            '<span>보유 ' + esc(qtyFmt(p.holdQty)) + '주</span>' +
          '</div>' +
          lines.join('') +
        '</div>' +
      '</div>';
  }

  function excludedHtml(p) {
    var ex = (p && p.excluded) || [];
    if (!ex.length) return '';
    return '<details class="excluded"><summary>제외된 후보 ' + ex.length + '건</summary>' +
      ex.map(function (e) {
        return '<div class="ex-row"><span>' + esc(e.name) + ' · ' + esc(e.side || '') + (e.qty ? ' ' + esc(qtyFmt(e.qty)) + '주' : '') +
          ' — ' + esc(e.reason) + '</span>' +
          (e.locked && e.lockKind !== 'CORRUPT'
            ? '<button type="button" class="link-btn ex-unlock" data-kind="' + esc(e.lockKind || '') + '" data-row="' + esc(e.row) + '" data-name="' + esc(e.name) + '">' +
              (e.lockKind === 'DRY' ? '모의 잠금 해제…' : '잠금 해제…') + '</button>'
            : (e.lockKind === 'CORRUPT' ? '<span class="otag is-exit">파손 잠금(위 안내)</span>' : '')) +
          '</div>';
      }).join('') + '</details>';
  }

  function renderPlan() {
    var list = $('orderPlanList');
    renderMode();
    renderLimitNote();

    if (state.planError) {
      $('orderPlanHead').innerHTML = '';
      list.innerHTML = '<div class="empty">계획을 불러오지 못했습니다: ' + esc(state.planError) + '</div>';
    } else if (!state.planLoaded) {
      $('orderPlanHead').innerHTML = '';
      list.innerHTML = '<div class="empty">불러오는 중… (증권사 실잔고를 조회하므로 몇 초 걸립니다)</div>';
    } else {
      renderHead();
      list.innerHTML = items().length ? items().map(planRowHtml).join('') : '';
    }
    $('orderExcluded').innerHTML = state.plan && !state.planError ? excludedHtml(state.plan) : '';
    $('orderToolbar').hidden = !items().length;
    renderCountdown();
    renderSummary();
  }

  function renderSummary() {
    var list = selectedItems();
    var box = $('orderSummary');
    var btn = $('orderExecBtn');
    var ctx = state.plan && state.plan.summaryCtx;
    var s = summarize(list, ctx);
    var dry = isDry();

    var blocked = !list.length || s.overCap || !planExecutable() || state.loading || state.executing;
    btn.disabled = blocked;
    btn.classList.toggle('btn-danger', dry !== true);
    btn.classList.toggle('btn-primary', dry === true);
    btn.textContent = state.executing ? '전송 중…'
      : (!items().length ? '실행할 주문 없음'
      : (s.overCap ? '회전율 상한 초과 — 선택을 줄이세요'
      : (!planExecutable() ? '계획 재조회 필요'
      : (list.length ? (dry ? '모의 실행 (' + list.length + '건)' : '실주문 실행 (' + list.length + '건)') : '선택된 항목 없음'))));

    if (!items().length || !ctx) { box.hidden = true; box.innerHTML = ''; return; }

    var maxT = num(ctx.maxTurnover);
    var h = '<div class="order-summary-row"><span>선택</span><b>' + s.count + '건</b></div>' +
      '<div class="order-summary-row"><span>매도 합계</span><b>' + esc(won(s.sell)) + '원</b></div>' +
      '<div class="order-summary-row"><span>매수 합계</span><b>' + esc(won(s.buy)) + '원</b></div>';
    if (s.cashflowBuy) h += '<div class="order-summary-row"><span>└ 현금투입 매수(회전율 제외)</span><b>' + esc(won(s.cashflowBuy)) + '원</b></div>';
    (s.funding || []).forEach(function (f) {
      h += '<div class="order-summary-row' + (f.short ? ' is-warn' : '') + '"><span>└ 매도대금 매수 예상 집행(' + esc(poolName(f.pool)) + ')</span><b>' +
        (f.noSell ? '0원 — 같은 풀 매도 미선택, 서버가 건너뜀'
          : esc(won(f.expected)) + '원' + (f.short ? ' / 선택 ' + esc(won(f.want)) + '원 — 매도를 줄여 한도 부족, 서버가 수량을 줄이거나 건너뜀' : '')) +
        '</b></div>';
    });
    Object.keys(s.net).forEach(function (k) {
      h += '<div class="order-summary-row"><span>순현금 변화 · ' + esc(k) + '</span><b>' + esc(signedWon(s.net[k])) + '원</b></div>';
    });
    h += '<div class="order-summary-row' + (s.overCap ? ' is-warn' : '') + '"><span>회전율(현금투입 제외) / 상한</span><b>' +
      esc(pct(s.turnover, 2)) + ' / ' + esc(pct(maxT, 0)) + (s.overCap ? ' 초과 — 실행 시 전체 거부' : '') + '</b></div>' +
      '<div class="order-summary-row"><span>예상 비용(수수료·세금·환전)</span><b>' + esc(won(s.cost)) + '원</b></div>';
    if (s.usPnl || s.usRealizedYtd) {
      h += '<div class="order-summary-row"><span>올해 해외 실현이익(추정) / 공제</span><b>' + esc(won(s.usRealizedYtd + s.usPnl)) + ' / ' + esc(won(ctx.cgtDeduction)) + '원</b></div>';
    }
    if (s.cgt > 0) h += '<div class="order-summary-row is-warn"><span>이번 매도로 늘어날 해외 양도세(추정)</span><b>' + esc(won(s.cgt)) + '원</b></div>';

    h += '<div class="viz-table-scroll"><table class="viz-table after-table"><thead><tr><th>카테고리</th><th>목표</th><th>실행 전</th><th>실행 후(추정)</th></tr></thead><tbody>' +
      s.catsAfter.map(function (c) {
        var outside = c.thr > 0 && Math.abs(c.after - c.tgt) > c.thr;
        return '<tr><th scope="row">' + esc(c.name) + '</th><td>' + esc(pct(c.tgt)) + '</td><td>' + esc(pct(c.before)) +
          '</td><td' + (outside ? ' class="is-warnc"' : '') + '>' + esc(pct(c.after)) + '</td></tr>';
      }).join('') + '</tbody></table></div>' +
      '<p class="viz-note">실행 후 비중은 총자산 불변·체결 가정의 추정치입니다. 실제 수량·지정가는 주문 직전 호가로 다시 정해지고 줄어들 수 있습니다.</p>';

    box.hidden = false;
    box.innerHTML = h;
  }

  /* ── 선택 조작 ───────────────────────────────────────────── */

  function resetSelection() {
    state.sel = {};
    items().forEach(function (p) {
      state.sel[String(p.row)] = { checked: !!p.checked && !p.disabled, qty: maxQtyOf(p) };
    });
  }

  /** 매도 해제 후 같은 풀의 매도가 하나도 안 남으면 needsSellFunding 매수를 함께 해제한다. */
  function cascadeSellUncheck(p) {
    if (p.side !== SELL) return;
    var pool = poolOf(p);
    if (sellCheckedInPool(pool)) return;
    var n = 0;
    items().forEach(function (q) {
      var s = state.sel[String(q.row)];
      if (q.side === BUY && q.needsSellFunding && poolOf(q) === pool && s && s.checked) { s.checked = false; n++; }
    });
    if (n) toast('같은 계좌 매도를 모두 해제해 매도대금이 필요한 매수 ' + n + '건도 함께 해제했습니다.');
  }

  function onCheck(row, checked) {
    var p = items().filter(function (x) { return String(x.row) === row; })[0];
    if (!p || p.disabled) return;
    var s = state.sel[row] || (state.sel[row] = { checked: false, qty: maxQtyOf(p) });
    s.checked = checked;
    if (checked && !(s.qty > 0)) s.qty = maxQtyOf(p);
    if (!checked) cascadeSellUncheck(p);
    setExecNotice(null);
    renderPlanListOnly();
  }

  function onQty(row, raw) {
    var p = items().filter(function (x) { return String(x.row) === row; })[0];
    if (!p || p.disabled) return;
    var maxQ = maxQtyOf(p);
    var v = Math.floor(Number(raw));
    if (!isFinite(v) || v < 0) v = 0;
    if (v > maxQ) { v = maxQ; toast('수량은 계획 수량(' + maxQ + '주) 이하로 줄이기만 할 수 있습니다.'); }
    var s = state.sel[row] || (state.sel[row] = { checked: false, qty: maxQ });
    if (v === 0) {
      s.qty = maxQ;
      if (s.checked) { s.checked = false; cascadeSellUncheck(p); toast('수량 0 — 선택을 해제했습니다.'); }
    } else {
      s.qty = v;
    }
    setExecNotice(null);
    renderPlanListOnly();
  }

  /** 항목 목록과 요약만 다시 그린다(포커스 손실 최소화를 위해 상단은 건드리지 않음). */
  function renderPlanListOnly() {
    var list = $('orderPlanList');
    list.innerHTML = items().map(planRowHtml).join('');
    renderSummary();
  }

  /* ── 확인 모달 ──────────────────────────────────────────── */

  function setExecNotice(msg) {
    var el = $('orderExecNotice');
    el.hidden = !msg;
    el.textContent = msg || '';
  }

  /** "실행" 버튼 — **여기서 주문이 나가지 않는다.** 검사 후 확인 모달만 연다. */
  function requestConfirm() {
    if (state.executing || state.loading) return;
    if (!planExecutable()) {
      setExecNotice(state.planUsed
        ? '이 계획은 이미 실행에 사용됐습니다. "계획 새로고침"으로 다시 조회하세요.'
        : '계획이 만료됐거나 곧 만료됩니다 — 주문하지 않았습니다. "계획 새로고침"으로 다시 조회하세요.');
      renderSummary();
      return;
    }
    var list = selectedItems();
    if (!list.length) { toast('선택된 항목이 없습니다.'); return; }
    var s = summarize(list, state.plan.summaryCtx);
    if (s.overCap) { setExecNotice('회전율 상한을 넘어 서버가 전체를 거부합니다 — 선택을 줄이세요.'); return; }
    openConfirm(list, s);
  }

  function openConfirm(list, s) {
    var dry = state.plan.dryRun === true;
    pendingApproval = {
      planId: state.plan.planId,
      dryRun: dry,
      body: list.map(function (p) {
        var it = { row: Number(p.row), side: p.side, qty: p.qty };
        if (p.fullExit) it.confirmFullExit = true;   // 모달의 전량매도 확인 체크를 모두 해야만 전송 가능
        return it;
      }),
      names: list.map(function (p) { return { row: Number(p.row), name: p.name, side: p.side, qty: p.qty }; }),
      fullExitRows: list.filter(function (p) { return p.fullExit; }).map(function (p) { return String(p.row); })
    };

    $('orderConfirmTitle').textContent = dry ? '모의 실행 — 실제 주문 안 나감' : '실제 주문을 전송합니다';
    var warn = $('orderConfirmWarn');
    warn.className = dry ? 'sheet-info' : 'sheet-warn';
    warn.innerHTML = dry
      ? '<b>모의 모드입니다. 실제 주문은 전송되지 않습니다.</b><br>증권사 주문 API를 호출하지 않고 주문이력에 DRYRUN으로만 기록합니다. ' +
        '단, 실행한 종목은 그날 주문 잠금이 걸립니다(설정 탭에서 해제 가능).'
      : '<b>모의투자가 아닙니다.</b> 확인을 누르면 <b>실제 증권 계좌로 매수/매도 주문이 즉시 전송</b>되며 취소할 수 없습니다.';

    $('orderConfirmList').innerHTML = list.map(function (p) {
      return '<div class="confirm-row' + (p.fullExit ? ' is-changed' : '') + '">' +
        '<span class="confirm-side ' + (p.side === BUY ? 'buy' : 'sell') + '">' + esc(p.side) + '</span>' +
        '<span class="confirm-name">' + esc(p.name) + '<span class="confirm-sub">' + esc(p.reasonLabel || '') + ' · ' + esc(p.accountName || '') + '</span></span>' +
        '<span class="confirm-qty">' + esc(qtyFmt(p.qty)) + '주</span>' +
        '<span class="confirm-amt">' + esc(won(p.qty * num(p.price))) + '원</span>' +
        '</div>' +
        (p.fullExit
          ? '<label class="confirm-exit"><input type="checkbox" class="confirm-exit-check" data-row="' + esc(p.row) + '">' +
            '<span>목표비중 0% — <b>' + esc(p.name) + ' 전량매도</b>가 의도한 것이 맞습니다(시트 입력 오류가 아님).</span></label>'
          : '');
    }).join('');

    $('orderConfirmTotals').innerHTML =
      '<div class="order-summary-row"><span>총 ' + list.length + '건</span><b>매도 ' + esc(won(s.sell)) + '원 · 매수 ' + esc(won(s.buy)) + '원</b></div>' +
      '<div class="order-summary-row"><span>회전율 / 상한</span><b>' + esc(pct(s.turnover, 2)) + ' / ' + esc(pct(state.plan.summaryCtx.maxTurnover, 0)) + '</b></div>' +
      '<div class="order-summary-row"><span>예상 비용</span><b>' + esc(won(s.cost)) + '원</b></div>';

    $('orderConfirmFresh').textContent =
      '위 수량은 ' + when(state.planFetchedAt && state.planFetchedAt.toISOString()) + '에 받은 계획(ID ' + String(state.plan.planId).slice(0, 8) +
      ') 기준이며 이 수량 그대로 전송됩니다. 지정가는 주문 직전 호가로 다시 정하고, 가격이 계획 대비 크게 변했거나 ' +
      '현금·상한이 부족하면 서버가 그 건을 줄이거나 건너뜁니다. "접수"는 체결이 아닙니다.';
    $('orderConfirmLimit').textContent = cap()
      ? '종목당 상한 ' + won(cap()) + '원 — 넘는 항목은 서버가 주문 API 호출 전에 줄이거나 차단합니다.'
      : '주문 금액 상한을 확인하지 못했습니다. 서버 상한은 그대로 적용됩니다.';

    resetConfirmButtons();
    var err = $('orderConfirmError');
    err.hidden = true;
    err.innerHTML = '';
    renderCountdown();
    $('orderConfirmOverlay').hidden = false;
    $('orderCancelBtn').focus();
  }

  function fullExitConfirmed() {
    if (!pendingApproval) return false;
    return pendingApproval.fullExitRows.every(function (r) {
      var cb = document.querySelector('.confirm-exit-check[data-row="' + r + '"]');
      return cb && cb.checked;
    });
  }

  function updateConfirmBtn() {
    var ok = $('orderConfirmBtn');
    if (state.sendFailed || state.executing) return;
    ok.disabled = !pendingApproval || !fullExitConfirmed() || !planExecutable();
    var dry = pendingApproval && pendingApproval.dryRun;
    ok.textContent = dry ? '모의 실행합니다(주문 안 나감)' : '네, 실제 주문을 전송합니다';
    ok.classList.toggle('btn-danger', !dry);
    ok.classList.toggle('btn-primary', !!dry);
  }

  function resetConfirmButtons() {
    state.sendFailed = false;
    var ok = $('orderConfirmBtn');
    var cancel = $('orderCancelBtn');
    ok.hidden = false;
    cancel.disabled = false;
    cancel.textContent = '취소';
    updateConfirmBtn();
  }

  function closeConfirm() {
    pendingApproval = null;
    $('orderConfirmOverlay').hidden = true;
    resetConfirmButtons();
  }

  /**
   * 주문 전송 — **확인 모달의 확인 버튼에서만 호출된다.**
   */
  async function executeConfirmed() {
    if (state.executing) return;
    var approval = pendingApproval;
    if (!approval || !approval.body || !approval.body.length) { closeConfirm(); return; }
    if (!fullExitConfirmed()) { toast('전량매도 확인 항목을 체크해야 합니다.'); return; }
    // 실행 직전 재확인: 만료됐거나 곧 만료면 보내지 않는다(서버도 거부하지만 planId 를 헛되이 소진하지 않게).
    if (!planExecutable() || approval.planId !== (state.plan && state.plan.planId)) {
      pendingApproval = null;
      state.sendFailed = true;
      $('orderConfirmBtn').hidden = true;
      $('orderCancelBtn').textContent = '닫기';
      var e0 = $('orderConfirmError');
      e0.hidden = false;
      e0.innerHTML = '<b>계획이 만료됐습니다 — 주문은 전송되지 않았습니다.</b><br>창을 닫고 "계획 새로고침" 후 다시 선택하세요.';
      renderPlan();
      return;
    }

    pendingApproval = null;      // 즉시 소비
    state.executing = true;
    state.planUsed = true;       // 시도 즉시 planId 소진(서버 계약) → 재조회 전까지 재실행 불가
    $('orderConfirmBtn').disabled = true;
    $('orderCancelBtn').disabled = true;
    renderPlan();

    var requested = {};
    approval.body.forEach(function (it) { requested[String(it.row)] = it.qty; });

    try {
      var data = await API.apiPost('executeOrders', { planId: approval.planId, items: approval.body });
      state.results = data || { ok: false, error: '빈 응답', results: [] };
      state.resultsRequested = requested;
      $('orderConfirmOverlay').hidden = true;
      resetConfirmButtons();
      state.unknownSend = null;
      renderLogWarn();
      renderResults();
      toast(data && data.ok ? (data.dryRun ? '모의 실행이 끝났습니다. 결과를 확인하세요.' : '주문 요청이 처리됐습니다. 결과를 확인하세요.')
        : (execStage(data) === 'EXECUTE' ? '실행 중 오류 — 일부 주문이 접수됐을 수 있습니다. 결과를 확인하세요.'
          : '요청 전체가 거부됐습니다(주문 0건). 계획을 다시 조회합니다.'));
      $('orderResultCard').scrollIntoView && $('orderResultCard').scrollIntoView({ block: 'start', behavior: 'smooth' });
    } catch (e) {
      // 서버가 JSON 으로 명확히 거부(라우터 검증) → 주문 0건. 토큰 없음 → fetch 전 실패.
      // 그 밖(네트워크 오류·타임아웃·비JSON 응답)은 요청이 서버에 도달해 **주문이 나갔을 수도** 있다.
      var notSent = (e && e.code === 'no_token') || (e && e.serverRejected);
      if (!notSent) {
        state.unknownSend = { at: new Date(), rows: approval.body.map(function (it) { return it.row; }) };
        renderLogWarn();
      }
      state.sendFailed = true;
      $('orderConfirmBtn').hidden = true;
      $('orderCancelBtn').textContent = '닫기';
      var err = $('orderConfirmError');
      err.hidden = false;
      err.innerHTML = notSent
        ? '<b>서버가 요청을 거부했습니다 — 주문은 전송되지 않았습니다.</b><br>(' + esc(e.message) + ')<br>' +
          '창을 닫고 "계획 새로고침" 후 다시 시도하세요.'
        : '<b>네트워크 오류로 결과를 확인할 수 없습니다 — ' + (approval.dryRun ? '모의 실행 기록·주문 잠금이 생겼을 수 있습니다.' : '주문이 실제로 전송됐을 수 있습니다.') + '</b><br>' +
          '(' + esc(e.message) + ')<br>' +
          '아래 "주문 이력(감사로그)"을 꼭 확인하세요 — 방금 자동으로 다시 불러왔습니다. ' +
          '이력과 KIS 앱 미체결 내역을 확인하기 전에는 재시도하지 마세요(중복 주문 위험).';
      toast(notSent ? '전송 거부: ' + e.message : '전송 결과를 확인할 수 없습니다 — 주문 이력을 확인하세요.');
    } finally {
      state.executing = false;
      $('orderCancelBtn').disabled = false;
      loadLog();                 // 어떤 경우든 감사로그를 즉시 갱신
      // planId 소진 + 실행 epoch(리뷰 B-1): 이전에 받은 계획은 서버가 모두 거부 → 성공·실패 무관 새 계획 강제 재조회.
      // (조회 중이면 끝난 뒤 다시 받도록 예약한다.)
      if (state.loading) state.reloadAfter = true; else loadPlan(true);
    }
  }

  /* ── 결과 ───────────────────────────────────────────────── */

  var RESULT_META = {
    OK: { kind: 'ok', label: '접수' },
    DRYRUN: { kind: 'dry', label: '모의' },
    SKIP: { kind: 'blocked', label: '건너뜀' },
    FAIL: { kind: 'fail', label: '실패' }
  };

  /** FAIL 중 "응답 불명 … 잠금 유지" — 실제로 접수됐을 수 있다(리뷰 F-3). */
  function mayBeAccepted(r) {
    return r && r.status === 'FAIL' && /잠금 유지/.test(String(r.reason || ''));
  }
  /** FAIL 중 KIS 의 명확한 거부("주문 거부") — 주문 안 됨, 잠금 해제됨. */
  function clearlyRejected(r) {
    return r && r.status === 'FAIL' && !mayBeAccepted(r) && /^주문 거부/.test(String(r.reason || ''));
  }
  /** data.ok:false 판정(@30): stage 우선. stage 가 없는 옛 응답만 error 접두어로 폴백. */
  function execStage(data) {
    if (data && (data.stage === 'VALIDATE' || data.stage === 'EXECUTE')) return data.stage;
    if (data && data.stage) return 'EXECUTE';    // 모르는 값은 보수적으로(일부 접수 가능)
    return /^실행 중 오류/.test(String((data && data.error) || '')) ? 'EXECUTE' : 'VALIDATE';
  }
  var STALE_PLAN_RE = /다른 실행이 있었|이미 실행된 계획|만료|존재하지 않|모드\(DRY_RUN/;

  function renderResults() {
    var card = $('orderResultCard');
    var list = $('orderResultList');
    var data = state.results;
    if (!data) { card.hidden = true; list.innerHTML = ''; return; }
    card.hidden = false;

    var results = Array.isArray(data.results) ? data.results : [];
    var sm = data.summary || {};
    var h = '';

    h += data.dryRun
      ? '<div class="mode-banner is-dry"><b>모의 실행 결과 — 실제 주문은 전송되지 않았습니다</b><span>주문이력에 DRYRUN으로 기록됐고, 실행한 종목에는 그날 주문 잠금이 걸립니다.</span></div>'
      : '<p class="order-note is-warn"><b>접수 ≠ 체결.</b> "접수"는 증권사가 주문을 받았다는 뜻일 뿐입니다. 체결 여부는 KIS 앱 체결/미체결 내역에서 확인하세요.</p>';

    // 응답 규칙(리뷰 N-7): data.ok:false = 요청 전체 거부(주문 0건). 단 '실행 중 오류: …' 는 일부가 이미 접수됐을 수 있다.
    if (!data.ok) {
      var midway = execStage(data) === 'EXECUTE';
      if (midway) {
        h += '<div class="plan-state is-error"><b>실행 중 오류 — 일부 주문이 이미 접수됐을 수 있습니다</b><span>' + esc(data.error || '') +
          '</span><span>아래 항목별 상태와 주문 이력, KIS 앱 미체결 내역을 확인하기 전에는 재시도하지 마세요.</span></div>';
      } else {
        h += '<div class="plan-state is-warn"><b>요청 전체가 거부됐습니다 — 주문은 전송되지 않았습니다</b><span>' + esc(data.error || '') + '</span>' +
          (STALE_PLAN_RE.test(String(data.error || ''))
            ? '<span>다른 탭·기기의 실행이나 만료 때문에 이 계획은 더 이상 쓸 수 없습니다. 새 계획을 자동으로 다시 조회했습니다 — 내용을 확인하고 다시 실행하세요.</span>'
            : '<span>새 계획을 다시 조회했습니다.</span>') + '</div>';
      }
    }

    var risky = results.filter(mayBeAccepted);
    if (risky.length) {
      h += '<div class="plan-state is-error"><b>주문이 실제로 접수됐을 수 있습니다 (' + risky.length + '건)</b>' +
        '<span>응답을 확인하지 못해 주문 잠금을 유지했습니다. KIS 앱 미체결 조회로 접수 여부를 확인하기 전에는 같은 종목을 다시 주문하지 마세요.</span></div>';
    }

    h += '<div class="result-counts">' +
      '<span class="result-tag ok">접수 ' + num(sm.ok) + '</span>' +
      '<span class="result-tag dry">모의 ' + num(sm.dry) + '</span>' +
      '<span class="result-tag blocked">건너뜀 ' + num(sm.skip) + '</span>' +
      '<span class="result-tag fail">실패 ' + num(sm.fail) + '</span>' +
      '</div>';
    if (sm.sellAmt || sm.buyAmt) {
      h += '<p class="order-note">' + (data.dryRun ? '모의 ' : '접수 ') + '금액: 매도 ' + esc(won(sm.sellAmt)) + '원 · 매수 ' + esc(won(sm.buyAmt)) + '원</p>';
    }

    if (!results.length) h += '<div class="empty">결과 항목이 없습니다.</div>';
    h += results.map(function (r) {
      var m = RESULT_META[r.status] || { kind: 'fail', label: r.status || '알 수 없음' };
      var req = state.resultsRequested ? state.resultsRequested[String(r.row)] : undefined;
      var qtyTxt = r.qty ? qtyFmt(r.qty) + '주' : '';
      if (req !== undefined && r.qty && Number(r.qty) !== Number(req)) qtyTxt += '(요청 ' + qtyFmt(req) + '주에서 축소)';
      var detail = [r.side, qtyTxt].filter(Boolean).join(' ');
      if (num(r.amountKrw)) detail += ' · 약 ' + won(r.amountKrw) + '원';
      if (r.limitPrice) detail += ' · 지정가 ' + (r.currency === 'USD' ? '$' + r.limitPrice : won(r.limitPrice) + '원') + (r.limitBasis ? '(' + r.limitBasis + ')' : '');
      return '<div class="result-row">' +
        '<span class="result-tag ' + m.kind + '">' + esc(m.label) + '</span>' +
        '<span class="result-body">' +
          '<span class="result-name">' + esc(r.name || ('row ' + (r.row || '?'))) +
            (r.accountName ? ' <span class="result-sub">' + esc(r.accountName) + (r.reasonLabel ? ' · ' + esc(r.reasonLabel) : '') + '</span>' : '') + '</span>' +
          (detail ? '<span class="result-detail">' + esc(detail) + '</span>' : '') +
          (r.reason ? '<span class="result-msg' + (r.status === 'FAIL' ? ' is-warn' : '') + '">' + esc(r.reason) + '</span>' : '') +
          (mayBeAccepted(r) ? '<span class="result-msg is-warn"><b>주문이 실제로 접수됐을 수 있음 — KIS 앱에서 확인하세요.</b></span>' : '') +
          (clearlyRejected(r) ? '<span class="result-msg">증권사가 거부 — 주문은 성립하지 않았고 잠금도 풀렸습니다.</span>' : '') +
          (r.odno ? '<span class="result-msg">주문번호 ' + esc(r.odno) + '</span>' : '') +
          (r.msg1 ? (r.status === 'DRYRUN'
            ? '<details class="result-raw"><summary>모의 주문 내용</summary><code>' + esc(r.msg1) + '</code></details>'
            : '<span class="result-msg">증권사 응답: ' + esc(r.msg1) + (r.rt_cd !== undefined && r.rt_cd !== '' ? ' (rt_cd ' + esc(r.rt_cd) + ')' : '') + '</span>') : '') +
          (r.auditLogError ? '<span class="result-msg is-warn">감사로그 기록 실패: ' + esc(r.auditLogError) + '</span>' : '') +
        '</span>' +
      '</div>';
    }).join('');

    list.innerHTML = h;
  }

  /* ── 감사로그 ───────────────────────────────────────────── */

  function renderLogWarn() {
    var el = $('orderLogWarn');
    if (!state.unknownSend) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent =
      when(state.unknownSend.at.toISOString()) + ' 전송한 ' + state.unknownSend.rows.length +
      '건(row ' + state.unknownSend.rows.join(', ') + ')의 결과를 받지 못했습니다. ' +
      '주문이 실제로 전송됐을 수 있으니 아래 이력과 KIS 앱에서 해당 종목을 반드시 확인하세요.';
  }

  /** v6 이전 행은 status 가 null → rtCd 로 추정. rtCd: '0'=접수, 'DRYRUN', '9'=건너뜀, 그 외=실패 */
  function logStatus(e) {
    if (e.status && RESULT_META[e.status]) return e.status;
    var code = String(e.rtCd === null || e.rtCd === undefined ? '' : e.rtCd);
    if (code === '0') return 'OK';
    if (code === 'DRYRUN') return 'DRYRUN';
    if (code === '9') return 'SKIP';
    return 'FAIL';
  }

  function renderLog() {
    var list = $('orderLogList');
    renderLogWarn();
    if (state.logError) {
      list.innerHTML = '<div class="empty">이력을 불러오지 못했습니다: ' + esc(state.logError) + '</div>';
      return;
    }
    if (!state.log.length) {
      list.innerHTML = '<div class="empty">기록된 주문 이력이 없습니다.</div>';
      return;
    }
    list.innerHTML = state.log.map(function (e) {
      var st = logStatus(e);
      var m = RESULT_META[st];
      var dry = e.dryRun === true || st === 'DRYRUN';
      var meta = [e.account, e.market === 'US' ? '미국' : (e.market ? '국내' : ''), e.reasonType,
        e.planId ? '계획 ' + String(e.planId).slice(0, 8) : '', e.odno ? '주문번호 ' + e.odno : ''].filter(Boolean).join(' · ');
      return '<div class="result-row' + (dry ? ' is-dry' : '') + '">' +
        '<span class="result-tag ' + m.kind + '">' + esc(m.label) + '</span>' +
        '<span class="result-body">' +
          '<span class="result-name">' + esc(e.name || ('row ' + (e.row || '?'))) +
            (dry ? ' <span class="otag is-dry">모의(DRY_RUN)</span>' : '') +
            (e.status === null || e.status === undefined ? ' <span class="otag">이전 형식</span>' : '') + '</span>' +
          '<span class="result-detail">' + esc(when(e.at)) +
            (e.side ? ' · ' + esc(e.side) + ' ' + esc(qtyFmt(e.qty)) + '주 · ' + esc(won(e.amount)) + '원' : '') + '</span>' +
          (meta ? '<span class="result-msg">' + esc(meta) + '</span>' : '') +
          (e.message ? '<span class="result-msg' + (st === 'FAIL' ? ' is-warn' : '') + '">' + esc(e.message) + '</span>' : '') +
          (st === 'FAIL' && /잠금 유지/.test(String(e.message || '')) ? '<span class="result-msg is-warn"><b>실제로 접수됐을 수 있음 — KIS 앱에서 확인</b></span>' : '') +
          (st === 'FAIL' && /^주문 거부/.test(String(e.message || '')) ? '<span class="result-msg">증권사가 거부 — 주문 안 됨</span>' : '') +
        '</span>' +
      '</div>';
    }).join('');
  }

  /* ── 로딩 ───────────────────────────────────────────────── */

  async function loadLimits() {
    try { state.limits = await API.apiGet('orderLimits'); }
    catch (e) { state.limits = null; }
    renderPlan();
  }

  function applyPlan(plan) {
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
      throw new Error('계획 응답 형식이 예상과 다릅니다(객체 아님) — 백엔드 버전을 확인하세요.');
    }
    state.plan = plan;
    state.planError = null;
    state.planLoaded = true;
    state.planFetchedAt = new Date();
    state.planUsed = false;
    state.planStale = isStaleBy(plan.execEpoch);   // 정상이라면 false(생성 직후). 방어적 확인.
    resetSelection();
  }

  async function loadPlan(silent) {
    if (state.loading) return;
    state.loading = true;
    $('orderReloadBtn').disabled = true;
    if (!silent) { state.planLoaded = false; state.plan = null; renderPlan(); }
    setExecNotice(null);
    try {
      applyPlan(await API.apiGet('rebalancePlan'));
    } catch (e) {
      state.planError = e.message;
      state.planLoaded = true;
      state.plan = null;
      state.sel = {};
    } finally {
      state.loading = false;
      $('orderReloadBtn').disabled = false;
      renderPlan();
      if (state.pendingNotice && !state.reloadAfter) { setExecNotice(state.pendingNotice); state.pendingNotice = null; }
      if (state.reloadAfter) { state.reloadAfter = false; loadPlan(true); }
    }
  }

  async function loadLog() {
    try {
      state.log = (await API.apiGet('orderLog', { limit: 30 })) || [];
      state.logError = null;
    } catch (e) {
      state.log = [];
      state.logError = e.message;
    }
    renderLog();
  }

  /* ── 배선 ───────────────────────────────────────────────── */

  var activated = false;

  var lastExecutable = null;
  function tick() {
    if (!state.plan || !state.plan.planId) return;
    renderCountdown();
    if (!$('orderConfirmOverlay').hidden) updateConfirmBtn();
    var now = planExecutable();
    if (now !== lastExecutable) { lastExecutable = now; renderSummary(); }
  }

  function activate() {
    if (!tickTimer) tickTimer = setInterval(tick, 1000);
    if (activated) { if (state.planStale && !state.loading) loadPlan(true); return; }
    activated = true;
    loadLimits();
    loadPlan(false);
    loadLog();
  }

  function invalidate() {
    if (!activated) return;
    loadPlan(true);
  }

  function wire() {
    $('orderPlanList').addEventListener('change', function (e) {
      var t = e.target;
      if (t.classList.contains('order-check')) onCheck(t.dataset.row, t.checked);
      else if (t.classList.contains('order-qty-input')) onQty(t.dataset.row, t.value);
    });

    $('orderDefaultBtn').addEventListener('click', function () {
      resetSelection();
      setExecNotice(null);
      renderPlanListOnly();
      toast('서버 기본 선택으로 되돌렸습니다.');
    });
    $('orderClearBtn').addEventListener('click', function () {
      Object.keys(state.sel).forEach(function (k) { state.sel[k].checked = false; });
      setExecNotice(null);
      renderPlanListOnly();
    });

    $('viewOrders').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.ex-unlock') : null;
      if (!b || !global.SettingsView) return;
      global.SettingsView.confirmClearLock(Number(b.dataset.row), b.dataset.name, function () { loadPlan(true); }, b.dataset.kind || null);
    });

    $('orderReloadBtn').addEventListener('click', function () { loadPlan(false); });
    $('orderLogReloadBtn').addEventListener('click', loadLog);

    $('orderExecBtn').addEventListener('click', requestConfirm);
    $('orderConfirmList').addEventListener('change', updateConfirmBtn);
    $('orderConfirmBtn').addEventListener('click', executeConfirmed);
    $('orderCancelBtn').addEventListener('click', closeConfirm);

    $('orderConfirmOverlay').addEventListener('click', function (e) {
      if (e.target === this && !state.executing) closeConfirm();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('orderConfirmOverlay').hidden && !state.executing) closeConfirm();
    });
  }

  // executeConfirmed 는 의도적으로 공개하지 않는다.
  global.OrdersView = {
    wire: wire,
    activate: activate,
    invalidate: invalidate,
    noteExecEpoch: noteExecEpoch,
    hasLivePlan: function () { return !!(state.plan && state.plan.planId && !state.planUsed && !state.planStale); },
    _state: state,
    _summarize: summarize
  };
})(window);
