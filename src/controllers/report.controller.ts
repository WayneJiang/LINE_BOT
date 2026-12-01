import {
  Controller,
  Get,
  InternalServerErrorException,
  Logger,
} from "@nestjs/common";
import { AuthPolicy } from "../auth/auth-policy.decorator";
import { list } from "@vercel/blob";
import { BLOB_LIST_MAX_PAGES } from "../utils/blob-list";

export interface ReportFile {
  url: string;
  pathname: string;
  displayName: string;
  size: number;
  uploadedAt: string;
}

/** 隨機後綴（addRandomSuffix）檔名 → 顯示原本的 `<月份>_<名稱>.pdf` */
const REPORT_NAME =
  /^(\d{4}-\d{2}_(個人計畫簽到統計|團體課程簽到統計|自由教練場租統計))(-[A-Za-z0-9]+)?\.pdf$/;

export const toDisplayName = (pathname: string): string => {
  const match = REPORT_NAME.exec(pathname);
  return match ? `${match[1]}.pdf` : pathname;
};

@Controller()
export class ReportController {
  private readonly logger = new Logger(ReportController.name);

  @Get("reports")
  @AuthPolicy.admin()
  async getReports(): Promise<ReportFile[]> {
    try {
      const files: ReportFile[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (let page = 0; page < BLOB_LIST_MAX_PAGES; page++) {
        const result = await list({ cursor, limit: 1000 });
        for (const blob of result.blobs) {
          if (!blob.pathname.endsWith(".pdf")) continue;
          files.push({
            url: blob.url,
            pathname: blob.pathname,
            displayName: toDisplayName(blob.pathname),
            size: blob.size,
            uploadedAt: new Date(blob.uploadedAt).toISOString(),
          });
        }
        if (!result.hasMore || !result.cursor || seen.has(result.cursor)) break;
        seen.add(result.cursor);
        cursor = result.cursor;
      }
      return files.sort(
        (a, b) =>
          new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime(),
      );
    } catch {
      // 不輸出原始錯誤物件
      this.logger.error("report:list failed");
      throw new InternalServerErrorException("伺服器發生錯誤，請稍後再試");
    }
  }
}
