// The MCP server as an assistant uses it: over HTTP with the token, reading
// a log and a report, linking to them, and switching sync.

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { app } from 'electron';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';

import { importStatus } from '@main/import-service';
import { libraryFiles, libraryState, startLibrary } from '@main/log-library/service';
import { followMcp, listen, mcpStatus } from '@main/mcp/server';
import { Session } from '@main/performance/session';
import { analyze } from '@main/performance/analyze';
import { recording } from '@main/performance/recorder';
import { offloadStatus } from '@main/offload-service';
import { saveReport } from '@main/reports';
import { loadSettings } from '@main/settings-store';
import { usbStatus } from '@main/usb-service';
import { eventZipStatus } from '@main/event-zip-service';
import type { Report } from '@shared/library';
import { mcpPort, type OpenRequest } from '@shared/mcp';
import { decodeShare } from '@shared/share';
import { doubles, LogWriter } from './wpilog-writer';

const logPath = 'logs/frc973/FRC_20260314_101500_TEST_Q12.wpilog';

test('an assistant can read logs and reports, link to them and switch sync', async (t) => {
  const home = app.getPath('userData');
  const data = join(home, 'data');
  await fs.mkdir(join(data, 'logs', 'frc973'), { recursive: true });
  await fs.writeFile(join(home, 'settings.json'), JSON.stringify({ dataDirectory: data }));
  const log = new LogWriter();
  const volts = log.start('/Robot/power/batteryVoltage', 'double');
  for (let i = 0; i <= 100; i++) log.append(volts, i, doubles(i === 42 ? 6.5 : 12));
  await fs.writeFile(join(data, ...logPath.split('/')), log.bytes());
  const settings = await loadSettings();
  const problem = { id: 'b', kind: 'brownout', severity: 'error', start: 42, end: 42.5, title: 'Brownout', detail: 'Down to 6.5 V', count: 1, key: '/Robot/power/batteryVoltage' } as const;
  await saveReport(settings, {
    id: 'report-1', name: 'Match Report · Q12', generated: '2026-03-14T18:00:00.000Z', by: 'By hand', templateId: 't',
    template: { name: 'Match Report' }, logId: logPath, logLabel: 'TEST Q12', robot: 'frc973', match: null, spans: [[0, 100]],
    phases: [{ name: 'teleop', start: 20, end: 100 }], problems: [problem], missing: [],
    sections: [
      { type: 'events', title: 'Problems', events: [problem] },
      { type: 'chart', title: 'Battery', axes: [], view: [0, 100], missing: [], lines: [{ key: problem.key, label: '', unit: 'V', color: 0, axis: '', band: 'top', kind: 'number', times: [0, 42], values: [12, 6.5] }] }
    ]
  } as unknown as Report);
  await startLibrary();

  const shown: OpenRequest[] = [];
  const controls = {
    show: (request: OpenRequest) => { shown.push(request); },
    syncView: async () => ({
      library: await libraryState(), files: libraryFiles(), robot: offloadStatus(), usb: usbStatus(), imports: importStatus(), zip: eventZipStatus(), indicator: 'idle' as const
    })
  };
  const server = await listen(controls, 0);
  t.after(async () => {
    await server.close();
    await fs.rm(home, { recursive: true, force: true });
  });

  // Only with the token, and never from a web page.
  if (process.platform !== 'win32') assert.equal((await fs.stat(join(home, 'mcp-token'))).mode & 0o777, 0o600);
  const status = (url: string, headers: Record<string, string>) =>
    new Promise<number | undefined>((resolve, reject) => { get(url, { headers }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject); });
  const authorization = `Bearer ${server.token}`;
  assert.equal(await status(server.url, {}), 401);
  assert.equal(await status(server.url, { authorization: 'Bearer nope' }), 401);
  assert.equal(await status(server.url, { authorization, origin: 'https://example.com' }), 403);
  assert.equal(await status(server.url, { authorization, host: 'example.com' }), 403);

  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization } } }));
  const call = async (name: string, args: object = {}) => {
    const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
    const [{ text }] = result.content as { text: string }[];
    if (result.isError) throw Error(text);
    return JSON.parse(text);
  };

  // The skill comes with it, and names only tools there are.
  const skills = new SkillsClient(client);
  const { skills: [skill] } = await skills.list();
  assert.equal(skill.frontmatter.name, 'using-diagnostics');
  const { body, verified } = await skills.read(skill);
  assert.ok(verified && body);
  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  for (const [, name] of body.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) assert.ok(tools.includes(name) || name === 'for_teammate', name);
  assert.ok(!tools.some((name) => /delete|clear|turbo|sign_(in|out)/.test(name)));

  // Performance data is per-recording and only for desktop app developers.
  const session = new Session({ build: 'test', platform: 'test', electron: 'test' }, async input => analyze(input));
  t.after(() => session.quit());
  const unavailable = () => assert.rejects(call('get_performance_report'), /unavailable/);
  await unavailable();
  const clock = { offset: performance.now(), uncertainty: .1 };
  const id = session.begin('');
  session.ready(id, clock);
  await unavailable();
  const batch = recording!.batch(10);
  batch(10);
  const mark = { id: 1, at: 10 };
  session.freeze(id, { duration: 100, count: 301, evicted: 0, rejected: 0, marks: [mark], longTasks: true });
  const event = { source: 'renderer', kind: 'mark', seq: 1, ...mark };
  assert.throws(() => session.chunk(id, 0, JSON.stringify([{ ...event, path: 'PRIVATE' }])));
  session.chunk(id, 0, JSON.stringify([event, ...Array.from({ length: 300 }, (_,i) => ({
    source: 'renderer', kind: 'longTask', seq: 2 + i, at: 80, duration: 50
  }))]));
  const gear = await session.finish(id, clock);
  await unavailable();
  session.share(id, true);
  const report = await call('get_performance_report');
  assert.deepEqual(report, JSON.parse(JSON.stringify(gear.report)));
  assert.equal(report.main.batches, 1);
  assert.equal(report.timings.longTask.p95, 50);
  const around = { recordingId: id, markId: 1, limit: 200 };
  const first = await call('get_performance_events', around);
  assert.deepEqual(first.coverage, report.coverage);
  assert.ok(first.events.some((e: {kind: string}) => e.kind === 'mark'));
  assert.equal(first.events.length, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 65536);
  const second = await call('get_performance_events', { ...around, offset: first.nextOffset });
  assert.equal(second.nextOffset, null);
  assert.equal(first.events.length + second.events.length, session.frozen(id).events.length);
  assert.ok(!JSON.stringify([report, first, second, session.frozen(id)]).includes('PRIVATE'));
  await assert.rejects(call('get_performance_events', { recordingId: id, start: 0, end: 30001 }));
  await assert.rejects(call('get_performance_events', { ...around, limit: 201 }));
  await assert.rejects(call('get_performance_events', { ...around, recordingId: 'expired' }), /unavailable/);
  session.share(id, false);
  await assert.rejects(call('get_performance_events', around), /unavailable/);
  session.share(id, true);
  await followMcp(false, controls);
  await unavailable();
  session.share(id, true);
  session.begin(id);
  await unavailable();
  session.quit();

  // Logs and reports.
  const { logs } = await call('list_logs', { query: 'q12', matches_only: true });
  assert.deepEqual(logs[0].reports, [{ id: 'report-1', report: 'Match Report', errors: 1, warnings: 0 }]);
  assert.equal((await call('list_logs', { query: 'q13' })).total, 0);
  assert.deepEqual((await call('list_reports', { alerts_only: true })).reports[0].alerts, ['error: Brownout']);
  const robotReport = await call('get_report', { report: 'report-1' });
  assert.deepEqual([robotReport.alerts[0].time, robotReport.alerts[0].clock, robotReport.alerts[0].signal], [42, 'Teleop 0:22', problem.key]);
  assert.deepEqual(robotReport.sections[1].signals, [{ signal: problem.key, unit: 'V', min: 6.5, max: 12 }]);
  await assert.rejects(call('get_report', { report: '../settings' }), /no report/);
  assert.equal((await call('find_signals', { log: logPath, query: 'battery' })).signals[0].signal, problem.key);
  const [read] = await call('read_signals', { log: logPath, signals: ['power/batteryVoltage'], start: 41, end: 43 });
  assert.equal(read.stats.min, 6.5);
  await assert.rejects(call('get_log_events', { log: '../../secret' }), /no log/);

  // Showing things.
  await call('open_in_app', { show: 'report', report: 'report-1' });
  assert.deepEqual(shown.pop(), { path: '/reports', query: { tab: 'reports', report: 'report-1' } });
  await assert.rejects(call('open_in_app', { show: 'log', log: logPath, time: 900 }), /isn't in the log/);
  const moment = { show: 'log', log: logPath, time: 42, signals: [problem.key] };
  const { link } = await call('make_link', moment);
  assert.equal(shown.length, 0, 'making a link shows nothing');
  assert.equal(await status(link, {}), 200);
  const opened = shown.pop() as Extract<OpenRequest, { view: unknown }>;
  assert.deepEqual([opened.view.start, opened.view.end, opened.view.cursor, opened.view.layout?.traces[0].key], [37, 47, 42, problem.key]);
  assert.equal(await status(link.replace(/.$/, (c: string) => (c === 'A' ? 'Q' : 'A')), {}), 404, 'only its own links');
  assert.equal(await status(link, { host: 'example.com' }), 403);
  assert.equal(shown.length, 0);
  await call('open_in_app', { show: 'log', log: logPath, time: 42 });
  assert.equal((shown.pop() as typeof opened).view.layout, null, 'the chart is kept');
  const shared = await decodeShare((await call('make_link', { ...moment, for_teammate: true })).link);
  assert.deepEqual([shared.view.cursor, shared.view.layout.traces[0].key], [42, problem.key]);

  // Sync.
  const { stores } = await call('get_sync_status');
  assert.deepEqual([stores.robot.on, stores.robot.pull, stores.drive.on], [true, true, false]);
  assert.equal((await call('set_sync', { store: 'robot', part: 'pull', on: false })).stores.robot.pull, false);
  assert.equal((await loadSettings()).autoOffload, false);
  assert.equal((await call('set_sync', { store: 'usb', on: false })).stores.usb.on, false);
  await assert.rejects(call('set_sync', { store: 'robot', part: 'push', on: true }), /never copied to the robot/);
  assert.equal((await call('rescan', { store: 'local' })).finished, true);
  await call('stop_transfers');
  await client.close();

  // Off until it's turned on, and says so if it can't start.
  assert.equal(settings.mcpServer, false);
  const other = await listen(controls, mcpPort).catch(() => null);
  if (other) {
    await followMcp(true, controls);
    assert.match(mcpStatus(true).error, /port 9730/);
    await other.close();
    await followMcp(true, controls);
    assert.ok(mcpStatus(true).prompt.includes(server.token), 'the same token each time');
    await followMcp(false, controls);
    assert.deepEqual([mcpStatus(false).running, mcpStatus(false).prompt], [false, '']);
  }
});
