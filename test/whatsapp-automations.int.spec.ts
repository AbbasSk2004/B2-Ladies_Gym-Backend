import type { TimestamptzString } from "@prisma/orm-postgres/target/codec-types";
import { PrismaService } from "../src/core/prisma/prisma.service";
import {
  asTimestamp,
  asVarchar,
  type MembershipStatus,
  type PaymentStatus,
} from "../src/core/prisma/types";
import {
  isWhatsAppBirthdayEligible,
  isWhatsAppReminderEligible,
  whatsAppBusinessDate,
} from "../src/domain/memberships/membership-whatsapp";
import { resetDatabase } from "./helpers/test-app";

describe("WhatsApp automation database eligibility", () => {
  let prisma: PrismaService;
  let memberId: string;
  let userId: string;
  let planId: string;
  let currentId: string;
  const now = new Date("2026-11-17T07:00:00Z");
  const expiry = "2026-11-20T10:00:00.000Z";
  const timestamp = (value: string | Date) =>
    asTimestamp<TimestamptzString<6>>(new Date(value));

  // These fixture adapters exercise targeted eligibility; no population scan remains.
  async function birthdayForFixture(database: PrismaService, date: Date) {
    const candidate = await isWhatsAppBirthdayEligible(
      database,
      memberId,
      whatsAppBusinessDate(date).year,
      date,
    );
    return candidate ? [candidate] : [];
  }

  async function reminderForFixture(database: PrismaService, date: Date) {
    const current = await database.orm.public.Subscriptions.select(
      "endsAt",
    ).first({ id: currentId });
    if (!current?.endsAt) return [];
    const expectedExpiry = new Date(current.endsAt).toISOString();
    const candidate = await isWhatsAppReminderEligible(
      database,
      currentId,
      expectedExpiry,
      date,
    );
    return candidate
      ? [{ ...candidate, subscriptionId: currentId, expectedExpiry }]
      : [];
  }

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.ping();
  });
  afterAll(async () => {
    await prisma.onModuleDestroy();
  });
  beforeEach(async () => {
    await resetDatabase(prisma);
    const user = await prisma.orm.public.Users.create({
      role: "MEMBER",
      firstName: asVarchar<80>("Sarah"),
      fatherName: asVarchar<80>("Elias"),
      familyName: asVarchar<80>("Khoury"),
      phone: asVarchar<32>("+96171111111"),
      phoneNormalized: asVarchar<20>("+96171111111"),
      updatedAt: timestamp(now),
    });
    userId = user.id;
    const member = await prisma.orm.public.Members.create({
      userId,
      birthDate: "1990-11-17",
      updatedAt: timestamp(now),
    });
    memberId = member.id;
    await consent(true, true);
    planId = await plan("Gym");
    currentId = await subscription(
      planId,
      "ACTIVE",
      "2026-10-21T10:00:00Z",
      expiry,
      "PAID",
    );
  });

  async function consent(
    birthday: boolean,
    membershipExpiry: boolean,
    phone = "+96171111111",
  ) {
    const value = JSON.stringify({
      phone,
      birthday,
      membershipExpiry,
      updatedAt: now.toISOString(),
    });
    await prisma.runtime().execute(
      prisma.raw.sql`
      UPDATE members SET whatsapp_consent = ${value}::jsonb WHERE id = ${memberId}::uuid
    `
        .affectedCount()
        .build(),
    );
  }
  async function plan(name: string) {
    const row = await prisma.orm.public.MembershipPlans.create({
      name: { en: name, ar: name },
      description: { en: "", ar: "" },
      period: "MONTHLY",
      durationDays: 30,
      priceMinor: 5500n,
      currencyCode: asVarchar<3>("USD"),
      entitlementMode: "NONE",
      benefits: [],
      limitations: [],
      status: "PUBLISHED",
      updatedAt: timestamp(now),
    });
    return row.id;
  }
  async function subscription(
    targetPlan: string,
    status: MembershipStatus,
    startsAt: string,
    endsAt: string,
    paymentStatus: PaymentStatus,
  ) {
    const row = await prisma.orm.public.Subscriptions.create({
      memberId,
      planId: targetPlan,
      status,
      startsAt: timestamp(startsAt),
      endsAt: timestamp(endsAt),
      approvedAt: status === "ACTIVE" ? timestamp(now) : null,
      durationDaysAtPurchase: 30,
      planNameSnapshot: { en: "Gym", ar: "Gym" },
      priceAtPurchaseMinor: 5500n,
      currencyAtPurchaseCode: asVarchar<3>("USD"),
      entitlementSnapshot: { mode: "NONE" },
      updatedAt: timestamp(now),
    });
    await prisma.orm.public.Payments.create({
      memberId,
      purpose: "MEMBERSHIP",
      method: "CASH",
      status: paymentStatus,
      subscriptionId: row.id,
      amountMinor: 5500n,
      currencyCode: asVarchar<3>("USD"),
      paidAt: paymentStatus === "PAID" ? timestamp(now) : null,
      updatedAt: timestamp(now),
    });
    return row.id;
  }

  it("includes a consented birthday without requiring a membership and skips missing dates", async () => {
    await prisma.orm.public.Subscriptions.where({ id: currentId }).update({
      status: "EXPIRED",
    });
    expect(await birthdayForFixture(prisma, now)).toEqual([
      { memberId, firstName: "Sarah", phone: "+96171111111" },
    ]);
    await prisma.orm.public.Members.where({ id: memberId }).update({
      birthDate: null,
    });
    expect(await birthdayForFixture(prisma, now)).toEqual([]);
  });

  it("rechecks the birthday date, queued year and consent before delivery", async () => {
    expect(
      await isWhatsAppBirthdayEligible(prisma, memberId, 2026, now),
    ).toEqual({
      memberId,
      firstName: "Sarah",
      phone: "+96171111111",
    });
    expect(
      await isWhatsAppBirthdayEligible(prisma, memberId, 2025, now),
    ).toBeNull();
    expect(
      await isWhatsAppBirthdayEligible(
        prisma,
        memberId,
        2026,
        new Date("2026-11-18T07:00:00Z"),
      ),
    ).toBeNull();
    await consent(false, true);
    expect(
      await isWhatsAppBirthdayEligible(prisma, memberId, 2026, now),
    ).toBeNull();
  });

  it("does not select invalid or unavailable phone numbers even with matching preferences", async () => {
    await prisma.orm.public.Users.where({ id: userId }).update({
      phoneNormalized: asVarchar<20>("invalid"),
    });
    await consent(true, true, "invalid");
    expect(await birthdayForFixture(prisma, now)).toEqual([]);
    expect(await reminderForFixture(prisma, now)).toEqual([]);
    await prisma.orm.public.Users.where({ id: userId }).update({
      phoneNormalized: asVarchar<20>(""),
    });
    await consent(true, true, "");
    expect(await birthdayForFixture(prisma, now)).toEqual([]);
    expect(await reminderForFixture(prisma, now)).toEqual([]);
  });

  it("honors opt-out, phone changes, archival and suspended accounts", async () => {
    await consent(false, false);
    expect(await birthdayForFixture(prisma, now)).toEqual([]);
    expect(await reminderForFixture(prisma, now)).toEqual([]);
    await consent(true, true, "+96172222222");
    expect(await reminderForFixture(prisma, now)).toEqual([]);
    await consent(true, true);
    await prisma.orm.public.Members.where({ id: memberId }).update({
      archivedAt: timestamp(now),
    });
    expect(await reminderForFixture(prisma, now)).toEqual([]);
    await prisma.orm.public.Members.where({ id: memberId }).update({
      archivedAt: null,
    });
    await prisma.orm.public.Users.where({ id: userId }).update({
      status: "SUSPENDED",
    });
    expect(await birthdayForFixture(prisma, now)).toEqual([]);
  });

  it("selects exactly three Beirut calendar days before expiry and no other date", async () => {
    const candidates = await reminderForFixture(prisma, now);
    expect(candidates.map((row) => row.subscriptionId)).toEqual([currentId]);
    expect(candidates[0]!.expectedExpiry).toBe(expiry);
    expect(candidates[0]!.expiryDate).toBe("2026-11-20");
    expect(
      await reminderForFixture(prisma, new Date("2026-11-16T21:30:00Z")),
    ).toEqual([]);
    expect(
      (await reminderForFixture(prisma, new Date("2026-11-16T22:30:00Z")))
        .length,
    ).toBe(1);
    expect(
      await reminderForFixture(prisma, new Date("2026-11-18T07:00:00Z")),
    ).toEqual([]);
  });

  it("suppresses a payment-confirmed consecutive future period and rechecks before delivery", async () => {
    expect(
      await isWhatsAppReminderEligible(prisma, currentId, expiry, now),
    ).not.toBeNull();
    const switchPlan = await plan("Next plan");
    await subscription(
      switchPlan,
      "ACTIVE",
      expiry,
      "2026-12-20T10:00:00Z",
      "PAID",
    );
    expect(await reminderForFixture(prisma, now)).toEqual([]);
    expect(
      await isWhatsAppReminderEligible(prisma, currentId, expiry, now),
    ).toBeNull();
  });

  it("suppresses the replaced original after a confirmed same-plan renewal", async () => {
    await prisma.orm.public.Subscriptions.where({ id: currentId }).update({
      status: "EXPIRED",
    });
    const renewal = await subscription(
      planId,
      "ACTIVE",
      "2026-10-21T10:00:00Z",
      "2026-12-20T10:00:00Z",
      "PAID",
    );
    await prisma.orm.public.Subscriptions.where({ id: renewal }).update({
      isRenewal: true,
    });
    expect(
      await isWhatsAppReminderEligible(prisma, currentId, expiry, now),
    ).toBeNull();
  });

  it.each([
    "PENDING_CASH",
    "FAILED",
    "REFUND_PENDING",
    "REFUNDED",
    "CANCELLED",
  ] as PaymentStatus[])(
    "does not count a future period with payment status %s",
    async (status) => {
      await subscription(
        await plan("Future"),
        "ACTIVE",
        expiry,
        "2026-12-20T10:00:00Z",
        status,
      );
      expect(
        await isWhatsAppReminderEligible(prisma, currentId, expiry, now),
      ).not.toBeNull();
    },
  );

  it("does not count pending cash approval, cancelled subscriptions or unrelated overlapping plans", async () => {
    const pending = await subscription(
      await plan("Future"),
      "PENDING_APPROVAL",
      expiry,
      "2026-12-20T10:00:00Z",
      "PENDING_CASH",
    );
    expect(
      await isWhatsAppReminderEligible(prisma, currentId, expiry, now),
    ).not.toBeNull();
    await prisma.orm.public.Subscriptions.where({ id: pending }).update({
      status: "CANCELLED",
    });
    expect(
      await isWhatsAppReminderEligible(prisma, currentId, expiry, now),
    ).not.toBeNull();
    await subscription(
      await plan("Overlap"),
      "ACTIVE",
      "2026-11-19T10:00:00Z",
      "2026-12-19T10:00:00Z",
      "PAID",
    );
    expect(
      await isWhatsAppReminderEligible(prisma, currentId, expiry, now),
    ).not.toBeNull();
    expect(
      await isWhatsAppReminderEligible(
        prisma,
        currentId,
        "2026-11-21T10:00:00Z",
        now,
      ),
    ).toBeNull();
  });

  it("applies March 1 policy and Beirut daylight-saving dates in the actual query", async () => {
    await prisma.orm.public.Members.where({ id: memberId }).update({
      birthDate: "1992-02-29",
    });
    expect(
      (await birthdayForFixture(prisma, new Date("2026-03-01T07:00:00Z")))
        .length,
    ).toBe(1);
    expect(
      await birthdayForFixture(prisma, new Date("2028-03-01T07:00:00Z")),
    ).toEqual([]);
    await prisma.orm.public.Subscriptions.where({ id: currentId }).update({
      startsAt: timestamp("2026-09-26T10:00:00Z"),
      endsAt: timestamp("2026-10-26T10:00:00Z"),
    });
    expect(
      (await reminderForFixture(prisma, new Date("2026-10-23T07:00:00Z")))
        .length,
    ).toBe(1);
  });
});
