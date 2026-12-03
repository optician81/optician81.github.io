/* =========================================================================
   글라스온안경 · 실시간 3D 웹 AR 가상피팅
   MediaPipe FaceLandmarker (얼굴 추적) + Three.js (3D 안경 렌더링)
   ========================================================================= */
import * as THREE from 'three';

const $ = (id) => document.getElementById(id);

const els = {
  app: $('app'),
  stage: $('stage'),
  gl: $('gl'),
  video: $('video'),
  landing: $('landing'),
  loading: $('loading'),
  loadingText: $('loadingText'),
  loadingBar: $('loadingBar'),
  errorPanel: $('errorPanel'),
  errorTitle: $('errorTitle'),
  errorBody: $('errorBody'),
  dock: $('dock'),
  carousel: $('carousel'),
  modelChip: $('modelChip'),
  demoBadge: $('demoBadge'),
  hint: $('hint'),
  adjust: $('adjust'),
  btnAdjust: $('btnAdjust'),
  rangeY: $('rangeY'),
  rangeS: $('rangeS'),
  toast: $('toast'),
};

/* ------------------------------------------------------------------ 설정 */
const CFG = {
  wasmBase: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm',
  mpBundle: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs',
  modelUrl:
    'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
  fov: 63, // MediaPipe 얼굴 좌표계가 가정하는 수직 화각
  faceDist: 55, // 안경을 놓는 가상 거리(cm)
  bgDist: 100, // 카메라 영상 평면 거리
  pupilSpan: 6.4, // 모델 안에서 두 눈 중심 사이 거리(cm)
  smooth: 0.42,
  // 회전축 부호 보정 (실기기에서 반대로 보이면 여기만 뒤집으면 됨)
  sign: { yaw: 1, pitch: 1, roll: 1 },
};

const MODELS = [
  { id: 'combi', chip: 'GG-W403 C1 · 콤비 라운드' },
  { id: 'square', chip: '클래식 블랙 스퀘어' },
  { id: 'brow', chip: '골드 하금테 · 브로우라인' },
];

/* ------------------------------------------------------- 오류 수집(검증용) */
const ERRORS = [];
let dbgEl = null;

function refreshDebug() {
  if (dbgEl) {
    dbgEl.textContent =
      `phase=${state.phase} tracking=${state.tracking} ready=${pose.ready} ` +
      `scale=${pose.scale.toFixed(3)}\n` +
      (ERRORS.length ? ERRORS.join('\n') : 'no errors');
  }
}

function logError(kind, msg) {
  ERRORS.push(`${kind}: ${msg}`);
  console.error('[ar]', kind, msg);
  refreshDebug();
}

window.addEventListener('error', (e) => {
  logError('error', `${e.message || ''} @ ${String(e.filename || '').split('/').pop()}:${e.lineno}`);
});
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  logError('reject', (r && (r.stack || r.message)) || String(r));
});

/* ------------------------------------------------------------------ 상태 */
const state = {
  phase: 'idle', // idle | loading | live | demo | error
  model: 0,
  adjustY: 0,
  adjustS: 1,
  tracking: false,
  faceSeen: 0,
  lastSeen: 0,
};

let renderer = null;
let scene = null;
let camera = null;
let videoMesh = null;
let videoTexture = null;
let glassesRoot = null;
let models = [];
let rafId = 0;
let lastVideoTime = -1;
let videoAspect = 4 / 3;
let sourceEl = null;
let sourceIsVideo = false;

let landmarker = null;
let landmarkerPromise = null;
let stream = null;

const pose = {
  ready: false,
  quat: new THREE.Quaternion(),
  pos: new THREE.Vector3(),
  scale: 1,
};

/* ------------------------------------------------------------------ 공통 UI */
let toastTimer = 0;
function toast(msg, ms = 2200) {
  clearTimeout(toastTimer);
  els.toast.textContent = msg;
  els.toast.hidden = false;
  requestAnimationFrame(() => els.toast.classList.add('is-on'));
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('is-on');
    setTimeout(() => (els.toast.hidden = true), 260);
  }, ms);
}

function setPhase(phase) {
  state.phase = phase;
  refreshDebug();
  els.app.dataset.state = phase;
  els.landing.hidden = phase !== 'idle';
  els.loading.hidden = phase !== 'loading';
  els.errorPanel.hidden = phase !== 'error';
  els.dock.hidden = !(phase === 'live' || phase === 'demo');
  els.demoBadge.hidden = phase !== 'demo';
}

function showLoading(text, progress) {
  setPhase('loading');
  if (text) els.loadingText.textContent = text;
  if (typeof progress === 'number') els.loadingBar.style.width = progress + '%';
}

function showError(title, body) {
  setPhase('error');
  els.errorTitle.textContent = title;
  els.errorBody.textContent = body;
}

/* =========================================================================
   Three.js 씬
   ========================================================================= */
const M = {};
const OC_SPHERE = new THREE.SphereGeometry(1, 32, 24);

function initMaterials() {
  M.champagne = new THREE.MeshPhysicalMaterial({
    color: 0xd8c8a4, metalness: 1, roughness: 0.24, envMapIntensity: 1.4,
  });
  M.blackRim = new THREE.MeshPhysicalMaterial({
    color: 0x0b0b0d, metalness: 0.2, roughness: 0.42, clearcoat: 0.7, clearcoatRoughness: 0.35,
  });
  M.blackMetal = new THREE.MeshPhysicalMaterial({
    color: 0x0c0c0e, metalness: 0.92, roughness: 0.36, envMapIntensity: 1.15,
  });
  M.plastic = new THREE.MeshPhysicalMaterial({
    color: 0x111114, metalness: 0.0, roughness: 0.24, clearcoat: 1, clearcoatRoughness: 0.1,
    envMapIntensity: 1.0,
  });
  M.gold = new THREE.MeshPhysicalMaterial({
    color: 0xd8a94f, metalness: 1, roughness: 0.19, envMapIntensity: 1.45,
  });
  M.lens = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    metalness: 0,
    roughness: 0.03,
    transparent: true,
    opacity: 0.14,
    clearcoat: 1,
    clearcoatRoughness: 0.02,
    iridescence: 0.28,
    iridescenceIOR: 1.32,
    side: THREE.DoubleSide,
    depthWrite: false,
    envMapIntensity: 1.8,
  });
  M.pad = new THREE.MeshPhysicalMaterial({
    color: 0xeaf1ff, metalness: 0, roughness: 0.1, transparent: true, opacity: 0.22,
    clearcoat: 1, clearcoatRoughness: 0.05, side: THREE.DoubleSide, depthWrite: false,
  });
  // 머리 가림용 오클루더 (색은 안 그리고 깊이만 기록)
  M.occluderBack = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: true, side: THREE.BackSide });
  M.occluderFront = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: true, side: THREE.FrontSide });
}

/** 스튜디오 느낌의 환경맵 (금속 반사용) */
function studioEnvTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 256;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0, '#ffffff');
  g.addColorStop(0.32, '#e3e5ea');
  g.addColorStop(0.52, '#9a9ca4');
  g.addColorStop(0.72, '#4a4c53');
  g.addColorStop(1, '#16171b');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 512, 256);

  const blob = (x, y, rx, ry, a) => {
    const rg = ctx.createRadialGradient(x, y, 0, x, y, rx);
    rg.addColorStop(0, `rgba(255,255,255,${a})`);
    rg.addColorStop(0.55, `rgba(255,255,255,${a * 0.45})`);
    rg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(1, ry / rx);
    ctx.translate(-x, -y);
    ctx.fillStyle = rg;
    ctx.beginPath();
    ctx.arc(x, y, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };
  blob(110, 58, 95, 42, 1);
  blob(360, 66, 130, 46, 0.8);
  blob(250, 24, 80, 26, 1);
  blob(470, 120, 70, 60, 0.25);

  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function setupScene() {
  if (renderer) return;
  initMaterials();

  renderer = new THREE.WebGLRenderer({
    canvas: els.gl,
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.02;

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  camera = new THREE.PerspectiveCamera(CFG.fov, videoAspect, 1, 400);

  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromEquirectangular(studioEnvTexture()).texture;
  if ('environmentIntensity' in scene) scene.environmentIntensity = 1.0;

  scene.add(new THREE.HemisphereLight(0xffffff, 0x3b3d46, 0.6));
  const key = new THREE.DirectionalLight(0xffffff, 1.5);
  key.position.set(-4, 7, 9);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xbcd2ff, 0.85);
  rim.position.set(7, 3, -5);
  scene.add(rim);

  // 카메라 영상(배경)
  videoTexture = new THREE.Texture();
  videoTexture.colorSpace = THREE.SRGBColorSpace;
  videoTexture.minFilter = THREE.LinearFilter;
  videoTexture.magFilter = THREE.LinearFilter;
  videoTexture.generateMipmaps = false;
  const bgMat = new THREE.MeshBasicMaterial({
    map: videoTexture, depthTest: false, depthWrite: false, toneMapped: false,
  });
  videoMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), bgMat);
  videoMesh.position.z = -CFG.bgDist;
  videoMesh.renderOrder = -10;
  scene.add(videoMesh);

  glassesRoot = new THREE.Group();
  glassesRoot.visible = false;
  scene.add(glassesRoot);

  models = [makeCombiRound(), makeSquare(), makeBrowline()];
  models.forEach((m, i) => {
    m.visible = i === 0;
    glassesRoot.add(m);
  });

  resize();
}

function resize() {
  if (!renderer) return;
  const rect = els.stage.getBoundingClientRect();
  const maxW = Math.max(200, rect.width - 12);
  const maxH = Math.max(200, rect.height - 12);
  let w = maxW;
  let h = w / videoAspect;
  if (h > maxH) {
    h = maxH;
    w = h * videoAspect;
  }
  els.gl.style.width = `${Math.round(w)}px`;
  els.gl.style.height = `${Math.round(h)}px`;
  renderer.setSize(w, h, false);
  camera.aspect = videoAspect;
  camera.updateProjectionMatrix();

  const planeH = 2 * Math.tan(THREE.MathUtils.degToRad(CFG.fov / 2)) * CFG.bgDist;
  videoMesh.scale.set(planeH * videoAspect, planeH, 1);
}
window.addEventListener('resize', () => {
  resize();
  if (state.phase === 'demo') renderOnce();
});

/* =========================================================================
   지오메트리 도우미
   ========================================================================= */
/** 초타원(superellipse) 위 점 — p=2 원, p가 클수록 네모에 가깝다 */
function sePoint(angle, rx, ry, p) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const x = Math.sign(c) * Math.pow(Math.abs(c), 2 / p) * rx;
  const y = Math.sign(s) * Math.pow(Math.abs(s), 2 / p) * ry;
  return new THREE.Vector2(x, y);
}

function sePoints(rx, ry, p, n = 128, a0 = 0, a1 = Math.PI * 2, closed = true) {
  const pts = [];
  const count = closed ? n : n + 1;
  for (let i = 0; i < count; i++) pts.push(sePoint(a0 + ((a1 - a0) * i) / n, rx, ry, p));
  return pts;
}

function tubeFrom2D(points, radius, closed = true, tubular = 160, radial = 8) {
  const v3 = points.map((p) => new THREE.Vector3(p.x, p.y, 0));
  const curve = new THREE.CatmullRomCurve3(v3, closed, 'centripetal');
  return new THREE.TubeGeometry(curve, tubular, radius, radial, closed);
}

function tubeFrom3D(points, radius, tubular = 48, radial = 8) {
  const curve = new THREE.CatmullRomCurve3(points, false, 'catmullrom', 0.2);
  return new THREE.TubeGeometry(curve, tubular, radius, radial, false);
}

/** 납작한 사각 단면의 바로 된 다리: 곡선을 따라 도형을 밀어낸다 */
function barAlongPath(points, w, h, steps = 56) {
  const curve = new THREE.CatmullRomCurve3(points, false, 'catmullrom', 0.2);
  const hw = w / 2;
  const hh = h / 2;
  const r = Math.min(hw, hh) * 0.55;
  const s = new THREE.Shape();
  s.moveTo(-hw + r, -hh);
  s.lineTo(hw - r, -hh);
  s.quadraticCurveTo(hw, -hh, hw, -hh + r);
  s.lineTo(hw, hh - r);
  s.quadraticCurveTo(hw, hh, hw - r, hh);
  s.lineTo(-hw + r, hh);
  s.quadraticCurveTo(-hw, hh, -hw, hh - r);
  s.lineTo(-hw, -hh + r);
  s.quadraticCurveTo(-hw, -hh, -hw + r, -hh);
  return new THREE.ExtrudeGeometry(s, { steps, extrudePath: curve, bevelEnabled: false });
}

function extrudeRing(rxO, ryO, rxI, ryI, p, depth, bevel = 0.05) {
  const shape = new THREE.Shape(sePoints(rxO, ryO, p, 96));
  const hole = new THREE.Path(sePoints(rxI, ryI, p, 96).reverse());
  shape.holes.push(hole);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: depth - bevel * 2,
    bevelEnabled: bevel > 0,
    bevelSize: bevel,
    bevelThickness: bevel,
    bevelSegments: 2,
    curveSegments: 6,
  });
  geo.translate(0, 0, -(depth - bevel * 2) / 2);
  return geo;
}

/** 바깥/안쪽 윤곽 사이의 띠 (브로우라인 상단바) */
function extrudeBand(rxO, ryO, rxI, ryI, p, a0, a1, depth, bevel = 0.04) {
  const N = 72;
  const shape = new THREE.Shape();
  for (let i = 0; i <= N; i++) {
    const pt = sePoint(a0 + ((a1 - a0) * i) / N, rxO, ryO, p);
    if (i === 0) shape.moveTo(pt.x, pt.y);
    else shape.lineTo(pt.x, pt.y);
  }
  for (let i = N; i >= 0; i--) {
    const pt = sePoint(a0 + ((a1 - a0) * i) / N, rxI, ryI, p);
    shape.lineTo(pt.x, pt.y);
  }
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: depth - bevel * 2,
    bevelEnabled: bevel > 0,
    bevelSize: bevel,
    bevelThickness: bevel,
    bevelSegments: 2,
    curveSegments: 6,
  });
  geo.translate(0, 0, -(depth - bevel * 2) / 2);
  return geo;
}

/** 각 모델 공통: 머리 오클루더 */
function buildOccluders() {
  const g = new THREE.Group();
  const head = new THREE.Mesh(OC_SPHERE, M.occluderBack);
  head.scale.set(6.45, 10.5, 8.0);
  head.position.set(0, -1.4, -6.0);
  head.renderOrder = 0;
  g.add(head);

  const nose = new THREE.Mesh(OC_SPHERE, M.occluderFront);
  nose.scale.set(1.18, 2.0, 1.6);
  nose.position.set(0, -1.5, 0.15);
  nose.renderOrder = 0;
  g.add(nose);
  return g;
}

function finishModel(g) {
  g.traverse((o) => {
    if (o.isMesh && o.material !== M.occluderBack && o.material !== M.occluderFront) {
      o.renderOrder = 1;
    }
  });
  g.add(buildOccluders());
  return g;
}

/* ---------------------------------------------------------- 안경 1: 콤비 라운드 */
function makeCombiRound() {
  const g = new THREE.Group();
  const cx = 3.4;
  const rx = 2.35;
  const ry = 2.3;
  const p = 2.0;
  const outline = sePoints(rx, ry, p, 120);
  const lensShape = new THREE.Shape(outline);
  const lensGeo = new THREE.ShapeGeometry(lensShape, 12);

  for (const side of [-1, 1]) {
    // 검정 이너림
    const rim = new THREE.Mesh(tubeFrom2D(outline, 0.108, true, 150, 8), M.blackRim);
    rim.position.x = side * cx;
    g.add(rim);

    // 샴페인골드 외곽 림
    const edgeOutline = outline.map((v) => v.clone().multiplyScalar(1.032));
    const edge = new THREE.Mesh(tubeFrom2D(edgeOutline, 0.045, true, 150, 6), M.champagne);
    edge.position.set(side * cx, 0, -0.015);
    g.add(edge);

    // 위쪽이 더 두꺼운 검정 림
    const topPts = sePoints(rx, ry, p, 44, Math.PI * 0.13, Math.PI * 0.87, false);
    const top = new THREE.Mesh(tubeFrom2D(topPts, 0.152, false, 60, 7), M.blackRim);
    top.position.x = side * cx;
    g.add(top);

    // 렌즈
    const lens = new THREE.Mesh(lensGeo, M.lens);
    lens.position.set(side * cx, 0, -0.012);
    g.add(lens);

    // 힌지
    const hinge = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.2, 0.14), M.champagne);
    hinge.position.set(side * 5.46, 1.16, -0.02);
    hinge.rotation.z = side * -0.18;
    g.add(hinge);

    // 코받침 팔 + 패드
    const padArm = new THREE.Mesh(
      tubeFrom3D([
        new THREE.Vector3(side * 1.5, 0.62, 0.02),
        new THREE.Vector3(side * 1.34, 0.05, 0.26),
        new THREE.Vector3(side * 1.24, -0.5, 0.44),
      ], 0.028, 20, 6),
      M.champagne
    );
    g.add(padArm);
    const pad = new THREE.Mesh(OC_SPHERE, M.pad);
    pad.scale.set(0.24, 0.34, 0.09);
    pad.position.set(side * 1.14, -0.8, 0.46);
    pad.rotation.set(0.2, side * 0.35, side * 0.15);
    g.add(pad);

    // 다리 (얇은 검정 메탈)
    const temple = new THREE.Mesh(
      tubeFrom3D([
        new THREE.Vector3(side * 5.44, 1.15, -0.06),
        new THREE.Vector3(side * 6.15, 1.1, -1.7),
        new THREE.Vector3(side * 6.8, 1.0, -4.6),
        new THREE.Vector3(side * 6.98, 0.75, -7.9),
        new THREE.Vector3(side * 6.85, 0.25, -10.4),
        new THREE.Vector3(side * 6.35, -0.9, -12.0),
        new THREE.Vector3(side * 6.02, -1.9, -12.6),
      ], 0.082, 56, 7),
      M.blackMetal
    );
    g.add(temple);

    // 귀걸이 팁 (플라스틱 슬리브)
    const tip = new THREE.Mesh(
      tubeFrom3D([
        new THREE.Vector3(side * 6.7, 0.4, -10.9),
        new THREE.Vector3(side * 6.35, -0.9, -12.0),
        new THREE.Vector3(side * 6.0, -1.95, -12.62),
      ], 0.135, 24, 8),
      M.plastic
    );
    g.add(tip);
  }

  // 브릿지
  const bridge = new THREE.Mesh(
    tubeFrom3D([
      new THREE.Vector3(-1.46, 1.3, 0.0),
      new THREE.Vector3(-0.7, 1.55, 0.02),
      new THREE.Vector3(0, 1.62, 0.03),
      new THREE.Vector3(0.7, 1.55, 0.02),
      new THREE.Vector3(1.46, 1.3, 0.0),
    ], 0.055, 36, 8),
    M.champagne
  );
  g.add(bridge);

  return finishModel(g);
}

/* ---------------------------------------------------------- 안경 2: 블랙 스퀘어 */
function makeSquare() {
  const g = new THREE.Group();
  const cx = 3.45;
  const rx = 2.5;
  const ry = 2.18;
  const p = 3.4;

  const ringGeo = extrudeRing(rx, ry, rx - 0.34, ry - 0.34, p, 0.44, 0.05);
  const lensShape = new THREE.Shape(sePoints(rx - 0.26, ry - 0.26, p, 96));
  const lensGeo = new THREE.ShapeGeometry(lensShape, 10);

  for (const side of [-1, 1]) {
    const rim = new THREE.Mesh(ringGeo, M.plastic);
    rim.position.x = side * cx;
    g.add(rim);

    const lens = new THREE.Mesh(lensGeo, M.lens);
    lens.position.set(side * cx, 0, -0.02);
    g.add(lens);

    // 힌지 블록
    const hinge = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.3, 0.3), M.plastic);
    hinge.position.set(side * 5.9, 1.3, -0.2);
    g.add(hinge);

    // 다리 (두툼한 플라스틱)
    const tGeo = barAlongPath([
      new THREE.Vector3(side * 5.92, 1.3, -0.25),
      new THREE.Vector3(side * 6.5, 1.22, -2.4),
      new THREE.Vector3(side * 6.95, 1.05, -5.6),
      new THREE.Vector3(side * 6.95, 0.72, -8.6),
      new THREE.Vector3(side * 6.7, 0.1, -10.9),
      new THREE.Vector3(side * 6.25, -1.05, -12.3),
      new THREE.Vector3(side * 6.0, -2.0, -12.75),
    ], 0.44, 0.3);
    g.add(new THREE.Mesh(tGeo, M.plastic));
  }

  // 브릿지
  const bx = 1.06;
  const bridge = new THREE.Mesh(new THREE.BoxGeometry(bx * 2 + 0.5, 0.62, 0.42), M.plastic);
  bridge.position.set(0, 1.16, -0.02);
  g.add(bridge);

  return finishModel(g);
}

/* ---------------------------------------------------------- 안경 3: 골드 하금테 */
function makeBrowline() {
  const g = new THREE.Group();
  const cx = 3.42;
  const rx = 2.42;
  const ry = 2.2;
  const p = 2.7;

  const lensGeo = new THREE.ShapeGeometry(new THREE.Shape(sePoints(rx - 0.1, ry - 0.1, p, 96)), 10);
  const A0 = Math.PI * 0.12;
  const A1 = Math.PI * 0.88;
  const browGeo = extrudeBand(rx + 0.02, ry + 0.02, rx - 0.26, ry - 0.36, p, A0, A1, 0.42, 0.035);
  const browTrim = sePoints(rx + 0.02, ry + 0.02, p, 44, A0, A1, false);
  const lowerRim = sePoints(rx, ry, p, 56, A1 - Math.PI * 2, A0, false);

  for (const side of [-1, 1]) {
    const brow = new THREE.Mesh(browGeo, M.plastic);
    brow.position.x = side * cx;
    g.add(brow);

    const trim = new THREE.Mesh(tubeFrom2D(browTrim, 0.036, false, 60, 6), M.gold);
    trim.position.set(side * cx, 0, 0);
    g.add(trim);

    const rim = new THREE.Mesh(tubeFrom2D(lowerRim, 0.05, false, 70, 6), M.gold);
    rim.position.x = side * cx;
    g.add(rim);

    const lens = new THREE.Mesh(lensGeo, M.lens);
    lens.position.set(side * cx, 0, -0.02);
    g.add(lens);

    const hinge = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.16, 0.12), M.gold);
    hinge.position.set(side * 5.42, 1.1, -0.03);
    g.add(hinge);

    // 코받침 (골드 금속 프레임)
    const padArm = new THREE.Mesh(
      tubeFrom3D([
        new THREE.Vector3(side * 1.55, 0.42, 0.02),
        new THREE.Vector3(side * 1.38, -0.1, 0.24),
        new THREE.Vector3(side * 1.28, -0.62, 0.4),
      ], 0.026, 20, 6),
      M.gold
    );
    g.add(padArm);
    const pad = new THREE.Mesh(OC_SPHERE, M.pad);
    pad.scale.set(0.24, 0.34, 0.09);
    pad.position.set(side * 1.18, -0.78, 0.44);
    pad.rotation.set(0.2, side * 0.35, side * 0.15);
    g.add(pad);

    const temple = new THREE.Mesh(
      tubeFrom3D([
        new THREE.Vector3(side * 5.42, 1.08, -0.06),
        new THREE.Vector3(side * 6.15, 1.02, -1.9),
        new THREE.Vector3(side * 6.8, 0.92, -4.9),
        new THREE.Vector3(side * 6.98, 0.7, -8.1),
        new THREE.Vector3(side * 6.82, 0.2, -10.5),
        new THREE.Vector3(side * 6.3, -0.95, -12.0),
        new THREE.Vector3(side * 6.0, -1.95, -12.62),
      ], 0.075, 56, 7),
      M.gold
    );
    g.add(temple);

    const tip = new THREE.Mesh(
      tubeFrom3D([
        new THREE.Vector3(side * 6.75, 0.34, -10.95),
        new THREE.Vector3(side * 6.3, -0.95, -12.0),
        new THREE.Vector3(side * 5.98, -2.0, -12.64),
      ], 0.125, 24, 8),
      M.plastic
    );
    g.add(tip);
  }

  const bridge = new THREE.Mesh(
    tubeFrom3D([
      new THREE.Vector3(-1.3, 1.22, 0.02),
      new THREE.Vector3(-0.6, 1.4, 0.03),
      new THREE.Vector3(0, 1.45, 0.04),
      new THREE.Vector3(0.6, 1.4, 0.03),
      new THREE.Vector3(1.3, 1.22, 0.02),
    ], 0.05, 32, 8),
    M.gold
  );
  g.add(bridge);

  return finishModel(g);
}

/* =========================================================================
   얼굴 추적
   ========================================================================= */
const EYE_L = [362, 263, 386, 374]; // 화면 기준 오른쪽 눈
const EYE_R = [33, 133, 159, 145];

function centerOf(lm, idx) {
  let x = 0;
  let y = 0;
  for (const i of idx) {
    x += lm[i].x;
    y += lm[i].y;
  }
  return { x: x / idx.length, y: y / idx.length };
}

function applyResult(res) {
  const lm = res.faceLandmarks && res.faceLandmarks[0];
  const matRaw =
    res.facialTransformationMatrixes && res.facialTransformationMatrixes[0] &&
    res.facialTransformationMatrixes[0].data;

  if (!lm || !matRaw) {
    state.tracking = false;
    return;
  }

  const m = new THREE.Matrix4().fromArray(matRaw);
  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  m.decompose(p, q, s);
  if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w); // 스무딩용 반구 정렬

  const e = new THREE.Euler().setFromQuaternion(q, 'YXZ');
  e.x *= CFG.sign.pitch;
  e.y *= CFG.sign.yaw;
  e.z *= CFG.sign.roll;
  q.setFromEuler(e);

  // 눈 중심 → 안경 브릿지 위치
  const eyeL = centerOf(lm, EYE_L);
  const eyeR = centerOf(lm, EYE_R);
  const ax = (eyeL.x + eyeR.x) / 2;
  const ay = (eyeL.y + eyeR.y) / 2;

  const tanHalf = Math.tan(THREE.MathUtils.degToRad(CFG.fov / 2));
  const D = CFG.faceDist;
  const wx = (ax * 2 - 1) * tanHalf * D * camera.aspect;
  const wy = -(ay * 2 - 1) * tanHalf * D;

  // 눈 사이 거리로 안경 크기 자동 맞춤 (회전해도 비율 유지)
  const eyeVec = new THREE.Vector3(CFG.pupilSpan, 0, 0).applyQuaternion(q);
  const modelSpan = Math.max(Math.hypot(eyeVec.x, eyeVec.y), 0.5);
  const dxW = (eyeL.x - eyeR.x) * 2 * tanHalf * D * camera.aspect;
  const dyW = (eyeL.y - eyeR.y) * 2 * tanHalf * D;
  const targetSpan = Math.hypot(dxW, dyW);
  let scale = targetSpan / modelSpan;
  scale = THREE.MathUtils.clamp(scale, 0.6, 2.8);

  if (!pose.ready) {
    pose.quat.copy(q);
    pose.pos.set(wx, wy, -D);
    pose.scale = scale;
    pose.ready = true;
    glassesRoot.visible = true;
  } else {
    pose.quat.slerp(q, CFG.smooth);
    pose.pos.lerp(new THREE.Vector3(wx, wy, -D), CFG.smooth);
    pose.scale += (scale - pose.scale) * CFG.smooth;
  }

  applyFit();

  state.tracking = true;
  state.lastSeen = performance.now();
}

/** 현재 포즈 + 사용자 미세조절 값을 글라스 그룹에 반영 */
function applyFit() {
  if (!glassesRoot) return;
  glassesRoot.position.set(pose.pos.x, pose.pos.y + state.adjustY, pose.pos.z);
  glassesRoot.quaternion.copy(pose.quat);
  glassesRoot.scale.setScalar(pose.scale * state.adjustS);
}

function resetPose() {
  pose.ready = false;
  glassesRoot.visible = false;
}

/* =========================================================================
   렌더 루프
   ========================================================================= */
function renderOnce() {
  if (renderer) renderer.render(scene, camera);
}

function loop() {
  rafId = requestAnimationFrame(loop);
  if (!renderer) return;

  if (state.phase === 'live' && landmarker && sourceEl && sourceEl.readyState >= 2) {
    if (sourceEl.currentTime !== lastVideoTime) {
      lastVideoTime = sourceEl.currentTime;
      videoTexture.needsUpdate = true;
      const now = performance.now();
      const res = landmarker.detectForVideo(sourceEl, now);
      applyResult(res);
    }
  }

  // 얼굴을 잠깐 놓치면 안경 숨김
  if (state.phase === 'live' && glassesRoot.visible && performance.now() - state.lastSeen > 700) {
    glassesRoot.visible = false;
    pose.ready = false;
  }
  els.hint.hidden = !(state.phase === 'live' && !state.tracking && performance.now() - state.lastSeen > 900);

  renderOnce();
}

/* =========================================================================
   MediaPipe 로딩
   ========================================================================= */
async function ensureLandmarker() {
  if (landmarker) return landmarker;
  if (landmarkerPromise) return landmarkerPromise;

  landmarkerPromise = (async () => {
    showLoading('얼굴 추적 AI 불러오는 중…', 12);
    const { FaceLandmarker, FilesetResolver } = await import(CFG.mpBundle);
    showLoading('얼굴 추적 AI 준비 중…', 42);

    const fileset = await FilesetResolver.forVisionTasks(CFG.wasmBase);
    const build = (delegate) =>
      FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: CFG.modelUrl, delegate },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFacialTransformationMatrixes: true,
        outputFaceBlendshapes: false,
        minFaceDetectionConfidence: 0.4,
        minTrackingConfidence: 0.45,
      });

    try {
      landmarker = await build('GPU');
    } catch (err) {
      console.warn('[ar] GPU 추적 실패, CPU로 재시도', err);
      landmarker = await build('CPU');
    }
    showLoading('거의 다 됐어요…', 78);
    return landmarker;
  })().catch((err) => {
    landmarkerPromise = null;
    throw err;
  });

  return landmarkerPromise;
}

/* =========================================================================
   카메라 모드
   ========================================================================= */
const isPortrait = () => window.matchMedia('(orientation: portrait)').matches;

async function openCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('INSECURE');
  }
  const size = isPortrait()
    ? { width: { ideal: 720 }, height: { ideal: 1280 } }
    : { width: { ideal: 1280 }, height: { ideal: 720 } };
  const s = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: 'user', ...size },
  });
  return s;
}

function waitForVideoReady(video) {
  return new Promise((resolve) => {
    if (video.readyState >= 2) return resolve();
    const done = () => resolve();
    video.addEventListener('loadedmetadata', done, { once: true });
  });
}

async function startCamera() {
  setPhase('loading');
  showLoading('카메라를 준비하는 중…', 8);
  try {
    setupScene();
    const [s] = await Promise.all([openCamera(), ensureLandmarker()]);

    stream = s;
    els.video.srcObject = s;
    await els.video.play().catch(() => {});
    await waitForVideoReady(els.video);

    sourceEl = els.video;
    sourceIsVideo = true;
    videoAspect = els.video.videoWidth / els.video.videoHeight || 4 / 3;
    videoTexture.image = els.video;
    videoTexture.needsUpdate = true;

    if (landmarker) await landmarker.setOptions({ runningMode: 'VIDEO' });
    showLoading('얼굴을 찾는 중…', 96);
    lastVideoTime = -1;
    resetPose();
    setPhase('live');
    els.loadingBar.style.width = '100%';
    requestAnimationFrame(() => {
      resize();
      renderOnce();
    });
    if (!rafId) loop();
  } catch (err) {
    handleStartError(err);
  }
}

function handleStartError(err) {
  console.error('[ar] 시작 실패', err);
  logError('camera', (err && (err.stack || err.message)) || String(err));
  const name = (err && err.name) || '';
  if (err && err.message === 'INSECURE') {
    showError('이 주소에서는 카메라를 쓸 수 없어요', 'https:// 주소나 localhost에서 열어 주세요.');
  } else if (name === 'NotAllowedError' || name === 'SecurityError') {
    showError(
      '카메라 권한이 꺼져 있어요',
      '주소창 옆 자물쇠(또는 사이트 설정)에서 카메라를 "허용"으로 바꾼 뒤 다시 시도해 주세요.\n아이폰은 설정 › Safari › 카메라에서 허용할 수 있어요.'
    );
  } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    showError('카메라를 찾지 못했어요', '전면 카메라가 있는 기기에서 열어 주세요.');
  } else if (name === 'NotReadableError') {
    showError('카메라를 다른 앱이 쓰고 있어요', '다른 앱을 닫고 다시 시도해 주세요.');
  } else {
    showError('가상피팅을 여는 데 실패했어요', (err && err.message) || '네트워크 상태를 확인한 뒤 다시 시도해 주세요.');
  }
  if (state.phase === 'loading') els.loadingBar.style.width = '100%';
}

/* =========================================================================
   샘플 사진 모드 (카메라 없이 확인)
   ========================================================================= */
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('IMAGE'));
    img.src = src;
  });
}

async function startDemo(src = './demo-face.jpg') {
  showLoading('샘플 사진 준비 중…', 20);
  try {
    setupScene();
    const mp = await ensureLandmarker();
    const img = await loadImage(src);
    await mp.setOptions({ runningMode: 'IMAGE' });

    sourceEl = img;
    sourceIsVideo = false;
    videoAspect = img.naturalWidth / img.naturalHeight;
    videoTexture.image = img;
    videoTexture.needsUpdate = true;

    resize();
    resetPose();
    const res = mp.detect(img);
    applyResult(res);
    glassesRoot.visible = !!pose.ready;

    setPhase('demo');
    requestAnimationFrame(() => {
      resize();
      renderOnce();
    });
    if (!rafId) loop();
    if (!pose.ready) toast('샘플 사진에서 얼굴을 찾지 못했어요', 3000);
  } catch (err) {
    console.error('[ar] 샘플 모드 실패', err);
    logError('demo', (err && (err.stack || err.message)) || String(err));
    showError('샘플 화면을 여는 데 실패했어요', '잠시 후 다시 시도해 주세요.');
  }
}

/* =========================================================================
   UI 동작
   ========================================================================= */
function selectModel(i) {
  state.model = i;
  models.forEach((m, idx) => (m.visible = idx === i));
  [...els.carousel.children].forEach((btn, idx) => {
    btn.classList.toggle('is-active', idx === i);
    btn.setAttribute('aria-selected', idx === i ? 'true' : 'false');
  });
  els.modelChip.textContent = MODELS[i].chip;
  if (state.phase === 'demo') renderOnce();
}

function bindUI() {
  $('btnStart').addEventListener('click', startCamera);
  $('btnDemo').addEventListener('click', () => startDemo());
  $('btnDemo2').addEventListener('click', () => startDemo());
  $('btnRetry').addEventListener('click', () => startCamera());

  els.carousel.addEventListener('click', (e) => {
    const btn = e.target.closest('.frame-btn');
    if (!btn) return;
    selectModel(Number(btn.dataset.model));
  });

  els.btnAdjust.addEventListener('click', () => {
    const open = els.adjust.hidden;
    els.adjust.hidden = !open;
    els.btnAdjust.setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  els.rangeY.addEventListener('input', () => {
    state.adjustY = Number(els.rangeY.value);
    applyFit();
    if (state.phase === 'demo') renderOnce();
  });
  els.rangeS.addEventListener('input', () => {
    state.adjustS = Number(els.rangeS.value);
    applyFit();
    if (state.phase === 'demo') renderOnce();
  });
  $('btnResetAdjust').addEventListener('click', () => {
    state.adjustY = 0;
    state.adjustS = 1;
    els.rangeY.value = '0';
    els.rangeS.value = '1';
    applyFit();
    if (state.phase === 'demo') renderOnce();
  });

  $('btnShot').addEventListener('click', takeSnapshot);

  $('btnSwap').addEventListener('click', () => {
    state.adjustY = 0;
    state.adjustS = 1;
    els.rangeY.value = '0';
    els.rangeS.value = '1';
    resetPose();
    if (state.phase === 'demo') {
      const res = landmarker.detect(sourceEl);
      applyResult(res);
      glassesRoot.visible = !!pose.ready;
      renderOnce();
    }
    toast('처음 위치로 되돌렸어요');
  });
}

/* ---------------------------------------------------------------- 스냅샷 */
function takeSnapshot() {
  if (!renderer || !sourceEl) return;
  renderOnce();

  const w = sourceIsVideo ? els.video.videoWidth : sourceEl.naturalWidth;
  const h = sourceIsVideo ? els.video.videoHeight : sourceEl.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  ctx.save();
  ctx.translate(w, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(sourceEl, 0, 0, w, h);
  ctx.drawImage(renderer.domElement, 0, 0, w, h);
  ctx.restore();

  // 워터마크
  const pad = Math.round(w * 0.035);
  ctx.font = `600 ${Math.round(w * 0.028)}px -apple-system, "Apple SD Gothic Neo", sans-serif`;
  ctx.fillStyle = 'rgba(255,255,255,.86)';
  ctx.shadowColor = 'rgba(0,0,0,.55)';
  ctx.shadowBlur = Math.round(w * 0.012);
  ctx.fillText(`글라스온안경 · ${MODELS[state.model].chip}`, pad, h - pad);
  ctx.restore();

  const btn = $('btnShot');
  btn.classList.add('is-flash');
  setTimeout(() => btn.classList.remove('is-flash'), 260);

  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const d = new Date();
    const stamp = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(
      d.getDate()
    ).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(
      d.getSeconds()
    ).padStart(2, '0')}`;
    a.href = url;
    a.download = `glasson-ar-${stamp}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('사진을 저장했어요');
  }, 'image/png');
}

/* =========================================================================
   시작
   ========================================================================= */
function boot() {
  bindUI();
  setPhase('idle');
  const params = new URLSearchParams(location.search);

  if (params.has('debug')) {
    dbgEl = document.createElement('pre');
    dbgEl.style.cssText =
      'position:fixed;left:8px;top:8px;z-index:999;margin:0;padding:8px 10px;font:11px/1.4 monospace;' +
      'color:#9ef;background:rgba(0,0,0,.72);border-radius:8px;max-width:80vw;white-space:pre-wrap;pointer-events:none';
    dbgEl.textContent = 'booting…';
    document.body.appendChild(dbgEl);
  }

  setTimeout(refreshDebug, 300);

  window.__ar = {
    status: () => ({
      phase: state.phase,
      tracking: state.tracking,
      ready: pose.ready,
      visible: !!(glassesRoot && glassesRoot.visible),
      scale: Number(pose.scale.toFixed(3)),
      pos: pose.pos.toArray().map((v) => Number(v.toFixed(2))),
      model: state.model,
      errors: ERRORS.slice(),
    }),
    selectModel,
  };

  if (params.has('demo')) {
    const f = Number(params.get('model') || 0);
    const dv = params.get('demo');
    const src = dv && dv !== '1' && dv !== '' ? `./${dv}` : './demo-face.jpg';
    setTimeout(async () => {
      await startDemo(src);
      if (f) selectModel(f);
    }, 60);
  }
}

boot();
