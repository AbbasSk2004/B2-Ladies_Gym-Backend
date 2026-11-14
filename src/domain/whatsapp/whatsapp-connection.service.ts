import { Inject, Injectable } from "@nestjs/common";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import { AppError } from "../../core/errors/app-error";
import { ErrorCode } from "../../core/errors/error-codes";
import { PrismaService } from "../../core/prisma/prisma.service";
import type { TxContext } from "../../core/prisma/db";
import { normalizePhone } from "../../core/util/normalize";
import { parseWhatsAppContactChanges } from "./whatsapp-contact-sync";
import {
  isRecord,
  WhatsAppGraphClient,
  WhatsAppGraphError,
} from "./whatsapp-graph";

const REQUIRED_SCOPES = [
  "whatsapp_business_management",
  "whatsapp_business_messaging",
];
const SYNC_WINDOW_MS = 24 * 60 * 60_000;
const unavailable = (message: string) =>
  new AppError(ErrorCode.SERVICE_UNAVAILABLE, { message });
const conflict = (message: string) =>
  new AppError(ErrorCode.CONFLICT, { message });

export function encryptWhatsAppToken(
  token: string,
  key: string,
  context: string,
): string {
  const secret = Buffer.from(key, "base64");
  if (secret.length !== 32)
    throw unavailable("WhatsApp token encryption key is not configured");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  cipher.setAAD(Buffer.from(context));
  const encrypted = Buffer.concat([
    cipher.update(token, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    encrypted.toString("base64"),
  ].join(".");
}

export function decryptWhatsAppToken(
  encrypted: string,
  key: string,
  context: string,
): string {
  try {
    const [version, iv, tag, ciphertext, extra] = encrypted.split(".");
    const secret = Buffer.from(key, "base64");
    if (
      version !== "v1" ||
      !iv ||
      !tag ||
      !ciphertext ||
      extra ||
      secret.length !== 32
    )
      throw new Error("invalid");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      secret,
      Buffer.from(iv, "base64"),
    );
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw unavailable(
      "WhatsApp credentials cannot be decrypted; reconnect with the original encryption key",
    );
  }
}

export interface WhatsAppCredentials {
  accessToken: string;
  businessAccountId: string;
  phoneNumberId: string;
  expiresAt: string;
  coexistence: boolean;
  automationsEnabled: boolean;
}

export interface CompleteWhatsAppSignup {
  attemptId: string;
  code: string;
  wabaId: string;
  phoneNumberId?: string;
  historySharing: boolean;
}

export function whatsAppSyncProgress(value: Record<string, unknown>) {
  const batches = Array.isArray(value.history) ? value.history : [];
  let progress = 0;
  let denied = false;
  const phases: Record<string, number> = {};
  for (const batch of [value, ...batches]) {
    if (!isRecord(batch)) continue;
    const metadata = isRecord(batch.metadata) ? batch.metadata : {};
    const validOrdering =
      typeof metadata.phase === "number" &&
      [0, 1, 2].includes(metadata.phase) &&
      typeof metadata.chunk_order === "number" &&
      Number.isSafeInteger(metadata.chunk_order) &&
      metadata.chunk_order >= 0;
    if (
      batch !== value &&
      validOrdering &&
      Number.isInteger(metadata.progress) &&
      typeof metadata.progress === "number" &&
      metadata.progress >= 0 &&
      metadata.progress <= 100
    )
      progress = Math.max(progress, metadata.progress);
    if (batch !== value && validOrdering)
      phases[String(metadata.phase)] = Math.max(
        phases[String(metadata.phase)] ?? 0,
        metadata.chunk_order as number,
      );
    if (Array.isArray(batch.errors))
      denied ||= batch.errors.some(
        (error) => isRecord(error) && Number(error.code) === 2593109,
      );
  }
  return { progress, denied, phases };
}

/** Only operational fields leave the admin endpoint; raw sync payloads stay private. */
export function safeWhatsAppSync(value: unknown) {
  if (!isRecord(value)) return null;
  const result: Record<string, unknown> = {};
  if (typeof value.historySharing === "boolean")
    result.historySharing = value.historySharing;
  const statuses = [
    "STARTING",
    "REQUESTED",
    "RECEIVING",
    "COMPLETE",
    "NOT_SHARED",
    "REJECTED",
    "UNKNOWN",
  ];
  for (const name of ["contacts", "history"]) {
    const state = value[name];
    if (!isRecord(state)) continue;
    let status =
      typeof state.status === "string" && statuses.includes(state.status)
        ? state.status
        : "UNKNOWN";
    const unsupportedCompletion =
      status === "COMPLETE" &&
      (name === "contacts" ||
        state.completionEvidence !== "HISTORY_PROGRESS_100");
    // Meta documents no contact completion marker. Legacy generic progress was
    // not authoritative; history completion now carries explicit evidence.
    if (unsupportedCompletion) status = "RECEIVING";
    const safe: Record<string, unknown> = { status };
    if (
      name === "history" &&
      !unsupportedCompletion &&
      typeof state.progress === "number" &&
      Number.isInteger(state.progress) &&
      state.progress >= 0 &&
      state.progress <= 100
    )
      safe.progress = state.progress;
    if (
      typeof state.batches === "number" &&
      Number.isSafeInteger(state.batches) &&
      state.batches >= 0
    )
      safe.batches = state.batches;
    for (const field of ["startedAt", "updatedAt"]) {
      if (
        typeof state[field] === "string" &&
        Number.isFinite(Date.parse(state[field]))
      )
        safe[field] = new Date(state[field]).toISOString();
    }
    if (
      typeof state.requestId === "string" &&
      /^[a-zA-Z0-9_.:-]{1,128}$/.test(state.requestId)
    )
      safe.requestId = state.requestId;
    if (
      typeof state.errorCode === "string" &&
      /^[a-zA-Z0-9_]{1,48}$/.test(state.errorCode)
    )
      safe.errorCode = state.errorCode;
    if (name === "history" && isRecord(state.phases)) {
      safe.phases = Object.fromEntries(
        Object.entries(state.phases).filter(
          ([key, order]) =>
            ["0", "1", "2"].includes(key) &&
            typeof order === "number" &&
            Number.isSafeInteger(order) &&
            order >= 0,
        ),
      );
    }
    if (name === "contacts")
      safe.materialization =
        state.materialization === "ACTIVE"
          ? "ACTIVE"
          : "AWAITING_SCHEMA_APPROVAL";
    if (name === "contacts") {
      for (const field of ["validatedContacts", "invalidContacts"]) {
        const count = state[field];
        if (
          typeof count === "number" &&
          Number.isSafeInteger(count) &&
          count >= 0
        )
          safe[field] = count;
      }
    }
    result[name] = safe;
  }
  return result;
}

@Injectable()
export class WhatsAppConnectionService {
  // Only successful schema discovery is stable. Credentials, consent and
  // connection state are still read for each operation; missing tables retry.
  private schemaReady = false;
  private directoryReady = false;
  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: WhatsAppGraphClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async webhookReady(): Promise<boolean> {
    if (
      !this.config.whatsapp.appSecret ||
      !this.config.whatsapp.webhookVerifyToken
    )
      return false;
    if (this.schemaReady) return true;
    const [row] = await this.prisma.runtime().query(
      this.prisma.raw.sql`
      SELECT to_regclass('public.whatsapp_inbox') IS NOT NULL
        AND to_regclass('public.whatsapp_outbox') IS NOT NULL
        AND to_regclass('public.whatsapp_connections') IS NOT NULL AS ready
    `
        .returnsRow({ ready: "pg/bool@1" })
        .build(),
    );
    this.schemaReady = row?.ready === true;
    return this.schemaReady;
  }

  private async connection() {
    const [row] = await this.prisma.runtime().query(
      this.prisma.raw.sql`
      SELECT business_account_id AS "businessAccountId", phone_number_id AS "phoneNumberId",
        display_phone AS "displayPhone", token_encrypted AS "tokenEncrypted",
        expires_at::text AS "expiresAt", connected_at::text AS "connectedAt",
        coexistence, automations_enabled AS "automationsEnabled", sync
      FROM whatsapp_connections WHERE id = 'primary'
    `
        .returnsRow({
          businessAccountId: "pg/text@1",
          phoneNumberId: "pg/text@1",
          displayPhone: "pg/text@1",
          tokenEncrypted: "pg/text@1",
          expiresAt: "pg/text@1",
          connectedAt: "pg/text@1",
          coexistence: "pg/bool@1",
          automationsEnabled: "pg/bool@1",
          sync: "pg/jsonb@1",
        })
        .build(),
    );
    return row ?? null;
  }

  async getStatus() {
    const webhookReady = await this.webhookReady();
    const [directory] = this.directoryReady
      ? [{ ready: true }]
      : webhookReady
        ? await this.prisma.runtime().query(
            this.prisma.raw.sql`
          SELECT to_regclass('public.whatsapp_contacts') IS NOT NULL AS ready
        `
              .returnsRow({ ready: "pg/bool@1" })
              .build(),
          )
        : [];
    if (directory?.ready) this.directoryReady = true;
    const row = webhookReady ? await this.connection() : null;
    const [activity] =
      webhookReady && row
        ? await this.prisma.runtime().query(
            this.prisma.raw.sql`
      SELECT count(*)::int AS received,
        count(*) FILTER (WHERE status='PROCESSED')::int AS processed,
        count(*) FILTER (WHERE status='FAILED')::int AS failed,
        count(*) FILTER (WHERE status IN ('PENDING','PROCESSING'))::int AS pending,
        max(processed_at) FILTER (WHERE status='PROCESSED')::text AS "lastProcessedAt",
        count(*) FILTER (WHERE event_type='smb_message_echoes')::int AS "echoReceived",
        count(*) FILTER (WHERE event_type='smb_message_echoes' AND status='PROCESSED' AND last_error IS NULL)::int AS "echoProcessed",
        count(*) FILTER (WHERE event_type='smb_message_echoes' AND status='FAILED')::int AS "echoFailed",
        count(*) FILTER (WHERE event_type='smb_message_echoes' AND last_error IN ('INVALID_ECHO_ITEMS','INVALID_COEXISTENCE_METADATA'))::int AS "echoInvalidBatches",
        max(processed_at) FILTER (WHERE event_type='smb_message_echoes' AND status='PROCESSED' AND last_error IS NULL)::text AS "lastEchoAt"
      FROM whatsapp_inbox WHERE business_account_id=${row.businessAccountId}
        AND (phone_number_id=${row.phoneNumberId} OR phone_number_id IS NULL)
      `
              .returnsRow({
                received: "pg/int4@1",
                processed: "pg/int4@1",
                failed: "pg/int4@1",
                pending: "pg/int4@1",
                lastProcessedAt: "pg/text@1",
                echoReceived: "pg/int4@1",
                echoProcessed: "pg/int4@1",
                echoFailed: "pg/int4@1",
                echoInvalidBatches: "pg/int4@1",
                lastEchoAt: "pg/text@1",
              })
              .build(),
          )
        : [];
    return {
      appId: this.config.whatsapp.appId,
      configId: this.config.whatsapp.embeddedSignupConfigId,
      graphApiVersion: this.config.whatsapp.graphApiVersion,
      webhookReady,
      automationsAllowed: this.config.whatsapp.automationsEnabled,
      signupVerificationEnabled: this.config.whatsapp.signupVerificationEnabled,
      readiness: {
        signupConfigured: Boolean(
          this.config.whatsapp.appId &&
          this.config.whatsapp.appSecret &&
          this.config.whatsapp.embeddedSignupConfigId &&
          this.config.whatsapp.graphApiVersion &&
          this.config.whatsapp.tokenEncryptionKey,
        ),
        webhookStorageReady: webhookReady,
        processingMode: "EVENT_DRIVEN" as const,
        lastProcessedAt: activity?.lastProcessedAt
          ? new Date(activity.lastProcessedAt).toISOString()
          : null,
        providerEligibility: "UNVERIFIED" as const,
        subscriptions: "UNVERIFIED" as const,
        contactMaterialization: directory?.ready
          ? ("ACTIVE" as const)
          : ("UNAVAILABLE" as const),
        signedEventsReceived: activity?.received ?? 0,
        processedEvents: activity?.processed ?? 0,
        failedEvents: activity?.failed ?? 0,
        pendingEvents: activity?.pending ?? 0,
        echoes: {
          received: activity?.echoReceived ?? 0,
          processed: activity?.echoProcessed ?? 0,
          failed: activity?.echoFailed ?? 0,
          invalidBatches: activity?.echoInvalidBatches ?? 0,
          lastProcessedAt: activity?.lastEchoAt
            ? new Date(activity.lastEchoAt).toISOString()
            : null,
        },
      },
      connection: row
        ? {
            businessAccountId: row.businessAccountId,
            phoneNumberId: row.phoneNumberId,
            displayPhone: row.displayPhone,
            expiresAt: new Date(row.expiresAt).toISOString(),
            connectedAt: new Date(row.connectedAt).toISOString(),
            coexistence: row.coexistence,
            automationsEnabled: row.automationsEnabled,
            sync: safeWhatsAppSync(row.sync),
          }
        : null,
    };
  }

  async credentials(): Promise<WhatsAppCredentials | null> {
    const row = await this.connection();
    if (!row || !row.coexistence || Date.parse(row.expiresAt) <= Date.now())
      return null;
    return {
      accessToken: decryptWhatsAppToken(
        row.tokenEncrypted,
        this.config.whatsapp.tokenEncryptionKey,
        `${row.businessAccountId}:${row.phoneNumberId}`,
      ),
      businessAccountId: row.businessAccountId,
      phoneNumberId: row.phoneNumberId,
      expiresAt: new Date(row.expiresAt).toISOString(),
      coexistence: row.coexistence,
      automationsEnabled: row.automationsEnabled,
    };
  }

  async startSignup(adminId: string) {
    const cfg = this.config.whatsapp;
    if (
      !cfg.appId ||
      !cfg.appSecret ||
      !cfg.embeddedSignupConfigId ||
      !cfg.tokenEncryptionKey
    )
      throw unavailable("WhatsApp Embedded Signup configuration is incomplete");
    if (!(await this.webhookReady()))
      throw unavailable(
        "Durable WhatsApp webhook must be ready before connecting",
      );
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    await this.prisma.runtime().execute(
      this.prisma.raw.sql`
      INSERT INTO whatsapp_signup_attempts (id, admin_id, expires_at)
      VALUES (${id}::uuid, ${adminId}::uuid, ${expiresAt}::timestamptz)
    `
        .affectedCount()
        .build(),
    );
    return { attemptId: id, expiresAt };
  }

  async completeSignup(adminId: string, input: CompleteWhatsAppSignup) {
    if (!(await this.webhookReady()))
      throw unavailable("Durable WhatsApp webhook is unavailable");
    const existing = await this.connection();
    if (
      existing &&
      (existing.businessAccountId !== input.wabaId ||
        (input.phoneNumberId && existing.phoneNumberId !== input.phoneNumberId))
    )
      throw conflict(
        "A different WhatsApp account is already connected; existing credentials were preserved",
      );
    const codeHash = createHash("sha256").update(input.code).digest("hex");
    const claimed = await this.prisma.runtime().query(
      this.prisma.raw.sql`
      UPDATE whatsapp_signup_attempts SET claimed_at = now(), code_hash = ${codeHash}
      WHERE id = ${input.attemptId}::uuid AND admin_id = ${adminId}::uuid
        AND expires_at > now() AND claimed_at IS NULL AND completed_at IS NULL
      RETURNING id
    `
        .returnsRow({ id: "pg/uuid@1" })
        .build(),
    );
    if (!claimed.length) {
      const [done] = await this.prisma.runtime().query(
        this.prisma.raw.sql`
        SELECT completed_at IS NOT NULL AS completed FROM whatsapp_signup_attempts
        WHERE id = ${input.attemptId}::uuid AND admin_id = ${adminId}::uuid AND code_hash = ${codeHash}
      `
          .returnsRow({ completed: "pg/bool@1" })
          .build(),
      );
      if (done?.completed) return this.getStatus();
      throw conflict(
        "Signup attempt expired or already processing; start a new connection attempt if interrupted",
      );
    }
    try {
      const cfg = this.config.whatsapp;
      const exchange = await this.graph.request(
        "oauth/access_token",
        `${cfg.appId}|${cfg.appSecret}`,
        {
          query: {
            client_id: cfg.appId,
            client_secret: cfg.appSecret,
            code: input.code,
          },
        },
      );
      if (typeof exchange.access_token !== "string" || !exchange.access_token)
        throw unavailable("Meta did not return an access token");
      const token = exchange.access_token;
      const inspected = await this.graph.request(
        "debug_token",
        `${cfg.appId}|${cfg.appSecret}`,
        { query: { input_token: token } },
      );
      const debug = isRecord(inspected.data) ? inspected.data : {};
      const scopes = Array.isArray(debug.scopes) ? debug.scopes : [];
      if (
        debug.is_valid !== true ||
        String(debug.app_id) !== cfg.appId ||
        !REQUIRED_SCOPES.every((scope) => scopes.includes(scope)) ||
        (typeof debug.type === "string" && debug.type !== "SYSTEM_USER")
      )
        throw unavailable(
          "Meta token does not match this application and required system-user permissions",
        );
      const expiry = [debug.expires_at, debug.data_access_expires_at].filter(
        (value): value is number => typeof value === "number" && value > 0,
      );
      if (typeof exchange.expires_in === "number" && exchange.expires_in > 0)
        expiry.push(Date.now() / 1000 + exchange.expires_in);
      if (!expiry.length || Math.min(...expiry) * 1000 <= Date.now())
        throw unavailable("Meta token expiration could not be verified");
      const expiresAt = new Date(Math.min(...expiry) * 1000).toISOString();
      const phones = await this.graph.list(
        `${input.wabaId}/phone_numbers`,
        token,
        "id,display_phone_number,is_on_biz_app,platform_type",
      );
      const phone = input.phoneNumberId
        ? phones.find((item) => item.id === input.phoneNumberId)
        : phones.length === 1
          ? phones[0]
          : undefined;
      if (
        !phone ||
        typeof phone.id !== "string" ||
        phone.is_on_biz_app !== true ||
        phone.platform_type !== "CLOUD_API"
      )
        throw unavailable(
          "The verified phone is not connected through WhatsApp Business App Coexistence",
        );
      const displayPhone =
        typeof phone.display_phone_number === "string"
          ? normalizePhone(phone.display_phone_number)
          : null;
      if (!displayPhone)
        throw unavailable("Meta did not return a valid business phone");
      const phoneId = phone.id;
      // No /register, /deregister, migration, or mobile-app disconnect requests.
      await this.graph.request(`${input.wabaId}/subscribed_apps`, token, {
        method: "POST",
        body: {},
      });
      const apps = await this.graph.list(
        `${input.wabaId}/subscribed_apps`,
        token,
        "whatsapp_business_api_data",
      );
      if (
        !apps.some(
          (item) =>
            isRecord(item.whatsapp_business_api_data) &&
            String(item.whatsapp_business_api_data.id) === cfg.appId,
        )
      )
        throw unavailable(
          "Meta application subscription could not be confirmed",
        );
      const encrypted = encryptWhatsAppToken(
        token,
        cfg.tokenEncryptionKey,
        `${input.wabaId}:${phoneId}`,
      );
      await this.prisma.runInTransaction(async (tx) => {
        const updated = await tx.query(
          this.prisma.raw.sql`
          INSERT INTO whatsapp_connections (id, business_account_id, phone_number_id, display_phone,
            token_encrypted, expires_at, connected_at, coexistence, automations_enabled, sync)
          VALUES ('primary', ${input.wabaId}, ${phoneId}, ${displayPhone}, ${encrypted},
            ${expiresAt}::timestamptz, now(), true, false, ${JSON.stringify({ historySharing: input.historySharing })}::jsonb)
          ON CONFLICT (id) DO UPDATE SET token_encrypted = EXCLUDED.token_encrypted,
            expires_at = EXCLUDED.expires_at, display_phone = EXCLUDED.display_phone,
            connected_at = CASE WHEN whatsapp_connections.coexistence THEN whatsapp_connections.connected_at ELSE EXCLUDED.connected_at END,
            sync = CASE WHEN whatsapp_connections.coexistence THEN whatsapp_connections.sync ELSE EXCLUDED.sync END,
            coexistence = true, automations_enabled = false
          WHERE whatsapp_connections.business_account_id = EXCLUDED.business_account_id
            AND whatsapp_connections.phone_number_id = EXCLUDED.phone_number_id
          RETURNING id
        `
            .returnsRow({ id: "pg/text@1" })
            .build(),
        );
        if (!updated.length)
          throw conflict("Another WhatsApp account was connected concurrently");
        await tx.execute(
          this.prisma.raw.sql`
          UPDATE whatsapp_signup_attempts SET completed_at = now() WHERE id = ${input.attemptId}::uuid
        `
            .affectedCount()
            .build(),
        );
      });
      await this.requestSync({ historySharing: input.historySharing });
      return this.getStatus();
    } catch (error) {
      if (error instanceof WhatsAppGraphError) throw unavailable(error.message);
      throw error;
    }
  }

  async requestSync(input: { historySharing: boolean }) {
    if (!(await this.webhookReady()))
      throw unavailable(
        "Durable WhatsApp webhook must be ready before synchronization",
      );
    const row = await this.connection();
    const credentials = await this.credentials();
    if (!row || !credentials)
      throw unavailable("Reconnect WhatsApp before synchronization");
    if (
      input.historySharing &&
      (!isRecord(row.sync) || row.sync.historySharing !== true)
    )
      throw conflict(
        "History was not shared during this onboarding; that choice was preserved",
      );
    if (Date.now() > Date.parse(row.connectedAt) + SYNC_WINDOW_MS) {
      const sync = isRecord(row.sync) ? row.sync : {};
      if (!sync.contacts || (input.historySharing && !sync.history))
        throw conflict(
          "Meta synchronization deadline passed; a new authorized onboarding is required",
        );
      return this.getStatus();
    }
    await this.startSyncType("smb_app_state_sync", credentials);
    if (input.historySharing) await this.startSyncType("history", credentials);
    else
      await this.prisma.runtime().execute(
        this.prisma.raw.sql`
      UPDATE whatsapp_connections SET sync = jsonb_set(sync, '{history}', '{"status":"NOT_SHARED"}'::jsonb)
      WHERE id = 'primary' AND NOT (sync ? 'history')
    `
          .affectedCount()
          .build(),
      );
    return this.getStatus();
  }

  private async startSyncType(
    type: "smb_app_state_sync" | "history",
    credentials: WhatsAppCredentials,
  ) {
    const name = type === "history" ? "history" : "contacts";
    const claimed = await this.prisma.runtime().query(
      this.prisma.raw.sql`
      UPDATE whatsapp_connections SET sync = jsonb_set(sync, ARRAY[${name}],
        jsonb_build_object('status','STARTING','startedAt',now()))
      WHERE id = 'primary' AND (NOT (sync ? ${name}) OR sync->${name}->>'status' = 'REJECTED') RETURNING id
    `
        .returnsRow({ id: "pg/text@1" })
        .build(),
    );
    if (!claimed.length) return;
    try {
      const response = await this.graph.request(
        `${credentials.phoneNumberId}/smb_app_data`,
        credentials.accessToken,
        {
          method: "POST",
          body: { messaging_product: "whatsapp", sync_type: type },
        },
      );
      if (typeof response.request_id !== "string")
        throw new WhatsAppGraphError("SYNC_RESPONSE", false, true);
      await this.prisma.runtime().execute(
        this.prisma.raw.sql`
        UPDATE whatsapp_connections SET sync = jsonb_set(sync, ARRAY[${name}],
          (sync->${name}) || jsonb_build_object('requestId',${response.request_id}::text,
            'status', CASE WHEN sync->${name}->>'status' = 'STARTING' THEN 'REQUESTED' ELSE sync->${name}->>'status' END))
        WHERE id = 'primary'
      `
          .affectedCount()
          .build(),
      );
    } catch (error) {
      const status =
        error instanceof WhatsAppGraphError && !error.ambiguous
          ? "REJECTED"
          : "UNKNOWN";
      const code =
        error instanceof WhatsAppGraphError ? error.code : "PERSISTENCE";
      await this.prisma.runtime().execute(
        this.prisma.raw.sql`
        UPDATE whatsapp_connections SET sync = jsonb_set(sync, ARRAY[${name}],
          (sync->${name}) || jsonb_build_object('status',${status}::text,'errorCode',${code}::text)) WHERE id = 'primary'
      `
          .affectedCount()
          .build(),
      );
      throw unavailable(
        `WhatsApp ${name} synchronization ${status.toLowerCase()}; inspect connection status before retrying`,
      );
    }
  }

  async approvedTemplates(
    credentials: WhatsAppCredentials,
    deadlineAt?: number,
  ) {
    return this.graph.list(
      `${credentials.businessAccountId}/message_templates`,
      credentials.accessToken,
      "name,status,language,category,components",
      deadlineAt,
    );
  }

  async setAutomations(enabled: boolean) {
    if (enabled) {
      if (
        !this.config.whatsapp.automationsEnabled ||
        !(await this.webhookReady())
      )
        throw unavailable(
          "Production automation feature and durable webhook must be enabled first",
        );
      const credentials = await this.credentials();
      if (!credentials)
        throw unavailable("WhatsApp connection or token expired");
      const cfg = this.config.whatsapp;
      const templates = await this.approvedTemplates(credentials);
      if (
        !cfg.birthdayTemplateName ||
        !cfg.membershipExpiryTemplateName ||
        ![cfg.birthdayTemplateName, cfg.membershipExpiryTemplateName].every(
          (name) =>
            templates.some(
              (template) =>
                template.name === name &&
                template.language === cfg.templateLanguage &&
                template.status === "APPROVED",
            ),
        )
      )
        throw unavailable(
          "Both configured message templates must be approved for the configured language",
        );
    }
    await this.prisma.runtime().execute(
      this.prisma.raw.sql`
      UPDATE whatsapp_connections SET automations_enabled = ${enabled} WHERE id = 'primary'
    `
        .affectedCount()
        .build(),
    );
    return this.getStatus();
  }

  /** Durable inbox calls this once per deduplicated batch; payload bodies stay in that inbox. */
  async processChange(
    field: string,
    value: Record<string, unknown>,
    tx?: TxContext,
  ) {
    const executor = tx ?? this.prisma.runtime();
    if (field === "account_update") {
      if (
        typeof value.event === "string" &&
        [
          "PARTNER_REMOVED",
          "WABA_DELETED",
          "PHONE_NUMBER_UNREGISTERED",
          "ACCOUNT_OFFBOARDED",
        ].includes(value.event)
      )
        await executor.execute(
          this.prisma.raw.sql`
          UPDATE whatsapp_connections SET coexistence = false, automations_enabled = false WHERE id = 'primary'
        `
            .affectedCount()
            .build(),
        );
      return;
    }
    if (!["history", "smb_app_state_sync"].includes(field)) return;
    const name = field === "history" ? "history" : "contacts";
    const { progress, denied, phases } =
      field === "history"
        ? whatsAppSyncProgress(value)
        : { progress: 0, denied: false, phases: {} };
    // Contact status becomes active only in the worker's materialization
    // transaction. No gym member or raw archive row is changed by this path.
    const contactBatch =
      field === "smb_app_state_sync"
        ? parseWhatsAppContactChanges(value)
        : null;
    const status = denied
      ? "NOT_SHARED"
      : field === "history" && progress === 100
        ? "COMPLETE"
        : "RECEIVING";
    await executor.execute(
      this.prisma.raw.sql`
      UPDATE whatsapp_connections SET sync = jsonb_set(sync, ARRAY[${name}],
        COALESCE(sync->${name},'{}'::jsonb) || jsonb_build_object(
          'status',CASE WHEN ${name}='history' AND (sync->${name}->>'status'='NOT_SHARED' OR (sync->${name}->>'status'='COMPLETE' AND sync->${name}->>'completionEvidence'='HISTORY_PROGRESS_100')) THEN sync->${name}->>'status' ELSE ${status} END,
          'completionEvidence',CASE WHEN ${name}='history' AND ${progress}=100 THEN 'HISTORY_PROGRESS_100' ELSE sync->${name}->>'completionEvidence' END,
          'materialization',CASE WHEN ${name}='contacts' THEN ${tx ? "ACTIVE" : "AWAITING_SCHEMA_APPROVAL"} ELSE NULL END,
          'validatedContacts',${contactBatch?.changes.length ?? 0}::int,
          'invalidContacts',${contactBatch?.invalid ?? 0}::int,
          'progress',CASE WHEN ${name}='contacts' THEN 0 ELSE GREATEST(
            CASE WHEN sync->${name}->>'status'='COMPLETE' AND COALESCE(sync->${name}->>'completionEvidence','')<>'HISTORY_PROGRESS_100' THEN 0 ELSE COALESCE((sync->${name}->>'progress')::int,0) END,${progress}) END,
          'batches',(SELECT count(*) FROM whatsapp_inbox WHERE business_account_id = whatsapp_connections.business_account_id AND (phone_number_id=whatsapp_connections.phone_number_id OR phone_number_id IS NULL) AND event_type = ${field}),
          'updatedAt',(SELECT max(received_at) FROM whatsapp_inbox WHERE business_account_id = whatsapp_connections.business_account_id AND (phone_number_id=whatsapp_connections.phone_number_id OR phone_number_id IS NULL) AND event_type = ${field}),
          'phases',(SELECT COALESCE(jsonb_object_agg(p.key,p.value),'{}'::jsonb) FROM (
            SELECT key,max(value::int) AS value FROM (
              SELECT * FROM jsonb_each_text(COALESCE(sync->${name}->'phases','{}'::jsonb))
              UNION ALL SELECT * FROM jsonb_each_text(${JSON.stringify(phases)}::jsonb)
            ) chunks GROUP BY key
          ) p))) WHERE id = 'primary'
    `
        .affectedCount()
        .build(),
    );
  }
}
