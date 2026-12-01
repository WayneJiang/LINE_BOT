import {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  Index,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";
import { VenueRental } from "./venue-rental.entity";

/**
 * 自由教練：與 Coach / Trainee 互斥的獨立身分，只能使用場租功能。
 * socialId 未綁定時為 NULL（沒有 default），綁定後在未軟刪除的紀錄中唯一。
 * 索引名稱手動命名（錯誤處理需要依 constraint 名稱判斷），與 migration 一致。
 */
@Entity("FreelanceCoach")
@Index("UQ_FreelanceCoach_socialId_active", ["socialId"], {
  unique: true,
  where: `"socialId" IS NOT NULL AND "deletedDate" IS NULL`,
})
@Index("IDX_FreelanceCoach_socialId", ["socialId"], {
  where: `"socialId" IS NOT NULL`,
})
@Index("UQ_FreelanceCoach_inviteToken", ["inviteToken"], {
  unique: true,
  where: `"inviteToken" IS NOT NULL`,
})
export class FreelanceCoach {
  @PrimaryGeneratedColumn()
  id: number;

  /** 可以重複（以 #id 區分） */
  @Column({ type: "varchar", length: 50 })
  name: string;

  /** 綁定時會被覆寫為「Line 顯示名稱：…」 */
  @Column({ type: "varchar", length: 200, default: "" })
  note: string;

  @Column({ type: "varchar", nullable: true, select: false })
  socialId: string | null;

  /** 邀請 token 的 SHA-256（十六進位，不存明文）；NULL 表示沒有可用的邀請 */
  @Column({ type: "char", length: 64, nullable: true, select: false })
  inviteToken: string | null;

  @CreateDateColumn()
  createdDate: Date;

  @UpdateDateColumn()
  updatedDate: Date;

  @DeleteDateColumn()
  deletedDate: Date;

  @OneToMany(() => VenueRental, (rental) => rental.freelanceCoach)
  rentals: VenueRental[];
}
