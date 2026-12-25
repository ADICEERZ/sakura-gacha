/* ============================================================================
   SakuraPack3D — 樱落千缘 · WebGL 3D 卡包渲染器（P1）
   ----------------------------------------------------------------------------
   独立 IIFE，普通 <script src> 引入；file:// 与 GitHub Pages 均免构建。
   暴露 window.SakuraPack3D，index.html 只做最小接入（约 8 处单行调用）。

   架构
   ── 单 canvas + 单 WebGL 上下文：挂卡在祭坛 #summonPackCard 内待命，
      撕包时随 DOM 迁移进 #ripPackBody（上下文不丢），结束后迁回。
   ── 双 Pass 渲染同一网格：
        Pass 0  主体 —— 撕口左侧的封条行被 discard（撕掉的部分）；
        Pass 1  封条 —— 只画被撕掉的条带，按弧长卷曲（θ=κ·d），burst 时飞离。
   ── 512²（低端 256²）法线贴图：启动时一次性 GPU 烘焙（枕形鼓包 +
      上下热封压纹 + 斜向褶皱 + 封口附近粗糙纹理），片元中心差分采样。
   ── 材质：珠光微磨砂主面（宽高光 + sheen）、封口压边锐利金属高光 +
      环境反射条带、菲涅尔边缘光、撕口白纤维线 + 内侧面阶级色发光。
   ── 联动：feed(progress, tier) 喂 uTear / uGlow；跨 62% 升阶时
      setTier 触发 glow 脉冲（颜色 lerp + 强度爆发），MR 为彩虹循环。
   ── 降级：WebGL 不可用 / 上下文丢失 / ?pack3d=off → ripOpen 返回 false，
      CSS 舞台原样接管（零破坏）。

   可调参数全部集中在 TUNE（见下），其余为结构代码。
   ============================================================================ */
(function () {
  "use strict";

  /* ============================ 可调参数 ============================ */
  const TUNE = {
    /* -- 渲染基础 -- */
    dprCap: 2,               // DPR 封顶（≤2，移动端门控）
    fitNdc: 0.92,            // 卡包在 NDC 纵向的占高比
    camDist: 5.4,            // 透视相机距离（越小透视越强）
    packAspect: 0.706,       // 卡包宽高比（与 CSS aspect-ratio 一致）
    meshHi: [40, 56],        // 网格分辨率（桌面 U×V）
    meshLo: [30, 42],        // 网格分辨率（移动/低端）
    normRes: 512,            // 法线烘焙分辨率（桌面）
    normResLo: 256,          // 法线烘焙分辨率（低端）

    /* -- 几何 -- */
    seamY: 0.16,             // 封口/撕口线位置（uv.y，对齐 CSS 封条 16%）
    pillow: 0.16,            // 枕形鼓包深度
    curlBase: 0.85,          // 封条卷曲基础曲率 κ
    curlGain: 1.5,           // 卷曲随撕开进度增益（κ = base + gain·tear）
    curlLift: 0.22,          // 卷曲条带向观者的 z 抬升系数
    flyDur: 0.44,            // burst 飞离时长（秒）
    flyX: 1.15,              // 飞离位移 x（右上，对齐 CSS .ripped-off 方向）
    flyY: 2.15,              // 飞离位移 y
    flyZ: 0.9,               // 飞离抬升 z
    flyCurl: 2.4,            // 飞离附加卷曲角
    flySpin: -0.85,          // 飞离面内旋转角（rad，飘甩感）
    flyEase: 2.0,            // 飞离位移 ease-in 指数（2 = 加速远离）

    /* -- 过渡/姿态 -- */
    popAmp: 0.09,            // ripOpen/ripClose 落定弹簧幅度
    popDecay: 5.5,           // 弹簧衰减
    popFreq: 16.0,           // 弹簧频率
    tiltYaw: 0.05,           // 基础 yaw（永不绝对正面）
    normBoost: 1.6,          // 法线贴图 xy 增益（枕形立体感）
    lightDrift: 0.21,        // 双光源慢速环绕（高光爬行）

    /* -- 材质/光照 -- */
    specBody: 46,            // 主面高光指数（柔和珠光）
    specSeal: 140,           // 封口高光指数（锐利金属）
    specIntBody: 0.62,       // 主面高光强度
    specIntSeal: 1.50,       // 封口高光强度
    envInt: 1.0,             // 环境反射条带强度
    fresInt: 1.0,            // 菲涅尔边缘光强度
    pearl: 1.0,              // 珠光 sheen 强度
    glowInt: 1.0,            // 撕口内发光总强度
    glowPulse: 2.3,          // 升阶脉冲爆发倍率（pulse²·此值）
    glowLerp: 3.1,           // 阶级色 lerp 速率（≈320ms 过渡）
    glowDecay: 2.2,          // 脉冲衰减（exp(-t·此值)）

    /* -- 祭坛姿态 -- */
    idleAmp: 0.30,           // 待机摆动幅度（yaw rad）
    idleSpeed: 0.55,         // 待机摆动频率
    pointerYaw: 0.34,        // 鼠标视差 yaw 幅度
    pointerPitch: 0.24,      // 鼠标视差 pitch 幅度
    bobAmp: 0.05,            // 上下浮动幅度（世界单位）
  };

  /* 阶级 → 撕口发光（颜色取自现有 CSS data-tier 色板；MR 为彩虹循环基色） */
  const TIER_GLOW = {
    N:   { c: [1.00, 0.84, 0.90], i: 0.45 },
    R:   { c: [0.49, 0.83, 0.99], i: 0.55 },   // #7dd3fc
    SR:  { c: [0.75, 0.52, 0.99], i: 0.70 },   // #c084fc
    SSR: { c: [0.99, 0.85, 0.30], i: 0.95 },   // #fde047/#f59e0b
    UR:  { c: [1.00, 0.45, 0.75], i: 1.20 },   // #f472b6/#ec4899
    MR:  { c: [1.00, 0.75, 0.35], i: 1.40 },   // 运行时彩虹循环
  };

  const TAU = Math.PI * 2;
  const HH = 1 / TUNE.packAspect;
  const ALT_COVER = "./assets/01_樱落千缘_精修完整卡面.jpg";

  /* ============================ 着色器 ============================ */

  /* 顶点：uv→世界坐标，枕形鼓包；Pass1 按弧长卷曲封条；自写透视 */
  const VS = `
attribute vec3 aP;                 // xy = uv(0..1)，z = side(±1)
uniform mat3 uRot;
uniform float uHH, uFit, uCam, uAspect, uTear, uPass, uFly, uKappa, uSeamY, uBob;
uniform float uPillow, uFlyCurl, uCurlLift, uFlyX, uFlyY, uFlyZ, uFlySpin, uFlyEase, uPop;
varying vec2 vUV;
varying float vSide;
varying float vTheta;

float pillowShape(vec2 uv) {
  float cx = abs(uv.x * 2.0 - 1.0);
  float belly = pow(max(1.0 - cx * cx * cx, 0.0), 0.72);
  float vy = smoothstep(0.015, 0.22, uv.y) * smoothstep(0.985, 0.78, uv.y);
  return uPillow * belly * vy + 0.006;
}

void main() {
  vec2 uv = aP.xy;
  float side = aP.z;
  vec3 p = vec3(uv.x * 2.0 - 1.0, (1.0 - 2.0 * uv.y) * uHH, side * pillowShape(uv));
  float theta = 0.0;
  if (uPass > 0.5) {
    float fe = pow(uFly, uFlyEase);               // ease-in：加速远离，起步仍贴缝
    float frontX = mix(-1.0, 1.0, uTear);          // 撕口前沿（世界 x）
    float seamYw = (1.0 - 2.0 * uSeamY) * uHH;
    float d = max(0.0, frontX - p.x);               // 距前沿弧长参数
    float freeEnd = 1.0 - uv.x;                     // 0=撕前沿侧 1=自由端
    theta = uKappa * d + uFly * uFlyCurl * (0.30 + 0.70 * freeEnd);   // 卷曲行波
    float ks = max(uKappa, 0.001);
    vec2 arc = vec2(-sin(theta) / ks, (1.0 - cos(theta)) / ks);
    float h = p.y - seamYw;
    p.xy = vec2(frontX, seamYw) + arc + h * vec2(sin(theta), cos(theta));
    p.z += d * uCurlLift + fe * uFlyZ;
    float sa = uFly * uFlySpin;                     // 面内自旋（飘甩）
    vec2 rel = p.xy - vec2(frontX, seamYw);
    float cs = cos(sa), sn = sin(sa);
    p.xy = vec2(frontX, seamYw) + vec2(rel.x * cs - rel.y * sn, rel.x * sn + rel.y * cs);
    p.xy += fe * vec2(uFlyX, uFlyY);
  }
  p.xy *= uPop;
  p.y += uBob;
  vUV = uv; vSide = side; vTheta = theta;
  vec3 q = uRot * p;
  float depth = max(uCam - q.z, 0.5);
  float persp = uCam / depth;
  /* 深度：近 (q.z 大) → zndc 小 → LESS 获胜；线性无钳饱和
     （旧窗口 (depth-uCam+1.5)/1.5 在 q.z<0 时钳到 1.0 → LESS 1<1 失败 → 整片三角形消失） */
  float zndc = clamp(-q.z * (1.0 / 1.4), -1.0, 1.0);
  gl_Position = vec4(q.x * persp * uFit / uAspect, q.y * persp * uFit, zndc, 1.0);
}`;

  /* 烘焙用全屏四边形 */
  const QUAD_VS = `
attribute vec2 aQ;
varying vec2 vUV;
void main() {
  vUV = vec2(aQ.x * 0.5 + 0.5, 0.5 - aQ.y * 0.5);  // v=0 ↔ 卡包顶部
  gl_Position = vec4(aQ, 0.0, 1.0);
}`;

  /* 法线烘焙：高度场（枕形 + 热封压纹 + 褶皱）→ 中心差分 → 切线空间法线 */
  const BAKE_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 vUV;
uniform float uSeamY, uHH, uPillow;

float pillowShape(vec2 uv) {
  float cx = abs(uv.x * 2.0 - 1.0);
  float belly = pow(max(1.0 - cx * cx * cx, 0.0), 0.72);
  float vy = smoothstep(0.015, 0.22, uv.y) * smoothstep(0.985, 0.78, uv.y);
  return uPillow * belly * vy + 0.006;
}

float heightAt(vec2 uv) {
  float h = pillowShape(uv);
  /* 上下热封压纹带 */
  float band = 1.0 - smoothstep(0.052, 0.078, uv.y) * smoothstep(0.948, 0.922, uv.y);
  h += band * (0.0040 * sin(uv.x * 236.0 + sin(uv.y * 37.0) * 0.8) - 0.0012);
  /* 压纹带外缘焊线 */
  float dSeam = min(abs(uv.y - 0.078), abs(uv.y - 0.922));
  h += (1.0 - band) * 0.0016 * sin(uv.x * 64.0 + sin(uv.y * 9.0) * 1.4) * exp(-dSeam * 30.0);
  /* 包体细微褶皱 */
  h += 0.0026 * sin(uv.x * 7.1 + uv.y * 4.3 + sin(uv.y * 12.3) * 1.9);
  h += 0.0013 * sin(uv.x * 15.7 - uv.y * 21.9 + 0.9);
  /* 封口附近更粗糙（撕口张力纹理） */
  h += 0.0011 * sin(uv.x * 47.0) * exp(-abs(uv.y - uSeamY) * 26.0);
  return h;
}

void main() {
  float e = 0.0024;
  float hx = (heightAt(vUV + vec2(e, 0.0)) - heightAt(vUV - vec2(e, 0.0))) / (2.0 * e);
  float hy = (heightAt(vUV + vec2(0.0, e)) - heightAt(vUV - vec2(0.0, e))) / (2.0 * e);
  vec3 n = normalize(vec3(-uHH * hx, hy, 2.0 * uHH));
  gl_FragColor = vec4(n * 0.5 + 0.5, 1.0);
}`;

  /* 卡包片元：双 Pass 材质 + 锯齿撕口 + 内发光 */
  const PACK_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D uCover, uNorm;
uniform mat3 uRot;
uniform float uTear, uPass, uAlpha, uHH, uSeamY;
uniform float uGlowInt, uSpecMul, uEnvMul, uFresMul, uPearlMul;
uniform float uSpecBody, uSpecSeal, uSpecIntBody, uSpecIntSeal;
uniform vec3 uGlow;
uniform vec3 uL1, uL2;
uniform float uNormBoost;
uniform float uDbg;
varying vec2 vUV;
varying float vSide;
varying float vTheta;

float tri(float x) { return abs(fract(x) - 0.5) * 2.0; }

/* 撕口锯齿线：双频三角波 + 低频漂移 */
float tearLine(float x) {
  return uSeamY
    + 0.0075 * (tri(x * 21.3) - 0.5)
    + 0.0048 * (tri(x * 57.7 + 0.37) - 0.5)
    + 0.0028 * sin(x * 9.1 + 1.7);
}

/* 封口压边材质遮罩（上下压纹带） */
float sealMask(float y) {
  return 1.0 - smoothstep(0.048, 0.080, y) * smoothstep(0.952, 0.920, y);
}

void main() {
  vec2 uv = vUV;
  float frontU = uTear;
  float jag = tearLine(uv.x);
  float seal = sealMask(uv.y);

  /* -- 轮廓：压纹锯齿边 + 圆角 -- */
  float zz = 0.011 * tri(uv.x * 24.0);
  if (uv.y < zz || uv.y > 1.0 - zz) discard;
  vec2 ext = vec2(0.5, 0.5 * uHH);
  vec2 d2 = abs(vec2(uv.x - 0.5, (uv.y - 0.5) * uHH)) - (ext - vec2(0.05));
  float sd = length(max(d2, 0.0)) + min(max(d2.x, d2.y), 0.0) - 0.05;
  if (sd > 0.0) discard;

  /* -- 撕口 mask：Pass0 主体 / Pass1 封条 -- */
  bool isStrip = uv.y < jag;
  if (uPass < 0.5) {
    if (isStrip && uv.x < frontU) discard;
  } else {
    if (!isStrip || uv.x > frontU) discard;
  }

  /* -- 法线（切线空间 → 世界） -- */
  vec3 n = texture2D(uNorm, uv).xyz * 2.0 - 1.0;
  n.xy *= uNormBoost;                              // 枕形/压纹法线增益 → 立体感
  if (vSide < 0.0) n = vec3(-n.x, -n.y, -n.z);       // 内侧面镜像
  if (uPass > 0.5) {                                  // 卷曲随弧旋转
    float cs = cos(vTheta), sn = sin(vTheta);
    n.xy = vec2(n.x * cs + n.y * sn, -n.x * sn + n.y * cs);
  }
  vec3 Nw = normalize(uRot * n);
  float innerMask = step(vSide, 0.0);

  /* -- 反照率 -- */
  vec3 cover = texture2D(uCover, uv).rgb;
  vec3 alb;
  if (innerMask > 0.5) {
    /* 暗箔内衬：深底 + 镜像封面淡渗 + 横向拉丝 */
    vec3 mir = texture2D(uCover, vec2(1.0 - uv.x, uv.y)).rgb;
    float streak = 0.5 + 0.5 * sin(uv.y * 340.0 + uv.x * 21.0);
    alb = mix(vec3(0.085, 0.062, 0.115), mir * mir * 0.34, 0.38) * (0.86 + 0.14 * streak);
  } else {
    alb = cover;
  }

  /* -- 双光源 Blinn-Phong -- */
  vec3 V = vec3(0.0, 0.0, 1.0);
  vec3 L1 = uL1;                                   // 主光（左上，CPU 慢速环绕）
  vec3 L2 = uL2;                                   // 补光（右）
  vec3 H1 = normalize(L1 + V);
  vec3 H2 = normalize(L2 + V);

  float ndl1 = max(dot(Nw, L1), 0.0);
  float ndl2 = max(dot(Nw, L2), 0.0);
  float diff = 0.46 + 0.5 * ndl1 + 0.16 * ndl2;
  diff = mix(diff, 0.55 + 0.45 * (0.5 + 0.5 * dot(Nw, L1)), innerMask);  // 内侧面包裹光

  float ndh1 = max(dot(Nw, H1), 0.0);
  float ndh2 = max(dot(Nw, H2), 0.0);
  float spExp = mix(uSpecBody, uSpecSeal, seal);
  float spInt = mix(uSpecIntBody, uSpecIntSeal, seal) * uSpecMul;
  float spec = pow(ndh1, spExp) * spInt + pow(ndh2, 26.0) * 0.16 * mix(1.0, 1.6, seal);
  spec *= 1.0 - innerMask * 0.78;

  /* -- 菲涅尔边缘光 -- */
  float facing = clamp(abs(Nw.z), 0.0, 1.0);
  float fres = pow(1.0 - facing, 3.0);
  vec3 rim = fres * mix(0.26, 0.52, seal) * uFresMul * vec3(0.66, 0.72, 1.0);

  /* -- 环境反射条带 -- */
  vec3 R = reflect(vec3(0.0, 0.0, -1.0), Nw);
  float band1 = pow(0.5 + 0.5 * sin(R.y * 6.1 + R.x * 2.2 + 1.3), 7.0);
  float band2 = pow(0.5 + 0.5 * sin(R.x * 4.3 - R.y * 2.5 + 2.9), 11.0);
  float env = (band1 * 0.20 + band2 * 0.11) * mix(1.0, 1.45, seal) * uEnvMul;
  env *= 1.0 - innerMask * 0.6;

  /* -- 珠光 sheen -- */
  float pearl = (pow(1.0 - facing, 2.4) * 0.5 + pow(ndh1, 7.0) * 0.10) * uPearlMul;

  vec3 col = alb * diff;
  if (uDbg > 7.5 && uDbg < 8.5) { gl_FragColor.rgb = col; gl_FragColor.a = 1.0; return; }
  col += spec * vec3(1.0, 0.98, 0.94);
  if (uDbg > 8.5 && uDbg < 9.5) { gl_FragColor.rgb = col; gl_FragColor.a = 1.0; return; }
  col += env * mix(vec3(1.0), alb, 0.55);
  if (uDbg > 9.5 && uDbg < 10.5) { gl_FragColor.rgb = col; gl_FragColor.a = 1.0; return; }
  col += rim * (0.4 + 0.6 * alb);
  if (uDbg > 10.5 && uDbg < 11.5) { gl_FragColor.rgb = col; gl_FragColor.a = 1.0; return; }
  col += pearl * vec3(1.0, 0.96, 0.98) * 0.10 * (1.0 - seal * 0.45);
  if (uDbg > 11.5 && uDbg < 12.5) { gl_FragColor.rgb = col; gl_FragColor.a = 1.0; return; }

  /* -- 撕口白纤维线 + 内侧漏光 --
     距离只跟已撕开条带的锯齿上缘 (uv.y≈jag, 仅 uv.x < frontU 存在)。
     旧版竖直撕口前沿纤维线 (uv.x≈frontU) 已移除：它像一条贯穿包面的接缝线。 */
  float dSeam = (uv.x < frontU) ? abs(uv.y - jag) : 1.0;
  float edgeDist = dSeam;
  float edgeLine = exp(-edgeDist * 900.0);
  float leak = exp(-edgeDist * 190.0) * uGlowInt;
  col = mix(col, vec3(0.98, 0.95, 0.90), edgeLine * 0.5 * (1.0 - innerMask * 0.4));
  col += uGlow * leak * 0.55;

  /* -- 内侧面阶级发光（越靠近撕口越亮） -- */
  col += uGlow * uGlowInt * (0.42 + 0.5 * exp(-edgeDist * 10.0)) * innerMask;

  if (uDbg > 12.5 && uDbg < 13.5) { gl_FragColor.rgb = vec3(edgeLine); gl_FragColor.a = 1.0; return; }
  if (uDbg > 13.5 && uDbg < 14.5) { gl_FragColor.rgb = vec3(innerMask); gl_FragColor.a = 1.0; return; }
  if (uDbg > 14.5 && uDbg < 15.5) { gl_FragColor.rgb = cover; gl_FragColor.a = 1.0; return; }

  /* -- 调试输出（api.setDbg） -- */
  if (uDbg > 6.5) { gl_FragColor.rgb = vec3(fract(vUV.x * 16.0), fract(vUV.y * 16.0), 0.0); gl_FragColor.a = 1.0; return; }
  if (uDbg > 5.5) { gl_FragColor.rgb = Nw * 0.5 + 0.5; gl_FragColor.a = 1.0; return; }
  if (uDbg > 4.5) { gl_FragColor.rgb = alb; gl_FragColor.a = 1.0; return; }
  if (uDbg > 3.5) { gl_FragColor.rgb = vec3(diff); gl_FragColor.a = 1.0; return; }
  if (uDbg > 2.5) { gl_FragColor.rgb = vec3(spec); gl_FragColor.a = 1.0; return; }
  if (uDbg > 1.5) { gl_FragColor.rgb = vec3(fres + env); gl_FragColor.a = 1.0; return; }
  if (uDbg > 0.5) { gl_FragColor.rgb = vec3(pearl); gl_FragColor.a = 1.0; return; }

  gl_FragColor = vec4(col * uAlpha, uAlpha);
}`;

  /* ============================ 模块状态 ============================ */
  let canvas = null, gl = null;
  let progPack = null, progBake = null;
  let meshBuf = null, idxBuf = null, quadBuf = null;
  let stripCount = 0, drawCount = 0;
  let normTex = null, coverTex = null;
  let uP = {}, uB = {};                       // uniform location 缓存
  let coverImg = null, coverUrl = "", coverState = "none";
  let raf = 0, lastT = 0, onScreen = true, lost = false, disposed = false;
  let mode = "altar";                          // 'altar' | 'rip'
  let cssW = 0, cssH = 0, aspect = TUNE.packAspect;
  let tearFeed = 0, tierName = "N", pulse = 0;
  let glowR = TIER_GLOW.N.c[0], glowG = TIER_GLOW.N.c[1], glowB = TIER_GLOW.N.c[2];
  let burstT = -1, dragging = false;
  let enterT = -9;                              // ripOpen/ripClose 落定弹簧起点
  let ptNX = 0, ptNY = 0, pointerTs = -99, pw = 0;
  let ro = null, io = null;
  let lowPower = false;
  let dbgMode = 0;

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const nowSec = () => performance.now() / 1000;

  /* ============================ GL 工具 ============================ */
  function compile(type, src, tag) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.warn("[SakuraPack3D] shader " + tag + ":", gl.getShaderInfoLog(s));
      gl.deleteShader(s);
      return null;
    }
    return s;
  }

  function link(vsSrc, fsSrc, attribName, tag) {
    const v = compile(gl.VERTEX_SHADER, vsSrc, tag + ".VS");
    const f = compile(gl.FRAGMENT_SHADER, fsSrc, tag + ".FS");
    if (!v || !f) return null;
    const p = gl.createProgram();
    gl.attachShader(p, v);
    gl.attachShader(p, f);
    gl.bindAttribLocation(p, 0, attribName);
    gl.linkProgram(p);
    gl.deleteShader(v);
    gl.deleteShader(f);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.warn("[SakuraPack3D] link:", gl.getProgramInfoLog(p));
      return null;
    }
    return p;
  }

  function uniforms(prog, names) {
    const out = {};
    for (const n of names) out[n] = gl.getUniformLocation(prog, n);
    return out;
  }

  /* ============================ 网格 ============================ */
  function buildMesh() {
    const [NU, NV] = lowPower ? TUNE.meshLo : TUNE.meshHi;
    const stripRows = Math.max(2, Math.round(NV * 0.24));
    const rowLen = NU + 1;
    const sideOff = rowLen * (NV + 1);
    const verts = new Float32Array(2 * sideOff * 3);
    let k = 0;
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? 1 : -1;
      for (let j = 0; j <= NV; j++) {
        for (let i = 0; i <= NU; i++) {
          verts[k++] = i / NU;
          verts[k++] = j / NV;
          verts[k++] = side;
        }
      }
    }
    const idx = [];
    for (let s = 0; s < 2; s++) {
      const off = s * sideOff;
      for (let j = 0; j < NV; j++) {
        for (let i = 0; i < NU; i++) {
          const a = off + j * rowLen + i, b = a + 1, c = a + rowLen + 1, d = a + rowLen;
          idx.push(a, b, c, a, c, d);
        }
      }
    }
    stripCount = 2 * stripRows * NU * 6;
    drawCount = idx.length;

    meshBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, meshBuf);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    idxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);

    quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  }

  /* ============================ 法线烘焙 ============================ */
  function bakeNormals() {
    const res = lowPower ? TUNE.normResLo : TUNE.normRes;
    normTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, normTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, res, res, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, normTex, 0);
    gl.viewport(0, 0, res, res);
    gl.useProgram(progBake);
    gl.uniform1f(uB.uSeamY, TUNE.seamY);
    gl.uniform1f(uB.uHH, HH);
    gl.uniform1f(uB.uPillow, TUNE.pillow);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
  }

  /* ============================ 封面纹理 ============================ */
  function makePlaceholder() {
    coverTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);              // 封面永远在 unit 0（帧循环会把 active 留在 1）
    gl.bindTexture(gl.TEXTURE_2D, coverTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([58, 31, 63, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  function uploadCanvas(c) {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, coverTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const ext = gl.getExtension("EXT_texture_filter_anisotropic");
    if (ext) {
      gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT,
        Math.min(8, gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    }
  }

  function uploadProcedural() {
    try { uploadCanvas(paintProceduralCover()); coverState = "procedural"; }
    catch (e) { console.warn("[SakuraPack3D] cover upload:", e); }
  }

  function loadCover(url) {
    if (coverState === "ready" && coverUrl === url) return;
    if (coverState === "loading" && coverUrl === url) return;
    coverUrl = url;
    coverState = "loading";
    const chain = [url, ALT_COVER];
    let ci = 0;
    (function next() {
      const im = new Image();
      im.onload = () => {
        coverImg = im;
        try {
          const S = 1024;
          const c = document.createElement("canvas");
          c.width = S; c.height = S;
          const g = c.getContext("2d");
          const ia = im.naturalWidth / im.naturalHeight, pa = TUNE.packAspect;
          let sw = im.naturalWidth, sh = im.naturalHeight;
          if (ia > pa) sw = im.naturalHeight * pa; else sh = im.naturalWidth / pa;
          g.drawImage(im, (im.naturalWidth - sw) / 2, (im.naturalHeight - sh) / 2, sw, sh, 0, 0, S, S);
          uploadCanvas(c);                                  // file:// 污染则在此抛出
          coverState = "ready";
        } catch (e) {
          uploadProcedural();                              // 安全降级：程序化封面
        }
      };
      im.onerror = () => {
        if (ci < chain.length - 1) { ci++; next(); }
        else uploadProcedural();
      };
      im.src = chain[ci];
    })();
  }

  /* 程序化兜底封面（图像全部加载失败 / 纹理污染时） */
  function paintProceduralCover() {
    const S = 1024;
    const c = document.createElement("canvas");
    c.width = S; c.height = S;
    const g = c.getContext("2d");
    g.save();
    g.scale(TUNE.packAspect, 1);
    const W = S * TUNE.packAspect, H = S;

    const bg = g.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, "#43254a"); bg.addColorStop(0.45, "#2e1836");
    bg.addColorStop(0.55, "#331c3c"); bg.addColorStop(1, "#43254a");
    g.fillStyle = bg; g.fillRect(0, 0, W, H);

    const sh = g.createLinearGradient(0, H * 0.2, W, H * 0.75);
    sh.addColorStop(0, "rgba(255,255,255,0)");
    sh.addColorStop(0.5, "rgba(255,235,245,0.07)");
    sh.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = sh; g.fillRect(0, 0, W, H);

    const crimp = (y0) => {
      g.fillStyle = "rgba(20,10,26,0.55)"; g.fillRect(0, y0, W, 86);
      for (let x = 0; x < W; x += 7) {
        g.fillStyle = x % 14 === 0 ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.16)";
        g.fillRect(x, y0, 3, 86);
      }
      g.fillStyle = "rgba(217,179,108,0.5)"; g.fillRect(0, y0 + 84, W, 2);
    };
    crimp(0); crimp(H - 86);

    g.strokeStyle = "#d9b36c"; g.lineWidth = 5; g.strokeRect(34, 112, W - 68, H - 224);
    g.strokeStyle = "rgba(217,179,108,0.5)"; g.lineWidth = 2; g.strokeRect(46, 124, W - 92, H - 248);

    const blossom = (cx, cy, r, alpha) => {
      g.save();
      g.globalAlpha = alpha == null ? 1 : alpha;
      g.translate(cx, cy);
      for (let i = 0; i < 5; i++) {
        g.rotate(TAU / 5);
        const pg = g.createRadialGradient(0, -r * 0.55, r * 0.1, 0, -r * 0.55, r * 0.75);
        pg.addColorStop(0, "#f9d3e2"); pg.addColorStop(1, "#e085ae");
        g.fillStyle = pg;
        g.beginPath();
        g.ellipse(0, -r * 0.55, r * 0.34, r * 0.55, 0, 0, TAU);
        g.fill();
      }
      g.fillStyle = "#e9c987";
      for (let i = 0; i < 5; i++) {
        const a = TAU / 5 * i + 0.3;
        g.beginPath();
        g.arc(Math.cos(a) * r * 0.14, Math.sin(a) * r * 0.14, r * 0.05, 0, TAU);
        g.fill();
      }
      g.restore();
    };
    blossom(W / 2, H * 0.40, 118);
    blossom(W * 0.24, H * 0.60, 52, 0.55);
    blossom(W * 0.78, H * 0.64, 42, 0.5);

    g.textAlign = "center";
    g.fillStyle = "#e9c987";
    g.font = '700 92px "Noto Serif TC", "Songti TC", "PMingLiU", serif';
    g.fillText("樱落千缘", W / 2, H * 0.79);
    g.font = "600 27px sans-serif";
    g.fillStyle = "rgba(233,201,135,0.75)";
    g.fillText("S A K U R A · B O O S T E R", W / 2, H * 0.85);
    g.restore();
    return c;
  }

  /* ============================ GL 初始化 ============================ */
  function initGLResources() {
    progPack = link(VS, PACK_FS, "aP", "pack");
    progBake = link(QUAD_VS, BAKE_FS, "aQ", "bake");
    if (!progPack || !progBake) { progPack = progBake = null; return false; }

    uP = uniforms(progPack, [
      "uRot", "uHH", "uFit", "uCam", "uAspect", "uTear", "uPass", "uFly", "uKappa",
      "uSeamY", "uBob", "uCover", "uNorm", "uAlpha", "uGlowInt", "uGlow",
      "uSpecMul", "uEnvMul", "uFresMul", "uPearlMul",
      "uPillow", "uFlyCurl", "uCurlLift", "uFlyX", "uFlyY", "uFlyZ",
      "uFlySpin", "uFlyEase", "uPop", "uL1", "uL2", "uNormBoost",
      "uSpecBody", "uSpecSeal", "uSpecIntBody", "uSpecIntSeal", "uDbg",
    ]);
    uB = uniforms(progBake, ["uSeamY", "uHH", "uPillow"]);

    makePlaceholder();
    buildMesh();
    bakeNormals();

    gl.disable(gl.CULL_FACE);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);   // premultiplied
    gl.clearColor(0, 0, 0, 0);
    return true;
  }

  /* ============================ 尺寸 ============================ */
  function syncSize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (w > 0 && h > 0 && (w !== cssW || h !== cssH)) {
      cssW = w; cssH = h;
      const dpr = Math.min(window.devicePixelRatio || 1, TUNE.dprCap);
      canvas.width = Math.max(2, Math.round(w * dpr));
      canvas.height = Math.max(2, Math.round(h * dpr));
    }
    aspect = canvas.width / Math.max(1, canvas.height);
  }

  /* ============================ 姿态 ============================ */
  function rotMat3(yaw, pitch, roll) {
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const cr = Math.cos(roll), sr = Math.sin(roll);
    const r0 = [cy * cr + sy * sp * sr, -cy * sr + sy * sp * cr, sy * cp];
    const r1 = [cp * sr, cp * cr, -sp];
    const r2 = [-sy * cr + cy * sp * sr, sy * sr + cy * sp * cr, cy * cp];
    return new Float32Array([
      r0[0], r1[0], r2[0],
      r0[1], r1[1], r2[1],
      r0[2], r1[2], r2[2],
    ]);
  }

  /* ============================ 每帧更新 ============================ */
  function updateGlow(now, dt, tearShown) {
    const tgt = TIER_GLOW[tierName] || TIER_GLOW.N;
    if (tierName === "MR") {
      const ph = now * 0.22;
      glowR = 0.62 + 0.38 * Math.cos(TAU * ph);
      glowG = 0.62 + 0.38 * Math.cos(TAU * (ph + 0.333));
      glowB = 0.62 + 0.38 * Math.cos(TAU * (ph + 0.667));
    } else {
      const k = 1 - Math.exp(-dt * TUNE.glowLerp);
      glowR += (tgt.c[0] - glowR) * k;
      glowG += (tgt.c[1] - glowG) * k;
      glowB += (tgt.c[2] - glowB) * k;
    }
    pulse *= Math.exp(-dt * TUNE.glowDecay);

    const reveal = sstep(0, 0.16, tearShown);
    let burstEnv = 0;
    if (burstT >= 0) burstEnv = Math.exp(-(now - burstT) * 3.2) * 1.3;
    return tgt.i * reveal * (1 + pulse * pulse * TUNE.glowPulse + burstEnv);
  }

  function frame(ms) {
    raf = requestAnimationFrame(frame);
    if (disposed || lost || !onScreen || document.hidden) return;
    const now = ms / 1000;
    const dt = lastT === 0 ? 0.016 : clamp(now - lastT, 0.001, 0.05);
    lastT = now;

    syncSize();

    /* 撕口进度（burst 时快速扫到全开） */
    let fly = 0, tearBurst = 0;
    if (burstT >= 0) {
      const bt = now - burstT;
      fly = Math.min(1, bt / TUNE.flyDur);
      tearBurst = Math.min(1, bt / 0.24);
    }
    const tearShown = Math.max(tearFeed, tearBurst);
    const glowInt = updateGlow(now, dt, tearShown);

    /* 姿态：基础倾角 + 常驻待机摆动 + 指针视差叠加（不再互相顶替） */
    let yaw, pitch, roll, bob;
    if (mode === "rip") {
      yaw = TUNE.tiltYaw + 0.11 * Math.sin(now * 0.65 + 0.4);
      pitch = -0.02 + 0.05 * Math.sin(now * 0.5 + 1.1);
      roll = 0.014 * Math.sin(now * 0.42);
      bob = 0.028 * Math.sin(now * 0.9 + 0.6);
      if (dragging) yaw += 0.02 * Math.sin(now * 9) * tearShown;
    } else {
      const target = (now - pointerTs < 1.6) ? 1 : 0;
      pw += (target - pw) * (1 - Math.exp(-dt * 2.5));
      const iYaw = TUNE.idleAmp * 0.62 * Math.sin(now * TUNE.idleSpeed);
      const iPitch = -0.028 + 0.075 * Math.sin(now * 0.41 + 1.3);
      const iRoll = 0.020 * Math.sin(now * 0.33 + 0.7);
      yaw = TUNE.tiltYaw + iYaw + ptNX * TUNE.pointerYaw * pw;
      pitch = iPitch - ptNY * TUNE.pointerPitch * pw;
      roll = iRoll + ptNX * 0.10 * pw;
      bob = TUNE.bobAmp * Math.sin(now * 0.85);
    }
    const rot = rotMat3(yaw, pitch, roll);

    /* 开/合落定弹簧 */
    const et = now - enterT;
    const pop = et < 1.6 ? 1 + TUNE.popAmp * Math.exp(-et * TUNE.popDecay) * Math.cos(et * TUNE.popFreq) : 1;

    /* 双光源慢速环绕：高光在箔面上爬行 */
    const la = now * TUNE.lightDrift;
    let lx = -0.42 + 0.16 * Math.sin(la), ly = 0.66 + 0.10 * Math.sin(la * 0.7 + 1.2), lz = 0.72 + 0.12 * Math.cos(la * 0.8);
    let ll = Math.sqrt(lx * lx + ly * ly + lz * lz);
    let mx = 0.78 + 0.14 * Math.cos(la * 0.9 + 0.5), my = 0.12 + 0.10 * Math.sin(la * 0.6), mz = 0.52;
    let ml = Math.sqrt(mx * mx + my * my + mz * mz);
    const kappa = TUNE.curlBase + TUNE.curlGain * tearShown;

    /* 绘制 */
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(progPack);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, coverTex);
    gl.uniform1i(uP.uCover, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, normTex);
    gl.uniform1i(uP.uNorm, 1);

    gl.uniformMatrix3fv(uP.uRot, false, rot);
    gl.uniform1f(uP.uHH, HH);
    gl.uniform1f(uP.uFit, TUNE.fitNdc / HH);
    gl.uniform1f(uP.uCam, TUNE.camDist);
    gl.uniform1f(uP.uAspect, aspect);
    gl.uniform1f(uP.uSeamY, TUNE.seamY);
    gl.uniform1f(uP.uBob, bob);
    gl.uniform1f(uP.uKappa, kappa);
    gl.uniform1f(uP.uGlowInt, glowInt);
    gl.uniform3f(uP.uGlow, glowR, glowG, glowB);
    gl.uniform1f(uP.uSpecMul, 1);
    gl.uniform1f(uP.uEnvMul, TUNE.envInt);
    gl.uniform1f(uP.uFresMul, TUNE.fresInt);
    gl.uniform1f(uP.uPearlMul, TUNE.pearl);
    gl.uniform1f(uP.uPillow, TUNE.pillow);
    gl.uniform1f(uP.uFlyCurl, TUNE.flyCurl);
    gl.uniform1f(uP.uCurlLift, TUNE.curlLift);
    gl.uniform1f(uP.uFlyX, TUNE.flyX);
    gl.uniform1f(uP.uFlyY, TUNE.flyY);
    gl.uniform1f(uP.uFlyZ, TUNE.flyZ);
    gl.uniform1f(uP.uFlySpin, TUNE.flySpin);
    gl.uniform1f(uP.uFlyEase, TUNE.flyEase);
    gl.uniform1f(uP.uPop, pop);
    gl.uniform3f(uP.uL1, lx / ll, ly / ll, lz / ll);
    gl.uniform3f(uP.uL2, mx / ml, my / ml, mz / ml);
    gl.uniform1f(uP.uNormBoost, TUNE.normBoost);
    gl.uniform1f(uP.uSpecBody, TUNE.specBody);
    gl.uniform1f(uP.uSpecSeal, TUNE.specSeal);
    gl.uniform1f(uP.uSpecIntBody, TUNE.specIntBody);
    gl.uniform1f(uP.uSpecIntSeal, TUNE.specIntSeal);
    gl.uniform1f(uP.uDbg, dbgMode);

    gl.bindBuffer(gl.ARRAY_BUFFER, meshBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);

    /* Pass 0：主体 */
    gl.uniform1f(uP.uPass, 0);
    gl.uniform1f(uP.uTear, tearShown);
    gl.uniform1f(uP.uFly, 0);
    gl.uniform1f(uP.uAlpha, 1);
    gl.drawElements(gl.TRIANGLES, drawCount, gl.UNSIGNED_SHORT, 0);

    /* Pass 1：飞离封条 */
    if (tearShown > 0.004 && fly < 0.995) {
      gl.uniform1f(uP.uPass, 1);
      gl.uniform1f(uP.uFly, fly);
      /* 前段保持不透明（贴缝飘甩），后 38% 淡出 */
      gl.uniform1f(uP.uAlpha, fly < 0.62 ? 1 : 1 - (fly - 0.62) / 0.38);
      gl.drawElements(gl.TRIANGLES, stripCount, gl.UNSIGNED_SHORT, 0);
    }

    gl.activeTexture(gl.TEXTURE0);              // 复位，防 upload 落在 unit 1
  }

  function start() {
    if (!raf) { lastT = 0; raf = requestAnimationFrame(frame); }
  }
  function stop() {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
  }

  /* ============================ 模式切换 ============================ */
  function cardEl() { return document.getElementById("summonPackCard"); }
  function bodyEl() { return document.getElementById("ripPackBody"); }

  function toAltar() {
    const card = cardEl();
    if (card && canvas.parentNode !== card) {
      card.appendChild(canvas);
      card.classList.add("pack3d-live");
    }
    mode = "altar";
  }

  function ripOpen(url) {
    if (disposed || KILL) return false;
    const body = bodyEl();
    if (!body) return false;
    if (!ensureGL()) return false;          // 祭坛挂载失败时也能独立引导
    if (url) loadCover(url);
    if (canvas.parentNode !== body) {
      body.appendChild(canvas);
      body.classList.add("mode-3d");
      const card = cardEl();
      if (card) card.classList.remove("pack3d-live");
    }
    mode = "rip";
    tearFeed = 0; tierName = "N"; pulse = 0; burstT = -1; dragging = false;
    enterT = performance.now() / 1000;
    glowR = TIER_GLOW.N.c[0]; glowG = TIER_GLOW.N.c[1]; glowB = TIER_GLOW.N.c[2];
    syncSize();
    start();
    return true;
  }

  function ripClose() {
    if (mode !== "rip") return;
    mode = "altar";
    burstT = -1; tearFeed = 0;
    enterT = performance.now() / 1000;
    const body = bodyEl();
    if (body) body.classList.remove("mode-3d");
    toAltar();
    syncSize();
  }

  /* ============================ 公共 API ============================ */
  const KILL = /(^|[?&])pack3d=off/.test(location.search);

  function setTier(t) {
    if (!t || t === tierName) return;
    tierName = t;
    pulse = 1;                       // 升阶脉冲：颜色 lerp + 强度爆发
  }

  const api = {
    TUNE,
    version: "1.0.0",
    available: () => !!gl && !disposed,
    live: () => mode === "rip",

    /* 撕包舞台接入 */
    ripOpen,
    ripClose,

    /* 联动 */
    feed(p, tier) {
      tearFeed = clamp(p, 0, 1);
      if (tier) setTier(tier);
    },
    setTier,
    setDragging(b) { dragging = !!b; },
    burst() {
      if (mode !== "rip") return;
      burstT = nowSec();
      dragging = false;
    },

    /* 祭坛视差 */
    setPointer(nx, ny) {
      ptNX = clamp(nx || 0, -1, 1);
      ptNY = clamp(ny || 0, -1, 1);
      pointerTs = nowSec();
    },

    resize() { cssW = 0; cssH = 0; },
    setDbg(v) { dbgMode = v | 0; },
    _dbg: () => ({ gl, coverTex, normTex, coverState, mode, lowPower, normRes: lowPower ? TUNE.normResLo : TUNE.normRes }),
    dispose() {
      disposed = true;
      stop();
      const card = cardEl();
      if (card) card.classList.remove("pack3d-live");
      const body = bodyEl();
      if (body) body.classList.remove("mode-3d");
      if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
    },
  };
  window.SakuraPack3D = api;

  /* ============================ 自动挂载 ============================ */
  function detectLowPower() {
    lowPower = (window.matchMedia && matchMedia("(pointer: coarse)").matches) ||
      Math.min(screen.width, screen.height) < 700;
  }

  function ensureGL() {
    if (gl) return true;
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.className = "pack3d";
      canvas.setAttribute("aria-hidden", "true");
    }
    const opts = {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      depth: true,
      powerPreference: "low-power",
    };
    gl = canvas.getContext("webgl", opts) || canvas.getContext("experimental-webgl", opts);
    if (!gl) { gl = null; return false; }
    detectLowPower();
    try {
      if (!initGLResources()) { gl = null; canvas = null; return false; }
    } catch (e) {
      console.warn("[SakuraPack3D] init:", e);
      gl = null; canvas = null;
      return false;
    }
    return true;
  }

  function autoInit() {
    if (KILL) return;
    const card = cardEl();
    if (!card) return;
    if (!ensureGL()) return;               // 无 WebGL → 静默退出，CSS 舞台接管

    loadCover("./assets/mai_pack_cover.jpg");

    /* 尺寸观察 */
    if (window.ResizeObserver) {
      ro = new ResizeObserver(() => { cssW = 0; cssH = 0; });
      ro.observe(canvas);
    }
    window.addEventListener("resize", () => { cssW = 0; cssH = 0; });

    /* 可见性暂停（滚出视口 / 切后台） */
    if (window.IntersectionObserver) {
      io = new IntersectionObserver((es) => { onScreen = es[0].isIntersecting; }, { threshold: 0.02 });
      io.observe(canvas);
    }

    /* 上下文丢失/恢复 */
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      lost = true;
      const c = cardEl(), b = bodyEl();
      if (c) c.classList.remove("pack3d-live");
      if (b) b.classList.remove("mode-3d");
    });
    canvas.addEventListener("webglcontextrestored", () => {
      lost = false;
      try {
        if (initGLResources()) {
          if (coverImg) { coverState = "none"; loadCover(coverUrl || "./assets/mai_pack_cover.jpg"); }
          else if (coverState === "procedural") uploadProcedural();
          const c = cardEl(), b = bodyEl();
          if (mode === "rip" && b) { b.appendChild(canvas); b.classList.add("mode-3d"); }
          else if (c) { c.appendChild(canvas); c.classList.add("pack3d-live"); }
          syncSize();
          start();
        }
      } catch (e2) {
        console.warn("[SakuraPack3D] restore:", e2);
      }
    });

    card.appendChild(canvas);
    card.classList.add("pack3d-live");
    syncSize();
    start();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", autoInit);
  } else {
    autoInit();
  }
})();