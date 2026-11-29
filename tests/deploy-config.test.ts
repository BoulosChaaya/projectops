import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { readProjectOpsRuntimeConfig } from '../apps/api/src/projectops/postgres-app.ts';
import { HealthService } from '../apps/api/src/health/health.service.ts';

// The Blueprint is applied by hand in Render, so nothing else checks it. These assertions keep the
// production settings that matter tied to what CI tests: Node and PostgreSQL versions, private
// database access, deploys gated on CI, and a bounded disk.
const blueprint = readFileSync(new URL('../render.yaml', import.meta.url), 'utf8');
const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const value = (key: string) => [...blueprint.matchAll(new RegExp(`^\\s*(?:- )?${key}:\\s*"?([^"\\n#]*?)"?\\s*(?:#.*)?$`, 'gm'))].map(match => match[1]);

test('The Render Blueprint deploys the tested runtime behind CI, with a private database', () => {
  // Deploys start only from CI's deploy job, after the checks on a merged commit pass.
  assert.deepEqual(value('autoDeployTrigger'), ['off'], 'Render never deploys on its own');
  const deployJob = ci.slice(ci.indexOf('\n  deploy:'));
  assert.match(deployJob, /needs: \[verify, acceptance\]/);
  assert.match(deployJob, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && vars\.PROJECTOPS_ORIGIN != ''/, 'skipped while no deployment is configured');
  assert.match(deployJob, /RENDER_DEPLOY_HOOK_URL: \$\{\{ secrets\.RENDER_DEPLOY_HOOK_URL \}\}/);
  assert.match(deployJob, /run: node scripts\/projectops-deploy\.mjs/);
  assert.match(blueprint, /key: NODE_VERSION\n\s+value: 24\.19\.0\n/);
  assert.match(ci, /node-version: 24\.19\.0/, 'CI acceptance runs the production Node version');
  assert.deepEqual(value('postgresMajorVersion'), ['16']);
  assert.match(ci, /image: postgres:16\n/, 'CI acceptance runs the production PostgreSQL major');
  assert.deepEqual(value('ipAllowList'), ['[]'], 'no public database connections');
  assert.deepEqual(value('property'), ['connectionString'], 'the private-network URL');
  const regions = value('region');
  assert.equal(regions.length, 2); assert.equal(new Set(regions).size, 1, 'service and database share a region');
  assert.deepEqual(value('diskSizeGB'), ['1']);
  assert.deepEqual(value('healthCheckPath'), ['/health/ready']);
  // Build the client with dev dependencies, then leave only production dependencies installed.
  assert.match(value('buildCommand')[0]!, /pnpm install --frozen-lockfile && corepack pnpm build && .*pnpm install --prod --frozen-lockfile --config.confirmModulesPurge=false$/);
  assert.equal(value('startCommand')[0], 'node --experimental-strip-types scripts/projectops-render-start.mjs');
});

test('The demo is on in the blueprint, and the switch accepts only on or off', () => {
  const blueprint = readFileSync('render.yaml', 'utf8');
  assert.match(blueprint, /- key: PROJECTOPS_DEMO\n\s+value: "on"/);
  const base = { DATABASE_URL: 'postgres://u@h/d' };
  assert.equal(readProjectOpsRuntimeConfig({ ...base, PROJECTOPS_DEMO: 'on' }).demo, true);
  for (const value of [undefined, '', 'off']) assert.equal('demo' in readProjectOpsRuntimeConfig({ ...base, PROJECTOPS_DEMO: value }), false, String(value));
  for (const value of ['true', 'ON', '1']) assert.throws(() => readProjectOpsRuntimeConfig({ ...base, PROJECTOPS_DEMO: value }), /PROJECTOPS_DEMO/);
});

test('The running commit is reported by liveness only when it is a full Git SHA', () => {
  const base = { DATABASE_URL: 'postgres://u@h/d' };
  const sha = 'a'.repeat(40);
  assert.equal(readProjectOpsRuntimeConfig({ ...base, RENDER_GIT_COMMIT: sha }).commit, sha);
  for (const commit of [undefined, '', 'main', 'A'.repeat(40), `${sha}<script>`]) {
    assert.equal('commit' in readProjectOpsRuntimeConfig({ ...base, RENDER_GIT_COMMIT: commit }), false, String(commit));
  }
  assert.deepEqual({ ...new HealthService([], { commit: sha }).checkLiveness() }, { ok: true, status: 'healthy', details: { commit: sha } });
  assert.deepEqual({ ...new HealthService().checkLiveness() }, { ok: true, status: 'healthy' });
});

test('Every GitHub Action is pinned to a full commit, and Dependabot keeps npm and Actions current', () => {
  const workflows = readdirSync('.github/workflows').filter(name => /\.ya?ml$/.test(name)).map(name => '.github/workflows/' + name);
  assert.ok(workflows.length >= 3);
  for (const file of workflows) {
    const uses = [...readFileSync(file, 'utf8').matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map(match => match[1]!);
    assert.ok(uses.length > 0, file);
    for (const action of uses) assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${file}: ${action}`);
  }
  const dependabot = readFileSync('.github/dependabot.yml', 'utf8');
  assert.match(dependabot, /package-ecosystem: npm/); assert.match(dependabot, /package-ecosystem: github-actions/);
});

test('Every workflow job runs on a pinned Ubuntu image, never ubuntu-latest', () => {
  for (const file of ['ci.yml', 'uptime.yml', 'deployed-smoke.yml']) {
    const workflow = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8');
    const runners = [...workflow.matchAll(/runs-on: (\S+)/g)].map((m) => m[1]);
    assert.ok(runners.length > 0, file);
    for (const runner of runners) assert.equal(runner, 'ubuntu-24.04', file);
  }
});
