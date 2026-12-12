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
 *   s.wave()                // callers drive the cadence (the stage
 *                           // forwards its own 16–28 s attract
 *                           // schedule + greeting waves)
 *   s.start() / s.stop()
 *   s.ready                 // true once the first frame rendered
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

// Expressions — the same set as the 2D stage build, translated to 3D:
// mouth coals follow the 2D coalArc formula (curve/smirK), eyes take
// per-eye rest scales, lid lowers the eyes, gazeBias steers the head.
const EXPRESSIONS = {
  neutral:   { mouth: 'arc',  curve: 3,   lid: 0,    eyeL: 1,    eyeR: 1,    smirk: 0, gazeBias: { x: 0,  y: 0 } },
  happy:     { mouth: 'arc',  curve: 7,   lid: 0,    eyeL: 1,    eyeR: 1,    smirk: 0, gazeBias: { x: 0,  y: 0 } },
  laughing:  { mouth: 'open', curve: 0,   lid: 0.15, eyeL: 0.92, eyeR: 0.92, smirk: 0, gazeBias: { x: 0,  y: -1 } },
  thinking:  { mouth: 'flat', curve: 0,   lid: 0,    eyeL: 1,    eyeR: 1,    smirk: 0, gazeBias: { x: 7,  y: -4 } },
  surprised: { mouth: 'o',    curve: 0,   lid: 0,    eyeL: 1.14, eyeR: 1.14, smirk: 0, gazeBias: { x: 0,  y: -2 } },
  sleepy:    { mouth: 'yawn', curve: 0,   lid: 0.62, eyeL: 1,    eyeR: 1,    smirk: 0, gazeBias: { x: 0,  y: 2 } },
  wink:      { mouth: 'arc',  curve: 6,   lid: 0,    eyeL: 1,    eyeR: 0.07, smirk: 2, gazeBias: { x: 0,  y: 0 } },
  smug:      { mouth: 'arc',  curve: 5,   lid: 0.28, eyeL: 0.94, eyeR: 0.94, smirk: 5, gazeBias: { x: 3,  y: 1 } },
  curious:   { mouth: 'arc',  curve: 1.5, lid: 0,    eyeL: 1.06, eyeR: 1.06, smirk: 0, gazeBias: { x: -6, y: -3 } }
};
const EXPR_ALIASES = { bigSmile: 'laughing', laugh: 'laughing', bigsmile: 'laughing' };

function softCircleTexture(inner, outer) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 2, 32, 32, 30);
  grad.addColorStop(0, inner);
  grad.addColorStop(1, outer);
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  return tex;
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

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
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

  // ---- lights: warm key, cool fill, sky/ground bounce ----
  scene.add(new THREE.HemisphereLight(0xcfe4ff, 0xf4f8ff, 0.85));
  const key = new THREE.DirectionalLight(0xffe2b0, 1.7);
  key.position.set(7, 10, 5);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.camera.left = -13; key.shadow.camera.right = 13;
  key.shadow.camera.top = 13; key.shadow.camera.bottom = -13;
  key.shadow.camera.near = 2; key.shadow.camera.far = 32;
  key.shadow.bias = -0.0006;
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xa9c6ff, 0.45);
  fill.position.set(-8, 5, -6);
  scene.add(fill);

  // ---- sky dome ----
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(80, 24, 14),
    new THREE.MeshBasicMaterial({ map: skyTexture(), side: THREE.BackSide, fog: false })
  );
  scene.add(sky);

  // ---- shared materials ----
  const snowMat  = new THREE.MeshStandardMaterial({ color: 0xf7fafc, roughness: 0.88, metalness: 0.0 });
  const coalMat  = new THREE.MeshStandardMaterial({ color: 0x1d1f24, roughness: 0.38, metalness: 0.12 });
  const carrotMat = new THREE.MeshStandardMaterial({ color: 0xf5821f, roughness: 0.62, flatShading: true });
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
  const cheekMat = new THREE.MeshStandardMaterial({ color: 0xf6a8b8, roughness: 1.0, transparent: true, opacity: 0.5 });

  // ---- ground: undulating snowfield + sparkle ----
  {
    const geo = new THREE.PlaneGeometry(90, 90, 88, 88);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      pos.setY(i, groundY(pos.getX(i), pos.getZ(i)));
    }
    geo.computeVertexNormals();
    const ground = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xf2f7fd, roughness: 1.0 }));
    ground.receiveShadow = true;
    scene.add(ground);

    const n = 260, sp = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, r = 3.5 + Math.random() * 22;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      sp[i * 3] = x; sp[i * 3 + 1] = groundY(x, z) + 0.03; sp[i * 3 + 2] = z;
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
    var sparkle = new THREE.Points(sg, new THREE.PointsMaterial({
      color: 0xffffff, size: 0.075, transparent: true, opacity: 0.75, depthWrite: false }));
    scene.add(sparkle);
  }

  // ============================================================
  // Chill himself
  // ============================================================
  const chill = new THREE.Group();
  scene.add(chill);

  function snowBall(r, sx, sy, sz) {
    const m = new THREE.Mesh(roughen(new THREE.SphereGeometry(r, 40, 28), 0.010), snowMat);
    m.scale.set(sx, sy, sz);
    m.castShadow = true; m.receiveShadow = true;
    return m;
  }
  const bottomBall = snowBall(1.02, 1, 0.94, 1); bottomBall.position.y = 0.95; chill.add(bottomBall);
  const midBall = snowBall(0.76, 1, 0.97, 1);    midBall.position.y = 2.02;    chill.add(midBall);

  // coal buttons down the front
  for (const [y, z] of [[2.24, 0.70], [1.86, 0.735], [1.18, 0.94], [0.74, 0.99]]) {
    const b = new THREE.Mesh(new THREE.SphereGeometry(0.06, 14, 10), coalMat);
    b.position.set(0, y, z);
    b.scale.z = 0.55;
    chill.add(b);
  }

  // ---- arms: pivot groups at the shoulders; geometry runs +Y
  // from the pivot so rotation.z swings the whole stick. ----
  function makeArm(side) {
    const g = new THREE.Group();
    g.position.set(0.70 * side, 2.30, 0);
    const main = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.046, 1.18, 7), trunkMat);
    main.geometry.translate(0, 0.59, 0);
    main.castShadow = true;
    g.add(main);
    for (const s of [-1, 1]) {
      const finger = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.022, 0.34, 6), trunkMat);
      finger.geometry.translate(0, 0.17, 0);
      finger.position.set(0, 0.94, 0);
      finger.rotation.z = s * 0.55;
      finger.castShadow = true;
      g.add(finger);
    }
    g.rotation.z = side * 2.15 * -1; // rest: down and out
    chill.add(g);
    return g;
  }
  const armR = makeArm(1);    // screen-right arm — the waver
  const armL = makeArm(-1);
  armR.rotation.z = -2.15;
  armL.rotation.z = 2.15;

  // ---- scarf: neck torus + hanging tail on a flutter pivot ----
  const scarf = new THREE.Mesh(new THREE.TorusGeometry(0.44, 0.125, 12, 28), scarfMat);
  scarf.rotation.x = Math.PI / 2;
  scarf.position.y = 2.60;
  scarf.castShadow = true;
  chill.add(scarf);
  const scarfStripe = new THREE.Mesh(new THREE.TorusGeometry(0.445, 0.045, 8, 28), scarfDark);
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
    const ball = new THREE.Mesh(new THREE.SphereGeometry(0.058, 16, 12), coalMat);
    ball.scale.set(1, 1.25, 0.6);
    g.add(ball);
    const hi = new THREE.Mesh(new THREE.SphereGeometry(0.017, 8, 8),
      new THREE.MeshBasicMaterial({ color: 0xffffff }));
    hi.position.set(0.018, 0.030, 0.042);
    g.add(hi);
    head.add(g);
    return g;
  }
  const eyeL = makeEye(-1), eyeR = makeEye(1);

  // carrot nose: cone tipped forward, slight droop and bend
  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.085, 0.68, 14), carrotMat);
  nose.geometry.translate(0, 0.34, 0);
  nose.rotation.x = Math.PI / 2 + 0.16;
  nose.rotation.z = -0.05;
  nose.position.set(0, -0.01, 0.50);
  nose.castShadow = true;
  head.add(nose);

  // rosy cheeks
  for (const s of [-1, 1]) {
    const ch = new THREE.Mesh(new THREE.SphereGeometry(0.09, 12, 10), cheekMat);
    ch.scale.set(1, 0.55, 0.35);
    ch.position.set(0.335 * s, -0.09, 0.415);
    head.add(ch);
  }

  // mouth: 7 coal beads whose arrangement IS the expression, plus
  // an open-mouth mesh for speaking / laughing / yawning.
  const mouthCoals = [];
  {
    const cg = new THREE.SphereGeometry(0.030, 10, 8);
    for (let i = 0; i < 7; i++) {
      const m = new THREE.Mesh(cg, coalMat);
      head.add(m);
      mouthCoals.push(m);
    }
  }
  const openMouth = new THREE.Mesh(new THREE.SphereGeometry(1, 18, 12), mouthMat);
  openMouth.position.set(0, -0.205, 0.465);
  head.add(openMouth);
  const tongue = new THREE.Mesh(new THREE.SphereGeometry(1, 12, 8), tongueMat);
  tongue.scale.set(0.085, 0.028, 0.04);
  tongue.position.set(0, -0.245, 0.50);
  head.add(tongue);

  const MOUTH_Y = -0.205;
  function coalTargets(ex) {
    const out = [];
    if (ex.mouth === 'o') {
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * Math.PI * 2;
        out.push(new THREE.Vector3(Math.cos(a) * 0.048, MOUTH_Y + Math.sin(a) * 0.048, 0.52));
      }
      return out;
    }
    const curve = ex.mouth === 'flat' ? 0 : ex.curve;
    for (let i = 0; i < 7; i++) {
      const t = (i / 6) * 2 - 1;
      const x = t * 0.20 + (ex.smirk || 0) * 0.008;
      const y = MOUTH_Y - (curve * (1 - t * t) + Math.abs(t) * 1.2) * 0.0085;
      const z = Math.sqrt(Math.max(0.06, 0.545 * 0.545 - x * x - y * y));
      out.push(new THREE.Vector3(x, y, z));
    }
    return out;
  }
  let coalPos = coalTargets(EXPRESSIONS.neutral);
  for (let i = 0; i < 7; i++) mouthCoals[i].position.copy(coalPos[i]);

  // ============================================================
  // The cottage — warm windows, snow-capped roof, smoking chimney
  // ============================================================
  const smokePuffs = [];
  {
    const cottage = new THREE.Group();
    cottage.position.set(-5.8, groundY(-5.8, -7.0) - 0.04, -7.0);
    cottage.rotation.y = 0.55;
    scene.add(cottage);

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
    const knob = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 8),
      new THREE.MeshStandardMaterial({ color: 0xd9a441, roughness: 0.35, metalness: 0.7 }));
    knob.position.set(0.36, 0.59, 1.42);
    cottage.add(knob);

    const glassMat = new THREE.MeshStandardMaterial({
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

    const glow = new THREE.PointLight(0xffb45e, 7, 8, 2);
    glow.position.set(0.2, 1.4, 2.4);
    cottage.add(glow);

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
    var cottageRef = cottage;
  }

  // ---- snow-dusted pines ----
  function makePine(scale) {
    const g = new THREE.Group();
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.14, 0.7, 7), trunkMat);
    trunk.position.y = 0.35;
    trunk.castShadow = true;
    g.add(trunk);
    for (let i = 0; i < 3; i++) {
      const r = 1.06 - i * 0.27, h = 1.18, y = 0.88 + i * 0.64;
      const cone = new THREE.Mesh(new THREE.ConeGeometry(r, h, 10), pineMat);
      cone.position.y = y + h / 2 - 0.1;
      cone.castShadow = true;
      g.add(cone);
      const cap = new THREE.Mesh(new THREE.ConeGeometry(r * 0.55, h * 0.52, 10), snowMat);
      cap.position.y = y + h * 0.72;
      g.add(cap);
    }
    g.scale.setScalar(scale);
    return g;
  }
  const treeSpots = [
    [-10.5, -5.5, 1.35], [-13, -9.5, 1.6], [-8.5, -12.5, 1.15], [-3.2, -14.5, 1.45],
    [3.8, -12, 1.2], [8.5, -9.5, 1.5], [11.5, -4.5, 1.1], [13.5, 1.5, 1.4],
    [10, -14, 1.65], [-14.5, 1.0, 1.25], [-7.5, 3.0, 1.5], [8.8, 4.0, 1.3]
  ];
  for (const [x, z, s] of treeSpots) {
    const pine = makePine(s);
    pine.position.set(x, groundY(x, z) - 0.05, z);
    pine.rotation.y = (x * 37.7 + z * 13.1) % (Math.PI * 2);
    scene.add(pine);
  }

  // ---- lamppost with a warm lamp ----
  {
    const lamp = new THREE.Group();
    lamp.position.set(3.7, groundY(3.7, -3.6), -3.6);
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x2b3440, roughness: 0.6, metalness: 0.4 });
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.075, 2.7, 8), poleMat);
    pole.position.y = 1.35;
    pole.castShadow = true;
    lamp.add(pole);
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.13, 12, 10),
      new THREE.MeshStandardMaterial({ color: 0x554411, emissive: 0xffd9a0, emissiveIntensity: 2.4 }));
    bulb.position.y = 2.78;
    lamp.add(bulb);
    const cap = new THREE.Mesh(new THREE.ConeGeometry(0.24, 0.18, 10), poleMat);
    cap.position.y = 2.95;
    lamp.add(cap);
    const lampLight = new THREE.PointLight(0xffc98a, 6, 8.5, 2);
    lampLight.position.y = 2.78;
    lamp.add(lampLight);
    scene.add(lamp);
  }

  // ---- falling snow ----
  const FLAKES = 420;
  const flakePos = new Float32Array(FLAKES * 3);
  const flakeSpeed = new Float32Array(FLAKES);
  for (let i = 0; i < FLAKES; i++) {
    flakePos[i * 3] = (Math.random() * 2 - 1) * 24;
    flakePos[i * 3 + 1] = Math.random() * 22;
    flakePos[i * 3 + 2] = (Math.random() * 2 - 1) * 24;
    flakeSpeed[i] = 0.55 + Math.random() * 0.85;
  }
  const flakeGeo = new THREE.BufferGeometry();
  flakeGeo.setAttribute('position', new THREE.BufferAttribute(flakePos, 3));
  const fallingSnow = new THREE.Points(flakeGeo, new THREE.PointsMaterial({
    map: softCircleTexture('rgba(255,255,255,1)', 'rgba(255,255,255,0)'),
    color: 0xffffff, size: 0.16, transparent: true, opacity: 0.9,
    depthWrite: false, sizeAttenuation: true }));
  scene.add(fallingSnow);

  // ============================================================
  // Animation state
  // ============================================================
  const S = {
    state: 'idle',            // idle | listening | thinking | speaking
    expression: 'neutral',
    mouthTarget: 0, mouth: 0,
    attention: 0,
    waveT0: -1e9,             // ms clock of the last wave() call
    running: false, raf: 0,
    ready: false
  };
  const clock = new THREE.Clock(false);
  let elapsed = 0;
  let gazeYaw = 0, gazePitch = 0, wanderYaw = 0, wanderPitch = 0, nextWander = 0;
  let blinkStart = -1, nextBlink = 1800;
  let armAng = -2.15;
  let flutterT0 = -1e9, nextFlutter = 9000;
  let lastInteract = -1e9;    // seconds; drift allowed from the start
  controls.addEventListener('start', () => { lastInteract = elapsed; });

  function exprDef() {
    return EXPRESSIONS[S.expression] || EXPRESSIONS.neutral;
  }

  function tick() {
    if (!S.running) return;
    S.raf = requestAnimationFrame(tick);
    const dt = Math.min(clock.getDelta(), 0.05);
    elapsed += dt;
    const t = elapsed;
    const nowMs = t * 1000;
    const ex = exprDef();
    const speaking = S.state === 'speaking';
    const listening = S.state === 'listening';
    const thinking = S.state === 'thinking';

    // ---- mouth level (fast attack, slower release) ----
    S.mouth += (S.mouthTarget - S.mouth) * (1 - Math.exp(-dt * (S.mouthTarget > S.mouth ? 26 : 14)));
    if (S.mouth < 0.003 && S.mouthTarget === 0) S.mouth = 0;

    // ---- gaze wander (idle only) + expression bias + state steer ----
    if (S.state === 'idle' && nowMs >= nextWander) {
      wanderYaw = (Math.random() * 2 - 1) * 0.30;
      wanderPitch = (Math.random() * 2 - 1) * 0.10;
      nextWander = nowMs + 1800 + Math.random() * 2400;
    }
    let targetYaw = ex.gazeBias.x * 0.022 + (S.state === 'idle' ? wanderYaw : 0);
    let targetPitch = ex.gazeBias.y * 0.02 + (S.state === 'idle' ? wanderPitch : 0);
    if (listening) targetYaw += S.attention * 0.26;
    if (S.expression === 'sleepy') targetPitch += 0.05;
    const gk = 1 - Math.exp(-dt * 5.5);
    gazeYaw += (targetYaw - gazeYaw) * gk;
    gazePitch += (targetPitch - gazePitch) * gk;
    head.rotation.y = gazeYaw;
    head.rotation.x = gazePitch;
    head.rotation.z += (((thinking) ? 0.045 : 0) + gazeYaw * 0.10 - head.rotation.z) * (1 - Math.exp(-dt * 5));

    // ---- blink (150 ms; sleepy slower and longer) ----
    let blink = 1;
    if (blinkStart < 0 && nowMs >= nextBlink) blinkStart = nowMs;
    if (blinkStart >= 0) {
      const dur = S.expression === 'sleepy' ? 320 : 150;
      const p = (nowMs - blinkStart) / dur;
      if (p >= 1) {
        blinkStart = -1;
        nextBlink = nowMs + (S.expression === 'sleepy' ? 1600 : 2300) + Math.random() * 3000;
      } else {
        blink = 1 - Math.sin(Math.min(p, 1) * Math.PI) * 0.92;
      }
    }
    const lidFactor = 1 - ex.lid * 0.55;
    eyeL.scale.y = ex.eyeL * lidFactor * blink;
    eyeR.scale.y = ex.eyeR * lidFactor * blink;

    // ---- body: sway, breathing, listening lean, speaking bob ----
    const swayAmp = S.state === 'idle' ? 0.011 : 0.006;
    chill.rotation.z = Math.sin(t * (2 * Math.PI / 9)) * swayAmp +
      (listening ? -S.attention * 0.028 : 0);
    chill.rotation.x = listening ? 0.018 : 0;
    const breathe = 1 + Math.sin(t * 1.4) * 0.006;
    midBall.scale.y = 0.97 * breathe;
    bottomBall.scale.y = 0.94 * (1 + Math.sin(t * 1.4 + 0.4) * 0.004);
    chill.position.y = speaking ? Math.abs(Math.sin(t * 10)) * S.mouth * 0.035 : 0;

    // ---- wave arm (1.9 s window, same shape as the 2D build) ----
    let armTarget = -2.15;
    if (nowMs - S.waveT0 < 1900) {
      armTarget = -0.82 + Math.sin((nowMs - S.waveT0) * (2 * Math.PI / 850)) * 0.17;
    }
    armAng += (armTarget - armAng) * (1 - Math.exp(-dt * 13));
    armR.rotation.z = armAng;
    armL.rotation.z = 2.15 + Math.sin(t * 0.7) * 0.03;

    // ---- scarf tail flutter ----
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
    tailPivot.rotation.x = Math.sin(t * 1.25) * 0.07 + flutter;
    tailPivot.rotation.z = Math.sin(t * 0.9) * 0.05 + flutter * 0.5;

    // ---- mouth: coals rearrange per expression; the open mesh
    // takes over for speaking / open / yawn expressions ----
    const wantOpen = speaking || ex.mouth === 'open' || ex.mouth === 'yawn';
    let level = S.mouth;
    if (!speaking && ex.mouth === 'open')
      level = Math.max(level, 0.45 + 0.30 * (0.5 + 0.5 * Math.sin(t * 9)));
    if (!speaking && ex.mouth === 'yawn') level = Math.max(level, 0.34);
    openMouth.visible = wantOpen;
    tongue.visible = wantOpen && level > 0.35;
    if (wantOpen) {
      openMouth.scale.set(0.165, 0.035 + level * 0.14, 0.065);
    }
    const targets = coalTargets(ex);
    const ck = 1 - Math.exp(-dt * 10);
    for (let i = 0; i < 7; i++) {
      coalPos[i].lerp(targets[i], ck);
      mouthCoals[i].position.copy(coalPos[i]);
      mouthCoals[i].visible = !wantOpen;
    }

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

    // ---- falling snow ----
    {
      const p = flakeGeo.attributes.position.array;
      for (let i = 0; i < FLAKES; i++) {
        p[i * 3 + 1] -= flakeSpeed[i] * dt;
        p[i * 3] += Math.sin(t * 0.7 + i * 1.7) * dt * 0.25;
        if (p[i * 3 + 1] < 0) {
          p[i * 3 + 1] = 22;
          p[i * 3] = (Math.random() * 2 - 1) * 24;
          p[i * 3 + 2] = (Math.random() * 2 - 1) * 24;
        }
      }
      flakeGeo.attributes.position.needsUpdate = true;
    }
    sparkle.material.opacity = 0.6 + Math.sin(t * 2.3) * 0.18;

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
    wave() { S.waveT0 = elapsed * 1000; },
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
    start() { if (this._inst) this._inst.start(); },
    stop() { if (this._inst) this._inst.stop(); },
    get ready() { return !!(this._inst && this._inst.ready); }
  };
}

export default createSnowman3D;
