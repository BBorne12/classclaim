// The coach card's Easter eggs. Pull the card up and the stick figure is underneath, up to something:
// lifting the card over his head, dozing on the sideline, on a trampoline, skipping rope, or pulling
// back in a tug-of-war. Each new pull shows a different one, and all five come up before any repeats.
// What he does follows the pull: how high the card is, how fast, and how far to the side.
// Let go and he gets a moment to finish before the card comes down (on phones it covers the whole width).
// (The Streak card has its own: stickman.js.)

import { FRONT, SIDE, P, mix, shift, seq, rig, drawRig, drawChair } from "./mascot.js?v=20261224a";

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);
const TAU = Math.PI * 2;
const osc = (t, per) => (1 - Math.cos((TAU * t) / per)) / 2;
const line = (ctx, ...pts) => { ctx.beginPath(); ctx.moveTo(...pts[0]); for (const q of pts.slice(1)) ctx.lineTo(...q); ctx.stroke(); };

// ---------------------------------------------------------------------------
// The scenes. Units are the figure's own (about 60 tall), the floor is y = 0 and y goes down.
// Each is made fresh for a pull: make() → { step(st, dt), draw(ctx, st) }. st, kept by the card below:
//   h: how high the card's bottom edge is; x: how far it's been moved sideways; v: how fast it's rising
//   p: how far through its travel (0 to 1); t: seconds so far; rel: seconds since it was let go (null while held)
//   and for the scene to set: bump (px it knocks the card up), tug (px it drags it down), tilt (radians)
// top: the highest the card goes. show: let go below this and the card just drops.
// keep, hold: once let go, the card settles to height `keep` and stays for `hold` seconds, then drops
// (or is lowered over `lower` seconds).

function put(ctx, p, x, y, { rot = 0, piv = [0, -28] } = {}) {
  ctx.save(); ctx.translate(x, y);
  if (rot) { ctx.translate(...piv); ctx.rotate(rot); ctx.translate(-piv[0], -piv[1]); }
  const r = rig(p);
  drawRig(ctx, r, false); // no face
  ctx.restore();
  return r;
}
function mark(ctx, text, x, y, size = 11) {
  ctx.font = `700 ${size}px system-ui, sans-serif`; ctx.textAlign = "center"; ctx.fillText(text, x, y);
}
// Feet that stay planted and take little steps when the body moves off them.
function feet() {
  const f = [{ x: null, y: 0 }, { x: null, y: 0 }];
  return (x, spread, dt) => {
    f.forEach((a, i) => {
      const want = x + (i ? spread : -spread), other = f[1 - i];
      if (a.x == null) a.x = want;
      if (a.k == null && other.k == null && Math.abs(want - a.x) > 3.5) { a.k = 0; a.from = a.x; }
      if (a.k != null) {
        a.k += dt / 0.13;
        if (a.k >= 1) { a.x = want; a.y = 0; a.k = null; }
        else { a.x = lerp(a.from, want, ease(a.k)); a.y = -3 * Math.sin(Math.PI * a.k); }
      }
    });
    return f.map((a) => [a.x, a.y]);
  };
}

const SCENES = {
  // He's under the card, pressing it up overhead: squatting low at first, standing tall at full
  // reach. Pull it higher than that and he hangs on, feet off the floor.
  lift: {
    top: 150, give: 1.7, show: 46, keep: 61, hold: 1.3, lower: 0.9,
    make() {
      let x = 0, strain = 0, ft = [[0, 0], [0, 0]], sweat = [], next = 0;
      const walk = feet();
      return {
        step(st, dt) {
          x += (st.x - x) * (1 - Math.exp(-dt * 9));
          strain = clamp(strain + (st.h > 55 ? dt / 1.6 : -dt * 1.5));
          if (st.rel != null && st.rel < 1) strain = Math.max(strain, 0.8);
          const k = clamp((st.h - 43) / 18.5);
          ft = walk(x, lerp(12, 6, k), dt);
          st.tilt = strain * 0.007 * Math.sin(st.t * 33);
          next -= dt;
          if (strain > 0.45 && next <= 0) { next = 0.3; const d = Math.random() < 0.5 ? -1 : 1; sweat.push({ x: x + 7 * d, y: -st.h + 9, vx: 20 * d, vy: -14 }); }
          for (const d of sweat) { d.vy += 150 * dt; d.x += d.vx * dt; d.y += d.vy * dt; }
          sweat = sweat.filter((d) => d.y < 0);
        },
        draw(ctx, st) {
          const up = Math.max(0, st.h - 61.6), h = clamp(st.h, 43, 61.6), j = strain * 0.7 * Math.sin(st.t * 47);
          const p = P(FRONT, { hip: [x + j, -(h - 36.2)], fL: ft[0], fR: ft[1], hL: [st.x - 13, -h + 1.2], hR: [st.x + 13, -h + 1.2], kp: [[-1, -0.35], [1, -0.35]], ep: [[-1, 0.25], [1, 0.25]] });
          p.lean = clamp((st.x - x) / 40, -0.15, 0.15);
          if (up > 0) { // off the floor: legs dangle and kick
            const k = ease(clamp(up / 8)), kick = 5 * Math.sin(st.t * 9), sway = clamp((st.x - x) * -0.8, -12, 12);
            Object.assign(p, mix(p, P(p, { fL: [x + sway - 4 + kick, -2 - 2 * Math.max(0, kick / 5)], fR: [x + sway + 4 + kick, -2 + 2 * Math.min(0, kick / 5)] }), k));
          }
          put(ctx, p, 0, -up);
          ctx.lineWidth = 1.5;
          for (const d of sweat) line(ctx, [d.x, d.y], [d.x - d.vx * 0.03, d.y - d.vy * 0.03 - 1.5]);
          if (st.rel != null && st.rel < 0.7) mark(ctx, "!", st.x + 24, -st.h + 14, 14);
        },
      };
    },
  },

  // The coach, asleep in a chair on the sideline. Caught, he jumps up and gets very busy with his clipboard.
  sideline: {
    top: 205, give: 0.8, show: 60, keep: 78, hold: 1.75,
    make() {
      const ASLEEP = P(SIDE, { hip: [-7, -17], lean: -0.1, fL: [9, 0], fR: [6, 0], hL: [3, -19], hR: [1, -19], kp: [[1, -1], [1, -1]], head: [3.6, 2.6] });
      const AWAKE = P(ASLEEP, { lean: 0.05, head: [0, 0] });
      let state = "asleep", t = 0, x = 18, ft = [[13, 0], [23, 0]], cheer = 0, stir = 0, from = null;
      const walk = feet();
      const go = (s) => { state = s; t = 0; };
      const clipboard = (ctx, cx, cy, rot = 0) => {
        ctx.save(); ctx.translate(cx, cy); ctx.rotate(rot);
        ctx.lineWidth = 1.7; ctx.beginPath(); ctx.rect(-5.5, -7, 11, 14);
        const ink = ctx.fillStyle; ctx.fillStyle = ctx.paper; ctx.fill(); ctx.stroke(); ctx.fillStyle = ink;
        ctx.fillRect(-2.6, -8.6, 5.2, 2.8);
        ctx.lineWidth = 1; for (const y of [-2.4, 0.8, 4]) line(ctx, [-3, y], [y === 4 ? 1 : 3, y]);
        ctx.restore();
      };
      const busy = (st) => {
        const w = Math.sin(st.t * 17), look = Math.sin(st.t * 2.1) > 0.2;
        const write = P(FRONT, { hip: [x, -25.5], fL: ft[0], fR: ft[1], hL: [x - 6, -34], hR: [x + 2 + 1.4 * w, -36 + 0.7 * w], ep: [[-1, 0.4], [1, 0.6]], head: look ? [0, 0] : [-1, 1.4] });
        const pump = osc(st.t, 0.4), hop = 3.5 * Math.abs(Math.sin((st.t * Math.PI) / 0.4));
        const yay = shift(P(write, { hR: [x + lerp(13, 11, pump), lerp(-47, -65, pump)], ep: [[-1, 0.4], [1, 0.9]], head: [0, 0] }), 0, -hop);
        return mix(write, yay, ease(cheer));
      };
      return {
        step(st, dt) {
          t += dt;
          stir = clamp(stir + (st.h > 52 && Math.abs(st.v) > 20 ? dt * 5 : -dt * 1.2));
          if (state === "asleep" && st.rel == null && st.h > 74) go("jump");
          if (state === "jump" && t > 0.6) go("busy");
          if (state === "busy" && st.rel != null && st.rel > 0.35) { from = busy(st); go("sit"); }
          if (state === "sit" && t > 0.5) go("asleep");
          if (state === "sit" && st.rel == null) go("jump");
          if (state === "jump" || state === "busy") {
            x += (clamp(20 + st.x * 1.1, 12, 48) - x) * (1 - Math.exp(-dt * 6));
            ft = walk(x, 5, dt);
          }
          cheer = clamp(cheer + (state === "busy" && st.rel == null && (st.h > 120 || Math.abs(st.v) > 150) ? dt * 5 : -dt * 3));
        },
        draw(ctx, st) {
          drawChair(ctx);
          if (state === "asleep") {
            const breathe = 0.6 * Math.sin(st.t * 2.2), up = ease(stir);
            const p = mix(P(ASLEEP, { head: [3.6, 2.6 + breathe] }), AWAKE, up * 0.8);
            const r = put(ctx, p, 0, 0);
            clipboard(ctx, 21, -7, 0.12);
            if (up < 0.5) for (let i = 0; i < 3; i++) {
              const a = ((st.t + i * 0.7) % 2.1) / 2.1;
              ctx.save(); ctx.globalAlpha *= Math.sin(Math.PI * a) * (1 - 2 * up);
              mark(ctx, "z", r.head[0] + 6 + a * 9, r.head[1] - 6 - a * 14, 8); ctx.restore();
            }
            return;
          }
          let p;
          if (state === "jump") {
            const startle = shift(P(FRONT, { hL: [-11, -46], hR: [11, -46], ep: [[-1, 0.8], [1, 0.8]] }), 2, -7);
            p = t < 0.16 ? mix(AWAKE, startle, ease(t / 0.16)) : mix(startle, busy(st), ease(clamp((t - 0.2) / 0.36)));
          } else if (state === "sit") p = mix(from, ASLEEP, ease(clamp(t / 0.45)));
          else p = busy(st);
          const held = state === "busy" || (state === "jump" && t > 0.3) || (state === "sit" && t < 0.15);
          if (!held) clipboard(ctx, 21, -7, 0.12);
          const r = put(ctx, p, 0, 0);
          if (held) clipboard(ctx, r.handL[0] + 3.5, r.handL[1] - 1, -0.08);
          if (state === "jump" && t < 0.5) mark(ctx, "!", r.head[0] + 12, r.head[1] - 3, 13);
          if (state === "busy" && st.rel != null) mark(ctx, "?", r.head[0] + 11, r.head[1] - 3, 11);
        },
      };
    },
  },

  // Bouncing on a trampoline, as high as the card leaves room for. With enough room, he flips.
  trampoline: {
    top: 215, give: 0.8, show: 60, keep: 100, hold: 1.5,
    make() {
      const BED = 10, G = 520, TALL = 61;
      const UP = P(FRONT, { hL: [-13, -57], hR: [13, -57], ep: [[-1, 0.5], [1, 0.5]], fL: [-3, 0], fR: [3, 0] });
      const WIDE = P(FRONT, { hL: [-17, -48], hR: [17, -48], ep: [[-1, 0.7], [1, 0.7]], fL: [-8, -2], fR: [8, -2] });
      const TUCK = P(FRONT, { hip: [0, -24], lean: 0, fL: [-4, -13], fR: [4, -13], hL: [-7.5, -22], hR: [7.5, -22], kp: [[-1, -0.7], [1, -0.7]], ep: [[-1, 0.2], [1, 0.2]], head: [0, 2] });
      const BEND = P(FRONT, { hip: [0, -20], fL: [-5, 0], fR: [5, 0], hL: [-12, -27], hR: [12, -27], kp: [[-1, -0.3], [1, -0.3]] });
      let z = 0, vz = 0, x = 0, vx = 0, ct = 0, air = 0, T = 0.4, flip = 0, dip = 3, ground = true, side = 1;
      return {
        step(st, dt) {
          st.need = ground ? 0 : z + BED + TALL + 4; // let go mid-air: the card waits for him to come down
          if (ground) {
            ct += dt / 0.2; z = -dip * Math.sin(Math.PI * clamp(ct));
            if (ct >= 1) {
              const J = clamp(st.h - BED - TALL - 5, 3, 112);
              ground = false; z = 0; vz = Math.sqrt(2 * G * J); air = 0; T = (2 * vz) / G;
              vx = (clamp(st.x, -18, 18) - x) / T;
              flip = J > 32 ? (side = -side) * (J > 88 ? 2 : 1) : 0; dip = clamp(2.5 + J * 0.09, 3, 8);
            }
          } else {
            air += dt; vz -= G * dt; z += vz * dt; x += vx * dt;
            // The card came down on him: a bop on the head, and the card hops.
            if (!flip && st.h > 66 && z + BED + TALL > st.h && vz > -60) { z = Math.max(0, st.h - BED - TALL); vz = -60; st.bump = 5; }
            if (z <= 0 && vz < 0) { z = 0; ground = true; ct = 0; }
          }
        },
        draw(ctx, st) {
          // The bed sags where he lands, on a frame with four legs.
          const sag = ground ? -z : 0;
          ctx.lineWidth = 2.4;
          line(ctx, [-31, 0], [-28, -BED]); line(ctx, [31, 0], [28, -BED]);
          line(ctx, [-15, 0], [-17, -BED + 2]); line(ctx, [15, 0], [17, -BED + 2]);
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.moveTo(-31, -BED); ctx.lineTo(-26, -BED); ctx.quadraticCurveTo(x, -BED + sag * 2, 26, -BED); ctx.lineTo(31, -BED); ctx.stroke();
          const u = clamp(air / T);
          let p, rot = 0;
          if (ground) p = mix(UP, BEND, Math.sin(Math.PI * clamp(ct)));
          else if (flip) {
            const tuck = clamp(Math.min(u - 0.12, 0.88 - u) / 0.14);
            p = mix(UP, TUCK, ease(tuck)); rot = flip * TAU * ease(clamp((u - 0.14) / 0.72));
          } else p = mix(UP, WIDE, Math.sin(Math.PI * u));
          put(ctx, p, x, -BED - z, { rot });
        },
      };
    },
  },

  // Skipping rope: faster the higher and quicker the pull, up to two turns a jump. Let go and he trips up.
  jumprope: {
    top: 205, give: 0.8, show: 60, keep: 80, hold: 1.75,
    make() {
      let turn = 0.25, x = 0, zip = 0, dbl = false, bx = 0;
      const rope = (ctx, l, r, Y, wide) => {
        const cy = (Y - 0.25 * ((l[1] + r[1]) / 2)) / 0.75;
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(...l); ctx.bezierCurveTo(l[0] - wide, cy, r[0] + wide, cy, ...r); ctx.stroke();
      };
      return {
        step(st, dt) {
          x += (st.x - x) * (1 - Math.exp(-dt * 5));
          zip = clamp(zip + (Math.abs(st.v) > 100 ? dt * 3 : -dt * 0.6));
          if (st.rel != null) return;
          const before = Math.floor(turn / 2);
          turn += dt * (dbl ? 2.9 : 1.35 + 0.6 * clamp(st.p) + 0.6 * zip);
          // Only change between singles and doubles as a jump ends.
          if (Math.floor(turn / 2) !== before) dbl = st.p > 0.72 || zip > 0.85;
          bx = x;
        },
        draw(ctx, st) {
          if (st.rel != null) { // tangled round his ankles, a wobble, then a shrug
            const t = st.rel, k = ease(clamp(t / 0.22));
            const wob = 0.2 * Math.sin(t * 15) * Math.exp(-t * 4);
            const trip = P(FRONT, { lean: wob, fL: [-2.5, 0], fR: [2.5, 0], hL: [-15, -36], hR: [15, -36], ep: [[-1, 0.6], [1, 0.6]] });
            const shrug = P(FRONT, { fL: [-2.5, 0], fR: [2.5, 0], hL: [-14, -43], hR: [14, -43], ep: [[-0.4, 1], [0.4, 1]], head: [1.2, 0.4] });
            const p = seq(t, [[0, FRONT], [0.2, trip], [0.6, trip], [0.85, shrug], [1.6, shrug]]);
            const r = put(ctx, p, bx, 0);
            ctx.save(); ctx.globalAlpha *= k; ctx.lineWidth = 1.5;
            for (const [y, w, a] of [[-4, 6.5, 0.12], [-7.5, 6, -0.16], [-11, 5.6, 0.1]]) { ctx.beginPath(); ctx.ellipse(bx, y, w, 1.9, a, 0, TAU); ctx.stroke(); }
            ctx.beginPath(); ctx.moveTo(bx + 6, -5); ctx.bezierCurveTo(bx + 14, 2, bx + 18, -5, bx + 25, -1); ctx.stroke();
            ctx.beginPath(); ctx.moveTo(bx - 6, -8); ctx.bezierCurveTo(bx - 14, 2, bx - 17, -4, bx - 23, -1); ctx.stroke();
            ctx.lineWidth = 3; line(ctx, [bx + 25, -1.4], [bx + 30, -1.4]); line(ctx, [bx - 28, -1.4], [bx - 23, -1.4]);
            ctx.restore();
            if (t > 0.8) mark(ctx, "?", bx + r.head[0] + 11, r.head[1] - 4);
            return;
          }
          // turn counts rope turns; it's under his feet at every whole number and a half.
          const u = dbl ? (turn % 2) / 2 : turn % 1;
          const hop = (dbl ? 17 : 7.5) * Math.sin(Math.PI * clamp((u - 0.15) / 0.7));
          const a = TAU * (turn % 1), front = Math.sin(a) > 0;
          const w = [1.6 * Math.sin(a), 1.6 * Math.cos(a)], bend = hop < 1 ? 1.6 : 0;
          const p = P(FRONT, { hip: [0, -25.5 + bend], fL: [-2.6, 0], fR: [2.6, 0], hL: [-12.5 - w[0], -29 + w[1]], hR: [12.5 + w[0], -29 + w[1]], ep: [[-0.6, 1], [0.6, 1]] });
          const l = [bx + p.hL[0], p.hL[1] - hop], r = [bx + p.hR[0], p.hR[1] - hop];
          const Y = lerp(-0.8, -78 - hop, (1 + Math.cos(a)) / 2), wide = 9 + 7 * Math.abs(Math.cos(a));
          if (!front) rope(ctx, l, r, Y, wide);
          put(ctx, p, bx, -hop);
          if (front) rope(ctx, l, r, Y, wide);
        },
      };
    },
  },

  // A tug-of-war with the card. He digs in, skids when it's pulled harder, and heaves it down when it eases.
  tug: {
    top: 200, give: 0.8, show: 58, keep: 76, hold: 2.05,
    make() {
      let base = -50, slide = 0, heave = 0, puffs = [], next = 0, at = null;
      return {
        step(st, dt) {
          if (st.rel == null) {
            at = null;
            const want = -54 + 24 * clamp(st.p) + st.x * 0.6, was = base;
            base += (want - base) * (1 - Math.exp(-dt * 5));
            slide = lerp(slide, (base - was) / dt, 0.2);
            heave = osc(st.t, 1.05);
            st.tug = heave * (st.v < -14 ? 13 : 7) * clamp((st.h - 40) / 25);
            next -= dt;
            if (slide > 9 && next <= 0) { next = 0.07; puffs.push({ x: base + 9, y: -1, t: 0 }); }
          } else { st.tug = 0; at ??= base; }
          for (const d of puffs) { d.t += dt; d.x += 16 * dt; d.y -= 9 * dt; }
          puffs = puffs.filter((d) => d.t < 0.4);
        },
        draw(ctx, st) {
          ctx.lineWidth = 1.3;
          for (const d of puffs) { ctx.save(); ctx.globalAlpha *= 1 - d.t / 0.4; ctx.beginPath(); ctx.arc(d.x, d.y, 1.2 + d.t * 7, 0, TAU); ctx.stroke(); ctx.restore(); }
          if (st.rel == null) {
            const T = clamp(st.p), lean = -0.3 - 0.16 * T - 0.14 * heave;
            const hip = [-6 - 2 * heave, -18.5 + 1.5 * heave], neck = [hip[0] + Math.sin(lean) * 20, hip[1] - Math.cos(lean) * 20];
            const end = [st.x + 6 - base, -st.h], dx = end[0] - neck[0], dy = end[1] - neck[1], d = Math.hypot(dx, dy) || 1;
            // Hands low on the rope, in front of his chest, so it runs well clear of his head and neck.
            const grab = [neck[0] + 15, neck[1] + 5 - 5 * clamp(-dy / d)];
            const ex = end[0] - grab[0], ey = end[1] - grab[1], e = Math.hypot(ex, ey) || 1;
            const near = [grab[0] - (ex / e) * 5, grab[1] - (ey / e) * 5];
            const p = P(SIDE, { hip, lean, fL: [12, 0], fR: [5, 0], hL: grab, hR: near, kp: [[1, -0.5], [1, -0.5]], ep: [[-0.2, 1], [-0.2, 1]] });
            ctx.lineWidth = 1.8;
            line(ctx, [base + end[0], end[1]], [base + near[0], near[1]]);
            ctx.beginPath(); ctx.moveTo(base + near[0], near[1]); ctx.quadraticCurveTo(base + near[0] + 1, near[1] + 5, base + near[0] + 5, near[1] + 8); ctx.stroke(); // a short loose end
            ctx.beginPath(); ctx.arc(base + end[0], end[1] + 2.5, 2.4, 0, TAU); ctx.fill();
            put(ctx, p, base, 0);
            return;
          }
          // The rope comes loose: over he goes, sits a second, then gets up and takes a bow.
          const t = st.rel, x = (at ?? base) - 9 * ease(clamp(t / 0.35));
          const back = P(SIDE, { hip: [-6, -18], lean: -0.6, fL: [12, -2], fR: [5, 0], hL: [8, -38], hR: [4, -40], kp: [[1, -0.5], [1, -0.5]] });
          const legsUp = P(SIDE, { hip: [-9, -5], lean: -0.75, fL: [12, -15], fR: [9, -11], hL: [-24, -5], hR: [-21, -4], kp: [[1, -1], [1, -1]], ep: [[-1, 0], [-1, 0]] });
          const sit = P(SIDE, { hip: [-9, -4], lean: -0.25, fL: [15, 0], fR: [13, 0], hL: [-19, -1], hR: [-17, -1], kp: [[0.3, -1], [0.3, -1]], ep: [[-1, 0.2], [-1, 0.2]] });
          const bow = P(SIDE, { hip: [-3, -25], lean: 0.85, hL: [6, -17], hR: [4, -17] });
          ctx.lineWidth = 1.8;
          const rx = (at ?? base) + 16, drop = ease(clamp(t / 0.3));
          ctx.beginPath(); ctx.moveTo(rx, lerp(-34, -1, drop)); ctx.bezierCurveTo(rx + 10, lerp(-44, -7, drop), rx + 20, lerp(-50, 4, drop), rx + 36, lerp(-62, -1, drop)); ctx.stroke();
          const r = put(ctx, seq(t, [[0, back], [0.2, legsUp], [0.42, sit], [0.95, sit], [1.25, SIDE], [1.4, bow], [1.8, bow], [2.0, SIDE]]), x, 0);
          if (t > 0.38 && t < 0.95) for (let i = 0; i < 3; i++) { // seeing stars
            const a = t * 6 + (i * TAU) / 3;
            mark(ctx, "*", x + r.head[0] + 10 * Math.cos(a), r.head[1] - 7 + 3 * Math.sin(a), 10);
          }
        },
      };
    },
  },
};
export const SCENE_NAMES = Object.keys(SCENES);

// All five in a random order before any comes round again, and never the same one twice in a row.
function nextScene() {
  const asked = new URLSearchParams(location.search).get("egg");
  if (SCENES[asked]) return asked;
  const KEY = "cc.coachEggs";
  let bag = [], last = null;
  try { ({ bag = [], last = null } = JSON.parse(localStorage.getItem(KEY)) || {}); } catch { /* none saved */ }
  bag = Array.isArray(bag) ? bag.filter((k) => SCENES[k]) : [];
  if (!bag.length) {
    bag = SCENE_NAMES.map((k) => [Math.random(), k]).sort((a, b) => a[0] - b[0]).map((a) => a[1]);
    if (bag[0] === last) bag.push(bag.shift());
  }
  const pick = bag.shift();
  try { localStorage.setItem(KEY, JSON.stringify({ bag, last: pick })); } catch { /* private mode */ }
  return pick;
}

// ---------------------------------------------------------------------------
// The card: grabbed, pulled up, moved around and let go. Returns a cleanup function.

export function coachEgg(card) {
  if (!card || matchMedia("(prefers-reduced-motion: reduce)").matches) return () => {};
  const G = 2900; // the card falling, px/s²
  let base = "", canvas = null, ctx = null, raf = 0, last = 0, ink = "#111", paper = "#fff";
  let ptr = null, dragging = false, geo = null, def = null, scene = null;
  let lift = 0, liftV = 0, cardX = 0, bump = 0, from = 0, pull = 0;
  const st = { h: 0, x: 0, v: 0, p: 0, t: 0, rel: null, bump: 0, tug: 0, tilt: 0, need: 0 };

  const measure = () => {
    if (!card.style.transform) { const t = getComputedStyle(card).transform; base = t && t !== "none" ? t : ""; }
    const r = card.getBoundingClientRect(), bottom = r.bottom;
    // The floor is where the card's bottom edge rests, so everything starts out hidden behind the card.
    const floor = Math.min(innerHeight - 16, bottom - 5);
    const s = clamp(innerHeight / 760, 0.85, 1.25); // the size he is on the Streak card
    geo = { cx: r.left + r.width / 2, bottom, floor, s, gap: bottom - floor, max: def.top * s + bottom - floor };
  };
  const heightOf = (l) => (l - geo.gap) / geo.s;
  const liftFor = (h) => h * geo.s + geo.gap;

  const ensureCanvas = () => {
    if (canvas) return;
    canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    Object.assign(canvas.style, { position: "fixed", inset: "0", zIndex: "40", pointerEvents: "none" });
    document.body.appendChild(canvas);
    ctx = canvas.getContext("2d");
    const cs = getComputedStyle(card);
    ink = cs.color || ink;
    paper = getComputedStyle(document.documentElement).getPropertyValue("--surface").trim() || paper;
  };

  function step(dt) {
    const was = lift;
    if (dragging) {
      // Follows the hand, a little behind it, and harder to pull the higher it gets.
      const want = geo.max * (1 - Math.exp(-pull / (geo.max * def.give)));
      lift += (want - lift) * (1 - Math.exp(-dt * 30));
      liftV = 0;
    } else {
      cardX *= Math.exp(-dt * (st.rel != null ? 3 : 14));
      if (Math.abs(cardX) < 0.3) cardX = 0;
      if (st.rel != null && !st.done) {
        st.rel += dt;
        const t = st.rel;
        if (def.lower) { // he puts it down himself
          const held = lerp(from, Math.min(from, liftFor(def.keep)), ease(clamp(t / 0.35)));
          const dip = held - 5 * osc(t, def.hold / 2) * (t < def.hold ? 1 : 0);
          lift = t < def.hold ? dip : Math.min(from, liftFor(def.keep)) * (1 - ease(clamp((t - def.hold) / def.lower)));
          if (t >= def.hold + def.lower) { lift = 0; st.rel = null; }
        } else {
          lift = lerp(from, Math.min(from, liftFor(def.keep)), ease(clamp(t / 0.5)));
          lift = Math.max(lift, Math.min(was, liftFor(st.need)));
          if (t >= def.hold) { liftV = 0; st.done = true; }
        }
      } else {
        liftV += G * dt; lift -= liftV * dt;
        if (lift <= 0) { lift = 0; liftV = liftV > 160 ? -liftV * 0.28 : 0; }
      }
    }
    st.t += dt;
    st.h = heightOf(lift); st.x = cardX / geo.s; st.p = lift / geo.max;
    st.v = lerp(st.v, (lift - was) / dt / geo.s, 0.25);
    // Once the card is dropping for good, he holds his last frame until it has covered him.
    if (!st.done) scene.step(st, dt);
    if (st.bump) { bump = st.bump; st.bump = 0; }
    bump *= Math.exp(-dt * 12);
    const y = lift > 0.2 ? Math.max(0, lift + bump - st.tug) : 0;
    st.edge = y;
    card.style.transform = y > 0.2 || cardX
      ? `${base} translate(${cardX.toFixed(1)}px, ${(-y).toFixed(1)}px)${st.tilt && lift > 1 ? ` rotate(${st.tilt.toFixed(4)}rad)` : ""}` : "";
  }

  function draw() {
    const dpr = devicePixelRatio || 1, W = innerWidth, H = innerHeight;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      canvas.style.width = W + "px"; canvas.style.height = H + "px";
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (lift <= 0) return;
    ctx.setTransform(dpr * geo.s, 0, 0, dpr * geo.s, dpr * geo.cx, dpr * geo.floor);
    ctx.strokeStyle = ctx.fillStyle = ink; ctx.paper = paper; ctx.lineCap = ctx.lineJoin = "round";
    ctx.globalAlpha = 1;
    // A bit of ground to stand on when the card isn't at the bottom of the screen.
    if (geo.bottom < innerHeight - 24) { ctx.save(); ctx.globalAlpha = 0.4 * clamp(lift / 30); ctx.lineWidth = 1.3; line(ctx, [-105, 1.4], [105, 1.4]); ctx.restore(); }
    // He's drawn to where the card really is, with any bump or tug.
    const h = st.h; st.h = heightOf(st.edge); scene.draw(ctx, st); st.h = h;
  }

  function frame(now) {
    const dt = Math.min(0.033, Math.max(0.001, (now - last) / 1000 || 0.016));
    last = now;
    for (let i = 0; i < 2; i++) step(dt / 2);
    draw();
    if (dragging || lift > 0 || liftV !== 0 || cardX) raf = requestAnimationFrame(frame);
    else stop();
  }
  function stop() {
    cancelAnimationFrame(raf); raf = 0;
    card.style.transform = "";
    canvas?.remove(); canvas = ctx = scene = null;
    lift = liftV = cardX = bump = 0;
  }

  // Gestures: a mouse drag, or a finger. A long card scrolls first; the pull only starts once it's at the end.
  const begin = (id, x, y) => { if (!ptr) ptr = { id, x0: x, y0: y, active: false }; };
  const drag = (id, x, y, e) => {
    if (!ptr || id !== ptr.id) return;
    const dx = x - ptr.x0, dy = ptr.y0 - y;
    if (!ptr.active) {
      if (dy > 0 && e.type === "touchmove" && e.cancelable) e.preventDefault(); // the page mustn't bounce
      if (dy > 10 && dy > Math.abs(dx)) {
        ptr.active = true;
        if (!scene) { // a new pull, a new scene
          def = SCENES[nextScene()]; measure(); scene = def.make();
          Object.assign(st, { h: 0, x: 0, v: 0, p: 0, t: 0, bump: 0, tug: 0, tilt: 0, need: 0 });
        }
        st.rel = null; st.done = false;
        // Caught on its way down: carry on from where the card is.
        const f = Math.min(0.99, lift / geo.max);
        ptr.y0 = y + geo.max * def.give * Math.log(1 - f);
        ptr.x0 = x - 120 * Math.atanh(clamp(cardX / 46, -0.95, 0.95));
        dragging = true;
        getSelection()?.removeAllRanges();
        card.style.userSelect = "none";
        ensureCanvas();
        if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
      } else if (Math.abs(dx) > 14 || dy < -14) { ptr = null; return; }
      else return;
    }
    if (e.cancelable) e.preventDefault();
    pull = Math.max(0, ptr.y0 - y);
    cardX = Math.tanh((x - ptr.x0) / 120) * 46;
  };
  const end = (id) => {
    if (!ptr || id !== ptr.id) return;
    const was = ptr.active;
    ptr = null;
    if (!was) return;
    // A pull isn't a tap: don't let it click the button it started on.
    const eat = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
    addEventListener("click", eat, { capture: true, once: true });
    setTimeout(() => removeEventListener("click", eat, { capture: true }), 350);
    card.style.userSelect = "";
    dragging = false; liftV = 0; from = lift;
    if (st.h > def.show) st.rel = 0;
    else st.done = true;
  };
  const atEnd = () => card.scrollHeight - card.clientHeight - card.scrollTop <= 1;

  const pdown = (e) => { if (e.pointerType !== "touch" && e.isPrimary && e.button === 0) begin("p" + e.pointerId, e.clientX, e.clientY); };
  const pmove = (e) => drag("p" + e.pointerId, e.clientX, e.clientY, e);
  const pup = (e) => end("p" + e.pointerId);
  const tstart = (e) => { const t = e.changedTouches[0]; if (e.touches.length === 1 && atEnd()) begin("t" + t.identifier, t.clientX, t.clientY); };
  const tmove = (e) => { for (const t of e.changedTouches) drag("t" + t.identifier, t.clientX, t.clientY, e); };
  const tend = (e) => { for (const t of e.changedTouches) end("t" + t.identifier); };
  const on = [[card, "pointerdown", pdown], [window, "pointermove", pmove], [window, "pointerup", pup], [window, "pointercancel", pup],
    [card, "touchstart", tstart, { passive: true }], [card, "touchmove", tmove, { passive: false }], [card, "touchend", tend], [card, "touchcancel", tend]];
  for (const [el, type, fn, opts] of on) el.addEventListener(type, fn, opts);
  return () => {
    for (const [el, type, fn] of on) el.removeEventListener(type, fn);
    stop();
    card.style.userSelect = "";
  };
}
