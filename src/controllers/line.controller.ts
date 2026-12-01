import { Controller, Logger, Post, Body } from "@nestjs/common";
import { AuthPolicy } from "../auth/auth-policy.decorator";
import { LineService } from "../services/line.service";
import { FreelanceRentalLineService } from "../services/freelance-rental-line.service";
import { webhook } from "@line/bot-sdk";
import { FCR_PREFIX, freelanceCommandOf } from "../utils/freelance-postback";
import { MENU_PREFIX } from "../utils/menu-postback";
import { dbErrorInfo } from "../utils/db-error";

@Controller()
export class LineController {
  private readonly logger = new Logger(LineController.name);

  constructor(
    private readonly lineService: LineService,
    private readonly freelanceRentalLineService: FreelanceRentalLineService,
  ) {}

  @Post("webhook")
  @AuthPolicy.lineWebhook()
  async handleWebhook(@Body() body: webhook.CallbackRequest): Promise<void> {
    // body 不合法時不 throw；每個 event 各自處理，單一 event 失敗不影響其他 event
    const events: webhook.Event[] = Array.isArray(body?.events)
      ? body.events
      : [];
    for (const event of events) {
      try {
        await this.dispatch(event);
      } catch (error) {
        // log 只記分類代碼，不輸出原始錯誤物件
        this.logger.error(
          `webhook:event failed ${JSON.stringify(dbErrorInfo(error))}`,
        );
      }
    }
  }

  private async dispatch(event: webhook.Event): Promise<void> {
    if (event.type == "message" && event.message.type == "text") {
      // 自由教練場租的三個文字指令在進入 handleTextMessage 之前先攔截
      if (freelanceCommandOf(event.message.text)) {
        await this.freelanceRentalLineService.handleText(event);
      } else {
        await this.lineService.handleTextMessage(event);
      }
    } else if (event.type == "postback") {
      if (
        typeof event.postback?.data === "string" &&
        event.postback.data.startsWith(FCR_PREFIX)
      ) {
        await this.freelanceRentalLineService.handlePostback(event);
      } else if (
        typeof event.postback?.data === "string" &&
        event.postback.data.startsWith(MENU_PREFIX)
      ) {
        // 學員／管理者選單；未知的 menu: data 也在這裡結束，不會進入 handlePostBack
        await this.lineService.handleMenuPostback(event);
      } else {
        await this.lineService.handlePostBack(event);
      }
    } else if (event.type == "follow") {
      await this.freelanceRentalLineService.handleFollow(event);
    }
  }
}
