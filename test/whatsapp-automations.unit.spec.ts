import {
  hasWhatsAppConsent,
  isBirthdayToday,
  isConfirmedConsecutiveRenewal,
  whatsAppBusinessDate,
  type RenewalPeriod,
} from "../src/domain/memberships/membership-whatsapp";

describe("WhatsApp business eligibility", () => {
  const phone = "+96171111111";
  const current = {
    id: "current",
    memberId: "member",
    planId: "plan",
    endsAt: "2026-11-20T10:00:00Z",
  };
  const next: RenewalPeriod = {
    id: "next",
    memberId: "member",
    planId: "plan",
    status: "ACTIVE",
    startsAt: current.endsAt,
    endsAt: "2026-12-20T10:00:00Z",
    approvedAt: "2026-11-16T10:00:00Z",
    isRenewal: true,
    durationDaysAtPurchase: 30,
    payments: [
      {
        memberId: "member",
        subscriptionId: "next",
        purpose: "MEMBERSHIP",
        status: "PAID",
        paidAt: "2026-11-16T10:00:00Z",
      },
    ],
  };

  it("uses Beirut today when UTC is still yesterday", () => {
    const now = new Date("2026-11-16T22:30:00Z");
    expect(whatsAppBusinessDate(now).toString()).toBe("2026-11-17");
    expect(isBirthdayToday("1990-11-17", now)).toBe(true);
    expect(isBirthdayToday("1990-11-16", now)).toBe(false);
  });

  it("skips missing and invalid birthdays", () => {
    expect(isBirthdayToday(null)).toBe(false);
    expect(isBirthdayToday("1990-02-30")).toBe(false);
    expect(isBirthdayToday("invalid")).toBe(false);
  });

  it("celebrates February 29 on March 1 only in non-leap years", () => {
    expect(
      isBirthdayToday("1992-02-29", new Date("2026-02-28T12:00:00Z")),
    ).toBe(false);
    expect(
      isBirthdayToday("1992-02-29", new Date("2026-03-01T12:00:00Z")),
    ).toBe(true);
    expect(
      isBirthdayToday("1992-02-29", new Date("2028-02-29T12:00:00Z")),
    ).toBe(true);
    expect(
      isBirthdayToday("1992-02-29", new Date("2028-03-01T12:00:00Z")),
    ).toBe(false);
  });

  it("uses calendar days over the Beirut daylight-saving change", () => {
    const today = whatsAppBusinessDate(new Date("2026-10-23T10:00:00Z"));
    const start = today.toZonedDateTime("Asia/Beirut").epochMilliseconds;
    const end = today
      .add({ days: 3 })
      .toZonedDateTime("Asia/Beirut").epochMilliseconds;
    expect(today.add({ days: 3 }).toString()).toBe("2026-10-26");
    expect(end - start).toBe(73 * 3_600_000);
  });

  it("requires separate birthday and utility consent bound to the normalized phone", () => {
    const consent = { phone, birthday: true, membershipExpiry: false };
    expect(hasWhatsAppConsent(consent, "71 111 111", "birthday")).toBe(true);
    expect(hasWhatsAppConsent(consent, phone, "membership-expiry")).toBe(false);
    expect(hasWhatsAppConsent(consent, "+96172222222", "birthday")).toBe(false);
    expect(hasWhatsAppConsent({ birthday: true }, phone, "birthday")).toBe(
      false,
    );
  });

  it.each([null, "", "invalid", "123"])(
    "skips unavailable recipient %p",
    (recipient) => {
      expect(
        hasWhatsAppConsent({ phone, birthday: true }, recipient, "birthday"),
      ).toBe(false);
    },
  );

  it("counts a payment-confirmed consecutive period", () => {
    expect(isConfirmedConsecutiveRenewal(current, next)).toBe(true);
  });

  it("recognizes carried-forward access without mistaking its raw start for the purchased start", () => {
    expect(
      isConfirmedConsecutiveRenewal(current, {
        ...next,
        startsAt: "2026-10-21T10:00:00Z",
      }),
    ).toBe(true);
  });

  it("counts an intentionally consecutive plan switch but excludes overlapping different plans", () => {
    expect(
      isConfirmedConsecutiveRenewal(current, {
        ...next,
        planId: "different",
        isRenewal: false,
      }),
    ).toBe(true);
    expect(
      isConfirmedConsecutiveRenewal(current, {
        ...next,
        planId: "different",
        startsAt: "2026-11-19T10:00:00Z",
      }),
    ).toBe(false);
    expect(
      isConfirmedConsecutiveRenewal(current, {
        ...next,
        planId: "different",
        startsAt: "2026-11-21T10:00:00Z",
      }),
    ).toBe(false);
  });

  it.each(["PENDING_PAYMENT", "PENDING_APPROVAL", "EXPIRED", "CANCELLED"])(
    "does not count subscription status %s",
    (status) => {
      expect(isConfirmedConsecutiveRenewal(current, { ...next, status })).toBe(
        false,
      );
    },
  );

  it.each([
    "PENDING_CASH",
    "REQUIRED",
    "PENDING",
    "FAILED",
    "CANCELLED",
    "REFUND_PENDING",
    "REFUNDED",
  ])("does not count payment status %s", (status) => {
    expect(
      isConfirmedConsecutiveRenewal(current, {
        ...next,
        payments: next.payments.map((payment) => ({ ...payment, status })),
      }),
    ).toBe(false);
  });

  it("requires a settled membership payment belonging to this exact subscription and member", () => {
    const payment = next.payments[0]!;
    for (const patch of [
      { subscriptionId: "other" },
      { memberId: "other" },
      { purpose: "CLASS" },
      { paidAt: null },
    ]) {
      expect(
        isConfirmedConsecutiveRenewal(current, {
          ...next,
          payments: [{ ...payment, ...patch }],
        }),
      ).toBe(false);
    }
    expect(
      isConfirmedConsecutiveRenewal(current, { ...next, approvedAt: null }),
    ).toBe(false);
    expect(
      isConfirmedConsecutiveRenewal(current, { ...next, memberId: "other" }),
    ).toBe(false);
    expect(
      isConfirmedConsecutiveRenewal(current, { ...next, id: "current" }),
    ).toBe(false);
  });
});
