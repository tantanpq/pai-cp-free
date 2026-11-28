import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

const command = "Write-Output 'sys-exec-fixture'";
const confirmation = value => `EXEC ${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 12)}`;
const calls = [];
const registries = new Map();
const originalExecFile = childProcess.execFile;

// Exercise the real action exports without starting a shell on any platform.
// MSI promisifies execFile; HOME uses its callback and child handle directly.
function execFile(file, args, options, callback) {
  calls.push({ file, args, options });
  queueMicrotask(() => callback(null, 'fixture-output\n', ''));
  return { kill: () => assert.fail('unexpected child termination') };
}
execFile[promisify.custom] = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error, stdout, stderr) => {
    if (error) reject(error);
    else resolve({ stdout, stderr });
  });
});

before(async () => {
  childProcess.execFile = execFile;
  syncBuiltinESMExports();
  for (const [name, file] of [
    ['home-cp', '../../core/home-cp/actions-home/registry.mjs'],
    ['msi-cp', '../../core/msi-cp/actions-msi/registry.mjs'],
  ]) {
    registries.set(name, (await import(file)).actions['sys.exec']);
  }
});

after(() => {
  childProcess.execFile = originalExecFile;
  syncBuiltinESMExports();
});

function fixture(t, mode) {
  const previous = process.env.PAI_CP_SYS_EXEC;
  if (mode === undefined) delete process.env.PAI_CP_SYS_EXEC;
  else process.env.PAI_CP_SYS_EXEC = mode;
  t.after(() => {
    if (previous === undefined) delete process.env.PAI_CP_SYS_EXEC;
    else process.env.PAI_CP_SYS_EXEC = previous;
  });
  calls.length = 0;
  const steps = [];
  return { steps, ctx: { ev: { logStep: async (step, data) => steps.push({ step, data }) } } };
}

async function refused(name, t, mode, args, error) {
  const { ctx, steps } = fixture(t, mode);
  await assert.rejects(registries.get(name)(ctx, args), error);
  assert.equal(calls.length, 0, 'refused calls must never launch a shell');
  assert.deepEqual(steps.map(entry => entry.step), ['sys.exec.start', 'sys.exec.fail']);
}

async function executed(name, t, mode, value = command, confirm) {
  const { ctx, steps } = fixture(t, mode);
  const result = await registries.get(name)(ctx, { command: value, confirm });
  assert.deepEqual(result, { ok: true, data: { exitCode: 0, stdout: 'fixture-output\n', stderr: '' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'powershell.exe');
  assert.deepEqual(calls[0].args, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop';\n${value}`]);
  assert.equal(calls[0].options.windowsHide, true);
  assert.deepEqual(steps.map(entry => entry.step), ['sys.exec.start', 'sys.exec.cmd', 'sys.exec.done']);
  assert.equal(steps[1].data.cmd_sha256_12, confirmation(value).slice(5));
  assert.equal(steps[1].data.cmd_len, value.length);
  assert.equal(JSON.stringify(steps).includes(value), false, 'evidence must not contain the command');
}

for (const name of ['home-cp', 'msi-cp']) {
  test(`${name}: unset mode defaults to off`, t =>
    refused(name, t, undefined, { command }, /^Error: SYS_EXEC_DISABLED:/));
  test(`${name}: empty mode defaults to off`, t =>
    refused(name, t, '', { command }, /^Error: SYS_EXEC_DISABLED:/));
  test(`${name}: explicit off rejects even the correct confirmation`, t =>
    refused(name, t, 'off', { command, confirm: confirmation(command) }, /^Error: SYS_EXEC_DISABLED:/));
  test(`${name}: confirm rejects a missing confirmation`, t =>
    refused(name, t, 'confirm', { command }, /^Error: CONFIRM_REQUIRED:/));
  test(`${name}: confirm rejects a confirmation for a different command`, t =>
    refused(name, t, 'confirm', { command, confirm: confirmation(command + ' ') }, /^Error: CONFIRM_REQUIRED:/));
  test(`${name}: confirm rejects a malformed confirmation`, t =>
    refused(name, t, 'confirm', { command, confirm: confirmation(command).toLowerCase() }, /^Error: CONFIRM_REQUIRED:/));
  test(`${name}: confirm executes with the exact confirmation`, t =>
    executed(name, t, 'confirm', command, confirmation(command)));
  test(`${name}: confirmation hashes exact UTF-8 bytes including whitespace`, t => {
    const value = "  Write-Output 'caf\u00e9'  ";
    return executed(name, t, 'confirm', value, confirmation(value));
  });
  test(`${name}: on preserves execution without confirmation`, t => executed(name, t, 'on'));
  test(`${name}: mode accepts surrounding whitespace and mixed case`, t =>
    executed(name, t, ' CoNfIrM ', command, confirmation(command)));
  test(`${name}: unknown mode fails closed`, t =>
    refused(name, t, 'enabled', { command }, /^Error: SYS_EXEC_MODE_INVALID$/));
  test(`${name}: whitespace-only mode fails closed`, t =>
    refused(name, t, '  ', { command }, /^Error: SYS_EXEC_MODE_INVALID$/));
  test(`${name}: empty command retains validation`, t =>
    refused(name, t, 'on', { command: ' ' }, /^Error: SYS_EXEC_EMPTY_COMMAND$/));
  for (const mode of ['confirm', 'on']) {
    test(`${name}: ${mode} retains the denylist`, t => {
      const blocked = 'shutdown.exe';
      return refused(name, t, mode, { command: blocked, confirm: confirmation(blocked) }, /^Error: SYS_EXEC_BLOCKED:/);
    });
  }
}
