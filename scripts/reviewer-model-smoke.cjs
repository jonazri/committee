// Hermetic checks of workflow dispatch, its emitted Gemini retry and Grok commands, and lens assignment.
// Run with: node scripts/reviewer-model-smoke.cjs (no provider calls).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const source = fs.readFileSync(path.join(root, 'prompts/committee-review.js'), 'utf8');
const workflow = new AsyncFunction('args', 'phase', 'log', 'agent', 'pipeline',
  source.replace(/^export const /m, 'const '));
const scratch = fs.mkdtempSync(path.join(root, '.tmp.models-'));
const projectRoot = path.join(scratch, 'reviewed repo');
const sessionDir = path.join(projectRoot, '.committee/session-test');
const promptsDir = path.join(scratch, 'prompts');
const tempDir = path.join(scratch, 'tmp');
const grokTmp = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'committee-grok-'));
const callLog = path.join(scratch, 'model-calls');

async function dispatch(overrides = {}) {
  const calls = {};
  const result = await workflow({
    projectRoot, sessionDir, promptsDir, scopeType: 'files',
    diffPath: path.join(sessionDir, 'diff.txt'), diffStatPath: 'stat.txt', ...overrides,
  }, () => {}, () => {}, async (prompt, options) => {
    calls[options.label] = { prompt, ...options };
    return { ran_ok: true, findings: [] };
  }, async (items, ...stages) => Promise.all(items.map(async item => {
    for (const stage of stages) item = await stage(item);
    return item;
  })));
  assert(result.quorum >= 2);
  return calls;
}

function shell(command, outcome) {
  const result = spawnSync('bash', ['-c', command], {
    encoding: 'utf8', cwd: projectRoot,
    env: { ...process.env, TMPDIR: tempDir, MODEL_CALL_LOG: callLog, NEON_RESULT: outcome },
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
}

async function retryCase(outcome, override, expectedModels) {
  fs.writeFileSync(callLog, '');
  const calls = await dispatch(override ? { geminiModel: override } : {});
  const lines = calls['review:Gemini'].prompt.split('\n').map(line => line.trim());
  shell(lines.find(line => line.startsWith('cd ')), outcome);
  const retry = lines.find(line => line.startsWith('[ -s '));
  if (override) assert.equal(retry, undefined, 'explicit pin must suppress retry');
  else {
    assert(retry, 'default pin must supply a retry');
    // Simulate the launcher's classification of a clearly non-review response.
    if (outcome === 'non-review') shell(lines.find(line => line.startsWith('mv -f ')), outcome);
    shell(retry, outcome);
  }
  assert.deepEqual(fs.readFileSync(callLog, 'utf8').trim().split('\n'), expectedModels);
  if (!override) assert.match(fs.readFileSync(path.join(sessionDir, 'gemini.md'), 'utf8'), /review findings/);
  assert.deepEqual(fs.readdirSync(tempDir), [], 'per-call homes must be cleaned');
}

(async () => {
  for (const dir of [sessionDir, promptsDir, tempDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'diff.txt'), '+reviewed data\n');
  fs.writeFileSync(path.join(promptsDir, 'agy-review.sh'), `#!/usr/bin/env bash
set -eu
cat >/dev/null
printf '%s\\n' "$2" >> "$MODEL_CALL_LOG"
: > "$5"; : > "$6"
if [ "$2" = gemini-4-hydrogen-high ] || [ "$NEON_RESULT" = review ]; then
  printf 'review findings\\n' > "$5"
elif [ "$NEON_RESULT" = non-review ]; then
  printf 'No artifact received\\n' > "$5"
fi
`);

  for (const model of ['opus', 'sonnet', 'haiku', 'fable', 'claude-opus-5-5', 'claude-sonnet-5-5']) {
    const calls = await dispatch({ reviewerModel: model, kiroModel: 'claude-sonnet-5.5' });
    assert.equal(calls['review:Claude'].model, model, `preserve pin ${model}`);
    assert.match(calls['review:Kiro'].prompt, /--model claude-sonnet-5\.5 --no-interactive/);
  }
  for (const model of [undefined, '', 'bad model', '$(touch PWN)']) {
    const calls = await dispatch({ reviewerModel: model });
    assert.equal(calls['review:Claude'].model, 'opus');
  }
  for (const scopeType of ['files', 'plan', 'commit', 'branch_diff', 'uncommitted', 'sha_range', 'pr']) {
    for (const trust of ['auto', 'read-only']) {
      const calls = await dispatch({ scopeType, trust });
      assert.match(calls['review:Codex'].prompt, /-c model=gpt-6\.3-astra/);
      assert.match(calls['review:Kiro'].prompt, /--model claude-opus-5\.5/);
      assert.match(calls['review:Gemini'].prompt, /'gemini-helium-high'/);
      assert.equal(calls['review:Gemini-Pro'], undefined, 'single Gemini slot');
      assert.match(calls['review:Grok'].prompt, /grok-review\.sh 'grok-4\.7' 'high' /);
      assert.match(calls['review:Grok'].prompt, /clearly NOT a review .* set ran_ok=false/);
    }
  }
  const helium = 'gemini-helium-high', hydrogen = 'gemini-4-hydrogen-high';
  await retryCase('empty', null, [helium, hydrogen]);
  await retryCase('review', null, [helium]);
  await retryCase('non-review', null, [helium, hydrogen]);
  await retryCase('empty', 'gemini-4-carbon-high', ['gemini-4-carbon-high']);
  const lensRoot = path.join(scratch, 'lens-repo'), adjudicationsPath = path.join(lensRoot, 'adj.md');
  const LENS = /COVERAGE LENS \(yours alone\)/;
  let lensCalls = await dispatch({ projectRoot: lensRoot, adjudicationsPath });
  assert.match(lensCalls['review:Gemini'].prompt, LENS);
  assert.doesNotMatch(lensCalls['review:Claude'].prompt, LENS);
  for (const name of ['Kiro', 'Grok']) assert.doesNotMatch(lensCalls[`review:${name}`].prompt, LENS);
  lensCalls = await dispatch({ projectRoot: lensRoot, adjudicationsPath, enabledReviewers: ['claude', 'codex'] });
  assert.match(lensCalls['review:Claude'].prompt, LENS);

  fs.copyFileSync(path.join(root, 'prompts/grok-review.sh'), path.join(promptsDir, 'grok-review.sh'));
  const grokBin = path.join(scratch, 'bin'), grokArgvFile = path.join(scratch, 'grok-argv');
  const grokCwdFile = path.join(scratch, 'grok-cwd'), grokEnvFile = path.join(scratch, 'grok-env');
  fs.mkdirSync(grokBin);
  fs.writeFileSync(path.join(grokBin, 'grok'), `#!/usr/bin/env bash
printf '%s\\0' "$@" > "$GROK_ARGV"
pwd > "$GROK_CWD"
env | grep '^GROK_[A-Z_]*_ENABLED=' | sort > "$GROK_ENVF"
printf 'grok review\\n'
`, { mode: 0o755 });
  async function grokArgv(overrides) {
    const calls = await dispatch(overrides);
    const cmd = calls['review:Grok'].prompt.split('\n').map(line => line.trim()).find(line => line.startsWith('timeout '));
    const result = spawnSync('bash', ['-c', cmd], {
      encoding: 'utf8', cwd: projectRoot, env: { ...process.env, PATH: `${grokBin}:${process.env.PATH}`, TMPDIR: grokTmp,
        GROK_ARGV: grokArgvFile, GROK_CWD: grokCwdFile, GROK_ENVF: grokEnvFile },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(fs.readFileSync(path.join(sessionDir, 'grok.md'), 'utf8'), /grok review/);
    const cwd = fs.readFileSync(grokCwdFile, 'utf8').trim();
    assert(cwd.startsWith(grokTmp + path.sep), `grok must run outside the reviewed repo: ${cwd}`);
    assert.deepEqual(fs.readdirSync(grokTmp), [], 'grok work dir must be cleaned');
    const env = fs.readFileSync(grokEnvFile, 'utf8').trim().split('\n');
    for (const name of ['CLAUDE', 'CURSOR']) for (const cell of ['SKILLS', 'RULES', 'AGENTS', 'MCPS', 'HOOKS']) {
      assert(env.includes(`GROK_${name}_${cell}_ENABLED=0`), `${name} ${cell} compat must be off`);
    }
    assert(env.includes('GROK_MANAGED_MCPS_ENABLED=0'), 'managed MCP must be off');
    return fs.readFileSync(grokArgvFile, 'utf8').split('\0').slice(0, -1);
  }
  function grokFailure(name, stub, bound = '30') {
    const dir = path.join(scratch, `fail-${name}`), out = path.join(dir, 'grok.md'), err = path.join(dir, 'grok.err');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'grok'), `#!/usr/bin/env bash\n${stub}\n`, { mode: 0o755 });
    const result = spawnSync('timeout', ['-k', '30', bound, 'bash', path.join(promptsDir, 'grok-review.sh'), 'grok-4.7', 'high', 'review', out, err], {
      encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TMPDIR: grokTmp },
    });
    assert.equal(fs.readFileSync(out, 'utf8'), '', `${name}: no partial review may remain`);
    assert.deepEqual(fs.readdirSync(grokTmp), [], `${name}: grok work dir must be cleaned`);
    return { status: result.status, err: fs.readFileSync(err, 'utf8') };
  }
  let failed = grokFailure('nonzero', 'echo partial; exit 3');
  assert.equal(failed.status, 3);
  assert.match(failed.err, /exited non-zero \(3\)/);
  failed = grokFailure('empty', 'exit 0');
  assert.equal(failed.status, 0);
  assert.match(failed.err, /empty output/);
  for (const [name, stub] of [['timeout', 'echo partial; exec sleep 60'], ['stubborn', "trap '' TERM; echo partial; exec sleep 60"]]) {
    failed = grokFailure(name, stub, '1');
    assert.equal(failed.status, 124, name);
    assert.match(failed.err, /terminated before grok finished/);
  }

  const helper = path.join(promptsDir, 'grok-review.sh'), relDir = path.join(scratch, 'relative');
  fs.mkdirSync(relDir);
  const helperEnv = extra => ({ ...process.env, PATH: `${grokBin}:${process.env.PATH}`, TMPDIR: grokTmp,
    GROK_ARGV: grokArgvFile, GROK_CWD: grokCwdFile, GROK_ENVF: grokEnvFile, ...extra });
  let direct = spawnSync('bash', [helper, 'grok-4.7', 'high', 'review', 'out.md', 'out.err'], { encoding: 'utf8', cwd: relDir, env: helperEnv() });
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(fs.readFileSync(path.join(relDir, 'out.md'), 'utf8'), /grok review/, 'relative output paths must resolve from the caller cwd');
  fs.writeFileSync(path.join(relDir, 'out.err'), 'stale\n');
  direct = spawnSync('bash', [helper, 'grok-4.7', 'high', 'review', 'out.md', 'out.err'], { encoding: 'utf8', cwd: relDir, env: helperEnv({ TMPDIR: path.join(scratch, 'missing') }) });
  assert.equal(direct.status, 1);
  assert.equal(fs.readFileSync(path.join(relDir, 'out.md'), 'utf8'), '', 'a setup failure must clear the previous review');
  assert.equal(fs.readFileSync(path.join(relDir, 'out.err'), 'utf8'), 'grok-review.sh: mktemp failed\n');

  fs.rmSync(grokCwdFile, { force: true });
  const repoTmp = path.join(scratch, 'repo-tmp', 'tmp');
  fs.mkdirSync(repoTmp, { recursive: true });
  fs.mkdirSync(path.join(scratch, 'repo-tmp', '.git'));
  const [insideOut, insideErr] = ['inside.md', 'inside.err'].map(name => path.join(scratch, name));
  const inside = spawnSync('bash', [path.join(promptsDir, 'grok-review.sh'), 'grok-4.7', 'high', 'review', insideOut, insideErr], {
    encoding: 'utf8', env: { ...process.env, PATH: `${grokBin}:${process.env.PATH}`, TMPDIR: repoTmp,
      GROK_ARGV: grokArgvFile, GROK_CWD: grokCwdFile, GROK_ENVF: grokEnvFile },
  });
  assert.equal(inside.status, 1, 'a temp dir inside a git repo must be refused');
  assert(!fs.existsSync(grokCwdFile), 'grok must not start inside a git repo');
  assert.equal(fs.readFileSync(insideOut, 'utf8'), '');
  assert.match(fs.readFileSync(insideErr, 'utf8'), /set TMPDIR outside it/);
  assert.deepEqual(fs.readdirSync(repoTmp), [], 'refused work dir must be cleaned');
  const flag = (argv, name) => argv[argv.indexOf(name) + 1];
  for (const trust of ['auto', 'read-only']) {
    const argv = await grokArgv({ trust });
    assert.equal(argv[0], '-p');
    assert(argv[1].startsWith(`Read '${path.join(sessionDir, 'diff.txt')}'`), argv[1]);
    assert.match(argv[1], /REVIEWER, not an implementer/);
    assert.match(argv[1], /If you cannot read the diff file, say so/);
    assert(argv[1].includes(`The reviewed repository is at '${projectRoot}'`), argv[1]);
    assert.equal(flag(argv, '--permission-mode'), 'dontAsk');
    assert.equal(flag(argv, '--output-format'), 'plain');
    assert(!argv.includes('--add-dir'), '--add-dir is refused under --sandbox read-only');
    assert.equal(flag(argv, '-m'), 'grok-4.7');
    assert.equal(flag(argv, '--reasoning-effort'), 'high');
    assert.equal(flag(argv, '--tools'), 'read_file,grep,list_dir');
    assert.equal(flag(argv, '--sandbox'), 'read-only');
    const denied = argv.filter((arg, i) => argv[i - 1] === '--deny');
    assert.deepEqual(denied, ['MCPTool', 'Bash', 'Edit', 'Write', 'WebFetch']);
    for (const arg of ['--disable-web-search', '--no-subagents', '--no-memory']) assert(argv.includes(arg), arg);
    assert(!argv.includes('--always-approve') && !argv.includes('--allow') && !argv.includes('--trust'));
  }
  let argv = await grokArgv({ grokModel: 'grok-4.6', grokEffort: 'xhigh' });
  assert.equal(flag(argv, '-m'), 'grok-4.6');
  assert.equal(flag(argv, '--reasoning-effort'), 'xhigh');
  for (const grokEffort of ['High', 'max']) {
    argv = await grokArgv({ grokModel: '$(touch PWN)', grokEffort });
    assert.equal(flag(argv, '-m'), 'grok-4.7');
    assert.equal(flag(argv, '--reasoning-effort'), 'high');
  }
  console.log('PASS: model pins, defaults, scope/trust dispatch, executable Gemini retry routing, lens carrier, and Grok lockdown argv');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => { for (const dir of [scratch, grokTmp]) fs.rmSync(dir, { recursive: true, force: true }); });
