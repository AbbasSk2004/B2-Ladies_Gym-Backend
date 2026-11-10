import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKSPACE = 'lduo6jagorlymxj35etpbphq';
const API_WORKSPACE = `wksp_${WORKSPACE}`;
const PROJECT = 'proj_oylx84p1wtsdq915hgeafuax';
const BRANCH = 'main';
const BRANCH_ID = 'br_awnjk9hs59ibfp8yoa5m4kx5';
const SERVICE = 'api';
const SERVICE_ID = 'cps_i5jw9r5pk7epxwpjejm1z2g6';

// Prisma's management API prefixes workspace IDs with `wksp_`; token claims
// and local bindings use the bare ID. Accept only these two exact pinned forms.
function isProductionWorkspace(id) {
  return id === WORKSPACE || id === API_WORKSPACE;
}

export async function githubCredential(env, request = fetch) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) throw new Error('GitHub Actions OIDC credentials are required.');
  const oidcUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  oidcUrl.searchParams.set('audience', 'prisma-cloud');
  const oidcResponse = await request(oidcUrl, { headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` }, signal: AbortSignal.timeout(15000) });
  if (!oidcResponse.ok) throw new Error('GitHub OIDC token request failed.');
  const oidc = (await oidcResponse.json()).value;
  if (!oidc) throw new Error('GitHub OIDC token was absent.');
  const exchanged = await request('https://api.prisma.io/v1/auth/github-actions/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: oidc, expiresInSeconds: 600 }), signal: AbortSignal.timeout(15000),
  });
  if (!exchanged.ok) throw new Error('Prisma GitHub OIDC exchange failed.');
  const credential = (await exchanged.json()).data;
  // The GitHub exchange mints an integration credential; `type` is not a
  // service-token discriminator. Match the deploy action's value/workspace
  // contract, then independently verify the credential with `auth whoami`.
  if (!isProductionWorkspace(credential?.workspaceId)) throw new Error('Prisma OIDC credential has an unexpected workspace.');
  if (typeof credential.value !== 'string' || !credential.value.trim()) throw new Error('Prisma OIDC credential has no usable token.');
  return credential.value;
}

export function cliClient(env) {
  return async (args) => {
    let stdout;
    try {
      ({ stdout } = await promisify(execFile)(process.execPath, ['node_modules/prisma/dist/prisma.js', ...args, '--json'],
        { env, windowsHide: true, timeout: 90000, maxBuffer: 8 * 1024 * 1024 }));
    } catch { throw new Error(`Prisma ${args.slice(0, 3).join(' ')} failed; raw output was suppressed.`); }
    let frames;
    try { frames = stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)); }
    catch { throw new Error('Prisma returned invalid structured output; raw output was suppressed.'); }
    const envelope = frames.findLast((frame) => frame.kind === 'result')?.envelope;
    if (!envelope?.ok) throw new Error('Prisma did not return a successful structured result.');
    return envelope.result;
  };
}

export function buildClient(token, request = fetch) {
  return async (buildId) => {
    if (typeof buildId !== 'string' || !/^bld_[a-z0-9]+$/.test(buildId)) throw new Error('A valid Prisma deployment build ID is required.');
    let response;
    try {
      response = await request(`https://api.prisma.io/v1/builds/${buildId}`, {
        headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(15000),
      });
    } catch { throw new Error('Prisma deployment build lookup failed; raw output was suppressed.'); }
    if (!response.ok) {
      const status = Number.isInteger(response.status) ? ` (HTTP ${response.status})` : '';
      throw new Error(`Prisma deployment build lookup was rejected${status}; raw output was suppressed.`);
    }
    try { return (await response.json()).data; }
    catch { throw new Error('Prisma deployment build returned invalid JSON; raw output was suppressed.'); }
  };
}

export async function cleanupVersions({ cli, health, getBuild, buildId, commitSha, runUrl, runAttempt = '1', apply = false, report = () => {} }) {
  if (typeof buildId !== 'string' || !/^bld_[a-z0-9]+$/.test(buildId) || typeof commitSha !== 'string' || !/^[a-f0-9]{40}$/.test(commitSha) || typeof getBuild !== 'function') {
    throw new Error('The current Prisma deployment build ID, commit SHA and build lookup are required.');
  }
  let identity = await cli(['auth', 'whoami']);
  // The CLI bounds remote identity confirmation to three seconds. Retry one
  // inconclusive lookup, but never retry a signed-out or wrong-workspace identity.
  if (identity.authenticated === true && identity.verified === false && isProductionWorkspace(identity.workspace?.id)) {
    identity = await cli(['auth', 'whoami']);
  }
  if (identity.authenticated !== true || identity.verified !== true || !isProductionWorkspace(identity.workspace?.id)) throw new Error('Prisma authentication/workspace could not be verified.');
  const branches = await cli(['branch', 'list', '--project', PROJECT]);
  const branch = branches.branches?.find((item) => item.name === BRANCH);
  if (branches.projectId !== PROJECT || branch?.id !== BRANCH_ID || branch.role !== 'production') throw new Error('The exact main production branch could not be verified.');
  const scoped = ['--project', PROJECT, '--branch', BRANCH];
  const initial = await cli(['service', 'show', SERVICE, ...scoped]);
  if (initial.projectId !== PROJECT || initial.service?.name !== SERVICE || initial.service.id !== SERVICE_ID || !initial.liveVersion?.id || initial.liveVersion.live !== true || initial.liveVersion.status !== 'running' || !initial.liveUrl) throw new Error('The exact production API/live version could not be identified.');
  const serviceId = initial.service.id;
  const liveId = initial.liveVersion.id;
  const liveCreatedAt = Date.parse(initial.liveVersion.createdAt);
  if (!Number.isFinite(liveCreatedAt)) throw new Error('The live version creation time is invalid; cleanup aborted.');
  const build = await getBuild(buildId);
  const expectedBuild = { id: buildId, source: 'ci', state: 'succeeded', commitSha, projectId: PROJECT, branchName: BRANCH };
  const mismatches = Object.keys(expectedBuild).filter((field) => build?.[field] !== expectedBuild[field]);
  if (mismatches.length > 0) {
    throw new Error(`Prisma build does not match this production deployment (${mismatches.join(', ')}); cleanup aborted.`);
  }
  // These fields are nullable in the API (including real run #48). When the
  // platform records them, validate them; target branch ownership is also
  // independently verified above through the authenticated service CLI.
  if ((build.branchId != null && build.branchId !== BRANCH_ID) || (build.externalLogUrl != null && ![runUrl, runUrl && `${runUrl}/attempts/${runAttempt}`].includes(build.externalLogUrl))) {
    throw new Error('Prisma build branch or workflow identity changed; cleanup aborted.');
  }
  // An unchanged Composer deploy reconciles its existing version and reports
  // `acted_on`. Its original createdAt remains valid; provenance comes from
  // this build's exact version resource, never from a recent-creation guess.
  if (!Array.isArray(build.resources) || !build.resources.some((resource) => resource?.resourceType === 'deployment' && resource.resourceId === liveId && ['created', 'acted_on'].includes(resource.action))) {
    throw new Error(`Prisma build ${buildId} did not report creating or acting on live version ${liveId}; cleanup aborted.`);
  }
  report(`Verified Prisma build ${buildId} acted on protected live version ${liveId}.`);
  await health(initial.liveUrl);
  const listed = await cli(['service', 'version', 'list', serviceId, ...scoped]);
  if (listed.projectId !== PROJECT || listed.service?.id !== serviceId || !Array.isArray(listed.versions)) throw new Error('Version listing scope changed.');
  const candidates = listed.versions.filter((version) => version.id !== liveId && version.live === false && version.status === 'running' && Date.parse(version.createdAt) < liveCreatedAt);
  const stopped = [];
  for (const candidate of candidates) {
    // All deploy/rollback workflows share the production concurrency group. Abort
    // if an operator changes routing while cleanup is running; never target a newer build.
    const current = await cli(['service', 'show', serviceId, ...scoped]);
    if (current.projectId !== PROJECT || current.service?.id !== serviceId || current.liveVersion?.id !== liveId || current.liveVersion.live !== true || current.liveVersion.status !== 'running') throw new Error('Live version changed during cleanup; remaining stops aborted.');
    const shown = await cli(['service', 'version', 'show', candidate.id]);
    if (shown.service?.id !== serviceId || shown.version?.id !== candidate.id || shown.version.live !== false) throw new Error('Candidate ownership/live status changed; cleanup aborted.');
    if (shown.version.status !== 'running') continue;
    if (!(Date.parse(shown.version.createdAt) < liveCreatedAt)) throw new Error('Candidate is not older than the live deployment.');
    await health(current.liveUrl);
    if (apply) {
      const result = await cli(['service', 'version', 'stop', candidate.id]);
      if (result.service?.id !== serviceId || result.version?.id !== candidate.id || result.version.status !== 'stopped') throw new Error('Stop result could not be verified.');
      // Stop responses use live:null. Resolve the retained version to verify
      // ownership, stopped state, and non-live routing after the operation.
      const verified = await cli(['service', 'version', 'show', candidate.id]);
      if (verified.service?.id !== serviceId || verified.version?.id !== candidate.id || verified.version.status !== 'stopped' || verified.version.live !== false || !verified.version.url || verified.version.url !== shown.version.url) throw new Error('Stopped version state/artifact could not be verified.');
      stopped.push(candidate.id);
    }
    report(`${apply ? 'Stopped' : 'Would stop'} obsolete version ${candidate.id}; artifact preserved.`);
  }
  const final = await cli(['service', 'show', serviceId, ...scoped]);
  if (final.projectId !== PROJECT || final.service?.id !== serviceId || final.liveVersion?.id !== liveId || final.liveVersion.live !== true || final.liveVersion.status !== 'running') throw new Error('Live version changed at final verification.');
  await health(final.liveUrl);
  return { buildId, serviceId, liveId, stopped, candidates: candidates.map(({ id }) => id), applied: apply };
}

export async function verifyHealth(url, request = fetch) {
  const base = new URL(url);
  if (base.protocol !== 'https:') throw new Error('Production API URL must use HTTPS.');
  for (const endpoint of ['/health', '/ready']) {
    const response = await request(new URL(endpoint, base), { redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Production ${endpoint} health check failed; cleanup stopped.`);
    let body;
    try { body = await response.json(); } catch { throw new Error(`Production ${endpoint} returned invalid health JSON; cleanup stopped.`); }
    if (body?.status !== 'ok' || (endpoint === '/ready' && body.database !== true)) throw new Error(`Production ${endpoint} was not ready; cleanup stopped.`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_REPOSITORY !== 'AbbasSk2004/B2-Ladies_Gym-Backend') throw new Error('Cleanup must run in the main production deployment workflow.');
    const token = await githubCredential(process.env);
    // The credential is passed directly to child environments, never printed or persisted.
    const result = await cleanupVersions({ cli: cliClient({ ...process.env, PRISMA_SERVICE_TOKEN: token, PRISMA_WORKSPACE_ID: API_WORKSPACE }),
      health: verifyHealth, getBuild: buildClient(token), buildId: process.env.DEPLOYMENT_BUILD_ID, commitSha: process.env.GITHUB_SHA,
      runUrl: `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? '1', apply: process.argv.includes('--apply'), report: console.log });
    const summary = `Production API cleanup ${result.applied ? 'completed' : 'previewed'} for build ${result.buildId}. Live version ${result.liveId} protected; ${result.stopped.length} older running versions stopped; build artifacts retained.\n`;
    console.log(summary.trim());
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
