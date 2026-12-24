const {
  COMMITTED_MEDIA, MISSING_SCREENSHOTS, UNPROVEN_RUNTIME,
  evaluateRuntimeProof, evaluateVisualEvidence, listPullFiles,
} = require('./pr-checks.cjs');

const sizes = [
  [10, 'XS', '0e8a16'], [30, 'S', '5ebd3e'], [100, 'M', 'fbca04'],
  [500, 'L', 'fe7d37'], [1000, 'XL', 'd93f0b'], [Infinity, 'XXL', 'b60205'],
];
const conflict = 'merge-conflict:true';
const evidence = 'review:needs-evidence';
const manual = 'review:human-required';
const colors = new Map([
  ...sizes.map(([, size, color]) => ['size:' + size, color]),
  ...[COMMITTED_MEDIA, MISSING_SCREENSHOTS, UNPROVEN_RUNTIME].map(({ label }) => [label.name, label.color]),
  [conflict, 'b60205'], [evidence, 'fbca04'], [manual, '5319e7'],
]);
const excluded = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.|\.snap$|(^|\/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml)$|^packages\/ui\/src\/lib\/i18n\/messages\//;
const sensitive = /^(\.github\/|\.agents\/|\.opencode\/|deploy\/|vertracloud\.config$)|(^|\/)AGENTS\.md$/;

function plan(pr, files) {
  const sum = (list) => list.reduce((n, file) => n + file.changes, 0);
  const lines = sum(files.filter((file) => !excluded.test(file.filename))) || sum(files);
  const size = 'size:' + sizes.find(([limit]) => lines < limit)[1];
  const labels = [size];
  const visual = evaluateVisualEvidence({ pr, files });
  const proof = evaluateRuntimeProof({ pr, files });
  if (visual.committedMedia.length) labels.push(COMMITTED_MEDIA.label.name);
  if (visual.missingScreenshots) labels.push(MISSING_SCREENSHOTS.label.name);
  if (proof.unproven.length || proof.knownProblems) labels.push(UNPROVEN_RUNTIME.label.name);
  const needsEvidence = labels.length > 1;
  const policy = files.some((f) => sensitive.test(f.filename) || sensitive.test(f.previous_filename ?? ''));
  if (!pr.draft && policy) labels.push(manual);
  else if (!pr.draft && needsEvidence) labels.push(evidence);

  const current = pr.labels.map((label) => label.name);
  const unknown = pr.mergeable == null;
  if (pr.mergeable === false || (unknown && current.includes(conflict))) labels.push(conflict);
  const reports = {
    'pr-intake': [size, lines + ' counted lines', ...labels.filter((name) => name.startsWith('needs-') || name === 'evidence-in-branch')],
    'pr-review': [
      policy ? 'Deployment or repository policy needs human review' : 'No policy files changed',
      ...proof.unproven.map((runtime) => 'Missing runtime evidence for ' + runtime),
      ...(proof.knownProblems ? ['Known problems listed'] : []),
      ...(needsEvidence ? ['Check the evidence before merging'] : []),
    ],
    'label-merge-conflict': [unknown ? 'GitHub is computing mergeability' : pr.mergeable ? 'No merge conflicts' : 'Merge conflicts detected'],
  };
  return { labels, current, reports };
}

async function inspect(github, repo, number) {
  const read = async () => (await github.rest.pulls.get({ ...repo, pull_number: number })).data;
  const pr = await read();
  if (pr.state !== 'open' || pr.base.ref !== 'main') return null;
  const files = await listPullFiles({ github, ...repo, pr });
  if (files.length !== pr.changed_files) throw new Error('Incomplete file list for PR #' + number);
  const latest = await read();
  if (latest.state !== 'open' || latest.base.ref !== 'main' || latest.base.sha !== pr.base.sha
    || latest.head.sha !== pr.head.sha || latest.body !== pr.body || latest.draft !== pr.draft) return null;
  return plan(latest, files);
}

async function syncLabels(github, repo) {
  const { issues, pulls } = github.rest;
  const open = await github.paginate(pulls.list, { ...repo, base: 'main', state: 'open', per_page: 100 });
  const failures = [];
  for (const { number } of open) {
    try {
      const result = await inspect(github, repo, number);
      if (!result) continue;
      const { labels, current } = result;
      const target = { ...repo, issue_number: number };
      const missing = labels.filter((name) => !current.includes(name));
      for (const name of missing) {
        try {
          await issues.getLabel({ ...repo, name });
        } catch (error) {
          if (error.status !== 404) throw error;
          await issues.createLabel({ ...repo, name, color: colors.get(name) });
        }
      }
      if (missing.length) await issues.addLabels({ ...target, labels: missing });
      for (const name of current) {
        if (colors.has(name) && !labels.includes(name)) await issues.removeLabel({ ...target, name });
      }
    } catch (error) {
      failures.push('#' + number + ' (' + (error.status ?? error.message) + ')');
    }
  }
  if (failures.length) throw new Error('Label sync failed for ' + failures.join(', '));
}

module.exports = { plan, inspect, syncLabels };
