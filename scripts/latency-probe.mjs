#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const intervalMs = 60_000;
const [location, endpoint, minutes = '0'] = process.argv.slice(2);
const duration = Number(minutes);

if (!/^[a-z0-9-]{1,32}$/.test(location ?? '') || !endpoint
    || !Number.isInteger(duration) || duration < 0 || duration > 4_320) {
  console.error('Usage: node scripts/latency-probe.mjs LOCATION HTTP_ORIGIN [MINUTES_0_TO_4320]');
  process.exit(2);
}

const origin = new URL(endpoint);
if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password
    || origin.pathname !== '/' || origin.search || origin.hash) {
  console.error('Use a bare HTTP(S) origin without credentials.');
  process.exit(2);
}

async function sample(path) {
  const at = new Date().toISOString();
  const args = [
    '-q', '--silent', '--fail', '--compressed', '--max-time', '12',
    '--output', process.platform === 'win32' ? 'NUL' : '/dev/null',
    '--write-out', '%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total} %{size_download}',
    new URL(path, origin).href,
  ];

  let output;
  let exitCode = 0;
  try {
    ({ stdout: output } = await run(process.platform === 'win32' ? 'curl.exe' : 'curl', args));
  } catch (error) {
    output = error.stdout ?? '';
    exitCode = error.code ?? 'unknown';
  }
  const [status, dns, connect, tls, firstByte, total, bytes] = output.trim().split(/\s+/).map(Number);
  console.log(JSON.stringify({
    at, location, path, status, exitCode, bytes,
    dnsMs: Math.round(dns * 1000),
    connectMs: Math.round((connect - dns) * 1000),
    tlsMs: tls ? Math.round((tls - connect) * 1000) : null,
    ttfbMs: status ? Math.round(firstByte * 1000) : null,
    totalMs: Math.round(total * 1000),
  }));
  return exitCode === 0 && status === 200;
}

const until = performance.now() + duration * intervalMs;
let round = 0;
do {
  const startedAt = performance.now();
  const paths = ['/play/assets/theme.js', '/healthz', '/v1/rooms', '/play'];
  if (round++ % 5 === 0) paths.push('/play/assets/vue/main.js');
  for (const path of paths) {
    const ok = await sample(path);
    if (!ok && duration === 0) process.exitCode = 1;
  }
  const next = startedAt + intervalMs;
  if (next >= until) break;
  await sleep(Math.max(0, next - performance.now()));
} while (performance.now() < until);
