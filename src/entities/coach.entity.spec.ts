import { getMetadataArgsStorage } from "typeorm";
import { Coach } from "./coach.entity";

describe("Coach entity metadata", () => {
  const storage = getMetadataArgsStorage();
  const column = (name: string) =>
    storage.columns.find((c) => c.target === Coach && c.propertyName === name);

  it("inviteToken：char(64)、nullable、select: false", () => {
    const col = column("inviteToken");
    expect(col?.options).toMatchObject({
      type: "char",
      length: 64,
      nullable: true,
      select: false,
    });
  });

  it("socialId 的 default 為空字串（不再是寫死的 LINE userId）", () => {
    expect(column("socialId")?.options.default).toBe("");
  });

  it("索引：UQ_Coach_inviteToken 與 UQ_Coach_socialId_active", () => {
    const indices = storage.indices.filter((i) => i.target === Coach);
    const token = indices.find((i) => i.name === "UQ_Coach_inviteToken");
    expect(token).toMatchObject({
      unique: true,
      where: `"inviteToken" IS NOT NULL`,
    });
    const social = indices.find((i) => i.name === "UQ_Coach_socialId_active");
    expect(social).toMatchObject({
      unique: true,
      where: `"socialId" <> '' AND "deletedDate" IS NULL`,
    });
  });
});
