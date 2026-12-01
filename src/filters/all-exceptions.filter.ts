import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { STATUS_CODES } from "http";
import { dbErrorInfo } from "../utils/db-error";

const SAFE_NAME = /^[A-Za-z0-9_]{1,64}$/;
const SAFE_ROUTE = /^[A-Za-z0-9_\-/:.]{1,128}$/;

/**
 * body-parser 等 Express 中介層丟出的 http-error（不是 HttpException）。
 * 只認 http-errors 的特徵：expose === true、type 為字串、status 與 statusCode 一致且為 4xx。
 * 其他帶 4xx status 的例外（@line/bot-sdk 的 HTTPFetchError、@vercel/blob 等上游 SDK）
 * 一律當作 500，避免把上游錯誤誤報成用戶端錯誤。
 */
function clientErrorStatus(exception: unknown): number | null {
  if (typeof exception !== "object" || exception === null) return null;
  const e = exception as {
    status?: unknown;
    statusCode?: unknown;
    expose?: unknown;
    type?: unknown;
  };
  if (e.expose !== true || typeof e.type !== "string") return null;
  if (e.status !== e.statusCode) return null;
  const status = e.status;
  return typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 400 &&
    status < 500
    ? status
    : null;
}

/**
 * 全域 exception filter：
 * - HttpException：維持 Nest 預設的回應格式；
 * - 其他例外（例如 QueryFailedError）：log 只記錄類別資訊（錯誤名稱、SQLSTATE、constraint 名稱），
 *   不含 parameters、查詢字串或 message 原文；回應固定為 { statusCode: 500, message: "Internal server error" }。
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger("ExceptionFilter");

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    if (response.headersSent) {
      // 已經開始回應：不能再改狀態碼。非 HttpException 且非用戶端錯誤的例外仍要留下脫敏 log，
      // 再確保連線有結束，避免請求懸著
      if (
        !(exception instanceof HttpException) &&
        clientErrorStatus(exception) === null
      ) {
        this.logUnhandled(exception, http, true);
      }
      if (!response.writableEnded) response.end();
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      response
        .status(status)
        .json(
          typeof body === "string"
            ? { statusCode: status, message: body }
            : body,
        );
      return;
    }

    const clientStatus = clientErrorStatus(exception);
    if (clientStatus !== null) {
      response.status(clientStatus).json({
        statusCode: clientStatus,
        message: STATUS_CODES[clientStatus] ?? "Bad Request",
      });
      return;
    }

    this.logUnhandled(exception, http);
    response
      .status(500)
      .json({ statusCode: 500, message: "Internal server error" });
  }

  /** 脫敏的 unhandled log：只記錯誤類別、method、路由樣板與 DB 錯誤的類別資訊 */
  private logUnhandled(
    exception: unknown,
    http: ReturnType<ArgumentsHost["switchToHttp"]>,
    headersSent?: boolean,
  ): void {
    const rawName = (exception as { name?: unknown } | null)?.name;
    const name =
      typeof rawName === "string" && SAFE_NAME.test(rawName)
        ? rawName
        : "UnknownError";
    // 只記 method 與路由樣板（例如 /trainees/:id），不記 req.url（可能含個資）
    const req = http.getRequest<Request>();
    const routePath = (req?.route as { path?: unknown } | undefined)?.path;
    const route =
      typeof routePath === "string" && SAFE_ROUTE.test(routePath)
        ? routePath
        : undefined;
    const method =
      typeof req?.method === "string" && SAFE_NAME.test(req.method)
        ? req.method
        : undefined;
    this.logger.error(
      `unhandled ${JSON.stringify({ name, method, route, ...(headersSent && { headersSent: true }), ...dbErrorInfo(exception) })}`,
    );
  }
}
