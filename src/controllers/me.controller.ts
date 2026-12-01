import { Body, Controller, Get, HttpCode, Post } from "@nestjs/common";
import { AuthPolicy } from "../auth/auth-policy.decorator";
import {
  CurrentPrincipal,
  CurrentSessionSub,
} from "../auth/current-principal.decorator";
import type { MeView, Principal } from "../auth/principal";
import { RegisterTraineeDto } from "../dto/trainee.dto";
import { DataService } from "../services/data.service";
import { toMe } from "../services/principal.service";

/** 自己的身分：身分一律取自 token，不接受路徑或 body 帶入的 socialId */
@Controller()
export class MeController {
  constructor(private readonly dataService: DataService) {}

  // 所有已登入角色都可以呼叫（含 pending）；回應不含 socialId
  @Get("me")
  @AuthPolicy.user("pending", "trainee", "freelanceCoach", "coach", "founder")
  getMe(@CurrentPrincipal() principal: Principal): MeView {
    return toMe(principal);
  }

  // 取代 D10：允許所有已登入角色呼叫，非 pending 由 service 回 409
  @Post("trainee/me")
  @HttpCode(201)
  @AuthPolicy.user("pending", "trainee", "freelanceCoach", "coach", "founder")
  registerTrainee(
    @CurrentPrincipal() principal: Principal,
    @CurrentSessionSub() sub: string,
    @Body() body: RegisterTraineeDto,
  ): Promise<{ me: MeView }> {
    return this.dataService.registerTrainee(principal, sub, body);
  }
}
