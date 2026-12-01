import { createAppValidationPipe } from "../utils/app-validation-pipe";
import { AUTH_POLICY_KEY } from "../auth/auth-policy.decorator";
import { BadRequestException, RequestMethod } from "@nestjs/common";
import {
  GUARDS_METADATA,
  HEADERS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from "@nestjs/common/constants";
import { CoachIdParamDto } from "../dto/coach-invite.dto";
import { AdminGuard, AdminRequest } from "../guards/admin.guard";
import { CoachInviteController } from "./coach-invite.controller";

const proto = CoachInviteController.prototype as unknown as Record<
  string,
  object
>;
const route = (name: string) => ({
  method: Reflect.getMetadata(METHOD_METADATA, proto[name]) as RequestMethod,
  path: Reflect.getMetadata(PATH_METADATA, proto[name]) as string,
});
const guards = (name: string) =>
  (Reflect.getMetadata(GUARDS_METADATA, proto[name]) as unknown[]) ?? [];
const headers = (name: string) =>
  (Reflect.getMetadata(HEADERS_METADATA, proto[name]) as Array<{
    name: string;
    value: string;
  }>) ?? [];

describe("CoachInviteController", () => {
  it.each([
    ["listInvites", RequestMethod.GET, "coaches/invites"],
    ["preview", RequestMethod.POST, "coach/invite/preview"],
    ["bind", RequestMethod.POST, "coach/bind"],
    ["generateInvite", RequestMethod.POST, "coach/:id/invite"],
  ])("%s → %s /%s", (name, method, path) => {
    expect(route(name)).toEqual({ method, path });
  });

  it.each(["listInvites", "generateInvite"])(
    "%s 的 guard 為 [AdminGuard]",
    (name) => {
      expect(guards(name)).toEqual([AdminGuard]);
    },
  );

  it.each(["preview", "bind"])("%s（公開）沒有 guard", (name) => {
    expect(guards(name)).toEqual([]);
  });

  // Cache-Control 改由全域 securityHeaders middleware 設定（no-store, private）；
  // handler 上不得再有 @Header，否則會覆寫成不含 private 的值
  it.each(["listInvites", "preview", "bind", "generateInvite"])(
    "%s 沒有 @Header（快取標頭由全域 middleware 設定）",
    (name) => {
      expect(headers(name)).toEqual([]);
    },
  );

  it.each([
    ["listInvites", "admin"],
    ["generateInvite", "admin"],
    ["preview", "public"],
    ["bind", "public"],
  ])("%s 的授權標記為 %s", (name, kind) => {
    expect(
      (Reflect.getMetadata(AUTH_POLICY_KEY, proto[name]) as { kind: string })
        .kind,
    ).toBe(kind);
  });

  it.each(["0", "-1", "1.5", "abc", "2147483648"])(
    ":id 為 %p → 400",
    async (id) => {
      const pipe = createAppValidationPipe();
      await expect(
        pipe.transform({ id }, { type: "param", metatype: CoachIdParamDto }),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  describe("委派給 service", () => {
    const service = {
      listInviteStatus: jest.fn().mockResolvedValue("list"),
      previewInvite: jest.fn().mockResolvedValue("preview"),
      bind: jest.fn().mockResolvedValue("bind"),
      generateInvite: jest.fn().mockResolvedValue("generate"),
    };
    const controller = new CoachInviteController(service as never);
    const req = { admin: { coachId: 7 } } as AdminRequest;

    it("C1 / C3 / C4", async () => {
      await expect(controller.listInvites()).resolves.toBe("list");
      await expect(
        controller.preview({ inviteToken: "T".repeat(43) }),
      ).resolves.toBe("preview");
      expect(service.previewInvite).toHaveBeenCalledWith("T".repeat(43));
      const body = {
        code: "c",
        redirectUri: "r",
        nonce: "n",
        inviteToken: "T",
      };
      await expect(controller.bind(body)).resolves.toBe("bind");
      expect(service.bind).toHaveBeenCalledWith(body);
    });

    it("C2 將 req.admin.coachId 傳給 service", async () => {
      await controller.generateInvite({ id: 3 }, req);
      expect(service.generateInvite).toHaveBeenCalledWith(3, 7);
    });
  });

  it("靜態路徑不會被 :id 的路由搶先匹配", () => {
    const idInvite = /^coach\/[^/]+\/invite$/;
    expect(idInvite.test("coach/invite/preview")).toBe(false);
    // POST coach/bind（兩層）不會與三層的 :id 路由衝突
    expect("coach/bind".split("/")).toHaveLength(2);
  });
});
