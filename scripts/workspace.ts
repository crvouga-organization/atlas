/** @module IDE workspace lifecycle
 * Shared local development commands for Superset, super.engineering, Orca and T3 Code.
 * Runtime ownership stays in this checkout; stopping never signals a stored PID.
 */
import { mkdir, readFile, unlink, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { populateWorkspace } from './workspace-populate';
import { devAllowedHosts, sharedLinks, sharePorts, unsharePorts } from './workspace-share';
import { diagnoseWorkspace, formatFindings } from './workspace-doctor';
import { formatVerdicts, verifyWorkspace } from './workspace-verify';

type Mode = 'server' | 'preview';
type Runtime = {
  root: string;
  mode: Mode;
  pid: number;
  url: string;
  settingsUrl?: string;
  storeUrl?: string;
  population?: 'running' | 'complete' | 'failed';
  storage?: { kind: 'emulates'; endpoint: string; bucket: string; dataFile: string };
  state: 'starting' | 'running';
  control: string;
  token: string;
};
const modes: Mode[] = ['server', 'preview'];
const stateFile = (root: string, mode: Mode) => path.join(root, '.atlas-workspace', `${mode}.json`);
const help = `Atlas IDE workspace commands (run from the repository root):
  bun run dev --setup     Install the pinned Bun dependencies, without changing the lockfile
  bun run dev  Start services, run the full example workflow and keep the viewer running
  bun run dev --server       Start the API, settings and hot-reloading viewer without populating
  bun run dev --preview   Start the viewer with bundled example evidence
  bun run dev --status    Print runtime URLs and state as JSON
  bun run dev --stop      Stop both owned processes (optional: server or preview), preserving reports
  bun run dev --share     Put this checkout's running targets on a private tailnet HTTPS link (starts Dev if none)
  bun run dev --unshare   Remove those tailnet links
  bun run dev --doctor    Check this machine is ready to run and share Atlas (--json for JSON)
  bun run dev --verify    Check the running server end to end: API, viewer, reports, UI catalog, shared link
  bun run dev --atlas ... Run an Atlas CLI command against this checkout's running server

Populate/run/preview accept --port <0-65535> and --share. ATLAS_PORT, then PORT, also select a port.
Without an explicit port, try 5180 (server) or 5181 (preview), then a free port.
Each checkout owns .atlas-workspace/. Setup and preview need no IDE CLI or credentials. "run" starts the Atlas server,
which keeps all reports and user state in S3 only. With no ATLAS_S3_* configuration, Run starts a persistent local
emulates S3 service in .atlas-workspace/s3. Set ATLAS_S3_* to use external storage instead; partial or invalid
configuration still fails. Warm runs reuse installed dependencies when package.json and bun.lock are unchanged.
`;

/** Require the repository's pinned Bun; do not silently replace a user's runtime. */
export async function requireBun(root: string): Promise<void> {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  if (pkg.name !== '@crvouga/atlas') throw new Error('Run workspace commands from the Atlas repository root.');
  const expected = String(pkg.packageManager).replace(/^bun@/, '');
  if (Bun.version !== expected) throw new Error(`Atlas requires Bun ${expected}; found ${Bun.version}. Install that version and retry.`);
}

/** Frozen install, with a dependency fingerprint that Run can reuse; explicit setup always repairs dependencies. */
async function dependencyFingerprint(root: string) {
  const fingerprint = Bun.hash(`${Bun.version}\0${await readFile(path.join(root, 'package.json'), 'utf8')}\0${await readFile(path.join(root, 'bun.lock'), 'utf8')}`).toString(16);
  const stamp = path.join(root, 'node_modules', '.atlas-workspace-setup');
  const current = await readFile(stamp, 'utf8').then((value) => value === fingerprint, () => false);
  return { fingerprint, stamp, current };
}

export async function setupWorkspace(root: string, reuse = false): Promise<void> {
  await requireBun(root);
  const { fingerprint, stamp, current } = await dependencyFingerprint(root);
  if (reuse && current) return;
  await unlink(stamp).catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
  const install = Bun.spawn([process.execPath, 'install', '--frozen-lockfile'], {
    cwd: root,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit'
  });
  const code = await install.exited;
  if (code !== 0) throw new Error(`Workspace dependency installation failed (${code}).`);
  await mkdir(path.dirname(stamp), { recursive: true });
  await writeFile(stamp, fingerprint);
}

async function held(root: string, mode: Mode): Promise<Runtime | null> {
  try {
    const value: Runtime = JSON.parse(await readFile(stateFile(root, mode), 'utf8'));
    const control = new URL(value.control);
    if (
      value.root !== root ||
      value.mode !== mode ||
      control.protocol !== 'http:' ||
      control.hostname !== '127.0.0.1' ||
      !control.port ||
      !value.token
    )
      return null;
    const response = await fetch(`${control.origin}/status`, {
      headers: { authorization: `Bearer ${value.token}` },
      signal: AbortSignal.timeout(1000),
      redirect: 'error'
    });
    if (!response.ok) return null;
    const live = (await response.json()) as Runtime;
    return live.token === value.token && live.root === root && live.mode === mode ? live : null;
  } catch {
    return null;
  }
}

function publicRuntime({ token: _token, control: _control, ...value }: Runtime) {
  return value;
}

/** Discover live worktree servers without printing the private stop capability. */
export async function workspaceStatus(root: string) {
  const runtimes = await Promise.all(modes.map((mode) => held(root, mode)));
  return { root, runtimes: runtimes.filter((value): value is Runtime => value !== null).map(publicRuntime) };
}

/**
 * A hard-killed owner (a crash, a reboot, a closed IDE) can leave a lease behind. Remove it only when its PID is
 * gone; a live process, even an unrelated one that reused the PID, keeps the lease. Returns the dead owner's PID.
 */
async function removeDeadLease(root: string, mode: Mode): Promise<number | null> {
  const stale = await readFile(stateFile(root, mode), 'utf8').then(
    (text) => JSON.parse(text) as Runtime,
    () => null
  );
  if (!(stale?.root === root && stale.mode === mode && Number.isInteger(stale.pid) && stale.pid > 0)) return null;
  try {
    process.kill(stale.pid, 0);
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return null;
  }
  await unlink(stateFile(root, mode)).catch(() => {});
  return stale.pid;
}

/** Ask only authenticated, live owners to stop; stale metadata cannot kill another process. */
export async function stopWorkspace(root: string, selected: Mode[] = modes): Promise<void> {
  for (const mode of selected) {
    const runtime = await held(root, mode);
    if (!runtime) {
      await removeDeadLease(root, mode);
      continue;
    }
    const response = await fetch(`${runtime.control}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runtime.token}` },
      signal: AbortSignal.timeout(2000),
      redirect: 'error'
    });
    if (!response.ok) throw new Error(`Could not stop the ${mode} process (${response.status}).`);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (!(await held(root, mode))) break;
      if (attempt === 99) throw new Error(`The ${mode} process did not finish stopping.`);
      await Bun.sleep(100);
    }
  }
}

/** Select a free loopback port. Explicit port conflicts fail instead of targeting a different app. */
export function workspacePort(mode: Mode, value?: string): number {
  const requested = value === undefined ? (mode === 'server' ? 5180 : 5181) : Number(value);
  if (value?.trim() === '' || !Number.isInteger(requested) || requested < 0 || requested > 65535)
    throw new Error('Port must be an integer from 0 to 65535.');
  let probe;
  try {
    probe = Bun.serve({ hostname: '127.0.0.1', port: requested, fetch: () => new Response() });
  } catch (error) {
    if (value !== undefined || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  }
  const port = probe.port!;
  probe.stop(true);
  return port;
}

async function app(root: string, mode: Mode, port: number, signal: AbortSignal, storageEnv: Record<string, string> = {}) {
  const source = path.resolve(import.meta.dir, '..');
  const args =
    mode === 'server'
      ? [
          path.join(source, 'packages/core/bin/atlas.mjs'),
          'dev',
          '--host',
          '127.0.0.1',
          '--port',
          String(port)
        ]
      : [
          path.join(source, 'node_modules/vite/bin/vite.js'),
          path.join(root, 'packages/visualizer'),
          '--config',
          path.join(root, 'packages/visualizer/vite.config.ts'),
          '--configLoader',
          'runner',
          '--host',
          '127.0.0.1',
          '--port',
          String(port),
          '--strictPort'
        ];
  // Use the existing CLI entry points. Examples remain separate from the node's report store.
  const env =
    mode === 'server'
      ? { ...process.env, ...storageEnv }
      : {
          ...process.env,
          INIT_CWD: root,
          ATLAS_SPECS_ROOT: path.join(root, 'examples/todo/specs'),
          ATLAS_RUNS_ROOT: path.join(root, 'examples/todo/atlas-runs'),
          ATLAS_API_URL: undefined,
          ATLAS_FIXTURE: undefined,
          ATLAS_REPORTS_MODULE: undefined
        };
  const child = Bun.spawn([process.execPath, ...args], { cwd: root, env, stdout: 'inherit', stderr: 'inherit' });
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    escalation = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, 5000);
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try {
    const code = await child.exited;
    if (code !== 0 && !signal.aborted) throw new Error(`Atlas ${mode} failed (${code}).`);
  } finally {
    clearTimeout(escalation);
    signal.removeEventListener('abort', stop);
  }
}

/** Foreground IDE Run target with private worktree control and graceful shutdown. */
export async function runWorkspace(root: string, mode: Mode, portValue?: string, populate = false, share = false): Promise<void> {
  await requireBun(root);
  const existing = await held(root, mode);
  if (existing) {
    console.log(`Atlas ${mode} already running: ${existing.url}`);
    if (share) await announceShare([Number(new URL(existing.url).port)]);
    if (populate) {
      await setupWorkspace(root, true);
      const controller = new AbortController();
      const abort = () => controller.abort();
      process.once('SIGINT', abort);
      process.once('SIGTERM', abort);
      try { await populateWorkspace(root, existing.url, controller.signal); }
      finally { process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort); }
    }
    return;
  }
  // Orca default tabs can start alongside its setup hook. A frozen install is safe to repeat.
  await setupWorkspace(root, true);
  const directory = path.dirname(stateFile(root, mode));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const controller = new AbortController();
  const abort = () => controller.abort();
  let runtime: Runtime | undefined;
  const control = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (!runtime || request.headers.get('authorization') !== `Bearer ${runtime.token}`) return new Response(null, { status: 403 });
      const route = new URL(request.url).pathname;
      if (route === '/status' && request.method === 'GET') return Response.json(runtime);
      if (route === '/stop' && request.method === 'POST') {
        setTimeout(abort, 10);
        return Response.json({ stopping: true });
      }
      return new Response(null, { status: 404 });
    }
  });
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  let localS3: Awaited<ReturnType<typeof import('./workspace-s3').startWorkspaceS3>> | undefined;
  let acquired = false;
  let running: Promise<void> | undefined;
  let failure: unknown;
  try {
    const port = workspacePort(mode, portValue);
    const url = `http://127.0.0.1:${port}`;
    runtime = {
      root,
      mode,
      pid: process.pid,
      url,
      ...(mode === 'server' ? { settingsUrl: `${url}/admin`, storeUrl: url } : {}),
      state: 'starting',
      control: `http://127.0.0.1:${control.port}`,
      token: crypto.randomUUID()
    };
    // Atomic lease acquisition prevents two simultaneous Run commands owning one target.
    const claim = () => writeFile(stateFile(root, mode), JSON.stringify(runtime), { mode: 0o600, flag: 'wx' });
    await claim().catch(async (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A lease whose owner died would otherwise block Run until someone ran --stop.
      const dead = (await held(root, mode)) ? null : await removeDeadLease(root, mode);
      if (dead === null)
        throw new Error(
          `Atlas ${mode} already has a runtime lease. Check "bun run dev --status"; use "bun run dev --stop" to clear a stopped owner's lease.`
        );
      console.log(`Cleared a ${mode} lease left by a stopped process (pid ${dead}).`);
      await claim();
    });
    acquired = true;
    await chmod(stateFile(root, mode), 0o600);
    // Never mask a configured bucket's outage or mix local data with external data.
    if (mode === 'server' && !Object.entries(process.env).some(([key, value]) => key.startsWith('ATLAS_S3_') && value !== undefined && value !== '')) {
      localS3 = await (await import('./workspace-s3')).startWorkspaceS3(root);
      runtime.storage = localS3.storage;
      console.log(`Local S3 ready: ${runtime.storage.endpoint} (persistent data: ${runtime.storage.dataFile})`);
    }
    // Accept this machine's private tailnet name, so a shared link reaches the viewer.
    const allowedHosts = await devAllowedHosts();
    if (allowedHosts) process.env.ATLAS_DEV_ALLOWED_HOSTS = allowedHosts;
    running = app(root, mode, port, controller.signal, localS3?.env).catch((error) => {
      failure = error;
      abort();
    });
    let ready = false;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !controller.signal.aborted) {
      ready = await fetch(`${url}${mode === 'server' ? '/api/projects' : '/'}`, {
        headers: process.env.ATLAS_TOKEN || process.env.ATLAS_READ_TOKEN || process.env.ATLAS_PUBLISH_TOKEN ? { authorization: `Bearer ${process.env.ATLAS_TOKEN || process.env.ATLAS_READ_TOKEN || process.env.ATLAS_PUBLISH_TOKEN}` } : {},
        signal: AbortSignal.timeout(500),
        redirect: 'error'
      }).then(
        async (response) => {
          const available = mode === 'server' ? (response.headers.get('content-type')?.includes('application/json') ?? false) : response.ok;
          await response.body?.cancel();
          return available;
        },
        () => false
      );
      if (ready) break;
      await Bun.sleep(100);
    }
    if (!ready && !controller.signal.aborted) {
      failure = new Error('Atlas did not become ready within 30 seconds.');
      abort();
    }
    if (ready && !controller.signal.aborted) {
      runtime.state = 'running';
      await writeFile(stateFile(root, mode), JSON.stringify(runtime), { mode: 0o600 });
      console.log(`Atlas ${mode} ready: ${url}`);
      if (mode === 'server') console.log(`Settings: ${runtime.settingsUrl}\nPublish reports with ATLAS_STORE=${url}`);
      if (share) await announceShare([port]);
      if (populate) {
        runtime.population = 'running';
        await writeFile(stateFile(root, mode), JSON.stringify(runtime), { mode: 0o600 });
        try {
          await populateWorkspace(root, url, controller.signal);
          if (!controller.signal.aborted) {
            runtime.population = 'complete';
            console.log(`Populate complete. Atlas remains ready: ${url}`);
          }
        } catch (error) {
          runtime.population = 'failed';
          failure = error;
          console.error(`${error instanceof Error ? error.message : String(error)}. Atlas remains available to inspect the results; stop it when finished.`);
        }
        if (!controller.signal.aborted) await writeFile(stateFile(root, mode), JSON.stringify(runtime), { mode: 0o600 });
      }
    }
    await running;
    if (failure) throw failure;
  } finally {
    abort();
    await running;
    await localS3?.close();
    await control.stop(true);
    // A tailnet link to a stopped server would only fail; remove the one pointing at this target's port.
    if (runtime) await unsharePorts([Number(new URL(runtime.url).port)]).catch(() => []);
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
    // Do not remove a replacement owner's metadata.
    const saved = await readFile(stateFile(root, mode), 'utf8').then(
      (text) => JSON.parse(text) as Runtime,
      () => null
    );
    if (acquired && runtime && saved?.token === runtime.token) await unlink(stateFile(root, mode)).catch(() => {});
  }
}

const runningPorts = async (root: string) => (await workspaceStatus(root)).runtimes.map((item) => Number(new URL(item.url).port));

/** This checkout's running server, or an error that says how to start one. */
async function liveServer(root: string) {
  const server = (await workspaceStatus(root)).runtimes.find((item) => item.mode === 'server' && item.state === 'running');
  if (!server) throw new Error('No Atlas server is running in this checkout. Start one with "bun run dev" (or the Dev script), then retry.');
  return server;
}

/** Share ports and print the links; a sharing problem is reported but never stops a running server. */
async function announceShare(ports: number[]): Promise<boolean> {
  try {
    for (const link of await sharePorts(ports)) console.log(`Shared on your tailnet: ${link}`);
    return true;
  } catch (error) {
    console.error(`Not shared: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Execute the existing lifecycle workflow for the single development entry point. */
export async function workspaceMain(argv: string[], root = process.cwd()): Promise<number> {
  const [command, ...args] = argv;
  try {
    if (command === '--help' || command === '-h' || !command || args.includes('--help') || args.includes('-h')) console.log(help);
    else if (command === 'setup' && !args.length) await setupWorkspace(root);
    else if (command === 'status' && !args.length) {
      const status = await workspaceStatus(root);
      const links = await sharedLinks(status.runtimes.map((item) => Number(new URL(item.url).port)));
      const runtimes = status.runtimes.map((item) => {
        const shareUrl = links.get(Number(new URL(item.url).port));
        return shareUrl ? { ...item, shareUrl } : item;
      });
      console.log(JSON.stringify({ ...status, runtimes }, null, 2));
    } else if (command === 'share' && !args.length) {
      const ports = await runningPorts(root);
      if (ports.length) {
        if (!(await announceShare(ports))) return 1;
      } else await runWorkspace(root, 'server', process.env.ATLAS_PORT ?? process.env.PORT, true, true);
    } else if (command === 'unshare' && !args.length) {
      const removed = await unsharePorts(await runningPorts(root));
      console.log(removed.length ? `Stopped sharing port ${removed.join(', ')}.` : 'Nothing from this checkout is shared.');
    } else if (command === 'verify' && (!args.length || (args.length === 1 && args[0] === '--json'))) {
      const server = await liveServer(root);
      const verdicts = await verifyWorkspace(root, server.url, server.population);
      console.log(args[0] === '--json' ? JSON.stringify({ url: server.url, verdicts }, null, 2) : `Verifying ${server.url}\n${formatVerdicts(verdicts)}`);
      if (verdicts.some((item) => item.level === 'fail')) return 1;
    } else if (command === 'atlas' && args.length) {
      const server = await liveServer(root);
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, '..', 'packages/core/bin/atlas.mjs'), ...args], {
        cwd: root,
        env: { ...process.env, ATLAS_STORE: server.url, ATLAS_SERVER_URL: server.url, ATLAS_PROJECT: process.env.ATLAS_PROJECT ?? 'todo-app' },
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit'
      });
      return await child.exited;
    } else if (command === 'doctor' && (!args.length || (args.length === 1 && args[0] === '--json'))) {
      const findings = await diagnoseWorkspace(root, await runningPorts(root), (await dependencyFingerprint(root).catch(() => ({ current: false }))).current);
      console.log(args[0] === '--json' ? JSON.stringify({ root, findings }, null, 2) : formatFindings(findings));
      if (findings.some((item) => item.level === 'fail')) return 1;
    }
    else if (command === 'stop' && (!args.length || (args.length === 1 && modes.includes(args[0] as Mode))))
      await stopWorkspace(root, args.length ? [args[0] as Mode] : modes);
    else if (command === 'run' || command === 'preview' || command === 'populate') {
      const share = args.includes('--share');
      const rest = args.filter((item) => item !== '--share');
      if (!(!rest.length || (rest.length === 2 && rest[0] === '--port'))) throw new Error(`Unknown workspace command or arguments.\n${help}`);
      await runWorkspace(root, command === 'preview' ? 'preview' : 'server', rest[1] ?? process.env.ATLAS_PORT ?? process.env.PORT, command === 'populate', share);
    }
    else throw new Error(`Unknown workspace command or arguments.\n${help}`);
  } catch (error) {
    console.error(`workspace: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  // All owned servers and child processes have finished before this CLI exits.
  return 0;
}

if (import.meta.main) process.exit(await workspaceMain(process.argv.slice(2)));
