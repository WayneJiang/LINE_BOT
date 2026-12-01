import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import { AuthPolicy } from "../auth/auth-policy.decorator";
import {
  BindCoachDto,
  CoachIdParamDto,
  CoachInvitePreviewDto,
} from "../dto/coach-invite.dto";
import { AdminRequest } from "../guards/admin.guard";
import { CoachInviteService } from "../services/coach-invite.service";

/**
 * 一般教練邀請綁定：管理端點（C1、C2，只限 Founder）與公開端點（C3、C4）。
 * 快取標頭由全域 middleware 設定；回應不包含 socialId / inviteToken（C2 的明文只出現一次）。
 */
@Controller()
export class CoachInviteController {
  constructor(private readonly service: CoachInviteService) {}

  // C1：路徑與 GET /coaches 不同，不衝突
  @Get("coaches/invites")
  @AuthPolicy.admin()
  listInvites() {
    return this.service.listInviteStatus();
  }

  // C3：公開
  @Post("coach/invite/preview")
  @HttpCode(200)
  @AuthPolicy.public()
  preview(@Body() body: CoachInvitePreviewDto) {
    return this.service.previewInvite(body.inviteToken);
  }

  // C4：公開，以 LINE 授權碼與邀請 token 完成綁定
  @Post("coach/bind")
  @HttpCode(200)
  @AuthPolicy.public()
  bind(@Body() body: BindCoachDto) {
    return this.service.bind(body);
  }

  // C2
  @Post("coach/:id/invite")
  @AuthPolicy.admin()
  @HttpCode(200)
  generateInvite(@Param() param: CoachIdParamDto, @Req() req: AdminRequest) {
    return this.service.generateInvite(param.id, req.admin.coachId);
  }
}
