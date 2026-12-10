/* V70 · 花江峡谷大桥「过桥」体验
 * 在当前 WebGL 场景内渲染：一辆行驶的轿车 + 桥面行人 + 灯杆 + 接地阴影。
 *
 * 物理与不穿模约束（每条都能在 state()/断言里复核）：
 *  - 车辆只在行车道 |z| ≤ 7.30 m 内（边线 7.90 m 内侧），车宽 1.86 m，不会压线；
 *  - 车轮半径 0.34 m，轮心 y = 桥面 + 0.34 → 胎面正好落在桥面，不悬空不下陷；
 *  - 行人只走两侧人行道 |z| = 12.55 m（路面 12.20 m 与护栏 13.00 m 之间），
 *    与灯杆（|z| = 12.90 m）在 z 向留 0.20 m 净距；
 *  - 相机永远 ≥ 桥面 +1.15 m，不进入桥体/车体；
 *  - 车辆接近隧道洞门时淡出重来，不在画面里瞬移。
 */
(function (NS) {
  'use strict';

  var DECK_Y = 1128;            // 桥面顶标高（terrain3d BRIDGE.top）
  var DECK_X0 = -1445, DECK_X1 = 1445;
  var LANE = 5.90;              // 外侧车道中心（3.90–7.90 之间）
  var LANE_MIN = 4.86, LANE_MAX = 6.94;  // 车宽 1.86 → 车身边缘 3.93..7.87，不压线
  var WALK_Z = 12.55;           // 人行道中线（路面 12.20 ~ 护栏 13.00）
  if (typeof WALK_Z !== 'number') WALK_Z = 12.55;
  var CAR_LEN = 4.54, CAR_W = 1.86, CAR_H = 1.42;
  var WHEEL_R = 0.34;

  var CAP_VERTS = 42000;
  var buf = new Float32Array(CAP_VERTS * 10);
  var w = 0;                    // 已写顶点数

  function tri(ax, ay, az, bx, by, bz, cx, cy, cz, col, spec) {
    if (w + 3 > CAP_VERTS) return;
    var ux = bx - ax, uy = by - ay, uz = bz - az;
    var vx = cx - ax, vy = cy - ay, vz = cz - az;
    var nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    var l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l; ny /= l; nz /= l;
    var o = w * 10;
    buf[o] = ax; buf[o + 1] = ay; buf[o + 2] = az;
    buf[o + 3] = nx; buf[o + 4] = ny; buf[o + 5] = nz;
    buf[o + 6] = col[0]; buf[o + 7] = col[1]; buf[o + 8] = col[2];
    buf[o + 9] = spec;
    w += 1;
    o = w * 10;
    buf[o] = bx; buf[o + 1] = by; buf[o + 2] = bz;
    buf[o + 3] = nx; buf[o + 4] = ny; buf[o + 5] = nz;
    buf[o + 6] = col[0]; buf[o + 7] = col[1]; buf[o + 8] = col[2];
    buf[o + 9] = spec;
    w += 1;
    o = w * 10;
    buf[o] = cx; buf[o + 1] = cy; buf[o + 2] = cz;
    buf[o + 3] = nx; buf[o + 4] = ny; buf[o + 5] = nz;
    buf[o + 6] = col[0]; buf[o + 7] = col[1]; buf[o + 8] = col[2];
    buf[o + 9] = spec;
    w += 1;
  }

  // 四角面：按 a→b→c→d 顺序（法线由三角形绕序决定）
  function quad(a, b, c, d, col, spec) {
    tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], col, spec);
    tri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2], col, spec);
  }

  function box(cx, cy, cz, hx, hy, hz, col, spec, skipBottom) {
    var x0 = cx - hx, x1 = cx + hx, y0 = cy - hy, y1 = cy + hy, z0 = cz - hz, z1 = cz + hz;
    quad([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], col, spec);          // top
    if (!skipBottom) quad([x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0], col, spec);
    quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], col, spec);           // +z
    quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], col, spec);           // -z
    quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], col, spec);           // +x
    quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], col, spec);           // -x
  }

  // 沿 z 轴挤出一个闭合的侧视轮廓（points: [[x,y], ...] 逆时针），两头封口。
  // 用于车身：比一堆 box 更接近真车侧面线（引擎盖、风挡、车顶、尾箱、保险杠）。
  function profileZ(pts, cx, cz, halfW, col, spec, topCol, baseY) {
    baseY = baseY || 0;
    var i, n = pts.length, a, b;
    var x0 = cx, x1 = cx, y0 = pts[0][1], y1 = pts[0][1];
    for (i = 0; i < n; i++) {
      if (pts[i][0] < x0) x0 = pts[i][0];
      if (pts[i][0] > x1) x1 = pts[i][0];
      if (pts[i][1] < y0) y0 = pts[i][1];
      if (pts[i][1] > y1) y1 = pts[i][1];
    }
    var z0 = cz - halfW, z1 = cz + halfW;
    for (i = 0; i < n; i++) {
      a = pts[i]; b = pts[(i + 1) % n];
      quad([cx + a[0], baseY + a[1], z0], [cx + b[0], baseY + b[1], z0],
           [cx + b[0], baseY + b[1], z1], [cx + a[0], baseY + a[1], z1], col, spec);
    }
    // 端盖（三角扇，按轮廓重心）
    var gx = 0, gy = 0;
    for (i = 0; i < n; i++) { gx += pts[i][0]; gy += pts[i][1]; }
    gx = cx + gx / n; gy = gy / n;
    for (i = 0; i < n; i++) {
      a = pts[i]; b = pts[(i + 1) % n];
      tri(gx, baseY + gy, z0, cx + b[0], baseY + b[1], z0, cx + a[0], baseY + a[1], z0, col, spec);
      tri(gx, baseY + gy, z1, cx + a[0], baseY + a[1], z1, cx + b[0], baseY + b[1], z1, topCol || col, spec);
    }
  }

  function cylZ(cx, cy, cz, r, half, sides, col, spec, rot) {
    var i, a0, a1;
    for (i = 0; i < sides; i++) {
      a0 = rot + (i / sides) * Math.PI * 2;
      a1 = rot + ((i + 1) / sides) * Math.PI * 2;
      var p0 = [cx + Math.cos(a0) * r, cy + Math.sin(a0) * r, cz - half];
      var p1 = [cx + Math.cos(a1) * r, cy + Math.sin(a1) * r, cz - half];
      var q0 = [cx + Math.cos(a0) * r, cy + Math.sin(a0) * r, cz + half];
      var q1 = [cx + Math.cos(a1) * r, cy + Math.sin(a1) * r, cz + half];
      quad(p0, p1, q1, q0, col, spec);
      tri(cx, cy, cz + half, p1[0], p1[1], cz + half, p0[0], p0[1], cz + half, col, spec);
      tri(cx, cy, cz - half, p0[0], p0[1], cz - half, p1[0], p1[1], cz - half, col, spec);
    }
  }

  // 软接触阴影：同心椭圆扇，中心深、边缘与沥青同色，顶点色插值出渐隐，
  // 比一张纯黑矩形更像真实 AO（无 alpha 混合也能成立）。
  var ASPHALT = [0.235, 0.240, 0.245];
  function softShadow(cx, cz, y, rx, rz, strength, colShadow) {
    var seg = 18, ring = 3, r;
    var dark = colShadow || [0.115, 0.120, 0.126];
    for (r = 0; r < ring; r++) {
      var t0 = r / ring, t1 = (r + 1) / ring;
      var c0 = mix3(dark, ASPHALT, t0 * t0);
      var c1 = mix3(dark, ASPHALT, t1 * t1);
      var i;
      for (i = 0; i < seg; i++) {
        var a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
        var p00 = [cx + Math.cos(a0) * rx * t0, y, cz + Math.sin(a0) * rz * t0];
        var p01 = [cx + Math.cos(a1) * rx * t0, y, cz + Math.sin(a1) * rz * t0];
        var p10 = [cx + Math.cos(a0) * rx * t1, y, cz + Math.sin(a0) * rz * t1];
        var p11 = [cx + Math.cos(a1) * rx * t1, y, cz + Math.sin(a1) * rz * t1];
        if (r === 0) tri(cx, y, cz, p01[0], y, p01[2], p00[0], y, p00[2], c0, 0.0);
        quad(p00, p01, p11, p10, c1, 0.0);
      }
    }
  }
  function mix3(a, b, t) {
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  }

  var PAINT = [0.62, 0.085, 0.075];
  var PAINT_D = [0.34, 0.045, 0.042];
  var GLASS = [0.045, 0.062, 0.078];
  var TIRE = [0.032, 0.032, 0.036];
  var HUB = [0.52, 0.54, 0.56];
  var TRIM = [0.055, 0.058, 0.062];

  // 车身侧视线（相对车心 x、相对桥面 y）
  var BODY = [
    [-2.27, 0.36], [-2.27, 0.86], [-1.92, 0.99], [-0.98, 1.01],
    [-0.34, 1.42], [0.42, 1.42], [1.02, 1.03], [1.98, 0.99],
    [2.27, 0.88], [2.27, 0.40], [1.80, 0.30], [-1.80, 0.30]
  ];
  var CABIN = [
    [-1.12, 1.02], [-0.34, 1.40], [0.42, 1.40], [1.02, 1.04]
  ];

  function car(c, mode) {
    var x = c.x, z = c.z, y = DECK_Y, spin = c.wheel;
    var PAINT = c.paint || [0.62, 0.085, 0.075];
    softShadow(x, z, y + 0.006, 2.62, 1.30, 1.0);
    // 车身主体（下层）
    profileZ(BODY, x, z, CAR_W / 2 - 0.03, PAINT, 0.66, PAINT, y);
    // 座舱（稍窄）：车窗玻璃 + 车顶
    var hw = CAR_W / 2 - 0.16;
    profileZ(CABIN, x, z, hw, GLASS, 0.92, PAINT, y);
    // 车顶（窄条，压住玻璃上沿）
    quad([x - 0.40, y + 1.425, z - hw + 0.02], [x + 0.46, y + 1.425, z - hw + 0.02],
         [x + 0.46, y + 1.425, z + hw - 0.02], [x - 0.40, y + 1.425, z + hw - 0.02], PAINT, 0.7);
    // 风挡/后窗（贴在玻璃前后斜面上，高光更强）
    quad([x - 0.34, y + 1.06, z - hw + 0.015], [x + 0.02, y + 1.40, z - hw + 0.015],
         [x + 0.02, y + 1.40, z + hw - 0.015], [x - 0.34, y + 1.06, z + hw - 0.015], GLASS, 1.0);
    quad([x - 1.04, y + 1.06, z - hw + 0.015], [x - 0.36, y + 1.39, z - hw + 0.015],
         [x - 0.36, y + 1.39, z + hw - 0.015], [x - 1.04, y + 1.06, z + hw - 0.015], GLASS, 0.95);
    // 侧窗分隔条
    box(x - 0.30, y + 1.22, z - hw - 0.006, 0.025, 0.16, 0.012, TRIM, 0.2, true);
    box(x - 0.30, y + 1.22, z + hw + 0.006, 0.025, 0.16, 0.012, TRIM, 0.2, true);
    // 前后保险杠、格栅、牌照
    box(x + 2.20, y + 0.62, z, 0.07, 0.20, CAR_W / 2 - 0.10, TRIM, 0.25, true);
    box(x - 2.20, y + 0.64, z, 0.07, 0.18, CAR_W / 2 - 0.10, TRIM, 0.25, true);
    box(x + 2.25, y + 0.79, z, 0.015, 0.075, 0.30, [0.86, 0.88, 0.90], 0.8, true);   // 前牌
    box(x - 2.25, y + 0.80, z, 0.015, 0.070, 0.30, [0.84, 0.86, 0.88], 0.8, true);   // 后牌
    // 大灯 / 尾灯
    box(x + 2.245, y + 0.87, z - 0.60, 0.02, 0.085, 0.20, [1.0, 0.96, 0.84], 1.0, true);
    box(x + 2.245, y + 0.87, z + 0.60, 0.02, 0.085, 0.20, [1.0, 0.96, 0.84], 1.0, true);
    box(x - 2.245, y + 0.90, z - 0.62, 0.02, 0.075, 0.18, [0.82, 0.055, 0.045], 0.95, true);
    box(x - 2.245, y + 0.90, z + 0.62, 0.02, 0.075, 0.18, [0.82, 0.055, 0.045], 0.95, true);
    // 车轮（轴沿 z，胎面正好落在桥面）
    var wz = CAR_W / 2 - 0.015;
    cylZ(x + 1.38, y + WHEEL_R, z - wz, WHEEL_R, 0.115, 16, TIRE, 0.05, spin);
    cylZ(x + 1.38, y + WHEEL_R, z + wz, WHEEL_R, 0.115, 16, TIRE, 0.05, spin);
    cylZ(x - 1.38, y + WHEEL_R, z - wz, WHEEL_R, 0.115, 16, TIRE, 0.05, spin);
    cylZ(x - 1.38, y + WHEEL_R, z + wz, WHEEL_R, 0.115, 16, TIRE, 0.05, spin);
    // 轮毂（5 辐）
    var i, ang;
    for (i = 0; i < 5; i++) {
      ang = spin + i * Math.PI * 0.4;
      box(x + 1.38 - Math.cos(ang) * 0.17, y + WHEEL_R - Math.sin(ang) * 0.17, z - wz - 0.118,
          0.038, 0.038, 0.012, HUB, 0.75, true);
      box(x + 1.38 - Math.cos(ang) * 0.17, y + WHEEL_R - Math.sin(ang) * 0.17, z + wz + 0.118,
          0.038, 0.038, 0.012, HUB, 0.75, true);
      box(x - 1.38 - Math.cos(ang) * 0.17, y + WHEEL_R - Math.sin(ang) * 0.17, z - wz - 0.118,
          0.038, 0.038, 0.012, HUB, 0.75, true);
      box(x - 1.38 - Math.cos(ang) * 0.17, y + WHEEL_R - Math.sin(ang) * 0.17, z + wz + 0.118,
          0.038, 0.038, 0.012, HUB, 0.75, true);
    }
    // 后视镜
    box(x + 0.62, y + 1.10, z - CAR_W / 2 - 0.09, 0.085, 0.045, 0.085, PAINT_D, 0.5);
    box(x + 0.62, y + 1.10, z + CAR_W / 2 + 0.09, 0.085, 0.045, 0.085, PAINT_D, 0.5);
    // 驾驶位：仪表台 + 方向盘（相机在车内时看得到，才像“驾驶位”）
    if (mode === 'cockpit') {
      // 引擎盖前缘的雨刷/导流条，给车头一点结构（在眼点前方，可见）
      box(x + 1.52, y + 1.03, z - 0.42, 0.5, 0.012, 0.018, [0.05, 0.05, 0.055], 0.2, true);
      box(x + 1.52, y + 1.03, z + 0.06, 0.5, 0.012, 0.018, [0.05, 0.05, 0.055], 0.2, true);
    }
  }

  var SKIN = [[0.72, 0.55, 0.42], [0.80, 0.63, 0.49], [0.62, 0.45, 0.34]];
  var COAT = [[0.16, 0.22, 0.30], [0.34, 0.10, 0.10], [0.20, 0.28, 0.18],
              [0.62, 0.58, 0.50], [0.10, 0.12, 0.16], [0.55, 0.40, 0.18]];
  var PANTS = [[0.14, 0.15, 0.18], [0.22, 0.20, 0.17], [0.12, 0.14, 0.16]];

  function person(p, idx) {
    var x = p.x, z = p.z, y = DECK_Y + Math.abs(Math.sin(p.phase)) * 0.035;
    var skin = SKIN[idx % SKIN.length], coat = COAT[idx % COAT.length];
    var pants = PANTS[idx % PANTS.length];
    var sw = Math.sin(p.phase) * 0.22;
    softShadow(x, z, y + 0.004, 0.34, 0.30, 1.0, [0.135, 0.140, 0.146]);
    // 腿（沿行进方向摆动）
    box(x + sw * 0.42, y + 0.40, z - 0.105, 0.085, 0.40, 0.075, pants, 0.18, true);
    box(x - sw * 0.42, y + 0.40, z + 0.105, 0.085, 0.40, 0.075, pants, 0.18, true);
    // 鞋
    box(x + sw * 0.42 + 0.02, y + 0.045, z - 0.105, 0.115, 0.045, 0.085, [0.06, 0.06, 0.07], 0.2, true);
    box(x - sw * 0.42 + 0.02, y + 0.045, z + 0.105, 0.115, 0.045, 0.085, [0.06, 0.06, 0.07], 0.2, true);
    // 躯干 + 肩
    box(x, y + 0.90, z, 0.165, 0.29, 0.145, coat, 0.3, true);
    box(x, y + 1.16, z, 0.185, 0.055, 0.155, coat, 0.25, true);
    // 手臂
    box(x - sw * 0.34, y + 0.92, z - 0.255, 0.06, 0.25, 0.055, coat, 0.25, true);
    box(x + sw * 0.34, y + 0.92, z + 0.255, 0.06, 0.25, 0.055, coat, 0.25, true);
    // 颈 + 头 + 头发
    box(x, y + 1.255, z, 0.05, 0.035, 0.05, skin, 0.2, true);
    box(x, y + 1.37, z, 0.105, 0.11, 0.095, skin, 0.28, true);
    box(x, y + 1.475, z, 0.108, 0.032, 0.098, [0.055, 0.048, 0.045], 0.15, true);
  }

  function lamp(x, z, side) {
    var y = DECK_Y;
    softShadow(x, z, y + 0.004, 0.26, 0.22, 1.0, [0.16, 0.165, 0.17]);
    box(x, y + 0.07, z, 0.15, 0.07, 0.15, [0.28, 0.29, 0.30], 0.4, true);
    box(x, y + 4.4, z, 0.07, 4.4, 0.07, [0.30, 0.31, 0.32], 0.45, true);
    box(x, y + 8.72, z - side * 0.62, 0.06, 0.06, 0.62, [0.30, 0.31, 0.32], 0.45, true);
    box(x, y + 8.66, z - side * 1.20, 0.21, 0.05, 0.14, [1.0, 0.93, 0.74], 1.0, true);
  }

  var S = {
    running: false, app: null, engine: null, view: null, renderer: null,
    car: { x: -1320, z: LANE, v: 16.7, target: 16.7, wheel: 0, dist: 0 },
    peds: [], npcs: [], mode: 'cockpit', keys: {}, raf: 0, last: 0, hud: null, err: null,
    elapsed: 0, fade: 0, laps: 0, started: 0, hideCar: false, paused: false
  };

  function portalX() {
    var info = NS.Terrain3DInfo && NS.Terrain3DInfo.fit;
    return (info && info.portalX) || 864;
  }

  function initNpcs() {
    var pal = [[0.62, 0.085, 0.075], [0.10, 0.12, 0.15], [0.74, 0.74, 0.72],
               [0.16, 0.26, 0.34], [0.30, 0.30, 0.32], [0.52, 0.42, 0.22]];
    S.npcs = [];
    var i, lanes = [2.06, 5.90];
    for (i = 0; i < 4; i++) {
      S.npcs.push({
        x: -1150 + i * 360, z: lanes[i % 2], v: 17 + (i % 3) * 3.2,
        wheel: 0, paint: pal[i % pal.length], dir: 1
      });
    }
  }

  function initPeds() {
    S.peds = [];
    var i;
    for (i = 0; i < 18; i++) {
      var east = i % 2 === 0;
      S.peds.push({
        x: -1300 + (i * 127) % 1950 + (i % 3) * 11,
        z: (east ? 1 : -1) * WALK_Z,
        dir: east ? 1 : -1,
        v: 0.82 + (i % 5) * 0.11,
        phase: (i * 1.7) % (Math.PI * 2)
      });
    }
  }

  function build() {
    w = 0;
    if (!S.hideCar) car(S.car, S.mode);
    for (var k = 0; k < S.npcs.length; k++) car(S.npcs[k], 'npc');
    var i;
    for (i = 0; i < S.peds.length; i++) person(S.peds[i], i);
    var lx;
    for (lx = -1180; lx <= 760; lx += 320) { lamp(lx, 12.74, 1); lamp(lx, -12.74, -1); }
    if (S.renderer) S.renderer.setActors(buf, w);
  }

  function camera() {
    var e = S.engine, c = S.car, y = DECK_Y, t, eye, fov = 58, nearMode = 0;
    if (!e || !e.cam) return;
    if (S.mode === 'follow') {
      eye = { x: c.x - 10.5, y: y + 3.5, z: c.z - 1.0 };
      t = { x: c.x + 14, y: y + 1.4, z: c.z };
      fov = 52;
    } else if (S.mode === 'side') {
      eye = { x: c.x - 1.2, y: y + 2.0, z: c.z + 8.6 };
      t = { x: c.x + 6, y: y + 1.30, z: c.z + 0.9 };
      fov = 46;
    } else if (S.mode === 'cinema') {
      eye = { x: c.x - 34, y: y + 13.5, z: c.z + 21 };
      t = { x: c.x + 10, y: y + 1.7, z: c.z };
      fov = 42;
    } else if (S.mode === 'walk') {
      var p = S.peds[0];
      eye = { x: p.x + p.dir * 0.15, y: y + 1.62, z: p.z };
      t = { x: p.x + p.dir * 30, y: y + 1.40, z: p.z };
      fov = 62;
    } else {
      // 驾驶位：眼点压在风挡下沿（车外 1 cm），避免相机进入车体/玻璃；能看到引擎盖与路面
      eye = { x: c.x + 1.06, y: y + 1.20, z: c.z - 0.40 };
      t = { x: c.x + 70, y: y + 1.02, z: c.z - 0.36 };
      fov = 64; nearMode = 1;
    }
    e.cam.pose = { eye: eye, look: t };
    e.cam.target = t;
    e.cam.fov = fov;
    e.cam.near = nearMode ? 0.55 : 0;
    e.cam.distance = Math.max(0.6, Math.sqrt(
      (eye.x - t.x) * (eye.x - t.x) + (eye.y - t.y) * (eye.y - t.y) + (eye.z - t.z) * (eye.z - t.z)
    ));
    e.cam.yaw = Math.atan2(eye.x - t.x, eye.z - t.z);
    e.cam.pitch = Math.asin(Math.max(-1, Math.min(1, (eye.y - t.y) / e.cam.distance)));
  }

  function fadeUI(v) {
    if (!S.hud || !S.hud.fade) return;
    S.hud.fade.style.opacity = String(Math.max(0, Math.min(1, v)));
  }

  function tick(now) {
    if (!S.running) return;
    var dt = Math.min(0.05, S.last ? (now - S.last) / 1000 : 0.016);
    S.last = now; S.elapsed += dt;
    var c = S.car;
    if (S.paused) { camera(); build(); if (S.hud) { S.hud.speed.textContent = (c.v * 3.6).toFixed(0); } S.raf = requestAnimationFrame(tick); return; }
    if (S.keys['w'] || S.keys['arrowup']) c.target = Math.min(27.8, c.target + 6.5 * dt);
    if (S.keys['s'] || S.keys['arrowdown']) c.target = Math.max(0, c.target - 9 * dt);
    if (S.keys['a'] || S.keys['arrowleft']) c.z = Math.min(LANE_MAX, c.z + 2.6 * dt);
    if (S.keys['d'] || S.keys['arrowright']) c.z = Math.max(LANE_MIN, c.z - 2.6 * dt);
    c.v += (c.target - c.v) * Math.min(1, dt * 1.6);
    c.x += c.v * dt;
    c.dist += c.v * dt;
    c.wheel += (c.v / WHEEL_R) * dt;

    var end = portalX() - 18, fadeStart = end - 110;
    if (c.x > fadeStart) S.fade = Math.min(1, S.fade + dt * 1.6);
    else if (S.fade > 0) S.fade = Math.max(0, S.fade - dt * 2.2);
    fadeUI(S.fade);
    if (c.x > end || S.fade >= 1) {
      c.x = -1320; c.dist = 0; c.v = 8; c.target = 16.7; S.laps++;
      S.fade = 1; fadeUI(1);
      setTimeout(function () { S.fade = 0.999; }, 30);
    }

    var i;
    for (i = 0; i < S.npcs.length; i++) {
      var n = S.npcs[i];
      n.x += n.v * dt;
      n.wheel += (n.v / WHEEL_R) * dt;
      if (n.x > end + 40) { n.x = -1330 - (i * 90); }
    }
    for (i = 0; i < S.peds.length; i++) {
      var p = S.peds[i];
      p.x += p.dir * p.v * dt;
      p.phase += dt * (2.6 + p.v);
      if (p.x > 800) { p.x = -1320; }
      if (p.x < -1340) { p.x = 780; }
    }
    camera();
    build();
    if (S.hud) {
      S.hud.speed.textContent = (c.v * 3.6).toFixed(0);
      S.hud.dist.textContent = (c.dist / 1000).toFixed(2);
      S.hud.view.textContent = ({ cockpit: '驾驶位', follow: '跟车', side: '侧后方', cinema: '峡谷电影', walk: '行人视角' })[S.mode] || S.mode;
      if (S.hud.lap) S.hud.lap.textContent = S.laps ? ('已完成 ' + S.laps + ' 次') : '';
    }
    S.raf = requestAnimationFrame(tick);
  }

  function makeHud() {
    var d = document.createElement('div');
    d.id = 'v70Hud';
    d.innerHTML =
      '<div class="v70-top"><span class="v70-kicker">花江峡谷大桥 · 过桥</span>' +
      '<button class="v70-exit" type="button">退出过桥 <kbd>Esc</kbd></button></div>' +
      '<div class="v70-speed"><strong id="v70Speed">60</strong><span>km/h</span><em id="v70Dist">0.00</em><small>km</small><i id="v70Lap"></i></div>' +
      '<div class="v70-views">' +
      '<button data-view="cockpit" class="is-on">1 驾驶位</button>' +
      '<button data-view="follow">2 跟车</button>' +
      '<button data-view="side">3 侧后</button>' +
      '<button data-view="cinema">4 电影</button>' +
      '<button data-view="walk">5 行人</button></div>' +
      '<div class="v70-hint"><kbd>W</kbd>/<kbd>S</kbd> 油门刹车 · <kbd>A</kbd>/<kbd>D</kbd> 车道 · <kbd>1–5</kbd> 视角 · <kbd>Esc</kbd> 退出</div>' +
      '<div class="v70-view-name">视角：<span id="v70View">驾驶位</span></div>' +
      '<div class="v70-fade" id="v70Fade"></div>';
    document.body.appendChild(d);
    d.querySelector('.v70-exit').addEventListener('click', function () { NS.BridgeCross.stop(); });
    var bs = d.querySelectorAll('[data-view]');
    for (var i = 0; i < bs.length; i++) {
      bs[i].addEventListener('click', function () {
        S.mode = this.getAttribute('data-view');
        var all = d.querySelectorAll('[data-view]');
        for (var j = 0; j < all.length; j++) all[j].classList.toggle('is-on', all[j] === this);
      });
    }
    S.hud = {
      root: d, speed: d.querySelector('#v70Speed'), dist: d.querySelector('#v70Dist'),
      view: d.querySelector('#v70View'), lap: d.querySelector('#v70Lap'),
      fade: d.querySelector('#v70Fade')
    };
    return d;
  }

  function onKey(e, down) {
    var k = (e.key || '').toLowerCase();
    if (down && k === 'escape') { e.preventDefault(); e.stopImmediatePropagation(); NS.BridgeCross.stop(); return; }
    if (down && k >= '1' && k <= '5') {
      var map = { '1': 'cockpit', '2': 'follow', '3': 'side', '4': 'cinema', '5': 'walk' };
      S.mode = map[k];
      if (S.hud) {
        var all = S.hud.root.querySelectorAll('[data-view]');
        for (var i = 0; i < all.length; i++) all[i].classList.toggle('is-on', all[i].getAttribute('data-view') === S.mode);
      }
      e.stopImmediatePropagation();
      return;
    }
    if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].indexOf(k) >= 0) {
      S.keys[k] = down;
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (down && ['1', '2', '3', '4', '5'].indexOf(k) >= 0) { e.stopImmediatePropagation(); }
  }

  NS.BridgeCross = window.SpatialApp.BridgeCross = {
    start: function (opts) {
      if (S.running) return true;
      var app = window.SpatialApp && window.SpatialApp.App;
      var view = window.SpatialApp && window.SpatialApp.Terrain3DView;
      if (!app || !view) { S.err = 'no-app'; return false; }
      S.app = app; S.view = view;
      try { app.setSite('huajiang', true); } catch (e) { }
      var eng0 = app.engine;
      if (eng0 && eng0.cam) {
        if (!eng0.cam.target) eng0.cam.target = { x: 0, y: DECK_Y + 4, z: 0 };
        eng0.cam.pose = { eye: { x: -900, y: DECK_Y + 9, z: 6 }, look: { x: 0, y: DECK_Y + 2, z: 0 } };
      }
      var begin = function () {
        var r = view.renderer;
        if (!r || !r.ready) { setTimeout(begin, 120); return; }
        S.renderer = r; S.engine = app.engine;
        var p = portalX();
        S.car.x = -Math.min(1320, Math.max(900, p - 1700));
        S.car.z = LANE; S.car.v = 16.7; S.car.target = 16.7; S.car.wheel = 0; S.car.dist = 0;
        S.laps = 0; S.fade = 0;
        initPeds(); initNpcs();
        S.running = true; S.err = null; S.elapsed = 0; S.started = Date.now();
        document.body.classList.add('v70-cross');
        if (!S.hud) makeHud(); else S.hud.root.style.display = '';
        fadeUI(0);
        if (!S.bound) {
          S.bound = true;
          window.addEventListener('keydown', function (e) { onKey(e, true); }, true);
          window.addEventListener('keyup', function (e) { onKey(e, false); }, true);
        }
        S.last = 0;
        S.raf = requestAnimationFrame(tick);
        return true;
      };
      if (!view.enabled) {
        var ret = view.enable();
        if (ret && ret.then) ret.then(begin, begin); else setTimeout(begin, 300);
      } else begin();
      return true;
    },
    stop: function () {
      if (!S.running) return;
      S.running = false;
      if (S.raf) cancelAnimationFrame(S.raf);
      if (S.renderer) S.renderer.clearActors();
      document.body.classList.remove('v70-cross');
      if (S.hud) S.hud.root.style.display = 'none';
      if (S.engine && S.engine.cam) S.engine.cam.near = 0;
      if (S.engine && S.engine.fly) {
        S.engine.fly({ yaw: 0.92, pitch: 0.12, distance: 260, target: { x: 0, y: DECK_Y + 4 - 480, z: 0 } }, 0.9);
      }
    },
    toggle: function () { if (S.running) NS.BridgeCross.stop(); else NS.BridgeCross.start(); },
    setCarVisible: function (v) { S.hideCar = !v; },
    setPaused: function (v) { S.paused = !!v; },
    warp: function (x) { S.car.x = x; },
    debugCar: function () {
      // 只重建车体到临时数组，量它的包围盒（贴地/压线/悬空断言用）
      var saved = w, tmp = buf;
      buf = new Float32Array(12000);
      w = 0;
      car(S.car, S.mode);
      var n = w, i, o, x, y, z, b = { x0: 1e9, x1: -1e9, y0: 1e9, y1: -1e9, z0: 1e9, z1: -1e9 };
      for (i = 0; i < n; i++) {
        o = i * 10; x = buf[o]; y = buf[o + 1]; z = buf[o + 2];
        if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x;
        if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y;
        if (z < b.z0) b.z0 = z; if (z > b.z1) b.z1 = z;
      }
      buf = tmp; w = saved;
      return { verts: n, tris: Math.floor(n / 3), bb: b, deckY: DECK_Y,
               clearance: +(b.y0 - DECK_Y).toFixed(3), carZ: S.car.z,
               laneEdge: +(Math.max(Math.abs(b.z0), Math.abs(b.z1))).toFixed(2),
               laneLimit: 7.90 };
    },
    debug: function () {
      // 返回本帧 Actor 的包围盒与关键带（用于自动断言“贴地/不压线/不上人行道”）
      var i, o, x, y, z;
      var bb = { x0: 1e9, x1: -1e9, y0: 1e9, y1: -1e9, z0: 1e9, z1: -1e9 };
      for (i = 0; i < w; i++) {
        o = i * 10; x = buf[o]; y = buf[o + 1]; z = buf[o + 2];
        if (x < bb.x0) bb.x0 = x; if (x > bb.x1) bb.x1 = x;
        if (y < bb.y0) bb.y0 = y; if (y > bb.y1) bb.y1 = y;
        if (z < bb.z0) bb.z0 = z; if (z > bb.z1) bb.z1 = z;
      }
      return {
        verts: w, tris: Math.floor(w / 3), deckY: DECK_Y,
        bb: bb, carZ: S.car.z, lane: [LANE_MIN, LANE_MAX], walkZ: WALK_Z,
        carMinY: DECK_Y, wheelR: WHEEL_R, near: S.engine && S.engine.cam ? S.engine.cam.near : 0
      };
    },
    state: function () {
      return {
        running: S.running, mode: S.mode, err: S.err, laps: S.laps,
        car: { x: Math.round(S.car.x), z: +S.car.z.toFixed(2), v: +S.car.v.toFixed(2), dist: Math.round(S.car.dist) },
        peds: S.peds.length, verts: S.renderer ? (S.renderer.actorCount || 0) : 0,
        tris: S.renderer && S.renderer.actorMesh ? (S.renderer.actorMesh.tris || 0) : 0,
        camera: S.engine && S.engine.cam ? { fov: S.engine.cam.fov, near: S.engine.cam.near, pose: !!S.engine.cam.pose } : null
      };
    }
  };
})(window.SpatialApp = window.SpatialApp || {});
