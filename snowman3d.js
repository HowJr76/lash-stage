/*
 * snowman3d.js — Chill in real 3D: the visual layer for the snowman
 * Meet stage (stage-snowman.html) and the standalone preview
 * (preview-3d.html).
 *
 * Loading route (chosen for reliability in the Meet bot's browser):
 * ES modules + an importmap in the host page that maps "three" to
 * the SAME-ORIGIN vendored build already in this repo
 * (./three.module.js, three r160 — the exact pattern production
 * stage.html uses) and "three/addons/" to ./addons/. No CDN is
 * involved at runtime: nothing third-party has to be reachable,
 * CORS-clean, or uncached for the snowman to appear. OrbitControls
 * is the matching r160 examples/jsm file, vendored at
 * addons/controls/OrbitControls.js.
 *
 * Contract: this module is ONLY a visual layer. Audio, captions and
 * transports live in the stage page and never depend on this module
 * loading. If WebGL or the module itself fails, createSnowman3D()
 * returns null and the caller keeps its fallback (the stage page
 * keeps its verified 2D SVG scene; captions/audio are untouched).
 *
 * API (also exposed as window.Snowman3D once a page creates an
 * instance — the facade delegates to the most recent instance):
 *   const s = createSnowman3D(container [, opts])  // -> instance|null
 *   s.setState('idle'|'listening'|'thinking'|'speaking')
 *   s.setExpression(name)   // neutral happy laughing thinking
 *                           // surprised sleepy wink smug curious
 *                           // ('bigSmile'/'laugh' alias to laughing)
 *   s.setMouthLevel(0..1)   // driven by the stage's audio envelope
 *   s.setAttention(-1|0|1)  // lean side while listening
 *   s.wave()                // = gesture('wave'); callers drive the
 *                           // cadence (the stage forwards its own
 *                           // 16–28 s attract schedule + greetings)
 *   s.gesture(name)         // the gesture vocabulary — non-blocking,
 *                           // composable with states; returns true
 *                           // if the gesture started:
 *                           //   wave shrug pointAtCamera laugh
 *                           //   shiver bellyPat scarfAdjust
 *                           //   lookAtCamera snowCatch doubleTake
 *                           //   bow dance (loop; stopGesture ends)
 *   s.stopGesture(name)     // end a looping gesture (dance)
 *   s.start() / s.stop()
 *   s.ready                 // true once the first frame rendered
 *
 * Rendering: antialiased, pixel ratio up to min(dpr, 2.5) with
 * DYNAMIC resolution scaling — sustained fps below ~45 steps the
 * ratio down toward 1.25, recovered headroom steps it back up, so
 * an hours-long Meet on a modest laptop keeps its frame rate.
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

// Expressions — the 2D stage build's set, translated to 3D and
// widened: mouth coals follow the coalArc formula (curve/smirk),
// eyes take per-eye rest scales, lid lowers the eyes, gazeBias
// steers the head, tiltL/tiltR angle the eyes (the eyebrow
// equivalent — mischief, skepticism), cheek raises the cheeks.
const EXPRESSIONS = {
  neutral:   { mouth: 'arc',  curve: 3,   lid: 0,    eyeL: 1,    eyeR: 1,    smirk: 0, tiltL: 0,     tiltR: 0,     cheek: 0.15, gazeBias: { x: 0,  y: 0 } },
  happy:     { mouth: 'arc',  curve: 7,   lid: 0,    eyeL: 1,    eyeR: 1,    smirk: 0, tiltL: 0.10,  tiltR: -0.10, cheek: 0.7,  gazeBias: { x: 0,  y: 0 } },
  laughing:  { mouth: 'open', curve: 0,   lid: 0.15, eyeL: 0.92, eyeR: 0.92, smirk: 0, tiltL: 0.14,  tiltR: -0.14, cheek: 1,    gazeBias: { x: 0,  y: -1 } },
  thinking:  { mouth: 'flat', curve: 0,   lid: 0,    eyeL: 1,    eyeR: 1,    smirk: 0, tiltL: 0.10,  tiltR: 0.10,  cheek: 0.1,  gazeBias: { x: 7,  y: -4 } },
  surprised: { mouth: 'o',    curve: 0,   lid: 0,    eyeL: 1.14, eyeR: 1.14, smirk: 0, tiltL: 0,     tiltR: 0,     cheek: 0,    gazeBias: { x: 0,  y: -2 } },
  sleepy:    { mouth: 'yawn', curve: 0,   lid: 0.62, eyeL: 1,    eyeR: 1,    smirk: 0, tiltL: -0.06, tiltR: 0.06,  cheek: 0.1,  gazeBias: { x: 0,  y: 2 } },
  wink:      { mouth: 'arc',  curve: 6,   lid: 0,    eyeL: 1,    eyeR: 0.07, smirk: 2, tiltL: 0,     tiltR: -0.16, cheek: 0.55, gazeBias: { x: 0,  y: 0 } },
  smug:      { mouth: 'arc',  curve: 5,   lid: 0.28, eyeL: 0.94, eyeR: 0.94, smirk: 5, tiltL: -0.22, tiltR: -0.22, cheek: 0.4,  gazeBias: { x: 3,  y: 1 } },
  curious:   { mouth: 'arc',  curve: 1.5, lid: 0,    eyeL: 1.06, eyeR: 1.06, smirk: 0, tiltL: 0.20,  tiltR: -0.05, cheek: 0.25, gazeBias: { x: -6, y: -3 } }
};
const EXPR_ALIASES = { bigSmile: 'laughing', laugh: 'laughing', bigsmile: 'laughing' };

// ---- small math helpers (animation + gestures) ----
const clamp01 = v => Math.min(1, Math.max(0, v));
const sstep = x => { x = clamp01(x); return x * x * (3 - 2 * x); };
const lerp = (a, b, t) => a + (b - a) * t;
// Attack/hold/release envelope over a gesture's life.
const envA = (lt, dur, a, r) =>
  Math.min(sstep(a > 0 ? lt / a : 1), sstep(r > 0 ? (dur - lt) / r : 1), 1);
// Overshoot ease for cartoon raises (arm coming up, head pops).
const easeOutBack = x => {
  const c1 = 1.70158, c3 = c1 + 1;
  x = clamp01(x);
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
};

function softCircleTexture(inner, outer) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 2, 32, 32, 30);
  grad.addColorStop(0, inner);
  grad.addColorStop(1, outer);
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

// Soft dark radial disc — cheap contact "ambient occlusion" that
// grounds objects on the snow (under Chill, the cottage, the lamp).
function aoDiscTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(64, 64, 6, 64, 64, 62);
  grad.addColorStop(0, 'rgba(38,58,88,0.50)');
  grad.addColorStop(0.65, 'rgba(38,58,88,0.28)');
  grad.addColorStop(1, 'rgba(38,58,88,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

function skyTexture() {
  const c = document.createElement('canvas');
  c.width = 4; c.height = 256;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0.0, '#5f9fd8');
  grad.addColorStop(0.45, '#a8cdf2');
  grad.addColorStop(0.72, '#dceefc');
  grad.addColorStop(1.0, '#f4f9ff');
  g.fillStyle = grad;
  g.fillRect(0, 0, 4, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Gentle ground undulation, flattened near the middle so the
// snowman and cottage sit level. Shared by the ground mesh, the
// sparkle points and object placement.
function groundY(x, z) {
  const d = Math.hypot(x, z);
  let f = (d - 5) / 11;
  f = Math.min(1, Math.max(0, f));
  f = f * f * (3 - 2 * f);
  return (Math.sin(x * 0.16 + 1.3) * 0.5 + Math.cos(z * 0.14) * 0.5 +
          Math.sin((x + z) * 0.07) * 0.6) * 0.38 * f;
}

// Subtle surface variation for the snow spheres: a deterministic
// wobble along the normals so he reads as packed snow, not plastic.
function roughen(geometry, amp) {
  const pos = geometry.attributes.position;
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const n = Math.sin(v.x * 9.1 + v.y * 5.3) * Math.cos(v.z * 7.7 + v.x * 3.1) +
              0.6 * Math.sin(v.y * 13.7 + v.z * 6.3);
    v.multiplyScalar(1 + n * amp);
    pos.setXYZ(i, v.x, v.y, v.z);
  }
  geometry.computeVertexNormals();
  return geometry;
}

export function createSnowman3D(container, opts) {
  opts = opts || {};
  if (!container) return null;
  let renderer;
  try {
    if (typeof WebGLRenderingContext === 'undefined') return null;
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  } catch (e) {
    return null;
  }

  const W = () => container.clientWidth || window.innerWidth || 1280;
  const H = () => container.clientHeight || window.innerHeight || 720;

  // Dynamic resolution: start at min(dpr, 2.5); the tick loop
  // steps this down toward 1.25 if fps sags and back up on
  // recovered headroom (see DYNAMIC RESOLUTION in tick()).
  const PR_MAX = Math.min(window.devicePixelRatio || 1, 2.5);
  let prCur = PR_MAX;
  renderer.setPixelRatio(prCur);
  renderer.setSize(W(), H());
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xdcecf9, 20, 58);

  const camera = new THREE.PerspectiveCamera(40, W() / H(), 0.1, 220);
  camera.position.set(0.7, 2.4, 9.4);

  // ---- camera rig: OrbitControls with the kiosk limits ----
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 1.6, 0);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.enablePan = false;
  controls.minDistance = 4.5;
  controls.maxDistance = 15;
  controls.minPolarAngle = 0.55;   // don't go top-down
  controls.maxPolarAngle = 1.52;   // never under the ground
  controls.autoRotateSpeed = 0.45;

  // ---- lights: warm key, cool fill, sky/ground bounce, and a
  // cool rim from behind so Chill separates from the scene ----
  scene.add(new THREE.HemisphereLight(0xcfe4ff, 0xf4f8ff, 0.85));
  const key = new THREE.DirectionalLight(0xffe2b0, 1.7);
  key.position.set(7, 10, 5);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.left = -13; key.shadow.camera.right = 13;
  key.shadow.camera.top = 13; key.shadow.camera.bottom = -13;
  key.shadow.camera.near = 2; key.shadow.camera.far = 32;
  key.shadow.bias = -0.0006;
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xa9c6ff, 0.45);
  fill.position.set(-8, 5, -6);
  scene.add(fill);
  const rim = new THREE.DirectionalLight(0xbfd9ff, 0.7);
  rim.position.set(-6, 3.5, -8);
  scene.add(rim);

  // ---- sky dome ----
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(80, 40, 24),
    new THREE.MeshBasicMaterial({ map: skyTexture(), side: THREE.BackSide, fog: false })
  );
  scene.add(sky);

  // ---- shared materials ----
  const snowMat  = new THREE.MeshStandardMaterial({ color: 0xf7fafc, roughness: 0.88, metalness: 0.0 });
  const coalMat  = new THREE.MeshStandardMaterial({ color: 0x1d1f24, roughness: 0.38, metalness: 0.12 });
  const carrotMat = new THREE.MeshStandardMaterial({ color: 0xf5821f, roughness: 0.62 });
  const scarfMat = new THREE.MeshStandardMaterial({ color: 0xc23a30, roughness: 0.92 });
  const scarfDark = new THREE.MeshStandardMaterial({ color: 0x9e2b23, roughness: 0.92 });
  const woodMat  = new THREE.MeshStandardMaterial({ color: 0x8a5a36, roughness: 0.9 });
  const woodDark = new THREE.MeshStandardMaterial({ color: 0x4a3220, roughness: 0.9 });
  const roofMat  = new THREE.MeshStandardMaterial({ color: 0x64452e, roughness: 0.95 });
  const brickMat = new THREE.MeshStandardMaterial({ color: 0x9a5548, roughness: 0.95 });
  const pineMat  = new THREE.MeshStandardMaterial({ color: 0x2f5d3a, roughness: 1.0 });
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6b4a2f, roughness: 1.0 });
  const mouthMat = new THREE.MeshStandardMaterial({ color: 0x5a2d27, roughness: 0.7 });
  const tongueMat = new THREE.MeshStandardMaterial({ color: 0xa04a44, roughness: 0.7 });
  const cheekMat = new THREE.MeshStandardMaterial({ color: 0xf6a8b8, roughness: 1.0, transparent: true, opacity: 0.42 });
  const iceMat   = new THREE.MeshStandardMaterial({ color: 0xdff2ff, roughness: 0.18, transparent: true, opacity: 0.85 });

  const aoTex = aoDiscTexture();
  function aoDisc(w, d, x, z, ry) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d),
      new THREE.MeshBasicMaterial({ map: aoTex, transparent: true, depthWrite: false }));
    m.rotation.x = -Math.PI / 2;
    if (ry) m.rotation.z = ry;
    m.position.set(x, groundY(x, z) + 0.02, z);
    m.renderOrder = 1;
    scene.add(m);
    return m;
  }

  // ---- ground: undulating snowfield + grown sparkle ----
  let sparkle;
  {
    const geo = new THREE.PlaneGeometry(90, 90, 96, 96);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      pos.setY(i, groundY(pos.getX(i), pos.getZ(i)));
    }
    geo.computeVertexNormals();
    const ground = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xf2f7fd, roughness: 1.0 }));
    ground.receiveShadow = true;
    scene.add(ground);

    const n = 900, sp = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, r = 3.5 + Math.random() * 22;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      sp[i * 3] = x; sp[i * 3 + 1] = groundY(x, z) + 0.03; sp[i * 3 + 2] = z;
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
    sparkle = new THREE.Points(sg, new THREE.PointsMaterial({
      color: 0xffffff, size: 0.06, transparent: true, opacity: 0.8, depthWrite: false }));
    scene.add(sparkle);
  }

  // ---- snow drifts: soft mounds scattered around the clearing ----
  for (const [x, z, r] of [[-3.4, 2.8, 1.5], [4.4, 1.8, 1.2], [-6.5, -1.5, 1.8],
                           [6.8, -6.5, 1.6], [2.2, -9.5, 1.9], [-9.5, -8.5, 2.2],
                           [9.8, 3.2, 1.4]]) {
    const drift = new THREE.Mesh(roughen(new THREE.SphereGeometry(r, 32, 20), 0.02), snowMat);
    drift.scale.y = 0.34;
    drift.position.set(x, groundY(x, z) - r * 0.10, z);
    drift.receiveShadow = true;
    scene.add(drift);
  }

  // ---- trampled-snow path: overlapping pale discs curving from
  // the foreground to the cottage door ----
  {
    const pathMat = new THREE.MeshStandardMaterial({
      color: 0xe6eef7, roughness: 1.0, polygonOffset: true, polygonOffsetFactor: -1 });
    const p0 = { x: 1.4, z: 5.6 }, p1 = { x: -0.6, z: -0.6 }, p2 = { x: -4.55, z: -6.0 };
    for (let i = 0; i < 9; i++) {
      const u = i / 8, v = 1 - u;
      const x = v * v * p0.x + 2 * v * u * p1.x + u * u * p2.x;
      const z = v * v * p0.z + 2 * v * u * p1.z + u * u * p2.z;
      const r = 0.62 + Math.sin(u * Math.PI) * 0.22 + (i % 2) * 0.05;
      const disc = new THREE.Mesh(new THREE.CircleGeometry(r, 20), pathMat);
      disc.rotation.x = -Math.PI / 2;
      disc.rotation.z = i * 1.7;
      disc.position.set(x, groundY(x, z) + 0.025, z);
      disc.receiveShadow = true;
      scene.add(disc);
    }
  }

  // ============================================================
  // Chill himself
  // ============================================================
  const chill = new THREE.Group();
  scene.add(chill);
  aoDisc(3.1, 3.1, 0, 0);

  function snowBall(r, sx, sy, sz) {
    const m = new THREE.Mesh(roughen(new THREE.SphereGeometry(r, 64, 48), 0.010), snowMat);
    m.scale.set(sx, sy, sz);
    m.castShadow = true; m.receiveShadow = true;
    return m;
  }
  const bottomBall = snowBall(1.02, 1, 0.94, 1); bottomBall.position.y = 0.95; chill.add(bottomBall);
  const midBall = snowBall(0.76, 1, 0.97, 1);    midBall.position.y = 2.02;    chill.add(midBall);

  // coal buttons down the front
  for (const [y, z] of [[2.24, 0.70], [1.86, 0.735], [1.18, 0.94], [0.74, 0.99]]) {
    const b = new THREE.Mesh(new THREE.SphereGeometry(0.065, 20, 14), coalMat);
    b.position.set(0, y, z);
    b.scale.z = 0.55;
    chill.add(b);
  }

  // ---- arms: TWO segments each — a shoulder pivot carrying the
  // upper stick, an elbow group at its end carrying the forearm
  // and finger twigs — so gestures can bend the elbow. Geometry
  // runs +Y from each pivot; rotation.z swings in the face plane,
  // rotation.x reaches forward. Rest: down and out (±2.15). ----
  function makeArm(side) {
    const g = new THREE.Group();
    g.position.set(0.70 * side, 2.30, 0);
    const upper = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.048, 0.64, 10), trunkMat);
    upper.geometry.translate(0, 0.32, 0);
    upper.castShadow = true;
    g.add(upper);
    const fore = new THREE.Group();
    fore.position.set(0, 0.64, 0);
    const foreMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.030, 0.56, 10), trunkMat);
    foreMesh.geometry.translate(0, 0.28, 0);
    foreMesh.castShadow = true;
    fore.add(foreMesh);
    for (const s of [-1, 1]) {
      const finger = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.020, 0.30, 8), trunkMat);
      finger.geometry.translate(0, 0.15, 0);
      finger.position.set(0, 0.50, 0);
      finger.rotation.z = s * 0.55;
      finger.castShadow = true;
      fore.add(finger);
    }
    g.add(fore);
    g.rotation.z = side * -2.15;
    chill.add(g);
    return { g, fore };
  }
  const armR = makeArm(1);    // screen-right arm — the waver
  const armL = makeArm(-1);

  // ---- scarf: neck torus + hanging tail on a flutter pivot ----
  const scarf = new THREE.Mesh(new THREE.TorusGeometry(0.44, 0.125, 16, 40), scarfMat);
  scarf.rotation.x = Math.PI / 2;
  scarf.position.y = 2.60;
  scarf.castShadow = true;
  chill.add(scarf);
  const scarfStripe = new THREE.Mesh(new THREE.TorusGeometry(0.445, 0.045, 10, 40), scarfDark);
  scarfStripe.rotation.x = Math.PI / 2;
  scarfStripe.position.y = 2.545;
  chill.add(scarfStripe);
  const tailPivot = new THREE.Group();
  tailPivot.position.set(0.30, 2.62, 0.36);
  const tail = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.66, 0.075), scarfMat);
  tail.geometry.translate(0, -0.33, 0);
  tail.castShadow = true;
  tailPivot.add(tail);
  for (let i = -1; i <= 1; i++) {
    const fringe = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.12, 0.05), scarfDark);
    fringe.position.set(i * 0.09, -0.70, 0);
    tailPivot.add(fringe);
  }
  chill.add(tailPivot);

  // ---- head group: everything facial moves together ----
  const head = new THREE.Group();
  head.position.y = 2.98;
  chill.add(head);
  const skull = snowBall(0.56, 1, 1, 1);
  head.add(skull);

  function makeEye(side) {
    const g = new THREE.Group();
    g.position.set(0.21 * side, 0.10, 0.47);
    const ball = new THREE.Mesh(new THREE.SphereGeometry(0.058, 24, 18), coalMat);
    ball.scale.set(1, 1.25, 0.6);
    g.add(ball);
    const hi = new THREE.Mesh(new THREE.SphereGeometry(0.017, 12, 10),
      new THREE.MeshBasicMaterial({ color: 0xffffff }));
    hi.position.set(0.018, 0.030, 0.042);
    g.add(hi);
    head.add(g);
    return g;
  }
  const eyeL = makeEye(-1), eyeR = makeEye(1);

  // carrot nose: higher-segment cone with a gentle downward bend
  // baked into the vertices, tipped forward with a slight droop.
  const nose = (() => {
    const geo = new THREE.ConeGeometry(0.088, 0.72, 24, 6);
    geo.translate(0, 0.36, 0);
    const p = geo.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const yn = p.getY(i) / 0.72;
      p.setZ(i, p.getZ(i) + yn * yn * 0.10);   // local +Z -> world down after the tip-forward rotation
    }
    geo.computeVertexNormals();
    const m = new THREE.Mesh(geo, carrotMat);
    m.rotation.x = Math.PI / 2 + 0.16;
    m.rotation.z = -0.05;
    m.position.set(0, -0.01, 0.50);
    m.castShadow = true;
    head.add(m);
    return m;
  })();

  // rosy cheeks — they RISE on big expressions (cheek channel of
  // the expression table drives position/scale/opacity in tick).
  const cheeks = [];
  for (const s of [-1, 1]) {
    const ch = new THREE.Mesh(new THREE.SphereGeometry(0.09, 16, 12), cheekMat);
    ch.scale.set(1, 0.55, 0.35);
    ch.position.set(0.335 * s, -0.09, 0.415);
    head.add(ch);
    cheeks.push(ch);
  }

  // mouth: 7 coal beads whose arrangement IS the expression, plus
  // an open-mouth mesh for speaking / laughing / yawning. Beads
  // are bigger and spread wider than the first build so the face
  // reads across a room.
  const mouthCoals = [];
  {
    const cg = new THREE.SphereGeometry(0.038, 14, 10);
    for (let i = 0; i < 7; i++) {
      const m = new THREE.Mesh(cg, coalMat);
      head.add(m);
      mouthCoals.push(m);
    }
  }
  const openMouth = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), mouthMat);
  openMouth.position.set(0, -0.205, 0.475);
  head.add(openMouth);
  const tongue = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 10), tongueMat);
  tongue.scale.set(0.095, 0.030, 0.045);
  tongue.position.set(0, -0.245, 0.51);
  head.add(tongue);

  const MOUTH_Y = -0.205;
  function coalTargets(ex) {
    const out = [];
    if (ex.mouth === 'o') {
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * Math.PI * 2;
        const x = Math.cos(a) * 0.060, y = MOUTH_Y + Math.sin(a) * 0.060;
        const z = Math.sqrt(Math.max(0.05, 0.545 * 0.545 - x * x - y * y));
        out.push(new THREE.Vector3(x, y, z));
      }
      return out;
    }
    const curve = ex.mouth === 'flat' ? 0 : ex.curve;
    for (let i = 0; i < 7; i++) {
      const t = (i / 6) * 2 - 1;
      const x = t * 0.24 + (ex.smirk || 0) * 0.009;
      const y = MOUTH_Y - (curve * (1 - t * t) + Math.abs(t) * 1.2) * 0.0115;
      const z = Math.sqrt(Math.max(0.06, 0.545 * 0.545 - x * x - y * y));
      out.push(new THREE.Vector3(x, y, z));
    }
    return out;
  }
  let coalPos = coalTargets(EXPRESSIONS.neutral);
  for (let i = 0; i < 7; i++) mouthCoals[i].position.copy(coalPos[i]);

  // The snowCatch flake: one big soft sprite that falls onto his
  // nose during the gesture (driven by the gesture's update hook).
  const catchFlake = new THREE.Sprite(new THREE.SpriteMaterial({
    map: softCircleTexture('rgba(255,255,255,1)', 'rgba(255,255,255,0)'),
    color: 0xffffff, transparent: true, opacity: 0.95, depthWrite: false }));
  catchFlake.scale.set(0.16, 0.16, 1);
  catchFlake.visible = false;
  scene.add(catchFlake);
  const _noseV = new THREE.Vector3();
  function noseWorld() {
    _noseV.set(-0.02, -0.08, 1.14);
    return head.localToWorld(_noseV);
  }

  // ============================================================
  // The cottage — warm flickering windows, snow-capped roof,
  // icicles on the eaves, smoking chimney
  // ============================================================
  const smokePuffs = [];
  let glassMat, cottageGlow, cottageRef;
  {
    const cottage = new THREE.Group();
    cottage.position.set(-5.8, groundY(-5.8, -7.0) - 0.04, -7.0);
    cottage.rotation.y = 0.55;
    scene.add(cottage);
    cottageRef = cottage;
    aoDisc(5.6, 4.6, -5.8, -7.0, -0.55);

    const walls = new THREE.Mesh(new THREE.BoxGeometry(3.3, 2.1, 2.7), woodMat);
    walls.position.y = 1.05;
    walls.castShadow = true; walls.receiveShadow = true;
    cottage.add(walls);

    const tri = new THREE.Shape();
    tri.moveTo(-1.88, 0); tri.lineTo(1.88, 0); tri.lineTo(0, 1.28); tri.closePath();
    const roofGeo = new THREE.ExtrudeGeometry(tri, { depth: 3.05, bevelEnabled: false });
    roofGeo.translate(0, 0, -1.525);
    const roof = new THREE.Mesh(roofGeo, roofMat);
    roof.position.y = 2.08;
    roof.castShadow = true;
    cottage.add(roof);
    const roofSnow = new THREE.Mesh(roofGeo, snowMat);
    roofSnow.scale.set(1.045, 1.05, 1.02);
    roofSnow.position.y = 2.155;
    roofSnow.castShadow = true;
    cottage.add(roofSnow);

    // icicles hanging from both eaves
    for (const ex2 of [-1.86, 1.86]) {
      for (let i = 0; i < 4; i++) {
        const len = 0.16 + ((i * 37 + (ex2 > 0 ? 11 : 5)) % 10) / 10 * 0.24;
        const ic = new THREE.Mesh(new THREE.ConeGeometry(0.035, len, 8), iceMat);
        ic.rotation.x = Math.PI;
        ic.position.set(ex2, 2.06 - len / 2, -1.15 + i * 0.75);
        cottage.add(ic);
      }
    }

    const chimney = new THREE.Mesh(new THREE.BoxGeometry(0.46, 1.25, 0.46), brickMat);
    chimney.position.set(0.95, 3.30, -0.5);
    chimney.castShadow = true;
    cottage.add(chimney);
    const chimCap = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.10, 0.58), snowMat);
    chimCap.position.set(0.95, 3.95, -0.5);
    cottage.add(chimCap);

    const door = new THREE.Mesh(new THREE.BoxGeometry(0.64, 1.18, 0.07), woodDark);
    door.position.set(0.58, 0.59, 1.36);
    cottage.add(door);
    const knob = new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 8),
      new THREE.MeshStandardMaterial({ color: 0xd9a441, roughness: 0.35, metalness: 0.7 }));
    knob.position.set(0.36, 0.59, 1.42);
    cottage.add(knob);

    glassMat = new THREE.MeshStandardMaterial({
      color: 0x664411, emissive: 0xffc36b, emissiveIntensity: 1.9, roughness: 0.4 });
    function window_(x, y, z, ry) {
      const g = new THREE.Group();
      g.position.set(x, y, z); g.rotation.y = ry;
      const frame = new THREE.Mesh(new THREE.BoxGeometry(0.60, 0.64, 0.06), woodDark);
      g.add(frame);
      const glass = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.52, 0.075), glassMat);
      g.add(glass);
      const barV = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.52, 0.085), woodDark);
      g.add(barV);
      const barH = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.045, 0.085), woodDark);
      g.add(barH);
      cottage.add(g);
    }
    window_(-0.95, 1.38, 1.36, 0);
    window_(1.66, 1.38, 0.1, Math.PI / 2);
    window_(-0.4, 1.38, -1.36, Math.PI);

    cottageGlow = new THREE.PointLight(0xffb45e, 7, 8, 2);
    cottageGlow.position.set(0.2, 1.4, 2.4);
    cottage.add(cottageGlow);

    // chimney smoke: soft sprites on a rising loop
    const smokeTex = softCircleTexture('rgba(255,255,255,0.85)', 'rgba(255,255,255,0)');
    for (let i = 0; i < 9; i++) {
      const sm = new THREE.Sprite(new THREE.SpriteMaterial({
        map: smokeTex, color: 0xe8eef4, transparent: true, opacity: 0, depthWrite: false }));
      sm.userData.phase = i / 9;
      cottage.add(sm);
      smokePuffs.push(sm);
    }
    cottage.userData.chimneyTop = new THREE.Vector3(0.95, 4.0, -0.5);
  }

  // ---- snow-dusted pines, INSTANCED: one draw call per part
  // type for the whole ring of trees. Unit geometries (base at
  // the origin, tip at +Y) scaled per instance. ----
  {
    const treeSpots = [
      [-10.5, -5.5, 1.35], [-13, -9.5, 1.6], [-8.5, -12.5, 1.15], [-3.2, -14.5, 1.45],
      [3.8, -12, 1.2], [8.5, -9.5, 1.5], [11.5, -4.5, 1.1], [13.5, 1.5, 1.4],
      [10, -14, 1.65], [-14.5, 1.0, 1.25], [-7.5, 3.0, 1.5], [8.8, 4.0, 1.3],
      [-16.5, -6.0, 1.7], [16.0, -8.0, 1.55], [-11.5, 6.5, 1.2], [14.5, 6.0, 1.45]
    ];
    const N = treeSpots.length;
    const trunkGeo = new THREE.CylinderGeometry(0.10, 0.15, 1, 8);
    trunkGeo.translate(0, 0.5, 0);
    const coneGeo = new THREE.ConeGeometry(1, 1, 12);
    coneGeo.translate(0, 0.5, 0);
    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, N);
    const cones = new THREE.InstancedMesh(coneGeo, pineMat, N * 3);
    const caps = new THREE.InstancedMesh(coneGeo, snowMat, N * 3);
    trunks.castShadow = true; cones.castShadow = true; caps.castShadow = true;
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(),
          pv = new THREE.Vector3(), sv = new THREE.Vector3();
    let ci = 0;
    for (const [x, z, s] of treeSpots) {
      const gy = groundY(x, z) - 0.05;
      pv.set(x, gy, z); sv.set(s, 0.7 * s, s);
      m4.compose(pv, q, sv); trunks.setMatrixAt(ci / 3 | 0, m4);
      for (let i = 0; i < 3; i++) {
        const r = 1.06 - i * 0.27, h = 1.18, base = 0.78 + i * 0.64;
        pv.set(x, gy + base * s, z); sv.set(r * s, h * s, r * s);
        m4.compose(pv, q, sv); cones.setMatrixAt(ci, m4);
        pv.set(x, gy + (base + h * 0.46) * s, z);
        sv.set(r * 0.55 * s, h * 0.52 * s, r * 0.55 * s);
        m4.compose(pv, q, sv); caps.setMatrixAt(ci, m4);
        ci++;
      }
    }
    scene.add(trunks); scene.add(cones); scene.add(caps);
  }

  // ---- lamppost with a warm lamp ----
  {
    const lamp = new THREE.Group();
    lamp.position.set(3.7, groundY(3.7, -3.6), -3.6);
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x2b3440, roughness: 0.6, metalness: 0.4 });
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.075, 2.7, 10), poleMat);
    pole.position.y = 1.35;
    pole.castShadow = true;
    lamp.add(pole);
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.13, 16, 12),
      new THREE.MeshStandardMaterial({ color: 0x554411, emissive: 0xffd9a0, emissiveIntensity: 2.4 }));
    bulb.position.y = 2.78;
    lamp.add(bulb);
    const cap = new THREE.Mesh(new THREE.ConeGeometry(0.24, 0.18, 12), poleMat);
    cap.position.y = 2.95;
    lamp.add(cap);
    const lampLight = new THREE.PointLight(0xffc98a, 6, 8.5, 2);
    lampLight.position.y = 2.78;
    lamp.add(lampLight);
    scene.add(lamp);
    aoDisc(1.1, 1.1, 3.7, -3.6);
  }

  // ---- falling snow: ~1,030 flakes in two size classes ----
  const snowSystems = [];
  function makeSnow(count, size) {
    const pos = new Float32Array(count * 3);
    const speed = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = (Math.random() * 2 - 1) * 24;
      pos[i * 3 + 1] = Math.random() * 22;
      pos[i * 3 + 2] = (Math.random() * 2 - 1) * 24;
      speed[i] = 0.55 + Math.random() * 0.85;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const pts = new THREE.Points(g, new THREE.PointsMaterial({
      map: softCircleTexture('rgba(255,255,255,1)', 'rgba(255,255,255,0)'),
      color: 0xffffff, size, transparent: true, opacity: 0.9,
      depthWrite: false, sizeAttenuation: true }));
    scene.add(pts);
    snowSystems.push({ geo: g, speed, count });
    return pts;
  }
  makeSnow(650, 0.13);
  makeSnow(380, 0.23);

  // ============================================================
  // GESTURES — a vocabulary of physical bits, layered over the
  // base states. Each gesture is a set of CHANNEL functions of
  // local time; channels sum into the frame's pose (armRz/armLz
  // shoulder swing, armRx/armLx forward reach, elbRz/elbLz elbow
  // bend, elbRx/elbLx elbow reach, headYawAdd/headPitchAdd/
  // headRollAdd, bodyY/bodyX/bodyZ/bodyPitchAdd/bodyRollAdd/
  // bodySquash, mouthBoost, tremble, scarfWrap, scarfPulse,
  // crossEye, gazeCam). Non-blocking: a gesture runs to its end
  // unless another gesture claims one of its channels (the newer
  // one wins those channels). Cartoon rules throughout:
  // anticipation dips, easeOutBack overshoot on raises, squash
  // and stretch on laughs and landings — no linear robot motion.
  // ============================================================
  const gestures = [];        // {name, def, t0, endAt}
  let exprOverride = null;    // gesture-owned expression, per frame

  const GESTURES = {
    wave: { dur: 2.6, expr: 'happy', ch: {
      armRz(lt) {
        if (lt < 0.14) return -0.18 * sstep(lt / 0.14);            // anticipation dip
        let v = Math.min(1.86 * easeOutBack((lt - 0.14) / 0.42), 2.02);
        if (lt > 0.55 && lt < 2.05) v += Math.sin((lt - 0.55) * 15.08) * 0.09;
        return v * (lt < 2.05 ? 1 : sstep((2.6 - lt) / 0.55));
      },
      elbRz(lt) {
        const e = envA(lt, 2.6, 0.35, 0.5);
        const w = (lt > 0.5 && lt < 2.05) ? Math.sin((lt - 0.5) * 15.08) * 0.30 : 0;
        return (-0.42 + w) * e;
      },
      headRollAdd(lt) { return -0.08 * envA(lt, 2.6, 0.4, 0.5); }
    }},
    shrug: { dur: 1.7, expr: 'smug', ch: {
      armRz(lt) { return 0.66 * envA(lt, 1.7, 0.28, 0.42); },
      armLz(lt) { return -0.66 * envA(lt, 1.7, 0.28, 0.42); },
      elbRz(lt) { return -0.60 * envA(lt, 1.7, 0.28, 0.42); },
      elbLz(lt) { return 0.60 * envA(lt, 1.7, 0.28, 0.42); },
      headRollAdd(lt) { return 0.10 * envA(lt, 1.7, 0.28, 0.42); },
      headPitchAdd(lt) { return 0.07 * envA(lt, 1.7, 0.28, 0.42); }
    }},
    pointAtCamera: { dur: 2.1, expr: 'happy', ch: {
      armRx(lt) { return 1.32 * envA(lt, 2.1, 0.3, 0.45); },
      armRz(lt) { return 1.92 * envA(lt, 2.1, 0.3, 0.45); },
      elbRz(lt) { return -0.06 * envA(lt, 2.1, 0.3, 0.45); },
      gazeCam(lt) { return envA(lt, 2.1, 0.3, 0.45); }
    }},
    laugh: { dur: 2.3, expr: 'laughing', ch: {
      headPitchAdd(lt) { return -0.21 * envA(lt, 2.3, 0.18, 0.4); },
      mouthBoost(lt) { return 0.85 * envA(lt, 2.3, 0.18, 0.4); },
      bodyY(lt) {
        const e = envA(lt, 2.3, 0.18, 0.4);
        return e * Math.abs(Math.sin(Math.max(0, lt - 0.12) * Math.PI * 3.4)) * 0.038;
      },
      bodySquash(lt) {
        if (lt < 0.12) return -0.035 * sstep(lt / 0.12);          // anticipation squash
        return envA(lt, 2.3, 0.18, 0.4) * Math.sin((lt - 0.12) * Math.PI * 3.4) * 0.028;
      },
      armRz(lt) { return 0.38 * envA(lt, 2.3, 0.25, 0.4); },
      armLz(lt) { return -0.38 * envA(lt, 2.3, 0.25, 0.4); }
    }},
    shiver: { dur: 2.2, ch: {
      tremble(lt) { return envA(lt, 2.2, 0.25, 0.45); },
      scarfWrap(lt) { return envA(lt, 2.2, 0.3, 0.5); },
      headPitchAdd(lt) { return 0.05 * envA(lt, 2.2, 0.25, 0.45); }
    }},
    bellyPat: { dur: 2.1, expr: 'happy', ch: {
      armRx(lt) { return 0.50 * envA(lt, 2.1, 0.3, 0.4); },
      armRz(lt) { return 0.34 * envA(lt, 2.1, 0.3, 0.4); },
      elbRx(lt) {
        const e = envA(lt, 2.1, 0.3, 0.4);
        const pat = (lt > 0.45 && lt < 1.75) ? Math.sin((lt - 0.45) * 16.34) * 0.14 : 0;
        return e * (0.62 + pat);
      },
      headPitchAdd(lt) { return 0.23 * envA(lt, 2.1, 0.3, 0.4); },
      bodySquash(lt) {
        const e = envA(lt, 2.1, 0.3, 0.4);
        return e * ((lt > 0.45 && lt < 1.75)
          ? Math.max(0, Math.sin((lt - 0.45) * 16.34)) * 0.014 : 0);
      }
    }},
    scarfAdjust: { dur: 2.3, ch: {
      armLx(lt) { return 0.80 * envA(lt, 2.3, 0.35, 0.45); },
      armLz(lt) { return -1.12 * envA(lt, 2.3, 0.35, 0.45); },
      elbLx(lt) { return 0.55 * envA(lt, 2.3, 0.35, 0.45); },
      headPitchAdd(lt) { return 0.15 * envA(lt, 2.3, 0.35, 0.45); },
      scarfPulse(lt) { return envA(lt, 2.3, 0.35, 0.45) * (0.6 + 0.4 * Math.sin(lt * 8)); }
    },
    onEnd() { /* a little flutter once he's done fussing with it */
      flutterT0 = elapsed * 1000;
      nextFlutter = flutterT0 + 26000 + Math.random() * 20000;
    }},
    lookAtCamera: { dur: 2.6, expr: 'happy', ch: {
      gazeCam(lt) { return envA(lt, 2.6, 0.4, 0.65); },
      headPitchAdd(lt) { return -0.02 * envA(lt, 2.6, 0.4, 0.65); }
    }},
    snowCatch: { dur: 4.4, ch: {
      gazePitchAdd(lt) {
        if (lt < 0.5) return -0.45 * sstep(lt / 0.5);
        if (lt < 2.2) return -0.45;
        if (lt < 2.7) return -0.45 + 0.63 * sstep((lt - 2.2) / 0.5);
        if (lt < 3.7) return 0.18;
        return 0.18 * sstep((4.4 - lt) / 0.6);
      },
      mouthBoost(lt) {
        if (lt < 0.4) return 0.9 * sstep(lt / 0.4);
        if (lt < 2.25) return 0.9;
        return Math.max(0, 0.9 * sstep((2.9 - lt) / 0.65));
      },
      crossEye(lt) {
        if (lt < 2.2) return 0;
        if (lt < 2.6) return sstep((lt - 2.2) / 0.4);
        if (lt < 3.6) return 1;
        return sstep((4.4 - lt) / 0.7);
      },
      bodyY(lt) { return (lt > 2.55 && lt < 2.95) ? Math.sin((lt - 2.55) / 0.4 * Math.PI) * 0.05 : 0; },
      bodySquash(lt) { return (lt > 2.9 && lt < 3.2) ? -0.04 * Math.sin((lt - 2.9) / 0.3 * Math.PI) : 0; }
    },
    onStart(g) { g.phase = 0; catchFlake.visible = true; },
    update(lt, t, g) {
      const target = noseWorld().clone();
      if (lt < 2.2) {
        const p = Math.pow(lt / 2.2, 1.12);
        catchFlake.position.set(
          lerp(0.35, target.x, p),
          lerp(6.3, target.y, p),
          lerp(1.5, target.z, p));
        catchFlake.scale.set(0.16, 0.16, 1);
        if (g.phase === 0) { g.exprNow = 'curious'; }
      } else {
        catchFlake.position.copy(target);
        const sc = lt < 3.6 ? 0.16 : 0.02 + 0.14 * sstep((4.4 - lt) / 0.8);
        catchFlake.scale.set(sc, sc, 1);
        if (g.phase === 0) { g.phase = 1; g.exprNow = 'surprised'; }
        if (lt > 2.8 && g.phase === 1) { g.phase = 2; g.exprNow = 'happy'; }
      }
    },
    onEnd() { catchFlake.visible = false; }},
    doubleTake: { dur: 1.8, exprAt: [[0, 'neutral'], [0.85, 'surprised']], ch: {
      headYawAdd(lt) {
        if (lt < 0.16) return 0.55 * sstep(lt / 0.16);
        if (lt < 0.55) return 0.55;
        if (lt < 0.72) return 0.55 * (1 - sstep((lt - 0.55) / 0.17));
        return 0;
      },
      gazeCam(lt) {
        if (lt < 0.85) return 0;
        return Math.min(sstep((lt - 0.85) / 0.15), sstep((1.8 - lt) / 0.35));
      },
      bodyZ(lt) { return (lt > 0.8 && lt < 1.5) ? -0.055 * Math.sin((lt - 0.8) / 0.7 * Math.PI) : 0; },
      bodySquash(lt) { return (lt > 0.8 && lt < 1.1) ? -0.03 * Math.sin((lt - 0.8) / 0.3 * Math.PI) : 0; }
    }},
    bow: { dur: 2.6, ch: {
      bodyPitchAdd(lt) {
        if (lt < 0.22) return -0.05 * sstep(lt / 0.22);           // anticipation rise
        if (lt < 0.85) return -0.05 + 0.37 * sstep((lt - 0.22) / 0.63);
        if (lt < 1.8) return 0.32;
        if (lt < 2.45) return 0.32 * (1 - sstep((lt - 1.8) / 0.65));
        return 0;
      },
      armRz(lt) { return -0.40 * envA(lt, 2.6, 0.5, 0.5); },
      armLz(lt) { return 0.40 * envA(lt, 2.6, 0.5, 0.5); },
      headPitchAdd(lt) { return 0.16 * envA(lt, 2.6, 0.5, 0.5); }
    }},
    // Looping groove — runs until stopGesture('dance') (or a
    // 14 s safety auto-stop in the engine). Channel functions
    // receive the loop weight w (ramps in/out) as 3rd argument.
    dance: { dur: Infinity, ch: {
      bodyRollAdd(lt, t, w) { return Math.sin(t * 7.22) * 0.055 * w; },
      bodyY(lt, t, w) { return Math.abs(Math.sin(t * 7.22)) * 0.032 * w; },
      armRz(lt, t, w) { return (0.55 + Math.sin(t * 7.22) * 0.50) * w; },
      armLz(lt, t, w) { return -(0.55 - Math.sin(t * 7.22) * 0.50) * w; },
      elbRz(lt, t, w) { return (-0.30 + Math.sin(t * 7.22) * 0.20) * w; },
      elbLz(lt, t, w) { return (0.30 - Math.sin(t * 7.22) * 0.20) * w; },
      headRollAdd(lt, t, w) { return Math.sin(t * 7.22 + 0.7) * 0.06 * w; },
      bodySquash(lt, t, w) { return (0.5 + 0.5 * Math.sin(t * 14.44)) * 0.02 * w; }
    }}
  };

  function startGesture(name) {
    const def = GESTURES[name];
    if (!def) return false;
    const chans = def.ch ? Object.keys(def.ch) : [];
    for (let i = gestures.length - 1; i >= 0; i--) {
      const g = gestures[i];
      const overlap = g.def === def ||
        (g.def.ch && chans.some(c => c in g.def.ch));
      if (overlap) {
        if (g.def.onEnd) { try { g.def.onEnd(g); } catch (e) {} }
        gestures.splice(i, 1);
      }
    }
    const g = { name, def, t0: elapsed, endAt: 0, phase: 0, exprNow: null };
    gestures.push(g);
    if (def.onStart) def.onStart(g);
    return true;
  }

  function stopGesture(name) {
    for (const g of gestures) {
      if (g.name !== name) continue;
      if (g.def.dur === Infinity) { if (!g.endAt) g.endAt = elapsed + 0.4; }
      else g.t0 = -1e9;   // finite gesture: engine retires it next frame
    }
  }

  // Evaluate all active gestures into the channel map CH and set
  // exprOverride. Runs once per frame, before the pose is applied.
  const CH = {};
  function evalGestures(t) {
    for (const k in CH) delete CH[k];
    exprOverride = null;
    // retire finished gestures first
    for (let i = gestures.length - 1; i >= 0; i--) {
      const g = gestures[i], lt = t - g.t0;
      const done = g.t0 < -1e8 ||
        (g.def.dur !== Infinity && lt >= g.def.dur) ||
        (g.def.dur === Infinity && g.endAt && t >= g.endAt);
      if (done) {
        if (g.def.onEnd) { try { g.def.onEnd(g); } catch (e) {} }
        gestures.splice(i, 1);
      } else if (g.def.dur === Infinity && !g.endAt && lt > 14) {
        g.endAt = t + 0.4;   // safety: a forgotten dance winds down
      }
    }
    for (const g of gestures) {
      const lt = t - g.t0;
      const w = g.def.dur === Infinity
        ? Math.min(sstep(lt / 0.45), g.endAt ? sstep((g.endAt - t) / 0.4) : 1)
        : 1;
      if (g.def.ch) {
        for (const name in g.def.ch) {
          CH[name] = (CH[name] || 0) + g.def.ch[name](lt, t, w);
        }
      }
      if (g.def.update) g.def.update(lt, t, g);
      if (g.exprNow) exprOverride = g.exprNow;
      else if (g.def.exprAt) {
        for (const [tt, nm] of g.def.exprAt) if (lt >= tt) exprOverride = nm;
      } else if (g.def.expr) exprOverride = g.def.expr;
    }
  }

  // ============================================================
  // Animation state + the frame loop
  // ============================================================
  const S = {
    state: 'idle',            // idle | listening | thinking | speaking
    expression: 'neutral',
    mouthTarget: 0, mouth: 0,
    attention: 0,
    running: false, raf: 0,
    ready: false,
    fps: 60, pixelRatio: prCur
  };
  const clock = new THREE.Clock(false);
  let elapsed = 0;
  let gazeYaw = 0, gazePitch = 0, wanderYaw = 0, wanderPitch = 0, nextWander = 0;
  let blinkStart = -1, nextBlink = 1800;
  let cheekSm = 0, tiltLSm = 0, tiltRSm = 0;
  let armRzSm = 0, armLzSm = 0, armRxSm = 0, armLxSm = 0;
  let flutterT0 = -1e9, nextFlutter = 9000;
  let glanceT0 = -1e9, nextGlance = 14000;   // idle fourth-wall glances
  let lastInteract = -1e9;    // seconds; drift allowed from the start
  controls.addEventListener('start', () => { lastInteract = elapsed; });

  // fps tracking for dynamic resolution
  let fpsEMA = 60, lastResCheck = 0, goodStreak = 0;

  function exprDef() {
    return EXPRESSIONS[exprOverride || S.expression] || EXPRESSIONS.neutral;
  }

  // Where the head must aim to look INTO the camera (the camera
  // orbits, so this is computed live, clamped to a natural range).
  function cameraGaze() {
    const dx = camera.position.x, dz = camera.position.z;
    const yaw = Math.max(-0.7, Math.min(0.7, Math.atan2(dx, dz)));
    const dh = Math.max(1, Math.hypot(dx, dz));
    const pitch = Math.max(-0.30, Math.min(0.35,
      -Math.atan2(camera.position.y - 3.1, dh) * 0.75));
    return { yaw, pitch };
  }

  function tick() {
    if (!S.running) return;
    S.raf = requestAnimationFrame(tick);
    const rawDt = clock.getDelta();
    const dt = Math.min(rawDt, 0.05);
    elapsed += dt;
    const t = elapsed;
    const nowMs = t * 1000;

    // ---- dynamic resolution: protect the frame rate on the
    // hours-long Meet run; step down on sag, back up on headroom
    if (rawDt > 0.0001) fpsEMA += ((1 / rawDt) - fpsEMA) * 0.04;
    S.fps = fpsEMA;
    if (t - lastResCheck > 2.5) {
      lastResCheck = t;
      if (fpsEMA < 45 && prCur > 1.25) {
        prCur = Math.max(1.25, prCur - 0.25);
        renderer.setPixelRatio(prCur);
        renderer.setSize(W(), H());
        S.pixelRatio = prCur;
        goodStreak = 0;
      } else if (fpsEMA > 57) {
        goodStreak++;
        if (goodStreak >= 3 && prCur < PR_MAX) {
          prCur = Math.min(PR_MAX, prCur + 0.25);
          renderer.setPixelRatio(prCur);
          renderer.setSize(W(), H());
          S.pixelRatio = prCur;
          goodStreak = 0;
        }
      } else goodStreak = 0;
    }

    evalGestures(t);
    const ex = exprDef();
    const speaking = S.state === 'speaking';
    const listening = S.state === 'listening';
    const thinking = S.state === 'thinking';

    // ---- mouth level (fast attack, slower release); gestures
    // can boost it (laugh, snowCatch) or chatter it (shiver) ----
    S.mouth += (S.mouthTarget - S.mouth) * (1 - Math.exp(-dt * (S.mouthTarget > S.mouth ? 26 : 14)));
    if (S.mouth < 0.003 && S.mouthTarget === 0) S.mouth = 0;
    let mouthLevel = Math.max(S.mouth, CH.mouthBoost || 0);
    if (CH.tremble) mouthLevel = Math.max(mouthLevel,
      (CH.tremble) * (0.30 + 0.25 * Math.sin(t * 34)));

    // ---- gaze: wander + expression bias + state steer, blended
    // toward the camera by gazeCam gestures / idle glances ----
    if (S.state === 'idle' && nowMs >= nextWander) {
      wanderYaw = (Math.random() * 2 - 1) * 0.30;
      wanderPitch = (Math.random() * 2 - 1) * 0.10;
      nextWander = nowMs + 1800 + Math.random() * 2400;
    }
    // idle fourth-wall glance: every ~16–32 s his eyes find the
    // camera for a beat and he smiles with his cheeks
    let glanceEnv = 0;
    if (S.state === 'idle') {
      if (nowMs > nextGlance) {
        glanceT0 = nowMs;
        nextGlance = nowMs + 16000 + Math.random() * 16000;
      }
      const gp = (nowMs - glanceT0) / 1700;
      if (gp >= 0 && gp < 1) glanceEnv = Math.sin(gp * Math.PI);
    }
    let targetYaw = ex.gazeBias.x * 0.022 + (S.state === 'idle' ? wanderYaw : 0);
    let targetPitch = ex.gazeBias.y * 0.02 + (S.state === 'idle' ? wanderPitch : 0);
    if (listening) targetYaw += S.attention * 0.26;
    if (S.expression === 'sleepy' && !exprOverride) targetPitch += 0.05;
    const camW = Math.max(CH.gazeCam || 0, glanceEnv);
    if (camW > 0.001) {
      const cg = cameraGaze();
      targetYaw = lerp(targetYaw, cg.yaw, camW);
      targetPitch = lerp(targetPitch, cg.pitch, camW);
    }
    targetPitch += CH.gazePitchAdd || 0;
    const gk = 1 - Math.exp(-dt * 5.5);
    gazeYaw += (targetYaw - gazeYaw) * gk;
    gazePitch += (targetPitch - gazePitch) * gk;
    head.rotation.y = gazeYaw + (CH.headYawAdd || 0);
    head.rotation.x = gazePitch + (CH.headPitchAdd || 0);
    const tiltT = (thinking ? 0.045 : 0) + gazeYaw * 0.10 + (CH.headRollAdd || 0);
    head.rotation.z += (tiltT - head.rotation.z) * (1 - Math.exp(-dt * 5));

    // ---- blink (150 ms; sleepy slower and longer; ~1 in 5
    // blinks is a double blink) ----
    let blink = 1;
    if (blinkStart < 0 && nowMs >= nextBlink) blinkStart = nowMs;
    if (blinkStart >= 0) {
      const sleepyNow = (exprOverride || S.expression) === 'sleepy';
      const dur = sleepyNow ? 320 : 150;
      const p = (nowMs - blinkStart) / dur;
      if (p >= 1) {
        blinkStart = -1;
        nextBlink = nowMs + (Math.random() < 0.22 ? 170 :
          (sleepyNow ? 1600 : 2300) + Math.random() * 3000);
      } else {
        blink = 1 - Math.sin(Math.min(p, 1) * Math.PI) * 0.92;
      }
    }
    const lidFactor = 1 - ex.lid * 0.55;
    eyeL.scale.y = ex.eyeL * lidFactor * blink;
    eyeR.scale.y = ex.eyeR * lidFactor * blink;
    // eye tilt (the eyebrow equivalent) + cross-eye for snowCatch
    tiltLSm += ((ex.tiltL || 0) - tiltLSm) * (1 - Math.exp(-dt * 8));
    tiltRSm += ((ex.tiltR || 0) - tiltRSm) * (1 - Math.exp(-dt * 8));
    eyeL.rotation.z = tiltLSm;
    eyeR.rotation.z = tiltRSm;
    const cross = CH.crossEye || 0;
    eyeL.position.x = -0.21 + cross * 0.07;
    eyeR.position.x = 0.21 - cross * 0.07;

    // ---- cheeks rise with the expression ----
    cheekSm += ((ex.cheek || 0) - cheekSm) * (1 - Math.exp(-dt * 7));
    for (const ch of cheeks) {
      ch.position.y = -0.09 + cheekSm * 0.035;
      ch.scale.set(1 + cheekSm * 0.22, 0.55 + cheekSm * 0.16, 0.35);
    }
    cheekMat.opacity = 0.30 + cheekSm * 0.34 + glanceEnv * 0.08;

    // ---- body: bigger idle sway, slow weight shifts, listening
    // lean, speaking bob — plus every gesture channel ----
    const swayAmp = S.state === 'idle' ? 0.020 : 0.007;
    const weightPhase = t * (2 * Math.PI / 23);
    chill.rotation.z = Math.sin(t * (2 * Math.PI / 9)) * swayAmp +
      Math.sin(weightPhase + 0.9) * 0.008 +
      (listening ? -S.attention * 0.028 : 0) + (CH.bodyRollAdd || 0);
    chill.rotation.x = (listening ? 0.018 : 0) + (CH.bodyPitchAdd || 0);
    const breathe = 1 + Math.sin(t * 1.4) * 0.006;
    midBall.scale.y = 0.97 * breathe;
    bottomBall.scale.y = 0.94 * (1 + Math.sin(t * 1.4 + 0.4) * 0.004);
    const trembleX = (CH.tremble || 0) * Math.sin(t * 45) * 0.013;
    chill.position.y = (speaking ? Math.abs(Math.sin(t * 10)) * mouthLevel * 0.035 : 0) +
      (CH.bodyY || 0);
    chill.position.x = Math.sin(weightPhase) * 0.055 + (CH.bodyX || 0) + trembleX;
    chill.position.z = CH.bodyZ || 0;
    const sq = CH.bodySquash || 0;
    chill.scale.set(1 - sq * 0.6, 1 + sq, 1 - sq * 0.6);
    if (CH.tremble) head.rotation.x += Math.sin(t * 39) * 0.010 * CH.tremble;

    // ---- arms: rest pose + gesture channels (shoulders lightly
    // smoothed; the gestures carry their own easing) ----
    const ak = 1 - Math.exp(-dt * 16);
    armRzSm += ((CH.armRz || 0) - armRzSm) * ak;
    armLzSm += ((CH.armLz || 0) - armLzSm) * ak;
    armRxSm += ((CH.armRx || 0) - armRxSm) * ak;
    armLxSm += ((CH.armLx || 0) - armLxSm) * ak;
    armR.g.rotation.z = -2.15 + armRzSm;
    armL.g.rotation.z = 2.15 + armLzSm + Math.sin(t * 0.7) * 0.03;
    armR.g.rotation.x = armRxSm;
    armL.g.rotation.x = armLxSm;
    armR.fore.rotation.z = -0.10 + (CH.elbRz || 0);
    armL.fore.rotation.z = 0.10 + (CH.elbLz || 0);
    armR.fore.rotation.x = 0.15 + (CH.elbRx || 0);
    armL.fore.rotation.x = 0.15 + (CH.elbLx || 0);

    // ---- scarf: idle sway + flutter bursts; shiver wraps it
    // tighter, scarfAdjust gives it a pulse ----
    if (nowMs > nextFlutter) {
      flutterT0 = nowMs;
      nextFlutter = nowMs + 26000 + Math.random() * 20000;
    }
    let flutter = 0;
    if (nowMs - flutterT0 < 2200) {
      const p = (nowMs - flutterT0) / 2200;
      flutter = Math.sin(p * Math.PI) * Math.sin(t * 10) * 0.10;
    }
    if (speaking) flutter += Math.sin(t * 7) * 0.025;
    const wrap = CH.scarfWrap || 0;
    tailPivot.rotation.x = Math.sin(t * 1.25) * 0.07 + flutter + wrap * 0.5;
    tailPivot.rotation.z = Math.sin(t * 0.9) * 0.05 + flutter * 0.5;
    const scarfScale = (1 - 0.05 * wrap) * (1 + 0.04 * (CH.scarfPulse || 0));
    scarf.scale.set(scarfScale, 1, scarfScale);

    // ---- mouth: coals rearrange per expression; the open mesh
    // takes over for speaking / open / yawn expressions ----
    const wantOpen = speaking || ex.mouth === 'open' || ex.mouth === 'yawn';
    let level = mouthLevel;
    if (!speaking && ex.mouth === 'open')
      level = Math.max(level, 0.45 + 0.30 * (0.5 + 0.5 * Math.sin(t * 9)));
    if (!speaking && ex.mouth === 'yawn') level = Math.max(level, 0.34);
    openMouth.visible = wantOpen;
    tongue.visible = wantOpen && level > 0.35;
    if (wantOpen) {
      openMouth.scale.set(0.19, 0.04 + level * 0.155, 0.075);
    }
    const targets = coalTargets(ex);
    const ck = 1 - Math.exp(-dt * 10);
    for (let i = 0; i < 7; i++) {
      coalPos[i].lerp(targets[i], ck);
      mouthCoals[i].position.copy(coalPos[i]);
      mouthCoals[i].visible = !wantOpen;
    }

    // ---- cottage windows: a warm, living flicker ----
    const flick = 1.9 + Math.sin(t * 11.3) * 0.10 + Math.sin(t * 27.7 + 1.3) * 0.07;
    glassMat.emissiveIntensity = flick;
    cottageGlow.intensity = 7 * (flick / 1.9);

    // ---- chimney smoke ----
    const top = cottageRef.userData.chimneyTop;
    for (const sm of smokePuffs) {
      const age = ((t * 0.16) + sm.userData.phase) % 1;
      sm.position.set(top.x + age * age * 1.1 + Math.sin(t * 0.8 + sm.userData.phase * 9) * 0.12 * age,
                      top.y + age * 2.3,
                      top.z + age * 0.3);
      const sc = 0.55 + age * 1.7;
      sm.scale.set(sc, sc, 1);
      sm.material.opacity = 0.30 * Math.sin(Math.min(age * 3, 1) * Math.PI * 0.5) * (1 - age);
    }

    // ---- falling snow (both size classes) ----
    for (const sys of snowSystems) {
      const p = sys.geo.attributes.position.array;
      for (let i = 0; i < sys.count; i++) {
        p[i * 3 + 1] -= sys.speed[i] * dt;
        p[i * 3] += Math.sin(t * 0.7 + i * 1.7) * dt * 0.25;
        if (p[i * 3 + 1] < 0) {
          p[i * 3 + 1] = 22;
          p[i * 3] = (Math.random() * 2 - 1) * 24;
          p[i * 3 + 2] = (Math.random() * 2 - 1) * 24;
        }
      }
      sys.geo.attributes.position.needsUpdate = true;
    }
    sparkle.material.opacity = 0.62 + Math.sin(t * 2.3) * 0.20;

    // ---- camera drift: slow auto-orbit while idle and untouched
    // for a minute (a fresh page counts as untouched) ----
    controls.autoRotate = (S.state === 'idle' && (t - lastInteract) > 60) ||
                          (S.state === 'idle' && lastInteract < -100);
    controls.update();
    renderer.render(scene, camera);
    if (!S.ready) S.ready = true;
  }

  function onResize() {
    const w = W(), h = H();
    if (!w || !h) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  }
  window.addEventListener('resize', onResize);
  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(onResize);
    ro.observe(container);
  }

  const api = {
    ready: false,
    setState(name) {
      if (['idle', 'listening', 'thinking', 'speaking'].indexOf(name) >= 0) S.state = name;
    },
    setExpression(name) {
      const n = EXPR_ALIASES[name] || name;
      if (EXPRESSIONS[n]) S.expression = n;
    },
    setMouthLevel(v) {
      S.mouthTarget = Math.min(1, Math.max(0, +v || 0));
    },
    setAttention(dir) {
      S.attention = dir > 0 ? 1 : (dir < 0 ? -1 : 0);
    },
    wave() { startGesture('wave'); },
    gesture(name) { return startGesture(name); },
    stopGesture(name) { stopGesture(name); },
    start() {
      if (S.running) return;
      S.running = true;
      clock.start();
      tick();
    },
    stop() {
      S.running = false;
      if (S.raf) cancelAnimationFrame(S.raf);
      clock.stop();
    },
    _state: S,
    _dispose() {
      api.stop();
      window.removeEventListener('resize', onResize);
      if (ro) ro.disconnect();
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container)
        container.removeChild(renderer.domElement);
    }
  };
  Object.defineProperty(api, 'ready', { get: () => S.ready });

  api.start();
  if (typeof window !== 'undefined' && window.Snowman3D)
    window.Snowman3D._inst = api;
  return api;
}

// Facade: window.Snowman3D exists from import time; its methods
// delegate to the most recently created instance (no-ops before).
if (typeof window !== 'undefined') {
  window.Snowman3D = {
    _inst: null,
    create: createSnowman3D,
    setState(...a) { if (this._inst) this._inst.setState(...a); },
    setExpression(...a) { if (this._inst) this._inst.setExpression(...a); },
    setMouthLevel(...a) { if (this._inst) this._inst.setMouthLevel(...a); },
    setAttention(...a) { if (this._inst) this._inst.setAttention(...a); },
    wave() { if (this._inst) this._inst.wave(); },
    gesture(...a) { return this._inst ? this._inst.gesture(...a) : false; },
    stopGesture(...a) { if (this._inst) this._inst.stopGesture(...a); },
    start() { if (this._inst) this._inst.start(); },
    stop() { if (this._inst) this._inst.stop(); },
    get ready() { return !!(this._inst && this._inst.ready); }
  };
}

export default createSnowman3D;
