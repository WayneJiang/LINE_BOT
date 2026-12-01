import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { readMessagingAccessToken } from "../config/line-messaging.config";
import { Coach } from "../entities/coach.entity";
import { Trainee } from "../entities/trainee.entity";
import { FreelanceCoach } from "../entities/freelance-coach.entity";
import { LINE_USER_ID_PATTERN } from "../utils/line-user-id";

export const FREELANCE_RICH_MENU_ENV = "LINE_FREELANCE_RICH_MENU_ID";
const RICH_MENU_ID_PATTERN = /^richmenu-[0-9a-f]{32}$/;
const LINE_API_BASE = "https://api.line.me/v2/bot";
const REQUEST_TIMEOUT_MS = 1500;

export type RichMenuResult = "ok" | "failed" | "skipped-conflict";

export interface UnlinkOptions {
  /**
   * 對方同時是 Trainee 時，是否仍要 unlink（讓對方回到預設的學員選單，Q31）。
   * 只有刪除自由教練（A4）可以傳入 true；webhook、follow、A6 都不得傳入。
   * 對方是 Coach 時，不論此選項一律不動（Coach 可能已被 link 到管理者選單）。
   */
  allowTraineeConflict?: boolean;
}

/**
 * 自由教練 RichMenu 的唯一保護入口。
 * 只有 link / unlink 兩個 public 方法；發出 HTTP 請求的 private 方法不得從外部呼叫。
 * 回傳值為 "ok" | "failed" | "skipped-conflict"，不拋出例外。
 */
@Injectable()
export class FreelanceRichMenuService implements OnModuleInit {
  private readonly logger = new Logger(FreelanceRichMenuService.name);

  constructor(
    private readonly configService: ConfigService,
    @InjectRepository(Coach)
    private readonly coachRepository: Repository<Coach>,
    @InjectRepository(Trainee)
    private readonly traineeRepository: Repository<Trainee>,
    @InjectRepository(FreelanceCoach)
    private readonly freelanceRepository: Repository<FreelanceCoach>,
  ) {}

  onModuleInit(): void {
    // 只輸出問題類別，不輸出設定值
    if (!this.readRichMenuId()) {
      this.logger.warn(
        `WARNING: ${FREELANCE_RICH_MENU_ENV} missing or invalid`,
      );
    }
  }

  /** socialId 屬於未軟刪除的 Coach 或 Trainee 時，一律不 link */
  async link(socialId: string): Promise<RichMenuResult> {
    try {
      if (!this.isValidSocialId(socialId)) return "failed";
      const [isCoach, isTrainee] = await this.lookupConflicts(socialId);
      if (isCoach || isTrainee) {
        this.logger.warn("rich-menu:link skipped-conflict");
        return "skipped-conflict";
      }
      const richMenuId = this.readRichMenuId();
      if (!richMenuId) return "failed";
      return await this.request(
        "POST",
        `${LINE_API_BASE}/user/${socialId}/richmenu/${richMenuId}`,
        "link",
      );
    } catch {
      this.logger.warn("rich-menu:link failed");
      return "failed";
    }
  }

  async unlink(
    socialId: string,
    options: UnlinkOptions = {},
  ): Promise<RichMenuResult> {
    try {
      if (!this.isValidSocialId(socialId)) return "failed";
      const [isCoach, isTrainee] = await this.lookupConflicts(socialId);
      if (isCoach) {
        this.logger.warn("rich-menu:unlink skipped-conflict");
        return "skipped-conflict";
      }
      if (isTrainee && options.allowTraineeConflict !== true) {
        this.logger.warn("rich-menu:unlink skipped-conflict");
        return "skipped-conflict";
      }
      // 這個 LINE 帳號目前已綁定在（另一位）有效的自由教練上：
      // 遲到的 unlink 不能把新綁定的選單移除（已軟刪除的紀錄不算）
      if (await this.freelanceRepository.exists({ where: { socialId } })) {
        this.logger.warn("rich-menu:unlink skipped-active-binding");
        return "skipped-conflict";
      }
      return await this.request(
        "DELETE",
        `${LINE_API_BASE}/user/${socialId}/richmenu`,
        "unlink",
      );
    } catch {
      this.logger.warn("rich-menu:unlink failed");
      return "failed";
    }
  }

  private isValidSocialId(socialId: unknown): socialId is string {
    return typeof socialId === "string" && LINE_USER_ID_PATTERN.test(socialId);
  }

  /** 已軟刪除的 Coach / Trainee 不算衝突（repository 預設不含軟刪除資料） */
  private async lookupConflicts(socialId: string): Promise<[boolean, boolean]> {
    const [coach, trainee] = await Promise.all([
      this.coachRepository.exists({ where: { socialId } }),
      this.traineeRepository.exists({ where: { socialId } }),
    ]);
    return [coach, trainee];
  }

  private readRichMenuId(): string | null {
    const value = this.configService.get<string>(FREELANCE_RICH_MENU_ENV);
    return typeof value === "string" && RICH_MENU_ID_PATTERN.test(value)
      ? value
      : null;
  }

  private async request(
    method: "POST" | "DELETE",
    url: string,
    label: "link" | "unlink",
  ): Promise<RichMenuResult> {
    const token = readMessagingAccessToken(this.configService);
    if (!token) return "failed";
    try {
      const response = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
      if (response.ok) return "ok";
      // unlink 是冪等的：使用者本來就沒有 link 選單（404）視為成功
      if (label === "unlink" && response.status === 404) return "ok";
      // 只記狀態碼，不記回應內容
      this.logger.warn(`rich-menu:${label} http ${response.status}`);
      return "failed";
    } catch {
      this.logger.warn(`rich-menu:${label} request failed`);
      return "failed";
    }
  }
}
