# oxlint-no-unconditional-task-cleanup

Oxlint plugin that flags unconditional `map.delete(key)` in a `finally` handler after storing an async task under the same key.

## The Problem

Tracking in-flight async work in a shared `Map` or `WeakMap` (for deduplication, caching, or job coordination) is a common JavaScript pattern. When a newer task replaces an older entry for the same key—for example during a forced refresh, retry, or cache invalidation—an unconditional `tasks.delete(key)` in the older task's `.finally()` or `try / finally` block executes when the older task settles and **deletes the newer in-flight entry**.

In production, this causes subtle concurrency bugs:

- **Duplicate concurrent work**: once the older task clears the map slot, subsequent callers no longer see the active replacement task and spawn overlapping requests or writes.
- **Lost coordination and double execution**: single-flight guards and per-key locks silently break under load spikes or forced refreshes.
- **Hard-to-reproduce timing races**: the bug only triggers when an older task finishes after a replacement task is installed.

## Problematic Code

### Unconditional cleanup in `.finally()`

```ts
const inFlight = new Map<string, Promise<Data>>();

export function loadUser(id: string) {
  const task = fetchUser(id);
  inFlight.set(id, task);
  // If loadUser(id) is called again before `task` finishes,
  // settling the first task deletes the second task's entry.
  return task.finally(() => inFlight.delete(id));
}
```

### Unconditional cleanup in `try / finally`

```ts
const pending = new Map<string, Promise<void>>();

export async function syncAccount(accountId: string) {
  const job = runSync(accountId);
  pending.set(accountId, job);
  try {
    await job;
  } finally {
    // Runs even if `pending.get(accountId)` now points to a newer job.
    pending.delete(accountId);
  }
}
```

### Forced refresh bypassing a single-flight guard

```ts
const jobs = new Map<string, Promise<Result>>();

export function loadReport(key: string, force = false) {
  if (jobs.has(key) && !force) {
    return jobs.get(key)!;
  }
  const task = computeReport(key);
  jobs.set(key, task);
  // A `force = true` call replaces the older entry, which will still
  // unconditionally delete `key` when it settles.
  return task.finally(() => jobs.delete(key));
}
```

### Storing the `.finally()` promise directly or guarding on an unrelated flag

```ts
const jobs = new Map<string, Promise<void>>();

export function enqueue(key: string) {
  const task = startJob(key).finally(() => jobs.delete(key));
  jobs.set(key, task);
  return task;
}

export function refresh(key: string, shouldCleanup: boolean) {
  const task = startJob(key);
  jobs.set(key, task);
  // Checking an unrelated flag does not verify slot ownership.
  return task.finally(() => {
    if (shouldCleanup) {
      jobs.delete(key);
    }
  });
}
```

## Safe Alternatives

### Verify task identity before deleting (`.finally()`)

```ts
const inFlight = new Map<string, Promise<Data>>();

export function loadUser(id: string) {
  const task = fetchUser(id);
  inFlight.set(id, task);
  return task.finally(() => {
    if (inFlight.get(id) === task) {
      inFlight.delete(id);
    }
  });
}
```

### Verify task identity with an early return (`try / finally`)

```ts
const pending = new Map<string, Promise<void>>();

export async function syncAccount(accountId: string) {
  const job = runSync(accountId);
  pending.set(accountId, job);
  try {
    await job;
  } finally {
    if (pending.get(accountId) !== job) {
      return;
    }
    pending.delete(accountId);
  }
}
```

### Enforce strict single-flight insertion (no replacement possible)

```ts
const jobs = new Map<string, Promise<Result>>();

export function loadReport(key: string) {
  if (jobs.has(key)) {
    return jobs.get(key)!;
  }
  const task = computeReport(key);
  jobs.set(key, task);
  return task.finally(() => jobs.delete(key));
}
```

## Usage

Install the plugin alongside Oxlint:

```sh
npm install -D oxlint oxlint-no-unconditional-task-cleanup
```

Add it to your `.oxlintrc.json`:

```json
{
  "jsPlugins": ["oxlint-no-unconditional-task-cleanup"],
  "rules": {
    "oxlint-no-unconditional-task-cleanup/no-unconditional-task-cleanup": "error"
  }
}
```

### Modes (optional)

This rule accepts an optional qualification mode (`"enforce"` or `"audit"`):

- **Default (no option)**: reports all detected unconditional task cleanups.
- **`"enforce"`**: restricts reports to high-confidence CI findings—a module-level `new Map()` / `new WeakMap()`, a direct unconditional `set(key, task)` of a newly started call, and an unbranched `delete(key)` in `finally`.
- **`"audit"`**: reports all findings (same as default) and prefixes high-confidence findings with `[enforced] ` so you can separate blocking candidates from review warnings.

```json
{
  "jsPlugins": ["oxlint-no-unconditional-task-cleanup"],
  "rules": {
    "oxlint-no-unconditional-task-cleanup/no-unconditional-task-cleanup": ["error", "enforce"]
  }
}
```

### Programmatic usage

You can also import the rule definition directly to compose it into your own custom Oxlint JS plugin:

```js
import { rule } from 'oxlint-no-unconditional-task-cleanup';

export default {
  meta: { name: 'my-plugin' },
  rules: {
    'no-unconditional-task-cleanup': rule,
  },
};
```

## Development

```sh
npm install
npm test
```

## License

MIT © Brendan Irvine-Broque — see [LICENSE](LICENSE).
