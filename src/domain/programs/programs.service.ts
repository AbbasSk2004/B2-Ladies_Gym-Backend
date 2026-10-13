import { Injectable } from '@nestjs/common';
import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import type { Weekday } from '../../core/prisma/types';
import { asNumeric, asTimestamp, asVarchar } from '../../core/prisma/types';
import { AuditService } from '../../core/audit/audit.service';
import { errors } from '../../core/errors/app-error';
import { PrismaService } from '../../core/prisma/prisma.service';
import { toIso } from '../../core/util/dates';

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
    const plan = await this.prisma.orm.public.WorkoutPlans
      .where({ memberId })
      .select('id', 'memberId', 'name', 'createdAt', 'updatedAt')
      .include('workoutDays', (days) =>
        days
          .orderBy((day) => day.position.asc())
          .select('id', 'planId', 'weekday', 'title', 'position')
          .include('exercises', (exercises) => exercises.orderBy((exercise) => exercise.position.asc())),
      )
      .first();

    if (!plan) return { plan: null, days: [] };

    return {
      plan: {
        id: plan.id,
        memberId: plan.memberId,
        name: plan.name,
        createdAt: toIso(plan.createdAt),
        updatedAt: toIso(plan.updatedAt),
      },
      days: plan.workoutDays.map((day) => ({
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
    // `updated_at` is an ordinary non-nullable column: Prisma 6's `@updatedAt`
    // set it client-side, and Prisma 8 does not, so the write states it.
    const updatedAt = asTimestamp<TimestamptzString<6>>(new Date());

    const plan = await this.prisma.orm.public.WorkoutPlans
      .select('id', 'name')
      .upsert({
        create: { memberId, name: asVarchar<120>(name), updatedAt },
        update: { name: asVarchar<120>(name), updatedAt },
        // The contract's infer pass recorded `workout_plans.member_id` as a
        // unique *index*, not a unique constraint, so `conflictOn` is typed with
        // only the primary key. The runtime resolves the target from the field
        // names given here, which is what makes this one atomic upsert.
        conflictOn: { memberId } as unknown as { id: string },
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

    const { n: position } = await this.prisma.orm.public.WorkoutDays
      .where({ planId: plan.id })
      .aggregate((aggregate) => ({ n: aggregate.count() }));

    const day = await this.prisma.orm.public.WorkoutDays
      .select('id')
      .create({
        planId: plan.id,
        weekday: input.weekday,
        title: asVarchar<120>(input.title),
        position,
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

    await this.prisma.orm.public.WorkoutDays
      .where({ id: day.id })
      .update({ weekday: input.weekday, title: asVarchar<120>(input.title) });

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

    const removed = await this.prisma.runInTransaction(async (tx) => {
      const exercisesRemoved = await tx.orm.public.Exercises
        .where({ dayId: day.id })
        .deleteAndCount();
      await tx.orm.public.WorkoutDays.where({ id: day.id }).delete();
      return exercisesRemoved;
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

    const { n: position } = await this.prisma.orm.public.Exercises
      .where({ dayId: day.id })
      .aggregate((aggregate) => ({ n: aggregate.count() }));

    const exercise = await this.prisma.orm.public.Exercises
      .select('id')
      .create({ ...exerciseData(input), dayId: day.id, position });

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

    await this.prisma.orm.public.Exercises
      .where({ id: exercise.id })
      .update(exerciseData(input));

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

    await this.prisma.orm.public.Exercises.where({ id: exercise.id }).delete();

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
    const plan = await this.prisma.orm.public.WorkoutPlans
      .where({ memberId })
      .select('id')
      .first();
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
    const day = await this.prisma.orm.public.WorkoutDays
      .where({ id: dayId })
      .where((candidate) => candidate.plan.some((plan) => plan.memberId.eq(memberId)))
      .select('id', 'planId', 'title')
      .first();
    if (!day) throw errors.notFound('workout day');
    return day;
  }

  private async requireExercise(
    memberId: string,
    exerciseId: string,
  ): Promise<{ id: string; planId: string; name: string }> {
    const exercise = await this.prisma.orm.public.Exercises
      .where((candidate) => candidate.id.eq(exerciseId))
      .where((candidate) =>
        candidate.day.some((day) => day.plan.some((plan) => plan.memberId.eq(memberId))),
      )
      .select('id', 'name')
      .include('day')
      .first();
    if (!exercise) throw errors.notFound('exercise');
    return { id: exercise.id, name: exercise.name, planId: exercise.day.planId };
  }
}

/**
 * A kilogram figure crosses the boundary as a decimal *string*.
 *
 * The column is `Numeric(6, 2)`; the value is formatted to two places here and
 * handed over as text, so nothing downstream has to remember whether it is
 * holding a number or a string — and `parseFloat` on the way in, which is how a
 * stored 62.35 becomes 62.349999999999994, never happens.
 */
function exerciseData(input: ExerciseInput) {
  return {
    name: asVarchar<160>(input.name),
    sets: input.sets,
    reps: input.reps,
    weightKg: input.weightKg === undefined || input.weightKg === null
      ? null
      : asNumeric<6, 2>(input.weightKg.toFixed(2)),
    notes: input.notes ?? null,
  };
}

function toExerciseView(exercise: {
  id: string;
  dayId: string;
  name: string;
  sets: number;
  reps: number;
  weightKg: string | null;
  notes: string | null;
  position: number;
}): ExerciseView {
  return {
    id: exercise.id,
    dayId: exercise.dayId,
    name: exercise.name,
    sets: exercise.sets,
    reps: exercise.reps,
    weightKg: exercise.weightKg,
    notes: exercise.notes,
    position: exercise.position,
  };
}
