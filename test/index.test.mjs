import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin, { rule } from '../src/index.mjs';

const root = resolve(import.meta.dirname, '..');
const pluginPath = join(root, 'src/index.mjs');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

const PLUGIN_NAME = 'oxlint-no-unconditional-task-cleanup';
const RULE_NAME = 'no-unconditional-task-cleanup';
const DIAGNOSTIC_CODE = `${PLUGIN_NAME}(${RULE_NAME})`;

function lint(code, ruleConfig = 'error', filename = 'fixture.ts') {
  const dir = mkdtempSync(join(tmpdir(), `${PLUGIN_NAME}-`));
  try {
    const configPath = join(dir, '.oxlintrc.json');
    const filePath = join(dir, filename);
    writeFileSync(
      configPath,
      JSON.stringify({
        categories: { correctness: 'off' },
        jsPlugins: [pluginPath],
        rules: {
          [`${PLUGIN_NAME}/${RULE_NAME}`]: ruleConfig,
        },
      }),
    );
    writeFileSync(filePath, code);
    const result = spawnSync(oxlintBin, ['-c', configPath, '-f', 'json', filePath], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.ok(
      result.status === 0 || result.status === 1,
      `Unexpected exit code ${result.status}: ${result.stderr || result.stdout}`,
    );
    const parsed = JSON.parse(result.stdout);
    return parsed.diagnostics.filter((d) => d.code === DIAGNOSTIC_CODE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('exports plugin metadata and standalone rule', () => {
  assert.equal(plugin.meta.name, PLUGIN_NAME);
  assert.equal(plugin.rules[RULE_NAME], rule);
  assert.equal(typeof rule.create, 'function');
});

test('flags unconditional cleanup in .finally() and try/finally', () => {
  const failingCases = [
    [
      'shared Map with .finally() arrow cleanup',
      'const jobs = new Map(); function load(k) { const p = start(k); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }',
    ],
    [
      'shared Map with try/finally cleanup',
      'const pending = new Map(); async function load(key) { const task = start(key); pending.set(key, task); try { await task; } finally { pending.delete(key); } }',
    ],
    [
      'forced refresh bypassing single-flight check',
      'const jobs = new Map(); function load(k, force) { if (jobs.has(k) && !force) return jobs.get(k); const p = start(k); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }',
    ],
    [
      'computed property access',
      'const jobs = new Map(); function load(k) { const p = start(k); jobs["set"](k, p); return p["finally"](() => jobs["delete"](k)); }',
    ],
    [
      'storing the .finally() promise directly',
      'const jobs = new Map(); function load(k) { const p = start(k).finally(() => jobs.delete(k)); jobs.set(k, p); return p; }',
    ],
    [
      'shared Map inside a loop over keys',
      'function loadAll(keys) { const jobs = new Map(); for (const k of keys) { const p = start(k); jobs.set(k, p); p.finally(() => jobs.delete(k)); } }',
    ],
    [
      'external map reference without local new Map()',
      'function f(k) { const p = start(); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }',
    ],
    [
      'cleanup guarded only by an unrelated condition',
      'const jobs = new Map(); function load(k) { const p = start(); jobs.set(k, p); return p.finally(() => { if (ok) jobs.delete(k); }); }',
    ],
    [
      'coalesced get fallback still reinstalls under key',
      'const jobs = new Map(); function load(k) { const p = jobs.get(k) ?? start(); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }',
    ],
    [
      'unicode-escaped method names',
      String.raw`const jobs = new Map(); function load(k) { const p = start(k); jobs.set(k, p); return p['fin\u0061lly'](() => jobs['del\u0065te'](k)); }`,
    ],
  ];

  for (const [label, code] of failingCases) {
    const diagnostics = lint(code);
    assert.equal(diagnostics.length, 1, `Expected 1 diagnostic for: ${label}`);
    assert.match(diagnostics[0].message, /late completion can delete a newer entry/u);
  }
});

test('allows identity-checked cleanups, single-flight guards, and private maps', () => {
  const passingCases = [
    [
      'identity check before delete in .finally()',
      'const jobs = new Map(); function load(k) { const p = start(k); jobs.set(k, p); return p.finally(() => { if (p === jobs.get(k)) jobs.delete(k); }); }',
    ],
    [
      'early return identity check in .finally()',
      'const jobs = new Map(); function load(k) { const p = start(k); jobs.set(k, p); return p.finally(() => { if (jobs.get(k) !== p) return; jobs.delete(k); }); }',
    ],
    [
      'identity check in try/finally',
      'const pending = new Map(); async function load(key) { const task = start(key); pending.set(key, task); try { await task; } finally { if (pending.get(key) === task) pending.delete(key); } }',
    ],
    [
      'strict single-flight guard via .has()',
      'const jobs = new Map(); function load(k) { if (jobs.has(k)) return jobs.get(k); const p = start(k); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }',
    ],
    [
      'strict single-flight guard via .get()',
      'const jobs = new Map(); function load(k) { if (jobs.get(k)) return; const p = start(k); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }',
    ],
    [
      'private Map created inside the function',
      'function load(k) { const jobs = new Map(); const p = start(k); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }',
    ],
    [
      'cleanup attached to an unrelated promise',
      'const jobs = new Map(); function f(k) { const p = start(); jobs.set(k, p); other.finally(() => jobs.delete(k)); }',
    ],
    [
      'cleanup deletes a different key',
      'const jobs = new Map(); function f(k) { const p = start(); jobs.set(k, p); p.finally(() => jobs.delete(other)); }',
    ],
    [
      're-storing the existing task from the same key',
      'const jobs = new Map(); function f(k) { const p = jobs.get(k); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }',
    ],
  ];

  for (const [label, code] of passingCases) {
    const diagnostics = lint(code);
    assert.deepEqual(diagnostics, [], `Expected 0 diagnostics for: ${label}`);
  }
});

test('supports enforce and audit qualification modes', () => {
  const provenCode =
    'const jobs = new Map(); function load(k) { const p = start(k); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }';
  const provenTryFinally =
    'const pending = new Map(); async function load(key) { const task = start(key); pending.set(key, task); try { await task; } finally { pending.delete(key); } }';
  const provenWeakMap =
    'const pending = new WeakMap(); function load(key) { const task = start(key); pending.set(key, task); return task.finally(() => pending.delete(key)); }';
  const reviewOnlyCases = [
    'const jobs = new Map(); function load(k) { const p = jobs.get(k) ?? start(); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }',
    'const jobs = new Map(); function load(k) { const p = start(); jobs.set(k, p); return p.finally(() => { if (ok) jobs.delete(k); }); }',
    'function load(k) { const p = start(k); slots.set(k, p); return p.finally(() => slots.delete(k)); }',
    'const jobs = new Map(); function load(k, force) { if (jobs.has(k) && !force) return jobs.get(k); const p = start(k); jobs.set(k, p); return p.finally(() => jobs.delete(k)); }',
  ];

  // Enforce mode reports only proven cases without prefix
  const enforced = lint(provenCode, ['error', 'enforce']);
  assert.equal(enforced.length, 1);
  assert.equal(enforced[0].message.startsWith('[enforced] '), false);

  assert.equal(lint(provenTryFinally, ['error', 'enforce']).length, 1);
  assert.equal(lint(provenWeakMap, ['error', 'enforce']).length, 1);

  for (const code of reviewOnlyCases) {
    assert.deepEqual(lint(code, ['error', 'enforce']), [], `Expected enforce skip for: ${code}`);
  }

  // Audit mode reports both, tagging proven cases with [enforced]
  const auditedProven = lint(provenCode, ['error', 'audit']);
  assert.equal(auditedProven.length, 1);
  assert.ok(auditedProven[0].message.startsWith('[enforced] '));

  for (const code of reviewOnlyCases) {
    const audited = lint(code, ['error', 'audit']);
    assert.equal(audited.length, 1, `Expected audit report for: ${code}`);
    assert.equal(audited[0].message.startsWith('[enforced] '), false);
  }
});
