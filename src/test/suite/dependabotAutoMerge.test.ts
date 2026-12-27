import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';

interface UpdatedDependency {
  dependencyName?: string;
  dependencyType?: string;
  updateType?: string;
  packageEcosystem?: string;
  dependencyGroup?: string;
  newVersion?: string;
}

interface FakeResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

const repoRoot = path.resolve(__dirname, '../../../../');

// Loaded via require to exercise the exact file that the workflow runs.
/* eslint-disable @typescript-eslint/no-require-imports */
const autoMerge = require(path.join(repoRoot, 'scripts/dependabot-auto-merge.cjs')) as {
  GITHUB_ACTIONS_APP_ID: number;
  evaluate(options: {
    env: Record<string, string | undefined>;
    fetch: (url: string) => Promise<FakeResponse>;
    now: number;
  }): Promise<string[]>;
};

const CHECK = 'Build and test';
const NOW = Date.parse('2026-12-28T00:00:00Z');

const patchUpdate: UpdatedDependency = {
  dependencyName: 'marked',
  dependencyType: 'direct:production',
  updateType: 'version-update:semver-patch',
  packageEcosystem: 'npm_and_yarn',
  dependencyGroup: '',
  newVersion: '18.4.3'
};

function requiredChecks(checks: Array<{ context: string; integration_id?: number }>): unknown {
  return [
    { type: 'deletion' },
    { type: 'required_status_checks', parameters: { required_status_checks: checks } }
  ];
}

const ciRequired = requiredChecks([
  { context: 'Enforce owner-only changes' },
  { context: CHECK, integration_id: autoMerge.GITHUB_ACTIONS_APP_ID }
]);

function evaluate(options: {
  dependencies?: UpdatedDependency[];
  env?: Record<string, string | undefined>;
  rules?: unknown;
  rulesStatus?: number;
  publishedAt?: string;
  registryStatus?: number;
} = {}): Promise<string[]> {
  const respond = (status: number, body: unknown): FakeResponse => ({
    ok: status === 200,
    status,
    json: async () => body
  });
  return autoMerge.evaluate({
    env: {
      GITHUB_API_URL: 'https://api.github.com',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_TOKEN: 'token',
      BASE_BRANCH: 'main',
      PR_AUTHOR: 'dependabot[bot]',
      PR_COMMIT_COUNT: '1',
      UPDATED_DEPENDENCIES: JSON.stringify(options.dependencies ?? [patchUpdate]),
      REQUIRED_CHECK: CHECK,
      MINIMUM_RELEASE_AGE_DAYS: '5',
      EXCLUDED_DEPENDENCIES: '@types/vscode\n',
      ...options.env
    },
    fetch: async url => {
      if (url === 'https://api.github.com/repos/owner/repo/rules/branches/main?per_page=100') {
        return respond(options.rulesStatus ?? 200, options.rules ?? ciRequired);
      }
      const dependency = (options.dependencies ?? [patchUpdate]).find(
        ({ dependencyName }) =>
          url === `https://registry.npmjs.org/${dependencyName?.replace('@', '%40').replace('/', '%2F')}`
      );
      assert.ok(dependency, `unexpected request: ${url}`);
      return respond(options.registryStatus ?? 200, {
        time: { [dependency.newVersion ?? '']: options.publishedAt ?? '2026-12-20T00:00:00Z' }
      });
    },
    now: NOW
  });
}

async function assertRefused(result: Promise<string[]>, reason: RegExp): Promise<void> {
  const problems = await result;
  assert.ok(
    problems.some(problem => reason.test(problem)),
    `expected a reason matching ${reason} (found: ${JSON.stringify(problems)})`
  );
}

suite('Dependabot auto-merge conditions', () => {
  test('allows patch and minor updates of direct dependencies', async () => {
    assert.deepEqual(await evaluate(), []);
    assert.deepEqual(
      await evaluate({
        dependencies: [{ ...patchUpdate, updateType: 'version-update:semver-minor' }]
      }),
      []
    );
  });

  test('refuses authors other than Dependabot', async () => {
    await assertRefused(evaluate({ env: { PR_AUTHOR: 'someone' } }), /author is someone/);
    await assertRefused(evaluate({ env: { PR_AUTHOR: undefined } }), /author is unknown/);
  });

  test('refuses pull requests with commits added after the Dependabot commit', async () => {
    await assertRefused(evaluate({ env: { PR_COMMIT_COUNT: '2' } }), /exactly one Dependabot commit/);
    await assertRefused(evaluate({ env: { PR_COMMIT_COUNT: '' } }), /exactly one Dependabot commit/);
  });

  test('refuses major updates', async () => {
    await assertRefused(
      evaluate({ dependencies: [{ ...patchUpdate, updateType: 'version-update:semver-major' }] }),
      /not a patch or minor update/
    );
  });

  test('refuses a group when the update type of any member is unknown', async () => {
    await assertRefused(
      evaluate({
        dependencies: [patchUpdate, { ...patchUpdate, dependencyName: 'jszip', updateType: '' }]
      }),
      /jszip is not a patch or minor update \(unknown\)/
    );
  });

  test('refuses the security update group', async () => {
    await assertRefused(
      evaluate({
        dependencies: [{ ...patchUpdate, dependencyGroup: 'security-minor-and-patch' }]
      }),
      /security update group/
    );
  });

  test('refuses an ungrouped security update of an indirect dependency', async () => {
    await assertRefused(
      evaluate({
        dependencies: [{ ...patchUpdate, dependencyName: 'fast-uri', dependencyType: 'indirect' }]
      }),
      /fast-uri is not a direct dependency/
    );
  });

  test('refuses excluded dependencies by exact name', async () => {
    await assertRefused(
      evaluate({ dependencies: [patchUpdate, { ...patchUpdate, dependencyName: '@types/vscode' }] }),
      /@types\/vscode is excluded/
    );
    assert.deepEqual(
      await evaluate({ dependencies: [{ ...patchUpdate, dependencyName: '@types/vscode-webview' }] }),
      []
    );
  });

  test('refuses when the list of excluded dependencies is missing', async () => {
    const reason = /list of excluded dependencies is not set/;
    await assertRefused(evaluate({ env: { EXCLUDED_DEPENDENCIES: undefined } }), reason);
    await assertRefused(evaluate({ env: { EXCLUDED_DEPENDENCIES: ' \n' } }), reason);
  });

  test('refuses missing or malformed metadata', async () => {
    await assertRefused(evaluate({ dependencies: [] }), /could not be read/);
    await assertRefused(evaluate({ env: { UPDATED_DEPENDENCIES: '' } }), /could not be read/);
    await assertRefused(evaluate({ env: { UPDATED_DEPENDENCIES: '{}' } }), /could not be read/);
    await assertRefused(evaluate({ dependencies: [{}] }), /has no name/);
  });

  test('refuses other package ecosystems', async () => {
    await assertRefused(
      evaluate({ dependencies: [{ ...patchUpdate, packageEcosystem: 'github_actions' }] }),
      /not an npm dependency/
    );
  });

  test('refuses when the CI check is not required', async () => {
    const reason = /"Build and test" is not a required status check/;
    await assertRefused(evaluate({ rules: [] }), reason);
    await assertRefused(evaluate({ rules: { message: 'unexpected' } }), reason);
    await assertRefused(
      evaluate({ rules: requiredChecks([{ context: 'Enforce owner-only changes' }]) }),
      reason
    );
  });

  test('refuses when the required check is not tied to GitHub Actions', async () => {
    const reason = /not a required status check from GitHub Actions/;
    await assertRefused(evaluate({ rules: requiredChecks([{ context: CHECK }]) }), reason);
    await assertRefused(
      evaluate({ rules: requiredChecks([{ context: CHECK, integration_id: 1 }]) }),
      reason
    );
  });

  test('refuses when the required checks cannot be read', async () => {
    await assertRefused(evaluate({ rulesStatus: 403 }), /could not be read: .*HTTP 403/);
  });

  test('refuses releases that are not confirmed to be old enough', async () => {
    const reason = /not confirmed to be at least 5 days old/;
    await assertRefused(evaluate({ publishedAt: '2026-12-27T00:00:00Z' }), reason);
    await assertRefused(evaluate({ publishedAt: 'not a date' }), reason);
    await assertRefused(evaluate({ env: { MINIMUM_RELEASE_AGE_DAYS: undefined } }), /not confirmed/);
    await assertRefused(evaluate({ registryStatus: 503 }), /release date of marked could not be read/);
  });

  test('looks for the check that the CI workflow reports', () => {
    const readWorkflow = (name: string): string =>
      fs.readFileSync(path.join(repoRoot, '.github/workflows', name), 'utf8');

    assert.match(readWorkflow('ci.yml'), new RegExp(`^    name: ${CHECK}$`, 'm'));
    assert.match(
      readWorkflow('dependabot-auto-merge.yml'),
      new RegExp(`^          REQUIRED_CHECK: ${CHECK}$`, 'm')
    );
  });
});
