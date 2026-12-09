import { parseCheckInPostback } from "./checkin-postback";

describe("parseCheckInPostback", () => {
  it("debut / otherDay 4 段", () => {
    expect(parseCheckInPostback("/debut/3/5")).toEqual({
      action: "debut",
      planId: 3,
      openingCourseId: 5,
    });
    expect(parseCheckInPostback("/otherDay/3/0")).toEqual({
      action: "otherDay",
      planId: 3,
      openingCourseId: 0,
    });
  });

  it("again 新格式 6 段與舊格式 4 段", () => {
    expect(parseCheckInPostback("/again/3/0/2/20261207")).toEqual({
      action: "again",
      planId: 3,
      openingCourseId: 0,
      expectedUsed: 2,
      date: "20261207",
    });
    expect(parseCheckInPostback("/again/3/7")).toEqual({
      action: "again",
      planId: 3,
      openingCourseId: 7,
      expectedUsed: null,
      date: null,
    });
  });

  it("舊版 3 段式按鈕：視為 openingCourseId = 0；again 3 段為舊格式", () => {
    expect(parseCheckInPostback("/debut/3")).toEqual({
      action: "debut",
      planId: 3,
      openingCourseId: 0,
    });
    expect(parseCheckInPostback("/otherDay/3")).toEqual({
      action: "otherDay",
      planId: 3,
      openingCourseId: 0,
    });
    expect(parseCheckInPostback("/again/3")).toEqual({
      action: "again",
      planId: 3,
      openingCourseId: 0,
      expectedUsed: null,
      date: null,
    });
  });

  it("邊界值 2147483647 可通過", () => {
    expect(parseCheckInPostback("/debut/2147483647/2147483647")).toEqual({
      action: "debut",
      planId: 2147483647,
      openingCourseId: 2147483647,
    });
  });

  it.each([
    "/debut/1.5/0",
    "/debut/1e2/0",
    "/debut/2147483648/0",
    "/debut/0/0",
    "/debut/-1/0",
    "/debut/01/0",
    "/debut//0",
    "/debut/3/",
    "/debut/3/0/9",
    "/debut/03",
    "/debut/2147483648",
    "/debut//",
    "/debut/",
    "/debut",
    "/again/03/0/2/20261207",
    "/again/3/0/02/20261207",
    "/again/3/0/2147483648/20261207",
    "/again/3/007",
    "/again/3/0/2/202612070",
    "/again/3/0/2/2026-12-0",
    "/again/3/0/2/abcdefgh",
    "/Debut/3/0",
    "/DEBUT/3/0",
    "/Again/3/0/2/20261207",
    "/otherday/3/0",
    "/debut/3/0/",
    "//debut/3/0",
    "/debut/3//0",
    "/again/3/0/2/20261207/",
    "/again//",
    "/again/3/0/",
    "/debut/3/abc",
    "/debut/3/00",
    "/again/3/0/0/20261207",
    "/again/3/0/1.5/20261207",
    "/again/3/0/2/2026120",
    "/again/3/0/2",
    "/again/3/0/2/20261207/9",
    "/unknown/3/0",
    "debut/3/0",
    "",
  ])("拒絕 %j", (data) => {
    expect(parseCheckInPostback(data)).toBeNull();
  });

  it("非字串回 null", () => {
    expect(parseCheckInPostback(undefined)).toBeNull();
    expect(parseCheckInPostback(123)).toBeNull();
  });
});
