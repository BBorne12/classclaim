// The Streak card's Easter egg. Pull the card up and a line drops from it to the floor. Keep pulling
// and a stick figure runs in, jumps, grabs the line and swings from it. How far you pull picks his
// frame, so a slow pull plays it slowly and a fast one plays it fast. Let go and the card falls back:
// he either turns around and runs off, or drops, lands, dusts himself off and jogs away.
// He's drawn in code (no images), so the same figure can show up elsewhere in the app later.

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);

// Bone lengths at scale 1. Standing, he's about 60px tall.
const BONE = { torso: 20, neck: 3, head: 5.5, upper: 11, fore: 10, thigh: 13, shin: 13 };

// A pose: torso lean (0 = upright, + = forward); limb angles measured from straight down (+ = forward);
// knees bend back, elbows bend forward. l = near side, r = far side.
export const POSES = {
  stand: { lean: 0, hl: 0.05, kl: 0.06, hr: -0.05, kr: 0.06, sl: 0.14, el: 0.2, sr: -0.12, er: 0.2 },
  crouch: { lean: 0.5, hl: 1.25, kl: 2.15, hr: 1.05, kr: 1.95, sl: -0.95, el: 0.3, sr: -1.15, er: 0.3 },
  // Reaching up and hanging: arms in a V around the head, hands together above it.
  jump: { lean: 0.08, hl: 0.4, kl: 0.55, hr: -0.15, kr: 0.95, sl: Math.PI - 0.55, el: 0.9, sr: Math.PI + 0.55, er: -0.9 },
  hang: { lean: 0, hl: 0.14, kl: 0.25, hr: -0.08, kr: 0.45, sl: Math.PI - 0.6, el: 1.03, sr: Math.PI + 0.6, er: -1.03 },
  fall: { lean: -0.12, hl: 0.45, kl: 0.8, hr: -0.3, kr: 0.45, sl: 2.3, el: 0.6, sr: 3.9, er: 0.6 },
  land: { lean: 0.38, hl: 1.0, kl: 1.75, hr: 0.85, kr: 1.6, sl: 0.95, el: 0.4, sr: 0.7, er: 0.4 },
};

// One running frame; phase advances one full stride per 2π.
export function runPose(phase) {
  const s = Math.sin(phase), c = Math.cos(phase);
  return {
    lean: 0.24,
    hl: 0.7 * s, kl: 0.2 + 1.25 * Math.max(0, c),
    hr: -0.7 * s, kr: 0.2 + 1.25 * Math.max(0, -c),
    sl: -0.85 * s, el: 1.45, sr: 0.85 * s, er: 1.45,
  };
}

export function mixPose(a, b, t) {
  const o = {};
  for (const k in a) o[k] = lerp(a[k], b[k], t);
  return o;
}

// Joint positions relative to the hip (y down), at scale 1. facing: 1 = right, -1 = left.
function bones(p, facing) {
  const dn = (a, len) => [Math.sin(a) * len * facing, Math.cos(a) * len];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const hip = [0, 0];
  const neck = [Math.sin(p.lean) * BONE.torso * facing, -Math.cos(p.lean) * BONE.torso];
  const head = add(neck, [Math.sin(p.lean) * (BONE.neck + BONE.head) * facing, -Math.cos(p.lean) * (BONE.neck + BONE.head)]);
  const leg = (h, k) => { const knee = add(hip, dn(h, BONE.thigh)); return [knee, add(knee, dn(h - k, BONE.shin))]; };
  const arm = (s, e) => { const elbow = add(neck, dn(s, BONE.upper)); return [elbow, add(elbow, dn(s + e, BONE.fore))]; };
  const [kneeL, footL] = leg(p.hl, p.kl), [kneeR, footR] = leg(p.hr, p.kr);
  const [elbowL, handL] = arm(p.sl, p.el), [elbowR, handR] = arm(p.sr, p.er);
  return { hip, neck, head, kneeL, footL, kneeR, footR, elbowL, handL, elbowR, handR };
}

// Where the figure's points land on screen: scaled by s, turned by rot around the hip, hip at (x, y).
export function figure(pose, { x, y, s = 1, facing = 1, rot = 0 }) {
  const b = bones(pose, facing), c = Math.cos(rot), sn = Math.sin(rot), out = {};
  for (const k in b) {
    const px = b[k][0] * s, py = b[k][1] * s;
    out[k] = [x + px * c - py * sn, y + px * sn + py * c];
  }
  return out;
}

export function drawFigure(ctx, f, s, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.6 * s;
  ctx.lineCap = ctx.lineJoin = "round";
  ctx.beginPath();
  const path = (...pts) => { ctx.moveTo(...pts[0]); for (const p of pts.slice(1)) ctx.lineTo(...p); };
  path(f.footR, f.kneeR, f.hip, f.kneeL, f.footL);
  path(f.hip, f.neck);
  path(f.handR, f.elbowR, f.neck, f.elbowL, f.handL);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(f.head[0], f.head[1], BONE.head * s, 0, Math.PI * 2);
  ctx.stroke();
}

const lowestFoot = (f) => Math.max(f.footL[1], f.footR[1]);
const grip = (f) => [(f.handL[0] + f.handR[0]) / 2, Math.min(f.handL[1], f.handR[1])];

// The progress points of a pull (0 → 1): line drops in, he runs in, crouches, jumps, grabs.
const P_LINE = 0.18, P_RUN = 0.62, P_CROUCH = 0.7, P_GRAB = 0.86;
const G = 2400; // falling, px/s²

// Attach the egg to the Streak card. Returns a cleanup function.
export function hangEgg(card) {
  if (!card) return () => {};
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let base = "";              // the card's own resting transform (centred card, or a bottom sheet on phones)

  let canvas = null, ctx = null, raf = 0, last = 0;
  let ptr = null;            // the pointer being watched: { id, x0, y0, active }
  let p = 0, lift = 0, liftV = 0, cardX = 0, dragging = false, reveal = 0;
  let geo = null;            // measured when a pull starts: card centre, card bottom at rest, floor, rope length, scale
  let rope = { th: 0, om: 0 }; // the line's own swing when nobody's on it
  let pivotVx = 0, prevPivotX = null, ax = 0, color = "#111";
  const guy = { mode: "scrub", x: 0, y: 0, vx: 0, vy: 0, t: 0, phase: 0, facing: 1, rot: 0, pose: POSES.stand, th: 0, om: 0, seen: false };

  const measure = () => {
    if (!card.style.transform) { const t = getComputedStyle(card).transform; base = t && t !== "none" ? t : ""; }
    const r = card.getBoundingClientRect();
    const floor = innerHeight - 16;
    const s = clamp(innerHeight / 760, 0.85, 1.25);
    const bottom = r.bottom + lift;
    const ropeLen = Math.max(60 * s, floor - 3 - bottom);
    // How high the card can go. On a short screen the card may reach the floor, so it goes higher there:
    // by the time he jumps (about 69% of the full lift) the line's end has to be well off the ground.
    const need = (bottom + ropeLen - (floor - 90 * s)) / 0.687;
    geo = { cx: r.left + r.width / 2 - cardX, bottom, floor, s, ropeLen, max: Math.min(Math.max(Math.min(innerHeight * 0.32, 280), need), innerHeight * 0.6) };
  };

  const pivot = () => [geo.cx + cardX, geo.bottom - lift];

  const ensureCanvas = () => {
    if (canvas) return;
    canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    Object.assign(canvas.style, { position: "fixed", inset: "0", zIndex: "40", pointerEvents: "none" });
    document.body.appendChild(canvas);
    ctx = canvas.getContext("2d");
    color = getComputedStyle(card).color || "#111";
  };

  const placeGrounded = (pose, x, facing = 1) => {
    const f = figure(pose, { x, y: 0, s: geo.s, facing });
    guy.x = x; guy.y = geo.floor - lowestFoot(f); guy.pose = pose; guy.facing = facing; guy.rot = 0;
  };

  // While pulling (and he hasn't grabbed yet), the pull decides his frame.
  const scrub = () => {
    const s = geo.s, [px, py] = pivot();
    const ropeEnd = Math.min(geo.floor - 2, py + geo.ropeLen);
    const jumpHand = grip(figure(POSES.jump, { x: 0, y: 0, s, facing: 1 }));
    const takeoff = px - jumpHand[0] - 26 * s;
    const runPhase = (x) => (x - takeoff) / (9 * s);
    guy.seen = p >= P_LINE;
    if (p < P_RUN) {
      const t = clamp((p - P_LINE) / (P_RUN - P_LINE));
      const x = lerp(-34 * s, takeoff, t);
      placeGrounded(mixPose(runPose(runPhase(x)), POSES.stand, ease(clamp((t - 0.9) / 0.1))), x);
    } else if (p < P_CROUCH) {
      const t = ease((p - P_RUN) / (P_CROUCH - P_RUN));
      placeGrounded(mixPose(POSES.stand, POSES.crouch, t), takeoff);
    } else if (p < P_GRAB) {
      const t = (p - P_CROUCH) / (P_GRAB - P_CROUCH);
      const pose = mixPose(POSES.crouch, POSES.jump, ease(clamp(t / 0.35)));
      const ground = geo.floor - lowestFoot(figure(POSES.jump, { x: 0, y: 0, s }));
      const reach = Math.min(ground - 20 * s, ropeEnd + 5 * s - jumpHand[1]);
      guy.x = lerp(takeoff, px - jumpHand[0], t);
      guy.y = lerp(ground, reach, 1 - (1 - t) * (1 - t));
      guy.pose = pose; guy.facing = 1; guy.rot = 0;
    } else {
      // Grabbed: from here he swings like a pendulum under the card.
      guy.mode = "hang";
      guy.th = 0;
      guy.om = calm ? 0 : 1.7;
    }
  };

  const ropeHangLen = () => geo.ropeLen - 5 * geo.s;

  const step = (dt) => {
    const s = geo.s;

    // The card: follows the pull, or falls back with a little bounce.
    if (!dragging) {
      liftV += G * 1.2 * dt;
      lift -= liftV * dt;
      if (lift <= 0) {
        lift = 0;
        liftV = liftV > 160 ? -liftV * 0.28 : 0;
      }
      cardX *= Math.exp(-dt * 14);
      if (Math.abs(cardX) < 0.3) cardX = 0;
    }
    card.style.transform = lift > 0.2 || cardX ? `${base} translate(${cardX.toFixed(1)}px, ${(-lift).toFixed(1)}px)` : "";

    const [px, py] = pivot();

    // The line: appears from the floor up as the pull starts, then goes back down once the card has settled.
    if (dragging) reveal = clamp(p / P_LINE);
    else if (lift === 0 && liftV === 0 && guy.mode !== "hang") reveal = Math.max(0, reveal - dt * 4);

    if (dragging && guy.mode === "gone" && p < P_LINE) guy.mode = "scrub";
    if (dragging && guy.mode === "scrub") scrub();

    if (guy.mode === "hang") {
      const L = ropeHangLen();
      const damp = calm ? 8 : 0.35;
      const alpha = -(1800 / L) * Math.sin(guy.th) - (clamp(ax, -6000, 6000) / L) * Math.cos(guy.th) - damp * guy.om;
      guy.om += alpha * dt;
      guy.th = clamp(guy.th + guy.om * dt, -1, 1);
      if (Math.abs(guy.th) === 1) guy.om *= -0.3;
      const gx = px + L * Math.sin(guy.th), gy = py + L * Math.cos(guy.th);
      const pose = { ...POSES.hang, hl: POSES.hang.hl - guy.om * 0.14, hr: POSES.hang.hr - guy.om * 0.1 };
      const hand = grip(figure(pose, { x: 0, y: 0, s, facing: 1, rot: -guy.th }));
      guy.x = gx - hand[0]; guy.y = gy - hand[1]; guy.pose = pose; guy.rot = -guy.th; guy.facing = 1;
      rope.th = guy.th; rope.om = guy.om;
      // Lowered until his feet touch the floor (or the card let go of): he drops off.
      const f = figure(pose, { x: guy.x, y: guy.y, s, facing: 1, rot: guy.rot });
      if (lowestFoot(f) >= geo.floor || !dragging) {
        guy.mode = "fall"; guy.t = 0;
        guy.vx = L * guy.om * Math.cos(guy.th);
        guy.vy = -L * guy.om * Math.sin(guy.th) + (dragging ? 0 : 60);
      }
    } else {
      // A free line swings itself still.
      const L = Math.max(20, geo.ropeLen);
      rope.om += (-(1800 / L) * Math.sin(rope.th) - (clamp(ax, -6000, 6000) / L) * Math.cos(rope.th) - 2.2 * rope.om) * dt;
      rope.th = clamp(rope.th + rope.om * dt, -1.2, 1.2);
    }

    if (guy.mode === "fall") {
      guy.t += dt;
      guy.vy += G * dt;
      guy.x += guy.vx * dt; guy.y += guy.vy * dt;
      guy.rot *= Math.exp(-dt * 8);
      guy.pose = mixPose(guy.pose, POSES.fall, clamp(dt * 8));
      const f = figure(guy.pose, { x: guy.x, y: guy.y, s, facing: guy.facing, rot: guy.rot });
      if (lowestFoot(f) >= geo.floor && guy.vy > 0) { guy.mode = "land"; guy.t = 0; guy.rot = 0; placeGrounded(POSES.land, guy.x, guy.facing); }
    } else if (guy.mode === "land") {
      guy.t += dt;
      placeGrounded(mixPose(POSES.land, POSES.stand, ease(clamp(guy.t / 0.3))), guy.x, guy.facing);
      if (guy.t > 0.32) { guy.mode = "dust"; guy.t = 0; }
    } else if (guy.mode === "dust") {
      guy.t += dt;
      const w = Math.sin(guy.t * 30);
      placeGrounded({ ...POSES.stand, lean: 0.28, sl: 0.35 + 0.3 * w, el: 1.1, sr: 0.3 - 0.3 * w, er: 1.1, kl: 0.15, kr: 0.15 }, guy.x, guy.facing);
      if (guy.t > 0.6) { guy.mode = "exit"; guy.t = 0; }
    } else if (guy.mode === "exit") {
      guy.t += dt;
      const speed = 250 * s * clamp(guy.t / 0.15, 0.3, 1);
      guy.x -= speed * dt;
      guy.phase += (speed * dt) / (9 * s);
      placeGrounded(runPose(guy.phase), guy.x, -1);
      if (guy.x < -50 * s) guy.mode = "gone";
    }
  };

  const draw = () => {
    const dpr = devicePixelRatio || 1, W = innerWidth, H = innerHeight;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      canvas.style.width = W + "px"; canvas.style.height = H + "px";
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const s = geo.s, [px, py] = pivot();

    // The line.
    if (reveal > 0 || guy.mode === "hang") {
      ctx.strokeStyle = color; ctx.lineWidth = 1.6 * s; ctx.lineCap = "round";
      ctx.beginPath();
      if (guy.mode === "hang") {
        const tail = ropeHangLen() + 2 * s;
        ctx.moveTo(px, py);
        ctx.lineTo(px + tail * Math.sin(guy.th), py + tail * Math.cos(guy.th));
      } else {
        const L = geo.ropeLen;
        let ex = px + L * Math.sin(rope.th), ey = py + L * Math.cos(rope.th);
        if (ey > geo.floor - 1) { ey = geo.floor - 1; }
        const top = [lerp(ex, px, reveal), lerp(ey, py, reveal)];
        ctx.moveTo(ex, ey); ctx.lineTo(top[0], top[1]);
      }
      ctx.stroke();
    }

    if (guy.seen && guy.mode !== "gone") {
      drawFigure(ctx, figure(guy.pose, { x: guy.x, y: guy.y, s, facing: guy.facing, rot: guy.rot }), s, color);
    }
  };

  const busy = () => dragging || lift > 0 || liftV !== 0 || reveal > 0 || (guy.seen && !["gone", "scrub"].includes(guy.mode));

  const frame = (now) => {
    const dt = Math.min(0.033, (now - last) / 1000 || 0.016);
    last = now;
    // How hard the card is being moved sideways: that's what sets him swinging.
    const x = geo.cx + cardX, v = prevPivotX == null ? 0 : (x - prevPivotX) / dt;
    ax = lerp(ax, prevPivotX == null ? 0 : (v - pivotVx) / dt, 0.5);
    pivotVx = v; prevPivotX = x;
    // Small steps keep the swing steady.
    for (let i = 0; i < 2; i++) step(dt / 2);
    draw();
    if (busy()) raf = requestAnimationFrame(frame);
    else stop();
  };

  const start = () => {
    ensureCanvas();
    if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
  };

  const stop = () => {
    cancelAnimationFrame(raf); raf = 0;
    card.style.transform = "";
    canvas?.remove(); canvas = null; ctx = null;
    if (guy.mode !== "hang") { guy.mode = "scrub"; guy.seen = false; }
    prevPivotX = null; pivotVx = 0; ax = 0; rope = { th: 0, om: 0 };
  };

  // Gestures: a mouse drag, or a finger. A long card scrolls first; the pull only starts once it's at the end.
  const begin = (id, x, y) => {
    if (ptr) return;
    ptr = { id, x0: x, y0: y, active: false };
  };
  const drag = (id, x, y, e) => {
    if (!ptr || id !== ptr.id) return;
    const dx = x - ptr.x0, dy = ptr.y0 - y;
    if (!ptr.active) {
      // A finger moving up on a card that can't scroll any further: don't let the page bounce.
      if (dy > 0 && e.type === "touchmove" && e.cancelable) e.preventDefault();
      if (dy > 10 && dy > Math.abs(dx)) {
        ptr.active = true;
        if (!geo || lift === 0) measure();
        // Caught while still falling: carry on from where the card is.
        ptr.y0 = y + (lift > 0 ? -geo.max * Math.log(1 - Math.min(0.99, lift / geo.max)) : 0);
        dragging = true;
        getSelection()?.removeAllRanges();
        card.style.userSelect = "none";
        start();
      } else if (Math.abs(dx) > 14 || dy < -14) { ptr = null; return; }
      else return;
    }
    if (e.cancelable) e.preventDefault();
    const pull = Math.max(0, ptr.y0 - y);
    const M = geo.max;
    lift = M * (1 - Math.exp(-pull / M));
    liftV = 0;
    cardX = Math.tanh(dx / 120) * 46;
    p = clamp(pull / (1.35 * M));
  };
  const end = (id) => {
    if (!ptr || id !== ptr.id) return;
    const was = ptr.active;
    ptr = null;
    if (!was) return;
    // A pull isn't a tap: don't let it click the link or button it started on.
    const eat = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
    addEventListener("click", eat, { capture: true, once: true });
    setTimeout(() => removeEventListener("click", eat, { capture: true }), 350);
    card.style.userSelect = "";
    dragging = false;
    liftV = 0;
    if (guy.mode === "scrub" && guy.seen) {
      if (p >= P_CROUCH) { guy.mode = "fall"; guy.vx = 70 * geo.s; guy.vy = -120 * geo.s; guy.t = 0; }
      else { guy.mode = "exit"; guy.t = 0; guy.phase = 0; }
    } else if (guy.mode === "scrub") guy.mode = "gone";
    p = 0;
  };
  const atEnd = () => card.scrollHeight - card.clientHeight - card.scrollTop <= 1;

  const pdown = (e) => { if (e.pointerType !== "touch" && e.isPrimary && e.button === 0) begin("p" + e.pointerId, e.clientX, e.clientY); };
  const pmove = (e) => drag("p" + e.pointerId, e.clientX, e.clientY, e);
  const pup = (e) => end("p" + e.pointerId);
  const tstart = (e) => { const t = e.changedTouches[0]; if (e.touches.length === 1 && atEnd()) begin("t" + t.identifier, t.clientX, t.clientY); };
  const tmove = (e) => { for (const t of e.changedTouches) drag("t" + t.identifier, t.clientX, t.clientY, e); };
  const tend = (e) => { for (const t of e.changedTouches) end("t" + t.identifier); };

  card.addEventListener("pointerdown", pdown);
  addEventListener("pointermove", pmove);
  addEventListener("pointerup", pup);
  addEventListener("pointercancel", pup);
  card.addEventListener("touchstart", tstart, { passive: true });
  card.addEventListener("touchmove", tmove, { passive: false });
  card.addEventListener("touchend", tend);
  card.addEventListener("touchcancel", tend);

  return () => {
    card.removeEventListener("pointerdown", pdown);
    removeEventListener("pointermove", pmove);
    removeEventListener("pointerup", pup);
    removeEventListener("pointercancel", pup);
    card.removeEventListener("touchstart", tstart);
    card.removeEventListener("touchmove", tmove);
    card.removeEventListener("touchend", tend);
    card.removeEventListener("touchcancel", tend);
    cancelAnimationFrame(raf); raf = 0;
    canvas?.remove();
    card.style.transform = "";
    card.style.userSelect = "";
  };
}
