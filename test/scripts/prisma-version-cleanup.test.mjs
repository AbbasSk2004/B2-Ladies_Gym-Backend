import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClient, cleanupVersions, githubCredential, verifyHealth } from '../../scripts/prisma-version-cleanup.mjs';

const workspaceId = 'lduo6jagorlymxj35etpbphq';
const apiWorkspaceId = `wksp_${workspaceId}`;
const projectId = 'proj_oylx84p1wtsdq915hgeafuax';
const service = { id: 'cps_i5jw9r5pk7epxwpjejm1z2g6', name: 'api' };
const branch = { id: 'br_awnjk9hs59ibfp8yoa5m4kx5', name: 'main', role: 'production' };
const live = { id: 'live-version', status: 'running', live: true, createdAt: '2026-11-10T12:00:00Z', url: 'https://live.example' };
const old = { id: 'old-version', status: 'running', live: false, createdAt: '2026-11-01T12:00:00Z', url: 'https://old.example' };
const buildId = 'bld_fixture';
const commitSha = 'a'.repeat(40);
const runUrl = 'https://github.com/AbbasSk2004/B2-Ladies_Gym-Backend/actions/runs/123';
const successfulBuild = { id: buildId, source: 'ci', state: 'succeeded', commitSha, projectId, branchName: 'main',
  branchId: null, externalLogUrl: null, resources: [{ resourceType: 'deployment', resourceId: live.id, action: 'acted_on' }] };

function harness({ versions = [live, old], override = () => undefined, health = async () => {}, build = successfulBuild } = {}) {
  const calls = [];
  const states = new Map(versions.map((version) => [version.id, { ...version }]));
  let showCount = 0;
  const cli = async (args) => {
    calls.push(args);
    const changed = override(args, { showCount, states });
    if (changed !== undefined) return changed;
    if (args[0] === 'auth') return { authenticated: true, verified: true, workspace: { id: workspaceId } };
    if (args[0] === 'branch') return { projectId, branches: [branch] };
    if (args[0] === 'service' && args[1] === 'show') {
      showCount += 1;
      assert.deepEqual(args.slice(-4), ['--project', projectId, '--branch', 'main']);
      return { projectId, service, liveVersion: live, liveUrl: 'https://api.example' };
    }
    if (args[2] === 'list') return { projectId, service, versions };
    if (args[2] === 'show') return { service, version: states.get(args[3]) };
    if (args[2] === 'stop') {
      const version = states.get(args[3]);
      const alreadyInState = version.status === 'stopped';
      version.status = 'stopped';
      return { service, version: { ...version, live: null }, alreadyInState };
    }
    throw new Error('Unexpected command');
  };
  const getBuild = async (id) => { assert.equal(id, buildId); return build; };
  return { calls, states, run: (options = {}) => cleanupVersions({ cli, health, getBuild, buildId, commitSha, runUrl, ...options }) };
}

test('cleanup preserves live/newer/in-progress/stopped artifacts and only stops older running versions', async () => {
  const h = harness({ versions: [live, old,
    { ...old, id: 'newer', createdAt: '2026-11-11T12:00:00Z' },
    { ...old, id: 'in-progress', status: 'building' },
    { ...old, id: 'stopped', status: 'stopped' },
    { ...old, id: 'unknown-live', live: null },
    { ...old, id: 'invalid-date', createdAt: 'invalid' }] });
  const result = await h.run({ apply: true });
  assert.deepEqual(result.stopped, [old.id]);
  assert.equal(result.liveId, live.id);
  assert.deepEqual(h.calls.filter((args) => args[2] === 'stop').map((args) => args[3]), [old.id]);
  assert.ok(h.calls.every((args) => !args.includes('delete')));
  assert.equal(h.states.get(old.id).url, old.url);
  assert.equal(h.calls.filter((args) => args[2] === 'show').length, 2, 'resolve candidate before and after stopping');
  // A second run skips an already-stopped candidate.
  assert.deepEqual((await h.run({ apply: true })).stopped, []);
});

test('preview performs verification without mutating any version', async () => {
  const h = harness();
  const result = await h.run();
  assert.deepEqual(result.candidates, [old.id]);
  assert.deepEqual(result.stopped, []);
  assert.ok(h.calls.every((args) => args[2] !== 'stop'));
});

test('verified identity accepts both exact Prisma forms of the pinned workspace', async () => {
  for (const id of [workspaceId, apiWorkspaceId]) {
    const h = harness({ override: (args) => args[0] === 'auth'
      ? { authenticated: true, verified: true, workspace: { id } } : undefined });
    assert.deepEqual((await h.run()).candidates, [old.id]);
    assert.ok(h.calls.every((args) => args[2] !== 'stop'));
  }
});

test('one inconclusive identity lookup is retried, but remote verification remains required', async () => {
  for (const recovered of [true, false]) {
    let checks = 0;
    const h = harness({ override: (args) => {
      if (args[0] !== 'auth') return undefined;
      checks += 1;
      return { authenticated: true, verified: recovered && checks === 2, workspace: { id: apiWorkspaceId } };
    } });
    if (recovered) assert.deepEqual((await h.run()).candidates, [old.id]);
    else {
      await assert.rejects(h.run({ apply: true }), /authentication\/workspace/);
      assert.ok(h.calls.every((args) => args[0] === 'auth'), 'no version commands before remote verification');
    }
    assert.equal(checks, 2, 'identity confirmation is retried only once');
    assert.ok(h.calls.every((args) => args[2] !== 'stop'));
  }
});

test('signed-out, malformed and wrong-workspace identities fail without retrying', async () => {
  for (const identity of [
    { authenticated: false, verified: false, workspace: { id: apiWorkspaceId } },
    { authenticated: true, verified: false, workspace: { id: 'wksp_other' } },
    { authenticated: true, verified: 'true', workspace: { id: apiWorkspaceId } },
    { authenticated: 'true', verified: true, workspace: { id: apiWorkspaceId } },
  ]) {
    const h = harness({ override: (args) => args[0] === 'auth' ? identity : undefined });
    await assert.rejects(h.run({ apply: true }), /authentication\/workspace/);
    assert.equal(h.calls.length, 1);
  }
});

test('wrong workspace, project, production branch ID/role, and service ID fail before a stop', async () => {
  const cases = [
    (args) => args[0] === 'auth' ? { authenticated: true, verified: true, workspace: { id: 'wrong' } } : undefined,
    (args) => args[0] === 'auth' ? { authenticated: true, verified: true, workspace: { id: 'wksp_wrong' } } : undefined,
    (args) => args[0] === 'auth' ? { authenticated: true, verified: false, workspace: { id: apiWorkspaceId } } : undefined,
    (args) => args[0] === 'branch' ? { projectId: 'wrong', branches: [branch] } : undefined,
    (args) => args[0] === 'branch' ? { projectId, branches: [{ ...branch, id: 'preview-branch' }] } : undefined,
    (args) => args[0] === 'branch' ? { projectId, branches: [{ ...branch, role: 'preview' }] } : undefined,
    (args) => args[1] === 'show' ? { projectId, service: { ...service, id: 'different-api' }, liveVersion: live, liveUrl: live.url } : undefined,
    (args) => args[2] === 'list' ? { projectId, service: { ...service, id: 'different-api' }, versions: [old] } : undefined,
  ];
  for (const override of cases) {
    const h = harness({ override });
    await assert.rejects(h.run({ apply: true }), /verified|identified|scope changed/);
    assert.ok(h.calls.every((args) => args[2] !== 'stop'));
  }
});

test('live deployment must be running/live and have a valid creation time', async () => {
  for (const badLive of [{ ...live, createdAt: 'invalid' }, { ...live, live: false }, { ...live, status: 'stopped' }]) {
    const h = harness({ override: (args) => args[1] === 'show' ? { projectId, service, liveVersion: badLive, liveUrl: live.url } : undefined });
    await assert.rejects(h.run({ apply: true }), /creation time|identified/);
    assert.ok(h.calls.every((args) => args[2] !== 'stop'));
  }
});

test('successful builds protect both newly created and reused older live versions', async () => {
  for (const action of ['created', 'acted_on']) {
    const reusedLive = { ...live, createdAt: '2026-11-09T12:00:00Z' };
    const h = harness({ build: { ...successfulBuild, resources: [{ resourceType: 'deployment', resourceId: live.id, action }] },
      override: (args) => args[0] === 'service' && args[1] === 'show'
        ? { projectId, service, liveVersion: reusedLive, liveUrl: live.url } : undefined });
    const result = await h.run({ apply: true });
    assert.equal(result.buildId, buildId);
    assert.equal(result.liveId, reusedLive.id);
    assert.deepEqual(result.stopped, [old.id]);
  }
});

test('missing, failed or mismatched build provenance never permits a version stop', async () => {
  const cases = [undefined, null,
    { id: 'bld_other' }, { source: 'cli' }, { state: 'failed' }, { commitSha: 'b'.repeat(40) },
    { projectId: 'other-project' }, { branchName: 'preview' }, { branchId: 'other-branch' },
    { externalLogUrl: `${runUrl}4` }, { resources: undefined }, { resources: [] }, { resources: [null] },
    { resources: [{ resourceType: 'deployment', resourceId: old.id, action: 'acted_on' }] },
    { resources: [{ resourceType: 'app', resourceId: live.id, action: 'created' }] },
    { resources: [{ resourceType: 'deployment', resourceId: live.id, action: 'deleted' }] },
  ];
  for (const changed of cases) {
    const build = changed == null ? changed : { ...successfulBuild, ...changed };
    const h = harness({ build });
    // Undefined is also an explicitly missing API response, not the harness default.
    await assert.rejects(h.run({ apply: true, getBuild: async () => build }), /build|workflow identity/);
    assert.ok(h.calls.every((args) => args[2] !== 'stop'));
  }
  for (const options of [{ buildId: undefined }, { buildId: 'build_stub_123' }, { commitSha: undefined }, { commitSha: 'invalid' }, { getBuild: undefined }]) {
    const h = harness();
    await assert.rejects(h.run(options), /build ID, commit SHA/);
    assert.deepEqual(h.calls, []);
  }
});

test('recorded build branch and both documented GitHub run URL forms are verified when present', async () => {
  for (const externalLogUrl of [runUrl, `${runUrl}/attempts/1`]) {
    const h = harness({ build: { ...successfulBuild, branchId: branch.id, externalLogUrl } });
    assert.equal((await h.run()).liveId, live.id);
  }
});

test('build API authenticates in memory and suppresses raw failures and credentials', async () => {
  const lookup = buildClient('private-token', async (url, options) => {
    assert.equal(url, `https://api.prisma.io/v1/builds/${buildId}`);
    assert.equal(options.headers.Authorization, 'Bearer private-token');
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => ({ data: successfulBuild }) };
  });
  assert.deepEqual(await lookup(buildId), successfulBuild);
  for (const request of [
    async () => { throw new Error('private-token network error'); },
    async () => ({ ok: false, status: 403 }),
    async () => ({ ok: true, json: async () => { throw new Error('private-token malformed JSON'); } }),
  ]) {
    await assert.rejects(buildClient('private-token', request)(buildId), (failure) => {
      assert.match(failure.message, /lookup|invalid JSON/);
      assert.doesNotMatch(failure.message, /private-token/);
      return true;
    });
  }
  await assert.rejects(buildClient('private-token', async () => ({ ok: false, status: 403 }))(buildId), /HTTP 403/);
  await assert.rejects(lookup('../private-token'), /valid Prisma/);
});

test('concurrent routing change aborts before stopping the old version', async () => {
  const h = harness({ override: (args, { showCount }) => args[1] === 'show' && showCount > 0
    ? { projectId, service, liveVersion: { ...live, id: old.id }, liveUrl: live.url } : undefined });
  await assert.rejects(h.run({ apply: true }), /Live version changed/);
  assert.ok(h.calls.every((args) => args[2] !== 'stop'));
});

test('candidate ownership/live/creation changes abort instead of stopping', async () => {
  for (const candidate of [
    { service: { ...service, id: 'other-service' }, version: old },
    { service, version: { ...old, live: true } },
    { service, version: { ...old, createdAt: live.createdAt } },
  ]) {
    const h = harness({ override: (args) => args[2] === 'show' ? candidate : undefined });
    await assert.rejects(h.run({ apply: true }), /changed|older/);
    assert.ok(h.calls.every((args) => args[2] !== 'stop'));
  }
});

test('unhealthy production never permits a stop', async () => {
  const h = harness({ health: async () => { throw new Error('not ready'); } });
  await assert.rejects(h.run({ apply: true }), /not ready/);
  assert.ok(h.calls.every((args) => args[2] !== 'stop'));
});

test('failed stop verification fails the workflow', async () => {
  const h = harness({ override: (args) => args[2] === 'stop' ? { service, version: old } : undefined });
  await assert.rejects(h.run({ apply: true }), /Stop result/);
});

test('post-stop routing or retained artifact change cannot be reported as successful', async () => {
  for (const change of [{ live: true }, { url: 'https://different-artifact.example' }]) {
    const h = harness({ override: (args, { states }) => args[2] === 'show' && states.get(args[3])?.status === 'stopped'
      ? { service, version: { ...states.get(args[3]), ...change } } : undefined });
    await assert.rejects(h.run({ apply: true }), /state\/artifact/);
    assert.deepEqual(h.calls.filter((args) => args[2] === 'stop').map((args) => args[3]), [old.id]);
  }
});

test('health uses public unprefixed paths and validates readiness JSON, HTTPS and redirect refusal', async () => {
  const urls = [];
  await verifyHealth('https://api.example/api/v1', async (url, options) => {
    urls.push(url.pathname);
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => url.pathname === '/ready' ? { status: 'ok', database: true } : { status: 'ok' } };
  });
  assert.deepEqual(urls, ['/health', '/ready']);
  await assert.rejects(verifyHealth('http://localhost', async () => {}), /HTTPS/);
  for (const response of [
    { ok: false },
    { ok: true, json: async () => ({ status: 'error' }) },
    { ok: true, json: async () => ({ status: 'ok', database: false }) },
    { ok: true, json: async () => { throw new Error('invalid private output'); } },
  ]) await assert.rejects(verifyHealth('https://api.example', async () => response), /failed|not ready|invalid health JSON/);
});

test('GitHub OIDC accepts the management API workspace prefix and bare token-claim form', async () => {
  const env = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://github.example/oidc?request=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'github-request-secret' };
  for (const id of [apiWorkspaceId, workspaceId]) {
    const metadata = { id: 'itgr_fixture', type: 'integration-credential', expiresAt: '2026-11-10T12:10:00Z' };
    const request = async (url, options) => {
      if (url instanceof URL) {
        assert.equal(url.searchParams.get('audience'), 'prisma-cloud');
        assert.equal(options.headers.Authorization, 'Bearer github-request-secret');
        return { ok: true, json: async () => ({ value: 'oidc-secret' }) };
      }
      assert.equal(url, 'https://api.prisma.io/v1/auth/github-actions/token');
      assert.deepEqual(JSON.parse(options.body), { token: 'oidc-secret', expiresInSeconds: 600 });
      return { ok: true, json: async () => ({ data: { ...metadata, workspaceId: id, value: 'prisma-secret' } }) };
    };
    assert.equal(await githubCredential(env, request), 'prisma-secret');
  }
  await assert.rejects(githubCredential({}), /OIDC credentials/);
});

test('GitHub OIDC rejects wrong workspace and unusable token values without exposing credentials', async () => {
  const env = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://github.example/oidc', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'github-request-secret' };
  const cases = [
    { data: undefined, error: /unexpected workspace/ },
    { data: { workspaceId: 'wrong-workspace', value: 'private-token' }, error: /unexpected workspace/ },
    ...['wksp_wrong-workspace', `wksp_${apiWorkspaceId}`, `other_${workspaceId}`, ` ${apiWorkspaceId}`, null, 123].map((id) => ({ data: { workspaceId: id, value: 'private-token' }, error: /unexpected workspace/ })),
    ...[undefined, null, '', '   ', 123, { secret: 'private-token' }].map((value) => ({ data: { workspaceId, value }, error: /no usable token/ })),
  ];
  for (const { data, error } of cases) {
    const request = async (url) => ({ ok: true, json: async () => url instanceof URL ? { value: 'oidc-secret' } : { data } });
    await assert.rejects(githubCredential(env, request), (failure) => {
      assert.match(failure.message, error);
      assert.doesNotMatch(failure.message, /private-token|oidc-secret|github-request-secret/);
      return true;
    });
  }
});
