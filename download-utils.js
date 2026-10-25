function clampProgress(receivedBytes, totalBytes) {
  const safeReceived = Number.isFinite(receivedBytes) ? Math.max(0, receivedBytes) : 0;
  const safeTotal = Number.isFinite(totalBytes) ? Math.max(0, totalBytes) : 0;

  if (safeTotal <= 0) return 0;
  const percent = (safeReceived / safeTotal) * 100;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

function calculateDownloadSpeed(receivedBytes, startTimeMs) {
  const safeReceived = Number.isFinite(receivedBytes) ? Math.max(0, receivedBytes) : 0;
  if (safeReceived <= 0) return 0;

  const safeStartTime = Number.isFinite(startTimeMs) ? startTimeMs : Date.now();
  const elapsedSeconds = (Date.now() - safeStartTime) / 1000;
  if (elapsedSeconds <= 0) return 0;

  return (safeReceived / elapsedSeconds) / 1024;
}

module.exports = {
  clampProgress,
  calculateDownloadSpeed,
};
