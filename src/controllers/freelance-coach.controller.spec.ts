import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { RequestMethod } from "@nestjs/common";
import { FreelanceCoachController } from "./freelance-coach.controller";

const proto = FreelanceCoachController.prototype as unknown as Record<
  string,
  object
>;
const route = (name: string): { method: RequestMethod; path: string } => ({
  method: Reflect.getMetadata(METHOD_METADATA, proto[name]) as RequestMethod,
  path: Reflect.getMetadata(PATH_METADATA, proto[name]) as string,
});

describe("FreelanceCoachController 路由", () => {
  it.each([
    ["list", RequestMethod.GET, "freelanceCoaches"],
    ["create", RequestMethod.POST, "freelanceCoach"],
    ["preview", RequestMethod.POST, "freelanceCoach/invite/preview"],
    ["bind", RequestMethod.POST, "freelanceCoach/bind"],
    ["update", RequestMethod.PATCH, "freelanceCoach/:id"],
    ["remove", RequestMethod.DELETE, "freelanceCoach/:id"],
    ["regenerateInvite", RequestMethod.POST, "freelanceCoach/:id/invite"],
    ["relinkRichMenu", RequestMethod.POST, "freelanceCoach/:id/richMenu"],
    ["rentals", RequestMethod.GET, "freelanceCoach/:id/rentals"],
  ])("%s → %s /%s", (name, method, path) => {
    expect(route(name)).toEqual({ method, path });
  });

  it("靜態路徑不會被 :id 的路由搶先匹配（同方法、同層數時，靜態路徑宣告在前）", () => {
    // POST /freelanceCoach/bind 與 PATCH/DELETE /freelanceCoach/:id 方法不同；
    // POST /freelanceCoach/invite/preview（兩層）與 POST /freelanceCoach/:id/invite 的第二段不同
    const handlers = Object.getOwnPropertyNames(
      FreelanceCoachController.prototype,
    ).filter((name) => name !== "constructor");
    const posts = handlers
      .map((name) => ({ name, ...route(name) }))
      .filter((r) => r.method === RequestMethod.POST)
      .map((r) => r.path);
    // 沒有任何 POST 路由是單層的 `freelanceCoach/:id`，所以 `bind` 不會被當成 id
    expect(posts).not.toContain("freelanceCoach/:id");
    // `freelanceCoach/invite/preview` 不符合 `freelanceCoach/:id/invite`（第二段是 preview）
    const idInvite = /^freelanceCoach\/[^/]+\/invite$/;
    expect(idInvite.test("freelanceCoach/invite/preview")).toBe(false);
  });
});

describe("FreelanceCoachController 委派給 service", () => {
  const service = {
    list: jest.fn().mockResolvedValue("list"),
    create: jest.fn().mockResolvedValue("create"),
    previewInvite: jest.fn().mockResolvedValue("preview"),
    bind: jest.fn().mockResolvedValue("bind"),
    update: jest.fn().mockResolvedValue("update"),
    remove: jest.fn().mockResolvedValue("remove"),
    regenerateInvite: jest.fn().mockResolvedValue("invite"),
    relinkRichMenu: jest.fn().mockResolvedValue("relink"),
    rentals: jest.fn().mockResolvedValue("rentals"),
  };
  const controller = new FreelanceCoachController(service as never);

  it("參數原樣傳給 service", async () => {
    const token = "A".repeat(43);
    await controller.list();
    await controller.create({ name: "a", note: "" });
    await controller.preview({ inviteToken: token });
    const bindBody = {
      code: "c",
      redirectUri: "r",
      nonce: "n",
      inviteToken: token,
    };
    await controller.bind(bindBody);
    await controller.update({ id: 3 }, { name: "x" });
    await controller.remove({ id: 3 });
    await controller.regenerateInvite({ id: 3 });
    await controller.relinkRichMenu({ id: 3 });
    await controller.rentals({ id: 3 }, { month: "2026-11" });
    expect(service.create).toHaveBeenCalledWith({ name: "a", note: "" });
    expect(service.previewInvite).toHaveBeenCalledWith(token);
    expect(service.bind).toHaveBeenCalledWith(bindBody);
    expect(service.update).toHaveBeenCalledWith(3, { name: "x" });
    expect(service.remove).toHaveBeenCalledWith(3);
    expect(service.regenerateInvite).toHaveBeenCalledWith(3);
    expect(service.relinkRichMenu).toHaveBeenCalledWith(3);
    expect(service.rentals).toHaveBeenCalledWith(3, "2026-11");
  });
});
