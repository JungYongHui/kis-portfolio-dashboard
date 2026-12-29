/**
 * 리밸런싱 설정 뷰 (v6): GET rebalConfig / POST setRebalConfig / POST clearOrderLock.
 *
 * - 서버 정책(apiPolicy)을 그대로 따른다: ON_ONLY(DRY_RUN — 켜기만), DOWN(현재값 이하로만),
 *   LATER(늦게만), EARLIER(이르게만), FREE(범위 안 자유). 프론트 검사는 안내용이고 최종 판단은 서버.
 * - **DRY_RUN 끄기(실주문 전환)는 화면에서 할 수 없다.** 사용자가 GAS 스크립트 속성에서 직접 한다.
 * - 잠금 해제는 커스텀 확인 모달을 거친다(이미 접수된 주문이 살아 있으면 중복 주문 위험).
 */
(function (global) {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  var state = { cfg: null, error: null, loading: false, saving: false, lock: null, lockBusy: false };

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function won(v) {
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '–';
    return Math.round(Number(v)).toLocaleString('ko-KR');
  }
  function when(iso) {
    if (!iso) return '–';
    var d = new Date(iso);
    return isNaN(d.getTime()) ? String(iso) : d.toLocaleString('ko-KR', { hour12: false });
  }
  function toast(msg) { if (global.Dashboard && global.Dashboard.toast) global.Dashboard.toast(msg); }
  function hm(s) { var m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; }

  var POLICY_TEXT = {
    ON_ONLY: '화면에서는 켜기만 가능',
    DOWN: '현재값 이하로만(조이기)',
    UP: '현재값 이상으로만(조이기)',
    LATER: '현재보다 늦게만(좁히기)',
    EARLIER: '현재보다 이르게만(좁히기)',
    FREE: ''
  };
  /** 알 수 없는 정책은 화면에서 바꾸지 않는다(fail-closed). */
  function editable(s) { return s.apiPolicy !== 'ON_ONLY' && Object.prototype.hasOwnProperty.call(POLICY_TEXT, s.apiPolicy || 'FREE'); }

  /* ── 렌더 ───────────────────────────────────────────── */

  function dryCardHtml(cfg) {
    var on = cfg.values && cfg.values.DRY_RUN === true;
    return '<div class="mode-banner ' + (on ? 'is-dry' : 'is-live') + '">' +
      (on
        ? '<b>모의 모드(DRY_RUN) 켜짐 — 실제 주문 안 나감</b>' +
          '<span>실주문으로 바꾸는 것(끄기)은 이 화면에서 할 수 없습니다. 사용자가 직접 GAS 편집기 → 프로젝트 설정 → ' +
          '스크립트 속성에서 <code>DRY_RUN</code> 값을 <code>false</code>로 바꿔야 합니다. 바꾸기 전에 만든 계획은 실행이 거부되니 다시 조회하세요.</span>'
        : '<b>실주문 모드 — 실행하면 실제 주문이 나갑니다</b>' +
          '<span>모의 모드로 되돌리려면 아래 버튼을 누르세요(켜기는 화면에서 가능, 끄기는 스크립트 속성에서만).</span>' +
          '<button type="button" class="btn btn-secondary" id="cfgDryOnBtn">모의 모드 켜기</button>') +
      '</div>';
  }

  /** 파손 잠금(@30 corruptLockKeys/lockWarnings). ORDER_LOCK_<행> 키는 앱에서 해제, 그 밖의 키는 스크립트 속성에서 직접 삭제. */
  function corruptHtml(cfg, names) {
    var keys = cfg.corruptLockKeys || [];
    if (!keys.length) return '';
    return '<div class="plan-state is-error"><b>주문 잠금 데이터 파손 — 지금은 모든 종목이 잠금으로 취급됩니다</b>' +
      (cfg.lockWarnings || []).map(function (w) { return '<span>' + esc(w) + '</span>'; }).join('') +
      '<span>KIS 앱에서 미체결을 확인한 뒤 아래 파손 키를 해제하세요.</span></div>' +
      keys.map(function (k) {
        var m = /^ORDER_LOCK_(\d+)$/.exec(String(k));
        var nm = m ? (names[m[1]] || ('row ' + m[1])) : '';
        return '<div class="lock-row"><div class="lock-body"><b>' + esc(k) + '</b> <span class="otag is-exit">파손</span>' +
          (m ? '<span class="lock-meta">' + esc(nm) + '</span>' : '<span class="lock-meta">행 번호가 없는 키 — GAS 스크립트 속성에서 직접 삭제하세요</span>') + '</div>' +
          (m ? '<button type="button" class="link-btn lock-clear-btn" data-row="' + esc(m[1]) + '" data-name="' + esc(nm) + '(파손된 잠금)" data-kind="CORRUPT">파손 잠금 해제…</button>' : '') +
          '</div>';
      }).join('');
  }

  function locksHtml(cfg) {
    var locks = cfg.orderLocks || {};      // @30: 실제 저장된 정상 잠금만
    var rows = Object.keys(locks);
    var names = {};
    (cfg.assetRows || []).forEach(function (a) { names[a.row] = a.name; });
    var ch = corruptHtml(cfg, names);
    if (!rows.length) return ch || '<div class="empty">주문 잠금 중인 종목이 없습니다.</div>';
    return ch + rows.map(function (r) {
      var l = locks[r] || {};
      var kind = l.dry ? 'DRY' : 'REAL';
      return '<div class="lock-row">' +
        '<div class="lock-body">' +
          '<b>' + esc(names[r] || ('row ' + r)) + '</b>' +
          (l.dry ? ' <span class="otag is-dry">모의 잠금</span>' : ' <span class="otag is-exit">실주문 잠금</span>') +
          '<span class="lock-meta">' + esc(l.side || '') + ' ' + esc(l.qty || '') + '주 · ' + esc(when(l.at)) +
            (l.odno ? ' · 주문번호 ' + esc(l.odno) : '') + '</span>' +
        '</div>' +
        '<button type="button" class="link-btn lock-clear-btn" data-row="' + esc(r) + '" data-name="' + esc(names[r] || ('row ' + r)) + '"' +
          ' data-kind="' + kind + '">잠금 해제…</button>' +
      '</div>';
    }).join('');
  }

  function inputHtml(s, v) {
    var id = 'cfg_' + s.k;
    var dis = editable(s) ? '' : ' disabled';
    if (s.t === 'bool') {
      return '<select class="viz-select cfg-input" id="' + id + '" data-k="' + esc(s.k) + '"' + dis + '>' +
        '<option value="true"' + (v === true ? ' selected' : '') + '>켜짐</option>' +
        '<option value="false"' + (v === false ? ' selected' : '') + '>꺼짐</option></select>';
    }
    if (s.t === 'enum') {
      return '<select class="viz-select cfg-input" id="' + id + '" data-k="' + esc(s.k) + '"' + dis + '>' +
        (s.opts || []).map(function (o) { return '<option' + (o === v ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') +
        '</select>';
    }
    if (s.t === 'num') {
      var max = s.apiPolicy === 'DOWN' ? Math.min(Number(s.max), Number(v)) : s.max;
      var min = s.apiPolicy === 'UP' ? Math.max(Number(s.min), Number(v)) : s.min;
      return '<input type="number" class="cfg-input" id="' + id + '" data-k="' + esc(s.k) + '" step="any" inputmode="decimal"' +
        ' min="' + esc(min) + '" max="' + esc(max) + '" value="' + esc(v) + '"' + dis + '>';
    }
    return '<input type="text" class="cfg-input" id="' + id + '" data-k="' + esc(s.k) + '" value="' + esc(v) + '"' +
      (s.t === 'time' ? ' placeholder="HH:MM" inputmode="numeric"' : '') + dis + '>';
  }

  function hintOf(s, v) {
    var parts = [];
    if (s.t === 'num' && isFinite(Number(s.max)) && Number(s.max) <= 1 && isFinite(Number(v))) parts.push('현재 ' + (Number(v) * 100).toFixed(2).replace(/\.?0+$/, '') + '%');
    if (s.t === 'num' || s.t === 'time') parts.push('범위 ' + s.min + '~' + s.max);
    if (POLICY_TEXT[s.apiPolicy]) parts.push(POLICY_TEXT[s.apiPolicy]);
    if (!editable(s) && s.apiPolicy !== 'ON_ONLY') parts.push('알 수 없는 정책(' + s.apiPolicy + ') — 화면에서 변경 불가');
    if (s.overridden) parts.push('스크립트 속성 값');
    else parts.push('기본값');
    return parts.join(' · ');
  }

  function specHtml(cfg) {
    var groups = {};
    var order = [];
    (cfg.spec || []).forEach(function (s) {
      if (s.k === 'DRY_RUN') return;
      if (!groups[s.g]) { groups[s.g] = []; order.push(s.g); }
      groups[s.g].push(s);
    });
    return order.map(function (g) {
      return '<details class="cfg-group"' + (g === '안전' ? ' open' : '') + '><summary>' + esc(g) + ' (' + groups[g].length + ')</summary>' +
        groups[g].map(function (s) {
          var v = cfg.values ? cfg.values[s.k] : undefined;
          return '<div class="cfg-row">' +
            '<label class="cfg-label" for="cfg_' + esc(s.k) + '">' + esc(s.label || s.k) + '<code>' + esc(s.k) + '</code></label>' +
            inputHtml(s, v) +
            '<span class="cfg-hint">' + esc(hintOf(s, v)) + '</span>' +
            '</div>';
        }).join('') + '</details>';
    }).join('');
  }

  function render() {
    var box = $('settingsBody');
    if (state.error) { box.innerHTML = '<div class="empty">설정을 불러오지 못했습니다: ' + esc(state.error) + '</div>'; return; }
    if (!state.cfg) { box.innerHTML = '<div class="empty">불러오는 중…</div>'; return; }
    var cfg = state.cfg;
    var cd = cfg.cooldown || {};
    var h = dryCardHtml(cfg);

    // warnings = lockWarnings + 설정 경고(@30). 잠금 경고는 아래 잠금 카드에서 보여주므로 여기서는 뺀다.
    var lw = cfg.lockWarnings || [];
    var cw = (cfg.warnings || []).filter(function (w) { return lw.indexOf(w) < 0; });
    if (cw.length) {
      h += cw.map(function (w) { return '<div class="plan-alert">' + esc(w) + '</div>'; }).join('');
    }

    h += '<section class="viz-card"><div class="viz-card-head"><h2>주문 잠금</h2></div>' +
      '<p class="viz-note">주문을 보낸 종목은 체결·실잔고 반영이 확인될 때까지 잠겨 계획에서 빠집니다(모의 실행도 그날 잠김). ' +
      '이미 접수된 주문이 미체결로 살아 있으면 해제 후 다시 주문할 때 <b>중복 주문</b>이 됩니다.</p>' +
      locksHtml(cfg) + '</section>';

    h += '<section class="viz-card"><div class="viz-card-head"><h2>상태</h2></div>' +
      '<div class="plan-kvs">' +
      '<div class="plan-kv"><span>마지막 실행</span><b>' + (cfg.execEpoch ? esc(when(cfg.execEpoch)) : '기록 없음') + '</b></div>' +
      '<div class="plan-kv"><span>매도 쿨다운</span><b>' + (cd.active ? '진행 중 D-' + esc(cd.daysLeft) : '없음') +
        (cd.lastDate ? ' · 마지막 ' + esc(cd.lastDate) : '') + '</b></div>' +
      '<div class="plan-kv"><span>종목당 주문 상한</span><b>' + esc(won(cfg.readOnly && cfg.readOnly.MAX_ORDER_AMOUNT_PER_ITEM)) + '원</b></div>' +
      '</div><p class="viz-note">' + esc((cfg.readOnly && cfg.readOnly.note) || '') + '. 종목 세금 분류(ASSET_TYPES)도 스크립트 속성에서만 바꿉니다.</p></section>';

    h += '<section class="viz-card"><div class="viz-card-head"><h2>리밸런싱 설정</h2></div>' +
      '<p class="viz-note">비율 값은 분수입니다(0.15 = 15%). 안전 상한은 <b>조이는 방향으로만</b> 바꿀 수 있고, ' +
      '풀어주는 방향은 스크립트 속성에서 사용자가 직접 바꿔야 합니다. 저장은 원자적입니다 — 하나라도 거부되면 아무것도 저장되지 않습니다.</p>' +
      specHtml(cfg) +
      '<div id="cfgDiff" class="cfg-diff" hidden></div>' +
      '<p class="sheet-err" id="cfgError" hidden></p>' +
      '<button type="button" class="btn btn-primary btn-block" id="cfgSaveBtn" disabled>변경 사항 저장</button>' +
      '</section>';

    if ((cfg.assetRows || []).length) {
      h += '<details class="cfg-group"><summary>종목 세금 분류(읽기 전용)</summary>' +
        cfg.assetRows.map(function (a) {
          return '<div class="plan-kv"><span>' + esc(a.name || ('row ' + a.row)) + '</span><b>' + esc(a.type) + (a.overridden ? ' (속성)' : '') + '</b></div>';
        }).join('') + '</details>';
    }
    box.innerHTML = h;
    updateDiff();
  }

  /* ── 변경 감지·검증 ─────────────────────────────────── */

  function collectChanges() {
    var cfg = state.cfg, out = [], errors = [];
    if (!cfg) return { changes: out, errors: errors };
    (cfg.spec || []).forEach(function (s) {
      if (s.k === 'DRY_RUN') return;
      var el = $('cfg_' + s.k);
      if (!el || !editable(s)) return;
      var cur = cfg.values[s.k], raw = el.value, val;
      if (s.t === 'num') {
        if (String(raw).trim() === '') { errors.push(s.k + ': 값이 비어 있습니다'); return; }
        val = Number(raw);
        if (!isFinite(val)) { errors.push(s.k + ': 숫자가 아닙니다'); return; }
        if (val === Number(cur)) return;
        if (val < Number(s.min) || val > Number(s.max)) errors.push(s.k + ': ' + s.min + '~' + s.max + ' 범위');
        if (s.apiPolicy === 'DOWN' && val > Number(cur) + 1e-12) errors.push(s.k + ': 현재값(' + cur + ') 이하로만 바꿀 수 있습니다');
        if (s.apiPolicy === 'UP' && val < Number(cur) - 1e-12) errors.push(s.k + ': 현재값(' + cur + ') 이상으로만 바꿀 수 있습니다');
      } else if (s.t === 'bool') {
        val = raw === 'true';
        if (val === cur) return;
      } else if (s.t === 'time') {
        val = String(raw).trim();
        if (val === String(cur)) return;
        if (!(hm(val) >= hm(s.min) && hm(val) <= hm(s.max))) errors.push(s.k + ': ' + s.min + '~' + s.max + ' (HH:MM)');
        if (s.apiPolicy === 'LATER' && hm(val) < hm(cur)) errors.push(s.k + ': 현재값(' + cur + ')보다 늦게만');
        if (s.apiPolicy === 'EARLIER' && hm(val) > hm(cur)) errors.push(s.k + ': 현재값(' + cur + ')보다 이르게만');
      } else {
        val = String(raw).trim();
        if (val === String(cur === null || cur === undefined ? '' : cur)) return;
      }
      out.push({ k: s.k, from: cur, to: val });
    });
    return { changes: out, errors: errors };
  }

  function updateDiff() {
    var r = collectChanges();
    var d = $('cfgDiff'), btn = $('cfgSaveBtn'), err = $('cfgError');
    if (!d) return;
    d.hidden = !r.changes.length;
    d.innerHTML = r.changes.length
      ? '<b>변경 예정 ' + r.changes.length + '건</b>' + r.changes.map(function (c) {
          return '<div class="redist-row"><span class="redist-name">' + esc(c.k) + '</span><span class="redist-val"><span class="redist-prev">' +
            esc(String(c.from)) + ' → </span>' + esc(String(c.to)) + '</span></div>';
        }).join('')
      : '';
    err.hidden = !r.errors.length;
    err.textContent = r.errors.join(' / ');
    btn.disabled = state.saving || !r.changes.length || r.errors.length > 0;
  }

  async function save(values) {
    if (state.saving) return;
    state.saving = true;
    var btn = $('cfgSaveBtn');
    if (btn) btn.disabled = true;
    try {
      state.cfg = await API.apiPost('setRebalConfig', { values: values });
      state.error = null;
      render();
      toast('설정을 저장했습니다. 리밸런싱 계획을 다시 조회합니다.');
      if (global.OrdersView) global.OrdersView.invalidate();
    } catch (e) {
      var err = $('cfgError');
      if (err) { err.hidden = false; err.textContent = '저장 실패(아무것도 저장되지 않음): ' + e.message; }
    } finally {
      state.saving = false;
      updateDiff();
    }
  }

  /* ── 잠금 해제 확인 모달 ─────────────────────────────── */

  /**
   * 잠금 해제 확인. kind(@30 lockKind): 'DRY'(모의 — 약한 안내, 체크 불필요) | 'REAL'(실주문) | 'CORRUPT'(파손) | 모름(null → 실주문과 같이 강하게).
   */
  function confirmClearLock(row, name, onDone, kind) {
    var needCheck = kind !== 'DRY';
    state.lock = { row: Number(row), name: name, onDone: onDone || null, needCheck: needCheck };
    $('lockConfirmTitle').textContent = '주문 잠금 해제 — ' + (name || ('row ' + row));
    var warn = $('lockConfirmWarn');
    warn.className = kind === 'DRY' ? 'sheet-info' : 'sheet-warn';
    warn.innerHTML = kind === 'DRY'
      ? '<b>모의 실행으로 생긴 잠금입니다</b>(실제 주문 없음). 해제하면 이 종목이 다음 계획에 다시 나옵니다.'
      : (kind === 'CORRUPT'
        ? '<b>파손된 잠금 데이터를 지웁니다.</b> 이 종목에 실제로 주문이 나갔는지 기록으로 알 수 없는 상태입니다. ' +
          'KIS 앱에서 이 종목의 미체결·체결 내역을 반드시 확인한 뒤 해제하세요. 해제하면 다른 종목들의 일괄 잠금도 풀립니다.'
        : '<b>이미 접수된 주문이 미체결로 살아 있으면, 해제 후 다시 주문할 때 중복 주문이 됩니다.</b><br>' +
          '먼저 KIS 앱에서 이 종목의 미체결·체결 내역을 확인하세요. 확인했으면 아래 체크 후 해제하세요.');
    $('lockConfirmCheck').checked = false;
    $('lockConfirmCheck').closest('label').hidden = !needCheck;
    $('lockConfirmErr').hidden = true;
    $('lockConfirmBtn').disabled = needCheck;
    $('lockConfirmOverlay').hidden = false;
    $('lockCancelBtn').focus();
  }

  function closeLock() {
    if (state.lockBusy) return;
    state.lock = null;
    $('lockConfirmOverlay').hidden = true;
  }

  async function doClearLock() {
    var l = state.lock;
    if (!l || state.lockBusy || (l.needCheck && !$('lockConfirmCheck').checked)) return;
    state.lockBusy = true;
    $('lockConfirmBtn').disabled = true;
    try {
      var res = await API.apiPost('clearOrderLock', { row: l.row });
      state.lockBusy = false;
      closeLock();
      toast(res && res.cleared ? '잠금을 해제했습니다.' : '해제할 잠금이 없었습니다(이미 풀림).');
      if (l.onDone) l.onDone(res);
      if (activated) load();
      if (global.OrdersView) global.OrdersView.invalidate();
    } catch (e) {
      state.lockBusy = false;
      var err = $('lockConfirmErr');
      err.hidden = false;
      err.textContent = '해제 실패: ' + e.message;
      $('lockConfirmBtn').disabled = l.needCheck && !$('lockConfirmCheck').checked;
    }
  }

  /* ── 로딩·배선 ──────────────────────────────────────── */

  async function load() {
    if (state.loading) return;
    state.loading = true;
    try {
      state.cfg = await API.apiGet('rebalConfig');
      state.error = null;
    } catch (e) {
      state.error = e.message;
    } finally {
      state.loading = false;
      render();
    }
  }

  var activated = false;
  function activate() {
    if (activated) return;
    activated = true;
    render();
    load();
  }

  function wire() {
    var box = $('settingsBody');
    box.addEventListener('input', function (e) { if (e.target.classList.contains('cfg-input')) updateDiff(); });
    box.addEventListener('change', function (e) { if (e.target.classList.contains('cfg-input')) updateDiff(); });
    box.addEventListener('click', function (e) {
      if (!e.target.closest) return;
      var lb = e.target.closest('.lock-clear-btn');
      if (lb) { confirmClearLock(Number(lb.dataset.row), lb.dataset.name, null, lb.dataset.kind || null); return; }
      if (e.target.id === 'cfgDryOnBtn') { save({ DRY_RUN: true }); return; }
      if (e.target.id === 'cfgSaveBtn') {
        var r = collectChanges();
        if (!r.changes.length || r.errors.length) return;
        var values = {};
        r.changes.forEach(function (c) { values[c.k] = c.to; });
        save(values);
      }
    });
    $('settingsReloadBtn').addEventListener('click', load);

    $('lockConfirmCheck').addEventListener('change', function () { $('lockConfirmBtn').disabled = !this.checked || state.lockBusy; });
    $('lockConfirmBtn').addEventListener('click', doClearLock);
    $('lockCancelBtn').addEventListener('click', closeLock);
    $('lockConfirmOverlay').addEventListener('click', function (e) { if (e.target === this) closeLock(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('lockConfirmOverlay').hidden) closeLock();
    });
  }

  /**
   * 사용자가 설정을 고치는 중인가(저장 안 한 변경·저장 중·입력칸 포커스·잠금 해제 확인).
   * app.js 의 자동 시세 갱신이 이 동안 화면을 다시 그리지 않도록 쓴다.
   */
  function isEditing() {
    if (state.saving || state.lockBusy) return true;
    var a = document.activeElement;
    var box = $('settingsBody');
    if (a && box && box.contains(a) && a.classList && a.classList.contains('cfg-input')) return true;
    return collectChanges().changes.length > 0;
  }

  global.SettingsView = { wire: wire, activate: activate, confirmClearLock: confirmClearLock, isEditing: isEditing, _state: state };
})(window);
