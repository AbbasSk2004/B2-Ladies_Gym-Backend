import type { ClassSessionStatus } from '../src/generated/prisma/client';
import { recommendClassDecision } from '../src/domain/classes/classes.service';

/**
 * The coach's decision support (§38).
 *
 * A recommendation, and the tests exist to pin down that it is only ever a
 * recommendation — the function is pure, takes no database client, and has no
 * way to change a session. Whether the system acts on it is a separate question,
 * answered by the absence of any caller that writes.
 */
describe('recommendClassDecision', () => {
  function session(
    status: ClassSessionStatus,
    minParticipants: number,
    maxParticipants: number,
  ) {
    return { status, minParticipants, maxParticipants };
  }

  it('recommends CONFIRM once the minimum is met', () => {
    expect(recommendClassDecision(session('OPEN', 3, 12), 3)).toBe('CONFIRM');
    expect(recommendClassDecision(session('OPEN', 3, 12), 12)).toBe('CONFIRM');
  });

  it('recommends CANCEL below the minimum', () => {
    expect(recommendClassDecision(session('OPEN', 3, 12), 2)).toBe('CANCEL');
    expect(recommendClassDecision(session('OPEN', 3, 12), 0)).toBe('CANCEL');
  });

  it('recommends SPLIT only when the session is over capacity', () => {
    // Unreachable through the booking path, which refuses over-capacity places.
    // Surfaced anyway because the frontend suggests it and a session can be made
    // over capacity by lowering `maxParticipants` after places are taken — which
    // the update path refuses too, so this is defence in depth rather than a
    // state anyone should reach.
    expect(recommendClassDecision(session('OPEN', 3, 12), 13)).toBe('SPLIT');
  });

  it('recommends nothing unless the session is open', () => {
    // A draft is not yet the desk's to decide on, and a session that is already
    // confirmed, cancelled or completed is not awaiting a decision.
    for (const status of ['DRAFT', 'CONFIRMED', 'CANCELLED', 'COMPLETED'] as const) {
      expect(recommendClassDecision(session(status, 3, 12), 10)).toBe('NONE');
    }
  });

  it('handles a single-place session at both boundaries', () => {
    expect(recommendClassDecision(session('OPEN', 1, 1), 0)).toBe('CANCEL');
    expect(recommendClassDecision(session('OPEN', 1, 1), 1)).toBe('CONFIRM');
    expect(recommendClassDecision(session('OPEN', 1, 1), 2)).toBe('SPLIT');
  });
});
