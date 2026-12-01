import { Logger } from "@nestjs/common";
import { registerSrcAlias } from "../../test/src-alias";

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LineController } = require("./line.controller") as {
  LineController: typeof import("./line.controller").LineController;
};

const text = (value: string) => ({
  type: "message",
  message: { type: "text", text: value },
});
const postback = (data: string) => ({ type: "postback", postback: { data } });

describe("LineController.handleWebhook", () => {
  let lineService: {
    handleTextMessage: jest.Mock;
    handlePostBack: jest.Mock;
    handleMenuPostback: jest.Mock;
  };
  let freelance: {
    handleText: jest.Mock;
    handlePostback: jest.Mock;
    handleFollow: jest.Mock;
  };
  let controller: InstanceType<typeof LineController>;
  let error: jest.SpyInstance;

  beforeEach(() => {
    lineService = {
      handleTextMessage: jest.fn().mockResolvedValue(undefined),
      handlePostBack: jest.fn().mockResolvedValue(undefined),
      handleMenuPostback: jest.fn().mockResolvedValue(undefined),
    };
    freelance = {
      handleText: jest.fn().mockResolvedValue(undefined),
      handlePostback: jest.fn().mockResolvedValue(undefined),
      handleFollow: jest.fn().mockResolvedValue(undefined),
    };
    controller = new LineController(lineService as never, freelance as never);
    error = jest
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const send = (events: unknown[]) =>
    controller.handleWebhook({ events } as never);

  it.each(["預約場租", "場租簽到", "場租"])(
    "文字指令「%s」交給自由教練場租，不進入 handleTextMessage",
    async (command) => {
      await send([text(command)]);
      expect(freelance.handleText).toHaveBeenCalledTimes(1);
      expect(lineService.handleTextMessage).not.toHaveBeenCalled();
    },
  );

  it.each(["訓練簽到", "產生報表", "管理頁面", "個人資訊", "constructor", ""])(
    "其他文字「%s」照舊交給 LineService",
    async (other) => {
      await send([text(other)]);
      expect(lineService.handleTextMessage).toHaveBeenCalledTimes(1);
      expect(freelance.handleText).not.toHaveBeenCalled();
    },
  );

  it("fcr: 開頭的 postback 交給自由教練場租；既有的 postback 照舊", async () => {
    await send([
      postback("fcr:rsv"),
      postback("/debut/1/0"),
      postback("/again/3"),
    ]);
    expect(freelance.handlePostback).toHaveBeenCalledTimes(1);
    expect(lineService.handlePostBack).toHaveBeenCalledTimes(2);
  });

  it.each(["menu:checkin", "menu:profile", "menu:admin", "menu:report"])(
    "%s 交給 handleMenuPostback，不進入 handlePostBack",
    async (data) => {
      await send([postback(data)]);
      expect(lineService.handleMenuPostback).toHaveBeenCalledTimes(1);
      expect(lineService.handlePostBack).not.toHaveBeenCalled();
      expect(freelance.handlePostback).not.toHaveBeenCalled();
    },
  );

  it.each(["menu:unknown", "menu:"])(
    "未知的 %s 仍交給 handleMenuPostback，不進入 handlePostBack",
    async (data) => {
      await send([postback(data)]);
      expect(lineService.handleMenuPostback).toHaveBeenCalledTimes(1);
      expect(lineService.handlePostBack).not.toHaveBeenCalled();
    },
  );

  it("MENU:checkin（大小寫不同）與 data 為 undefined 維持舊路徑", async () => {
    await send([postback("MENU:checkin"), { type: "postback", postback: {} }]);
    expect(lineService.handlePostBack).toHaveBeenCalledTimes(2);
    expect(lineService.handleMenuPostback).not.toHaveBeenCalled();
  });

  it("handleMenuPostback 收到的是原 event", async () => {
    const event = postback("menu:report");
    await send([event]);
    expect(lineService.handleMenuPostback).toHaveBeenCalledWith(event);
  });

  it("沒有 postback 物件的 postback 事件不進 handleMenuPostback", async () => {
    await send([{ type: "postback" }]);
    expect(lineService.handleMenuPostback).not.toHaveBeenCalled();
  });

  it("fcr:menu:checkin 走自由教練", async () => {
    await send([postback("fcr:menu:checkin")]);
    expect(freelance.handlePostback).toHaveBeenCalledTimes(1);
    expect(lineService.handleMenuPostback).not.toHaveBeenCalled();
  });

  it.each(["menu:fcr:rsv", "menu:/debut/1/0"])(
    "%s 走 handleMenuPostback",
    async (data) => {
      await send([postback(data)]);
      expect(lineService.handleMenuPostback).toHaveBeenCalledTimes(1);
      expect(freelance.handlePostback).not.toHaveBeenCalled();
      expect(lineService.handlePostBack).not.toHaveBeenCalled();
    },
  );

  it("文字指令不進入 handleMenuPostback", async () => {
    await send([text("產生報表"), text("訓練簽到")]);
    expect(lineService.handleTextMessage).toHaveBeenCalledTimes(2);
    expect(lineService.handleMenuPostback).not.toHaveBeenCalled();
  });

  it("混合批次各自分派；handleMenuPostback 拋錯不影響其他 event", async () => {
    lineService.handleMenuPostback.mockRejectedValueOnce(
      Object.assign(new Error("secret-detail"), { code: "XX000" }),
    );
    await send([postback("menu:report"), text("場租"), postback("/debut/1/0")]);
    expect(lineService.handleMenuPostback).toHaveBeenCalledTimes(1);
    expect(freelance.handleText).toHaveBeenCalledTimes(1);
    expect(lineService.handlePostBack).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain("secret-detail");
    expect(logged).toContain("XX000");
  });

  it("follow 事件交給自由教練場租的補 link 流程", async () => {
    await send([{ type: "follow" }]);
    expect(freelance.handleFollow).toHaveBeenCalledTimes(1);
    expect(lineService.handleTextMessage).not.toHaveBeenCalled();
  });

  it("其他事件類型不處理", async () => {
    await send([
      { type: "unfollow" },
      { type: "message", message: { type: "image" } },
    ]);
    expect(freelance.handleFollow).not.toHaveBeenCalled();
    expect(lineService.handleTextMessage).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    null,
    {},
    { events: null },
    { events: "x" },
    { events: {} },
  ])("body 不合法時不 throw：%p", async (body) => {
    await expect(
      controller.handleWebhook(body as never),
    ).resolves.toBeUndefined();
  });

  it("events 內有 null 或格式不符的項目時不 throw，其餘 event 照常處理", async () => {
    await expect(
      send([null, undefined, 123, text("場租簽到")]),
    ).resolves.toBeUndefined();
    expect(freelance.handleText).toHaveBeenCalledTimes(1);
  });

  it("單一 event 失敗不影響其他 event，log 只含分類代碼", async () => {
    lineService.handleTextMessage.mockRejectedValueOnce(
      Object.assign(new Error("secret-detail"), { code: "XX000" }),
    );
    await send([text("訓練簽到"), text("場租"), postback("/debut/1/0")]);
    expect(freelance.handleText).toHaveBeenCalledTimes(1);
    expect(lineService.handlePostBack).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain("secret-detail");
    expect(logged).toContain("XX000");
  });
});
