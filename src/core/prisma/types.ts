/**
 * The application's contract types.
 *
 * Prisma 8 does not generate a client module with named enum and model types,
 * so this is the one place that names them. Every alias below is derived from
 * `contract.d.ts` rather than restated, which means a change to
 * `contract.prisma` propagates here with no edit and the two cannot drift.
 *
 * This file replaces `generated/prisma/client` as the type-import surface. If
 * you need a type that is not here, derive it the same way — `Models.<ns>_<Model>`
 * for a row, and an indexed access on it for a field's type.
 */

import type { Char, Numeric, Varchar } from '@prisma/orm-postgres/target/codec-types';
import type { CodecTypes, Models } from '../../../prisma/contract';

/* -------------------------------------------------------------------------- */
/* Row types                                                                   */
/* -------------------------------------------------------------------------- */

export type User = Models.public_Users;
export type Member = Models.public_Members;
export type LockerKey = Models.public_LockerKeys;
export type LockerAssignment = Models.public_LockerAssignments;
export type AuditLog = Models.public_AuditLog;
export type Session = Models.public_Sessions;
export type Subscription = Models.public_Subscriptions;
export type Payment = Models.public_Payments;
export type ClassSession = Models.public_ClassSessions;
export type ClassEnrollment = Models.public_ClassEnrollments;
export type Attendance = Models.public_Attendance;
export type Notification = Models.public_Notifications;

/**
 * A JSON column's decoded value.
 *
 * Prisma 6 spelled this `Prisma.JsonValue`; `JsonValue` is the read shape and
 * `InputJsonValue` the write shape, which the contract types identically.
 */
export type JsonValue = CodecTypes['pg/jsonb@1']['output'];
export type InputJsonValue = CodecTypes['pg/jsonb@1']['input'];

/* -------------------------------------------------------------------------- */
/* Enum types                                                                  */
/* -------------------------------------------------------------------------- */

export type AuditAction = Models.public_AuditLog['action'];
export type AuditEntity = Models.public_AuditLog['entity'];

export type UserRole = Models.public_Users['role'];
export type UserStatus = Models.public_Users['status'];

export type SessionAudience = Models.public_Sessions['audience'];

export type ClassSessionStatus = Models.public_ClassSessions['status'];
export type EnrollmentStatus = Models.public_ClassEnrollments['status'];
export type EnrollmentSource = Models.public_ClassEnrollments['source'];

export type ContentSectionKey = Models.public_ContentSections['key'];
export type SectionStatus = Models.public_ContentSections['status'];
export type ContentStatus = Models.public_Faqs['status'];

export type MembershipPeriod = Models.public_MembershipPlans['period'];
export type EntitlementMode = Models.public_MembershipPlans['entitlementMode'];
export type MembershipStatus = Models.public_Subscriptions['status'];

export type LockerState = Models.public_LockerKeys['state'];

export type NotificationType = Models.public_Notifications['_type'];

export type PaymentMethod = Models.public_Payments['method'];
export type PaymentPurpose = Models.public_Payments['purpose'];
export type PaymentStatus = Models.public_Payments['status'];
export type PaymentAttemptStatus = Models.public_PaymentAttempts['status'];
export type PaymentEventStatus = Models.public_PaymentEvents['status'];

export type ServiceIcon = Models.public_Services['icon'];

export type TestimonialSource = Models.public_Testimonials['source'];
export type TestimonialStatus = Models.public_Testimonials['status'];

export type Weekday = Models.public_OpeningDays['weekday'];

/* -------------------------------------------------------------------------- */
/* Bounded-column inputs                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Prisma 8 types a bounded column as a *phantom* brand — `Varchar<255>` is
 * `string & { readonly __varcharLength: 255 }`, and there is no such property
 * at runtime. Reads are unaffected (`Varchar<N>` is assignable to `string`),
 * but a write has to state that the value fits, because only the caller knows.
 *
 * These three helpers are that statement. They are the same assertion the
 * callers already make by hand — every site below passes a `.slice(0, n)` for
 * exactly the bound it is being written to — so nothing is being waved through
 * that was not already checked.
 */
export const asVarchar = <N extends number>(value: string): Varchar<N> =>
  value as Varchar<N>;

export const asChar = <N extends number>(value: string): Char<N> => value as Char<N>;

export const asNumeric = <P extends number, S extends number | undefined = undefined>(
  value: string,
): Numeric<P, S> => value as Numeric<P, S>;

/**
 * A timestamp column's value, as a write payload or a predicate operand expects
 * it. Branded the same way `Varchar` is — `string` is not assignable to it — so
 * every timestamp write and every comparison against one needs this.
 *
 * `T` is the field's own type, which is what makes it precise per column:
 * `asTimestamp<User['createdAt']>(new Date())`. A `Date` is converted to the ISO
 * string Postgres accepts; a string is passed through.
 */
export const asTimestamp = <T extends string>(value: string | Date): T =>
  (typeof value === 'string' ? value : value.toISOString()) as unknown as T;
