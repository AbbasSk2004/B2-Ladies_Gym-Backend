import { Controller, Get, Module, Req } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { APP_CONFIG, type AppConfig } from '../src/core/config/app-config';
import { AppConfigModule } from '../src/core/config/config.module';
import { configureApp } from '../src/main';

/**
 * Proxy-aware client addressing.
 *
 * `TRUST_PROXY_HOPS` decides which entry of `X-Forwarded-For` becomes the
 * client address, and the client address is what `ThrottlerGuard` keys on. Get
 * it wrong in one direction and every member shares a single rate-limit bucket
 * (a login outage the moment two people sign in at once); get it wrong in the
 * other and any client can choose its own bucket by sending a header, which is
 * not a rate limit at all.
 *
 * The test runs a REAL forwarding proxy — not a mocked header — so the two
 * hops exist exactly as they do in a deployment: the client connects to the
 * proxy, and the proxy connects to the application and appends the address it
 * saw. That appended entry is what a hop count is counting.
 *
 * No database is involved: `configureApp` is applied to a module holding a
 * single route that reports the address Express derived.
 */

/** Reports the client address exactly as Express derived it. */
@Controller('ip')
class AddressController {
  @Get()
  show(@Req() req: Request): { ip: string | undefined; ips: string[] } {
    return { ip: req.ip, ips: req.ips };
  }
}

@Module({ imports: [AppConfigModule], controllers: [AddressController] })
class AddressModule {}

interface Harness {
  /** Sends a request through the proxy, optionally with a forged header. */
  get: (forwardedFor?: string) => Promise<{ ip: string | undefined; ips: string[] }>;
  close: () => Promise<void>;
}

/** A proxy that appends the address it saw, as a real one does. */
function startForwardingProxy(targetPort: number): Promise<{ server: Server; port: number }> {
  const server = createServer((clientRequest, clientResponse) => {
    const headers: Record<string, string | string[] | undefined> = { ...clientRequest.headers };

    const peer = clientRequest.socket.remoteAddress ?? '';
    const existing = headers['x-forwarded-for'];
    headers['x-forwarded-for'] =
      typeof existing === 'string' && existing.length > 0 ? `${existing}, ${peer}` : peer;

    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: targetPort,
        path: clientRequest.url,
        method: clientRequest.method,
        headers,
      },
      (upstreamResponse) => {
        clientResponse.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(clientResponse);
      },
    );

    upstream.on('error', () => {
      if (!clientResponse.headersSent) clientResponse.writeHead(502);
      clientResponse.end();
    });

    clientRequest.pipe(upstream);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

/**
 * Boots the application with the given hop count and puts a proxy in front of
 * it, mirroring `client → router → process`.
 */
async function harness(hops: number): Promise<Harness> {
  process.env['TRUST_PROXY_HOPS'] = String(hops);

  const moduleRef = await Test.createTestingModule({ imports: [AddressModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();

  configureApp(app, app.get<AppConfig>(APP_CONFIG));
  await app.listen(0, '127.0.0.1');

  const appPort = (app.getHttpServer().address() as AddressInfo).port;
  const proxy = await startForwardingProxy(appPort);

  return {
    get: async (forwardedFor?: string) => {
      const headers: Record<string, string> = {};
      if (forwardedFor !== undefined) headers['x-forwarded-for'] = forwardedFor;

      const response = await fetch(`http://127.0.0.1:${proxy.port}/api/v1/ip`, { headers });
      return (await response.json()) as { ip: string | undefined; ips: string[] };
    },
    close: async () => {
      await new Promise<void>((resolve) => proxy.server.close(() => resolve()));
      await app.close();
    },
  };
}

describe('proxy-aware client addressing (integration)', () => {
  const savedHops = process.env['TRUST_PROXY_HOPS'];

  afterAll(() => {
    if (savedHops === undefined) delete process.env['TRUST_PROXY_HOPS'];
    else process.env['TRUST_PROXY_HOPS'] = savedHops;
  });

  it('derives the address the proxy saw, and ignores a forged entry', async () => {
    const test = await harness(1);

    try {
      const honest = await test.get();
      const forged = await test.get('1.2.3.4');

      // The proxy connects from loopback and appends that, so loopback is the
      // address it actually saw. The point is not the literal value: it is that
      // a client-supplied entry cannot become it.
      expect(honest.ip).toBeDefined();
      expect(forged.ip).toBe(honest.ip);

      // The specific bypass this prevents. `ThrottlerGuard` keys on `ips[0]`
      // when the chain is present, so a forged leftmost entry must not be it.
      expect(forged.ip).not.toBe('1.2.3.4');
      expect(forged.ips[0] ?? forged.ip).toBe(honest.ip);
    } finally {
      await test.close();
    }
  });

  it('shows why a hop count above the real number is a bypass', async () => {
    // Not a recommendation — a demonstration. With the count set to 2 the
    // forged entry is exactly what the application believes, which is why the
    // default is 1 and the configured ceiling is enforced.
    const test = await harness(2);

    try {
      const forged = await test.get('1.2.3.4');
      expect(forged.ip).toBe('1.2.3.4');
    } finally {
      await test.close();
    }
  });

  it('believes nothing at all when the count is zero', async () => {
    const test = await harness(0);

    try {
      const forged = await test.get('1.2.3.4');
      const honest = await test.get();

      // `0` is the setting for a process that is directly exposed: the socket
      // address is the client, and the header is ignored entirely. It differs
      // from the honest 1-hop result only when loopback is not the peer, so the
      // assertion is that the forged value never appears.
      expect(forged.ip).not.toBe('1.2.3.4');
      expect(forged.ip).toBe(honest.ip);
    } finally {
      await test.close();
    }
  });
});
