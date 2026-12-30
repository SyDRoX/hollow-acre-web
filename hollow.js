// The page around the game: plays the list of GPU commands with WebGL2, reads keys and mouse, and
// sends the mixed sound to the speakers. The rules, the scene and the sound live in hollow.wasm.
"use strict";

async function start(module) {
  const stubs = {};
  for (const i of WebAssembly.Module.imports(module)) (stubs[i.module] ??= {})[i.name] = () => { throw Error("missing " + i.name); };
  const e = (await WebAssembly.instantiate(module, stubs)).exports;
  e.__wasm_call_ctors?.();
  return e;
}

if (typeof document === "undefined") worker(); else page();

// Models and sounds are made in several workers at once.
function worker() {
  let game;
  onmessage = async ({ data }) => {
    if (data.module) { game = await start(data.module); postMessage({ ready: true }); return; }
    const made = game.hollow_make(data.job);
    const info = game.blood_alloc(16, 16) >>> 0;
    game.hollow_made(made, info, 4);
    const [words, indices, samples] = new Uint32Array(game.memory.buffer, info, 3);
    const n = words + indices + samples, at = game.blood_alloc(n * 4, 16) >>> 0;
    game.hollow_take(made, at, n);
    const parts = new Uint32Array(game.memory.buffer, at, n).slice();
    game.blood_free(at, n * 4, 16);
    game.blood_free(info, 16, 16);
    postMessage({ job: data.job, words, indices, parts }, [parts.buffer]);
  };
}

// Plays the list of GPU commands.
class Renderer {
  constructor(gl, game) {
    this.gl = gl;
    this.game = game;
    this.surfaces = []; this.meshes = []; this.programs = []; this.slots = []; this.frames = new Map();
    this.time = -1; this.asked = []; this.open = null;
    this.timer = gl.getExtension("EXT_disjoint_timer_query_webgl2");
    const fine = gl.getExtension("EXT_texture_filter_anisotropic");
    if (!gl.getExtension("EXT_color_buffer_float")) throw Error("This graphics card cannot draw to floating-point pictures, which the lighting needs.");
    const sampler = (min, mag, wrap, more) => {
      const s = gl.createSampler();
      gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, min);
      gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, mag);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrap);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, wrap);
      more?.(s);
      return s;
    };
    const near = sampler(gl.NEAREST, gl.NEAREST, gl.CLAMP_TO_EDGE);
    this.samplers = {
      2: sampler(gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, gl.CLAMP_TO_EDGE),
      N: near, D: near,
      A: sampler(gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, gl.REPEAT, s => { if (fine) gl.samplerParameterf(s, fine.TEXTURE_MAX_ANISOTROPY_EXT, 8); }),
      C: sampler(gl.LINEAR, gl.LINEAR, gl.CLAMP_TO_EDGE, s => {
        gl.samplerParameteri(s, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
        gl.samplerParameteri(s, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
      }),
    };
    this.instances = gl.createBuffer();
    this.blocks = gl.createBuffer();
    // The two uniform blocks as last set; a draw may set only the start of one.
    this.now = [new Uint32Array(512), new Uint32Array(512)];
    this.staged = new Uint32Array(0);
    gl.frontFace(gl.CW);
    gl.cullFace(gl.BACK);
    const f = new Uint32Array(new Float32Array([-1, -1, 0, 0, 0, 0, 3, -1, 0, 0, 0, 0, -1, 3, 0, 0, 0, 0]).buffer);
    this.mesh(0, f, new Uint32Array([0, 1, 2]));
  }

  // Starts every program at once and reports how many are done.
  async compile(count, report) {
    const { gl, game } = this, at = game.blood_alloc(65536, 16) >>> 0, text = new TextDecoder();
    const read = n => text.decode(new Uint8Array(game.memory.buffer, at, n).slice());
    const quick = gl.getExtension("KHR_parallel_shader_compile");
    const parts = [];
    for (let id = 1; id < count; id++) {
      const p = gl.createProgram(), shaders = [];
      for (const [stage, kind] of [[0, gl.VERTEX_SHADER], [1, gl.FRAGMENT_SHADER]]) {
        const s = gl.createShader(kind);
        gl.shaderSource(s, read(game.hollow_shader(id, stage, at, 65536)));
        gl.compileShader(s);
        gl.attachShader(p, s);
        shaders.push(s);
      }
      gl.linkProgram(p);
      this.slots[id] = read(game.hollow_slots(id, at, 65536));
      parts.push({ id, p, shaders });
    }
    game.blood_free(at, 65536, 16);
    const waiting = new Set(parts);
    while (waiting.size) {
      for (const part of waiting) {
        if (quick && !gl.getProgramParameter(part.p, quick.COMPLETION_STATUS_KHR)) continue;
        const { id, p, shaders } = part;
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { console.log(`Shader ${id}: ` + shaders.map(s => gl.getShaderInfoLog(s)).join(" ") + gl.getProgramInfoLog(p)); throw Error(`Shader ${id} was refused by the graphics driver.`); }
        gl.useProgram(p);
        for (const [name, block] of [["F", 0], ["D", 1]]) {
          const index = gl.getUniformBlockIndex(p, name);
          if (index !== gl.INVALID_INDEX) gl.uniformBlockBinding(p, index, block);
        }
        for (let i = 0; i < this.slots[id].length; i++) gl.uniform1i(gl.getUniformLocation(p, "s" + i), i);
        this.programs[id] = p;
        waiting.delete(part);
        if (!quick) break;
      }
      report(1 - waiting.size / parts.length);
      await new Promise(r => setTimeout(r, 4));
    }
  }

  target(id, w, h, format, layers, mips, pixels) {
    const { gl } = this, old = this.surfaces[id];
    if (old) gl.deleteTexture(old.tex);
    for (const f of this.frames.values()) gl.deleteFramebuffer(f);
    this.frames.clear();
    const kind = layers > 1 ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D, tex = gl.createTexture();
    const store = [gl.RGBA8, gl.RGB10_A2, gl.RGBA16F, gl.R11F_G11F_B10F, gl.DEPTH_COMPONENT32F, gl.DEPTH_COMPONENT32F, gl.R8][format];
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(kind, tex);
    if (layers > 1) gl.texStorage3D(kind, mips, store, w, h, layers); else gl.texStorage2D(kind, mips, store, w, h);
    if (pixels) gl.texSubImage2D(kind, 0, 0, 0, w, h, gl.RED, gl.UNSIGNED_BYTE, pixels);
    this.surfaces[id] = { tex, kind, layers };
  }

  mesh(id, words, indices) {
    const { gl } = this, old = this.meshes[id];
    if (old) { gl.deleteBuffer(old.data); gl.deleteBuffer(old.index); gl.deleteVertexArray(old.array); }
    const array = gl.createVertexArray(), data = gl.createBuffer(), index = gl.createBuffer();
    gl.bindVertexArray(array);
    gl.bindBuffer(gl.ARRAY_BUFFER, data);
    gl.bufferData(gl.ARRAY_BUFFER, words, gl.STATIC_DRAW);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_INT_2_10_10_10_REV, true, 24, 12);
    gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 24, 16);
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, 24, 20);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    for (let i = 0; i < 8; i++) gl.enableVertexAttribArray(i);
    for (let i = 4; i < 8; i++) gl.vertexAttribDivisor(i, 1);
    gl.bindVertexArray(null);
    this.meshes[id] = { array, data, index };
  }

  pass(c, i) {
    const { gl } = this, key = c[i + 1] + "," + c[i + 2] + "," + c[i + 3] + "," + c[i + 4];
    let count = 0;
    if (c[i + 1] === 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      count = 1;
    } else {
      let f = this.frames.get(key);
      const fresh = !f, buffers = [];
      if (fresh) this.frames.set(key, f = gl.createFramebuffer());
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      for (let k = 0; k < 3; k++) {
        const t = c[i + 1 + k];
        if (t === 0xFFFF) continue;
        if (fresh) {
          const s = this.surfaces[t & 0xFFFF];
          if (s.layers > 1) gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + count, s.tex, 0, t >>> 16);
          else gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + count, gl.TEXTURE_2D, s.tex, 0);
        }
        buffers.push(gl.COLOR_ATTACHMENT0 + count++);
      }
      if (fresh) {
        if (c[i + 4] !== 0xFFFF) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.surfaces[c[i + 4]].tex, 0);
        gl.drawBuffers(buffers.length ? buffers : [gl.NONE]);
      }
    }
    const clear = c[i + 5];
    if (clear) {
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      const v = clear & 4 ? 1 : 0;
      if (clear & 5) for (let k = 0; k < count; k++) gl.clearBufferfv(gl.COLOR, k, [v, v, v, v]);
      if (clear & 2) gl.clearBufferfv(gl.DEPTH, 0, [1]);
    }
    gl.viewport(c[i + 6], c[i + 7], c[i + 8], c[i + 9]);
  }

  state(shader, blend, depth, cull, near) {
    const { gl } = this;
    gl.useProgram(this.programs[shader]);
    const kinds = this.slots[shader];
    for (let i = 0; i < kinds.length; i++) gl.bindSampler(i, this.samplers[kinds[i]]);
    if (blend) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
    const [o, z] = [gl.ONE, gl.ZERO], a = gl.SRC_ALPHA, b = gl.ONE_MINUS_SRC_ALPHA;
    if (blend) gl.blendFuncSeparate(...[null, [a, b, z, o], [o, o, z, o], [o, a, z, o], [z, gl.SRC_COLOR, z, o], [o, b, o, b]][blend]);
    // Decals keep the alpha beneath them, where materials store roughness.
    gl.colorMask(true, true, true, blend !== 1);
    if (depth) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
    gl.depthMask(depth === 1 || depth === 3);
    gl.depthFunc(depth === 3 ? gl.ALWAYS : gl.LEQUAL);
    if (cull) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE);
    gl.depthRange(0, near ? 0.1 : 1);
  }

  clock(start) {
    const { gl, timer } = this;
    if (!timer) return;
    if (start) {
      while (this.asked.length && gl.getQueryParameter(this.asked[0], gl.QUERY_RESULT_AVAILABLE)) {
        const q = this.asked.shift();
        if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) this.time = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
        gl.deleteQuery(q);
      }
      if (this.asked.length < 6) gl.beginQuery(timer.TIME_ELAPSED_EXT, this.open = gl.createQuery());
    } else if (this.open) {
      gl.endQuery(timer.TIME_ELAPSED_EXT);
      this.asked.push(this.open);
      this.open = null;
    }
  }

  play(c, uniforms, instances, bulk) {
    const { gl } = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    gl.bufferData(gl.ARRAY_BUFFER, instances, gl.STREAM_DRAW);
    // All uniforms of the frame go up at once; each draw then looks at its own part.
    const sizes = [0, 7, 6, 5, 10, 6, 3, 4, 6, 2, 2, 2, 2];
    let sets = 2;
    for (let i = 0; i < c.length; i += sizes[c[i]]) if (c[i] === 7) sets++;
    if (this.staged.length < sets * 512) this.staged = new Uint32Array(sets * 1024);
    // First what both blocks held at the end of the last frame.
    this.staged.set(this.now[0], 0);
    this.staged.set(this.now[1], 512);
    let at = 1024;
    for (let i = 0; i < c.length; i += sizes[c[i]]) if (c[i] === 7) {
      const block = this.now[c[i + 1]];
      block.set(uniforms.subarray(c[i + 2], c[i + 2] + c[i + 3] * 4));
      this.staged.set(block, at);
      at += 512;
    }
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.blocks);
    gl.bufferData(gl.UNIFORM_BUFFER, this.staged.subarray(0, at), gl.STREAM_DRAW);
    gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, this.blocks, 0, 2048);
    gl.bindBufferRange(gl.UNIFORM_BUFFER, 1, this.blocks, 2048, 2048);
    at = 4096;
    for (let i = 0; i < c.length; i += sizes[c[i]]) switch (c[i]) {
      case 1: this.target(c[i + 1], c[i + 2], c[i + 3], c[i + 4], c[i + 5], c[i + 6]); break;
      case 2: this.mesh(c[i + 1], bulk.subarray(c[i + 2], c[i + 2] + c[i + 3]), bulk.subarray(c[i + 4], c[i + 4] + c[i + 5])); break;
      case 3: {
        const n = c[i + 2] * c[i + 3], first = bulk.byteOffset + c[i + 4] * 4;
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        this.target(c[i + 1], c[i + 2], c[i + 3], 6, 1, 1, new Uint8Array(bulk.buffer, first, n));
        break;
      }
      case 4: this.pass(c, i); break;
      case 5: this.state(c[i + 1], c[i + 2], c[i + 3], c[i + 4], c[i + 5]); break;
      case 6: {
        const s = this.surfaces[c[i + 2]];
        gl.activeTexture(gl.TEXTURE0 + c[i + 1]);
        gl.bindTexture(s.kind, s.tex);
        break;
      }
      case 7: gl.bindBufferRange(gl.UNIFORM_BUFFER, c[i + 1], this.blocks, at, 2048); at += 2048; break;
      case 8: {
        gl.bindVertexArray(this.meshes[c[i + 1]].array);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
        for (let k = 0; k < 4; k++) gl.vertexAttribPointer(4 + k, 4, gl.FLOAT, false, 64, c[i + 4] * 64 + k * 16);
        gl.drawElementsInstanced(gl.TRIANGLES, c[i + 3], gl.UNSIGNED_INT, c[i + 2] * 4, c[i + 5]);
        break;
      }
      case 9: {
        const s = this.surfaces[c[i + 1]];
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(s.kind, s.tex);
        gl.generateMipmap(s.kind);
        break;
      }
      case 11: {
        const s = this.surfaces[c[i + 1]];
        if (s) gl.deleteTexture(s.tex);
        this.surfaces[c[i + 1]] = undefined;
        break;
      }
      case 12: this.clock(c[i + 1] === 0); break;
    }
  }
}

async function page() {
  const el = id => document.getElementById(id), view = el("view"), cover = el("cover");
  const say = (part, text) => { el("fill").style.width = part * 100 + "%"; if (text) el("word").textContent = text; };
  const stop = text => { cover.classList.remove("gone"); el("bar").style.display = el("begin").style.display = "none"; el("word").textContent = text; };
  const query = new URLSearchParams(location.search), demo = +(query.get("demo") || 0);
  // Tests and curious people can read how the game is doing here.
  const state = window.hollow = { ready: false, playing: false, phase: 0, frames: [], trouble: "" };
  try {
    const gl = view.getContext("webgl2", { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: "high-performance" });
    if (!gl) { state.trouble = "no webgl2"; stop("Hollow Acre needs WebGL2, which this browser does not offer.\nTry a current Chrome, Edge or Firefox with hardware acceleration switched on."); return; }
    view.addEventListener("webglcontextlost", event => { event.preventDefault(); state.trouble = "context lost"; stop("The graphics card stopped answering. Reload the page to start again."); });

    const rig = fetch("vilewing.rig").then(r => r.ok ? r.arrayBuffer() : null).catch(() => null);
    const answer = await fetch("hollow.wasm");
    if (!answer.ok) throw Error("The game file did not arrive (" + answer.status + ").");
    const module = await WebAssembly.compile(await answer.arrayBuffer());
    say(0.06, "Carving the stones");
    const game = await start(module), desk = game.hollow_desk(), jobs = game.hollow_jobs();

    const lend = (words, use) => {
      const bytes = Math.max(words.length * 4, 16), at = game.blood_alloc(bytes, 16) >>> 0;
      new Uint32Array(game.memory.buffer, at, words.length).set(words);
      use(at, words.length);
      game.blood_free(at, bytes, 16);
    };
    const renderer = new Renderer(gl, game);
    let made = 0, drawn = 0;
    const progress = () => say(0.06 + 0.5 * made / jobs + 0.38 * drawn);
    const parts = [];
    const making = new Promise((done, fail) => {
      let next = 0;
      const hands = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 1));
      for (let i = 0; i < hands; i++) {
        const w = new Worker("hollow.js");
        w.onerror = event => fail(Error(event.message || "A worker stopped."));
        w.onmessage = ({ data }) => {
          if (data.parts) { parts[data.job] = data; made++; progress(); if (made === jobs) done(); }
          if (next < jobs) w.postMessage({ job: next++ }); else w.terminate();
        };
        w.postMessage({ module });
      }
    });
    await Promise.all([making, renderer.compile(21, part => { drawn = part; progress(); })]);
    say(0.96, "Waking the dead");
    await new Promise(r => setTimeout(r, 30));
    for (const p of parts) lend(p.parts, (at, n) => game.hollow_give(desk, p.words, p.indices, at, n));
    parts.length = 0;
    game.hollow_open(desk, query.has("full") ? 0 : 1, demo, query.has("arena") ? 1 : 0);
    // Without its file the game still runs: Gravewings stand in for the Vilewing.
    const model = await rig;
    if (model) lend(new Uint32Array(model), (at, n) => {
      const good = game.blood_alloc(16, 16) >>> 0;
      game.hollow_dress(desk, at, n, good, 1);
      state.rig = new Uint32Array(game.memory.buffer, good, 1)[0] === 1;
      game.blood_free(good, 16, 16);
    });
    say(1, "");
    run(game, desk, renderer, view, cover, el, demo, state);
  } catch (error) {
    state.trouble = String(error.stack || error);
    stop("Something went wrong while loading.\n" + (error.message || error));
  }
}

function run(game, desk, renderer, view, cover, el, demo, state) {
  const PAD = 25, OUT = 12;
  const pad = game.blood_alloc(PAD * 4, 16) >>> 0, out = game.blood_alloc(OUT * 4, 16) >>> 0;
  // Buffers for the four lists, made larger when needed.
  const lists = [0, 1, 2, 3].map(() => ({ at: 0, room: 0 }));
  const fetchList = (which, n) => {
    const l = lists[which];
    if (l.room < n) {
      if (l.at) game.blood_free(l.at, l.room * 4, 16);
      l.room = Math.ceil(n * 1.5) + 64;
      l.at = game.blood_alloc(l.room * 4, 16) >>> 0;
    }
    if (n) game.hollow_list(desk, which, l.at, n);
    return n;
  };
  const look = (which, n) => new Uint32Array(game.memory.buffer, lists[which].at, n);

  const down = new Set(), hit = new Set();
  let turn = 0, tilt = 0, mx = 0, my = 0, moved = false, click = false, shot = false, both = false, back = false, begun = false, lines = 1080, full = false, asked = false;
  const locked = () => document.pointerLockElement === view;
  const grab = () => { try { view.requestPointerLock()?.catch?.(() => {}); } catch { /* the next click tries again */ } };

  addEventListener("keydown", event => {
    if (!begun) return;
    if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "F3", "Tab", "Enter"].includes(event.code) || (locked() && !event.metaKey)) event.preventDefault();
    if (!event.repeat) { down.add(event.code); hit.add(event.code); }
    if (state.playing && !locked() && !demo && event.code !== "Escape") grab();
  });
  addEventListener("keyup", event => down.delete(event.code));
  view.addEventListener("mousemove", event => {
    if (locked()) { turn += event.movementX; tilt += event.movementY; return; }
    const r = view.getBoundingClientRect();
    mx = (event.clientX - r.left) / r.width * 1920;
    my = (event.clientY - r.top) / r.height * 1080;
    moved = true;
  });
  view.addEventListener("mousedown", event => {
    event.preventDefault();
    view.focus();
    if (state.playing && !locked() && !demo) { grab(); return; }
    if (event.button === 0) { down.add("Fire"); shot = true; if (!state.playing) click = true; }
    if (event.button === 2) { down.add("Both"); both = true; }
  });
  addEventListener("mouseup", event => down.delete(event.button === 0 ? "Fire" : "Both"));
  view.addEventListener("contextmenu", event => event.preventDefault());
  // Leaving the game in any way pauses it.
  const leave = () => { down.clear(); if (state.playing && !demo) back = true; };
  document.addEventListener("pointerlockchange", () => { if (!locked()) leave(); });
  addEventListener("blur", leave);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { leave(); sound?.suspend(); } else sound?.resume();
  });
  document.addEventListener("fullscreenchange", () => { full = !!document.fullscreenElement; tell = full ? 1 : 0; });
  let tell = -1;

  // Sound: short pieces placed one after another on the clock of the device.
  let sound = null, next = 0;
  const PIECE = 1024, wave = game.blood_alloc(PIECE * 8, 16) >>> 0;
  const speak = () => {
    if (!sound || sound.state !== "running") return;
    if (next < sound.currentTime + 0.01) next = sound.currentTime + 0.03;
    while (next < sound.currentTime + 0.1) {
      game.hollow_mix(desk, wave, PIECE * 2);
      const from = new Float32Array(game.memory.buffer, wave, PIECE * 2), piece = sound.createBuffer(2, PIECE, 48000);
      const l = piece.getChannelData(0), r = piece.getChannelData(1);
      for (let i = 0; i < PIECE; i++) { l[i] = from[i * 2]; r[i] = from[i * 2 + 1]; }
      const source = sound.createBufferSource();
      source.buffer = piece;
      source.connect(sound.destination);
      source.start(next);
      next += PIECE / 48000;
    }
  };

  const begin = () => {
    begun = true;
    cover.classList.add("gone");
    view.focus();
    if (!sound) { try { sound = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" }); sound.resume(); } catch { /* the game plays without sound */ } }
  };
  el("begin").style.display = "inline-block";
  el("bar").style.display = "none";
  el("word").textContent = "Headphones and a dark room help.";
  el("begin").onclick = begin;
  el("begin").focus();
  if (demo) begin();

  let last = 0;
  const frame = now => {
    requestAnimationFrame(frame);
    const dt = last ? Math.min((now - last) / 1000, 0.25) : 1 / 60;
    last = now;
    if (state.trouble) return;
    if (demo && state.frames.length < 200000) state.frames.push(dt * 1000);
    // The picture keeps a shape between 16:10 and about 19:10 and never has more lines than asked.
    const wide = Math.min(innerWidth, innerHeight * 1.9), high = Math.min(innerHeight, wide / 1.6), dots = devicePixelRatio || 1;
    const h = Math.max(240, Math.round(Math.min(high * dots, lines))), w = Math.max(320, Math.round(wide / high * h));
    if (view.width !== w || view.height !== h) { view.width = w; view.height = h; }
    view.style.width = wide + "px";
    view.style.height = high + "px";

    const on = code => down.has(code) || hit.has(code) ? 1 : 0, tap = (...codes) => codes.some(c => hit.has(c)) ? 1 : 0;
    const p = new Float32Array(game.memory.buffer, pad, PAD);
    p[0] = Math.max(on("KeyW"), on("ArrowUp")) - Math.max(on("KeyS"), on("ArrowDown"));
    p[1] = on("KeyD") - on("KeyA");
    p[2] = turn * 0.0022 + (on("ArrowRight") - on("ArrowLeft")) * 0.04;
    p[3] = -tilt * 0.0022;
    p[4] = down.has("Fire") || shot ? 1 : 0;
    p[5] = down.has("Both") || both ? 1 : 0;
    p[6] = on("Space");
    p[7] = Math.max(on("KeyC"), on("ControlLeft"));
    p[8] = on("ShiftLeft");
    p[9] = on("KeyR");
    p[10] = tap("Digit1") ? 1 : tap("Digit2") ? 2 : tap("Digit3") ? 3 : 0;
    p[11] = tap("ArrowUp", "KeyW");
    p[12] = tap("ArrowDown", "KeyS");
    p[13] = tap("ArrowLeft", "KeyA");
    p[14] = tap("ArrowRight", "KeyD");
    p[15] = tap("Enter", "Space");
    p[16] = back || tap("Escape", "KeyP") ? 1 : 0;
    p[17] = tap("F3");
    p[18] = click ? 1 : 0;
    p[19] = moved ? 1 : 0;
    p[20] = mx;
    p[21] = my;
    p[22] = game.memory.buffer.byteLength / 1048576;
    p[23] = renderer.time;
    p[24] = tell;
    if (!begun) p.fill(0, 0, 20);
    hit.clear();
    turn = tilt = 0;
    tell = -1;
    moved = click = shot = both = back = false;

    game.hollow_frame(desk, dt, w, h, pad, PAD, out, OUT);
    const o = new Uint32Array(game.memory.buffer, out, OUT).slice();
    for (let i = 0; i < 4; i++) fetchList(i, o[i]);
    renderer.play(look(0, o[0]), look(1, o[1]), look(2, o[2]), look(3, o[3]));
    // Models are sent only once, so their buffer is given back.
    if (lists[3].at) { game.blood_free(lists[3].at, lists[3].room * 4, 16); lists[3].at = lists[3].room = 0; }
    speak();

    const playing = o[4] === 1;
    if (playing && !state.playing && !demo) { grab(); shot = false; down.delete("Fire"); }
    if (!playing && state.playing && locked()) document.exitPointerLock();
    if (!!o[6] !== full && !asked) {
      asked = true;
      (o[6] ? document.documentElement.requestFullscreen() : document.exitFullscreen()).catch(() => { tell = full ? 1 : 0; }).finally(() => { asked = false; });
    }
    view.style.cursor = playing ? "none" : "default";
    lines = o[5];
    Object.assign(state, { ready: true, playing, phase: o[7], kills: o[8], time: o[9], deaths: o[10], hp: o[11], memory: game.memory.buffer.byteLength, gpu: renderer.time });
    if (state.frames.length === 5) { const code = renderer.gl.getError(); if (code) state.trouble = "gl error " + code; }
  };
  requestAnimationFrame(frame);
}
