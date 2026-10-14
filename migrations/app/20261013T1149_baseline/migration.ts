#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/d95088171fc21cc8196dae70d2057c12e67bd24554d0de5b1bb5e9a12eebfbdc/contract';
import endContract from '../../snapshots/d95088171fc21cc8196dae70d2057c12e67bd24554d0de5b1bb5e9a12eebfbdc/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  fn,
  lit,
  primaryKey,
  rawSql,
} from '@prisma/orm-postgres/migration';

function sqlLiteral(value: string) {
  return `'${value.replaceAll("'", "''")}'`;
}

function withoutIdentifierQuotesAndParentheses(value: string) {
  return value.replaceAll('"', '').replace(/[()]/g, '');
}

function customUsersIndex(options: {
  name: string;
  method: 'btree' | 'gin';
  operatorClass: 'text_pattern_ops' | 'gin_trgm_ops';
  keyExpression: string;
  createSql: string;
  partialPredicate?: string;
  expressionIndex: boolean;
}) {
  const expectedKey = sqlLiteral(
    withoutIdentifierQuotesAndParentheses(options.keyExpression),
  );
  const predicateCheck = options.partialPredicate
    ? `regexp_replace(replace(pg_get_expr(ix.indpred, ix.indrelid), '"', ''), '[()]', '', 'g') = ${sqlLiteral(options.partialPredicate)}`
    : 'ix.indpred IS NULL';

  return rawSql({
    id: `index.users.${options.name}`,
    label: `Create index "${options.name}" on "users" with ${options.operatorClass}`,
    operationClass: 'additive',
    target: {
      id: 'postgres',
      details: {
        schema: 'public',
        objectType: 'index',
        name: options.name,
        table: 'users',
      },
    },
    precheck: [
      {
        description: `ensure index "${options.name}" does not exist`,
        sql: `SELECT to_regclass('"public"."${options.name}"') IS NULL AS "result"`,
      },
    ],
    execute: [
      {
        description: `create index "${options.name}"`,
        sql: options.createSql,
      },
    ],
    postcheck: [
      {
        description: `verify index "${options.name}" has its exact definition`,
        sql: `
          SELECT EXISTS (
            SELECT 1
            FROM pg_index AS ix
            JOIN pg_class AS index_class ON index_class.oid = ix.indexrelid
            JOIN pg_namespace AS index_namespace ON index_namespace.oid = index_class.relnamespace
            JOIN pg_class AS table_class ON table_class.oid = ix.indrelid
            JOIN pg_am AS access_method ON access_method.oid = index_class.relam
            JOIN pg_opclass AS operator_class ON operator_class.oid = ix.indclass[0]
            WHERE index_namespace.nspname = 'public'
              AND index_class.relname = '${options.name}'
              AND table_class.relname = 'users'
              AND access_method.amname = '${options.method}'
              AND operator_class.opcmethod = access_method.oid
              AND operator_class.opcname = '${options.operatorClass}'
              AND ix.indisvalid
              AND ix.indisready
              AND NOT ix.indisunique
              AND ix.indnkeyatts = 1
              AND ix.indnatts = 1
              AND ${options.expressionIndex ? 'ix.indexprs IS NOT NULL' : 'ix.indexprs IS NULL'}
              AND regexp_replace(replace(pg_get_indexdef(ix.indexrelid, 1, true), '"', ''), '[()]', '', 'g') = ${expectedKey}
              AND ${predicateCheck}
          ) AS "result"
        `,
      },
    ],
  });
}

export default class M extends Migration<never, End> {
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createSchema({ schema: 'public' }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'AuditAction',
        members: [
          'SIGN_IN',
          'SIGN_OUT',
          'LOGIN_FAILED',
          'SESSION_REVOKED',
          'PASSWORD_CHANGED',
          'PASSWORD_RESET_REQUESTED',
          'PASSWORD_RESET_COMPLETED',
          'MEMBER_ACCOUNT_LINKED',
          'MEMBER_ACCOUNT_UNLINKED',
          'RATE_LIMIT_TRIPPED',
          'CONTENT_SAVED',
          'CONTENT_PUBLISHED',
          'CONTENT_UNPUBLISHED',
          'CONTENT_ARCHIVED',
          'MEMBER_CREATED',
          'MEMBER_UPDATED',
          'MEMBER_SUSPENDED',
          'MEMBER_REACTIVATED',
          'MEMBER_ARCHIVED',
          'MEMBERSHIP_CREATED',
          'MEMBERSHIP_APPROVED',
          'MEMBERSHIP_CANCELLED',
          'MEMBERSHIP_EXPIRED',
          'PAYMENT_CASH_MARKED_PAID',
          'PAYMENT_ONLINE_SETTLED',
          'PAYMENT_REFUNDED',
          'CLASS_CREATED',
          'CLASS_UPDATED',
          'CLASS_OPENED',
          'CLASS_CONFIRMED',
          'CLASS_CANCELLED',
          'CLASS_COMPLETED',
          'ENROLLMENT_ADDED',
          'ENROLLMENT_CANCELLED',
          'ATTENDANCE_CHECK_IN',
          'ATTENDANCE_CHECK_OUT',
          'LOCKER_ASSIGNED',
          'LOCKER_RELEASED',
          'LOCKER_UPDATED',
          'TESTIMONIAL_APPROVED',
          'TESTIMONIAL_HIDDEN',
          'PROFILE_UPDATED',
          'WORKOUT_PLAN_SAVED',
          'WORKOUT_DAY_ADDED',
          'WORKOUT_DAY_UPDATED',
          'WORKOUT_DAY_REMOVED',
          'EXERCISE_ADDED',
          'EXERCISE_UPDATED',
          'EXERCISE_REMOVED',
          'WEIGHT_ENTRY_LOGGED',
          'WEIGHT_ENTRY_REMOVED',
        ],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'AuditEntity',
        members: [
          'SESSION',
          'SECURITY',
          'CONTENT',
          'MEMBER',
          'MEMBERSHIP',
          'PAYMENT',
          'CLASS',
          'ENROLLMENT',
          'ATTENDANCE',
          'LOCKER',
          'TESTIMONIAL',
          'PROFILE',
          'PLAN',
          'SCHEDULE',
          'USER',
          'PROGRAM',
          'WEIGHT_ENTRY',
        ],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'ClassSessionStatus',
        members: ['DRAFT', 'OPEN', 'CONFIRMED', 'CANCELLED', 'COMPLETED'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'ContentSectionKey',
        members: [
          'HERO',
          'ABOUT',
          'LOCATION',
          'FOOTER',
          'SETTINGS',
          'SERVICES_HEADING',
          'PLANS_HEADING',
          'TESTIMONIALS_HEADING',
          'FAQ_HEADING',
          'VISIT_HEADING',
          'CTA',
        ],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'ContentStatus',
        members: ['DRAFT', 'PUBLISHED', 'HIDDEN', 'ARCHIVED'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'EnrollmentSource',
        members: ['MEMBER', 'ADMIN'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'EnrollmentStatus',
        members: ['ACCEPTED', 'CANCELLED', 'ATTENDED', 'NO_SHOW'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'EntitlementMode',
        members: ['INCLUDED', 'PAY_PER_CLASS', 'NONE'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'LockerState',
        members: ['AVAILABLE', 'OUT_OF_SERVICE'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'MembershipPeriod',
        members: ['DAILY', 'MONTHLY'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'MembershipStatus',
        members: ['PENDING_PAYMENT', 'PENDING_APPROVAL', 'ACTIVE', 'EXPIRED', 'CANCELLED'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'NotificationType',
        members: [
          'CLASS_CREATED',
          'CLASS_CONFIRMED',
          'CLASS_CANCELLED',
          'PAYMENT_REQUIRED',
          'PAYMENT_CONFIRMED',
          'MEMBERSHIP_PENDING',
          'MEMBERSHIP_APPROVED',
          'MEMBERSHIP_EXPIRING',
          'MEMBERSHIP_EXPIRED',
        ],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'PaymentAttemptStatus',
        members: ['STARTED', 'SUCCEEDED', 'FAILED', 'ABANDONED'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'PaymentEventStatus',
        members: ['RECEIVED', 'PROCESSED', 'IGNORED', 'REJECTED'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'PaymentMethod',
        members: ['WHISH', 'CASH'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'PaymentPurpose',
        members: ['MEMBERSHIP', 'CLASS'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'PaymentStatus',
        members: [
          'NOT_REQUIRED',
          'REQUIRED',
          'PENDING',
          'PENDING_CASH',
          'PAID',
          'FAILED',
          'CANCELLED',
          'REFUND_PENDING',
          'REFUNDED',
        ],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'SectionStatus',
        members: ['DRAFT', 'PUBLISHED', 'HIDDEN'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'ServiceIcon',
        members: ['strength', 'movement', 'guidance'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'SessionAudience',
        members: ['MEMBER', 'ADMIN'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'TestimonialSource',
        members: ['PUBLIC', 'ADMIN'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'TestimonialStatus',
        members: ['PENDING', 'PUBLISHED', 'HIDDEN', 'ARCHIVED'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'UserRole',
        members: ['ADMIN', 'MEMBER'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'UserStatus',
        members: ['ACTIVE', 'SUSPENDED', 'ARCHIVED'],
      }),
      this.createNativeEnumType({
        schema: 'public',
        typeName: 'Weekday',
        members: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'],
      }),
      this.createTable({
        schema: 'public',
        table: '_prisma_migrations',
        columns: [
          col('applied_steps_count', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('checksum', 'character varying(64)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 64 } },
          }),
          col('finished_at', 'timestamptz', { codecRef: { codecId: 'pg/timestamptz-string@1' } }),
          col('id', 'character varying(36)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 36 } },
          }),
          col('logs', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('migration_name', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('rolled_back_at', 'timestamptz', {
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('started_at', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
        ],
        constraints: [primaryKey(['id'], { name: '_prisma_migrations_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'attendance',
        columns: [
          col('checked_in_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('checked_out_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('class_session_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('forced_checkout', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('member_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('recorded_by_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'attendance_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'audit_log',
        columns: [
          col('action', '"AuditAction"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'AuditAction' } },
          }),
          col('actor_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('actor_label', 'character varying(254)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 254 } },
          }),
          col('actor_role', '"UserRole"', {
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'UserRole' } },
          }),
          col('at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('entity', '"AuditEntity"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'AuditEntity' } },
          }),
          col('entity_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('ip', 'character varying(45)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 45 } },
          }),
          col('metadata', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('subject', 'character varying(255)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('user_agent', 'character varying(512)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 512 } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'audit_log_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'class_enrollments',
        columns: [
          col('approved_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('cancelled_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('confirmed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('covered_by_plan', 'bool', { notNull: true, codecRef: { codecId: 'pg/bool@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('member_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('requested_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('session_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('source', '"EnrollmentSource"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'EnrollmentSource' } },
          }),
          col('status', '"EnrollmentStatus"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'EnrollmentStatus' } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'class_enrollments_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'class_sessions',
        columns: [
          col('cancelled_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('coach_label', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('completed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('currency_code', 'character varying(3)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 3 } },
          }),
          col('description', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('duration_minutes', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('enrollment_deadline', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('location', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('max_participants', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('min_participants', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('notes', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('price_minor', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('starts_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('status', '"ClassSessionStatus"', {
            notNull: true,
            default: lit('DRAFT'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'ClassSessionStatus' } },
          }),
          col('title', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'class_sessions_pkey' }),
          checkExpression(
            'class_sessions_capacity_valid',
            '((min_participants >= 1) AND (max_participants >= min_participants))',
          ),
          checkExpression(
            'class_sessions_deadline_before_start',
            '(enrollment_deadline <= starts_at)',
          ),
          checkExpression('class_sessions_duration_positive', '(duration_minutes > 0)'),
          checkExpression('class_sessions_price_non_negative', '(price_minor >= 0)'),
          checkExpression(
            'class_sessions_title_localized',
            "((jsonb_typeof(title) = 'object'::text) AND (title ? 'en'::text) AND (title ? 'ar'::text) AND (length(btrim((title ->> 'en'::text))) > 0) AND (length(btrim((title ->> 'ar'::text))) > 0))",
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'content_sections',
        columns: [
          col('draft', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('key', '"ContentSectionKey"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'ContentSectionKey' } },
          }),
          col('published', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('published_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('status', '"SectionStatus"', {
            notNull: true,
            default: lit('DRAFT'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'SectionStatus' } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('updated_by_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [
          primaryKey(['key'], { name: 'content_sections_pkey' }),
          checkExpression(
            'content_sections_published_requires_payload',
            `((status <> 'PUBLISHED'::"SectionStatus") OR (published IS NOT NULL))`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'credentials',
        columns: [
          col('algo', 'character varying(32)', {
            notNull: true,
            default: lit('argon2id'),
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 32 } },
          }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('must_change_password', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('params', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('password_changed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('password_hash', 'character varying(255)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('user_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['user_id'], { name: 'credentials_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'currencies',
        columns: [
          col('code', 'character varying(3)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 3 } },
          }),
          col('exponent', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('rate_as_of', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('units_per_usd', 'numeric(18,6)', {
            codecRef: { codecId: 'pg/numeric@1', typeParams: { precision: 18, scale: 6 } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [
          primaryKey(['code'], { name: 'currencies_pkey' }),
          checkExpression('currencies_exponent_range', '((exponent >= 0) AND (exponent <= 4))'),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'exercises',
        columns: [
          col('day_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'character varying(160)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 160 } },
          }),
          col('notes', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('position', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('reps', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('sets', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('weight_kg', 'numeric(6,2)', {
            codecRef: { codecId: 'pg/numeric@1', typeParams: { precision: 6, scale: 2 } },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'exercises_pkey' }),
          checkExpression('exercises_position_non_negative', '("position" >= 0)'),
          checkExpression('exercises_reps_positive', '(reps > 0)'),
          checkExpression('exercises_sets_positive', '(sets > 0)'),
          checkExpression(
            'exercises_weight_non_negative',
            '((weight_kg IS NULL) OR (weight_kg >= (0)::numeric))',
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'faqs',
        columns: [
          col('answer', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('position', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('question', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('status', '"ContentStatus"', {
            notNull: true,
            default: lit('DRAFT'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'ContentStatus' } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'faqs_pkey' }),
          checkExpression(
            'faqs_question_localized',
            "((jsonb_typeof(question) = 'object'::text) AND (question ? 'en'::text) AND (question ? 'ar'::text) AND (length(btrim((question ->> 'en'::text))) > 0) AND (length(btrim((question ->> 'ar'::text))) > 0))",
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'job_locks',
        columns: [
          col('acquired_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('expires_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('holder', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('lock_key', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
        ],
        constraints: [primaryKey(['lock_key'], { name: 'job_locks_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'locker_assignments',
        columns: [
          col('assigned_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('assigned_by_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('attendance_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('locker_key_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('member_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('released_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('released_by_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'locker_assignments_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'locker_keys',
        columns: [
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('label', 'character varying(32)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 32 } },
          }),
          col('note', 'character varying(255)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 255 } },
          }),
          col('state', '"LockerState"', {
            notNull: true,
            default: lit('AVAILABLE'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'LockerState' } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'locker_keys_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'members',
        columns: [
          col('archived_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('birth_date', 'date', { codecRef: { codecId: 'pg/date-string@1' } }),
          col('birth_year', 'int2', { codecRef: { codecId: 'pg/int2@1' } }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('emergency_contact', 'character varying(32)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 32 } },
          }),
          col('goal_weight_kg', 'numeric(5,2)', {
            codecRef: { codecId: 'pg/numeric@1', typeParams: { precision: 5, scale: 2 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('member_since', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('note', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('user_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'members_pkey' }),
          checkExpression(
            'members_birth_date_xor_year',
            '((birth_date IS NULL) OR (birth_year IS NULL))',
          ),
          checkExpression(
            'members_birth_year_range',
            '((birth_year IS NULL) OR ((birth_year >= 1900) AND (birth_year <= 2100)))',
          ),
          checkExpression(
            'members_goal_weight_range',
            '((goal_weight_kg IS NULL) OR ((goal_weight_kg > (0)::numeric) AND (goal_weight_kg < (400)::numeric)))',
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'membership_plans',
        columns: [
          col('benefits', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('billing_period', 'jsonb', {
            notNull: true,
            default: lit({}),
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('currency_code', 'character varying(3)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 3 } },
          }),
          col('description', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('duration_days', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('entitlement_mode', '"EntitlementMode"', {
            notNull: true,
            default: lit('NONE'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'EntitlementMode' } },
          }),
          col('featured', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('included_per_cycle', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('limitations', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('name', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('per_class_price_minor', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('period', '"MembershipPeriod"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'MembershipPeriod' } },
          }),
          col('position', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('price_minor', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('published_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('status', '"ContentStatus"', {
            notNull: true,
            default: lit('DRAFT'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'ContentStatus' } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('usd_equivalent_display', 'numeric(12,2)', {
            codecRef: { codecId: 'pg/numeric@1', typeParams: { precision: 12, scale: 2 } },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'membership_plans_pkey' }),
          checkExpression(
            'membership_plans_billing_period_shape',
            "(jsonb_typeof(billing_period) = 'object'::text)",
          ),
          checkExpression(
            'membership_plans_description_localized',
            "((jsonb_typeof(description) = 'object'::text) AND (description ? 'en'::text) AND (description ? 'ar'::text))",
          ),
          checkExpression('membership_plans_duration_positive', '(duration_days > 0)'),
          checkExpression(
            'membership_plans_name_localized',
            "((jsonb_typeof(name) = 'object'::text) AND (name ? 'en'::text) AND (name ? 'ar'::text) AND (length(btrim((name ->> 'en'::text))) > 0) AND (length(btrim((name ->> 'ar'::text))) > 0))",
          ),
          checkExpression('membership_plans_price_non_negative', '(price_minor >= 0)'),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'notifications',
        columns: [
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('data', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('dedupe_key', 'character varying(128)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 128 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('member_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('read_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('type', '"NotificationType"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'NotificationType' } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'notifications_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'opening_days',
        columns: [
          col('closed', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('schedule_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('weekday', '"Weekday"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'Weekday' } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'opening_days_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'opening_periods',
        columns: [
          col('closes_at', 'time(0)', {
            notNull: true,
            codecRef: { codecId: 'pg/time-string@1', typeParams: { precision: 0 } },
          }),
          col('day_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('opens_at', 'time(0)', {
            notNull: true,
            codecRef: { codecId: 'pg/time-string@1', typeParams: { precision: 0 } },
          }),
          col('position', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'opening_periods_pkey' }),
          checkExpression('opening_periods_opens_before_closes', '(opens_at < closes_at)'),
          checkExpression('opening_periods_positive_position', '("position" >= 0)'),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'opening_schedules',
        columns: [
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('is_active', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('name', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('status', '"ContentStatus"', {
            notNull: true,
            default: lit('DRAFT'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'ContentStatus' } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'opening_schedules_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'password_reset_codes',
        columns: [
          col('attempts', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('code_hash', 'character varying(64)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 64 } },
          }),
          col('consumed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('expires_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('requested_ip', 'character varying(45)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 45 } },
          }),
          col('user_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'password_reset_codes_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'payment_attempts',
        columns: [
          col('amount_minor', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('completed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('currency_code', 'character varying(3)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 3 } },
          }),
          col('error_category', 'character varying(64)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 64 } },
          }),
          col('error_code', 'character varying(64)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 64 } },
          }),
          col('external_id', 'character varying(128)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 128 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('metadata', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('payment_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('provider', 'character varying(32)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 32 } },
          }),
          col('provider_reference', 'character varying(128)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 128 } },
          }),
          col('started_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('status', '"PaymentAttemptStatus"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'PaymentAttemptStatus' } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'payment_attempts_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'payment_events',
        columns: [
          col('event_type', 'character varying(64)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 64 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('payload', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('payment_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('processed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('provider', 'character varying(32)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 32 } },
          }),
          col('provider_event_id', 'character varying(128)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 128 } },
          }),
          col('received_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('rejection_reason', 'character varying(128)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 128 } },
          }),
          col('signature_valid', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('status', '"PaymentEventStatus"', {
            notNull: true,
            default: lit('RECEIVED'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'PaymentEventStatus' } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'payment_events_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'payments',
        columns: [
          col('amount_minor', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('currency_code', 'character varying(3)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 3 } },
          }),
          col('enrollment_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('failed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('idempotency_key', 'character varying(64)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 64 } },
          }),
          col('member_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('method', '"PaymentMethod"', {
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'PaymentMethod' } },
          }),
          col('note', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('paid_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('provider', 'character varying(32)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 32 } },
          }),
          col('provider_reference', 'character varying(128)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 128 } },
          }),
          col('purpose', '"PaymentPurpose"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'PaymentPurpose' } },
          }),
          col('refund_amount_minor', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('refund_reason', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('refunded_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('settled_by_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('status', '"PaymentStatus"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'PaymentStatus' } },
          }),
          col('subscription_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'payments_pkey' }),
          checkExpression('payments_amount_non_negative', '(amount_minor >= 0)'),
          checkExpression(
            'payments_paid_has_timestamp',
            `((status <> 'PAID'::"PaymentStatus") OR (paid_at IS NOT NULL))`,
          ),
          checkExpression(
            'payments_purpose_matches_link',
            `(((purpose = 'MEMBERSHIP'::"PaymentPurpose") AND (subscription_id IS NOT NULL) AND (enrollment_id IS NULL)) OR ((purpose = 'CLASS'::"PaymentPurpose") AND (enrollment_id IS NOT NULL) AND (subscription_id IS NULL)))`,
          ),
          checkExpression(
            'payments_refund_amount_non_negative',
            '((refund_amount_minor IS NULL) OR (refund_amount_minor >= 0))',
          ),
          checkExpression(
            'payments_refund_within_amount',
            '((refund_amount_minor IS NULL) OR (refund_amount_minor <= amount_minor))',
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'services',
        columns: [
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('description', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('icon', '"ServiceIcon"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'ServiceIcon' } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('image', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('position', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('status', '"ContentStatus"', {
            notNull: true,
            default: lit('DRAFT'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'ContentStatus' } },
          }),
          col('title', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'services_pkey' }),
          checkExpression(
            'services_title_localized',
            "((jsonb_typeof(title) = 'object'::text) AND (title ? 'en'::text) AND (title ? 'ar'::text) AND (length(btrim((title ->> 'en'::text))) > 0) AND (length(btrim((title ->> 'ar'::text))) > 0))",
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'sessions',
        columns: [
          col('audience', '"SessionAudience"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'SessionAudience' } },
          }),
          col('expires_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('idle_expires_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('ip', 'character varying(45)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 45 } },
          }),
          col('issued_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('last_seen_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('revoked_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('revoked_reason', 'character varying(64)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 64 } },
          }),
          col('rotated_from_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('token_hash', 'character varying(64)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 64 } },
          }),
          col('user_agent', 'character varying(512)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 512 } },
          }),
          col('user_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'sessions_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'subscriptions',
        columns: [
          col('approved_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('approved_by_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('currency_at_purchase_code', 'character varying(3)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 3 } },
          }),
          col('duration_days_at_purchase', 'int4', {
            notNull: true,
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('ends_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('entitlement_snapshot', 'jsonb', {
            notNull: true,
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('is_renewal', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('member_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('plan_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('plan_name_snapshot', 'jsonb', {
            notNull: true,
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('price_at_purchase_minor', 'int8', {
            notNull: true,
            codecRef: { codecId: 'pg/int8@1' },
          }),
          col('requested_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('starts_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('status', '"MembershipStatus"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'MembershipStatus' } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'subscriptions_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'testimonials',
        columns: [
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('position', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('quote', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('rating', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('reviewed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('reviewer_name', 'character varying(120)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 120 } },
          }),
          col('reviewer_phone', 'character varying(32)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 32 } },
          }),
          col('role', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('source', '"TestimonialSource"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'TestimonialSource' } },
          }),
          col('status', '"TestimonialStatus"', {
            notNull: true,
            default: lit('PENDING'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'TestimonialStatus' } },
          }),
          col('submitted_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'testimonials_pkey' }),
          checkExpression(
            'testimonials_quote_localized',
            "((jsonb_typeof(quote) = 'object'::text) AND (quote ? 'en'::text) AND (quote ? 'ar'::text) AND (length(btrim((quote ->> 'en'::text))) > 0) AND (length(btrim((quote ->> 'ar'::text))) > 0))",
          ),
          checkExpression(
            'testimonials_rating_range',
            '((rating IS NULL) OR ((rating >= 1) AND (rating <= 5)))',
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'training_packages',
        columns: [
          col('benefits', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('billing_period', 'jsonb', {
            notNull: true,
            default: lit({}),
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('currency_code', 'character varying(3)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 3 } },
          }),
          col('description', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('position', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('price_minor', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('published_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('sessions', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('status', '"ContentStatus"', {
            notNull: true,
            default: lit('DRAFT'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'ContentStatus' } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'training_packages_pkey' }),
          checkExpression(
            'training_packages_billing_period_shape',
            "(jsonb_typeof(billing_period) = 'object'::text)",
          ),
          checkExpression(
            'training_packages_description_localized',
            "((jsonb_typeof(description) = 'object'::text) AND (description ? 'en'::text) AND (description ? 'ar'::text))",
          ),
          checkExpression(
            'training_packages_name_localized',
            "((jsonb_typeof(name) = 'object'::text) AND (name ? 'en'::text) AND (name ? 'ar'::text) AND (length(btrim((name ->> 'en'::text))) > 0) AND (length(btrim((name ->> 'ar'::text))) > 0))",
          ),
          checkExpression('training_packages_position_non_negative', '("position" >= 0)'),
          checkExpression('training_packages_price_non_negative', '(price_minor >= 0)'),
          checkExpression('training_packages_sessions_positive', '(sessions > 0)'),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'users',
        columns: [
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('display_name', 'character varying(160)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 160 } },
          }),
          col('email', 'character varying(254)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 254 } },
          }),
          col('email_normalized', 'character varying(254)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 254 } },
          }),
          col('family_name', 'character varying(80)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 80 } },
          }),
          col('father_name', 'character varying(80)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 80 } },
          }),
          col('first_name', 'character varying(80)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 80 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('phone', 'character varying(32)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 32 } },
          }),
          col('phone_normalized', 'character varying(20)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 20 } },
          }),
          col('role', '"UserRole"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'UserRole' } },
          }),
          col('status', '"UserStatus"', {
            notNull: true,
            default: lit('ACTIVE'),
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'UserStatus' } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'users_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'weight_entries',
        columns: [
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('date', 'date', { notNull: true, codecRef: { codecId: 'pg/date-string@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('member_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('note', 'character varying(500)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 500 } },
          }),
          col('weight_kg', 'numeric(5,2)', {
            notNull: true,
            codecRef: { codecId: 'pg/numeric@1', typeParams: { precision: 5, scale: 2 } },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'weight_entries_pkey' }),
          checkExpression(
            'weight_entries_weight_range',
            '((weight_kg > (0)::numeric) AND (weight_kg < (400)::numeric))',
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'workout_days',
        columns: [
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('plan_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('position', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('title', 'character varying(120)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 120 } },
          }),
          col('weekday', '"Weekday"', {
            notNull: true,
            codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'Weekday' } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'workout_days_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'workout_plans',
        columns: [
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('member_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'character varying(120)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 120 } },
          }),
          col('updated_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'workout_plans_pkey' })],
      }),
      this.createIndex({
        schema: 'public',
        table: 'attendance',
        index: 'attendance_checked_in_at_id_idx',
        columns: ['checked_in_at', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'attendance',
        index: 'attendance_class_session_id_idx',
        columns: ['class_session_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'attendance',
        index: 'attendance_member_id_checked_in_at_idx',
        columns: ['member_id', 'checked_in_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'attendance',
        index: 'attendance_one_open_per_member',
        columns: ['member_id'],
        extras: { where: '(checked_out_at IS NULL)', unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'audit_log',
        index: 'audit_log_action_at_idx',
        columns: ['action', 'at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'audit_log',
        index: 'audit_log_actor_id_at_idx',
        columns: ['actor_id', 'at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'audit_log',
        index: 'audit_log_at_id_idx',
        columns: ['at', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'audit_log',
        index: 'audit_log_entity_entity_id_at_idx',
        columns: ['entity', 'entity_id', 'at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'class_enrollments',
        index: 'class_enrollments_member_id_requested_at_idx',
        columns: ['member_id', 'requested_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'class_enrollments',
        index: 'class_enrollments_session_id_status_idx',
        columns: ['session_id', 'status'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'class_enrollments',
        index: 'enrollments_one_live_per_member_session',
        columns: ['session_id', 'member_id'],
        extras: { where: `(status <> 'CANCELLED'::"EnrollmentStatus")`, unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'class_sessions',
        index: 'class_sessions_starts_at_idx',
        columns: ['starts_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'class_sessions',
        index: 'class_sessions_status_starts_at_idx',
        columns: ['status', 'starts_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'content_sections',
        index: 'content_sections_status_idx',
        columns: ['status'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'exercises',
        index: 'exercises_day_id_position_idx',
        columns: ['day_id', 'position'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'faqs',
        index: 'faqs_status_position_idx',
        columns: ['status', 'position'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'job_locks',
        index: 'job_locks_expires_at_idx',
        columns: ['expires_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'locker_assignments',
        index: 'locker_assignments_attendance_id_idx',
        columns: ['attendance_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'locker_assignments',
        index: 'locker_assignments_member_id_assigned_at_idx',
        columns: ['member_id', 'assigned_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'locker_assignments',
        index: 'locker_assignments_one_open_per_key',
        columns: ['locker_key_id'],
        extras: { where: '(released_at IS NULL)', unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'locker_assignments',
        index: 'locker_assignments_released_at_idx',
        columns: ['released_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'locker_keys',
        index: 'locker_keys_label_key',
        columns: ['label'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'locker_keys',
        index: 'locker_keys_state_idx',
        columns: ['state'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'members',
        index: 'members_archived_at_idx',
        columns: ['archived_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'members',
        index: 'members_user_id_key',
        columns: ['user_id'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'membership_plans',
        index: 'membership_plans_status_position_idx',
        columns: ['status', 'position'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'notifications',
        index: 'notifications_member_id_created_at_idx',
        columns: ['member_id', 'created_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'notifications',
        index: 'notifications_member_id_read_at_idx',
        columns: ['member_id', 'read_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'notifications',
        index: 'notifications_member_id_type_dedupe_key_key',
        columns: ['member_id', 'type', 'dedupe_key'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'opening_days',
        index: 'opening_days_schedule_id_weekday_key',
        columns: ['schedule_id', 'weekday'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'opening_periods',
        index: 'opening_periods_day_id_position_idx',
        columns: ['day_id', 'position'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'opening_schedules',
        index: 'opening_schedules_is_active_idx',
        columns: ['is_active'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'opening_schedules',
        index: 'opening_schedules_single_active',
        expression: '(true)',
        extras: { where: 'is_active', unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'password_reset_codes',
        index: 'password_reset_codes_expires_at_idx',
        columns: ['expires_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'password_reset_codes',
        index: 'password_reset_codes_user_id_consumed_at_idx',
        columns: ['user_id', 'consumed_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payment_attempts',
        index: 'payment_attempts_payment_id_started_at_idx',
        columns: ['payment_id', 'started_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payment_attempts',
        index: 'payment_attempts_provider_provider_reference_key',
        columns: ['provider', 'provider_reference'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'payment_attempts',
        index: 'payment_attempts_status_started_at_idx',
        columns: ['status', 'started_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payment_events',
        index: 'payment_events_payment_id_idx',
        columns: ['payment_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payment_events',
        index: 'payment_events_provider_provider_event_id_key',
        columns: ['provider', 'provider_event_id'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'payment_events',
        index: 'payment_events_status_received_at_idx',
        columns: ['status', 'received_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payments',
        index: 'payments_created_at_id_idx',
        columns: ['created_at', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payments',
        index: 'payments_enrollment_id_idx',
        columns: ['enrollment_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payments',
        index: 'payments_idempotency_key_key',
        columns: ['idempotency_key'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'payments',
        index: 'payments_member_id_created_at_idx',
        columns: ['member_id', 'created_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payments',
        index: 'payments_one_obligation_per_enrollment',
        columns: ['enrollment_id'],
        extras: { where: '(enrollment_id IS NOT NULL)', unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'payments',
        index: 'payments_provider_reference_key',
        columns: ['provider_reference'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'payments',
        index: 'payments_status_currency_code_idx',
        columns: ['status', 'currency_code'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payments',
        index: 'payments_subscription_id_idx',
        columns: ['subscription_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'services',
        index: 'services_status_position_idx',
        columns: ['status', 'position'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'sessions',
        index: 'sessions_expires_at_idx',
        columns: ['expires_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'sessions',
        index: 'sessions_revoked_at_idx',
        columns: ['revoked_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'sessions',
        index: 'sessions_token_hash_key',
        columns: ['token_hash'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'sessions',
        index: 'sessions_user_id_audience_idx',
        columns: ['user_id', 'audience'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'subscriptions',
        index: 'subscriptions_member_id_requested_at_idx',
        columns: ['member_id', 'requested_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'subscriptions',
        index: 'subscriptions_one_active_per_member',
        columns: ['member_id'],
        extras: { where: `(status = 'ACTIVE'::"MembershipStatus")`, unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'subscriptions',
        index: 'subscriptions_one_pending_per_member',
        columns: ['member_id'],
        extras: {
          where: `(status = ANY (ARRAY['PENDING_PAYMENT'::"MembershipStatus", 'PENDING_APPROVAL'::"MembershipStatus"]))`,
          unique: true,
        },
      }),
      this.createIndex({
        schema: 'public',
        table: 'subscriptions',
        index: 'subscriptions_plan_id_idx',
        columns: ['plan_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'subscriptions',
        index: 'subscriptions_status_ends_at_idx',
        columns: ['status', 'ends_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'testimonials',
        index: 'testimonials_status_position_idx',
        columns: ['status', 'position'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'testimonials',
        index: 'testimonials_status_submitted_at_idx',
        columns: ['status', 'submitted_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'training_packages',
        index: 'training_packages_status_position_idx',
        columns: ['status', 'position'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'users',
        index: 'users_email_normalized_key',
        columns: ['email_normalized'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'users',
        index: 'users_family_name_first_name_idx',
        columns: ['family_name', 'first_name'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'users',
        index: 'users_phone_normalized_key',
        columns: ['phone_normalized'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'users',
        index: 'users_role_status_idx',
        columns: ['role', 'status'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'weight_entries',
        index: 'weight_entries_member_id_date_idx',
        columns: ['member_id', 'date'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'weight_entries',
        index: 'weight_entries_member_id_date_key',
        columns: ['member_id', 'date'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'workout_days',
        index: 'workout_days_plan_id_position_idx',
        columns: ['plan_id', 'position'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'workout_plans',
        index: 'workout_plans_member_id_key',
        columns: ['member_id'],
        extras: { unique: true },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'attendance',
        foreignKey: {
          name: 'attendance_class_session_id_fkey',
          columns: ['class_session_id'],
          references: { schema: 'public', table: 'class_sessions', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'attendance',
        foreignKey: {
          name: 'attendance_member_id_fkey',
          columns: ['member_id'],
          references: { schema: 'public', table: 'members', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'attendance',
        foreignKey: {
          name: 'attendance_recorded_by_id_fkey',
          columns: ['recorded_by_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'audit_log',
        foreignKey: {
          name: 'audit_log_actor_id_fkey',
          columns: ['actor_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'class_enrollments',
        foreignKey: {
          name: 'class_enrollments_member_id_fkey',
          columns: ['member_id'],
          references: { schema: 'public', table: 'members', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'class_enrollments',
        foreignKey: {
          name: 'class_enrollments_session_id_fkey',
          columns: ['session_id'],
          references: { schema: 'public', table: 'class_sessions', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'class_sessions',
        foreignKey: {
          name: 'class_sessions_currency_code_fkey',
          columns: ['currency_code'],
          references: { schema: 'public', table: 'currencies', columns: ['code'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'content_sections',
        foreignKey: {
          name: 'content_sections_updated_by_id_fkey',
          columns: ['updated_by_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'credentials',
        foreignKey: {
          name: 'credentials_user_id_fkey',
          columns: ['user_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'exercises',
        foreignKey: {
          name: 'exercises_day_id_fkey',
          columns: ['day_id'],
          references: { schema: 'public', table: 'workout_days', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'locker_assignments',
        foreignKey: {
          name: 'locker_assignments_assigned_by_id_fkey',
          columns: ['assigned_by_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'locker_assignments',
        foreignKey: {
          name: 'locker_assignments_attendance_id_fkey',
          columns: ['attendance_id'],
          references: { schema: 'public', table: 'attendance', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'locker_assignments',
        foreignKey: {
          name: 'locker_assignments_locker_key_id_fkey',
          columns: ['locker_key_id'],
          references: { schema: 'public', table: 'locker_keys', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'locker_assignments',
        foreignKey: {
          name: 'locker_assignments_member_id_fkey',
          columns: ['member_id'],
          references: { schema: 'public', table: 'members', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'locker_assignments',
        foreignKey: {
          name: 'locker_assignments_released_by_id_fkey',
          columns: ['released_by_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'members',
        foreignKey: {
          name: 'members_user_id_fkey',
          columns: ['user_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'membership_plans',
        foreignKey: {
          name: 'membership_plans_currency_code_fkey',
          columns: ['currency_code'],
          references: { schema: 'public', table: 'currencies', columns: ['code'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'notifications',
        foreignKey: {
          name: 'notifications_member_id_fkey',
          columns: ['member_id'],
          references: { schema: 'public', table: 'members', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'opening_days',
        foreignKey: {
          name: 'opening_days_schedule_id_fkey',
          columns: ['schedule_id'],
          references: { schema: 'public', table: 'opening_schedules', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'opening_periods',
        foreignKey: {
          name: 'opening_periods_day_id_fkey',
          columns: ['day_id'],
          references: { schema: 'public', table: 'opening_days', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'password_reset_codes',
        foreignKey: {
          name: 'password_reset_codes_user_id_fkey',
          columns: ['user_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'payment_attempts',
        foreignKey: {
          name: 'payment_attempts_payment_id_fkey',
          columns: ['payment_id'],
          references: { schema: 'public', table: 'payments', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'payment_events',
        foreignKey: {
          name: 'payment_events_payment_id_fkey',
          columns: ['payment_id'],
          references: { schema: 'public', table: 'payments', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'payments',
        foreignKey: {
          name: 'payments_currency_code_fkey',
          columns: ['currency_code'],
          references: { schema: 'public', table: 'currencies', columns: ['code'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'payments',
        foreignKey: {
          name: 'payments_enrollment_id_fkey',
          columns: ['enrollment_id'],
          references: { schema: 'public', table: 'class_enrollments', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'payments',
        foreignKey: {
          name: 'payments_member_id_fkey',
          columns: ['member_id'],
          references: { schema: 'public', table: 'members', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'payments',
        foreignKey: {
          name: 'payments_settled_by_id_fkey',
          columns: ['settled_by_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'payments',
        foreignKey: {
          name: 'payments_subscription_id_fkey',
          columns: ['subscription_id'],
          references: { schema: 'public', table: 'subscriptions', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'sessions',
        foreignKey: {
          name: 'sessions_user_id_fkey',
          columns: ['user_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'subscriptions',
        foreignKey: {
          name: 'subscriptions_approved_by_id_fkey',
          columns: ['approved_by_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'subscriptions',
        foreignKey: {
          name: 'subscriptions_currency_at_purchase_code_fkey',
          columns: ['currency_at_purchase_code'],
          references: { schema: 'public', table: 'currencies', columns: ['code'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'subscriptions',
        foreignKey: {
          name: 'subscriptions_member_id_fkey',
          columns: ['member_id'],
          references: { schema: 'public', table: 'members', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'subscriptions',
        foreignKey: {
          name: 'subscriptions_plan_id_fkey',
          columns: ['plan_id'],
          references: { schema: 'public', table: 'membership_plans', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'training_packages',
        foreignKey: {
          name: 'training_packages_currency_code_fkey',
          columns: ['currency_code'],
          references: { schema: 'public', table: 'currencies', columns: ['code'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'weight_entries',
        foreignKey: {
          name: 'weight_entries_member_id_fkey',
          columns: ['member_id'],
          references: { schema: 'public', table: 'members', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'workout_days',
        foreignKey: {
          name: 'workout_days_plan_id_fkey',
          columns: ['plan_id'],
          references: { schema: 'public', table: 'workout_plans', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'workout_plans',
        foreignKey: {
          name: 'workout_plans_member_id_fkey',
          columns: ['member_id'],
          references: { schema: 'public', table: 'members', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      rawSql({
        id: 'extension.pg_trgm',
        label: 'Enable PostgreSQL extension "pg_trgm"',
        operationClass: 'additive',
        target: {
          id: 'postgres',
          details: { schema: 'public', objectType: 'dependency', name: 'pg_trgm' },
        },
        precheck: [
          {
            description: 'ensure extension "pg_trgm" does not exist',
            sql: `SELECT NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS "result"`,
          },
        ],
        execute: [{ description: 'enable pg_trgm', sql: 'CREATE EXTENSION "pg_trgm"' }],
        postcheck: [
          {
            description: 'verify extension "pg_trgm" exists',
            sql: `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS "result"`,
          },
        ],
      }),
      rawSql({
        id: 'trigger.audit_log.append_only',
        label: 'Protect the audit log from updates and deletes',
        operationClass: 'additive',
        target: {
          id: 'postgres',
          details: {
            schema: 'public',
            objectType: 'dependency',
            name: 'audit_log_append_only',
          },
        },
        precheck: [
          {
            description: 'ensure the audit log function and triggers do not exist',
            sql: `
              SELECT to_regprocedure('public.audit_log_append_only()') IS NULL
                AND NOT EXISTS (
                  SELECT 1
                  FROM pg_trigger
                  WHERE tgrelid = 'public.audit_log'::regclass
                    AND tgname IN ('audit_log_no_update', 'audit_log_no_delete')
                ) AS "result"
            `,
          },
        ],
        execute: [
          {
            description: 'create the audit log append-only trigger function',
            sql: `
              CREATE FUNCTION "public"."audit_log_append_only"()
              RETURNS trigger AS $$
              BEGIN
                RAISE EXCEPTION 'audit_log is append-only and cannot be modified or deleted'
                  USING ERRCODE = 'restrict_violation';
              END;
              $$ LANGUAGE plpgsql
            `,
          },
          {
            description: 'reject audit log updates',
            sql: `
              CREATE TRIGGER "audit_log_no_update"
                BEFORE UPDATE ON "public"."audit_log"
                FOR EACH ROW EXECUTE FUNCTION "public"."audit_log_append_only"()
            `,
          },
          {
            description: 'reject audit log deletes',
            sql: `
              CREATE TRIGGER "audit_log_no_delete"
                BEFORE DELETE ON "public"."audit_log"
                FOR EACH ROW EXECUTE FUNCTION "public"."audit_log_append_only"()
            `,
          },
        ],
        postcheck: [
          {
            description: 'verify both enabled audit log triggers use the append-only function',
            sql: `
              SELECT EXISTS (
                SELECT 1
                FROM pg_proc AS function
                JOIN pg_namespace AS function_namespace ON function_namespace.oid = function.pronamespace
                JOIN pg_language AS language ON language.oid = function.prolang
                WHERE function_namespace.nspname = 'public'
                  AND function.proname = 'audit_log_append_only'
                  AND pg_get_function_result(function.oid) = 'trigger'
                  AND language.lanname = 'plpgsql'
                  AND (
                    SELECT count(*) = 2
                    FROM pg_trigger AS trigger
                    WHERE trigger.tgrelid = 'public.audit_log'::regclass
                      AND trigger.tgfoid = function.oid
                      AND NOT trigger.tgisinternal
                      AND trigger.tgenabled = 'O'
                      AND trigger.tgname IN ('audit_log_no_update', 'audit_log_no_delete')
                  )
                  AND EXISTS (
                    SELECT 1 FROM pg_trigger AS trigger
                    WHERE trigger.tgrelid = 'public.audit_log'::regclass
                      AND trigger.tgfoid = function.oid
                      AND trigger.tgname = 'audit_log_no_update'
                      AND (trigger.tgtype::int & 2) = 2
                      AND (trigger.tgtype::int & 16) = 16
                  )
                  AND EXISTS (
                    SELECT 1 FROM pg_trigger AS trigger
                    WHERE trigger.tgrelid = 'public.audit_log'::regclass
                      AND trigger.tgfoid = function.oid
                      AND trigger.tgname = 'audit_log_no_delete'
                      AND (trigger.tgtype::int & 2) = 2
                      AND (trigger.tgtype::int & 8) = 8
                  )
              ) AS "result"
            `,
          },
        ],
      }),
      customUsersIndex({
        name: 'users_phone_normalized_prefix_idx',
        method: 'btree',
        operatorClass: 'text_pattern_ops',
        keyExpression: 'phone_normalized',
        createSql: 'CREATE INDEX "users_phone_normalized_prefix_idx" ON "public"."users" USING btree ("phone_normalized" text_pattern_ops)',
        expressionIndex: false,
      }),
      customUsersIndex({
        name: 'users_name_trgm_idx',
        method: 'gin',
        operatorClass: 'gin_trgm_ops',
        keyExpression: "lower((((first_name::text || ' '::text) || father_name::text) || ' '::text) || family_name::text)",
        createSql: `CREATE INDEX "users_name_trgm_idx" ON "public"."users" USING gin ((lower((((first_name::text || ' '::text) || father_name::text) || ' '::text) || family_name::text)) gin_trgm_ops)`,
        expressionIndex: true,
      }),
      customUsersIndex({
        name: 'users_display_name_trgm_idx',
        method: 'gin',
        operatorClass: 'gin_trgm_ops',
        keyExpression: 'lower(display_name::text)',
        createSql: 'CREATE INDEX "users_display_name_trgm_idx" ON "public"."users" USING gin ((lower(display_name::text)) gin_trgm_ops) WHERE display_name IS NOT NULL',
        partialPredicate: 'display_name IS NOT NULL',
        expressionIndex: true,
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
