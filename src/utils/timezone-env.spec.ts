describe("jest 時區環境（S0）", () => {
  it("Node 程序的時區 offset 為 0", () => {
    expect(new Date().getTimezoneOffset()).toBe(0);
  });

  it("Intl 解析出的時區為 UTC", () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toMatch(
      /^(UTC|Etc\/UTC|GMT|Etc\/GMT)$/,
    );
  });

  it("本地時間與 UTC 時間一致", () => {
    const d = new Date("2026-11-26T06:30:00.000Z");
    expect(d.getHours()).toBe(6);
    expect(d.getMinutes()).toBe(30);
  });
});
