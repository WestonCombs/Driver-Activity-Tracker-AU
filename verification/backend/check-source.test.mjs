import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const checker = 'verification/backend/check-source.mjs';
const predecessor = 'verification/backend/predecessor-functions.sql';
const migration = 'verification/backend/dispatch-notifications.sql';

function fixture(t, fixtureEol, sourceEol) {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-source-check-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const folder of ['verification/backend', 'supabase', 'gateway']) {
    const destination = join(directory, folder);
    cpSync(join(root, folder), destination, { recursive: true });
    const eol = folder === 'verification/backend' ? fixtureEol : sourceEol;
    for (const file of readdirSync(destination, { recursive: true })) {
      if (!/\.(sql|mjs|js)$/.test(file)) continue;
      const target = join(destination, file);
      const bytes = readFileSync(target).toString('latin1');
      writeFileSync(target, Buffer.from(bytes.replace(/\r?\n/g, eol), 'latin1'));
    }
  }
  return directory;
}

function check(directory) {
  const result = spawnSync(process.execPath, [checker], { cwd: directory, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

for (const [label, fixtureEol, sourceEol] of [
  ['LF', '\n', '\n'],
  ['CRLF', '\r\n', '\r\n'],
  ['mixed line endings', '\r\n', '\n']
]) {
  test(`matches identical source in ${label}`, (t) => {
    const result = check(fixture(t, fixtureEol, sourceEol));
    assert.equal(result.status, 0, result.stderr);
  });
}

test('rejects a changed extracted function on CRLF', (t) => {
  const directory = fixture(t, '\r\n', '\r\n');
  const file = join(directory, predecessor);
  const before = readFileSync(file, 'utf8');
  const after = before.replace(/\bcreate or replace function\b/i, 'create function');
  assert.notEqual(after, before);
  writeFileSync(file, after);
  const result = check(directory);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Extracted function differs from supabase\/supervisor-admin\.sql/);
});

test('rejects changed migration bytes beyond line endings', (t) => {
  const directory = fixture(t, '\r\n', '\n');
  const file = join(directory, migration);
  writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from('-- changed\r\n')]));
  const result = check(directory);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /AssertionError.*dispatch-notifications\.sql/);
});
