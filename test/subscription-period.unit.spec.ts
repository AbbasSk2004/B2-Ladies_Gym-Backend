import {
  activationPeriod,
  effectiveSubscriptionEnd,
  isSubscriptionUsable,
  paidPeriodStart,
} from "../src/domain/memberships/subscription-period";

describe("subscription activation periods", () => {
  const now = new Date("2026-10-26T10:00:00.000Z");
  const DAY = 86_400_000;
  const current = {
    startsAt: new Date(now.getTime() - 25 * DAY).toISOString(),
    endsAt: new Date(now.getTime() + 5 * DAY).toISOString(),
  };

  it("starts immediately without an active plan", () => {
    const period = activationPeriod(now, 30, null, null);
    expect(period.startsAt).toEqual(now);
    expect(period.endsAt.toISOString()).toBe("2026-11-25T22:00:00.000Z");
  });

  it("adds renewal days after the current end while preserving today’s access", () => {
    const period = activationPeriod(now, 30, current, null);
    expect(period.startsAt.toISOString()).toBe(current.startsAt);
    expect(period.paidPeriodStartsAt.toISOString()).toBe(
      "2026-10-31T22:00:00.000Z",
    );
    expect(period.endsAt.toISOString()).toBe("2026-11-30T22:00:00.000Z");
    expect(
      isSubscriptionUsable(
        {
          status: "ACTIVE",
          startsAt: period.startsAt.toISOString(),
          endsAt: period.endsAt.toISOString(),
        },
        now,
      ),
    ).toBe(true);
  });

  it("defers a different plan until the selected active end", () => {
    const period = activationPeriod(now, 30, null, current.endsAt);
    expect(period.startsAt.toISOString()).toBe("2026-10-31T22:00:00.000Z");
    expect(period.endsAt.toISOString()).toBe("2026-11-30T22:00:00.000Z");
  });

  it("separates carried-forward access from the newly purchased allowance cycle", () => {
    const period = activationPeriod(now, 30, current, null);
    expect(
      paidPeriodStart({
        startsAt: period.startsAt.toISOString(),
        endsAt: period.endsAt.toISOString(),
        paidPeriodStartsAt: period.paidPeriodStartsAt.toISOString(),
        isRenewal: true,
        durationDaysAtPurchase: 30,
      })!.toISOString(),
    ).toBe("2026-10-31T22:00:00.000Z");
    expect(
      paidPeriodStart({
        ...current,
        isRenewal: false,
        durationDaysAtPurchase: 30,
      })!.toISOString(),
    ).toBe(current.startsAt);
  });

  it("starts immediately when the previous end has already passed", () => {
    const ended = { ...current, endsAt: "2026-10-25T10:00:00.000Z" };
    expect(activationPeriod(now, 30, ended, ended.endsAt).startsAt).toEqual(
      now,
    );
  });

  it("chains another renewal of an already scheduled same plan without starting early", () => {
    const scheduled = {
      startsAt: current.endsAt,
      endsAt: new Date(Date.parse(current.endsAt) + 30 * DAY).toISOString(),
    };
    const period = activationPeriod(now, 30, scheduled, null);
    expect(period.startsAt.toISOString()).toBe(scheduled.startsAt);
    expect(period.endsAt.toISOString()).toBe("2026-12-30T22:00:00.000Z");
  });

  it("grants access at the start boundary and refuses it at the end boundary", () => {
    const subscription = { status: "ACTIVE", ...current };
    expect(
      isSubscriptionUsable(
        subscription,
        new Date(Date.parse(current.startsAt) - 1),
      ),
    ).toBe(false);
    expect(isSubscriptionUsable(subscription, new Date(current.startsAt))).toBe(
      true,
    );
    expect(isSubscriptionUsable(subscription, new Date(current.endsAt))).toBe(
      true,
    );
    expect(
      isSubscriptionUsable(
        subscription,
        effectiveSubscriptionEnd(current.endsAt),
      ),
    ).toBe(false);
    expect(
      isSubscriptionUsable(
        { ...subscription, status: "PENDING_APPROVAL" },
        now,
      ),
    ).toBe(false);
    expect(isSubscriptionUsable({ ...subscription, startsAt: null }, now)).toBe(
      false,
    );
  });
});
