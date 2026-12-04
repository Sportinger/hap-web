// WGSL for the WebGPU encoder and decoder.

/**
 * BC block compression, one invocation per 4x4 block. Same algorithm and the
 * same integer decisions as bc-encode.ts, so CPU and GPU output match byte for byte.
 */
export const ENCODE_WGSL = /* wgsl */ `
struct Params {
  blocksX: u32,
  blocksY: u32,
  width: u32,
  height: u32,
};

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> outWords: array<u32>;
@group(0) @binding(2) var<uniform> params: Params;

var<private> rgb: array<vec3f, 16>;
var<private> chan: array<f32, 16>;

fn roundHalfUp(v: f32) -> f32 { return floor(v + 0.5); }

fn loadBlock(bx: u32, by: u32) {
  let maxX = i32(params.width) - 1;
  let maxY = i32(params.height) - 1;
  for (var py = 0u; py < 4u; py++) {
    let sy = min(i32(by * 4u + py), maxY);
    for (var px = 0u; px < 4u; px++) {
      let sx = min(i32(bx * 4u + px), maxX);
      let texel = roundHalfUp4(textureLoad(srcTex, vec2i(sx, sy), 0) * 255.0);
      rgb[py * 4u + px] = texel.rgb;
      chan[py * 4u + px] = texel.a;
    }
  }
}

fn roundHalfUp4(v: vec4f) -> vec4f { return floor(v + vec4f(0.5)); }

fn pack565(c: vec3f) -> u32 {
  let r = u32(min(roundHalfUp(c.r * 31.0 / 255.0), 31.0));
  let g = u32(min(roundHalfUp(c.g * 63.0 / 255.0), 63.0));
  let b = u32(min(roundHalfUp(c.b * 31.0 / 255.0), 31.0));
  return (r << 11u) | (g << 5u) | b;
}

fn expand565(c: u32) -> vec3f {
  let r5 = (c >> 11u) & 0x1fu;
  let g6 = (c >> 5u) & 0x3fu;
  let b5 = c & 0x1fu;
  return vec3f(f32((r5 << 3u) | (r5 >> 2u)), f32((g6 << 2u) | (g6 >> 4u)), f32((b5 << 3u) | (b5 >> 2u)));
}

fn dist2(a: vec3f, b: vec3f) -> f32 { let d = a - b; return dot(d, d); }

// vec2u(endpoints, 2-bit indices), four-color mode.
fn encodeColor() -> vec2u {
  var lo = rgb[0];
  var hi = rgb[0];
  for (var i = 1u; i < 16u; i++) {
    lo = min(lo, rgb[i]);
    hi = max(hi, rgb[i]);
  }
  let inset = floor((hi - lo) / 16.0);
  var c0 = pack565(hi - inset);
  var c1 = pack565(lo + inset);
  if (c0 < c1) {
    let swap = c0;
    c0 = c1;
    c1 = swap;
  }
  let ends = c0 | (c1 << 16u);
  if (c0 == c1) { return vec2u(ends, 0u); }

  // Everything times 3 keeps the candidates integral.
  let e0 = expand565(c0);
  let e1 = expand565(c1);
  let p0 = 3.0 * e0;
  let p1 = 3.0 * e1;
  let p2 = 2.0 * e0 + e1;
  let p3 = e0 + 2.0 * e1;
  var bits = 0u;
  for (var i = 0u; i < 16u; i++) {
    let px = 3.0 * rgb[i];
    var best = 0u;
    var bestDist = dist2(px, p0);
    let d1 = dist2(px, p1);
    if (d1 < bestDist) { bestDist = d1; best = 1u; }
    let d2 = dist2(px, p2);
    if (d2 < bestDist) { bestDist = d2; best = 2u; }
    let d3 = dist2(px, p3);
    if (d3 < bestDist) { bestDist = d3; best = 3u; }
    bits |= best << (i * 2u);
  }
  return vec2u(ends, bits);
}

// vec2u of the 8-byte single-channel block (BC3 alpha / BC4).
fn encodeChannel() -> vec2u {
  var lo = chan[0];
  var hi = chan[0];
  for (var i = 1u; i < 16u; i++) {
    lo = min(lo, chan[i]);
    hi = max(hi, chan[i]);
  }
  let a0 = u32(hi);
  let a1 = u32(lo);
  if (a0 == a1) { return vec2u(a0 | (a1 << 8u), 0u); }

  var idxLo = 0u;
  var idxHi = 0u;
  for (var i = 0u; i < 16u; i++) {
    let v7 = 7.0 * chan[i];
    var best = 0u;
    var bestDist = abs(v7 - 7.0 * hi);
    let d1 = abs(v7 - 7.0 * lo);
    if (d1 < bestDist) { bestDist = d1; best = 1u; }
    for (var p = 2u; p < 8u; p++) {
      let d = abs(v7 - (f32(8u - p) * hi + f32(p - 1u) * lo));
      if (d < bestDist) { bestDist = d; best = p; }
    }
    let shift = i * 3u;
    if (shift < 32u) {
      idxLo |= best << shift;
      if (shift > 29u) { idxHi |= best >> (32u - shift); }
    } else {
      idxHi |= best << (shift - 32u);
    }
  }
  return vec2u(a0 | (a1 << 8u) | ((idxLo & 0xffffu) << 16u), (idxLo >> 16u) | ((idxHi & 0xffffu) << 16u));
}

fn toScaledYCoCg() {
  var maxAbs = 0.0;
  for (var i = 0u; i < 16u; i++) {
    let c = rgb[i];
    maxAbs = max(maxAbs, max(abs((c.r - c.b) * 0.5), abs((2.0 * c.g - c.r - c.b) * 0.25)));
  }
  var scale = 1.0;
  if (maxAbs < 32.0) { scale = 4.0; } else if (maxAbs < 64.0) { scale = 2.0; }
  for (var i = 0u; i < 16u; i++) {
    let c = rgb[i];
    let y = c.r * 0.25 + c.g * 0.5 + c.b * 0.25;
    let co = (c.r - c.b) * 0.5;
    let cg = (2.0 * c.g - c.r - c.b) * 0.25;
    rgb[i] = vec3f(
      clamp(roundHalfUp(co * scale + 128.0), 0.0, 255.0),
      clamp(roundHalfUp(cg * scale + 128.0), 0.0, 255.0),
      (scale - 1.0) * 8.0,
    );
    chan[i] = clamp(roundHalfUp(y), 0.0, 255.0);
  }
}

fn inRange(gid: vec3u) -> bool { return gid.x < params.blocksX && gid.y < params.blocksY; }

@compute @workgroup_size(8, 8, 1)
fn encodeBc1(@builtin(global_invocation_id) gid: vec3u) {
  if (!inRange(gid)) { return; }
  loadBlock(gid.x, gid.y);
  let color = encodeColor();
  let base = (gid.y * params.blocksX + gid.x) * 2u;
  outWords[base] = color.x;
  outWords[base + 1u] = color.y;
}

@compute @workgroup_size(8, 8, 1)
fn encodeBc3(@builtin(global_invocation_id) gid: vec3u) {
  if (!inRange(gid)) { return; }
  loadBlock(gid.x, gid.y);
  let alpha = encodeChannel();
  let color = encodeColor();
  let base = (gid.y * params.blocksX + gid.x) * 4u;
  outWords[base] = alpha.x;
  outWords[base + 1u] = alpha.y;
  outWords[base + 2u] = color.x;
  outWords[base + 3u] = color.y;
}

@compute @workgroup_size(8, 8, 1)
fn encodeYCoCgBc3(@builtin(global_invocation_id) gid: vec3u) {
  if (!inRange(gid)) { return; }
  loadBlock(gid.x, gid.y);
  toScaledYCoCg();
  let luma = encodeChannel();
  let color = encodeColor();
  let base = (gid.y * params.blocksX + gid.x) * 4u;
  outWords[base] = luma.x;
  outWords[base + 1u] = luma.y;
  outWords[base + 2u] = color.x;
  outWords[base + 3u] = color.y;
}

@compute @workgroup_size(8, 8, 1)
fn encodeBc4Alpha(@builtin(global_invocation_id) gid: vec3u) {
  if (!inRange(gid)) { return; }
  loadBlock(gid.x, gid.y);
  let alpha = encodeChannel();
  let base = (gid.y * params.blocksX + gid.x) * 2u;
  outWords[base] = alpha.x;
  outWords[base + 1u] = alpha.y;
}
`;

/**
 * Draws uploaded BC planes into an RGBA target: a fullscreen triangle that
 * reads texels 1:1 and undoes the HAP Q color transform.
 * mode 0: RGB(A) plane, 1: scaled YCoCg, 2: single channel as gray.
 * hasAlphaPlane: alpha comes from the second (BC4) plane. forceOpaque: HAP (RGB DXT1).
 */
export const DECODE_WGSL = /* wgsl */ `
struct Params {
  mode: u32,
  hasAlphaPlane: u32,
  forceOpaque: u32,
  pad: u32,
};

@group(0) @binding(0) var plane0: texture_2d<f32>;
@group(0) @binding(1) var plane1: texture_2d<f32>;
@group(0) @binding(2) var<uniform> params: Params;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let xy = vec2i(pos.xy);
  let c = textureLoad(plane0, xy, 0);
  var color: vec4f;
  if (params.mode == 1u) {
    let scale = (c.b * 255.0) / 8.0 + 1.0;
    let co = (c.r - 128.0 / 255.0) / scale;
    let cg = (c.g - 128.0 / 255.0) / scale;
    let y = c.a;
    color = vec4f(clamp(vec3f(y + co - cg, y + cg, y - co - cg), vec3f(0.0), vec3f(1.0)), 1.0);
  } else if (params.mode == 2u) {
    color = vec4f(c.rrr, 1.0);
  } else {
    color = c;
  }
  if (params.hasAlphaPlane == 1u) {
    color.a = textureLoad(plane1, xy, 0).r;
  }
  if (params.forceOpaque == 1u) {
    color.a = 1.0;
  }
  return color;
}
`;

/** Scales a decoded frame (straight alpha) into a canvas texture. */
export const BLIT_WGSL = /* wgsl */ `
@group(0) @binding(0) var frame: texture_2d<f32>;
@group(0) @binding(1) var frameSampler: sampler;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: VsOut;
  o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  o.uv = vec2f(p.x, 1.0 - p.y);
  return o;
}

@fragment
fn fs(v: VsOut) -> @location(0) vec4f {
  // Canvases expect premultiplied alpha; an opaque canvas then shows the frame over black.
  let c = textureSample(frame, frameSampler, v.uv);
  return vec4f(c.rgb * c.a, c.a);
}
`;
