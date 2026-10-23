import { validateVisitOrder, validateVisitTime, visitDateRange } from '../src/domain/attendance/attendance-time';

describe('visit timestamps and Beirut calendar ranges', () => {
  const now = new Date('2026-10-22T21:30:00.000Z');

  it('allows past times and 60 seconds of clock skew, rejecting later times', () => {
    expect(validateVisitTime('2026-10-22T20:00:00Z', 'checkedInAt', now).toISOString()).toBe('2026-10-22T20:00:00.000Z');
    expect(() => validateVisitTime('2026-10-22T21:31:00Z', 'checkedOutAt', now)).not.toThrow();
    expect(() => validateVisitTime('2026-10-22T21:31:00.001Z', 'checkedOutAt', now)).toThrow();
    expect(() => validateVisitTime('invalid', 'checkedInAt', now)).toThrow();
  });

  it('requires check-out at or after check-in', () => {
    expect(() => validateVisitOrder(now, now)).not.toThrow();
    expect(() => validateVisitOrder(now, new Date(now.getTime() - 1))).toThrow();
  });

  it('uses Beirut today when UTC is still yesterday', () => {
    const range = visitDateRange({ history: 'recent' }, now)!;
    expect(range.from.toISOString()).toBe('2026-10-22T21:00:00.000Z');
    expect(range.to.toISOString()).toBe('2026-10-23T21:00:00.000Z');
  });

  it('defaults the record to the current local month and includes the whole To day', () => {
    const range = visitDateRange({ history: 'record' }, now)!;
    expect(range.from.toISOString()).toBe('2026-09-30T21:00:00.000Z');
    expect(range.to.toISOString()).toBe('2026-10-23T21:00:00.000Z');
    expect(visitDateRange({ from: '2026-01-01', to: '2026-01-01' }, now)!.from.toISOString()).toBe('2025-12-31T22:00:00.000Z');
    expect(() => visitDateRange({ from: '2026-10-24', to: '2026-10-23' }, now)).toThrow();
  });

  it('uses actual DST calendar boundaries instead of assuming 24-hour days', () => {
    const range = visitDateRange({ from: '2026-10-24', to: '2026-10-25' }, now)!;
    expect(range.to.getTime() - range.from.getTime()).toBe(49 * 3_600_000);
  });
});
