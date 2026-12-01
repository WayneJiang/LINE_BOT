import type { Request } from "express";
import { CoachType } from "../enums/enum-constant";

/** 角色由 PrincipalService 依 DB 即時解析，不寫進 token */
export type PrincipalRole =
  | "founder"
  | "coach"
  | "trainee"
  | "freelanceCoach"
  | "pending";

export const PRINCIPAL_ROLES: readonly PrincipalRole[] = [
  "founder",
  "coach",
  "trainee",
  "freelanceCoach",
  "pending",
];

// 注意：tsconfig 未開 strictNullChecks，discriminated union 不會縮窄，
// 所以用可選欄位；使用處一律加上明確的 runtime 檢查
export interface Principal {
  role: PrincipalRole;
  coachId?: number;
  traineeId?: number;
  coachType?: CoachType;
  name?: string;
}

/** GET /me、POST /trainee/me、AU1、C4 回傳的身分資訊（不含 socialId） */
export interface MeView {
  role: PrincipalRole;
  coachId?: number;
  traineeId?: number;
  coachType?: CoachType;
  name?: string;
}

/**
 * principal：UserSessionGuard 解析出的身分（只有 user 標記的 handler 會設定）。
 * sessionSub：token 的 sub（LINE userId）。只供 POST /trainee/me 這類「必須以 token 身分寫入」的流程使用，
 * 不會放進任何回應。
 */
export type PrincipalRequest = Request & {
  principal?: Principal;
  sessionSub?: string;
};
