/**
 * LineSignatureMiddleware 驗證通過後在 req 上設定的私有旗標。
 * UserSessionGuard 的 lineWebhook 分支沒有這個旗標就拒絕（403），避免 middleware 沒掛上時 fail-open。
 * 使用 Symbol：外部請求無法偽造。
 */
export const LINE_WEBHOOK_VERIFIED = Symbol("lineWebhookVerified");

export type LineWebhookRequest = {
  [LINE_WEBHOOK_VERIFIED]?: true;
};
