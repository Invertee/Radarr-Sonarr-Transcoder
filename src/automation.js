'use strict';

const path = require('node:path');
const { supportedContainer } = require('./ffmpeg');
const { selectProfileFromTags } = require('./profiles');

const defaults = { enabled: false, start: '23:00', stop: '06:00', profileKey: 'medium', minimum: 1, growth: 20 };

function validateSettings(input, profiles) {
  const { enabled, start, stop, profileKey, minimum, growth } = input || {};
  const time = (value) => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  if (typeof enabled !== 'boolean' || !time(start) || !time(stop) || start === stop) {
    throw new Error('Choose distinct start and stop times.');
  }
  if (!profiles.some(p => p.key === profileKey && p.key !== 'skip')) throw new Error('Choose a conversion profile.');
  if (!Number.isFinite(minimum) || minimum < 0 || !Number.isInteger(growth) || growth < 0 || growth > 500) {
    throw new Error('Enter a non-negative GB/hour minimum and a growth percentage from 0 to 500.');
  }
  return { enabled, start, stop, profileKey, minimum, growth };
}

function windowStart({ enabled, start, stop }, date = new Date()) {
  const time = date.toTimeString().slice(0, 5);
  if (!enabled || (start < stop ? time < start || time >= stop : time < start && time >= stop)) return null;
  const day = new Date(date);
  if (time < start) day.setDate(day.getDate() - 1);
  day.setHours(...start.split(':').map(Number), 0, 0);
  return day.toISOString();
}

async function scan({ arrClient, config, logger }, current) {
  const files = [];
  async function allowed(service, tags = []) {
    const names = [];
    for (const tag of tags) {
      const name = Number.isFinite(Number(tag)) ? (await arrClient.getTagMap(service)).get(Number(tag)) : tag;
      if (!name) return false;
      names.push(name);
    }
    return selectProfileFromTags(names).key !== 'skip';
  }
  for (const service of ['radarr', 'sonarr']) {
    if (!config[service]?.apiKey || !current()) continue;
    try {
      if (service === 'radarr') {
        for (const movie of await arrClient.getRadarrMovies()) {
          if (movie.hasFile && await allowed(service, movie.tags)) files.push(movie);
        }
      } else {
        for (const series of await arrClient.getSonarrSeries()) {
          if (!current()) return [];
          try {
            if (!await allowed(service, series.tags)) continue;
            for (const file of await arrClient.getSonarrFiles(series.id)) {
              file.durationSeconds ||= series.runtimeMinutes * 60 * (file.episodeCount || 1);
              files.push(file);
            }
          } catch (error) {
            logger.warn('Skipping series during scan', { id: series.id, error: error.message });
          }
        }
      }
    } catch (error) {
      logger.warn('Library scan failed', { service, error: error.message });
    }
  }
  return files.filter(file => {
    if (!file.path || !path.isAbsolute(file.path) || !(file.durationSeconds > 0 && file.sizeBytes > 0)) return false;
    try { supportedContainer(file.path); } catch { return false; }
    file.rate = file.sizeBytes * 3600 / (1024 ** 3 * file.durationSeconds);
    return Number.isFinite(file.rate);
  }).sort((a, b) => a.rate - b.rate);
}

// Only claim one file when the ordinary queue is empty. Never leave a nightly backlog.
function nextAutomatic(worker) {
  const { db } = worker;
  const settings = db.settings();
  const start = windowStart(settings);
  if (!start) return null;
  if (worker.scanStart !== start) {
    worker.scanStart = start;
    worker.candidates = [];
    worker.refreshAt = 0;
  }
  if (!worker.scanning && Date.now() >= worker.refreshAt) {
    const current = () => worker.running && start === windowStart(db.settings());
    worker.scanning = scan(worker, current).then(files => {
      if (current()) {
        worker.candidates = files;
        worker.refreshAt = Date.now() + 3600000;
      }
    }).catch(error => worker.logger.error('Automatic scan failed', { error: error.message }))
      .finally(() => { worker.scanning = null; });
  }
  if (worker.scanning || !worker.candidates.length || worker.candidates.at(-1).rate < settings.minimum) return null;
  const eligible = db.sqlite.prepare(`
    SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM auto_exclusions WHERE path = ?)
      AND NOT EXISTS (SELECT 1 FROM conversion_records WHERE path = ? OR (source_service = ? AND source_file_id = ?))
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE path = ? AND requested_by = 'scheduler' AND created_at >= ?)`);
  while (worker.candidates.length) {
    const file = worker.candidates.at(-1);
    if (file.rate < settings.minimum) return null;
    worker.candidates.pop();
    if (!eligible.get(file.path, file.path, file.service, file.fileId, file.path, start)) continue;
    db.enqueueJob({ path: file.path, title: file.title, sourceService: file.service,
      sourceItemId: file.itemId, sourceFileId: file.fileId, sourceSeriesId: file.seriesId,
      sourceMovieId: file.movieId, requestedBy: 'scheduler',
      profileKey: settings.profileKey });
    return db.claimNextJob();
  }
  return null;
}

module.exports = { defaults, validateSettings, windowStart, scan, nextAutomatic };
