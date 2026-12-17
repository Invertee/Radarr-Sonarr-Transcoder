'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDatabase } = require('../src/db');
const { defaults, windowStart, nextAutomatic, validateSettings } = require('../src/automation');
const { listProfiles, selectProfileFromTags } = require('../src/profiles');
const logger = { info() {}, warn() {}, error() {} };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-'));
  const db = createDatabase(path.join(dir, 'test.db'), logger);
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, dir };
}

test('server-local windows include start and exclude stop across midnight', () => {
  const settings = { ...defaults, enabled: true };
  const start = new Date(2026, 3, 6, 23);
  assert.equal(windowStart(defaults, start), null);
  assert.equal(windowStart(settings, start), start.toISOString());
  assert.equal(windowStart(settings, new Date(2026, 3, 7, 5, 59)), start.toISOString());
  assert.equal(windowStart(settings, new Date(2026, 3, 7, 6)), null);
  assert.equal(windowStart({ ...settings, start: '04:00' }, start), null);
  for (const invalid of [{ start: '06:00' }, { stop: '24:00' }, { minimum: -1 }, { growth: -1 }, { profileKey: 'skip' }]) {
    assert.throws(() => validateSettings({ ...settings, ...invalid }, listProfiles()));
  }
});

test('one at a time across libraries, respecting tags, exclusions, conversion records and attempts', async t => {
  const { db } = fixture(t);
  const movie = id => ({ service: 'radarr', fileId: id, path: '/' + id + '.mkv', hasFile: true,
    sizeBytes: id * 1024 ** 3, durationSeconds: 7200 });
  const worker = { db, running: true, logger, config: { sonarr: { apiKey: 'x' }, radarr: { apiKey: 'x' } },
    arrClient: {
      getRadarrMovies: async () => [movie(1), movie(4), movie(7), { ...movie(8), tags: ['skip'] }],
      getSonarrSeries: async () => [{ id: 1, runtimeMinutes: 60 }],
      getSonarrFiles: async () => [{ ...movie(3), durationSeconds: null, service: 'sonarr' }]
    } };
  db.sqlite.prepare('INSERT INTO auto_exclusions VALUES (?)').run('/7.mkv');
  assert.equal(nextAutomatic(worker), null);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 3, 7, 1).getTime() });
  db.saveSettings({ ...defaults, enabled: true });
  db.saveCustomProfile({ name: 'Overnight', qp: 27, maxWidth: 1920 }, 'medium');
  assert.equal(selectProfileFromTags(['medium'], 'high', db.listCustomProfiles()).qp, 27);
  nextAutomatic(worker);
  await worker.scanning;
  const first = nextAutomatic(worker);
  assert.equal(first.path, '/3.mkv');
  db.failJob(first.id, 'failed');
  const second = nextAutomatic(worker);
  assert.equal(second.path, '/4.mkv');
  db.completeJob(second, { originalBytes: 3000, outputBytes: 2000, savedBytes: 1000,
    durationSeconds: 7200, width: 1920, height: 1080, audioStreams: 1 });
  db.saveCustomProfile({ name: 'Renamed', qp: 25, maxWidth: 1280 }, 'medium');
  assert.equal(db.conversionState('radarr', [movie(4)])[0].conversion.profileName, 'Overnight');
  worker.refreshAt = 0;
  nextAutomatic(worker);
  await worker.scanning;
  assert.equal(nextAutomatic(worker), null);
});

test('sustained growth aborts, retry uses a separate QP and final size protects original', async t => {
  const { db, dir } = fixture(t);
  const ffmpeg = require('../src/ffmpeg');
  const source = path.join(dir, 'test.mkv');
  fs.writeFileSync(source, 'original');
  const probe = { path: source, width: 1920, height: 1080, durationSeconds: 200, videoCodec: 'hevc',
    audioStreams: 1, sizeBytes: 2000 };
  let finalBytes = 2500;
  t.mock.method(ffmpeg, 'probeFile', async file => ({ ...probe, sizeBytes: file === source ? 2000 : finalBytes }));
  const attempts = [];
  t.mock.method(ffmpeg, 'transcode', async ({ profile, signal, onProgress, outputPath }) => {
    attempts.push(profile.qp);
    if (profile.qp === 24) {
      for (const seconds of [50, 80]) {
        onProgress({ percent: seconds / 2, outputTimeSeconds: seconds, outputBytes: seconds * 20, tempPath: outputPath });
      }
      assert.ok(signal.aborted);
      throw new ffmpeg.CancelledError();
    }
    fs.writeFileSync(outputPath, Buffer.alloc(finalBytes));
  });
  const { QueueWorker } = require('../src/queue-worker');
  const worker = new QueueWorker({ db, logger, arrClient: { async rescanJob() {} },
    config: { cacheDir: dir, ffmpegLogPath: path.join(dir, 'log'), audioBitrate: '192k' } });
  for (const size of [2500, 2200]) {
    finalBytes = size;
    db.enqueueJob({ path: source, profileKey: 'medium' });
    const job = db.claimNextJob();
    await worker.processJob(job);
    const result = db.getJob(job.id);
    assert.equal(JSON.parse(result.profile_json).qp, 28);
    if (size === 2500) {
      assert.equal(result.status, 'failed');
      assert.equal(fs.readFileSync(source, 'utf8'), 'original');
    } else {
      assert.equal(result.status, 'completed', result.error);
      assert.equal(fs.statSync(source).size, size);
    }
  }
  assert.deepEqual(attempts, [24, 28, 24, 28]);
});
