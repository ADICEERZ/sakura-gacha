/* ============================================================
   樱落千缘 · P3 —— SakuraFX 独立 Canvas 2D 多范式粒子/特效引擎
   ------------------------------------------------------------
   设计定位：空灵治愈的樱花舞台。全屏顶层共享一块 Canvas，
   pointer-events:none，盖过撕包/剧场/翻牌所有叠层，落在 toast 之下。
   五范式：
     ① Petals   樱吹雪花瓣 —— 摇曳 + 3D 翻转(cos 压扁) + 空气阻力
     ② Sparks   琉璃星尘与碎片 —— 沿撕口迸发/破阶四散（点/星/三角碎片/拖尾）
     ③ Rings    扩散光环 —— 62%伪装升阶/撕包爆开/高阶翻牌，多重错峰+回声波
     ④ Ribbons  流光光带 —— 竖向扫过光带(sweep) + 贝塞尔引导光丝(arc)，为 P4 铺垫
     ⑤ Flyers   曲线飞行物 —— 二次贝塞尔弧线光球，拖尾星尘，抵达微爆 + 回调
   工程约束：
     · 零 GC —— 对象池 + 空闲栈，死粒子 swap-pop 原地回收，运行期无新分配
     · 空闲休眠 —— 活跃数归零即停 rAF 并清画布，任何触发自动唤醒
     · DPR ≤ 2，ResizeObserver + 防抖，prefers-reduced-motion 降级
     · 调色板自适应 CSS 主题变量（--accent/--accent-2），N~MR 六档可被
       --fx-N … --fx-MR / --fx-sakura / --fx-edge 覆盖
   引入：<script src="js/fx.js"></script>（静态服务器与 Pages 均免构建）
   ------------------------------------------------------------
   对外接口（window.SakuraFX，P4 可直接取用）：
     burst(x, y, tier, count?, spread?)      兼容旧 FX.burst 的组合迸发
     shockwave(x, y, tier)                   单环冲击（替代 DOM .shockwave-ring）
     petalBurst(x, y, tier, count, opts?)    樱瓣喷涌（径向，可加上偏）
     petalRain(tier, count, opts?)           樱吹雪（opts.centerX/width 控制落区）
     sparks(x, y, tier, count, opts?)        琉璃星尘（opts.angle/spread/speed/up）
     shards(x, y, tier, count, opts?)        琉璃碎片
     tearDust(x, y, tier, opts?)             拖拽撕口实时细尘+樱瓣（opts.speed/dir/progress 密度随进度增长）
     ring(x, y, opts?)                       单环（r0/r1/span/lw/color/delay/echo）
     ringStack(x, y, tier, count, gap, rScale)  错峰多重环
     ribbon(opts)                            {kind:'sweep'|'arc', ...}
     flyer(from, to, opts?)                  from/to 可为元素或 {x,y}；opts.tier/onArrive/arrive/bow/delay
     packBurst(x, y, tier, opts?)            撕断爆开·按阶级分层编排
     upgradeAura(x, y, tier)                 62%伪装升阶复合光环
     flipReveal(x, y, tier)                  翻牌揭示（环+迸发+UR/MR 流光）
     hook(fn)                                每帧回调 fn(dt, t)，返回 false 移除（P4 蓄力用）
     pointOf(elOrPoint)                      取元素中心坐标
     clear() / stats() / refreshPalette() / setQuality(q)
   可调参数：全部集中在下方 TUNE 与 PALETTES 两个常量区。
   ============================================================ */
(function () {
  "use strict";
  if (window.SakuraFX) return; // 防重复加载

  const TAU = Math.PI * 2;
  const rnd = Math.random;
  const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = t => t * t * (3 - 2 * t);

  /* ============================ 可调参数区 ============================ */
  const TUNE = {
    dprCap: 2,               // 设备像素比上限（移动端+iOS Safari 卡包 60fps 的关键）
    resizeDebounceMs: 120,   // resize 防抖
    dtMax: 0.05,             // 单帧时间步上限（切后台回来不跳帧）

    // 对象池硬上限（超出时回收最老一个，狂点抽卡也不爆内存）
    caps: {
      high: { fx: 780, petals: 240, rings: 14, ribbons: 5, flyers: 10 },
      low:  { fx: 400, petals: 140, rings: 9,  ribbons: 3, flyers: 6  }
    },

    // 数量缩放：桌面 / 移动低性能 / prefers-reduced-motion 静模式
    scale: { high: 1, low: 0.6, calm: 0.42 },

    ring: {
      span: 0.62,            // 单环寿命（秒）——与旧 DOM 环 .62s 对齐
      easePow: 3,            // 半径缓出指数
      decayPow: 1.7,         // 透明度衰减指数
      lw0: 5.5, lw1: 0.8,    // 线宽 起→终
      echo: 0.74,            // 内侧回声波半径比（0 关闭）
      defaultR: 175          // shockwave 默认终半径（对齐旧环 scale 14.5×12px）
    },

    petal: {
      gravity: [70, 135],    // 重力（轻、飘）
      drag: 0.55,            // 空气阻力
      swayAmp: [14, 34],     // 左右摇曳幅度 px/s
      swayFreq: [1.2, 2.6],  // 摇曳频率
      flipSpeed: [3.2, 8.5], // 3D 翻转角速度 rad/s
      size: [3.4, 7.2]       // 花瓣半径 px
    },

    fx: {
      gravity: 300,          // 星尘/碎片重力
      drag: 2.1,             // 空气阻力
      twinkle: 9             // 星尘闪烁频率
    },

    /* 撕口樱瓣密度表（下标 N R SR SSR UR MR）：
       每 tick 基础出现概率 × 撕裂进度增幅 × 拖拽速度 —— 低阶淡雾、SSR 起成阵、UR/MR 樱暴 */
    tear: {
      petalProb: [0, 0.10, 0.22, 0.42, 0.66, 0.88],
      petalMax:  [0, 1,    1,    2,    2,    3  ],
      growth: 0.9            // 进度增幅系数（0 全程恒定，越大末段越猛）
    },

    ribbon: {
      sweepThick: [0.05, 0.11], // 扫光带厚度（占屏高比）
      sweepSpan: 1.45,          // 扫光带寿命
      arcWidth: [4.5, 10],      // 引导光丝宽度
      arcSpan: 1.25,
      arcAmp: 26                // 光丝摆动幅度
    },

    flyer: {
      life: [0.85, 1.15],    // 飞行寿命
      bow: 0.22,             // 贝塞尔弯曲系数（相对起终点连线）
      size: [5, 8],
      trailEvery: 0.035,     // 拖尾星尘发射间隔
      arriveRing: 30         // 抵达微爆环终半径
    },

    /* 阶级编排表（N R SR SSR UR MR）——撕断爆开/升阶光环的规模分层：
       低阶克制，UR/MR 才出成片樱吹雪 + 复合光环 + 流光光带 */
    tierTable: {
      N:   { ring: 1, spark: 14,  shard: 0,  petal: 2,  rain: 0,  ribbon: 0, ringR: 0.42 },
      R:   { ring: 1, spark: 22,  shard: 2,  petal: 4,  rain: 0,  ribbon: 0, ringR: 0.50 },
      SR:  { ring: 2, spark: 38,  shard: 6,  petal: 9,  rain: 0,  ribbon: 0, ringR: 0.58 },
      SSR: { ring: 2, spark: 58,  shard: 11, petal: 16, rain: 0,  ribbon: 1, ringR: 0.68 },
      UR:  { ring: 3, spark: 86,  shard: 18, petal: 28, rain: 16, ribbon: 2, ringR: 0.80 },
      MR:  { ring: 4, spark: 112, shard: 24, petal: 42, rain: 26, ribbon: 3, ringR: 0.92 }
    }
  };

  /* ============================ 调色板区 ============================ */
  const TIERS = ["N", "R", "SR", "SSR", "UR", "MR"];

  // 六档内置色（可被 CSS 变量 --fx-N … --fx-MR 覆盖，逗号分隔）
  const TIER_FALLBACK = {
    N:   ["#e9e3f0", "#d8d0e4", "#f5f2f9"],
    R:   ["#8fd3f4", "#bde6ff", "#ffffff"],
    SR:  ["#c9a6ff", "#b18cff", "#e6d6ff", "#ffffff"],
    SSR: ["#ffd76e", "#ffc24d", "#fff3c9", "#ffffff"],
    UR:  ["#ff9ec9", "#ff6fae", "#d98cff", "#ffd76e", "#ffffff"],
    MR:  ["#ffd76e", "#ff8fb8", "#7fd4ff", "#c9a6ff", "#8ff0c9", "#ffffff"]
  };
  const SAKURA_FALLBACK = ["#ffd9e7", "#ffc6dc", "#ffa9cb", "#ffeaf3", "#fff3f8"];

  /* ============================ 运行时状态 ============================ */
  let canvas = null, ctx = null;
  let cssW = 1, cssH = 1, dpr = 1;
  let running = false, rafId = 0, last = 0, tSec = 0;
  let quality = "high";          // high | low
  let calm = false;              // prefers-reduced-motion
  let hooks = [];

  const fxP     = { arr: [], free: [], cap: 0 };   // ② 星尘/碎片/拖尾
  const petalP  = { arr: [], free: [], cap: 0 };   // ① 花瓣
  const ringP   = { arr: [], free: [], cap: 0 };   // ③ 光环
  const ribbonP = { arr: [], free: [], cap: 0 };   // ④ 流光光带
  const flyerP  = { arr: [], free: [], cap: 0 };   // ⑤ 曲线飞行物

  const pal = { tiers: {}, sakura: SAKURA_FALLBACK, edge: "#ffffff", accents: [] };

  /* ---------- 环境检测 ---------- */
  function detectQuality() {
    const coarse = window.matchMedia && matchMedia("(pointer: coarse)").matches;
    const weakCpu = (navigator.hardwareConcurrency || 8) <= 4;
    const uaMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
    quality = (coarse || weakCpu || uaMobile) ? "low" : "high";
  }
  function motionQuery() {
    return window.matchMedia ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  }
  function applyMotion() {
    const mq = motionQuery();
    calm = !!(mq && mq.matches);
  }
  function scaleN() {
    if (calm) return TUNE.scale.calm;
    return TUNE.scale[quality] || 1;
  }
  function tierIdx(t) {
    const i = TIERS.indexOf(t);
    return i < 0 ? 2 : i; // 未知阶级按 SR 处理（与旧引擎一致）
  }
  function table(tier) { return TUNE.tierTable[tier] || TUNE.tierTable.SR; }
  function tierCols(tier) { return pal.tiers[tierIdx(tier)] || TIER_FALLBACK.SR; }

  /* ---------- 调色板读取（CSS 主题变量自适应） ---------- */
  function cssList(name, fallback) {
    try {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name);
      if (!v) return fallback;
      const parts = v.split(",").map(s => s.trim()).filter(Boolean);
      return parts.length ? parts : fallback;
    } catch (_) { return fallback; }
  }
  function refreshPalette() {
    for (let i = 0; i < TIERS.length; i++) {
      pal.tiers[TIERS[i]] = cssList("--fx-" + TIERS[i], TIER_FALLBACK[TIERS[i]]);
    }
    pal.sakura = cssList("--fx-sakura", SAKURA_FALLBACK);
    pal.edge = cssList("--fx-edge", ["#ffffff"])[0];
    pal.accents = [
      cssList("--accent", ["#e85a90"])[0],
      cssList("--accent-2", ["#9b6bff"])[0]
    ];
  }

  /* ---------- hex → rgba（带缓存，光带渐变用，避免每帧造字符串） ---------- */
  const rgbCache = {};
  function rgbOf(hex) {
    let c = rgbCache[hex];
    if (!c) {
      const h = hex.replace("#", "");
      const n = parseInt(h.length === 3 ? h.replace(/./g, m => m + m) : h, 16);
      c = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
      rgbCache[hex] = c;
    }
    return c;
  }
  const rgbaCache = new Map();
  function rgba(hex, a) {
    const q = (a * 100) | 0;
    const key = hex + "|" + q;
    let s = rgbaCache.get(key);
    if (!s) {
      const c = rgbOf(hex);
      s = "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + (q / 100) + ")";
      if (rgbaCache.size > 800) rgbaCache.clear();
      rgbaCache.set(key, s);
    }
    return s;
  }

  /* ---------- 对象池：spawn 取空闲栈，死亡 swap-pop 回栈 ---------- */
  function poolSpawn(pool) {
    let o = pool.free.pop();
    if (!o) o = {};
    if (pool.arr.length >= pool.cap) {
      // 满员回收最老一个（O(1)：首元素换位到尾部弹出）
      const old = pool.arr[0];
      const tail = pool.arr.pop();
      if (pool.arr.length) pool.arr[0] = tail;
      pool.free.push(old);
    }
    pool.arr.push(o);
    return o;
  }
  function activeCount() {
    return fxP.arr.length + petalP.arr.length + ringP.arr.length +
           ribbonP.arr.length + flyerP.arr.length + hooks.length;
  }

  /* ---------- 画布与尺寸 ---------- */
  function ensureCanvas() {
    canvas = document.getElementById("fxCanvas");
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.id = "fxCanvas";
      canvas.setAttribute("aria-hidden", "true");
      canvas.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:140;";
      document.body.appendChild(canvas);
    }
    ctx = canvas.getContext("2d");
  }
  function sync() {
    cssW = window.innerWidth;
    cssH = window.innerHeight;
    dpr = Math.min(TUNE.dprCap, window.devicePixelRatio || 1);
    const bw = Math.round(cssW * dpr), bh = Math.round(cssH * dpr);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    canvas.style.width = cssW + "px";
    canvas.style.height = cssH + "px";
  }
  let resizePending = false;
  function onResize() {
    if (resizePending) return;
    resizePending = true;
    setTimeout(() => { resizePending = false; sync(); }, TUNE.resizeDebounceMs);
  }

  /* ---------- 休眠 / 唤醒 ---------- */
  function wake() {
    if (!running) {
      running = true;
      last = performance.now();
      rafId = requestAnimationFrame(frame);
    }
  }
  function sleep() {
    running = false;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  /* ============================================================
     ① Petals —— 樱吹雪花瓣：摇曳 + 3D 翻转 + 空气阻力
     ============================================================ */
  function spawnPetal(x, y, tier, opts) {
    opts = opts || {};
    const ti = tierIdx(tier);
    const o = poolSpawn(petalP);
    const G = TUNE.petal;
    o.x = x; o.y = y;
    o.vx = opts.vx !== undefined ? opts.vx : (rnd() - 0.5) * 90;
    o.vy = opts.vy !== undefined ? opts.vy : (rnd() - 0.5) * 60;
    o.g = lerp(G.gravity[0], G.gravity[1], rnd());
    o.swayA = lerp(G.swayAmp[0], G.swayAmp[1], rnd());
    o.swayF = lerp(G.swayFreq[0], G.swayFreq[1], rnd());
    o.ph = rnd() * TAU;
    o.flip = rnd() * TAU;
    o.flipV = lerp(G.flipSpeed[0], G.flipSpeed[1], rnd()) * (rnd() < 0.5 ? -1 : 1);
    o.rot = rnd() * TAU;
    o.vr = (rnd() - 0.5) * 3;
    o.size = lerp(G.size[0], G.size[1], rnd()) * (opts.sizeMul || 1);
    // 颜色：高阶掺主题强调色，平时樱花底色系
    if (rnd() < 0.22 && ti >= 3 && pal.accents.length) {
      o.color = pal.accents[(rnd() * pal.accents.length) | 0];
    } else if (ti >= 2 && rnd() < 0.45) {
      const c = tierCols(tier);
      o.color = c[(rnd() * c.length) | 0];
    } else {
      o.color = pal.sakura[(rnd() * pal.sakura.length) | 0];
    }
    o.alpha = 0.5 + rnd() * 0.4;
    o.age = -(opts.delay || 0);
    o.life = opts.life || (1.6 + rnd() * 1.3);
    return o;
  }

  function stepPetals(dt) {
    const arr = petalP.arr;
    for (let i = arr.length - 1; i >= 0; i--) {
      const p = arr[i];
      if (p.age < 0) { p.age += dt; continue; } // 延迟出生
      p.age += dt;
      const d = Math.exp(-TUNE.petal.drag * dt);
      p.vy = p.vy * d + p.g * dt;
      p.vx *= d;
      p.x += p.vx * dt + Math.sin(p.age * p.swayF + p.ph) * p.swayA * dt;
      p.y += p.vy * dt;
      p.flip += p.flipV * dt;
      p.rot += p.vr * dt;
      if (p.age >= p.life || p.y > cssH + 60 || p.x < -70 || p.x > cssW + 70) {
        const tail = arr.pop();
        if (i < arr.length) arr[i] = tail;
        petalP.free.push(p);
      }
    }
  }

  function drawPetals() {
    const arr = petalP.arr;
    for (let i = 0; i < arr.length; i++) {
      const p = arr[i];
      if (p.age < 0) continue;
      const a = p.alpha * Math.min(1, p.age * 5) * Math.min(1, (p.life - p.age) * 2.5);
      if (a <= 0.01) continue;
      const s = p.size;
      const sy = 0.18 + 0.82 * Math.abs(Math.cos(p.flip)); // 3D 翻转压扁
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.scale(1, sy);
      ctx.globalAlpha = a;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.moveTo(0, s);
      ctx.bezierCurveTo(s * 0.95, s * 0.4, s * 0.78, -s * 0.62, s * 0.3, -s);
      ctx.lineTo(0, -s * 0.55); // 樱瓣缺刻
      ctx.lineTo(-s * 0.3, -s);
      ctx.bezierCurveTo(-s * 0.78, -s * 0.62, -s * 0.95, s * 0.4, 0, s);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }

  /* ============================================================
     ② Sparks / Shards —— 琉璃星尘与碎片（点/星/碎片/拖尾四种形态）
     kind: 0 dot · 1 star(四芒) · 2 shard(三角玻璃) · 3 streak(拖尾光丝)
     ============================================================ */
  function spawnFx(x, y, tier, kind, opts) {
    opts = opts || {};
    const o = poolSpawn(fxP);
    const ang = opts.angle !== undefined ? opts.angle : rnd() * TAU;
    const sp = opts.speed !== undefined ? opts.speed : 60 + rnd() * 240;
    o.x = x; o.y = y;
    o.vx = Math.cos(ang) * sp;
    o.vy = Math.sin(ang) * sp;
    o.g = opts.g !== undefined ? opts.g : TUNE.fx.gravity * (0.5 + rnd() * 0.8);
    o.drag = opts.drag !== undefined ? opts.drag : TUNE.fx.drag;
    o.size = opts.size || (1.2 + rnd() * 2.4);
    o.kind = kind;
    const c = opts.color || tierCols(tier);
    o.color = c[(rnd() * c.length) | 0];
    o.alpha = opts.alpha || (0.55 + rnd() * 0.45);
    o.rot = rnd() * TAU;
    o.vr = (rnd() - 0.5) * 8;
    o.seed = rnd() * TAU;
    o.age = -(opts.delay || 0);
    o.life = opts.life || (0.7 + rnd() * 0.9);
    return o;
  }

  function stepFx(dt) {
    const arr = fxP.arr;
    for (let i = arr.length - 1; i >= 0; i--) {
      const p = arr[i];
      if (p.age < 0) { p.age += dt; continue; }
      p.age += dt;
      const d = Math.exp(-p.drag * dt);
      p.vx *= d;
      p.vy = p.vy * d + p.g * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.rot += p.vr * dt;
      if (p.age >= p.life) {
        const tail = arr.pop();
        if (i < arr.length) arr[i] = tail;
        fxP.free.push(p);
      }
    }
  }

  function drawFx() {
    const arr = fxP.arr;
    for (let i = 0; i < arr.length; i++) {
      const p = arr[i];
      if (p.age < 0) continue;
      const t = p.age / p.life;
      let a = p.alpha * (t < 0.12 ? t / 0.12 : Math.pow(1 - t, 1.25));
      if (p.kind === 1) a *= 0.72 + 0.28 * Math.sin(p.age * TUNE.fx.twinkle + p.seed); // 闪烁
      if (a <= 0.012) continue;
      ctx.globalAlpha = a;
      ctx.fillStyle = p.color;
      if (p.kind === 0) { // dot
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, TAU);
        ctx.fill();
      } else if (p.kind === 1) { // 四芒星尘
        const r = p.size * 2.4;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - r);
        ctx.quadraticCurveTo(p.x, p.y, p.x + r, p.y);
        ctx.quadraticCurveTo(p.x, p.y, p.x, p.y + r);
        ctx.quadraticCurveTo(p.x, p.y, p.x - r, p.y);
        ctx.quadraticCurveTo(p.x, p.y, p.x, p.y - r);
        ctx.fill();
      } else if (p.kind === 2) { // 三角玻璃碎片 + 高光边
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        const s = p.size;
        ctx.globalAlpha = a * 0.85;
        ctx.beginPath();
        ctx.moveTo(0, -s * 1.4);
        ctx.lineTo(s * 0.62, s * 0.5);
        ctx.lineTo(-s * 0.45, s * 0.85);
        ctx.closePath();
        ctx.fill();
        if (s > 2.2) {
          ctx.globalAlpha = a * 0.5;
          ctx.strokeStyle = pal.edge;
          ctx.lineWidth = 0.8;
          ctx.beginPath();
          ctx.moveTo(0, -s * 1.4);
          ctx.lineTo(s * 0.62, s * 0.5);
          ctx.stroke();
        }
        ctx.restore();
      } else { // streak 拖尾光丝（沿速度反方向 taper）
        ctx.strokeStyle = p.color;
        ctx.lineWidth = Math.max(0.6, p.size);
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - p.vx * 0.05, p.y - p.vy * 0.05);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  /* ============================================================
     ③ Rings —— 扩散光环（缓出半径 + 衰减透明度 + 回声波）
     ============================================================ */
  function ring(x, y, opts) {
    opts = opts || {};
    const R = TUNE.ring;
    const o = poolSpawn(ringP);
    o.x = x; o.y = y;
    o.r0 = opts.r0 !== undefined ? opts.r0 : 10;
    o.r1 = opts.r1 !== undefined ? opts.r1 : R.defaultR;
    o.span = opts.span || R.span;
    o.lw = opts.lw || R.lw0;
    o.color = opts.color || "#ffd76e";
    o.echo = opts.echo !== false;
    o.age = -(opts.delay || 0);
    wake();
    return o;
  }

  function stepRings(dt) {
    const arr = ringP.arr;
    for (let i = arr.length - 1; i >= 0; i--) {
      const r = arr[i];
      r.age += dt;
      if (r.age >= r.span) {
        const tail = arr.pop();
        if (i < arr.length) arr[i] = tail;
        ringP.free.push(r);
      }
    }
  }
  function drawRings() {
    const R = TUNE.ring;
    const arr = ringP.arr;
    for (let i = 0; i < arr.length; i++) {
      const r = arr[i];
      if (r.age < 0) continue;
      const p = r.age / r.span;
      const e = 1 - Math.pow(1 - p, R.easePow);
      const a = Math.pow(1 - p, R.decayPow) * 0.9;
      const rad = lerp(r.r0, r.r1, e);
      ctx.strokeStyle = r.color;
      ctx.globalAlpha = a;
      ctx.lineWidth = Math.max(R.lw1, r.lw * (1 - p * 0.85));
      ctx.beginPath();
      ctx.arc(r.x, r.y, rad, 0, TAU);
      ctx.stroke();
      if (r.echo && R.echo > 0) { // 内侧回声波
        ctx.globalAlpha = a * 0.45;
        ctx.lineWidth = Math.max(0.6, ctx.lineWidth * 0.55);
        ctx.beginPath();
        ctx.arc(r.x, r.y, rad * R.echo, 0, TAU);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  function ringStack(x, y, tier, count, gap, rScale) {
    const cols = tierCols(tier);
    const maxR = Math.min(cssW, cssH) * rScale;
    for (let i = 0; i < count; i++) {
      ring(x, y, {
        r1: maxR * (1 - i * 0.07),
        delay: i * gap,
        span: TUNE.ring.span * (1 + i * 0.09),
        color: cols[(i * 2) % cols.length]
      });
    }
  }

  /* ============================================================
     ④ Ribbons —— 流光光带：sweep 竖向扫光 / arc 贝塞尔引导光丝
     ============================================================ */
  function ribbon(opts) {
    opts = opts || {};
    const o = poolSpawn(ribbonP);
    const R = TUNE.ribbon;
    const ti = tierIdx(opts.tier || "SSR");
    const cols = tierCols(opts.tier || "SSR");
    o.age = -(opts.delay || 0);
    if (opts.kind === "arc") {
      o.kind = 1;
      const a = pointOf(opts.from), b = pointOf(opts.to);
      o.ax = a.x; o.ay = a.y; o.bx = b.x; o.by = b.y;
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      const bow = (opts.bow !== undefined ? opts.bow : Math.min(cssW, cssH) * 0.18);
      o.cx = (a.x + b.x) / 2 + (-dy / len) * bow;
      o.cy = (a.y + b.y) / 2 + (dx / len) * bow;
      o.width = lerp(R.arcWidth[0], R.arcWidth[1], rnd());
      o.amp = R.arcAmp * (0.7 + rnd() * 0.6);
      o.freq = 2 + rnd() * 2;
      o.speed = 2.2 + rnd() * 2;
      o.span = R.arcSpan * (0.9 + rnd() * 0.25);
      o.colors = cols;
      o.head = true;
    } else { // sweep：自下而上扫过全屏的波状光带
      o.kind = 0;
      const th = cssH * lerp(R.sweepThick[0], R.sweepThick[1], rnd());
      o.th = th;
      o.amp = 12 + rnd() * 22;
      o.phase = rnd() * TAU;
      o.speed = 1.6 + rnd() * 1.4;
      o.span = R.sweepSpan * (0.9 + rnd() * 0.3);
      o.dir = opts.dir || -1; // -1 向上扫
      o.colors = cols;
    }
    wake();
    return o;
  }

  function stepRibbons(dt) {
    const arr = ribbonP.arr;
    for (let i = arr.length - 1; i >= 0; i--) {
      const r = arr[i];
      r.age += dt;
      if (r.age >= r.span) {
        const tail = arr.pop();
        if (i < arr.length) arr[i] = tail;
        ribbonP.free.push(r);
      }
    }
  }

  function drawRibbons() {
    const arr = ribbonP.arr;
    for (let i = 0; i < arr.length; i++) {
      const r = arr[i];
      if (r.age < 0) continue;
      const u = clamp01(r.age / r.span);
      const env = Math.pow(Math.sin(Math.PI * u), 1.2); // 淡入淡出包络
      if (env <= 0.01) continue;
      const cols = r.colors;
      if (r.kind === 0) {
        // ---- sweep 扫光带 ----
        const lead = r.dir < 0
          ? lerp(cssH + r.amp * 2, -r.th - r.amp * 2, smooth(u))
          : lerp(-r.th - r.amp * 2, cssH + r.amp * 2, smooth(u));
        const grad = ctx.createLinearGradient(0, lead, 0, lead + r.th);
        for (let s = 0; s <= 4; s++) {
          const c = cols[(s * 2) % cols.length];
          grad.addColorStop(s / 4, rgba(c, s === 0 || s === 4 ? 0.9 : 0.65));
        }
        ctx.globalAlpha = env * 0.5;
        ctx.strokeStyle = grad;
        ctx.lineWidth = r.th * 0.5;
        ctx.lineCap = "round";
        ctx.beginPath();
        const step = 20;
        for (let x = -step; x <= cssW + step; x += step) {
          const y = lead + r.th * 0.5 +
            Math.sin(x * 0.006 + r.age * r.speed + r.phase) * r.amp +
            Math.sin(x * 0.0023 - r.age * r.speed * 0.7) * r.amp * 0.5;
          if (x === -step) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      } else {
        // ---- arc 引导光丝 ----
        const grad = ctx.createLinearGradient(r.ax, r.ay, r.bx, r.by);
        grad.addColorStop(0, rgba(cols[0], 0.1));
        grad.addColorStop(0.5, rgba(cols[(cols.length / 2) | 0] || cols[0], 0.9));
        grad.addColorStop(1, rgba(cols[cols.length - 1], 0.15));
        const N = 22;
        const dx = r.bx - r.ax, dy = r.by - r.ay;
        const len = Math.sqrt(dx * dx + dy * dy) || 1;
        const px = -dy / len, py = dx / len; // 法线方向
        ctx.strokeStyle = grad;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        for (let pass = 0; pass < 2; pass++) {
          ctx.globalAlpha = env * (pass === 0 ? 0.16 : 0.55);
          ctx.lineWidth = pass === 0 ? r.width * 2.6 : r.width;
          ctx.beginPath();
          for (let s = 0; s <= N; s++) {
            const t = s / N;
            const mt = 1 - t;
            let x = mt * mt * r.ax + 2 * mt * t * r.cx + t * t * r.bx;
            let y = mt * mt * r.ay + 2 * mt * t * r.cy + t * t * r.by;
            const off = Math.sin(t * r.freq * TAU + tSec * r.speed + r.phase) *
                        r.amp * Math.sin(Math.PI * t) * env;
            x += px * off; y += py * off;
            if (s === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
        // 行进头部光点
        if (r.head) {
          const t = smooth(u);
          const mt = 1 - t;
          const hx = mt * mt * r.ax + 2 * mt * t * r.cx + t * t * r.bx;
          const hy = mt * mt * r.ay + 2 * mt * t * r.cy + t * t * r.by;
          ctx.globalAlpha = env * 0.9;
          ctx.fillStyle = cols[0];
          ctx.beginPath();
          ctx.arc(hx, hy, r.width * 0.9, 0, TAU);
          ctx.fill();
        }
      }
    }
    ctx.globalAlpha = 1;
  }

  /* ============================================================
     ⑤ Flyers —— 贝塞尔弧线光球：拖尾星尘 + 抵达微爆 + 回调
     ============================================================ */
  function pointOf(t) {
    if (!t) return { x: cssW / 2, y: cssH * 0.4 };
    if (typeof t === "string") t = document.querySelector(t);
    if (t && t.nodeType === 1) {
      const r = t.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return { x: t.x || 0, y: t.y || 0 };
  }

  function flyer(from, to, opts) {
    opts = opts || {};
    const F = TUNE.flyer;
    const f = pointOf(from), t = pointOf(to);
    const o = poolSpawn(flyerP);
    o.sx = f.x; o.sy = f.y; o.tx = t.x; o.ty = t.y;
    const dx = t.x - f.x, dy = t.y - f.y;
    const bow = (opts.bow !== undefined ? opts.bow : F.bow) * (rnd() < 0.5 ? -1 : 1);
    o.cx = (f.x + t.x) / 2 + (-dy) * bow;
    o.cy = (f.y + t.y) / 2 + dx * bow;
    o.x = f.x; o.y = f.y;
    o.life = lerp(F.life[0], F.life[1], rnd());
    o.age = -(opts.delay || 0);
    o.size = lerp(F.size[0], F.size[1], rnd());
    const cols = tierCols(opts.tier || "SSR");
    o.color = opts.color || cols[(rnd() * cols.length) | 0];
    o.spin = rnd() * TAU;
    o.trailT = 0;
    o.onArrive = opts.onArrive || null;
    o.arrive = opts.arrive !== false;
    wake();
    return o;
  }

  function stepFlyers(dt) {
    const arr = flyerP.arr;
    const F = TUNE.flyer;
    for (let i = arr.length - 1; i >= 0; i--) {
      const o = arr[i];
      if (o.age < 0) { o.age += dt; continue; }
      o.age += dt;
      o.spin += dt * 4;
      const k = clamp01(o.age / o.life);
      const e = smooth(k);
      const mt = 1 - e;
      o.x = mt * mt * o.sx + 2 * mt * e * o.cx + e * e * o.tx;
      o.y = mt * mt * o.sy + 2 * mt * e * o.cy + e * e * o.ty;
      // 拖尾星尘
      o.trailT += dt;
      while (o.trailT >= F.trailEvery) {
        o.trailT -= F.trailEvery;
        const d = spawnFx(o.x, o.y, "SR", 0, {
          speed: 8 + rnd() * 26, g: 40, drag: 3,
          size: 0.8 + rnd() * 1.4, life: 0.35 + rnd() * 0.3, color: null
        });
        d.color = o.color;
      }
      if (k >= 1) {
        if (o.arrive) { // 抵达微爆
          ring(o.x, o.y, { r0: 3, r1: F.arriveRing, span: 0.42, lw: 2.6, echo: false, color: o.color });
          for (let s = 0; s < 6; s++) {
            spawnFx(o.x, o.y, "SR", s % 2 ? 1 : 0, {
              speed: 40 + rnd() * 90, g: 120, size: 1 + rnd() * 1.6,
              life: 0.4 + rnd() * 0.3, color: null
            }).color = o.color;
          }
        }
        if (o.onArrive) o.onArrive(o.x, o.y);
        const tail = arr.pop();
        if (i < arr.length) arr[i] = tail;
        flyerP.free.push(o);
      }
    }
  }

  function drawFlyers() {
    const arr = flyerP.arr;
    for (let i = 0; i < arr.length; i++) {
      const o = arr[i];
      if (o.age < 0) continue;
      const k = clamp01(o.age / o.life);
      const a = Math.min(1, k * 6) * Math.min(1, (1 - k) * 4 + 0.35);
      ctx.fillStyle = o.color;
      ctx.globalAlpha = a * 0.22; // 光晕
      ctx.beginPath();
      ctx.arc(o.x, o.y, o.size * 2.4, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = a;        // 核心
      ctx.beginPath();
      ctx.arc(o.x, o.y, o.size, 0, TAU);
      ctx.fill();
      // 旋转四芒闪
      ctx.save();
      ctx.translate(o.x, o.y);
      ctx.rotate(o.spin);
      ctx.globalAlpha = a * 0.6;
      ctx.fillStyle = "#ffffff";
      const r = o.size * 1.9;
      ctx.beginPath();
      ctx.moveTo(0, -r);
      ctx.quadraticCurveTo(0, 0, r, 0);
      ctx.quadraticCurveTo(0, 0, 0, r);
      ctx.quadraticCurveTo(0, 0, -r, 0);
      ctx.quadraticCurveTo(0, 0, 0, -r);
      ctx.fill();
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }

  /* ============================================================
     组合编排 —— 供接入层与 P4 调用
     ============================================================ */

  // 兼容旧 FX.burst(x,y,tier,count,spread)：spread 旧单位(≈px/帧)×52 → px/s
  function burst(x, y, tier, count, spread) {
    const ti = tierIdx(tier);
    const n = Math.max(4, Math.round((count || 28) * scaleN()));
    const base = (spread || 9) * 52;
    for (let i = 0; i < n; i++) {
      const r = rnd();
      const kind = r < 0.18 ? 1 : r < 0.62 ? 0 : ti >= 1 ? 2 : 0;
      const ang = rnd() * TAU;
      const up = -0.35; // 略向上偏
      spawnFx(
        x + Math.cos(ang) * rnd() * 6,
        y + Math.sin(ang) * rnd() * 6,
        tier, kind, {
          angle: ang + Math.sin(up) * 0.3,
          speed: base * (0.3 + rnd() * 0.95),
          life: 0.8 + rnd() * 0.9,
          size: 1.1 + rnd() * (kind === 2 ? 2.6 : 2.2)
        }
      );
    }
    if (ti >= 2) { // SR 以上掺少量樱瓣
      const pn = Math.round(n * 0.16);
      for (let i = 0; i < pn; i++) {
        const ang = rnd() * TAU;
        const sp = base * (0.25 + rnd() * 0.7);
        spawnPetal(x, y, tier, {
          vx: Math.cos(ang) * sp,
          vy: Math.sin(ang) * sp - base * 0.3,
          life: 1.5 + rnd() * 1.2
        });
      }
    }
    wake();
  }

  function shockwave(x, y, tier) {
    ring(x, y, { r0: 12, r1: TUNE.ring.defaultR, span: TUNE.ring.span, lw: 6, color: tierCols(tier)[0] });
    wake();
  }

  function petalBurst(x, y, tier, count, opts) {
    opts = opts || {};
    const ti = tierIdx(tier);
    const n = Math.round(count * scaleN());
    for (let i = 0; i < n; i++) {
      const ang = rnd() * TAU;
      const sp = (70 + rnd() * 200) * (0.7 + ti * 0.1);
      spawnPetal(x, y, tier, {
        vx: Math.cos(ang) * sp,
        vy: Math.sin(ang) * sp - (opts.up !== undefined ? opts.up : 90),
        life: 1.7 + rnd() * 1.4,
        delay: opts.delay ? rnd() * opts.delay : 0
      });
    }
    wake();
  }

  function petalRain(tier, count, opts) {
    opts = opts || {};
    const n = Math.round(count * scaleN());
    const cx = opts.centerX !== undefined ? opts.centerX : cssW / 2;
    const w = opts.width !== undefined ? opts.width : cssW * 0.9;
    for (let i = 0; i < n; i++) {
      spawnPetal(cx + (rnd() - 0.5) * w, -20 - rnd() * cssH * 0.25, tier, {
        vx: (rnd() - 0.5) * 70,
        vy: 90 + rnd() * 130,
        life: 3.2 + rnd() * 2.2,
        sizeMul: 0.85 + rnd() * 0.4
      });
    }
    wake();
  }

  function sparks(x, y, tier, count, opts) {
    opts = opts || {};
    const n = Math.round(count * scaleN());
    const spread = opts.spread !== undefined ? opts.spread : TAU;
    const baseAng = opts.angle !== undefined ? opts.angle : -Math.PI / 2;
    for (let i = 0; i < n; i++) {
      const ang = baseAng + (rnd() - 0.5) * spread;
      const sp = lerp(
        opts.speed ? opts.speed[0] : 40,
        opts.speed ? opts.speed[1] : 220, rnd());
      spawnFx(x + (rnd() - 0.5) * (opts.jitter || 8), y + (rnd() - 0.5) * (opts.jitter || 8),
        tier, rnd() < 0.3 ? 1 : 0, {
          angle: ang, speed: sp,
          g: opts.g !== undefined ? opts.g : TUNE.fx.gravity * 0.7,
          size: opts.size ? lerp(opts.size[0], opts.size[1], rnd()) : 1 + rnd() * 2,
          life: opts.life ? lerp(opts.life[0], opts.life[1], rnd()) : 0.6 + rnd() * 0.8
        });
    }
    wake();
  }

  function shards(x, y, tier, count, opts) {
    opts = opts || {};
    const n = Math.round(count * scaleN());
    for (let i = 0; i < n; i++) {
      const ang = rnd() * TAU;
      const sp = lerp(opts.speed ? opts.speed[0] : 90, opts.speed ? opts.speed[1] : 340, rnd());
      spawnFx(x, y, tier, 2, {
        angle: ang, speed: sp,
        size: 1.8 + rnd() * 2.8,
        life: 0.8 + rnd() * 0.9
      });
    }
    wake();
  }

  // 拖拽撕口实时细尘 + 樱瓣：密度 = 阶级基础 × 撕裂进度 × 拖拽速度（从淡到爆发）
  function tearDust(x, y, tier, opts) {
    opts = opts || {};
    const ti = tierIdx(tier);
    const speed = opts.speed || 1;
    const prog = Math.max(0, Math.min(1, opts.progress || 0));
    const n = Math.max(2, Math.round((3 + Math.min(7, speed * 2.2)) * scaleN()));
    const dir = opts.dir || 0;
    for (let i = 0; i < n; i++) {
      const ang = -Math.PI / 2 + (rnd() - 0.5) * 2.3 + dir * 0.4;
      spawnFx(x + (rnd() - 0.5) * 14, y + (rnd() - 0.5) * 10, tier, rnd() < 0.25 ? 1 : 0, {
        angle: ang,
        speed: 24 + rnd() * (40 + speed * 34),
        g: TUNE.fx.gravity * 0.55,
        drag: 2.8,
        size: 0.8 + rnd() * 1.5,
        life: 0.45 + rnd() * 0.55
      });
    }
    // 樱瓣密度：起手 ~10%，末段最高 ×(1-growth+growth×2.2)≈2.1 倍；阶级越高越常成阵
    const TT = TUNE.tear;
    const heat = TT.petalProb[ti] * (1 - TT.growth + prog * TT.growth * 2.2) * (0.7 + speed * 0.3) * scaleN();
    let k = 0;
    for (let i = 0; i < TT.petalMax[ti]; i++) if (rnd() < heat) k++;
    for (let i = 0; i < k; i++) {
      spawnPetal(x + (rnd() - 0.5) * 22, y + (rnd() - 0.5) * 12, tier, {
        vx: (rnd() - 0.5) * (70 + ti * 14) + dir * 34,
        vy: -(36 + rnd() * (66 + ti * 10)),
        life: 1.5 + rnd() * (0.9 + ti * 0.12),
        sizeMul: 0.68 + rnd() * 0.38 + ti * 0.03
      });
    }
    wake();
  }

  // 撕断爆开：按真实阶级分层（低阶克制，UR/MR 成片樱吹雪+复合光环+流光）
  function packBurst(x, y, tier, opts) {
    opts = opts || {};
    const T = table(tier);
    const ti = tierIdx(tier);
    ringStack(x, y, tier, T.ring, 0.16, T.ringR);
    sparks(x, y, tier, T.spark, { speed: [120, 380 + ti * 70], up: true, jitter: 14 });
    if (T.shard) shards(x, y, tier, T.shard, { speed: [100, 380] });
    petalBurst(x, y, tier, T.petal, { up: 140 });
    if (T.rain && !calm) petalRain(tier, T.rain, { centerX: x, width: cssW * 0.85 });
    for (let i = 0; i < T.ribbon && !calm; i++) {
      ribbon({ kind: "sweep", tier, delay: i * 0.17 });
    }
    if (ti >= 3 && !calm) { // 上升引导光丝
      ribbon({
        kind: "arc", tier,
        from: { x, y },
        to: { x: x + (rnd() - 0.5) * cssW * 0.4, y: y - cssH * 0.42 },
        delay: 0.1
      });
    }
    wake();
  }

  // 62% 伪装升阶瞬间：清透光环 + 琉璃碎片 + 樱瓣喷涌（与撕口漏光/裂响同步）
  function upgradeAura(x, y, tier) {
    const T = table(tier);
    const ti = tierIdx(tier);
    ringStack(x, y, tier, Math.max(2, T.ring), 0.14, T.ringR * 0.66);
    sparks(x, y, tier, Math.round(T.spark * 0.75), { speed: [90, 360], jitter: 12 });
    if (T.shard) shards(x, y, tier, Math.round(T.shard * 0.85), { speed: [80, 320] });
    petalBurst(x, y, tier, Math.round(T.petal * 0.9), { up: 190 }); // 喷涌向上
    if (ti >= 3 && !calm) {
      ribbon({ kind: "arc", tier, from: { x, y }, to: { x, y: y - cssH * 0.4 }, delay: 0.06 });
    }
    if (ti >= 4 && !calm) petalRain(tier, 10, { centerX: x, width: cssW * 0.5 });
    wake();
  }

  // 翻牌揭示：清透环 + 迸发，UR/MR 追加流光引导
  function flipReveal(x, y, tier) {
    const ti = tierIdx(tier);
    ringStack(x, y, tier, ti >= 4 ? 2 : 1, 0.14, 0.46);
    burst(x, y, tier, 18 + ti * 8, 8);
    if (ti >= 3) petalBurst(x, y, tier, ti >= 4 ? 10 : 5, { up: 120 });
    if (ti >= 4 && !calm) {
      ribbon({ kind: "arc", tier, from: { x, y }, to: { x, y: y - cssH * 0.34 } });
    }
    wake();
  }

  /* ---------- 每帧钩子（P4 蓄力/持续光效） ---------- */
  function stepHooks(dt) {
    for (let i = hooks.length - 1; i >= 0; i--) {
      let alive = true;
      try { alive = hooks[i](dt, tSec) !== false; } catch (_) { alive = false; }
      if (!alive) {
        const tail = hooks.pop();
        if (i < hooks.length) hooks[i] = tail;
      }
    }
  }

  /* ---------- 主循环 ---------- */
  function frame(now) {
    rafId = 0;
    let dt = (now - last) / 1000;
    last = now;
    if (dt > TUNE.dtMax) dt = TUNE.dtMax;
    if (dt < 0) dt = 0;
    tSec = now / 1000;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    stepRibbons(dt); drawRibbons();
    stepRings(dt);   drawRings();
    stepPetals(dt);  drawPetals();
    stepFx(dt);      drawFx();
    stepFlyers(dt);  drawFlyers();
    stepHooks(dt);

    if (activeCount() > 0) {
      rafId = requestAnimationFrame(frame);
    } else {
      sleep(); // 空闲休眠：停 rAF + 清画布
    }
  }

  /* ---------- 初始化 ---------- */
  function clear() {
    const pools = [fxP, petalP, ringP, ribbonP, flyerP];
    for (const pool of pools) {
      for (const o of pool.arr) pool.free.push(o);
      pool.arr.length = 0;
    }
    if (ctx) sleep();
  }

  function setQuality(q) {
    if (q !== "high" && q !== "low") return;
    quality = q;
    const c = TUNE.caps[quality];
    fxP.cap = c.fx; petalP.cap = c.petals; ringP.cap = c.rings;
    ribbonP.cap = c.ribbons; flyerP.cap = c.flyers;
  }

  function init() {
    detectQuality();
    applyMotion();
    const mq = motionQuery();
    if (mq && mq.addEventListener) mq.addEventListener("change", applyMotion);
    setQuality(quality);
    refreshPalette();
    ensureCanvas();
    sync();
    // 主题切换（body[data-theme]）→ 重读强调色
    if (window.MutationObserver) {
      new MutationObserver(refreshPalette)
        .observe(document.body, { attributes: true, attributeFilter: ["data-theme"] });
    }
    // 尺寸：ResizeObserver 优先，window resize 兜底
    if (window.ResizeObserver) {
      new ResizeObserver(onResize).observe(document.documentElement);
    }
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    // 切回前台：重置时间基（dt 钳制兜底）
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && running) last = performance.now();
    });
  }

  init();

  window.SakuraFX = {
    version: "3.0.0",
    // 兼容旧接口
    burst, shockwave,
    // 五范式原语
    petalBurst, petalRain, sparks, shards, tearDust,
    ring, ringStack, ribbon, flyer,
    // 组合编排
    packBurst, upgradeAura, flipReveal,
    // 工具
    hook: fn => { if (typeof fn === "function") { hooks.push(fn); wake(); } },
    pointOf,
    clear, stats, refreshPalette, setQuality,
    get _state() { return { running, quality, calm, dpr, cssW, cssH }; }
  };

  function stats() {
    return {
      fx: fxP.arr.length, petals: petalP.arr.length, rings: ringP.arr.length,
      ribbons: ribbonP.arr.length, flyers: flyerP.arr.length, hooks: hooks.length,
      caps: { fx: fxP.cap, petals: petalP.cap, rings: ringP.cap, ribbons: ribbonP.cap, flyers: flyerP.cap },
      dpr, quality, calm, sleeping: !running, version: "3.0.0"
    };
  }
})();