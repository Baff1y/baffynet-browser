// Renderer helpers: show a custom modal for permission requests (supports keyboard shortcuts)
window.addEventListener('DOMContentLoaded', () => {
  let activeRequest = null;
  const permissionQueue = [];
  let previewStreams = [];
  let audioContext = null;
  let meterFrame = null;
  let previewRequestNumber = 0;

  const buildModal = () => {
    let modal = document.getElementById('permission-modal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'permission-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'permission-title');
    modal.innerHTML = `
      <div id="permission-box" class="permission-box">
        <div class="permission-heading">
          <div>
            <span class="permission-kicker">BaffyNet permission</span>
            <h3 id="permission-title">Permission request</h3>
          </div>
          <span id="permission-device-icon" class="permission-device-icon">●</span>
        </div>
        <p id="permission-message" class="permission-message"></p>
        <div id="permission-ip-panel" class="permission-ip-panel" hidden>
          <p>Blocking location does not hide your public IP address; websites can see the address used by your connection.</p>
          <button id="permission-show-local-ips" type="button">Show local IP addresses</button>
          <p id="permission-local-ips" class="permission-local-ips" role="status" hidden></p>
        </div>
        <div id="media-device-settings" class="media-device-settings" hidden>
          <label>Camera<select id="permission-camera"></select></label>
          <label>Microphone<select id="permission-microphone"></select></label>
          <div class="permission-device-toggles">
            <label><input id="permission-camera-allowed" type="checkbox" checked> Allow camera</label>
            <label><input id="permission-microphone-allowed" type="checkbox" checked> Allow microphone</label>
          </div>
          <div class="media-previews">
            <div class="media-preview-card">
              <video id="permission-camera-preview" autoplay muted playsinline></video>
              <span>Camera preview</span>
            </div>
            <div class="media-preview-card microphone-preview-card">
              <div class="microphone-visual"><span id="permission-mic-level"></span></div>
              <span>Microphone level</span>
            </div>
          </div>
          <p id="permission-device-status" class="permission-device-status">Choose a device to preview it.</p>
        </div>
        <div class="permission-actions">
          <button id="permission-deny" class="permission-deny">Deny</button>
          <button id="permission-allow" class="permission-allow">Allow once</button>
          <button id="permission-remember" class="permission-remember">Always allow for this site</button>
          <button id="permission-never-allow" class="permission-never-allow">Always block geolocation for this site</button>
        </div>
        <div id="permission-tip" class="permission-tip">Remembering access applies only to this site and permission.</div>
      </div>
    `;
    document.body.appendChild(modal);
    modal.querySelector('#permission-show-local-ips').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      const output = modal.querySelector('#permission-local-ips');
      button.disabled = true;
      output.hidden = false;
      output.textContent = 'Reading local network interfaces…';
      try {
        const addresses = await window.electronAPI.getLocalIpAddresses();
        output.textContent = addresses.length
          ? addresses.join(', ')
          : 'No non-internal IPv4 addresses were found.';
      } catch (error) {
        console.error('Could not read local IP addresses:', error);
        output.textContent = 'Could not read local IP addresses.';
      } finally {
        button.disabled = false;
      }
    });
    return modal;
  };

  function stopPreviews() {
    previewRequestNumber += 1;
    previewStreams.forEach(stream => stream.getTracks().forEach(track => track.stop()));
    previewStreams = [];
    const video = document.getElementById('permission-camera-preview');
    if (video) video.srcObject = null;
    const level = document.getElementById('permission-mic-level');
    if (level) level.style.width = '4%';
    if (meterFrame) cancelAnimationFrame(meterFrame);
    meterFrame = null;
    if (audioContext) { audioContext.close().catch(() => {}); audioContext = null; }
  }

  async function populateDevices(modal, mediaTypes, requestId) {
    const settings = modal.querySelector('#media-device-settings');
    settings.hidden = false;
    const camera = modal.querySelector('#permission-camera');
    const microphone = modal.querySelector('#permission-microphone');
    const cameraAllowed = modal.querySelector('#permission-camera-allowed');
    const microphoneAllowed = modal.querySelector('#permission-microphone-allowed');
    camera.parentElement.hidden = !mediaTypes.includes('video');
    microphone.parentElement.hidden = !mediaTypes.includes('audio');
    cameraAllowed.parentElement.hidden = !mediaTypes.includes('video');
    microphoneAllowed.parentElement.hidden = !mediaTypes.includes('audio');
    cameraAllowed.checked = mediaTypes.includes('video');
    microphoneAllowed.checked = mediaTypes.includes('audio');
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const fill = (select, kind, label) => {
        select.innerHTML = `<option value="">Default ${label}</option>`;
        devices.filter(device => device.kind === kind).forEach((device, index) => {
          const option = document.createElement('option');
          option.value = device.deviceId;
          option.textContent = device.label || `${label} ${index + 1}`;
          select.appendChild(option);
        });
      };
      fill(camera, 'videoinput', 'camera');
      fill(microphone, 'audioinput', 'microphone');
      camera.onchange = () => previewSelected(modal, mediaTypes, requestId);
      microphone.onchange = () => previewSelected(modal, mediaTypes, requestId);
      cameraAllowed.onchange = () => previewSelected(modal, mediaTypes, requestId);
      microphoneAllowed.onchange = () => previewSelected(modal, mediaTypes, requestId);
      if (activeRequest?.requestId === requestId) {
        await previewSelected(modal, mediaTypes, requestId);
      }
    } catch (error) {
      if (activeRequest?.requestId === requestId) {
        modal.querySelector('#permission-device-status').textContent = 'Device preview is unavailable. You can still allow access.';
      }
    }
  }

  async function previewSelected(modal, mediaTypes, requestId) {
    if (activeRequest?.requestId !== requestId) return;
    stopPreviews();
    const requestNumber = previewRequestNumber;
    const cameraId = modal.querySelector('#permission-camera').value;
    const microphoneId = modal.querySelector('#permission-microphone').value;
    const cameraAllowed = modal.querySelector('#permission-camera-allowed').checked;
    const microphoneAllowed = modal.querySelector('#permission-microphone-allowed').checked;
    const wantsCamera = mediaTypes.includes('video') && cameraAllowed;
    const wantsMicrophone = mediaTypes.includes('audio') && microphoneAllowed;
    if (!wantsCamera && !wantsMicrophone) {
      modal.querySelector('#permission-device-status').textContent = 'Both device types are denied.';
      return;
    }

    const errors = [];
    const openPreview = async (kind, constraints) => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        if (requestNumber !== previewRequestNumber) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        previewStreams.push(stream);
        if (kind === 'video') {
          modal.querySelector('#permission-camera-preview').srcObject = stream;
          return;
        }

        audioContext = new (window.AudioContext || window.webkitAudioContext)();
        await audioContext.resume().catch(() => {});
        const analyser = audioContext.createAnalyser();
        analyser.fftSize = 256;
        audioContext.createMediaStreamSource(stream).connect(analyser);
        const data = new Uint8Array(analyser.fftSize);
        const level = modal.querySelector('#permission-mic-level');
        const draw = () => {
          if (requestNumber !== previewRequestNumber) return;
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (const sample of data) {
            const normalized = (sample - 128) / 128;
            sum += normalized * normalized;
          }
          const volume = Math.min(100, Math.max(4, Math.sqrt(sum / data.length) * 260));
          level.style.width = `${volume}%`;
          meterFrame = requestAnimationFrame(draw);
        };
        draw();
      } catch (error) {
        errors.push(kind);
      }
    };

    const previews = [];
    if (wantsCamera) previews.push(openPreview('video', { video: cameraId ? { deviceId: { exact: cameraId } } : true }));
    if (wantsMicrophone) previews.push(openPreview('audio', { audio: microphoneId ? { deviceId: { exact: microphoneId } } : true }));
    await Promise.all(previews);
    if (requestNumber !== previewRequestNumber) return;
    if (errors.length === 0) {
      modal.querySelector('#permission-device-status').textContent = 'Preview is live. Your choices apply when you allow access.';
    } else if (errors.length < previews.length) {
      modal.querySelector('#permission-device-status').textContent = `${errors.join(' and ')} preview unavailable; the other preview is live.`;
    } else {
      modal.querySelector('#permission-device-status').textContent = 'Preview unavailable. Check system device permissions or choose another device.';
    }
  }

  const keyHandler = (e) => {
    if (!activeRequest) return;
    if (e.key === 'Delete' || e.key === 'Del' || e.key === 'Escape') {
      e.preventDefault();
      respond(false);
    }
  };

  function showModal(request) {
    activeRequest = request;
    const modal = buildModal();
    const isMedia = request.permission === 'media';
    const mediaTypes = request.mediaTypes;
    modal.querySelector('#permission-title').textContent = isMedia ? 'Choose your devices' : 'Permission request';
    modal.querySelector('#permission-message').textContent = `${request.origin} wants to access your ${request.permText}.`;
    const isGeolocation = request.permission === 'geolocation';
    modal.querySelector('#permission-ip-panel').hidden = !isGeolocation;
    modal.querySelector('#permission-local-ips').hidden = true;
    modal.querySelector('#permission-local-ips').textContent = '';
    let canRemember = false;
    try {
      const originUrl = new URL(request.origin);
      canRemember = originUrl.protocol === 'http:' || originUrl.protocol === 'https:';
    } catch (error) {}
    modal.querySelector('#permission-remember').hidden = !canRemember;
    modal.querySelector('#permission-never-allow').hidden = !isGeolocation || !canRemember;
    modal.querySelector('#permission-tip').textContent = canRemember
      ? 'Remembered choices apply only to this permission and site. Clear saved choices in Browser Settings.'
      : 'Press Delete or Escape to deny.';
    const icon = isMedia
      ? (mediaTypes.includes('video') && mediaTypes.includes('audio') ? 'CAM + MIC' : mediaTypes.includes('video') ? 'CAM' : 'MIC')
      : request.permission === 'geolocation' ? 'GEO' : request.permission.toUpperCase();
    modal.querySelector('#permission-device-icon').textContent = icon;
    modal.querySelector('#permission-allow').textContent = 'Allow once';
    modal.querySelector('#media-device-settings').hidden = !isMedia;
    modal.querySelector('#permission-allow').onclick = () => respond(true);
    modal.querySelector('#permission-remember').onclick = () => respond(true, true);
    modal.querySelector('#permission-never-allow').onclick = () => respond(false, true);
    modal.querySelector('#permission-deny').onclick = () => respond(false);
    if (isMedia) populateDevices(modal, mediaTypes, request.requestId);
    modal.style.display = 'flex';
    document.addEventListener('keydown', keyHandler);
  }

  function showNextRequest() {
    if (!activeRequest && permissionQueue.length) showModal(permissionQueue.shift());
  }

  function hideModal() {
    stopPreviews();
    const modal = document.getElementById('permission-modal');
    if (modal) modal.style.display = 'none';
    document.removeEventListener('keydown', keyHandler);
    activeRequest = null;
    showNextRequest();
  }

  function respond(allow, remember = false) {
    try {
      if (!activeRequest) return;
      const { requestId, permission } = activeRequest;
      const modal = document.getElementById('permission-modal');
      const devices = permission === 'media' && modal ? {
        cameraId: modal.querySelector('#permission-camera')?.value || '',
        microphoneId: modal.querySelector('#permission-microphone')?.value || '',
        allowCamera: !!modal.querySelector('#permission-camera-allowed')?.checked,
        allowMicrophone: !!modal.querySelector('#permission-microphone-allowed')?.checked
      } : {};
      const mediaAllowed = permission !== 'media' || !!(devices.allowCamera || devices.allowMicrophone);
      const finalAllow = !!allow && mediaAllowed;
      window.dispatchEvent(new CustomEvent('media-device-selection', { detail: { ...devices, allow: finalAllow } }));
      if (window.electronAPI?.sendPermissionResponse) {
        const saveChoice = remember && (finalAllow || permission === 'geolocation');
        window.electronAPI.sendPermissionResponse(requestId, finalAllow, devices, saveChoice);
      }
    } catch (err) {
      console.error('permission response error', err);
    } finally {
      hideModal();
    }
  }

  if (window.electronAPI && window.electronAPI.onPermissionRequest) {
    window.electronAPI.onPermissionRequest((event, data) => {
      try {
        const { requestId, permission, origin, mediaTypes = [] } = data || {};
        if (!requestId || !permission || !origin) return;
        let permText = permission;

        if (permission === 'media') {
          const parts = [];
          if (mediaTypes.includes('video')) parts.push('camera');
          if (mediaTypes.includes('audio')) parts.push('microphone');
          permText = parts.length ? parts.join(' and ') : 'camera / microphone';
        } else if (permission === 'geolocation') {
          permText = 'location';
        }

        const request = {
          requestId,
          permission,
          origin,
          permText,
          mediaTypes: Array.isArray(mediaTypes) ? mediaTypes : []
        };
        if (activeRequest) permissionQueue.push(request);
        else showModal(request);
      } catch (err) {
        console.error('permission prompt error', err);
      }
    });
  }

  if (window.electronAPI?.onPermissionRequestCancelled) {
    window.electronAPI.onPermissionRequestCancelled((event, requestId) => {
      const queuedIndex = permissionQueue.findIndex(request => request.requestId === requestId);
      if (queuedIndex !== -1) permissionQueue.splice(queuedIndex, 1);
      if (activeRequest?.requestId === requestId) hideModal();
    });
  }

  if (window.electronAPI?.onPermissionRememberFailed) {
    window.electronAPI.onPermissionRememberFailed(() => {
      if (window.showAlert) {
        window.showAlert('Your choice was applied once, but it could not be saved for this site.');
      }
    });
  }

  // Generic dialog UI: alert / confirm / prompt
  function buildDialogModal() {
    let modal = document.getElementById('native-dialog-modal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'native-dialog-modal';
    modal.style = 'position:fixed;top:0;left:0;right:0;bottom:0;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,0.45);z-index:100000;';
    modal.innerHTML = `
      <div id="native-dialog-box" style="background:var(--panel-bg,#222);color:var(--text-color,#fff);padding:18px;border-radius:8px;min-width:320px;max-width:560px;box-shadow:0 6px 36px rgba(0,0,0,0.5);">
        <div id="native-dialog-message" style="font-size:14px;margin-bottom:12px;color:var(--muted,#ccc);"></div>
        <div id="native-dialog-input" style="margin-bottom:12px;display:none;"></div>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button id="native-dialog-cancel" style="padding:6px 12px;background:#777;color:#fff;border:none;border-radius:4px;cursor:pointer;display:none;">Cancel</button>
          <button id="native-dialog-ok" style="padding:6px 12px;background:#47a3ff;color:#fff;border:none;border-radius:4px;cursor:pointer;">OK</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);
    return modal;
  }

  function showAlert(message) {
    return new Promise((resolve) => {
      const modal = buildDialogModal();
      modal.querySelector('#native-dialog-message').textContent = message;
      const inputWrap = modal.querySelector('#native-dialog-input');
      inputWrap.style.display = 'none';
      const cancelBtn = modal.querySelector('#native-dialog-cancel');
      const okBtn = modal.querySelector('#native-dialog-ok');

      cancelBtn.style.display = 'none';
      okBtn.onclick = () => { hideDialog(); resolve(); };

      function hideDialog() {
        modal.style.display = 'none';
        document.removeEventListener('keydown', keyHandler);
      }
      function keyHandler(e) {
        if (e.key === 'Escape' || e.key === 'Esc') {
          e.preventDefault();
          hideDialog();
          resolve();
        }
      }

      modal.style.display = 'flex';
      document.addEventListener('keydown', keyHandler);
    });
  }

  function showConfirm(message) {
    return new Promise((resolve) => {
      const modal = buildDialogModal();
      modal.querySelector('#native-dialog-message').textContent = message;
      const inputWrap = modal.querySelector('#native-dialog-input');
      inputWrap.style.display = 'none';
      const cancelBtn = modal.querySelector('#native-dialog-cancel');
      const okBtn = modal.querySelector('#native-dialog-ok');

      cancelBtn.style.display = '';
      cancelBtn.onclick = () => { hideDialog(); resolve(false); };
      okBtn.onclick = () => { hideDialog(); resolve(true); };

      function hideDialog() {
        modal.style.display = 'none';
        document.removeEventListener('keydown', keyHandler);
      }
      function keyHandler(e) {
        if (e.key === 'Escape' || e.key === 'Esc') {
          e.preventDefault();
          hideDialog();
          resolve(false);
        }
      }

      modal.style.display = 'flex';
      document.addEventListener('keydown', keyHandler);
    });
  }

  function showPrompt(message, defaultValue = '') {
    return new Promise((resolve) => {
      const modal = buildDialogModal();
      modal.querySelector('#native-dialog-message').textContent = message;
      const inputWrap = modal.querySelector('#native-dialog-input');
      inputWrap.innerHTML = `<input id="native-dialog-input-el" style="width:100%;padding:8px;border-radius:4px;border:1px solid #333;background:transparent;color:var(--text-color,#fff);" value="${String(defaultValue).replace(/"/g, '&quot;')}" />`;
      inputWrap.style.display = '';
      const inputEl = inputWrap.querySelector('#native-dialog-input-el');
      const cancelBtn = modal.querySelector('#native-dialog-cancel');
      const okBtn = modal.querySelector('#native-dialog-ok');

      cancelBtn.style.display = '';
      cancelBtn.onclick = () => { hideDialog(); resolve(null); };
      okBtn.onclick = () => { hideDialog(); resolve(inputEl.value); };

      function hideDialog() {
        modal.style.display = 'none';
        document.removeEventListener('keydown', keyHandler);
      }
      function keyHandler(e) {
        if (e.key === 'Escape' || e.key === 'Esc') {
          e.preventDefault();
          hideDialog();
          resolve(null);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          hideDialog();
          resolve(inputEl.value);
        }
      }

      modal.style.display = 'flex';
      inputEl.focus();
      inputEl.select();
      document.addEventListener('keydown', keyHandler);
    });
  }

// expose globally for host page to call from main.js
  window.showAlert = showAlert;
  window.showConfirm = showConfirm;
  window.showPrompt = showPrompt;
  
  // Alias for compatibility
  window.browserAlert = (msg, title) => showAlert(msg);
  window.browserConfirm = (msg, title) => showConfirm(msg);
  window.browserPrompt = (msg, def) => showPrompt(msg, def);

  // History globals
  let historyData = [];
  let localStorageWorks = true;
  const HISTORY_ENABLED_KEY = 'historyEnabled';
  const STORAGE_KEY = 'browsingHistory';

  function checkLocalStorage() {
    try {
      localStorage.setItem('test', '1');
      localStorage.removeItem('test');
      localStorageWorks = true;
    } catch {
      localStorageWorks = false;
    }
  }
  checkLocalStorage();

  function loadFromLocalStorage(key = STORAGE_KEY) {
    if (!localStorageWorks) return [];
    try {
      const stored = localStorage.getItem(key);
      return stored ? JSON.parse(stored) : [];
    } catch (e) { return []; }
  }

  function saveToLocalStorage(data) {
    if (!localStorageWorks) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) { console.log('save error:', e); }
  }

  function getHistoryEnabled() {
    const stored = localStorage.getItem(HISTORY_ENABLED_KEY);
    return stored === null ? true : stored === 'true';
  }

  function setHistoryEnabled(enabled) {
    localStorage.setItem(HISTORY_ENABLED_KEY, enabled.toString());
  }

  historyData = loadFromLocalStorage();
  console.log('Initial historyData:', historyData.length);
  saveToLocalStorage(historyData);

  (async function syncWithElectron() {
    if (window.electronAPI && window.electronAPI.getHistory) {
      const electronHistory = await window.electronAPI.getHistory();
      if (electronHistory && electronHistory.length > 0) {
        const merged = [...historyData];
        for (const item of electronHistory) {
          if (!merged.find(h => h.url === item.url)) {
            merged.push(item);
          }
        }
        historyData = merged.slice(0, 500);
        saveToLocalStorage(historyData);
        console.log('Synced with electron, total:', historyData.length);
      }
    }
  })();

  setInterval(() => {
    if (historyData.length > 0) {
      saveToLocalStorage(historyData);
    }
  }, 2000);

  function buildHistoryPanel() {
    let panel = document.getElementById('history-panel');
    if (panel) return panel;

    panel = document.createElement('div');
    panel.id = 'history-panel';
    panel.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,0.5);z-index:100001;';
    panel.innerHTML = `
      <div id="history-box" style="background:var(--panel-bg,#222);color:var(--text-color,#fff);width:80%;max-width:700px;max-height:80vh;border-radius:10px;box-shadow:0 8px 40px rgba(0,0,0,0.6);display:flex;flex-direction:column;overflow:hidden;">
        <div style="padding:16px;border-bottom:1px solid var(--border-color,#444);display:flex;justify-content:space-between;align-items:center;">
          <h2 style="margin:0;font-size:18px;">Browsing History</h2>
          <div style="display:flex;gap:8px;align-items:center;">
            <button id="history-toggle-btn" style="padding:6px 12px;background:#47a3ff;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:12px;">Disable</button>
            <button id="history-clear-btn" style="padding:6px 12px;background:#ff4444;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:12px;">Clear All</button>
            <button id="history-close-btn" style="padding:6px 12px;background:#666;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:14px;">✕</button>
          </div>
        </div>
        <div id="history-list" style="flex:1;overflow-y:auto;padding:8px;"></div>
      </div>
    `;

    document.body.appendChild(panel);
    return panel;
  }

  function formatTime(timestamp) {
    const date = new Date(timestamp);
    const now = new Date();
    const diff = now - date;
    if (diff < 60000) return 'Just now';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' min ago';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' hours ago';
    if (diff < 604800000) return Math.floor(diff / 86400000) + ' days ago';
    return date.toLocaleDateString();
  }

  function renderHistoryList() {
    const panel = document.getElementById('history-panel');
    if (!panel) return;
    const list = panel.querySelector('#history-list');
    
    if (historyData.length === 0) {
      list.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted,#999);">No browsing history</div>';
      return;
    }

    list.innerHTML = historyData.map(item => `
      <div class="history-item" data-url="${item.url.replace(/"/g, '&quot;')}" style="padding:10px 12px;cursor:pointer;border-radius:6px;margin:2px 0;display:flex;justify-content:space-between;align-items:center;background:rgba(255,255,255,0.03);">
        <div style="flex:1;overflow:hidden;">
          <div class="history-title" style="font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text-color,#fff);">${item.title.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>
          <div class="history-url" style="font-size:11px;color:var(--muted,#888);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${item.url}</div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="history-time" style="font-size:11px;color:var(--muted,#666);">${formatTime(item.time)}</span>
          <button class="history-remove" data-url="${item.url.replace(/"/g, '&quot;')}" style="background:none;border:none;color:var(--muted,#666);cursor:pointer;font-size:16px;padding:4px;">✕</button>
        </div>
      </div>
    `).join('');

    list.querySelectorAll('.history-item').forEach(el => {
      el.addEventListener('click', (e) => {
        if (e.target.classList.contains('history-remove')) return;
        const url = el.dataset.url;
        if (typeof createNewTab === 'function') {
          createNewTab(url);
        }
        hideHistoryPanel();
      });
    });

    list.querySelectorAll('.history-remove').forEach(el => {
      el.addEventListener('click', async (e) => {
        e.stopPropagation();
        const url = el.dataset.url;
        if (window.electronAPI && window.electronAPI.removeHistoryItem) {
          await window.electronAPI.removeHistoryItem(url);
        }
        historyData = historyData.filter(h => h.url !== url);
        saveToLocalStorage(historyData);
        renderHistoryList();
      });
    });
  }

  async function showHistoryPanel() {
    const panel = buildHistoryPanel();
    const toggleBtn = panel.querySelector('#history-toggle-btn');
    const clearBtn = panel.querySelector('#history-clear-btn');
    const closeBtn = panel.querySelector('#history-close-btn');

    toggleBtn.onclick = async () => {
      if (window.electronAPI && window.electronAPI.toggleHistory) {
        const enabled = await window.electronAPI.toggleHistory();
        toggleBtn.textContent = enabled ? 'Disable' : 'Enable';
        toggleBtn.style.background = enabled ? '#47a3ff' : '#666';
        setHistoryEnabled(enabled);
      }
    };

    clearBtn.onclick = async () => {
      if (window.electronAPI && window.electronAPI.clearHistory) {
        await window.electronAPI.clearHistory();
      }
      historyData = [];
      saveToLocalStorage(historyData);
      renderHistoryList();
    };

    closeBtn.onclick = hideHistoryPanel;

    const localHistory = loadFromLocalStorage();
    if (window.electronAPI && window.electronAPI.getHistory) {
      const electronHistory = await window.electronAPI.getHistory();
      const merged = [...(Array.isArray(electronHistory) ? electronHistory : [])];
      for (const item of localHistory) {
        if (!merged.find(h => h.url === item.url)) {
          merged.push(item);
        }
      }
      historyData = merged.slice(0, 500);
      saveToLocalStorage(historyData);
    } else {
      historyData = localHistory;
    }
    if (window.electronAPI && window.electronAPI.isHistoryEnabled) {
      const enabled = await window.electronAPI.isHistoryEnabled();
      toggleBtn.textContent = enabled ? 'Disable' : 'Enable';
      toggleBtn.style.background = enabled ? '#47a3ff' : '#666';
      setHistoryEnabled(enabled);
    } else {
      const localEnabled = getHistoryEnabled();
      toggleBtn.textContent = localEnabled ? 'Disable' : 'Enable';
      toggleBtn.style.background = localEnabled ? '#47a3ff' : '#666';
    }

    renderHistoryList();
    panel.style.display = 'flex';
  }

  function hideHistoryPanel() {
    const panel = document.getElementById('history-panel');
    if (panel) panel.style.display = 'none';
  }

  if (window.electronAPI && window.electronAPI.onToggleHistory) {
    window.electronAPI.onToggleHistory(() => {
      const panel = document.getElementById('history-panel');
      if (panel && panel.style.display !== 'none') {
        hideHistoryPanel();
      } else {
        showHistoryPanel();
      }
    });
  }

  if (window.electronAPI && window.electronAPI.onHistoryUpdated) {
    window.electronAPI.onHistoryUpdated((event, data) => {
      console.log('History updated from electron:', data ? data.length : 0);
      historyData = data;
      saveToLocalStorage(data);
      const panel = document.getElementById('history-panel');
      if (panel && panel.style.display === 'flex') {
        renderHistoryList();
      }
      console.log('Saved to localStorage');
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideHistoryPanel();
    }
    if (e.ctrlKey && e.key === 'q') {
      e.preventDefault();
      const panel = document.getElementById('history-panel');
      if (panel && panel.style.display === 'flex') {
        hideHistoryPanel();
      } else {
        showHistoryPanel();
      }
    }
  });
  
  window.addEventListener('beforeunload', () => {
    saveToLocalStorage('browsingHistory', historyData);
  });
});