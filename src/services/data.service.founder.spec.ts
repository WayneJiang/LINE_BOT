import { registerSrcAlias } from "../../test/src-alias";
import { CoachType } from "../enums/enum-constant";

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DataService } = require("./data.service") as {
  DataService: typeof import("./data.service").DataService;
};

const ID = "U" + "d".repeat(32);

describe("DataService.isActiveFounder", () => {
  let exists: jest.Mock;
  let service: InstanceType<typeof DataService>;

  beforeEach(() => {
    exists = jest.fn();
    service = new DataService(
      null,
      { exists } as never,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
  });

  it("查詢條件為 socialId 加 Founder（軟刪除由 TypeORM 預設排除）", async () => {
    exists.mockResolvedValue(true);
    await expect(service.isActiveFounder(ID)).resolves.toBe(true);
    expect(exists).toHaveBeenCalledWith({
      where: { socialId: ID, coachType: CoachType.Founder },
    });
  });

  it("查不到時回傳 false", async () => {
    exists.mockResolvedValue(false);
    await expect(service.isActiveFounder(ID)).resolves.toBe(false);
  });

  it.each([
    undefined,
    null,
    "",
    " ",
    "U123",
    "U" + "D".repeat(32),
    ID + " ",
    123 as unknown as string,
  ])("格式不符（%p）→ false，且不查 DB", async (id) => {
    await expect(service.isActiveFounder(id)).resolves.toBe(false);
    expect(exists).not.toHaveBeenCalled();
  });
});
