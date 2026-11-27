const $ = id => document.getElementById(id);
const worker = new Worker('./worker.js', { type: 'module' });
const calls = new Map();
let serial = 0, mode = 'send', file, sending = false, paused = false, generating = false;
let stream, capturing = false, scanBusy = false, cameraToken = 0, tick = 0, matrices = [];
let started = 0, receiveStarted = 0, snapshot, cameraFrames = 0, cameraDropped = 0, decoded = 0;
let lastError = 0, wakeLock, initializing = false, initialized = false, running = false, lastReceivePhase = '';
let expanded = false, nativeFullscreen = false, lastNewSymbolAt = 0, lastQrAt = 0, cameraStarted = 0, lastRender = 0, lastRenderPhase = '';
let rateSamples = [], scanMetrics = { full_scans: 0, roi_scans: 0, pixels: 0 }, lastCaptureAt = 0, nextScanDelay = 0;
const isClear = () => $('security-mode').value === 'clear';
const captureProfiles = { balanced: { edge: 1280, fps: 30 }, eco: { edge: 960, fps: 20 }, dense: { edge: 1920, fps: 30 } };
const captureCanvas = document.createElement('canvas');
const captureContext = captureCanvas.getContext('2d', { willReadFrequently: true });
const bytes = n => n >= 1048576 ? `${(n / 1048576).toFixed(2)} MiB` : `${(n / 1024).toFixed(1)} KiB`;
const elapsed = t => { const s = Math.max(0, Math.floor((performance.now() - t) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function status(message, error = false) { $('status').textContent = message; $('status').classList.toggle('error', error); }
function rpc(type, args = {}, transfer = []) {
  return new Promise((resolve, reject) => { const id = ++serial; calls.set(id, { resolve, reject }); worker.postMessage({ id, type, args }, transfer); });
}
worker.onmessage = ({ data }) => {
  if (data.event === 'storage-error') { stopCamera(); status(data.error, true); return; }
  if (data.event === 'progress') { update(data.snapshot); return; }
  const call = calls.get(data.id); if (!call) return;
  calls.delete(data.id); data.error ? call.reject(new Error(data.error)) : call.resolve(data.result);
};
worker.onerror = event => {
  sending = false; stopCamera(); setRunning(false);
  const error = new Error(`INTERNAL: Worker異常。ページを再読み込みして保存データから再開してください。${event.message || ''}`);
  for (const call of calls.values()) call.reject(error); calls.clear(); status(error.message, true);
};
function bind(id, action, event = 'click') {
  $(id).addEventListener(event, async e => { try { await action(e); } catch (error) { status(error.message || String(error), true); } });
}
function setRunning(value) {
  running = value;
  for (const el of $('security').querySelectorAll('input,button,select')) el.disabled = value;
  $('key').disabled = value || isClear();
  $('generate').disabled = value || isClear();
  $('file').disabled = sending; $('preset').disabled = sending; $('compress').disabled = sending;
  $('tab-send').disabled = capturing || snapshot?.phase === 'RECEIVING';
  $('tab-receive').disabled = sending;
  $('self-test').disabled = value;
}
async function initialize() {
  if (initializing) throw new Error('準備中です。しばらくお待ちください。');
  initializing = true;
  try {
    await rpc('init', { key: $('key').value.trim(), clear: isClear() });
    initialized = true; snapshot = null; receiveStarted = 0; lastReceivePhase = '';
    lastNewSymbolAt = 0; lastQrAt = 0; rateSamples = [];
    $('offer').hidden = true; $('result').hidden = true;
  } finally { initializing = false; }
}
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* Wake lock is optional. */ }
}
async function releaseWakeLock() { try { await wakeLock?.release(); } catch { /* Already released. */ } wakeLock = null; }
function chooseFile(f) {
  if (!f || sending) return;
  if (f.size > 64 * 1024 * 1024) throw new Error('最大ファイルサイズは64 MiBです。');
  file = f; $('file-name').textContent = f.name; $('file-info').textContent = `${bytes(f.size)} · ${f.type || 'application/octet-stream'}`;
  $('start-send').disabled = false;
}
function setMode(value) {
  if (running) throw new Error('転送またはカメラを停止してから切り替えてください。');
  mode = value; $('send-controls').hidden = value !== 'send'; $('receive-controls').hidden = value !== 'receive';
  for (const role of ['send', 'receive']) { $(`tab-${role}`).classList.toggle('active', role === value); $(`tab-${role}`).setAttribute('aria-selected', String(role === value)); }
  $('stage-label').textContent = value === 'send' ? 'TRANSMITTER' : 'RECEIVER';
  $('stage-title').textContent = value === 'send' ? '送信の準備' : 'カメラで受信';
  $('idle-title').textContent = value === 'send' ? 'ここにQRが表示されます' : '送信画面にカメラを向ける';
  $('idle-help').textContent = value === 'send' ? 'ファイルを選んで、送信を開始してください。' : 'キー入力なしで、カメラを起動して受信できます。';
  $('idle').hidden = false; $('qr-grid').hidden = true; $('video').hidden = true;
  $('stat1-label').textContent = value === 'send' ? '表示したQR' : '受信したシンボル';
  $('stat2-label').textContent = value === 'send' ? '転送サイズ' : '復元したブロック';
  $('stat3-label').textContent = value === 'send' ? '経過時間' : 'シンボル受信速度';
  for (const id of ['stat1', 'stat2', 'stat3']) $(id).textContent = '—';
  $('progress-label').textContent = '準備完了を待っています'; $('progress-value').textContent = ''; $('progress').value = 0;
  $('offer').hidden = true; $('result').hidden = true;
  renderFeedback();
  refreshSessions().catch(e => status(e.message, true));
}
function drawMatrices() {
  const grid = $('qr-grid'); grid.dataset.count = String(matrices.length);
  while (grid.childElementCount > matrices.length) grid.lastChild.remove();
  matrices.forEach((m, i) => {
    let canvas = grid.children[i];
    if (!canvas) { canvas = document.createElement('canvas'); canvas.className = 'qr'; canvas.setAttribute('aria-label', `転送QR ${i + 1}`); grid.append(canvas); }
    const rect = grid.getBoundingClientRect(); const columns = matrices.length === 1 ? 1 : 2; const rows = matrices.length === 4 ? 2 : 1;
    const available = Math.min(rect.width * devicePixelRatio / columns, rect.height * devicePixelRatio / rows);
    const scale = Math.max(1, Math.floor(available / (m.size + 8))); const size = (m.size + 8) * scale;
    if (canvas.width !== size) canvas.width = canvas.height = size;
    canvas.style.width = `${size / devicePixelRatio}px`; canvas.style.height = `${size / devicePixelRatio}px`;
    const ctx = canvas.getContext('2d'); ctx.imageSmoothingEnabled = false; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, size, size); ctx.fillStyle = '#000';
    for (let y = 0; y < m.size; y++) for (let x = 0; x < m.size; x++) if (m.modules[y * m.size + x]) ctx.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale);
    if (scale < 3) status('QRが小さすぎる場合は、全画面表示にするかQRの数を減らしてください。');
  });
}
async function displayLoop() {
  if (sending && !paused && !document.hidden && !generating && ++tick >= Number($('refreshes').value)) {
    tick = 0; generating = true;
    try {
      const result = await rpc('next', { now: performance.now(), count: Number($('codes').value) });
      if (sending && !paused) { matrices = result.matrices; drawMatrices(); update(result.snapshot); }
    } catch (error) { sending = false; setRunning(false); status(error.message, true); }
    finally { generating = false; }
  }
  requestAnimationFrame(displayLoop);
}
function update(s) {
  if (s.unique > (snapshot?.unique || 0)) { lastNewSymbolAt = performance.now(); if (!receiveStarted) receiveStarted = lastNewSymbolAt; }
  snapshot = s;
  const now = performance.now();
  if (now - lastRender < 250 && s.phase === lastRenderPhase && s.phase !== 'VERIFIED') return;
  lastRender = now; lastRenderPhase = s.phase;
  if (mode === 'send') {
    $('stat1').textContent = s.sender_frames.toLocaleString(); $('stat2').textContent = bytes(s.sender_wire); $('stat3').textContent = started ? elapsed(started) : '—';
    const percent = s.sender_source_total ? 100 * s.sender_source_shown / s.sender_source_total : 0;
    $('progress').value = percent; $('progress-value').textContent = `${percent.toFixed(0)}%`;
    $('progress-label').textContent = `初回データの表示 ${s.sender_source_shown} / ${s.sender_source_total}（相手の受信率ではありません）`;
    $('detail').textContent = `OQTP/1 · 一方向 · ${s.sender_blocks} ブロック · ${s.sender_compressed ? 'gzip圧縮あり' : '圧縮なし'} · ${isClear() ? 'キー不要 / 暗号化・送信元認証なし' : 'PSK-AEAD / 暗号化'} `;
    renderFeedback();
    return;
  }
  if (s.phase === 'RECEIVING' && s.unique && !receiveStarted) receiveStarted = performance.now();
  $('stat1').textContent = `${s.unique.toLocaleString()} 個`; $('stat2').textContent = `${s.complete} / ${s.blocks}`;
  rateSamples.push({ at: now, unique: s.unique });
  while (rateSamples.length > 1 && rateSamples[1].at < now - 2000) rateSamples.shift();
  const first = rateSamples[0];
  const rate = (s.unique - first.unique) * s.symbol_size / 1024 / Math.max(0.25, (now - first.at) / 1000);
  $('stat3').textContent = `${rate.toFixed(1)} KiB/s`;
  const percent = s.collection_percent;
  $('progress').value = percent; $('progress-value').textContent = `${percent.toFixed(1)}%`;
  $('progress-label').textContent = s.phase === 'RECEIVING' ? `収集の目安 ${s.collected_symbols} / ${s.required_symbols} 個（追加データが必要な場合があります）` : ({ SCANNING: '信号を待っています', OFFERED: '受信の確認を待っています', VERIFIED: 'ファイル検証完了', ERROR: '検証エラー・停止中' })[s.phase];
  $('detail').textContent = `OQTP/1 · ${s.secure ? 'PSK-AEAD' : 'キー不要 / 未認証'} · 重複 ${s.duplicates} · QR検出 ${decoded} · 全体走査 ${scanMetrics.full_scans} / 追跡走査 ${scanMetrics.roi_scans} · busy破棄 ${cameraDropped}`;
  $('offer').hidden = s.phase !== 'OFFERED';
  if (s.phase === 'OFFERED') $('offer-info').textContent = `元サイズ ${bytes(s.original)} / 転送 ${bytes(s.wire)} / ${s.blocks} ブロック / ${s.secure ? '認証・暗号化あり' : '未認証・暗号化なし'}。ファイル名は最終復号後に表示されます。`;
  if (s.phase === 'VERIFIED') {
    $('result').hidden = false; $('result-name').textContent = `${s.name} · ${bytes(s.original)}`; $('result-sha').textContent = s.sha;
    if (lastReceivePhase !== 'VERIFIED') {
      stopCamera(); setRunning(false); $('stage-title').textContent = '受信完了';
      closeExpanded().catch(() => {});
      status('SHA-256検証が完了しました。送信端末の表示を終了し、ファイルを保存してください。');
      refreshSessions().catch(e => status(e.message, true));
    }
  }
  lastReceivePhase = s.phase;
  renderFeedback();
}
function handleScan(result) {
  if (result.decoded) lastQrAt = performance.now();
  if (result.metrics) scanMetrics = result.metrics;
  nextScanDelay = result.next_scan_ms || 0;
  decoded += result.decoded; update(result.snapshot);
  if (result.errors.length && performance.now() - lastError > 1000) { status(result.errors[0].includes('AUTH_FAILED') ? '送受信の転送方法が一致していません。両方で「キー不要」を選ぶか、暗号化モードで同じキーを設定してください。' : `読めないフレームを破棄しました: ${result.errors[0]}`, true); lastError = performance.now(); }
}
function renderFeedback() {
  let title, help, state = 'idle';
  if (mode === 'send') {
    title = sending ? (paused ? '送信を一時停止中' : `QRを表示中 · ${(snapshot?.sender_frames || 0).toLocaleString()} 枚`) : 'ファイルを選ぶだけで送信できます';
    help = sending ? '相手の受信状況：未確認（一方向転送）。受信側に「受信完了」と出るまで表示を続けてください。' : '受信側は「受信する」からカメラを起動してください。';
    state = sending && !paused ? 'active' : 'idle';
  } else {
    const s = snapshot;
    if (s?.phase === 'VERIFIED') { title = '受信完了 · ファイルの検証OK'; help = '送信側の表示を終了できます。「ファイルを保存」を押してください。'; state = 'success'; }
    else if (s?.phase === 'ERROR') { title = '受信を停止しました'; help = 'エラー内容を確認してください。保存済みデータは保持しています。'; state = 'error'; }
    else if (s?.phase === 'OFFERED') { title = '送信画面を検出しました'; help = '下の「この転送を受信」を押すとデータの収集を開始します。'; state = 'detected'; }
    else if (s?.phase === 'RECEIVING') {
      const waiting = capturing && performance.now() - (lastNewSymbolAt || cameraStarted) > 3000;
      title = !capturing ? '受信を一時停止中' : waiting ? '新しいデータを待っています' : `受信中 · ${s.collection_percent.toFixed(1)}% 収集`;
      help = !capturing ? '「カメラを起動」で続きを受信できます。' : waiting ? `受信済み ${s.unique} 個を保持しています。QR全体を収め、距離や角度を調整してください。` : `受信データ ${s.unique} 個 · 復元済み ${s.complete}/${s.blocks} ブロック。0ブロックでも収集は進んでいます。`;
      state = waiting || !capturing ? 'waiting' : 'active';
    } else if (capturing) {
      title = lastQrAt ? 'QRを検出 · 転送情報を探しています' : 'カメラ起動中 · QRはまだ読めていません';
      help = `カメラ ${cameraFrames} フレーム / QR検出 ${decoded} 個。送信画面の白い余白まで収め、端末を静止させてください。`;
      state = lastQrAt ? 'detected' : 'waiting';
    } else { title = 'カメラを起動すると受信できます'; help = 'キー不要モードなら入力は不要です。送信側のQRを撮影してください。'; }
  }
  if ($('feedback-title').textContent !== title) $('feedback-title').textContent = title;
  $('feedback-help').textContent = help; $('transfer-feedback').dataset.state = state;
  $('fullscreen-message').textContent = `${title}${mode === 'send' ? ' / 相手の受信完了は未確認' : ''}`;
  $('fullscreen-accept').hidden = !expanded || snapshot?.phase !== 'OFFERED';
  $('fullscreen-pause').hidden = !sending;
  $('fullscreen-pause').textContent = paused ? '再開する' : '一時停止';
}
function setExpanded(value) {
  expanded = value; $('stage').classList.toggle('expanded', value); document.body.classList.toggle('stage-expanded', value);
  $('fullscreen-controls').hidden = !value; $('fullscreen-hud').hidden = !value;
  $('fullscreen').textContent = value ? '全画面を閉じる ×' : '全画面 ⛶';
  if (value) $('exit-fullscreen').focus(); else $('fullscreen').focus({ preventScroll: true });
  renderFeedback(); requestAnimationFrame(() => { if (sending && matrices.length) drawMatrices(); });
}
async function closeExpanded() {
  if (!expanded) return;
  if (document.fullscreenElement) { try { await document.exitFullscreen(); } catch { /* CSS expansion can still close. */ } }
  nativeFullscreen = false; setExpanded(false);
}
async function openExpanded() {
  setExpanded(true);
  if (document.fullscreenEnabled && $('stage').requestFullscreen) {
    try { await $('stage').requestFullscreen(); nativeFullscreen = true; }
    catch { /* iPhone and denied fullscreen requests use the in-page expansion. */ }
  }
}
function stopCamera() {
  capturing = false; cameraToken++; stream?.getTracks().forEach(t => t.stop()); stream = null;
  $('video').srcObject = null; $('camera-overlay').hidden = true; $('start-camera').disabled = false; $('stop-camera').disabled = true;
  rpc('flush').catch(() => {}); releaseWakeLock();
  setRunning(snapshot?.phase === 'RECEIVING');
  renderFeedback();
}
async function capture(token) {
  if (!capturing || token !== cameraToken) return;
  const video = $('video'); cameraFrames++;
  const profile = captureProfiles[$('capture-quality').value];
  if (document.hidden || performance.now() - lastCaptureAt < Math.max(1000 / profile.fps - 2, nextScanDelay)) { scheduleCapture(token); return; }
  if (scanBusy) cameraDropped++;
  else if (video.videoWidth) {
    scanBusy = true;
    try {
      lastCaptureAt = performance.now();
      const ratio = Math.min(1, profile.edge / Math.max(video.videoWidth, video.videoHeight));
      const width = Math.floor(video.videoWidth * ratio), height = Math.floor(video.videoHeight * ratio);
      if (captureCanvas.width !== width || captureCanvas.height !== height) { captureCanvas.width = width; captureCanvas.height = height; }
      captureContext.drawImage(video, 0, 0, width, height);
      const pixels = captureContext.getImageData(0, 0, width, height);
      // Schedule the next capture immediately: a busy scanner drops rather than queues frames.
      scheduleCapture(token);
      const result = await rpc('scan', { rgba: pixels.data.buffer, width, height }, [pixels.data.buffer]);
      if (capturing && token === cameraToken) handleScan(result);
    } catch (error) { stopCamera(); status(error.message, true); }
    finally { scanBusy = false; }
    return;
  }
  scheduleCapture(token);
}
function scheduleCapture(token) {
  if (!capturing || token !== cameraToken) return;
  if ($('video').requestVideoFrameCallback) $('video').requestVideoFrameCallback(() => capture(token));
  else requestAnimationFrame(() => capture(token));
}
async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('カメラにはHTTPSまたはlocalhostでのアクセスが必要です。');
  if (!initialized || !['OFFERED', 'RECEIVING'].includes(snapshot?.phase)) await initialize();
  $('start-camera').disabled = true;
  try {
    const profile = captureProfiles[$('capture-quality').value];
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...( $('camera').value ? { deviceId: { exact: $('camera').value } } : { facingMode: { ideal: 'environment' } }), width: { ideal: profile.edge }, height: { ideal: Math.round(profile.edge * 9 / 16) }, frameRate: { ideal: profile.fps, max: profile.fps } } });
    const video = $('video');
    video.muted = true; video.defaultMuted = true; video.playsInline = true;
    video.hidden = false; $('idle').hidden = true; $('qr-grid').hidden = true;
    video.srcObject = stream; await video.play(); capturing = true; const token = ++cameraToken;
    $('camera-overlay').hidden = false;
    cameraStarted = performance.now(); lastCaptureAt = 0; nextScanDelay = 0; cameraFrames = 0; cameraDropped = 0;
    $('stop-camera').disabled = false; setRunning(true); $('stage-title').textContent = 'スキャン中'; renderFeedback();
    const settings = stream.getVideoTracks()[0].getSettings(); status(`カメラ起動: ${settings.width} × ${settings.height} / ${settings.frameRate?.toFixed(1) || '?'} fps。送信画面のQR全体を収めてください。`);
    const devices = await navigator.mediaDevices.enumerateDevices(); const selected = $('camera').value;
    $('camera').replaceChildren(new Option('背面カメラ（自動）', ''));
    for (const device of devices.filter(d => d.kind === 'videoinput')) $('camera').add(new Option(device.label || 'カメラ', device.deviceId));
    $('camera').value = selected; await keepAwake(); scheduleCapture(token);
  } catch (error) { stopCamera(); throw new Error(`CAMERA_DENIED: ${error.message}`); }
}
async function refreshSessions() {
  const sessions = await rpc('sessions'); $('sessions').replaceChildren();
  if (!sessions.length) $('sessions').add(new Option('保存されたデータはありません', ''));
  for (const session of sessions) $('sessions').add(new Option(`セッション ${session.slice(0, 12)}…`, session));
}
bind('tab-send', () => setMode('send')); bind('tab-receive', () => setMode('receive'));
bind('generate', async () => { $('key').value = await rpc('key'); initialized = false; status('共有キーを生成しました。別の手段で受信端末にも同じキーを設定してください。'); });
bind('copy', async () => { if (!$('key').value) throw new Error('共有キーが未入力です。'); await navigator.clipboard.writeText($('key').value); status('共有キーをコピーしました。'); });
bind('reveal', () => { $('key').type = $('key').type === 'password' ? 'text' : 'password'; $('reveal').setAttribute('aria-label', $('key').type === 'password' ? '共有キーを表示' : '共有キーを隠す'); });
bind('security-mode', () => { $('clear-warning').hidden = !isClear(); $('key-settings').hidden = isClear(); setRunning(false); initialized = false; }, 'change');
bind('key', () => { initialized = false; }, 'input');
bind('file', e => chooseFile(e.target.files[0]), 'change');
for (const type of ['dragenter', 'dragover']) $('drop-zone').addEventListener(type, e => { e.preventDefault(); $('drop-zone').classList.add('dragover'); });
for (const type of ['dragleave', 'drop']) $('drop-zone').addEventListener(type, e => { e.preventDefault(); $('drop-zone').classList.remove('dragover'); if (type === 'drop') { try { chooseFile(e.dataTransfer.files[0]); } catch (error) { status(error.message, true); } } });
bind('start-send', async () => {
  if (!file || sending) return; $('start-send').disabled = true;
  try {
    await initialize(); status('転送データを準備しています…');
    const buffer = await file.arrayBuffer();
    const s = await rpc('start', { bytes: buffer, name: file.name, mime: file.type, t: Number($('preset').value), compress: $('compress').checked }, [buffer]);
    started = performance.now(); sending = true; paused = false; tick = 100; setRunning(true); update(s);
    $('idle').hidden = true; $('qr-grid').hidden = false; $('pause-send').disabled = false; $('stop-send').disabled = false;
    $('stage-title').textContent = 'QRを送信中';
    status('送信画面のQRを更新しています。相手の受信完了は、受信側の「受信完了」表示で確認してください。'); await keepAwake();
  } catch (error) { $('start-send').disabled = false; throw error; }
});
function togglePause() { paused = !paused; $('pause-send').textContent = paused ? '再開する' : '一時停止'; $('stage-title').textContent = paused ? '送信を一時停止中' : 'QRを送信中'; renderFeedback(); }
bind('pause-send', togglePause); bind('fullscreen-pause', togglePause);
bind('stop-send', async () => { sending = false; paused = false; setRunning(false); $('start-send').disabled = false; $('pause-send').disabled = true; $('stop-send').disabled = true; $('pause-send').textContent = '一時停止'; $('qr-grid').hidden = true; $('idle').hidden = false; $('stage-title').textContent = '送信終了'; renderFeedback(); await closeExpanded(); status('送信停止・受信完了は未確認です。受信側の検証結果を確認してください。'); await releaseWakeLock(); });
bind('preset', () => { $('refreshes').value = $('preset').value === '512' ? '3' : '2'; }, 'change');
bind('fullscreen', () => expanded ? closeExpanded() : openExpanded());
bind('exit-fullscreen', closeExpanded);
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && nativeFullscreen) { nativeFullscreen = false; setExpanded(false); } });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && expanded) closeExpanded().catch(() => {}); });
new ResizeObserver(() => { if (sending && matrices.length) drawMatrices(); }).observe($('stage'));
bind('start-camera', startCamera); bind('stop-camera', stopCamera);
bind('camera', async () => { if (capturing) { stopCamera(); await startCamera(); } }, 'change');
bind('capture-quality', async () => { if (capturing) { stopCamera(); await startCamera(); } }, 'change');
async function acceptTransfer() { update(await rpc('accept')); lastNewSymbolAt = performance.now(); setRunning(true); status('受信中です。データ数と収集率が増えていれば正常に読み取れています。'); }
bind('accept', acceptTransfer); bind('fullscreen-accept', acceptTransfer);
bind('reject', async () => { update(await rpc('reject')); });
bind('image', async e => {
  const image = e.target.files[0]; if (!image) return;
  if (!initialized) await initialize();
  const bitmap = await createImageBitmap(image); const ratio = Math.min(1, 3840 / bitmap.width, 2160 / bitmap.height);
  const width = Math.floor(bitmap.width * ratio), height = Math.floor(bitmap.height * ratio);
  captureCanvas.width = width; captureCanvas.height = height; captureContext.drawImage(bitmap, 0, 0, width, height); bitmap.close();
  const pixels = captureContext.getImageData(0, 0, width, height);
  handleScan(await rpc('scan', { rgba: pixels.data.buffer, width, height }, [pixels.data.buffer])); e.target.value = '';
}, 'change');
bind('resume', async () => {
  const session = $('sessions').value; if (!session) throw new Error('保存されたセッションがありません。');
  stopCamera(); await initialize(); setRunning(true); status('保存されたフレームを検証して復元しています…');
  try { const s = await rpc('resume', { session }); update(s); if (s.phase !== 'VERIFIED') status('受信データを復元しました。「カメラを起動」で続きを受信できます。'); }
  catch (error) { setRunning(false); throw error; }
});
bind('delete-session', async () => {
  const session = $('sessions').value; if (!session) return;
  if (capturing || snapshot?.phase === 'RECEIVING') throw new Error('受信データの削除は受信を停止してから行ってください。');
  if (!confirm('この受信セッションの保存データを削除しますか？')) return;
  await rpc('delete', { session }); await refreshSessions(); status('保存データを削除しました。');
});
bind('end-receive', async () => {
  stopCamera(); await rpc('flush'); await rpc('reject'); initialized = false; snapshot = null; lastReceivePhase = '';
  setRunning(false); $('offer').hidden = true; $('result').hidden = true; $('stage-title').textContent = '受信を終了しました';
  await refreshSessions(); status('受信を終了しました。保存データから再開できます。');
});
bind('download', async () => {
  const r = await rpc('result');
  const blob = new Blob([r.bytes], { type: 'application/octet-stream' });
  if (window.showSaveFilePicker) {
    const handle = await window.showSaveFilePicker({ suggestedName: r.snapshot.name });
    const writable = await handle.createWritable(); await writable.write(blob); await writable.close(); status('指定した保存先への書き込みが完了しました。');
  } else {
    const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = r.snapshot.name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 60_000);
    status('ダウンロードを開始しました。ブラウザの保存先を確認してください。');
  }
});
bind('self-test', async () => {
  $('self-test').disabled = true;
  try {
    if (!initialized) { if (!$('key').value && !isClear()) $('key').value = await rpc('key'); await initialize(); }
    status('WASMで転送試験中（65,537 bytes・暗号化・約33%フレーム欠落）…');
    const r = await rpc('self-test');
    status(`PASS: ${r.bytes.toLocaleString()} bytesを復元・SHA-256検証しました。送信 ${r.sent} QR / ${r.milliseconds} ms（合成データ試験、カメラ速度ではありません）。`);
  } finally { $('self-test').disabled = false; }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && sending) status('ページが非表示のためQR更新を停止しています。表示すると再開します。');
  if (!document.hidden && running) keepAwake();
});
window.addEventListener('beforeunload', e => { if (running) { e.preventDefault(); e.returnValue = ''; } });
async function boot() {
  try {
    const source = await fetch('./source.json').then(r => { if (!r.ok) throw new Error('source metadata'); return r.json(); });
    $('source-link').href = source.url;
    await rpc('ready'); $('runtime').textContent = 'Rust / WASM ready'; await refreshSessions();
    if ('serviceWorker' in navigator) {
      await navigator.serviceWorker.register('./sw.js');
      const registration = await navigator.serviceWorker.ready;
      if (registration.active) status('準備完了。標準はキー不要です。ファイルを選ぶか、受信するカメラを起動してください。');
    }
  } catch (error) { $('runtime').textContent = '初期化エラー'; status(`エンジンを起動できません: ${error.message}`, true); }
}
setInterval(() => { if (snapshot) update(snapshot); else renderFeedback(); }, 500);
requestAnimationFrame(displayLoop); boot();
