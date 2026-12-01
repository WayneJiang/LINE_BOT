export enum Gender {
  Male = "Male",
  Female = "Female",
}

export enum PlanType {
  None = "None",
  PrivateTraining = "PrivateTraining",
  FlexPrivate = "FlexPrivate",
  SemiPrivate = "SemiPrivate",
  GroupFitness = "GroupFitness",
}

export enum DayOfWeek {
  Monday = "Monday",
  Tuesday = "Tuesday",
  Wednesday = "Wednesday",
  Thursday = "Thursday",
  Friday = "Friday",
  Saturday = "Saturday",
  Sunday = "Sunday",
}

export enum CoachType {
  Founder = "Founder",
  Partner = "Partner",
  Team = "Team",
}

export enum VenueRentalStatus {
  Reserved = "Reserved", // 已預約；超過簽到時間窗即推導為「未到」
  CheckedIn = "CheckedIn", // 已簽到（已確認）
}
