/* =====================================================================
   js/ceremony.js — 樱落千缘 · 仪式模块 (P4)
   十连背板揭晓板 + UR/MR 三段式插入演出 + 单卡手感细节
   ---------------------------------------------------------------------
   挂载方式：<script src="js/ceremony.js"></script>（无构建，静态服务/Pages 可用）
   对外接口：window.SakuraCeremony = {
     open(batch, hooks)        构建背板并接管翻牌控制（十连 / 单抽通用）
     flipAll()                 一键全翻（队列驱动：普通连翻 + SSR 剧场 + UR/MR 三段式）
     skipToSettle()            跳过 → 全部干净结算（清定时器 / 收剧场 / 无残留音画）
     busy()                    翻牌/演出/结算进行中（供关闭按钮防误触）
     active()                  当前有背板挂载
     teardown()                清理定时器 / 剧场 / 手势
     attachTilt(el, opts)      指针跟随 3D 倾斜 +  glare 联动（触屏自动降级）
     enhanceDetail(art, name)  详情弹窗：立绘倾斜 + 名字 cut-in
     version
   }
   hooks（由 index.html 的 openGachaFlipModal 传入）：
     state, PACK_COVER_URL, KeepsakeSVG,
     getCardImageUrl, makeSvgPlaceholder, escapeHtml,
     SFX, FX, Haptics, TheaterFX, audio(window.SakuraAudio), soundOn(),
     revealCardDom(idx, combo), renderBatchSummaryBar(bumpTier),
     playClassicTheater(card, showSkip, isNew) → Promise,
     openDetail(cardId), renderAll(), showToast(msg)
   ---------------------------------------------------------------------
   三段式时间轴（与 audio.js epicCue 乐句对齐，k = 1/epicTempo）：
     t=0        Intro · 卡背震颤 + 黑幕淡入 + theaterCue（bowl @0.28s 定音）
     t=0.78s    Build · 信物 ksSummonIn + ribbon 收束 + 竖琴琶音（乐句 build @0.78k）
     t=2.35s    Drop&Land · 自动落幅（乐句 auto-land @2.35k）：立绘砸落 + 大九和弦
                + 樱吹雪/环爆 + 名字 cut-in；Build 期间点屏 = 提前落幅（theaterReveal hush）
     +1.45s     留白赏析 → 0.4s 淡出 → 回板翻牌（flipReveal + SFX.flip 自动去重）
   全部毫秒参数集中在下方 T 对象。
   ===================================================================== */
(function () {
  "use strict";

  const VERSION = "1.0.0";

  /* ==================== 时序参数（毫秒，集中调校点） ==================== */
  const T = {
    dealStartDelay: 170,     // 发牌起始
    dealStagger: 56,         // 每张间隔（发牌节奏）
    dealSettleMs: 260,       // 最后一张落定 → 解锁点击
    introTheaterIn: 150,     // 点高阶背 → 剧场淡入
    buildAt: 780,            // Build 起点（对齐 epicCue build @0.78k）
    landAt: 2350,            // 自动落幅（对齐 epicCue auto-land @2.35k）
    earlyLandMin: 430,       // 点屏提前落幅的最短 Build 时长
    holdAfterLand: 1450,     // 第二幕赏析留白
    holdEarly: 0.86,         // 提前落幅时留白系数
    leaveFade: 400,          // 剧场淡出
    returnToBoard: 110,      // 淡出 → 回板翻牌
    quickFlipGap: 115,       // 一键全翻 N/R 间隔
    srFlipGap: 210,          // SR 间隔
    settleStagger: 75,       // 跳过后快速结算间隔
    tremorMs: 520,           // 卡背震颤
    crackMs: 520,            // 伪装背破格升腾
    disguiseChance: 0.38,    // UR/MR 背伪装成 SR 的概率（点翻瞬间破格）
    quoteCharMs: 34,         // 铭文打字机
  };

  /* 发牌 harp 音阶（D 大调五声，左右轻摆） */
  const DEAL_NOTES = [74, 78, 81, 83, 86, 81, 78, 74, 86, 90];
  const EMBLEM = { N: "実", R: "芽", SR: "星", SSR: "金", UR: "命", MR: "虹" };
  const TIER_RING = { SSR: "#fbbf24", UR: "#f472b6", MR: "#38bdf8" };

  /* ==================== 模块状态 ==================== */
  let H = null;                 // hooks
  let batch = [];               // 引用 index.html 的 currentBatch 对象（flipped 原地更新）
  let slots = [];
  let grid = null;
  let phase = "idle";           // idle | dealing | picking | ceremony | settling
  let locked = false;
  let streak = 0;               // 连翻 combo（SFX.flip 升调）
  let settleFlag = false;       // 跳过请求（全翻循环内检查）
  let disguises = [];           // idx → "SR" | null（伪装背）
  let cerCtx = null;            // 进行中的三段式 { idx, slot, resolve, t0, tapped, landed }
  let quoteTimer = 0;
  const timers = new Set();
  let visBound = false;

  const $ = id => document.getElementById(id);
  const cls = r => (r === "MR" ? "mr-theater" : r === "UR" ? "ur-theater" : "ssr-theater");

  function tenTimer(ms, fn) {
    const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
    timers.add(id);
    return id;
  }
  function clearTimers() { for (const id of timers) clearTimeout(id); timers.clear(); }
  function wait(ms) { return new Promise(res => tenTimer(ms, res)); }
  function coarse() { try { return matchMedia("(pointer: coarse)").matches; } catch (e) { return false; } }
  function reduced() { try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { return false; } }
  function soundOn() { try { return !!(H && H.soundOn && H.soundOn()); } catch (e) { return false; } }
  function isHigh(r) { return r === "SSR" || r === "UR" || r === "MR"; }
  function isFast() { try { return !!(H && H.isFast && H.isFast()); } catch (e) { return false; } }
  function theaterOnlyNew() { try { return !!(H && H.theaterOnlyNew && H.theaterOnlyNew()); } catch (e) { return false; } }
  function speedScale() { return isFast() ? 0.5 : 1; }
  function flipGapFor(r) { return Math.round((r === "SR" ? T.srFlipGap : T.quickFlipGap) * speedScale()); }
  function shouldSkipTheater(it) { return !!(it && isHigh(it.card.rarity) && !it.isNew && theaterOnlyNew()); }
  function hasHighAfter(idx) {
    return batch.some((x, j) => j > idx && !x.flipped && isHigh(x.card.rarity) && !shouldSkipTheater(x));
  }

  /* 发牌轻拨弦（仅装饰，引擎缺失/静音时静默） */
  function dealTick(i) {
    const A = H && H.audio;
    if (!A || !soundOn() || !A.audioCtx) return;
    try {
      A.harp(DEAL_NOTES[i % DEAL_NOTES.length], A.audioCtx.currentTime + 0.002, {
        decay: 0.5, vol: 0.034, wet: 0.45, pan: ((i % 5) - 2) * 0.16,
      });
    } catch (e) { /* 音频不可用则忽略 */ }
  }

  /* ==================== CSS 注入（模块自携带，index.html 零样式堆叠） ==================== */
  function injectCss() {
    if ($("sakuraCeremonyCss")) return;
    const st = document.createElement("style");
    st.id = "sakuraCeremonyCss";
    st.textContent = CSS_TEXT;
    document.head.appendChild(st);
  }

  const CSS_TEXT = `
  /* ==================== P4 · 仪式模块样式（js/ceremony.js 注入） ==================== */

  /* ---------- 发牌节奏变化（偶数位反向旋入） ---------- */
  .ten-board .flip-slot:nth-child(even) { animation-name: cerDealInB; }
  @keyframes cerDealInB {
    0% { opacity: 0; transform: translateY(46px) scale(0.78) rotate(3.5deg); }
    100% { opacity: 1; transform: translateY(0) scale(1) rotate(0deg); }
  }

  /* ---------- 精修卡背基座（暗纹 + 内框 + 角落刻线） ---------- */
  .flip-back.tb {
    background:
      radial-gradient(120% 88% at 50% 6%, rgba(255,214,236,0.10), transparent 54%),
      radial-gradient(92% 70% at 50% 110%, rgba(88,28,135,0.34), transparent 62%),
      linear-gradient(160deg, #251327 0%, #1a0e20 46%, #110a17 100%);
    border: 1px solid rgba(244,206,145,0.34);
    box-shadow: 0 12px 26px rgba(0,0,0,0.5), inset 0 0 0 1px rgba(255,255,255,0.045);
  }
  .flip-back.tb .tb-texture {
    position: absolute; inset: 0; z-index: 0;
    background-size: cover; background-position: center 30%;
    opacity: 0.12; filter: saturate(0.5) contrast(1.06);
  }
  .flip-back.tb .tb-weave {
    position: absolute; inset: 0; z-index: 1; opacity: 0.55;
    background:
      radial-gradient(circle at 24% 28%, rgba(255,183,213,0.055) 0 2px, transparent 3px),
      radial-gradient(circle at 72% 64%, rgba(255,183,213,0.045) 0 2px, transparent 3px),
      radial-gradient(circle at 48% 86%, rgba(255,214,236,0.04) 0 1.5px, transparent 2.5px),
      repeating-conic-gradient(from 45deg at 50% 50%, rgba(255,255,255,0.016) 0deg 6deg, transparent 6deg 12deg);
  }
  .flip-back.tb .tb-frame {
    position: absolute; inset: 7px; z-index: 2; border-radius: 11px;
    border: 1px solid color-mix(in srgb, var(--tb-acc, #f4cea1) 34%, transparent);
  }
  .flip-back.tb .tb-frame::before {
    content: ""; position: absolute; inset: 3px; border-radius: 8px;
    border: 1px dashed color-mix(in srgb, var(--tb-acc, #f4cea1) 20%, transparent);
  }
  .flip-back.tb .tb-frame i { position: absolute; width: 8px; height: 8px; opacity: 0.85; }
  .flip-back.tb .tb-frame i:nth-child(1) { left: -1px; top: -1px; border-left: 2px solid var(--tb-acc); border-top: 2px solid var(--tb-acc); border-radius: 3px 0 0 0; }
  .flip-back.tb .tb-frame i:nth-child(2) { right: -1px; top: -1px; border-right: 2px solid var(--tb-acc); border-top: 2px solid var(--tb-acc); border-radius: 0 3px 0 0; }
  .flip-back.tb .tb-frame i:nth-child(3) { left: -1px; bottom: -1px; border-left: 2px solid var(--tb-acc); border-bottom: 2px solid var(--tb-acc); border-radius: 0 0 0 3px; }
  .flip-back.tb .tb-frame i:nth-child(4) { right: -1px; bottom: -1px; border-right: 2px solid var(--tb-acc); border-bottom: 2px solid var(--tb-acc); border-radius: 0 0 3px 0; }

  /* ---------- 中央封印徽记 ---------- */
  .flip-back.tb .tb-emblem {
    position: absolute; left: 50%; top: 50%; z-index: 3;
    width: 52px; height: 52px; margin: -26px 0 0 -26px;
    border-radius: 50%; display: grid; place-items: center;
    font-size: 21px; font-weight: 900; line-height: 1;
    color: var(--tb-acc, #f4cea1);
    background: radial-gradient(circle at 50% 36%, rgba(255,255,255,0.13), rgba(9,5,13,0.74) 72%);
    border: 1px solid color-mix(in srgb, var(--tb-acc, #f4cea1) 46%, transparent);
    box-shadow: inset 0 0 12px rgba(0,0,0,0.6), 0 0 14px color-mix(in srgb, var(--tb-acc, #f4cea1) 16%, transparent);
    text-shadow: 0 0 12px currentColor;
  }

  /* ---------- 微粒（SSR+ 星尘浮动） ---------- */
  .flip-back.tb .tb-sparks { position: absolute; inset: 0; z-index: 3; pointer-events: none; }
  .flip-back.tb .tb-sparks i {
    position: absolute; width: 3px; height: 3px; border-radius: 50%; opacity: 0;
    background: var(--tb-spark, #ffe9a8); box-shadow: 0 0 6px var(--tb-spark, #ffe9a8);
    animation: tbSpark 2.8s linear infinite;
  }
  .flip-back.tb .tb-sparks i:nth-child(1) { left: 16%; top: 66%; animation-delay: 0s; }
  .flip-back.tb .tb-sparks i:nth-child(2) { left: 78%; top: 58%; animation-delay: 0.5s; }
  .flip-back.tb .tb-sparks i:nth-child(3) { left: 30%; top: 82%; animation-delay: 1.05s; }
  .flip-back.tb .tb-sparks i:nth-child(4) { left: 64%; top: 76%; animation-delay: 1.6s; }
  .flip-back.tb .tb-sparks i:nth-child(5) { left: 46%; top: 60%; animation-delay: 2.1s; }
  .flip-back.tb .tb-sparks i:nth-child(6) { left: 86%; top: 80%; animation-delay: 0.8s; }
  .flip-back.tb .tb-sparks i:nth-child(7) { left: 10%; top: 44%; animation-delay: 1.9s; }
  .flip-back.tb .tb-sparks i:nth-child(8) { left: 56%; top: 88%; animation-delay: 2.5s; }
  @keyframes tbSpark {
    0% { opacity: 0; transform: translateY(9px) scale(0.5); }
    22% { opacity: 0.95; }
    64% { opacity: 0.5; }
    100% { opacity: 0; transform: translateY(-30px) scale(1.05); }
  }

  /* ---------- 稀有度背饰 ---------- */
  /* N · 素封：沉静无光 */
  .flip-back.tb-N { --tb-acc: #9d8fa8; --tb-spark: transparent; }
  .flip-back.tb-N .tb-emblem { font-size: 18px; opacity: 0.82; }
  /* R · 芽封：微光细框 */
  .flip-back.tb-R { --tb-acc: #8ecdf0; --tb-spark: transparent; }
  .flip-back.tb-R .tb-frame { border-color: rgba(142,205,240,0.34); }
  /* SR · 星封：柔和紫晕呼吸 */
  .flip-back.tb-SR { --tb-acc: #c9a6f7; --tb-spark: transparent; animation: tbPulseSR 2.9s ease-in-out infinite; }
  @keyframes tbPulseSR {
    0%, 100% { box-shadow: 0 12px 26px rgba(0,0,0,0.5), 0 0 12px rgba(168,85,247,0.24); }
    50% { box-shadow: 0 12px 26px rgba(0,0,0,0.5), 0 0 24px rgba(168,85,247,0.5); }
  }
  /* SSR · 金印：暖金自下渗出 + 微粒 */
  .flip-back.tb-SSR { --tb-acc: #fcd34d; --tb-spark: #ffe9a8; animation: tbPulseSSR 2.3s ease-in-out infinite; }
  .flip-back.tb-SSR::before {
    content: ""; position: absolute; inset: 0; z-index: 1; pointer-events: none;
    background: radial-gradient(88% 58% at 50% 116%, rgba(251,191,36,0.42), transparent 62%);
    animation: tbGoldSeep 3.1s ease-in-out infinite alternate;
  }
  @keyframes tbGoldSeep { from { opacity: 0.55; } to { opacity: 1; } }
  @keyframes tbPulseSSR {
    0%, 100% { box-shadow: 0 12px 26px rgba(0,0,0,0.5), 0 0 14px rgba(251,191,36,0.4); }
    50% { box-shadow: 0 12px 26px rgba(0,0,0,0.5), 0 0 30px rgba(251,191,36,0.8); }
  }
  /* UR · 命印：星光压迫呼吸 */
  .flip-back.tb-UR { --tb-acc: #f7a8d8; --tb-spark: #f9a8d4; animation: tbBreathUR 1.9s ease-in-out infinite; }
  @keyframes tbBreathUR {
    0%, 100% { box-shadow: 0 12px 26px rgba(0,0,0,0.5), 0 0 14px rgba(236,72,153,0.38), inset 0 0 0 1px rgba(255,255,255,0.045); }
    50% { box-shadow: 0 12px 26px rgba(0,0,0,0.5), 0 0 36px rgba(236,72,153,0.78), 0 0 64px rgba(168,85,247,0.4), inset 0 0 24px rgba(236,72,153,0.16); }
  }
  /* MR · 虹印：虹彩环 + 七星呼吸 */
  .flip-back.tb-MR { --tb-acc: #9be2fd; --tb-spark: #7dd3fc; animation: tbBreathMR 1.5s ease-in-out infinite; }
  .flip-back.tb-MR .tb-sparks i:nth-child(2n) { --tb-spark: #f9a8d4; }
  .flip-back.tb-MR .tb-sparks i:nth-child(3n) { --tb-spark: #fde047; }
  .flip-back.tb-MR .tb-emblem::before {
    content: ""; position: absolute; inset: -5px; border-radius: 50%;
    background: conic-gradient(from var(--mr-ang, 0deg), #fbbf24, #ec4899, #38bdf8, #a855f7, #34d399, #fbbf24);
    -webkit-mask: radial-gradient(circle, transparent 57%, #000 60%);
    mask: radial-gradient(circle, transparent 57%, #000 60%);
    animation: mrBorderSpin 3.6s linear infinite;
  }
  @keyframes tbBreathMR {
    0%, 100% { box-shadow: 0 12px 26px rgba(0,0,0,0.5), 0 0 16px rgba(56,189,248,0.5), 0 0 34px rgba(236,72,153,0.24); }
    50% { box-shadow: 0 12px 26px rgba(0,0,0,0.5), 0 0 40px rgba(56,189,248,0.9), 0 0 72px rgba(236,72,153,0.5), inset 0 0 26px rgba(56,189,248,0.14); }
  }
  /* 伪装背时中和槽位 glow 类带来的旧脉冲（由 .tb-* 自身脉冲接管） */
  .flip-slot .flip-back.tb { animation-name: tbPulseSR; }
  .flip-slot .flip-back.tb-N, .flip-slot .flip-back.tb-R { animation: none; }
  .flip-slot .flip-back.tb-SR { animation-name: tbPulseSR; }
  .flip-slot .flip-back.tb-SSR { animation-name: tbPulseSSR; }
  .flip-slot .flip-back.tb-UR { animation-name: tbBreathUR; }
  .flip-slot .flip-back.tb-MR { animation-name: tbBreathMR; }
  .flip-back.hint-SR { box-shadow: 0 0 16px rgba(168,85,247,0.42); }

  /* ---------- Intro · 卡背震颤 ---------- */
  .flip-slot.tb-tremor .flip-inner { animation: tbTremor 0.52s cubic-bezier(.36,.07,.19,.97) both; }
  body.speed-fast .flip-slot.tb-tremor .flip-inner { animation-duration: 0.26s; }
  @keyframes tbTremor {
    10% { transform: translate(-2px, 1px) rotate(-1.2deg); }
    30% { transform: translate(2px, -1px) rotate(1deg); }
    50% { transform: translate(-2px, -1px) rotate(-0.8deg); }
    70% { transform: translate(2px, 1px) rotate(0.9deg); }
    90% { transform: translate(-1px, 0) rotate(-0.4deg); }
    100% { transform: none; }
  }

  /* ---------- 伪装背破格升腾 ---------- */
  .flip-slot.tb-crack .flip-back { animation: tbCrack 0.52s ease both; }
  @keyframes tbCrack {
    0% { filter: brightness(1); }
    30% { filter: brightness(2.3) saturate(1.45); }
    55% { filter: brightness(1.55); }
    100% { filter: brightness(1); }
  }
  .flip-slot.tb-crack .tb-emblem { animation: tbEmblemSwap 0.52s ease both; }
  @keyframes tbEmblemSwap {
    0% { transform: scale(1); }
    35% { transform: scale(1.4) rotate(9deg); filter: brightness(2.2); }
    100% { transform: scale(1); }
  }

  /* ---------- 三段式剧场附加态 ---------- */
  #theaterOverlay.cer-auto { cursor: default; }
  #theaterOverlay.cer-auto .theater-continue { display: none; }
  #theaterOverlay.cer-prebuild .theater-act1 { opacity: 0; transform: scale(0.94); }
  #theaterOverlay.cer-build .theater-circle-wrap { filter: drop-shadow(0 0 28px var(--th-glow, rgba(253,224,71,0.6))); }
  #theaterOverlay.cer-leaving { animation: cerFadeOut 0.4s ease forwards; pointer-events: none; }
  @keyframes cerFadeOut { to { opacity: 0; } }

  /* ---------- 名字 cut-in（第二幕） ---------- */
  #theaterRevealName.cutin-go { animation: cerCutin 0.66s cubic-bezier(.16,1,.3,1) both; }
  @keyframes cerCutin {
    0% { opacity: 0; transform: translateX(-46px) skewX(-8deg); clip-path: inset(0 100% 0 0); filter: brightness(2.4); }
    55% { opacity: 1; clip-path: inset(0 0 0 0); }
    100% { opacity: 1; transform: none; clip-path: inset(0 0 0 0); filter: none; }
  }
  .cer-name-streak::after {
    content: ""; position: absolute; left: -6%; right: -6%; top: 52%; height: 2px;
    background: linear-gradient(90deg, transparent, rgba(255,255,255,0.92), transparent);
    transform: scaleX(0); transform-origin: left;
    animation: cerStreak 0.55s 0.08s ease both; pointer-events: none;
  }
  @keyframes cerStreak {
    0% { transform: scaleX(0); opacity: 1; }
    70% { transform: scaleX(1); opacity: 1; }
    100% { transform: scaleX(1); opacity: 0; }
  }

  /* ---------- 跳过按钮 ---------- */
  #tenSkipBtn { position: relative; }
  #tenSkipBtn::after {
    content: ""; position: absolute; inset: -3px; border-radius: inherit; pointer-events: none;
    border: 1px solid rgba(255,255,255,0.22); opacity: 0;
    animation: cerSkipPulse 2.2s ease-in-out infinite;
  }
  @keyframes cerSkipPulse { 0%, 100% { opacity: 0; } 50% { opacity: 0.7; } }

  /* ---------- 详情弹窗：立绘倾斜 + glare + 名字 cut-in ---------- */
  .detail-art.cer-tilt-wrap { position: relative; perspective: 900px; }
  .detail-art.cer-tilt-wrap img {
    transform: rotateX(var(--tilt-x, 0deg)) rotateY(var(--tilt-y, 0deg));
    transition: transform 0.16s ease-out; will-change: transform;
  }
  .detail-art.cer-tilt-wrap::after {
    content: ""; position: absolute; inset: 0; pointer-events: none; z-index: 2;
    background: radial-gradient(circle at var(--mx, 50%) var(--my, 35%), rgba(255,255,255,0.26), transparent 55%);
    mix-blend-mode: overlay; opacity: 0; transition: opacity 0.2s ease;
  }
  .detail-art.cer-tilt-wrap:hover::after { opacity: 1; }
  .sakura-name-cutin { animation: cerCutin 0.6s cubic-bezier(.16,1,.3,1) both; display: inline-block; }

  /* ---------- 移动端 & 弱动效 ---------- */
  @media (max-width: 780px) {
    .flip-back.tb .tb-frame { inset: 6px; }
    .flip-back.tb .tb-emblem { width: 44px; height: 44px; margin: -22px 0 0 -22px; font-size: 18px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .flip-back.tb .tb-sparks i, .flip-back.tb-SSR::before { animation: none !important; opacity: 0.6; }
    .flip-slot.tb-tremor .flip-inner { animation: none; }
    .ten-board .flip-slot:nth-child(even) { animation-name: cardDealIn; }
    #tenSkipBtn::after { animation: none; }
  }
  `;

  /* ==================== 背板构建 ==================== */
  function slotHtml(item, idx) {
    const r = item.card.rarity;
    const bt = disguises[idx] || r;               // 背饰稀有度（可能被伪装）
    const trueR = r;
    const hintClass = (bt === "SSR" || bt === "UR" || bt === "MR") ? `hint-${bt}` : (bt === "SR" ? "hint-SR" : "");
    const glowClass = r === "SR" ? "sr-glow" : r === "SSR" ? "ssr-glow" : r === "UR" ? "ur-glow" : r === "MR" ? "mr-glow" : "";
    const st = H.state;
    const lv = (st.owned[item.card.id] && st.owned[item.card.id].level) || 1;
    const imgUrl = H.getCardImageUrl(item.card);
    const fallbackUrl = H.makeSvgPlaceholder(item.card.name, r);
    const ksMeta = ["SSR", "UR", "MR"].includes(r) ? H.KeepsakeSVG.getMeta(item.card) : null;
    const sparkN = bt === "SSR" ? 4 : bt === "UR" ? 6 : bt === "MR" ? 8 : 0;
    const sparks = sparkN
      ? `<div class="tb-sparks">${"<i></i>".repeat(sparkN)}</div>` : "";
    const delayMs = Math.round((T.dealStartDelay + idx * T.dealStagger) * speedScale());
    return `
      <div class="flip-slot r-${r} ${glowClass}" data-idx="${idx}" style="--deal-delay:${delayMs}ms">
        <div class="flip-inner">
          <div class="flip-face flip-back tb tb-${bt} ${hintClass}" data-true="${trueR}">
            <div class="tb-texture" style="background-image:url('${H.PACK_COVER_URL}')"></div>
            <div class="tb-weave"></div>
            <div class="tb-frame"><i></i><i></i><i></i><i></i></div>
            <div class="tb-emblem"><span>${EMBLEM[bt]}</span></div>
            ${sparks}
            <div class="holo-glare"></div>
          </div>
          <div class="flip-face flip-front r-${r}">
            <div class="flip-front-art">
              <span class="r-badge rb-${r}">${r}</span>
              ${item.isNew ? `<span class="new-badge">NEW</span>` : `<span class="own-badge">+${item.refund}✨</span>`}
              <img src="${imgUrl}" referrerpolicy="no-referrer" alt="${H.escapeHtml(item.card.name)}"
                   onerror="this.onerror=null;this.src='${fallbackUrl}'" />
              ${ksMeta && (ksMeta.html || ksMeta.svg) ? `<div class="card-ks-corner r-${r}" title="${H.escapeHtml(ksMeta.label)}">${ksMeta.html || ksMeta.svg}</div>` : ""}
              <div class="holo-glare"></div>
            </div>
            <div class="flip-front-meta">
              <div class="flip-front-name">${H.escapeHtml(item.card.name)}</div>
              <div class="flip-front-sub">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${H.escapeHtml(item.card.work)}</span>
                <span>Lv.${lv}</span>
              </div>
            </div>
          </div>
        </div>
      </div>`;
  }

  function open(newBatch, hooks) {
    teardown();
    H = hooks;
    batch = newBatch;
    grid = $("flipGrid");
    slots = [];
    phase = "dealing";
    locked = true;
    streak = 0;
    settleFlag = false;
    disguises = batch.map(it => {
      const r = it.card.rarity;
      return (r === "UR" || r === "MR") && Math.random() < T.disguiseChance ? "SR" : null;
    });

    grid.className = (batch.length === 1 ? "flip-grid single" : "flip-grid") + " ten-board";
    grid.innerHTML = batch.map((item, idx) => slotHtml(item, idx)).join("");
    slots = Array.from(grid.querySelectorAll(".flip-slot"));

    ensureSkipBtn();
    bindSlots();
    bindSwipe();
    H.renderBatchSummaryBar();
    updateActionBtns();
    $("gachaOverlay").classList.add("show");

    // 发牌节奏：逐张轻拨弦 + 落定解锁
    const sc = speedScale();
    batch.forEach((_, i) => tenTimer(Math.round((T.dealStartDelay + i * T.dealStagger) * sc), () => dealTick(i)));
    tenTimer(Math.round((T.dealStartDelay + (batch.length - 1) * T.dealStagger + T.dealSettleMs) * sc), () => {
      if (phase !== "dealing") return;
      phase = "picking";
      locked = false;
      updateActionBtns();
    });
    bindVisibility();
  }

  function ensureSkipBtn() {
    let btn = $("tenSkipBtn");
    if (!btn) {
      btn = document.createElement("button");
      btn.className = "btn-soft";
      btn.id = "tenSkipBtn";
      btn.type = "button";
      btn.textContent = "⏭ 跳过 · 直接结算";
      const fa = $("flipAllBtn");
      if (fa && fa.parentNode) fa.parentNode.insertBefore(btn, fa);
      btn.addEventListener("click", () => skipToSettle());
    }
    btn.style.display = "none";
  }

  function updateActionBtns() {
    const btn = $("tenSkipBtn");
    if (!btn) return;
    const has = batch.some(it => !it.flipped);
    const show = batch.length > 1 && has && phase !== "idle" && phase !== "dealing";
    btn.style.display = show ? "" : "none";
    btn.disabled = phase === "settling" && settleFlag;
  }

  /* ==================== 槽位绑定（tiltCard + 点击） ==================== */
  function bindSlots() {
    slots.forEach(el => {
      const idx = Number(el.dataset.idx);
      attachTilt(el, { max: 9 });
      el.addEventListener("click", () => onSlotTap(idx));
    });
  }

  function onSlotTap(idx) {
    const it = batch[idx];
    if (!it) return;
    if (it.flipped) {
      if (!locked) H.openDetail(it.card.id);
      return;
    }
    if (locked || phase !== "picking") return;
    (async () => {
      locked = true;
      try {
        if (disguises[idx]) await crackDisguise(idx);
        const r = it.card.rarity;
        if (shouldSkipTheater(it)) {
          H.revealCardDom(idx, ++streak);
        } else if (r === "UR" || r === "MR") {
          await runCeremony(idx);
        } else if (r === "SSR") {
          await playClassic(idx, hasHighAfter(idx));
        } else {
          H.revealCardDom(idx, ++streak);
        }
      } finally {
        if (slots[idx]) slots[idx].classList.remove("tb-tremor");
        settleFlag = false;
        locked = false;
        phase = "picking";
        updateActionBtns();
      }
    })();
  }

  /* 伪装背破格：SR 外观 → 真阶升腾 */
  async function crackDisguise(idx) {
    const slot = slots[idx];
    const back = slot.querySelector(".flip-back");
    const trueR = batch[idx].card.rarity;
    const fakeR = disguises[idx];
    slot.classList.add("tb-crack");
    try { H.SFX.ripUpgradeCrack(); } catch (e) {}
    await wait(Math.round(T.crackMs * 0.5 * speedScale()));
    if (back) {
      back.classList.remove(`tb-${fakeR}`);
      back.classList.add(`tb-${trueR}`);
      back.classList.remove(`hint-${fakeR}`);
      if (trueR === "UR" || trueR === "MR" || trueR === "SSR") back.classList.add(`hint-${trueR}`);
      const em = back.querySelector(".tb-emblem span");
      if (em) em.textContent = EMBLEM[trueR];
      const sparks = back.querySelector(".tb-sparks");
      if (!sparks && (trueR === "MR" || trueR === "UR" || trueR === "SSR")) {
        // SSR+ 才补微粒
        const n = trueR === "MR" ? 8 : trueR === "UR" ? 6 : 4;
        back.insertAdjacentHTML("beforeend", `<div class="tb-sparks">${"<i></i>".repeat(n)}</div>`);
      }
    }
    const rect = slot.getBoundingClientRect();
    H.FX.tearDust(rect.left + rect.width / 2, rect.top + rect.height / 2, trueR, { count: 14 });
    await wait(Math.round(T.crackMs * 0.5 * speedScale()));
    slot.classList.remove("tb-crack");
  }

  /* ==================== 一滑连翻手势 ==================== */
  function bindSwipe() {
    grid.onpointerdown = e => {
      if (e.target.closest("button")) return;
      window._sakuraCerSwipe.active = true;
      streak = 0;
    };
    grid.onpointermove = e => {
      if (!window._sakuraCerSwipe.active || locked) return;
      const hit = document.elementFromPoint(e.clientX, e.clientY);
      const slot = hit && hit.closest("#flipGrid .flip-slot");
      if (!slot) return;
      const idx = Number(slot.dataset.idx);
      const it = batch[idx];
      if (!it || it.flipped) return;
      if (isHigh(it.card.rarity)) {
        if (shouldSkipTheater(it) && !disguises[idx]) {
          // 仅 NEW 模式下，无伪装重复高阶卡直接原地炫光翻开不中断连翻
          H.revealCardDom(idx, ++streak);
          updateActionBtns();
        } else {
          // 遇高阶剧场或伪装破格停住滑动
          window._sakuraCerSwipe.active = false;
          onSlotTap(idx);
        }
      } else {
        H.revealCardDom(idx, ++streak);
        updateActionBtns();
      }
    };
    if (!window._sakuraCerSwipeBound) {
      window._sakuraCerSwipeBound = true;
      window._sakuraCerSwipe = { active: false };
      const end = () => { window._sakuraCerSwipe.active = false; };
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
    }
  }

  /* ==================== 经典二段式剧场（SSR 保留 / 队列共用） ==================== */
  async function playClassic(idx, showSkip) {
    const it = batch[idx];
    const p = H.playClassicTheater(it.card, showSkip, it.isNew);
    if (showSkip) {
      // 包一层跳过按钮：置结算旗标后走原 finishAll（清剧场 + resolve）
      const sb = $("theaterSkipQueueBtn");
      const prev = sb.onclick;
      sb.onclick = e => {
        e.stopPropagation();
        settleFlag = true;
        if (prev) prev(e);
      };
    }
    await p;
    if (it.flipped) return;
    H.revealCardDom(idx, ++streak);
  }

  /* ==================== UR/MR 三段式插入演出 ==================== */
  function tempoK() {
    try {
      const t = H.audio && H.audio.cfg && H.audio.cfg.epicTempo;
      return 1 / Math.max(0.5, t || 1);
    } catch (e) { return 1; }
  }

  function runCeremony(idx) {
    return new Promise(resolve => {
      const it = batch[idx];
      const card = it.card;
      const r = card.rarity;
      const slot = slots[idx];
      const k = tempoK();
      cerCtx = { idx, slot, card, r, resolve, t0: performance.now(), tapped: false, landed: false };
      phase = "ceremony";

      const ov = $("theaterOverlay");
      const tFlash = $("theaterFlash");
      const sb = $("theaterSkipQueueBtn");
      const showSkip = hasHighAfter(idx);

      /* ---- 第一幕 · Intro：背震 + 定音 ---- */
      slot.classList.add("tb-tremor");
      H.SFX.theaterCue(r);
      H.Haptics.theater(r);

      tenTimer(Math.round(T.introTheaterIn * k), () => {
        fillTheaterAct(card, it.isNew, r);
        ov.className = `show ${cls(r)} cer-auto cer-prebuild`;
        sb.style.display = showSkip ? "inline-flex" : "none";
        sb.onclick = e => { e.stopPropagation(); onCeremonySkip(); };
        ov.onclick = () => { if (cerCtx) cerCtx.tapped = true; };
        H.TheaterFX.start(r);
        H.FX.edgeFlash(r);
      });

      /* ---- 第二幕 · Build：信物召唤 + ribbon 收束 + 竖琴 ---- */
      tenTimer(Math.round(T.buildAt * k), () => {
        if (!cerCtx) return;
        ov.classList.remove("cer-prebuild");
        ov.classList.add("cer-build");
        restartKsAnim();
        const F = window.SakuraFX;
        const cx = window.innerWidth / 2, cy = window.innerHeight * 0.44;
        if (F) {
          try {
            F.ring(cx, cy, {
              r0: Math.min(window.innerWidth, window.innerHeight) * 0.56, r1: 64,
              span: 0.5, lw: 2, color: TIER_RING[r] || "#fde68a", delay: 0, echo: false,
            });
            F.ribbon({ kind: "sweep", tier: r, delay: 0.05 });
            F.ribbon({ kind: "sweep", tier: r, delay: 0.4 });
          } catch (e) {}
        }
        startQuote(card);
      });

      /* ---- 第三幕 · Drop & Land：落幅（自动 @2.35k 或点屏提前） ---- */
      const doLand = early => {
        if (!cerCtx || cerCtx.landed) return;
        cerCtx.landed = true;
        clearQuote();
        const cx = window.innerWidth / 2, cy = window.innerHeight * 0.44;
        ov.classList.remove("cer-build");
        ov.classList.add("phase-reveal");
        tFlash.classList.add("burst");
        tenTimer(170, () => tFlash.classList.remove("burst"));
        H.TheaterFX.burst(r);
        H.SFX.theaterReveal(r);           // 提前点 → hush+epicLand；自动 → 重音点缀
        H.Haptics.ripBurst(r);
        H.FX.shockwave(cx, cy, r);
        H.FX.petalRain(r, r === "MR" ? 46 : 30, { centerX: cx, width: window.innerWidth * 0.92 });
        H.FX.edgeFlash(r);
        const F = window.SakuraFX;
        if (F) { try { F.ringStack(cx, cy, r, 3, 0.12, 1.15); } catch (e) {} }
        // 名字 cut-in
        const nameEl = $("theaterRevealName");
        nameEl.classList.remove("cutin-go");
        void nameEl.offsetWidth;
        nameEl.classList.add("cutin-go");
        nameEl.classList.add("cer-name-streak");
        const holdMs = Math.round((early ? T.holdAfterLand * T.holdEarly : T.holdAfterLand) * k);
        tenTimer(holdMs, exitCeremony);
      };

      tenTimer(Math.round(T.landAt * k), () => doLand(false));

      // 点屏提前落幅轮询（最短 Build 守护，按 tempoK 等比缩放）
      const pollTap = () => {
        if (!cerCtx || cerCtx.landed) return;
        if (cerCtx.tapped && performance.now() - cerCtx.t0 >= Math.round(T.earlyLandMin * k)) { doLand(true); return; }
        tenTimer(110, pollTap);
      };
      tenTimer(Math.round(T.buildAt * k), pollTap);

      cerCtx.exit = exitCeremony;

      function exitCeremony() {
        if (!cerCtx) return;
        ov.classList.add("cer-leaving");
        clearQuote();
        tenTimer(Math.round((T.leaveFade + T.returnToBoard) * speedScale()), () => {
          if (!cerCtx) return;
          const ctx = cerCtx;
          hideTheaterNow();
          ctx.slot.classList.remove("tb-tremor");
          cerCtx = null;
          H.revealCardDom(ctx.idx, ++streak);
          updateActionBtns();
          ctx.resolve();
        });
      }
    });
  }

  /* 剧场 act1/act2 填充（与经典剧场同一套 DOM，去掉等待点击语义） */
  function fillTheaterAct(card, isNew, r) {
    const ksMeta = H.KeepsakeSVG.getMeta(card);
    $("theaterKeepsakeArt").innerHTML = ksMeta.html || ksMeta.svg;
    if (r === "MR") {
      $("theaterTag").textContent = "👑 MR · 盛夏华彩典藏降临";
      $("theaterKsTitle").textContent = `典藏圣物 · ${ksMeta.label}`;
    } else {
      $("theaterTag").textContent = "✨ UR · 命运信物契约";
      $("theaterKsTitle").textContent = `命运信物 · ${ksMeta.label}`;
    }
    $("theaterQuote").textContent = "";
    $("theaterName").textContent = `??? · ${card.work}`;

    const pImg = $("theaterPortraitImg");
    const imgUrl = H.getCardImageUrl(card);
    const fbUrl = H.makeSvgPlaceholder(card.name, r);
    pImg.onerror = () => { pImg.onerror = null; pImg.src = fbUrl; };
    pImg.referrerPolicy = "no-referrer";
    pImg.src = imgUrl;
    pImg.alt = card.name;
    $("theaterRevealTag").textContent =
      r === "MR" ? `👑 MR · 盛夏典藏${isNew ? " · NEW" : ""}` : `✨ UR · 经典女主${isNew ? " · NEW" : ""}`;
    $("theaterPortraitKs").innerHTML = ksMeta.html || ksMeta.svg;
    $("theaterRevealName").textContent = card.name;
    $("theaterRevealName").classList.remove("cer-name-streak");
    $("theaterRevealMeta").textContent = `${card.work} · ${card.studio || "名社精选"} · ${card.year || ""}`;
    const thPill = $("theaterRevealThemePill");
    if (r === "MR" && card.themeName) {
      thPill.style.display = "inline-flex";
      thPill.textContent = isNew ? `🎨 已解锁专属典藏主题「${card.themeName}」` : `🎨 专属主题「${card.themeName}」`;
    } else {
      thPill.style.display = "none";
    }
  }

  function startQuote(card) {
    clearQuote();
    const qEl = $("theaterQuote");
    const full = `「${card.quote}」`;
    let ci = 0;
    quoteTimer = setInterval(() => {
      ci += 1;
      qEl.textContent = full.slice(0, ci);
      if (ci >= full.length) clearQuote();
    }, Math.max(12, Math.round(T.quoteCharMs * speedScale())));
  }
  function clearQuote() {
    if (quoteTimer) { clearInterval(quoteTimer); quoteTimer = 0; }
    if (H && cerCtx) {
      const q = $("theaterQuote");
      if (q && !q.textContent) q.textContent = `「${cerCtx.card.quote}」`;
    }
  }

  function restartKsAnim() {
    const stage = document.querySelector("#theaterOverlay .theater-ks-stage");
    if (!stage) return;
    stage.style.animation = "none";
    void stage.offsetWidth;
    stage.style.animation = "";
  }

  /* 三段式进行中的跳过（剧场跳过按钮） */
  function onCeremonySkip() {
    settleFlag = true;
    if (!cerCtx) return;
    const { idx, slot, resolve } = cerCtx;
    clearTimers();
    clearQuote();
    hideTheaterNow();
    slot.classList.remove("tb-tremor");
    cerCtx = null;
    H.revealCardDom(idx, ++streak);
    updateActionBtns();
    resolve();
  }

  function hideTheaterNow() {
    const ov = $("theaterOverlay");
    if (!ov) return;
    ov.className = "";
    const nm = $("theaterRevealName");
    if (nm) nm.classList.remove("cutin-go", "cer-name-streak");
    const sb = $("theaterSkipQueueBtn");
    if (sb) { sb.style.display = "none"; sb.onclick = null; }
    ov.onclick = null;
    if (H && H.TheaterFX) { try { H.TheaterFX.stop(); } catch (e) {} }
  }

  /* ==================== 一键全翻（队列驱动） ==================== */
  async function flipAll() {
    if (!H || phase === "settling" || phase === "ceremony") return;
    const un = batch.map((it, i) => ({ it, i })).filter(x => !x.it.flipped);
    if (!un.length) return;
    try { H.state.stats.flipAllUses += 1; } catch (e) {}
    phase = "settling";
    locked = true;
    settleFlag = false;
    updateActionBtns();

    for (const { it, i } of un) {
      if (settleFlag) break;
      const r = it.card.rarity;
      if (shouldSkipTheater(it)) {
        if (disguises[i]) await crackDisguise(i);
        H.revealCardDom(i, ++streak);
        await wait(Math.round(180 * speedScale()));
      } else if (r === "UR" || r === "MR") {
        if (disguises[i]) await crackDisguise(i);
        await runCeremony(i);
      } else if (r === "SSR") {
        await playClassic(i, hasHighAfter(i));
      } else {
        H.revealCardDom(i, ++streak);
        await wait(flipGapFor(r));
      }
      updateActionBtns();
    }

    if (settleFlag) {
      batch.forEach((it, i) => {
        if (!it.flipped) H.revealCardDom(i, ++streak);
      });
    }
    settleFlag = false;
    H.renderBatchSummaryBar();
    H.renderAll();
    phase = "picking";
    locked = false;
    updateActionBtns();
  }

  /* ==================== 跳过 · 直接结算 ==================== */
  async function skipToSettle() {
    if (phase === "settling") { settleFlag = true; return; }
    if (phase !== "picking" && phase !== "ceremony") return;
    settleFlag = true;
    if (cerCtx) onCeremonySkip();         // 同步：收剧场 + 翻当前卡 + resolve
    locked = true;
    phase = "settling";
    updateActionBtns();
    for (const it of batch) {
      if (settleFlag === false && phase !== "settling") break;
      const i = batch.indexOf(it);
      if (!it.flipped) {
        H.revealCardDom(i, ++streak);
        await wait(Math.round(T.settleStagger * speedScale()));
      }
    }
    settleFlag = false;
    H.renderBatchSummaryBar();
    H.renderAll();
    phase = "picking";
    locked = false;
    updateActionBtns();
  }

  /* ==================== 切后台快进（无残留音画） ==================== */
  function bindVisibility() {
    if (visBound) return;
    visBound = true;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) return;
      if (phase === "ceremony" || phase === "settling") fastForward();
    });
  }
  function fastForward() {
    if (cerCtx) {
      const { idx, slot, resolve } = cerCtx;
      clearTimers();
      clearQuote();
      hideTheaterNow();
      if (slot) slot.classList.remove("tb-tremor");
      cerCtx = null;
      H.revealCardDom(idx, ++streak);
      resolve();
    }
    settleFlag = true;
    batch.forEach((it, i) => { if (!it.flipped) H.revealCardDom(i, ++streak); });
    // settleFlag 由 flipAll 循环 / onSlotTap finally / skipToSettle 复位
    H.renderBatchSummaryBar();
    H.renderAll();
    updateActionBtns();
  }

  /* ==================== 清理 ==================== */
  function teardown() {
    clearTimers();
    clearQuote();
    cerCtx = null;
    hideTheaterNow();
    slots.forEach(s => s.classList.remove("tb-tremor", "tb-crack"));
    if (grid) { grid.onpointerdown = null; grid.onpointermove = null; }
    slots = [];
    batch = [];
    phase = "idle";
    locked = false;
    settleFlag = false;
    H = null;
  }

  /* ==================== tiltCard：指针跟随 3D 倾斜 + glare ==================== */
  function attachTilt(el, opts) {
    if (!el || coarse() || reduced()) return;
    const max = (opts && opts.max) || 9;
    let raf = 0, px = 0.5, py = 0.5;
    const apply = () => {
      raf = 0;
      el.style.setProperty("--tilt-y", `${((px - 0.5) * max * 2).toFixed(1)}deg`);
      el.style.setProperty("--tilt-x", `${((0.5 - py) * max * 1.5).toFixed(1)}deg`);
      el.style.setProperty("--tilt-y-f", `${((px - 0.5) * max * 1.1).toFixed(1)}deg`);
      el.style.setProperty("--mx", `${(px * 100).toFixed(1)}%`);
      el.style.setProperty("--my", `${(py * 100).toFixed(1)}%`);
    };
    el.addEventListener("pointermove", e => {
      if (e.pointerType === "touch") return;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      px = (e.clientX - rect.left) / rect.width;
      py = (e.clientY - rect.top) / rect.height;
      if (!raf) raf = requestAnimationFrame(apply);
    });
    el.addEventListener("pointerleave", () => {
      el.style.setProperty("--tilt-y", "0deg");
      el.style.setProperty("--tilt-x", "0deg");
      el.style.setProperty("--tilt-y-f", "0deg");
    });
  }

  /* 详情弹窗增强：立绘倾斜 + glare + 名字 cut-in */
  function enhanceDetail(artEl, nameEl) {
    if (artEl) {
      artEl.classList.add("cer-tilt-wrap");
      attachTilt(artEl, { max: 7 });
    }
    if (nameEl) {
      nameEl.classList.remove("sakura-name-cutin");
      void nameEl.offsetWidth;
      nameEl.classList.add("sakura-name-cutin");
    }
  }

  /* ==================== 导出 ==================== */
  injectCss();
  window.SakuraCeremony = {
    version: VERSION,
    supports(b) { return Array.isArray(b) && b.length > 0 && !!document.getElementById("flipGrid"); },
    open,
    flipAll,
    skipToSettle,
    busy() { return phase !== "idle" && phase !== "picking"; },
    active() { return phase !== "idle"; },
    teardown,
    attachTilt,
    enhanceDetail,
  };
})();