/* ============================================================
   深空穿越 · DEEP SPACE DRIFT
   Three.js r128 · ESP32 + MPU6050 体感操控
   数据链路: MPU6050 -> ESP32 -> COM4 -> server.py -> /data
   ============================================================ */
(function () {
  'use strict';

  var THREE = window.THREE;
  if (!THREE) {
    document.body.insertAdjacentHTML('beforeend',
      '<div style="position:fixed;inset:0;display:flex;align-items:center;justify-content:center;color:#fff">Three.js 加载失败</div>');
    return;
  }

  var cv = document.getElementById('cv');
  var renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas: cv, antialias: true, powerPreference: 'high-performance' });
  } catch (e) {
    document.body.insertAdjacentHTML('beforeend',
      '<div style="position:fixed;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;padding:40px;text-align:center;line-height:1.8">当前浏览器环境不支持 WebGL。<br>请改用 Chrome 或 Edge 打开本页面。</div>');
    return;
  }

  var W = window.innerWidth || 1280;
  var H = window.innerHeight || 720;

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(W, H, false);
  renderer.outputEncoding = THREE.sRGBEncoding;
  cv.style.width = '100%';
  cv.style.height = '100%';

  var TAU = Math.PI * 2;

  function rand(a, b) { return a + Math.random() * (b - a); }
  function randi(a, b) { return Math.floor(a + Math.random() * (b - a + 1)); }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  function hexA(hex, a) {
    var h = hex.replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }

  /* ================= 场景 / 相机 / 灯光 ================= */
  var scene = new THREE.Scene();
  scene.background = new THREE.Color(0x03040b);
  scene.fog = new THREE.FogExp2(0x05070f, 0.0020);

  var camera = new THREE.PerspectiveCamera(60, W / H, 0.1, 900);
  camera.position.set(0, 1.5, 11.5);
  camera.lookAt(0, -0.3, -24);

  scene.add(new THREE.HemisphereLight(0x5f7cb8, 0x080a12, 0.85));

  var sunLight = new THREE.DirectionalLight(0xfff4e2, 1.45);
  sunLight.position.set(20, 26, 14);
  scene.add(sunLight);

  var rimLight = new THREE.DirectionalLight(0x5f8cff, 0.75);
  rimLight.position.set(-22, -12, 6);
  scene.add(rimLight);

  var shipLight = new THREE.PointLight(0x66ffe0, 1.6, 32);
  shipLight.position.set(0, 0, 2);
  scene.add(shipLight);

  /* ================= 环境反射（金属质感） ================= */
  function buildEnvironment() {
    var c = document.createElement('canvas');
    c.width = 512; c.height = 256;
    var g = c.getContext('2d');
    var grd = g.createLinearGradient(0, 0, 0, 256);
    grd.addColorStop(0, '#05080f');
    grd.addColorStop(0.40, '#132340');
    grd.addColorStop(0.50, '#6d90bd');
    grd.addColorStop(0.60, '#10203a');
    grd.addColorStop(1, '#04060c');
    g.fillStyle = grd;
    g.fillRect(0, 0, 512, 256);

    var spots = [
      [80, 55, 70, 'rgba(110,205,255,0.75)'],
      [320, 80, 60, 'rgba(255,200,130,0.60)'],
      [440, 190, 80, 'rgba(150,130,255,0.50)']
    ];
    for (var i = 0; i < spots.length; i++) {
      var s = spots[i];
      var rg = g.createRadialGradient(s[0], s[1], 0, s[0], s[1], s[2]);
      rg.addColorStop(0, s[3]);
      rg.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = rg;
      g.fillRect(s[0] - s[2], s[1] - s[2], s[2] * 2, s[2] * 2);
    }

    var tex = new THREE.CanvasTexture(c);
    tex.mapping = THREE.EquirectangularReflectionMapping;
    tex.encoding = THREE.sRGBEncoding;

    try {
      var pmrem = new THREE.PMREMGenerator(renderer);
      var env = pmrem.fromEquirectangular(tex).texture;
      tex.dispose();
      pmrem.dispose();
      return env;
    } catch (e) {
      return null;
    }
  }
  scene.environment = buildEnvironment();

  /* ================= 光晕贴图 ================= */
  function makeGlowTex() {
    var c = document.createElement('canvas');
    c.width = c.height = 128;
    var g = c.getContext('2d');
    var grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.22, 'rgba(255,255,255,0.62)');
    grd.addColorStop(0.48, 'rgba(255,255,255,0.20)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, 128, 128);
    var t = new THREE.CanvasTexture(c);
    t.encoding = THREE.sRGBEncoding;
    return t;
  }
  var TEX_GLOW = makeGlowTex();

  function addGlow(parent, color, size, opacity) {
    var m = new THREE.SpriteMaterial({
      map: TEX_GLOW,
      color: color,
      transparent: true,
      opacity: opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false
    });
    var s = new THREE.Sprite(m);
    s.scale.set(size, size, 1);
    parent.add(s);
    return s;
  }

  /* ================= 星球 ================= */
  function planetTexture(cfg) {
    var w = 512, h = 256;
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var g = c.getContext('2d');

    var grd = g.createLinearGradient(0, 0, 0, h);
    grd.addColorStop(0, cfg.pole);
    grd.addColorStop(0.45, cfg.base);
    grd.addColorStop(1, cfg.pole);
    g.fillStyle = grd;
    g.fillRect(0, 0, w, h);

    var i, x, y, r, rg, col;
    for (i = 0; i < cfg.blobs; i++) {
      x = Math.random() * w;
      y = Math.random() * h;
      r = rand(w * 0.05, w * 0.22);
      col = cfg.spots[randi(0, cfg.spots.length - 1)];
      rg = g.createRadialGradient(x, y, 0, x, y, r);
      rg.addColorStop(0, hexA(col, rand(0.10, 0.40)));
      rg.addColorStop(1, hexA(col, 0));
      g.fillStyle = rg;
      g.beginPath();
      g.arc(x, y, r, 0, TAU);
      g.fill();
    }

    if (cfg.bands) {
      for (i = 0; i < cfg.bands; i++) {
        y = rand(0, h);
        g.fillStyle = hexA(cfg.spots[randi(0, cfg.spots.length - 1)], rand(0.05, 0.15));
        g.fillRect(0, y, w, rand(2, 10));
      }
    }

    for (i = 0; i < 1500; i++) {
      g.fillStyle = 'rgba(255,255,255,' + (Math.random() * 0.05) + ')';
      g.fillRect(Math.random() * w, Math.random() * h, 1, 1);
    }

    var tex = new THREE.CanvasTexture(c);
    tex.encoding = THREE.sRGBEncoding;
    tex.wrapS = THREE.RepeatWrapping;
    return tex;
  }

  var ATMO_VERT = [
    'varying vec3 vN;',
    'varying vec3 vP;',
    'void main(){',
    '  vN = normalize(normalMatrix * normal);',
    '  vec4 mv = modelViewMatrix * vec4(position, 1.0);',
    '  vP = mv.xyz;',
    '  gl_Position = projectionMatrix * mv;',
    '}'
  ].join('\n');

  var ATMO_FRAG = [
    'uniform vec3 glow;',
    'uniform float power;',
    'varying vec3 vN;',
    'varying vec3 vP;',
    'void main(){',
    '  vec3 v = normalize(-vP);',
    '  float f = 1.0 - abs(dot(normalize(vN), v));',
    '  f = pow(f, power);',
    '  gl_FragColor = vec4(glow * f, f * 0.85);',
    '}'
  ].join('\n');

  function makePlanet(cfg) {
    var g = new THREE.Group();

    var mat = new THREE.MeshStandardMaterial({
      map: planetTexture(cfg.tex),
      roughness: 0.88,
      metalness: 0.0,
      emissive: new THREE.Color(cfg.glow).multiplyScalar(0.06)
    });
    g.add(new THREE.Mesh(new THREE.SphereGeometry(cfg.r, 48, 32), mat));

    var atmo = new THREE.Mesh(
      new THREE.SphereGeometry(cfg.r * 1.16, 36, 24),
      new THREE.ShaderMaterial({
        uniforms: {
          glow: { value: new THREE.Color(cfg.glow) },
          power: { value: 3.0 }
        },
        vertexShader: ATMO_VERT,
        fragmentShader: ATMO_FRAG,
        blending: THREE.AdditiveBlending,
        transparent: true,
        depthWrite: false,
        side: THREE.BackSide,
        fog: false
      })
    );
    g.add(atmo);

    if (cfg.ring) {
      var ring = new THREE.Mesh(
        new THREE.TorusGeometry(cfg.r * 1.55, cfg.r * 0.14, 2, 76),
        new THREE.MeshBasicMaterial({
          color: new THREE.Color(cfg.ringColor),
          transparent: true,
          opacity: 0.40,
          side: THREE.DoubleSide,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          fog: false
        })
      );
      ring.scale.set(1, 1, 0.18);
      ring.rotation.x = Math.PI / 2 - 0.28;
      ring.rotation.z = 0.22;
      g.add(ring);
    }

    g.position.set(cfg.x, cfg.y, cfg.z);
    scene.add(g);
    return g;
  }

  var PLANET_CFG = [
    {
      r: 17, x: -36, y: 15, z: -140, glow: '#6fb6ff', ring: true, ringColor: '#9db8ff',
      tex: { pole: '#0b1730', base: '#1f4a86', spots: ['#4d86c9', '#2b5f9e', '#7fb4e8', '#12305a'], blobs: 46, bands: 0 }
    },
    {
      r: 22, x: 46, y: -15, z: -250, glow: '#ff9a6b',
      tex: { pole: '#2a1020', base: '#7a2e3e', spots: ['#c25a4a', '#8f3d48', '#e08a5f', '#3b1626'], blobs: 40, bands: 26 }
    },
    {
      r: 13, x: -30, y: -21, z: -330, glow: '#7fe8d0',
      tex: { pole: '#062426', base: '#17565a', spots: ['#2e8f86', '#4fb9a4', '#0d3a40'], blobs: 34, bands: 0 }
    },
    {
      r: 19, x: 40, y: 23, z: -430, glow: '#b39cff',
      tex: { pole: '#160f2e', base: '#3a2a6b', spots: ['#6a51b8', '#8b74d6', '#2a1f4f'], blobs: 38, bands: 14 }
    }
  ];

  var planets = [];
  for (var pi = 0; pi < PLANET_CFG.length; pi++) {
    var pcfg = PLANET_CFG[pi];
    planets.push({
      group: makePlanet(pcfg),
      x: pcfg.x, y: pcfg.y, z: pcfg.z,
      spin: rand(0.015, 0.05) * (Math.random() < 0.5 ? 1 : -1)
    });
  }

  function updatePlanets(dt, spd) {
    var i, minZ = 1e9;
    for (i = 0; i < planets.length; i++) if (planets[i].z < minZ) minZ = planets[i].z;

    for (i = 0; i < planets.length; i++) {
      var p = planets[i];
      p.z += spd * 0.22 * dt;
      p.group.position.z = p.z;
      p.group.rotation.y += dt * p.spin;

      if (p.z > 80) {
        p.z = minZ - 150;
        minZ = p.z;
        p.x = (Math.random() < 0.5 ? -1 : 1) * rand(30, 48);
        p.y = rand(-26, 26);
        p.group.position.x = p.x;
        p.group.position.y = p.y;
      }
    }
  }

  /* ================= 星云 ================= */
  function makeNebulaTex() {
    var s = 256;
    var c = document.createElement('canvas');
    c.width = c.height = s;
    var g = c.getContext('2d');
    for (var i = 0; i < 30; i++) {
      var x = s * 0.5 + rand(-s * 0.14, s * 0.14);
      var y = s * 0.5 + rand(-s * 0.14, s * 0.14);
      var r = rand(s * 0.12, s * 0.26);
      var rg = g.createRadialGradient(x, y, 0, x, y, r);
      rg.addColorStop(0, 'rgba(255,255,255,' + rand(0.07, 0.16).toFixed(3) + ')');
      rg.addColorStop(0.5, 'rgba(255,255,255,' + rand(0.02, 0.06).toFixed(3) + ')');
      rg.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = rg;
      g.fillRect(x - r, y - r, r * 2, r * 2);
    }
    var t = new THREE.CanvasTexture(c);
    t.encoding = THREE.sRGBEncoding;
    return t;
  }

  var TEX_NEB = makeNebulaTex();
  var NEB_COLORS = [0x7a4bff, 0x2f7dff, 0x27d6c8, 0xff4f9a, 0xff8a3d, 0x5f5cff];
  var nebs = [];

  (function initNebula() {
    for (var i = 0; i < 13; i++) {
      var mat = new THREE.SpriteMaterial({
        map: TEX_NEB,
        color: NEB_COLORS[i % NEB_COLORS.length],
        transparent: true,
        opacity: rand(0.07, 0.16),
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false
      });
      mat.rotation = rand(0, TAU);
      var sp = new THREE.Sprite(mat);
      var size = rand(100, 210);
      sp.scale.set(size, size * rand(0.55, 0.85), 1);
      var x = rand(-120, 120);
      var y = rand(-58, 58);
      var z = -600 + i * 30 + rand(-18, 18);
      sp.position.set(x, y, z);
      scene.add(sp);
      nebs.push({ sp: sp, x: x, y: y, z: z });
    }
  })();

  /* ================= 陨石带 ================= */
  function jitterRock(g, seed) {
    var p = g.attributes.position;
    for (var i = 0; i < p.count; i++) {
      var x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      var n = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719 + seed * 17.31) * 43758.5453;
      var f = 0.70 + (n - Math.floor(n)) * 0.55;
      p.setXYZ(i, x * f, y * f, z * f);
    }
    p.needsUpdate = true;
    g.computeVertexNormals();
    return g;
  }

  var asteroidGeos = [
    jitterRock(new THREE.IcosahedronGeometry(1, 0), 1),
    jitterRock(new THREE.IcosahedronGeometry(1, 1), 2),
    jitterRock(new THREE.IcosahedronGeometry(1, 0), 3)
  ];
  var asteroidMats = [
    new THREE.MeshStandardMaterial({ color: 0x7d7468, roughness: 0.96, metalness: 0.06, flatShading: true }),
    new THREE.MeshStandardMaterial({ color: 0x5e5c6b, roughness: 0.94, metalness: 0.10, flatShading: true }),
    new THREE.MeshStandardMaterial({ color: 0x8a6e58, roughness: 0.95, metalness: 0.05, flatShading: true })
  ];
  var asteroids = [];

  (function initAsteroids() {
    for (var i = 0; i < 46; i++) {
      var mesh = new THREE.Mesh(
        asteroidGeos[randi(0, asteroidGeos.length - 1)],
        asteroidMats[randi(0, asteroidMats.length - 1)]
      );
      var r = rand(0.45, 2.0);
      if (Math.random() < 0.2) r = rand(2.5, 4.2);
      var sx = r * rand(0.8, 1.2);
      var sy = r * rand(0.7, 1.1);
      var sz = r * rand(0.8, 1.25);
      mesh.scale.set(sx, sy, sz);
      var side = Math.random() < 0.5 ? -1 : 1;
      var a = {
        mesh: mesh, sx: sx, sy: sy, sz: sz,
        x: side * rand(6.2, 24),
        y: rand(-11, 11),
        z: -320 + Math.random() * 330,
        rx: rand(-0.5, 0.5), ry: rand(-0.6, 0.6), rz: rand(-0.4, 0.4)
      };
      mesh.position.set(a.x, a.y, a.z);
      mesh.rotation.set(rand(0, TAU), rand(0, TAU), rand(0, TAU));
      scene.add(mesh);
      asteroids.push(a);
    }
  })();

  /* ================= 彗星 ================= */
  var comets = [];

  (function initComets() {
    for (var i = 0; i < 3; i++) {
      var g = new THREE.Group();
      var head = new THREE.Sprite(new THREE.SpriteMaterial({
        map: TEX_GLOW, color: 0xd8f2ff, transparent: true, opacity: 0.95,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false
      }));
      head.scale.set(1.9, 1.9, 1);
      g.add(head);
      var tail = new THREE.Sprite(new THREE.SpriteMaterial({
        map: TEX_GLOW, color: 0x8fc8ff, transparent: true, opacity: 0.5,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false
      }));
      g.add(tail);
      g.visible = false;
      scene.add(g);
      comets.push({
        group: g, head: head, tail: tail,
        x: 0, y: 0, z: 0, vx: 0, vy: 0,
        life: 0, gap: rand(0.4, 5.5)
      });
    }
  })();

  function resetComet(c) {
    c.x = rand(-90, 90);
    c.y = rand(14, 52);
    c.z = rand(-420, -100);
    var ang = rand(2.55, 3.35);
    var sp = rand(26, 48);
    c.vx = Math.cos(ang) * sp;
    c.vy = Math.sin(ang) * sp;
    c.life = rand(1.4, 2.6);
    c.gap = 0;
    var len = rand(10, 22);
    c.tail.scale.set(len, rand(0.55, 1.0), 1);
    c.tail.position.set(-len * 0.42, 0, 0);
    c.group.rotation.z = Math.atan2(c.vy, c.vx);
    c.group.position.set(c.x, c.y, c.z);
    c.group.visible = true;
  }

  /* ================= 远景空间站 ================= */
  var stationHullMat = new THREE.MeshStandardMaterial({
    color: 0x9aa8bd, metalness: 0.85, roughness: 0.38, envMapIntensity: 1.3
  });
  var stationDarkMat = new THREE.MeshStandardMaterial({
    color: 0x39445a, metalness: 0.8, roughness: 0.5
  });
  var stationWinMat = new THREE.MeshBasicMaterial({ color: 0x9fe8ff });

  function makeStation() {
    var outer = new THREE.Group();
    var spin = new THREE.Group();
    outer.add(spin);

    spin.add(new THREE.Mesh(new THREE.TorusGeometry(7.2, 0.55, 10, 44), stationHullMat));
    spin.add(new THREE.Mesh(new THREE.TorusGeometry(4.0, 0.28, 8, 36), stationDarkMat));

    var hub = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 1.5, 3.2, 16), stationHullMat);
    hub.rotation.x = Math.PI / 2;
    spin.add(hub);

    var spokeGeo = new THREE.BoxGeometry(3.2, 0.26, 0.26);
    var winGeo = new THREE.BoxGeometry(0.42, 0.16, 0.22);
    for (var i = 0; i < 6; i++) {
      var a = i / 6 * TAU;
      var sp = new THREE.Mesh(spokeGeo, stationDarkMat);
      sp.position.set(Math.cos(a) * 2.6, Math.sin(a) * 2.6, 0);
      sp.rotation.z = a;
      spin.add(sp);
    }
    for (var j = 0; j < 16; j++) {
      var ang = j / 16 * TAU;
      var win = new THREE.Mesh(winGeo, stationWinMat);
      win.position.set(Math.cos(ang) * 7.2, Math.sin(ang) * 7.2, 0.58);
      win.rotation.z = ang + Math.PI / 2;
      spin.add(win);
    }

    var tower = new THREE.Mesh(new THREE.CylinderGeometry(0.10, 0.22, 4.2, 6), stationDarkMat);
    tower.position.y = 2.4;
    spin.add(tower);

    var dish = new THREE.Mesh(
      new THREE.SphereGeometry(0.7, 12, 8, 0, TAU, 0, Math.PI * 0.5),
      stationHullMat);
    dish.position.set(0, 4.6, 0);
    dish.rotation.x = 0.6;
    spin.add(dish);

    addGlow(outer, 0x7fe8ff, 13, 0.10);

    outer.rotation.set(0.28, 0.55, 0);
    scene.add(outer);
    return { group: outer, spin: spin };
  }

  var stations = [];
  (function initStations() {
    for (var i = 0; i < 2; i++) {
      var s = makeStation();
      var sc = rand(0.9, 1.35);
      s.group.scale.setScalar(sc);
      var side = Math.random() < 0.5 ? -1 : 1;
      var st = {
        group: s.group, spin: s.spin,
        x: side * rand(26, 44),
        y: rand(-13, 13),
        z: -180 - i * 260,
        spinSpd: rand(0.03, 0.08) * (Math.random() < 0.5 ? 1 : -1)
      };
      s.group.position.set(st.x, st.y, st.z);
      stations.push(st);
    }
  })();

  function updateScenery(dt, spd) {
    var i;

    /* ---- 星云 ---- */
    var nMin = 1e9;
    for (i = 0; i < nebs.length; i++) if (nebs[i].z < nMin) nMin = nebs[i].z;
    for (i = 0; i < nebs.length; i++) {
      var n = nebs[i];
      n.z += spd * 0.09 * dt;
      if (n.z > 100) {
        n.z = nMin - rand(60, 150);
        nMin = n.z;
        n.x = rand(-120, 120);
        n.y = rand(-58, 58);
      }
      n.sp.position.set(n.x, n.y, n.z);
    }

    /* ---- 陨石 ---- */
    var aMin = 1e9;
    for (i = 0; i < asteroids.length; i++) if (asteroids[i].z < aMin) aMin = asteroids[i].z;
    for (i = 0; i < asteroids.length; i++) {
      var a = asteroids[i];
      a.z += spd * dt;
      if (a.z > 18) {
        a.z = aMin - rand(10, 42);
        aMin = a.z;
        a.x = (Math.random() < 0.5 ? -1 : 1) * rand(6.2, 24);
        a.y = rand(-11, 11);
        var r = rand(0.45, 2.2);
        if (Math.random() < 0.18) r = rand(2.6, 4.4);
        a.sx = r * rand(0.8, 1.2);
        a.sy = r * rand(0.7, 1.1);
        a.sz = r * rand(0.8, 1.25);
        a.mesh.scale.set(a.sx, a.sy, a.sz);
      }
      a.mesh.position.set(a.x, a.y, a.z);
      a.mesh.rotation.x += a.rx * dt;
      a.mesh.rotation.y += a.ry * dt;
      a.mesh.rotation.z += a.rz * dt;
    }

    /* ---- 彗星 ---- */
    for (i = 0; i < comets.length; i++) {
      var c = comets[i];
      if (!c.group.visible) {
        c.gap -= dt;
        if (c.gap <= 0) resetComet(c);
        continue;
      }
      c.life -= dt;
      if (c.life <= 0) {
        c.group.visible = false;
        c.gap = rand(1.2, 5.0);
        continue;
      }
      c.x += c.vx * dt;
      c.y += c.vy * dt;
      c.group.position.set(c.x, c.y, c.z);
    }

    /* ---- 空间站 ---- */
    var sMin = 1e9;
    for (i = 0; i < stations.length; i++) if (stations[i].z < sMin) sMin = stations[i].z;
    for (i = 0; i < stations.length; i++) {
      var st = stations[i];
      st.z += spd * 0.26 * dt;
      if (st.z > 120) {
        st.z = sMin - rand(180, 300);
        sMin = st.z;
        st.x = (Math.random() < 0.5 ? -1 : 1) * rand(26, 44);
        st.y = rand(-13, 13);
        st.group.position.x = st.x;
        st.group.position.y = st.y;
      }
      st.group.position.z = st.z;
      st.spin.rotation.z += dt * st.spinSpd;
    }
  }

  /* ================= 星空 ================= */
  function makeStarfield() {
    var N = 2600;
    var geo = new THREE.BufferGeometry();
    var pos = new Float32Array(N * 3);
    var cols = new Float32Array(N * 3);
    var palette = [
      [0.74, 0.86, 1.0],
      [1.0, 1.0, 1.0],
      [1.0, 0.92, 0.80],
      [0.82, 0.78, 1.0]
    ];
    for (var i = 0; i < N; i++) {
      var r = 190 + Math.random() * 430;
      var th = Math.random() * TAU;
      var ph = Math.acos(Math.random() * 2 - 1);
      pos[i * 3] = r * Math.sin(ph) * Math.cos(th);
      pos[i * 3 + 1] = r * Math.cos(ph) * 0.78;
      pos[i * 3 + 2] = r * Math.sin(ph) * Math.sin(th);
      var c = palette[randi(0, palette.length - 1)];
      cols[i * 3] = c[0];
      cols[i * 3 + 1] = c[1];
      cols[i * 3 + 2] = c[2];
    }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    var mat = new THREE.PointsMaterial({
      size: 1.8,
      sizeAttenuation: false,
      vertexColors: true,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
      fog: false
    });
    return new THREE.Points(geo, mat);
  }
  scene.add(makeStarfield());

  /* ---- 亮星层（更亮更大的星点，带颜色） ---- */
  (function initBrightStars() {
    var N = 160;
    var geo = new THREE.BufferGeometry();
    var pos = new Float32Array(N * 3);
    var cols = new Float32Array(N * 3);
    var palette = [
      [0.70, 0.86, 1.0],
      [1.0, 1.0, 1.0],
      [1.0, 0.88, 0.70],
      [0.82, 0.72, 1.0],
      [0.65, 1.0, 0.92]
    ];
    for (var i = 0; i < N; i++) {
      var r = 170 + Math.random() * 380;
      var th = Math.random() * TAU;
      var ph = Math.acos(Math.random() * 2 - 1);
      pos[i * 3] = r * Math.sin(ph) * Math.cos(th);
      pos[i * 3 + 1] = r * Math.cos(ph) * 0.78;
      pos[i * 3 + 2] = r * Math.sin(ph) * Math.sin(th);
      var c = palette[randi(0, palette.length - 1)];
      cols[i * 3] = c[0];
      cols[i * 3 + 1] = c[1];
      cols[i * 3 + 2] = c[2];
    }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    scene.add(new THREE.Points(geo, new THREE.PointsMaterial({
      size: 3.0,
      sizeAttenuation: false,
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false
    })));
  })();

  /* ---- 流动星尘 ---- */
  var DUST_N = 480;
  var dustPos = new Float32Array(DUST_N * 3);
  var dustGeo;

  (function initDust() {
    for (var i = 0; i < DUST_N; i++) {
      dustPos[i * 3] = rand(-46, 46);
      dustPos[i * 3 + 1] = rand(-26, 28);
      dustPos[i * 3 + 2] = rand(-210, 14);
    }
    dustGeo = new THREE.BufferGeometry();
    dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
    var mat = new THREE.PointsMaterial({
      color: 0xbfe4ff,
      size: 0.40,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
      fog: false
    });
    scene.add(new THREE.Points(dustGeo, mat));
  })();

  function updateDust(dt, spd) {
    for (var i = 0; i < DUST_N; i++) {
      var z = dustPos[i * 3 + 2] + spd * dt;
      if (z > 16) {
        dustPos[i * 3] = rand(-46, 46);
        dustPos[i * 3 + 1] = rand(-26, 28);
        z = -210;
      }
      dustPos[i * 3 + 2] = z;
    }
    dustGeo.attributes.position.needsUpdate = true;
  }

  /* ================= 外星人头部 ================= */
  var GEO_HEAD = new THREE.SphereGeometry(0.5, 20, 16);
  var GEO_EYE = new THREE.SphereGeometry(0.17, 14, 12);
  var GEO_ROD = new THREE.CylinderGeometry(0.02, 0.026, 0.34, 6);
  var GEO_BALL = new THREE.SphereGeometry(0.055, 8, 6);
  var MAT_SKIN = new THREE.MeshStandardMaterial({ color: 0x69d86c, roughness: 0.55, metalness: 0.0 });
  var MAT_EYE = new THREE.MeshStandardMaterial({ color: 0x0a0e12, roughness: 0.25, metalness: 0.1 });
  var MAT_ANT = new THREE.MeshStandardMaterial({ color: 0x4fb85a, roughness: 0.5 });

  function makeAlienHead(size) {
    var g = new THREE.Group();

    var head = new THREE.Mesh(GEO_HEAD, MAT_SKIN);
    head.scale.set(1, 0.92, 0.86);
    g.add(head);

    var e1 = new THREE.Mesh(GEO_EYE, MAT_EYE);
    e1.position.set(-0.20, 0.06, 0.40);
    e1.scale.set(0.85, 1.35, 0.5);
    e1.rotation.z = 0.3;
    g.add(e1);

    var e2 = e1.clone();
    e2.position.x = 0.20;
    e2.rotation.z = -0.3;
    g.add(e2);

    for (var s = -1; s <= 1; s += 2) {
      var rod = new THREE.Mesh(GEO_ROD, MAT_ANT);
      rod.position.set(s * 0.22, 0.55, 0);
      rod.rotation.z = s * 0.5;
      g.add(rod);

      var ball = new THREE.Mesh(GEO_BALL, MAT_ANT);
      ball.position.set(s * 0.31, 0.72, 0);
      g.add(ball);
    }

    g.scale.setScalar(size);
    return g;
  }

  /* ================= 玩家飞碟 ================= */
  function makeUfo() {
    var g = new THREE.Group();

    var bodyMat = new THREE.MeshStandardMaterial({
      color: 0xa6bcd4,
      metalness: 0.94,
      roughness: 0.20,
      envMapIntensity: 1.5
    });

    var pts = [
      new THREE.Vector2(0.00, -0.16),
      new THREE.Vector2(0.30, -0.15),
      new THREE.Vector2(0.64, -0.08),
      new THREE.Vector2(0.92, 0.00),
      new THREE.Vector2(0.88, 0.06),
      new THREE.Vector2(0.62, 0.12),
      new THREE.Vector2(0.34, 0.15),
      new THREE.Vector2(0.24, 0.20),
      new THREE.Vector2(0.00, 0.21)
    ];
    g.add(new THREE.Mesh(new THREE.LatheGeometry(pts, 60), bodyMat));

    var domeMat = new THREE.MeshPhysicalMaterial({
      color: 0x1e7d74,
      metalness: 0.2,
      roughness: 0.05,
      transparent: true,
      opacity: 0.45,
      emissive: 0x0d4b45,
      emissiveIntensity: 1.0,
      clearcoat: 1,
      clearcoatRoughness: 0.05
    });
    var dome = new THREE.Mesh(
      new THREE.SphereGeometry(0.33, 28, 20, 0, TAU, 0, Math.PI * 0.55), domeMat);
    dome.position.y = 0.16;
    g.add(dome);

    var pilot = makeAlienHead(0.30);
    pilot.position.set(0, 0.20, 0);
    g.add(pilot);

    var ringMat = new THREE.MeshBasicMaterial({ color: 0x4fe8ff });
    var ring = new THREE.Mesh(new THREE.TorusGeometry(0.94, 0.028, 8, 64), ringMat);
    ring.rotation.x = Math.PI / 2;
    g.add(ring);

    var lamps = [];
    var lampGeo = new THREE.SphereGeometry(0.055, 8, 6);
    for (var i = 0; i < 8; i++) {
      var a = i / 8 * TAU;
      var lm = new THREE.MeshBasicMaterial({ color: 0x9ff6ff });
      var lamp = new THREE.Mesh(lampGeo, lm);
      lamp.position.set(Math.cos(a) * 0.94, -0.02, Math.sin(a) * 0.94);
      g.add(lamp);
      lamps.push(lm);
    }

    var beamMat = new THREE.MeshBasicMaterial({
      color: 0x5fffe0,
      transparent: true,
      opacity: 0.10,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    });
    var beam = new THREE.Mesh(new THREE.ConeGeometry(0.62, 3.4, 28, 1, true), beamMat);
    beam.position.y = -1.78;
    g.add(beam);

    var under = new THREE.Mesh(
      new THREE.CircleGeometry(0.5, 24),
      new THREE.MeshBasicMaterial({
        color: 0x8ffff0,
        transparent: true,
        opacity: 0.5,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        depthWrite: false
      })
    );
    under.rotation.x = Math.PI / 2;
    under.position.y = -0.16;
    g.add(under);

    var halo = addGlow(g, 0x5fe8ff, 5.2, 0.18);
    halo.position.y = -0.1;

    scene.add(g);
    return { group: g, lamps: lamps, ringMat: ringMat, beam: beam };
  }
  var ufo = makeUfo();

  /* ---- 缠缚能量网（附在飞碟上，平时隐藏） ---- */
  var snareMat = new THREE.MeshBasicMaterial({
    color: 0xc06bff, transparent: true, opacity: 0.8,
    blending: THREE.AdditiveBlending, depthWrite: false
  });
  var snareFx = new THREE.Group();
  var snareRings = [];
  (function buildSnareFx() {
    for (var i = 0; i < 3; i++) {
      var r = new THREE.Mesh(new THREE.TorusGeometry(0.95 + i * 0.14, 0.032, 8, 40), snareMat);
      r.rotation.x = Math.PI / 2;
      r.rotation.y = i * 0.7;
      snareFx.add(r);
      snareRings.push(r);
    }
    for (var j = 0; j < 3; j++) {
      var h = new THREE.Mesh(
        new THREE.TorusGeometry(0.86, 0.022, 6, 28, Math.PI),
        snareMat
      );
      h.rotation.y = j / 3 * Math.PI;
      h.rotation.x = Math.PI / 2;
      snareFx.add(h);
    }
    addGlow(snareFx, 0xb24dff, 4.2, 0.30);
    snareFx.visible = false;
    ufo.group.add(snareFx);
  })();

  /* ================= 星环 ================= */
  var GATE_COLORS = [0x4fe8ff, 0xb388ff, 0x7dffb0, 0xffd166];
  var gatePool = [];

  function makeGateObj() {
    var g = new THREE.Group();
    var mat = new THREE.MeshBasicMaterial({ color: 0x4fe8ff });
    g.add(new THREE.Mesh(new THREE.TorusGeometry(2.2, 0.13, 12, 64), mat));
    var halo = addGlow(g, 0x4fe8ff, 8.5, 0.26);
    g.visible = false;
    scene.add(g);
    return {
      group: g, mat: mat, halo: halo,
      active: false, x: 0, y: 0, z: 0, r: 2.2,
      gold: false, color: 0x4fe8ff, judged: false, flash: 0
    };
  }
  for (var gi = 0; gi < 4; gi++) gatePool.push(makeGateObj());

  function placeGate(g) {
    g.x = rand(-4.4, 4.4);
    g.y = rand(-2.3, 2.3);
    g.gold = Math.random() < 0.22;
    g.color = g.gold ? 0xffd166 : GATE_COLORS[randi(0, GATE_COLORS.length - 1)];
    g.mat.color.setHex(g.color);
    g.halo.material.color.setHex(g.color);
    g.judged = false;
    g.flash = 0;
    g.halo.material.opacity = 0.26;
    g.group.position.set(g.x, g.y, g.z);
  }

  /* ================= 星尘 ================= */
  var orbPool = [];

  function makeOrbObj() {
    var g = new THREE.Group();
    var core = new THREE.Mesh(
      new THREE.SphereGeometry(0.28, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0xffe2a8 })
    );
    g.add(core);
    var halo = addGlow(g, 0xffc866, 2.8, 0.72);
    g.visible = false;
    scene.add(g);
    return { group: g, halo: halo, core: core, active: false, x: 0, y: 0, z: 0, taken: false };
  }
  for (var oi = 0; oi < 5; oi++) orbPool.push(makeOrbObj());

  function placeOrb(o) {
    o.x = rand(-4.6, 4.6);
    o.y = rand(-2.4, 2.4);
    o.taken = false;
    o.group.position.set(o.x, o.y, o.z);
  }

  /* ================= 漂浮道具（超速 / 护盾 / 减速陷阱 / 能量缠缚） ================= */
  var ITEM_TYPES = {
    speed:  { color: 0x5cffd0, glow: 0x35ffc8, good: true },
    shield: { color: 0x6fb8ff, glow: 0x4f9dff, good: true },
    slow:   { color: 0xff8a3c, glow: 0xff6a2a, good: false },
    snare:  { color: 0xc06bff, glow: 0xa44dff, good: false }
  };

  var ITEM_GEO = {
    speed: (function () {
      var g = new THREE.ConeGeometry(0.30, 0.74, 4);
      g.rotateX(Math.PI / 2);
      return g;
    })(),
    shield: new THREE.IcosahedronGeometry(0.38, 0),
    slow: new THREE.TetrahedronGeometry(0.46, 0),
    snare: new THREE.OctahedronGeometry(0.36, 0)
  };

  var itemPool = [];

  function makeItemObj() {
    var g = new THREE.Group();
    var spin = new THREE.Group();
    g.add(spin);

    var coreMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    var core = new THREE.Mesh(ITEM_GEO.speed, coreMat);
    spin.add(core);

    var ringMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 });
    var ring1 = new THREE.Mesh(new THREE.TorusGeometry(0.60, 0.032, 8, 36), ringMat);
    spin.add(ring1);
    var ring2 = new THREE.Mesh(new THREE.TorusGeometry(0.82, 0.02, 6, 40), ringMat);
    ring2.rotation.x = Math.PI / 2;
    spin.add(ring2);

    var halo = addGlow(g, 0xffffff, 3.6, 0.42);
    g.visible = false;
    scene.add(g);

    return {
      group: g, spin: spin, core: core, coreMat: coreMat,
      ringMat: ringMat, ring1: ring1, ring2: ring2, halo: halo,
      type: 'speed', x: 0, y: 0, z: 0, taken: false, bob: 0, phase: rand(0, TAU)
    };
  }
  for (var ii = 0; ii < 3; ii++) itemPool.push(makeItemObj());

  function placeItem(it, z) {
    var r = Math.random();
    var type = r < 0.30 ? 'speed' : (r < 0.56 ? 'shield' : (r < 0.79 ? 'slow' : 'snare'));
    var def = ITEM_TYPES[type];

    it.type = type;
    it.taken = false;
    it.x = rand(-4.4, 4.4);
    it.y = rand(-2.1, 2.1);
    it.z = z;
    it.bob = rand(0, TAU);

    it.core.geometry = ITEM_GEO[type];
    it.coreMat.color.setHex(def.color);
    it.ringMat.color.setHex(def.glow);
    it.halo.material.color.setHex(def.glow);
    it.halo.material.opacity = def.good ? 0.42 : 0.34;
    it.ring1.scale.setScalar(type === 'snare' ? 1.25 : (type === 'slow' ? 0.86 : 1));
    it.ring2.scale.setScalar(type === 'snare' ? 1.08 : 1);

    it.group.visible = true;
    it.group.position.set(it.x, it.y, z);
  }

  /* ================= 外星敌人 ================= */
  var enemies = [];

  var matUfoBody = new THREE.MeshStandardMaterial({ color: 0x7a4bb8, metalness: 0.85, roughness: 0.28 });
  var matUfoDome = new THREE.MeshStandardMaterial({
    color: 0x2a6b4a, roughness: 0.28, transparent: true, opacity: 0.6, emissive: 0x113a2a
  });
  var matEye = new THREE.MeshBasicMaterial({ color: 0xff4d4d });
  var matAlienSkin = new THREE.MeshStandardMaterial({ color: 0x6ad86c, roughness: 0.55 });

  var GEO_FOE_BODY = new THREE.SphereGeometry(0.78, 22, 16);
  var GEO_FOE_DOME = new THREE.SphereGeometry(0.30, 18, 12, 0, TAU, 0, Math.PI * 0.6);
  var GEO_FOE_EYE = new THREE.SphereGeometry(0.09, 8, 6);
  var GEO_FOE_ALIEN_BODY = new THREE.CylinderGeometry(0.16, 0.30, 0.55, 10);

  function makeFoeUfo() {
    var g = new THREE.Group();
    var body = new THREE.Mesh(GEO_FOE_BODY, matUfoBody);
    body.scale.y = 0.28;
    g.add(body);

    var dome = new THREE.Mesh(GEO_FOE_DOME, matUfoDome);
    dome.position.y = 0.12;
    g.add(dome);

    var eye = new THREE.Mesh(GEO_FOE_EYE, matEye);
    eye.position.set(0, 0.22, 0.24);
    g.add(eye);

    addGlow(g, 0xff5a5a, 3.6, 0.30);
    scene.add(g);
    return g;
  }

  function makeFoeAlien() {
    var g = new THREE.Group();
    g.add(makeAlienHead(1.7));

    var body = new THREE.Mesh(GEO_FOE_ALIEN_BODY, matAlienSkin);
    body.position.y = -0.78;
    g.add(body);

    addGlow(g, 0x7dff9a, 4.2, 0.26);
    scene.add(g);
    return g;
  }

  /* ---- 无人机（红色拦截机）---- */
  var matDroneBody = new THREE.MeshStandardMaterial({ color: 0x3a1620, metalness: 0.88, roughness: 0.32, emissive: 0x1a0408 });
  var matDroneTrim = new THREE.MeshStandardMaterial({ color: 0xd9482c, metalness: 0.6, roughness: 0.4, emissive: 0x3a0c04 });
  var GEO_DRONE_BODY = new THREE.OctahedronGeometry(0.62, 0);
  var GEO_DRONE_WING = new THREE.BoxGeometry(1.5, 0.09, 0.6);
  var GEO_DRONE_FIN = new THREE.BoxGeometry(0.1, 0.55, 0.75);
  var GEO_DRONE_EYE = new THREE.SphereGeometry(0.11, 8, 6);

  function makeFoeDrone() {
    var g = new THREE.Group();
    var body = new THREE.Mesh(GEO_DRONE_BODY, matDroneBody);
    body.scale.set(0.72, 0.42, 1.55);
    g.add(body);

    for (var s = -1; s <= 1; s += 2) {
      var wing = new THREE.Mesh(GEO_DRONE_WING, matDroneTrim);
      wing.position.set(s * 0.88, 0, 0.10);
      wing.rotation.z = s * -0.26;
      wing.rotation.y = s * 0.30;
      g.add(wing);
    }

    var fin = new THREE.Mesh(GEO_DRONE_FIN, matDroneTrim);
    fin.position.set(0, 0.30, 0.28);
    g.add(fin);

    var eye = new THREE.Mesh(GEO_DRONE_EYE, matEye);
    eye.position.set(0, 0.02, 0.84);
    g.add(eye);

    addGlow(g, 0xff5a3c, 2.8, 0.36);
    scene.add(g);
    return g;
  }

  /* ---- 外星母舰 ---- */
  var matMotherHull = new THREE.MeshStandardMaterial({ color: 0x4b3b6e, metalness: 0.9, roughness: 0.26, envMapIntensity: 1.3 });
  var matMotherDome = new THREE.MeshStandardMaterial({ color: 0x7a2140, roughness: 0.22, metalness: 0.35, transparent: true, opacity: 0.72, emissive: 0x4a0f22 });
  var matMotherTrim = new THREE.MeshBasicMaterial({ color: 0xff3d6e });
  var GEO_MOTHER_HULL = new THREE.SphereGeometry(1, 28, 18);
  var GEO_MOTHER_RIM = new THREE.TorusGeometry(1, 0.03, 8, 56);
  var GEO_MOTHER_LIGHT = new THREE.SphereGeometry(0.055, 6, 5);

  function makeFoeMother() {
    var g = new THREE.Group();

    var hull = new THREE.Mesh(GEO_MOTHER_HULL, matMotherHull);
    hull.scale.set(2.6, 0.52, 2.6);
    g.add(hull);

    var rim = new THREE.Mesh(GEO_MOTHER_RIM, matMotherTrim);
    rim.scale.set(2.45, 2.45, 2.45);
    rim.rotation.x = Math.PI / 2;
    rim.position.y = -0.02;
    g.add(rim);

    var dome = new THREE.Mesh(GEO_FOE_DOME, matMotherDome);
    dome.scale.setScalar(2.6);
    dome.position.y = 0.34;
    g.add(dome);

    var pilot = makeAlienHead(0.5);
    pilot.position.y = 0.36;
    g.add(pilot);

    for (var i = 0; i < 8; i++) {
      var a = i / 8 * TAU;
      var lm = new THREE.Mesh(GEO_MOTHER_LIGHT, i % 2 ? matEye : matMotherTrim);
      lm.position.set(Math.cos(a) * 2.35, 0.06, Math.sin(a) * 2.35);
      g.add(lm);
    }

    addGlow(g, 0xff4466, 12, 0.24);
    scene.add(g);
    return g;
  }

  function addEnemy(type, x, y, z, opt) {
    var g;
    var en = {
      type: type, group: null,
      x: x, y: y, z: z,
      phase: rand(0, TAU),
      hp: 2, cr: 1.85, hitR2: 2.7,
      extraSpd: 0, bSpeed: 26, score: 20,
      cd: rand(1.0, 2.2)
    };

    if (type === 'drone') {
      g = makeFoeDrone();
      en.hp = 1; en.cr = 1.35; en.hitR2 = 2.2;
      en.extraSpd = 9; en.bSpeed = 32; en.score = 15;
      en.cd = rand(1.0, 1.9);
    } else if (type === 'alien') {
      g = makeFoeAlien();
      en.hp = 2; en.cr = 1.75; en.hitR2 = 2.8;
      en.extraSpd = 2; en.bSpeed = 24; en.score = 20;
      en.cd = rand(1.3, 2.4);
    } else if (type === 'mother') {
      g = makeFoeMother();
      en.hp = 10; en.cr = 3.3; en.hitR2 = 11;
      en.extraSpd = -5.5; en.bSpeed = 22; en.score = 100;
      en.cd = rand(1.2, 2.0);
    } else {
      en.type = 'ufo';
      g = makeFoeUfo();
      en.cd = rand(1.2, 2.3);
    }

    if (opt) {
      if (opt.phase !== undefined) en.phase = opt.phase;
      if (opt.cd !== undefined) en.cd = opt.cd;
      if (opt.extraSpd !== undefined) en.extraSpd = opt.extraSpd;
    }

    en.group = g;
    g.position.set(x, y, z);
    enemies.push(en);
    return en;
  }

  function spawnEnemy() {
    var r = Math.random();
    var type = r < 0.30 ? 'drone' : (r < 0.64 ? 'ufo' : 'alien');
    var side = Math.random() < 0.5 ? -1 : 1;

    if (type === 'drone' && Math.random() < 0.6) {
      /* V 字编队 3 架 */
      var cx = clamp(side * rand(1.4, 4.0), -4.2, 4.2);
      var cy = rand(-1.4, 1.4);
      addEnemy('drone', cx - 2.0, cy + 0.85, -104);
      addEnemy('drone', cx + 2.0, cy + 0.85, -104);
      addEnemy('drone', cx, cy - 0.35, -109, { extraSpd: 12 });
    } else if (type === 'drone' && Math.random() < 0.5) {
      addEnemy('drone', side * rand(2.2, 4.6), rand(-2.0, 2.0), -102);
      addEnemy('drone', side * rand(2.2, 4.6), rand(-2.0, 2.0), -108);
    } else {
      addEnemy(type, side * rand(2.0, 5.6), rand(-2.2, 2.2), type === 'alien' ? -90 : -98);
    }
  }

  function removeEnemy(idx) {
    var en = enemies[idx];
    scene.remove(en.group);
    enemies.splice(idx, 1);
  }

  /* ================= 子弹池 ================= */
  var BULLET_N = 180;
  var bulletPool = [];
  var bulletGeo = new THREE.SphereGeometry(0.12, 8, 6);
  var bulletMatP = new THREE.MeshBasicMaterial({ color: 0x9ff2ff });
  var bulletMatE = new THREE.MeshBasicMaterial({ color: 0xff6b7a });

  function makeBulletObj() {
    var m = new THREE.Mesh(bulletGeo, bulletMatP);
    m.visible = false;
    scene.add(m);
    var sp = addGlow(m, 0x66d8ff, 1.5, 0.85);
    return {
      mesh: m, sp: sp, active: false,
      x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, team: 0, life: 0
    };
  }
  for (var bi = 0; bi < BULLET_N; bi++) bulletPool.push(makeBulletObj());

  function spawnBullet(x, y, z, vx, vy, vz, team) {
    for (var i = 0; i < bulletPool.length; i++) {
      var b = bulletPool[i];
      if (b.active) continue;
      b.active = true;
      b.x = x; b.y = y; b.z = z;
      b.vx = vx; b.vy = vy; b.vz = vz;
      b.team = team;
      b.life = 1.7;
      b.mesh.visible = true;
      b.mesh.position.set(x, y, z);
      b.mesh.material = team === 0 ? bulletMatP : bulletMatE;
      b.mesh.scale.setScalar(team === 0 ? 1 : 1.5);
      b.sp.scale.set(team === 0 ? 1.5 : 2.5, team === 0 ? 1.5 : 2.5, 1);
      b.sp.material.color.setHex(team === 0 ? 0x66d8ff : 0xff5566);
      return;
    }
  }

  function killBullet(b) {
    b.active = false;
    b.mesh.visible = false;
  }

  /* ================= 粒子系统 ================= */
  var MAX_P = 960;
  var pPos = new Float32Array(MAX_P * 3);
  var pCol = new Float32Array(MAX_P * 3);
  var pVel = new Float32Array(MAX_P * 3);
  var pLife = new Float32Array(MAX_P);
  var pMax = new Float32Array(MAX_P);
  var pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
  pGeo.setAttribute('color', new THREE.BufferAttribute(pCol, 3));
  var pMat = new THREE.PointsMaterial({
    size: 0.30,
    sizeAttenuation: true,
    vertexColors: true,
    transparent: true,
    opacity: 0.95,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false
  });
  var particleObj = new THREE.Points(pGeo, pMat);
  particleObj.frustumCulled = false;
  scene.add(particleObj);
  var pCursor = 0;

  function burst3d(x, y, z, count, color, spd, life) {
    var c = new THREE.Color(color);
    for (var i = 0; i < count; i++) {
      var idx = pCursor;
      pCursor = (pCursor + 1) % MAX_P;

      var a = Math.random() * TAU;
      var b = Math.acos(Math.random() * 2 - 1);
      var v = spd * rand(0.25, 1);

      pPos[idx * 3] = x;
      pPos[idx * 3 + 1] = y;
      pPos[idx * 3 + 2] = z;

      pVel[idx * 3] = Math.sin(b) * Math.cos(a) * v;
      pVel[idx * 3 + 1] = Math.sin(b) * Math.sin(a) * v;
      pVel[idx * 3 + 2] = Math.cos(b) * v * 0.6;

      pCol[idx * 3] = c.r;
      pCol[idx * 3 + 1] = c.g;
      pCol[idx * 3 + 2] = c.b;

      pLife[idx] = life * rand(0.7, 1.1);
      pMax[idx] = pLife[idx];
    }
    pGeo.attributes.position.needsUpdate = true;
    pGeo.attributes.color.needsUpdate = true;
  }

  function updateParticles(dt) {
    var any = false;
    for (var i = 0; i < MAX_P; i++) {
      if (pLife[i] <= 0) continue;
      any = true;

      pLife[i] -= dt;
      pPos[i * 3] += pVel[i * 3] * dt;
      pPos[i * 3 + 1] += pVel[i * 3 + 1] * dt;
      pPos[i * 3 + 2] += pVel[i * 3 + 2] * dt;

      pVel[i * 3] *= 0.94;
      pVel[i * 3 + 1] *= 0.94;
      pVel[i * 3 + 2] *= 0.94;

      pCol[i * 3] *= 0.945;
      pCol[i * 3 + 1] *= 0.945;
      pCol[i * 3 + 2] *= 0.945;

      if (pLife[i] <= 0) {
        pCol[i * 3] = 0;
        pCol[i * 3 + 1] = 0;
        pCol[i * 3 + 2] = 0;
      }
    }
    if (any) {
      pGeo.attributes.position.needsUpdate = true;
      pGeo.attributes.color.needsUpdate = true;
    }
  }

  /* ================= 音效 ================= */
  var AC = null, muted = false;

  function ac() {
    if (!AC) {
      var C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      AC = new C();
    }
    if (AC.state === 'suspended') {
      try { AC.resume(); } catch (e) {}
    }
    return AC;
  }

  function tone(freq, dur, type, vol, to) {
    if (muted) return;
    var a = ac();
    if (!a) return;
    try {
      var o = a.createOscillator();
      var g = a.createGain();
      o.type = type || 'sine';
      o.frequency.setValueAtTime(freq, a.currentTime);
      if (to) o.frequency.exponentialRampToValueAtTime(Math.max(20, to), a.currentTime + dur);
      g.gain.setValueAtTime(0.0001, a.currentTime);
      g.gain.exponentialRampToValueAtTime(vol || 0.08, a.currentTime + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + dur);
      o.connect(g);
      g.connect(a.destination);
      o.start();
      o.stop(a.currentTime + dur + 0.03);
    } catch (e) {}
  }

  function noiseBurst(dur, vol) {
    if (muted) return;
    var a = ac();
    if (!a) return;
    try {
      var len = Math.max(1, Math.floor(a.sampleRate * dur));
      var buf = a.createBuffer(1, len, a.sampleRate);
      var d = buf.getChannelData(0);
      for (var i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      var src = a.createBufferSource();
      src.buffer = buf;
      var f = a.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 1200;
      var g = a.createGain();
      g.gain.value = vol || 0.12;
      src.connect(f);
      f.connect(g);
      g.connect(a.destination);
      src.start();
    } catch (e) {}
  }

  var sfx = {
    pass: function (combo) { tone(520 + combo * 55, 0.16, 'triangle', 0.09, 900 + combo * 60); },
    gold: function () { tone(880, 0.2, 'square', 0.06, 1320); },
    orb: function () { tone(980, 0.1, 'sine', 0.07, 1400); },
    boost: function () { tone(320, 0.5, 'sawtooth', 0.07, 1500); },
    shoot: function () { tone(720, 0.045, 'square', 0.022, 420); },
    enemyShot: function () { tone(210, 0.1, 'sawtooth', 0.035, 120); },
    tick: function () { tone(1200, 0.03, 'square', 0.03); },
    boom: function () { noiseBurst(0.35, 0.15); tone(160, 0.3, 'sawtooth', 0.06, 40); },
    hit: function () { noiseBurst(0.4, 0.2); tone(120, 0.35, 'square', 0.08, 45); },
    wave: function () {
      tone(660, 0.12, 'triangle', 0.08, 880);
      setTimeout(function () { tone(880, 0.18, 'triangle', 0.08, 1100); }, 110);
    },
    over: function () { tone(300, 0.9, 'sawtooth', 0.09, 60); }
  };

  /* ================= 传感器轮询 ================= */
  var sensor = { ok: false, ax: 0, ay: 0, az: 1 };
  var neutral = { ax: 0, ay: 0, set: false };

  function pollSensor() {
    fetch('/data', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ok) {
          if (!neutral.set) { neutral.ax = d.ax; neutral.ay = d.ay; neutral.set = true; }
          sensor.ax = d.ax; sensor.ay = d.ay; sensor.az = d.az;
          sensor.ok = true;
        } else {
          sensor.ok = false;
        }
        setSensorUI(sensor.ok);
      })
      .catch(function () { sensor.ok = false; setSensorUI(false); })
      .then(function () { setTimeout(pollSensor, 38); });
  }

  /* ================= DOM / HUD ================= */
  var el = {};
  var shEls = [];
  var hudT = 0, toastT = 0, toastEl;

  function $(id) { return document.getElementById(id); }

  function initDom() {
    el.hud = $('hud');
    el.menu = $('menu');
    el.pause = $('pause');
    el.over = $('over');
    el.score = $('score');
    el.waveChip = $('waveChip');
    el.comboChip = $('comboChip');
    el.obj = $('obj');
    el.meterFill = $('meterFill');
    el.sensor = $('sensor');
    el.sensorText = $('sensorText');
    el.spd = $('spd');
    el.alt = $('alt');
    el.dst = $('dst');
    el.overStats = $('overStats');
    el.overKicker = $('overKicker');
    toastEl = $('toast');

    var box = $('shields');
    for (var i = 0; i < 5; i++) {
      var d = document.createElement('div');
      d.className = 'sh';
      box.appendChild(d);
      shEls.push(d);
    }

    var fxRail = $('fxRail');
    if (fxRail) {
      el.fxBoost = document.createElement('span');
      el.fxBoost.className = 'fx good';
      el.fxSlow = document.createElement('span');
      el.fxSlow.className = 'fx slow';
      el.fxSnare = document.createElement('span');
      el.fxSnare.className = 'fx snare';
      fxRail.appendChild(el.fxBoost);
      fxRail.appendChild(el.fxSlow);
      fxRail.appendChild(el.fxSnare);
    }
  }

  function setFx(node, on, text) {
    if (!node) return;
    if (on) {
      if (node.textContent !== text) node.textContent = text;
      if (!node.classList.contains('on')) node.classList.add('on');
    } else if (node.classList.contains('on')) {
      node.classList.remove('on');
    }
  }

  function setSensorUI(ok) {
    if (!el.sensor) return;
    if (ok) {
      el.sensor.classList.remove('bad');
      el.sensorText.textContent = '陀螺仪在线';
    } else {
      el.sensor.classList.add('bad');
      el.sensorText.textContent = '键盘模式';
    }
  }

  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add('on');
    toastT = performance.now() + 1500;
  }

  /* ================= 输入 ================= */
  var keys = Object.create(null);

  function onKeyDown(e) {
    var raw = e.key;
    if (raw === ' ' || raw === 'ArrowUp' || raw === 'ArrowDown' || raw === 'ArrowLeft' || raw === 'ArrowRight') {
      e.preventDefault();
    }
    var k = raw.toLowerCase();
    if (keys[k]) return;
    keys[k] = true;

    if (k === 'x') { invertX *= -1; toast('X 轴已' + (invertX > 0 ? '恢复' : '反转')); }
    else if (k === 'y') { invertY *= -1; toast('Y 轴已' + (invertY > 0 ? '恢复' : '反转')); }
    else if (k === 'c') { calibrate(); }
    else if (k === 'm') { muted = !muted; toast(muted ? '已静音' : '声音已开启'); }
    else if (k === '-') { sens = clamp(sens - 0.09, 0.3, 2.2); toast('灵敏度 ' + sens.toFixed(2)); }
    else if (k === '=' || k === '+') { sens = clamp(sens + 0.09, 0.3, 2.2); toast('灵敏度 ' + sens.toFixed(2)); }
    else if (k === 'p' || k === 'escape') {
      if (state === STATE.PLAY) pauseGame();
      else if (state === STATE.PAUSE) resumeGame();
    }
    else if (k === ' ') {
      if (state === STATE.MENU) startGame();
      else if (state === STATE.PLAY) pauseGame();
      else if (state === STATE.PAUSE) resumeGame();
      else if (state === STATE.OVER) startGame();
    }
    else if (k === 'r') {
      if (state !== STATE.MENU) startGame();
    }
  }

  function onKeyUp(e) {
    keys[e.key.toLowerCase()] = false;
  }

  function calibrate() {
    if (sensor.ok) {
      neutral.ax = sensor.ax;
      neutral.ay = sensor.ay;
      toast('已把当前姿态校准为水平');
    } else {
      toast('没有传感器数据，先用键盘控制');
    }
  }

  var ANG_FULL = 0.86;

  function stick(v) {
    var a = Math.abs(v);
    if (a < 0.04) return 0;
    var t = (a - 0.04) / 0.96;
    if (t > 1) t = 1;
    t = t * t * (3 - 2 * t);
    return v > 0 ? t : -t;
  }

  function readInput() {
    var kx = 0, ky = 0;
    if (keys['a'] || keys['arrowleft']) kx -= 1;
    if (keys['d'] || keys['arrowright']) kx += 1;
    if (keys['w'] || keys['arrowup']) ky += 1;
    if (keys['s'] || keys['arrowdown']) ky -= 1;

    var sx = 0, sy = 0;
    if (sensor.ok && neutral.set) {
      var full = Math.sin(ANG_FULL);
      sx = stick(((sensor.ax - neutral.ax) / full) * sens * invertX * -1);
      sy = stick(((sensor.ay - neutral.ay) / full) * sens * invertY);
    }
    return { x: clamp(sx + kx, -1, 1), y: clamp(sy + ky, -1, 1) };
  }

  /* ================= 状态 ================= */
  var STATE = { MENU: 0, PLAY: 1, PAUSE: 2, OVER: 3 };
  var state = STATE.MENU;

  var game = {};
  var shipX = 0, shipY = 0, shipVX = 0, shipVY = 0;
  var tiltX = 0, tiltY = 0;
  var sens = 0.82, invertX = 1, invertY = 1;
  var speed = 30;
  var timeMs = 0;
  var fireT = 0;

  function resetGame() {
    shipX = 0; shipY = 0; shipVX = 0; shipVY = 0;
    tiltX = 0; tiltY = 0;
    speed = 30;
    fireT = 0;

    game = {
      score: 0, combo: 1, comboT: 0,
      shield: 5, maxShield: 5,
      wave: 1, waveGates: 0, waveKills: 0,
      waveNeedGates: 3, waveNeedKills: 2,
      charge: 0, boost: 0, orbsEaten: 0,
      slowT: 0, snareT: 0,
      dist: 0, invT: 0, shake: 0, flash: 0,
      spawnT: 1.6, motherT: 14
    };

    snareFx.visible = false;

    var i;
    for (i = 0; i < gatePool.length; i++) {
      var gt = gatePool[i];
      gt.active = true;
      gt.z = -30 - i * 46;
      gt.group.visible = true;
      placeGate(gt);
    }

    for (i = 0; i < orbPool.length; i++) {
      var o = orbPool[i];
      o.active = true;
      o.z = -18 - i * 30;
      o.group.visible = true;
      placeOrb(o);
    }

    for (i = 0; i < itemPool.length; i++) {
      placeItem(itemPool[i], -42 - i * 48);
    }

    for (i = enemies.length - 1; i >= 0; i--) {
      scene.remove(enemies[i].group);
    }
    enemies.length = 0;

    for (i = 0; i < bulletPool.length; i++) {
      bulletPool[i].active = false;
      bulletPool[i].mesh.visible = false;
    }

    for (i = 0; i < MAX_P; i++) {
      pLife[i] = 0;
      pCol[i * 3] = 0;
      pCol[i * 3 + 1] = 0;
      pCol[i * 3 + 2] = 0;
    }
    pGeo.attributes.color.needsUpdate = true;

    updateHud(true);
  }

  /* ================= 玩法回调 ================= */
  function startGame() {
    ac();
    resetGame();
    state = STATE.PLAY;
    el.menu.classList.add('hide');
    el.pause.classList.add('hide');
    el.over.classList.add('hide');
    el.hud.classList.add('on');
    updateHud(true);
  }

  function pauseGame() {
    if (state !== STATE.PLAY) return;
    state = STATE.PAUSE;
    el.pause.classList.remove('hide');
  }

  function resumeGame() {
    if (state !== STATE.PAUSE) return;
    state = STATE.PLAY;
    el.pause.classList.add('hide');
  }

  function gameOver() {
    state = STATE.OVER;

    var best = 0;
    try { best = parseInt(window.localStorage.getItem('deepspace_best') || '0', 10) || 0; } catch (e) {}
    var isNew = game.score > best;
    if (isNew) {
      try { window.localStorage.setItem('deepspace_best', String(game.score)); } catch (e) {}
    }

    el.overKicker.textContent = isNew ? 'NEW RECORD' : 'MISSION FAILED';
    el.overStats.innerHTML =
      '<div class="st"><b>' + game.score + '</b><span>最终得分</span></div>' +
      '<div class="st"><b>' + (isNew ? game.score : best) + '</b><span>历史最佳</span></div>' +
      '<div class="st"><b>' + game.wave + '</b><span>到达波次</span></div>' +
      '<div class="st"><b>' + (game.dist / 100).toFixed(1) + '</b><span>航行里程</span></div>';
    el.over.classList.remove('hide');
    sfx.over();
  }

  function hurt(reason) {
    if (game.invT > 0) return;

    game.shield--;
    game.combo = 1;
    game.comboT = 0;
    game.invT = 2.4;
    game.shake = 1;
    game.flash = 0.6;
    sfx.hit();

    burst3d(shipX, shipY, 1.2, 34, 0xff6a4a, 9, 0.7);
    updateHud(true);

    if (game.shield <= 0) gameOver();
  }

  function passGate(g) {
    game.waveGates++;
    game.combo = Math.min(8, game.combo + 1);
    game.comboT = 4.5;

    var mult = g.gold ? 3 : 1;
    var pts = Math.round(10 * game.combo * mult * (game.boost > 0 ? 2 : 1));
    game.score += pts;
    g.flash = 1;

    burst3d(shipX, shipY, 1.6, g.gold ? 30 : 18, g.color, 7, 0.6);
    game.shake = Math.max(game.shake, g.gold ? 0.5 : 0.2);

    if (g.gold) sfx.gold(); else sfx.pass(game.combo);
    updateHud(true);
    checkWave();
  }

  function nearMiss(g) {
    game.score += 5;
    game.comboT = Math.max(game.comboT, 2.5);
    sfx.tick();
    updateHud(true);
  }

  function eatOrb(o) {
    o.taken = true;
    game.charge++;
    game.orbsEaten++;
    game.score += 5;

    burst3d(o.x, o.y, o.z, 14, 0xffd166, 6, 0.5);
    sfx.orb();

    if (game.orbsEaten % 10 === 0 && game.shield < game.maxShield) {
      game.shield++;
      toast('护盾 +1');
    }
    if (game.charge >= 8) {
      game.charge = 0;
      game.boost = 4.6;
      game.shake = Math.max(game.shake, 0.45);
      toast('超空间冲刺！得分 ×2');
      sfx.boost();
    }
    updateHud(true);
  }

  function collectItem(it) {
    it.taken = true;
    it.group.visible = false;

    if (it.type === 'speed') {
      game.boost = Math.max(game.boost, 6.0);
      game.score += 10;
      game.shake = Math.max(game.shake, 0.32);
      burst3d(it.x, it.y, 0.8, 26, 0x5cffd0, 8, 0.65);
      burst3d(it.x, it.y, 0.8, 12, 0xffffff, 5, 0.45);
      toast('超速推进！6 秒内加速 · 得分 ×2');
      sfx.boost();
    } else if (it.type === 'shield') {
      if (game.shield < game.maxShield) {
        game.shield++;
        toast('护盾 +1');
      } else {
        game.score += 30;
        toast('护盾已满 · 额外 +30 分');
      }
      burst3d(it.x, it.y, 0.8, 22, 0x6fb8ff, 7, 0.6);
      sfx.orb();
    } else if (it.type === 'slow') {
      game.slowT = 5.0;
      game.combo = 1;
      game.comboT = 0;
      game.shake = Math.max(game.shake, 0.5);
      burst3d(it.x, it.y, 0.8, 26, 0xff8a3c, 8, 0.7);
      toast('⚠ 减速陷阱！航速 -45%，持续 5 秒');
      sfx.hit();
    } else if (it.type === 'snare') {
      game.snareT = 2.4;
      game.combo = 1;
      game.comboT = 0;
      game.shake = Math.max(game.shake, 0.55);
      burst3d(it.x, it.y, 0.8, 26, 0xc06bff, 7, 0.7);
      toast('⚠ 被能量网缠住！2.4 秒无法移动');
      sfx.hit();
    }
    updateHud(true);
  }

  function checkWave() {
    if (game.waveGates >= game.waveNeedGates && game.waveKills >= game.waveNeedKills) {
      game.wave++;
      game.waveGates = 0;
      game.waveKills = 0;
      game.waveNeedGates = 3 + Math.floor(game.wave * 0.7);
      game.waveNeedKills = 2 + Math.floor(game.wave * 0.8);
      game.score += 50;
      game.shake = Math.max(game.shake, 0.4);
      toast('WAVE ' + game.wave + ' 开始 · 通关 +50');
      sfx.wave();
      updateHud(true);
    }
  }

  /* ================= 世界推进 ================= */
  function updateWorld(dt, spd, collide) {
    var i, k, g, o;

    /* ---- 星环 ---- */
    for (i = 0; i < gatePool.length; i++) {
      g = gatePool[i];
      if (!g.active) continue;

      g.z += spd * dt;
      g.group.position.z = g.z;

      if (g.flash > 0) {
        g.flash -= dt * 2.2;
        g.halo.material.opacity = 0.26 + Math.max(0, g.flash) * 0.6;
        g.mat.color.setHex(g.color).multiplyScalar(1 + Math.max(0, g.flash) * 1.5);
      }

      if (collide && !g.judged && g.z > -4) {
        g.judged = true;
        var gdx = shipX - g.x, gdy = shipY - g.y;
        var gdist = Math.sqrt(gdx * gdx + gdy * gdy);
        if (gdist < g.r * 0.95) passGate(g);
        else if (gdist < g.r * 1.75) nearMiss(g);
      }

      if (g.z > 14) {
        var minZ = 1e9;
        for (k = 0; k < gatePool.length; k++) {
          if (gatePool[k] === g) continue;
          if (gatePool[k].z < minZ) minZ = gatePool[k].z;
        }
        g.z = minZ - 46;
        placeGate(g);
      }
    }

    /* ---- 星尘 ---- */
    for (i = 0; i < orbPool.length; i++) {
      o = orbPool[i];
      if (!o.active) continue;

      o.z += spd * dt;
      o.group.position.z = o.z;
      o.core.rotation.y += dt * 2.4;
      o.core.rotation.x += dt * 1.2;

      if (collide && !o.taken && o.z > -2.5) {
        var odx = shipX - o.x, ody = shipY - o.y;
        if (odx * odx + ody * ody < 2.2) eatOrb(o);
      }

      if (o.z > 14) {
        var mo = 1e9;
        for (k = 0; k < orbPool.length; k++) {
          if (orbPool[k] === o) continue;
          if (orbPool[k].z < mo) mo = orbPool[k].z;
        }
        o.z = mo - 30;
        placeOrb(o);
      }
    }

    /* ---- 漂浮道具 ---- */
    for (i = 0; i < itemPool.length; i++) {
      var it = itemPool[i];
      var def = ITEM_TYPES[it.type];

      it.z += spd * dt;
      it.bob += dt;
      it.group.position.set(it.x, it.y + Math.sin(it.bob * 2.2) * 0.16, it.z);
      it.spin.rotation.y += dt * 1.5;
      it.spin.rotation.z += dt * 0.8;
      it.core.rotation.x += dt * 2.1;

      if (!def.good) {
        it.halo.material.opacity = 0.30 + (Math.sin(timeMs * 0.012 + it.phase) * 0.5 + 0.5) * 0.22;
      }

      if (collide && !it.taken && it.z > -2.5) {
        var idx = shipX - it.x, idy = shipY - it.y;
        var irr = def.good ? 2.4 : 1.7;
        if (idx * idx + idy * idy < irr) collectItem(it);
      }

      if (it.z > 14 || it.taken) {
        var imz = 1e9;
        for (k = 0; k < itemPool.length; k++) {
          if (itemPool[k] === it) continue;
          if (itemPool[k].z < imz) imz = itemPool[k].z;
        }
        placeItem(it, imz - 48);
      }
    }

    /* ---- 敌人刷新 ---- */
    if (collide) {
      var maxEnemies = Math.min(12, 5 + Math.floor(game.wave * 1.0));

      game.spawnT -= dt;
      if (game.spawnT <= 0 && enemies.length < maxEnemies) {
        game.spawnT = Math.max(0.42, rand(0.85, 1.25) - game.wave * 0.05);
        spawnEnemy();
      }

      game.motherT -= dt;
      if (game.wave >= 2 && game.motherT <= 0) {
        var hasMother = false;
        for (i = 0; i < enemies.length; i++) {
          if (enemies[i].type === 'mother') hasMother = true;
        }
        if (!hasMother && enemies.length < maxEnemies - 1) {
          game.motherT = 30;
          var mside = Math.random() < 0.5 ? -1 : 1;
          addEnemy('mother', mside * rand(2.0, 4.0), rand(-1.0, 1.0), -150);
          toast('警告：外星母舰接近！');
        }
      }
    }

    /* ---- 敌人行为（所有状态都推进，结算时自然飞离） ---- */
    var tSec = timeMs * 0.001;
    for (i = enemies.length - 1; i >= 0; i--) {
      var en = enemies[i];

      en.z += (spd + en.extraSpd) * dt;

      if (en.type === 'drone') {
        var txd = clamp(shipX + Math.sin(tSec * 3.0 + en.phase) * 1.5, -6, 6);
        var tyd = clamp(shipY + Math.cos(tSec * 2.3 + en.phase) * 1.1, -2.9, 2.9);
        en.x += (txd - en.x) * Math.min(1, dt * 1.3);
        en.y += (tyd - en.y) * Math.min(1, dt * 1.3);
        en.group.rotation.z = Math.sin(tSec * 4.0 + en.phase) * 0.38;
        en.group.rotation.y = 0;
      } else if (en.type === 'mother') {
        var txm = shipX * 0.45;
        en.x += (txm - en.x) * Math.min(1, dt * 0.35);
        en.y += (Math.sin(tSec * 0.6 + en.phase) * 1.3 - en.y) * Math.min(1, dt * 0.35);
        en.group.rotation.y = tSec * 0.35;
      } else {
        var tx = clamp(shipX + Math.sin(tSec * 1.25 + en.phase) * 2.4, -5.8, 5.8);
        var ty = clamp(shipY + Math.cos(tSec * 0.95 + en.phase) * 1.7, -2.9, 2.9);
        var follow = en.type === 'alien' ? 0.55 : 0.85;
        en.x += (tx - en.x) * Math.min(1, dt * follow);
        en.y += (ty - en.y) * Math.min(1, dt * follow);
        en.group.rotation.y += dt * (en.type === 'alien' ? 1.4 : 0.9);
      }

      en.group.position.set(en.x, en.y, en.z);

      if (collide) {
        en.cd -= dt;
        if (en.z < -4 && en.z > -130 && en.cd <= 0) {
          if (en.type === 'mother') {
            en.cd = Math.max(1.2, 2.2 - game.wave * 0.05);
            fireEnemySpread(en);
          } else if (en.type === 'drone') {
            en.cd = Math.max(1.1, 2.1 - game.wave * 0.07);
            fireEnemyBullet(en);
          } else {
            en.cd = Math.max(1.0, 2.6 - game.wave * 0.1);
            fireEnemyBullet(en);
          }
        }
      }

      if (en.z > 16) {
        if (en.type === 'mother') game.motherT = Math.max(game.motherT, 18);
        removeEnemy(i);
        continue;
      }

      if (collide) {
        var cx = en.x - shipX, cy = en.y - shipY, cz = en.z - 1.2;
        if (cx * cx + cy * cy + cz * cz < en.cr * en.cr) {
          var wasMother = (en.type === 'mother');
          removeEnemy(i);
          hurt('被撞');
          if (wasMother) game.motherT = Math.max(game.motherT, 26);
        }
      }
    }

    if (!collide) return;

    /* ---- 自动火控 ---- */
    fireT -= dt;
    if (fireT <= 0) {
      var target = null, bestZ = -1e9;
      for (i = 0; i < enemies.length; i++) {
        var e0 = enemies[i];
        if (e0.z < 2 && e0.z > -130) {
          var urgent = e0.z - (e0.type === 'mother' ? 18 : 0);
          if (urgent > bestZ) { bestZ = urgent; target = e0; }
        }
      }
      if (target) {
        fireT = 0.12;
        shootAt(target);
      } else {
        fireT = 0.05;
      }
    }

    /* ---- 子弹 ---- */
    for (i = 0; i < bulletPool.length; i++) {
      var b = bulletPool[i];
      if (!b.active) continue;

      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.z += b.vz * dt;
      b.life -= dt;

      if (b.life <= 0 || b.z > 16 || b.z < -150) {
        killBullet(b);
        continue;
      }

      b.mesh.position.set(b.x, b.y, b.z);

      if (b.team === 0) {
        var hit = false;
        for (var j = enemies.length - 1; j >= 0; j--) {
          var e2 = enemies[j];
          var bx = e2.x - b.x, by = e2.y - b.y, bz2 = e2.z - b.z;
          if (bx * bx + by * by + bz2 * bz2 < e2.hitR2) {
            e2.hp--;
            hit = true;
            if (e2.hp <= 0) {
              if (e2.type === 'mother') {
                burst3d(e2.x, e2.y, e2.z, 70, 0xff5577, 12, 0.95);
                burst3d(e2.x, e2.y, e2.z, 46, 0xffd166, 8, 0.85);
                burst3d(e2.x, e2.y, e2.z, 24, 0x7dffd0, 14, 0.7);
                var mpts = game.boost > 0 ? 200 : 100;
                game.score += mpts;
                game.waveKills += 2;
                game.shake = Math.max(game.shake, 0.65);
                game.motherT = 28;
                toast('击毁外星母舰 +' + mpts);
                sfx.boom(); sfx.boom();
              } else {
                var basePts = e2.type === 'drone' ? 15 : 20;
                var killCol = e2.type === 'alien' ? 0x6ad86c : (e2.type === 'drone' ? 0xff7a3c : 0xff5a5a);
                burst3d(e2.x, e2.y, e2.z, e2.type === 'drone' ? 20 : 32, killCol, 9, 0.75);
                burst3d(e2.x, e2.y, e2.z, 12, 0xffd166, 6, 0.5);
                game.score += basePts * (game.boost > 0 ? 2 : 1);
                game.waveKills++;
                game.shake = Math.max(game.shake, 0.32);
                sfx.boom();
              }
              removeEnemy(j);
              updateHud(true);
              checkWave();
            } else {
              sfx.tick();
              burst3d(b.x, b.y, b.z, 6, 0xffd166, 5, 0.3);
            }
            break;
          }
        }
        if (hit) {
          killBullet(b);
          continue;
        }
      } else {
        var px = shipX - b.x, py = shipY - b.y, pz = 1.2 - b.z;
        if (px * px + py * py + pz * pz < 1.8) {
          killBullet(b);
          hurt('中弹');
          continue;
        }
      }
    }
  }

  function shootAt(target) {
    for (var s = -1; s <= 1; s += 2) {
      var bx = shipX + s * 0.35;
      var by = shipY - 0.05;
      var bz = 1.2;
      var dx = target.x - bx, dy = target.y - by, dz = target.z - bz;
      var len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      var v = 82;
      spawnBullet(bx, by, bz, dx / len * v, dy / len * v, dz / len * v, 0);
    }
  }

  function fireEnemyBullet(en) {
    var dx = shipX - en.x, dy = shipY - en.y, dz = 1.2 - en.z;
    var len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    var v = en.bSpeed || 26;
    spawnBullet(en.x, en.y, en.z, dx / len * v, dy / len * v, dz / len * v, 1);
  }

  function fireEnemySpread(en) {
    for (var s = -1; s <= 1; s++) {
      var ox = en.x + s * 1.9;
      var dx = shipX - ox, dy = shipY - en.y, dz = 1.2 - en.z;
      var len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      var v = en.bSpeed || 22;
      spawnBullet(ox, en.y, en.z, dx / len * v, dy / len * v, dz / len * v, 1);
    }
  }

  /* ================= 每帧更新 ================= */
  function update(dt) {
    if (toastEl && toastT && performance.now() > toastT) {
      toastEl.classList.remove('on');
      toastT = 0;
    }

    if (state === STATE.PAUSE) return;

    if (state === STATE.MENU) {
      speed = 26;
      shipX = Math.sin(timeMs * 0.00040) * 2.3;
      shipY = Math.sin(timeMs * 0.00062) * 0.55;
      tiltX = Math.cos(timeMs * 0.00040) * 0.28;
      tiltY = Math.cos(timeMs * 0.00062) * 0.14;

      ufo.group.position.set(shipX, shipY, 1.2);
      ufo.group.rotation.set(tiltY * 0.2, Math.sin(timeMs * 0.0008) * 0.1, -tiltX * 0.5);

      updatePlanets(dt, speed);
      updateDust(dt, speed);
      updateScenery(dt, speed);
      updateWorld(dt, speed, false);
      updateParticles(dt);
      updateCamera(dt);
      updateUfoLights(dt);
      return;
    }

    if (state === STATE.OVER) {
      speed += (8 - speed) * Math.min(1, dt * 1.2);
      updatePlanets(dt, speed);
      updateDust(dt, speed);
      updateScenery(dt, speed);
      updateWorld(dt, speed, false);
      updateParticles(dt);
      updateCamera(dt);
      updateUfoLights(dt);
      return;
    }

    /* ---- PLAY ---- */
    if (game.invT > 0) game.invT -= dt;
    if (game.flash > 0) game.flash -= dt * 2.4;
    if (game.shake > 0) game.shake -= dt * 2.4;

    if (game.boost > 0) {
      game.boost -= dt;
      if (game.boost <= 0) { game.boost = 0; toast('冲刺结束'); }
    }

    if (game.slowT > 0) {
      game.slowT -= dt;
      if (game.slowT <= 0) { game.slowT = 0; toast('减速结束'); updateHud(true); }
    }

    if (game.snareT > 0) {
      game.snareT -= dt;
      if (game.snareT <= 0) { game.snareT = 0; toast('挣脱能量网'); updateHud(true); }
      if (Math.random() < dt * 16) {
        burst3d(shipX + rand(-0.8, 0.8), shipY + rand(-0.4, 0.4), 1.2, 3, 0xc06bff, 3, 0.35);
      }
    }

    if (game.comboT > 0) {
      game.comboT -= dt;
      if (game.comboT <= 0) { game.combo = 1; updateHud(true); }
    }

    var inp = readInput();
    if (game.snareT > 0) { inp.x = 0; inp.y = 0; }
    tiltX += (inp.x - tiltX) * Math.min(1, dt * 8);
    tiltY += (inp.y - tiltY) * Math.min(1, dt * 8);

    shipVX += (tiltX * 7.6 - shipVX) * Math.min(1, dt * 6);
    shipVY += (tiltY * 5.6 - shipVY) * Math.min(1, dt * 6);

    if (game.snareT > 0) {
      tiltX = 0; tiltY = 0; shipVX = 0; shipVY = 0;
    }

    shipX = clamp(shipX + shipVX * dt, -5.4, 5.4);
    shipY = clamp(shipY + shipVY * dt, -2.5, 2.5);

    var targetSpeed = 30 + Math.min(14, game.wave * 1.6);
    if (game.boost > 0) targetSpeed *= 1.42;
    if (game.slowT > 0) targetSpeed *= 0.55;
    speed += (targetSpeed - speed) * Math.min(1, dt * 2.2);

    game.dist += speed * dt;

    ufo.group.position.set(shipX, shipY, 1.2);
    ufo.group.rotation.set(tiltY * 0.22, Math.sin(timeMs * 0.0008) * 0.08, -tiltX * 0.55);
    if (game.snareT > 0) {
      ufo.group.rotation.z += Math.sin(timeMs * 0.045) * 0.20;
      ufo.group.rotation.x += Math.cos(timeMs * 0.038) * 0.12;
    }

    updatePlanets(dt, speed);
    updateDust(dt, speed);
    updateScenery(dt, speed);
    updateWorld(dt, speed, true);
    updateParticles(dt);
    updateCamera(dt);
    updateUfoLights(dt);
    updateHud(false);
  }

  function updateCamera(dt) {
    camera.position.x += (shipX * 0.30 - camera.position.x) * Math.min(1, dt * 4);
    camera.position.y += (shipY * 0.24 + 1.45 - camera.position.y) * Math.min(1, dt * 4);
    camera.position.z = 11.5;

    if (state === STATE.PLAY && game.shake > 0) {
      camera.position.x += rand(-1, 1) * game.shake * 0.4;
      camera.position.y += rand(-1, 1) * game.shake * 0.4;
    }

    camera.lookAt(shipX * 0.10, shipY * 0.10 - 0.3, -24);
  }

  function updateUfoLights(dt) {
    var boost = (state === STATE.PLAY && game.boost > 0);
    var slowed = (state === STATE.PLAY && game.slowT > 0);
    var snared = (state === STATE.PLAY && game.snareT > 0);
    var blink = (state === STATE.PLAY && game.invT > 0 && Math.sin(timeMs * 0.03) > 0);

    ufo.group.visible = !blink;
    ufo.ringMat.color.setHex(slowed ? 0xff8a3c : 0x4fe8ff);

    shipLight.position.set(shipX, shipY, 2.2);
    shipLight.intensity = 1.6 + (boost ? 2.2 : 0);

    if (ufo.beam) {
      ufo.beam.material.opacity = 0.08 + (boost ? 0.12 : 0);
      ufo.beam.material.color.setHex(slowed ? 0xff9a4c : 0x5fffe0);
      ufo.beam.visible = !blink;
    }

    for (var i = 0; i < ufo.lamps.length; i++) {
      var ph = Math.sin(timeMs * 0.008 + i * 0.8);
      var v = 0.55 + 0.45 * ph;
      if (slowed) ufo.lamps[i].color.setRGB(v, v * 0.48, v * 0.14);
      else ufo.lamps[i].color.setRGB(v * 0.62, v, v * 1.0);
    }

    /* 缠缚能量网动画 */
    snareFx.visible = snared;
    if (snared) {
      var tt = timeMs * 0.004;
      for (var k = 0; k < snareRings.length; k++) {
        snareRings[k].rotation.z = tt * (k % 2 ? -1 : 1) * (1.1 + k * 0.35);
      }
      snareFx.rotation.y = Math.sin(tt * 0.7) * 0.4;
      snareMat.opacity = 0.62 + Math.sin(timeMs * 0.02) * 0.24;
    }
  }

  /* ================= HUD ================= */
  function updateHud(force) {
    if (!el.score) return;
    var now = performance.now();
    if (!force && now - hudT < 90) return;
    hudT = now;

    el.score.textContent = game.score;
    el.waveChip.textContent = 'WAVE ' + game.wave;

    var comboText = '×' + game.combo;
    if (el.comboChip.textContent !== comboText) {
      el.comboChip.textContent = comboText;
      el.comboChip.classList.add('pop');
      setTimeout(function () { el.comboChip.classList.remove('pop'); }, 140);
    }

    var needG = Math.max(0, game.waveNeedGates - game.waveGates);
    var needK = Math.max(0, game.waveNeedKills - game.waveKills);
    el.obj.textContent = '目标：穿过 ' + needG + ' 道星环 · 击落 ' + needK + ' 个外星人';

    setFx(el.fxBoost, game.boost > 0, '超速 ×2 · ' + Math.ceil(game.boost) + 's');
    setFx(el.fxSlow, game.slowT > 0, '减速 · ' + Math.ceil(game.slowT) + 's');
    setFx(el.fxSnare, game.snareT > 0, '缠缚 · ' + Math.ceil(game.snareT) + 's');

    el.meterFill.style.width = (game.charge / 8 * 100) + '%';

    for (var i = 0; i < shEls.length; i++) {
      if (i < game.shield) shEls[i].classList.remove('off');
      else shEls[i].classList.add('off');
    }

    el.spd.textContent = Math.round(speed * 7);
    el.alt.textContent = Math.round((shipY + 3) * 40);
    el.dst.textContent = (game.dist / 100).toFixed(1);
  }

  /* ================= 主循环 ================= */
  var lastTs = 0;

  function loop(ts) {
    if (!lastTs) lastTs = ts;
    var dt = (ts - lastTs) / 1000;
    if (dt > 0.06) dt = 0.06;
    if (dt < 0) dt = 0;
    lastTs = ts;
    timeMs = ts;

    update(dt);
    renderer.render(scene, camera);
    requestAnimationFrame(loop);
  }

  /* ================= 启动 ================= */
  function boot() {
    initDom();
    resetGame();
    state = STATE.MENU;
    el.hud.classList.remove('on');

    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', function () {
      keys = Object.create(null);
      if (state === STATE.PLAY) pauseGame();
    });

    $('startBtn').addEventListener('click', startGame);
    $('resumeBtn').addEventListener('click', resumeGame);
    $('againBtn').addEventListener('click', startGame);

    document.addEventListener('pointerdown', function () { ac(); }, { once: true });

    pollSensor();
    if (location.hash === '#play') startGame();

    window.requestAnimationFrame(loop);
  }

  function onResize() {
    W = window.innerWidth;
    H = window.innerHeight;
    renderer.setSize(W, H, false);
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
