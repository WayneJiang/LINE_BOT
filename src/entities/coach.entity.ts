import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  OneToMany,
  Unique,
  JoinColumn,
  Index,
} from "typeorm";
import { TrainingPlan } from "./training-plan.entity";
import { OpeningCourse } from "./opening-course.entity";
import { TrainingRecord } from "./training-record.entity";
import { CoachType } from "../enums/enum-constant";

@Entity("Coach")
@Unique("unique_coach", ["id", "socialId"])
@Index("UQ_Coach_inviteToken", ["inviteToken"], {
  unique: true,
  where: `"inviteToken" IS NOT NULL`,
})
// 同一個 LINE 帳號最多是一位有效教練（未綁定以 "" 表示，不受限制）
@Index("UQ_Coach_socialId_active", ["socialId"], {
  unique: true,
  where: `"socialId" <> '' AND "deletedDate" IS NULL`,
})
export class Coach {
  @PrimaryGeneratedColumn()
  id: number;

  /** 未綁定以 "" 表示；只能經由邀請綁定流程寫入 */
  @Column({ default: "" })
  socialId: string;

  /** 邀請 token 的 SHA-256（十六進位，不存明文）；NULL 表示沒有可用的邀請 */
  @Column({ type: "char", length: 64, nullable: true, select: false })
  inviteToken: string | null;

  @Column()
  name: string;

  @Column({ type: "enum", enum: CoachType, default: CoachType.Founder })
  coachType: CoachType;

  @CreateDateColumn()
  createdDate: Date;

  @UpdateDateColumn()
  updatedDate: Date;

  @DeleteDateColumn()
  deletedDate: Date;

  @OneToMany(() => TrainingPlan, (trainingPlan) => trainingPlan.coach)
  @JoinColumn({ name: "coach" })
  coachTrainingPlan: TrainingPlan[];

  @OneToMany(() => TrainingPlan, (trainingPlan) => trainingPlan.editor)
  @JoinColumn({ name: "editor" })
  editTrainingPlan: TrainingPlan[];

  @OneToMany(() => OpeningCourse, (openingCourse) => openingCourse.coach)
  @JoinColumn({ name: "openingCourse" })
  openingCourse: OpeningCourse[];

  @OneToMany(() => TrainingRecord, (trainingRecord) => trainingRecord.editor)
  @JoinColumn({ name: "trainingRecord" })
  trainingRecord: TrainingRecord[];
}
