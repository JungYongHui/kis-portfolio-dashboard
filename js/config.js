/**
 * 배포 설정. 이 파일에는 비밀값이나 실제 백엔드 주소를 넣지 않는다.
 *
 * GAS 웹앱 URL 과 API 토큰은 코드가 아니라 사용자의 브라우저
 * localStorage('gasUrl', 'apiToken')에만 저장되며, 최초 접속 시 뜨는
 * "백엔드 연결 설정" 시트에서 입력한다.
 *
 * gasWebAppUrl 은 아래에 비워 둔 채로 커밋한다. 개인적으로 고정 주소를 쓰고 싶다면
 * 이 파일을 로컬에서만 채워 쓰고 커밋하지 않는다(저장된 값이 있으면 localStorage 쪽이 우선).
 */
window.DASHBOARD_CONFIG = {
  gasWebAppUrl: ''
};
