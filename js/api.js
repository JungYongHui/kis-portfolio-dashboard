/**
 * GAS JSON API 클라이언트.
 *
 * 계약: docs/api-contract.md
 * - 모든 요청(GET 포함)에 token 필수. 없거나 틀리면 {ok:false, error:'unauthorized'}.
 * - 응답 공통 wrapper: {ok:true, data:...} | {ok:false, error:string}
 * - POST는 Content-Type을 text/plain 으로 고정한다(커스텀 헤더 추가 시 CORS preflight 유발).
 */
(function (global) {
  'use strict';

  var TOKEN_KEY = 'apiToken';
  var URL_KEY = 'gasUrl';

  /** 붙여넣기 흔적(앞뒤 공백·따옴표·꺾쇠)을 걷어낸다. */
  function normalizeUrl(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    return s.replace(/^[<"'\s]+|[>"'\s]+$/g, '');
  }

  /**
   * GAS 웹앱 /exec 주소만 허용한다(토큰 유출 방지 — 모든 요청에 API 토큰이 실리므로,
   * 임의 주소가 저장되면 토큰이 그 서버로 전송된다).
   *   https://script.google.com/macros/s/<배포ID>/exec
   *   https://script.google.com/a/macros/<도메인>/s/<배포ID>/exec  (Google Workspace 계정)
   */
  var GAS_URL_RE = /^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.-]+|macros)\/s\/[A-Za-z0-9_-]+\/exec$/;

  function isValidUrl(raw) {
    return GAS_URL_RE.test(normalizeUrl(raw));
  }

  /**
   * 백엔드(GAS 웹앱) URL. localStorage 값이 우선이고, 없으면 config.js 의
   * gasWebAppUrl 을 본다(공개 저장소에서는 비어 있다).
   */
  function getGasUrl() {
    var stored = '';
    try {
      stored = normalizeUrl(global.localStorage.getItem(URL_KEY));
    } catch (e) {
      stored = '';
    }
    // 형식이 맞지 않는 저장값·설정값은 쓰지 않는다(fail-closed: 요청 자체를 보내지 않고 설정 시트를 띄운다).
    if (stored && isValidUrl(stored)) return stored;
    var cfg = global.DASHBOARD_CONFIG || {};
    var fromCfg = normalizeUrl(cfg.gasWebAppUrl);
    return isValidUrl(fromCfg) ? fromCfg : '';
  }

  function setGasUrl(url) {
    var value = normalizeUrl(url);
    if (!value || !isValidUrl(value)) return false;
    try {
      global.localStorage.setItem(URL_KEY, value);
      return true;
    } catch (e) {
      return false;
    }
  }

  function clearGasUrl() {
    try {
      global.localStorage.removeItem(URL_KEY);
    } catch (e) {
      /* no-op */
    }
  }

  function hasGasUrl() {
    return !!getGasUrl();
  }

  function gasUrl() {
    var url = getGasUrl();
    if (!url) throw ApiError('백엔드(웹앱) URL이 설정되지 않았습니다.', 'no_gas_url');
    return url;
  }

  /** localStorage 는 사파리 프라이빗 모드 등에서 throw 할 수 있으므로 항상 감싼다. */
  function getToken() {
    try {
      return global.localStorage.getItem(TOKEN_KEY);
    } catch (e) {
      return null;
    }
  }

  function setToken(token) {
    try {
      global.localStorage.setItem(TOKEN_KEY, String(token || '').trim());
      return true;
    } catch (e) {
      return false;
    }
  }

  function clearToken() {
    try {
      global.localStorage.removeItem(TOKEN_KEY);
    } catch (e) {
      /* no-op */
    }
  }

  function hasToken() {
    return !!getToken();
  }

  function ApiError(message, code) {
    var err = new Error(message);
    err.name = 'ApiError';
    err.code = code || null;
    return err;
  }

  function unwrap(json) {
    if (!json || typeof json !== 'object') throw ApiError('응답 형식이 올바르지 않습니다.', 'bad_response');
    if (!json.ok) {
      // 서버가 JSON 으로 명확히 거부한 경우(라우터 검증 실패 등). 네트워크 오류·비JSON 응답과 구분하기 위한 표시.
      var err = ApiError(json.error || 'unknown_error', json.error);
      err.serverRejected = true;
      throw err;
    }
    return json.data;
  }

  async function parseJson(res) {
    var text = await res.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      // action 누락 시 GAS가 레거시 HTML UI를 서빙하므로 JSON 파싱이 깨질 수 있다.
      throw ApiError('JSON이 아닌 응답을 받았습니다(HTTP ' + res.status + ').', 'bad_response');
    }
  }

  /**
   * GET 요청. token 을 쿼리스트링에 자동 포함한다.
   * token 을 마지막에 넣어 params 가 실수로 덮어쓰지 못하게 한다.
   */
  async function apiGet(action, params) {
    var token = getToken();
    if (!token) throw ApiError('API 토큰이 없습니다.', 'no_token');
    var qs = new URLSearchParams(Object.assign({ action: action }, params || {}, { token: token }));
    // 조회(GET)는 응답이 끝없이 늦으면 '불러오는 중'에 갇히지 않도록 90초에 끊는다.
    // (주문 POST에는 걸지 않는다 — 끊으면 '주문이 나갔는지 모름' 상태가 되기 때문)
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 90000) : null;
    var res;
    try {
      res = await fetch(gasUrl() + '?' + qs.toString(), ctrl ? { method: 'GET', signal: ctrl.signal } : { method: 'GET' });
    } catch (e) {
      if (e && e.name === 'AbortError') throw ApiError('서버 응답이 90초 넘게 없습니다. 잠시 후 다시 시도하세요.', 'timeout');
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
    return unwrap(await parseJson(res));
  }

  /**
   * POST 요청. body 에 token 을 포함하고 Content-Type 은 text/plain 고정.
   * **타임아웃 없음** — 주문(executeOrders) 등 상태를 바꾸는 POST 는 중간에 끊으면
   * '주문이 나갔는지 모름' 상태가 되므로 응답이 올 때까지 기다린다.
   */
  async function apiPost(action, payload) {
    return postJson(action, payload, 0);
  }

  /**
   * 조회 성격 POST(liveRefresh 처럼 시세를 다시 읽어 시트에 기록만 하는 것) 전용 — 타임아웃을 건다.
   * 주문·설정 저장 같은 POST 에는 절대 쓰지 않는다(apiPost 를 쓸 것).
   */
  async function apiPostRead(action, payload, timeoutMs) {
    return postJson(action, payload, timeoutMs > 0 ? timeoutMs : 60000);
  }

  async function postJson(action, payload, timeoutMs) {
    var token = getToken();
    if (!token) throw ApiError('API 토큰이 없습니다.', 'no_token');
    var body = Object.assign({ action: action }, payload || {}, { token: token });
    var init = {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body)
    };
    var ctrl = timeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs) : null;
    if (ctrl) init.signal = ctrl.signal;
    var res;
    try {
      res = await fetch(gasUrl(), init);
    } catch (e) {
      if (e && e.name === 'AbortError') throw ApiError('서버 응답이 ' + Math.round(timeoutMs / 1000) + '초 넘게 없습니다.', 'timeout');
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
    return unwrap(await parseJson(res));
  }

  /**
   * 최초 토큰 발급. API_TOKEN 이 비어 있을 때만 성공하며, 이미 발급됐으면
   * {ok:false, error:'already_initialized'} 가 온다. 토큰 없이 호출 가능한 유일한 action.
   */
  async function bootstrapToken() {
    var res = await fetch(gasUrl() + '?' + new URLSearchParams({ action: 'bootstrapToken' }).toString());
    var data = unwrap(await parseJson(res));
    return data && data.token;
  }

  global.API = {
    apiGet: apiGet,
    apiPost: apiPost,
    apiPostRead: apiPostRead,
    bootstrapToken: bootstrapToken,
    getGasUrl: getGasUrl,
    setGasUrl: setGasUrl,
    clearGasUrl: clearGasUrl,
    hasGasUrl: hasGasUrl,
    isValidUrl: isValidUrl,
    hasConfig: function () { return hasGasUrl() && hasToken(); },
    getToken: getToken,
    setToken: setToken,
    clearToken: clearToken,
    hasToken: hasToken
  };
})(window);
