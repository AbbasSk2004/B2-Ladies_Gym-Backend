import { loadConfiguration, redacted } from "../src/core/config/app-config";

describe("WhatsApp configuration", () => {
  const credentials = [
    "META_APP_ID",
    "META_APP_SECRET",
    "WHATSAPP_ACCESS_TOKEN",
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_BUSINESS_ACCOUNT_ID",
    "WHATSAPP_GRAPH_API_VERSION",
    "WHATSAPP_WEBHOOK_VERIFY_TOKEN",
    "WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID",
    "WHATSAPP_TOKEN_ENCRYPTION_KEY",
    "WHATSAPP_BIRTHDAY_TEMPLATE_NAME",
    "WHATSAPP_MEMBERSHIP_EXPIRY_TEMPLATE_NAME",
    "WHATSAPP_TEMPLATE_LANGUAGE",
  ] as const;
  const managed = [
    ...credentials,
    "WHATSAPP_AUTOMATIONS_ENABLED",
    "WHATSAPP_SIGNUP_VERIFICATION_ENABLED",
    "NODE_ENV",
    "DATABASE_URL",
    "MAIL_TRANSPORT",
    "MAIL_FROM",
    "SMTP_HOST",
    "PAYMENT_PROVIDER",
    "COOKIE_SECURE",
    "DEPLOYMENT_TOPOLOGY",
    "CORS_ALLOWED_ORIGINS",
    "FRONTEND_REVALIDATE_SECRET",
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",
  ] as const;
  let saved: Map<string, string | undefined>;

  beforeEach(() => {
    saved = new Map(managed.map((key) => [key, process.env[key]]));
    for (const key of managed) delete process.env[key];
    Object.assign(process.env, {
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://gym:pw@db.example.com:5432/ladies_gym",
      MAIL_TRANSPORT: "smtp",
      MAIL_FROM: "Gym <no-reply@b2-ladies-gym.com>",
      SMTP_HOST: "smtp.example.com",
      FRONTEND_REVALIDATE_SECRET: "test-revalidation-secret",
    });
  });

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("keeps production startup available without WhatsApp credentials", () => {
    const config = loadConfiguration();
    expect(config.isProduction).toBe(true);
    expect(config.whatsapp).toEqual({
      appId: "",
      appSecret: "",
      accessToken: "",
      phoneNumberId: "",
      businessAccountId: "",
      graphApiVersion: "",
      webhookVerifyToken: "",
      embeddedSignupConfigId: "",
      tokenEncryptionKey: "",
      signupVerificationEnabled: false,
      automationsEnabled: false,
      birthdayTemplateName: "",
      membershipExpiryTemplateName: "",
      templateLanguage: "",
    });
  });

  it("accepts a GET verification token without POST or outbound credentials", () => {
    process.env["WHATSAPP_WEBHOOK_VERIFY_TOKEN"] = "test-verification-token";
    const config = loadConfiguration();
    expect(config.whatsapp.webhookVerifyToken).toBe("test-verification-token");
    expect(config.whatsapp.appSecret).toBe("");
    expect(config.whatsapp.accessToken).toBe("");
    expect(config.whatsapp.phoneNumberId).toBe("");
  });

  it("accepts the POST app secret independently of GET and outbound credentials", () => {
    process.env["META_APP_SECRET"] = "test-app-secret";
    const config = loadConfiguration();
    expect(config.whatsapp.appSecret).toBe("test-app-secret");
    expect(config.whatsapp.webhookVerifyToken).toBe("");
    expect(config.whatsapp.accessToken).toBe("");
  });

  it("reads outbound credentials and metadata without requiring a webhook token", () => {
    Object.assign(process.env, {
      META_APP_ID: "123",
      WHATSAPP_ACCESS_TOKEN: "test-access-token",
      WHATSAPP_PHONE_NUMBER_ID: "456",
      WHATSAPP_BUSINESS_ACCOUNT_ID: "789",
      WHATSAPP_GRAPH_API_VERSION: "v23.0",
    });
    const config = loadConfiguration();
    expect(config.whatsapp).toMatchObject({
      appId: "123",
      accessToken: "test-access-token",
      phoneNumberId: "456",
      businessAccountId: "789",
      graphApiVersion: "v23.0",
      appSecret: "",
      webhookVerifyToken: "",
    });
  });

  it("treats blank optional credentials as unset", () => {
    for (const key of credentials) process.env[key] = "   ";
    expect(
      Object.entries(loadConfiguration().whatsapp)
        .filter(([name]) => !name.endsWith("Enabled"))
        .map(([, value]) => value),
    ).toEqual(Array.from({ length: 12 }, () => ""));
  });

  it("rejects malformed Graph API versions without echoing their value", () => {
    const value = "https://example.com/accidental-secret";
    process.env["WHATSAPP_GRAPH_API_VERSION"] = value;
    expect(loadConfiguration).toThrow(/WHATSAPP_GRAPH_API_VERSION/);
    try {
      loadConfiguration();
    } catch (error) {
      expect((error as Error).message).not.toContain(value);
    }
  });

  it("redacts all three independent credentials in startup logs", () => {
    Object.assign(process.env, {
      META_APP_SECRET: "test-app-secret",
      WHATSAPP_ACCESS_TOKEN: "test-access-token",
      WHATSAPP_WEBHOOK_VERIFY_TOKEN: "test-verification-token",
    });
    const banner = redacted(loadConfiguration());
    expect(banner["whatsapp"]).toMatchObject({
      appSecret: "<redacted>",
      accessToken: "<redacted>",
      webhookVerifyToken: "<redacted>",
    });
    const serialized = JSON.stringify(banner);
    expect(serialized).not.toContain("test-app-secret");
    expect(serialized).not.toContain("test-access-token");
    expect(serialized).not.toContain("test-verification-token");
  });

  it("validates and redacts the token encryption key", () => {
    process.env.WHATSAPP_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString(
      "base64",
    );
    expect(
      (redacted(loadConfiguration()).whatsapp as Record<string, unknown>)
        .tokenEncryptionKey,
    ).toBe("<redacted>");
    process.env.WHATSAPP_TOKEN_ENCRYPTION_KEY = "invalid-secret";
    expect(loadConfiguration).toThrow(/WHATSAPP_TOKEN_ENCRYPTION_KEY/);
  });
});
