/**
 * 화면 조립.
 *
 * 필드명은 docs/api-contract.md 와 backend/Code.js 의 getPortfolioData() 반환 shape을 그대로 따른다.
 * 임의 변환/이름 바꾸기 금지.
 *
 * v6: 카드 배지는 portfolio 의 item.rebalBadge / item.band / cat.band 만 쓴다.
 * rebalancePlan 은 KIS 를 호출하므로 보유현황 로딩에서 부르지 않는다(주문 탭에서만).
 *
 * 비율 필드 스케일 주의: targetPct / curPct / currentPct / pnlPct / totalPnlPct 는
 * 시트 셀의 퍼센트 서식 원본값이라 "분수"(0.153 = 15.3%)로 온다. 표시할 때만 ×100 한다.
 * (기존 검증된 Index_v4 UI 의 렌더링과 동일한 처리)
 */
(function () {
  'use strict';

  var state = {
    portfolio: null,
    itemByRow: {},     // row -> portfolio 항목(+catName) — 상세 모달이 참조
    priceByRow: null,  // row -> priceSources 항목(시세 신선도). 첫 상세 모달에서 지연 로드
    filter: 'all',
    loading: false,
    view: 'holdings',  // 'holdings' | 'trends' | 'orders' | 'settings'
    targetEdit: null,  // 목표비중 수정 중인 항목 {scope, row, name, targetPct}
    targetSaving: false,
    detailRow: null,   // 상세 모달에 떠 있는 종목 row
    cashSaving: false
  };

  var $ = function (id) { return document.getElementById(id); };

  /* ── 포맷터 ─────────────────────────────────────── */

  function num(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }

  /** 금액(원). 소수점은 버리고 천단위 구분. */
  function won(v) {
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '–';
    return Math.round(Number(v)).toLocaleString('ko-KR');
  }

  /** 수량. 소수 보유가 있을 수 있으므로 최대 4자리까지만 살린다. */
  function qtyFmt(v) {
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '–';
    return Number(v).toLocaleString('ko-KR', { maximumFractionDigits: 4 });
  }

  /** 분수(0.153) → '15.3%' */
  function pct(v, digits) {
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '–';
    return (Number(v) * 100).toFixed(digits === undefined ? 1 : digits) + '%';
  }

  function signedPct(v, digits) {
    var n = num(v);
    return (n >= 0 ? '+' : '') + pct(n, digits);
  }

  /** 부호 붙은 금액. '+1,234' / '-1,234' */
  function signedWon(v) {
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '–';
    var n = Math.round(Number(v));
    return (n >= 0 ? '+' : '') + n.toLocaleString('ko-KR');
  }

  /**
   * ISO 시각 → '3분 전' 같은 상대 표기.
   * 시세 신선도는 "언제 갱신됐는지"가 핵심이라 절대시각보다 경과시간이 먼저 읽혀야 한다.
   * 파싱 불가/미래 시각이면 null 을 돌려주고 호출부가 절대시각만 보여준다.
   */
  function agoText(iso) {
    if (!iso) return null;
    var t = Date.parse(iso);
    if (!isFinite(t)) return null;
    var sec = Math.floor((Date.now() - t) / 1000);
    if (sec < 0) return null;
    if (sec < 60) return '방금 전';
    var min = Math.floor(sec / 60);
    if (min < 60) return min + '분 전';
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + '시간 전';
    return Math.floor(hr / 24) + '일 전';
  }

  /** ISO 시각 → 'M월 D일 HH:MM' (로컬). */
  function whenText(iso) {
    if (!iso) return '';
    var t = new Date(iso);
    if (!isFinite(t.getTime())) return String(iso);
    return (t.getMonth() + 1) + '월 ' + t.getDate() + '일 ' +
      String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
  }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ── 토스트 / 상태 ───────────────────────────────── */

  var toastTimer = null;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }

  function setStatus(msg, isError) {
    var box = $('statusBox');
    if (!msg) { box.hidden = true; box.textContent = ''; return; }
    box.hidden = false;
    box.textContent = msg;
    box.classList.toggle('error', !!isError);
  }

  /* ── 탭(화면 전환) ──────────────────────────────── */

  function setView(view) {
    state.view = view;
    $('viewHoldings').hidden = view !== 'holdings';
    $('viewTrends').hidden = view !== 'trends';
    $('viewOrders').hidden = view !== 'orders';
    $('viewSettings').hidden = view !== 'settings';
    // 카테고리 칩 필터는 보유 현황 화면 전용이다.
    $('chipBar').hidden = view !== 'holdings';

    Array.prototype.forEach.call($('tabBar').querySelectorAll('.tab'), function (b) {
      b.setAttribute('aria-selected', String(b.dataset.view === view));
    });

    // 추이 뷰는 열릴 때 처음으로 history 를 부른다(보유 현황만 볼 사람에게 왕복을 강요하지 않는다).
    if (view === 'trends' && window.TrendsView) window.TrendsView.activate();
    // 주문 뷰도 마찬가지 — 열릴 때 계획/상한/이력을 처음 받아온다(읽기 전용 호출뿐).
    if (view === 'orders' && window.OrdersView) window.OrdersView.activate();
    if (view === 'settings' && window.SettingsView) window.SettingsView.activate();
    if (typeof Live !== 'undefined') Live.nudge();
  }

  function wireTabs() {
    Array.prototype.forEach.call($('tabBar').querySelectorAll('.tab'), function (b) {
      b.addEventListener('click', function () { setView(b.dataset.view); });
    });
  }

  /* ── 백엔드 연결 설정 ───────────────────────────── */

  function setSheetError(message) {
    var err = $('tokenError');
    if (message) { err.hidden = false; err.textContent = message; }
    else { err.hidden = true; err.textContent = ''; }
  }

  /**
   * 설정 시트를 연다. 저장된 URL 은 미리 채우고, 토큰은 보안상 항상 빈칸으로 둔다
   * (이미 저장돼 있으면 비워 둬도 기존 값이 유지된다).
   */
  function openTokenSheet(message) {
    var url = API.getGasUrl();
    $('gasUrlInput').value = url;
    $('tokenInput').value = '';
    $('tokenInput').placeholder = API.hasToken()
      ? '저장된 토큰 사용 중 (바꾸려면 입력)'
      : '예: 550e8400-e29b-…';
    setSheetError(message);
    $('tokenOverlay').hidden = false;
    (url ? $('tokenInput') : $('gasUrlInput')).focus();
  }

  function closeTokenSheet() {
    $('tokenOverlay').hidden = true;
    $('tokenInput').value = '';
  }

  /** 입력값에서 URL을 읽어 검증하고 저장한다. 실패하면 메시지를 보여주고 false. */
  function saveGasUrlFromInput() {
    var url = $('gasUrlInput').value.trim();
    if (!url) { setSheetError('백엔드(웹앱) URL을 입력해주세요.'); $('gasUrlInput').focus(); return false; }
    if (!API.isValidUrl(url)) {
      setSheetError('GAS 웹앱 주소만 쓸 수 있습니다: https://script.google.com/macros/s/…/exec 전체를 붙여넣어 주세요(토큰이 다른 서버로 가지 않도록 다른 주소는 막습니다).');
      $('gasUrlInput').focus();
      return false;
    }
    if (!API.setGasUrl(url)) {
      setSheetError('이 브라우저에서 localStorage 를 쓸 수 없습니다(프라이빗 모드?).');
      return false;
    }
    return true;
  }

  function wireTokenSheet() {
    $('tokenSaveBtn').addEventListener('click', function () {
      if (!saveGasUrlFromInput()) return;

      var token = $('tokenInput').value.trim();
      if (token) {
        if (!API.setToken(token)) {
          setSheetError('이 브라우저에서 localStorage 를 쓸 수 없습니다(프라이빗 모드?).');
          return;
        }
      } else if (!API.hasToken()) {
        setSheetError('API 토큰을 입력해주세요. (아직 없다면 “최초 발급받기”)');
        $('tokenInput').focus();
        return;
      }
      closeTokenSheet();
      start();
    });

    $('tokenInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') $('tokenSaveBtn').click();
    });

    $('gasUrlInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') $('tokenSaveBtn').click();
    });

    $('bootstrapBtn').addEventListener('click', async function () {
      // 발급은 URL 로 GAS 를 호출해야 하므로 URL을 먼저 검증·저장한다.
      if (!saveGasUrlFromInput()) return;

      var btn = this;
      btn.disabled = true;
      try {
        var token = await API.bootstrapToken();
        $('tokenInput').value = token || '';
        setSheetError('');
        toast('토큰이 발급됐습니다. 저장하고 시작을 누르세요.');
      } catch (e) {
        setSheetError(
          e.code === 'already_initialized'
            ? '이미 발급된 토큰이 있습니다. 기존 토큰을 입력해주세요.'
            : (e.code === 'no_gas_url' ? '백엔드(웹앱) URL을 먼저 입력해주세요.' : '발급 실패: ' + e.message)
        );
      } finally {
        btn.disabled = false;
      }
    });

    $('resetTokenBtn').addEventListener('click', function () {
      API.clearToken();
      openTokenSheet('새 토큰을 입력해주세요. URL도 바꾸려면 함께 수정하세요.');
    });
  }

  /* ── 저장 결과 배너 ─────────────────────────────── */

  /**
   * 목표비중 저장 결과를 알리는 커스텀 배너.
   * 네이티브 alert() 를 쓰지 않는다 — 자동화 테스트를 막고 UX 도 어긋나기 때문.
   * `warning` 이 있어도 **저장은 이미 끝난 상태**이므로 문구에서 이를 분명히 한다.
   */
  function showBanner(opts) {
    var box = $('saveBanner');
    $('saveBannerTitle').textContent = opts.title || '';
    $('saveBannerText').textContent = opts.text || '';
    box.classList.toggle('is-warn', !!opts.warn);
    box.classList.toggle('is-error', !!opts.error);

    // 카테고리 저장(비례 재분배) 결과의 종목별 이전/이후 목표% — 기본은 접어둔다.
    var detail = $('saveBannerDetail');
    var detailBtn = $('saveBannerDetailBtn');
    var items = (opts.items || []).filter(function (it) { return it && it.name; });
    if (items.length) {
      detail.innerHTML = items.map(function (it) {
        return '<div class="redist-row">' +
          '<span class="redist-name">' + esc(it.name) + '</span>' +
          '<span class="redist-val"><span class="redist-prev">' + esc(pct(it.previousPct, 2)) + ' → </span>' +
          esc(pct(it.newPct, 2)) + '</span>' +
          '</div>';
      }).join('');
      detailBtn.hidden = false;
      detailBtn.setAttribute('aria-expanded', 'false');
      detail.hidden = true;
    } else {
      detail.innerHTML = '';
      detail.hidden = true;
      detailBtn.hidden = true;
      detailBtn.setAttribute('aria-expanded', 'false');
    }

    var undo = $('saveBannerUndoBtn');
    undo.onclick = null;
    if (opts.onUndo) {
      undo.hidden = false;
      undo.onclick = opts.onUndo;
    } else {
      undo.hidden = true;
    }
    box.hidden = false;
  }

  function hideBanner() {
    $('saveBanner').hidden = true;
    $('saveBannerUndoBtn').hidden = true;
    $('saveBannerUndoBtn').onclick = null;
    $('saveBannerDetailBtn').hidden = true;
    $('saveBannerDetail').hidden = true;
    $('saveBannerDetail').innerHTML = '';
  }

  /* ── 목표비중 수정 (종목 / 카테고리) ────────────── */

  /**
   * 두 가지 scope 를 같은 시트로 처리한다.
   *  - `item`     : 종목 E열에 직접 쓴다.
   *  - `category` : 카테고리 목표(A열)는 `=SUM(E..)` 수식이라 직접 못 쓴다. 서버가 소속 종목의
   *                 목표%를 현재 비율 그대로 **비례 재분배**해서 합이 새 값이 되게 한다
   *                 (docs/api-contract.md "scope:'category' — 비례 재분배 방식" 절).
   *                 그래서 "다른 종목 숫자도 같이 바뀐다"는 걸 입력 전에 미리 알린다.
   */
  function openTargetSheet(scope, row, name, targetPct) {
    scope = scope === 'category' ? 'category' : 'item';
    state.targetEdit = { scope: scope, row: Number(row), name: name, targetPct: num(targetPct) };

    $('targetTitle').textContent = scope === 'category' ? '카테고리 목표비중 수정' : '목표비중 수정';
    $('targetDesc').textContent = scope === 'category'
      ? name + ' 카테고리 — 현재 목표 ' + pct(targetPct, 2) + ' (소속 종목 목표의 합계)'
      : name + ' — 현재 목표 ' + pct(targetPct, 2) + ' (전체 자산 대비)';
    $('targetHint').textContent = scope === 'category'
      ? '카테고리 목표는 소속 종목 목표비중의 합계입니다. 저장하면 종목들의 목표비중이 지금 비율 그대로 ' +
        '비례 조정되어 합계가 입력값이 됩니다(종목 간 상대 비율은 그대로). 저장 후 어떤 종목이 얼마로 ' +
        '바뀌었는지 보여드립니다.'
      : '전체 자산 대비 비중입니다(카테고리 내 비중이 아님). 합계가 100%를 벗어나도 저장은 되며 ' +
        '경고만 표시됩니다. 저장 즉시 다음 리밸런싱 계획이 새 값으로 다시 계산됩니다.';

    $('targetInput').value = (num(targetPct) * 100).toFixed(2).replace(/\.?0+$/, '');
    $('targetError').hidden = true;
    $('targetError').textContent = '';
    $('targetOverlay').hidden = false;
    $('targetInput').focus();
    $('targetInput').select();
  }

  function closeTargetSheet() {
    state.targetEdit = null;
    $('targetOverlay').hidden = true;
    Live.nudge();
  }

  function targetError(msg) {
    var el = $('targetError');
    el.hidden = false;
    el.textContent = msg;
  }

  /** 저장 요청. targetPct 는 계약상 분수 스케일(0~1)이므로 입력(%)을 100으로 나눈다. */
  async function saveTarget(scope, row, name, percentValue) {
    scope = scope === 'category' ? 'category' : 'item';
    var frac = percentValue / 100;
    var res = await API.apiPost('updateTargetAllocation', {
      scope: scope,
      row: Number(row),        // category 는 계약상 **카테고리 anchorRow**(첫 종목 row)
      targetPct: frac
    });

    // 카테고리 저장이면 서버가 재배분 결과(items)를 돌려준다 — 이름이 있는 행만 센다(시트 여백 제외).
    var items = scope === 'category'
      ? (res.items || []).filter(function (it) { return it && it.name; })
      : [];

    var okText = scope === 'category'
      ? '카테고리 내 종목 목표 합계 ' + pct(res.itemSum, 2) + ' · 전체 합계 ' + pct(res.itemTotalSum, 2) +
        ' · 리밸런싱 계획이 새 값으로 다시 계산됩니다.'
      : '전체 종목 목표 합계 ' + pct(res.itemTotalSum, 2) + ' · 리밸런싱 계획이 새 값으로 다시 계산됩니다.';

    showBanner({
      title: (scope === 'category' ? name + ' 카테고리' : name) +
        ' 목표비중을 ' + pct(res.targetPct, 2) + '(으)로 저장했습니다.' +
        (items.length ? ' — 종목 ' + items.length + '개 재배분됨' : ''),
      warn: !!res.warning,
      text: res.warning
        ? '저장은 이미 완료되었습니다. 다만 합계 경고가 있습니다 — ' + res.warning
        : okText,
      items: items,
      onUndo: (res.previousPct === null || res.previousPct === undefined) ? null : function () {
        hideBanner();
        saveTarget(scope, row, name, num(res.previousPct) * 100)
          .then(function () { return load(); })
          .catch(function (e) {
            showBanner({ title: '되돌리기 실패', text: e.message, error: true });
          });
      }
    });

    // 목표가 바뀌면 리밸런싱 계획도 달라진다 — 주문 뷰가 이미 열려 있었다면 다시 받아오게 한다.
    if (window.OrdersView) window.OrdersView.invalidate();
    return res;
  }

  function wireTargetSheet() {
    $('targetCancelBtn').addEventListener('click', closeTargetSheet);

    $('targetOverlay').addEventListener('click', function (e) {
      if (e.target === this && !state.targetSaving) closeTargetSheet();
    });

    $('targetInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') $('targetSaveBtn').click();
    });

    $('targetSaveBtn').addEventListener('click', async function () {
      if (state.targetSaving || !state.targetEdit) return;
      var edit = state.targetEdit;
      var raw = $('targetInput').value.trim();
      if (raw === '') { targetError('값을 입력해주세요.'); return; }
      var v = Number(raw);
      if (!isFinite(v)) { targetError('숫자만 입력할 수 있습니다.'); return; }
      // 서버도 0~1(분수) 범위를 강제하지만, 왕복 전에 같은 규칙으로 먼저 걸러낸다.
      if (v < 0 || v > 100) { targetError('0% 이상 100% 이하만 입력할 수 있습니다.'); return; }

      state.targetSaving = true;
      this.disabled = true;
      $('targetCancelBtn').disabled = true;
      try {
        await saveTarget(edit.scope, edit.row, edit.name, v);
        closeTargetSheet();
        closeDetailSheet();   // 상세 모달에서 열었을 수 있다 — 저장 후 배너가 가려지지 않게 닫는다.
        await load();
      } catch (e) {
        targetError('저장 실패: ' + e.message);
      } finally {
        state.targetSaving = false;
        this.disabled = false;
        $('targetCancelBtn').disabled = false;
      }
    });

    $('saveBannerCloseBtn').addEventListener('click', hideBanner);

    $('saveBannerDetailBtn').addEventListener('click', function () {
      var detail = $('saveBannerDetail');
      detail.hidden = !detail.hidden;
      this.setAttribute('aria-expanded', String(!detail.hidden));
    });
  }

  /* ── 보유현황 리스트 상호작용 ───────────────────── */

  /**
   * 카드/카테고리 헤더는 매 렌더마다 새로 그려지므로 위임으로 잡는다.
   * "목표비중 수정" 링크를 먼저 확인하고 빠져나가 카드 클릭(상세 모달)과 겹치지 않게 한다.
   */
  function wireListInteractions() {
    $('list').addEventListener('click', function (e) {
      if (!e.target.closest) return;

      var btn = e.target.closest('.target-edit-btn');
      if (btn) {
        // 카드 안의 버튼이므로 카드 클릭(상세 모달)로 번지지 않게 여기서 끝낸다.
        e.stopPropagation();
        openTargetSheet(btn.dataset.scope, btn.dataset.row, btn.dataset.name, btn.dataset.target);
        return;
      }

      var card = e.target.closest('.card');
      if (card && card.dataset.row) openItemSheet(Number(card.dataset.row));
    });

    // 카드는 <article> 이라 기본 키보드 동작이 없다 — Enter/Space 를 직접 처리한다.
    $('list').addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
      if (!e.target.closest) return;
      if (e.target.closest('.target-edit-btn')) return;   // 버튼은 브라우저 기본 동작에 맡긴다
      var card = e.target.closest('.card');
      if (!card || !card.dataset.row) return;
      e.preventDefault();
      openItemSheet(Number(card.dataset.row));
    });
  }

  /* ── 종목 상세 모달 ─────────────────────────────── */

  /**
   * 시세 신선도(GET priceSources)는 상세 모달에서만 쓰므로 **처음 열 때 한 번** 받아 캐시한다.
   * 보유현황만 보는 사람에게 왕복을 강요하지 않기 위함(추이/주문 뷰의 지연 로드와 같은 원칙).
   * load() 가 새 포트폴리오를 받으면 캐시를 버린다.
   */
  async function ensurePriceSources() {
    if (state.priceByRow) return state.priceByRow;
    var list = await API.apiGet('priceSources');
    var map = {};
    (list || []).forEach(function (p) { map[p.row] = p; });
    state.priceByRow = map;
    return map;
  }

  function marketLabel(market) {
    if (market === 'KR') return '국내';
    if (!market) return '';
    return '해외(' + market + ')';
  }

  function detailRowHtml(label, value, cls) {
    return '<div class="detail-row' + (cls && cls.row ? ' ' + cls.row : '') + '">' +
      '<dt>' + esc(label) + '</dt>' +
      '<dd' + (cls && cls.value ? ' class="' + cls.value + '"' : '') + '>' + value + '</dd>' +
      '</div>';
  }

  /** 리밸런싱 설명. 카드 배지와 같은 소스(portfolio 의 band/rebalBadge)만 쓴다. */
  function rebalNoteHtml(item) {
    if (item.isCash || item.cashLike) return '<p class="detail-rebal-note">현금 버킷 항목입니다 — 카테고리 밴드 계산에서 제외됩니다.</p>';
    if (!item.hasCode) return '<p class="detail-rebal-note">종목코드가 없어 자동 리밸런싱 대상이 아닙니다.</p>';
    var b = item.band;
    var parts = [];
    if (b) {
      parts.push('현재 ' + pct(b.cur, 2) + ' · 목표 대비 ' + pp(b.dev) + ' (허용 ±' + pct(b.thr) + 'p) — ' + (BAND_LABEL[b.status] || '–'));
    }
    var rb = item.rebalBadge;
    if (rb) {
      parts.push(rb.qty === null || rb.qty === undefined
        ? rb.label + ' — 수량은 리밸런싱 탭에서 실잔고·예수금 기준으로 정해집니다.'
        : rb.label + '(시트 기준 추정).');
    } else if (item.excludedReason) {
      parts.push('후보였지만 제외: ' + item.excludedReason);
    } else if (b) {
      parts.push('지금은 조치가 필요하지 않습니다.');
    }
    if (item.locked) parts.push('주문 잠금 중 — 체결/실잔고 반영 전이라 계획에서 빠집니다.');
    if (item.failed) parts.push('직전 시세갱신 실패 — 매매 대상에서 빠집니다.');
    parts.push('실제 주문 판단은 리밸런싱 탭(증권사 실잔고 기준)에서만 합니다.');
    return parts.map(function (t) { return '<p class="detail-rebal-note">' + esc(t) + '</p>'; }).join('');
  }

  function openItemSheet(row) {
    var item = state.itemByRow[row];
    if (!item) return;

    // 현금(row 7, hasCode:false)은 종목 상세 대신 계좌별 현금 모달을 띄운다.
    if (!item.hasCode && (item.cashBreakdown || item.name === '현금')) { openCashSheet(item); return; }

    state.detailRow = Number(row);

    var pnlAmt = num(item.value) - num(item.invested);
    var up = pnlAmt >= 0;

    $('detailTitle').textContent = item.name;
    $('detailSub').textContent = item.catName || '';
    $('detailValue').textContent = won(item.value) + '원';
    $('detailPnl').textContent = signedWon(pnlAmt) + '원 (' + signedPct(item.pnlPct, 2) + ')';
    $('detailPnl').className = 'detail-hero-pnl ' + (up ? 'up' : 'down');

    $('detailGrid').innerHTML =
      detailRowHtml('보유수량', esc(qtyFmt(item.qty)) + '주') +
      detailRowHtml('평균단가', esc(won(item.avgPrice)) + '원') +
      detailRowHtml('현재가', esc(won(item.curPrice)) + '원') +
      detailRowHtml('투자원금', esc(won(item.invested)) + '원') +
      detailRowHtml('평가금액', esc(won(item.value)) + '원') +
      detailRowHtml('평가손익', esc(signedWon(pnlAmt)) + '원 · ' + esc(signedPct(item.pnlPct, 2)),
        { value: up ? 'up' : 'down' });

    $('detailBar').innerHTML = barInnerHtml(num(item.targetPct) * 100, num(item.curPct) * 100);
    $('detailRebal').innerHTML = badgeHtml(item) + rebalNoteHtml(item);

    var btn = $('detailTargetBtn');
    btn.hidden = false;
    btn.dataset.row = item.row;
    btn.dataset.name = item.name;
    btn.dataset.target = num(item.targetPct);

    $('detailFresh').textContent = item.hasCode ? '시세 갱신 시각을 불러오는 중…' : '';
    $('detailOverlay').hidden = false;
    $('detailCloseBtn').focus();

    if (!item.hasCode) return;
    // 신선도는 부가 정보 — 실패해도 모달 내용은 그대로 둔다.
    ensurePriceSources().then(function (map) {
      if (state.detailRow !== Number(row)) return;   // 그 사이 다른 종목을 열었다
      var src = map[row];
      if (!src) { $('detailFresh').textContent = '시세 갱신 이력이 없는 종목입니다.'; return; }
      var sub = [src.code, marketLabel(src.market), item.catName].filter(Boolean).join(' · ');
      $('detailSub').textContent = sub;
      var ago = agoText(src.lastSuccessAt);
      $('detailFresh').textContent = src.lastSuccessAt
        ? '마지막 시세 갱신: ' + (ago ? ago + ' (' + whenText(src.lastSuccessAt) + ')' : whenText(src.lastSuccessAt)) +
          ' · 마지막 성공가 ' + won(src.lastSuccessPrice) + '원'
        : '마지막 시세 갱신 기록이 없습니다.';
    }).catch(function (e) {
      if (state.detailRow !== Number(row)) return;
      $('detailFresh').textContent = '시세 갱신 시각을 불러오지 못했습니다: ' + e.message;
    });
  }

  function closeDetailSheet() {
    state.detailRow = null;
    $('detailOverlay').hidden = true;
  }

  function wireDetailSheet() {
    $('detailCloseBtn').addEventListener('click', closeDetailSheet);
    $('detailCloseX').addEventListener('click', closeDetailSheet);
    $('detailOverlay').addEventListener('click', function (e) {
      if (e.target === this) closeDetailSheet();
    });
    $('detailTargetBtn').addEventListener('click', function () {
      openTargetSheet('item', this.dataset.row, this.dataset.name, this.dataset.target);
    });
  }

  /* ── 현금 상세 모달 ─────────────────────────────── */

  var CASH_ACCOUNTS = [
    { key: '위탁종합', label: '위탁종합', note: '증권 위탁계좌 예수금' },
    { key: 'ISA', label: 'ISA', note: 'ISA 계좌 예수금' },
    { key: 'CMA', label: 'CMA', note: '직접 입력값' }
  ];

  function renderCash(cb) {
    cb = cb || {};
    var total = cb.total;
    if (total === undefined || total === null) {
      total = CASH_ACCOUNTS.reduce(function (a, acc) { return a + num(cb[acc.key]); }, 0);
    }
    $('cashTotal').textContent = won(total) + '원';

    $('cashGrid').innerHTML =
      CASH_ACCOUNTS.map(function (acc) {
        return detailRowHtml(acc.label, esc(won(cb[acc.key])) + '원');
      }).join('') +
      detailRowHtml('합계', esc(won(total)) + '원', { row: 'is-total' });

    // updatedAt 은 계약상 nullable(CASH_BREAKDOWN 프로퍼티가 비어 있으면 아예 없다).
    $('cashUpdatedAt').textContent = cb.updatedAt
      ? '마지막 갱신: ' + cb.updatedAt
      : '갱신 시각 기록이 없습니다(아직 예수금을 한 번도 조회하지 않았을 수 있습니다).';
  }

  function cashError(msg) {
    var el = $('cashError');
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = msg;
  }

  function openCashSheet(item) {
    state.detailRow = item ? Number(item.row) : null;
    cashError('');
    // portfolio 응답에 이미 들어 있는 cashBreakdown 으로 즉시 그리고, 서버 값으로 한 번 더 맞춘다.
    renderCash((item && item.cashBreakdown) || {});
    $('cashSub').textContent = '계좌별 잔액' + (item && item.curPct !== undefined ? ' · 현재 비중 ' + pct(item.curPct) : '');
    $('cashOverlay').hidden = false;
    $('cashCloseBtn').focus();

    API.apiGet('cashBreakdown').then(function (cb) {
      if ($('cashOverlay').hidden) return;
      renderCash(cb);
      var cma = cb && cb.CMA;
      if (cma !== undefined && cma !== null && $('cashCmaInput').value === '') {
        $('cashCmaInput').value = Math.round(num(cma));
      }
    }).catch(function (e) {
      if ($('cashOverlay').hidden) return;
      cashError('최신 현금 내역을 불러오지 못했습니다(화면 값은 마지막 조회 기준): ' + e.message);
    });
  }

  function closeCashSheet() {
    state.detailRow = null;
    $('cashOverlay').hidden = true;
    $('cashCmaInput').value = '';
    cashError('');
    Live.nudge();
  }

  function wireCashSheet() {
    $('cashCloseBtn').addEventListener('click', closeCashSheet);
    $('cashCloseX').addEventListener('click', closeCashSheet);
    $('cashOverlay').addEventListener('click', function (e) {
      if (e.target === this && !state.cashSaving) closeCashSheet();
    });

    $('cashCmaSaveBtn').addEventListener('click', async function () {
      if (state.cashSaving) return;
      var raw = $('cashCmaInput').value.trim();
      if (raw === '') { cashError('CMA 금액을 입력해주세요.'); return; }
      var v = Number(raw);
      if (!isFinite(v)) { cashError('숫자만 입력할 수 있습니다.'); return; }
      if (v < 0) { cashError('0원 이상만 입력할 수 있습니다.'); return; }

      state.cashSaving = true;
      this.disabled = true;
      cashError('');
      try {
        var cb = await API.apiPost('setManualCma', { value: v });
        if (cb && typeof cb === 'object') renderCash(cb);
        toast('CMA 잔액을 저장했습니다.');
        await load();   // 현금이 바뀌면 총자산·안전자산 비중도 바뀐다
      } catch (e) {
        cashError('저장 실패: ' + e.message);
      } finally {
        state.cashSaving = false;
        this.disabled = false;
      }
    });
  }

  /** ESC 로 상세/현금 모달 닫기(주문 확인 모달은 orders.js 가 자체 처리). */
  function wireEscape() {
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      // 위에 떠 있는 것부터 닫는다(목표비중 시트는 상세 모달 위에서 열릴 수 있다).
      if (!$('targetOverlay').hidden) { if (!state.targetSaving) closeTargetSheet(); return; }
      if (!$('cashOverlay').hidden) { if (!state.cashSaving) closeCashSheet(); return; }
      if (!$('detailOverlay').hidden) closeDetailSheet();
    });
  }

  /* ── 렌더링 ─────────────────────────────────────── */

  function renderHero(data) {
    $('totalValue').textContent = won(data.total) + '원';

    var up = num(data.totalPnl) >= 0;
    $('totalSub').innerHTML =
      '투자원금 ' + esc(won(data.invested)) + '원 · ' +
      '<span class="' + (up ? 'up' : 'down') + '">' +
      (up ? '+' : '') + esc(won(data.totalPnl)) + '원 (' + esc(signedPct(data.totalPnlPct, 2)) + ')' +
      '</span>';

    Live.renderMeta();
  }

  function renderChips(categories) {
    var bar = $('chipBar');
    bar.innerHTML = '';
    var names = ['all'].concat(categories.map(function (c) { return c.name; }));
    names.forEach(function (name) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip';
      btn.textContent = name === 'all' ? '전체' : name;
      btn.setAttribute('aria-pressed', String(state.filter === name));
      btn.addEventListener('click', function () {
        state.filter = name;
        renderChips(categories);
        renderList();
      });
      bar.appendChild(btn);
    });
  }

  var BAND_LABEL = { ok: '밴드 내', warn: '밴드 주의', breach: '밴드 이탈' };

  /** 분수 편차 → '+1.2%p' */
  function pp(v, d) {
    if (v === null || v === undefined || !isFinite(Number(v))) return '–';
    var n = Number(v) * 100;
    return (n > 0 ? '+' : '') + n.toFixed(d === undefined ? 1 : d) + '%p';
  }

  function bandChip(status) {
    var s = BAND_LABEL[status] ? status : 'none';
    return '<span class="band-chip is-' + s + '">' + esc(BAND_LABEL[status] || '밴드 –') + '</span>';
  }

  /**
   * 리밸런싱 배지(v6). portfolio 의 item.rebalBadge 만 쓴다(KIS 미호출 추정치).
   *  - CASHFLOW / REINVEST: qty:null → **수량 없이** "현금투입 후보" / "매도대금 재투자 후보"
   *  - BAND / FULL_EXIT: label 에 수량 포함
   * rebalBadge 가 없으면 band.status 로 "밴드 내/주의" 를 보여준다.
   */
  function badgeHtml(item) {
    if (item.isCash || item.cashLike) return '<span class="badge none">현금 버킷</span>';
    if (!item.hasCode) return '<span class="badge none">종목코드 미등록</span>';
    var out = '';
    var rb = item.rebalBadge;
    if (rb) {
      var cls = rb.kind === 'CASHFLOW' || rb.kind === 'REINVEST' ? 'cf' : (rb.side === '매수' ? 'buy' : 'sell');
      var label = rb.label || ((rb.kind === 'CASHFLOW') ? '현금투입 후보' : '');
      // 계약: CASHFLOW/REINVEST 는 수량 표시 금지 — label 만 쓴다(label 에 수량이 섞여 와도 qty 를 덧붙이지 않음).
      out += '<span class="badge ' + cls + '">' + esc(label) + '</span>';
    } else if (item.band) {
      out += '<span class="badge none">' + esc(item.band.status === 'breach' ? '밴드 이탈 · 조치 없음' : '리밸런싱 불필요') + '</span>';
    } else {
      out += '<span class="badge none">밴드 정보 없음</span>';
    }
    if (item.locked) out += '<span class="badge lock">주문 잠금</span>';
    if (item.failed) out += '<span class="badge sell">시세 실패</span>';
    return out;
  }

  /** 카드 하단의 밴드 상태 한 줄. */
  function bandLineHtml(item) {
    var b = item.band;
    if (!b || item.isCash) return '';
    return '<div class="band-line">' + bandChip(b.status) +
      '<span>목표 대비 ' + esc(pp(b.dev)) + ' · 허용 ±' + esc(pct(b.thr)) + 'p</span>' +
      (item.excludedReason && !item.rebalBadge ? '<span class="band-ex">제외: ' + esc(item.excludedReason) + '</span>' : '') +
      '</div>';
  }

  /** 비중 바. 카드와 상세 모달이 같은 마크업을 쓴다(값이 달라 보이면 안 되기 때문). */
  function barInnerHtml(targetPct, curPct) {
    // 두 값 중 큰 쪽에 여유를 둬 목표 마커가 트랙 밖으로 나가지 않게 한다.
    var barMax = Math.max(targetPct, curPct, 10) * 1.3;
    var fillW = Math.max(0, Math.min(100, (curPct / barMax) * 100));
    var markerX = Math.max(0, Math.min(100, (targetPct / barMax) * 100));

    return '' +
      '<div class="bar-track">' +
        '<div class="bar-fill" style="width:' + fillW.toFixed(1) + '%"></div>' +
        '<div class="bar-target" style="left:' + markerX.toFixed(1) + '%"></div>' +
      '</div>' +
      '<div class="bar-labels">' +
        '<span>현재 ' + curPct.toFixed(1) + '%</span>' +
        '<span>목표 ' + targetPct.toFixed(1) + '%</span>' +
      '</div>';
  }

  function cardHtml(item) {
    var targetPct = num(item.targetPct) * 100;
    var curPct = num(item.curPct) * 100;
    var pnlAmt = num(item.value) - num(item.invested);
    var pnlUp = num(item.pnlPct) >= 0;

    // 카드 전체가 상세 모달 트리거다. <article> 이라 role/tabindex 를 직접 준다.
    return '' +
      '<article class="card is-tappable" role="button" tabindex="0"' +
        ' data-row="' + esc(item.row) + '"' +
        ' aria-label="' + esc(item.name) + ' 상세 보기">' +
        '<div class="card-top">' +
          '<div class="card-id">' +
            '<div class="card-name">' + esc(item.name) + '</div>' +
            '<div class="card-sub">' + esc(qtyFmt(item.qty)) + '주 · 평단 ' + esc(won(item.avgPrice)) + '원</div>' +
          '</div>' +
          '<div class="card-num">' +
            '<div class="card-value">' + esc(won(item.value)) + '원</div>' +
            '<div class="card-pnl ' + (pnlUp ? 'up' : 'down') + '">' + esc(signedPct(item.pnlPct)) +
              ' (' + esc(signedWon(pnlAmt)) + '원)</div>' +
          '</div>' +
        '</div>' +
        '<div class="card-meta">' +
          '<span>현재가 <b>' + esc(won(item.curPrice)) + '원</b></span>' +
          '<span>투자원금 <b>' + esc(won(item.invested)) + '원</b></span>' +
        '</div>' +
        '<div class="bar-wrap">' + barInnerHtml(targetPct, curPct) + '</div>' +
        bandLineHtml(item) +
        '<div class="card-foot">' +
          '<span class="badges">' + badgeHtml(item) + '</span>' +
          '<button type="button" class="link-btn target-edit-btn"' +
            ' data-scope="item"' +
            ' data-row="' + esc(item.row) + '"' +
            ' data-name="' + esc(item.name) + '"' +
            ' data-target="' + esc(num(item.targetPct)) + '">목표비중 수정</button>' +
        '</div>' +
      '</article>';
  }

  /** 카테고리 밴드(현금 제외) 상태 — cat.band 가 null 이면(엔진 실패) 표시하지 않는다. */
  function catBandHtml(cat) {
    var b = cat.band;
    if (!b) return '';
    return '<div class="cat-band">' + bandChip(b.status) +
      '<span>' + esc(b.label || cat.name) + ' 목표 ' + esc(pct(b.tgt)) + ' · 현재 ' + esc(pct(b.cur)) +
      ' · 허용 ' + esc(pct(num(b.tgt) - num(b.thr))) + '~' + esc(pct(num(b.tgt) + num(b.thr))) + '</span></div>';
  }

  /** portfolio.rebalance 안내(배지가 시트 기준 추정이라는 점, 엔진 오류, 모의 모드). */
  function renderRebalNote(r) {
    var el = $('rebalNote');
    if (!r) { el.hidden = true; return; }
    var parts = [];
    if (r.note) parts.push(esc(r.note));
    if (r.engineOk === false) {
      parts.push('<b>배지 계산 실패</b>: ' + esc((r.engineErrors || []).join(' / ') || '원인 미상'));
    }
    var corrupt = (r.engineWarnings || []).filter(function (w) { return /주문 잠금 데이터 파손/.test(String(w)); });
    if (!corrupt.length && (r.corruptLockKeys || []).length) corrupt = ['주문 잠금 데이터 파손(' + r.corruptLockKeys.join(', ') + ') — 모든 종목이 잠금으로 취급됩니다. 리밸런싱/설정 탭에서 해제하세요.'];
    if (corrupt.length) parts.push('<b>' + esc(corrupt[0]) + '</b>');
    if (r.cooldown && r.cooldown.active) parts.push('매도 쿨다운 D-' + esc(r.cooldown.daysLeft));
    if (r.dryRun === true) parts.push('주문은 현재 <b>모의 모드</b>(실제 주문 안 나감)');
    el.hidden = !parts.length;
    el.innerHTML = parts.join(' · ');
    el.classList.toggle('is-warn', r.engineOk === false || corrupt.length > 0);
  }

  function renderList() {
    var list = $('list');
    var data = state.portfolio;
    if (!data) { list.innerHTML = ''; return; }

    var html = '';
    data.categories.forEach(function (cat) {
      if (state.filter !== 'all' && state.filter !== cat.name) return;

      // 빈 행(시트 여백)은 제외
      var items = (cat.items || []).filter(function (it) { return it.name; });

      // 카테고리 anchorRow = 그 카테고리의 첫 행(계약상 scope:'category' 의 row).
      // 빈 행도 카테고리 rows 에 포함되므로 필터 전 items 기준으로 최솟값을 잡는다.
      var rows = (cat.items || []).map(function (it) { return Number(it.row); })
        .filter(function (r) { return isFinite(r); });
      var anchorRow = rows.length ? Math.min.apply(null, rows) : null;

      // 카테고리 손익 = 소속 종목(빈 행 제외) 평가금액/투자원금 합. 종목 카드와 같은 계산식(value-invested).
      var catInvested = items.reduce(function (a, it) { return a + num(it.invested); }, 0);
      var catValue = items.reduce(function (a, it) { return a + num(it.value); }, 0);
      var catPnlAmt = catValue - catInvested;
      var catPnlPct = catInvested ? catPnlAmt / catInvested : 0;
      var catPnlUp = catPnlAmt >= 0;

      html += '<section class="cat-section">' +
        '<div class="cat-header">' +
          '<span class="cat-name">' + esc(cat.name) + '</span>' +
          // 카테고리 목표(A열)는 `=SUM(종목 목표)` 수식이라 직접 쓸 수 없다. 대신 scope:'category'
          // 요청이 소속 종목 목표를 비례 재분배해 합을 맞춘다 — 그래서 여기도 편집 가능하다.
          '<span class="cat-pct">목표 <b>' + esc(pct(cat.targetPct)) + '</b>' +
            '<span class="cat-ro" title="소속 종목 목표비중의 합계입니다. 수정하면 종목들이 비례 재분배됩니다.">합계</span> · ' +
            '현재 <b>' + esc(pct(cat.currentPct)) + '</b></span>' +
          catBandHtml(cat) +
          '<div class="cat-pnl ' + (catPnlUp ? 'up' : 'down') + '">수익률 ' +
            esc(signedPct(catPnlPct, 2)) + ' (' + esc(signedWon(catPnlAmt)) + '원)</div>' +
          (anchorRow === null ? '' :
            '<button type="button" class="link-btn target-edit-btn cat-edit-btn"' +
              ' data-scope="category"' +
              ' data-row="' + esc(anchorRow) + '"' +
              ' data-name="' + esc(cat.name) + '"' +
              ' data-target="' + esc(num(cat.targetPct)) + '">목표비중 수정</button>') +
        '</div>' +
        (items.length ? items.map(cardHtml).join('') : '<div class="empty">표시할 종목이 없습니다.</div>') +
        '</section>';
    });

    list.innerHTML = html || '<div class="empty">표시할 데이터가 없습니다.</div>';
  }

  /* ── 로딩 ───────────────────────────────────────── */

  /**
   * 화면에 반영된 포트폴리오의 "요청 순번". 늦게 출발한 요청의 결과가 먼저 그려진 뒤
   * 먼저 출발한(더 오래된) 요청의 결과가 뒤늦게 도착해 덮어쓰는 것을 막는다.
   */
  var reqSeq = 0;
  var appliedSeq = 0;
  function nextSeq() { return ++reqSeq; }

  /** portfolio 응답 하나를 화면 전체에 반영한다(GET portfolio·liveRefresh 공용). */
  function applyPortfolio(portfolio, seq) {
    if (!portfolio || typeof portfolio !== 'object') return false;
    if (seq && seq < appliedSeq) return false;   // 더 새로운 데이터가 이미 그려져 있다
    if (seq) appliedSeq = seq;
    state.portfolio = portfolio;

    // 상세 모달이 참조할 row 인덱스. 카테고리명은 항목에 없어서 여기서 붙여둔다.
    var byRow = {};
    (portfolio.categories || []).forEach(function (cat) {
      (cat.items || []).forEach(function (it) {
        if (!it || !it.name) return;
        byRow[it.row] = Object.assign({}, it, { catName: cat.name });
      });
    });
    state.itemByRow = byRow;
    state.priceByRow = null;   // 시세 신선도 캐시는 갱신마다 버린다

    renderHero(portfolio);
    renderChips(portfolio.categories || []);
    renderRebalNote(portfolio.rebalance);
    // 실행 epoch(@30): 다른 탭·기기에서 실행이 있었으면 들고 있던 계획을 낡은 것으로 처리한다.
    if (window.OrdersView && portfolio.rebalance) window.OrdersView.noteExecEpoch(portfolio.rebalance.execEpoch);
    renderList();
    // 추이 뷰는 같은 portfolio 응답을 재사용한다(배분 도넛 + 투영 기준값).
    if (window.TrendsView) window.TrendsView.setPortfolio(portfolio);
    return true;
  }

  /** 인증·URL 문제면 설정 시트를 띄우고 true. (load/liveRefresh 공용) */
  function handleAuthError(e) {
    if (e.code === 'unauthorized' || e.code === 'no_token') {
      API.clearToken();
      setStatus('');
      Live.stop();
      openTokenSheet('토큰이 유효하지 않습니다. 다시 입력해주세요.');
      return true;
    }
    if (e.code === 'no_gas_url') {
      setStatus('');
      Live.stop();
      openTokenSheet('백엔드(웹앱) URL을 입력해주세요.');
      return true;
    }
    return false;
  }

  /** 시트를 다시 읽기만 한다(GET portfolio — KIS 호출 없음). 저장 직후 재조회·시작 직후 첫 렌더에 쓴다. */
  async function load() {
    if (state.loading) return false;
    if (!API.hasConfig()) {
      openTokenSheet(
        API.hasToken()
          ? '백엔드(웹앱) URL을 입력해주세요. 저장된 토큰은 그대로 쓰입니다.'
          : ''
      );
      return false;
    }

    state.loading = true;
    syncReloadBtn();
    if (!state.portfolio) setStatus('불러오는 중…');
    var seq = nextSeq();

    try {
      var portfolio = await API.apiGet('portfolio');
      setStatus('');
      applyPortfolio(portfolio, seq);
      Live.noteMeta(portfolio, null);
      return true;
    } catch (e) {
      if (handleAuthError(e)) return false;
      setStatus('불러오기 실패: ' + e.message, true);
      return false;
    } finally {
      state.loading = false;
      syncReloadBtn();
    }

    // v6: 카드 배지는 portfolio 의 rebalBadge/band 로 그린다 — rebalancePlan(KIS 호출)은 부르지 않는다.
  }

  function syncReloadBtn() {
    var busy = state.loading || Live.inFlight();
    var b = $('reloadBtn');
    b.disabled = busy;
    b.classList.toggle('is-spinning', busy);
    b.setAttribute('aria-busy', String(busy));
  }

  /* ── 준실시간 시세 갱신(liveRefresh) ─────────────────
   *
   * 상태기계(자세한 설명은 _workspace/live_frontend_report.md):
   *   IDLE ─(타이머 만료·↻·화면 복귀)→ IN_FLIGHT ─(응답)→ 반영(또는 보류) → 다음 예약 → IDLE
   *   - 예약은 setTimeout 체인(응답이 온 뒤에 다음 회차를 잡는다 — 느린 응답이 겹쳐 쌓이지 않는다).
   *   - 화면 숨김: 예약 취소(STOPPED). 복귀 시 마지막 시도 후 주기 이상 지났으면 즉시 1회.
   *   - 사용자 작업 중(BUSY): 자동 호출을 건너뛰고(일시정지), 도착한 데이터는 보관했다가 작업이 끝나면 반영.
   *   - 장외(autoIntervalSec=0): 자동 갱신 없음. 다만 화면을 계속 켜 둔 채 장이 열리는 경우를 위해
   *     10분마다 auto 1회(양 시장 장외면 서버가 KIS 를 0회 호출)로 개장 여부만 다시 확인한다.
   *   - 실패: 화면 값 유지. 연속 3회 실패부터 주기 2배.
   *   - 구 백엔드(liveRefresh 미지원): 조용히 기존 동작(GET portfolio)으로 돌아간다.
   */
  var Live = (function () {
    var MIN_SEC = 30, MAX_SEC = 300;
    var CLOSED_PROBE_MS = 10 * 60 * 1000;
    var BUSY_RECHECK_MS = 3000;
    var BACKOFF_AFTER = 3;

    var L = {
      inFlight: false,
      timer: null,
      timerKind: null,       // 'auto' | 'probe' | 'busy'
      intervalSec: 0,        // 서버 권장 주기(0=장외)
      market: null,          // {kr, us}
      priceRefreshedAt: null,
      staleCount: 0,
      fails: 0,
      lastAttemptAt: 0,
      lastDoneAt: 0,         // 마지막 응답(성공·실패) 시각 — 다음 회차는 여기서부터 잰다
      lastError: null,
      unsupported: false,
      paused: false,         // 사용자 작업 중이라 자동 갱신을 쉬는 중
      pending: null,         // {portfolio, seq, meta} — 작업 중이라 반영을 미룬 데이터
      stopped: true
    };

    function visible() { return document.visibilityState === 'visible'; }

    function clampSec(v) {
      var n = Number(v);
      if (!isFinite(n) || n <= 0) return 0;
      return Math.min(MAX_SEC, Math.max(MIN_SEC, Math.round(n)));
    }

    function effIntervalMs() {
      return L.intervalSec * 1000 * (L.fails >= BACKOFF_AFTER ? 2 : 1);
    }

    /** 사용자가 무언가를 편집·확인하는 중이면 그 이유(문구), 아니면 null. */
    function busyReason() {
      if (!$('targetOverlay').hidden || state.targetSaving) return '목표비중 편집 중';
      if (!$('cashOverlay').hidden || state.cashSaving) return '현금 입력 중';
      if (!$('lockConfirmOverlay').hidden) return '잠금 해제 확인 중';
      if (state.view === 'orders') {
        if (!$('orderConfirmOverlay').hidden) return '주문 확인 중';
        if (window.OrdersView && window.OrdersView.hasLivePlan()) return '주문 계획 확인 중';
      }
      if (state.view === 'settings' && window.SettingsView && window.SettingsView.isEditing && window.SettingsView.isEditing()) return '설정 편집 중';
      if (state.view === 'trends') {
        var a = document.activeElement;
        if (a && $('viewTrends').contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName)) return '추이 옵션 편집 중';
      }
      return null;
    }

    function clearTimer() {
      if (L.timer) clearTimeout(L.timer);
      L.timer = null;
      L.timerKind = null;
    }

    function arm(kind, ms) {
      clearTimer();
      L.timerKind = kind;
      L.timer = setTimeout(function () { L.timer = null; L.timerKind = null; onTimer(kind); }, Math.max(0, ms));
    }

    /** 다음 회차를 예약한다(응답 후·복귀 시·작업 종료 시에만 불린다 — setInterval 금지). */
    function schedule() {
      clearTimer();
      if (L.unsupported || L.stopped || !visible() || !API.hasConfig()) { renderMeta(); return; }
      if (L.paused || L.pending) { arm('busy', BUSY_RECHECK_MS); renderMeta(); return; }
      var since = Date.now() - L.lastDoneAt;
      if (L.intervalSec > 0) arm('auto', effIntervalMs() - since);
      else arm('probe', CLOSED_PROBE_MS - since);
      renderMeta();
    }

    function onTimer(kind) {
      if (!visible() || L.stopped) return;
      if (busyReason()) { L.paused = true; arm('busy', BUSY_RECHECK_MS); renderMeta(); return; }
      if (L.paused || L.pending) {
        // 사용자 작업이 끝났다 → 보관한 데이터 반영, 밀린 회차면 즉시 1회
        L.paused = false;
        flushPending();
        if (kind === 'busy') { resumeDue(); return; }
      }
      run('auto');
    }

    /** 작업 종료·화면 복귀 시: 주기가 지났으면 즉시 1회, 아니면 남은 시간만큼 예약. */
    function resumeDue() {
      if (L.unsupported || L.stopped || L.inFlight) { renderMeta(); return; }
      var period = L.intervalSec > 0 ? effIntervalMs() : CLOSED_PROBE_MS;
      if (Date.now() - L.lastDoneAt >= period) run('auto');
      else schedule();
    }

    function flushPending() {
      if (!L.pending) return;
      var p = L.pending;
      L.pending = null;
      applyMeta(p.portfolio, p.seq, p.data);
    }

    /**
     * 데이터 반영 + 기준시각 갱신. 더 새 데이터가 이미 그려져 있어 반영을 건너뛴 경우
     * 기준시각은 건드리지 않고(화면 숫자와 어긋나므로) 시장·주기 정보만 받는다.
     */
    function applyMeta(portfolio, seq, data) {
      var applied = applyPortfolio(portfolio, seq);
      if (applied) noteMeta(portfolio, data);
      else noteMeta(null, { market: data && data.market, autoIntervalSec: data && data.autoIntervalSec });
    }

    /** 응답에서 기준시각·시장·주기 정보를 뽑아 보관(표시는 화면에 그려진 데이터 기준). */
    function noteMeta(portfolio, data) {
      data = data || {};
      var r = data.refresh || {};
      var p = portfolio || {};
      var pr = r.priceRefreshedAt || p.priceRefreshedAt || (p.rebalance && p.rebalance.priceRefreshedAt) || null;
      if (pr) L.priceRefreshedAt = pr;
      var mk = data.market || p.market;
      if (mk && typeof mk === 'object') L.market = { kr: !!mk.kr, us: !!mk.us };
      var iv = data.autoIntervalSec !== undefined ? data.autoIntervalSec : p.autoIntervalSec;
      if (iv !== undefined && iv !== null) L.intervalSec = clampSec(iv);
      // 상단 "시세 실패 N종목" = 영속 실패 상태(PRICE_FAILED_ROWS → portfolio.rebalance.failedRows).
      // refresh.staleCount 는 "이번 실행에서 조회한 종목" 기준이라 스로틀·장외(ran:false → 0)·부분 시장 auto 에서
      // 실패가 사라지거나 줄어 보인다 — 그 값은 ↻ 결과 토스트에만 쓰고, failedRows 가 없을 때만 폴백한다.
      var fr = p.rebalance && p.rebalance.failedRows;
      if (portfolio && Array.isArray(fr)) L.staleCount = fr.length;
      else if (r.staleCount !== undefined) L.staleCount = Number(r.staleCount) || 0;
      renderMeta();
    }

    function isUnsupported(e) {
      return !!(e && e.serverRejected && /알 수 없는 action|unknown.?action/i.test(String(e.message || '')));
    }

    /**
     * liveRefresh 1회. manual=화면 열기·↻(사용자 요청 — 결과를 바로 반영), auto=타이머·복귀(작업 중이면 보류).
     * 진행 중이면 새로 보내지 않는다(중복 클릭 무시).
     */
    async function run(mode, opts) {
      opts = opts || {};
      if (L.inFlight || L.unsupported || !API.hasConfig()) return false;
      L.stopped = false;
      clearTimer();
      L.inFlight = true;
      L.lastAttemptAt = Date.now();
      syncReloadBtn();
      renderMeta();
      var seq = nextSeq();
      var ok = false;
      try {
        var data = await API.apiPostRead('liveRefresh', { mode: mode }, 60000);
        if (!data || typeof data !== 'object' || !data.portfolio) throw new Error('응답 형식이 올바르지 않습니다(portfolio 없음).');
        L.fails = 0;
        L.lastError = null;
        ok = true;
        // 사용자가 ↻ 을 눌렀으면 바로 반영(그 버튼은 편집 시트·확인 모달이 떠 있으면 누를 수 없다).
        // 그 밖(시작 직후·자동)에는 작업 중이면 반영을 미룬다 — 편집 중인 화면을 갈아엎지 않는다.
        if (!opts.userClick && busyReason()) {
          if (!L.pending || seq > L.pending.seq) L.pending = { portfolio: data.portfolio, seq: seq, data: data };
          L.paused = true;
        } else {
          setStatus('');
          applyMeta(data.portfolio, seq, data);
        }
        if (mode === 'manual' && opts.userClick) {
          var rf = data.refresh || {};
          if (rf.staleCount > 0) toast('시세 갱신: ' + rf.staleCount + '종목 실패 — 마지막 성공 값 표시');
          else if (rf.ran === false && rf.skippedReason) toast('방금 갱신된 값입니다(' + rf.skippedReason + ')');
        }
      } catch (e) {
        if (handleAuthError(e)) return false;
        if (isUnsupported(e)) {
          // 서버가 아직 liveRefresh 를 모른다(구 배포) — 기존 방식(시트 재조회)으로 조용히 돌아간다.
          L.unsupported = true;
          clearTimer();
          if (opts.userClick) { L.inFlight = false; syncReloadBtn(); await load(); }
          return false;
        }
        L.fails++;
        L.lastError = e.message || String(e);
        if (opts.userClick) toast('시세 갱신 실패 — 화면 값은 그대로입니다: ' + L.lastError);
        else if (L.fails === BACKOFF_AFTER) toast('자동 시세 갱신이 ' + BACKOFF_AFTER + '회 연속 실패 — 주기를 2배로 늘립니다.');
      } finally {
        L.inFlight = false;
        L.lastDoneAt = Date.now();
        syncReloadBtn();
        if (!L.unsupported && !L.stopped) schedule();
        else renderMeta();
      }
      return ok;
    }

    function pad(n) { return String(n).padStart(2, '0'); }
    function sameDay(a, b) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); }

    /** 상단 기준 시각 한 줄. 조각마다 줄바꿈 금지 → 좁은 화면에선 조각 단위로만 넘어간다. */
    function renderMeta() {
      var el = $('updatedAt');
      if (!el) return;
      var p = state.portfolio;
      if (!p) { el.innerHTML = ''; return; }
      var parts = [];
      var open = !!(L.market && (L.market.kr || L.market.us));
      var t = L.priceRefreshedAt ? new Date(L.priceRefreshedAt) : null;
      if (t && isFinite(t.getTime())) {
        var md = (t.getMonth() + 1) + '/' + t.getDate();
        var txt;
        if (open || L.market === null) txt = (sameDay(t, new Date()) ? '' : md + ' ') + pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':' + pad(t.getSeconds());
        else txt = md + ' ' + pad(t.getHours()) + ':' + pad(t.getMinutes());
        parts.push('<span class="meta-seg" id="priceBasis">시세 기준 <b>' + esc(txt) + '</b></span>');
      } else if (p.updatedAt) {
        parts.push('<span class="meta-seg">마지막 갱신 ' + esc(p.updatedAt) + '</span>');
      }
      var reason = L.paused ? busyReason() : null;
      if (L.unsupported) {
        // 구 백엔드: 즉시 조회·자동 갱신 없음(시트 재조회만) — 지연이 있을 수 있음을 숨기지 않는다.
        parts.push('<span class="meta-seg">자동 갱신 없음</span>');
      } else if (L.market && !open) {
        parts.push('<span class="meta-seg">장 마감</span>');
      } else if (L.paused || L.pending) {
        parts.push('<span class="meta-seg is-paused">자동 일시정지' + (reason ? '(' + esc(reason) + ')' : '') + '</span>');
      } else if (L.intervalSec > 0 && visible()) {
        parts.push('<span class="meta-seg">자동 ' + Math.round(effIntervalMs() / 1000) + '초</span>');
      }
      if (L.inFlight) parts.push('<span class="meta-seg">갱신 중…</span>');
      if (L.fails > 0 && !L.inFlight) parts.push('<span class="meta-seg is-warn">갱신 실패' + (L.fails > 1 ? ' ' + L.fails + '회' : '') + '</span>');
      if (L.staleCount > 0) parts.push('<span class="meta-seg is-warn">시세 실패 ' + L.staleCount + '종목</span>');
      el.innerHTML = parts.join('<span class="meta-dot" aria-hidden="true"> · </span>');
      if (L.lastError && L.fails > 0) el.title = '마지막 오류: ' + L.lastError; else el.removeAttribute('title');
    }

    function onVisibility() {
      if (L.unsupported) return;
      if (!visible()) { clearTimer(); renderMeta(); return; }
      if (L.stopped || !state.portfolio) return;
      if (busyReason()) { L.paused = true; schedule(); return; }
      L.paused = false;
      flushPending();
      resumeDue();
    }

    /** 편집 시트를 닫거나 탭을 옮긴 직후 — 일시정지 중이었다면 곧바로 재개 판단. */
    function nudge() {
      if (!(L.paused || L.pending) || L.inFlight || L.stopped) return;
      setTimeout(function () { if ((L.paused || L.pending) && !busyReason() && visible()) onTimer('busy'); }, 0);
    }

    function stop() { L.stopped = true; clearTimer(); }

    /** 연결 설정을 새로 저장했을 때: 다른 백엔드일 수 있으니 미지원·실패 이력을 지운다. */
    function reset() { L.unsupported = false; L.fails = 0; L.lastError = null; L.pending = null; L.paused = false; }

    return {
      run: run,
      noteMeta: noteMeta,
      onVisibility: onVisibility,
      nudge: nudge,
      stop: stop,
      reset: reset,
      inFlight: function () { return L.inFlight; },
      unsupported: function () { return L.unsupported; },
      renderMeta: renderMeta,
      _state: L,
      _busyReason: busyReason
    };
  })();

  /** 시작·토큰 저장 직후: 시트 값으로 즉시 그리고 → KIS 즉시 조회(manual)로 다시 그린다. */
  async function start() {
    Live.reset();
    await load();
    // GET 이 실패해도 liveRefresh 응답에 portfolio 가 오므로 한 번은 시도한다.
    // 단 설정·인증 문제(설정 시트가 떠 있음)면 보내지 않는다.
    if (!API.hasConfig() || !$('tokenOverlay').hidden) return;
    await Live.run('manual');
  }

  /** ↻ — 즉시 KIS 조회. 구 백엔드면 시트 재조회. 진행 중이면 무시. */
  function onReload() {
    if (state.loading || Live.inFlight()) return;
    if (Live.unsupported()) { load(); return; }
    Live.run('manual', { userClick: true });
  }

  /* ── 시작 ───────────────────────────────────────── */

  // 추이 뷰가 토스트를 쓸 수 있게 최소 인터페이스만 공개한다.
  window.Dashboard = { toast: toast, setView: setView, live: Live };

  wireTokenSheet();
  wireTabs();
  wireTargetSheet();
  wireListInteractions();
  wireDetailSheet();
  wireCashSheet();
  wireEscape();
  if (window.TrendsView) window.TrendsView.wire();
  if (window.OrdersView) window.OrdersView.wire();
  if (window.SettingsView) window.SettingsView.wire();
  $('reloadBtn').addEventListener('click', onReload);

  // 화면 복귀 시(@30 실행 epoch): 실행 가능한 계획을 들고 있으면 portfolio 를 다시 받아 execEpoch 와 비교한다.
  // (rebalancePlan 은 KIS 를 호출하므로 여기서 부르지 않는다. 낡았으면 OrdersView 가 주문 탭에서 재조회한다.)
  var lastVisibleCheck = 0;
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    if (!window.OrdersView || !window.OrdersView.hasLivePlan()) return;
    if (Date.now() - lastVisibleCheck < 15000) return;
    lastVisibleCheck = Date.now();
    load();
  });
  // 준실시간 자동 갱신: 숨김 시 중단, 복귀 시 주기가 지났으면 즉시 1회(위 execEpoch 확인과 독립).
  document.addEventListener('visibilitychange', function () { Live.onVisibility(); });
  // 다른 곳(주문·설정 모달 등)에서 사용자 작업이 끝났을 수 있다 — 클릭·포커스 이동 뒤 일시정지 해제를 확인한다.
  document.addEventListener('click', function () { Live.nudge(); });
  document.addEventListener('focusout', function () { Live.nudge(); });
  setView('holdings');

  if (API.hasConfig()) start();
  else openTokenSheet();
})();
