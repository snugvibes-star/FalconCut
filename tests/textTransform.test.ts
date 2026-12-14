import { describe, it, expect, beforeAll } from 'vitest';
import { createProject, applyActions, renderFrame } from '../engine';

/** Recording 2D context: enough of the canvas API for a text-only frame. */
function recordingCtx(w: number, h: number) {
  const grad = { addColorStop() {} };
  const calls: { op: string; args: number[] }[] = [];
  const note = (op: string) => (...args: unknown[]) => {
    calls.push({ op, args: args.filter((v): v is number => typeof v === 'number') });
  };
  const ctx = {
    canvas: { width: w, height: h },
    globalAlpha: 1, fillStyle: '', strokeStyle: '', font: '', textAlign: '', textBaseline: '',
    lineWidth: 1, lineJoin: '', shadowColor: '', shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
    filter: 'none', letterSpacing: '0em',
    calls,
    save() {}, restore() {}, setTransform: note('setTransform'), scale: note('scale'), translate: note('translate'),
    rotate: note('rotate'), transform: note('transform'),
    fillRect() {}, clearRect() {}, strokeRect() {}, beginPath() {}, closePath() {}, rect() {}, clip() {},
    arc() {}, arcTo() {}, ellipse() {}, moveTo() {}, lineTo() {}, fill() {}, stroke() {},
    drawImage() {}, createLinearGradient: () => grad, createRadialGradient: () => grad,
    measureText: (s: string) => ({ width: s.length * 12 }), fillText: note('fillText'), strokeText() {},
    getImageData: (_x: number, _y: number, iw: number, ih: number) => ({ data: new Uint8ClampedArray(iw * ih * 4), width: iw, height: ih }),
    putImageData() {},
  };
  return ctx as any;
}

beforeAll(() => {
  class FakeOffscreen {
    width: number; height: number; ctx: any;
    constructor(w: number, h: number) { this.width = w; this.height = h; this.ctx = recordingCtx(w, h); }
    getContext() { return this.ctx; }
  }
  (globalThis as any).OffscreenCanvas = FakeOffscreen;
});

function textProject() {
  let p = createProject('Text transform', '16:9');
  const track = p.tracks.find((t) => t.kind === 'text')!;
  p = applyActions(p, [{
    type: 'add_text', trackId: track.id, start: 0, duration: 4, text: 'Hello world',
    style: { x: 0.25, y: 0.8, fontSize: 0.1 } as never,
  }]);
  const id = p.clips[0].id;
  p = applyActions(p, [{
    type: 'set_transform', clipId: id,
    patch: { x: 40, y: -20, rotation: 15, scale: 1.4, skewX: 5, skewY: -3 },
  }]);
  return p;
}

describe('text clips honour the clip transform', () => {
  it('translates, rotates, skews and scales around the text anchor', () => {
    const p = textProject();
    const ctx = recordingCtx(p.settings.width, p.settings.height);
    renderFrame(p, 1, ctx, null);
    const W = p.settings.width, H = p.settings.height;
    const tr = ctx.calls.filter((c: { op: string }) => c.op === 'translate');
    expect(tr.some((c: { args: number[] }) => Math.abs(c.args[0] - (0.25 * W + 40)) < 0.01 && Math.abs(c.args[1] - (0.8 * H - 20)) < 0.01)).toBe(true);
    const rot = ctx.calls.filter((c: { op: string }) => c.op === 'rotate');
    expect(rot.some((c: { args: number[] }) => Math.abs(c.args[0] - (15 * Math.PI) / 180) < 1e-6)).toBe(true);
    const sc = ctx.calls.filter((c: { op: string }) => c.op === 'scale');
    expect(sc.some((c: { args: number[] }) => Math.abs(c.args[0] - 1.4) < 1e-6)).toBe(true);
    const skew = ctx.calls.filter((c: { op: string }) => c.op === 'transform');
    expect(skew.some((c: { args: number[] }) => Math.abs(c.args[1] - Math.tan((-3 * Math.PI) / 180)) < 1e-6)).toBe(true);
    expect(ctx.calls.some((c: { op: string }) => c.op === 'fillText')).toBe(true);
  });

  it('still renders when the transform is the default', () => {
    let p = createProject('Plain text', '16:9');
    const track = p.tracks.find((t) => t.kind === 'text')!;
    p = applyActions(p, [{ type: 'add_text', trackId: track.id, start: 0, duration: 3, text: 'Plain' }]);
    const ctx = recordingCtx(p.settings.width, p.settings.height);
    renderFrame(p, 1, ctx, null);
    expect(ctx.calls.some((c: { op: string }) => c.op === 'fillText')).toBe(true);
  });
});
