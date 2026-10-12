import type { UserRole, UserStatus } from '../../generated/prisma/client';

/** What a member may see about herself. */
export interface MemberProfileView {
  id: string;
  role: UserRole;
  firstName: string;
  fatherName: string;
  familyName: string;
  email: string | null;
  phone: string;
  status: UserStatus;
  member: {
    id: string;
    memberSince: string;
    birthDate: string | null;
    birthYear: number | null;
    goalWeightKg: string | null;
  } | null;
}

/**
 * The administrator's own account, as the profile screen reads it.
 *
 * `name` is one string, not three parts — see `UpdateAdminProfileDto`. The
 * deployment has a single shared administrative account, so this identifies the
 * account rather than a person.
 */
export interface AdminProfileView {
  id: string;
  role: UserRole;
  name: string;
  email: string | null;
  phone: string;
  createdAt: string;
  /** Read from the newest session, never stored on the user. */
  lastLoginAt: string | null;
}

export interface SessionView {
  id: string;
  issuedAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
  current: boolean;
}
