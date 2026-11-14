import {
  birthdayInYear,
  birthdayHorizon,
  expirationBoundary,
  expirationDate,
  membershipReminder,
  nextBirthday,
} from "../src/domain/automation/automation-time";
import {
  activationPeriod,
  effectiveSubscriptionEnd,
  isSubscriptionUsable,
  paidPeriodStart,
} from "../src/domain/memberships/subscription-period";

describe("Beirut business occurrence times", () => {
  it("schedules the next birthday at 08:00 and skips a birthday entered after that time", () => {
    expect(
      nextBirthday("2000-03-15", new Date("2026-11-10T10:00:00Z")).scheduledAt,
    ).toBe("2027-03-15T06:00:00Z");
    expect(
      nextBirthday("2000-11-10", new Date("2026-11-10T05:59:59Z")).scheduledAt,
    ).toBe("2026-11-10T06:00:00Z");
    expect(
      nextBirthday("2000-11-10", new Date("2026-11-10T06:00:01Z")).scheduledAt,
    ).toBe("2027-11-10T06:00:00Z");
  });

  it("preserves March 1 for February 29 in a non-leap year and February 29 in leap years", () => {
    expect(birthdayInYear("2000-02-29", 2027).localDate).toBe("2027-03-01");
    expect(birthdayInYear("2000-02-29", 2028).localDate).toBe("2028-02-29");
    expect(birthdayInYear("2000-02-29", 2028).scheduledAt).toBe(
      "2028-02-29T06:00:00Z",
    );
  });

  it("keeps 08:00 local across daylight-saving changes instead of repeating a 24-hour timer", () => {
    expect(birthdayInYear("2000-03-27", 2027).scheduledAt).toBe(
      "2027-03-27T06:00:00Z",
    );
    expect(birthdayInYear("2000-03-28", 2027).scheduledAt).toBe(
      "2027-03-28T05:00:00Z",
    );
    expect(birthdayInYear("2000-10-30", 2027).scheduledAt).toBe(
      "2027-10-30T05:00:00Z",
    );
    expect(birthdayInYear("2000-10-31", 2027).scheduledAt).toBe(
      "2027-10-31T06:00:00Z",
    );
  });

  it("schedules only an occurrence after the confirmed birthday year", () => {
    expect(
      nextBirthday("2000-03-15", new Date("2027-03-15T07:00:00Z"), 2027)
        .localDate,
    ).toBe("2028-03-15");
  });

  it("prepares two occurrences across a Beirut calendar-year boundary", () => {
    expect(
      birthdayHorizon("2000-01-01", new Date("2026-12-31T22:00:00Z")),
    ).toEqual([
      {
        localDate: "2027-01-01",
        scheduledAt: "2027-01-01T06:00:00Z",
        timeZone: "Asia/Beirut",
      },
      {
        localDate: "2028-01-01",
        scheduledAt: "2028-01-01T06:00:00Z",
        timeZone: "Asia/Beirut",
      },
    ]);
  });

  it("recalculates each horizon year for leap days and changing DST dates", () => {
    expect(
      birthdayHorizon("2000-02-29", new Date("2027-01-01T06:00:00Z")).map(
        (occurrence) => occurrence.localDate,
      ),
    ).toEqual(["2027-03-01", "2028-02-29"]);
    expect(
      birthdayHorizon("2000-03-27", new Date("2027-01-01T06:00:00Z")).map(
        (occurrence) => occurrence.scheduledAt,
      ),
    ).toEqual(["2027-03-27T06:00:00Z", "2028-03-27T05:00:00Z"]);
    expect(
      birthdayHorizon("2000-01-01", new Date("2027-01-01T07:00:00Z"), 2027).map(
        (occurrence) => occurrence.localDate,
      ),
    ).toEqual(["2028-01-01", "2029-01-01"]);
  });

  it("derives the inclusive expiration date and reminder three calendar days earlier", () => {
    const end = expirationBoundary("2026-12-10");
    expect(end).toBe("2026-12-10T22:00:00Z");
    expect(expirationDate(end, true)).toBe("2026-12-10");
    expect(membershipReminder(end, true)).toEqual({
      localDate: "2026-12-07",
      scheduledAt: "2026-12-07T06:00:00Z",
      timeZone: "Asia/Beirut",
    });
  });

  it("normalizes legacy afternoon ends without shortening the final date", () => {
    const end = "2026-12-10T14:00:00Z";
    expect(expirationDate(end)).toBe("2026-12-10");
    expect(effectiveSubscriptionEnd(end).toISOString()).toBe(
      "2026-12-10T22:00:00.000Z",
    );
    const subscription = {
      status: "ACTIVE",
      startsAt: "2026-11-10T14:00:00Z",
      endsAt: end,
    };
    expect(
      isSubscriptionUsable(subscription, new Date("2026-12-10T21:59:59Z")),
    ).toBe(true);
    expect(
      isSubscriptionUsable(subscription, new Date("2026-12-10T22:00:00Z")),
    ).toBe(false);
  });

  it("preserves the full date for a legacy end at midnight and distinguishes a new exclusive boundary", () => {
    const endsAt = "2026-12-09T22:00:00Z"; // December 10 at 00:00 Beirut.
    expect(expirationDate(endsAt)).toBe("2026-12-10");
    expect(effectiveSubscriptionEnd(endsAt).toISOString()).toBe(
      "2026-12-10T22:00:00.000Z",
    );
    expect(expirationDate(endsAt, true)).toBe("2026-12-09");
    expect(
      effectiveSubscriptionEnd(endsAt, "2026-11-10T10:00:00Z").toISOString(),
    ).toBe("2026-12-09T22:00:00.000Z");
  });

  it("gives purchases on the same calendar day the same full expiration date", () => {
    const early = activationPeriod(
      new Date("2026-11-09T22:01:00Z"),
      30,
      null,
      null,
    );
    const midnight = activationPeriod(
      new Date("2026-11-09T22:00:00Z"),
      30,
      null,
      null,
    );
    const late = activationPeriod(
      new Date("2026-11-10T21:59:00Z"),
      30,
      null,
      null,
    );
    expect(early.endsAt.toISOString()).toBe("2026-12-10T22:00:00.000Z");
    expect(late.endsAt).toEqual(early.endsAt);
    expect(midnight.endsAt).toEqual(early.endsAt);
    const subscription = {
      status: "ACTIVE",
      startsAt: late.startsAt.toISOString(),
      endsAt: late.endsAt.toISOString(),
      paidPeriodStartsAt: late.paidPeriodStartsAt.toISOString(),
    };
    expect(
      isSubscriptionUsable(subscription, new Date("2026-12-10T21:59:59Z")),
    ).toBe(true);
    expect(
      isSubscriptionUsable(subscription, new Date("2026-12-10T22:00:00Z")),
    ).toBe(false);
  });

  it("stores the exact paid cycle start independently of carried-forward access and duration arithmetic", () => {
    const current = {
      startsAt: "2026-11-10T14:00:00Z",
      endsAt: "2026-12-10T22:00:00Z",
      paidPeriodStartsAt: "2026-11-10T14:00:00Z",
    };
    const period = activationPeriod(
      new Date("2026-12-07T08:00:00Z"),
      30,
      current,
      null,
    );
    expect(period.startsAt.toISOString()).toBe(
      new Date(current.startsAt).toISOString(),
    );
    expect(period.paidPeriodStartsAt.toISOString()).toBe(
      "2026-12-10T22:00:00.000Z",
    );
    expect(period.endsAt.toISOString()).toBe("2027-01-09T22:00:00.000Z");
    expect(
      paidPeriodStart({
        startsAt: period.startsAt.toISOString(),
        endsAt: period.endsAt.toISOString(),
        paidPeriodStartsAt: period.paidPeriodStartsAt.toISOString(),
        isRenewal: true,
        durationDaysAtPurchase: 30,
      })!.toISOString(),
    ).toBe(period.paidPeriodStartsAt.toISOString());
  });
});
