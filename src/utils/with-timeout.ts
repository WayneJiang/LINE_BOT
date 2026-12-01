/** 作業超過時限；訊息固定，不帶任何原始內容 */
export class ReportTimeoutError extends Error {
  constructor() {
    super("report timeout");
    this.name = "ReportTimeoutError";
  }
}

/**
 * 以 Promise.race 加上硬性逾時。逾時丟出 ReportTimeoutError，並在 finally 清除計時器。
 * 限制：原本的工作無法取消，逾時後仍會在背景執行到結束（其結果與錯誤會被忽略）。
 */
export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReportTimeoutError()), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
