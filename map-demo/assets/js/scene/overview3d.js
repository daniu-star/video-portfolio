/* V71 · 总览「双台面」3D 视图（NS.Overview3D）
 * ---------------------------------------------------------------------------
 * 设计依据（analysis/v71/roles/*.md 六份评审的合成结论）：
 *  - 单 WebGL2 上下文 + 单相机 + 两块台面（perf 备忘：双上下文不可共享、5 个全屏 pass 会翻倍）；
 *  - 两块台面【同一水平比例】（geo 备忘：禁止两套比例拼一体），真实相对尺寸由数据决定；
 *  - 盘心距 2,400 单位是【压缩走廊】，真实 127.5 km / 方位 272.9°，必须标注、且画虚线断口，
 *    不允许画成连续实体（geo 备忘「B 不可接受 6 条」）；
 *  - 台面用真实 DEM（NS.TerrainV36）+ 真实正射影像（SPATIAL_ORTHO_V43），垂直放大 2.5×并标注；
 *  - 纸系配色（art 备忘）：底 #EFEBE2 / 台面顶 #C9C2B1 / 侧壁 #B3AB9A / 底缘 #8E8779。
 *
 * 本模块只读数据、只画自己那块 canvas，不改任何真值或测量结果。
 */
(function (NS) {
  'use strict';

  var UNIT_M = 11.1;              // 1 场景单位 = 11.1 m（两盘同一比例，约 1:9,100）
  var VEX = 2.5;                  // 垂直放大倍数（明确标注）
  var GAP_UNITS = 2400;           // 压缩走廊盘心距（真实 127.5 km 压缩 45×）
  var BEARING = 272.86;           // FAST → 花江 真实方位角（真北，WGS84 Vincenty）
  var REAL_KM = 127.5;

  var COL = {
    page: '#EFEBE2', top: '#C9C2B1', side: '#B3AB9A', rim: '#8E8779',
    ink: '#17191B', sub: '#4A4F52', accent: '#B84C22'
  };

  var S = { on: false, prevSite: null, cam: null, raf: 0, drag: null, wheel: 0, ready: false };

  /* ---------------------------------------------------------------- 数学 */
  function mat4() { return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]); }
  function perspective(out, fovy, aspect, near, far) {
    var f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    out[0]=f/aspect; out[1]=0; out[2]=0; out[3]=0;
    out[4]=0; out[5]=f; out[6]=0; out[7]=0;
    out[8]=0; out[9]=0; out[10]=(far+near)*nf; out[11]=-1;
    out[12]=0; out[13]=0; out[14]=2*far*near*nf; out[15]=0;
    return out;
  }
  function norm3(v){var l=Math.hypot(v[0],v[1],v[2])||1;return [v[0]/l,v[1]/l,v[2]/l];}
  function cross(a,b){return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];}
  function dot(a,b){return a[0]*b[0]+a[1]*b[1]+a[2]*b[2];}
  function lookAt(out, eye, ctr, up) {
    // 与 project() 同一套基：z = normalize(eye-ctr)（指向相机后方），x = up×z，y = z×x
    var z = norm3([eye[0]-ctr[0], eye[1]-ctr[1], eye[2]-ctr[2]]);
    var x = norm3(cross(up, z));
    var y = cross(z, x);
    // 标准列主序 lookAt（GLM 约定）：第 0 列 = (x0,y0,-z0)，第 3 列 = 平移
    out[0]=x[0];  out[1]=y[0];  out[2]=-z[0]; out[3]=0;
    out[4]=x[1];  out[5]=y[1];  out[6]=-z[1]; out[7]=0;
    out[8]=x[2];  out[9]=y[2];  out[10]=-z[2]; out[11]=0;
    out[12]=-dot(x,eye); out[13]=-dot(y,eye); out[14]=-dot(z,eye); out[15]=1;  // 平移项：-dot(f,eye)
    return out;
  }
  // 列主序（OpenGL 约定）：m[col*4+row]。C = A*B ⇒ C[i*4+j] = Σ_k A[k*4+j] * B[i*4+k]
  function mul(out, a, b) {
    for (var i = 0; i < 4; i++) for (var j = 0; j < 4; j++) {
      out[i*4+j] = a[j]*b[i*4] + a[4+j]*b[i*4+1] + a[8+j]*b[i*4+2] + a[12+j]*b[i*4+3];
    }
    return out;
  }
  function eyeOf(cam) {
    var cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
    return [cam.tx + Math.sin(cam.yaw) * cp * cam.dist,
            cam.ty + sp * cam.dist,
            cam.tz + Math.cos(cam.yaw) * cp * cam.dist];
  }
  function project(cam, p, w, h) {
    var eye = eyeOf(cam), zp = norm3([eye[0]-cam.tx, eye[1]-cam.ty, eye[2]-cam.tz]);
    var xp = norm3(cross([0,1,0], zp)), yp = cross(zp, xp);
    var d = [p[0]-eye[0], p[1]-eye[1], p[2]-eye[2]];
    var cz = -dot(d, zp);
    if (cz <= 1) return null;
    var cx = dot(d, xp), cy = dot(d, yp);
    var f = 1 / Math.tan((cam.fov * Math.PI / 180) / 2);
    var sx = (cx * f / (w / h)) / cz, sy = (cy * f) / cz;
    return { x: (sx * 0.5 + 0.5) * w, y: (0.5 - sy * 0.5) * h, z: cz };
  }

  /* ------------------------------------------------------------- 着色器 */
  var VS = [
    '#version 300 es',
    'in vec3 aPos; in vec3 aNrm; in vec2 aUv;',
    'uniform mat4 uVP;',
    'out vec3 vN; out vec2 vUv; out vec3 vW;',
    'void main(){ vN=aNrm; vUv=aUv; vW=aPos; gl_Position=uVP*vec4(aPos,1.0); }'
  ].join('\n');

  var FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 vN; in vec2 vUv; in vec3 vW;',
    'uniform sampler2D uTex;',
    'uniform float uUseTex; uniform float uUseVCol; uniform float uTexOn;',
    'uniform vec3 uColor; uniform vec3 uVCol; uniform vec3 uSun;',
    'uniform vec3 uFlat; uniform vec3 uEye;',
    'out vec4 o;',
    'void main(){',
    '  vec3 base = uColor;',
    '  if(uUseTex > 0.5 && uTexOn > 0.5) base = texture(uTex, vUv).rgb * 0.96;',
    '  if(uUseVCol > 0.5) base = uVCol;',
    // 台面主光：暖白太阳 + 天光补，暗部不压死（art 备忘：暗部 L<30% 面积 >15% 判失败）
    '  vec3 n = normalize(vN);',
    '  float ndl = max(dot(n, normalize(uSun)), 0.0);',
    '  float sky = 0.52 + 0.26 * max(n.y, 0.0);',
    '  vec3 sunTint = vec3(1.0, 0.955, 0.885);',
    '  vec3 c = base * (sunTint * (0.34 + 0.80 * ndl)) + uFlat * sky * 0.30;',
    // 台面边缘：朝向侧壁的面压暗，读作「模型块」而不是「贴片」
    '  float side = 1.0 - smoothstep(0.05, 0.55, n.y);',
    '  c *= 1.0 - 0.20 * side;',
    '  o = vec4(c, 1.0);',
    '}'
  ].join('\n');

  function compile(gl, type, src) {
    var sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.warn('[Overview3D] shader', gl.getShaderInfoLog(sh)); return null;
    }
    return sh;
  }
  function program(gl) {
    var p = gl.createProgram();
    var v = compile(gl, gl.VERTEX_SHADER, VS), f = compile(gl, gl.FRAGMENT_SHADER, FS);
    if (!v || !f) return null;
    gl.attachShader(p, v); gl.attachShader(p, f); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { console.warn('[Overview3D]', gl.getProgramInfoLog(p)); return null; }
    return p;
  }

  /* --------------------------------------------------------------- 台面 */
  function demFor(site) {
    if (!NS.TerrainV36 || !NS.TerrainV36.ready(site)) return null;
    var m = NS.TerrainV36.meta(site), h = NS.TerrainV36.heights(site);
    if (!m || !h) return null;
    return { n: m.grid.n, h: h, stepX: m.grid.step_m_ew, stepZ: m.grid.step_m_ns };
  }

  function orthoSrc(site) {
    var all = (typeof window !== 'undefined') ? window.SPATIAL_ORTHO_V43 : null;
    var rec = all && all.sites ? all.sites[site] : null;
    return (rec && typeof rec.data === 'string' && rec.data) ? rec : null;
  }

  // 生成一块台面：顶面网格 + 四周侧壁 + 底缘线（一次 drawArrays）
  function boardMesh(site, N, cx, cz) {
    var dem = demFor(site); if (!dem) return null;
    var h = dem.h, n = dem.n, stepX = dem.stepX, stepZ = dem.stepZ;
    var minH = Infinity, maxH = -Infinity, i;
    for (i = 0; i < h.length; i++) { var v = h[i]; if (v < minH) minH = v; if (v > maxH) maxH = v; }
    var wM = (n - 1) * stepX, dM = (n - 1) * stepZ;
    var s = 1 / UNIT_M, ky = s * VEX;
    var x0 = cx - wM * s / 2, z0 = cz - dM * s / 2;

    var rec = orthoSrc(site);
    var bb = rec && rec.bbox ? rec.bbox : null;
    var uvx0 = 0, uvy0 = 0, uvxs = 1, uvys = 1;
    if (bb && (bb.x1 - bb.x0) > 0) {
      // 台面覆盖的 scenex/scenez 区间 → 正射 bbox 的归一化 uv 子矩形
      uvx0 = ((x0 - bb.x0) / (bb.x1 - bb.x0));
      uvys = ((dM * s) / (bb.z1 - bb.z0));
      uvy0 = ((z0 - bb.z0) / (bb.z1 - bb.z0));
      uvxs = ((wM * s) / (bb.x1 - bb.x0));
    }

    var verts = [], idx = [];
    // 行 = z（fi 方向，stepZ），列 = x（fj 方向，stepX）：h[row*n + col]
    var step = (n - 1) / N;
    function hBil(fi, fj) {
      var r0 = Math.min(n - 2, Math.max(0, Math.floor(fi))), c0 = Math.min(n - 2, Math.max(0, Math.floor(fj)));
      var fr = fi - r0, fc = fj - c0;
      var a0 = h[r0*n+c0], a1 = h[r0*n+c0+1], b0 = h[(r0+1)*n+c0], b1 = h[(r0+1)*n+c0+1];
      return (a0*(1-fc)+a1*fc)*(1-fr) + (b0*(1-fc)+b1*fc)*fr;
    }
    var i2, j2;
    for (i2 = 0; i2 <= N; i2++) {
      for (j2 = 0; j2 <= N; j2++) {
        var fi = i2 * step, fj = j2 * step;
        var hh = hBil(fi, fj);
        var wx = x0 + (j2 / N) * wM * s;
        var wz = z0 + (i2 / N) * dM * s;
        var wy = (hh - minH) * ky;
        // 中心差分法线（米 → 场景）
        var hL = hBil(fi, fj - 1), hR = hBil(fi, fj + 1);
        var hD = hBil(fi - 1, fj), hU = hBil(fi + 1, fj);
        var ddx = (hR - hL) * ky / (2 * stepX * s);
        var ddz = (hU - hD) * ky / (2 * stepZ * s);
        var nrm = norm3([-ddx, 1, -ddz]);
        verts.push(wx, wy, wz, nrm[0], nrm[1], nrm[2],
                   uvx0 + (j2 / N) * uvxs, uvy0 + (i2 / N) * uvys);
      }
    }
    for (i2 = 0; i2 < N; i2++) {
      for (j2 = 0; j2 < N; j2++) {
        var pa = i2 * (N + 1) + j2, pb = pa + 1, pc = pa + N + 1, pd = pc + 1;
        idx.push(pa, pc, pb, pb, pc, pd);
      }
    }
    var topCount = verts.length / 8;

    // 侧壁：四条边按真实边界高程下探到 y = -90，读作「地形模型块」
    var baseY = -90, wall = [];
    var SIDE_N = Math.max(8, Math.round(N / 8));
    function edgePoint(e, u) {
      // 返回该边 u∈[0,1] 处的 [x, z, 高度(场景 y)]
      var gx2, gz2, wx, wz;
      // e0: z=min 边；e1: z=max 边；e2: x=min 边；e3: x=max 边
      if (e === 0) { gx2 = u * (n - 1); gz2 = 0; }
      else if (e === 1) { gx2 = u * (n - 1); gz2 = n - 1; }
      else if (e === 2) { gx2 = 0; gz2 = u * (n - 1); }
      else { gx2 = n - 1; gz2 = u * (n - 1); }
      wx = x0 + (gx2 / (n - 1)) * wM * s;
      wz = z0 + (gz2 / (n - 1)) * dM * s;
      var hh2 = h[Math.round(gz2) * n + Math.round(gx2)];   // row=z, col=x
      return [wx, wz, (hh2 - minH) * ky];
    }
    for (var e2 = 0; e2 < 4; e2++) {
      for (var t3 = 0; t3 < SIDE_N; t3++) {
        var uA2 = t3 / SIDE_N, uB2 = (t3 + 1) / SIDE_N;
        var A = edgePoint(e2, uA2), B = edgePoint(e2, uB2);
        // 外法线（水平）
        var nxE = e2 === 0 ? 0 : e2 === 1 ? 0 : (e2 === 2 ? -1 : 1);
        var nzE = e2 === 0 ? -1 : e2 === 1 ? 1 : 0;
        var A0 = [A[0], A[2], A[1]], B0 = [B[0], B[2], B[1]];
        var A1 = [A[0], baseY, A[1]], B1 = [B[0], baseY, B[1]];
        // 两个三角（A0,B0,B1）(A0,B1,A1)，法线统一朝外
        [A0, B0, B1, A0, B1, A1].forEach(function (pp) {
          wall.push(pp[0], pp[1], pp[2], nxE, 0, nzE, 0, 0);
        });
      }
    }

    return {
      site: site, cx: cx, cz: cz, top: new Float32Array(verts), topIdx: new Uint32Array(idx),
      topCount: topCount, wall: new Float32Array(wall), wallCount: wall.length / 8,
      minH: minH, maxH: maxH, wM: wM, dM: dM, topY: (maxH - minH) * ky,
      cxw: cx, czw: cz
    };
  }

  /* ------------------------------------------------------------ 走廊虚线 */
  function corridorMesh(p0, p1) {
    var verts = [], DASH = 46, GAP = 34;
    var dx = p1[0]-p0[0], dz = p1[2]-p0[2], L = Math.hypot(dx, dz), ux = dx / L, uz = dz / L;
    var px = -uz * 12, pz = ux * 12;   // 12 单位宽的带状虚线
    var t = 0;
    while (t < L) {
      var a = t, b = Math.min(L, t + DASH);
      var ax = p0[0] + ux * a, az = p0[2] + uz * a;
      var bx = p0[0] + ux * b, bz = p0[2] + uz * b;
      var q = [[ax+px, az+pz], [bx+px, bz+pz], [bx-px, bz-pz], [ax-px, az-pz]];
      var y = 2;
      [q[0],q[1],q[2], q[0],q[2],q[3]].forEach(function (p2) {
        verts.push(p2[0], y, p2[1], 0, 1, 0, 0, 0);
      });
      t = b + GAP;
    }
    return { data: new Float32Array(verts), count: verts.length / 8 };
  }

  /* ---------------------------------------------------------------- 渲染 */
  function mkOverlay() {
    var c = document.createElement('canvas');
    c.id = 'v71Ov2d'; c.className = 'v71-ov2d'; c.setAttribute('aria-hidden', 'true');
    return c;
  }

  function mkCanvas() {
    var c = document.getElementById('v71OverviewCanvas');
    if (c) return c;
    c = document.createElement('canvas');
    c.id = 'v71OverviewCanvas';
    c.setAttribute('aria-label', '双工程总览：天眼与花江峡谷大桥三维台面');
    document.body.appendChild(c);
    var ov = mkOverlay();
    document.body.appendChild(ov);
    S.ov2d = ov;
    return c;
  }

  function mkUI() {
    if (document.getElementById('v71OvUI')) return;
    var box = document.createElement('div');
    box.id = 'v71OvUI';
    box.innerHTML =
      '<div class="v71-ov-head"><b>双站总览</b><span>把两处工程放进同一取景框</span></div>' +
      '<div class="v71-ov-labels"></div>' +
      '<div class="v71-ov-note">' +
        '<b>127.5 km · 方位 272.9°</b>' +
        '<span>两盘同一水平比例（1 单位 ≈ 11.1 m）· 垂直放大 2.5× · 中间为压缩走廊（真实距离压缩 45×）</span>' +
        '<span>地形 DEM：Mapzen Terrarium（公开数据，非测绘）· 影像：Sentinel-2 cloudless by EOX（CC BY 4.0）</span>' +
      '</div>' +
      '<button type="button" class="v71-ov-exit">返回地图 <kbd>Esc</kbd></button>';
    document.body.appendChild(box);
  }

  function placeLabels(boards) {
    var host = document.querySelector('#v71OvUI .v71-ov-labels');
    if (!host) return;
    host.innerHTML = '';
    boards.forEach(function (b) {
      var p = project(S.cam, [b.cxw, b.topY + 120, b.czw], S.w, S.h);
      if (!p) return;
      var el = document.createElement('button');
      el.type = 'button'; el.className = 'v71-ov-label';
      el.innerHTML = (b.site === 'fast'
        ? '<b>中国天眼</b><span>喀斯特洼地 · 射电观测</span>'
        : '<b>花江峡谷大桥</b><span>深切河谷 · 交通连接</span>') +
        '<i>进入 →</i>';
      el.style.left = Math.round(p.x) + 'px';
      el.style.top = Math.round(p.y) + 'px';
      el.addEventListener('click', function (e) { e.preventDefault(); enterSite(b.site); });
      host.appendChild(el);
    });
  }


  /* ------------------------------------------------- 2D 叠层：雾/经纬网/装帧 */
  var ANCH = {
    fast: { lon: 106.8566259, lat: 25.6528077 },
    huajiang: { lon: 105.5881, lat: 25.7047 }
  };
  var M_PER_DEG_LAT = 111320;

  function drawOverlay(boards, eye) {
    var ov = S.ov2d; if (!ov) return;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    var w = S.w, h = S.h;
    if (ov.width !== Math.round(w * dpr) || ov.height !== Math.round(h * dpr)) {
      ov.width = Math.round(w * dpr); ov.height = Math.round(h * dpr);
    }
    ov.style.width = w + 'px'; ov.style.height = h + 'px';
    var g = ov.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);

    // 1) 大气雾：四角略亮、中心留白，模拟纸面空气层
    var grad = g.createRadialGradient(w * 0.5, h * 0.52, Math.min(w, h) * 0.18,
                                      w * 0.5, h * 0.52, Math.max(w, h) * 0.78);
    grad.addColorStop(0, 'rgba(247,244,236,0)');
    grad.addColorStop(0.70, 'rgba(243,239,230,0.10)');
    grad.addColorStop(1, 'rgba(233,228,217,0.30)');
    g.fillStyle = grad; g.fillRect(0, 0, w, h);

    // 2) 经纬网：每 0.01°（约 1.1 km）一条，标注度分
    g.save();
    g.strokeStyle = 'rgba(23,25,27,0.12)'; g.lineWidth = 1;
    g.fillStyle = 'rgba(23,25,27,0.58)'; g.font = '10px ui-monospace, monospace';
    boards.forEach(function (b) {
      var a = ANCH[b.site]; if (!a) return;
      var mPerDegLon = M_PER_DEG_LAT * Math.cos(a.lat * Math.PI / 180);
      var halfW = b.wM * 0.5 / UNIT_M, halfD = b.dM * 0.5 / UNIT_M;
      var lon0 = a.lon - (halfW * UNIT_M) / mPerDegLon;
      var lon1 = a.lon + (halfW * UNIT_M) / mPerDegLon;
      var lat1 = a.lat + (halfD * UNIT_M) / M_PER_DEG_LAT;  // 场景 z 朝南
      var lat0 = a.lat - (halfD * UNIT_M) / M_PER_DEG_LAT;
      // 简化且稳的投影网格：在场景坐标里按 0.01° 换算成单位步长，逐条投影
      var stepU = 0.01 * mPerDegLon / UNIT_M;
      var cx = b.cxw, cz = b.czw;
      for (var u = -halfW; u <= halfW + 0.001; u += stepU) {
        var lon = a.lon + u * UNIT_M / mPerDegLon;
        var q1 = project(S.cam, [cx + u, b.topY, cz - halfD], w, h);
        var q2 = project(S.cam, [cx + u, b.topY, cz + halfD], w, h);
        if (q1 && q2) {
          g.globalAlpha = (Math.abs((lon * 100) % 5) < 0.001) ? 0.22 : 0.10;
          g.beginPath(); g.moveTo(q1.x, q1.y); g.lineTo(q2.x, q2.y); g.stroke();
          if (q1.y > 40 && q1.y < h - 40) {
            g.globalAlpha = 0.55; g.fillText(lon.toFixed(2) + '°E', q1.x + 3, q1.y - 4);
          }
        }
      }
      var stepV = 0.01 * M_PER_DEG_LAT / UNIT_M;
      for (var v = -halfD; v <= halfD + 0.001; v += stepV) {
        var lat = a.lat - v * UNIT_M / M_PER_DEG_LAT;
        var r1 = project(S.cam, [cx - halfW, b.topY, cz + v], w, h);
        var r2 = project(S.cam, [cx + halfW, b.topY, cz + v], w, h);
        if (r1 && r2) {
          g.globalAlpha = (Math.abs((lat * 100) % 5) < 0.001) ? 0.22 : 0.10;
          g.beginPath(); g.moveTo(r1.x, r1.y); g.lineTo(r2.x, r2.y); g.stroke();
          if (r1.x > 40 && r1.x < w - 40) {
            g.globalAlpha = 0.55; g.fillText(lat.toFixed(2) + '°N', r1.x + 3, r1.y - 4);
          }
        }
      }
    });
    g.restore();

    // 3) 装帧：细边 + 右下比例尺 + 左下指北针
    g.save();
    g.strokeStyle = 'rgba(23,25,27,0.20)'; g.lineWidth = 1;
    g.strokeRect(18.5, 18.5, w - 37, h - 37);
    // 指北针
    var cx0 = 52, cy0 = h - 62;
    g.strokeStyle = 'rgba(23,25,27,0.55)'; g.fillStyle = 'rgba(23,25,27,0.72)';
    g.beginPath(); g.arc(cx0, cy0, 15, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.moveTo(cx0, cy0 - 11); g.lineTo(cx0 - 4.5, cy0 + 5); g.lineTo(cx0, cy0 + 1.5);
    g.lineTo(cx0 + 4.5, cy0 + 5); g.closePath(); g.fill();
    g.font = '10px ui-monospace, monospace'; g.fillText('N', cx0 - 3, cy0 - 19);
    // 比例尺（10 个单位 = 111 m）
    var sx = w - 190, sy = h - 52;
    g.strokeStyle = 'rgba(23,25,27,0.65)'; g.lineWidth = 2;
    g.beginPath(); g.moveTo(sx, sy); g.lineTo(sx + 55, sy); g.stroke();
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(sx, sy - 4); g.lineTo(sx, sy + 4); g.moveTo(sx + 55, sy - 4); g.lineTo(sx + 55, sy + 4); g.stroke();
    g.fillStyle = 'rgba(23,25,27,0.62)'; g.font = '10px ui-monospace, monospace';
    g.fillText('0', sx - 2, sy + 16); g.fillText('约 610 m', sx + 26, sy + 16);
    g.restore();
  }

  function draw() {
    var gl = S.gl, c = S.canvas;
    if (!gl || !c) return;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    var w = c.clientWidth, h = c.clientHeight;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      gl.viewport(0, 0, c.width, c.height);
    }
    S.w = w; S.h = h;
    gl.clearColor(0.937, 0.922, 0.886, 1);   // #EFEBE2
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);

    var vp = mat4();
    var eye = eyeOf(S.cam);
    var P = perspective(mat4(), S.cam.fov * Math.PI / 180, w / h, 5, 24000);
    var V = lookAt(mat4(), eye, [S.cam.tx, S.cam.ty, S.cam.tz], [0, 1, 0]);
    mul(vp, P, V);
    // 调试/门禁用：把每块台面的 8 个角投影成屏幕包围盒
    S.dbg = { boards: {}, glErr: 0 };
    if (S.boards) S.boards.forEach(function (b) {
      var hw = b.wM * (1 / UNIT_M) / 2, hd = b.dM * (1 / UNIT_M) / 2;
      var xs = [], ys = [], zmin = 1e9;
      [[-1,-1],[1,-1],[1,1],[-1,1]].forEach(function (q) {
        [0, b.topY].forEach(function (yy) {
          var p = project(S.cam, [b.cxw + q[0]*hw, yy, b.czw + q[1]*hd], S.w, S.h);
          if (p) { xs.push(p.x); ys.push(p.y); if (p.z < zmin) zmin = p.z; }
        });
      });
      S.dbg.boards[b.site] = xs.length ? [Math.round(Math.min.apply(null,xs)), Math.round(Math.min.apply(null,ys)),
                                         Math.round(Math.max.apply(null,xs)), Math.round(Math.max.apply(null,ys)), Math.round(zmin)] : null;
    });
    // 校验：用实际 vp 把台面中心投到屏幕，和 project() 的结果对照
    if (S.boards) {
      S.vpCheck = S.boards.map(function (b) {
        var m = [b.cxw, b.topY * 0.5, b.czw, 1];
        var c = [0,1,2,3].map(function (r) { return vp[r]*m[0] + vp[4+r]*m[1] + vp[8+r]*m[2] + vp[12+r]*m[3]; });
        var wv = c[3] || 1e-6;
        var px = (c[0]/wv * 0.5 + 0.5) * w, py = (0.5 - c[1]/wv * 0.5) * h;
        var pr = project(S.cam, [b.cxw, b.topY*0.5, b.czw], w, h);
        return { site: b.site, clipW: +wv.toFixed(2), glX: Math.round(px), glY: Math.round(py), pjX: pr ? Math.round(pr.x) : null, pjY: pr ? Math.round(pr.y) : null };
      });
    }
    gl.useProgram(S.prog);
    gl.uniformMatrix4fv(S.u.uVP, false, vp);
    gl.uniform3fv(S.u.uSun, new Float32Array([-0.42, 0.72, 0.40]));
    gl.uniform3fv(S.u.uFlat, new Float32Array([0.86, 0.86, 0.84]));
    gl.uniform3fv(S.u.uEye, new Float32Array(eye));

    // 走廊虚线
    gl.bindVertexArray(S.cor.vao);
    gl.uniform1f(S.u.uUseTex, 0); gl.uniform1f(S.u.uUseVCol, 1);
    gl.uniform3fv(S.u.uVCol, new Float32Array([0.72, 0.30, 0.13]));
    gl.uniform1f(S.u.uTexOn, 0);
    gl.drawArrays(gl.TRIANGLES, 0, S.cor.count);
    gl.bindVertexArray(null);

    // 两块台面
    for (var i = 0; i < S.boards.length; i++) {
      var b = S.boards[i];
      // 侧壁
      gl.bindVertexArray(b.wallVao);
      gl.uniform1f(S.u.uUseTex, 0); gl.uniform1f(S.u.uUseVCol, 0);
      gl.uniform3fv(S.u.uColor, new Float32Array([0.702, 0.671, 0.604]));  // #B3AB9A
      gl.drawArrays(gl.TRIANGLES, 0, b.wallCount);
      // 顶面（正射影像）
      gl.bindVertexArray(b.topVao);
      gl.uniform1f(S.u.uUseTex, 1); gl.uniform1f(S.u.uUseVCol, 0);
      gl.uniform1f(S.u.uTexOn, b.tex ? 1 : 0);
      gl.uniform3fv(S.u.uColor, new Float32Array([0.788, 0.761, 0.694]));  // 无影像时的裸地形色
      if (b.tex) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, b.tex);
        gl.uniform1i(S.u.uTex, 0);
      }
      // 顶面顶点按网格顺序写入，索引在 IBO 里：必须 drawElements（drawArrays 会画成退化三角形）
      gl.drawElements(gl.TRIANGLES, b.topIdxCount, gl.UNSIGNED_INT, 0);
      gl.bindVertexArray(null);
    }
    placeLabels(S.boards);
    drawOverlay(S.boards, eye);
    S.raf = requestAnimationFrame(draw);
  }

  /* ------------------------------------------------------------ 纹理上传 */
  function uploadOrtho(gl, rec, maxSize) {
    var img = new Image();
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                  new Uint8Array([201, 194, 177, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (!rec || !rec.data) return tex;
    img.onload = function () {
      var cv = document.createElement('canvas');
      var s = Math.min(1, maxSize / Math.max(img.width, img.height));
      cv.width = Math.max(2, Math.round(img.width * s));
      cv.height = Math.max(2, Math.round(img.height * s));
      var cx = cv.getContext('2d');
      cx.drawImage(img, 0, 0, cv.width, cv.height);
      var g2 = S.gl; if (!g2) return;
      g2.bindTexture(g2.TEXTURE_2D, tex);
      g2.pixelStorei(g2.UNPACK_FLIP_Y_WEBGL, false);
      g2.texImage2D(g2.TEXTURE_2D, 0, g2.RGBA, g2.RGBA, g2.UNSIGNED_BYTE, cv);
      var pot = (cv.width & (cv.width - 1)) === 0 && (cv.height & (cv.height - 1)) === 0;
      if (pot) g2.generateMipmap(g2.TEXTURE_2D);
      g2.texParameteri(g2.TEXTURE_2D, g2.TEXTURE_MIN_FILTER, pot ? g2.LINEAR_MIPMAP_LINEAR : g2.LINEAR);
      g2.texParameteri(g2.TEXTURE_2D, g2.TEXTURE_MAG_FILTER, g2.LINEAR);
      g2.texParameteri(g2.TEXTURE_2D, g2.TEXTURE_WRAP_S, g2.CLAMP_TO_EDGE);
      g2.texParameteri(g2.TEXTURE_2D, g2.TEXTURE_WRAP_T, g2.CLAMP_TO_EDGE);
      S.texLoaded = (S.texLoaded || 0) + 1;
    };
    img.onerror = function () { console.warn('[Overview3D] 正射影像解码失败，台面用裸色'); };
    img.src = rec.data;
    return tex;
  }

  function uploadMesh(gl, data, idx) {
    var vao = gl.createVertexArray(), vbo = gl.createBuffer(), ibo = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    if (idx) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    }
    var stride = 32;
    [['aPos', 3, 0], ['aNrm', 3, 12], ['aUv', 2, 24]].forEach(function (a) {
      var loc = gl.getAttribLocation(S.prog, a[0]);
      if (loc < 0) return;
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, a[1], gl.FLOAT, false, stride, a[2]);
    });
    gl.bindVertexArray(null);
    return { vao: vao, vbo: vbo, ibo: ibo };
  }

  /* ------------------------------------------------------------------ 装配 */
  function assemble() {
    var gl = S.gl, boards = [];
    var N = (window.innerWidth < 700) ? 80 : 128;
    // 位置：FAST 在东，花江按真实方位 272.86°（几乎正西）偏 2,400 单位
    // 方位角 272.86°（天眼→花江，真北顺时针）：单位东 = sin，单位北 = cos
    // 真值：ΔE = -127.286 km（西）、ΔN = +5.797 km（北）；场景 z 轴朝南，故 z = -北向分量
    var bearingRad = BEARING * Math.PI / 180;
    var east = Math.sin(bearingRad) * GAP_UNITS;    // ≈ -2,397（花江在西）
    var north = Math.cos(bearingRad) * GAP_UNITS;   // ≈ +120（花江略北）
    var fastC = { x: GAP_UNITS / 2, z: 0 };
    var hjC = { x: fastC.x + east, z: fastC.z - north };
    [['huajiang', hjC], ['fast', fastC]].forEach(function (pair) {
      var b = boardMesh(pair[0], N, pair[1].x, pair[1].z);
      if (!b) return;
      var t = uploadMesh(gl, b.top, b.topIdx);
      var wl = uploadMesh(gl, b.wall, null);
      b.topVao = t.vao; b.wallVao = wl.vao; b.topIdxCount = b.topIdx.length;
      b.tex = uploadOrtho(gl, orthoSrc(pair[0]), 1024);
      boards.push(b);
    });
    if (boards.length < 2) return false;
    S.boards = boards;
    var cor = corridorMesh([boards[0].cxw, 0, boards[0].czw], [boards[1].cxw, 0, boards[1].czw]);
    var cv = uploadMesh(gl, cor.data, null);
    S.cor = { vao: cv.vao, count: cor.count };
    S.cam = { tx: (boards[0].cxw + boards[1].cxw) / 2, ty: 210, tz: (boards[0].czw + boards[1].czw) / 2,
              yaw: 0.42, pitch: 0.62, dist: 3360, fov: 42 };
    return true;
  }

  function enterSite(site) {
    stop(true);
    if (NS.App && NS.App.setSite) NS.App.setSite(site, true);
    if (NS.V64 && NS.V64.toast) NS.V64.toast(site === 'fast' ? '中国天眼' : '花江峡谷大桥', 1800);
  }

  function bindInput(c) {
    c.addEventListener('pointerdown', function (e) {
      S.drag = { x: e.clientX, y: e.clientY, yaw: S.cam.yaw, pitch: S.cam.pitch };
      try { c.setPointerCapture(e.pointerId); } catch (err) { }
    });
    c.addEventListener('pointermove', function (e) {
      if (!S.drag) return;
      S.cam.yaw = S.drag.yaw - (e.clientX - S.drag.x) * 0.006;
      S.cam.pitch = Math.max(0.12, Math.min(1.35, S.drag.pitch + (e.clientY - S.drag.y) * 0.004));
    });
    ['pointerup', 'pointercancel'].forEach(function (k) {
      c.addEventListener(k, function () { S.drag = null; });
    });
    c.addEventListener('wheel', function (e) {
      e.preventDefault();
      S.cam.dist = Math.max(1200, Math.min(9000, S.cam.dist * (1 + Math.sign(e.deltaY) * 0.08)));
    }, { passive: false });
    S.onKey = function (e) {
      if (!S.on) return;
      if (e.key === 'Escape') { e.preventDefault(); stop(false); }
      else if (e.key === 'ArrowLeft') { S.cam.yaw += 0.05; }
      else if (e.key === 'ArrowRight') { S.cam.yaw -= 0.05; }
      else if (e.key === '+' || e.key === '=') { S.cam.dist = Math.max(1200, S.cam.dist * 0.92); }
      else if (e.key === '-' || e.key === '_') { S.cam.dist = Math.min(9000, S.cam.dist * 1.08); }
    };
    window.addEventListener('keydown', S.onKey, true);
  }

  /* --------------------------------------------------------------- 生命周期 */
  function start() {
    if (S.on) return true;
    // 数据未就绪时先加载（DEM 是按站点懒加载的，总览需要两块）
    if (!NS.TerrainV36 || !NS.TerrainV36.ready('fast') || !NS.TerrainV36.ready('huajiang')) {
      Promise.all([NS.TerrainV36.load('fast'), NS.TerrainV36.load('huajiang')]).then(function () {
        if (S.wantStart) start();
      }).catch(function () { });
      S.wantStart = true;
      if (NS.V64 && NS.V64.toast) NS.V64.toast('总览：正在载入两块地形…', 2000);
      return true;
    }
    S.wantStart = false;
    var c = mkCanvas();
    S.canvas = c;
    var gl = c.getContext('webgl2', { antialias: true, alpha: false, depth: true, powerPreference: 'default' });
    if (!gl) { if (NS.V64 && NS.V64.toast) NS.V64.toast('当前环境不支持 3D 总览（需要 WebGL2）', 2800); return false; }
    S.gl = gl;
    S.glReady = gl;
    S.prog = program(gl);
    if (!S.prog) { if (NS.V64 && NS.V64.toast) NS.V64.toast('3D 总览着色器编译失败', 2600); return false; }
    S.u = {
      uVP: gl.getUniformLocation(S.prog, 'uVP'), uTex: gl.getUniformLocation(S.prog, 'uTex'),
      uUseTex: gl.getUniformLocation(S.prog, 'uUseTex'), uUseVCol: gl.getUniformLocation(S.prog, 'uUseVCol'),
      uTexOn: gl.getUniformLocation(S.prog, 'uTexOn'), uColor: gl.getUniformLocation(S.prog, 'uColor'),
      uVCol: gl.getUniformLocation(S.prog, 'uVCol'), uSun: gl.getUniformLocation(S.prog, 'uSun'),
      uFlat: gl.getUniformLocation(S.prog, 'uFlat'), uEye: gl.getUniformLocation(S.prog, 'uEye')
    };
    if (!assemble()) return false;

    S.prevSite = (document.body.dataset.site || 'huajiang');
    S.on = true;
    document.body.classList.add('v71-overview');
    mkUI();
    bindInput(c);
    var ex = document.querySelector('#v71OvUI .v71-ov-exit');
    if (ex) ex.addEventListener('click', function () { stop(false); });
    // 主 3D 渲染层让位（避免两块 WebGL 同时跑；Canvas 2D 也不再画旧沙盘）
    if (NS.Terrain3DView && NS.Terrain3DView.renderer && NS.Terrain3DView.renderer.suspend) {
      try { NS.Terrain3DView.renderer.suspend('overview'); } catch (e) { }
    }
    if (NS.Terrain3DView && NS.Terrain3DView._suspend) { try { NS.Terrain3DView._suspend('overview'); } catch (e) { } }
    if (NS.App && NS.App.setSite) NS.App.setSite('overview', false);
    draw();
    return true;
  }

  function stop(silent) {
    if (!S.on) return false;
    S.on = false;
    if (S.raf) cancelAnimationFrame(S.raf);
    S.raf = 0;
    if (S.onKey) { window.removeEventListener('keydown', S.onKey, true); S.onKey = null; }
    if (S.canvas) { S.canvas.remove(); S.canvas = null; }
    if (S.ov2d) { S.ov2d.remove(); S.ov2d = null; }
    var ui = document.getElementById('v71OvUI'); if (ui) ui.remove();
    document.body.classList.remove('v71-overview');
    if (NS.Terrain3DView && NS.Terrain3DView.renderer && NS.Terrain3DView.renderer.resume) {
      try { NS.Terrain3DView.renderer.resume('overview'); } catch (e) { }
    }
    if (NS.Terrain3DView && NS.Terrain3DView._resume) { try { NS.Terrain3DView._resume('overview'); } catch (e) { } }
    if (!silent && S.prevSite && NS.App && NS.App.setSite) NS.App.setSite(S.prevSite, true);
    // 释放 GL 资源
    var gl = S.gl;
    if (gl) {
      try {
        if (S.boards) S.boards.forEach(function (b) {
          if (b.topVao) gl.deleteVertexArray(b.topVao);
          if (b.wallVao) gl.deleteVertexArray(b.wallVao);
          if (b.tex) gl.deleteTexture(b.tex);
        });
        if (S.cor && S.cor.vao) gl.deleteVertexArray(S.cor.vao);
        if (S.prog) gl.deleteProgram(S.prog);
      } catch (e) { }
    }
    S.gl = null; S.prog = null; S.boards = null; S.cor = null; S.cam = null;
    return true;
  }

  NS.Overview3D = {
    version: 'v71.1',
    start: start,
    stop: stop,
    toggle: function () { return S.on ? stop(false) : start(); },
    state: function () {
      return {
        on: S.on, boards: S.boards ? S.boards.length : 0,
        tris: S.boards ? S.boards.reduce(function (a, b) { return a + b.topIdx.length / 3 + b.wallCount / 3; }, 0) : 0,
        cam: S.cam ? { yaw: +S.cam.yaw.toFixed(3), pitch: +S.cam.pitch.toFixed(3), dist: Math.round(S.cam.dist) } : null,
        texLoaded: S.texLoaded || 0,
        dbg: S.dbg || null, vpCheck: S.vpCheck || null,
        boardInfo: S.boards ? S.boards.map(function (b) {
          var ys = [], bad = 0;
          for (var i = 1; i < b.top.length; i += 8) {
            var y = b.top[i]; if (!isFinite(y)) bad++; else ys.push(y);
          }
          var xMin = 1e9, xMax = -1e9, zMin = 1e9, zMax = -1e9;
          for (var k = 0; k < b.top.length; k += 8) {
            var vx = b.top[k], vz = b.top[k + 2];
            if (vx < xMin) xMin = vx; if (vx > xMax) xMax = vx;
            if (vz < zMin) zMin = vz; if (vz > zMax) zMax = vz;
          }
          return { site: b.site, xMin: Math.round(xMin), xMax: Math.round(xMax), zMin: Math.round(zMin), zMax: Math.round(zMax),
                   topIdxCount: b.topIdxCount || 0, wallCount: b.wallCount,
                   yMin: Math.min.apply(null, ys), yMax: Math.max.apply(null, ys), badY: bad,
                   cxw: Math.round(b.cxw), czw: Math.round(b.czw), wU: Math.round(b.wM / UNIT_M), dU: Math.round(b.dM / UNIT_M) };
        }) : null,
        unitM: UNIT_M, vex: VEX, gapUnits: GAP_UNITS, bearing: BEARING, realKm: REAL_KM,
        spans: S.boards ? S.boards.map(function (b) { return { site: b.site, wM: b.wM, dM: b.dM, topY: +b.topY.toFixed(1), minH: b.minH, maxH: b.maxH }; }) : []
      };
    }
  };
  // 兼容旧壳层（v64-shell 用 window.NS 访问）
  window.NS = window.NS || {}; window.NS.Overview3D = NS.Overview3D;
})(window.SpatialApp = window.SpatialApp || {});
