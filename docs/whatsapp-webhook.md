# WhatsApp webhook and activation setup

The completed integration, environment checklist, migration evidence, business
rules and activation status are recorded in
[whatsapp-implementation-report.md](whatsapp-implementation-report.md).

Both callback methods use exactly:

```text
https://api.b2-ladies-gym.com/api/whatsapp/webhook
```

The browser APIs retain `/api/v1`; these two machine callbacks are excluded
from that prefix. GET returns Meta's plain-text challenge only when its mode
and verify token match. POST verifies `X-Hub-Signature-256` against the exact
raw bytes using `META_APP_SECRET` before processing the signed envelope.

The local POST implementation commits every normalized event to
`whatsapp_inbox` before returning HTTP 200. Persistence failure returns HTTP
503 so Meta can retry. Unique event keys, database claims and retries replace
the previous unavailable acceptor. Coexistence history batches have a bounded
16 MB body limit; browser requests retain their 512 KB limit. Historical
messages, staff echoes and contact sync never verify a member signup.

The database migration is applied locally and in production. **The new
application code has not been deployed.** Existing deployed code can still
reject supported events until this implementation is released; adding tables
alone does not make the deployed webhook durable.

Configure the actual secrets and public Meta IDs in Prisma Console according
to the report. Keep automated messaging disabled initially. After the user
authorizes code deployment and durable POST reception is verified, subscribe
the existing Meta application to:

- `messages`
- `account_update`
- `history`
- `smb_app_state_sync`
- `smb_message_echoes`

Retain unrelated existing subscriptions. Complete real Coexistence onboarding
manually from the protected admin page using the existing configuration,
confirmed to use Embedded Signup v4. The backend verifies the actual returned
WABA and phone, confirms the WABA app subscription, encrypts the token, and
requests allowed synchronization within Meta's deadline. It never registers,
unregisters or migrates the mobile number to API-only mode.

Birthday and expiry messaging require the real connection, approved templates,
member consent, deployed workers, the global feature flag and explicit admin
activation. The supported Compute guard keeps the enabled scheduler awake;
see the report for its uptime implications and exact activation order.
