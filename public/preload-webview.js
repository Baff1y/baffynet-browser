// Preload for webview: override native alert/confirm/prompt and forward to host (embedder)
const { ipcRenderer } = require('electron');

window.addEventListener('message', (event) => {
  const request = event.data
  if (request?.source !== 'baffynet-selection-popup') return
  if (!['search', 'print', 'page-back', 'page-forward', 'page-reload', 'page-devtools', 'save-html', 'image-open', 'image-copy'].includes(request.action) ||
      typeof request.text !== 'string') return
  if (request.action.startsWith('image-') &&
      (typeof request.imageUrl !== 'string' || !Number.isFinite(request.imageX) || !Number.isFinite(request.imageY))) return
  if (request.action !== 'image-copy' && typeof request.imageUrl === 'string' && request.imageUrl.length > 1000000) return
  ipcRenderer.sendToHost('selection-popup-action', {
    action: request.action,
    text: request.text.slice(0, 10000),
    url: typeof request.url === 'string' ? request.url.slice(0, 2000) : '',
    imageUrl: typeof request.imageUrl === 'string' ? request.imageUrl : '',
    imageX: request.imageX,
    imageY: request.imageY
  })
});

(function overrideDialogs() {
  function sendRequest(type, message, defaultText) {
    return new Promise((resolve) => {
      const requestId = `${Date.now()}-${Math.random()}`;

      const responseHandler = (event, resp) => {
        if (!resp || resp.requestId !== requestId) return;
        // remove listener
        ipcRenderer.removeListener('dialog-response', responseHandler);
        resolve(resp.result);
      };

      ipcRenderer.on('dialog-response', responseHandler);
      ipcRenderer.sendToHost('dialog-request', { requestId, type, message, defaultText });

      // safety timeout
      setTimeout(() => {
        ipcRenderer.removeListener('dialog-response', responseHandler);
        resolve(null);
      }, 30000);
    });
  }

  // Replace blocking functions with async-backed versions
  window.alert = function (msg) {
    // show a non-blocking popup
    try { sendRequest('alert', String(msg)); } catch (e) { /* ignore */ }
  }

  window.confirm = function (msg) {
    try {
      const p = sendRequest('confirm', String(msg));
      // return a boolean via synchronous fallback (not truly blocking but best-effort)
      let resolved = false;
      let result = false;
      p.then(r => { resolved = true; result = !!r });
      // busy-wait short loop to allow some sites that expect sync confirm to work
      const start = Date.now();
      while (!resolved && (Date.now() - start) < 50) { /* spin for up to 50ms */ }
      return result;
    } catch (e) { return false }
  }

  window.prompt = function (msg, defaultText) {
    try {
      const p = sendRequest('prompt', String(msg), String(defaultText || ''));
      // cannot emulate blocking reliably; return null and let page handle async if needed
      let resolved = false;
      let value = null;
      p.then(r => { resolved = true; value = (typeof r === 'string' ? r : null) });
      const start = Date.now();
      while (!resolved && (Date.now() - start) < 50) { /* spin for up to 50ms */ }
      return value;
    } catch (e) { return null }
  }
})()

// Apply the device selected in BaffyNet's permission dialog to site requests.
(function applyMediaDevicePreferences() {
  let selectedDevices = {};
  const originalGetUserMedia = navigator.mediaDevices && navigator.mediaDevices.getUserMedia
    ? navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    : null;

  if (!originalGetUserMedia) return;

  ipcRenderer.on('media-device-preferences', (event, devices) => {
    selectedDevices = devices || {};
  });

  navigator.mediaDevices.getUserMedia = (constraints) => {
    const nextConstraints = { ...constraints };
    if (constraints && constraints.video && selectedDevices.allowCamera === false) nextConstraints.video = false;
    if (constraints && constraints.audio && selectedDevices.allowMicrophone === false) nextConstraints.audio = false;
    if (selectedDevices.cameraId && constraints && constraints.video) {
      nextConstraints.video = typeof constraints.video === 'object'
        ? { ...constraints.video, deviceId: { exact: selectedDevices.cameraId } }
        : { deviceId: { exact: selectedDevices.cameraId } };
    }
    if (selectedDevices.microphoneId && constraints && constraints.audio) {
      nextConstraints.audio = typeof constraints.audio === 'object'
        ? { ...constraints.audio, deviceId: { exact: selectedDevices.microphoneId } }
        : { deviceId: { exact: selectedDevices.microphoneId } };
    }
    if (!nextConstraints.video && !nextConstraints.audio) {
      return Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
    }
    return originalGetUserMedia(nextConstraints);
  };
})()

;(function setupDictation() {
  let recognition = null
  let isListening = false
  let shouldRestart = false
  let restartTimer = null
  let target = null

  function report(status) {
    ipcRenderer.sendToHost('dictation-status', status)
  }

  function getEditableTarget() {
    const element = document.activeElement
    if (!element) return null
    if (element.isContentEditable || element.getAttribute('contenteditable') === 'true') return element
    if (element.tagName === 'TEXTAREA') return element
    if (element.tagName === 'INPUT' && ['text', 'search', 'url', 'tel'].includes(element.type)) {
      return element
    }
    return null
  }

  function insertText(text) {
    if (!target || !target.isConnected) return false
    target.focus()
    if (target.isContentEditable || target.getAttribute('contenteditable') === 'true') {
      return document.execCommand('insertText', false, text)
    }

    const start = typeof target.selectionStart === 'number' ? target.selectionStart : target.value.length
    const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : start
    target.setRangeText(text, start, end, 'end')
    target.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType: 'insertText',
      data: text
    }))
    return true
  }

  function stopDictation(showStatus = true) {
    shouldRestart = false
    isListening = false
    if (restartTimer) clearTimeout(restartTimer)
    restartTimer = null
    if (recognition) recognition.stop()
    target = null
    if (showStatus) report('stopped')
  }

  function startDictation() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!SpeechRecognition) {
      report('unsupported')
      return
    }

    target = getEditableTarget()
    if (!target) {
      report('focus-field')
      return
    }

    try {
      recognition = new SpeechRecognition()
      recognition.lang = 'ru-RU'
      recognition.continuous = true
      recognition.interimResults = false
      shouldRestart = true
      isListening = true
      recognition.onresult = (event) => {
        for (let index = event.resultIndex; index < event.results.length; index += 1) {
          const result = event.results[index]
          if (!result.isFinal) continue
          const transcript = result[0]?.transcript?.trim()
          if (transcript && !insertText(`${transcript} `)) {
            report('insert-failed')
            stopDictation(false)
            return
          }
        }
      }
      recognition.onerror = (event) => {
        if (event.error === 'no-speech' || event.error === 'aborted') return
        shouldRestart = false
        isListening = false
        report(event.error === 'not-allowed' || event.error === 'service-not-allowed' ? 'permission-denied' : 'error')
      }
      recognition.onend = () => {
        if (!shouldRestart) {
          isListening = false
          return
        }
        restartTimer = setTimeout(() => {
          if (!shouldRestart || !recognition) return
          try {
            recognition.start()
          } catch (error) {
            shouldRestart = false
            isListening = false
            report('error')
          }
        }, 250)
      }
      recognition.start()
      report('listening')
    } catch (error) {
      shouldRestart = false
      isListening = false
      report('error')
    }
  }

})()

