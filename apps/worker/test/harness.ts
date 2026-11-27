import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { createDb, createDocument, type Db } from '@lomi/db';
import { truncateAll } from '@lomi/db/testing';
import { createExtractionQueue, enqueueExtraction } from '@lomi/jobs';

export const DB_URL = process.env.TEST_DATABASE_URL!;
export const REDIS_URL = process.env.TEST_REDIS_URL!;
const MAIN = join(__dirname, '../dist/main.js');
const FIXTURES = join(__dirname, '../../../fixtures/documents');

export const pdf = (name: string) => ({
  name,
  bytes: new Uint8Array(readFileSync(join(FIXTURES, name))),
});

/** Run the real, built worker as a separate process so we can SIGKILL it. */
export function startWorker(env: Record<string, string> = {}): ChildProcess & { output: string[] } {
  const child = spawn(process.execPath, [MAIN], {
    env: {
      ...process.env,
      DATABASE_URL: DB_URL,
      REDIS_URL: REDIS_URL,
      LLM_PROVIDER: 'fake',
      LEASE_MS: '2000',
      HEARTBEAT_MS: '500',
      RECONCILE_INTERVAL_MS: '300',
      RETRY_BACKOFF_MS: '100',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as ChildProcess & { output: string[] };
  child.output = [];
  child.stdout!.on('data', (d) => child.output.push(String(d)));
  child.stderr!.on('data', (d) => child.output.push(String(d)));
  return child;
}

export async function stopWorker(
  child: ChildProcess,
  signal: NodeJS.Signals = 'SIGTERM',
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.kill(signal);
  });
}

export async function waitFor<T>(
  fn: () => Promise<T | undefined | null | false>,
  timeoutMs = 15_000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function statusOf(db: Db, versionId: string) {
  return (
    await db.documentVersion.findUniqueOrThrow({
      where: { id: versionId },
      select: { status: true },
    })
  ).status;
}

export async function flushRedis(): Promise<void> {
  const r = new Redis(REDIS_URL);
  await r.flushall();
  r.disconnect();
}

export async function resetState(): Promise<void> {
  await truncateAll(DB_URL);
  await flushRedis();
}

export { createDb, createDocument, createExtractionQueue, enqueueExtraction };
