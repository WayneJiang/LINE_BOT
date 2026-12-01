import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { AuthPolicy } from "../auth/auth-policy.decorator";
import {
  CreateFreelanceRentalDto,
  FreelanceRentalsQueryDto,
} from "../dto/freelance-rental.dto";
import { FreelanceIdParamDto } from "../dto/freelance-coach.dto";
import { AdminRequest } from "../guards/admin.guard";
import { FreelanceRentalAdminService } from "../services/freelance-rental-admin.service";

/**
 * 自由教練預約管理（A10–A12，只限 Founder）。
 * 快取標頭由全域 middleware 設定；回應不包含 socialId / inviteToken；Founder 的操作不推播通知教練。
 */
@Controller()
export class FreelanceRentalController {
  constructor(private readonly service: FreelanceRentalAdminService) {}

  @Get("freelanceRentals")
  @AuthPolicy.admin()
  list(@Query() query: FreelanceRentalsQueryDto) {
    return this.service.monthly(query.month, query.after);
  }

  @Post("freelanceRental")
  @AuthPolicy.admin()
  @HttpCode(201)
  create(@Body() body: CreateFreelanceRentalDto, @Req() req: AdminRequest) {
    return this.service.create(body, req.admin.coachId);
  }

  @Delete("freelanceRental/:id")
  @AuthPolicy.admin()
  remove(@Param() param: FreelanceIdParamDto, @Req() req: AdminRequest) {
    return this.service.cancel(param.id, req.admin.coachId);
  }
}
