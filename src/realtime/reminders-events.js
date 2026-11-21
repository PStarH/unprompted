import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
const source = fileURLToPath(new URL('./reminders-events.swift', import.meta.url));
const plist = fileURLToPath(new URL('./reminders-events.plist', import.meta.url));
let compiling;
export async function eventKitHelper({ spawnImpl = spawn } = {}) {
  const bundled = process.env.UNPROMPTED_EVENTKIT_HELPER || fileURLToPath(new URL('./reminders-events', import.meta.url));
  if (fs.existsSync(bundled)) return bundled;
  const digest = createHash('sha256').update(fs.readFileSync(source)).update(fs.readFileSync(plist)).digest('hex').slice(0, 20);
  const directory = path.join(os.homedir(), 'Library/Application Support/Unprompted/native');
  const executable = path.join(directory, 'reminders-events-' + digest);
  if (fs.existsSync(executable)) return executable;
  if (compiling) return compiling;
  compiling = new Promise((resolve, reject) => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = executable + '.' + process.pid + '.tmp';
    const child = spawnImpl('/usr/bin/xcrun', ['swiftc', source, '-o', temp, '-framework', 'EventKit', '-framework', 'AppKit',
      '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', plist], { stdio: 'ignore' });
    const timer = setTimeout(() => child.kill(), 120000); timer.unref?.();
    const fail = () => { clearTimeout(timer); fs.rmSync(temp, { force: true }); reject(new Error('EventKit helper unavailable; install Xcode Command Line Tools or use the packaged app.')); };
    child.on('error', fail);
    child.on('exit', code => { if (code !== 0) return fail(); clearTimeout(timer); fs.chmodSync(temp, 0o700); fs.renameSync(temp, executable); resolve(executable); });
  }).finally(() => { compiling = null; });
  return compiling;
}

export async function watchReminders({ signal, onReady, onChange, onError, spawnImpl = spawn, helper, platform = process.platform }) {
  if (platform !== 'darwin') throw new Error('EventKit requires macOS.');
  if (signal.aborted) return;
  const executable = helper || await eventKitHelper({ spawnImpl });
  if (signal.aborted) return;
  const child = spawnImpl(executable, [], { stdio: ['ignore', 'pipe', 'ignore'] });
  let pending = '', ready = false, debounce;
  const timeout = setTimeout(() => onError(), 60000); timeout.unref?.();
  const stop = () => { clearTimeout(timeout); clearTimeout(debounce); child.kill('SIGTERM'); };
  signal.addEventListener('abort', stop, { once: true });
  child.on('error', () => { if (!signal.aborted) onError(); });
  child.on('exit', () => { clearTimeout(timeout); signal.removeEventListener('abort', stop); if (!signal.aborted) onError(); });
  child.stdout.on('data', chunk => {
    if (signal.aborted) return;
    pending += chunk.toString('utf8');
    if (pending.length > 16384) { stop(); onError(); return; }
    let index;
    while ((index = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, index); pending = pending.slice(index + 1);
      try {
        const event = JSON.parse(line);
        if (event.type === 'ready' && !ready) { clearTimeout(timeout); ready = true; onReady(); }
        else if (event.type === 'change' && ready && !debounce) {
          debounce = setTimeout(() => { debounce = null; if (!signal.aborted) onChange(); }, 100); debounce.unref?.();
        } else if (event.type === 'recovery' && ready) onChange({ recovery: true });
        else if (event.type === 'permission_required') { stop(); onError(); }
      } catch { stop(); onError(); }
    }
  });
  if (signal.aborted) stop();
}
