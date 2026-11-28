import { WorkerRpc } from './rpc.js';
import { ReaderPool } from './reader-pool.js';
import { CameraCapture } from './capture.js';
import { QrRenderer } from './render.js';
const $ = (id) => document.getElementById(id);
const control = new WorkerRpc('./worker.js', handleControlEvent);
const renderer = new QrRenderer($('qr-grid'));
let mode = 'send',
  file,
  sending = false,
  paused = false,
  generating = false;
let stream,
  capturing = false,
  tick = 0,
  matrices = [];
let started = 0,
  receiveStarted = 0,
  snapshot,
  cameraFrames = 0,
  cameraDropped = 0,
  decoded = 0;
let lastError = 0,
  wakeLock,
  initializing = false,
  initialized = false,
  running = false,
  lastReceivePhase = '';
let expanded = false,
  nativeFullscreen = false,
  lastNewSymbolAt = 0,
  lastQrAt = 0,
  cameraStarted = 0,
  lastRender = 0,
  lastRenderPhase = '';
let rateSamples = [],
  scanMetrics = { full_scans: 0, roi_scans: 0, pixels: 0 };
const isClear = () => $('security-mode').value === 'clear';
const captureProfiles = {
  balanced: { edge: 1280, fps: 30 },
  eco: { edge: 960, fps: 20 },
  dense: { edge: 1920, fps: 30 }
};
const captureCanvas = document.createElement('canvas');
const captureContext = captureCanvas.getContext('2d', { willReadFrequently: true });
let readers = null,
  decodeGeneration = 0,
  pendingControlBytes = 0;
const readerStats = new Map();
const measurements = {};
let buildInfo = null;
function sample(name, value) {
  measurements[name] = (measurements[name] || 0) + value;
}
const cameraCapture = new CameraCapture($('video'), null, {
  profile: () => captureProfiles[$('capture-quality').value],
  canSubmit: () =>
    pendingControlBytes < 1024 * 1024 &&
    (snapshot?.storage?.pending_bytes || 0) < 4 * 1024 * 1024 - 65536,
  onSample: (name, value) => {
    sample(name, value);
    if (name === 'camera_frame') cameraFrames++;
    if (name === 'busy_drop') cameraDropped++;
  },
  onResult: (result) => {
    handleScan(result).catch(cameraError);
  },
  onError: cameraError
});
function cameraError(error) {
  stopCamera();
  releaseReaders();
  status(error.message, true);
}
function ensureReaders() {
  if (!readers) {
    readerStats.clear();
    readers = new ReaderPool(Number($('reader-count').value), (event) =>
      cameraError(new Error(event.error))
    );
    cameraCapture.pool = readers;
  }
  return readers;
}
function invalidateReaders() {
  decodeGeneration++;
  readers?.invalidate();
  rpc('generation', { generation: decodeGeneration }).catch((error) => status(error.message, true));
}
function releaseReaders() {
  readers?.close();
  readers = null;
  cameraCapture.pool = null;
}
const bytes = (n) =>
  n >= 1048576 ? `${(n / 1048576).toFixed(2)} MiB` : `${(n / 1024).toFixed(1)} KiB`;
const elapsed = (t) => {
  const s = Math.max(0, Math.floor((performance.now() - t) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}
function rpc(type, args = {}, transfer = []) {
  return control.call(type, args, transfer);
}
function handleControlEvent(data) {
  if (data.event === 'storage-error') {
    if (data.snapshot) snapshot = data.snapshot;
    stopCamera();
    status(data.error, true);
    return;
  }
  if (data.event === 'progress' || data.event === 'storage-progress') {
    update(data.snapshot);
    return;
  }
  if (data.event === 'worker-error') {
    sending = false;
    cameraError(new Error(data.error));
    setRunning(false);
  }
}
function bind(id, action, event = 'click') {
  $(id).addEventListener(event, async (e) => {
    try {
      await action(e);
    } catch (error) {
      status(error.message || String(error), true);
    }
  });
}
function setRunning(value) {
  running = value;
  for (const el of $('security').querySelectorAll('input,button,select')) el.disabled = value;
  $('key').disabled = value || isClear();
  $('generate').disabled = value || isClear();
  $('file').disabled = sending;
  $('preset').disabled = sending;
  $('compress').disabled = sending;
  $('tab-send').disabled = capturing || snapshot?.phase === 'RECEIVING';
  $('tab-receive').disabled = sending;
  $('self-test').disabled = value;
}
async function initialize() {
  if (initializing) throw new Error('準備中です。しばらくお待ちください。');
  initializing = true;
  try {
    invalidateReaders();
    await rpc('init', { key: $('key').value.trim(), clear: isClear() });
    for (const key of Object.keys(measurements)) delete measurements[key];
    readerStats.clear();
    scanMetrics = {};
    initialized = true;
    snapshot = null;
    receiveStarted = 0;
    lastReceivePhase = '';
    lastNewSymbolAt = 0;
    lastQrAt = 0;
    rateSamples = [];
    $('offer').hidden = true;
    $('result').hidden = true;
  } finally {
    initializing = false;
  }
}
async function keepAwake() {
  try {
    wakeLock = await navigator.wakeLock?.request('screen');
  } catch {
    /* Wake lock is optional. */
  }
}
async function releaseWakeLock() {
  try {
    await wakeLock?.release();
  } catch {
    /* Already released. */
  }
  wakeLock = null;
}
function chooseFile(f) {
  if (!f || sending) return;
  if (f.size > 64 * 1024 * 1024) throw new Error('最大ファイルサイズは64 MiBです。');
  file = f;
  $('file-name').textContent = f.name;
  $('file-info').textContent = `${bytes(f.size)} · ${f.type || 'application/octet-stream'}`;
  $('start-send').disabled = false;
}
function setMode(value) {
  if (running) throw new Error('転送またはカメラを停止してから切り替えてください。');
  mode = value;
  $('send-controls').hidden = value !== 'send';
  $('receive-controls').hidden = value !== 'receive';
  for (const role of ['send', 'receive']) {
    $(`tab-${role}`).classList.toggle('active', role === value);
    $(`tab-${role}`).setAttribute('aria-selected', String(role === value));
  }
  $('stage-label').textContent = value === 'send' ? 'TRANSMITTER' : 'RECEIVER';
  $('stage-title').textContent = value === 'send' ? '送信の準備' : 'カメラで受信';
  $('idle-title').textContent =
    value === 'send' ? 'ここにQRが表示されます' : '送信画面にカメラを向ける';
  $('idle-help').textContent =
    value === 'send'
      ? 'ファイルを選んで、送信を開始してください。'
      : 'キー入力なしで、カメラを起動して受信できます。';
  $('idle').hidden = false;
  $('qr-grid').hidden = true;
  $('video').hidden = true;
  $('stat1-label').textContent = value === 'send' ? '表示したQR' : '受信したシンボル';
  $('stat2-label').textContent = value === 'send' ? '転送サイズ' : '復元したブロック';
  $('stat3-label').textContent = value === 'send' ? '経過時間' : 'シンボル受信速度';
  for (const id of ['stat1', 'stat2', 'stat3']) $(id).textContent = '—';
  $('progress-label').textContent = '準備完了を待っています';
  $('progress-value').textContent = '';
  $('progress').value = 0;
  $('offer').hidden = true;
  $('result').hidden = true;
  renderFeedback();
  refreshSessions().catch((e) => status(e.message, true));
}
function drawMatrices() {
  const at = performance.now();
  renderer.draw(matrices);
  sample('render_ms', performance.now() - at);
}
let preparedTick = null,
  senderGeneration = 0,
  lastDisplayedAt = 0,
  displayHandle = null;
function scheduleDisplay() {
  if (displayHandle === null) displayHandle = requestAnimationFrame(displayLoop);
}
async function displayLoop() {
  displayHandle = null;
  if (!sending || paused || document.hidden) return;
  scheduleDisplay();
  if (++tick >= Number($('refreshes').value) && preparedTick) {
    tick = 0;
    matrices = preparedTick.matrices;
    update(preparedTick.snapshot);
    preparedTick = null;
    drawMatrices();
    sample('display_ticks', 1);
    sample('display_qrs', matrices.length);
    if (lastDisplayedAt) sample('display_interval_ms', performance.now() - lastDisplayedAt);
    lastDisplayedAt = performance.now();
  }
  if (!generating && !preparedTick) {
    generating = true;
    const generation = senderGeneration,
      at = performance.now();
    try {
      const result = await rpc('next', { now: performance.now(), count: Number($('codes').value) });
      if (sending && generation === senderGeneration) preparedTick = result;
      sample('qr_roundtrip_ms', performance.now() - at);
    } catch (error) {
      sending = false;
      setRunning(false);
      status(error.message, true);
    } finally {
      generating = false;
    }
  }
}
function update(s) {
  if (s.unique > (snapshot?.unique || 0)) {
    lastNewSymbolAt = performance.now();
    if (!receiveStarted) receiveStarted = lastNewSymbolAt;
  }
  snapshot = s;
  const now = performance.now();
  if (now - lastRender < 250 && s.phase === lastRenderPhase && s.phase !== 'VERIFIED') return;
  lastRender = now;
  lastRenderPhase = s.phase;
  if (mode === 'send') {
    $('stat1').textContent = s.sender_frames.toLocaleString();
    $('stat2').textContent = bytes(s.sender_wire);
    $('stat3').textContent = started ? elapsed(started) : '—';
    const percent = s.sender_source_total
      ? (100 * s.sender_source_shown) / s.sender_source_total
      : 0;
    $('progress').value = percent;
    $('progress-value').textContent = `${percent.toFixed(0)}%`;
    $('progress-label').textContent =
      `初回データの表示 ${s.sender_source_shown} / ${s.sender_source_total}（相手の受信率ではありません）`;
    $('detail').textContent =
      `OQTP/1 · 一方向 · ${s.sender_blocks} ブロック · ${s.sender_compressed ? 'gzip圧縮あり' : '圧縮なし'} · ${isClear() ? 'キー不要 / 暗号化・送信元認証なし' : 'PSK-AEAD / 暗号化'} `;
    renderFeedback();
    return;
  }
  if (s.phase === 'RECEIVING' && s.unique && !receiveStarted) receiveStarted = performance.now();
  $('stat1').textContent = `${s.unique.toLocaleString()} 個`;
  $('stat2').textContent = `${s.complete} / ${s.blocks}`;
  rateSamples.push({ at: now, unique: s.unique });
  while (rateSamples.length > 1 && rateSamples[1].at < now - 2000) rateSamples.shift();
  const first = rateSamples[0];
  const rate =
    ((s.unique - first.unique) * s.symbol_size) / 1024 / Math.max(0.25, (now - first.at) / 1000);
  $('stat3').textContent = `${rate.toFixed(1)} KiB/s`;
  const percent = s.collection_percent;
  $('progress').value = percent;
  $('progress-value').textContent = `${percent.toFixed(1)}%`;
  $('progress-label').textContent =
    s.phase === 'RECEIVING'
      ? `収集の目安 ${s.collected_symbols} / ${s.required_symbols} 個（追加データが必要な場合があります）`
      : {
          SCANNING: '信号を待っています',
          OFFERED: '受信の確認を待っています',
          PERSISTING: '検証完了・受信ストアへの保存中',
          VERIFIED: 'ファイル検証完了',
          ERROR: '検証エラー・停止中'
        }[s.phase];
  $('detail').textContent =
    `OQTP/1 · ${s.secure ? 'PSK-AEAD' : 'キー不要 / 未認証'} · メモリ受信 ${s.unique} 個 / 保存済み ${s.storage?.persisted_symbols || 0} 個${s.storage?.pending_bytes ? ` · 保存待ち ${bytes(s.storage.pending_bytes)}` : ''}`;
  $('offer').hidden = s.phase !== 'OFFERED';
  if (s.phase === 'OFFERED')
    $('offer-info').textContent =
      `元サイズ ${bytes(s.original)} / 転送 ${bytes(s.wire)} / ${s.blocks} ブロック / ${s.secure ? '認証・暗号化あり' : '未認証・暗号化なし'}。ファイル名は最終復号後に表示されます。`;
  if (s.phase === 'VERIFIED') {
    $('result').hidden = false;
    $('result-name').textContent = `${s.name} · ${bytes(s.original)}`;
    $('result-sha').textContent = s.sha;
    if (lastReceivePhase !== 'VERIFIED') {
      stopCamera();
      setRunning(false);
      $('stage-title').textContent = '受信完了';
      measurements.receive_completed_at = now;
      releaseReaders();
      closeExpanded().catch(() => {});
      status('SHA-256検証が完了しました。送信端末の表示を終了し、ファイルを保存してください。');
      refreshSessions().catch((e) => status(e.message, true));
    }
  }
  lastReceivePhase = s.phase;
  renderFeedback();
}
async function handleScan(result) {
  if (result.detected) lastQrAt = performance.now();
  if (result.metrics) {
    readerStats.set(result.reader_index || 0, {
      metrics: result.metrics,
      wasm_bytes: result.timings?.wasm_bytes || 0
    });
    scanMetrics = {};
    for (const reader of readerStats.values())
      for (const [name, value] of Object.entries(reader.metrics))
        scanMetrics[name] = (scanMetrics[name] || 0) + value;
  }
  decoded += result.detected || 0;
  if (result.timings)
    for (const [name, value] of Object.entries(result.timings))
      if (name !== 'wasm_bytes') sample(name, value);
  if (result.timings)
    measurements.decoder_wasm_bytes = [...readerStats.values()].reduce(
      (n, r) => n + r.wasm_bytes,
      0
    );
  if (!result.payloads.length) {
    if (snapshot) update(snapshot);
    return;
  }
  const generation = decodeGeneration,
    size = result.payloads.reduce((n, p) => n + p.byteLength, 0);
  if (pendingControlBytes + size > 1024 * 1024) {
    sample('control_backpressure', 1);
    return;
  }
  pendingControlBytes += size;
  try {
    const at = performance.now();
    const response = await rpc(
      'frames',
      { generation, payloads: result.payloads },
      result.payloads.map((p) => p.buffer)
    );
    sample('control_roundtrip_ms', performance.now() - at);
    if (generation !== decodeGeneration || response.stale) return;
    update(response.snapshot);
    if (response.errors.length && performance.now() - lastError > 1000) {
      status(
        response.errors[0].includes('AUTH_FAILED')
          ? '送受信の転送方法が一致していません。両方の設定を確認してください。'
          : `読めないフレームを破棄しました: ${response.errors[0]}`,
        true
      );
      lastError = performance.now();
    }
  } finally {
    pendingControlBytes -= size;
  }
}
function renderFeedback() {
  let title,
    help,
    state = 'idle';
  if (mode === 'send') {
    title = sending
      ? paused
        ? '送信を一時停止中'
        : `QRを表示中 · ${(snapshot?.sender_frames || 0).toLocaleString()} 枚`
      : 'ファイルを選ぶだけで送信できます';
    help = sending
      ? '相手の受信状況：未確認（一方向転送）。受信側に「受信完了」と出るまで表示を続けてください。'
      : '受信側は「受信する」からカメラを起動してください。';
    state = sending && !paused ? 'active' : 'idle';
  } else {
    const s = snapshot;
    if (s?.storage?.error) {
      title = '受信データの保存に失敗しました';
      help =
        '収集を停止しています。空き容量と診断情報を確認してください。未保存分はこの画面のメモリ内に保持しています。';
      state = 'error';
    } else if (s?.phase === 'PERSISTING') {
      title = '検証OK · 受信データを保存中';
      help = '保存完了後にファイルをダウンロードできます。';
      state = 'active';
    } else if (s?.phase === 'VERIFIED') {
      title = '受信完了 · ファイルの検証OK';
      help = '送信側の表示を終了できます。「ファイルを保存」を押してください。';
      state = 'success';
    } else if (s?.phase === 'ERROR') {
      title = '受信を停止しました';
      help = 'エラー内容を確認してください。保存済みデータは保持しています。';
      state = 'error';
    } else if (s?.phase === 'OFFERED') {
      title = '送信画面を検出しました';
      help = '下の「この転送を受信」を押すとデータの収集を開始します。';
      state = 'detected';
    } else if (s?.phase === 'RECEIVING') {
      const waiting = capturing && performance.now() - (lastNewSymbolAt || cameraStarted) > 3000;
      title = !capturing
        ? '受信を一時停止中'
        : waiting
          ? '新しいデータを待っています'
          : `受信中 · ${s.collection_percent.toFixed(1)}% 収集`;
      help = !capturing
        ? '「カメラを起動」で続きを受信できます。'
        : waiting
          ? `受信済み ${s.unique} 個を保持しています。QR全体を収め、距離や角度を調整してください。`
          : `受信データ ${s.unique} 個 · 復元済み ${s.complete}/${s.blocks} ブロック。0ブロックでも収集は進んでいます。`;
      state = waiting || !capturing ? 'waiting' : 'active';
    } else if (capturing) {
      title = lastQrAt
        ? 'QRを検出 · 転送情報を探しています'
        : 'カメラ起動中 · QRはまだ読めていません';
      help = `カメラ ${cameraFrames} フレーム / QR検出 ${decoded} 個。送信画面の白い余白まで収め、端末を静止させてください。`;
      state = lastQrAt ? 'detected' : 'waiting';
    } else {
      title = 'カメラを起動すると受信できます';
      help = 'キー不要モードなら入力は不要です。送信側のQRを撮影してください。';
    }
  }
  if ($('feedback-title').textContent !== title) $('feedback-title').textContent = title;
  $('feedback-help').textContent = help;
  $('transfer-feedback').dataset.state = state;
  $('fullscreen-message').textContent =
    `${title}${mode === 'send' ? ' / 相手の受信完了は未確認' : ''}`;
  $('fullscreen-accept').hidden = !expanded || snapshot?.phase !== 'OFFERED';
  $('fullscreen-pause').hidden = !sending;
  $('fullscreen-pause').textContent = paused ? '再開する' : '一時停止';
}
function setExpanded(value) {
  expanded = value;
  $('stage').classList.toggle('expanded', value);
  document.body.classList.toggle('stage-expanded', value);
  $('fullscreen-controls').hidden = !value;
  $('fullscreen-hud').hidden = !value;
  $('fullscreen').textContent = value ? '全画面を閉じる ×' : '全画面 ⛶';
  if (value) $('exit-fullscreen').focus();
  else $('fullscreen').focus({ preventScroll: true });
  renderFeedback();
  requestAnimationFrame(() => {
    if (sending && matrices.length) drawMatrices();
  });
}
async function closeExpanded() {
  if (!expanded) return;
  if (document.fullscreenElement) {
    try {
      await document.exitFullscreen();
    } catch {
      /* CSS expansion can still close. */
    }
  }
  nativeFullscreen = false;
  setExpanded(false);
}
async function openExpanded() {
  setExpanded(true);
  if (document.fullscreenEnabled && $('stage').requestFullscreen) {
    try {
      await $('stage').requestFullscreen();
      nativeFullscreen = true;
    } catch {
      /* iPhone and denied fullscreen requests use the in-page expansion. */
    }
  }
}
function stopCamera() {
  capturing = false;
  cameraCapture.stop();
  invalidateReaders();
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  $('video').srcObject = null;
  $('camera-overlay').hidden = true;
  $('start-camera').disabled = false;
  $('stop-camera').disabled = true;
  rpc('flush').catch((error) => status(error.message, true));
  releaseWakeLock();
  setRunning(snapshot?.phase === 'RECEIVING');
  renderFeedback();
}
async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia)
    throw new Error('カメラにはHTTPSまたはlocalhostでのアクセスが必要です。');
  if (!initialized || !['OFFERED', 'RECEIVING'].includes(snapshot?.phase)) await initialize();
  $('start-camera').disabled = true;
  try {
    const profile = captureProfiles[$('capture-quality').value];
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        ...($('camera').value
          ? { deviceId: { exact: $('camera').value } }
          : { facingMode: { ideal: 'environment' } }),
        width: { ideal: profile.edge },
        height: { ideal: Math.round((profile.edge * 9) / 16) },
        frameRate: { ideal: profile.fps, max: profile.fps }
      }
    });
    const video = $('video');
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.hidden = false;
    $('idle').hidden = true;
    $('qr-grid').hidden = true;
    video.srcObject = stream;
    await video.play();
    capturing = true;
    $('camera-overlay').hidden = false;
    cameraStarted = performance.now();
    cameraFrames = 0;
    cameraDropped = 0;
    $('stop-camera').disabled = false;
    setRunning(true);
    $('stage-title').textContent = 'スキャン中';
    renderFeedback();
    const settings = stream.getVideoTracks()[0].getSettings();
    status(
      `カメラ起動: ${settings.width} × ${settings.height} / ${settings.frameRate?.toFixed(1) || '?'} fps。送信画面のQR全体を収めてください。`
    );
    const devices = await navigator.mediaDevices.enumerateDevices();
    const selected = $('camera').value;
    $('camera').replaceChildren(new Option('背面カメラ（自動）', ''));
    for (const device of devices.filter((d) => d.kind === 'videoinput'))
      $('camera').add(new Option(device.label || 'カメラ', device.deviceId));
    $('camera').value = selected;
    measurements.camera_actual = {
      width: settings.width,
      height: settings.height,
      frameRate: settings.frameRate,
      facingMode: settings.facingMode
    };
    ensureReaders();
    await keepAwake();
    cameraCapture.start();
  } catch (error) {
    stopCamera();
    throw new Error(`CAMERA_DENIED: ${error.message}`);
  }
}
async function refreshSessions() {
  const sessions = await rpc('sessions');
  $('sessions').replaceChildren();
  if (!sessions.length) $('sessions').add(new Option('保存されたデータはありません', ''));
  for (const session of sessions)
    $('sessions').add(new Option(`セッション ${session.slice(0, 12)}…`, session));
}
bind('tab-send', () => setMode('send'));
bind('tab-receive', () => setMode('receive'));
bind('generate', async () => {
  $('key').value = await rpc('key');
  initialized = false;
  status('共有キーを生成しました。別の手段で受信端末にも同じキーを設定してください。');
});
bind('copy', async () => {
  if (!$('key').value) throw new Error('共有キーが未入力です。');
  await navigator.clipboard.writeText($('key').value);
  status('共有キーをコピーしました。');
});
bind('reveal', () => {
  $('key').type = $('key').type === 'password' ? 'text' : 'password';
  $('reveal').setAttribute(
    'aria-label',
    $('key').type === 'password' ? '共有キーを表示' : '共有キーを隠す'
  );
});
bind(
  'security-mode',
  () => {
    $('clear-warning').hidden = !isClear();
    $('key-settings').hidden = isClear();
    setRunning(false);
    initialized = false;
  },
  'change'
);
bind(
  'key',
  () => {
    initialized = false;
  },
  'input'
);
bind('file', (e) => chooseFile(e.target.files[0]), 'change');
for (const type of ['dragenter', 'dragover'])
  $('drop-zone').addEventListener(type, (e) => {
    e.preventDefault();
    $('drop-zone').classList.add('dragover');
  });
for (const type of ['dragleave', 'drop'])
  $('drop-zone').addEventListener(type, (e) => {
    e.preventDefault();
    $('drop-zone').classList.remove('dragover');
    if (type === 'drop') {
      try {
        chooseFile(e.dataTransfer.files[0]);
      } catch (error) {
        status(error.message, true);
      }
    }
  });
bind('start-send', async () => {
  if (!file || sending) return;
  $('start-send').disabled = true;
  try {
    await initialize();
    status('転送データを準備しています…');
    const buffer = await file.arrayBuffer();
    const s = await rpc(
      'start',
      {
        bytes: buffer,
        name: file.name,
        mime: file.type,
        t: Number($('preset').value),
        compress: $('compress').checked
      },
      [buffer]
    );
    started = performance.now();
    senderGeneration++;
    preparedTick = null;
    lastDisplayedAt = 0;
    sending = true;
    paused = false;
    tick = 100;
    setRunning(true);
    update(s);
    scheduleDisplay();
    $('idle').hidden = true;
    $('qr-grid').hidden = false;
    $('pause-send').disabled = false;
    $('stop-send').disabled = false;
    $('stage-title').textContent = 'QRを送信中';
    status(
      '送信画面のQRを更新しています。相手の受信完了は、受信側の「受信完了」表示で確認してください。'
    );
    await keepAwake();
  } catch (error) {
    $('start-send').disabled = false;
    throw error;
  }
});
function togglePause() {
  paused = !paused;
  $('pause-send').textContent = paused ? '再開する' : '一時停止';
  $('stage-title').textContent = paused ? '送信を一時停止中' : 'QRを送信中';
  if (!paused) scheduleDisplay();
  renderFeedback();
}
bind('pause-send', togglePause);
bind('fullscreen-pause', togglePause);
bind('stop-send', async () => {
  sending = false;
  senderGeneration++;
  preparedTick = null;
  paused = false;
  setRunning(false);
  $('start-send').disabled = false;
  $('pause-send').disabled = true;
  $('stop-send').disabled = true;
  $('pause-send').textContent = '一時停止';
  $('qr-grid').hidden = true;
  $('idle').hidden = false;
  $('stage-title').textContent = '送信終了';
  renderFeedback();
  await closeExpanded();
  status('送信停止・受信完了は未確認です。受信側の検証結果を確認してください。');
  await releaseWakeLock();
});
bind(
  'preset',
  () => {
    $('refreshes').value = $('preset').value === '512' ? '3' : '2';
  },
  'change'
);
bind('fullscreen', () => (expanded ? closeExpanded() : openExpanded()));
bind('exit-fullscreen', closeExpanded);
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && nativeFullscreen) {
    nativeFullscreen = false;
    setExpanded(false);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && expanded) closeExpanded().catch(() => {});
});
new ResizeObserver(() => {
  if (sending && matrices.length) drawMatrices();
}).observe($('stage'));
bind('start-camera', startCamera);
bind('stop-camera', stopCamera);
bind(
  'camera',
  async () => {
    if (capturing) {
      stopCamera();
      await startCamera();
    }
  },
  'change'
);
bind(
  'capture-quality',
  async () => {
    if (capturing) {
      stopCamera();
      await startCamera();
    }
  },
  'change'
);
bind(
  'reader-count',
  async () => {
    if (sending) return;
    const resume = capturing;
    stopCamera();
    releaseReaders();
    if (resume) await startCamera();
  },
  'change'
);
async function acceptTransfer() {
  update(await rpc('accept'));
  lastNewSymbolAt = performance.now();
  setRunning(true);
  status('受信中です。データ数と収集率が増えていれば正常に読み取れています。');
}
bind('accept', acceptTransfer);
bind('fullscreen-accept', acceptTransfer);
bind('reject', async () => {
  update(await rpc('reject'));
});
bind(
  'image',
  async (e) => {
    const image = e.target.files[0];
    if (!image) return;
    if (!initialized) await initialize();
    const bitmap = await createImageBitmap(image);
    const ratio = Math.min(1, 3840 / bitmap.width, 2160 / bitmap.height);
    const width = Math.floor(bitmap.width * ratio),
      height = Math.floor(bitmap.height * ratio);
    captureCanvas.width = width;
    captureCanvas.height = height;
    captureContext.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const pixels = captureContext.getImageData(0, 0, width, height);
    const task = ensureReaders().tryRead(
      { rgba: pixels.data.buffer, width, height, full: true, now: performance.now() },
      [pixels.data.buffer]
    );
    if (!task) throw new Error('読み取り中です。もう一度画像を選択してください。');
    const result = await task;
    if (result) await handleScan(result);
    e.target.value = '';
  },
  'change'
);
bind('resume', async () => {
  const session = $('sessions').value;
  if (!session) throw new Error('保存されたセッションがありません。');
  stopCamera();
  await initialize();
  setRunning(true);
  status('保存されたフレームを検証して復元しています…');
  try {
    const s = await rpc('resume', { session });
    update(s);
    if (s.phase !== 'VERIFIED')
      status('受信データを復元しました。「カメラを起動」で続きを受信できます。');
  } catch (error) {
    setRunning(false);
    throw error;
  }
});
bind('delete-session', async () => {
  const session = $('sessions').value;
  if (!session) return;
  if (capturing || snapshot?.phase === 'RECEIVING')
    throw new Error('受信データの削除は受信を停止してから行ってください。');
  if (!confirm('この受信セッションの保存データを削除しますか？')) return;
  await rpc('delete', { session });
  await refreshSessions();
  status('保存データを削除しました。');
});
bind('end-receive', async () => {
  stopCamera();
  await rpc('flush');
  await rpc('reject');
  initialized = false;
  snapshot = null;
  lastReceivePhase = '';
  releaseReaders();
  setRunning(false);
  $('offer').hidden = true;
  $('result').hidden = true;
  $('stage-title').textContent = '受信を終了しました';
  await refreshSessions();
  status('受信を終了しました。保存データから再開できます。');
});
bind('download', async () => {
  const r = await rpc('result');
  const blob = new Blob([r.bytes], { type: 'application/octet-stream' });
  if (window.showSaveFilePicker) {
    const handle = await window.showSaveFilePicker({ suggestedName: r.snapshot.name });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    status('指定した保存先への書き込みが完了しました。');
  } else {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = r.snapshot.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    status('ダウンロードを開始しました。ブラウザの保存先を確認してください。');
  }
});
bind('self-test', async () => {
  $('self-test').disabled = true;
  try {
    if (!initialized) {
      if (!$('key').value && !isClear()) $('key').value = await rpc('key');
      await initialize();
    }
    status('WASMで転送試験中（65,537 bytes・暗号化・約33%フレーム欠落）…');
    const r = await rpc('self-test');
    status(
      `PASS: ${r.bytes.toLocaleString()} bytesを復元・SHA-256検証しました。送信 ${r.sent} QR / ${r.milliseconds} ms（合成データ試験、カメラ速度ではありません）。`
    );
  } finally {
    $('self-test').disabled = false;
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && sending)
    status('ページが非表示のためQR更新を停止しています。表示すると再開します。');
  if (!document.hidden && running) keepAwake();
  if (!document.hidden && sending) scheduleDisplay();
  if (capturing) {
    for (const track of stream?.getVideoTracks() || []) track.enabled = !document.hidden;
    if (document.hidden) {
      cameraCapture.stop();
      invalidateReaders();
    } else {
      ensureReaders();
      $('video')
        .play()
        .then(() => {
          if (capturing && !document.hidden) cameraCapture.start();
        })
        .catch(cameraError);
    }
  }
});
window.addEventListener('beforeunload', (e) => {
  if (running) {
    e.preventDefault();
    e.returnValue = '';
  }
});
window.addEventListener('pagehide', () => {
  cameraCapture.stop();
  releaseReaders();
  stream?.getTracks().forEach((t) => t.stop());
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted && capturing) {
    stopCamera();
    status('ページへ戻りました。「カメラを起動」で続きを受信できます。');
  }
});
function diagnosticReport() {
  // No key, filename, payload, SID, or camera image is included.
  return {
    schema_version: 1,
    build: buildInfo,
    environment: {
      user_agent: navigator.userAgent,
      memory: performance.memory?.usedJSHeapSize ?? null
    },
    parameters: {
      preset: Number($('preset').value),
      codes: Number($('codes').value),
      refreshes: Number($('refreshes').value),
      capture: $('capture-quality').value,
      readers: Number($('reader-count').value)
    },
    timestamps: {
      origin: performance.timeOrigin,
      camera_started: cameraStarted,
      first_symbol: receiveStarted,
      verified: measurements.receive_completed_at || null
    },
    counters: measurements,
    scanner: scanMetrics,
    transfer: snapshot
      ? {
          phase: snapshot.phase,
          original: snapshot.original,
          wire: snapshot.wire,
          unique: snapshot.unique,
          duplicates: snapshot.duplicates,
          required: snapshot.required_symbols,
          block_symbols: snapshot.block_symbols,
          ignored: snapshot.ignored_frames,
          fec_ms: snapshot.fec_ms,
          object_ms: snapshot.object_ms,
          storage: snapshot.storage,
          diagnostics: snapshot.diagnostics
        }
      : null,
    queue: { control_requests: control.calls.size, payload_bytes: pendingControlBytes }
  };
}
bind('export-diagnostics', () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(diagnosticReport(), null, 2)], { type: 'application/json' })
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = 'oqtp-diagnostics.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});
setInterval(() => {
  if ($('diagnostics-panel').open && $('diagnostics-enabled').checked)
    $('diagnostics-output').textContent = JSON.stringify(diagnosticReport(), null, 2);
}, 1000);
async function boot() {
  try {
    const source = await fetch('./source.json').then((r) => {
      if (!r.ok) throw new Error('source metadata');
      return r.json();
    });
    buildInfo = source;
    $('build-version').textContent =
      `build ${source.revision.slice(0, 8)}${source.working_tree ? ' + working tree' : ''} / WASM ${source.wasm_sha256?.slice(0, 8) || 'unknown'}`;
    $('source-link').href = source.url;
    await rpc('ready');
    $('runtime').textContent = 'Rust / WASM ready';
    await refreshSessions();
    if ('serviceWorker' in navigator) {
      await navigator.serviceWorker.register('./sw.js');
      const registration = await navigator.serviceWorker.ready;
      if (registration.active)
        status(
          '準備完了。標準はキー不要です。ファイルを選ぶか、受信するカメラを起動してください。'
        );
    }
  } catch (error) {
    $('runtime').textContent = '初期化エラー';
    status(`エンジンを起動できません: ${error.message}`, true);
  }
}
setInterval(() => {
  if (snapshot) update(snapshot);
  else renderFeedback();
}, 500);
boot();
