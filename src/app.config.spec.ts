import { Controller, Post, Req } from "@nestjs/common";
import { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types";
import {
  JSON_BODY_LIMIT,
  configureApp,
  configureBodyParser,
} from "./app.config";

@Controller()
class EchoController {
  @Post("echo")
  echo(@Req() req: { rawBody?: Buffer }) {
    return { raw: req.rawBody ? req.rawBody.length : -1 };
  }
}

describe("configureBodyParser", () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [EchoController],
    }).compile();
    // 與 main.ts 相同：rawBody: true，先 configureApp 再 configureBodyParser
    app = moduleRef.createNestApplication<NestExpressApplication>({
      rawBody: true,
    });
    configureApp(app);
    configureBodyParser(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => app.getHttpServer() as App;

  it("上限是 100kb", () => {
    expect(JSON_BODY_LIMIT).toBe("100kb");
  });

  it("小於上限的 JSON body 通過，且 rawBody 仍然可用", async () => {
    const payload = JSON.stringify({ a: "x".repeat(1000) });
    const res = await request(server())
      .post("/echo")
      .set("Content-Type", "application/json")
      .send(payload);
    expect(res.status).toBe(201);
    expect((res.body as { raw: number }).raw).toBe(Buffer.byteLength(payload));
  });

  it("超過 100kb 的 JSON body → 413", async () => {
    const res = await request(server())
      .post("/echo")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ a: "x".repeat(101 * 1024) }));
    expect(res.status).toBe(413);
  });

  it("剛好在上限內（約 99kb）仍然通過", async () => {
    const res = await request(server())
      .post("/echo")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ a: "x".repeat(99 * 1024) }));
    expect(res.status).toBe(201);
  });

  const expectSafeHeaders = (res: request.Response) => {
    expect(res.headers["cache-control"]).toBe("no-store, private");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
  };

  it("超過 100kb → 413：經過 exception filter（格式一致）並帶安全標頭", async () => {
    const res = await request(server())
      .post("/echo")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ a: "x".repeat(101 * 1024) }));
    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      statusCode: 413,
      message: "Payload Too Large",
    });
    expectSafeHeaders(res);
  });

  it("格式錯誤的 JSON → 400：固定訊息、不含請求內容，並帶安全標頭", async () => {
    const res = await request(server())
      .post("/echo")
      .set("Content-Type", "application/json")
      .send('{"a": oops');
    expect(res.status).toBe(400);
    // 固定訊息：不回傳 JSON.parse 的原始訊息（會帶出請求內容的片段）
    expect(res.body).toEqual({ statusCode: 400, message: "Bad Request" });
    expect(JSON.stringify(res.body)).not.toContain("oops");
    expectSafeHeaders(res);
  });
});
