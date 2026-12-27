'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { jobLogPath } = require('./job-log');
const { nextAutomatic } = require('./automation');
const { getProfile } = require('./profiles');
const { estimateOutputSize, estimateFromProgress } = require('../public/conversion-estimates');
const {
  CancelledError,
  atomicReplace,
  createTempOutput,
  probeFile,
  removeTemp,
  transcode,
  selectedAudioCount,
  verifyOutput
} = require('./ffmpeg');

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class QueueWorker {
  constructor({ db, config, logger, arrClient }) {
    this.db = db;
    this.config = config;
    this.logger = logger;
    this.arrClient = arrClient;
    this.running = false;
    this.loopPromise = null;
    this.activeJob = null;
    this.activeAbortController = null;
    this.abortReason = null;
    this.lastProgressWrite = 0;
  }

  status() {
    if (!this.activeJob) {
      return {
        status: 'Idle',
        jobId: null,
        file: null,
        fullPath: null,
        profile: null,
        progress: 0,
        fps: null,
        speed: null,
        outputTimeSeconds: 0,
        durationSeconds: 0
      };
    }
    return { ...this.activeJob };
  }

  activeTempPath() {
    return this.activeJob?.tempPath || null;
  }

  start() {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loopPromise = this.runLoop();
  }

  async stop() {
    this.running = false;
    if (this.activeAbortController) {
      this.abortReason = 'shutdown';
      this.activeAbortController.abort();
    }
    await this.loopPromise;
    await this.scanning;
  }

  cancelActive() {
    if (!this.activeAbortController || !this.activeJob) {
      return false;
    }
    this.abortReason = 'user';
    this.activeAbortController.abort();
    return true;
  }

  async runLoop() {
    while (this.running) {
      try {
        const job = this.db.claimNextJob() || nextAutomatic(this);
        if (!job) {
          await delay(this.config.queuePollMs);
          continue;
        }

        await this.processJob(job);
      } catch (error) {
        this.logger.error('Queue worker loop failed; retrying', { error: error.stack || error.message });
        await delay(this.config.queuePollMs);
      }
    }
  }

  async processJob(job) {
    const profile = job.profile_json ? JSON.parse(job.profile_json)
      : getProfile(job.profile_key, this.config.defaultProfile);
    this.abortReason = null;
    this.activeAbortController = new AbortController();
    this.activeJob = {
      status: profile.key === 'skip' ? 'Skipping' : 'Processing',
      jobId: Number(job.id),
      file: path.basename(job.path),
      fullPath: job.path,
      profile: profile.name,
      profileKey: profile.key,
      progress: 0,
      fps: null,
      speed: null,
      outputTimeSeconds: 0,
      durationSeconds: 0,
      originalBytes: null,
      outputBytes: null,
      sizeEstimate: null,
      metadataReady: false,
      tempPath: null
    };

    let tempPath = null;
    let failed = false;

    try {
      if (profile.key === 'skip') {
        this.db.skipJob(job.id);
        this.logger.info('Job skipped by profile', { jobId: job.id, path: job.path });
        return;
      }

      const stat = await fs.stat(job.path);
      if (!stat.isFile()) {
        throw new Error('Source path is not a regular file');
      }

      const inputProbe = await probeFile(job.path, this.config);
      const expectedAudio = selectedAudioCount(inputProbe, profile);
      tempPath = createTempOutput(job.id, job.path, this.config.cacheDir);
      this.activeJob.durationSeconds = inputProbe.durationSeconds;
      this.activeJob.originalBytes = inputProbe.sizeBytes;
      this.activeJob.metadataReady = true;
      this.activeJob.sizeEstimate = estimateOutputSize(inputProbe, profile, this.config.audioBitrate);
      this.activeJob.tempPath = tempPath;
      this.db.updateInputMetadata(job.id, inputProbe, tempPath);

      this.logger.info('Starting transcode', {
        jobId: job.id,
        file: job.path,
        profile: profile.name,
        audioStreams: inputProbe.audioStreams
      });

      const outputProbe = await this.encode(job, profile, inputProbe, tempPath);
      verifyOutput({ ...inputProbe, audioStreams: expectedAudio }, outputProbe);
      this.activeJob.outputBytes = outputProbe.sizeBytes;
      this.activeJob.sizeEstimate = { estimatedOutputBytes: outputProbe.sizeBytes, method: 'complete' };
      this.throwIfCancelled();

      await atomicReplace(job.path, tempPath, {
        logger: this.logger,
        signal: this.activeAbortController.signal
      });
      const finalStat = await fs.stat(job.path);

      const result = {
        originalBytes: inputProbe.sizeBytes,
        outputBytes: finalStat.size,
        savedBytes: inputProbe.sizeBytes - finalStat.size,
        durationSeconds: outputProbe.durationSeconds || inputProbe.durationSeconds,
        width: outputProbe.width,
        height: outputProbe.height,
        audioStreams: outputProbe.audioStreams
      };

      this.db.completeJob(job, result);
      this.logger.info('Transcode completed', {
        jobId: job.id,
        savedBytes: result.savedBytes,
        audioStreams: result.audioStreams
      });

      try {
        await this.arrClient.rescanJob(job);
      } catch (error) {
        this.logger.warn('Transcode completed but Arr rescan failed', {
          jobId: job.id,
          service: job.source_service,
          error: error.message
        });
      }
    } catch (error) {
      if (error instanceof CancelledError) {
        if (this.abortReason === 'shutdown' && job.requested_by !== 'scheduler') {
          this.db.requeueProcessingJob(job.id, 'Requeued during service shutdown');
          this.logger.info('Active job requeued during service shutdown', { jobId: job.id });
        } else {
          this.db.cancelProcessingJob(job.id);
          this.logger.warn('Active job cancelled', { jobId: job.id });
        }
      } else {
        failed = true;
        const message = error.details ? `${error.message}\n${error.details}` : error.message;
        this.db.failJob(job.id, message);
        this.logger.error('Transcode failed', { jobId: job.id, path: job.path, error: message });
      }
    } finally {
      try {
        await removeTemp(tempPath);
        if (!failed) await fs.rm(jobLogPath(this.config, job.id), { force: true });
      } catch (error) {
        this.logger.warn('Could not remove transcode temporary file', { tempPath, error: error.message });
      }
      this.activeJob = null;
      this.activeAbortController = null;
      this.abortReason = null;
      this.lastProgressWrite = 0;
    }
  }

  async encode(job, original, input, tempPath) {
    const limit = input.sizeBytes * (1 + this.db.settings().growth / 100);
    const signal = this.activeAbortController.signal;
    const copyAudio = new Set();
    let profile = original;
    for (let attempt = 0; attempt < 2; attempt++) {
      this.throwIfCancelled();
      const oversized = new AbortController();
      let highSince = null;
      try {
        await transcode({
          jobId: job.id, inputPath: job.path, outputPath: tempPath, profile,
          audioTracks: input.audioTracks, copyAudio,
          durationSeconds: input.durationSeconds, config: this.config, logger: this.logger,
          signal: AbortSignal.any([signal, oversized.signal]),
          onProgress: progress => {
            this.handleProgress(job.id, progress);
            const seconds = progress.outputTimeSeconds;
            if (!progress.outputBytes || seconds <= 0) return;
            const projected = progress.outputBytes * input.durationSeconds / seconds;
            if (progress.percent < 25 || projected <= limit * 1.1) highSince = null;
            else highSince ??= seconds;
            if (progress.outputBytes > limit || (highSince !== null && seconds - highSince >= 30)) {
              oversized.abort();
            }
          }
        });
      } catch (error) {
        if (!(error instanceof CancelledError && oversized.signal.aborted)) throw error;
      }
      this.throwIfCancelled();
      if (!oversized.signal.aborted) {
        const output = await probeFile(tempPath, this.config);
        this.throwIfCancelled();
        if (output.sizeBytes <= limit) return output;
      }
      if (attempt || profile.qp >= 36) {
        throw new Error('Output exceeds the configured growth limit or is projected to exceed it. Original retained.');
      }
      await removeTemp(tempPath);
      this.throwIfCancelled();
      const qp = Math.min(36, profile.qp + 4);
      profile = { ...profile, qp, name: `${profile.name} · retry QP ${qp}` };
      this.logger.warn('Output too large, retrying', { jobId: job.id, qp });
      this.db.sqlite.prepare('UPDATE jobs SET profile_json = ?, progress = 0 WHERE id = ?')
        .run(JSON.stringify(profile), job.id);
      Object.assign(this.activeJob, { profile: profile.name, progress: 0, outputBytes: null,
        outputTimeSeconds: 0, sizeEstimate: estimateOutputSize(input, profile, this.config.audioBitrate) });
    }
  }

  throwIfCancelled() {
    if (this.activeAbortController?.signal.aborted) {
      throw new CancelledError();
    }
  }

  handleProgress(jobId, progress) {
    if (!this.activeJob) {
      return;
    }

    this.activeJob.progress = progress.percent;
    this.activeJob.fps = progress.fps;
    this.activeJob.speed = progress.speed;
    this.activeJob.outputTimeSeconds = progress.outputTimeSeconds;
    this.activeJob.tempPath = progress.tempPath;
    if (progress.outputBytes > 0) {
      this.activeJob.outputBytes = progress.outputBytes;
      const estimate = estimateFromProgress(progress.outputBytes, progress.outputTimeSeconds, this.activeJob.durationSeconds);
      if (estimate) this.activeJob.sizeEstimate = estimate;
    }

    const timestamp = Date.now();
    if (timestamp - this.lastProgressWrite >= 2000 || progress.percent === 100) {
      this.db.updateProgress(jobId, progress);
      this.lastProgressWrite = timestamp;
    }
  }
}

module.exports = {
  QueueWorker
};
