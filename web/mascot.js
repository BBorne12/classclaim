// The ClassClaim stick figure's cameo in a class's details. Every so often, opening a class brings him
// out onto the AutoBook box to do a workout that fits the class: yoga poses, push-ups, a dance, a
// bike he rides off on, a dive into the box's top edge as if it were a pool. Tap him and he stops,
// turns to look at you (a shrug, hands on hips, a wave), then gets back to it.
// He's drawn in code, in the page's text color, on a canvas that only exists while he's out.

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);
const TAU = Math.PI * 2;
const osc = (t, per) => (1 - Math.cos((TAU * t) / per)) / 2; // 0 → 1 → 0 every `per` seconds
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const shuffle = (a) => a.map((v) => [Math.random(), v]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
const V2 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];

// ---------------------------------------------------------------------------
// The figure. Units are his own (standing, about 60 tall). The floor is y = 0, y goes down,
// and +x is the way he's facing (or the viewer's right in a front view).

const B = { torso: 20, neck: 3, head: 5.5, upper: 11, fore: 10, thigh: 13, shin: 13 };
const HIP = -25.5;

// Two-bone reach from a to target t. The middle joint goes the side `pref` points to.
function ik(a, t, l1, l2, pref) {
  const dx = t[0] - a[0], dy = t[1] - a[1], d0 = Math.hypot(dx, dy) || 0.001;
  const ux = dx / d0, uy = dy / d0;
  const d = clamp(d0, Math.abs(l1 - l2) + 0.01, l1 + l2 - 0.01);
  const along = (l1 * l1 - l2 * l2 + d * d) / (2 * d), h = Math.sqrt(Math.max(0, l1 * l1 - along * along));
  const px = -uy, py = ux, side = px * pref[0] + py * pref[1] >= 0 ? 1 : -1;
  return [[a[0] + ux * along + px * h * side, a[1] + uy * along + py * h * side], [a[0] + ux * d, a[1] + uy * d]];
}

// A pose is where the hip, hands and feet go, and how the torso leans; elbows and knees work themselves out.
// v: "s" side view, "f" front view (lean then tilts sideways). kp / ep: which way knees / elbows bend.
export const SIDE = { v: "s", hip: [0, HIP], lean: 0.04, fL: [2.5, 0], fR: [-2.5, 0], hL: [3, -25.5], hR: [-2, -25.5] };
export const FRONT = { v: "f", hip: [0, HIP], lean: 0, fL: [-4.5, 0], fR: [4.5, 0], hL: [-7, -26.5], hR: [7, -26.5] };
export const P = (base, o) => ({ ...base, ...o });
const KEYS = ["hip", "fL", "fR", "hL", "hR"];

export function mix(a, b, t) {
  t = clamp(t);
  if (t === 0) return a;
  if (t === 1) return b;
  const o = { ...(t < 0.5 ? a : b) };
  for (const k of KEYS) o[k] = V2(a[k], b[k], t);
  o.lean = lerp(a.lean || 0, b.lean || 0, t);
  o.head = V2(a.head || [0, 0], b.head || [0, 0], t);
  return o;
}
export function shift(p, dx, dy = 0) {
  const o = { ...p };
  for (const k of KEYS) o[k] = [p[k][0] + dx, p[k][1] + dy];
  return o;
}
// Keyframes: [[time, pose], ...], eased between.
export function seq(t, frames) {
  if (t <= frames[0][0]) return frames[0][1];
  for (let i = 1; i < frames.length; i++) {
    if (t <= frames[i][0]) {
      const [t0, a] = frames[i - 1], [t1, b] = frames[i];
      return mix(a, b, ease((t - t0) / (t1 - t0)));
    }
  }
  return frames[frames.length - 1][1];
}

export function rig(p) {
  const front = p.v === "f";
  const hip = p.hip, dir = [Math.sin(p.lean || 0), -Math.cos(p.lean || 0)];
  const neck = [hip[0] + dir[0] * B.torso, hip[1] + dir[1] * B.torso];
  const ho = p.head || [0, 0], hd = B.neck + B.head;
  const head = [neck[0] + dir[0] * hd + ho[0], neck[1] + dir[1] * hd + ho[1]];
  const kp = p.kp || (front ? [[-1, 0], [1, 0]] : [[1, -0.1], [1, -0.1]]);
  const ep = p.ep || (front ? [[-1, 0.3], [1, 0.3]] : [[-1, 0.6], [-1, 0.6]]);
  const [kneeL, footL] = ik(hip, p.fL, B.thigh, B.shin, kp[0]);
  const [kneeR, footR] = ik(hip, p.fR, B.thigh, B.shin, kp[1]);
  const [elbowL, handL] = ik(neck, p.hL, B.upper, B.fore, ep[0]);
  const [elbowR, handR] = ik(neck, p.hR, B.upper, B.fore, ep[1]);
  return { hip, neck, head, kneeL, footL, kneeR, footR, elbowL, handL, elbowR, handR };
}

export function drawRig(ctx, r, eyes) {
  const path = (...pts) => { ctx.moveTo(...pts[0]); for (const q of pts.slice(1)) ctx.lineTo(...q); };
  ctx.lineWidth = 2.7;
  // The head is see-through: just an outline. Arms raised beside it stop at its edge.
  ctx.save();
  ctx.beginPath();
  ctx.rect(-1e4, -1e4, 2e4, 2e4);
  ctx.arc(r.head[0], r.head[1], B.head, 0, TAU);
  ctx.clip("evenodd");
  ctx.beginPath();
  path(r.footR, r.kneeR, r.hip, r.kneeL, r.footL);
  path(r.hip, r.neck);
  path(r.handR, r.elbowR, r.neck, r.elbowL, r.handL);
  ctx.stroke();
  ctx.restore();
  ctx.beginPath();
  ctx.arc(r.head[0], r.head[1], B.head, 0, TAU);
  ctx.stroke();
  if (eyes) {
    ctx.beginPath();
    ctx.arc(r.head[0] - 1.9, r.head[1] - 0.3, 0.9, 0, TAU);
    ctx.arc(r.head[0] + 1.9, r.head[1] - 0.3, 0.9, 0, TAU);
    ctx.fill();
  }
}

// ---------------------------------------------------------------------------
// Poses and props

// Arms for running: each swings from the shoulder with the elbow held bent, so the fist comes up toward
// the chin in front and the elbow drives back high behind. fwd: 1 all the way forward, -1 all the way
// back; size 0 → hanging at his sides.
function armSwing(hip, lean, fwd, size = 1) {
  const neck = [hip[0] + Math.sin(lean) * B.torso, hip[1] - Math.cos(lean) * B.torso];
  const a = (-0.28 + 0.9 * fwd) * size, b = a + lerp(0.15, 1.95 - 0.2 * fwd * fwd + 0.12 * fwd, clamp(size * 1.8));
  const elbow = [neck[0] + B.upper * Math.sin(a), neck[1] + B.upper * Math.cos(a)];
  const hand = [elbow[0] + B.fore * Math.sin(b), elbow[1] + B.fore * Math.cos(b)];
  return { hand, bend: [elbow[0] - (neck[0] + hand[0]) / 2, elbow[1] - (neck[1] + hand[1]) / 2] };
}

// A smooth curve through [[at, value], ...].
function curve(keys, t) {
  const n = keys.length;
  let i = 0;
  while (i < n - 2 && t > keys[i + 1][0]) i++;
  const slope = (k) => { const a = keys[Math.max(0, k - 1)], b = keys[Math.min(n - 1, k + 1)]; return (b[1] - a[1]) / (b[0] - a[0]); };
  const [t0, a] = keys[i], [t1, b] = keys[i + 1], h = t1 - t0, u = clamp((t - t0) / h), u2 = u * u, u3 = u2 * u;
  return a * (2 * u3 - 3 * u2 + 1) + slope(i) * h * (u3 - 2 * u2 + u) + b * (3 * u2 - 2 * u3) + slope(i + 1) * h * (u3 - u2);
}

// One running frame; the phase moves one stride (two steps) per 2π. amt 0 → standing still.
// A long, springy run. Each leg lands reaching out in front, stays planted while he passes over it, kicks
// out flat behind, then folds through and reaches again; both feet are off the floor between steps.
// Legs run on a 12-beat stride: planted for beats 0 to DOWN, in the air for the rest.
const DOWN = 4.4, LAND = 12, PUSH = -13;
const STRIDE = ((LAND - PUSH) * 12) / DOWN / TAU; // distance per radian, so the planted foot doesn't slide
const THIGH = [[4.4, -25], [5.2, -52], [6, -48], [7, -17], [8, 10], [9, 34], [10, 51], [11, 56], [12, 37]]; // degrees, + is forward
const KNEE = [[4.4, 10], [5.2, 36], [6, 60], [7, 86], [8, 102], [9, 92], [10, 58], [11, 22], [12, 18]];
const HIPS = [[0, 22.7], [2.2, 23.2], [4.4, 22.4], [5.2, 24.6], [6, 22.7]]; // height over one step
function runP(ph, amt = 1) {
  const beat = (((ph / TAU) * 12) % 12 + 12) % 12, hipY = curve(HIPS, beat % 6);
  const leg = (q) => {
    if (q <= DOWN) return [lerp(LAND, PUSH, q / DOWN) * amt, 0];
    const a = (curve(THIGH, q) * Math.PI) / 180, b = a - (curve(KNEE, q) * Math.PI) / 180;
    return [(B.thigh * Math.sin(a) + B.shin * Math.sin(b)) * amt, Math.min(0, B.thigh * Math.cos(a) + B.shin * Math.cos(b) - hipY) * amt];
  };
  const hip = [0, -lerp(-HIP, hipY, amt)], lean = 0.04 + 0.17 * amt, fwd = -Math.cos(ph + 0.2);
  const L = armSwing(hip, lean, fwd, amt), R = armSwing(hip, lean, -fwd, amt);
  return { v: "s", hip, lean, fL: leg(beat), fR: leg((beat + 6) % 12), hL: L.hand, hR: R.hand, ep: [L.bend, R.bend] };
}

// Knees up, in place. size 1 = high knees, smaller for marching.
function kneesP(t, per, size = 1) {
  const ph = (TAU * t) / per;
  const leg = (q) => { const up = Math.max(0, Math.sin(q)) * size; return [2 + 6 * up, -15 * up]; };
  const bounce = 1.2 * Math.abs(Math.sin(ph)) * size;
  const hip = [1, HIP + 0.5 - bounce * 0.4], lean = 0.08;
  const L = armSwing(hip, lean, -Math.sin(ph), size), R = armSwing(hip, lean, Math.sin(ph), size);
  return { v: "s", hip, lean, fL: leg(ph), fR: leg(ph + Math.PI), hL: L.hand, hR: R.hand, ep: [L.bend, R.bend] };
}

const HANDS_ON_HIPS = { hL: [-4.5, -30], hR: [4.5, -30], ep: [[-1, -0.2], [1, -0.2]] };
const F_OVERHEAD = { hL: [-0.8, -62], hR: [0.8, -62], ep: [[-1, -0.2], [1, -0.2]] };

function line(ctx, ...pts) { ctx.beginPath(); ctx.moveTo(...pts[0]); for (const q of pts.slice(1)) ctx.lineTo(...q); ctx.stroke(); }

function drawDumbbell(ctx, h) {
  ctx.lineWidth = 2;
  line(ctx, [h[0] - 4.5, h[1]], [h[0] + 4.5, h[1]]);
  ctx.lineWidth = 2.6;
  line(ctx, [h[0] - 4.5, h[1] - 3], [h[0] - 4.5, h[1] + 3]);
  line(ctx, [h[0] + 4.5, h[1] - 3], [h[0] + 4.5, h[1] + 3]);
}
function drawBarbell(ctx, y, cx = 0) {
  ctx.lineWidth = 2;
  line(ctx, [cx - 27, y], [cx + 27, y]);
  ctx.lineWidth = 2.6;
  for (const sx of [-1, 1]) {
    line(ctx, [cx + sx * 20, y - 7], [cx + sx * 20, y + 7]);
    line(ctx, [cx + sx * 23, y - 5], [cx + sx * 23, y + 5]);
  }
}
function drawPlate(ctx, c) { // a barbell seen end on
  ctx.lineWidth = 2.2;
  ctx.beginPath(); ctx.arc(c[0], c[1], 7, 0, TAU); ctx.stroke();
  ctx.beginPath(); ctx.arc(c[0], c[1], 1.3, 0, TAU); ctx.fill();
}
function drawMat(ctx, x0 = -26, x1 = 26) { ctx.lineWidth = 2.2; line(ctx, [x0, -1.1], [x1, -1.1]); }
function drawStep(ctx) { ctx.lineWidth = 2; ctx.strokeRect(8, -8, 19, 8); }
export function drawChair(ctx, x = -7) {
  ctx.lineWidth = 2.2;
  line(ctx, [x - 8, -36], [x - 8, 0]);
  line(ctx, [x - 8, -16], [x + 6, -16], [x + 6, 0]);
}

// ---------------------------------------------------------------------------
// The workouts. Each takes (t, seg, st) and returns { p, x?, y?, rot?, piv? } for the figure,
// and may draw props in his frame. `dur` is how long one runs.

const MOVES = {
  // --- Yoga and stretching
  tree: {
    dur: 3.4, mat: true,
    f(t) {
      const pose = P(FRONT, { fL: [-0.5, -13], fR: [1, 0], hip: [0.5 + 0.5 * Math.sin(t * 2.2), HIP], kp: [[-1, 0.2], [1, 0]], ...F_OVERHEAD });
      const prayer = P(FRONT, { fL: [-0.5, -13], fR: [1, 0], hip: [0.5, HIP], kp: [[-1, 0.2], [1, 0]], hL: [-1, -40], hR: [1, -40], ep: [[-1, 0.4], [1, 0.4]] });
      return { p: seq(t, [[0, FRONT], [0.5, prayer], [1.1, prayer], [1.5, pose], [3.0, pose], [3.4, FRONT]]) };
    },
  },
  warrior: {
    dur: 3.4, mat: true,
    f(t) {
      const w = P(FRONT, { hip: [-2, -16], fL: [-17, 0], fR: [17, 0], kp: [[-1, -0.6], [1, 0]], hL: [-26, -35], hR: [22, -35], ep: [[-1, -0.5], [1, -0.5]], head: [-1.5, 0] });
      const wide = P(FRONT, { hip: [0, -23.5], fL: [-14, 0], fR: [14, 0], hL: [-12, -30], hR: [12, -30] });
      return { p: seq(t, [[0, FRONT], [0.5, wide], [1.0, w], [3.0, w], [3.4, FRONT]]) };
    },
  },
  dog: {
    dur: 3.6, mat: true,
    f(t) {
      const fold = P(SIDE, { hip: [-5, -25], lean: 2.1, fL: [3, 0], fR: [1, 0], hL: [8, -1], hR: [6, -1] });
      const dog = P(SIDE, { hip: [-6, -21], lean: 1.98, fL: [-20, 0], fR: [-18, 0], hL: [17, 0], hR: [15, 0], kp: [[-1, 0], [-1, 0]] });
      const pedal = P(dog, { fL: [-17, -3.5] });
      return { p: seq(t, [[0, SIDE], [0.6, fold], [1.2, dog], [1.9, pedal], [2.3, dog], [2.6, P(dog, { fR: [-15, -3.5] })], [3.0, dog], [3.6, dog]]) };
    },
  },
  meditate: {
    dur: 3.6, mat: true,
    f(t) {
      const sit = P(FRONT, { hip: [0, -7 - 0.4 * Math.sin(t * 2.4)], fL: [4, -1.5], fR: [-4, -1.5], kp: [[-1, -0.25], [1, -0.25]], hL: [-11.5, -8], hR: [11.5, -8], ep: [[-1, 0.2], [1, 0.2]] });
      return { p: seq(t, [[0, FRONT], [0.6, sit], [3.0, sit], [3.6, FRONT]]), eyes: false };
    },
  },
  fold: {
    dur: 3.2,
    f(t) {
      const fold = P(SIDE, { hip: [-5, -25], lean: 2.25, fL: [3, 0], fR: [1, 0], hL: [5, -1.5], hR: [3, -1.5] });
      const reach = P(SIDE, { hL: [7, -64], hR: [5, -64.5], lean: -0.05, ep: [[-1, 0], [-1, 0]] });
      return { p: seq(t, [[0, SIDE], [0.5, reach], [1.2, fold], [2.2, fold], [2.8, reach], [3.2, SIDE]]) };
    },
  },
  sideBend: {
    dur: 3.4,
    f(t) {
      const k = Math.sin(clamp(t / 3.4) * TAU) * 0.38 * clamp(t / 0.4) * clamp((3.4 - t) / 0.4);
      const neck = [Math.sin(k) * B.torso, HIP - Math.cos(k) * B.torso];
      const up = (dx) => [neck[0] + Math.sin(k) * 19.5 + dx * Math.cos(k), neck[1] - Math.cos(k) * 19.5 + dx * Math.sin(k)];
      return { p: P(FRONT, { lean: k, fL: [-7, 0], fR: [7, 0], hL: up(-1), hR: up(1), ep: [[-1, -0.2], [1, -0.2]] }) };
    },
  },
  plie: {
    dur: 3.4,
    f(t) {
      const up = P(FRONT, { hip: [0, -25], fL: [-12, 0], fR: [12, 0], ...F_OVERHEAD, kp: [[-1, -0.3], [1, -0.3]] });
      const down = P(up, { hip: [0, -16.5], hL: [-17, -31], hR: [17, -31], ep: [[-0.3, -1], [0.3, -1]] });
      const rise = P(up, { hip: [0, -27], fL: [-12, -1.6], fR: [12, -1.6] });
      return { p: seq(t, [[0, FRONT], [0.4, up], [0.9, down], [1.4, up], [1.9, down], [2.4, up], [2.8, rise], [3.1, up], [3.4, FRONT]]) };
    },
  },
  legLift: { // pilates, on his back
    dur: 3.6, mat: true,
    f(t) {
      const lying = (a1, a2) => ({ v: "s", hip: [0, -5.5], lean: -1.55, fL: [Math.cos(a1) * 25.6, -5.5 - Math.sin(a1) * 25.6], fR: [Math.cos(a2) * 25.6, -5.5 - Math.sin(a2) * 25.6], hL: [-8, -0.5], hR: [-10, -0.5], kp: [[0, -1], [0, -1]], ep: [[0, -1], [0, -1]] });
      const k = clamp((t - 0.6) / 0.3) * clamp((3.1 - t) / 0.3);
      // Both legs rise and lower together (a double leg raise), never apart.
      const a1 = 0.1 + k * 1.0 * osc(t - 0.6, 1.25), a2 = a1 - 0.04;
      const sit = P(SIDE, { hip: [0, -7], lean: -0.2, fL: [18, 0], fR: [16, 0], hL: [-6, -2], hR: [-8, -2] });
      return { p: seq(t, [[0, SIDE], [0.35, sit], [0.6, lying(0.1, 0.1)], [0.61, lying(a1, a2)], [3.0, lying(a1, a2)], [3.25, sit], [3.6, SIDE]]) };
    },
  },
  plank: {
    dur: 3.4, mat: true,
    f(t) {
      const wob = 0.25 * Math.sin(t * 40) * clamp((t - 1) / 0.5);
      const plank = P(SIDE, { hip: [-12, -8.5 + wob], lean: 1.42, fL: [-35, 0], fR: [-36, 0], hL: [13, -0.5], hR: [11, -0.5], kp: [[0, 1], [0, 1]], ep: [[0, 1], [0, 1]] });
      const kneel = P(SIDE, { hip: [-6, -14], lean: 1.0, fL: [-16, 0], fR: [-17, 0], hL: [12, 0], hR: [10, 0], kp: [[1, 1], [1, 1]] });
      return { p: seq(t, [[0, SIDE], [0.5, kneel], [0.9, plank], [2.9, plank], [3.4, SIDE]]) };
    },
  },
  bowl: { // sound bath
    dur: 4.6, mat: true,
    f(t) { return MOVES.meditate.f(t * (3.6 / 4.6)); },
    draw(ctx, t) {
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(17, -5, 5, 0, Math.PI); ctx.stroke();
      line(ctx, [11.5, -5], [22.5, -5]);
      ctx.lineWidth = 1.4;
      for (let i = 0; i < 3; i++) {
        const a = ((t - 0.8 + i * 0.6) % 1.8) / 1.8;
        if (t < 0.8 + i * 0.6 || t > 4.2) continue;
        ctx.globalAlpha *= 1 - a;
        ctx.beginPath(); ctx.arc(17, -7, 6 + a * 18, -2.4, -0.7); ctx.stroke();
        ctx.globalAlpha /= 1 - a || 1;
      }
    },
  },

  // --- Strength
  pushups: {
    dur: 3.6,
    f(t) {
      const up = P(SIDE, { hip: [-12, -12.5], lean: 1.22, fL: [-35, 0], fR: [-36, 0], hL: [6, 0], hR: [5, 0], kp: [[0, 1], [0, 1]], ep: [[-1, -1], [-1, -1]] });
      const down = P(up, { hip: [-12, -6.5], lean: 1.45 });
      const kneel = P(SIDE, { hip: [-5, -14], lean: 0.9, fL: [-15, 0], fR: [-16, 0], hL: [8, 0], hR: [7, 0] });
      if (t < 0.6) return { p: seq(t, [[0, SIDE], [0.3, kneel], [0.6, up]]) };
      if (t > 3.0) return { p: seq(t, [[3.0, up], [3.3, kneel], [3.6, SIDE]]) };
      return { p: mix(up, down, osc(t - 0.6, 0.8)) };
    },
  },
  curls: {
    dur: 3.4, prop: "dumbbells",
    // Facing you, so the dumbbells hang out at his sides rather than in front of him.
    f(t) {
      const k = clamp(t / 0.3) * clamp((3.4 - t) / 0.3);
      const hand = (q, sx) => { const u = osc(q, 1.1) * k; return [sx * lerp(11, 9, u), lerp(-25, -42, u)]; };
      return { p: P(FRONT, { fL: [-5, 0], fR: [5, 0], hL: hand(t, -1), hR: hand(t + 0.55, 1), ep: [[-1, 0.5], [1, 0.5]] }) };
    },
    draw(ctx, t, fig) { drawDumbbell(ctx, fig.r.handR); drawDumbbell(ctx, fig.r.handL); },
  },
  press: {
    dur: 3.4,
    f(t) {
      const rack = P(FRONT, { fL: [-6, 0], fR: [6, 0], hL: [-11, -44], hR: [11, -44], ep: [[-0.4, 1], [0.4, 1]] });
      const lock = P(rack, { hL: [-12, -65], hR: [12, -65], ep: [[-1, 0.3], [1, 0.3]] });
      const grab = P(FRONT, { hip: [0, -21], fL: [-7, 0], fR: [7, 0], hL: [-11, -14], hR: [11, -14], kp: [[-1, -0.3], [1, -0.3]] });
      if (t < 0.7) return { p: seq(t, [[0, FRONT], [0.3, grab], [0.7, rack]]) };
      if (t > 2.9) return { p: seq(t, [[2.9, rack], [3.2, grab], [3.4, FRONT]]) };
      return { p: mix(rack, lock, osc(t - 0.7, 1.1)) };
    },
    draw(ctx, t, fig) { const y = t < 0.3 ? -7 : (fig.r.handL[1] + fig.r.handR[1]) / 2; drawBarbell(ctx, Math.min(-7, y)); },
  },
  squat: {
    dur: 3.4,
    f(t) {
      const top = P(FRONT, { fL: [-9, 0], fR: [9, 0], hL: [-13, -46], hR: [13, -46], kp: [[-1, -0.2], [1, -0.2]], ep: [[-1, 0.6], [1, 0.6]] });
      const k = clamp(t / 0.4) * clamp((3.4 - t) / 0.4);
      const d = 12 * osc(t - 0.4, 1.0) * k;
      const p = shift(P(top, { hip: [0, HIP + d] }), 0, 0);
      p.hL = [-13, -46 + d]; p.hR = [13, -46 + d];
      return { p: mix(FRONT, p, k * 4) };
    },
    draw(ctx, t, fig) { drawBarbell(ctx, fig.r.neck[1] - 1); },
  },
  deadlift: {
    dur: 3.6,
    f(t) {
      const top = P(SIDE, { hip: [0, -25], lean: 0.05, fL: [1, 0], fR: [-1, 0], hL: [3, -24.5], hR: [2, -24.5] });
      const bottom = P(SIDE, { hip: [-8, -19], lean: 1.05, fL: [1, 0], fR: [-1, 0], hL: [6, -7], hR: [5, -7] });
      return { p: seq(t, [[0, SIDE], [0.4, bottom], [1.1, top], [1.6, top], [2.3, bottom], [2.9, top], [3.6, top]]) };
    },
    draw(ctx, t, fig) { const h = fig.r.handL; drawPlate(ctx, [h[0], Math.min(-7, h[1])]); },
  },

  // --- Cardio and HIIT
  jacks: {
    dur: 3.2,
    f(t) {
      const inn = P(FRONT, { fL: [-4, 0], fR: [4, 0], hL: [-6, -26], hR: [6, -26] });
      const out = P(FRONT, { fL: [-13, 0], fR: [13, 0], hL: [-16, -61], hR: [16, -61], ep: [[-1, 0.2], [1, 0.2]] });
      const per = 0.64, u = osc(t, per), hop = 4 * Math.abs(Math.sin((TAU * t) / per));
      const p = mix(inn, out, u), b = 9 * Math.sin(Math.PI * u);
      p.hL = [p.hL[0] - b, p.hL[1]]; p.hR = [p.hR[0] + b, p.hR[1]];
      return { p: shift(p, 0, -hop) };
    },
  },
  burpees: {
    dur: 3.1,
    f(t) {
      const sq = P(SIDE, { hip: [-3, -10], lean: 1.1, fL: [2, 0], fR: [0, 0], hL: [10, 0], hR: [9, 0] });
      const pl = P(SIDE, { hip: [-14, -12], lean: 1.2, fL: [-35, 0], fR: [-36, 0], hL: [10, 0], hR: [9, 0], kp: [[0, 1], [0, 1]] });
      const jump = P(SIDE, { hip: [0, -34], lean: 0, fL: [1, -6], fR: [-1, -7], hL: [15, -67], hR: [13, -67], ep: [[-1, 0], [-1, 0]] });
      const one = (q) => seq(q, [[0, SIDE], [0.25, sq], [0.45, pl], [0.65, pl], [0.85, sq], [1.1, jump], [1.35, SIDE], [1.55, SIDE]]);
      return { p: one(t % 1.55) };
    },
  },
  highKnees: { dur: 3.0, f: (t) => ({ p: mix(SIDE, kneesP(t, 0.5), clamp(t / 0.3) * clamp((3 - t) / 0.3)) }) },
  march: { dur: 3.2, f: (t) => ({ p: mix(SIDE, kneesP(t, 1.0, 0.6), clamp(t / 0.3) * clamp((3.2 - t) / 0.3)) }) },
  stepUps: {
    dur: 4.8, prop: "step",
    f(t) {
      const beat = 0.6, q = (t % (beat * 4)) / beat, i = Math.floor(q), u = ease(q - i);
      const feet = [[[-1, 0], [1, 0]], [[14, -8], [1, 0]], [[14, -8], [19, -8]], [[-1, 0], [19, -8]], [[-1, 0], [1, 0]]];
      const hipAt = (f) => [(f[0][0] + f[1][0]) / 2 + 0.5, Math.min(f[0][1], f[1][1]) + (f[0][1] === f[1][1] ? HIP : HIP + 3)];
      const a = feet[i], b = feet[i + 1];
      const lift = (k) => (a[k][0] !== b[k][0] ? -6 * Math.sin(Math.PI * u) : 0);
      const fL = [lerp(a[0][0], b[0][0], u), lerp(a[0][1], b[0][1], u) + lift(0)];
      const fR = [lerp(a[1][0], b[1][0], u), lerp(a[1][1], b[1][1], u) + lift(1)];
      const hip = V2(hipAt(a), hipAt(b), u);
      const sw = Math.sin((t / beat) * Math.PI);
      const k = clamp(t / 0.3) * clamp((4.8 - t) / 0.3);
      return { p: mix(SIDE, { v: "s", hip, lean: 0.12, fL, fR, hL: [hip[0] + 4 + 7 * sw, hip[1] - 5], hR: [hip[0] + 4 - 7 * sw, hip[1] - 5], ep: [[-1, 1], [-1, 1]] }, k) };
    },
    draw: (ctx) => drawStep(ctx),
  },

  // --- Dance
  disco: {
    dur: 3.4,
    f(t) {
      const beat = 0.42, n = Math.floor(t / beat), u = ease(clamp(((t % beat) / beat) * 2.5));
      const up = P(FRONT, { hip: [1.5, HIP], fL: [-6, 0], fR: [6, 0], hL: [-4.5, -30], hR: [15, -64], ep: [[-1, -0.2], [1, 0.5]], head: [1, 0] });
      // The point down goes out to his own side, so the arm never sweeps across his body.
      const down = P(FRONT, { hip: [-1.5, HIP + 1.5], fL: [-6, 0], fR: [6, 0], hL: [-4.5, -30], hR: [19, -31], ep: [[-1, -0.2], [1, 0.5]], head: [-1, 0] });
      const [a, b] = n % 2 ? [up, down] : [down, up];
      return { p: mix(FRONT, mix(a, b, u), clamp(t / 0.3) * clamp((3.4 - t) / 0.3)) };
    },
  },
  shake: {
    dur: 3.2,
    f(t) {
      const w = Math.sin(t * 13), w2 = Math.sin(t * 6.5);
      const p = P(FRONT, { hip: [3 * w, HIP + 0.8], lean: -0.12 * w, fL: [-6, 0], fR: [6, 0], hL: [-15 + 4 * w2, -60], hR: [15 + 4 * w2, -60], ep: [[-1, 0.1], [1, 0.1]] });
      return { p: mix(FRONT, p, clamp(t / 0.3) * clamp((3.2 - t) / 0.3)) };
    },
  },
  stepTouch: {
    dur: 3.4,
    f(t) {
      const beat = 0.85, n = Math.floor(t / beat), u = ease(clamp(((t % beat) / beat) * 1.6));
      const side = n % 2 ? -1 : 1;
      const from = -side * 7, to = side * 7;
      const x = lerp(from, to, u);
      const lead = [x + side * 5, -3 * Math.sin(Math.PI * clamp(u * 1.4))];
      const trail = [lerp(from - side * 5, x - side * 5 + side * 6 * clamp(u * 2 - 1), clamp(u * 1.6 - 0.4)), -4 * Math.sin(Math.PI * clamp(u * 1.6 - 0.6))];
      const clap = Math.sin(Math.PI * clamp(u * 1.6 - 0.6));
      const hands = [[x - 0.8 - 9 * (1 - clap), -36], [x + 0.8 + 9 * (1 - clap), -36]];
      const p = P(FRONT, { hip: [x, HIP + 1.2 * Math.sin(Math.PI * u)], fL: side > 0 ? trail : lead, fR: side > 0 ? lead : trail, hL: hands[0], hR: hands[1], ep: [[-1, -0.3], [1, -0.3]] });
      return { p: mix(FRONT, p, clamp(t / 0.3) * clamp((3.4 - t) / 0.3)) };
    },
  },

  // --- Seniors
  chairRaise: {
    dur: 3.8, prop: "chair",
    f(t) {
      const sit = P(SIDE, { hip: [-7, -17], lean: 0.05, fL: [8, 0], fR: [6, 0], hL: [3, -19], hR: [1, -19], kp: [[1, -1], [1, -1]] });
      const k = clamp((t - 0.6) / 0.3) * clamp((3.3 - t) / 0.3);
      const up = (q) => osc(q, 1.3) * k;
      const p = P(sit, { hL: V2([3, -19], [9, -59], up(t - 0.6)), hR: V2([1, -19], [7, -59], up(t - 1.25)), ep: [[-1, 0.2], [-1, 0.2]] });
      return { p: seq(t, [[0, SIDE], [0.6, p], [3.3, p], [3.8, SIDE]]) };
    },
    draw: (ctx) => drawChair(ctx),
  },
  chairMarch: {
    dur: 3.6, prop: "chair",
    f(t) {
      const k = clamp((t - 0.6) / 0.3) * clamp((3.1 - t) / 0.3);
      const lift = (q) => 8 * Math.max(0, Math.sin(q * 6)) * k;
      const sit = P(SIDE, { hip: [-7, -17], lean: 0.05, fL: [8, -lift(t)], fR: [6, -lift(t + Math.PI / 6)], hL: [1 + 6 * Math.sin(t * 6) * k, -30], hR: [1 - 6 * Math.sin(t * 6) * k, -30], kp: [[1, -1], [1, -1]], ep: [[-1, 1], [-1, 1]] });
      return { p: seq(t, [[0, SIDE], [0.6, sit], [3.1, sit], [3.6, SIDE]]) };
    },
    draw: (ctx) => drawChair(ctx),
  },

  // --- Celebrations
  cheer: { // two jumps with his arms up in a V, then fist pumps
    dur: 3.0,
    f(t) {
      const V = P(FRONT, { hL: [-17, -61], hR: [17, -61], ep: [[-1, 0.2], [1, 0.2]] });
      const crouch = P(FRONT, { hip: [0, -21], fL: [-5, 0], fR: [5, 0], hL: [-9, -24], hR: [9, -24], kp: [[-1, -0.3], [1, -0.3]] });
      if (t < 1.5) {
        const q = (t % 0.75) / 0.75;
        if (q < 0.25) return { p: mix(FRONT, crouch, ease(q / 0.25)), eyes: true };
        const u = (q - 0.25) / 0.75, air = Math.sin(Math.PI * u);
        return { p: shift(mix(crouch, V, clamp(u * 3)), 0, -11 * air), eyes: true };
      }
      const u = t - 1.5, pump = osc(u, 0.38);
      const p = P(FRONT, { ...HANDS_ON_HIPS, hR: V2([10, -44], [8, -64], pump), ep: [HANDS_ON_HIPS.ep[0], [1, 0.9]] });
      return { p: mix(V, p, clamp(u / 0.2)), eyes: true };
    },
  },
  medal: { // holds a medal up, then takes a bow
    dur: 3.6,
    f(t) {
      const up = P(FRONT, { ...HANDS_ON_HIPS, hR: [19 + 1 * Math.sin(t * 7), -57], ep: [HANDS_ON_HIPS.ep[0], [1, 0.3]] });
      const bow = P(SIDE, { hip: [-3, -25], lean: 0.85, hL: [6, -17], hR: [4, -17] });
      return { p: seq(t, [[0, FRONT], [0.35, up], [2.1, up], [2.5, FRONT], [2.8, bow], [3.25, bow], [3.6, SIDE]]), eyes: t < 2.6 };
    },
    draw(ctx, t, fig) { drawMedal(ctx, fig.r.handR); },
  },
};

function drawMedal(ctx, h) {
  ctx.lineWidth = 1.5;
  line(ctx, h, [h[0] - 2.6, h[1] + 6.4]);
  line(ctx, h, [h[0] + 2.6, h[1] + 6.4]);
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(h[0], h[1] + 11, 5, 0, TAU); ctx.stroke();
  ctx.beginPath(); ctx.arc(h[0], h[1] + 11, 1.9, 0, TAU); ctx.fill();
}
// The coach's sign, held by its bottom edge. dir: undoes the mirroring when he's facing left, so it reads right.
function drawSign(ctx, r, { drop, tilt }, text, dir) {
  ctx.save();
  ctx.translate((r.handL[0] + r.handR[0]) / 2, (r.handL[1] + r.handR[1]) / 2 + drop);
  ctx.rotate(tilt);
  ctx.scale(dir, 1);
  ctx.font = "800 11.5px system-ui, sans-serif";
  const w = ctx.measureText(text).width + 13, h = 17;
  const ink = ctx.fillStyle;
  ctx.beginPath(); ctx.roundRect ? ctx.roundRect(-w / 2, -0.5 - h, w, h, 2.5) : ctx.rect(-w / 2, -0.5 - h, w, h);
  ctx.fillStyle = ctx.paper; ctx.fill();
  ctx.lineWidth = 2; ctx.stroke();
  ctx.fillStyle = ink;
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(text, 0, 0.1 - h / 2);
  for (const x of [-11.5, 11.5]) { ctx.beginPath(); ctx.arc(x, 0, 2.1, 0, TAU); ctx.fill(); } // his hands, gripping it
  ctx.restore();
}
function drawSanta(ctx, r) {
  // Along the line from his neck to his head, so it sits right whether he's standing or lying down.
  const dx = r.head[0] - r.neck[0], dy = r.head[1] - r.neck[1];
  ctx.save();
  ctx.translate(...r.head); ctx.rotate(Math.atan2(dx, -dy));
  ctx.lineWidth = 1.5;
  ctx.fillStyle = ctx.paper;
  ctx.beginPath(); ctx.moveTo(-5.2, -4.2); ctx.quadraticCurveTo(0, -15, 8, -11.5); ctx.quadraticCurveTo(3, -8, 5.2, -4.2); ctx.closePath();
  ctx.fill(); ctx.stroke();
  ctx.fillRect(-6.4, -6, 12.8, 3.2); ctx.strokeRect(-6.4, -6, 12.8, 3.2);
  ctx.fillStyle = ctx.strokeStyle;
  ctx.beginPath(); ctx.arc(8.4, -11.4, 1.9, 0, TAU); ctx.fill();
  ctx.restore();
}

// What each kind of class can do. Two are picked at random each time.
const ROUTINES = {
  yoga: ["tree", "warrior", "dog", "meditate"],
  pilates: ["legLift", "plank", "sideBend"],
  stretch: ["fold", "sideBend", "dog"],
  barre: ["plie", "fold", "sideBend"],
  strength: ["pushups", "curls", "press", "squat", "deadlift"],
  hiit: ["jacks", "burpees", "highKnees", "pushups"],
  cardio: ["highKnees", "jacks", "disco"],
  dance: ["disco", "shake", "stepTouch"],
  seniors: ["chairRaise", "chairMarch", "march", "curls"],
  celebrate: ["cheer"],
  badge: ["medal"],
};

// The kind of workout for a class, from its name, or its color group if the name doesn't say.
export function mascotKind(name = "", format) {
  const n = String(name).toLowerCase();
  if (Number(format) === 10 || /aqua|swim|pool/.test(n)) return "aqua";
  if (/cycl|spin|bike|ride/.test(n)) return "cycle";
  if (/sound bath/.test(n)) return "sound";
  if (/chair/.test(n)) return "seniors";
  if (/yoga/.test(n)) return "yoga";
  if (/pilates/.test(n)) return "pilates";
  if (/barre/.test(n)) return "barre";
  if (/zumba|danc|mixt/.test(n)) return "dance";
  if (/silversneakers|senior/.test(n)) return "seniors";
  if (/step/.test(n)) return "step";
  if (/hiit|tabata|bootcamp|interval|circuit|surge|hustle|high fitness|conditioning/.test(n)) return "hiit";
  if (/strength|lift|muscle|ab lab/.test(n)) return "strength";
  if (/stretch|flex|mobility|circl/.test(n)) return "stretch";
  return { 1: "cardio", 2: "yoga", 4: "strength", 14: "seniors" }[Number(format)] || "cardio";
}

// ---------------------------------------------------------------------------
// The bike (spin classes) and the pool (aqua classes)

const BIKE = { rear: [-15, -7], front: [17, -7], crank: [1, -7], seat: [-4, -25], head: [12, -27], bar: [13, -33] };
function drawBike(ctx, b) {
  ctx.lineWidth = 2;
  for (const w of [BIKE.rear, BIKE.front]) {
    ctx.beginPath(); ctx.arc(w[0], w[1], 7, 0, TAU); ctx.stroke();
    const a = b.wheel;
    line(ctx, [w[0] - Math.cos(a) * 7, w[1] - Math.sin(a) * 7], [w[0] + Math.cos(a) * 7, w[1] + Math.sin(a) * 7]);
  }
  line(ctx, BIKE.rear, BIKE.crank, BIKE.seat, BIKE.rear);
  line(ctx, BIKE.seat, BIKE.head, BIKE.front);
  line(ctx, BIKE.crank, BIKE.head);
  line(ctx, BIKE.head, BIKE.bar, [BIKE.bar[0] + 3, BIKE.bar[1] + 1]);
  ctx.lineWidth = 2.6;
  line(ctx, [BIKE.seat[0] - 4, BIKE.seat[1] - 1], [BIKE.seat[0] + 3, BIKE.seat[1] - 1]);
  ctx.lineWidth = 1.8;
  const p = [Math.cos(b.crank) * 4.5, Math.sin(b.crank) * 4.5];
  line(ctx, [BIKE.crank[0] - p[0], BIKE.crank[1] - p[1]], [BIKE.crank[0] + p[0], BIKE.crank[1] + p[1]]);
}
function riderP(crank, hop = 0) {
  const pedal = (a) => [BIKE.crank[0] + Math.cos(a) * 4.5, BIKE.crank[1] + Math.sin(a) * 4.5];
  return { v: "s", hip: [-5, -27.5 - hop], lean: 0.7, fL: pedal(crank), fR: pedal(crank + Math.PI), hL: [13, -33], hR: [12, -33], kp: [[1, -0.6], [1, -0.6]], ep: [[0, 1], [0, 1]] };
}

// Swimming: body flat at the waterline (y = 0), arms windmilling over it.
function crawlP(ph) {
  const neck = [-2 + 20 * Math.sin(1.5), 4 - 20 * Math.cos(1.5)];
  const hand = (q) => [neck[0] - 12 * Math.cos(q), neck[1] - 11 * Math.sin(q)];
  return { v: "s", hip: [-2, 4], lean: 1.5, head: [0, -1.5 * Math.max(0, Math.sin(ph * 0.5))], fL: [-27, 6 + 2 * Math.sin(ph * 3)], fR: [-27, 6 - 2 * Math.sin(ph * 3)], hL: hand(ph), hR: hand(ph + Math.PI), kp: [[0, 1], [0, 1]], ep: [[0, -1], [0, -1]] };
}
const DIVE = { v: "s", hip: [0, HIP], lean: 0, fL: [0.5, 0], fR: [-0.5, 0], hL: [11, -62], hR: [10, -62], ep: [[-1, 0], [-1, 0]] };
const TUCK = { v: "s", hip: [0, HIP], lean: 0.35, fL: [5, -12], fR: [3, -12], hL: [10, -20], hR: [9, -20], kp: [[1, -1], [1, -1]], ep: [[1, 0], [1, 0]] };

// ---------------------------------------------------------------------------
// Reactions when you tap him: he turns to face you.

const REACTIONS = [
  { name: "shrug", p: () => P(FRONT, { hL: [-14, -43], hR: [14, -43], ep: [[-0.4, 1], [0.4, 1]], head: [1.2, 0.4] }), mark: "?" },
  { name: "hips", p: (t) => P(FRONT, { ...HANDS_ON_HIPS, lean: 0.05, fR: [5.5, -1.6 * Math.max(0, Math.sin(t * 16))], head: [-0.8, 0] }) },
  { name: "wave", p: (t) => P(FRONT, { hL: [-4.5, -30], hR: [13 + 4 * Math.sin(t * 13), -63], ep: [[-1, -0.2], [1, 0.4]] }) },
];
const REACT_FOR = 1.8;

// ---------------------------------------------------------------------------
// One appearance. stage: an empty block just above the AutoBook box. Returns a cleanup function.

export function cameo(stage, kind, { sign = "Great job!" } = {}) {
  const panel = stage.closest(".panel") || stage.parentElement;
  const small = panel.clientWidth < 420;
  const s = kind === "peek" ? 1.1 : small ? 0.72 : 0.8;
  const STAGE = Math.round((kind === "peek" ? 42 : 66) * s), UP = 52, BELOW = 2;
  let canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
  canvas.setAttribute("aria-hidden", "true");
  canvas.className = "mascot-canvas";
  stage.appendChild(canvas);
  const ink = getComputedStyle(panel).color || "#111", paper = opaqueBg(panel);

  const W2 = () => panel.clientWidth / 2 / s;
  const dir = Math.random() < 0.5 ? 1 : -1; // which way he travels across
  const st = { bike: null, water: kind === "aqua", waves: [], drops: [], crowns: [], clock: 0 };
  let fig = null, box = null, react = null, segs = [], si = 0, segT = 0, raf = 0, last = 0, closing = false, done = false;

  // --- Building the run of segments.
  const RUN = 135; // his running speed (units/s)
  const runTo = (to) => {
    const D = W2() + 30, dist = to + D, slow = 30;
    const dur = (dist - slow) / RUN + (2 * slow) / RUN;
    return {
      dur,
      f(t) {
        const tc = (dist - slow) / RUN;
        let x, amt = 1;
        if (t < tc) x = -D + RUN * t;
        else { const u = clamp((t - tc) / (dur - tc)); x = -D + (dist - slow) + slow * (1 - (1 - u) * (1 - u)); amt = 1 - u; }
        const ph = (x + D) / STRIDE;
        return { p: mix(runP(ph, Math.max(amt, 0.35)), SIDE, clamp(1 - amt / 0.35)), x };
      },
    };
  };
  const runOff = (from = 0) => {
    const D = W2() + 30 - from, ramp = 25;
    const dur = (2 * ramp) / RUN + (D - ramp) / RUN;
    return {
      dur,
      f(t) {
        const ta = (2 * ramp) / RUN;
        const d = t < ta ? ramp * (t / ta) * (t / ta) : ramp + RUN * (t - ta);
        const amt = clamp(0.35 + t / ta);
        return { p: mix(SIDE, runP(d / STRIDE, Math.min(1, amt)), clamp(t / 0.15)), x: from + d };
      },
    };
  };
  const pause = (d, p = SIDE) => ({ dur: d, f: () => ({ p }) });
  const move = (id) => {
    const m = MOVES[id];
    return { ...m, f: (t) => m.f(t), id };
  };

  if (kind === "cycle") {
    st.bike = { x: 0, crank: 0, wheel: 0, rot: 0, alpha: 0 };
    const wheelie = Math.random() < 0.4;
    segs = [
      runTo(-24),
      pause(0.15),
      { // hop on
        dur: 0.45,
        f(t) { const u = ease(t / 0.45); return { p: mix(SIDE, riderP(st.bike.crank, 7 * Math.sin(Math.PI * u)), u), x: lerp(-24, 0, u) }; },
      },
      { // spin: the pedals speed up
        dur: 3.4,
        f(t) {
          const rate = 5 + 7 * clamp(t / 3);
          st.bike.crank += rate * st.dt; st.bike.wheel += rate * 1.6 * st.dt;
          return { p: riderP(st.bike.crank, 0.6 * Math.abs(Math.sin(st.bike.crank))), x: 0 };
        },
      },
      { // ride off
        dur: 2.4,
        f(t) {
          const d = 60 * t * t + 30 * t;
          st.bike.x = d;
          st.bike.crank += 13 * st.dt; st.bike.wheel += (120 * t + 30) / 7 * st.dt;
          st.bike.rot = wheelie ? -0.42 * clamp((t - 0.25) / 0.35) : 0;
          if (d > W2() + 50) segT = this.dur;
          return { p: riderP(st.bike.crank), x: d, rot: st.bike.rot, piv: BIKE.rear, lines: t > 0.3 };
        },
      },
    ];
  } else if (kind === "aqua") {
    const cannon = Math.random() < 0.45, wave = Math.random() < 0.5;
    const start = -W2() * 0.3;
    const X1 = start + 52;
    segs = [
      runTo(start),
      { // wind up and dive (or cannonball)
        dur: 1.05, splashy: true,
        f(t) {
          if (t < 0.3) {
            const prep = cannon ? P(SIDE, { hip: [0, -18], lean: 0.4, hL: [6, -40], hR: [5, -40] }) : P(SIDE, { hip: [0, -18], lean: 0.7, hL: [-13, -22], hR: [-14, -22] });
            return { p: mix(SIDE, prep, ease(t / 0.3)), x: start };
          }
          const u = (t - 0.3) / 0.75;
          const x = start + 52 * u, y = (cannon ? -54 : -40) * 4 * u * (1 - u) + 60 * u * u;
          if (cannon) return { p: mix(SIDE, TUCK, clamp(u * 5)), x, y, rot: 0.9 * u, piv: [0, HIP] };
          return { p: DIVE, x, y: y + 25 * u, rot: lerp(0.55, 2.7, ease(u)), piv: [0, HIP] };
        },
      },
      { dur: 0.7, f: () => ({ p: SIDE, x: X1, y: 200, hidden: true }) },
      ...(wave ? [{ // pops up and waves
        dur: 1.6, wet: true,
        f(t) {
          if (t < 0.05) st.waves.push({ x: X1 + 10, t0: st.clock, A: 2.2 });
          const rise = 48 + 10 * (1 - ease(clamp(t / 0.35)));
          return { p: shift(P(FRONT, { hL: [-12, -36], hR: [13 + 4 * Math.sin(t * 13), -63], ep: [[-1, 1], [1, 0.4]] }), 0, rise + Math.sin(t * 5)), x: X1 + 10, eyes: true };
        },
      }] : []),
      { // swims off
        dur: 30, wet: true,
        f(t) {
          const x = X1 + 10 + 55 * t * clamp(t / 0.3 + 0.3);
          const ph = t * 6.5;
          const p = shift(crawlP(ph), 0, 6 * (1 - clamp(t / 0.3)));
          const prev = Math.floor((ph - st.dt * 6.5) / Math.PI), now = Math.floor(ph / Math.PI);
          if (now !== prev && t > 0.2) { st.waves.push({ x: x + 14, t0: st.clock, A: 1.3 }); spray(x + 16, 3, 50); }
          if (x > W2() + 40) segT = this.dur;
          return { p, x };
        },
      },
    ];
  } else if (kind === "peek") {
    // On the coach tile: he pops up from behind it, looks around, then reaches down, lifts a sign
    // (coach-signs.js picks the words) over his head and gives it a little shake before ducking back down with it.
    const base = P(FRONT, { hL: [-12, -43], hR: [12, -43], ep: [[-1, 1], [1, 1]] });
    const Y = 42, up = (k) => ({ p: base, y: Y + 28 * (1 - ease(k)), eyes: true });
    const reach = P(base, { hL: [-11, -28], hR: [11, -28] });
    const lift = P(base, { hL: [-11.5, -62.5], hR: [11.5, -62.5], ep: [[-1, 0.2], [1, 0.2]] });
    segs = [
      { dur: 0.45, f: (t) => up(t / 0.45) },
      { dur: 1.5, f: (t) => ({ p: P(base, { head: [3 * Math.sin((t / 1.5) * TAU), 0] }), y: Y, eyes: true }) },
      { dur: 0.3, f: (t) => ({ p: mix(base, reach, ease(t / 0.3)), y: Y, eyes: true }) },
      { dur: 0.5, f: (t) => { const k = ease(t / 0.5); return { p: mix(reach, lift, k), y: Y, eyes: true, sign: { drop: 5 * (1 - k), tilt: 0 } }; } },
      { // held up, with two happy bobs
        dur: 3.4,
        f(t) {
          const k = clamp(Math.min(t, 3.4 - t) / 0.3), on = t < 1.8 ? Math.sin((Math.PI * t) / 1.8) : 0;
          return { p: lift, y: Y - 2 * osc(t, 0.6) * on, eyes: true, sign: { drop: 0, tilt: 0.05 * Math.sin((TAU * t) / 1.2) * on * k } };
        },
      },
      { dur: 0.45, f: (t) => ({ p: lift, y: Y + 64 * ease(t / 0.45), eyes: true, sign: { drop: 0, tilt: 0 } }) },
    ];
  } else if (kind === "highfive") {
    // Two of them run in from each side, jump and high-five, then run back out.
    const mirror = (o) => ({ ...o, buddy: { p: o.p, x: -(o.x || 0), y: o.y, flip: -1, eyes: o.eyes } });
    const into = runTo(-14), out = runOff(0);
    const reach = P(SIDE, { hL: [13.5, -62], hR: [-3, -27], ep: [[-1, 0.4], [-1, 0.6]] });
    const crouch = P(SIDE, { hip: [0, -21], lean: 0.25, fL: [3, 0], fR: [-3, 0], hL: [4, -24], hR: [-2, -24], kp: [[1, -0.2], [1, -0.2]] });
    segs = [
      { dur: into.dur, f: (t) => mirror(into.f(t)) },
      { // the high five
        dur: 1.0,
        f(t) {
          if (t < 0.2) return mirror({ p: mix(SIDE, crouch, ease(t / 0.2)), x: -14 });
          const u = clamp((t - 0.2) / 0.5), air = Math.sin(Math.PI * u);
          let p = mix(crouch, reach, clamp(u * 2.5));
          if (t > 0.7) p = mix(reach, SIDE, (t - 0.7) / 0.3);
          const o = mirror({ p, x: -14, y: -10 * air, eyes: true });
          if (u > 0.42 && u < 0.9) o.burst = (u - 0.42) / 0.48;
          return o;
        },
      },
      { dur: 0.7, f: () => mirror({ p: P(FRONT, { hR: [9, -44], ep: [[-1, 0.3], [1, 0.9]] }), x: -14, eyes: true }) },
      { // and away: each goes back the way they came
        dur: out.dur,
        f(t) { const o = out.f(t); return { p: o.p, x: -14 - o.x, flip: -1, buddy: { p: o.p, x: 14 + o.x, flip: 1 } }; },
      },
    ];
    st.ground = true;
  } else {
    let ids;
    if (kind === "sound") ids = ["bowl"];
    else if (kind === "step") ids = ["stepUps", pick(["jacks", "stepTouch", "highKnees"])];
    else ids = shuffle(ROUTINES[kind] || ROUTINES.cardio).slice(0, 2);
    segs = [runTo(0), pause(0.2)];
    ids.forEach((id, i) => { if (i) segs.push(pause(0.25)); segs.push(move(id)); });
    segs.push(pause(0.2), runOff(0));
  }

  // --- Water
  function splash(x, big) {
    st.waves.push({ x, t0: st.clock, A: big ? 4 : 2.8 });
    st.crowns.push({ x, t0: st.clock, big });
    spray(x, big ? 16 : 10, big ? 150 : 115);
  }
  function spray(x, n, v) {
    for (let i = 0; i < n; i++) {
      const a = -Math.PI / 2 + (Math.random() - 0.5) * 1.9;
      const sp = v * (0.45 + Math.random() * 0.6);
      st.drops.push({ x: x + (Math.random() - 0.5) * 6, y: -1, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp });
    }
  }
  const surface = (x) => {
    let y = 0;
    for (const w of st.waves) {
      const a = st.clock - w.t0, R = 75 * a, dx = Math.abs(x - w.x);
      if (dx > R) continue;
      y -= w.A * Math.exp(-2.2 * a) * Math.sin(0.42 * dx - 11 * a) * (1 - dx / (R + 1)) ** 0.5;
    }
    return y;
  };

  // --- Drawing
  function size() {
    const W = panel.clientWidth, H = STAGE + UP + BELOW, dpr = devicePixelRatio || 1;
    canvas.style.left = -stage.offsetLeft + "px";
    canvas.style.width = W + "px"; canvas.style.height = H + "px";
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
    return { W, H, dpr, floor: H - BELOW };
  }

  function draw() {
    const { W, H, dpr, floor } = size();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = ctx.fillStyle = ink;
    ctx.paper = paper;
    ctx.lineCap = ctx.lineJoin = "round";
    const cx = W / 2;
    // From his units to the canvas: +x is the way he's travelling.
    const toLocal = () => { ctx.setTransform(dpr * s * dir, 0, 0, dpr * s, dpr * cx, dpr * floor); };
    const seg = segs[si];
    const alpha = clamp(Math.min(segT / 0.3, (seg?.dur - segT) / 0.3));

    // The ripples on the AutoBook box's top edge.
    if (st.water) {
      st.waves = st.waves.filter((w) => st.clock - w.t0 < 2.4);
      if (st.waves.length) {
        let x0 = Infinity, x1 = -Infinity, amp = 0;
        for (const w of st.waves) { const a = st.clock - w.t0, R = 75 * a; x0 = Math.min(x0, w.x - R); x1 = Math.max(x1, w.x + R); amp = Math.max(amp, w.A * Math.exp(-2.2 * a)); }
        const k = clamp(amp / 0.5);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.globalAlpha = k; ctx.fillStyle = paper;
        const sx0 = cx + dir * x0 * s, sx1 = cx + dir * x1 * s;
        ctx.fillRect(Math.min(sx0, sx1), floor - 0.5, Math.abs(sx1 - sx0), 2.5);
        ctx.fillStyle = ink;
        toLocal();
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        for (let x = x0; x <= x1; x += 2) { const y = surface(x) + 0.6; x === x0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      toLocal();
      ctx.lineWidth = 1.5;
      for (const d of st.drops) line(ctx, [d.x, d.y], [d.x - d.vx * 0.018, d.y - d.vy * 0.018]);
      for (const c of st.crowns) {
        const a = (st.clock - c.t0) / 0.55;
        if (a >= 1) continue;
        const len = (c.big ? 15 : 10) * Math.sin(Math.PI * a), r0 = 3 + 14 * a;
        for (let i = 0; i < 7; i++) {
          const ang = -Math.PI / 2 + (i - 3) * 0.32;
          line(ctx, [c.x + Math.cos(ang) * r0, Math.sin(ang) * r0 * 0.6], [c.x + Math.cos(ang) * (r0 + len), Math.sin(ang) * (r0 * 0.6 + len)]);
        }
      }
      st.crowns = st.crowns.filter((c) => st.clock - c.t0 < 0.55);
    }

    // Props for the current move, fading in and out.
    toLocal();
    if (seg?.mat) { ctx.globalAlpha = alpha; drawMat(ctx); ctx.globalAlpha = 1; }
    if (st.bike) {
      ctx.save();
      ctx.globalAlpha = clamp(st.clock / 0.4);
      ctx.translate(st.bike.x, 0);
      if (st.bike.rot) { ctx.translate(...BIKE.rear); ctx.rotate(st.bike.rot); ctx.translate(-BIKE.rear[0], -BIKE.rear[1]); }
      drawBike(ctx, st.bike);
      ctx.restore();
    }

    if (st.ground) { ctx.globalAlpha = 0.35 * clamp(st.clock / 0.3); ctx.lineWidth = 1.2; line(ctx, [-75, 0], [75, 0]); ctx.globalAlpha = 1; }
    if (!fig || fig.hidden) { box = null; return; }
    if (fig.burst != null) { // where the two hands meet
      const a = fig.burst, r0 = 4 + 6 * a, len = 5 * Math.sin(Math.PI * a), cy = -68 + (fig.y || 0);
      ctx.lineWidth = 1.4;
      for (let i = 0; i < 8; i++) { const g = (i / 8) * TAU; line(ctx, [Math.cos(g) * r0, cy + Math.sin(g) * r0], [Math.cos(g) * (r0 + len), cy + Math.sin(g) * (r0 + len)]); }
    }
    if (fig.buddy) {
      const b = fig.buddy;
      ctx.save(); ctx.translate(b.x || 0, b.y || 0); ctx.scale(b.flip || 1, 1);
      drawRig(ctx, rig(b.p), b.eyes); ctx.restore();
    }
    ctx.save();
    ctx.translate(fig.x || 0, fig.y || 0);
    if (fig.flip) ctx.scale(fig.flip, 1);
    if (fig.rot) { const pv = fig.piv || [0, HIP]; ctx.translate(...pv); ctx.rotate(fig.rot); ctx.translate(-pv[0], -pv[1]); }
    if (fig.lines) { ctx.lineWidth = 1.4; for (const [y, l] of [[-30, 10], [-20, 14], [-10, 8]]) line(ctx, [-26 - l, y], [-24, y]); }
    if (seg?.draw && !react) { ctx.globalAlpha = seg.prop ? alpha : 1; seg.draw(ctx, segT, fig); ctx.globalAlpha = 1; }
    drawRig(ctx, fig.r, fig.eyes);
    if (fig.sign) drawSign(ctx, fig.r, fig.sign, sign, dir);
    if (fig.mark) {
      const h = fig.r.head;
      ctx.save(); ctx.translate(h[0] + 7, h[1] - 9); ctx.scale(dir, 1);
      ctx.font = "700 11px system-ui, sans-serif"; ctx.textAlign = "center"; ctx.fillText(fig.mark, 0, 0);
      ctx.restore();
    }
    // Where he is on screen, for taps.
    const m = ctx.getTransform();
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    for (const q of Object.values(fig.r)) {
      const X = (m.a * q[0] + m.c * q[1] + m.e) / dpr, Y = (m.b * q[0] + m.d * q[1] + m.f) / dpr;
      if (st.water && Y > floor) continue;
      bx0 = Math.min(bx0, X); bx1 = Math.max(bx1, X); by0 = Math.min(by0, Y); by1 = Math.max(by1, Y);
    }
    box = bx0 < Infinity && !fig.buddy && !fig.sign ? [bx0 - 12, by0 - 14, bx1 + 12, by1 + 8] : null;
    ctx.restore();
  }

  // --- Running it
  function step(dt) {
    st.dt = react ? 0 : dt;
    st.clock += dt;
    for (const d of st.drops) { d.vy += 420 * dt; d.x += d.vx * dt; d.y += d.vy * dt; }
    st.drops = st.drops.filter((d) => d.y < 0 || d.vy < 0);

    if (react) {
      react.t += dt;
      const R = REACTIONS[react.i % REACTIONS.length];
      let rp = R.p(react.t);
      if (react.inWater) rp = shift(rp, 0, 46);
      const k = clamp(Math.min(react.t / 0.12, (REACT_FOR - react.t) / 0.15));
      const from = react.from;
      fig = { ...from, p: mix(from.p, rp, k), rot: from.rot && k < 0.5 ? from.rot : 0, eyes: k > 0.5, mark: k > 0.5 ? R.mark : null, y: react.inWater ? 0 : kind === "peek" ? from.y : (from.y || 0) * (1 - k), lines: false };
      if (react.onBike) fig.x = (from.x || 0) - 8;
      fig.r = rig(fig.p);
      if (react.t >= REACT_FOR) react = null;
      return;
    }

    if (closing) return;
    let seg = segs[si];
    segT += dt;
    while (seg && segT >= seg.dur) { segT -= seg.dur; si++; seg = segs[si]; if (seg) segT = Math.min(segT, 0.02); }
    if (!seg) { fig = null; close(); return; }
    const prevLow = fig && !fig.hidden ? lowPoint(fig) : -1;
    fig = seg.f(segT);
    fig.r = rig(fig.p);
    if (seg.splashy && st.water) {
      const low = lowPoint(fig);
      if (prevLow < 0 && low >= 0) splash(low.x ?? 0, false);
    }
  }
  // The lowest point of the figure, in his frame (y), with where it is across (x) tucked on.
  function lowPoint(f) {
    const c = Math.cos(f.rot || 0), sn = Math.sin(f.rot || 0), pv = f.piv || [0, HIP];
    let best = -Infinity, bx = 0;
    for (const q of Object.values(f.r)) {
      const dx = q[0] - pv[0], dy = q[1] - pv[1];
      const X = pv[0] + dx * c - dy * sn + (f.x || 0), Y = pv[1] + dx * sn + dy * c + (f.y || 0);
      if (Y > best) { best = Y; bx = X; }
    }
    const v = new Number(best); v.x = bx; return v;
  }

  function frame(now) {
    const dt = clamp((now - last) / 1000 || 0.016, 0, 0.05);
    last = now;
    step(dt);
    if (done) return;
    draw();
    raf = requestAnimationFrame(frame);
  }

  function close() {
    if (closing) return;
    closing = true;
    stage.classList.remove("open");
    setTimeout(finish, 400);
  }
  function finish() {
    done = true;
    cancelAnimationFrame(raf);
    canvas?.remove(); canvas = null;
    panel.removeEventListener("click", tap);
    panel.removeEventListener("pointermove", hover);
    panel.style.cursor = "";
  }

  // --- Taps
  const local = (e) => { const r = canvas?.getBoundingClientRect(); return r ? [e.clientX - r.left, e.clientY - r.top] : [-1, -1]; };
  const over = (e) => { if (!box || closing) return false; const [x, y] = local(e); return x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]; };
  function tap(e) {
    if (e.target.closest("button, a, input, label, select, textarea")) return;
    if (!over(e)) return;
    const from = react ? react.from : { ...fig };
    const i = react ? react.i + 1 : (tap.n = (tap.n ?? -1) + 1);
    if (!react) tap.n = i;
    react = { i, t: 0, from, inWater: !!segs[si]?.wet, onBike: !!st.bike && si >= 2 };
  }
  function hover(e) { panel.style.cursor = over(e) ? "pointer" : ""; }
  panel.addEventListener("click", tap);
  panel.addEventListener("pointermove", hover);

  stage.classList.add("open");
  stage.style.setProperty("--stage", STAGE + "px");
  setTimeout(() => { if (!done) { last = performance.now(); raf = requestAnimationFrame(frame); } }, 380);

  return () => { if (!done) finish(); stage.classList.remove("open"); };
}

// The page's solid background behind an element: the head is filled with it, so arms can pass behind.
function opaqueBg(el) {
  for (let e = el; e; e = e.parentElement) {
    const m = getComputedStyle(e).backgroundColor.match(/^rgba?\(([^)]+)\)$/);
    if (m) { const a = m[1].split(",").map(Number); if (a.length < 4 || a[3] >= 0.99) return `rgb(${a[0]}, ${a[1]}, ${a[2]})`; }
  }
  return matchMedia("(prefers-color-scheme: dark)").matches ? "#000" : "#fff";
}

// ---------------------------------------------------------------------------
// Scenes: his other appearances around the app. Each plays on a canvas that fills `host`
// (positioned by the page's CSS), with the floor `floor` px above its bottom edge.
// segs: [{ dur, f(t, st) → { p, x, y, eyes, mark, over(ctx, r, t) }, draw(ctx, t) }].
// hold: when the segments run out he stays put on the last frame (and the drawing stops).
// Returns a cleanup function.

function scene(host, { segs, s = 0.8, floor = 2, at = 0.5, dir = 1, hold = false, taps = true, tapEl = host, reactions, onEnd }) {
  let canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
  canvas.setAttribute("aria-hidden", "true");
  canvas.className = "mascot-fill";
  host.appendChild(canvas);
  const ink = getComputedStyle(host).color || "#111", paper = opaqueBg(host);
  const st = { dt: 0, clock: 0, W2: 0 };
  let si = 0, segT = 0, fig = null, react = null, box = null, raf = 0, last = 0, done = false, still = false;
  const R = reactions || REACTIONS.map((x) => (t) => ({ p: x.p(t), mark: x.mark }));

  function size() {
    const W = host.clientWidth, H = host.clientHeight, dpr = devicePixelRatio || 1;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
    st.W2 = W / 2 / s;
    return { W, H, dpr };
  }
  function step(dt) {
    st.clock += dt;
    if (react) {
      react.t += dt;
      const k = clamp(Math.min(react.t / 0.12, (REACT_FOR - react.t) / 0.15));
      const r = R[react.i % R.length](react.t, react.from.p);
      fig = { ...react.from, p: mix(react.from.p, r.p, k), eyes: k > 0.5 || react.from.eyes, mark: k > 0.5 ? r.mark : null };
      fig.r = rig(fig.p);
      if (react.t >= REACT_FOR) { react = null; fig = { ...fig, ...lastFig }; if (si >= segs.length) still = true; }
      return;
    }
    const seg = segs[si];
    if (!seg) return;
    segT += dt;
    st.dt = dt;
    if (segT >= seg.dur) {
      segT -= seg.dur; si++;
      if (si >= segs.length) {
        if (!hold) { end(); return; }
        segT = seg.dur; si = segs.length; fig = lastFig; still = true; return;
      }
    }
    fig = segs[si].f(segT, st);
    fig.r = rig(fig.p);
    lastFig = fig;
  }
  let lastFig = null;
  function draw() {
    const { W, H, dpr } = size();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = ctx.fillStyle = ink;
    ctx.paper = paper;
    ctx.lineCap = ctx.lineJoin = "round";
    const ox = typeof at === "function" ? at(W) : W * at;
    ctx.setTransform(dpr * s * dir, 0, 0, dpr * s, dpr * ox, dpr * (H - floor));
    const seg = segs[Math.min(si, segs.length - 1)];
    const t = si >= segs.length ? seg.dur : segT;
    ctx.globalAlpha = clamp(st.clock / 0.3);
    seg.draw?.(ctx, t, fig);
    if (!fig || fig.hidden) { box = null; ctx.globalAlpha = 1; return; }
    ctx.save();
    ctx.translate(fig.x || 0, fig.y || 0);
    if (fig.rot) { const pv = fig.piv || [0, HIP]; ctx.translate(...pv); ctx.rotate(fig.rot); ctx.translate(-pv[0], -pv[1]); }
    fig.under?.(ctx, fig.r, t);
    drawRig(ctx, fig.r, fig.eyes);
    fig.over?.(ctx, fig.r, t);
    if (fig.mark) {
      const h = fig.r.head;
      ctx.save(); ctx.translate(h[0] + 7, h[1] - 9); ctx.scale(dir, 1);
      ctx.font = "700 11px system-ui, sans-serif"; ctx.textAlign = "center"; ctx.fillText(fig.mark, 0, 0);
      ctx.restore();
    }
    const m = ctx.getTransform();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of Object.values(fig.r)) {
      const X = (m.a * q[0] + m.c * q[1] + m.e) / dpr, Y = (m.b * q[0] + m.d * q[1] + m.f) / dpr;
      x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y);
    }
    box = [x0 - 10, y0 - 12, x1 + 10, y1 + 6];
    ctx.restore();
    ctx.globalAlpha = 1;
  }
  function frame(now) {
    const dt = clamp((now - last) / 1000 || 0.016, 0, 0.05);
    last = now;
    step(dt);
    if (done) return;
    draw();
    if (still && !react) { raf = 0; return; }
    raf = requestAnimationFrame(frame);
  }
  function wake() { if (!raf && !done) { last = performance.now(); raf = requestAnimationFrame(frame); } }

  const over = (e) => {
    if (!box || done) return false;
    const r = canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    return x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
  };
  function tap(e) {
    if (!over(e)) return;
    e.preventDefault(); e.stopPropagation();
    const from = react ? react.from : { ...fig };
    const i = react ? react.i + 1 : (tap.n = (tap.n ?? -1) + 1);
    react = { i, t: 0, from };
    wake();
  }
  function hover(e) { tapEl.style.cursor = over(e) ? "pointer" : ""; }
  if (taps) { tapEl.addEventListener("click", tap, true); tapEl.addEventListener("pointermove", hover); }

  // A spot that was hidden (a day not shown on a phone, say) starts over when it comes into view.
  let shown = host.clientWidth > 0;
  const ro = new ResizeObserver(() => {
    const now = host.clientWidth > 0;
    if (now && !shown) { si = 0; segT = 0; st.clock = 0; still = false; react = null; wake(); }
    else if (now && !raf && !done) draw();
    shown = now;
  });
  ro.observe(host);

  function end() {
    done = true;
    ro.disconnect();
    cancelAnimationFrame(raf);
    canvas?.remove(); canvas = null;
    if (taps) { tapEl.removeEventListener("click", tap, true); tapEl.removeEventListener("pointermove", hover); tapEl.style.cursor = ""; }
    onEnd?.();
  }
  wake();
  return () => { if (!done) { onEnd = null; end(); } };
}

// Fades in where he stands.
const appear = (p, dur = 0.35) => ({ dur, f: () => ({ p, eyes: true }) });
const hold = (p, extra = {}) => ({ dur: 0.5, f: () => ({ p, eyes: true, ...extra }) });

// Empty lists: a shrug when nothing matches, a stretch while there's nothing yet, calm when nothing changed.
export function emptyCameo(host, kind) {
  let segs;
  if (kind === "shrug") {
    const sh = REACTIONS[0].p();
    segs = [appear(FRONT), { dur: 2.6, f: (t) => ({ p: seq(t, [[0, FRONT], [0.3, sh], [1.0, sh], [1.3, FRONT], [1.6, sh], [2.3, sh], [2.6, FRONT]]), eyes: true, mark: (t > 0.3 && t < 1.05) || (t > 1.6 && t < 2.35) ? "?" : null }) }, hold(FRONT)];
  } else if (kind === "calm") {
    const m = MOVES.meditate;
    segs = [appear(FRONT), { dur: 2.2, draw: (ctx) => drawMat(ctx), f: (t) => m.f(t) }, { dur: 0.1, draw: (ctx) => drawMat(ctx), f: () => m.f(2.2) }];
  } else {
    const a = pick(["sideBend", "fold"]), b = a === "fold" ? "sideBend" : "plie";
    segs = [appear(FRONT), { dur: MOVES[a].dur, f: (t) => MOVES[a].f(t) }, { dur: 0.3, f: () => ({ p: FRONT }) }, { dur: MOVES[b].dur, f: (t) => MOVES[b].f(t) }, hold(FRONT)];
  }
  return scene(host, { segs, s: 0.75, floor: 4, hold: true });
}

// A day with no classes at all (the Monon Center is closed): he naps in a hammock. Santa hat in December.
export function hammock(host, { santa = false } = {}) {
  const lying = { v: "s", hip: [11, -13.5], lean: -1.36, fL: [35, -20], fR: [33, -23.5], hL: [-14, -26.5], hR: [-11, -25.5], kp: [[0, -1], [0, -1]], ep: [[0, -1], [0.3, -1]] };
  const posts = (ctx) => { ctx.lineWidth = 2.2; line(ctx, [-39, 0], [-39, -27]); line(ctx, [39, 0], [39, -27]); };
  const net = (ctx) => { ctx.lineWidth = 1.8; ctx.beginPath(); ctx.moveTo(-39, -25); ctx.quadraticCurveTo(0, 3, 39, -25); ctx.stroke(); };
  const swayAt = (t) => 0.05 * Math.sin(t * 1.7) * Math.exp(-t / 9);
  const z = (ctx, r, t) => {
    if (santa) drawSanta(ctx, r);
    ctx.save(); ctx.font = "700 8px system-ui, sans-serif"; ctx.textAlign = "center";
    for (let i = 0; i < 3; i++) {
      const a = ((t + i * 0.8) % 2.4) / 2.4;
      if (t > 14) break;
      ctx.globalAlpha = Math.sin(Math.PI * a) * 0.9;
      ctx.save(); ctx.translate(r.head[0] + 4 + a * 7, r.head[1] - 6 - a * 13); ctx.scale(-1, 1); ctx.fillText("z", 0, 0); ctx.restore();
    }
    ctx.restore();
  };
  const sway = { dur: 15, draw(ctx) { posts(ctx); }, f(t) { return { p: lying, rot: swayAt(t), piv: [0, -25], under: net, over: (c, r) => z(c, r, t) }; } };
  const rest = { dur: 0.1, draw(ctx) { posts(ctx); }, f: () => ({ p: lying, piv: [0, -25], under: net, over: (c, r) => santa && drawSanta(c, r) }) };
  // Tapped: he props himself up and waves from the hammock.
  const waveUp = (t) => ({ p: P(lying, { lean: -1.05, hR: [-4 + 3 * Math.sin(t * 13), -45], ep: [[0, -1], [1, 0]] }), mark: null });
  return scene(host, { segs: [sway, rest], s: 0.78, floor: 6, dir: -1, hold: true, reactions: [waveUp] });
}

// While syncing: he jogs along the bottom of the header, across and off the other side.
export function syncRun(host, onEnd) {
  const SPEED = 190;
  const W2 = () => host.clientWidth / 2 / 0.55;
  const run = { dur: (2 * W2() + 80) / SPEED, f: (t) => { const x = -W2() - 40 + SPEED * t; return { p: runP(x / STRIDE), x }; } };
  return scene(host, { segs: [run], s: 0.55, floor: 1, dir: -1, taps: false, onEnd });
}
