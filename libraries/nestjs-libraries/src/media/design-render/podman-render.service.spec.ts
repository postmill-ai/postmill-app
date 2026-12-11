import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const shared = vi.hoisted(() => ({
  calls: [] as Array<{ bin: string; args: string[] }>,
  codes: [] as number[],
  // stderr payloads, shifted in lockstep with codes (default '').
  stderr: [] as string[],
}));

vi.mock('child_process', () => ({
  spawn: vi.fn((bin: string, args: string[]) => {
    shared.calls.push({ bin, args });
    const handlers: Record<string, (arg?: any) => void> = {};
    const proc = {
      stdout: { on: () => {} },
      stderr: {
        on: (event: string, cb: (arg?: any) => void) => {
          if (event === 'data') handlers.stderrData = cb;
        },
      },
      on: (event: string, cb: (arg?: any) => void) => {
        handlers[event] = cb;
      },
      // SIGKILL (e.g. the exec timeout) terminates the process asynchronously.
      kill: () => {
        process.nextTick(() => handlers.close && handlers.close(null));
      },
    };
    const code = shared.codes.shift() ?? 0;
    const stderr = shared.stderr.shift() ?? '';
    // Sentinel -1: the process hangs — only the kill() above ever closes it.
    if (code !== -1) {
      process.nextTick(() => {
        if (stderr && handlers.stderrData) handlers.stderrData(stderr);
        if (handlers.close) handlers.close(code);
      });
    }
    return proc as any;
  }),
}));

import { PodmanRenderService } from './podman-render.service';
import { RenderMisconfiguredError } from './render-misconfigured.error';
import { DesignRenderJobSpec } from './render-job-spec';

function makeWorkDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'podman-spec-'));
}

const designSpec: DesignRenderJobSpec = {
  op: 'design',
  composition: { width: 100, height: 100, durationMs: 1000 },
  options: {
    fps: 30,
    bitrateKbps: 8000,
    format: 'mp4',
    quality: 0.8,
    jobId: 'job-1',
    orgId: 'org-1',
    renderToken: 'tok',
  },
  baseUrl: 'http://localhost:3000',
};

describe('PodmanRenderService', () => {
  beforeEach(() => {
    shared.calls.length = 0;
    shared.codes.length = 0;
    shared.stderr.length = 0;
    delete process.env.VIDEO_RENDER_PODMAN_ENABLED;
    for (const k of [
      'VIDEO_RENDER_CPUS',
      'VIDEO_RENDER_MEMORY',
      'VIDEO_RENDER_POD',
      'VIDEO_RENDER_IMAGE',
      'VIDEO_RENDER_NETWORK',
    ]) {
      delete process.env[k];
    }
  });

  it('creates the pool with the aggregate cpu/memory cap, then runs the job in that pod', async () => {
    // image exists -> 0; pod exists -> 1 (absent); pod create -> 0; run -> 0
    shared.codes.push(0, 1, 0, 0);
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    await svc.run(workDir, designSpec);

    const argv = shared.calls.map((c) => c.args);
    expect(argv[0]).toEqual(['image', 'exists', 'localhost/postmill-render:latest']);
    expect(argv[1]).toEqual(['pod', 'exists', 'postmill-render']);
    expect(argv[2]).toEqual([
      'pod',
      'create',
      '--name',
      'postmill-render',
      '--cpus',
      '4',
      '--memory',
      '8g',
      // Zero swap allowance (memory-swap is the memory+swap total on cgroup
      // v2): a render pod cannot push the host into swap thrash.
      '--memory-swap',
      '8g',
      '--network',
      'bridge',
    ]);

    const runArgs = argv[3];
    expect(runArgs[0]).toBe('run');
    expect(runArgs).toContain('--rm');
    // Never fall back to a registry pull: a missing localhost image must fail
    // fast ("image not known"), never become a TLS request to localhost.
    expect(runArgs).toContain('--pull=never');
    expect(runArgs).toContain('--name');
    expect(runArgs[runArgs.indexOf('--name') + 1]).toMatch(/^postmill-render-/);
    expect(runArgs).toContain('--pod');
    expect(runArgs).toContain('postmill-render');
    // No per-container cpu/memory limits when the aggregate pod is in use.
    expect(runArgs).not.toContain('--cpus');
    expect(runArgs).toContain('-v');
    expect(runArgs).toContain(`${workDir}:/work:Z`);
    expect(runArgs).toContain('localhost/postmill-render:latest');
    expect(runArgs[runArgs.length - 1]).toBe('/work/job.json');

    // job.json + out dir were materialised in the workdir.
    expect(fs.existsSync(path.join(workDir, 'job.json'))).toBe(true);
    expect(fs.existsSync(path.join(workDir, 'out'))).toBe(true);
    // World-writable so the container's unprivileged render user (a subuid)
    // can write the artifact into /work/out.
    expect(fs.statSync(workDir).mode & 0o777).toBe(0o777);
    expect(fs.statSync(path.join(workDir, 'out')).mode & 0o777).toBe(0o777);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('fails fast with a typed misconfiguration before running when the image is missing', async () => {
    // image exists -> 1: absent. Nothing may be created or run.
    shared.codes.push(1);
    shared.stderr.push('Error: no such image');
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    const error = await svc.run(workDir, designSpec).catch((err) => err);

    expect(error).toBeInstanceOf(RenderMisconfiguredError);
    expect(error.image).toBe('localhost/postmill-render:latest');
    expect(error.message).toContain('localhost/postmill-render:latest');
    expect(error.message).toContain(os.userInfo().username);
    expect(error.message).toContain(
      'podman build -f docker/Containerfile.render -t localhost/postmill-render:latest .',
    );
    // Only the preflight ran — no pod create and, crucially, no `podman run`.
    expect(shared.calls).toHaveLength(1);
    expect(shared.calls[0].args).toEqual([
      'image',
      'exists',
      'localhost/postmill-render:latest',
    ]);
    expect(shared.calls.some((call) => call.args[0] === 'run')).toBe(false);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('caches a present image so it is probed only once per process', async () => {
    // image exists -> 0; pod exists -> 1; pod create -> 0; run -> 0; run -> 0
    shared.codes.push(0, 1, 0, 0, 0);
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    await svc.run(workDir, designSpec);
    await svc.run(workDir, designSpec);

    expect(
      shared.calls.filter((call) => call.args[0] === 'image' && call.args[1] === 'exists'),
    ).toHaveLength(1);
    expect(shared.calls.filter((call) => call.args[0] === 'run')).toHaveLength(2);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('re-probes a missing image on the next job so building it needs no restart', async () => {
    // First job: image exists -> 1 (missing). Second job: image exists -> 0;
    // pod exists -> 0; run -> 0. Only the second job may run a container.
    shared.codes.push(1, 0, 0, 0);
    shared.stderr.push('Error: no such image');
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    await expect(svc.run(workDir, designSpec)).rejects.toBeInstanceOf(
      RenderMisconfiguredError,
    );
    await svc.run(workDir, designSpec);

    const imageProbes = shared.calls.filter(
      (call) => call.args[0] === 'image' && call.args[1] === 'exists',
    );
    expect(imageProbes).toHaveLength(2);
    expect(shared.calls.filter((call) => call.args[0] === 'run')).toHaveLength(1);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('surfaces image-check failures other than "not found" as-is', async () => {
    // `podman image exists` exits 1 only for a missing image; 125 is a storage
    // or runtime error and must not be reported as a build-the-image problem.
    shared.codes.push(125);
    shared.stderr.push('Error: database is locked');
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    const error = await svc.run(workDir, designSpec).catch((err) => err);

    expect(error).not.toBeInstanceOf(RenderMisconfiguredError);
    expect(error.message).toContain('database is locked');
    expect(shared.calls.some((call) => call.args[0] === 'run')).toBe(false);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('clears the cached present image when a run reports "image not known"', async () => {
    // Job 1: probe ok, pod ok, run ok. Job 2: cached image, but `run` exits 125
    // with "image not known" (removed after the preflight). Job 3: the cache is
    // cleared, so it probes again and fails as a missing image.
    shared.codes.push(0, 0, 0, 125, 1);
    shared.stderr.push(
      '',
      '',
      '',
      'Error: localhost/postmill-render:latest: image not known',
      '',
    );
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    await svc.run(workDir, designSpec);
    await expect(svc.run(workDir, designSpec)).rejects.toBeInstanceOf(
      RenderMisconfiguredError,
    );
    await expect(svc.run(workDir, designSpec)).rejects.toBeInstanceOf(
      RenderMisconfiguredError,
    );

    expect(
      shared.calls.filter((call) => call.args[0] === 'image' && call.args[1] === 'exists'),
    ).toHaveLength(2);
    expect(shared.calls.filter((call) => call.args[0] === 'run')).toHaveLength(2);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('degrades to per-container even-split caps when the pod cannot be created', async () => {
    // image exists -> 0; pod exists -> 1 (absent); pod create -> 125 (fails); run -> 0
    shared.codes.push(0, 1, 125, 0);
    process.env.VIDEO_RENDER_CONCURRENCY = '4';
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    await svc.run(workDir, designSpec);

    const runArgs = shared.calls[shared.calls.length - 1].args;
    expect(runArgs).not.toContain('--pod');
    expect(runArgs).toContain('--cpus');
    // 4 CPU total / 4 concurrency = 1.00 per container
    expect(runArgs[runArgs.indexOf('--cpus') + 1]).toBe('1.00');
    // 8g total / 4 concurrency = 2g per container, and memory-swap pinned to
    // the same value so the degraded path also gets zero swap allowance.
    expect(runArgs[runArgs.indexOf('--memory') + 1]).toBe('2g');
    expect(runArgs[runArgs.indexOf('--memory-swap') + 1]).toBe('2g');
    expect(runArgs).toContain('--network');
    fs.rmSync(workDir, { recursive: true, force: true });
    delete process.env.VIDEO_RENDER_CONCURRENCY;
  });

  it('throws on a non-zero container exit', async () => {
    shared.codes.push(0, 0, 1); // image exists -> ok; pod exists -> ok; run -> 1
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    await expect(svc.run(workDir, designSpec)).rejects.toThrow(/exited 1/);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('surfaces the first Error line from stderr instead of a mid-token tail slice', async () => {
    // Prod-shaped stderr: the thrown error line sits BEFORE a long stack
    // trace, so a raw tail slice cut it off ("exited 1: ode_modules/…Page.js:832:20)").
    const stderr =
      'capture progress: frame 12/300\n' +
      'Error: seekVideo: video element still wedged after 3 consecutive seeks and a reload\n' +
      `    at seekVideo (/app/node_modules/puppeteer-core/lib/puppeteer/api/Page.js:832:20)\n${'x'.repeat(2000)}`;
    shared.codes.push(0, 0, 1); // image exists -> ok; pod exists -> ok; run -> 1
    shared.stderr.push('', '', stderr);
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    await expect(svc.run(workDir, designSpec)).rejects.toThrow(
      /^Podman render exited 1: Error: seekVideo: video element still wedged after 3 consecutive seeks and a reload$/,
    );
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('falls back to the stderr tail when no Error line exists', async () => {
    const tail = `podman said no: ${'y'.repeat(1000)}`;
    shared.codes.push(0, 0, 1); // image exists -> ok; pod exists -> ok; run -> 1
    shared.stderr.push('', '', tail);
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    await expect(svc.run(workDir, designSpec)).rejects.toThrow(
      new RegExp(`^Podman render exited 1: ${'y'.repeat(800)}$`),
    );
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('caps an over-long error line at 800 chars', async () => {
    shared.codes.push(0, 0, 1); // image exists -> ok; pod exists -> ok; run -> 1
    shared.stderr.push('', '', `Error: ${'z'.repeat(2000)}`);
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    await expect(svc.run(workDir, designSpec)).rejects.toThrow(
      new RegExp(`^Podman render exited 1: Error: ${'z'.repeat(793)}$`),
    );
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('kills the named container when the run times out, then throws', async () => {
    shared.codes.push(0, 0, -1); // image exists -> ok; pod exists -> ok; run -> hangs until SIGKILLed
    const workDir = makeWorkDir();
    const svc = new PodmanRenderService();

    await expect(svc.run(workDir, designSpec, 20)).rejects.toThrow(
      /timed out after 20ms/,
    );

    const runArgs = shared.calls.find((c) => c.args[0] === 'run')!.args;
    expect(runArgs).toContain('--rm');
    const name = runArgs[runArgs.indexOf('--name') + 1];
    expect(name).toMatch(/^postmill-render-/);
    // The detached container is killed by name before the timeout error is
    // thrown, so the caller's workdir cleanup can't yank /work from under it
    // (the late ENOENT + spurious second "exited 1" from production).
    const killCall = shared.calls.find((c) => c.args[0] === 'kill');
    expect(killCall?.args).toEqual(['kill', name]);
    fs.rmSync(workDir, { recursive: true, force: true });
  });
});
