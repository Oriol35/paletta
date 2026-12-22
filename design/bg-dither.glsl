precision mediump float;

/** @resolution */
uniform vec2 u_resolution;

/**
 * @label Pixel Size
 * @default 8
 * @range 2, 32
 */
uniform float u_pixel;

/** @label Color 1
 * @color
 * @default #1B1033 */
uniform vec3 u_c1;
/** @label Color 2
 * @color
 * @default #4B1D6B */
uniform vec3 u_c2;
/** @label Color 3
 * @color
 * @default #C2457A */
uniform vec3 u_c3;
/** @label Color 4
 * @color
 * @default #FFB36B */
uniform vec3 u_c4;

float bayer2(vec2 a) { a = floor(a); return fract(a.x / 2.0 + a.y * a.y * 0.75); }
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float bayer8(vec2 a) { return bayer4(0.5 * a) * 0.25 + bayer2(a); }

void main() {
  vec2 cell = floor(gl_FragCoord.xy / u_pixel);
  vec2 uv = (cell * u_pixel) / u_resolution;
  uv.x *= u_resolution.x / u_resolution.y;
  float t = 0.55 * (1.0 - uv.y)
          + 0.22 * sin(uv.x * 2.6 + sin(uv.y * 3.1) * 1.8)
          + 0.14 * sin((uv.x + uv.y) * 5.3 + 1.2)
          + 0.09 * sin(length(uv - vec2(1.2, 0.3)) * 9.0);
  t = clamp(t * 0.9 + 0.12, 0.0, 1.0);
  float idx = floor(t * 3.0 + bayer8(cell));
  vec3 col = u_c1;
  if (idx >= 1.0) col = u_c2;
  if (idx >= 2.0) col = u_c3;
  if (idx >= 3.0) col = u_c4;
  gl_FragColor = vec4(col, 1.0);
}
