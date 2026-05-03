// ============================================================
//  AgroPest Dashboard — app.js
//  Vanilla JS port of PestDashboard.jsx
//  Autonomous Pest Detection Robot — UNILAG CEG 2025/2026
//
//  CONFIGURE: set WS_URL to your Pi's WebSocket address.
//  Example: "ws://192.168.1.42:8765"
// ============================================================

const WS_URL = "ws://raspberrypi.local:8765";   // ← change to your Pi IP

// ── Class definitions (matches Phase 1/2/3) ───────────────────────────
const CLASSES = [
  { id: 0, short: "pest",    color: "#E53935", label: "Pest",    action: "SPRAY"  },
  { id: 1, short: "damage",  color: "#FB8C00", label: "Damage",  action: "ALERT"  },
  { id: 2, short: "healthy", color: "#43A047", label: "Healthy", action: "IGNORE" },
];
const CLASS_MAP = Object.fromEntries(CLASSES.map(c => [c.id, c]));

// ── Helpers ───────────────────────────────────────────────────────────
const rand  = (a, b) => Math.random() * (b - a) + a;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const ts    = () => new Date().toLocaleTimeString("en-GB", { hour12: false });
const el    = id => document.getElementById(id);
const qs    = sel => document.querySelector(sel);

// ── App state ─────────────────────────────────────────────────────────
const state = {
  // connection
  wsStatus:  "connecting",  // connecting | live | demo
  ws:        null,
  retryTimer: null,

  // telemetry
  tel: {
    fps: 0, latency_ms: 0, battery_pct: 100, cpu_temp: 45,
    front_cm: 999, left_cm: 999, right_cm: 999,
    spray_count: 0, mode: "IDLE", uptime_sec: 0,
    frame_count: 0, ws_clients: 0,
  },
  telHistory: [],     // [{time, speed, inference}]
  fpsHistory: [],     // [{time, fps}]

  // detections
  dets:     [],       // current frame bboxes
  detLog:   [],       // rolling log
  sprayLog: [],       // spray events
  cDist:    CLASSES.map(c => ({ name: c.label, count: 0, color: c.color })),
  tDet:     0,
  tSpray:   0,

  // video
  frameB64: null,

  // UI
  tab:         "monitoring",
  conf:        0.60,
  confDamage:  0.55,
  pidKp:       2.0,
  pidKi:       0.10,
  pidKd:       0.50,
  baseSpd:     150,
  eStop:       false,
  sprayOn:     false,
  manualSpray: false,
  rState:      "IDLE",
  activeKeys:  {},
  moveStick:   { x: 0, y: 0, active: false },
  aimStick:    { x: 0, y: 0, active: false },

  sStart: Date.now(),
  demoTimer: null,
  uptimeTimer: null,
};

// ════════════════════════════════════════════════════════════
//  WEBSOCKET
// ════════════════════════════════════════════════════════════
function wsConnect() {
  updateWsUI("connecting");
  try {
    const ws = new WebSocket(WS_URL);
    state.ws = ws;

    ws.onopen = () => {
      clearTimeout(state.retryTimer);
      updateWsUI("live");
      stopDemo();
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "frame")      handleFrame(msg.data);
        if (msg.type === "detections") handleDetections(msg.data, msg.timestamp);
        if (msg.type === "telemetry")  handleTelemetry(msg.data);
      } catch {}
    };

    ws.onerror = () => {};

    ws.onclose = () => {
      updateWsUI("demo");
      startDemo();
      state.retryTimer = setTimeout(wsConnect, 5000);
    };

    // Fall back to demo if not connected in 3s
    setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        updateWsUI("demo");
        startDemo();
      }
    }, 3000);

  } catch {
    updateWsUI("demo");
    startDemo();
    state.retryTimer = setTimeout(wsConnect, 5000);
  }
}

function wsSend(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
  }
}

function updateWsUI(status) {
  state.wsStatus = status;
  const dot    = el("ws-dot");
  const label  = el("ws-label");
  const sub    = el("ws-sub");
  const hd     = el("hud-label");
  const hdDot  = el("hud-dot");
  const scWs   = el("sc-ws");
  const scWsSub = el("sc-ws-sub");

  const colors = { live: "#66BB6A", demo: "#FFA726", connecting: "#EF5350" };
  const labels = { live: "LIVE", demo: "DEMO", connecting: "CONNECTING" };

  const c = colors[status];
  dot.style.background   = c;
  label.style.color      = c;
  label.textContent      = labels[status];
  sub.textContent        = status === "demo" ? "— Pi unreachable" : "";
  dot.style.animation    = status === "live" ? "livePulse 1.5s infinite" : "none";

  // HUD
  if (hd) {
    hd.textContent = status === "live" ? "LIVE — CAM_01" : "DEMO — CAM_01";
    hdDot.style.background = status === "live" ? "#E53935" : "#FFA726";
  }

  // Demo banner
  const banner = el("demo-banner");
  if (banner) banner.style.display = status === "live" ? "none" : "block";

  // Analytics card
  if (scWs) {
    scWs.textContent = labels[status];
    scWs.style.color = status === "live" ? "#167737" : "#E65100";
  }
  if (scWsSub) scWsSub.textContent = status === "live" ? "Pi connected" : "Demo mode";

  // Dot labels
  const ok = status === "live" && !state.eStop;
  setDotColor("dot-pi",  ok ? "green" : "red");
  setDotColor("dot-esp", ok ? "green" : "red");
  setDotColor("dot-cam", (state.frameB64 !== null || status === "demo") ? "green" : "red");
}

function setDotColor(id, color) {
  const d = el(id);
  if (!d) return;
  d.className = "dot " + color;
}

// ════════════════════════════════════════════════════════════
//  MESSAGE HANDLERS
// ════════════════════════════════════════════════════════════
function handleFrame(b64) {
  state.frameB64 = b64;
  const img = el("live-img");
  if (!img) return;
  img.src = "data:image/jpeg;base64," + b64;
  img.style.display = "block";
  el("demo-boxes").style.display = "none";
  el("demo-banner").style.display = "none";
  setDotColor("dot-cam", "green");
}

function handleDetections(detArray, timestamp) {
  if (!Array.isArray(detArray)) return;

  const mapped = detArray.map((d, i) => ({
    id:         "DET-" + String(state.tDet + i + 1).padStart(4, "0"),
    timestamp:  ts(),
    class_id:   d.class_id,
    short:      d.class_name,
    confidence: d.confidence,
    bbox:       { x: d.bbox[0], y: d.bbox[1],
                  w: d.bbox[2] - d.bbox[0], h: d.bbox[3] - d.bbox[1] },
    action:     d.action || "IGNORE",
  }));

  state.dets   = mapped.slice(-10);
  state.detLog = [...state.detLog.slice(-100), ...mapped];
  state.tDet  += mapped.length;

  mapped.forEach(d => {
    const idx = state.cDist.findIndex(c => c.name.toLowerCase() === d.short.toLowerCase());
    if (idx >= 0) state.cDist[idx].count++;
  });

  // Spray events
  const sprays = mapped.filter(d => d.action === "SPRAY");
  if (sprays.length > 0) {
    state.tSpray += sprays.length;
    state.sprayLog = [...state.sprayLog.slice(-50), ...sprays.map(d => ({
      id: d.id, timestamp: d.timestamp, target: d.short,
      confidence: d.confidence, duration_ms: 800,
    }))];
    triggerSpray();
  }

  renderDetectionOverlay();
  renderDetLog();
  updateMetricsBar();
  renderAnalytics();
  updateClassChart();
}

function handleTelemetry(data) {
  Object.assign(state.tel, data);
  state.rState = data.mode || "IDLE";

  const tl = ts().slice(3, 8);
  state.telHistory = [...state.telHistory.slice(-40), {
    time: tl,
    speed: +((data.fps || 0) / 10).toFixed(1),
    inference: Math.round(data.latency_ms || 0),
  }];
  state.fpsHistory = [...state.fpsHistory.slice(-40), {
    time: tl, fps: +((data.fps || 0)).toFixed(1),
  }];

  updateTelemetryPanel();
  updateMetricsBar();
  updateFpsChart();
  renderAnalytics();
}

// ════════════════════════════════════════════════════════════
//  DEMO SIMULATION
// ════════════════════════════════════════════════════════════
function startDemo() {
  if (state.demoTimer) return;
  state.demoTimer = setInterval(() => {
    if (state.eStop) return;

    const infMs = rand(65, 140);
    const fps   = 1000 / infMs;
    handleTelemetry({
      fps, latency_ms: infMs,
      battery_pct: Math.max(10, 84 - (Date.now() - state.sStart) / 120000),
      cpu_temp:    rand(48, 68),
      front_cm:   rand(40, 300),
      left_cm:    rand(20, 80),
      right_cm:   rand(20, 80),
      spray_count: state.tSpray,
      mode: Math.random() > 0.88 ? "OBSTACLE"
              : Math.random() > 0.3 ? "AUTONOMOUS" : "MANUAL",
      uptime_sec: Math.floor((Date.now() - state.sStart) / 1000),
      frame_count: state.tDet,
      ws_clients: 0,
    });

    if (Math.random() > 0.35) {
      const cls   = CLASSES[Math.floor(Math.random() * CLASSES.length)];
      const conf2 = rand(0.3, 0.98);
      handleDetections([{
        class_id:   cls.id,
        class_name: cls.short,
        confidence: conf2,
        bbox: [rand(30, 400), rand(30, 200), rand(80, 500), rand(80, 280)],
        action: conf2 >= state.conf ? cls.action : "IGNORE",
      }], Date.now() / 1000);
    }
  }, 2000);
}

function stopDemo() {
  clearInterval(state.demoTimer);
  state.demoTimer = null;
}

// ════════════════════════════════════════════════════════════
//  UI RENDERING
// ════════════════════════════════════════════════════════════

// ── Metrics bar ───────────────────────────────────────────────────────
function updateMetricsBar() {
  const t = state.tel;
  el("m-dets").textContent   = state.tDet;
  el("m-sprays").textContent = state.tSpray;
  el("m-inf").textContent    = t.latency_ms ? t.latency_ms.toFixed(0) + "ms" : "--";
  el("m-fps").textContent    = t.fps ? t.fps.toFixed(1) : "--";

  const cpuEl = el("m-cpu");
  cpuEl.textContent  = t.cpu_temp ? t.cpu_temp.toFixed(0) + "°C" : "--";
  cpuEl.style.color  = t.cpu_temp > 70 ? "#C62828" : "";

  const batEl = el("m-bat");
  batEl.textContent = t.battery_pct ? t.battery_pct.toFixed(0) + "%" : "--";
  batEl.style.color = t.battery_pct < 30 ? "#C62828" : "";

  // State pill (metrics bar)
  setStatePill("state-pill", state.eStop ? "E-STOP" : state.rState);

  // Spray indicator
  const active = state.sprayOn || state.manualSpray;
  el("spray-dot").className    = "dot " + (active ? "green" : "grey");
  const ss = el("spray-status");
  ss.textContent = active ? "Spraying" : "Standby";
  ss.className   = "spray-status" + (active ? " active" : "");
}

// ── State pill helper ─────────────────────────────────────────────────
function setStatePill(id, stateStr) {
  const pill = el(id);
  if (!pill) return;
  const cls = {
    AUTONOMOUS: "autonomous", MANUAL: "manual",
    OBSTACLE: "obstacle", "E-STOP": "estop",
  }[stateStr] || "idle";
  pill.className   = "state-pill " + cls;
  pill.textContent = stateStr;
}

// ── Telemetry panel ───────────────────────────────────────────────────
function updateTelemetryPanel() {
  const t = state.tel;
  setStatePill("tel-mode-pill", state.eStop ? "E-STOP" : state.rState);

  const fpsEl = el("tel-fps");
  fpsEl.textContent = t.fps ? t.fps.toFixed(1) : "--";
  fpsEl.className   = "mono " + ((t.fps || 0) < 8 ? "red" : "green");

  el("tel-lat").textContent    = t.latency_ms ? t.latency_ms.toFixed(0) + "ms" : "--";
  el("tel-cpu").textContent    = t.cpu_temp   ? t.cpu_temp.toFixed(0) + "°C"  : "--";
  el("tel-cpu").style.color    = t.cpu_temp > 70 ? "#C62828" : "";
  el("tel-bat").textContent    = t.battery_pct ? t.battery_pct.toFixed(0) + "%" : "--";
  el("tel-bat").style.color    = t.battery_pct < 30 ? "#C62828" : "";
  el("tel-frames").textContent = t.frame_count || 0;
  el("tel-ws").textContent     = t.ws_clients  || 0;

  // Sonar bars
  const sensors = [
    ["front", t.front_cm, 40],
    ["left",  t.left_cm,  25],
    ["right", t.right_cm, 25],
  ];
  sensors.forEach(([id, val, warn]) => {
    const valEl = el("s-" + id);
    const barEl = el("sb-" + id);
    if (valEl) {
      valEl.textContent  = val ? val.toFixed(0) + "cm" : "--";
      valEl.style.color  = val < warn ? "#C62828" : "";
    }
    if (barEl) {
      barEl.style.width  = Math.min(100, (val || 0) / 300 * 100) + "%";
      barEl.className    = "sonar-fill " + (val < warn ? "red" : "green");
    }
  });

  // HUD fps
  const hudFps = el("hud-fps");
  if (hudFps) hudFps.textContent = `320×240 @ ${t.fps ? t.fps.toFixed(1) : "--"}fps`;
  const hudMs = el("hud-ms");
  if (hudMs) hudMs.textContent = t.latency_ms ? t.latency_ms.toFixed(0) + "ms" : "--";

  // Control tab mini info
  el("mi-front").textContent = t.front_cm  ? t.front_cm.toFixed(0)  + "cm" : "--";
  el("mi-left").textContent  = t.left_cm   ? t.left_cm.toFixed(0)   + "cm" : "--";
  el("mi-right").textContent = t.right_cm  ? t.right_cm.toFixed(0)  + "cm" : "--";
  el("mi-cpu").textContent   = t.cpu_temp  ? t.cpu_temp.toFixed(0)  + "°C" : "--";
  el("mi-cpu").style.color   = t.cpu_temp > 70 ? "#C62828" : "";
  el("mi-front").style.color = t.front_cm < 40 ? "#C62828" : "";
}

// ── Uptime counter ────────────────────────────────────────────────────
function startUptime() {
  state.uptimeTimer = setInterval(() => {
    const raw = state.tel.uptime_sec || Math.floor((Date.now() - state.sStart) / 1000);
    const h   = String(Math.floor(raw / 3600)).padStart(2, "0");
    const m   = String(Math.floor((raw % 3600) / 60)).padStart(2, "0");
    const s   = String(raw % 60).padStart(2, "0");
    const ut  = el("uptime");
    if (ut) ut.textContent = `${h}:${m}:${s}`;
    state.tel.uptime_sec++;
  }, 1000);
}

// ── Detection overlay (bounding boxes in demo mode) ───────────────────
function renderDetectionOverlay() {
  // Only draw boxes if no live frame
  if (state.frameB64) return;
  const container = el("demo-boxes");
  if (!container) return;

  // Ensure grid background
  const vpanel = el("video-panel");
  let grid = vpanel.querySelector(".demo-grid-svg");
  if (!grid) {
    grid = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    grid.setAttribute("width", "100%");
    grid.setAttribute("height", "100%");
    grid.classList.add("demo-grid-svg");
    grid.innerHTML = `<defs><pattern id="mg" width="60" height="60" patternUnits="userSpaceOnUse">
      <path d="M60 0L0 0 0 60" fill="none" stroke="#fff" stroke-width="0.5"/></pattern></defs>
      <rect width="100%" height="100%" fill="url(#mg)"/>`;
    vpanel.appendChild(grid);
  }

  container.innerHTML = "";
  state.dets.slice(-6).forEach((d) => {
    const cls    = CLASS_MAP[d.class_id] || CLASSES[0];
    const active = d.confidence >= state.conf;

    const box = document.createElement("div");
    box.className = "det-box";
    box.style.cssText = `
      left:${d.bbox.x}px; top:${d.bbox.y}px;
      width:${d.bbox.w}px; height:${d.bbox.h}px;
      border-color:${active ? cls.color : "#888"};
    `;

    const lbl = document.createElement("div");
    lbl.className = "det-box-label";
    lbl.style.background = active ? cls.color + "cc" : "#555c";
    lbl.innerHTML = `
      <span class="lbl-name">${cls.label}</span>
      <span class="lbl-conf">${(d.confidence * 100).toFixed(0)}%</span>
      ${active && d.action === "SPRAY" ? '<span class="lbl-act">SPRAY</span>' : ""}
    `;
    box.appendChild(lbl);

    if (active) {
      const fill = document.createElement("div");
      fill.className = "det-box-fill";
      fill.style.background = cls.color + "15";
      box.appendChild(fill);
    }
    container.appendChild(box);
  });
}

// ── Detection log ─────────────────────────────────────────────────────
function renderDetLog() {
  const logEl   = el("det-log");
  const emptyEl = el("det-empty");
  if (!logEl) return;

  const items  = state.detLog.slice(-30).reverse();
  if (items.length === 0) {
    emptyEl.style.display = "block";
    logEl.innerHTML = "";
    return;
  }
  emptyEl.style.display = "none";

  logEl.innerHTML = items.map(d => {
    const cls    = CLASS_MAP[d.class_id] || CLASSES[0];
    const active = d.confidence >= state.conf;
    const pct    = +(d.confidence * 100).toFixed(1);
    const thresh = +(state.conf * 100);

    return `
      <div class="det-row">
        <span class="dr-ts mono">${d.timestamp}</span>
        <div class="dr-dot" style="background:${cls.color}"></div>
        <span class="dr-name" style="color:${cls.color}">${cls.label}</span>
        <div class="conf-bar">
          <div class="conf-bar-thresh" style="left:${thresh}%"></div>
          <div class="conf-bar-fill" style="width:${pct}%;background:${active ? cls.color : "#E0E4E8"}"></div>
        </div>
        <span class="dr-conf mono" style="color:${active ? cls.color : "#8B95A1"}">${pct}%</span>
        ${active ? `<span class="dr-act" style="background:${cls.color}20;color:${cls.color}">${d.action}</span>` : ""}
      </div>`;
  }).join("");

  // Auto-scroll
  logEl.scrollTop = logEl.scrollHeight;

  // Update conf label
  const cl = el("conf-label-mon");
  if (cl) cl.textContent = `conf threshold: ${(state.conf * 100).toFixed(0)}%`;
}

// ── Spray flash ───────────────────────────────────────────────────────
function triggerSpray() {
  state.sprayOn = true;
  updateMetricsBar();

  const flash = el("spray-flash");
  if (flash) {
    flash.classList.remove("hidden");
    flash.style.animation = "none";
    void flash.offsetWidth; // reflow
    flash.style.animation = "sprayFlash .6s ease-out forwards";
    setTimeout(() => flash.classList.add("hidden"), 700);
  }
  setTimeout(() => { state.sprayOn = false; updateMetricsBar(); }, 800);
}

// ── Analytics ─────────────────────────────────────────────────────────
function renderAnalytics() {
  el("sc-dets").textContent   = state.tDet;
  el("sc-sprays").textContent = state.tSpray;
  const rate = state.tDet > 0 ? ((state.tSpray / state.tDet) * 100).toFixed(1) : "0";
  el("sc-rate").textContent  = rate + "%";
  const avgFps = state.fpsHistory.length > 0
    ? (state.fpsHistory.reduce((s, f) => s + f.fps, 0) / state.fpsHistory.length).toFixed(1)
    : "--";
  el("sc-fps").textContent = avgFps;

  const wsLabels = { live: "LIVE", demo: "DEMO", connecting: "CONN." };
  el("sc-ws").textContent = wsLabels[state.wsStatus] || "DEMO";

  const confPct = (state.conf * 100).toFixed(0);
  el("sc-sprays-sub").textContent = `conf ≥ ${confPct}%`;

  // Intervention log
  const tbody = el("int-log-body");
  const empty = el("int-empty");
  if (state.sprayLog.length === 0) {
    if (empty) empty.style.display = "";
    return;
  }
  if (empty) empty.style.display = "none";

  tbody.innerHTML = `<tr id="int-empty" style="display:none"></tr>` +
    state.sprayLog.slice(-12).reverse().map(s => `
      <tr>
        <td class="mono blue" style="font-size:10px">${s.id}</td>
        <td class="mono dim"  style="font-size:10px">${s.timestamp}</td>
        <td style="font-weight:500">${s.target}</td>
        <td class="mono green" style="font-weight:600;font-size:10px">${(s.confidence * 100).toFixed(1)}%</td>
        <td><span class="int-badge">SPRAYED</span></td>
      </tr>`).join("");
}

// ════════════════════════════════════════════════════════════
//  CHARTS (Chart.js)
// ════════════════════════════════════════════════════════════
let fpsSparkChart  = null;
let fpsChart2      = null;
let classChart     = null;

function initCharts() {
  // ── FPS sparkline (sidebar) ───────────────────────────────────────
  const ctx1 = el("fps-chart");
  if (ctx1) {
    fpsSparkChart = new Chart(ctx1, {
      type: "line",
      data: {
        labels: [],
        datasets: [{
          data: [],
          borderColor: "#1565C0",
          backgroundColor: "rgba(21,101,192,0.08)",
          borderWidth: 1.5,
          fill: true,
          tension: 0.4,
          pointRadius: 0,
        }],
      },
      options: {
        animation: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { display: false },
          y: { display: false, min: 0, max: 20 },
        },
        elements: { line: { borderCapStyle: "round" } },
      },
    });
  }

  // ── Class distribution bar chart (analytics) ─────────────────────
  const ctx2 = el("class-chart");
  if (ctx2) {
    classChart = new Chart(ctx2, {
      type: "bar",
      data: {
        labels: CLASSES.map(c => c.label),
        datasets: [{
          data: CLASSES.map(() => 0),
          backgroundColor: CLASSES.map(c => c.color),
          borderRadius: 4,
          barThickness: 40,
        }],
      },
      options: {
        animation: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: "#5F6B7A", font: { size: 10 } }, grid: { display: false } },
          y: { ticks: { color: "#A0A8B4", font: { size: 10 } }, grid: { color: "#F0F2F4" } },
        },
      },
    });
  }

  // ── FPS area chart (analytics) ────────────────────────────────────
  const ctx3 = el("fps-chart2");
  if (ctx3) {
    fpsChart2 = new Chart(ctx3, {
      type: "line",
      data: {
        labels: [],
        datasets: [{
          data: [],
          borderColor: "#1565C0",
          backgroundColor: "rgba(21,101,192,0.08)",
          borderWidth: 2,
          fill: true,
          tension: 0.4,
          pointRadius: 0,
        }],
      },
      options: {
        animation: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: "#A0A8B4", font: { size: 9 } }, grid: { color: "#F0F2F4" } },
          y: { min: 0, max: 20, ticks: { color: "#A0A8B4", font: { size: 9 } }, grid: { color: "#F0F2F4" } },
        },
      },
    });
  }
}

function updateFpsChart() {
  const hist = state.fpsHistory;
  const data = hist.map(f => f.fps);
  const labs = hist.map(f => f.time);

  // Spark (sidebar)
  if (fpsSparkChart) {
    fpsSparkChart.data.labels   = labs;
    fpsSparkChart.data.datasets[0].data = data;
    fpsSparkChart.update("none");
  }

  // Analytics area chart
  if (fpsChart2) {
    fpsChart2.data.labels   = labs;
    fpsChart2.data.datasets[0].data = data;
    fpsChart2.update("none");
  }

  // FPS avg text
  const avg = hist.length > 0
    ? (hist.reduce((s, f) => s + f.fps, 0) / hist.length).toFixed(1)
    : "--";
  const avgEl = el("fps-avg");
  if (avgEl) {
    avgEl.textContent = avg + " avg";
    avgEl.className   = "mono " + (parseFloat(avg) >= 10 ? "green" : "red");
  }
}

function updateClassChart() {
  if (!classChart) return;
  classChart.data.datasets[0].data = state.cDist.map(c => c.count);
  classChart.update("none");
}

// ════════════════════════════════════════════════════════════
//  JOYSTICK
// ════════════════════════════════════════════════════════════
function initJoystick(padId, knobId, lineId, stickKey, color) {
  const pad  = el(padId);
  const knob = el(knobId);
  const svg  = el(lineId);
  if (!pad || !knob || !svg) return;

  const SIZE  = parseInt(pad.style.width) || pad.offsetWidth || 155;
  const KS    = SIZE * 0.22;
  const RANGE = SIZE / 2 - KS;

  function getPos(e) {
    const rect = pad.getBoundingClientRect();
    const cx   = rect.left + rect.width  / 2;
    const cy   = rect.top  + rect.height / 2;
    const rad  = rect.width / 2.3;
    const px   = e.touches ? e.touches[0].clientX : e.clientX;
    const py   = e.touches ? e.touches[0].clientY : e.clientY;
    return {
      x: clamp((px - cx) / rad, -1, 1),
      y: clamp((py - cy) / rad, -1, 1),
    };
  }

  function setStick(x, y, active) {
    state[stickKey] = { x, y, active };

    const kx = 50 + (x * RANGE / SIZE) * 100 - (KS / SIZE) * 50;
    const ky = 50 + (y * RANGE / SIZE) * 100 - (KS / SIZE) * 50;
    knob.style.left = `calc(${kx}% )`;
    knob.style.top  = `calc(${ky}%)`;

    // Properly centre using pixels
    const cx = SIZE / 2, cy = SIZE / 2;
    knob.style.left = (cx + x * RANGE - KS / 2) + "px";
    knob.style.top  = (cy + y * RANGE - KS / 2) + "px";

    if (active) {
      knob.classList.add("active");
      pad.style.borderColor = color;
      pad.style.boxShadow   = `0 0 20px ${color}22, inset 0 0 30px rgba(0,0,0,.5)`;
      // Draw line
      svg.innerHTML = `<line x1="${cx}" y1="${cy}" x2="${cx + x*RANGE}" y2="${cy + y*RANGE}" stroke="${color}" stroke-width="1.5" opacity="0.4"/>`;
    } else {
      knob.classList.remove("active");
      pad.style.borderColor = "#333";
      pad.style.boxShadow   = "inset 0 0 20px rgba(0,0,0,.5)";
      // Animate back to centre
      knob.style.transition = "all .25s cubic-bezier(.34,1.56,.64,1)";
      knob.style.left = (cx - KS / 2) + "px";
      knob.style.top  = (cy - KS / 2) + "px";
      setTimeout(() => { knob.style.transition = ""; }, 300);
      svg.innerHTML = "";
    }
    updateCtrlModeBadge();
  }

  let dragging = false;

  pad.addEventListener("mousedown", e => {
    dragging = true;
    const p = getPos(e);
    setStick(p.x, p.y, true);
  });
  window.addEventListener("mousemove", e => {
    if (!dragging) return;
    const p = getPos(e);
    setStick(p.x, p.y, true);
  });
  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    setStick(0, 0, false);
  });

  pad.addEventListener("touchstart", e => {
    e.preventDefault();
    dragging = true;
    const p = getPos(e);
    setStick(p.x, p.y, true);
  }, { passive: false });
  pad.addEventListener("touchmove", e => {
    e.preventDefault();
    if (!dragging) return;
    const p = getPos(e);
    setStick(p.x, p.y, true);
  }, { passive: false });
  pad.addEventListener("touchend", () => {
    dragging = false;
    setStick(0, 0, false);
  });
}

// ════════════════════════════════════════════════════════════
//  KEYBOARD CONTROLS
// ════════════════════════════════════════════════════════════
function initKeyboard() {
  const VALID = ["w","a","s","d","q","e","arrowup","arrowdown",
                 "arrowleft","arrowright"," ","shift","x","r","1","2","3"];

  window.addEventListener("keydown", ev => {
    const k = ev.key.toLowerCase();
    if (!VALID.includes(k)) return;
    ev.preventDefault();
    state.activeKeys[k] = true;
    updateKeyHints();

    if (k === "x") toggleEStop();
    if (k === " ") startManualSpray();
    if (k === "1") setConf(0.50);
    if (k === "2") setConf(0.65);
    if (k === "3") setConf(0.85);
    if (k === "r") {
      state.rState = "AUTONOMOUS";
      wsSend({ type: "mode", data: "AUTONOMOUS" });
      updateMetricsBar();
      updateTelemetryPanel();
    }
    applyKeyboardStick();
  });

  window.addEventListener("keyup", ev => {
    const k = ev.key.toLowerCase();
    delete state.activeKeys[k];
    updateKeyHints();
    if (k === " ") stopManualSpray();
    applyKeyboardStick();
  });
}

function applyKeyboardStick() {
  const k = state.activeKeys;
  const boost = k["shift"] ? 1 : 0.6;
  let mx = 0, my = 0, ax = 0;
  if (k["w"] || k["arrowup"])    my = -boost;
  if (k["s"] || k["arrowdown"])  my =  boost;
  if (k["a"] || k["arrowleft"])  mx = -boost;
  if (k["d"] || k["arrowright"]) mx =  boost;
  if (k["q"]) ax = -0.7;
  if (k["e"]) ax =  0.7;

  if (!state.moveStick.active) {
    state.moveStick = { x: mx, y: my, active: false };
    updateJoystickVisual("joy-move", "joy-move-knob", "joy-move-line", state.moveStick, "#4FC3F7");
  }
  if (!state.aimStick.active) {
    state.aimStick = { x: ax, y: 0, active: false };
    updateJoystickVisual("joy-aim", "joy-aim-knob", "joy-aim-line", state.aimStick, "#FFA726");
  }
  updateCtrlModeBadge();
}

function updateJoystickVisual(padId, knobId, lineId, stick, color) {
  const pad  = el(padId);
  const knob = el(knobId);
  const svg  = el(lineId);
  if (!pad || !knob) return;
  const SIZE  = pad.offsetWidth || 155;
  const KS    = SIZE * 0.22;
  const RANGE = SIZE / 2 - KS;
  const cx = SIZE / 2, cy = SIZE / 2;
  knob.style.left = (cx + stick.x * RANGE - KS / 2) + "px";
  knob.style.top  = (cy + stick.y * RANGE - KS / 2) + "px";
  if (svg && (Math.abs(stick.x) > 0.08 || Math.abs(stick.y) > 0.08)) {
    svg.innerHTML = `<line x1="${cx}" y1="${cy}" x2="${cx + stick.x*RANGE}" y2="${cy + stick.y*RANGE}" stroke="${color}" stroke-width="1.5" opacity="0.4"/>`;
  } else if (svg) {
    svg.innerHTML = "";
  }
}

function updateKeyHints() {
  const k = state.activeKeys;
  const map = {
    "kb-w": "w", "kb-s": "s", "kb-a": "a", "kb-d": "d",
    "kb-q": "q", "kb-e": "e", "kb-spc": " ",
    "kb-shift": "shift", "kb-x": "x", "kb-r": "r",
    "kb-1": "1", "kb-2": "2", "kb-3": "3",
  };
  Object.entries(map).forEach(([id, key]) => {
    const hint = el(id);
    if (!hint) return;
    if (k[key]) hint.classList.add("pressed");
    else        hint.classList.remove("pressed");
  });
}

function updateCtrlModeBadge() {
  const badge = el("ctrl-mode-badge");
  if (!badge) return;
  const k = state.activeKeys;
  if (state.eStop) badge.textContent = "E-STOP";
  else if (state.moveStick.active || k["w"] || k["a"] || k["s"] || k["d"]) badge.textContent = "MANUAL";
  else badge.textContent = "AUTO";
}

// ── Conf slider update ────────────────────────────────────────────────
function setConf(v) {
  state.conf = v;
  const slEl = el("sl-conf");
  if (slEl) slEl.value = Math.round(v * 100);
  const valEl = el("conf-val");
  if (valEl) valEl.textContent = Math.round(v * 100) + "%";
  const lbl = el("conf-label-mon");
  if (lbl) lbl.textContent = `conf threshold: ${Math.round(v * 100)}%`;
  wsSend({ type: "config", data: { conf_pest: v, conf_damage: state.confDamage } });
}

// ── E-Stop ────────────────────────────────────────────────────────────
function toggleEStop() {
  state.eStop = !state.eStop;
  const btn = el("btn-estop");
  if (btn) btn.classList.toggle("active", state.eStop);
  const badge = el("estop-badge");
  if (badge) badge.classList.toggle("hidden", !state.eStop);
  if (state.eStop) wsSend({ type: "mode", data: "E-STOP" });
  updateWsUI(state.wsStatus);
  updateMetricsBar();
  updateTelemetryPanel();
  updateCtrlModeBadge();
}

// ── Manual spray ──────────────────────────────────────────────────────
function startManualSpray() {
  if (state.eStop) return;
  state.manualSpray = true;
  const btn = el("btn-spray");
  if (btn) btn.classList.add("active");
  wsSend({ type: "spray", data: "manual" });
  updateMetricsBar();
}

function stopManualSpray() {
  state.manualSpray = false;
  const btn = el("btn-spray");
  if (btn) btn.classList.remove("active");
  updateMetricsBar();
}

// ════════════════════════════════════════════════════════════
//  TAB SWITCHING
// ════════════════════════════════════════════════════════════
function initTabs() {
  document.querySelectorAll(".nav-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      document.querySelectorAll(".tab-pane").forEach(p => {
        p.classList.toggle("active", p.id === "tab-" + tab);
      });
      state.tab = tab;
      // Refresh charts when analytics tab becomes visible
      if (tab === "analytics") {
        setTimeout(() => {
          updateFpsChart();
          updateClassChart();
        }, 50);
      }
    });
  });
}

// ════════════════════════════════════════════════════════════
//  SLIDERS
// ════════════════════════════════════════════════════════════
function initSliders() {
  // Confidence pest
  const slConf = el("sl-conf");
  if (slConf) {
    slConf.addEventListener("input", e => {
      state.conf = parseFloat(e.target.value) / 100;
      el("conf-val").textContent = e.target.value + "%";
      wsSend({ type: "config", data: { conf_pest: state.conf } });
      const lbl = el("conf-label-mon");
      if (lbl) lbl.textContent = `conf threshold: ${e.target.value}%`;
    });
  }

  // Confidence damage
  const slDmg = el("sl-confdmg");
  if (slDmg) {
    slDmg.addEventListener("input", e => {
      state.confDamage = parseFloat(e.target.value) / 100;
      el("conf-dmg-val").textContent = e.target.value + "%";
      wsSend({ type: "config", data: { conf_damage: state.confDamage } });
    });
  }

  // PID Kp
  const slKp = el("sl-kp");
  if (slKp) slKp.addEventListener("input", e => {
    state.pidKp = parseFloat(e.target.value) / 10;
    el("pid-kp-val").textContent = state.pidKp.toFixed(1);
  });

  // PID Ki
  const slKi = el("sl-ki");
  if (slKi) slKi.addEventListener("input", e => {
    state.pidKi = parseFloat(e.target.value) / 100;
    el("pid-ki-val").textContent = state.pidKi.toFixed(2);
  });

  // PID Kd
  const slKd = el("sl-kd");
  if (slKd) slKd.addEventListener("input", e => {
    state.pidKd = parseFloat(e.target.value) / 100;
    el("pid-kd-val").textContent = state.pidKd.toFixed(2);
  });

  // Base speed
  const slSpd = el("sl-spd");
  if (slSpd) slSpd.addEventListener("input", e => {
    state.baseSpd = parseInt(e.target.value);
    el("spd-val").textContent = e.target.value;
  });
}

// ════════════════════════════════════════════════════════════
//  CONTROL BUTTONS
// ════════════════════════════════════════════════════════════
function initButtons() {
  const estopBtn = el("btn-estop");
  if (estopBtn) estopBtn.addEventListener("click", toggleEStop);

  const sprayBtn = el("btn-spray");
  if (sprayBtn) {
    sprayBtn.addEventListener("mousedown",  startManualSpray);
    sprayBtn.addEventListener("mouseup",    stopManualSpray);
    sprayBtn.addEventListener("touchstart", e => { e.preventDefault(); startManualSpray(); }, { passive: false });
    sprayBtn.addEventListener("touchend",   stopManualSpray);
  }
}

// ════════════════════════════════════════════════════════════
//  FOOTER WS URL
// ════════════════════════════════════════════════════════════
function initFooter() {
  const fw = el("footer-ws");
  if (fw) fw.textContent = WS_URL.replace("ws://", "ws://");
}

// ════════════════════════════════════════════════════════════
//  INIT
// ════════════════════════════════════════════════════════════
document.addEventListener("DOMContentLoaded", () => {
  initTabs();
  initSliders();
  initButtons();
  initCharts();
  initFooter();

  // Joysticks
  initJoystick("joy-move", "joy-move-knob", "joy-move-line",
               "moveStick", "#4FC3F7");
  initJoystick("joy-aim",  "joy-aim-knob",  "joy-aim-line",
               "aimStick",  "#FFA726");

  initKeyboard();
  startUptime();

  // Connect WebSocket (falls back to demo automatically)
  wsConnect();
});
