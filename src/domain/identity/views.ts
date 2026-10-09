import type { UserRole, UserStatus } from '@prisma/client';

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

export interface SessionView {
  id: string;
  issuedAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
  current: boolean;
}
