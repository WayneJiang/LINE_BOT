import { Type } from "class-transformer";
import { IsInt, IsString, Matches, Max, Min } from "class-validator";
import { INVITE_TOKEN_PATTERN } from "../utils/invite-token";
import { LineLoginDto } from "./line-login.dto";

/** 路徑參數 :id（decorator 與 FreelanceIdParamDto 相同，但不共用以免名稱誤導） */
export class CoachIdParamDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  id: number;
}

export class CoachInvitePreviewDto {
  @IsString()
  @Matches(INVITE_TOKEN_PATTERN)
  inviteToken: string;
}

/** body 中其他欄位（例如 socialId）會被 whitelist 移除 */
export class BindCoachDto extends LineLoginDto {
  @IsString()
  @Matches(INVITE_TOKEN_PATTERN)
  inviteToken: string;
}
