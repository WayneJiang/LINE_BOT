import { Logger } from "@nestjs/common";
import type { messagingApi } from "@line/bot-sdk";
import {
  CAROUSEL_MAX_BUBBLES,
  FLEX_BUBBLE_MAX_BYTES,
  FLEX_CAROUSEL_MAX_BYTES,
  type FlexLine,
  cardBubble,
  carouselMessage,
  flexBytes,
  flexMessage,
} from "./line-flex";

type Message = messagingApi.Message;
type FlexBubble = messagingApi.FlexBubble;

/** 計畫沒有指定教練時顯示的文字 */
export const COACH_FALLBACK = "未指定";

const ALT_TRAINING_CHECKIN = "訓練簽到";

/** 一次 reply 最多 5 則訊息（LINE 限制） */
export const CHECKIN_MAX_MESSAGES = 5;

const logger = new Logger("line-flex");

/** 訓練簽到 carousel 中的單張計畫卡 */
export function trainingPlanBubble(p: {
  title: string;
  coach: string | null | undefined;
  remainingQuota: number | string;
  postbackData: string;
}): FlexBubble {
  return cardBubble(
    p.title,
    [
      `教練：${p.coach?.trim() || COACH_FALLBACK}`,
      `剩餘：${p.remainingQuota} 堂`,
    ],
    [
      {
        role: "primary",
        action: {
          type: "postback",
          label: "訓練簽到",
          data: p.postbackData,
        },
      },
    ],
  );
}

/**
 * 「還有 N 個訓練計畫未顯示」提示卡：純文字，沒有按鈕也沒有網址。
 * capped 為真時代表實際數量至少為 N，文案改為「至少」。
 */
export function moreTrainingPlansBubble(
  remaining: number,
  capped: boolean,
): FlexBubble {
  const n = capped ? Math.max(remaining, 1) : remaining;
  return cardBubble(
    "尚有訓練計畫未顯示",
    [`還有${capped ? "至少 " : " "}${n} 個訓練計畫未顯示，請洽教練協助簽到`],
    [],
  );
}

/**
 * 訓練簽到的回覆訊息：依 12 張／50KB 分成最多 5 則 carousel。
 * 放不下的計畫卡以提示卡告知（提示卡放在最後一則的最後，本身不計入 N）。
 * 前置條件：bubbles.length >= 1（沒有任何計畫時由呼叫端回 noTrainingPlanMessage）。
 *
 * @param capped 查詢已取滿上限，實際數量至少是傳入的張數
 */
export function trainingPlanMessages(
  bubbles: FlexBubble[],
  capped: boolean,
): Message[] {
  if (bubbles.length < 1) {
    throw new RangeError("trainingPlanMessages requires at least 1 bubble");
  }
  const carouselBytes = (contents: FlexBubble[]): number =>
    flexBytes({ type: "carousel", contents });

  // 1. 過濾：單張超過 30KB 的不放入
  let remaining = 0;
  const kept: FlexBubble[] = [];
  for (const bubble of bubbles) {
    if (flexBytes(bubble) > FLEX_BUBBLE_MAX_BYTES) remaining += 1;
    else kept.push(bubble);
  }
  if (remaining > 0) {
    logger.warn(`line-flex:bubble-oversize count=${remaining}`);
  }

  // 2. 試裝：超過 12 張或 50KB 就開新的一則；已有 5 則且放不下時，其餘計入 remaining
  const groups: FlexBubble[][] = [];
  for (let i = 0; i < kept.length; i++) {
    const current = groups[groups.length - 1];
    if (
      current &&
      current.length < CAROUSEL_MAX_BUBBLES &&
      carouselBytes([...current, kept[i]]) <= FLEX_CAROUSEL_MAX_BYTES
    ) {
      current.push(kept[i]);
    } else if (groups.length < CHECKIN_MAX_MESSAGES) {
      groups.push([kept[i]]);
    } else {
      remaining += kept.length - i;
      break;
    }
  }

  // 3.～5. 補提示卡：放不下就彈出最後一張計畫卡（每彈出一張 remaining += 1）並重建提示卡
  if (remaining > 0 || capped) {
    for (;;) {
      const notice = moreTrainingPlansBubble(remaining, capped);
      const last = groups[groups.length - 1];
      if (!last) {
        // 全部被跳過：只回單張提示卡
        groups.push([notice]);
        break;
      }
      if (
        last.length < CAROUSEL_MAX_BUBBLES &&
        carouselBytes([...last, notice]) <= FLEX_CAROUSEL_MAX_BYTES
      ) {
        last.push(notice);
        break;
      }
      if (
        last.length >= CAROUSEL_MAX_BUBBLES &&
        groups.length < CHECKIN_MAX_MESSAGES
      ) {
        groups.push([notice]);
        break;
      }
      last.pop();
      remaining += 1;
    }
  }

  // 6. altText：1 則為「訓練簽到」，多則附上第幾則
  return groups.map((contents, index) =>
    carouselMessage(
      groups.length === 1
        ? ALT_TRAINING_CHECKIN
        : `${ALT_TRAINING_CHECKIN}（第 ${index + 1} 則／共 ${groups.length} 則）`,
      contents,
    ),
  );
}

export function noTrainingPlanMessage(): Message {
  return flexMessage(
    ALT_TRAINING_CHECKIN,
    cardBubble(
      "查無訓練計畫",
      [
        "您這個時段沒有任何訓練計畫",
        { text: "可洽詢教練安排其他訓練計畫", tone: "muted" },
      ],
      [],
    ),
  );
}

export function noProfileMessage(uri: string): Message {
  return flexMessage(
    ALT_TRAINING_CHECKIN,
    cardBubble(
      "沒有您的資料",
      ["請點擊下方開始建立您的個人資料"],
      [{ role: "primary", action: { type: "uri", label: "開啟", uri } }],
    ),
  );
}

export function openPageMessage(
  kind: "個人資訊" | "管理頁面",
  uri: string,
): Message {
  return flexMessage(
    kind,
    cardBubble(
      kind,
      ["點選下方「開啟」進入頁面"],
      [{ role: "primary", action: { type: "uri", label: "開啟", uri } }],
    ),
  );
}

export function notTodayCourseMessage(
  courseText: string,
  otherDayData: string,
): Message {
  return flexMessage(
    "非今日課程",
    cardBubble(
      "提醒",
      ["這不是今天的課程", courseText, "確定要簽到這堂課嗎？"],
      [
        {
          role: "primary",
          action: { type: "postback", label: "確定簽到", data: otherDayData },
        },
        {
          role: "secondary",
          action: { type: "message", label: "重新選課", text: "訓練簽到" },
        },
      ],
    ),
  );
}

export function duplicateCheckInMessage(againData: string): Message {
  return flexMessage(
    "重複簽到",
    cardBubble(
      "提醒",
      ["此課程今天已經簽到", "重複簽到會減少額度"],
      [
        {
          role: "danger",
          action: {
            type: "postback",
            label: "了解，再簽到一次",
            data: againData,
          },
        },
        {
          role: "secondary",
          action: { type: "message", label: "沒事了", text: "沒事了" },
        },
      ],
    ),
  );
}

export function checkInDoneMessage(timeText: string): Message {
  return flexMessage(
    "簽到完成",
    cardBubble("簽到完成", [`簽到時間：${timeText}`], []),
  );
}

export function checkInFailedMessage(
  reason:
    | "找不到可用的訓練計畫"
    | "找不到你的資料"
    | "此訓練計畫的額度已用完，請洽詢教練"
    | "系統忙碌，請稍後再試"
    | "找不到這堂課程，請重新點選「訓練簽到」",
): Message {
  return flexMessage("簽到失敗", cardBubble("簽到失敗", [reason], []));
}

/** 「再簽到一次」的確認已失效（已簽到過、跨日或額度變動） */
export function staleCheckInConfirmMessage(): Message {
  return flexMessage(
    "簽到確認已失效",
    cardBubble(
      "提醒",
      [
        "這個確認已失效",
        "可能剛剛已經完成簽到",
        "如需再次簽到，請重新點選「訓練簽到」",
      ],
      [
        {
          role: "secondary",
          action: { type: "message", label: "訓練簽到", text: "訓練簽到" },
        },
      ],
    ),
  );
}

/** 月報卡（LINE「產生報表」與 cron 推播共用）；failedText 以 danger 色條列在卡片內 */
export function monthlySummaryBubble(
  month: string,
  uploads: { label: string; url: string }[],
  failedText?: string,
): FlexBubble {
  const lines: FlexLine[] = [`${month} 月份`];
  if (failedText) lines.push({ text: failedText, tone: "danger" });
  return cardBubble(
    "月度簽到統計",
    lines,
    uploads.map((item) => ({
      role: "primary" as const,
      action: {
        type: "uri" as const,
        label: `下載${item.label}`,
        uri: item.url,
      },
    })),
  );
}
