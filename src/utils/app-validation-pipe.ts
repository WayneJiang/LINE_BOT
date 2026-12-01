import {
  ArgumentMetadata,
  BadRequestException,
  ValidationPipe,
} from "@nestjs/common";
import {
  BindCoachDto,
  CoachIdParamDto,
  CoachInvitePreviewDto,
} from "../dto/coach-invite.dto";
import {
  BindFreelanceCoachDto,
  FreelanceIdParamDto,
  InvitePreviewDto,
} from "../dto/freelance-coach.dto";
import { IdDto } from "../dto/id.dto";
import { LineLoginDto } from "../dto/line-login.dto";
import {
  genericBadRequest,
  validationExceptionFactory,
} from "./validation-exception";

/**
 * 系統類 DTO：登入、邀請 token、ID 路徑參數等。
 * 這些 DTO 的驗證失敗一律回 ["請求參數無效"]，不透露任何欄位細節。
 * 新增的系統類 DTO 必須加進這裡；其子類別也視為系統 DTO。
 */
export const SYSTEM_DTOS: ReadonlySet<unknown> = new Set<unknown>([
  LineLoginDto,
  CoachIdParamDto,
  CoachInvitePreviewDto,
  BindCoachDto,
  FreelanceIdParamDto,
  InvitePreviewDto,
  BindFreelanceCoachDto,
  IdDto,
]);

/** 本身或任一個父類別屬於 SYSTEM_DTOS */
export function isSystemDto(ctor: unknown): boolean {
  let current: unknown = ctor;
  while (typeof current === "function" && current !== Function.prototype) {
    if (SYSTEM_DTOS.has(current)) return true;
    current = Object.getPrototypeOf(current);
  }
  return false;
}

const NON_DTO_TYPES: ReadonlySet<unknown> = new Set<unknown>([
  String,
  Boolean,
  Number,
  Array,
  Object,
  Buffer,
  Date,
]);

/** 是 DTO 類別（不是 Object／Array／原始型別；例如 webhook 的 interface 會是 Object） */
const isDtoClass = (metatype: unknown): boolean =>
  typeof metatype === "function" && !NON_DTO_TYPES.has(metatype);

/**
 * 全域 ValidationPipe：與原本相同的 transform / whitelist，加上
 * stopAtFirstError（每個欄位只回報第一個失敗的檢查）與中文化的 exceptionFactory。
 */
export class AppValidationPipe extends ValidationPipe {
  constructor() {
    super({
      transform: true,
      whitelist: true,
      stopAtFirstError: true,
      // 需要 target 才能判斷巢狀錯誤是否屬於系統 DTO；不保留輸入值
      validationError: { target: true, value: false },
      exceptionFactory: validationExceptionFactory(isSystemDto),
    });
  }

  /** body 為 DTO 類別時，頂層必須是物件：陣列、null、原始型別一律拒絕（全選填的 DTO 也不能放行 []） */
  override async transform(
    value: unknown,
    metadata: ArgumentMetadata,
  ): Promise<unknown> {
    if (
      metadata.type === "body" &&
      isDtoClass(metadata.metatype) &&
      value !== undefined &&
      (value === null || typeof value !== "object" || Array.isArray(value))
    ) {
      throw genericBadRequest();
    }
    const system = !!metadata.metatype && isSystemDto(metadata.metatype);
    try {
      return (await super.transform(value, metadata)) as unknown;
    } catch (error) {
      // 系統 DTO：任何驗證失敗（包含 payload 為陣列、null、原始型別）都不透露細節
      if (system && error instanceof BadRequestException) {
        throw genericBadRequest();
      }
      // 極深的巢狀 payload 會讓 class-transformer 遞迴超過呼叫堆疊：當作無效請求（400），不是 500
      if (error instanceof RangeError) throw genericBadRequest();
      throw error;
    }
  }
}

export const createAppValidationPipe = (): AppValidationPipe =>
  new AppValidationPipe();
