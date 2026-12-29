'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { aclRuleProblems, parseAclFile, parseCompose, parseScript, check, COVERED, CI_ONLY } = require('./check-redis-acl-no-client-kill.cjs');

const ROOT = path.resolve(__dirname, '..');
// The reviewed production / app command set (docker-compose.production.yml, redis-users.acl.example).
const APP = '+@all -@admin -@dangerous +info +client|setname +client|getname +client|id +client|info +client|list -flushall -flushdb -keys -swapdb -client|setinfo';
const app = (extra = '') => `resetkeys ~* resetchannels &* ${APP} ${extra}`.trim().split(/\s+/);

test('the reviewed app, healthcheck and ops command sets pass', () => {
  assert.deepEqual(aclRuleProblems(app()), []);
  assert.deepEqual(aclRuleProblems('resetkeys resetchannels -@all +ping'.split(' ')), []);
  assert.deepEqual(aclRuleProblems('resetkeys ~* resetchannels -@all +ping +info'.split(' ')), []);
  assert.deepEqual(aclRuleProblems(['allcommands', '-@admin', '-@dangerous']), []);
  // A later denial of the subcommand itself is fine.
  assert.deepEqual(aclRuleProblems(['-@all', '+client|list', '-client|kill']), []);
});

test('DENIAL: each forbidden form fails, alone and appended to the reviewed app set', () => {
  for (const [rules, re] of [
    [['-@all', '+client|kill'], /grants \+client\|kill/],
    [['-@all', '+CLIENT|KILL'], /grants \+client\|kill/], // ACL rules are case-insensitive
    [['-@all', '+client'], /grants \+client \(the whole CLIENT command/],
    [['-@all', '+@admin'], /grants \+@admin/],
    [['-@all', '+@dangerous'], /grants \+@dangerous/],
    [['+@all'], /grants \+@all without -@admin and -@dangerous after it/],
    [['allcommands'], /grants allcommands without -@admin and -@dangerous after it/],
    [['+@all', '-@admin'], /grants \+@all without -@admin and -@dangerous/],
    [['+@all', '-@dangerous'], /grants \+@all without -@admin and -@dangerous/],
    // A denial BEFORE +@all does not count: rules apply left to right.
    [['-@admin', '-@dangerous', '+@all'], /grants \+@all without -@admin and -@dangerous after it/],
    [app('+client|kill'), /grants \+client\|kill/],
    [app('+client'), /grants \+client /],
    [app('+@admin'), /grants \+@admin/],
    [app('+@dangerous'), /grants \+@dangerous/],
    [app('+@all'), /grants \+@all without/],
    [app('allcommands'), /grants allcommands without/],
  ]) {
    const problems = aclRuleProblems(rules);
    assert.ok(problems.some((p) => re.test(p)), `${rules.join(' ')}: ${JSON.stringify(problems)}`);
  }
});

test('DENIAL: an effective grant through another category of CLIENT KILL (@slow, @connection) fails', () => {
  // Verified against redis 7.4 with ACL DRYRUN: these allow CLIENT KILL although -@admin -@dangerous are present.
  for (const extra of ['+@slow', '+@connection']) {
    const problems = aclRuleProblems(app(extra));
    assert.ok(problems.some((p) => p.includes(`CLIENT KILL is granted: ${extra} is the last rule`)), `${extra}: ${JSON.stringify(problems)}`);
  }
  // ...and a later denial takes it away again.
  assert.deepEqual(aclRuleProblems(app('+@connection -client|kill')), []);
  // A literal +client|kill is refused even when a later rule takes it away (the owner's rule names the word itself).
  assert.deepEqual(aclRuleProblems(['-@all', '+client|kill', '-client']), ['grants +client|kill']);
});

test('the parsers read every form the covered files use', () => {
  assert.deepEqual(parseAclFile('# comment user x on +@all\nuser crewflow on #abc -@all +ping\n\nuser ops off resetpass -@all'), [
    { user: 'crewflow', rules: ['on', '#abc', '-@all', '+ping'] },
    { user: 'ops', rules: ['off', 'resetpass', '-@all'] },
  ]);
  const compose = [
    'services:',
    '  rab-redis:',
    '    # - --user',
    '    command:',
    '      - redis-server',
    '      - --appendonly',
    "      - 'yes'",
    '      - --user',
    '      - crewflow',
    "      - 'on'",
    "      - '+@all'",
    "      - '-@admin'",
    '      - --user',
    '      - healthcheck',
    '      - nopass',
    '    environment:',
    '      X: y',
    '  other:',
    '    command: redis-server --port 1 --user inline on nopass +client|kill --save ""',
  ].join('\n');
  assert.deepEqual(parseCompose(compose), [
    { user: 'crewflow', rules: ['on', '+@all', '-@admin'] },
    { user: 'healthcheck', rules: ['nopass'] },
    { user: 'inline', rules: ['on', 'nopass', '+client|kill'] },
  ]);
  const script = [
    "const PERMS = 'resetkeys ~* +@all -@admin -@dangerous';",
    '// `user commented on +client|kill`',
    'write([',
    '  `user crewflow on #${sha(x)} ${PERMS}`,',
    "  'user healthcheck on nopass -@all +ping',",
    ']);',
    "run('redis-cli --user crewflow --pass x ping');",
    "const args = ['--user', 'ciaudit', 'on', '-@all', '+acl|log'];",
  ].join('\n');
  assert.deepEqual(parseScript(script), [
    { user: '(a rule list)', rules: ['resetkeys', '~*', '+@all', '-@admin', '-@dangerous'] },
    { user: 'crewflow', rules: ['on', '#${sha(x)}', 'resetkeys', '~*', '+@all', '-@admin', '-@dangerous'] },
    { user: 'healthcheck', rules: ['on', 'nopass', '-@all', '+ping'] },
    { user: 'ciaudit', rules: ['on', '-@all', '+acl|log'] },
  ]);
});

test('passes on the real repository files (every covered file read, every expected user found)', () => {
  const { problems, covered, scanned } = check(ROOT);
  assert.deepEqual(problems, []);
  assert.equal(covered.length, COVERED.length);
  assert.ok(scanned > 100, `only ${scanned} files scanned`);
});

/** A copy of the covered files in a temp root, with `edit(file, text)` applied; returns check()'s problems. */
function problemsWith(edits = {}, moreFiles = {}) {
  const extraFiles = { 'packages/rab-server/src/plain.ts': 'export const x = 1;\n', ...moreFiles };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crewtest-acl-check-'));
  try {
    const files = [];
    for (const { file } of COVERED) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      fs.writeFileSync(path.join(root, file), edits[file] ? edits[file](text) : text);
      files.push(file);
    }
    for (const [file, text] of Object.entries(extraFiles)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
      files.push(file);
    }
    return check(root, { files }).problems;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('DENIAL: each forbidden form fails in each real covered file', () => {
  assert.deepEqual(problemsWith(), []);
  const forms = ['+client|kill', '+client', '+@admin', '+@dangerous', '+@all', 'allcommands'];
  // After the crewflow user's last rule (-client|setinfo), as a later rule.
  const composeInject = (form) => (t) => {
    const lines = t.split('\n');
    const user = lines.findIndex((l) => l.trim() === '- crewflow');
    const at = lines.findIndex((l, i) => i > user && l.trim() === "- '-client|setinfo'");
    lines.splice(at + 1, 0, lines[at].replace("'-client|setinfo'", `'${form}'`));
    return lines.join('\n');
  };
  const inject = {
    'packages/rab-docker/docker-compose.production.yml': composeInject,
    'packages/rab-docker/docker-compose.external-db.yml': composeInject,
    'packages/rab-docker/env/redis-users.acl.example': (form) => (t) => t.replace(/^(user crewflow .*)$/m, `$1 ${form}`),
    'packages/rab-docker/digitalocean/env/redis-users.acl.example': (form) => (t) => t.replace(/^(user crewflow .*)$/m, `$1 ${form}`),
    'packages/rab-docker/staging/rehearsal/run-image-rehearsal.cjs': (form) => (t) => t.replace("-client|setinfo';", `-client|setinfo ${form}';`),
  };
  // Every covered file is injected: a file added to COVERED without a denial case here fails.
  assert.deepEqual(Object.keys(inject).sort(), COVERED.map((c) => c.file).sort());
  for (const [file, edit] of Object.entries(inject)) {
    for (const form of forms) {
      const problems = problemsWith({ [file]: edit(form) });
      const escaped = form.replace(/[|+@]/g, (c) => `\\${c}`);
      assert.ok(problems.some((p) => p.startsWith(`${file}: user `) && new RegExp(escaped).test(p)), `${file} + ${form}: ${JSON.stringify(problems)}`);
    }
  }
});

test('DENIAL: a covered file that is missing, or no longer yields its users, fails closed', () => {
  const file = 'packages/rab-docker/env/redis-users.acl.example';
  const problems = problemsWith({ [file]: (t) => t.replace(/^user crewflow .*$/m, '') });
  assert.ok(problems.some((p) => p === `${file}: user crewflow not found (the file's format changed, or the parser no longer reads it)`), JSON.stringify(problems));
  const compose = 'packages/rab-docker/docker-compose.production.yml';
  const flattened = problemsWith({ [compose]: (t) => t.replace(/- --user/g, '- --usr') });
  assert.ok(flattened.some((p) => p.startsWith(`${compose}: user default not found`)), JSON.stringify(flattened));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crewtest-acl-check-'));
  try {
    const { problems: gone } = check(root, { files: [] });
    for (const { file: f } of COVERED) assert.ok(gone.some((p) => p.startsWith(`${f}: not found`)), JSON.stringify(gone));
    assert.ok(gone.some((p) => /no file was scanned/.test(p)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DENIAL: an ACL definition in a file the check does not know fails, in every form; tests and docs do not', () => {
  for (const [file, text] of [
    ['packages/rab-docker/new/redis.acl', 'user crewflow on #abc resetkeys -@all +ping\n'],
    ['packages/rab-docker/docker-compose.new.yml', 'services:\n  r:\n    command:\n      - redis-server\n      - --user\n      - crewflow\n'],
    ['packages/rab-docker/scripts/new.cjs', "spawn('redis-server', ['--user', 'crewflow', 'on', '+@all']);\n"],
    ['packages/rab-docker/scripts/new.sh', 'redis-cli ACL SETUSER crewflow on +@all\n'],
    ['packages/rab-docker/scripts/new2.sh', 'exec redis-server --port 6379 --user crewflow on nopass -@all\n'],
    ['packages/rab-docker/scripts/new3.cjs', "const line = `user crewflow on #${h} -@all +ping`;\n"],
  ]) {
    const problems = problemsWith({}, { [file]: text });
    assert.ok(problems.some((p) => p.startsWith(`${file}: defines Redis ACL users but is not reviewed`)), `${file}: ${JSON.stringify(problems)}`);
  }
  // Tests build forbidden ACLs on purpose; prose is not a definition.
  assert.deepEqual(problemsWith({}, {
    'packages/rab-docker/scripts/x.test.cjs': "cmd.push('--user', 'backdoor', 'on', 'nopass', '+@all');\n",
    'packages/rab-docker/README.md': 'user crewflow on +@all\n',
    'packages/rab-front/src/a.ts': '// when the user clicks on the button\nconst s = "the user is on holiday";\n',
  }), []);
});

test('the CI-only exception is exactly the restricted-Redis CI script, and the real files hold no unknown definition', () => {
  assert.deepEqual(Object.keys(CI_ONLY), ['packages/rab-docker/scripts/ci-restricted-redis.cjs']);
  // The CI script really is the only one: drop it from CI_ONLY's effect by checking it as an unknown file elsewhere.
  const ci = fs.readFileSync(path.join(ROOT, 'packages/rab-docker/scripts/ci-restricted-redis.cjs'), 'utf8');
  const problems = problemsWith({}, { 'packages/rab-docker/scripts/copy-of-ci.cjs': ci });
  assert.ok(problems.some((p) => p.startsWith('packages/rab-docker/scripts/copy-of-ci.cjs: defines Redis ACL users')), JSON.stringify(problems));
});
