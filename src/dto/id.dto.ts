import { IsDbId } from "./id-validators";

/** 路徑參數 :id；必須是 1–2147483647 的整數 */
export class IdDto {
  @IsDbId()
  id: number;
}
