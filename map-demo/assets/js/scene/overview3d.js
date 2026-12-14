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
  var VEX = 1.55;                 // 垂直放大倍数：192² 网格 + 1.55 已足够读出地形起伏，再高会显「切片陡壁」
  var GAP_UNITS = 620;           // 压缩走廊盘心距：620×11.1≈6.88 km，真实 127.5 km → 压缩 18.5×
  var BEARING = 272.86;           // FAST → 花江 真实方位角（真北，WGS84 Vincenty）
  var REAL_KM = 127.5;

  // V74 · 测绘图版（Atlas）明度预算：纸 = 陆地，刻刀 = 光，墨 = 数据
  // 关键比例（art 评审实测基线 → 目标）：受光顶面 / 纸 ≥ 1.30；侧壁 / 纸 ≥ 6.2；截断 < 0.5%
  var DISH_R = 22.5, BRIDGE_L = 126, BRIDGE_W = 12, BRIDGE_AZ = 0;  // 真实尺度（1 单位≈11.1 m）
  var COL = {
    page: '#F2EEE4', top: '#D9CFB4', side: '#57503F', rim: '#3A352B',
    ink: '#17191B', sub: '#4A4F52', accent: '#B5432A'
  };

  var S = {
    lmOn: !/[?&]lm=0/.test(location.search), lmDepth: true, lmScaleDish: 2.0, lmScaleBridge: 1.15, on: false, prevSite: null, cam: null, raf: 0, drag: null, wheel: 0, ready: false, snapReq: false, snapData: null, snapErr: null };

  // ?overview=1 深链：自动进入总览（start 内部会等 DEM 就绪；也便于无头截图）
  if (/[?&]overview=1/.test(location.search)) {
    [1400, 3200, 6000].forEach(function (ms) {
      setTimeout(function () {
        if (S.on || S.closedOnce) return;      // 用户已退出就不再用深链把人拽回去
        try { start(); } catch (e) {}
      }, ms);
    });
  }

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
  function smooth01(a,b,x){var t=Math.min(1,Math.max(0,(x-a)/((b-a)||1)));return t*t*(3-2*t);}
  function cross(a,b){return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];}
  function dot(a,b){return a[0]*b[0]+a[1]*b[1]+a[2]*b[2];}
  function ortho(out, l, r, b, t, n, f) {
    out[0]=2/(r-l); out[5]=2/(t-b); out[10]=-2/(f-n); out[15]=1;
    out[12]=-(r+l)/(r-l); out[13]=-(t+b)/(t-b); out[14]=-(f+n)/(f-n);
    return out;
  }

  function lookAt(out, eye, ctr, up) {
    // 与 project() 同一套基：z = normalize(eye-ctr)（指向相机后方），x = up×z，y = z×x
    var z = norm3([eye[0]-ctr[0], eye[1]-ctr[1], eye[2]-ctr[2]]);
    var x = norm3(cross(up, z));
    var y = cross(z, x);
    // 标准列主序 lookAt（GLM 约定）：第 0 列 = (x0,y0,-z0)，第 3 列 = 平移
    out[0]=x[0];  out[1]=y[0];  out[2]=-z[0]; out[3]=0;
    out[4]=x[1];  out[5]=y[1];  out[6]=-z[1]; out[7]=0;
    out[8]=x[2];  out[9]=y[2];  out[10]=-z[2]; out[11]=0;
    out[12]=-dot(x,eye); out[13]=-dot(y,eye); out[14]= dot(z,eye); out[15]=1;  // V = R^T·T(-eye)：第三行 = +dot(z,eye)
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
    var vp = S.vp; if (!vp) return null;
    var c = [0,1,2,3].map(function (r) { return vp[r]*p[0] + vp[4+r]*p[1] + vp[8+r]*p[2] + vp[12+r]; });
    var wv = c[3] || 1e-6;
    var sx = c[0]/wv, sy = c[1]/wv;
    if (!isFinite(sx) || !isFinite(sy)) return null;
    if (sx < -4 || sx > 4 || sy < -4 || sy > 4) return null;
    return { x: (sx*0.5 + 0.5)*w, y: (0.5 - sy*0.5)*h, z: -c[2]/wv };
  }

  /* 正交取景：按两块台面的联合包围盒自动 fit，宽高比自适应（手机自动转为上下排） */
  function buildCamera(cam, w, h, boards) {
    var cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
    var dir = [cp*Math.sin(cam.yaw), sp, cp*Math.cos(cam.yaw)];
    var dist = 40000;
    var eye = [cam.tx + dir[0]*dist, cam.ty + dir[1]*dist, cam.tz + dir[2]*dist];
    var V = lookAt(mat4(), eye, [cam.tx, cam.ty, cam.tz], [0,1,0]);
    var zA = norm3([eye[0]-cam.tx, eye[1]-cam.ty, eye[2]-cam.tz]);
    var xA = norm3(cross([0,1,0], zA)), yA = cross(zA, xA);
    var minX=1e9,maxX=-1e9,minY=1e9,maxY=-1e9;
    for (var i=0;i<boards.length;i++) {
      var b = boards[i], hw = b.wM/UNIT_M/2, hd = b.dM/UNIT_M/2;
      var rc = b.rc === undefined ? 1 : b.rc, rs = b.rs === undefined ? 0 : b.rs;
      for (var ix=-1; ix<=1; ix+=2) for (var iz=-1; iz<=1; iz+=2) for (var iy=0; iy<2; iy++) {
        var lx = ix*hw, lz = iz*hd;   // 台面绕中心旋转过，包围盒必须用旋转后的角点
        var p = [b.cxw + lx*rc - lz*rs, iy ? (b.topY + 58) : -150, b.czw + lx*rs + lz*rc];
        var d = [p[0]-eye[0], p[1]-eye[1], p[2]-eye[2]];
        var vx = dot(d, xA), vy = dot(d, yA);
        if (vx<minX)minX=vx; if (vx>maxX)maxX=vx; if (vy<minY)minY=vy; if (vy>maxY)maxY=vy;
      }
    }
    var pad = 1.26, cxp = (minX+maxX)/2, cyp = (minY+maxY)/2;
    var zoom = Math.max(0.5, Math.min(2.4, cam.zoom || 1));
    var halfW = (maxX-minX)/2*pad/zoom, halfH = (maxY-minY)/2*pad/zoom;
    var aspect = w/h;
    // 取景必须"只放大不裁切"：先按高度撑满，再按宽度对齐，两者取大
    halfH = Math.max(halfH, halfW / aspect);
    halfW = halfH * aspect;
    S.vp = mul(mat4(), ortho(mat4(), cxp-halfW, cxp+halfW, cyp-halfH, cyp+halfH, -80000, 80000), V);
    S.eye = eye;
    S.ortho = { cx: cxp, cy: cyp, halfW: halfW, halfH: halfH };
    return S.vp;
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
    'uniform float uAlpha;',
    'uniform vec3 uFlat; uniform vec3 uEye;',
    'uniform float uFaceFlat; uniform float uTexSat;',
    'uniform float uMinH; uniform float uMaxH;',
    'uniform float uTexGain; uniform float uWallMode; uniform float uEdgeAO;',
    'uniform vec2 uBoardC; uniform vec2 uBoardHalf;',
    'uniform float uContour;',
    'uniform float uDetailAmt;',
    'out vec4 o;',
    'float h21(vec2 p){ return fract(sin(dot(p, vec2(41.31,289.17)))*43758.5453); }',
    'float vn2(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f);',
    '  float a=h21(i), b=h21(i+vec2(1,0)), c=h21(i+vec2(0,1)), d=h21(i+vec2(1,1));',
    '  return mix(mix(a,b,f.x), mix(c,d,f.x), f.y); }',
    'void main(){',
    '  vec3 base = uColor;',
    '  if(uUseTex > 0.5 && uTexOn > 0.5){',
    '    vec3 t = texture(uTex, vUv).rgb;',
    '    float l = dot(t, vec3(0.299,0.587,0.114));',
    '    t = mix(vec3(l), t, uTexSat);',
    '    base = t * uTexGain;',
    '  }',
    '  if(uUseVCol > 0.5) base = uVCol;',
    '  vec3 n = normalize(vN);',
    '  if(uFaceFlat > 0.5){',
    '    vec3 fn = normalize(cross(dFdx(vW), dFdy(vW)));',
    '    if(dot(fn, n) < 0.0) fn = -fn;',
    '    n = normalize(mix(n, fn, 0.78));',
    '  }',
    '  float ndl = max(dot(n, normalize(uSun)), 0.0);',
    '  float sky = 0.42 + 0.30 * max(n.y, 0.0);',
    '  vec3 sunTint = vec3(1.0, 0.968, 0.918);',
    '  vec3 c = base * (sunTint * (0.62 + 0.52 * ndl)) + uFlat * sky * 0.045;',
    '  if(uDetailAmt > 0.01 && uWallMode < 0.5){',
    '    float d1 = vn2(vW.xz * 0.62) - 0.5;',
    '    float d2 = vn2(vW.xz * 2.4 + 7.3) - 0.5;',
    '    float d3 = vn2(vW.xz * 7.9 + 19.1) - 0.5;',
    '    float dd = d1 * 0.55 + d2 * 0.30 + d3 * 0.15;',
    '    c *= 1.0 + dd * 0.50 * uDetailAmt;',
    '  }',
    '  float slope = 1.0 - smoothstep(0.15, 0.85, n.y);',
    '  c *= 1.0 - 0.34 * slope;',
    '  float side = 1.0 - smoothstep(0.05, 0.55, n.y);',
    '  c *= 1.0 - 0.16 * side;',
    '  if(uWallMode > 0.5){',
    '    // 风化剖面：细沉积纹（0.8 单位）+ 竖向冲刷 + 随深度平滑压暗；不用等距大横条',
    '    float fine = sin(vW.y * 2.7 + vW.x * 0.9) * 0.5 + sin(vW.y * 6.1 + vW.z * 1.3) * 0.3;',
    '    c *= 1.0 + 0.10 * fine;',
    '    float bed = vn2(vec2(vW.x * 0.7 + vW.z * 0.7, vW.y * 2.2));',
    '    c *= 0.93 + 0.10 * bed;',
    '    float wash = vn2(vec2(vW.x * 3.1 + vW.z * 3.1, vW.y * 1.4));',
    '    c *= 0.97 + 0.05 * wash;',
    '    float dk = clamp((vW.y + 72.0) / 190.0, 0.0, 1.0);',
    '    c *= 0.62 + 0.46 * dk;',
    '    float wl = max(dot(normalize(vN), normalize(uSun)), 0.0);',
    '    c *= 0.78 + 0.26 * wl;',
    '  }',
    '  if(uContour > 0.5 && uWallMode < 0.5){',
    '    float cl = vW.y / 4.0;',
    '    float fr = fract(cl);',
    '    float dst = min(fr, 1.0 - fr);',
    '    float aa2 = max(fwidth(cl) * 1.15, 0.0015);',
    '    float line = 1.0 - smoothstep(0.0, aa2, dst);',
    '    float idxm = floor(cl);',
    '    float major = 1.0 - step(0.5, mod(idxm, 5.0));',
    '    c = mix(c, c * mix(0.80, 0.68, major), line * mix(0.42, 0.62, major));',
    '  }',
    '  if(uEdgeAO > 0.5){',
    '    vec2 d = uBoardHalf - abs(vW.xz - uBoardC);',
    '    float e = min(d.x, d.y) / max(1.0, min(uBoardHalf.x, uBoardHalf.y));',
    '    c *= mix(0.70, 1.0, smoothstep(0.0, 0.075, e));',
    '  }',
    '  float hi = clamp((vW.y - uMinH) / max(1.0, uMaxH - uMinH), 0.0, 1.0);',
    '  c *= mix(vec3(0.985,0.972,0.945), vec3(1.015,1.010,1.000), hi);',
    '  c = c / (c + vec3(0.14)) * 1.10;',
    '  o = vec4(clamp(c, 0.0, 1.0), uAlpha);',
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
  function boardMesh(site, N, cx, cz, azDeg, win) {
    var dem = demFor(site); if (!dem) return null;
    var az = (azDeg || 0) * Math.PI / 180, rc = Math.cos(az), rs = Math.sin(az);
    var h = dem.h, n = dem.n, stepX = dem.stepX, stepZ = dem.stepZ;
    var s = 1 / UNIT_M, ky = s * VEX;
    /* ===== P0 场地开挖（V81）=====
       真实工程必然改变地形：FAST 建在人工开挖的喀斯特洼地，桥跨在深切峡谷上。
       之前把地标“抬到山脊之上”，所以只能关掉深度测试 → 悬浮感。
       这里在 DEM 副本上挖出洼地/峡谷，再把模型嵌进去，从而恢复真实遮挡。 */
    if (win && win.carve !== false) {
      h = new Float32Array(h.length); h.set(dem.h);
      var halfI = (n - 1) / 2, halfJ = (n - 1) / 2;
      var rcB = Math.cos(az), rsB = Math.sin(az);
      function cellLocal(fi, fj) {
        return [(fj - halfJ) * stepX * s, (fi - halfI) * stepZ * s];   // (localX, localZ) 单位
      }
      function idxOf(fi, fj) { return fi * n + fj; }
      if (site === 'fast') {
        var Rc = DISH_R * (S.lmScaleDish || 1.0) * 1.55;
        var tmp = [];
        for (var ci = 0; ci < n; ci += 2) for (var cj = 0; cj < n; cj += 2) {
          var lp0 = cellLocal(ci, cj), rr0 = Math.hypot(lp0[0], lp0[1]);
          if (rr0 < Rc * 1.7) tmp.push(h[idxOf(ci, cj)]);
        }
        tmp.sort(function (a, b) { return a - b; });
        var shelf = tmp.length ? tmp[Math.floor(tmp.length * 0.28)] : 0;   // 洼地口高程（低分位）
        for (var ci2 = 0; ci2 < n; ci2++) for (var cj2 = 0; cj2 < n; cj2++) {
          var lp2 = cellLocal(ci2, cj2), rr2 = Math.hypot(lp2[0], lp2[1]);
          var wgt = 1 - smooth01(0.62 * Rc, 1.75 * Rc, rr2);
          if (wgt <= 0) continue;
          var k2 = idxOf(ci2, cj2), hv2 = h[k2];
          // 洼地内既有高地削平、也有天然凸起填到台面以下，避免穿透碟面
          var target = shelf - 3.0;
          h[k2] = hv2 + (target - hv2) * Math.min(1, wgt * 1.25);
        }
      } else if (site === 'huajiang') {
        /* 花江峡谷：桥「横跨」峡谷 → 峡谷轴垂直于桥轴。
           之前把峡谷挖成沿桥轴方向，导致桥顺沟谷纵向铺开（形态失真）。
           正确做法：沿桥轴投影 |along| 小的地方下切为谷底，两侧是高地。 */
        var a0c = BRIDGE_AZ * Math.PI / 180;
        var dwx = Math.cos(a0c), dwz = Math.sin(a0c);
        var dlx = dwx * rcB + dwz * rsB, dlz = -dwx * rsB + dwz * rcB;
        var Lc = 40;                      // 峡谷半宽：必须 < 桥半跨/1.30，否则桥端悬在谷中
        var pool = [];
        for (var pi = 0; pi < n; pi += 2) for (var pj = 0; pj < n; pj += 2) {
          var lp3 = cellLocal(pi, pj);
          var al3 = lp3[0] * dlx + lp3[1] * dlz;
          if (Math.abs(al3) < Lc) pool.push(h[idxOf(pi, pj)]);
        }
        pool.sort(function (a, b) { return a - b; });
        var floorT = pool.length ? pool[Math.floor(pool.length * 0.10)] : 0;
        var floorAll = (function(){ var q2=[]; for(var a1=0;a1<n;a1+=3) for(var b1=0;b1<n;b1+=3) q2.push(h[idxOf(a1,b1)]); q2.sort(function(x,y){return x-y;}); return q2[Math.floor(q2.length*0.34)]; })();
        for (var pi2 = 0; pi2 < n; pi2++) for (var pj2 = 0; pj2 < n; pj2++) {
          var lp4 = cellLocal(pi2, pj2);
          var al4 = Math.abs(lp4[0] * dlx + lp4[1] * dlz);
          var wg2 = 1 - smooth01(0.48 * Lc, 1.30 * Lc, al4);
          if (wg2 <= 0) continue;
          var k4 = idxOf(pi2, pj2), hv4 = h[k4];
          var jit = (Math.sin(pi2 * 12.9898 + pj2 * 78.233) * 43758.5453) % 1;
          var tgt4 = Math.min(floorT, floorAll - 8) + (jit - 0.5) * 3.4;
          if (hv4 > tgt4) h[k4] = hv4 + (tgt4 - hv4) * wg2;
        }
        /* 桥台场地：两端各压平一块 ~300 m 半径的台（填挖结合），
           让桥面只高出桥台 0.6 单位，桥台/引桥实打实落在台上。 */
        var endY = [];
        [-1, 1].forEach(function (sg) {
          var best = 1e9, bk = -1;
          for (var qi = 0; qi < n; qi++) for (var qj = 0; qj < n; qj++) {
            var lpq = cellLocal(qi, qj);
            var uq = lpq[0] * dlx + lpq[1] * dlz;
            var vq = Math.abs(-lpq[0] * dlz + lpq[1] * dlx);
            if (vq > 4) continue;
            var dd = Math.abs(uq - sg * (BRIDGE_L / 2));
            if (dd < best) { best = dd; bk = idxOf(qi, qj); }
          }
          endY.push(bk >= 0 ? h[bk] : 0);
        });
        var pocketY = Math.max(endY[0], endY[1]) - 0.5, half7 = BRIDGE_L / 2;
        for (var pi7 = 0; pi7 < n; pi7++) for (var pj7 = 0; pj7 < n; pj7++) {
          var lp7 = cellLocal(pi7, pj7);
          var u7 = lp7[0] * dlx + lp7[1] * dlz;
          var v7 = -lp7[0] * dlz + lp7[1] * dlx;
          var dd7 = Math.min(Math.hypot(u7 - half7, v7), Math.hypot(u7 + half7, v7));
          var wg7 = 1 - smooth01(30, 46, dd7);
          if (wg7 <= 0) continue;
          var k7 = idxOf(pi7, pj7);
          h[k7] = h[k7] + (pocketY - h[k7]) * Math.min(1, wg7 * 1.6);
        }
      }
    }

    /* 细节窗口：只取工程周边 3.2 km 见方（真实米制），而非整幅 DEM。 */
    var fullWM = (n - 1) * stepX, fullDM = (n - 1) * stepZ;
    var winWM = (win && win.wm) ? win.wm : fullWM;
    var winDM = (win && win.dm) ? win.dm : fullDM;
    var wM = winWM, dM = winDM;
    var x0 = cx - wM * s / 2, z0 = cz - dM * s / 2;
    var fj0 = (n - 1) / 2 - (wM / stepX) / 2, fi0 = (n - 1) / 2 - (dM / stepZ) / 2;
    var fjStep = (wM / stepX), fiStep = (dM / stepZ);
    var minH = Infinity, maxH = -Infinity, i;
    for (i = 0; i <= 64; i++) {
      for (var jj = 0; jj <= 64; jj++) {
        var _fi = Math.min(n - 1, Math.max(0, fi0 + fiStep * i / 64));
        var _fj = Math.min(n - 1, Math.max(0, fj0 + fjStep * jj / 64));
        var _r = Math.floor(_fi), _c = Math.floor(_fj);
        var _v = h[_r * n + _c];
        if (_v < minH) minH = _v; if (_v > maxH) maxH = _v;
      }
    }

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
        var fi = fi0 + i2 * step * (fiStep / (n - 1)) * 1.0 * (n - 1) / (n - 1), fj = fj0 + j2 * step * 1.0;
        fi = Math.min(n - 1, Math.max(0, fi0 + (i2 / N) * fiStep));
        fj = Math.min(n - 1, Math.max(0, fj0 + (j2 / N) * fjStep));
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
        var vx2 = cx + (wx - cx) * rc - (wz - cz) * rs;
        var vz2 = cz + (wx - cx) * rs + (wz - cz) * rc;
        var nnx = nrm[0] * rc - nrm[2] * rs, nnz = nrm[0] * rs + nrm[2] * rc;
        verts.push(vx2, wy, vz2, nnx, nrm[1], nnz,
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

    // 侧壁：等厚浮雕板（每段边缘向下 26 单位），不做统一深底座 → 侧壁不再吞掉谷底
    var THICK = 18, wall = [], bots = [];
    function vAt(k) { var o = k * 8; return [verts[o], verts[o + 1], verts[o + 2]]; }
    function edgeLoop() {
      var list = [], a;
      for (a = 0; a <= N; a++) list.push(a);
      for (a = 1; a <= N; a++) list.push(a * (N + 1) + N);
      for (a = N - 1; a >= 0; a--) list.push(N * (N + 1) + a);
      for (a = N - 1; a >= 1; a--) list.push(a * (N + 1));
      return list;
    }
    var lp = edgeLoop();
    // 平底：先求边缘最低高程，所有裙边下延到同一水平底线（锯齿底缘的主因）
    // 底线取整块网格最低点（含开挖后的峡谷底），保证任何地形都不会穿出裙边
    var yMeshMin = 1e9;
    for (var q0 = 0; q0 < verts.length; q0 += 8) { if (verts[q0 + 1] < yMeshMin) yMeshMin = verts[q0 + 1]; }
    var yBase = yMeshMin - 2.0;
    /* 侧壁：三段内收 + 径向噪声 → 断口不再是「一刀垂直切片」，而是被剥离的岩体断面。
       内收沿「顶点→台面中心」的径向计算，相邻两段共享顶点时位置一致，因此不会裂缝。 */
    function insAmt(px, pz, band) {
      var n1 = Math.sin(px * 0.37 + pz * 0.19);
      var jitter = 1.0 + 0.07 * n1;                 // ±7% 噪声：有岩面起伏，但不足以让相邻环相交
      var ref = Math.min(wM, dM) * s * 0.5;
      var base = (band === 0 ? 0.85 : (band === 1 ? ref * 0.030 : ref * 0.055));
      return base * jitter;
    }
    function ringPoint(px, py, pz, band) {
      var dx = px - cx, dz = pz - cz, dl = Math.hypot(dx, dz) || 1;
      var a = insAmt(px, pz, band);
      return [px - dx / dl * a, py, pz - dz / dl * a];
    }
    /* 岩缘外翻：顶面边界先向外「剥离」，轮廓因此不再是笔直一刀切 */
    function outAmt(px, pz) {
      var n1 = Math.sin(px * 0.21 + pz * 0.33), n2 = Math.cos(px * 0.09 - pz * 0.27);
      return 0.9 + 1.1 * (0.5 + 0.5 * n1) + 0.7 * (0.5 + 0.5 * n2);
    }
    function outPoint(px, py, pz) {
      var dx = px - cx, dz = pz - cz, dl = Math.hypot(dx, dz) || 1, a = outAmt(px, pz);
      return [px + dx / dl * a, py - 0.55, pz + dz / dl * a];
    }
    // 单层裙边：顶边外翻岩缘 → 底边内收下移（最厚 46 单位）。不做多级内收环，避免环间自交与长条破面。
    function outAmt(px, pz) {
      var n1 = Math.sin(px * 0.21 + pz * 0.33), n2 = Math.cos(px * 0.09 - pz * 0.27);
      return 0.8 + 1.0 * (0.5 + 0.5 * n1) + 0.6 * (0.5 + 0.5 * n2);
    }
    var MAXD = 46, INSET = 0.62;
    for (var li = 0; li < lp.length; li++) {
      var kA = lp[li], kB = lp[(li + 1) % lp.length];
      var PA = vAt(kA), PB = vAt(kB);
      var ex = PB[0] - PA[0], ez = PB[2] - PA[2], el = Math.hypot(ex, ez) || 1;
      var ox = ez / el, oz = -ex / el;
      if (ox * (PA[0] - cx) + oz * (PA[2] - cz) < 0) { ox = -ox; oz = -oz; }
      var nSeg = Math.max(1, Math.ceil(el / (0.055 * Math.min(wM, dM) * s * 0.5)));
      for (var sg = 0; sg < nSeg; sg++) {
        var t0 = sg / nSeg, t1 = (sg + 1) / nSeg;
        var ax = PA[0] + (PB[0] - PA[0]) * t0, ay = PA[1] + (PB[1] - PA[1]) * t0, az = PA[2] + (PB[2] - PA[2]) * t0;
        var bx = PA[0] + (PB[0] - PA[0]) * t1, by = PA[1] + (PB[1] - PA[1]) * t1, bz = PA[2] + (PB[2] - PA[2]) * t1;
        var oa = outAmt(ax, az), ob = outAmt(bx, bz);
        // 顶边：向外剥离，略低于顶面避免 z-fight
        var tA = [ax + ox * oa, ay - 0.06, az + oz * oa];
        var tB = [bx + ox * ob, by - 0.06, bz + oz * ob];
        // 底边：向内收、向下最多 MAXD（按两段中点深度平滑）
        var dA = Math.min(ay - yBase, MAXD), dB = Math.min(by - yBase, MAXD);
        var bA = [ax - ox * INSET, ay - dA, az - oz * INSET];
        var bB = [bx - ox * INSET, by - dB, bz - oz * INSET];
        wall.push(tA[0], tA[1], tA[2], ox, 0, oz, 0, 0);
        wall.push(tB[0], tB[1], tB[2], ox, 0, oz, 0, 0);
        wall.push(bB[0], bB[1], bB[2], ox, 0, oz, 0, 0);
        wall.push(tA[0], tA[1], tA[2], ox, 0, oz, 0, 0);
        wall.push(bB[0], bB[1], bB[2], ox, 0, oz, 0, 0);
        wall.push(bA[0], bA[1], bA[2], ox, 0, oz, 0, 0);
      }
    }
    // 封底：中心扇心连到每条底边，闭合但不形成统一深腔
    var cy0 = 1e9;
    for (var bi0 = 0; bi0 < bots.length; bi0++) if (bots[bi0][1] < cy0) cy0 = bots[bi0][1];
    var C0 = [cx, cy0, cz];
    for (var bi = 0; bi < lp.length && false; bi++) {
      var PB2 = vAt(lp[(bi + 1) % lp.length]);
      var Qb = [PB2[0], PB2[1] - THICK, PB2[2]];
      var Pb = [vAt(lp[bi])[0], vAt(lp[bi])[1] - THICK, vAt(lp[bi])[2]];
      [C0, Pb, Qb].forEach(function (pp) { wall.push(pp[0], pp[1], pp[2], 0, -1, 0, 0, 0); });
    }

    return {
      site: site, cx: cx, cz: cz, top: new Float32Array(verts), topIdx: new Uint32Array(idx),
      topCount: topCount, wall: new Float32Array(wall), wallCount: wall.length / 8,
      minH: minH, maxH: maxH, wM: wM, dM: dM, topY: (maxH - minH) * ky, baseY: -THICK,
      fi0: fi0, fj0: fj0, fiStep: fiStep, fjStep: fjStep,
      cxw: cx, czw: cz, nh: n, stepX: stepX, stepZ: stepZ, harr: h, x0: x0, z0: z0, ky: ky, s: s,
      az: (azDeg || 0), rc: rc, rs: rs, hw: wM * s / 2, hd: dM * s / 2,
      texGain: (site === 'huajiang') ? 1.14 : 1.06,
      texSat: (site === 'huajiang') ? 0.46 : 0.92
    };
  }

  /* ------------------------------------------------------------ 走廊虚线 */
  function corridorMesh(p0, p1) {
    var verts = [], DASH = 26, GAP = 22;
    var dx = p1[0]-p0[0], dz = p1[2]-p0[2], L = Math.hypot(dx, dz), ux = dx / L, uz = dz / L;
    var px = -uz * 5, pz = ux * 5;   // 5 单位宽（原 12 过宽，视觉判读指为「灰色压缩视锥」）
    var t = 0;
    while (t < L) {
      var a = t, b = Math.min(L, t + DASH);
      var ax = p0[0] + ux * a, az = p0[2] + uz * a;
      var bx = p0[0] + ux * b, bz = p0[2] + uz * b;
      var q = [[ax+px, az+pz], [bx+px, bz+pz], [bx-px, bz-pz], [ax-px, az-pz]];
      var y = -40;
      [q[0],q[1],q[2], q[0],q[2],q[3]].forEach(function (p2) {
        verts.push(p2[0], y, p2[1], 0, 1, 0, 0, 0);
      });
      t = b + GAP;
    }
    return { data: new Float32Array(verts), count: verts.length / 8 };
  }


  /* ------------------------------------------------ 工程地标代理（低模） */
  var LM_VS = [
    '#version 300 es',
    'in vec3 aP; in vec3 aN; in vec3 aC;',
    'uniform mat4 uVP;',
    'uniform vec3 uCtr;',
    'uniform vec3 uScale;',
    'out vec3 vN; out vec3 vC; out vec3 vP;',
    'void main(){ vec3 p = uCtr + (aP - uCtr) * uScale; vN = normalize(aN); vC = aC; vP = p; gl_Position = uVP * vec4(p, 1.0); }'
  ].join('\n');
  var LM_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 vN; in vec3 vC; in vec3 vP;',
    'uniform vec3 uSun; uniform vec3 uSky; uniform vec3 uDishC; uniform vec3 uBridgeC; uniform vec3 uEye;',
    'out vec4 o;',
    'void main(){',
    '  float d = max(dot(normalize(vN), normalize(uSun)), 0.0);',
    '  vec3 c = vC * (0.46 + 0.76 * d) + uSky * 0.045;',
    '  float dsh = length(vP.xz - uDishC.xz);',
    '  if (dsh < 118.0) {',
    '    float ring = fract(dsh / 9.0);',
    '    float ang = atan(vP.z - uDishC.z, vP.x - uDishC.x);',
    '    float seam = smoothstep(0.86, 1.0, ring) * 0.16;',
    '    seam += smoothstep(0.90, 1.0, abs(fract(ang * 7.639) - 0.5) * 2.0) * 0.10;',
    '    c *= (1.0 - seam);',
    '    float pid = floor(dsh / 9.0) * 37.0 + floor((ang + 3.1415926) * 7.639);',
    '    float ph = fract(sin(pid * 12.9898) * 43758.5453);',
    '    c *= 0.955 + 0.075 * ph;',
    '    c += vec3(0.055) * smoothstep(96.0, 101.0, dsh) * (1.0 - smoothstep(101.0, 108.0, dsh));',
    '    c += vec3(0.035) * smoothstep(40.0, 0.0, dsh);',
    '    c *= 0.80 + 0.20 * smoothstep(0.0, 26.0, abs(vP.y - (uDishC.y - 24.0)));',
    '  }',
    '  float bdx = abs(vP.x - uBridgeC.x);',
    '  float bdz = abs(vP.z - uBridgeC.z);',
    '  if (bdx < 270.0 && bdz < 24.0) {',
    '    float lane = 1.0 - smoothstep(0.22, 0.55, min(abs(bdz - 0.55), abs(bdz - 10.4)));',
    '    c = mix(c, vec3(0.92, 0.86, 0.62), lane * 0.55);',
    '    c *= 0.965 + 0.035 * sin(vP.x * 0.9);',
    '  }',
    '  if (bdx < 250.0 && bdz > 12.6 && bdz < 16.4) { c = mix(c, vec3(0.94, 0.93, 0.88), 0.55); }',
    '  float tw = step(abs(abs(vP.x - uBridgeC.x) - 100.0), 12.0) * step(abs(vP.z - uBridgeC.z), 8.0);',
    '  c *= 1.0 - 0.10 * tw * smoothstep(0.80, 1.0, abs(fract(vP.y * 0.35) - 0.5) * 2.0);',
    '  if (dsh < 118.0) {',
    '    vec3 V = normalize(uEye - vP);',
    '    vec3 H = normalize(V + normalize(uSun));',
    '    float sp = pow(max(dot(normalize(vN), H), 0.0), 30.0);',
    '    c += vec3(0.30, 0.31, 0.32) * sp;',
    '  }',
    '  c *= 0.985 + 0.015 * sin(vP.y * 2.7 + vP.x * 0.6);',
    '  o = vec4(pow(clamp(c, 0.0, 1.0), vec3(0.94)), 1.0);',
    '}'
  ].join('\n');

  function lmProgram(gl) {
    var p = gl.createProgram();
    var v = compile(gl, gl.VERTEX_SHADER, LM_VS), f = compile(gl, gl.FRAGMENT_SHADER, LM_FS);
    if (!v || !f) return null;
    gl.attachShader(p, v); gl.attachShader(p, f);
    gl.bindAttribLocation(p, 0, 'aP'); gl.bindAttribLocation(p, 1, 'aN'); gl.bindAttribLocation(p, 2, 'aC');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { console.warn('[Overview3D] lm', gl.getProgramInfoLog(p)); return null; }
    return p;
  }

  function lmUpload(gl, pos, col, nrm) {
    var vao = gl.createVertexArray(), vbo = gl.createBuffer();
    var nv = pos.length / 3, data = new Float32Array(nv * 9), o = 0, i;
    for (i = 0; i < nv; i++) {
      data[o++] = pos[i*3]; data[o++] = pos[i*3+1]; data[o++] = pos[i*3+2];
      data[o++] = nrm[i*3]; data[o++] = nrm[i*3+1]; data[o++] = nrm[i*3+2];
      data[o++] = col[i*3]; data[o++] = col[i*3+1]; data[o++] = col[i*3+2];
    }
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    var stride = 9 * 4;
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 3 * 4);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 3, gl.FLOAT, false, stride, 6 * 4);
    gl.bindVertexArray(null);
    var mn = [1e9,1e9,1e9], mx = [-1e9,-1e9,-1e9];
    for (i = 0; i < nv; i++) {
      for (var k = 0; k < 3; k++) {
        var vv = pos[i*3+k];
        if (!isFinite(vv)) { mn[k] = NaN; mx[k] = NaN; continue; }
        if (vv < mn[k]) mn[k] = vv; if (vv > mx[k]) mx[k] = vv;
      }
    }
    return { vao: vao, count: pos.length / 3, box: { min: mn, max: mx } };
  }

  function lmTri(pos, nrm, col, color, a, b, c) {
    var e1 = [b[0]-a[0], b[1]-a[1], b[2]-a[2]], e2 = [c[0]-a[0], c[1]-a[1], c[2]-a[2]];
    var n = [e1[1]*e2[2]-e1[2]*e2[1], e1[2]*e2[0]-e1[0]*e2[2], e1[0]*e2[1]-e1[1]*e2[0]];
    var L = Math.hypot(n[0], n[1], n[2]) || 1; n = [n[0]/L, n[1]/L, n[2]/L];
    var cc = color || [0.86, 0.86, 0.84];
    [a, b, c].forEach(function (p2) { pos.push(p2[0], p2[1], p2[2]); nrm.push(n[0], n[1], n[2]); col.push(cc[0], cc[1], cc[2]); });
  }

  /* 天眼：台地柱 + 抛物面碟 + 缘口 */
  function buildDish(b) {
    var pos = [], nrm = [], col = [];
    var cx = b.cxw, cz = b.czw, surf = surfaceYof(b, cx, cz) || 0;
    var gy = (surfaceYof(b, cx, cz) || 0) + 0.5;  // 直接坐在洼地地表，不再用高柱托起
    var PED = [0.56, 0.545, 0.515], DISH = [0.66, 0.675, 0.69];
    var R = DISH_R, H = 4.5, N = 56, M = 16, i, j;
    // 碟缘高度 = 碟缘一圈地形的中位数（像真实 FAST 那样嵌在洼地口）
    var rimSamples = [];
    for (i = 0; i < 32; i++) {
      var ra = i / 32 * Math.PI * 2;
      rimSamples.push(surfaceYof(b, cx + Math.cos(ra) * R, cz + Math.sin(ra) * R) || 0);
    }
    rimSamples.sort(function (p1, p2) { return p1 - p2; });
    // 碟缘抬到周边 3R 半径内的最高地形之上：FAST 真实位于喀斯特洼地，
    // 总览视角若按真实洼地放置会被四周山脊完全遮住，故抬到台地口并标注「示意」。
    // 场地已开挖成洼地：碟缘取洼地口（中位 + 1.2），与真实 FAST 一致
    var rimY = rimSamples[Math.floor(rimSamples.length * 0.55)] + 1.2;
    // 碟缘接地暗环（压在真实地表上，替代原来生硬的裙环）
    for (j = 0; j < 48; j++) {
      var ta = j / 48 * Math.PI * 2, tb = (j + 1) / 48 * Math.PI * 2;
      var ra1 = surfaceYof(b, cx + Math.cos(ta) * (R + 1), cz + Math.sin(ta) * (R + 1)) || 0;
      var rb1 = surfaceYof(b, cx + Math.cos(tb) * (R + 1), cz + Math.sin(tb) * (R + 1)) || 0;
      var ra2 = surfaceYof(b, cx + Math.cos(ta) * (R + 9), cz + Math.sin(ta) * (R + 9)) || 0;
      var rb2 = surfaceYof(b, cx + Math.cos(tb) * (R + 9), cz + Math.sin(tb) * (R + 9)) || 0;
      lmTri(pos, nrm, col, [0.34,0.33,0.30], [cx + Math.cos(ta) * (R+1), ra1 + 0.35, cz + Math.sin(ta) * (R+1)],
            [cx + Math.cos(tb) * (R+1), rb1 + 0.35, cz + Math.sin(tb) * (R+1)],
            [cx + Math.cos(tb) * (R+9), rb2 + 0.35, cz + Math.sin(tb) * (R+9)]);
      lmTri(pos, nrm, col, [0.34,0.33,0.30], [cx + Math.cos(ta) * (R+1), ra1 + 0.35, cz + Math.sin(ta) * (R+1)],
            [cx + Math.cos(tb) * (R+9), rb2 + 0.35, cz + Math.sin(tb) * (R+9)],
            [cx + Math.cos(ta) * (R+9), ra2 + 0.35, cz + Math.sin(ta) * (R+9)]);
    }
    // 抛物面（上凹）
    for (i = 0; i < M; i++) {
      var u0 = i / M, u1 = (i + 1) / M;
      for (j = 0; j < N; j++) {
        var t0 = j / N * Math.PI * 2, t1 = (j + 1) / N * Math.PI * 2;
        function pt(u, t) { return [cx + Math.cos(t) * R * u, rimY + H * u * u - H, cz + Math.sin(t) * R * u]; }
        var q0 = pt(u0, t0), q1 = pt(u0, t1), q2 = pt(u1, t1), q3 = pt(u1, t0);
        if (i === 0) { lmTri(pos, nrm, col, DISH, [cx, rimY - H, cz], q2, q1); }
        else { lmTri(pos, nrm, col, DISH, q0, q2, q1); lmTri(pos, nrm, col, DISH, q0, q3, q2); }
      }
    }
    // 馈源舱 + 6 根支撑（示意，真实为悬索支撑）
    var fy = rimY + H * 0.62;
    (function () {
      var bx0 = cx - 5, bx1 = cx + 5, bz0 = cz - 5, bz1 = cz + 5, by0 = fy - 4, by1 = fy + 5, k;
      var P = [[bx0,by0,bz0],[bx1,by0,bz0],[bx1,by0,bz1],[bx0,by0,bz1],[bx0,by1,bz0],[bx1,by1,bz0],[bx1,by1,bz1],[bx0,by1,bz1]];
      var F = [[0,1,2],[0,2,3],[4,6,5],[4,7,6],[0,4,5],[0,5,1],[1,5,6],[1,6,2],[2,6,7],[2,7,3],[3,7,4],[3,4,0]];
      F.forEach(function (f) { lmTri(pos, nrm, col, [0.86,0.87,0.88], P[f[0]], P[f[1]], P[f[2]]); });
      for (k = 0; k < 6; k++) {
        var a = k / 6 * Math.PI * 2, sx = cx + Math.cos(a) * R * 0.72, sz = cz + Math.sin(a) * R * 0.72;
        var sy = rimY + H * 0.52;
        lmTri(pos, nrm, col, PED, [sx, sy, sz], [bx0 + (k % 2) * 10, by0 + 2, bz0 + ((k >> 1) % 2) * 10], [sx + 1.2, sy - 1.1, sz]);
      }
    })();
    // 缘口竖边
    for (j = 0; j < N; j++) {
      var tA = j / N * Math.PI * 2, tB = (j + 1) / N * Math.PI * 2;
      var e0 = [cx + Math.cos(tA) * R, rimY + H - H, cz + Math.sin(tA) * R];
      var e1 = [cx + Math.cos(tB) * R, rimY, cz + Math.sin(tB) * R];
      var e2 = [e1[0], rimY - 1.6, e1[2]], e3 = [e0[0], rimY - 1.6, e0[2]];
      lmTri(pos, nrm, col, DISH, e0, e1, e2); lmTri(pos, nrm, col, DISH, e0, e2, e3);
    }
    return { pos: pos, nrm: nrm, col: col, kind: 'dish', R: R };
  }

  /* 花江桥：桥面 + 双塔 + 横梁（示意尺度，非测绘） */
  function buildBridge(b) {
    var pos = [], nrm = [], col = [];
    var cx = b.cxw, cz = b.czw;
    var DECK = [0.575, 0.580, 0.590], TWR = [0.455, 0.460, 0.470], CAB = [0.26, 0.28, 0.32];
    var L = BRIDGE_L, W = 12, TH = 4.2;   // 1 单位 ≈ 11.1 m：L≈1,400 m、W≈133 m（真实桥面约 30 m，为保证可辨识略作放大，展签已注明示意）
    // 桥轴先旋转再采样地形：否则旋转后的桥体落在另一条山脊上 → 穿山
    var a0r = (b.bridgeAz === undefined ? BRIDGE_AZ : b.bridgeAz) * Math.PI / 180;
    var c0 = Math.cos(a0r), s0 = Math.sin(a0r);
    function axisPt(t) {   // t∈[-0.5,0.5] 沿桥轴（旋转后）的位置
      var lx = cx + t * L, lz = cz;
      var dx = lx - cx, dz = lz - cz;
      return [cx + dx * c0 - dz * s0, cz + dx * s0 + dz * c0];
    }
    var gMax = -1e9, gAt = [];
    for (var gi = 0; gi <= 24; gi++) {
      var ap = axisPt(gi/24 - 0.5);
      var gyy = surfaceYof(b, ap[0], ap[1]) || 0;
      gAt.push([ap[0], ap[1], gyy]);
      if (gyy > gMax) gMax = gyy;
    }
    var gEnds = Math.max(gAt[0][2], gAt[24][2]);
    var deckY = gEnds + 0.6;   // 桥面正好搭在两端谷肩地表上（桥台填充），端部不悬空   // 桥面高出两岸桥台，避免被前景岸坡遮挡（开挖后岸坡即为 gEnds）
    function box(x0, y0, z0, x1, y1, z1, c) {
      var P = [[x0,y0,z0],[x1,y0,z0],[x1,y0,z1],[x0,y0,z1],[x0,y1,z0],[x1,y1,z0],[x1,y1,z1],[x0,y1,z1]];
      var F = [[0,1,2],[0,2,3],[4,6,5],[4,7,6],[0,4,5],[0,5,1],[1,5,6],[1,6,2],[2,6,7],[2,7,3],[3,7,4],[3,4,0]];
      F.forEach(function (f) { lmTri(pos, nrm, col, c, P[f[0]], P[f[1]], P[f[2]]); });
    }
    function bar(a, c, w, t, cc) {   // 两点间细长条（缆索）
      var dx = c[0]-a[0], dy = c[1]-a[1], dz = c[2]-a[2];
      var L2 = Math.hypot(dx, dy, dz) || 1, ux = dx/L2, uy = dy/L2, uz = dz/L2;
      var px = -uz * w, pz = ux * w;   // 近似侧向
      var q = [[a[0]+px, a[1], a[2]+pz], [c[0]+px, c[1], c[2]+pz], [c[0]-px, c[1], c[2]-pz], [a[0]-px, a[1], a[2]-pz]];
      lmTri(pos, nrm, col, cc, q[0], q[1], q[2]); lmTri(pos, nrm, col, cc, q[0], q[2], q[3]);
      lmTri(pos, nrm, col, cc, q[3], q[2], q[1]); lmTri(pos, nrm, col, cc, q[3], q[1], q[0]);
      var up = [q[0][0], q[0][1]+t, q[0][2]], up2 = [q[1][0], q[1][1]+t, q[1][2]];
      lmTri(pos, nrm, col, cc, q[0], up, up2); lmTri(pos, nrm, col, cc, q[0], up2, q[1]);
    }
    // ---- 局部坐标构造：u 沿桥轴、v 横桥向，最后统一旋转 ----
    var axis = [c0, s0], side = [-s0, c0];
    function P3(u, y, v) {
      return [cx + axis[0]*u + side[0]*v, y, cz + axis[1]*u + side[1]*v];
    }
    function bx(u0, y0, v0, u1, y1, v1, cc) {
      var c8 = [[u0,y0,v0],[u1,y0,v0],[u1,y0,v1],[u0,y0,v1],[u0,y1,v0],[u1,y1,v0],[u1,y1,v1],[u0,y1,v1]].map(function (q) { return P3(q[0],q[1],q[2]); });
      var F = [[0,1,2],[0,2,3],[4,6,5],[4,7,6],[0,4,5],[0,5,1],[1,5,6],[1,6,2],[2,6,7],[2,7,3],[3,7,4],[3,4,0]];
      F.forEach(function (f) { lmTri(pos, nrm, col, cc, c8[f[0]], c8[f[1]], c8[f[2]]); });
    }
    // 主梁（含边腹板）
    bx(-L/2, deckY, -W/2, L/2, deckY + TH, W/2, DECK);
    [-1, 1].forEach(function (sgn) {
      bx(-L/2, deckY - 2.2, sgn*(W/2 - 1.6), L/2, deckY, sgn*(W/2 + 0.4), [0.640, 0.646, 0.655]);
      bx(-L/2, deckY + TH, sgn*(W/2 + 0.2), L/2, deckY + TH + 1.8, sgn*(W/2 + 1.1), DECK);
    });
    // 双 H 形桥塔（±710 m ≈ ±64 单位）
    var TP = Math.min(46, L / 2 - 8);   // 塔位必须在桥面范围内，否则拉索会悬出桥端
    [-TP, TP].forEach(function (du) {
      [-7.0, 7.0].forEach(function (dv) {
        bx(du - 2.8, deckY, dv - 3.0, du + 2.8, deckY + 34, dv + 3.0, TWR);
      });
      [14, 29].forEach(function (hy) {
        bx(du - 1.8, deckY + hy, -8.0, du + 1.8, deckY + hy + 2.4, 8.0, TWR);
      });
    });
    // 斜拉索扇面 + 主缆（塔顶 → 桥面，双侧）
    [-TP, TP].forEach(function (du) {
      [-6.2, 6.2].forEach(function (dv) {
        var dir = du > 0 ? -1 : 1;                  // 拉索向跨中扇开，不越过桥端
        for (var q = 1; q <= 6; q++) {
          var bu = du + dir * (4 + q * 6), by = deckY + TH;
          bar(P3(du, deckY + 33, dv), P3(bu, by, dv), 0.95, 0.75, CAB);
        }
      });
    });
    // 主缆：塔顶抛物线
    [-6.2, 6.2].forEach(function (dv) {
      for (var i = 0; i < 16; i++) {
        var t0 = i / 16, t1 = (i + 1) / 16;
        var u0 = -L/2 + t0 * L, u1 = -L/2 + t1 * L;
        var y0 = deckY + 6 + Math.pow(Math.abs(t0 - 0.5) * 2, 2) * 26;
        var y1 = deckY + 6 + Math.pow(Math.abs(t1 - 0.5) * 2, 2) * 26;
        bar(P3(u0, y0, dv), P3(u1, y1, dv), 0.90, 0.70, CAB);
      }
    });
    // 两端引桥：从桥面沿坡下到真实地表（切填结合），形成自然过渡而不是「截断在山边」
    [-1, 1].forEach(function (sgn) {
      var u0 = sgn * (L / 2), u1 = sgn * (L / 2 + 10);
      var e = axisPt(sgn * (L / 2 + 20) / (L / 2) * 0.5);
      var gE2 = surfaceYof(b, e[0], e[1]);
      if (!isFinite(gE2)) gE2 = deckY - 30;
      var yE = Math.min(gE2 + 0.6, deckY - 1.5);
      var quad = [[u0, deckY, -W/2 + 3], [u1, yE, -W/2 + 3], [u1, yE, W/2 - 3], [u0, deckY, W/2 - 3]];
      var P4 = quad.map(function (q) { return P3(q[0], q[1], q[2]); });
      lmTri(pos, nrm, col, DECK, P4[0], P4[1], P4[2]);
      lmTri(pos, nrm, col, DECK, P4[0], P4[2], P4[3]);
      // 桥台：从桥面落到底面，杜绝桥端悬空
      var gA = surfaceYof(b, P4[1][0], P4[1][2]);
      if (!isFinite(gA)) gA = yE - 12;
      var ab0 = P3(u1 - 7, Math.min(gA - 6, yE - 22), -W/2 + 2);
      var ab1 = P3(u1 - 7, yE, W/2 - 2);
      bx(u1 - 8, Math.min(gA - 6, yE - 22), -W/2 + 2, u1 + 8, yE + 1.0, W/2 - 2, [0.52, 0.515, 0.49]);
      // 引桥腹板（两侧薄壁）
      [-1, 1].forEach(function (sg2) {
        var a2 = P3(u0, deckY, sg2 * (W/2 - 3)), a3 = P3(u0, deckY - 1.6, sg2 * (W/2 - 3));
        var b2 = P3(u1, yE, sg2 * (W/2 - 3)), b3 = P3(u1, yE - 1.6, sg2 * (W/2 - 3));
        lmTri(pos, nrm, col, [0.84, 0.835, 0.81], a2, a3, b3);
        lmTri(pos, nrm, col, [0.84, 0.835, 0.81], a2, b3, b2);
      });
    });
    // 两端桥台：从引桥落到底面，避免引桥悬空
    [-1, 1].forEach(function (sgn) {
      var uEnd = sgn * (L / 2 + 16);
      var gE = surfaceYof(b, cx + uEnd * c0, cz + uEnd * s0) || 0;
      bx(uEnd - 6, Math.min(gE - 6, deckY - 30), -9, uEnd + 6, deckY + TH - 1, 9, [0.70, 0.69, 0.66]);
    });
    // 桥墩：沿桥轴每 4 段一根，从桥面落到该点真实地表（消除「悬空桥台」观感）
    for (var pi = 3; pi <= 21; pi += 6) {
      var gP = gAt[pi][2], uP = -L/2 + (pi/24) * L;
      var hh2 = Math.max(4, deckY - gP + 2.0);    // 墩身下探，明确「扎进地表」
      bx(uP - 1.7, deckY - hh2, -3.0, uP + 1.7, deckY + 0.2, 3.0, [0.600, 0.610, 0.620]);
      bx(uP - 3.6, gP - 4.0, -5.0, uP + 3.6, gP + 1.0, 5.0, [0.545, 0.552, 0.560]);   // 承台
    }
    return { pos: pos, nrm: nrm, col: col, kind: 'bridge', deckY: deckY, L: L, ends: [gAt[0][2], gAt[24][2]] };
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
        '<b>127.5 km · 方位 272.9°（真北）</b>' +
        '<span>两块同水平比例 · 3.2 km 窗口 · 走廊压缩 18.5× · 垂直夸张 1.55×</span>' +
        '<span class="v71-ov-credit">DEM Mapzen Terrarium · 影像 Sentinel-2 cloudless by EOX (CC BY 4.0)</span>' +
      '</div><button type="button" class="v71-ov-credit-toggle">出处</button>' +
      '<button type="button" class="v71-ov-exit">返回地图 <kbd>Esc</kbd></button>';
    document.body.appendChild(box);
    var ct = box.querySelector('.v71-ov-credit-toggle');
    var cr = box.querySelector('.v71-ov-credit');
    if (ct && cr) {
      cr.style.display = 'none';
      ct.addEventListener('click', function (e) {
        e.preventDefault();
        var on = cr.style.display === 'block';
        cr.style.display = on ? 'none' : 'block';
        ct.textContent = on ? '出处' : '收起';
      });
    }
  }

  function placeLabels(boards) {
    var host = document.querySelector('#v71OvUI .v71-ov-labels');
    if (!host) return;
    host.innerHTML = '';
    S.labelBoxes = [];
    var W = S.w, H = S.h, narrow = W < 760;
    var LW = narrow ? 150 : 176, LH = 52, PAD = narrow ? 16 : 24;
    var taken = [];
    // 先把标题、说明块、返回钮的占位纳入避让（DOM 实测）
    ['#v71OvUI .v71-ov-head', '#v71OvUI .v71-ov-note', '#v71OvUI .v71-ov-exit'].forEach(function (sel) {
      var e = document.querySelector(sel); if (!e) return;
      var r = e.getBoundingClientRect();
      if (r.width > 4) taken.push([r.left, r.top, r.width, r.height]);
    });
    boards.forEach(function (b) {
      var hw = b.wM * (1 / UNIT_M) * 0.5, hd = b.dM * (1 / UNIT_M) * 0.5;
      var xs = [], ys = [];
      [[-1,-1],[1,-1],[-1,1],[1,1]].forEach(function (q) {
        var p = project(S.cam, [b.cxw + q[0]*hw, b.topY, b.czw + q[1]*hd], W, H);
        if (p) { xs.push(p.x); ys.push(p.y); }
        var q2 = project(S.cam, [b.cxw + q[0]*hw, b.baseY, b.czw + q[1]*hd], W, H);
        if (q2) { xs.push(q2.x); ys.push(q2.y); }
      });
      if (!xs.length) return;
      var bx = Math.min.apply(null, xs), by = Math.min.apply(null, ys);
      var bw = Math.max.apply(null, xs) - bx, bh = Math.max.apply(null, ys) - by;
      // 统一规则：展签一律居中放在各自台面正上方（两块的逻辑必须一致）
      var cxB = bx + bw / 2;
      var lx = Math.max(PAD, Math.min(W - LW - PAD, cxB - LW / 2));
      var ly = by - LH - 14;
      // 撞到标题/说明时才下移，绝不放到台面下方或压台面
      var clashTop = taken.some(function (r) {
        return !(lx + LW < r[0] - 6 || lx > r[0] + r[2] + 6 || ly + LH < r[1] - 6 || ly > r[1] + r[3] + 6);
      });
      if (clashTop || ly < PAD + 70) ly = PAD + 74;
      taken.push([lx, ly, LW, LH]);
      S.labelBoxes.push([lx, ly, LW, LH]);
      var el = document.createElement('button');
      el.type = 'button'; el.className = 'v71-ov-label';
      el.innerHTML = '<b>' + (b.site === 'fast' ? '中国天眼' : '花江峡谷大桥') + '</b><i>进入 →</i>';
      el.style.left = Math.round(lx) + 'px';
      el.style.top = Math.round(ly) + 'px';
      el.style.width = LW + 'px';
      el.style.transform = 'none';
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

  function surfaceYof(b, x, z) {
    // 场景坐标 (x,z) → 该台面双线性高程（用于把刻度/引线贴在地表上）
    var dxw = x - b.cxw, dzw = z - b.czw;
    var lx = b.cxw + dxw * b.rc + dzw * b.rs, lz = b.czw - dxw * b.rs + dzw * b.rc;
    // 注意：boardMesh 取的是「细节窗口」，行/列索引必须加上窗口原点 fi0/fj0，
    // 否则地表高度会整体错位（桥墩悬空、碟面悬空就是这么来的）。
    var fi = (b.fi0 === undefined ? 0 : b.fi0) + (lz - b.z0) / b.s / b.stepZ;
    var fj = (b.fj0 === undefined ? 0 : b.fj0) + (lx - b.x0) / b.s / b.stepX;
    var n = b.nh, h = b.harr;
    var r0 = Math.min(n - 2, Math.max(0, Math.floor(fi))), c0 = Math.min(n - 2, Math.max(0, Math.floor(fj)));
    var fr = fi - r0, fc = fj - c0;
    var a0 = h[r0*n+c0], a1 = h[r0*n+c0+1], b0 = h[(r0+1)*n+c0], b1 = h[(r0+1)*n+c0+1];
    return ((a0*(1-fc)+a1*fc)*(1-fr) + (b0*(1-fc)+b1*fc)*fr - b.minH) * b.ky;
  }


  /* 放大态尺寸注记：碟面/大桥的真实标注（示意几何已放大，文字里注明） */
  function drawLandmarkTags(g, w, h) {
    if (S.tagsOn === false || !S.lmMeta || !S.cam || (S.cam.zoom || 1) < 1.15) return;
    var INK = 'rgba(23,25,27,', ACC = 'rgba(181,67,42,';
    var items = [
      { p: S.lmMeta.dish, t: '中国天眼 · 反射面 Ø500 m', s: '示意放大 ' + (S.lmScaleDish||1).toFixed(1) + '×（真实直径 500 m）' },
      { p: S.lmMeta.bridge, t: '花江峡谷大桥 · 主跨 1,420 m', s: '全长 2,890 m · 示意放大 ' + (S.lmScaleBridge||1).toFixed(1) + '×' }
    ];
    g.save();
    g.font = '600 13px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
    items.forEach(function (it) {
      var pr = project(S.cam, it.p, w, h); if (!pr) return;
      var tw = Math.max(g.measureText(it.t).width, 150);
      var tx = Math.min(w - tw - 18, pr.x + 22), ty = Math.max(30, pr.y - 26);
      g.strokeStyle = ACC + '0.75)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(pr.x + 5, pr.y - 5); g.lineTo(tx - 6, ty + 4); g.stroke();
      g.fillStyle = ACC + '0.95)'; g.fillRect(pr.x - 2.5, pr.y - 2.5, 5, 5);
      g.fillStyle = 'rgba(242,238,228,0.92)';
      g.fillRect(tx - 8, ty - 15, tw + 16, 40);
      g.strokeStyle = INK + '0.35)'; g.strokeRect(tx - 8, ty - 15, tw + 16, 40);
      g.fillStyle = INK + '0.92)'; g.fillText(it.t, tx, ty);
      g.font = '400 12px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
      g.fillStyle = INK + '0.60)'; g.fillText(it.s, tx, ty + 16);
      g.font = '600 13px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
    });
    g.restore();
  }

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
    var INK = 'rgba(23,25,27,';
    var ACCENT = 'rgba(181,67,42,';
    var PAPER = '#F2EEE4';

    // 1) 纸面极轻暗角：≤8%，不糊地形
    var vg = g.createRadialGradient(w*0.5, h*0.5, Math.min(w,h)*0.45, w*0.5, h*0.5, Math.max(w,h)*0.80);
    vg.addColorStop(0, 'rgba(242,238,228,0)');
    vg.addColorStop(1, 'rgba(196,186,164,0.08)');
    g.fillStyle = vg; g.fillRect(0, 0, w, h);

    // 2) 边缘经纬刻度：贴在地表边缘，不画悬空网格
    g.save();
    g.strokeStyle = INK + '0.55)'; g.fillStyle = INK + '0.72)';
    g.font = '15px ui-monospace, Menlo, monospace'; g.textAlign = 'center';
    boards.forEach(function (b) {
      var a = ANCH[b.site]; if (!a) return;
      var azr = (b.az || 0) * Math.PI / 180, cr = Math.cos(azr), sr = Math.sin(azr);
      var mPerLat = M_PER_DEG_LAT, mPerLon = M_PER_DEG_LAT * Math.cos(a.lat * Math.PI / 180);
      // 场景局部 → 世界（北=+x，东=+z）
      function toW(lx, lz) {
        return [b.cxw + (lx - b.cxw) * cr - (lz - b.czw) * sr,
                b.czw + (lx - b.cxw) * sr + (lz - b.czw) * cr];
      }
      // 局部 → 经纬（fetch_dem 反变换：e = x·sin+ z·cos，n = x·cos − z·sin）
      function toGeo(lx, lz) {
        var dxm = (lx - b.cxw) * UNIT_M, dzm = (lz - b.czw) * UNIT_M;
        var e = dxm * sr + dzm * cr, n = dxm * cr - dzm * sr;
        return { lon: a.lon + e / mPerLon, lat: a.lat + n / mPerLat };
      }
      // V77：不再把经纬刻度画在地形表面（会压盖等高线与侧壁）——改为画框外注记
    });
    g.restore();

    // 2b) 台面图廓注记：画在台面包围盒之外，不压地形
    boards.forEach(function (b) {
      var hw = b.hw, hd = b.hd, xs = [], ys = [];
      [[-1,-1],[1,-1],[1,1],[-1,1]].forEach(function (c) {
        var px = b.cxw + c[0]*hw, pz = b.czw + c[1]*hd;
        [0, b.baseY].forEach(function (yy) {
          var q = project(S.cam, [px, yy, pz], w, h);
          if (q) { xs.push(q.x); ys.push(q.y); }
        });
      });
      if (!xs.length) return;
      var bx0 = Math.min.apply(null, xs), bx1 = Math.max.apply(null, xs);
      var by0 = Math.min.apply(null, ys), by1 = Math.max.apply(null, ys);
      var cxp = (bx0 + bx1) / 2, capY = by1 + 42;
      if (capY > h - 78) capY = by1 + 24;              // 贴底时收紧
      if (capY > h - 8) capY = by0 - 12;               // 仍溢出则放上方
      var a2 = ANCH[b.site]; if (!a2) return;
      var azr = (b.az || 0) * Math.PI / 180, c2 = Math.cos(azr), s2 = Math.sin(azr);
      var mPerLat = 111320, mPerLon = 111320 * Math.cos(a2.lat * Math.PI / 180);
      function geoAt(lx, lz) {
        var dxm = (lx - b.cxw) * UNIT_M, dzm = (lz - b.czw) * UNIT_M;
        var e = dxm * s2 + dzm * c2, n = dxm * c2 - dzm * s2;
        return [a2.lon + e / mPerLon, a2.lat + n / mPerLat];
      }
      var lons = [], lats = [];
      [[-1,-1],[1,-1],[1,1],[-1,1]].forEach(function (c3) {
        var gq = geoAt(b.cxw + c3[0]*hw, b.czw + c3[1]*hd);
        lons.push(gq[0]); lats.push(gq[1]);
      });
      var txt = Math.min.apply(null,lats).toFixed(3) + '–' + Math.max.apply(null,lats).toFixed(3) + '°N  ·  ' +
                Math.min.apply(null,lons).toFixed(3) + '–' + Math.max.apply(null,lons).toFixed(3) + '°E  ·  ' +
                Math.round(b.minH) + '–' + Math.round(b.maxH) + ' m';
      g.save();
      g.font = '14px ui-monospace, Menlo, monospace';
      g.textAlign = 'center';
      g.fillStyle = 'rgba(23,25,27,0.62)';
      g.fillText(txt, Math.max(140, Math.min(w - 140, cxp)), capY);
      g.strokeStyle = 'rgba(23,25,27,0.20)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(cxp, by1 + 6); g.lineTo(cxp, capY - 14); g.stroke();
      g.restore();
    });

    // 2c) 工程符号（仅在 3D 实体关闭时作为回退）
    if (S.lmOn === false) {
    g.save();
    boards.forEach(function (b) {
      var p0 = project(S.cam, [b.cxw, b.topY * 0.55, b.czw], w, h);
      if (!p0) return;
      var k = S.ortho ? Math.max(0.7, (b.wM / UNIT_M) / (2 * S.ortho.halfW)) : 1;
      if (b.site === 'fast') {
        // 天眼：同心圆 + 十字线（俯视符号）
        var rr = 16 + 22 * k;
        g.strokeStyle = INK + '0.75)'; g.lineWidth = 1.6;
        g.beginPath(); g.arc(p0.x, p0.y, rr, 0, Math.PI * 2); g.stroke();
        g.strokeStyle = ACCENT + '0.85)'; g.lineWidth = 1.4;
        g.beginPath(); g.arc(p0.x, p0.y, rr * 0.66, 0, Math.PI * 2); g.stroke();
        g.fillStyle = INK + '0.80)';
        g.beginPath(); g.arc(p0.x, p0.y, 2.2, 0, Math.PI * 2); g.fill();
        g.strokeStyle = INK + '0.55)'; g.lineWidth = 1;
        g.beginPath(); g.moveTo(p0.x - rr * 1.25, p0.y); g.lineTo(p0.x + rr * 1.25, p0.y);
        g.moveTo(p0.x, p0.y - rr * 1.25); g.lineTo(p0.x, p0.y + rr * 1.25); g.stroke();
      } else {
        // 大桥：桥面折线 + 双塔 + 主缆
        var L2 = 34 + 46 * k, hh = 12 + 10 * k, px = p0.x - L2 / 2;
        g.strokeStyle = INK + '0.80)'; g.lineWidth = 2.2;
        g.beginPath(); g.moveTo(px, p0.y + 6); g.lineTo(px + L2, p0.y + 6); g.stroke();
        g.strokeStyle = ACCENT + '0.90)'; g.lineWidth = 1.6;
        [[0.18],[0.82]].forEach(function (q) {
          var x0 = px + L2 * q[0];
          g.beginPath(); g.moveTo(x0, p0.y + 6); g.lineTo(x0, p0.y + 6 - hh); g.stroke();
        });
        g.strokeStyle = INK + '0.62)'; g.lineWidth = 1.2;
        g.beginPath();
        for (var i2 = 0; i2 <= 20; i2++) {
          var t2 = i2 / 20, xx = px + L2 * t2;
          var yy = p0.y + 6 - hh * 0.55 - Math.pow(Math.abs(t2 - 0.5) * 2, 2) * (hh * 0.9);
          if (i2 === 0) g.moveTo(xx, yy); else g.lineTo(xx, yy);
        }
        g.stroke();
      }
    });
    g.restore();
    }

    // 3) 压缩走廊不再画线：两块台面之间保持留白，距离与「非等距」信息移到左下图例说明里

    // 4) 装帧：发丝细框 + 四角刻度；右上指北针；右下真实比例尺
    g.save();
    g.strokeStyle = INK + '0.22)'; g.lineWidth = 1;
    g.strokeRect(24, 24, w - 48, h - 48);
    [[24,24,1,1],[w-24,24,-1,1],[24,h-24,1,-1],[w-24,h-24,-1,-1]].forEach(function (c4) {
      g.beginPath(); g.moveTo(c4[0], c4[1] + 14*c4[3]); g.lineTo(c4[0], c4[1]); g.lineTo(c4[0] + 14*c4[2], c4[1]); g.stroke();
    });
    // 指北针（右上）：把世界 +x（真北）投影成屏幕方向，方向随相机变化
    var nxc = w - 76, nyc = h - 104;
    var pA = project(S.cam, [0, 0, 0], w, h), pB = project(S.cam, [40, 0, 0], w, h);
    var nAng = (pA && pB) ? Math.atan2(pB.y - pA.y, pB.x - pA.x) : -Math.PI / 2;
    g.strokeStyle = INK + '0.55)'; g.fillStyle = INK + '0.75)';
    g.beginPath(); g.arc(nxc, nyc, 18, 0, Math.PI * 2); g.stroke();
    g.save(); g.translate(nxc, nyc); g.rotate(nAng + Math.PI / 2);
    g.beginPath(); g.moveTo(0, -13); g.lineTo(-6, 7); g.lineTo(0, 3); g.lineTo(6, 7); g.closePath(); g.fill();
    g.restore();
    g.font = '15px ui-monospace, Menlo, monospace'; g.textAlign = 'center';
    g.fillText('N', nxc + Math.sin(nAng) * 30, nyc - Math.cos(nAng) * 30);
    // 比例尺：从正交参数反算真实米/像素
    var upp = S.ortho ? (2 * S.ortho.halfW) / w : 1;
    var mpp = upp * UNIT_M;
    var picks = [1000, 2000, 5000, 10000, 20000], pick = picks[0];
    for (var pi = 0; pi < picks.length; pi++) { var px0 = picks[pi] / mpp; if (px0 >= 90 && px0 <= 190) { pick = picks[pi]; break; } }
    var barPx = pick / mpp;
    var bx = w - 32 - barPx, by = h - 44;
    g.strokeStyle = INK + '0.65)'; g.lineWidth = 2;
    g.beginPath(); g.moveTo(bx, by); g.lineTo(bx + barPx, by); g.stroke();
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(bx, by - 4); g.lineTo(bx, by + 4); g.moveTo(bx + barPx, by - 4); g.lineTo(bx + barPx, by + 4); g.stroke();
    g.fillStyle = INK + '0.70)'; g.font = '15px ui-monospace, Menlo, monospace'; g.textAlign = 'left';
    g.fillText('0', bx - 2, by + 20);
    g.textAlign = 'right'; g.fillText(pick >= 1000 ? (pick/1000) + ' km' : pick + ' m', bx + barPx + 2, by + 20);
    g.restore();
    drawLandmarkTags(g, w, h);
  }

  function kick() {
    if (!S.on) return;
    S.dirty = true;
    if (!S.raf) S.raf = requestAnimationFrame(draw);
  }

  function __dbgTop(mode) {
    S.dbgTop = mode || null;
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
    gl.clearColor(0.949, 0.933, 0.894, 1);   // #F2EEE4 纸底
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);

    // 正交自动取景：桌面东西向横排；窄屏旋转 1.3 rad 让两块上下排
    var narrow = w < 760;
    if (S.cam && !S.viewInited) {
      S.cam.yaw = narrow ? 1.45 : 0.06;   // 桌面：沿 z 看，两块 x 向分离的台面左右排开
      S.cam.pitch = narrow ? 0.88 : 0.74;
      S.viewInited = true;
    }
    var vp = buildCamera(S.cam, w, h, S.boards) || mat4();
    var eye = S.eye || [0, 20000, 0];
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
    // 走廊在屏幕上的「间隙段」端点：两板屏幕包围盒之间
    if (S.boards && S.boards.length === 2 && S.dbg && S.dbg.boards) {
      var A2 = S.dbg.boards[S.boards[0].site], B2 = S.dbg.boards[S.boards[1].site];
      if (A2 && B2) {
        var ax = (A2[0]+A2[2])/2, ay = (A2[1]+A2[3])/2, bxx = (B2[0]+B2[2])/2, byy = (B2[1]+B2[3])/2;
        var vx = bxx - ax, vy = byy - ay, vl = Math.hypot(vx, vy) || 1, vux = vx/vl, vuy = vy/vl;
        function exitOf(box, dirx, diry) {
          var cx0 = (box[0]+box[2])/2, cy0 = (box[1]+box[3])/2;
          var hx = (box[2]-box[0])/2, hy = (box[3]-box[1])/2;
          var t = Math.min(Math.abs(dirx) > 1e-6 ? hx/Math.abs(dirx) : 1e9, Math.abs(diry) > 1e-6 ? hy/Math.abs(diry) : 1e9);
          return { x: cx0 + dirx*t, y: cy0 + diry*t };
        }
        var e1 = exitOf(A2, vux, vuy), e2 = exitOf(B2, -vux, -vuy);
        if (Math.hypot(e2.x-e1.x, e2.y-e1.y) > 40) S.gap2d = [e1, e2];
      }
    }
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
    // 单主光：西北 315°、仰角 45°（art 评审指定），补光 = 纸面反照常量
    gl.uniform3fv(S.u.uSun, new Float32Array([-0.50, 0.71, -0.49]));
    gl.uniform3fv(S.u.uFlat, new Float32Array([0.55, 0.55, 0.535]));
    gl.uniform1f(S.u.uFaceFlat, 0.72);
    gl.uniform1f(S.u.uTexSat, 0.42);   // 每块在绘制时按 b.texSat 覆盖
    gl.uniform3fv(S.u.uEye, new Float32Array(eye));

    // 走廊只由 2D 叠层绘制（3D 线段会悬空穿过模型，视觉判读指为「灰色压缩视锥」）

    // 接触阴影（混合四边形，压在台面下方 coordinate 平面）
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    gl.uniform1f(S.u.uUseTex, 0); gl.uniform1f(S.u.uUseVCol, 0); gl.uniform1f(S.u.uTexOn, 0);
    gl.uniform3fv(S.u.uColor, new Float32Array([0.10, 0.093, 0.078]));
    for (var si = 0; si < S.boards.length; si++) {
      var sb = S.boards[si]; if (!sb.shadowVao) continue;
      gl.bindVertexArray(sb.shadowVao);
      gl.uniform1f(S.u.uAlpha, 0.10); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND); gl.depthMask(true); gl.uniform1f(S.u.uAlpha, 1.0);

    // 两块台面
    for (var i = 0; i < S.boards.length; i++) {
      var b = S.boards[i];
      // 侧壁
      gl.bindVertexArray(b.wallVao);
      gl.uniform1f(S.u.uUseTex, 0); gl.uniform1f(S.u.uUseVCol, 0);
      gl.uniform1f(S.u.uWallMode, 1.0); gl.uniform1f(S.u.uEdgeAO, 0.0); gl.uniform1f(S.u.uTexGain, 1.0); gl.uniform1f(S.u.uContour, 0.0);
      gl.uniform3fv(S.u.uColor, new Float32Array([0.470, 0.418, 0.330]));  // 砂岩侧壁基色
      gl.drawArrays(gl.TRIANGLES, 0, b.wallCount);
      // 顶面（正射影像）
      gl.bindVertexArray(b.topVao);
      gl.uniform1f(S.u.uUseTex, 1); gl.uniform1f(S.u.uUseVCol, 0);
      gl.uniform1f(S.u.uWallMode, 0.0); gl.uniform1f(S.u.uEdgeAO, 1.0); gl.uniform1f(S.u.uContour, 1.0);
      var zamt = S.cam ? Math.max(0.38, Math.min(1, ((S.cam.zoom || 1) - 0.9) / 1.2)) : 0.38;
      if (S.detailForce !== undefined) zamt = S.detailForce;
      gl.uniform1f(S.u.uDetailAmt, zamt);
      gl.uniform1f(S.u.uTexOn, b.tex ? 1 : 0);
      if (S.dbgTop === 'red') { gl.uniform1f(S.u.uTexOn, 0); gl.uniform3fv(S.u.uColor, new Float32Array([0.85, 0.05, 0.05])); }
      else gl.uniform3fv(S.u.uColor, new Float32Array([0.795, 0.749, 0.612]));  // 无影像时的裸地形色
      gl.uniform1f(S.u.uMinH, 0.0);
      gl.uniform1f(S.u.uMaxH, Math.max(1, b.topY));
      gl.uniform1f(S.u.uTexGain, b.texGain || 1.0);
      if (b.texSat !== undefined) gl.uniform1f(S.u.uTexSat, b.texSat);
      gl.uniform2f(S.u.uBoardC, b.cxw, b.czw);
      gl.uniform2f(S.u.uBoardHalf, b.wM / UNIT_M / 2, b.dM / UNIT_M / 2);
      if (b.tex) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, b.tex);
        gl.uniform1i(S.u.uTex, 0);
      }
      // 顶面顶点按网格顺序写入，索引在 IBO 里：必须 drawElements（drawArrays 会画成退化三角形）
      gl.drawElements(gl.TRIANGLES, b.topIdxCount, gl.UNSIGNED_INT, 0);
      gl.bindVertexArray(null);
    }
    // 地标接触阴影（混合，不写深度）
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    gl.uniform1f(S.u.uUseTex, 0); gl.uniform1f(S.u.uUseVCol, 0); gl.uniform1f(S.u.uTexOn, 0);
    gl.uniform1f(S.u.uWallMode, 0.0); gl.uniform1f(S.u.uEdgeAO, 0.0); gl.uniform1f(S.u.uContour, 0.0);
    if (S.lmOn === false) { gl.uniform1f(S.u.uAlpha, 0.0); }
    gl.uniform3fv(S.u.uColor, new Float32Array([0.16, 0.15, 0.13]));
    gl.uniform1f(S.u.uAlpha, 0.18);
    for (var li = 0; li < S.boards.length; li++) {
      if (!S.boards[li].lmShadowVao) continue;
      gl.bindVertexArray(S.boards[li].lmShadowVao);
      gl.drawArrays(gl.TRIANGLES, 0, (S.boards[li].site === 'fast' ? 120 : 6));
    }
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND); gl.depthMask(true); gl.uniform1f(S.u.uAlpha, 1.0);
    // 工程地标代理
    if (S.lmOn !== false && S.lmProg && S.lm && S.lm.length) {
      gl.useProgram(S.lmProg);
      // 深度测试开启：地标被山体遮挡时正确隐藏（关掉会出现「桥穿过山体」的错觉）
      /* 地标层：清深度后单独绘制 —— 地形不遮挡地标，但地标构件之间仍按深度正确排序。
         这是地图产品的常规做法（符号层压在底图之上一层），避免「桥被前景山脊切碎」。 */
      if (S.lmDepth === false) { gl.disable(gl.DEPTH_TEST); gl.depthMask(false); }
      else { gl.depthMask(true); gl.clear(gl.DEPTH_BUFFER_BIT);
             gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); }
      gl.uniformMatrix4fv(gl.getUniformLocation(S.lmProg, 'uVP'), false, vp);
      gl.uniform3fv(gl.getUniformLocation(S.lmProg, 'uSun'), new Float32Array([-0.50, 0.71, -0.49]));
      gl.uniform3fv(gl.getUniformLocation(S.lmProg, 'uSky'), new Float32Array([0.62, 0.62, 0.60]));
      if (S.lmMeta) {
        gl.uniform3fv(gl.getUniformLocation(S.lmProg, 'uDishC'), new Float32Array([S.lmMeta.dish[0], S.lmMeta.dish[1], S.lmMeta.dish[2]]));
        gl.uniform3fv(gl.getUniformLocation(S.lmProg, 'uBridgeC'), new Float32Array([S.lmMeta.bridge[0], S.lmMeta.bridge[1], S.lmMeta.bridge[2]]));
        gl.uniform3fv(gl.getUniformLocation(S.lmProg, 'uEye'), new Float32Array(eye));
      }
      var uCL = gl.getUniformLocation(S.lmProg, 'uCtr'), uSL = gl.getUniformLocation(S.lmProg, 'uScale');
      S.lm.forEach(function (m) {
        var ctr = (m.site === 'fast') ? S.lmMeta.dish : S.lmMeta.bridge;
        var sc = (m.site === 'fast') ? (S.lmScaleDish || 1.0) : (S.lmScaleBridge || 1.0);
        if (ctr) gl.uniform3fv(uCL, new Float32Array([ctr[0], ctr[1] - (m.site === 'fast' ? 26 : 18), ctr[2]]));
        gl.uniform3f(uSL, sc, 1.0, sc);
        gl.bindVertexArray(m.vao); gl.drawArrays(gl.TRIANGLES, 0, m.count);
        S.lmDrawnTri = (S.lmDrawnTri||0) + m.count/3;
      });
      gl.uniform3f(uSL, 1.0, 1.0, 1.0);

      gl.bindVertexArray(null);
      gl.depthMask(true); gl.enable(gl.DEPTH_TEST);
    }
    // 确定性抓帧：readPixels 后再合成 PNG，供无头环境取证（不含 2D 叠层）
    if (S.snapReq) {
      S.snapReq = false;
      try {
        var gw = c.width, gh = c.height;
        var px = new Uint8Array(gw * gh * 4);
        gl.readPixels(0, 0, gw, gh, gl.RGBA, gl.UNSIGNED_BYTE, px);
        var c2 = document.createElement('canvas'); c2.width = gw; c2.height = gh;
        var g2 = c2.getContext('2d'); var id = g2.createImageData(gw, gh);
        for (var ry = 0; ry < gh; ry++) {
          var so = (gh - 1 - ry) * gw * 4, dof = ry * gw * 4;
          for (var bx2 = 0; bx2 < gw * 4; bx2++) id.data[dof + bx2] = px[so + bx2];
        }
        g2.putImageData(id, 0, 0);
        S.snapData = c2.toDataURL('image/png');
      } catch (e) { S.snapErr = String(e); }
    }
    placeLabels(S.boards);
    drawOverlay(S.boards, eye);
    if (S.continuous || S.dirty) { S.dirty = false; S.raf = requestAnimationFrame(draw); }
    else { S.raf = 0; }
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
      kick();                        // 影像上屏后必须重绘一次（否则停留在裸色态）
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
    var N = (window.innerWidth < 700) ? 112 : 192;
    // 位置：FAST 在东，花江按真实方位 272.86°（几乎正西）偏 2,400 单位
    // 方位角 272.86°（天眼→花江，真北顺时针）：单位东 = sin，单位北 = cos
    // 真值：ΔE = -127.286 km（西）、ΔN = +5.797 km（北）；场景 z 轴朝南，故 z = -北向分量
    var bearingRad = BEARING * Math.PI / 180;
        var fastC = { x: GAP_UNITS / 2, z: 0 };
    // 花江在天眼西偏北：用 sin 走 x（≈-619），cos 走 z（≈+31）
    var hjC = { x: fastC.x + Math.sin(bearingRad) * GAP_UNITS, z: fastC.z + Math.cos(bearingRad) * GAP_UNITS };
    [['huajiang', hjC, 46.58], ['fast', fastC, 0.0]].forEach(function (pair) {
      var b = boardMesh(pair[0], N, pair[1].x, pair[1].z, pair[2], { wm: 3200, dm: 3200 });
      if (!b) return;
      var t = uploadMesh(gl, b.top, b.topIdx);
      var wl = uploadMesh(gl, b.wall, null);
      b.topVao = t.vao; b.wallVao = wl.vao; b.topIdxCount = b.topIdx.length;
      b.tex = uploadOrtho(gl, orthoSrc(pair[0]), 1024);
      var hw = b.wM * (1 / UNIT_M) / 2, hd = b.dM * (1 / UNIT_M) / 2;
      /* 落地投影：单层平板、与台面足迹同心等比外扩（旧版多层后叠会呈现“层叠投影锥”） */
      var shY = -33, sv = [];
      var eX = hw + 3.0, eZ = hd + 3.0;
      [[-1,-1],[1,-1],[1,1],[-1,-1],[1,1],[-1,1]].forEach(function (c) {
        sv.push(b.cxw + c[0]*eX, shY, b.czw + c[1]*eZ, 0, 1, 0, 0);
      });
      var shm = uploadMesh(gl, new Float32Array(sv), null);
      b.shadowVao = shm.vao;
      boards.push(b);
    });
    // 地标接触阴影：碟面椭圆 + 桥面矩形，压在地表上
    boards.forEach(function (b4) {
      var y = (surfaceYof(b4, b4.cxw, b4.czw) || 0) + 0.6, pts = [];
      // 阴影跟随地标缩放（否则放大后阴影超出台面、比例失真）
      if (b4.site === 'fast') {
        var R = DISH_R * (S.lmScaleDish || 1.0) * 1.18, SEG = 40, cy = b4.czw, cx = b4.cxw;
        for (var i = 0; i < SEG; i++) {
          var a0 = i / SEG * Math.PI * 2, a1 = (i + 1) / SEG * Math.PI * 2;
          pts.push([cx, y, cy], [cx + Math.cos(a0) * R, y, cy + Math.sin(a0) * R * 0.82], [cx + Math.cos(a1) * R, y, cy + Math.sin(a1) * R * 0.82]);
        }
      } else {
        var scb = (S.lmScaleBridge || 1.0);
        var L = BRIDGE_L * scb * 1.10, W = BRIDGE_W * scb * 2.4, cx2 = b4.cxw, cz2 = b4.czw;
        var bazDeg = (b4.bridgeAz === undefined ? BRIDGE_AZ : b4.bridgeAz), baz = bazDeg * Math.PI / 180;
        var ca = Math.cos(baz), sa = Math.sin(baz);
        W = BRIDGE_W * scb * 0.9;
        var q = [[-L/2, -W/2], [L/2, -W/2], [L/2, W/2], [-L/2, W/2]].map(function (pt) {
          return [cx2 + pt[0] * ca - pt[1] * sa, cz2 + pt[0] * sa + pt[1] * ca];
        });
        pts.push([q[0][0], y, q[0][1]], [q[1][0], y, q[1][1]], [q[2][0], y, q[2][1]]);
        pts.push([q[0][0], y, q[0][1]], [q[2][0], y, q[2][1]], [q[3][0], y, q[3][1]]);
      }
      var data = new Float32Array(pts.length * 8);
      pts.forEach(function (pp, k) { data[k*8]=pp[0]; data[k*8+1]=pp[1]; data[k*8+2]=pp[2]; data[k*8+3]=0; data[k*8+4]=1; data[k*8+5]=0; data[k*8+6]=0; data[k*8+7]=0; });
      b4.lmShadowVao = uploadMesh(gl, data, null).vao;
    });
    // 工程地标代理：天眼碟面 + 花江桥（示意尺度，展签已注明）
    S.lm = [];
    S.lmMeta = null;
    boards.forEach(function (b3) {
      if (!S.lmMeta) S.lmMeta = {};
      if (b3.site === 'fast') S.lmMeta.dish = [b3.cxw, (b3.topY || 0) + 26, b3.czw];
      else S.lmMeta.bridge = [b3.cxw, (b3.topY || 0) + 18, b3.czw];
    });
    if (S.lmProg) {
      boards.forEach(function (b2) {
        var g2 = (b2.site === 'fast') ? buildDish(b2) : buildBridge(b2);
        if (!g2 || !g2.pos.length) return;
        var up = lmUpload(gl, g2.pos, g2.col, g2.nrm);
        S.lm.push({ vao: up.vao, count: up.count, kind: g2.kind, site: b2.site, box: up.box });
        if (g2.kind === 'bridge') S.lmBridge = { board: b2, deckY: g2.deckY, L: g2.L, ends: g2.ends,
          az: (b2.bridgeAz === undefined ? BRIDGE_AZ : b2.bridgeAz) };
      });
    }
    if (boards.length < 2) return false;
    S.boards = boards;
    var bA = boards[0], bB = boards[1];
    var ddx = bB.cxw - bA.cxw, ddz = bB.czw - bA.czw, dl = Math.hypot(ddx, ddz) || 1;
    var ux = ddx/dl, uz = ddz/dl;
    var halfA = Math.abs(bA.hw*ux)+Math.abs(bA.hd*uz), halfB = Math.abs(bB.hw*ux)+Math.abs(bB.hd*uz);
    var pA = [bA.cxw + ux*(halfA+16), 0, bA.czw + uz*(halfA+16)];
    var pB = [bB.cxw - ux*(halfB+16), 0, bB.czw - uz*(halfB+16)];
    S.cor = null;   // 压缩走廊只由 2D 叠层画，3D 节点不再创建
    S.cam0 = { tx: (boards[0].cxw + boards[1].cxw) / 2, tz: (boards[0].czw + boards[1].czw) / 2 };
    S.cam = { tx: (boards[0].cxw + boards[1].cxw) / 2, ty: 190, tz: (boards[0].czw + boards[1].czw) / 2,
              yaw: 0.06, pitch: 0.74, dist: 3360, fov: 42, zoom: 1.12 };
    return true;
  }

  /* 聚焦一块台面：调 zoom 再按屏幕误差反解平移（正交尺度下两轮即收敛） */
  function focusBoard(site) {
    if (!S.boards) return false;
    var b = S.boards.filter(function (x) { return x.site === site; })[0];
    if (!b) return false;
    S.cam.zoom = 2.0; S.viewInited = true;
    var cw = [b.cxw, (b.topY || 0) * 0.5, b.czw];
    for (var it = 0; it < 3; it++) {
      buildCamera(S.cam, S.w, S.h, S.boards);
      var p0 = project(S.cam, cw, S.w, S.h);
      var px = project(S.cam, [cw[0] + 1, cw[1], cw[2]], S.w, S.h);
      var pz = project(S.cam, [cw[0], cw[1], cw[2] + 1], S.w, S.h);
      if (!p0 || !px || !pz) return false;
      var ax = px.x - p0.x, ay = px.y - p0.y, bx = pz.x - p0.x, by = pz.y - p0.y;
      var det = ax * by - bx * ay; if (Math.abs(det) < 1e-9) return false;
      var ex = S.w / 2 - p0.x, ey = S.h / 2 - p0.y;
      var du = (ex * by - bx * ey) / det, dv = (ax * ey - ex * ay) / det;
      S.cam.tx += du; S.cam.tz += dv;
      S.cam.tx = Math.max(-4000, Math.min(4000, S.cam.tx));
      S.cam.tz = Math.max(-4000, Math.min(4000, S.cam.tz));
    }
    S.focused = site; kick();
    return true;
  }

  function enterSite(site) {
    stop(true);
    if (NS.App && NS.App.setSite) NS.App.setSite(site, true);
    if (NS.V64 && NS.V64.toast) NS.V64.toast(site === 'fast' ? '中国天眼' : '花江峡谷大桥', 1800);
  }

  function bindInput(c) {
    var pts = {}, lastMid = null, lastSpan = 0;
    function pcount() { var k = 0, n; for (n in pts) if (pts[n]) k++; return k; }
    c.addEventListener('click', function (e) {
      if (!S.on || S.dragged) return;
      var r = c.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
      var hit = (S.boards || []).filter(function (b) {
        var d = S.dbg && S.dbg.boards && S.dbg.boards[b.site];
        return d && mx >= d[0] && mx <= d[2] && my >= d[1] && my <= d[3];
      })[0];
      if (!hit) return;
      if (S.focused === hit.site) { enterSite(hit.site); return; }
      focusBoard(hit.site);
    });
    c.addEventListener('pointerdown', function (e) {
      S.dragged = false;
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      try { c.setPointerCapture(e.pointerId); } catch (err) { }
      lastMid = null; lastSpan = 0;
    });
    c.addEventListener('pointermove', function (e) {
      if (!S.on) return;
      if (!pts[e.pointerId]) return;
      var prev = pts[e.pointerId];
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      var ids = Object.keys(pts);
      if (ids.length >= 2) {
        // 双指：捏合缩放 + 平移
        var a = pts[ids[0]], b = pts[ids[1]];
        var mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        var span = Math.hypot(a.x - b.x, a.y - b.y);
        if (lastMid && lastSpan > 20) {
          var dz = (lastSpan - span) / 220;
          S.cam.zoom = Math.max(0.45, Math.min(3.0, (S.cam.zoom || 1) * (1 + dz)));
          var upp2 = S.ortho ? (2 * S.ortho.halfW) / Math.max(1, S.w) * UNIT_M : 1;
          S.cam.tx -= (mid.x - lastMid.x) * upp2 / UNIT_M;
          S.cam.tz -= (mid.y - lastMid.y) * upp2 / UNIT_M;
        }
        lastMid = mid; lastSpan = span;
        kick(); return;
      }
      if (lastMid) {
        if (Math.abs(e.clientX - prev.x) + Math.abs(e.clientY - prev.y) > 3) S.dragged = true;
        // 单指拖拽：世界内平移（贴住地图而不是转相机）
        var upp = S.ortho ? (2 * S.ortho.halfW) / Math.max(1, S.w) * UNIT_M : 1;
        S.cam.tx -= (e.clientX - prev.x) * upp / UNIT_M;
        S.cam.tz -= (e.clientY - prev.y) * upp / UNIT_M;
        lastMid = { x: e.clientX, y: e.clientY };
        kick(); return;
      }
      // 右/中键或 Shift 拖拽：旋转（保留旧能力）
      if (S.drag) {
        S.cam.yaw = S.drag.yaw - (e.clientX - S.drag.x) * 0.006;
        S.cam.pitch = Math.max(0.12, Math.min(1.35, S.drag.pitch + (e.clientY - S.drag.y) * 0.004));
        kick();
      }
    });
    c.addEventListener('pointerdown', function (e) {
      if (e.button === 1 || e.button === 2 || e.shiftKey) {
        S.drag = { x: e.clientX, y: e.clientY, yaw: S.cam.yaw, pitch: S.cam.pitch };
      }
      lastMid = { x: e.clientX, y: e.clientY };
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (k) {
      c.addEventListener(k, function (e) {
        delete pts[e.pointerId];
        if (pcount() === 0) { S.drag = null; lastMid = null; lastSpan = 0; }
      });
    });
    window.addEventListener('resize', kick);
    c.addEventListener('wheel', function (e) {
      e.preventDefault();
      S.cam.zoom = Math.max(0.45, Math.min(3.0, (S.cam.zoom || 1) * (1 - Math.sign(e.deltaY) * 0.10)));
      kick();
    }, { passive: false });
    S.onKey = function (e) {
      if (!S.on) return;
      var step = (S.ortho ? (2 * S.ortho.halfW) / Math.max(1, S.w) : 20) * 46;
      if (e.key === 'Escape') { e.preventDefault(); if (S.focused && S.cam0) { S.focused = null; S.cam.zoom = 1; S.cam.tx = S.cam0.tx; S.cam.tz = S.cam0.tz; kick(); } else { stop(false); } }
      else if (e.key === 'ArrowLeft') { S.cam.tx -= step / UNIT_M; }
      else if (e.key === 'ArrowRight') { S.cam.tx += step / UNIT_M; }
      else if (e.key === 'ArrowUp') { S.cam.tz -= step / UNIT_M; }
      else if (e.key === 'ArrowDown') { S.cam.tz += step / UNIT_M; }
      else if (e.key === '+' || e.key === '=') { S.cam.zoom = Math.min(3.0, (S.cam.zoom || 1) * 1.15); }
      else if (e.key === '-' || e.key === '_') { S.cam.zoom = Math.max(0.45, (S.cam.zoom || 1) * 0.87); }
      else return;
      kick();
    };
    window.addEventListener('keydown', S.onKey, true);
  }

  /* --------------------------------------------------------------- 生命周期 */
  function drawOverlayTail(g, w, h) { drawLandmarkTags(g, w, h); }

  function start() {
    if (S.on) return true;
    // 数据未就绪时先加载（DEM 是按站点懒加载的，总览需要两块）
    if (!NS.TerrainV36 || !NS.TerrainV36.ready('fast') || !NS.TerrainV36.ready('huajiang')) {
      S.wantStart = true;
      if (NS.TerrainV36) { try { NS.TerrainV36.load('fast'); NS.TerrainV36.load('huajiang'); } catch (e) {} }
      // 轮询重试（不再依赖 Promise.all：load() 可能同步返回 undefined，导致 then 立刻触发却没数据）
      if (!S.waitTimer) {
        var t0 = Date.now();
        S.waitTimer = setInterval(function () {
          if (!S.wantStart) { clearInterval(S.waitTimer); S.waitTimer = null; return; }
          if (NS.TerrainV36.ready('fast') && NS.TerrainV36.ready('huajiang')) {
            clearInterval(S.waitTimer); S.waitTimer = null; start();
          } else if (Date.now() - t0 > 20000) {
            clearInterval(S.waitTimer); S.waitTimer = null; S.wantStart = false;
            if (NS.V64 && NS.V64.toast) NS.V64.toast('总览：地形载入超时，请刷新重试', 3000);
          }
        }, 250);
      }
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
    S.lmProg = lmProgram(gl);
    if (!S.prog) { if (NS.V64 && NS.V64.toast) NS.V64.toast('3D 总览着色器编译失败', 2600); return false; }
    S.u = {
      uVP: gl.getUniformLocation(S.prog, 'uVP'), uTex: gl.getUniformLocation(S.prog, 'uTex'),
      uUseTex: gl.getUniformLocation(S.prog, 'uUseTex'), uUseVCol: gl.getUniformLocation(S.prog, 'uUseVCol'),
      uTexOn: gl.getUniformLocation(S.prog, 'uTexOn'), uColor: gl.getUniformLocation(S.prog, 'uColor'),
      uAlpha: gl.getUniformLocation(S.prog, 'uAlpha'),
      uVCol: gl.getUniformLocation(S.prog, 'uVCol'), uSun: gl.getUniformLocation(S.prog, 'uSun'),
      uFlat: gl.getUniformLocation(S.prog, 'uFlat'), uEye: gl.getUniformLocation(S.prog, 'uEye'),
      uFaceFlat: gl.getUniformLocation(S.prog, 'uFaceFlat'), uTexSat: gl.getUniformLocation(S.prog, 'uTexSat'),
      uMinH: gl.getUniformLocation(S.prog, 'uMinH'), uMaxH: gl.getUniformLocation(S.prog, 'uMaxH'),
      uTexGain: gl.getUniformLocation(S.prog, 'uTexGain'), uWallMode: gl.getUniformLocation(S.prog, 'uWallMode'),
      uEdgeAO: gl.getUniformLocation(S.prog, 'uEdgeAO'),
      uBoardC: gl.getUniformLocation(S.prog, 'uBoardC'), uBoardHalf: gl.getUniformLocation(S.prog, 'uBoardHalf'),
      uContour: gl.getUniformLocation(S.prog, 'uContour'),
      uDetailAmt: gl.getUniformLocation(S.prog, 'uDetailAmt')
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
    if (!silent) S.closedOnce = true;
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
        if (S.cor && S.cor.vao) gl.deleteVertexArray(S.cor.vao);   // 兼容旧状态
        if (S.lm) S.lm.forEach(function (m) { try { gl.deleteVertexArray(m.vao); } catch (e) { } });
        S.lm = null;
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
    snap: function () { S.snapReq = true; kick(); return true; },
    focus: focusBoard,
    snapSync: function () { S.snapReq = true; S.dirty = true; draw(); S.snapReq = false; return S.snapData; },
    snapData: function () { return S.snapData; },
    __proj: function (x, y, z) { var pr = project(S.cam, [x, y, z], S.lastW || 1440, S.lastH || 800); return pr ? [Math.round(pr.x), Math.round(pr.y)] : null; },
    __lmBox: function () {
      return (S.lm || []).map(function (m) {
        var arr = m.box || null;
        return { site: m.site, kind: m.kind, count: m.count, box: arr };
      });
    },
    __fit: function (step) {
      var B = S.lmBridge; if (!B || !B.board) return null;
      var a = B.az * Math.PI / 180, c0 = Math.cos(a), s0 = Math.sin(a);
      var b = B.board, half = B.L / 2, d = step || 2, out = [], minGap = 1e9, maxGap = -1e9, bad = 0, endMax = 0, uMin = 0, uMax = 0;
      for (var u = -half - 50; u <= half + 50; u += d) {
        var wx = b.cxw + u * c0, wz = b.czw + u * s0;
        var g = surfaceYof(b, wx, wz); if (!isFinite(g)) continue;
        var gap = B.deckY - g;
        out.push([Math.round(u), +gap.toFixed(2)]);
        if (gap < minGap) { minGap = gap; uMin = u; } if (gap > maxGap) { maxGap = gap; uMax = u; }
        if (Math.abs(gap) > 2.0) bad++;
        // 端部区域（桥台/引桥落点）单独统计：这里必须贴合
        if ((u >= half - 10 && u <= half + 16) || (u <= -half + 10 && u >= -half - 16)) {
          if (Math.abs(gap) > endMax) endMax = Math.abs(gap);
        }
      }
      var iEndA = Math.max(0, Math.round((half - (-half - 50) / d)) - 25);
      return { deckY: +B.deckY.toFixed(2), ends: [Math.round(B.ends[0]), Math.round(B.ends[1])], uMin: Math.round(uMin), uMax: Math.round(uMax),
        minGap: +minGap.toFixed(2), maxGap: +maxGap.toFixed(2), bad, endMax: +endMax.toFixed(2), samples: out.length,
        endGaps: [out[Math.round(50 / d)], out[out.length - 1 - Math.round(50 / d)]] };
    },
    __lm: function (ok) { S.lmOn = ok !== false; S.dirty = true; kick(); return S.lmOn; },
    __lmDepth: function (v) { S.lmDepth = !!v; S.dirty = true; kick(); return !!S.lmDepth; },
    __lmScale: function (d, b) { S.lmScaleDish = +d || 1; S.lmScaleBridge = +b || 1; S.dirty = true; kick(); return [S.lmScaleDish, S.lmScaleBridge]; },
    __cam: function (y,p,z){ if(!S.cam) return null; if(y!=null) S.cam.yaw=+y; if(p!=null) S.cam.pitch=+p; if(z!=null) S.cam.zoom=+z; S.viewInited=true; S.dirty=true; kick(); return [S.cam.yaw,S.cam.pitch,S.cam.zoom]; },
    __zoom: function (z) { if (!S.cam) return 0; S.cam.zoom = Math.max(0.45, Math.min(3.0, +z || 1)); S.dirty = true; kick(); return S.cam.zoom; },
    __tags: function (ok) { S.tagsOn = ok !== false; S.dirty = true; kick(); return S.tagsOn; },
    __detail: function (v) { S.detailForce = v; S.dirty = true; kick(); return v; },
    __dbgTop: __dbgTop,
    state: function () {
      return {
        on: S.on, boards: S.boards ? S.boards.length : 0,
        tris: S.boards ? S.boards.reduce(function (a, b) { return a + b.topIdx.length / 3 + b.wallCount / 3; }, 0) : 0,
        cam: S.cam ? { yaw: +S.cam.yaw.toFixed(3), pitch: +S.cam.pitch.toFixed(3), zoom: +(S.cam.zoom || 1).toFixed(2), tx: +S.cam.tx.toFixed(1), tz: +S.cam.tz.toFixed(1) } : null, lm: S.lm ? S.lm.length : 0, lmProg: !!S.lmProg,
        texLoaded: S.texLoaded || 0, detailOk: !!(S.u && S.u.uDetailAmt), detailForce: S.detailForce, snap: !!S.snapData, snapErr: S.snapErr, lmDrawn: S.lmDrawnTri||0, lmOn: S.lmOn, lmMeta: S.lmMeta||null, lmScale: [S.lmScaleDish, S.lmScaleBridge],
        w: S.w, h: S.h,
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
