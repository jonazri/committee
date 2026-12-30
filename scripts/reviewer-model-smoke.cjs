// Hermetic checks of workflow dispatch, its emitted Gemini retry, Kiro and Grok commands, lens assignment, and the time budget.
// Run with: node scripts/reviewer-model-smoke.cjs (no provider calls).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const source = fs.readFileSync(path.join(root, 'prompts/committee-review.js'), 'utf8');
const workflow = new AsyncFunction('args', 'phase', 'log', 'agent', 'pipeline', 'setTimeout',
  source.replace(/^export const /m, 'const '));
const scratch = fs.mkdtempSync(path.join(root, '.tmp.models-'));
const projectRoot = path.join(scratch, 'reviewed repo');
const sessionDir = path.join(projectRoot, '.committee/session-test');
const promptsDir = path.join(scratch, 'prompts');
const tempDir = path.join(scratch, 'tmp');
const grokTmp = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'committee-grok-'));
const callLog = path.join(scratch, 'model-calls');

const SCOPES = ['files', 'plan', 'commit', 'branch_diff', 'uncommitted', 'sha_range', 'pr'];

async function dispatch(overrides = {}, seen = {}) {
  const calls = {};
  Object.assign(seen, { logs: [], caps: [] });
  const result = await workflow({
    projectRoot, sessionDir, promptsDir, scopeType: 'files',
    diffPath: path.join(sessionDir, 'diff.txt'), diffStatPath: 'stat.txt', ...overrides,
  }, () => {}, message => seen.logs.push(message), async (prompt, options) => {
    calls[options.label] = { prompt, ...options };
    if (options.label.startsWith('verify:')) {
      if (seen.verifierFails) throw new Error('verifier down');
      return { verified: [] };
    }
    return { ran_ok: true, findings: seen.findings || [], note: seen.note };
  }, async (items, ...stages) => Promise.all(items.map(async item => {
    for (const stage of stages) item = await stage(item);
    return item;
  })), (fn, ms) => { seen.caps.push(ms); return setTimeout(fn, ms); });
  seen.result = result;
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
if [ "$2" = gemini-helium-high ] || [ "$NEON_RESULT" = review ]; then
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
  for (const scopeType of SCOPES) {
    for (const trust of ['auto', 'read-only']) {
      const calls = await dispatch({ scopeType, trust });
      assert.match(calls['review:Codex'].prompt, /-c model=gpt-6\.3-astra/);
      assert.match(calls['review:Kiro'].prompt, /--model claude-opus-5\.5/);
      assert.match(calls['review:Gemini'].prompt, /'gemini-4-neon-high'/);
      assert.equal(calls['review:Gemini-Pro'], undefined, 'single Gemini slot');
      assert.match(calls['review:Grok'].prompt, /grok-review\.sh 'grok-4\.7' 'high' /);
      assert.match(calls['review:Grok'].prompt, /clearly NOT a review .* set ran_ok=false/);
    }
  }
  const neon = 'gemini-4-neon-high', helium = 'gemini-helium-high';
  await retryCase('empty', null, [neon, helium]);
  await retryCase('review', null, [neon]);
  await retryCase('non-review', null, [neon, helium]);
  await retryCase('empty', 'gemini-4-carbon-high', ['gemini-4-carbon-high']);

  const CLIS = ['Codex', 'Kiro', 'Gemini', 'Grok'];
  const LIMIT = { Codex: 'timeout -k 30 5400 codex ', Kiro: 'timeout -k 30 5400 kiro-cli ', Gemini: '"$agyhome" 5400 ||', Grok: 'timeout -k 30 5400 bash ' };
  for (const scopeType of SCOPES) {
    const material = { files: 'file set', plan: 'plan' }[scopeType] || 'diff';
    const coverage = `LARGE ${material.toUpperCase()}: you have up to 90 minutes. Read the ${material} in consecutive parts`;
    for (const trust of ['auto', 'read-only']) {
      const seen = {}, calls = await dispatch({ scopeType, trust, timeoutMinutes: 90 }, seen);
      for (const name of CLIS) {
        const prompt = calls[`review:${name}`].prompt.replaceAll(root, '');
        assert(prompt.includes(LIMIT[name]), `${name} ${scopeType} ${trust}: 90 min limit`);
        assert.match(prompt, /run_in_background: true/, `${name}: a limit over 10 min must run in the background`);
        if (name === 'Gemini') assert.match(prompt, /run the retry below, if it is needed, in the background too/);
        if (name === 'Codex' && trust === 'read-only') assert.match(prompt, /do NOT execute the repo's scripts/);
        assert.doesNotMatch(prompt, /\b(280|540|600|1200|360000|660000)\b/, `${name}: no default limit may remain`);
        const nativeCodex = name === 'Codex' && trust === 'auto' && ['commit', 'branch_diff', 'uncommitted'].includes(scopeType);
        assert.equal(prompt.includes(coverage), !nativeCodex, `${name} ${scopeType} ${trust}: coverage note`);
        assert.equal(prompt.includes('trust the diff'), !nativeCodex && material === 'diff', `${name} ${scopeType} ${trust}: only a diff outranks the checkout`);
        if (nativeCodex) assert(seen.logs.some(line => /cannot reach Codex/.test(line)), 'the missing coverage note must be logged');
        if (name === 'Gemini') assert.equal(prompt.split(LIMIT.Gemini).length - 1, 2, 'the Helium retry gets the same limit');
      }
      assert(calls['review:Claude'].prompt.includes(coverage));
      assert.equal(calls['review:Claude'].prompt.includes('trust the diff'), material === 'diff');
      assert.deepEqual([...new Set(seen.caps)], [210 * 60000], 'the agent cap must outlast two Gemini attempts');
      assert(seen.logs.includes('committee: reviewer time budget 90 min per CLI attempt'));
    }
  }
  for (const [timeoutMinutes, secs, capMin] of [[20, 1200, 120], [240, 14400, 510]]) {
    const seen = {}, calls = await dispatch({ timeoutMinutes, geminiModel: 'gemini-4-carbon-high' }, seen);
    assert(calls['review:Codex'].prompt.includes(`timeout -k 30 ${secs} codex `));
    assert(calls['review:Gemini'].prompt.includes(`"$agyhome" ${secs} ||`));
    assert.deepEqual([...new Set(seen.caps)], [capMin * 60000]);
  }
  const defaults = await dispatch();
  assert(defaults['review:Codex'].prompt.includes('timeout 600 codex ') && defaults['review:Kiro'].prompt.includes('timeout 1200 kiro-cli '));
  assert.deepEqual(await dispatch({ timeoutMinutes: '90' }), await dispatch({ timeoutMinutes: 90 }));
  for (const timeoutMinutes of [0, 19, 241, 90.5, -90, '', '90m', '$(touch PWN)', true, '090', [90], [90, 1], {}]) {
    const seen = {};
    assert.deepEqual(await dispatch({ timeoutMinutes }, seen), defaults, `ignore ${timeoutMinutes}`);
    assert(seen.logs.some(line => /timeoutMinutes .* ignored/.test(line)), `warn about ${timeoutMinutes}`);
    assert.deepEqual([...new Set(seen.caps)], [120 * 60000]);
  }
  const both = { findings: [{ severity: 'minor', file: 'a:1', title: 't', detail: 'd' }] };
  await dispatch({ timeoutMinutes: 90 }, both);
  assert.deepEqual([...new Set(both.caps)], [210 * 60000, 120 * 60000], 'verifiers keep the 2 h cap');
  const noted = { note: 'did not read c.txt', findings: [{ severity: 'minor', file: 'a:1', title: 't', detail: 'd' }] };
  await dispatch({}, noted);
  assert(noted.result.perReviewer.every(r => r.note === 'did not read c.txt'), 'a reviewer note must survive verification');
  await dispatch({}, Object.assign(noted, { verifierFails: true }));
  assert(noted.result.perReviewer.every(r => /did not read c\.txt; verifier agent failed \(verifier down\)/.test(r.note) && r.findings.length === 1), 'a reviewer note must survive a failed verifier');

  const agyBin = path.join(scratch, 'agy-bin'), agyOut = path.join(scratch, 'agy.md'), agyErr = path.join(scratch, 'agy.err');
  fs.mkdirSync(agyBin);
  fs.writeFileSync(path.join(agyBin, 'agy'), `#!/usr/bin/env bash
[ "$1" = --version ] && { echo stub; exit 0; }
echo partial; exec sleep "$AGY_SLEEP"
`, { mode: 0o755 });
  const agyRun = (limit, sleep) => {
    const home = fs.mkdtempSync(path.join(grokTmp, 'agy-'));
    const run = spawnSync('bash', [path.join(root, 'prompts/agy-review.sh'), 'read-only', neon, '', 'review', agyOut, agyErr, home, ...limit], {
      encoding: 'utf8', cwd: projectRoot, input: '+reviewed data\n',
      env: { ...process.env, HOME: home, PATH: `${agyBin}:${process.env.PATH}`, AGY_SLEEP: sleep },
    });
    fs.rmSync(home, { recursive: true, force: true });
    assert.equal(run.status, 0, run.stderr);
    return [fs.readFileSync(agyOut, 'utf8'), fs.readFileSync(agyErr, 'utf8')];
  };
  assert.equal(agyRun([], '0')[0], 'partial\n');
  assert.equal(agyRun(['30'], '0')[0], 'partial\n');
  let [agyMd, agyReason] = agyRun(['1'], '20');
  assert.equal(agyMd, '', 'a timed-out agy call must leave no partial review');
  assert.match(agyReason, /exited non-zero \(124\)/);
  for (const bad of ['0', '5m', '-1']) {
    [agyMd, agyReason] = agyRun([bad], '0');
    assert.equal(agyMd, '');
    assert.match(agyReason, /invalid timeout_secs/);
  }

  const lensRoot = path.join(scratch, 'lens-repo'), adjudicationsPath = path.join(lensRoot, 'adj.md');
  const LENS = /COVERAGE LENS \(yours alone\)/;
  let lensCalls = await dispatch({ projectRoot: lensRoot, adjudicationsPath });
  assert.match(lensCalls['review:Gemini'].prompt, LENS);
  assert.doesNotMatch(lensCalls['review:Claude'].prompt, LENS);
  for (const name of ['Kiro', 'Grok']) assert.doesNotMatch(lensCalls[`review:${name}`].prompt, LENS);
  lensCalls = await dispatch({ projectRoot: lensRoot, adjudicationsPath, enabledReviewers: ['claude', 'codex'] });
  assert.match(lensCalls['review:Claude'].prompt, LENS);

  const kiroBin = path.join(scratch, 'kiro-bin'), kiroLog = path.join(scratch, 'kiro-log');
  fs.mkdirSync(kiroBin);
  fs.writeFileSync(path.join(kiroBin, 'kiro-cli'), `#!/usr/bin/env bash
{ pwd -P; ls -A | wc -l; printf '%s\\n' "$@"; } > "$KIRO_LOG"
printf 'kiro review\\n'
exit "$KIRO_EXIT"
`, { mode: 0o755 });
  for (const [scopeType, trust, exit] of [['files', 'read-only', 0], ['commit', 'auto', 0], ['pr', 'auto', 7]]) {
    const calls = await dispatch({ scopeType, trust });
    const cmd = calls['review:Kiro'].prompt.split('\n').map(line => line.trim()).find(line => /timeout \d+ kiro-cli /.test(line));
    const run = spawnSync('bash', ['-c', cmd], { encoding: 'utf8', cwd: projectRoot,
      env: { ...process.env, PATH: `${kiroBin}:${process.env.PATH}`, TMPDIR: grokTmp, KIRO_LOG: kiroLog, KIRO_EXIT: String(exit) } });
    assert.equal(run.status, exit, run.stderr);
    const [cwd, entries, ...argv] = fs.readFileSync(kiroLog, 'utf8').trimEnd().split('\n');
    assert(cwd.startsWith(grokTmp + path.sep), `kiro must run outside the reviewed repo: ${cwd}`);
    assert.equal(entries.trim(), '0', 'kiro must start in an empty directory');
    assert.deepEqual(argv.slice(0, -1), ['chat', '--v2', '--model', 'claude-opus-5.5', '--no-interactive', '--trust-tools=fs_read,grep,glob']);
    assert(argv.at(-1).includes(`The reviewed repository is at '${projectRoot}'`), 'kiro must be told where the repo is');
    assert.equal(fs.readFileSync(path.join(sessionDir, 'kiro.md'), 'utf8'), 'kiro review\n');
    assert.deepEqual(fs.readdirSync(grokTmp), [], 'kiro work dir must be cleaned');
  }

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
  console.log('PASS: model pins, defaults, scope/trust dispatch, executable Gemini retry routing, lens carrier, time budget, and Kiro and Grok lockdown argv');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => { for (const dir of [scratch, grokTmp]) fs.rmSync(dir, { recursive: true, force: true }); });
