/* ============================================================
   樱落千缘 · P2 —— WebAudio 空灵治愈樱花风音频引擎（SakuraAudio）
   ------------------------------------------------------------
   独立 IIFE，无构建、无依赖：本地静态服务器与 GitHub Pages 直接运行。
   index.html 只做最小接入：<script src="js/audio.js"></script>
   + 一个薄 SFX 代理层（静音开关仍由 state.soundEnabled 控制）。

   设计定位：空灵治愈的日系樱花风（新海诚配乐 / 轻空灵和风幻想）。
   清透、温润、有留白——高级感来自层次与空间，不是音量。
   （史诗版备份：js/audio.epic-backup.js）

   ── 乐理骨架 ──────────────────────────────────────────────
   D 大调：清澈明亮，大七/大九和弦（Maj7 / Maj9）铺展梦幻情绪。
   剧场乐句进行：Bm(vi) → G(IV) → A(V) 轻推 → D(I) 舒展落定。
   稀有度 TIER：N/R/SR/SSR/UR/MR → 音高抬升 + 泛音光泽 + 和弦丰富度。

   ── 合成基元 ──────────────────────────────────────────────
   harp()      水晶竖琴/轻拨弦：正弦基频+柔和泛音，清亮拨弦包络
   chime()     风铃/钢片琴：轻 FM 钟声（微弱泛音比 2.76），星尘点缀
   bowl()      空灵钵音：双正弦微拍频 + 长衰减，仪式定调
   pad()       温润气声铺底：双三角波轻失谐 + 正弦芯，慢起音托空间
   brass()     柔和和弦群（原铜管位）：三角+正弦，共享低通缓开
   silk/hiss() 丝绸/和纸噪声：窄带轻滤波，取代金属炸裂噪声
   grain()     和纸细颗粒：更细更轻的撕纸碎响
   subDrop()   温润低音托底：圆润正弦轻滑，绝不胸口猛砸
   bassNote()  柔和低音根音托底
   impact()    软绽放：温润 sub swell + 丝绸气声 + 轻 Ducking
   riser()     空气感爬升：柔和带通 swell（无尖锐上扫）
   sparkle()   风铃星尘（chime 散布）
   strum()     竖琴扫弦琶音

   ── 主总线与混音保护 ──────────────────────────────────────
   voice → out(pan/wet) → duck 总线 → 软削波 WaveShaper(tanh)
          → 胶水压缩 → 限制器 → master → 顶部低切 → destination
   卷积混响独立发送（程序生成 3.8s 樱庭大厅 IR，send 端 420Hz 高切去浑浊）
   最大并发声部限制（装饰声部超限让路）
   Ducking：撕断/升阶/落定 触发时总线轻让路（深度收敛）

   ── 边界处理 ──────────────────────────────────────────────
   iOS Safari：首次 pointerdown/touchstart/keydown 手势解锁 + resume()
   visibilitychange/pagehide：切后台挂起（乐句计时器一并收起），
   切回前台平滑恢复，防止积压定时音效炸响

   ── 可调参数 ──────────────────────────────────────────────
   见下方 CFG：master 主音量 / subWeight 低音托底力度 / reverbMix 混响
   空间感 / grainDensity 撕拉颗粒密度 / epicTempo UR 乐句节奏 等。
   ============================================================ */
(function () {
  "use strict";

  /* ==================== 可调参数（调音台） ==================== */
  const CFG = {
    master: 0.78,          // 主音量（留足动态余量，整体收敛；P2.5a 微抬 +0.7dB）
    subWeight: 0.85,       // 温润低音托底力度（只轻托根音，不砸胸口）
    reverbMix: 0.36,       // 混响空间感（微风樱庭厅堂，send 0~0.6）
    reverbSize: 3.8,       // 混响厅堂长度（秒，尾音拉长）
    grainDensity: 1.0,     // 撕拉颗粒密度（ripTick 每次的和纸颗粒数倍率）
    epicTempo: 1.0,        // UR/MR 乐句节奏（>1 更快，<1 更舒缓）
    maxVoices: 96,         // 最大并发声部数（超限先挤掉装饰声部）
    duckDepth: 0.32,       // Ducking 基础深度（大时刻总线轻让路）
    clickVol: 1.0,         // 点击类音效强度
  };

  /* ==================== 乐理 ==================== */
  const hz = m => 440 * Math.pow(2, (m - 69) / 12);

  // D 大调治愈和弦库（midi，Maj7/Maj9 Voicing）：
  // bass 低音根音 / pad 气声和弦声部 / top 高音冠（风铃星尘区）
  const CH = {
    D:  { bass: 38, pad: [50, 57, 62, 66, 69, 76], top: [78, 81, 85, 88] }, // I  Dmaj9 舒展落定
    G:  { bass: 43, pad: [55, 59, 62, 66, 69, 74], top: [79, 83, 86, 90] }, // IV Gmaj9 温柔推进
    A:  { bass: 45, pad: [57, 61, 64, 67, 71, 76], top: [73, 76, 80, 83] }, // V  A9   轻暖悬停
    Bm: { bass: 35, pad: [54, 59, 62, 66, 69, 73], top: [74, 78, 81, 85] }, // vi Bm9 静谧开幕
  };

  // D 大调五声音阶（半音偏移）：连击/爬升/点缀的取材库
  const PENTA = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24];

  const TIERS = ["N", "R", "SR", "SSR", "UR", "MR"];
  const tierIdx = r => { const i = TIERS.indexOf(r); return i < 0 ? 0 : i; };
  // 稀有度 → 半音抬升（N→MR 最多上五度，泛音光泽逐级加码）
  const TIER_SHIFT = [0, 0, 2, 3, 5, 7];
  const shiftOf = r => TIER_SHIFT[tierIdx(r)];

  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const rnd = (a, b) => a + Math.random() * (b - a);

  /* ==================== 引擎状态 ==================== */
  let ctx = null, b = null, noiseBuf = null;
  let vEnds = [];                 // 活跃声部结束时间（升序）
  let phrase = null;              // UR/MR 乐句状态 { bus, timer, end, consumed, landed }
  let lastTheaterReveal = -99;    // 剧场揭幕时刻（flip 去重：避免和落定互盖）

  /* ==================== 上下文与总线 ==================== */
  function softClipCurve() {
    // tanh 软削波：0.55 以下线性，之上渐压（工程保护，治愈版保留）
    const n = 2048, curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      const a = Math.abs(x), s = x < 0 ? -1 : 1;
      curve[i] = s * (a < 0.55 ? a : 0.55 + 0.45 * Math.tanh((a - 0.55) / 0.45));
    }
    return curve;
  }

  function makeHallIR(seconds) {
    // 程序生成"微风樱庭"大厅脉冲响应：长尾指数衰减 + 24ms 预延迟 + 立体声去相关
    // 阻尼偏亮但不刺（高频随衰减柔化，避开 3~6k 金属感）
    const rate = ctx.sampleRate, len = Math.floor(rate * seconds);
    const pre = Math.floor(rate * 0.024);
    const ir = ctx.createBuffer(2, len, rate);
    for (let c = 0; c < 2; c++) {
      const d = ir.getChannelData(c);
      let lp = 0;
      for (let i = pre; i < len; i++) {
        const k = i - pre;
        const raw = Math.random() * 2 - 1;
        lp += (raw - lp) * 0.4;                        // 简易阻尼：尾音渐暖
        const env = Math.exp(-3.9 * k / (rate * seconds)) * (k < 96 ? k / 96 : 1);
        d[i] = lp * env * 0.85;
      }
    }
    return ir;
  }

  function ensure() {
    if (ctx) {
      if (ctx.state === "suspended") { try { ctx.resume(); } catch (e) {} }
      return ctx;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { ctx = new AC({ latencyHint: "interactive" }); } catch (e) { ctx = new AC(); }

    // ---- 主总线：duck → 软削波 → 胶水压缩 → 限制器 → master → 低切 → 出口 ----
    const duck = ctx.createGain(); duck.gain.value = 1;
    const clip = ctx.createWaveShaper();
    clip.curve = softClipCurve(); clip.oversample = "2x";
    const glue = ctx.createDynamicsCompressor();       // 温柔胶合：阈值高、比例低
    glue.threshold.value = -12; glue.knee.value = 10; glue.ratio.value = 2.2;
    glue.attack.value = 0.008; glue.release.value = 0.25;
    const limit = ctx.createDynamicsCompressor();      // 安全网
    limit.threshold.value = -4; limit.knee.value = 0; limit.ratio.value = 12;
    limit.attack.value = 0.002; limit.release.value = 0.15;
    const master = ctx.createGain(); master.gain.value = CFG.master;
    const lowcut = ctx.createBiquadFilter();
    lowcut.type = "lowpass"; lowcut.frequency.value = 14500; // 顶端空气感保留、去毛刺
    const subCut = ctx.createBiquadFilter();                 // 27Hz 以下泥沙保护
    subCut.type = "highpass"; subCut.frequency.value = 27; subCut.Q.value = 0.7;

    duck.connect(clip); clip.connect(glue); glue.connect(limit);
    limit.connect(master); master.connect(subCut); subCut.connect(lowcut);
    lowcut.connect(ctx.destination);

    // ---- 独立大空间混响发送（420Hz 高切去中低频浑浊）----
    const verbIn = ctx.createBiquadFilter();
    verbIn.type = "highpass"; verbIn.frequency.value = 420; verbIn.Q.value = 0.7;
    const room = ctx.createConvolver(); room.buffer = makeHallIR(CFG.reverbSize);
    const verbOut = ctx.createGain(); verbOut.gain.value = CFG.reverbMix;
    verbIn.connect(room); room.connect(verbOut); verbOut.connect(duck);

    // ---- 共享噪声源 ----
    const nLen = Math.floor(ctx.sampleRate * 2);
    noiseBuf = ctx.createBuffer(1, nLen, ctx.sampleRate);
    const nd = noiseBuf.getChannelData(0);
    for (let i = 0; i < nLen; i++) nd[i] = Math.random() * 2 - 1;

    b = { duck, clip, glue, limit, master, verbIn, verbOut, dry: duck };
    return ctx;
  }

  const now = () => (ctx ? ctx.currentTime + 0.008 : 0);

  /* ==================== 声部管理 ==================== */
  function slot(end, essential) {
    const t = ctx.currentTime;
    while (vEnds.length && vEnds[0] <= t) vEnds.shift();
    if (vEnds.length >= CFG.maxVoices && !essential) return false;
    vEnds.push(end);
    // 小数组，插入序即可（近似升序足够剪枝）
    if (vEnds.length > 2 && vEnds[vEnds.length - 1] < vEnds[vEnds.length - 2]) vEnds.sort((x, y) => x - y);
    return true;
  }

  /* ==================== 输出路由 ==================== */
  // wet: 混响发送量(0~1)；pan: -1~1；bus: 乐句专用总线（hush 用）
  function out(wet, pan, bus) {
    const g = ctx.createGain();
    let tail = g;
    if (pan && ctx.createStereoPanner) {
      const p = ctx.createStereoPanner();
      p.pan.value = clamp(pan, -1, 1);
      g.connect(p); tail = p;
    }
    tail.connect(bus || b.dry);
    if (wet > 0 && !bus) {
      const s = ctx.createGain();
      s.gain.value = wet * CFG.reverbMix;
      tail.connect(s); s.connect(b.verbIn);
    }
    return g;
  }

  function phraseBus() {
    // 乐句（intro/build）专用总线：统一 hush 让路给落定段
    const g = ctx.createGain(); g.gain.value = 1;
    g.connect(b.dry);
    const s = ctx.createGain(); s.gain.value = 0.6 * CFG.reverbMix;
    g.connect(s); s.connect(b.verbIn);
    return g;
  }

  /* ==================== 噪声源 ==================== */
  function noise(t, dur, dest, offset) {
    const s = ctx.createBufferSource();
    s.buffer = noiseBuf; s.loop = true;
    s.connect(dest);
    const off = offset !== undefined ? offset : Math.random() * Math.max(0.01, noiseBuf.duration - dur - 0.1);
    s.start(t, off);
    s.stop(t + dur + 0.06);
    return s;
  }

  /* ==================== 合成基元 ==================== */

  // ---- 水晶竖琴 / 轻拨弦（Koto）：正弦基频 + 柔和二泛 + 微弱三角芯 ----
  // 清亮干净的拨弦包络：4ms 起音、指数衰减、4.5kHz 低通兜底（去 3~6k 刺）
  function harp(note, t, o) {
    o = o || {};
    const decay = o.decay !== undefined ? o.decay : 1.0;
    const vol = o.vol !== undefined ? o.vol : 0.048;
    const wet = o.wet !== undefined ? o.wet : 0.5;
    const end = t + decay + 0.25;
    if (!slot(end, !!o.essential)) return;
    const f = hz(note);
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass"; lp.frequency.value = 4500; lp.Q.value = 0.5;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    lp.connect(g); g.connect(out(wet, o.pan || 0, o.bus));

    const o1 = ctx.createOscillator(); o1.type = "sine"; o1.frequency.value = f;
    o1.connect(lp);
    const o2 = ctx.createOscillator(); o2.type = "sine"; o2.frequency.value = f * 2.003;
    const g2 = ctx.createGain();
    g2.gain.setValueAtTime(0.3, t);                    // 泛音更快熄灭 → 水晶感
    g2.gain.exponentialRampToValueAtTime(0.0001, t + decay * 0.42);
    o2.connect(g2); g2.connect(lp);
    const o3 = ctx.createOscillator(); o3.type = "triangle"; o3.frequency.value = f; o3.detune.value = 3;
    const g3 = ctx.createGain(); g3.gain.value = 0.2;
    o3.connect(g3); g3.connect(lp);
    for (const osc of [o1, o2, o3]) { osc.start(t); osc.stop(end); }
  }

  // ---- 风铃 / 钢片琴（Celesta）：轻 FM 钟声 ----
  // 调制比 2.76（钟类非整数比），调制指数随衰减收敛 → 微弱泛音、清透不炸
  function chime(note, t, o) {
    o = o || {};
    const decay = o.decay !== undefined ? o.decay : 2.0;
    const vol = o.vol !== undefined ? o.vol : 0.03;
    const ratio = o.ratio !== undefined ? o.ratio : 2.76;
    const idx = o.index !== undefined ? o.index : 1.6;
    const wet = o.wet !== undefined ? o.wet : 0.6;
    const end = t + decay + 0.3;
    if (!slot(end, !!o.essential)) return;
    const f = hz(note + (o.transpose || 0));
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass"; lp.frequency.value = 6200; lp.Q.value = 0.5;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    lp.connect(g); g.connect(out(wet, o.pan || 0, o.bus));

    const car = ctx.createOscillator(); car.type = "sine";
    car.frequency.value = f * rnd(0.998, 1.002);       // 微风般微失谐
    const mod = ctx.createOscillator(); mod.type = "sine"; mod.frequency.value = f * ratio;
    const mg = ctx.createGain();
    mg.gain.setValueAtTime(f * idx, t);
    mg.gain.exponentialRampToValueAtTime(Math.max(1, f * idx * 0.04), t + decay * 0.4);
    mod.connect(mg); mg.connect(car.frequency);
    car.connect(lp);
    car.start(t); car.stop(end); mod.start(t); mod.stop(end);
  }

  // ---- 空灵钵音：双正弦微拍频 + 高次弱泛音 + 极轻击弦瞬态 ----
  // 仪式 Intro 定调用的"一声清澈回响"
  function bowl(t, note, dur, o) {
    o = o || {};
    const vol = o.vol !== undefined ? o.vol : 0.04;
    const wet = o.wet !== undefined ? o.wet : 0.65;
    const end = t + dur + 0.35;
    if (!slot(end, !!o.essential)) return;
    const f = hz(note);
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass"; lp.frequency.value = 5200; lp.Q.value = 0.5;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.07);     // 温润起音（非敲击）
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    lp.connect(g); g.connect(out(wet, o.pan || 0, o.bus));

    const o1 = ctx.createOscillator(); o1.type = "sine"; o1.frequency.value = f;
    const o2 = ctx.createOscillator(); o2.type = "sine"; o2.frequency.value = f * 1.0045; // 拍频微光
    const g2 = ctx.createGain(); g2.gain.value = 0.7;
    const o3 = ctx.createOscillator(); o3.type = "sine"; o3.frequency.value = f * 2.68;
    const g3 = ctx.createGain();
    g3.gain.setValueAtTime(0.16, t);
    g3.gain.exponentialRampToValueAtTime(0.0001, t + dur * 0.35);
    o1.connect(lp); o2.connect(g2); g2.connect(lp); o3.connect(g3); g3.connect(lp);
    for (const osc of [o1, o2, o3]) { osc.start(t); osc.stop(end); }
    // 极轻的钵沿击触（和纸质感，非金属敲）
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass"; bp.frequency.value = 1900; bp.Q.value = 5;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vol * 0.35, t);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.035);
    bp.connect(ng); ng.connect(out(wet * 0.5, o.pan || 0, o.bus));
    noise(t, 0.04, bp);
  }

  // ---- 温润气声铺底（Airy Warm Pad）：双三角波轻失谐 + 正弦芯 ----
  // 慢起音托住空间感；2.9kHz 低通兜底，低音量、宽声像
  function pad(notes, t, dur, o) {
    o = o || {};
    const vol = o.vol !== undefined ? o.vol : 0.026;
    const cut0 = o.cut0 !== undefined ? o.cut0 : 420;
    const cut1 = o.cut1 !== undefined ? o.cut1 : 2900;
    const wet = o.wet !== undefined ? o.wet : 0.55;
    const att = o.attack !== undefined ? o.attack : Math.min(0.55, dur * 0.4);
    const rel = o.release !== undefined ? o.release : dur * 0.45;
    const spread = o.spread !== undefined ? o.spread : 0.75;
    const det = o.detune !== undefined ? o.detune : 5;   // 轻失谐（非 supersaw 大失谐）
    const bus = o.bus, tr = o.transpose || 0;
    const end = t + dur + rel + 0.25;
    if (!slot(end, !!o.essential)) return;

    const n = notes.length;
    for (let i = 0; i < n; i++) {
      const f = hz(notes[i] + tr);
      const filt = ctx.createBiquadFilter();
      filt.type = "lowpass"; filt.Q.value = 0.6;
      filt.frequency.setValueAtTime(cut0, t);
      filt.frequency.exponentialRampToValueAtTime(Math.min(4200, Math.max(120, cut1)), t + dur * 0.8);

      const g = ctx.createGain();
      const pk = vol * rnd(0.85, 1.1);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(pk, t + att + i * 0.012);   // 樱花聚拢般的层叠起音
      g.gain.setValueAtTime(pk, t + Math.max(att + 0.01, dur * 0.82));
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur + rel);
      filt.connect(g);
      g.connect(out(wet, n > 1 ? ((i / (n - 1)) - 0.5) * 2 * spread : 0, bus));

      for (let d = -1; d <= 1; d += 2) {
        const osc = ctx.createOscillator();
        osc.type = "triangle"; osc.frequency.value = f; osc.detune.value = d * det;
        osc.connect(filt); osc.start(t); osc.stop(end);
      }
      const sine = ctx.createOscillator();                 // 正弦芯增加温润度
      sine.type = "sine"; sine.frequency.value = f;
      const sg0 = ctx.createGain(); sg0.gain.value = 0.55;
      sine.connect(sg0); sg0.connect(filt);
      sine.start(t); sine.stop(end);
      if (o.sub !== false && i === 0) {                    // 根音低八度轻托
        const sub = ctx.createOscillator();
        sub.type = "sine"; sub.frequency.value = f / 2;
        const sg = ctx.createGain(); sg.gain.value = 0.35;
        sub.connect(sg); sg.connect(filt);
        sub.start(t); sub.stop(end);
      }
    }
  }

  // ---- 柔和和弦群（原 brass 位，API 名保留）：三角+正弦，共享低通缓开 ----
  // 无锯齿、无重锤 sub，温润的"软铜管"和声层
  function brass(notes, t, dur, o) {
    o = o || {};
    const vol = o.vol !== undefined ? o.vol : 0.04;
    const cut0 = o.cut0 !== undefined ? o.cut0 : 700;
    const cut1 = o.cut1 !== undefined ? o.cut1 : 3400;
    const wet = o.wet !== undefined ? o.wet : 0.42;
    const att = o.attack !== undefined ? o.attack : 0.05;
    const rel = o.release !== undefined ? o.release : 0.32;
    const det = o.detune !== undefined ? o.detune : 4;
    const tr = o.transpose || 0;
    const withSub = o.sub !== false;
    const spread = o.spread !== undefined ? o.spread : 0.55;
    const bus = o.bus;
    const end = t + dur + rel + 0.2;
    if (!slot(end, !!o.essential)) return;

    const n = notes.length;
    for (let i = 0; i < n; i++) {
      const f = hz(notes[i] + tr);
      const filt = ctx.createBiquadFilter();
      filt.type = "lowpass"; filt.Q.value = o.q !== undefined ? o.q : 0.7;
      filt.frequency.setValueAtTime(cut0, t);
      filt.frequency.exponentialRampToValueAtTime(Math.min(4600, Math.max(80, cut1)), t + dur * 0.75);

      const g = ctx.createGain();
      const pk = vol * rnd(0.85, 1.12);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(pk, t + att + i * 0.006);
      g.gain.setValueAtTime(pk, t + Math.max(att + 0.01, dur * 0.8));
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur + rel);
      filt.connect(g);
      g.connect(out(wet, n > 1 ? ((i / (n - 1)) - 0.5) * 2 * spread : 0, bus));

      for (let d = -1; d <= 1; d += 2) {
        const osc = ctx.createOscillator();
        osc.type = "triangle"; osc.frequency.value = f; osc.detune.value = d * det;
        osc.connect(filt); osc.start(t); osc.stop(end);
      }
      const sine = ctx.createOscillator();                 // 正弦芯（圆润度）
      sine.type = "sine"; sine.frequency.value = f;
      const sg0 = ctx.createGain(); sg0.gain.value = 0.45;
      sine.connect(sg0); sg0.connect(filt);
      sine.start(t); sine.stop(end);
      if (withSub && i === 0) {                            // 根音下八度轻托（可选）
        const sub = ctx.createOscillator();
        sub.type = "sine"; sub.frequency.value = f / 2;
        const sg = ctx.createGain(); sg.gain.value = 0.4;
        sub.connect(sg); sg.connect(filt);
        sub.start(t); sub.stop(end);
      }
    }
  }

  // ---- 温润低音托底（Soft Warm Sub，API 名 subDrop 保留）----
  // 圆润正弦轻滑 + 慢起音，只托和声根音，绝不胸口猛砸；无打击噪声
  function subDrop(t, f0, f1, dur, vol) {
    const end = t + dur + 0.2;
    if (!slot(end, true)) return;
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(Math.max(24, f0), t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur * 0.7);
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass"; lp.frequency.value = 300; lp.Q.value = 0.5;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.05);         // 柔和起音
    g.gain.setValueAtTime(vol, t + dur * 0.55);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(lp); lp.connect(g); g.connect(b.dry);      // 直入总线，不进混响
    osc.start(t); osc.stop(end);
  }

  // ---- 软绽放（原 impact 位，API 名保留）：sub swell + 丝绸气声 + 轻 Ducking ----
  function impact(t, tier, scale) {
    scale = scale !== undefined ? scale : 1;
    const idx = typeof tier === "number" ? tier : tierIdx(tier);
    const w = CFG.subWeight * scale;
    subDrop(t, 82 + idx * 6, 50, 0.7 + idx * 0.06, 0.2 * w);   // 温润托举，非重锤
    hiss(t, 0.5, {                                             // 丝绸气声绽放（柔降）
      type: "bandpass", f0: 1500, f1: 420, q: 0.8,
      attack: 0.025, vol: 0.045 * scale, wet: 0.45,
    });
    duckBus(t, CFG.duckDepth * clamp(scale, 0.5, 1.1) * 0.85, 0.55 + idx * 0.05);
  }

  // ---- 空气感爬升：柔和带通 swell（无尖锐上扫噪声）----
  function riser(t, dur, o) {
    o = o || {};
    const vol = o.vol !== undefined ? o.vol : 0.045;
    const f1 = o.f1 !== undefined ? o.f1 : 4600;
    const end = t + dur + 0.12;
    if (!slot(end, false)) return;
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass"; bp.Q.value = o.q !== undefined ? o.q : 0.9;
    bp.frequency.setValueAtTime(o.f0 !== undefined ? o.f0 : 320, t);
    bp.frequency.exponentialRampToValueAtTime(f1, t + dur * 0.9);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + dur * 0.82);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    bp.connect(g); g.connect(out(o.wet !== undefined ? o.wet : 0.32, 0, o.bus));
    noise(t, dur + 0.05, bp);
  }

  // ---- 丝绸 / 和纸轻脆噪声（通用滤波噪声，API 名 hiss 保留）----
  // 带宽更窄、音量克制，取代粗糙金属炸裂噪声
  function hiss(t, dur, o) {
    o = o || {};
    const end = t + dur + 0.08;
    if (!slot(end, !!o.essential)) return;
    const f = ctx.createBiquadFilter();
    f.type = o.type || "bandpass";
    f.Q.value = o.q !== undefined ? o.q : 1.1;
    f.frequency.setValueAtTime(o.f0 !== undefined ? o.f0 : 1400, t);
    if (o.f1) f.frequency.exponentialRampToValueAtTime(Math.max(40, o.f1), t + dur * (o.sweepAt || 1));
    const g = ctx.createGain();
    const att = o.attack !== undefined ? o.attack : 0.015;
    const vol = o.vol !== undefined ? o.vol : 0.04;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    f.connect(g); g.connect(out(o.wet !== undefined ? o.wet : 0.18, o.pan || 0, o.bus));
    noise(t, dur, f);
  }

  // ---- 和纸细颗粒：更细更轻的撕纸碎响（随机带通 + 随机声像）----
  function grain(t, o) {
    o = o || {};
    const dur = o.dur !== undefined ? o.dur : rnd(0.008, 0.028);
    const end = t + dur + 0.05;
    if (!slot(end, false)) return;             // 装饰声部：超限先挤
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = o.f !== undefined ? o.f : rnd(2300, 6000);
    bp.Q.value = rnd(2.5, 5.5);
    const g = ctx.createGain();
    const vol = o.vol !== undefined ? o.vol : rnd(0.01, 0.026);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    bp.connect(g); g.connect(out(0.12, o.pan !== undefined ? o.pan : rnd(-0.8, 0.8), o.bus));
    noise(t, dur + 0.03, bp);
  }

  // ---- 风铃星尘：高音区 chime 随机散布 ----
  function sparkle(t, count, span, vol) {
    for (let i = 0; i < count; i++) {
      const note = Math.round(rnd(84, 101));
      chime(note, t + Math.random() * span, {
        decay: rnd(0.5, 1.3), vol: vol * rnd(0.6, 1.1),
        wet: 0.6, pan: rnd(-0.85, 0.85),
      });
    }
  }

  // ---- 柔和低音根音托底 ----
  function bassNote(note, t, dur, vol) {
    const end = t + dur + 0.25;
    if (!slot(end, true)) return;
    const osc = ctx.createOscillator();
    osc.type = "sine"; osc.frequency.value = hz(note);
    const osc2 = ctx.createOscillator();
    osc2.type = "triangle"; osc2.frequency.value = hz(note); osc2.detune.value = 4;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass"; lp.frequency.value = 240;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.09);         // 温柔起音
    g.gain.setValueAtTime(vol, t + dur * 0.6);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    const mix = ctx.createGain(); mix.gain.value = 0.35;
    osc.connect(lp); osc2.connect(mix); mix.connect(lp);
    lp.connect(g); g.connect(b.dry);
    osc.start(t); osc.stop(end); osc2.start(t); osc2.stop(end);
  }

  // ---- 竖琴扫弦琶音 ----
  function strum(notes, t, step, o) {
    o = o || {};
    for (let i = 0; i < notes.length; i++) {
      harp(notes[i], t + i * step, {
        decay: o.decay !== undefined ? o.decay : 1.1,
        vol: (o.vol !== undefined ? o.vol : 0.04) * rnd(0.85, 1.1),
        wet: 0.52, pan: (i / Math.max(1, notes.length - 1) - 0.5) * (o.spread !== undefined ? o.spread : 1.1),
        bus: o.bus,
      });
    }
  }

  /* ==================== 总线 Ducking（大时刻轻让路） ==================== */
  function duckBus(t, depth, recover) {
    if (!b) return;
    const g = b.duck.gain;
    const d = clamp(depth, 0, 0.6);
    g.cancelScheduledValues(t);
    g.setValueAtTime(g.value, t);
    g.linearRampToValueAtTime(1 - d, t + 0.02);
    g.linearRampToValueAtTime(1, t + 0.02 + recover);
  }

  /* ============================================================
     事件层
     ============================================================ */

  // ---------- 基础交互 ----------

  // 点击：轻叩温润玉石/木琴（软正弦双分音 + 极轻木质 tick）
  function tap() {
    if (!ensure()) return;
    const t = now(), v = CFG.clickVol;
    const o1 = ctx.createOscillator();
    o1.type = "sine";
    o1.frequency.setValueAtTime(640, t);
    o1.frequency.exponentialRampToValueAtTime(596, t + 0.05);
    const g1 = ctx.createGain();
    g1.gain.setValueAtTime(0.05 * v, t);
    g1.gain.exponentialRampToValueAtTime(0.0001, t + 0.075);
    o1.connect(g1); g1.connect(out(0.14, 0));
    o1.start(t); o1.stop(t + 0.1);

    const o2 = ctx.createOscillator();                   // 二泛音轻光泽
    o2.type = "sine"; o2.frequency.value = 1284;
    const g2 = ctx.createGain();
    g2.gain.setValueAtTime(0.016 * v, t);
    g2.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
    o2.connect(g2); g2.connect(out(0.16, 0));
    o2.start(t); o2.stop(t + 0.06);

    const bp = ctx.createBiquadFilter();                 // 木质 tick（极轻）
    bp.type = "bandpass"; bp.frequency.value = 2600; bp.Q.value = 3.5;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.016 * v, t);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.018);
    bp.connect(ng); ng.connect(out(0.1, 0));
    noise(t, 0.025, bp);
  }

  // 召唤祈愿：丝绸 swell + D 大调琶音 + 风铃；十连追加温润托底与气声垫
  function summon(isTen) {
    if (!ensure()) return;
    const t = now();
    hiss(t, 0.5, { type: "bandpass", f0: 480, f1: 1900, q: 0.9, attack: 0.34, vol: 0.055, wet: 0.35 });
    const arp = isTen ? [74, 78, 81, 85, 90] : [74, 78, 81];
    strum(arp, t + 0.05, 0.06, { decay: 0.85, vol: 0.062, spread: 0.9 });
    chime(90, t + 0.16, { decay: 1.1, vol: 0.032, wet: 0.55, pan: 0.25 });
    if (isTen) {
      subDrop(t + 0.02, 62, 46, 0.75, 0.16 * CFG.subWeight);
      pad(CH.D.pad.slice(0, 4), t + 0.24, 0.9, { vol: 0.03, attack: 0.35, wet: 0.5 });
      sparkle(t + 0.32, 4, 0.6, 0.02);
    }
  }

  // 翻牌：轻拨琴弦，按稀有度渐进增加泛音光泽与和弦丰富度；
  // 连击在 D 大调五声音阶上步进；剧场刚揭幕的同类卡自动轻量化去重
  function flip(rarity, combo) {
    if (!ensure()) return;
    const t = now();
    const idx = tierIdx(rarity);
    const sh = shiftOf(rarity);
    const step = PENTA[clamp(combo || 0, 0, PENTA.length - 1)];
    // 纸牌滑动气声（轻）
    hiss(t, 0.08, { type: "bandpass", f0: 1100, f1: 2100, q: 1.1, attack: 0.045, vol: 0.022, wet: 0.2 });

    const justTheater = (t - lastTheaterReveal) < 1.5 && idx >= 3;

    if (idx === 0) {                       // N：单音轻拨
      harp(74 + step, t + 0.02, { decay: 0.5, vol: 0.036, wet: 0.4, pan: rnd(-0.2, 0.2) });
    } else if (idx === 1) {                // R：双音（三度光泽）
      harp(74 + step, t + 0.02, { decay: 0.55, vol: 0.04, wet: 0.42 });
      harp(81 + step, t + 0.08, { decay: 0.65, vol: 0.036, wet: 0.45, pan: 0.3 });
    } else if (idx === 2) {                // SR：小琶音 + 风铃微光
      strum([74 + step, 78 + step, 81 + step], t + 0.02, 0.055, { decay: 0.8, vol: 0.038, spread: 0.85 });
      chime(90 + step, t + 0.14, { decay: 0.9, vol: 0.016, wet: 0.55, pan: 0.25 });
      subDrop(t + 0.02, 74, 58, 0.3, 0.06 * CFG.subWeight);
    } else if (!justTheater) {             // SSR / UR / MR（剧场未接管时）
      impact(t, idx, 0.5 + idx * 0.05);                  // 软绽放
      brass(CH.D.pad.slice(0, 3 + Math.min(2, idx - 2)).map(x => x + sh), t + 0.03, 0.5 + idx * 0.08,
        { vol: 0.028 + idx * 0.003, cut0: 600, cut1: 3600, wet: 0.5 });
      strum(CH.D.top.slice(0, 2 + Math.min(2, idx - 2)).map(x => x + sh), t + 0.09, 0.05,
        { decay: 0.95, vol: 0.034, spread: 1 });
      sparkle(t + 0.18, 3 + idx * 2, 0.8, 0.012);
      if (idx >= 4) bassNote(CH.D.bass + sh, t + 0.03, 1.2, 0.09 * CFG.subWeight);
    } else {                               // 剧场揭幕后的轻量收尾（避免与落定互盖）
      chime(86 + sh, t + 0.02, { decay: 1.2, vol: 0.022, wet: 0.6 });
      harp(81 + sh, t + 0.06, { decay: 0.6, vol: 0.028, wet: 0.5, pan: 0.25 });
    }
  }

  // 货币：双钢片琴轻响
  function coin() {
    if (!ensure()) return;
    const t = now();
    chime(88, t, { decay: 0.35, vol: 0.028, wet: 0.4 });
    chime(93, t + 0.07, { decay: 0.75, vol: 0.03, wet: 0.5, pan: 0.2 });
  }

  // 看板娘：温暖五度双音 + 一粒风铃
  function heart() {
    if (!ensure()) return;
    const t = now();
    for (const [note, dl, pan] of [[74, 0, -0.25], [81, 0.012, 0.25]]) {
      const osc = ctx.createOscillator();
      osc.type = "sine"; osc.frequency.value = hz(note);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t + dl);
      g.gain.linearRampToValueAtTime(0.042, t + dl + 0.04);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dl + 0.6);
      osc.connect(g); g.connect(out(0.5, pan));
      osc.start(t + dl); osc.stop(t + dl + 0.75);
    }
    chime(93, t + 0.12, { decay: 0.9, vol: 0.012, wet: 0.55 });
  }

  /* ---------- 撕包：和纸细颗粒拖拽 / 升阶觉醒 / 撕断舒展 ---------- */

  // 拖拽撕口：和纸细颗粒流（速度+进度驱动密度）+ 丝绸沙沙主体
  // 进度加深不再压低频，改为隐约上行的风铃泛音微光
  function ripTick(pr, speed) {
    if (!ensure()) return;
    const t = now();
    const p = clamp(pr, 0, 1);
    const sp = clamp(speed || 0.5, 0.1, 3);

    let n = Math.round((1 + sp * 1.5 + p * 1.2) * CFG.grainDensity);
    n = clamp(n, 1, 5);
    for (let i = 0; i < n; i++) {
      grain(t + Math.random() * 0.055, {
        f: rnd(2200, 5600) + p * 700,
        vol: rnd(0.02, 0.05) * (0.7 + sp * 0.22),
        dur: rnd(0.008, 0.026),
        pan: rnd(-0.85, 0.85),
      });
    }
    // 和纸摩擦主体（轻脆沙沙，随进度微微上行）
    hiss(t, 0.05 + p * 0.035, {
      type: "bandpass", f0: 1200 + p * 900, f1: 2000 + p * 1500, q: 1.3,
      attack: 0.012, vol: 0.03 + p * 0.036, wet: 0.14, pan: rnd(-0.3, 0.3),
    });
    // 隐约上行的风铃泛音微光（替代低频暗涌：进度越深，微光越高）
    if (p > 0.3 && Math.random() < 0.09 + p * 0.13) {
      const glimmer = [0, 2, 4, 7, 9][clamp(Math.floor(p * 5), 0, 4)];
      chime(88 + glimmer, t + rnd(0, 0.05), {
        decay: rnd(0.5, 0.9), vol: rnd(0.015, 0.026), wet: 0.6, pan: rnd(-0.7, 0.7),
      });
    }
    // 深段水晶碎光（高阶级包面的清透脆响）
    if (p > 0.72 && Math.random() < 0.28) {
      harp(rnd(93, 100) | 0, t + rnd(0, 0.05), { decay: 0.18, vol: 0.022, wet: 0.45, pan: rnd(-0.8, 0.8) });
    }
  }

  // 62% 伪装升阶觉醒：极短静谧停顿 → 琉璃冰晶碎裂铃音 + 晶莹上行竖琴琶音
  // 神圣透亮，与 P1 撕口发光脉冲呼应（不炸耳）
  function ripUpgradeCrack(tier) {
    if (!ensure()) return;
    const t0 = now();
    const idx = tierIdx(typeof tier === "string" ? tier : TIERS[clamp(tier | 0, 0, 5)]);
    const sh = TIER_SHIFT[idx];

    // ① 极短静谧停顿：轻 duck + 反向丝绸预涌（呼吸屏息）
    duckBus(t0, 0.42, 0.42);
    hiss(t0, 0.24, { type: "bandpass", f0: 700, f1: 2400, q: 1.0, attack: 0.2, vol: 0.042, wet: 0.3 });

    // ② 琉璃碎裂：冰晶铃音簇（高泛音比 chime 错开）+ 清脆破纸声
    const tc = t0 + 0.26;
    const shards = [93, 97, 100];
    for (let i = 0; i < shards.length; i++) {
      chime(shards[i] + sh, tc + i * 0.018, {
        decay: 1.15, vol: 0.058 - i * 0.009, wet: 0.6,
        ratio: 3.02 + i * 0.11, index: 2.1, pan: (i - 1) * 0.45,
      });
    }
    hiss(tc, 0.05, { type: "bandpass", f0: 3400, f1: 1900, q: 2.6, attack: 0.002, vol: 0.1, wet: 0.3 });
    hiss(tc, 0.02, { type: "highpass", f0: 6000, attack: 0.001, vol: 0.046, wet: 0.2 });
    subDrop(tc, 74, 55, 0.5, 0.13 * CFG.subWeight);      // 一丝温润托底

    // ③ 晶莹上行竖琴琶音（阶级越高音越多）
    const tr = tc + 0.07;
    const run = [74, 78, 81, 85, 88, 90, 93, 97].slice(0, 4 + idx);
    for (let i = 0; i < run.length; i++) {
      harp(run[i] + sh, tr + i * 0.042, {
        decay: 0.55, vol: 0.058 + i * 0.004, wet: 0.5,
        pan: (i / run.length - 0.5) * 0.9,
      });
    }

    // ④ 透亮尾音：D 和弦轻绽放 + 风铃星尘
    const tEnd = tr + run.length * 0.042 + 0.06;
    brass(CH.D.pad.slice(0, 4).map(x => x + sh), tEnd, 0.6,
      { vol: 0.055, cut0: 600, cut1: 3600, wet: 0.5, release: 0.5 });
    if (idx >= 3) bassNote(CH.D.bass + sh, tEnd, 1.1, 0.15 * CFG.subWeight);
    sparkle(tEnd + 0.06, 4 + idx * 2, 0.9, 0.022);
  }

  // 撕断舒展：清脆破纸 + 轻盈舒展的大九和弦散开（稀有度加权）
  function ripBurst(tier) {
    if (!ensure()) return;
    const t = now();
    const idx = tierIdx(tier);
    const sh = TIER_SHIFT[idx];

    // 和纸撕裂主体：丝绸扫 + 窄带脆响
    hiss(t, 0.34, { type: "bandpass", f0: 620, f1: 2300, q: 1.1, attack: 0.025, vol: 0.115, wet: 0.25, sweepAt: 0.75 });
    hiss(t, 0.2, { type: "bandpass", f0: 2300, f1: 3600, q: 2.2, attack: 0.012, vol: 0.065, wet: 0.25 });
    // 破纸碎响（几粒细颗粒）
    for (let i = 0; i < 3; i++) {
      grain(t + Math.random() * 0.07, { f: rnd(2800, 5200), vol: rnd(0.024, 0.048), pan: rnd(-0.7, 0.7) });
    }
    // 软绽放（稀有度加权）
    impact(t, idx, 0.85 + idx * 0.06);

    // 大九和弦散开：竖琴琶音 + 气声垫 + 低音轻托
    const tailNotes = [62, 66, 69, 73, 76, 78, 81].slice(0, 3 + idx);
    strum(tailNotes.map(x => x + sh), t + 0.07, 0.05, { decay: 1.15 + idx * 0.1, vol: 0.075, spread: 1.2 });
    pad(CH.D.pad.slice(0, 4), t + 0.08, 1.2 + idx * 0.1, { vol: 0.04, attack: 0.3, wet: 0.55 });
    if (idx >= 4) bassNote(CH.D.bass + sh, t + 0.05, 1.4, 0.17 * CFG.subWeight);
    if (idx >= 4) pad(CH.D.pad.map(x => x + 12), t + 0.12, 1.3, { vol: 0.028, attack: 0.4, wet: 0.6 });
    sparkle(t + 0.14, 4 + idx * 2, 1.0 + idx * 0.15, 0.022);
  }

  /* ---------- UR / MR 三段式神圣治愈乐句（约 3.5~4s） ---------- */

  // Drop & Land：宽阔舒展的大九和弦温润绽放 + 柔和低音托底 + 风铃星尘余韵
  function epicLand(t, rarity) {
    const idx = tierIdx(rarity);
    const sh = TIER_SHIFT[idx];
    const grand = rarity === "MR";

    impact(t, idx, 0.8);                                  // 软绽放（温润托举）

    // 宽阔舒展的大九和弦（气声垫 + 柔和和弦群双层）
    pad(CH.D.pad, t + 0.02, grand ? 2.6 : 2.1,
      { vol: 0.03, attack: 0.3, cut0: 500, cut1: 3000, wet: 0.6, essential: true });
    brass(CH.D.pad.concat(CH.D.top.slice(0, grand ? 2 : 1)), t + 0.01, grand ? 1.0 : 0.85,
      { vol: 0.036 + idx * 0.003, cut0: 450, cut1: 3800, wet: 0.5, release: 0.9, essential: true });

    // 柔和温暖低音托底
    bassNote(CH.D.bass + sh, t, grand ? 2.5 : 2.0, 0.12 * CFG.subWeight);

    // 竖琴高音冠 + 错落散落的风铃星尘余韵
    strum(CH.D.top.concat([90, 93]).map(x => x + sh), t + 0.12, 0.048,
      { decay: 1.35, vol: 0.034, spread: 1.4 });
    sparkle(t + 0.28, grand ? 12 : 8, grand ? 1.8 : 1.4, 0.014);

    // 大厅丝绸闪光尾（高湿长衰减）
    hiss(t + 0.05, 1.2, { type: "highpass", f0: 5200, attack: 0.06, vol: 0.013, wet: 0.6 });
  }

  // Intro + Build：静谧呼吸留白 → 空灵钵音定调 → 樱花聚拢般层叠绽放
  // （竖琴/钢片琴上行琶音 + 轻柔渐强气声 Pad）→ 自动落点
  function epicCue(rarity) {
    if (!ensure()) return;
    const k = 1 / CFG.epicTempo;
    const t0 = now();
    const bus = phraseBus();
    const grand = rarity === "MR";

    if (phrase) { clearTimeout(phrase.timer); hushPhrase(ctx.currentTime); }
    phrase = { bus, timer: 0, end: 0, consumed: false, landed: false };

    // ① Intro：静谧留白 + 一声空灵清澈的钵音定调
    hiss(t0, 0.5 * k, { type: "bandpass", f0: 500, f1: 1400, q: 0.8, attack: 0.4 * k, vol: 0.018, wet: 0.4, bus });
    bowl(t0 + 0.28 * k, 74, 2.2 * k, { vol: grand ? 0.042 : 0.038, wet: 0.68, bus });

    // ② Build：樱花聚拢般的层叠上行琶音（两层竖琴，声像交错）
    const tBuild = t0 + 0.78 * k;
    const petals = [74, 78, 81, 85, 88, 90, 93];
    petals.forEach((n, i) => {
      harp(n, tBuild + i * 0.075 * k, {
        decay: 0.7, vol: 0.03, wet: 0.5, bus,
        pan: (i % 2 === 0 ? -0.45 : 0.45) * rnd(0.7, 1),
      });
    });
    const petals2 = [81, 85, 88, 90, 93, 97];
    petals2.forEach((n, i) => {
      harp(n, tBuild + 0.4 * k + i * 0.06 * k, {
        decay: 0.55, vol: 0.02, wet: 0.55, bus, pan: (i % 2 === 0 ? 0.5 : -0.5),
      });
    });

    // 轻柔渐强的气声 Pad：vi(Bm) → IV(G) 温柔推进
    pad(CH.Bm.pad.slice(0, 4), tBuild + 0.1 * k, 1.3 * k, { vol: 0.019, attack: 0.5, wet: 0.55, bus });
    pad(CH.G.pad.slice(0, 4), tBuild + 0.75 * k, 1.3 * k, { vol: 0.021, attack: 0.5, wet: 0.55, bus });
    strum(CH.G.top.slice(0, 3), tBuild + 0.75 * k, 0.045, { decay: 0.7, vol: 0.026, spread: 0.9, bus });
    strum(CH.A.top.slice(0, 3), tBuild + 1.25 * k, 0.045, { decay: 0.7, vol: 0.028, spread: 0.9, bus });

    // 空气感 swell 渐强（贯穿 build，柔和不尖锐）
    riser(tBuild, 1.48 * k, { vol: 0.026 + (grand ? 0.008 : 0), f1: 4200, bus });

    // 自动落点（用户未在 build 中点击时，乐句自行 Drop & Land）
    const landAt = t0 + 2.35 * k;
    const p = phrase;
    phrase.timer = setTimeout(() => {
      if (!p || p.consumed || !ctx) return;
      p.landed = true;
      epicLand(now() + 0.02, rarity);
      p.consumed = true;
    }, Math.max(0, (landAt - ctx.currentTime) * 1000));
    phrase.end = t0 + (2.35 * k + 3.2);
  }

  // 乐句总线 hush：让路给落定段
  function hushPhrase(t) {
    if (!phrase) return;
    try {
      const g = phrase.bus.gain;
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      g.linearRampToValueAtTime(0.0001, t + 0.12);
    } catch (e) {}
    phrase.consumed = true;
  }

  // 黑幕剧场 · 第一幕（信物悬念 ksSummonIn 对齐）
  function theaterCue(rarity) {
    if (!ensure()) return;
    const t = now();
    if (rarity === "UR" || rarity === "MR") {
      epicCue(rarity);
      return;
    }
    // SSR：空气 swell + 静谧 Bm9 垫 + 竖琴悬念琶音 + 一丝低音
    riser(t, 1.4, { vol: 0.04, f1: 4600 });
    pad(CH.Bm.pad.slice(0, 4), t + 0.1, 1.5, { vol: 0.02, attack: 0.55, wet: 0.55 });
    strum([74, 78, 81, 85], t + 0.18, 0.1, { decay: 0.9, vol: 0.03, spread: 1 });
    subDrop(t + 0.02, 74, 58, 0.6, 0.09 * CFG.subWeight);
  }

  // 黑幕剧场 · 第二幕（破光揭幕）：抢下乐句 → Drop & Land；SSR 走 IV→I 落定
  function theaterReveal(rarity) {
    if (!ensure()) return;
    const t = now();
    lastTheaterReveal = t;
    const idx = tierIdx(rarity);

    if ((rarity === "UR" || rarity === "MR") && phrase && !phrase.consumed && !phrase.landed) {
      // 用户点击落在 build 期间：hush 剩余 build，立刻舒展落定
      clearTimeout(phrase.timer);
      hushPhrase(t);
      epicLand(t + 0.02, rarity);
      phrase.consumed = true;
      return;
    }
    if (phrase && phrase.landed) {
      // 乐句已自行落定（用户点晚）：只做落地重音，不互盖
      clearTimeout(phrase.timer);
      impact(t, idx, 0.42);
      chime(90 + shiftOf(rarity), t + 0.05, { decay: 1.4, vol: 0.028, wet: 0.6 });
      harp(81 + shiftOf(rarity), t + 0.02, { decay: 0.8, vol: 0.028, wet: 0.5 });
      phrase.consumed = true;
      return;
    }
    // SSR：IV → I 双和弦温柔落定
    impact(t, idx, 0.62);
    brass(CH.G.pad.slice(0, 4), t + 0.01, 0.4, { vol: 0.028, cut0: 600, cut1: 3200, wet: 0.45, release: 0.3 });
    brass(CH.D.pad.concat(CH.D.top.slice(0, 1)), t + 0.44, 0.9, { vol: 0.034, cut0: 520, cut1: 4200, wet: 0.5, release: 0.8, essential: true });
    strum(CH.D.top.slice(0, 3), t + 0.48, 0.05, { decay: 1.15, vol: 0.032, spread: 1.2 });
    bassNote(CH.D.bass, t + 0.44, 1.6, 0.1 * CFG.subWeight);
    sparkle(t + 0.55, 7, 1.0, 0.011);
  }

  /* ============================================================
     移动端 / iOS Safari 边界处理
     ============================================================ */

  // 首次用户手势解锁 AudioContext（iOS 全程静音的头号解药）
  function unlock() {
    if (!ctx) { ensure(); return; }
    if (ctx.state === "suspended" || ctx.state === "interrupted") {
      try { ctx.resume(); } catch (e) {}
    }
  }
  for (const ev of ["pointerdown", "touchstart", "keydown"]) {
    document.addEventListener(ev, unlock, { capture: true, passive: true });
  }

  // 切后台挂起 / 切回前台恢复（乐句 timer 一并收起，防积压炸响）
  document.addEventListener("visibilitychange", () => {
    if (!ctx) return;
    if (document.hidden) {
      if (phrase && !phrase.consumed) {
        clearTimeout(phrase.timer);
        phrase.consumed = true;          // 后台期间的自动落点作废
        hushPhrase(ctx.currentTime);
      }
      try { ctx.suspend(); } catch (e) {}
    } else {
      try { ctx.resume(); } catch (e) {}
    }
  });
  window.addEventListener("pagehide", () => {
    if (!ctx) return;
    if (phrase && !phrase.consumed) { clearTimeout(phrase.timer); phrase.consumed = true; }
    try { ctx.suspend(); } catch (e) {}
  });
  window.addEventListener("pageshow", () => { if (ctx) { try { ctx.resume(); } catch (e) {} } });

  /* ============================================================
     对外接口
     ============================================================ */
  window.SakuraAudio = {
    // 事件
    tap, summon, flip, theaterCue, theaterReveal,
    ripTick, ripBurst, ripUpgradeCrack, coin, heart,
    // 基元（供后续演出编排复用）
    impact, riser, brass, pad, harp, sparkle, subDrop, hiss, grain,
    // 调音台
    cfg: CFG,
    // 调试/调音：检视内部 AudioContext 与主总线（戴耳机调音时用）
    get audioCtx() { return ctx; },
    get bus() { return b; },
    setVolume(v) {
      CFG.master = clamp(v, 0, 1);
      if (b) b.master.gain.setTargetAtTime(CFG.master, ctx.currentTime, 0.05);
    },
    version: "2.1.0",
  };
})();