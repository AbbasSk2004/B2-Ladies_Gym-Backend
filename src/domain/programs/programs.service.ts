import { Injectable } from '@nestjs/common';
import type { Prisma, Weekday } from '../../generated/prisma/client';
import { AuditService } from '../../core/audit/audit.service';
import { errors } from '../../core/errors/app-error';
import { PrismaService } from '../../core/prisma/prisma.service';

export interface ExerciseView {
  id: string;
  dayId: string;
  name: string;
  sets: number;
  reps: number;
  /** A decimal string, like every other measurement. Null when unloaded. */
  weightKg: string | null;
  notes: string | null;
  position: number;
}

export interface WorkoutDayView {
  id: string;
  planId: string;
  weekday: Weekday;
  title: string;
  position: number;
  exercises: ExerciseView[];
}

/** The nested shape the program screen reads. `plan` is null before one exists. */
export interface WorkoutProgramView {
  plan: {
    id: string;
    memberId: string;
    name: string;
    createdAt: string;
    updatedAt: string;
  } | null;
  days: WorkoutDayView[];
}

/** Who made the change. The member herself, always, on these routes. */
export interface ProgramActor {
  userId: string;
  ip?: string;
  userAgent?: string;
}

export interface ExerciseInput {
  name: string;
  sets: number;
  reps: number;
  weightKg?: number | null;
  notes?: string | null;
}

export interface WorkoutDayInput {
  weekday: Weekday;
  title: string;
}

const EXERCISE_ORDER = { position: 'asc' } as const;
const DAY_ORDER = { position: 'asc' } as const;

/**
 * The member's own training programme.
 *
 * ### Scoped by the member's plan, never by a day id alone
 *
 * A day or exercise id arrives from a browser and is therefore untrusted. Every
 * write resolves it *through* the caller's plan, so another member's id is a
 * 404 rather than a silent edit — the same rule the rest of `/me` follows, where
 * the member is resolved from the session and an id in the body is only ever a
 * pointer to something that must still be proven to be hers.
 *
 * ### One plan, one member
 *
 * `workout_plans.member_id` is UNIQUE, so "create my programme" is an upsert:
 * naming a plan that already exists renames it and keeps its days. The frontend
 * replaced the whole plan object, which orphaned every day that pointed at the
 * old id — a program screen that empties itself when you rename it.
 *
 * ### Exercises are positions, not a set
 *
 * `position` is assigned from the current sibling count on insert, so the order
 * the member built is the order she sees. Reordering is not exposed yet; when it
 * is, it belongs here as an explicit move rather than as a client-supplied index
 * that two concurrent writes can collide on.
 */
@Injectable()
export class ProgramsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /* ------------------------------------------------------------------ */
  /* Reading                                                             */
  /* ------------------------------------------------------------------ */

  /** The whole programme, nested, or `plan: null` when she has not made one. */
  async getForMember(memberId: string): Promise<WorkoutProgramView> {
    const plan = await this.prisma.workoutPlan.findUnique({
      where: { memberId },
      select: {
        id: true,
        memberId: true,
        name: true,
        createdAt: true,
        updatedAt: true,
        days: {
          orderBy: DAY_ORDER,
          select: {
            id: true,
            planId: true,
            weekday: true,
            title: true,
            position: true,
            exercises: { orderBy: EXERCISE_ORDER },
          },
        },
      },
    });

    if (!plan) return { plan: null, days: [] };

    return {
      plan: {
        id: plan.id,
        memberId: plan.memberId,
        name: plan.name,
        createdAt: plan.createdAt.toISOString(),
        updatedAt: plan.updatedAt.toISOString(),
      },
      days: plan.days.map((day) => ({
        id: day.id,
        planId: day.planId,
        weekday: day.weekday,
        title: day.title,
        position: day.position,
        exercises: day.exercises.map(toExerciseView),
      })),
    };
  }

  /* ------------------------------------------------------------------ */
  /* The plan                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * Names her programme, creating it on first use.
   *
   * Upsert rather than create: the unique column makes this one atomic
   * statement, so a double-submit cannot produce two plans for one member — and
   * the existing days survive a rename.
   */
  async setName(
    memberId: string,
    name: string,
    actor: ProgramActor,
  ): Promise<WorkoutProgramView> {
    const plan = await this.prisma.workoutPlan.upsert({
      where: { memberId },
      create: { memberId, name },
      update: { name },
      select: { id: true, name: true },
    });

    await this.audit.record({
      action: 'WORKOUT_PLAN_SAVED',
      entity: 'PROGRAM',
      entityId: plan.id,
      subject: plan.name,
      actorId: actor.userId,
      actorRole: 'MEMBER',
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { memberId },
    });

    return this.getForMember(memberId);
  }

  /* ------------------------------------------------------------------ */
  /* Days                                                                */
  /* ------------------------------------------------------------------ */

  async addDay(
    memberId: string,
    input: WorkoutDayInput,
    actor: ProgramActor,
  ): Promise<WorkoutProgramView> {
    const plan = await this.requirePlan(memberId);

    const position = await this.prisma.workoutDay.count({ where: { planId: plan.id } });

    const day = await this.prisma.workoutDay.create({
      data: {
        planId: plan.id,
        weekday: input.weekday,
        title: input.title,
        position,
      },
      select: { id: true },
    });

    await this.audit.record({
      action: 'WORKOUT_DAY_ADDED',
      entity: 'PROGRAM',
      entityId: plan.id,
      subject: input.title,
      actorId: actor.userId,
      actorRole: 'MEMBER',
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { memberId, workoutDayId: day.id, weekday: input.weekday },
    });

    return this.getForMember(memberId);
  }

  async updateDay(
    memberId: string,
    dayId: string,
    input: WorkoutDayInput,
    actor: ProgramActor,
  ): Promise<WorkoutProgramView> {
    const day = await this.requireDay(memberId, dayId);

    await this.prisma.workoutDay.update({
      where: { id: day.id },
      data: { weekday: input.weekday, title: input.title },
    });

    await this.audit.record({
      action: 'WORKOUT_DAY_UPDATED',
      entity: 'PROGRAM',
      entityId: day.planId,
      subject: input.title,
      actorId: actor.userId,
      actorRole: 'MEMBER',
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { memberId, workoutDayId: day.id },
    });

    return this.getForMember(memberId);
  }

  /**
   * Removes a day and the exercises on it.
   *
   * The exercises are deleted explicitly rather than left to the cascade, so the
   * count this reports is the number of rows that actually went — a support
   * question about a vanished exercise is answerable from the audit entry.
   */
  async removeDay(
    memberId: string,
    dayId: string,
    actor: ProgramActor,
  ): Promise<WorkoutProgramView> {
    const day = await this.requireDay(memberId, dayId);

    const removed = await this.prisma.$transaction(async (tx) => {
      const exercises = await tx.exercise.deleteMany({ where: { dayId: day.id } });
      await tx.workoutDay.delete({ where: { id: day.id } });
      return exercises.count;
    });

    await this.audit.record({
      action: 'WORKOUT_DAY_REMOVED',
      entity: 'PROGRAM',
      entityId: day.planId,
      subject: day.title,
      actorId: actor.userId,
      actorRole: 'MEMBER',
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { memberId, workoutDayId: day.id, exercisesRemoved: removed },
    });

    return this.getForMember(memberId);
  }

  /* ------------------------------------------------------------------ */
  /* Exercises                                                           */
  /* ------------------------------------------------------------------ */

  async addExercise(
    memberId: string,
    dayId: string,
    input: ExerciseInput,
    actor: ProgramActor,
  ): Promise<WorkoutProgramView> {
    const day = await this.requireDay(memberId, dayId);

    const position = await this.prisma.exercise.count({ where: { dayId: day.id } });

    const exercise = await this.prisma.exercise.create({
      data: { ...exerciseData(input), dayId: day.id, position },
      select: { id: true },
    });

    await this.audit.record({
      action: 'EXERCISE_ADDED',
      entity: 'PROGRAM',
      entityId: day.planId,
      subject: input.name,
      actorId: actor.userId,
      actorRole: 'MEMBER',
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { memberId, workoutDayId: day.id, exerciseId: exercise.id },
    });

    return this.getForMember(memberId);
  }

  async updateExercise(
    memberId: string,
    exerciseId: string,
    input: ExerciseInput,
    actor: ProgramActor,
  ): Promise<WorkoutProgramView> {
    const exercise = await this.requireExercise(memberId, exerciseId);

    await this.prisma.exercise.update({
      where: { id: exercise.id },
      data: exerciseData(input),
    });

    await this.audit.record({
      action: 'EXERCISE_UPDATED',
      entity: 'PROGRAM',
      entityId: exercise.planId,
      subject: input.name,
      actorId: actor.userId,
      actorRole: 'MEMBER',
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { memberId, exerciseId: exercise.id },
    });

    return this.getForMember(memberId);
  }

  async removeExercise(
    memberId: string,
    exerciseId: string,
    actor: ProgramActor,
  ): Promise<WorkoutProgramView> {
    const exercise = await this.requireExercise(memberId, exerciseId);

    await this.prisma.exercise.delete({ where: { id: exercise.id } });

    await this.audit.record({
      action: 'EXERCISE_REMOVED',
      entity: 'PROGRAM',
      entityId: exercise.planId,
      subject: exercise.name,
      actorId: actor.userId,
      actorRole: 'MEMBER',
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { memberId, exerciseId: exercise.id },
    });

    return this.getForMember(memberId);
  }

  /* ------------------------------------------------------------------ */
  /* Ownership                                                           */
  /* ------------------------------------------------------------------ */

  private async requirePlan(memberId: string): Promise<{ id: string }> {
    const plan = await this.prisma.workoutPlan.findUnique({
      where: { memberId },
      select: { id: true },
    });
    // "You have no programme yet" is a 404 on the thing being addressed, not a
    // 400: the day she is trying to add has no parent to belong to.
    if (!plan) throw errors.notFound('workout plan');
    return plan;
  }

  /**
   * A day, proven to be on the caller's own plan.
   *
   * The join is what makes this safe. Fetching the day by id and comparing
   * afterwards is the same query with an extra step, and it is one `if` away
   * from being wrong.
   */
  private async requireDay(
    memberId: string,
    dayId: string,
  ): Promise<{ id: string; planId: string; title: string }> {
    const day = await this.prisma.workoutDay.findFirst({
      where: { id: dayId, plan: { memberId } },
      select: { id: true, planId: true, title: true },
    });
    if (!day) throw errors.notFound('workout day');
    return day;
  }

  private async requireExercise(
    memberId: string,
    exerciseId: string,
  ): Promise<{ id: string; planId: string; name: string }> {
    const exercise = await this.prisma.exercise.findFirst({
      where: { id: exerciseId, day: { plan: { memberId } } },
      select: { id: true, name: true, day: { select: { planId: true } } },
    });
    if (!exercise) throw errors.notFound('exercise');
    return { id: exercise.id, name: exercise.name, planId: exercise.day.planId };
  }
}

/**
 * A kilogram figure crosses the boundary as a decimal *string*.
 *
 * `Decimal` is not a JavaScript number and must never be handed to one: the
 * column is `Decimal(6,2)`, and `parseFloat` on the way in is how a stored 62.35
 * becomes 62.349999999999994. Prisma accepts the string and sends it verbatim.
 */
function exerciseData(input: ExerciseInput): {
  name: string;
  sets: number;
  reps: number;
  weightKg: string | null;
  notes: string | null;
} {
  return {
    name: input.name,
    sets: input.sets,
    reps: input.reps,
    weightKg: input.weightKg === undefined || input.weightKg === null
      ? null
      : input.weightKg.toFixed(2),
    notes: input.notes ?? null,
  };
}

function toExerciseView(exercise: {
  id: string;
  dayId: string;
  name: string;
  sets: number;
  reps: number;
  weightKg: Prisma.Decimal | null;
  notes: string | null;
  position: number;
}): ExerciseView {
  return {
    id: exercise.id,
    dayId: exercise.dayId,
    name: exercise.name,
    sets: exercise.sets,
    reps: exercise.reps,
    weightKg: exercise.weightKg === null ? null : exercise.weightKg.toFixed(2),
    notes: exercise.notes,
    position: exercise.position,
  };
}
