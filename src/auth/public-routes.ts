/**
 * 允許匿名存取的路由白名單（"METHOD /path"，path 為 controller 與 handler 路徑的組合）。
 * 路由盤點測試要求：標記為 AuthPolicy.public() 的路由集合必須完全等於 PUBLIC_ROUTES。
 */
export const PUBLIC_ROUTES: readonly string[] = [
  // D1 健康檢查
  "GET /",
  // AU1 LINE Login（以授權碼換身分）
  "POST /auth/line-login",
  // C3、C4 一般教練邀請預覽與綁定
  "POST /coach/invite/preview",
  "POST /coach/bind",
  // A8、A9 自由教練邀請預覽與綁定
  "POST /freelanceCoach/invite/preview",
  "POST /freelanceCoach/bind",
];
