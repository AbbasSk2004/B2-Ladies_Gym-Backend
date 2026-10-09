/**
 * The board's three states.
 *
 * `IN_USE` is the odd one out: it is **derived** from an open assignment and is
 * never stored. `locker_keys.state` holds only AVAILABLE or OUT_OF_SERVICE
 * (§21), which is what makes it impossible for a key to be marked available
 * while a member still holds it — the frontend kept both `status` and
 * `assignedMemberId` on the key, and two fields that can disagree eventually do.
 */
export type LockerStatus = 'AVAILABLE' | 'IN_USE' | 'OUT_OF_SERVICE';

/** Just enough about a member to render a board or a history row. */
export interface LockerHolderView {
  id: string;
  displayName: string;
  phone: string;
}

export interface LockerView {
  id: string;
  label: string;
  status: LockerStatus;
  note: string | null;

  /** The member holding this key right now. Null when it is on the board. */
  holder: LockerHolderView | null;
  /** When the current holder took it. */
  assignedAt: string | null;
  /** The visit the open assignment belongs to, so a check-out releases the right key. */
  attendanceId: string | null;

  updatedAt: string;
}

/**
 * One row of a key's history.
 *
 * This is the thing the frontend could not produce: releasing a key nulled
 * `assignedMemberId`, `assignedAt` and `attendanceId`, so "who held key 14 last
 * Tuesday" was unrecoverable. The assignment row is never updated except to
 * stamp `released_at`, so the history is complete by construction.
 */
export interface LockerAssignmentView {
  id: string;
  lockerKeyId: string;
  lockerLabel: string;
  member: LockerHolderView | null;
  attendanceId: string;
  assignedAt: string;
  /**
   * Who handed it out. With a single shared admin account this is the same value
   * for every row — it records that the desk did it, not which receptionist.
   */
  assignedByLabel: string | null;

  releasedAt: string | null;
  releasedByLabel: string | null;
}
