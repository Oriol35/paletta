// Animated pixel-art background, drawn with one WebGL fragment shader.
//
//   dark  - starry sky: twinkling stars, a rare shooting star and two aurora curtains
//   light - the dithered sunset gradient, slowly rotating and swirling around the screen centre
//
// The shader renders one texel per "art pixel" into a texture, and a second pass copies it
// nearest-neighbour onto a canvas that matches the screen pixel for pixel. Everything is
// quantised to a handful of colours with an 8x8 Bayer matrix. Frames are capped at ~12 fps
// (slow motion reads better in pixel art and keeps the GPU idle); with
// prefers-reduced-motion a single still frame is drawn instead.

import { RESIZE_SETTLE_MS } from "./ui.js";

const VERT = "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";

const BLIT = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D u_tex;
uniform vec2 u_cells;
uniform float u_dev;
void main(){
  vec2 cell=floor(gl_FragCoord.xy/u_dev);
  gl_FragColor=texture2D(u_tex,(cell+.5)/u_cells);
}`;

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec2 u_res;
uniform float u_time;
uniform float u_dark;
uniform vec3 u_c1, u_c2, u_c3, u_c4;

float b2(vec2 a){a=floor(a);return fract(a.x/2.+a.y*a.y*.75);}
float b4(vec2 a){return b2(.5*a)*.25+b2(a);}
float b8(vec2 a){return b4(.5*a)*.25+b2(a);}
float hash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}

/* ---- light: the sunset ramp, rotated and twisted about the centre ---- */
vec3 lightSky(vec2 cell){
  vec2 p=(cell+.5-.5*u_res)/u_res.y;
  float r=length(p);
  float a=u_time*.04+r*1.15;
  vec2 q=vec2(cos(a)*p.x-sin(a)*p.y, sin(a)*p.x+cos(a)*p.y);
  vec2 uv=q+vec2(.5*u_res.x/u_res.y,.5);
  float t=.55*uv.y
        +.22*sin(uv.x*2.6+sin(uv.y*3.1)*1.8)
        +.14*sin((uv.x+uv.y)*5.3+1.2+u_time*.05)
        +.09*sin(length(uv-vec2(1.2,.7))*9.);
  t=clamp(t*.9+.12,0.,1.);
  float i=floor(t*3.+b8(cell));
  vec3 c=u_c1;
  if(i>=1.)c=u_c2;
  if(i>=2.)c=u_c3;
  if(i>=3.)c=u_c4;
  return c;
}

/* ---- dark: stars + aurora ---- */
float curtain(vec2 uv,float seed,float base,float speed,out float hgt){
  float x=uv.x*(u_res.x/u_res.y);
  float t=u_time*speed;
  float wob=.07*sin(x*2.3+t*.7+seed)+.035*sin(x*5.1-t*1.1+seed*2.)+.015*sin(x*11.+t*1.7);
  float d=uv.y-(base+wob);
  hgt=d;
  float fall=d>0.?exp(-d*4.8):exp(d*34.);
  float rays=.5+.5*sin(x*46.+sin(x*7.+t)*2.4+seed*5.);
  float rays2=.5+.5*sin(x*93.-t*1.3+seed);
  float inten=fall*(.38+.62*rays*(.55+.45*rays2));
  inten*=.75+.25*sin(x*1.7-t*.9+seed*3.);
  return inten;
}

float bigStar(vec2 c){return step(.9988+.001*(1.-c.y/u_res.y),hash(c+17.3));}

float shootingStar(vec2 cell){
  const float PERIOD=13.;
  const float LIFE=.95;
  float k=floor(u_time/PERIOD);
  float ph=u_time-k*PERIOD;
  if(ph>LIFE) return 0.;
  vec2 start=vec2(hash(vec2(k,1.7))*u_res.x*.7, u_res.y*(.68+.28*hash(vec2(k,3.1))));
  vec2 dir=normalize(vec2(1.,-.5));
  vec2 head=start+dir*u_res.x*.38*ph;
  vec2 dv=cell-head;
  float along=-dot(dv,dir);
  float perp=abs(dot(dv,vec2(-dir.y,dir.x)));
  float tail=11.;
  return step(perp,.75)*step(0.,along)*step(along,tail)*(1.-along/tail)*(1.-ph/LIFE);
}

vec3 darkSky(vec2 cell){
  vec2 uv=cell/u_res;

  /* sky: four dithered steps, lighter toward the horizon */
  float s=pow(1.-uv.y,1.6);
  float si=floor(s*3.2+b8(cell)*.999);
  vec3 sky=vec3(.027,.039,.110);
  if(si>=1.)sky=vec3(.051,.071,.188);
  if(si>=2.)sky=vec3(.082,.102,.275);
  if(si>=3.)sky=vec3(.122,.145,.380);

  /* aurora: two curtains, green at the base shading to violet at the top */
  float h1,h2;
  float i1=curtain(uv,0.,.50,.45,h1);
  float i2=.55*curtain(uv,3.7,.36,.33,h2);
  float inten=max(i1,i2);
  float hgt=i1>=i2?h1:h2;
  float v=max(inten-.06,0.)/.94;
  float L=min(floor(v*4.3+b8(cell)*.95),4.);
  if(L>=1.){
    float tint=clamp((hgt-.04)*4.5,0.,1.);
    bool violet=tint>b4(cell)*.999;
    vec3 g=L<1.5?vec3(.059,.353,.322):L<2.5?vec3(.122,.639,.478):L<3.5?vec3(.294,.878,.627):vec3(.722,1.,.851);
    vec3 p=L<1.5?vec3(.239,.122,.420):L<2.5?vec3(.478,.227,.659):L<3.5?vec3(.753,.357,.878):vec3(.941,.702,1.);
    return violet?p:g;
  }

  /* stars: sparse single pixels that twinkle, rarer ones drawn as small crosses */
  float h0=hash(cell);
  float thr=.985+.012*(1.-uv.y);
  float tw=.5+.5*sin(u_time*(.8+2.2*hash(cell+3.1))+h0*60.);
  float lvl=tw>.7?2.:tw>.3?1.:0.;
  vec3 starCol=lvl>1.5?vec3(.933,.945,1.):lvl>.5?vec3(.553,.592,.847):vec3(.227,.259,.529);
  if(hash(cell+5.5)>.75&&lvl>1.5)starCol=vec3(1.,.918,.722);
  if(bigStar(cell)>.5)return vec3(1.,.965,.878);
  float arms=bigStar(cell+vec2(1.,0.))+bigStar(cell-vec2(1.,0.))+bigStar(cell+vec2(0.,1.))+bigStar(cell-vec2(0.,1.));
  if(arms>.5)return vec3(.62,.66,.92);
  if(h0>thr)return starCol;

  if(shootingStar(cell)>.5)return vec3(.93,.96,1.);
  return sky;
}

void main(){
  vec2 cell=floor(gl_FragCoord.xy);
  gl_FragColor=vec4(u_dark>.5?darkSky(cell):lightSky(cell),1.);
}`;

const CELL = 6; // CSS px per background pixel
const FRAME_MS = 83; // ~12 fps

/**
 * @param {HTMLCanvasElement} canvas
 * @param {() => boolean} isDark
 * @returns {() => void} redraw, to call after the theme changes
 */
export function initBackground(canvas, isDark) {
  const gl = canvas.getContext("webgl", { antialias: false, alpha: false, powerPreference: "low-power" });
  if (!gl) return () => {};

  const shader = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.warn("background shader:", gl.getShaderInfoLog(s));
    return s;
  };
  const program = (frag) => {
    const p = gl.createProgram();
    gl.attachShader(p, shader(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, frag));
    gl.bindAttribLocation(p, 0, "p");
    gl.linkProgram(p);
    return gl.getProgramParameter(p, gl.LINK_STATUS) ? p : null;
  };
  const prog = program(FRAG);
  const blit = program(BLIT);
  if (!prog || !blit) return () => {};
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const U = Object.fromEntries(["u_res", "u_time", "u_dark", "u_c1", "u_c2", "u_c3", "u_c4"].map((n) => [n, gl.getUniformLocation(prog, n)]));
  const B = Object.fromEntries(["u_tex", "u_cells", "u_dev"].map((n) => [n, gl.getUniformLocation(blit, n)]));

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fbo = gl.createFramebuffer();

  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const t0 = performance.now();
  let cols = 1, rows = 1, dev = 1, timer = 0;
  const busy = new Set();

  const cssColor = (name) => {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const n = parseInt(v.replace("#", ""), 16);
    return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  };

  /** One texel per background pixel, an integer number of device pixels each. */
  function size() {
    const z = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    const dpr = devicePixelRatio || 1;
    dev = Math.max(2, Math.round(CELL * z * dpr));
    cols = Math.ceil((innerWidth * dpr) / dev);
    rows = Math.ceil((innerHeight * dpr) / dev);
    canvas.width = cols * dev;
    canvas.height = rows * dev;
    canvas.style.width = `${(cols * dev) / (dpr * z)}px`;
    canvas.style.height = `${(rows * dev) / (dpr * z)}px`;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function setPalette() {
    gl.useProgram(prog);
    ["u_c1", "u_c2", "u_c3", "u_c4"].forEach((n, i) => gl.uniform3fv(U[n], cssColor(`--bg-${i + 1}`)));
    gl.uniform1f(U.u_dark, isDark() ? 1 : 0);
  }

  function draw(seconds) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, cols, rows);
    gl.useProgram(prog);
    gl.uniform2f(U.u_res, cols, rows);
    gl.uniform1f(U.u_time, seconds);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, cols * dev, rows * dev);
    gl.useProgram(blit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(B.u_tex, 0);
    gl.uniform2f(B.u_cells, cols, rows);
    gl.uniform1f(B.u_dev, dev);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function frame() {
    timer = setTimeout(frame, FRAME_MS);
    draw((performance.now() - t0) / 1000);
  }

  function stop() {
    clearTimeout(timer);
    timer = 0;
  }

  function start() {
    stop();
    if (reduced.matches) draw(40);
    else if (!document.hidden && document.hasFocus() && !busy.size) frame();
  }

  let resizeTimer = 0;
  addEventListener("resize", () => {
    stop();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      size();
      draw((performance.now() - t0) / 1000);
      start();
    }, RESIZE_SETTLE_MS);
  });
  reduced.addEventListener("change", start);
  addEventListener("blur", stop);
  addEventListener("focus", start);
  document.addEventListener("visibilitychange", start);

  size();
  setPalette();
  start();

  return {
    redraw() {
      setPalette();
      size();
      draw(reduced.matches ? 40 : (performance.now() - t0) / 1000);
    },
    /** Freezes the animation while `reason` is busy, so heavy work gets the CPU. */
    setBusy(reason, on) {
      if (busy.has(reason) === on) return;
      if (on) busy.add(reason);
      else busy.delete(reason);
      start();
    },
  };
}
