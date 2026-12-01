import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { AuthPolicy } from "../auth/auth-policy.decorator";
import {
  BindFreelanceCoachDto,
  CreateFreelanceCoachDto,
  FreelanceIdParamDto,
  InvitePreviewDto,
  RentalsQueryDto,
  UpdateFreelanceCoachDto,
} from "../dto/freelance-coach.dto";
import { FreelanceCoachService } from "../services/freelance-coach.service";

/**
 * 自由教練管理（A1–A7，只限 Founder）與綁定（A8、A9，公開）。
 * 快取標頭由全域 middleware 設定；回應不包含 socialId / inviteToken。
 */
@Controller()
export class FreelanceCoachController {
  constructor(private readonly service: FreelanceCoachService) {}

  @Get("freelanceCoaches")
  @AuthPolicy.admin()
  list() {
    return this.service.list();
  }

  @Post("freelanceCoach")
  @AuthPolicy.admin()
  create(@Body() body: CreateFreelanceCoachDto) {
    return this.service.create(body);
  }

  // 公開：以邀請 token 預覽教練名稱（路徑比 :id 的路由更具體，兩者不衝突）
  @Post("freelanceCoach/invite/preview")
  @HttpCode(200)
  @AuthPolicy.public()
  preview(@Body() body: InvitePreviewDto) {
    return this.service.previewInvite(body.inviteToken);
  }

  // 公開：以 LINE 授權碼與邀請 token 完成綁定
  @Post("freelanceCoach/bind")
  @HttpCode(200)
  @AuthPolicy.public()
  bind(@Body() body: BindFreelanceCoachDto) {
    return this.service.bind(body);
  }

  @Patch("freelanceCoach/:id")
  @AuthPolicy.admin()
  update(
    @Param() param: FreelanceIdParamDto,
    @Body() body: UpdateFreelanceCoachDto,
  ) {
    return this.service.update(param.id, body);
  }

  @Delete("freelanceCoach/:id")
  @AuthPolicy.admin()
  remove(@Param() param: FreelanceIdParamDto) {
    return this.service.remove(param.id);
  }

  @Post("freelanceCoach/:id/invite")
  @AuthPolicy.admin()
  @HttpCode(200)
  regenerateInvite(@Param() param: FreelanceIdParamDto) {
    return this.service.regenerateInvite(param.id);
  }

  @Post("freelanceCoach/:id/richMenu")
  @AuthPolicy.admin()
  @HttpCode(200)
  relinkRichMenu(@Param() param: FreelanceIdParamDto) {
    return this.service.relinkRichMenu(param.id);
  }

  @Get("freelanceCoach/:id/rentals")
  @AuthPolicy.admin()
  rentals(
    @Param() param: FreelanceIdParamDto,
    @Query() query: RentalsQueryDto,
  ) {
    return this.service.rentals(param.id, query.month);
  }
}
