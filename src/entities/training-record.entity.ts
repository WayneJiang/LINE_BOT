import {
  Entity,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from "typeorm";
import { Trainee } from "./trainee.entity";
import { TrainingPlan } from "./training-plan.entity";
import { Coach } from "./coach.entity";
import { OpeningCourse } from "./opening-course.entity";

@Entity("TrainingRecord")
@Index(
  "IDX_TrainingRecord_plan_active",
  ["trainingPlan", "createdDate", "id"],
  {
    where: '"deletedDate" IS NULL',
  },
)
export class TrainingRecord {
  @PrimaryGeneratedColumn()
  id: number;

  @CreateDateColumn()
  createdDate: Date;

  @UpdateDateColumn()
  updatedDate: Date;

  @DeleteDateColumn()
  deletedDate: Date;

  @ManyToOne(() => Trainee, (trainee) => trainee.trainingRecord)
  @JoinColumn({ name: "trainee" })
  trainee: Trainee;

  @ManyToOne(() => TrainingPlan, (trainingPlan) => trainingPlan.trainingRecord)
  @JoinColumn({ name: "trainingPlan" })
  trainingPlan: TrainingPlan;

  @ManyToOne(() => Coach, (coach) => coach.trainingRecord)
  @JoinColumn({ name: "editor" })
  editor: Coach;

  @ManyToOne(
    () => OpeningCourse,
    (openingCourse) => openingCourse.trainingRecord,
    { nullable: true },
  )
  @JoinColumn({ name: "openingCourse" })
  openingCourse: OpeningCourse | null;
}
