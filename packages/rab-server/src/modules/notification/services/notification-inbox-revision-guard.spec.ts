import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

/**
 * Step 9 (security review of PR 9a2, finding L1): the inbox revision is bumped by a DEFERRED constraint trigger at
 * COMMIT. A transaction that runs `SET CONSTRAINTS ... IMMEDIATE` makes that trigger fire at the end of each statement,
 * BEFORE the statement-level trigger that records the touched inboxes, so the bump would be skipped and `GET
 * /notifications` could keep answering 304 for a changed inbox. No runtime code does that today; this pins it. (Disabling
 * the trigger itself is already visible in the semantic posture goldens, which record each core trigger's enabled state.)
 */
const SRC = join(__dirname, '..', '..', '..');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      sourceFiles(path, out);
    } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) {
      out.push(path);
    }
  }
  return out;
}

describe('notification inbox revision: nothing defeats the deferred bump', () => {
  it('no runtime source runs SET CONSTRAINTS', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => /\bSET\s+CONSTRAINTS\b/i.test(readFileSync(file, 'utf8')))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });
});
