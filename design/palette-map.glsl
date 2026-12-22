precision mediump float;

/** @resolution */
uniform vec2 u_resolution;

/** @label Image */
uniform sampler2D u_content;

/**
 * @label Pixel Size
 * @default 3
 * @range 1, 16
 */
uniform float u_pixel;

/**
 * @label Dither
 * @default 0.6
 * @range 0, 1
 */
uniform float u_dither;

/**
 * @label Colors Used
 * @default 4
 * @range 2, 8
 */
uniform float u_count;

/** @label C1
 * @color
 * @default #0F380F */
uniform vec3 u_p0;
/** @label C2
 * @color
 * @default #306230 */
uniform vec3 u_p1;
/** @label C3
 * @color
 * @default #8BAC0F */
uniform vec3 u_p2;
/** @label C4
 * @color
 * @default #9BBC0F */
uniform vec3 u_p3;
/** @label C5
 * @color
 * @default #000000 */
uniform vec3 u_p4;
/** @label C6
 * @color
 * @default #000000 */
uniform vec3 u_p5;
/** @label C7
 * @color
 * @default #000000 */
uniform vec3 u_p6;
/** @label C8
 * @color
 * @default #000000 */
uniform vec3 u_p7;

float bayer2(vec2 a) { a = floor(a); return fract(a.x / 2.0 + a.y * a.y * 0.75); }
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }

vec3 pal(int i) {
  if (i == 0) return u_p0; if (i == 1) return u_p1; if (i == 2) return u_p2; if (i == 3) return u_p3;
  if (i == 4) return u_p4; if (i == 5) return u_p5; if (i == 6) return u_p6; return u_p7;
}

float dist(vec3 a, vec3 b) {
  vec3 d = a - b;
  float r = 0.5 * (a.r + b.r);
  return (2.0 + r) * d.r * d.r + 4.0 * d.g * d.g + (3.0 - r) * d.b * d.b;
}

void main() {
  vec2 cell = floor(gl_FragCoord.xy / u_pixel);
  vec2 uv = (cell + 0.5) * u_pixel / u_resolution;
  vec4 src = texture2D(u_content, uv);
  vec3 c = src.a > 0.0 ? src.rgb / src.a : src.rgb;
  c += (bayer4(cell) - 0.5) * u_dither * (1.0 / max(u_count - 1.0, 1.0));
  float best = 1e9;
  vec3 outc = u_p0;
  for (int i = 0; i < 8; i++) {
    if (float(i) < u_count) {
      vec3 p = pal(i);
      float d = dist(c, p);
      if (d < best) { best = d; outc = p; }
    }
  }
  gl_FragColor = vec4(outc * src.a, src.a);
}
