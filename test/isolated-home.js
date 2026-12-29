import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The SQLite marker locks must never touch a developer's normal home in tests.
const directory = mkdtempSync(join(tmpdir(), 'archon-forge-gitlab-test-'));
process.env.HOME = process.env.USERPROFILE = directory;
afterAll(() => rmSync(directory, { recursive: true, force: true }));
