import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plan, inspect, syncLabels } from '../.github/scripts/pr-automation.cjs';

const repo = { owner: 'Personed', repo: 'openchamber' };
const pr = {
  number: 7, state: 'open', draft: false, body: '', labels: [], mergeable: true,
  head: { sha: 'a'.repeat(40) }, base: { ref: 'main', sha: 'b'.repeat(40) }, changed_files: 1,
};
const file = (filename, changes = 15) => ({ filename, changes, status: 'modified' });
const names = (pull, files) => plan(pull, files).labels;

test('size discounts tests, locks and translations and falls back to the whole diff', () => {
  const tests = [file('tests/case.ts', 600), file('bun.lock', 1500), file('packages/ui/src/lib/i18n/messages/en.ts', 20)];
  assert.deepEqual(names(pr, [...tests, file('index.js')]), ['size:S']);
  assert.deepEqual(names(pr, tests), ['size:XXL']);
});

test('review flags missing proof and sensitive renames without granting approval', () => {
  const files = [file('packages/ui/src/App.tsx'), file('packages/mobile/src/app.ts'), file('trace.log')];
  const labels = names(pr, files);
  assert.ok(labels.includes('needs-live-run'));
  assert.ok(labels.includes('needs-visual-evidence'));
  assert.ok(labels.includes('evidence-in-branch'));
  assert.ok(labels.includes('review:needs-evidence'));
  const renamed = { ...file('archive.yml'), previous_filename: '.github/workflows/vertra.yml' };
  assert.deepEqual(names(pr, [renamed]), ['size:S', 'review:human-required']);
  assert.deepEqual(names({ ...pr, draft: true }, [renamed]), ['size:S']);
});

test('pending mergeability never clears an existing conflict or invents one', () => {
  const conflict = 'merge-conflict:true';
  const pull = { ...pr, mergeable: null, labels: [{ name: conflict }] };
  assert.ok(names(pull, []).includes(conflict));
  assert.ok(!names({ ...pull, labels: [] }, []).includes(conflict));
  assert.ok(!names({ ...pull, mergeable: true }, []).includes(conflict));
  assert.ok(names({ ...pr, mergeable: false }, []).includes(conflict));
});

function fixture(requests, files = [file('index.js')]) {
  const writes = [];
  const pulls = {
    get: async () => ({ data: requests.shift() }),
    list: async () => requests.slice(0, 1),
    listFiles: async () => files,
  };
  const issues = {
    addLabels: async ({ labels }) => writes.push(['add', labels]),
    removeLabel: async ({ name }) => writes.push(['remove', name]),
    getLabel: async () => ({ data: {} }),
  };
  const github = { rest: { pulls, issues }, paginate: (fn, args) => fn(args) };
  return { writes, github };
}

test('a fork is read as metadata only and PR previews cannot mutate labels', async () => {
  const fork = { ...pr, head: { ...pr.head, repo: { full_name: 'someone/fork' } }, body: 'untrusted' };
  const { writes, github } = fixture([fork, fork]);
  const result = await inspect(github, repo, pr.number);
  assert.deepEqual(result.labels, ['size:S']);
  assert.deepEqual(writes, []);
});

test('sync reconciles owned labels only and is idempotent', async () => {
  const pull = { ...pr, labels: [{ name: 'size:XS' }, { name: 'pinned' }, { name: 'merge-conflict:true' }] };
  const { github, writes } = fixture([pull, pull]);
  await syncLabels(github, repo);
  assert.deepEqual(writes, [['add', ['size:S']], ['remove', 'size:XS'], ['remove', 'merge-conflict:true']]);
  const done = { ...pull, labels: [{ name: 'size:S' }, { name: 'pinned' }] };
  const repeat = fixture([done, done]);
  await syncLabels(repeat.github, repo);
  assert.deepEqual(repeat.writes, []);
});

test('stale, closed and incomplete reads cannot remove labels', async () => {
  for (const changed of [{ state: 'closed' }, { head: { sha: 'new' } }, { body: 'new' }, { base: { ref: 'other' } }]) {
    const { github, writes } = fixture([pr, { ...pr, ...changed }]);
    await syncLabels(github, repo);
    assert.deepEqual(writes, []);
  }
  const { github, writes } = fixture([pr, pr], []);
  await assert.rejects(syncLabels(github, repo), /incomplete/i);
  assert.deepEqual(writes, []);
});

test('a fresh repository creates only the labels needed by the current PR', async () => {
  const request = { ...pr, mergeable: false };
  const { github, writes } = fixture([request, request]);
  github.rest.issues.getLabel = async () => { throw Object.assign(new Error(), { status: 404 }); };
  github.rest.issues.createLabel = async ({ name, color }) => writes.push(['create', name, color]);
  await syncLabels(github, repo);
  assert.deepEqual(writes, [
    ['create', 'size:S', '5ebd3e'],
    ['create', 'merge-conflict:true', 'b60205'],
    ['add', ['size:S', 'merge-conflict:true']],
  ]);
});

test('a failed read is reported while unrelated PRs can still be labeled', async () => {
  const second = { ...pr, number: 8 };
  const { github, writes } = fixture([pr, second, second]);
  github.rest.pulls.list = async () => [pr, second];
  github.rest.pulls.listFiles = async ({ pull_number }) => pull_number === pr.number ? [] : [file('ok.js')];
  await assert.rejects(syncLabels(github, repo), /#7/);
  assert.deepEqual(writes, [['add', ['size:S']]]);
});
