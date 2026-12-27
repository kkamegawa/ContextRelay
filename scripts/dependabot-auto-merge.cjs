'use strict';

// Decide whether a Dependabot pull request may be merged automatically.
//
// Every condition must be confirmed. Missing, malformed, or unreadable data is
// a reason to refuse, never a reason to continue.
//
// Like tag-version.cjs, this is a dependency-free CommonJS module, so the
// workflow can run it without installing packages and the Mocha suite can
// `require` it.

const { appendFileSync } = require('fs');

const DEPENDABOT_LOGIN = 'dependabot[bot]';
const NPM_ECOSYSTEM = 'npm_and_yarn';
const SECURITY_GROUP_PREFIX = 'security';
// The GitHub App that reports GitHub Actions check runs.
const GITHUB_ACTIONS_APP_ID = 15368;
const ALLOWED_UPDATE_TYPES = [
  'version-update:semver-patch',
  'version-update:semver-minor'
];
const DAY_IN_MS = 24 * 60 * 60 * 1000;

/**
 * @typedef {object} UpdatedDependency
 * @property {string} [dependencyName]
 * @property {string} [dependencyType]
 * @property {string} [updateType]
 * @property {string} [packageEcosystem]
 * @property {string} [dependencyGroup]
 * @property {string} [newVersion]
 */

/**
 * Split a comma- or newline-separated list.
 * @param {string | undefined} value
 * @returns {string[]}
 */
function parseList(value) {
  return (value ?? '')
    .split(/[,\n]/)
    .map(item => item.trim())
    .filter(Boolean);
}

/**
 * Parse the `updated-dependencies-json` output of dependabot/fetch-metadata.
 * @param {string | undefined} value
 * @returns {UpdatedDependency[]} An empty array when the value is unusable.
 */
function parseDependencies(value) {
  try {
    const parsed = JSON.parse(value ?? '');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Check the pull request itself. The aggregated outputs of fetch-metadata skip
 * dependencies whose update type is unknown, so each dependency is checked.
 *
 * @param {object} pullRequest
 * @param {string | undefined} pullRequest.author
 * @param {number} pullRequest.commitCount
 * @param {UpdatedDependency[]} pullRequest.dependencies
 * @param {string[]} pullRequest.excludedDependencies
 * @returns {string[]} Reasons to refuse. Empty when every condition holds.
 */
function findPullRequestProblems(pullRequest) {
  const { author, commitCount, dependencies, excludedDependencies } = pullRequest;
  const problems = [];

  if (author !== DEPENDABOT_LOGIN) {
    problems.push(`the author is ${author || 'unknown'}, not ${DEPENDABOT_LOGIN}`);
  }

  // fetch-metadata verifies and describes the first commit only.
  if (commitCount !== 1) {
    problems.push('the pull request does not consist of exactly one Dependabot commit');
  }

  if (excludedDependencies.length === 0) {
    problems.push('the list of excluded dependencies is not set');
  }

  if (dependencies.length === 0) {
    problems.push('the updated dependencies could not be read');
  }

  for (const dependency of dependencies) {
    const name = dependency.dependencyName;
    if (!name) {
      problems.push('an updated dependency has no name');
      continue;
    }

    if (dependency.packageEcosystem !== NPM_ECOSYSTEM) {
      problems.push(`${name} is not an npm dependency`);
    }
    if (!ALLOWED_UPDATE_TYPES.includes(dependency.updateType ?? '')) {
      problems.push(`${name} is not a patch or minor update (${dependency.updateType || 'unknown'})`);
    }
    if ((dependency.dependencyGroup ?? '').startsWith(SECURITY_GROUP_PREFIX)) {
      problems.push(`${name} belongs to the security update group ${dependency.dependencyGroup}`);
    }
    // Version updates only touch direct dependencies here. An indirect one is
    // a security update, even when Dependabot does not put it in the group.
    if (!(dependency.dependencyType ?? '').startsWith('direct:')) {
      problems.push(`${name} is not a direct dependency (${dependency.dependencyType || 'unknown'})`);
    }
    if (excludedDependencies.includes(name)) {
      problems.push(`${name} is excluded from auto-merge`);
    }
  }

  return problems;
}

/**
 * Check that the CI check is required by the active rules of the base branch.
 * Another required check is not enough, and neither is a check with the same
 * name that any app may report.
 *
 * @param {unknown} rules Response of `GET /repos/{repo}/rules/branches/{branch}`.
 * @param {string} checkName
 * @returns {boolean}
 */
function isCheckRequired(rules, checkName) {
  if (!Array.isArray(rules) || !checkName) {
    return false;
  }
  return rules
    .filter(rule => rule?.type === 'required_status_checks')
    .flatMap(rule => rule.parameters?.required_status_checks ?? [])
    .some(
      check => check?.context === checkName && check.integration_id === GITHUB_ACTIONS_APP_ID
    );
}

/**
 * Security updates ignore the Dependabot cooldown, so the age of the release is
 * confirmed with the registry instead of being inferred from the pull request.
 *
 * @param {unknown} publishedAt ISO 8601 timestamp from the npm registry.
 * @param {number} minimumAgeDays
 * @param {number} now Epoch milliseconds.
 * @returns {boolean}
 */
function isReleaseOldEnough(publishedAt, minimumAgeDays, now) {
  const published = typeof publishedAt === 'string' ? Date.parse(publishedAt) : Number.NaN;
  if (Number.isNaN(published) || !(minimumAgeDays > 0)) {
    return false;
  }
  return now - published >= minimumAgeDays * DAY_IN_MS;
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {Record<string, string>} [headers]
 * @returns {Promise<any>}
 */
async function fetchJson(fetchImpl, url, headers) {
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30000) });
  if (!response.ok) {
    throw new Error(`${url} returned HTTP ${response.status}`);
  }
  return response.json();
}

/**
 * Evaluate every condition.
 *
 * @param {object} options
 * @param {NodeJS.ProcessEnv} options.env
 * @param {typeof fetch} options.fetch
 * @param {number} options.now Epoch milliseconds.
 * @returns {Promise<string[]>} Reasons to refuse. Empty when auto-merge is allowed.
 */
async function evaluate({ env, fetch: fetchImpl, now }) {
  const dependencies = parseDependencies(env.UPDATED_DEPENDENCIES);
  const problems = findPullRequestProblems({
    author: env.PR_AUTHOR,
    commitCount: Number(env.PR_COMMIT_COUNT),
    dependencies,
    excludedDependencies: parseList(env.EXCLUDED_DEPENDENCIES)
  });
  if (problems.length > 0) {
    return problems;
  }

  try {
    const rules = await fetchJson(
      fetchImpl,
      `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/rules/branches/${encodeURIComponent(env.BASE_BRANCH ?? '')}?per_page=100`,
      {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${env.GITHUB_TOKEN}`
      }
    );
    if (!isCheckRequired(rules, env.REQUIRED_CHECK ?? '')) {
      problems.push(`"${env.REQUIRED_CHECK}" is not a required status check from GitHub Actions`);
    }
  } catch (error) {
    problems.push(`the required status checks could not be read: ${error.message}`);
  }

  const minimumAgeDays = Number(env.MINIMUM_RELEASE_AGE_DAYS);
  for (const { dependencyName, newVersion } of dependencies) {
    try {
      const metadata = await fetchJson(
        fetchImpl,
        `https://registry.npmjs.org/${encodeURIComponent(dependencyName ?? '')}`
      );
      if (!isReleaseOldEnough(metadata.time?.[newVersion ?? ''], minimumAgeDays, now)) {
        problems.push(
          `${dependencyName} ${newVersion || '(unknown version)'} is not confirmed to be at least ${minimumAgeDays} days old`
        );
      }
    } catch (error) {
      problems.push(`the release date of ${dependencyName} could not be read: ${error.message}`);
    }
  }

  return problems;
}

async function main() {
  const problems = await evaluate({ env: process.env, fetch, now: Date.now() });
  const eligible = problems.length === 0;
  const summary = eligible
    ? 'Auto-merge is allowed: every condition was confirmed.'
    : ['Auto-merge is not enabled:', '', ...problems.map(problem => `- ${problem}`)].join('\n');

  process.stdout.write(`${summary}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `eligible=${eligible}\n`);
  }
}

module.exports = {
  GITHUB_ACTIONS_APP_ID,
  parseList,
  parseDependencies,
  findPullRequestProblems,
  isCheckRequired,
  isReleaseOldEnough,
  evaluate
};

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`dependabot-auto-merge: ${error.message}\n`);
    process.exit(1);
  });
}
