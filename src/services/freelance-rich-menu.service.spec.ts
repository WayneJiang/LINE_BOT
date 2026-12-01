import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { FreelanceRichMenuService } from "./freelance-rich-menu.service";

const USER = `U${"a".repeat(32)}`;
const MENU = `richmenu-${"b".repeat(32)}`;
const TOKEN = "test-access-token";

describe("FreelanceRichMenuService", () => {
  let coachExists: jest.Mock;
  let traineeExists: jest.Mock;
  let freelanceExists: jest.Mock;
  let fetchMock: jest.Mock;
  let originalFetch: typeof fetch;
  let warn: jest.SpyInstance;

  const build = (env: Record<string, string> = {}) =>
    new FreelanceRichMenuService(
      new ConfigService({
        LINE_FREELANCE_RICH_MENU_ID: MENU,
        LINE_MESSAGE_CHANNEL_ACCESS_TOKEN: TOKEN,
        ...env,
      }),
      { exists: coachExists } as never,
      { exists: traineeExists } as never,
      { exists: freelanceExists } as never,
    );

  beforeEach(() => {
    coachExists = jest.fn().mockResolvedValue(false);
    traineeExists = jest.fn().mockResolvedValue(false);
    freelanceExists = jest.fn().mockResolvedValue(false);
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe("link", () => {
    it("沒有衝突時呼叫 LINE，並帶上 Bearer、timeout 與 redirect: error", async () => {
      await expect(build().link(USER)).resolves.toBe("ok");
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        `https://api.line.me/v2/bot/user/${USER}/richmenu/${MENU}`,
      );
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeDefined();
    });

    it.each([
      ["Coach", true, false],
      ["Trainee", false, true],
      ["兩者", true, true],
    ])("%s → skipped-conflict，不呼叫 fetch", async (_n, coach, trainee) => {
      coachExists.mockResolvedValue(coach);
      traineeExists.mockResolvedValue(trainee);
      await expect(build().link(USER)).resolves.toBe("skipped-conflict");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("已軟刪除的 Coach / Trainee 視為無衝突（查詢不含軟刪除資料）", async () => {
      await build().link(USER);
      expect(coachExists).toHaveBeenCalledWith({ where: { socialId: USER } });
      expect(traineeExists).toHaveBeenCalledWith({
        where: { socialId: USER },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each(["", "abc", "U123", `u${"a".repeat(32)}`, undefined, null])(
      "socialId 格式錯誤 → failed，不查詢也不呼叫 fetch：%p",
      async (id) => {
        await expect(build().link(id)).resolves.toBe("failed");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(coachExists).not.toHaveBeenCalled();
      },
    );

    it("richMenuId 格式不符或缺少 → failed，不呼叫 fetch", async () => {
      await expect(
        build({ LINE_FREELANCE_RICH_MENU_ID: "richmenu-xyz" }).link(USER),
      ).resolves.toBe("failed");
      await expect(
        build({ LINE_FREELANCE_RICH_MENU_ID: "" }).link(USER),
      ).resolves.toBe("failed");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("沒有 access token → failed", async () => {
      await expect(
        build({ LINE_MESSAGE_CHANNEL_ACCESS_TOKEN: "" }).link(USER),
      ).resolves.toBe("failed");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("HTTP 非 2xx、fetch 拋出例外、查詢失敗都回傳 failed，不拋出", async () => {
      fetchMock.mockResolvedValueOnce({ ok: false, status: 400 });
      await expect(build().link(USER)).resolves.toBe("failed");
      fetchMock.mockRejectedValueOnce(new Error("network"));
      await expect(build().link(USER)).resolves.toBe("failed");
      coachExists.mockRejectedValueOnce(new Error("db"));
      await expect(build().link(USER)).resolves.toBe("failed");
    });

    it("log 不包含 token、userId 或 richMenuId", async () => {
      fetchMock.mockRejectedValueOnce(new Error(`boom ${TOKEN}`));
      await build().link(USER);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(TOKEN);
      expect(logged).not.toContain(USER);
      expect(logged).not.toContain(MENU);
    });
  });

  describe("unlink", () => {
    it("沒有衝突時呼叫 DELETE", async () => {
      await expect(build().unlink(USER)).resolves.toBe("ok");
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`https://api.line.me/v2/bot/user/${USER}/richmenu`);
      expect(init.method).toBe("DELETE");
    });

    it.each([
      ["Coach", true, false],
      ["Trainee", false, true],
    ])("沒有選項：%s → skipped-conflict，不呼叫 fetch", async (_n, c, t) => {
      coachExists.mockResolvedValue(c);
      traineeExists.mockResolvedValue(t);
      await expect(build().unlink(USER)).resolves.toBe("skipped-conflict");
      await expect(build().unlink(USER, {})).resolves.toBe("skipped-conflict");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("allowTraineeConflict: true：Trainee → 實際呼叫 fetch", async () => {
      traineeExists.mockResolvedValue(true);
      await expect(
        build().unlink(USER, { allowTraineeConflict: true }),
      ).resolves.toBe("ok");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("allowTraineeConflict: true：Coach 仍為 skipped-conflict，不呼叫 fetch", async () => {
      coachExists.mockResolvedValue(true);
      traineeExists.mockResolvedValue(true);
      await expect(
        build().unlink(USER, { allowTraineeConflict: true }),
      ).resolves.toBe("skipped-conflict");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("allowTraineeConflict 只有嚴格等於 true 才生效", async () => {
      traineeExists.mockResolvedValue(true);
      await expect(
        build().unlink(USER, { allowTraineeConflict: 1 as unknown as true }),
      ).resolves.toBe("skipped-conflict");
    });

    it("有效的自由教練目前持有這個 socialId（已重新綁定）→ skipped-conflict，遲到的 unlink 不會移除新選單", async () => {
      freelanceExists.mockResolvedValue(true);
      await expect(
        build().unlink(USER, { allowTraineeConflict: true }),
      ).resolves.toBe("skipped-conflict");
      await expect(build().unlink(USER)).resolves.toBe("skipped-conflict");
      expect(fetchMock).not.toHaveBeenCalled();
      // 查詢不含已軟刪除的紀錄（repository 預設排除）
      expect(freelanceExists).toHaveBeenCalledWith({
        where: { socialId: USER },
      });
    });

    it("沒有有效的自由教練持有時才會呼叫 DELETE", async () => {
      await expect(build().unlink(USER)).resolves.toBe("ok");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("unlink：404（本來就沒有 link 選單）視為成功（冪等）；link 的 404 仍是失敗", async () => {
      fetchMock.mockResolvedValueOnce({ ok: false, status: 404 });
      await expect(build().unlink(USER)).resolves.toBe("ok");
      fetchMock.mockResolvedValueOnce({ ok: false, status: 404 });
      await expect(build().link(USER)).resolves.toBe("failed");
      fetchMock.mockResolvedValueOnce({ ok: false, status: 403 });
      await expect(build().unlink(USER)).resolves.toBe("failed");
    });

    it("格式錯誤 → failed；HTTP 失敗 → failed", async () => {
      await expect(build().unlink("bad")).resolves.toBe("failed");
      fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
      await expect(build().unlink(USER)).resolves.toBe("failed");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("onModuleInit：richMenuId 不合格時只警告類別", () => {
    build({ LINE_FREELANCE_RICH_MENU_ID: "nope" }).onModuleInit();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("nope");
    warn.mockClear();
    build().onModuleInit();
    expect(warn).not.toHaveBeenCalled();
  });

  describe("呼叫端檢查：只有 A4 可以傳入 allowTraineeConflict", () => {
    const srcDir = join(__dirname, "..");

    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? walk(join(dir, entry.name))
          : entry.name.endsWith(".ts")
            ? [join(dir, entry.name)]
            : [],
      );

    it("src/ 內只有 rich-menu service、coach service 與 spec 出現該選項", () => {
      const offenders = walk(srcDir).filter(
        (file) =>
          !/freelance-rich-menu\.service|freelance-coach\.service|\.spec\.ts$/.test(
            file,
          ) && readFileSync(file, "utf8").includes("allowTraineeConflict"),
      );
      expect(offenders).toEqual([]);
    });
  });
});
