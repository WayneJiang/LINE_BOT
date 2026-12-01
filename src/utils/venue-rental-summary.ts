import { VenueRentalStatus } from "../enums/enum-constant";

/** 月報查詢的一列（一筆場租） */
export interface VenueRentalRow {
  coachId: number;
  coachName: string;
  coachDeleted: boolean;
  startAt: Date;
  endAt: Date;
  minutes: number;
  status: VenueRentalStatus;
  isNoShow: boolean;
  checkedInAt: Date | null;
  month: string;
}

export type VenueRentalItemKind = "CheckedIn" | "NoShow";

export interface VenueRentalItem {
  row: VenueRentalRow;
  kind: VenueRentalItemKind;
}

export interface VenueRentalCoachSummary {
  coachId: number;
  coachName: string;
  /** 同一份報表中有其他教練同名（顯示時需要加上 #id） */
  duplicateName: boolean;
  coachDeleted: boolean;
  /** 已簽到 */
  checkedInCount: number;
  checkedInMinutes: number;
  noShowCount: number;
  noShowMinutes: number;
  items: VenueRentalItem[];
}

export interface VenueRentalTotals {
  coachCount: number;
  checkedInCount: number;
  checkedInMinutes: number;
  noShowCount: number;
  noShowMinutes: number;
}

/** 分鐘 → 小時（30 → 0.5、120 → 2、150 → 2.5） */
export function formatHours(minutes: number): string {
  return String(Number((minutes / 60).toFixed(2)));
}

/**
 * 以 coachId 分組並計算 checkedIn、noShow。
 * 時數以整數分鐘計算。尚未簽到、也尚未確定未到的紀錄不列入。
 * 排序：名稱、coachId；同名時 duplicateName 為 true（顯示時加上 #id）。
 */
export function summarizeVenueRentals(
  rows: VenueRentalRow[],
): VenueRentalCoachSummary[] {
  const byCoach = new Map<number, VenueRentalCoachSummary>();

  for (const row of rows) {
    let kind: VenueRentalItemKind | null = null;
    if (row.status === VenueRentalStatus.CheckedIn) {
      kind = "CheckedIn";
    } else if (row.isNoShow) {
      kind = "NoShow";
    }
    if (kind === null) continue;

    let summary = byCoach.get(row.coachId);
    if (!summary) {
      summary = {
        coachId: row.coachId,
        coachName: row.coachName,
        duplicateName: false,
        coachDeleted: Boolean(row.coachDeleted),
        checkedInCount: 0,
        checkedInMinutes: 0,
        noShowCount: 0,
        noShowMinutes: 0,
        items: [],
      };
      byCoach.set(row.coachId, summary);
    }

    const minutes = Math.round(Number(row.minutes));
    if (kind === "NoShow") {
      summary.noShowCount += 1;
      summary.noShowMinutes += minutes;
    } else {
      summary.checkedInCount += 1;
      summary.checkedInMinutes += minutes;
    }
    summary.items.push({ row, kind });
  }

  const result = [...byCoach.values()];
  for (const summary of result) {
    summary.items.sort(
      (a, b) => a.row.startAt.getTime() - b.row.startAt.getTime(),
    );
  }
  result.sort(
    (a, b) =>
      a.coachName.localeCompare(b.coachName, "zh-TW") || a.coachId - b.coachId,
  );

  const nameCount = new Map<string, number>();
  for (const s of result) {
    nameCount.set(s.coachName, (nameCount.get(s.coachName) ?? 0) + 1);
  }
  for (const s of result) {
    if ((nameCount.get(s.coachName) ?? 0) > 1) {
      s.duplicateName = true;
    }
  }
  return result;
}

export function totalsOf(
  summaries: VenueRentalCoachSummary[],
): VenueRentalTotals {
  return summaries.reduce<VenueRentalTotals>(
    (acc, s) => ({
      coachCount: acc.coachCount + 1,
      checkedInCount: acc.checkedInCount + s.checkedInCount,
      checkedInMinutes: acc.checkedInMinutes + s.checkedInMinutes,
      noShowCount: acc.noShowCount + s.noShowCount,
      noShowMinutes: acc.noShowMinutes + s.noShowMinutes,
    }),
    {
      coachCount: 0,
      checkedInCount: 0,
      checkedInMinutes: 0,
      noShowCount: 0,
      noShowMinutes: 0,
    },
  );
}
