import { describe, expect, it, jest } from "@jest/globals";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import {
  THROTTLER_LIMIT,
  THROTTLER_TTL,
} from "@nestjs/throttler/dist/throttler.constants";
import { ContentService } from "../src/domain/content/content.service";
import { PublicContentController } from "../src/domain/content/content.controller";
import { SubmitTestimonialDto } from "../src/domain/content/dto/content.dto";
import {
  normalizeReviewName,
  normalizeReviewPhone,
} from "../src/domain/content/review-normalization";

const input = {
  name: "  Sara   Smith  ",
  reviewerPhone: "(076) 000-000",
  rating: 5,
  quote: "A welcoming space to train.",
};

describe("public review inputs", () => {
  it("collapses whitespace while keeping the original name casing and Arabic", () => {
    expect(normalizeReviewName("  Sara\t SMITH  ")).toBe("Sara SMITH");
    expect(normalizeReviewName("  سارة   أحمد  ")).toBe("سارة أحمد");
  });

  it("canonicalizes local and international Lebanese numbers consistently", () => {
    for (const phone of [
      "76000000",
      "076000000",
      "+96176000000",
      "+961 (76) 000-000",
      "0096176000000",
      "96176000000",
    ]) {
      expect(normalizeReviewPhone(phone)).toBe("+96176000000");
    }
    expect(normalizeReviewPhone("03 123 456")).toBe("+9613123456");
    expect(normalizeReviewPhone("+44 7700 900123")).toBe("+447700900123");
  });

  it.each([
    "",
    "call me",
    "+9617600",
    "+961076000000",
    "00000000",
    "+96176000000ext",
  ])("rejects invalid phone %s", (phone) => {
    expect(normalizeReviewPhone(phone)).toBeNull();
  });

  it("requires every field, limits text and rejects fractional ratings", async () => {
    expect(
      (await validate(plainToInstance(SubmitTestimonialDto, {})))
        .map((error) => error.property)
        .sort(),
    ).toEqual(["name", "quote", "rating", "reviewerPhone"]);
    for (const patch of [
      { name: "ab" },
      { name: "a".repeat(101) },
      { quote: "short" },
      { quote: "a".repeat(2001) },
      { rating: 0 },
      { rating: 6 },
      { rating: 2.5 },
      { reviewerPhone: "+9617600" },
    ]) {
      expect(
        (
          await validate(
            plainToInstance(SubmitTestimonialDto, { ...input, ...patch }),
          )
        ).length,
      ).toBeGreaterThan(0);
    }
    const dto = plainToInstance(SubmitTestimonialDto, input);
    expect(await validate(dto)).toEqual([]);
    expect(dto.name).toBe("Sara Smith");
    expect(dto.reviewerPhone).toBe("+96176000000");
  });

  it("uses the existing throttler with five requests per fifteen minutes", () => {
    const handler = PublicContentController.prototype.submitTestimonial;
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, handler)).toBe(5);
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, handler)).toBe(
      900_000,
    );
  });
});

function harness(
  rows: {
    name: unknown;
    reviewerPhone: string | null;
    position: number;
  }[] = [],
) {
  const events: string[] = [];
  const create = jest.fn(async (_data: unknown) => {
    events.push("insert");
    return {};
  });
  const tx = {
    execute: jest.fn(async (_plan: unknown) => {
      events.push("lock");
    }),
    orm: {
      public: {
        Testimonials: {
          select: () => ({
            all: async () => {
              events.push("check");
              return rows;
            },
          }),
          create,
        },
      },
    },
  };
  const prisma = {
    raw: { sql: () => ({ affectedCount: () => ({ build: () => ({}) }) }) },
    runInTransaction: async (
      work: (context: typeof tx) => Promise<unknown>,
    ) => {
      const result = await work(tx);
      events.push("commit");
      return result;
    },
  };
  const revalidate = jest.fn();
  const service = new ContentService(
    prisma as never,
    {} as never,
    { request: revalidate } as never,
    {} as never,
  );
  return { service, create, events, revalidate };
}

describe("public review moderation and uniqueness", () => {
  it("locks before checking and saves normalized PENDING content in both locales", async () => {
    const { service, create, events, revalidate } = harness([
      {
        name: { en: "Another Member", ar: "عضوة أخرى" },
        reviewerPhone: null,
        position: 4,
      },
    ]);
    expect(await service.submitTestimonial(input)).toEqual({
      status: "PENDING",
    });
    expect(events).toEqual(["lock", "check", "insert", "commit"]);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: { en: "Sara Smith", ar: "Sara Smith" },
        quote: { en: input.quote, ar: input.quote },
        reviewerPhone: "+96176000000",
        rating: 5,
        status: "PENDING",
        source: "PUBLIC",
        position: 5,
      }),
    );
    expect(revalidate).not.toHaveBeenCalled();
  });

  it.each([
    [{ en: "sara   SMITH", ar: "سارة" }, null, "name"],
    [{ en: "Other", ar: " Sara SMITH " }, null, "name"],
    [{ en: "Other", ar: "أخرى" }, "76000000", "reviewerPhone"],
    [{ en: "Other", ar: "أخرى" }, "+961 (76) 000-000", "reviewerPhone"],
  ])(
    "rejects duplicates in legacy fields without inserting",
    async (name, reviewerPhone, field) => {
      const { service, create } = harness([
        { name, reviewerPhone: reviewerPhone as string | null, position: 0 },
      ]);
      await expect(service.submitTestimonial(input)).rejects.toMatchObject({
        status: 422,
        details: { [field as string]: ["reviewAlreadySubmitted"] },
      });
      expect(create).not.toHaveBeenCalled();
    },
  );
});
