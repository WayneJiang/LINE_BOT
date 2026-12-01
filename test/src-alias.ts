/**
 * 部分既有檔案以 `src/...` 匯入（tsconfig 的 baseUrl），jest 預設無法解析。
 * 在載入這些檔案之前呼叫 registerSrcAlias()，把 `src/<dir>/<file>` 對應到實際檔案。
 * 注意：必須在 require 受測模組之前呼叫（import 會被提升，請改用 require）。
 */
import * as fs from "fs";
import * as path from "path";

const SRC_ROOT = path.resolve(__dirname, "..", "src");
const ALIAS_DIRS = ["dto", "entities", "enums", "services"];

export function registerSrcAlias(): void {
  for (const dir of ALIAS_DIRS) {
    for (const file of fs.readdirSync(path.join(SRC_ROOT, dir))) {
      if (!file.endsWith(".ts") || file.endsWith(".spec.ts")) continue;
      const name = file.slice(0, -".ts".length);
      const actual = path.join(SRC_ROOT, dir, name);
      jest.doMock(
        `src/${dir}/${name}`,
        () => jest.requireActual<unknown>(actual),
        {
          virtual: true,
        },
      );
    }
  }
}
