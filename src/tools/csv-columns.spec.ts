import { exportColumns } from "./csv-columns";

describe("exportColumns", () => {
  it("排除 inviteToken，其他欄位與順序保留", () => {
    expect(
      exportColumns({ id: 1, name: "A", inviteToken: "h", socialId: "U1" }),
    ).toEqual(["id", "name", "socialId"]);
  });

  it("沒有 inviteToken 的資料表不受影響", () => {
    expect(exportColumns({ id: 1, name: "A" })).toEqual(["id", "name"]);
  });

  it("只比對完整欄位名稱", () => {
    expect(exportColumns({ inviteTokenNote: 1, inviteToken: 2 })).toEqual([
      "inviteTokenNote",
    ]);
  });
});
