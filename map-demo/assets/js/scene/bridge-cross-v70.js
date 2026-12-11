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
  var XFORM = null;              // 车身俯仰/侧倾时对顶点做的刚体变换

  function tri(ax, ay, az, bx, by, bz, cx, cy, cz, col, spec) {
    if (w + 3 > CAP_VERTS) return;
    if (XFORM) {
      var qa = XFORM(ax, ay, az), qb = XFORM(bx, by, bz), qc = XFORM(cx, cy, cz);
      ax = qa[0]; ay = qa[1]; az = qa[2];
      bx = qb[0]; by = qb[1]; bz = qb[2];
      cx = qc[0]; cy = qc[1]; cz = qc[2];
    }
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

  // 前轮带转向角：绕 y 轴转 yaw 后仍是圆柱，但轴向不再沿 z。
  function wheelYaw(cx, cy, cz, r, half, sides, col, spec, rot, yaw) {
    var cyw = Math.cos(yaw), syw = Math.sin(yaw), i, a0, a1;
    function pt(a, side) {
      var lx = Math.cos(a) * r, ly = Math.sin(a) * r, lz = side * half;
      return [cx + lx * cyw + lz * syw, cy + ly, cz - lx * syw + lz * cyw];
    }
    var c0 = pt(0, 0);
    for (i = 0; i < sides; i++) {
      a0 = rot + (i / sides) * Math.PI * 2; a1 = rot + ((i + 1) / sides) * Math.PI * 2;
      var p0 = pt(a0, -1), p1 = pt(a1, -1), q0 = pt(a0, 1), q1 = pt(a1, 1);
      quad(p0, p1, q1, q0, col, spec);
      tri(c0[0], c0[1], c0[2], p1[0], p1[1], p1[2], p0[0], p0[1], p0[2], col, spec);
      tri([cx][0], cy, cz, q0[0], q0[1], q0[2], q1[0], q1[1], q1[2], col, spec);
    }
  }

  // 圆杆：从 a 到 b 的方截面梁（A 柱、轮辐、方向盘辐条都用它）
  function strut(a, b, r, col, spec) {
    var ax = a[0], ay = a[1], az = a[2], bx = b[0], by = b[1], bz = b[2];
    var dx = bx - ax, dy = by - ay, dz = bz - az;
    var l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    var ux = dx / l, uy = dy / l, uz = dz / l;
    var hx = Math.abs(uy) < 0.9 ? 0 : 1, hy = Math.abs(uy) < 0.9 ? 1 : 0;
    var px = uy * 0 - uz * hy, py = uz * hx - ux * 0, pz = ux * hy - uy * hx;
    var pl = Math.sqrt(px * px + py * py + pz * pz) || 1; px /= pl; py /= pl; pz /= pl;
    var qx = uy * pz - uz * py, qy = uz * px - ux * pz, qz = ux * py - uy * px;
    function at(t2, sp, sq) { return [ax + dx * t2 + px * sp + qx * sq, ay + dy * t2 + py * sp + qy * sq, az + dz * t2 + pz * sp + qz * sq]; }
    quad(at(0, -r, -r), at(0, r, -r), at(1, r, -r), at(1, -r, -r), col, spec);
    quad(at(0, r, -r), at(0, r, r), at(1, r, r), at(1, r, -r), col, spec);
    quad(at(0, r, r), at(0, -r, r), at(1, -r, r), at(1, r, r), col, spec);
    quad(at(0, -r, r), at(0, -r, -r), at(1, -r, -r), at(1, -r, r), col, spec);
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
  // 舱内视角用的下半车身：去掉 A 柱以上的“温室”，只留腰线以下与引擎盖，
  // 否则从舱内往正前方看，会撞上车顶/风挡那块金属面的背面（整屏发黑）。
  var BODY_LOW = [
    [-2.27, 0.36], [-2.27, 0.86], [-1.92, 0.99], [-0.98, 1.01],
    [-0.34, 1.02], [1.02, 1.03], [1.98, 0.99],
    [2.27, 0.88], [2.27, 0.40], [1.80, 0.30], [-1.80, 0.30]
  ];
  var CABIN = [
    [-1.12, 1.02], [-0.34, 1.40], [0.42, 1.40], [1.02, 1.04]
  ];

  function car(c, mode) {
    var x = c.x, z = c.z, y = DECK_Y, spin = c.wheel;
    var PAINT = c.paint || [0.62, 0.085, 0.075];
    softShadow(x, z, y + 0.006, 2.62, 1.30, 1.0);
    // 车身俯仰（加速抬头/刹车点头）与侧倾：只作用于车身，不作用于车轮与阴影
    var pitch = c.pitch || 0, roll = c.roll || 0;
    if (pitch || roll) {
      var cyr = Math.cos(roll), syr = Math.sin(roll), cpr = Math.cos(pitch), spr = Math.sin(pitch);
      XFORM = function (px, py, pz) {
        var dx = px - x, dy = py - y, dz = pz - z;
        var ry = dy * cyr - dz * syr, rz = dy * syr + dz * cyr;
        var rx = dx * cpr - ry * spr, ry2 = dx * spr + ry * cpr;
        return [x + rx, y + ry2, z + rz];
      };
    }
    // 车身主体（下层）
    if (mode !== 'cockpit') {
      profileZ(BODY, x, z, CAR_W / 2 - 0.03, PAINT, 0.66, PAINT, y);
    }
    // 座舱（稍窄）：车窗玻璃 + 车顶。舱内视角不画玻璃壳，否则从内部看是一层暗色背面。
    var hw = CAR_W / 2 - 0.16;
    if (mode !== 'cockpit') profileZ(CABIN, x, z, hw, GLASS, 0.92, PAINT, y);
    // 车顶（窄条，压住玻璃上沿）；舱内视角不画，否则是一块横在头顶的背面
    if (mode !== 'cockpit') {
      quad([x - 0.40, y + 1.425, z - hw + 0.02], [x + 0.46, y + 1.425, z - hw + 0.02],
           [x + 0.46, y + 1.425, z + hw - 0.02], [x - 0.40, y + 1.425, z + hw - 0.02], PAINT, 0.7);
    }
    // 前风挡（x+0.42→x+1.02 的斜面上）。舱内视角不能画，否则这块不透明玻璃会糊住整屏。
    if (mode !== 'cockpit') {
      quad([x + 1.02, y + 1.05, z - hw + 0.015], [x + 0.42, y + 1.40, z - hw + 0.015],
           [x + 0.42, y + 1.40, z + hw - 0.015], [x + 1.02, y + 1.05, z + hw - 0.015], GLASS, 1.0);
    }
    quad([x - 1.12, y + 1.05, z - hw + 0.015], [x - 0.34, y + 1.40, z - hw + 0.015],
         [x - 0.34, y + 1.40, z + hw - 0.015], [x - 1.12, y + 1.05, z + hw - 0.015], GLASS, 0.95);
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
    var RL = c.brake ? [1.0, 0.16, 0.10] : [0.82, 0.055, 0.045];
    box(x - 2.245, y + 0.90, z - 0.62, 0.02, 0.075, 0.18, RL, c.brake ? 1.0 : 0.95, true);
    box(x - 2.245, y + 0.90, z + 0.62, 0.02, 0.075, 0.18, RL, c.brake ? 1.0 : 0.95, true);
    // 车轮（轴沿 z，胎面正好落在桥面；前轮随转向角偏转，不随车身俯仰/侧倾）
    XFORM = null;
    var wz = CAR_W / 2 - 0.015, steer = c.steer || 0;
    wheelYaw(x + 1.38, y + WHEEL_R, z - wz, WHEEL_R, 0.115, 16, TIRE, 0.05, spin, steer);
    wheelYaw(x + 1.38, y + WHEEL_R, z + wz, WHEEL_R, 0.115, 16, TIRE, 0.05, spin, steer);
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
    // 驾驶舱：车顶/风挡框/A 柱把座舱“包”起来，再放仪表台、仪表、方向盘与引擎盖
    if (mode === 'cockpit') {
      var DASH = [0.115, 0.120, 0.128], DARK = [0.075, 0.078, 0.084];
      // 车顶（在眼点上方，只压住画面最上沿）与风挡上横梁
      quad([x - 1.10, y + 1.415, z - 0.74], [x + 0.46, y + 1.415, z - 0.74],
           [x + 0.46, y + 1.415, z + 0.74], [x - 1.10, y + 1.415, z + 0.74], DARK, 0.18);
      strut([x + 0.46, y + 1.405, z - 0.74], [x + 0.46, y + 1.405, z + 0.74], 0.022, [0.135, 0.140, 0.148], 0.3);
      // A 柱 + 风挡侧框
      strut([x + 1.02, y + 1.010, z - 0.88], [x + 0.46, y + 1.405, z - 0.74], 0.020, [0.135, 0.140, 0.148], 0.3);
      strut([x + 1.02, y + 1.010, z + 0.88], [x + 0.46, y + 1.405, z + 0.74], 0.020, [0.135, 0.140, 0.148], 0.3);
      strut([x + 1.02, y + 0.995, z - 0.88], [x + 1.02, y + 0.995, z + 0.88], 0.026, [0.100, 0.104, 0.110], 0.25);
      // 内后视镜
      box(x + 0.44, y + 1.330, z - 0.28, 0.048, 0.030, 0.090, [0.090, 0.093, 0.100], 0.3, true);
      // 仪表台（台面在腰线以下）+ 前缘高光条
      box(x + 0.86, y + 0.930, z, 0.18, 0.055, 0.80, DASH, 0.28, true);
      quad([x + 0.68, y + 0.986, z - 0.80], [x + 1.04, y + 0.986, z - 0.80],
           [x + 1.04, y + 0.986, z + 0.80], [x + 0.68, y + 0.986, z + 0.80], [0.165, 0.170, 0.180], 0.45);
      box(x + 1.035, y + 0.994, z, 0.012, 0.009, 0.80, [0.30, 0.305, 0.315], 0.55, true);
      // 仪表罩 + 双圆表（带刻度与指针）+ 中控小屏
      box(x + 0.70, y + 1.020, z - 0.36, 0.055, 0.070, 0.185, [0.055, 0.057, 0.062], 0.15, true);
      var dY = y + 1.030, dX = x + 0.638;
      function dial(cz, r, frac) {
        var seg2 = 20, k;
        for (k = 0; k < seg2; k++) {
          var b0 = (k / seg2) * Math.PI * 2, b1 = ((k + 1) / seg2) * Math.PI * 2;
          var e0 = [dX, dY + Math.cos(b0) * r, cz + Math.sin(b0) * r];
          var e1 = [dX, dY + Math.cos(b1) * r, cz + Math.sin(b1) * r];
          var f0 = [dX, dY + Math.cos(b0) * (r - 0.012), cz + Math.sin(b0) * (r - 0.012)];
          var f1 = [dX, dY + Math.cos(b1) * (r - 0.012), cz + Math.sin(b1) * (r - 0.012)];
          quad(e0, e1, f1, f0, [0.19, 0.20, 0.21], 0.35);
        }
        var ang = -Math.PI * 0.5 + frac * Math.PI * 1.7;
        strut([dX, dY, cz], [dX, dY + Math.cos(ang) * (r - 0.02), cz + Math.sin(ang) * (r - 0.02)], 0.004, [0.92, 0.55, 0.22], 0.6);
      }
      dial(-0.425, 0.062, 0.55);
      dial(-0.295, 0.052, Math.min(1, (c.v || 0) / 27.8));
      box(x + 0.648, y + 1.030, z - 0.36, 0.004, 0.036, 0.045, [0.10, 0.26, 0.31], 0.9, true);
      // 方向盘：实心轮圈（外/内/前/后四面）+ 三辐 + 毂
      var swr = 0.190, swx = x + 0.235, swy = y + 1.010, swz = z - 0.385, seg = 26, i;
      var ph = (c.steer || 0) * 2.4;
      for (i = 0; i < seg; i++) {
        var a0 = ph + (i / seg) * Math.PI * 2, a1 = ph + ((i + 1) / seg) * Math.PI * 2;
        var ai0 = swr - 0.030, ai1 = swr + 0.012, ha = 0.020;
        function Y(a2, rr) { return [swy + Math.cos(a2) * rr, swz + Math.sin(a2) * rr]; }
        var o0 = Y(a0, ai1), o1 = Y(a1, ai1), i0 = Y(a0, ai0), i1 = Y(a1, ai0);
        quad([swx - ha, o0[0], o0[1]], [swx - ha, o1[0], o1[1]], [swx + ha, o1[0], o1[1]], [swx + ha, o0[0], o0[1]], [0.135, 0.140, 0.148], 0.5);
        quad([swx - ha, i0[0], i0[1]], [swx - ha, i1[0], i1[1]], [swx + ha, i1[0], i1[1]], [swx + ha, i0[0], i0[1]], [0.100, 0.104, 0.110], 0.4);
        quad([swx + ha, i0[0], i0[1]], [swx + ha, i1[0], i1[1]], [swx + ha, o1[0], o1[1]], [swx + ha, o0[0], o0[1]], [0.155, 0.160, 0.170], 0.55);
      }
      for (i = 0; i < 3; i++) {
        var aa = ph + i * Math.PI * 2 / 3;
        strut([swx, swy, swz], [swx, swy + Math.cos(aa) * (swr - 0.03), swz + Math.sin(aa) * (swr - 0.03)], 0.013, [0.150, 0.155, 0.165], 0.45);
      }
      box(swx, swy, swz, 0.030, 0.038, 0.038, [0.175, 0.181, 0.190], 0.5, true);
      // 转向柱
      strut([swx, swy - 0.01, swz], [x + 0.86, y + 0.905, z - 0.40], 0.026, [0.070, 0.073, 0.079], 0.25);
      // 侧窗上沿 + 车门腰线 + B 柱：把左右两侧“包”起来，避免看起来像露天
      strut([x - 1.05, y + 1.400, z - 0.82], [x + 0.44, y + 1.400, z - 0.74], 0.018, [0.100, 0.104, 0.110], 0.25);
      strut([x - 1.05, y + 1.400, z + 0.82], [x + 0.44, y + 1.400, z + 0.74], 0.018, [0.100, 0.104, 0.110], 0.25);
      strut([x - 1.05, y + 1.045, z - 0.86], [x + 1.02, y + 1.045, z - 0.86], 0.020, [0.115, 0.120, 0.128], 0.30);
      strut([x - 1.05, y + 1.045, z + 0.86], [x + 1.02, y + 1.045, z + 0.86], 0.020, [0.115, 0.120, 0.128], 0.30);
      strut([x - 1.02, y + 1.045, z - 0.84], [x - 1.02, y + 1.400, z - 0.80], 0.020, [0.090, 0.094, 0.100], 0.25);
      strut([x - 1.02, y + 1.045, z + 0.84], [x - 1.02, y + 1.400, z + 0.80], 0.020, [0.090, 0.094, 0.100], 0.25);
      // 副驾座垫与靠背的边角（只露边缘，增加“有人坐的空间”）
      box(x - 0.55, y + 0.560, z + 0.40, 0.26, 0.075, 0.24, [0.085, 0.088, 0.094], 0.20, true);
      box(x - 0.86, y + 0.790, z + 0.40, 0.075, 0.20, 0.24, [0.075, 0.078, 0.084], 0.18, true);
      // 引擎盖：明显低于腰线，只在画面底部露出一条
      quad([x + 1.04, y + 1.010, z - 0.86], [x + 2.24, y + 0.880, z - 0.86],
           [x + 2.24, y + 0.880, z + 0.86], [x + 1.04, y + 1.010, z + 0.86], PAINT, 0.80);
      quad([x + 1.04, y + 1.015, z - 0.045], [x + 2.24, y + 0.885, z - 0.045],
           [x + 2.24, y + 0.885, z + 0.045], [x + 1.04, y + 1.015, z + 0.045], [0.80, 0.68, 0.60], 0.60);
      box(x + 1.03, y + 1.012, z, 0.030, 0.016, 0.90, [0.040, 0.041, 0.045], 0.15, true);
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
      // 驾驶位：眼点坐在舱内（x-0.55），前方是仪表台/方向盘/前风挡，能同时看到引擎盖与路面
      var sp = Math.min(1, (c.v || 0) / 27.8), tt = S.elapsed || 0;
      var shY = (Math.sin(tt * 11.3) + Math.sin(tt * 17.7) * 0.6) * 0.0045 * sp;
      var shZ = Math.sin(tt * 13.1) * 0.0035 * sp;
      eye = { x: c.x - 0.30, y: y + 1.20 + shY, z: c.z - 0.385 + shZ };
      t = { x: c.x + 40, y: y + 0.98 + shY * 0.6, z: c.z - 0.345 + (c.steer || 0) * 5.0 + shZ };
      fov = 66; nearMode = 1;
    }
    e.cam.pose = { eye: eye, look: t };
    e.cam.target = t;
    e.cam.fov = fov;
    e.cam.near = nearMode ? 0.32 : 0;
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
    var acc = (c.v - (c.pv || c.v)) / Math.max(dt, 1e-3); c.pv = c.v;
    var braking = !!(S.keys['s'] || S.keys['arrowdown']);
    var tSteer = ((S.keys['a'] || S.keys['arrowleft']) ? 1 : 0) - ((S.keys['d'] || S.keys['arrowright']) ? 1 : 0);
    c.brake = braking;
    c.steer = (c.steer || 0) + (tSteer * 0.30 - (c.steer || 0)) * Math.min(1, dt * 7);
    c.pitch = (c.pitch || 0) + ((braking ? 0.020 : (acc > 0.6 ? -0.009 : 0)) - (c.pitch || 0)) * Math.min(1, dt * 5);
    c.roll = (c.roll || 0) + (-c.steer * 0.060 - (c.roll || 0)) * Math.min(1, dt * 5);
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
    if (!S.running) return;          // 退出后不再拦截键盘，避免页面“键盘失灵”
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
        if (!S.camSaved) S.camSaved = {
          yaw: eng0.cam.yaw, pitch: eng0.cam.pitch, distance: eng0.cam.distance,
          fov: eng0.cam.fov, near: eng0.cam.near,
          target: eng0.cam.target ? { x: eng0.cam.target.x, y: eng0.cam.target.y, z: eng0.cam.target.z } : null
        };
        // V71.1：这里不再立刻写 cam.pose。旧实现一进 start 就把相机钉在桥面上空，
        // 而 begin() 还要等 renderer.ready（首次构建 3–5 s，失败时永不就绪）——
        // 等待窗口里相机锁死、朝上、拖不动，正是「点过桥卡在天空」的成因。
      }
      S.pending = true; S._hinted = false;
      var waited = 0, done = false;
      var fail = function (why) {
        if (done) return; done = true; S.pending = false;
        clearTimeout(S._waitTimer);
        // 保证：失败必须把相机还给用户，且给出可读提示
        NS.BridgeCross._restoreCam();
        if (NS.V64 && NS.V64.toast) NS.V64.toast(why || '过桥暂时进不去，请稍后再试', 2800);
      };
      var begin = function () {
        if (done) return;
        if (S.running) { done = true; S.pending = false; return; }
        var r = view.renderer;
        if (!r || !r.ready) {
          waited += 120;
          // 首次切站重建在软渲染/慢机器上可能 10 s 以上：先提示一次，继续等；30 s 才判定失败
          if (waited > 12000 && !S._hinted) {
            S._hinted = true;
            if (NS.V64 && NS.V64.toast) NS.V64.toast('正在构建 3D 地形，过桥稍等…', 2600);
          }
          if (waited > 30000) { fail('3D 地形仍未就绪，请刷新重试'); return; }
          S._waitTimer = setTimeout(begin, 120); return;
        }
        done = true; S.pending = false;
        S.renderer = r; S.engine = app.engine;
        if (S.engine && S.engine.cam) {
          S.engine.cam.pose = { eye: { x: -900, y: DECK_Y + 9, z: 6 }, look: { x: 0, y: DECK_Y + 2, z: 0 } };
          S.engine.cam.near = 0.55;
          try { S.engine.cam.target = { x: -900, y: DECK_Y + 4, z: 6 }; } catch (e) { }
        }
        var p = portalX();
        S.car.x = -Math.min(1320, Math.max(900, p - 1700));
        S.car.z = LANE; S.car.v = 16.7; S.car.target = 16.7; S.car.wheel = 0; S.car.dist = 0;
        S.car.steer = 0; S.car.pitch = 0; S.car.roll = 0; S.car.brake = false; S.car.pv = 16.7;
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
    // V71.1：把相机还给用户（退出/失败/取消共用）
    // 清 pose 是必须的：只要 cam.pose 存在，渲染器就一直拿 pose.eye 当相机，
    // 拖拽与缩放全部失效，用户看到的就是“卡住/朝上/动不了”。
    _restoreCam: function () {
      var cam = S.engine && S.engine.cam;
      if (cam) {
        if (S.camSaved) {
          if (typeof S.camSaved.yaw === 'number') cam.yaw = S.camSaved.yaw;
          if (typeof S.camSaved.pitch === 'number') cam.pitch = S.camSaved.pitch;
          if (typeof S.camSaved.distance === 'number') cam.distance = S.camSaved.distance;
          if (typeof S.camSaved.fov === 'number') cam.fov = S.camSaved.fov;
          if (typeof S.camSaved.near === 'number') cam.near = S.camSaved.near;
          if (S.camSaved.target) cam.target = { x: S.camSaved.target.x, y: S.camSaved.target.y, z: S.camSaved.target.z };
        } else if (typeof cam.near === 'number' && cam.near > 0 && cam.near < 1) {
          cam.near = 0;
        }
        try { delete cam.pose; } catch (e) { cam.pose = null; }
      }
      if (S.engine && S.engine.fly) {
        try {
          if (S.camSaved) {
            S.engine.fly({ yaw: S.camSaved.yaw, pitch: S.camSaved.pitch,
                           distance: S.camSaved.distance, target: S.camSaved.target }, 0.8);
          } else {
            S.engine.fly({ yaw: 0.92, pitch: 0.12, distance: 260, target: { x: 0, y: DECK_Y + 4 - 480, z: 0 } }, 0.9);
          }
        } catch (e2) { }
      }
      S.camSaved = null;
    },

    stop: function () {
      // V71.1：未开始的等待期也能取消（旧实现 pending 时 stop 直接 return，相机被留着锁死）
      if (!S.running) {
        if (S.pending) {
          S.pending = false;
          clearTimeout(S._waitTimer);
          this._restoreCam();
        }
        return;
      }
      S.running = false;
      if (S.raf) cancelAnimationFrame(S.raf);
      S.raf = 0;
      S.keys = {};
      S.paused = false;
      if (S.renderer) S.renderer.clearActors();
      document.body.classList.remove('v70-cross');
      if (S.hud) S.hud.root.style.display = 'none';
      // 关键：清掉手动相机姿态（详见 _restoreCam 注释）。
      this._restoreCam();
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
        running: S.running, pending: !!S.pending, ready: !!(S.view && S.view.renderer && S.view.renderer.ready), mode: S.mode, err: S.err, laps: S.laps,
        car: { x: Math.round(S.car.x), z: +S.car.z.toFixed(2), v: +S.car.v.toFixed(2), dist: Math.round(S.car.dist) },
        peds: S.peds.length, verts: S.renderer ? (S.renderer.actorCount || 0) : 0,
        tris: S.renderer && S.renderer.actorMesh ? (S.renderer.actorMesh.tris || 0) : 0,
        camera: S.engine && S.engine.cam ? { fov: S.engine.cam.fov, near: S.engine.cam.near, pose: !!S.engine.cam.pose } : null
      };
    }
  };
  window.NS = window.NS || {}; window.NS.BridgeCross = NS.BridgeCross;
})(window.SpatialApp = window.SpatialApp || {});
