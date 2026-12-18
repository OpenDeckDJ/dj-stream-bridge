'use strict';

const path = require('node:path');
const {recordDiagnostic} = require('../../host/diagnostics');

function createPlaybackDiagnostics(logPath, source) {
  const dir = logPath && path.dirname(logPath);

  // 插件返回的音源、异常及其 cause 都可能携带私有数据，只提取明确允许的字段。
  function record(action, status, details = {}) {
    if (!dir) return;
    const {audio, error, started, quality, allowLow} = details;
    const event = {kind: 'playback', source, action, status, quality, allowLow, format: details.format ?? audio?.format};
    if (started !== undefined) event.durationMs = Math.max(0, Date.now() - started);
    for (const key of ['bitrate', 'sampleRate', 'bytes']) {
      const value = details[key] ?? audio?.[key];
      if (Number.isSafeInteger(value) && value >= 0) event[key] = value;
    }
    const httpStatus = details.httpStatus ?? error?.status;
    if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) event.httpStatus = httpStatus;
    if (Number.isInteger(details.exitCode)) event.exitCode = details.exitCode;
    const code = details.code ?? error?.code ?? error?.cause?.code;
    if (typeof code === 'string') event.code = code.toUpperCase();
    else if (error?.name === 'TimeoutError') event.code = 'ETIMEDOUT';
    event.syscall = details.syscall ?? error?.syscall ?? error?.cause?.syscall;
    recordDiagnostic(dir, event);
  }

  function observeFfmpeg(output, start, action = 'transcode') {
    if (!dir) return start();
    const started = Date.now();
    let failed = false;
    const onError = (error) => {
      failed = true;
      record(action, error.code === 'ENOENT' ? 'missing' : 'failed', {...output, started, error, syscall: 'spawn'});
    };
    let ff;
    try { ff = start(); }
    catch (error) { onError(error); throw error; }
    ff.once('error', onError);
    // 启动失败也会收到 close，同一进程只记一次结果。
    ff.once('close', (exitCode) => {
      if (!failed) record(action, exitCode === 0 ? 'ok' : 'failed', {...output, started, exitCode});
    });
    return ff;
  }

  return {record, observeFfmpeg};
}

module.exports = {createPlaybackDiagnostics};
