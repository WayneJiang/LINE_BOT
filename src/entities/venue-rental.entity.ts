import {
  Check,
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";
import { VenueRentalStatus } from "../enums/enum-constant";
import { FreelanceCoach } from "./freelance-coach.entity";

/**
 * 場租紀錄。startAt / endAt 為 TIMESTAMP，存 UTC
 * （前提：Node 程序與 DB session 都是 UTC；台北時間只在邊界換算）。
 * 營業時間（rental-time.ts）只在應用層驗證，刻意不加 DB 約束。
 */
@Entity("VenueRental")
@Check("CHK_VenueRental_range", `"endAt" > "startAt"`)
// 需要 PostgreSQL 14 以上（EXTRACT 回傳 numeric，才能直接取餘數）。成立的前提是存 UTC，而且時差為整數小時；不轉成整數，所以帶小數秒的值也會被拒絕
@Check(
  "CHK_VenueRental_half_hour",
  `EXTRACT(EPOCH FROM "startAt") % 1800 = 0 AND EXTRACT(EPOCH FROM "endAt") % 1800 = 0`,
)
// 720 分鐘須與 rental-time.ts 的 MAX_RENTAL_MINUTES 一致（兩處互相引用）。
// 這是既有資料的上限；新建立的預約固定為 RENTAL_MINUTES（60 分，應用層保證，不加 DB 約束）
@Check(
  "CHK_VenueRental_max_duration",
  `"endAt" - "startAt" <= INTERVAL '720 minutes'`,
)
@Check(
  "CHK_VenueRental_checkin_pair",
  `("status" = 'CheckedIn') = ("checkedInAt" IS NOT NULL)`,
)
@Index(
  "UQ_VenueRental_coach_range_active",
  ["freelanceCoach", "startAt", "endAt"],
  { unique: true, where: `"deletedDate" IS NULL` },
)
@Index("IDX_VenueRental_coach_start_active", ["freelanceCoach", "startAt"], {
  where: `"deletedDate" IS NULL`,
})
@Index("IDX_VenueRental_startAt", ["startAt"])
export class VenueRental {
  @PrimaryGeneratedColumn()
  id: number;

  @ManyToOne(() => FreelanceCoach, (coach) => coach.rentals, {
    nullable: false,
    onDelete: "NO ACTION",
    onUpdate: "NO ACTION",
  })
  @JoinColumn({ name: "freelanceCoach" })
  freelanceCoach: FreelanceCoach;

  @Column({ type: "timestamp" })
  startAt: Date;

  @Column({ type: "timestamp" })
  endAt: Date;

  @Column({
    type: "enum",
    enum: VenueRentalStatus,
    default: VenueRentalStatus.Reserved,
  })
  status: VenueRentalStatus;

  @Column({ type: "timestamp", nullable: true })
  checkedInAt: Date | null;

  /**
   * 簽到截止由 createdDate 推導（rental-time.ts 的 checkInDeadline）；
   * LINE 與 A11 insert 時明確寫入 lockedNow，不依賴 DB 預設。不得在建立後修改
   * （update: false 是 TypeORM 的應用層選項，不改變 DB schema）。
   */
  @CreateDateColumn({ update: false })
  createdDate: Date;

  @UpdateDateColumn()
  updatedDate: Date;

  @DeleteDateColumn()
  deletedDate: Date;
}
