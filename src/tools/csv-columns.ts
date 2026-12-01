/** 匯出時不得寫入檔案的敏感欄位（邀請 token 的 hash 等同於可驗證的憑證） */
export const EXCLUDED_CSV_COLUMNS: readonly string[] = ["inviteToken"];

/** 取得要匯出的欄位名稱（依第一列的順序，排除敏感欄位） */
export function exportColumns(row: Record<string, unknown>): string[] {
  return Object.keys(row).filter((col) => !EXCLUDED_CSV_COLUMNS.includes(col));
}
