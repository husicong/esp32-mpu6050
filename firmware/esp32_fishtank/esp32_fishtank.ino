/*
 * ESP32-S3 + ST7789  3D 鱼缸
 *
 * 接线（与点亮测试一致）：
 *   VCC->3V3  GND->GND  SCL->GPIO12  SDA->GPIO11
 *   RES->GPIO21  DC->GPIO14  CS->GPIO10  BLK->3V3
 *
 * 渲染思路：
 *   - 240x320 全屏 RGB565 帧缓冲，渲染完一次性推给屏幕
 *   - 背景（水体渐变、光池、岩丘、沙地、珊瑚、远景水草）上电时预渲染一次
 *   - 每帧叠加：水面波光、光柱、沙地焦散、浮游生物、中景水草、气泡、
 *               15 条带透视和明暗的鱼（按深度排序）、前景水草、玻璃反光
 */
#include <SPI.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ST7789.h>
#include <Adafruit_NeoPixel.h>
#include <math.h>
#include <esp_heap_caps.h>

#define PIN_SCK   12
#define PIN_MOSI  11
#define PIN_MISO  13
#define PIN_CS    10
#define PIN_DC    14
#define PIN_RST   21
#define PIN_RGB   48      /* 板载 WS2812，做心跳灯 */

Adafruit_NeoPixel rgb(1, PIN_RGB, NEO_GRB + NEO_KHZ800);

#define SCR_W 320
#define SCR_H 240

Adafruit_ST7789 tft = Adafruit_ST7789(&SPI, PIN_CS, PIN_DC, PIN_RST);

/* Arduino 会把函数原型插到文件靠前的位置，先声明一下自定义结构体 */
struct Blade;
struct Fish;
struct FishDef;
struct Bubble;
struct Plk;
struct Turtle;
struct Jelly;

static uint16_t fb[SCR_W * SCR_H];   // 帧缓冲（静态放内部 RAM，逐像素混合要快）
static uint16_t *bg = nullptr;       // 预渲染背景（PSRAM）

/* ================= 基础工具 ================= */

static inline float clampf(float v, float a, float b) { return v < a ? a : (v > b ? b : v); }
static inline float rnd01() { return (float)(esp_random() & 0xFFFFFF) / 16777216.0f; }
static inline float randf(float a, float b) { return a + (b - a) * rnd01(); }

static inline uint16_t rgb565(int r, int g, int b) {
  if (r < 0) r = 0; else if (r > 255) r = 255;
  if (g < 0) g = 0; else if (g > 255) g = 255;
  if (b < 0) b = 0; else if (b > 255) b = 255;
  return (uint16_t)(((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3));
}

static inline uint16_t blend565(uint16_t dst, uint16_t src, uint8_t a) {
  if (a == 0) return dst;
  if (a >= 255) return src;
  uint32_t d = dst, s = src, ia = 256 - a;
  uint32_t r = (((d >> 11) & 0x1F) * ia + ((s >> 11) & 0x1F) * a) >> 8;
  uint32_t g = (((d >> 5) & 0x3F) * ia + ((s >> 5) & 0x3F) * a) >> 8;
  uint32_t b = ((d & 0x1F) * ia + (s & 0x1F) * a) >> 8;
  return (uint16_t)((r << 11) | (g << 5) | b);
}

static inline void blendPxA(int x, int y, uint16_t c, uint8_t a) {
  if ((unsigned)x >= SCR_W || (unsigned)y >= SCR_H || a == 0) return;
  uint16_t &d = fb[y * SCR_W + x];
  d = blend565(d, c, a);
}

static inline void addLight(int x, int y, int ar, int ag, int ab) {
  if ((unsigned)x >= SCR_W || (unsigned)y >= SCR_H) return;
  uint16_t c = fb[y * SCR_W + x];
  int r = ((c >> 11) & 0x1F) + (ar >> 3);
  int g = ((c >> 5) & 0x3F) + (ag >> 2);
  int b = (c & 0x1F) + (ab >> 3);
  if (r > 31) r = 31;
  if (g > 63) g = 63;
  if (b > 31) b = 31;
  fb[y * SCR_W + x] = (uint16_t)((r << 11) | (g << 5) | b);
}

static inline uint32_t hash2(int x, int y) {
  uint32_t h = (uint32_t)x * 374761393u + (uint32_t)y * 668265263u;
  h = (h ^ (h >> 13)) * 1274126177u;
  return h ^ (h >> 16);
}

/* 沙地（后边缘）在屏幕上的高度线 */
static inline float floorLine(float x) {
  return SCR_H * 0.715f + sinf(x * 0.045f) * 5.0f + sinf(x * 0.019f + 1.7f) * 8.0f;
}

/* 后壁岩丘高度 */
static inline float rockBump(float x) {
  float h = 0.0f, d;
  d = (x - 46.0f) / 62.0f;
  if (d > -1.0f && d < 1.0f) { float v = 30.0f * (1.0f - d * d); if (v > h) h = v; }
  d = (x - 142.0f) / 74.0f;
  if (d > -1.0f && d < 1.0f) { float v = 48.0f * (1.0f - d * d) * (0.78f + 0.22f * sinf(x * 0.09f)); if (v > h) h = v; }
  d = (x - 212.0f) / 46.0f;
  if (d > -1.0f && d < 1.0f) { float v = 24.0f * (1.0f - d * d); if (v > h) h = v; }
  return h;
}

/* ================= 背景预渲染 ================= */

static void drawBgBlade(float bx, float by, float h, float w, float lean, uint16_t col) {
  int steps = (int)h;
  if (steps < 6) steps = 6;
  for (int i = 0; i <= steps; i++) {
    float s = (float)i / steps;
    float cx = bx + lean * s * s + sinf(s * 3.0f) * 2.0f;
    int cy = (int)(by - s * h);
    if (cy < 0 || cy >= SCR_H) continue;
    float hw = (1.0f - s) * w * 0.5f + 0.5f;
    int x0 = (int)floorf(cx - hw), x1 = (int)ceilf(cx + hw);
    for (int x = x0; x <= x1; x++) {
      if ((unsigned)x >= SCR_W) continue;
      float e = 1.0f - fabsf(x - cx) / (hw + 0.5f);
      if (e <= 0) continue;
      uint8_t a = (uint8_t)(e * 175.0f);
      uint16_t &d = bg[cy * SCR_W + x];
      d = blend565(d, col, a);
    }
  }
}

static void drawBgBlob(int cx, int cy, float rx, float ry, int r, int g, int b) {
  int x0 = cx - (int)rx - 1, x1 = cx + (int)rx + 1;
  int y0 = cy - (int)ry - 1, y1 = cy + (int)ry + 1;
  if (x0 < 0) x0 = 0;
  if (y0 < 0) y0 = 0;
  if (x1 >= SCR_W) x1 = SCR_W - 1;
  if (y1 >= SCR_H) y1 = SCR_H - 1;
  for (int y = y0; y <= y1; y++) {
    float v = ((float)y - cy) / ry;
    for (int x = x0; x <= x1; x++) {
      float u = ((float)x - cx) / rx;
      float d = u * u + v * v;
      if (d > 1.0f) continue;
      float a = clampf((1.0f - d) * 3.5f, 0.0f, 1.0f);
      float bump = 0.80f + 0.22f * sinf(u * 6.0f + v * 4.0f) * sinf(v * 7.0f - u * 2.0f);
      float lum = (0.72f + 0.36f * (-v)) * bump;
      uint16_t c = rgb565((int)(r * lum), (int)(g * lum), (int)(b * lum));
      uint16_t &p = bg[y * SCR_W + x];
      p = blend565(p, c, (uint8_t)(a * 235.0f));
    }
  }
}

static void buildBg() {
  for (int y = 0; y < SCR_H; y++) {
    float fy = (float)y;
    for (int x = 0; x < SCR_W; x++) {
      float fx = (float)x;
      float fl = floorLine(fx);
      float r, g, b;

      if (fy >= fl) {
        /* ---- 沙地 ---- */
        float t = (fy - fl) / (SCR_H - fl + 1e-3f);
        float tt = powf(t, 0.85f);
        r = 54.0f + (146.0f - 54.0f) * tt;
        g = 78.0f + (130.0f - 78.0f) * tt;
        b = 82.0f + (96.0f - 82.0f) * tt;
        float rip = sinf((fy - fl) * 0.26f + fx * 0.055f + sinf(fx * 0.03f) * 2.0f);
        r += rip * 5.0f; g += rip * 6.0f; b += rip * 5.0f;
        uint32_t hsh = hash2(x, y);
        uint32_t hb = hsh & 0x3FF;
        if (hb < 24) {
          float k = 0.72f + (float)((hsh >> 16) & 31) * 0.008f;
          r *= k; g *= k; b *= k;
        } else if (hb < 44) {
          r += 24.0f; g += 22.0f; b += 16.0f;
        }
      } else {
        /* ---- 水体渐变 ---- */
        float k = fy / (SCR_H * 0.74f);
        if (k > 1.0f) k = 1.0f;
        float r0, g0, b0;
        if (k < 0.55f) {
          float u = k / 0.55f;
          r0 = 20.0f + (9.0f - 20.0f) * u;
          g0 = 100.0f + (66.0f - 100.0f) * u;
          b0 = 134.0f + (106.0f - 134.0f) * u;
        } else {
          float u = (k - 0.55f) / 0.45f;
          r0 = 9.0f + (4.0f - 9.0f) * u;
          g0 = 66.0f + (30.0f - 66.0f) * u;
          b0 = 106.0f + (58.0f - 106.0f) * u;
        }
        /* 顶部光池 */
        float dx = (fx - SCR_W * 0.5f) / (SCR_W * 0.55f);
        float dy = (fy + SCR_H * 0.06f) / (SCR_H * 0.62f);
        float pool = 1.0f - sqrtf(dx * dx + dy * dy);
        if (pool < 0) pool = 0;
        pool *= pool;
        r = r0 + 26.0f * pool;
        g = g0 + 68.0f * pool;
        b = b0 + 62.0f * pool;

        /* 后壁岩丘 */
        float rockTop = fl - rockBump(fx);
        if (fy > rockTop) {
          float rt = (fy - rockTop) / (fl - rockTop + 1e-3f);
          float rr = 10.0f + 12.0f * rt;
          float rg = 32.0f + 20.0f * rt;
          float rb = 46.0f + 22.0f * rt;
          float n = 0.86f + 0.14f * sinf(fx * 0.19f + fy * 0.13f) * sinf(fx * 0.07f - fy * 0.09f);
          float mix = clampf((fy - rockTop) * 0.4f, 0.0f, 1.0f);
          r = r * (1.0f - mix) + rr * n * mix;
          g = g * (1.0f - mix) + rg * n * mix;
          b = b * (1.0f - mix) + rb * n * mix;
        }
      }

      /* 暗角 */
      float vx = (fx - SCR_W * 0.5f) / (SCR_W * 0.62f);
      float vy = (fy - SCR_H * 0.5f) / (SCR_H * 0.62f);
      float vg = 1.0f - 0.34f * (vx * vx + vy * vy);
      vg = clampf(vg, 0.55f, 1.0f);
      r *= vg; g *= vg; b *= vg;

      int dth = (int)(hash2(x + 91, y + 17) & 3) - 1;
      bg[y * SCR_W + x] = rgb565((int)r + dth, (int)g + dth, (int)b + dth);
    }
  }

  /* 远景水草剪影（后壁前） */
  const uint16_t silCols[3] = { rgb565(10, 56, 62), rgb565(12, 68, 58), rgb565(8, 48, 70) };
  for (int i = 0; i < 9; i++) {
    float bx = 12.0f + i * 26.0f + (rnd01() - 0.5f) * 10.0f;
    float by = floorLine(bx) + 16.0f;
    drawBgBlade(bx, by, 40.0f + rnd01() * 46.0f, 5.0f + rnd01() * 3.0f, (rnd01() - 0.5f) * 14.0f, silCols[i % 3]);
  }

  /* 沙地上的珊瑚 / 海葵（低饱和，融进水里） */
  drawBgBlob(52, 272, 19.0f, 15.0f, 138, 52, 84);
  drawBgBlob(64, 282, 13.0f, 11.0f, 156, 78, 46);
  drawBgBlob(40, 285, 11.0f, 9.0f, 96, 52, 122);
  drawBgBlob(190, 262, 18.0f, 11.0f, 92, 66, 152);
  drawBgBlob(201, 269, 11.0f, 9.0f, 132, 62, 108);
  drawBgBlob(124, 288, 15.0f, 9.0f, 76, 82, 96);
}

/* ================= 动态场景元素 ================= */

static void drawSurface(float t) {
  for (int x = 0; x < SCR_W; x += 2) {
    float yy = 7.0f + sinf(x * 0.075f + t * 1.2f) * 1.8f + sinf(x * 0.021f - t * 0.8f) * 1.4f;
    int x2 = (x + 1 < SCR_W) ? x + 1 : x;
    for (int y = 0; y < 17; y++) {
      float d = fabsf((float)y - yy);
      float f = 1.0f - d / 5.0f;
      if (f <= 0) continue;
      f *= f;
      int r = (int)(24.0f * f), g = (int)(64.0f * f), b = (int)(62.0f * f);
      addLight(x, y, r, g, b);
      if (x2 != x) addLight(x2, y, r, g, b);
    }
    float gl = sinf(x * 0.13f + t * 2.1f) * sinf(x * 0.043f - t * 1.3f);
    if (gl > 0.55f) {
      int yy2 = (int)(yy + 0.5f);
      addLight(x, yy2, 40, 92, 90);
      if (x2 != x) addLight(x2, yy2, 40, 92, 90);
    }
  }
}

static void drawGodRays(float t) {
  struct RayDef { float bx, slant, w0, spread, phase, amp; };
  static const RayDef rays[4] = {
    { 34.0f, 0.16f, 4.0f, 0.20f, 0.0f, 0.85f },
    { 92.0f, -0.08f, 6.0f, 0.22f, 1.7f, 0.70f },
    { 150.0f, 0.10f, 5.0f, 0.19f, 3.1f, 0.80f },
    { 206.0f, -0.14f, 5.0f, 0.20f, 4.4f, 0.65f }
  };
  int yEnd = (int)(SCR_H * 0.80f);
  for (int k = 0; k < 4; k++) {
    const RayDef &R = rays[k];
    float I = R.amp * (0.62f + 0.38f * sinf(t * 0.55f + R.phase)) * 2.85f;
    for (int y = 0; y < yEnd; y++) {
      float cy = R.bx + (float)y * R.slant;
      float hw = R.w0 + (float)y * R.spread;
      int x0 = (int)(cy - hw);
      if (x0 < 0) x0 = 0;
      int x1 = (int)(cy + hw);
      if (x1 >= SCR_W) x1 = SCR_W - 1;
      if (x0 > x1) continue;
      float fade = 1.0f - (float)y / (float)yEnd;
      fade = fade * fade * I;
      float inv = 1.0f / hw;
      float q = ((float)x0 - cy) * inv;
      float qs = 3.0f * inv;
      for (int x = x0; x <= x1; x += 3, q += qs) {
        float f = 1.0f - q * q;
        if (f <= 0.0f) continue;
        f = f * f * fade;
        addLight(x, y, (int)(8.0f * f), (int)(27.0f * f), (int)(26.0f * f));
      }
    }
  }
}

static void drawCaustics(float t) {
  for (int k = 0; k < 7; k++) {
    float ph = (float)k * 1.37f;
    float cx = SCR_W * (0.5f + 0.40f * sinf(t * 0.23f + ph));
    float fl = floorLine(cx);
    float cy = fl + 22.0f + 36.0f * (0.5f + 0.5f * sinf(t * 0.31f + ph * 2.1f));
    float rx = 20.0f + 10.0f * sinf(t * 0.4f + ph);
    float ry = 5.0f + 2.5f * sinf(t * 0.5f + ph);
    float I = 0.45f + 0.45f * sinf(t * 0.8f + ph * 3.0f);
    int x0 = (int)(cx - rx), x1 = (int)(cx + rx);
    int y0 = (int)(cy - ry), y1 = (int)(cy + ry);
    for (int y = y0; y <= y1; y++) {
      float v = ((float)y - cy) / ry;
      for (int x = x0; x <= x1; x++) {
        float u = ((float)x - cx) / rx;
        float d2 = u * u + v * v;
        if (d2 > 1.0f) continue;
        float f = 1.0f - d2;
        f *= f;
        addLight(x, y, (int)(11.0f * f * I), (int)(28.0f * f * I), (int)(26.0f * f * I));
      }
    }
  }
}

/* ================= 浮游生物 ================= */

#define PLANK_N 46
struct Plk { float x, y, z, ph, spd; int br; };
static Plk plank[PLANK_N];

static void initPlankton() {
  for (int i = 0; i < PLANK_N; i++) {
    plank[i].x = randf(-0.95f, 0.95f);
    plank[i].y = randf(-0.6f, 0.9f);
    plank[i].z = randf(0.05f, 0.95f);
    plank[i].ph = rnd01() * 6.28f;
    plank[i].spd = 0.4f + rnd01() * 0.9f;
    plank[i].br = 60 + (int)(rnd01() * 130.0f);
  }
}

static void drawPlankton(float t) {
  for (int i = 0; i < PLANK_N; i++) {
    Plk &p = plank[i];
    float x = p.x + sinf(t * p.spd + p.ph) * 0.04f;
    float y = p.y + cosf(t * p.spd * 0.8f + p.ph) * 0.03f;
    float zs = 1.0f - 0.42f * p.z;
    int px = (int)(SCR_W * 0.5f + x * SCR_W * 0.40f * zs);
    int py = (int)(SCR_H * 0.46f - y * SCR_H * 0.34f * zs);
    float tw = 0.35f + 0.65f * (0.5f + 0.5f * sinf(t * 2.0f + p.ph * 3.0f));
    int v = (int)(tw * p.br);
    addLight(px, py, (int)(v * 0.66f), v, v);
  }
}

/* ================= 气泡 ================= */

#define BUBBLE_N 22
struct Bubble { float baseX, y, z, size, speed, phase; };
static Bubble bub[BUBBLE_N];

static void respawnBubble(int i) {
  Bubble &b = bub[i];
  if (i < 14) {
    b.baseX = -0.58f + rnd01() * 0.05f;
    b.z = 0.42f + rnd01() * 0.16f;
    b.size = 1.1f + rnd01() * 1.5f;
    b.speed = 0.30f + rnd01() * 0.16f;
  } else {
    b.baseX = 0.40f + rnd01() * 0.06f;
    b.z = 0.22f + rnd01() * 0.14f;
    b.size = 2.0f + rnd01() * 2.2f;
    b.speed = 0.34f + rnd01() * 0.18f;
  }
  b.phase = rnd01() * 6.28f;
}

static void initBubbles() {
  for (int i = 0; i < BUBBLE_N; i++) {
    respawnBubble(i);
    bub[i].y = randf(-0.90f, 0.92f);
  }
}

static void updateBubbles(float dt) {
  for (int i = 0; i < BUBBLE_N; i++) {
    Bubble &b = bub[i];
    b.y += b.speed * dt;
    if (b.y > 0.97f) {
      respawnBubble(i);
      b.y = -0.92f + rnd01() * 0.1f;
    }
  }
}

static void drawBubbles(float t) {
  for (int i = 0; i < BUBBLE_N; i++) {
    Bubble &b = bub[i];
    float wx = b.baseX + sinf(t * 2.2f + b.phase + b.y * 3.5f) * 0.028f;
    float zs = 1.0f - 0.42f * b.z;
    int cx = (int)(SCR_W * 0.5f + wx * SCR_W * 0.40f * zs);
    int cy = (int)(SCR_H * 0.46f - b.y * SCR_H * 0.34f * zs);
    int rad = (int)(b.size * zs + 0.5f);
    if (rad < 1) rad = 1;
    for (int y = cy - rad - 1; y <= cy + rad + 1; y++) {
      if ((unsigned)y >= SCR_H) continue;
      for (int x = cx - rad - 1; x <= cx + rad + 1; x++) {
        if ((unsigned)x >= SCR_W) continue;
        float ddx = (float)(x - cx), ddy = (float)(y - cy);
        float d = sqrtf(ddx * ddx + ddy * ddy);
        if (d > (float)rad + 0.7f) continue;
        float q = d / (float)rad;
        float a;
        if (q > 0.60f) a = 1.0f - fabsf(q - 0.86f) / 0.24f;
        else a = 0.09f;
        float hx = ddx + (float)rad * 0.36f, hy = ddy + (float)rad * 0.38f;
        float hd = sqrtf(hx * hx + hy * hy);
        if (hd < (float)rad * 0.30f) a += (1.0f - hd / ((float)rad * 0.30f)) * 0.9f;
        a = clampf(a, 0.0f, 1.0f) * 0.82f;
        if (a > 0.015f) blendPxA(x, y, 0xBFF7, (uint8_t)(a * 255.0f));
      }
    }
  }
}

/* ================= 水草 ================= */

#define BLADE_N 34
struct Blade {
  float bx, by, h, w, phase, amp, speed, curve, lean, a;
  int r, g, b;
  bool front;
};
static Blade blade[BLADE_N];

static void initPlants() {
  int n = 0;
  /* 中景水草（鱼后面）：横向铺满整个缸宽 */
  for (int i = 0; i < 12; i++) {
    Blade &b = blade[n++];
    b.bx = 10.0f + (float)i * 25.0f + (rnd01() - 0.5f) * 12.0f;
    b.by = floorLine(b.bx) + 22.0f;
    b.h = 38.0f + rnd01() * 32.0f;
    b.w = 6.0f + rnd01() * 3.5f;
    b.phase = rnd01() * 6.28f;
    b.amp = 10.0f + rnd01() * 6.0f;
    b.speed = 1.35f + rnd01() * 0.55f;
    b.curve = 1.6f + rnd01() * 1.2f;
    b.lean = (rnd01() - 0.5f) * 14.0f;
    b.a = 205.0f;
    b.front = false;
    switch (i % 3) {
      case 0: b.r = 16; b.g = 96; b.b = 84; break;
      case 1: b.r = 22; b.g = 112; b.b = 74; break;
      default: b.r = 12; b.g = 78; b.b = 92; break;
    }
  }
  /* 前景水草（鱼前面），左右各一大簇，更密 */
  for (int i = 0; i < 18; i++) {
    Blade &b = blade[n++];
    bool left = (i % 2 == 0);
    int k = i / 2;
    b.bx = left ? (2.0f + (float)k * 11.0f + rnd01() * 5.0f)
                : ((float)SCR_W - 4.0f - (float)k * 11.0f - rnd01() * 5.0f);
    b.by = (float)SCR_H + 3.0f;
    b.h = 52.0f + rnd01() * 44.0f;
    b.w = 6.5f + rnd01() * 3.0f;
    b.phase = rnd01() * 6.28f;
    b.amp = 14.0f + rnd01() * 8.0f;
    b.speed = 1.25f + rnd01() * 0.5f;
    b.curve = 2.0f + rnd01() * 1.4f;
    b.lean = (left ? 1.0f : -1.0f) * (4.0f + rnd01() * 8.0f);
    b.a = 235.0f;
    b.front = true;
    b.r = 26 + (int)(rnd01() * 26.0f);
    b.g = 118 + (int)(rnd01() * 46.0f);
    b.b = 78 + (int)(rnd01() * 30.0f);
  }
}

static void drawBlade(const Blade &b, float t) {
  int steps = (int)b.h;
  if (steps < 8) steps = 8;
  for (int i = 0; i <= steps; i++) {
    float s = (float)i / (float)steps;
    float sway = sinf(t * b.speed + b.phase + s * b.curve) * b.amp * s * s + b.lean * s;
    float cx = b.bx + sway;
    int cy = (int)(b.by - s * b.h);
    if (cy < 0 || cy >= SCR_H) continue;
    float hw = (1.0f - s) * b.w * 0.5f + 0.55f;
    int x0 = (int)floorf(cx - hw), x1 = (int)ceilf(cx + hw);
    float k = 0.55f + 0.55f * s;
    uint16_t c = rgb565((int)(b.r * k), (int)(b.g * k), (int)(b.b * k));
    for (int x = x0; x <= x1; x++) {
      if ((unsigned)x >= SCR_W) continue;
      float e = 1.0f - fabsf((float)x - cx) / (hw + 0.6f);
      if (e <= 0) continue;
      uint8_t a = (uint8_t)(e * b.a);
      uint16_t &d = fb[cy * SCR_W + x];
      d = blend565(d, c, a);
    }
  }
}

/* ================= 鱼 ================= */

struct FishDef {
  float len;      // 半长基准（像素，z=0 时）
  float bodyH;    // 体高 / 半长
  float tailLen;  // 尾长 / 半长
  float dorsal;   // 背鳍高 / 半长
  float anal;     // 臀鳍高 / 半长
  int pattern;
  float br, bg, bb;  // 体色
  float fr, fg, fb;  // 鳍色
};

static const FishDef DEFS[5] = {
  /* 0 小丑鱼 */ { 17.0f, 0.50f, 0.52f, 0.22f, 0.16f, 1, 255, 116, 34, 255, 150, 62 },
  /* 1 蓝吊   */ { 19.0f, 0.70f, 0.44f, 0.30f, 0.26f, 2, 34, 92, 230, 255, 208, 62 },
  /* 2 神仙鱼 */ { 15.0f, 0.82f, 0.42f, 0.60f, 0.56f, 3, 255, 202, 70, 250, 226, 152 },
  /* 3 霓虹灯 */ { 5.6f, 0.44f, 0.42f, 0.16f, 0.14f, 4, 172, 214, 230, 200, 226, 236 },
  /* 4 金鲤   */ { 28.0f, 0.36f, 0.56f, 0.14f, 0.14f, 5, 246, 186, 82, 248, 165, 75 }
};

#define FISH_N 1
struct Fish {
  int type;
  float x, y, z, vx, vy, vz;
  float tx, ty, tz;
  float timer, spd, size, dir;
  float phase, phaseSpd, seed;
  float ox, oy, oz;
};
static Fish fishes[FISH_N];

static void spawnFish(Fish &f, int type, float x, float y, float z, float spd, float size, float dir) {
  f.type = type;
  f.x = x; f.y = y; f.z = z;
  f.vx = dir * spd * 0.6f; f.vy = 0; f.vz = 0;
  f.tx = x; f.ty = y; f.tz = z;
  f.timer = 1.0f + rnd01() * 3.0f;
  f.spd = spd;
  f.size = size;
  f.dir = dir;
  f.phase = rnd01() * 6.28f;
  f.phaseSpd = (type == 0) ? 6.2f : (type == 4 ? 4.2f : (type == 3 ? 14.0f : 7.5f));
  f.seed = rnd01() * 6.28f;
  f.ox = f.oy = f.oz = 0;
}

static void initFish() {
  /* 一条小丑鱼：8 字巡游，体型撑得住画面 */
  spawnFish(fishes[0], 0, -0.42f, 0.02f, 0.46f, 0.30f, 2.35f, 1.0f);
}

static void steer(Fish &f, float tx, float ty, float tz, float dt, float spd) {
  float dx = tx - f.x, dy = ty - f.y, dz = tz - f.z;
  float d = sqrtf(dx * dx + dy * dy + dz * dz) + 1e-4f;
  float desVx = dx / d * spd;
  float desVy = dy / d * spd * 0.7f;
  float desVz = dz / d * spd * 0.5f;
  float k = 1.0f - expf(-dt * 2.2f);
  f.vx += (desVx - f.vx) * k;
  f.vy += (desVy - f.vy) * k;
  f.vz += (desVz - f.vz) * k;
  f.x += f.vx * dt;
  f.y += f.vy * dt;
  f.z += f.vz * dt;
  f.x = clampf(f.x, -0.62f, 0.62f);
  f.y = clampf(f.y, -0.50f, 0.62f);
  f.z = clampf(f.z, 0.05f, 0.93f);
}

static void updateFish(float t, float dt) {
  for (int i = 0; i < FISH_N; i++) {
    Fish &f = fishes[i];
    if (f.type == 3) {
      /* 霓虹灯鱼群：跟随一个缓慢漂移的群心 + 各自的小偏移 */
      float gx = sinf(t * 0.21f) * 0.44f + sinf(t * 0.07f + 1.0f) * 0.16f;
      float gy = 0.05f + sinf(t * 0.34f + 0.7f) * 0.20f;
      float gz = 0.42f + sinf(t * 0.16f + 2.0f) * 0.15f;
      float tx = gx + f.ox + sinf(t * 0.8f + f.seed) * 0.05f;
      float ty = gy + f.oy + cosf(t * 0.7f + f.seed * 1.7f) * 0.05f;
      float tz = gz + f.oz;
      steer(f, tx, ty, tz, dt, f.spd);
    } else if (f.type == 4 || f.type == 0) {
      /* 主角鱼：缓慢 8 字巡游，上下起伏 */
      float tx = sinf(t * 0.36f) * 0.52f;
      float ty = 0.06f + sinf(t * 0.68f + 0.7f) * 0.26f;
      float tz = 0.50f + sinf(t * 0.23f + 1.4f) * 0.12f;
      steer(f, tx, ty, tz, dt, f.spd);
    } else {
      f.timer -= dt;
      if (f.timer <= 0) {
        f.timer = 2.2f + rnd01() * 3.8f;
        f.tx = randf(-0.80f, 0.80f);
        f.ty = randf(-0.42f, 0.72f);
        f.tz = randf(0.08f, 0.85f);
      }
      steer(f, f.tx, f.ty, f.tz, dt, f.spd);
    }
    float sp2 = sqrtf(f.vx * f.vx + f.vy * f.vy);
    f.phase += f.phaseSpd * dt * (0.5f + 2.6f * sp2);
    if (f.vx > 0.012f) f.dir = 1.0f;
    else if (f.vx < -0.012f) f.dir = -1.0f;
  }
}

/* 三角形波，-1..1，用来替代逐像素 sinf 做鳍条 / 鳞片纹理 */
static inline float tri(float x) {
  x -= floorf(x);
  return x < 0.5f ? (4.0f * x - 1.0f) : (3.0f - 4.0f * x);
}

/* 画一条鱼：程序化建模，透视缩放、明暗、条纹、鳍、眼睛
 * 循环按 x 外层、y 内层组织：按列预计算 sqrt/形状/纹理常数，逐像素只做乘加 */
static void drawFish(const Fish &f, float t) {
  (void)t;
  const FishDef &fd = DEFS[f.type];
  float zs = 1.0f - 0.42f * f.z;
  float L = fd.len * zs * f.size;
  if (L < 2.5f) return;
  float invL = 1.0f / L;
  float Hb = L * fd.bodyH;
  float invHb = 1.0f / Hb;
  float px = SCR_W * 0.5f + f.x * (SCR_W * 0.40f) * zs;
  float py = SCR_H * 0.46f - f.y * (SCR_H * 0.34f) * zs;
  float dir = f.dir;
  float wag = sinf(f.phase) * 0.46f;
  float flap = sinf(f.phase * 1.45f);

  float tailMaxR = L * fd.tailLen * 1.45f;
  float tailExt = 0.86f * L + tailMaxR + 2.0f;
  float tailV = tailMaxR * 0.72f + 2.0f;
  float topExt = fmaxf(Hb + L * fd.dorsal + 3.0f, tailV);
  float botExt = fmaxf(Hb + L * fd.anal + 3.0f, tailV);

  int x0 = (int)floorf(px - (dir > 0 ? tailExt : L + 2.0f));
  int x1 = (int)ceilf(px + (dir > 0 ? L + 2.0f : tailExt));
  int y0 = (int)floorf(py - topExt);
  int y1 = (int)ceilf(py + botExt);
  if (x0 < 0) x0 = 0;
  if (x1 >= SCR_W) x1 = SCR_W - 1;
  if (y0 < 0) y0 = 0;
  if (y1 >= SCR_H) y1 = SCR_H - 1;

  float eyeX = px + dir * 0.60f * L;
  float eyeY = py - 0.10f * Hb;
  float eyeR = fmaxf(1.15f, Hb * 0.17f);
  float eyeR2 = eyeR * eyeR;
  float eyeIn2 = eyeR2 * 0.4356f;
  float eyeSpec2 = eyeR2 * 0.0576f;
  float eyeSpecX = eyeX - eyeR * 0.30f;
  float eyeSpecY = eyeY - eyeR * 0.32f;

  /* 尾鳍旋转参数：把像素坐标转到随 wag 摆动的尾鳍坐标系 */
  float th = wag * 0.55f;
  float cs = cosf(th), sn = sinf(th);
  float tailMaxR2 = tailMaxR * tailMaxR;
  float invTailR = 1.0f / (tailMaxR + 1e-3f);
  float invTwoTailR = 1.0f / (2.0f * tailMaxR + 1e-3f);

  /* 胸鳍固定参数（每条鱼只算一次） */
  float pca = cosf(flap * 0.6f), psa = sinf(flap * 0.6f);
  float pInvX = 1.0f / (L * 0.40f + 0.01f);
  float pInvY = 1.0f / (Hb * 0.34f + 0.01f);
  float pCx = 0.20f * L, pCy = 0.20f * Hb;

  float rootBack = 0.86f * L;

  for (int x = x0; x <= x1; x++) {
    float fx = (float)x;
    float dx = (fx - px) * dir;
    float u = dx * invL;
    float prof = (u > -1.0f && u < 1.0f) ? sqrtf(1.0f - u * u) : -1.0f;
    float profHb = prof * Hb;
    float edgeTopY = py - profHb;
    float edgeBotY = py + profHb;
    float b = -rootBack - dx;           // 距尾根的后向距离

    /* ---- 按列预计算鳍形状 / 纹理常数 ---- */
    float dorsH = 0.0f, analH = 0.0f;
    if (prof > 0.0f) {
      if (fd.dorsal > 0.01f && u > -0.42f && u < 0.42f) {
        float ub = (u + 0.42f) / 0.84f;
        dorsH = L * fd.dorsal * sqrtf(fmaxf(sinf(ub * 3.14159265f), 0.0f));
      }
      if (fd.anal > 0.01f && u > -0.48f && u < 0.24f) {
        float ub = (u + 0.48f) / 0.72f;
        analH = L * fd.anal * sqrtf(fmaxf(sinf(ub * 3.14159265f), 0.0f));
      }
    }
    float rayU = 0.88f + 0.12f * tri(u * 7.32f);
    float rayUa = 0.86f + 0.14f * tri(u * 6.37f);
    float scaleU = tri(u * 2.387f);

    bool tailCol = (b > -tailMaxR * 0.75f - 3.0f) && (b < tailMaxR + 3.0f);

    /* 按列裁剪 y 范围，避免在空白区域空转 */
    int cy0 = y1 + 1, cy1 = y0 - 1;
    if (prof > 0.0f) {
      int t0 = (int)floorf(py - profHb - 2.0f); if (t0 < cy0) cy0 = t0;
      int t1 = (int)ceilf(py + profHb + 2.0f); if (t1 > cy1) cy1 = t1;
    }
    if (dorsH > 0.05f) {
      int t0 = (int)floorf(edgeTopY - dorsH - 2.0f); if (t0 < cy0) cy0 = t0;
    }
    if (analH > 0.05f) {
      int t1 = (int)ceilf(edgeBotY + analH + 2.0f); if (t1 > cy1) cy1 = t1;
    }
    if (tailCol) {
      int t0 = (int)floorf(py - tailMaxR - 2.0f); if (t0 < cy0) cy0 = t0;
      int t1 = (int)ceilf(py + tailMaxR + 2.0f); if (t1 > cy1) cy1 = t1;
    }
    if (cy0 < y0) cy0 = y0;
    if (cy1 > y1) cy1 = y1;

    for (int y = cy0; y <= cy1; y++) {
      float dy = (float)y - py;

      /* ---------- 身体 ---------- */
      if (prof > 0.0f) {
        float bodyHalf = profHb + 0.6f;
        if (dy > -bodyHalf && dy < bodyHalf) {
          float v = dy * invHb;
          float edge = profHb - fabsf(dy);
          float aa = clampf(edge * 0.9f + 0.6f, 0.0f, 1.0f);
          float cr = fd.br, cg = fd.bg, cb = fd.bb;

          if (fd.pattern == 1) {
            float m = fminf(fminf(fabsf(u - 0.46f), fabsf(u + 0.06f)), fabsf(u + 0.66f));
            if (m < 0.075f) { cr = 250; cg = 244; cb = 232; }
            else if (m < 0.11f) { cr = 24; cg = 20; cb = 18; }
          } else if (fd.pattern == 2) {
            float ex = (u + 0.02f) / 0.56f;
            float ey = (v + 0.16f) / 0.46f;
            if (ex * ex + ey * ey < 1.0f && u < 0.30f) { cr = 14; cg = 18; cb = 34; }
            float yk = clampf((-u - 0.42f) * 2.0f, 0.0f, 1.0f);
            cr += (255.0f - cr) * yk;
            cg += (208.0f - cg) * yk;
            cb += (60.0f - cb) * yk;
          } else if (fd.pattern == 3) {
            float m = fminf(fminf(fabsf(u - 0.35f), fabsf(u + 0.01f)), fabsf(u + 0.45f));
            if (m < 0.095f) { cr = 66; cg = 42; cb = 24; }
            else if (m < 0.14f) { cr = 160; cg = 116; cb = 52; }
            if (u > 0.66f) { cr = 255; cg = 172; cb = 64; }
          } else if (fd.pattern == 4) {
            if (v > -0.32f && v < 0.08f && u > -0.22f && u < 0.82f) { cr = 70; cg = 238; cb = 246; }
            if (u < -0.12f && v > 0.04f) { cr = 240; cg = 42; cb = 54; }
            if (v < -0.48f) { cr *= 0.60f; cg *= 0.68f; cb *= 0.78f; }
          } else if (fd.pattern == 5) {
            float sc = scaleU * tri(v * 1.432f);
            cr *= 0.92f + 0.10f * sc;
            cg *= 0.92f + 0.10f * sc;
            cb *= 0.92f + 0.08f * sc;
            if (v < -0.42f) { cr *= 0.92f; cg *= 0.80f; cb *= 0.68f; }
          }

          /* 体积明暗 + 背部高光 */
          float lum = 0.66f + 0.30f * (-v) + 0.10f * prof;
          float sq = 1.05f - fabsf(v + 0.46f) * 2.1f;
          float spec = (sq > 0.0f) ? (sq * sq) : 0.0f;
          cr = cr * lum + 150.0f * spec;
          cg = cg * lum + 150.0f * spec;
          cb = cb * lum + 150.0f * spec;
          if (v > 0.25f) {
            float bk = clampf((v - 0.25f) / 0.75f, 0.0f, 1.0f) * 0.30f;
            cr += (250.0f - cr) * bk;
            cg += (246.0f - cg) * bk;
            cb += (236.0f - cb) * bk;
          }

          /* 胸鳍叠在体侧，随 flap 扇动（小霓虹灯鱼太小，跳过） */
          if (L > 7.0f) {
            float pdx = dx - pCx, pdy = dy - pCy;
            float pex = (pdx * pca - pdy * psa) * pInvX;
            float pey = (pdx * psa + pdy * pca) * pInvY;
            float pd2 = pex * pex + pey * pey;
            if (pd2 < 1.0f) {
              float pk = clampf((1.0f - pd2) * 2.0f, 0.0f, 1.0f) * 0.45f;
              cr = cr * (1.0f - pk) + fd.fr * 1.05f * pk;
              cg = cg * (1.0f - pk) + fd.fg * 1.05f * pk;
              cb = cb * (1.0f - pk) + fd.fb * 1.05f * pk;
            }
          }

          /* 眼睛（平方距离判断，免开方） */
          {
            float ex2 = fx - eyeX, ey2 = (float)y - eyeY;
            float e2 = ex2 * ex2 + ey2 * ey2;
            if (e2 < eyeR2) {
              if (e2 > eyeIn2) { cr = 246; cg = 242; cb = 230; }
              else { cr = 8; cg = 10; cb = 14; }
              float hx = fx - eyeSpecX, hy = (float)y - eyeSpecY;
              if (hx * hx + hy * hy < eyeSpec2) { cr = 255; cg = 255; cb = 255; }
            }
          }
          blendPxA(x, y, rgb565((int)cr, (int)cg, (int)cb), (uint8_t)(aa * 255.0f));
          continue;
        }
      }

      /* ---------- 尾鳍：旋转扇形，无 atan2 ---------- */
      if (tailCol) {
        float bb = b < 0.0f ? 0.0f : b;
        float br = bb * cs + dy * sn;
        float yr = -bb * sn + dy * cs;
        if (br > 0.0f) {
          float r2 = br * br + yr * yr;
          float eR2 = tailMaxR2 - r2;
          if (eR2 > 0.0f) {
            float ey = br * 0.78f - fabsf(yr);
            if (ey > 0.0f) {
              float s = sqrtf(r2) * invTailR;
              float eR = eR2 * invTwoTailR;
              float aaT = clampf(fminf(ey * 0.75f, eR) * 0.9f, 0.0f, 1.0f);
              float alpha = aaT * (0.72f - 0.24f * s);
              if (alpha > 0.012f) {
                float ray = 0.88f + 0.12f * tri(yr * 0.14f);
                float k = (0.70f + 0.38f * s) * ray;
                /* 鳍尖黑边（小丑鱼特征） */
                if (s > 0.80f) k *= (1.0f - (s - 0.80f) * 3.2f);
                blendPxA(x, y, rgb565((int)(fd.fr * k), (int)(fd.fg * k), (int)(fd.fb * k)),
                         (uint8_t)(alpha * 255.0f));
                continue;
              }
            }
          }
        }
      }

      /* ---------- 背鳍 / 臀鳍 ---------- */
      if (dorsH > 0.05f && dy < edgeTopY) {
        float e = edgeTopY - dy;
        if (e < dorsH) {
          float aaD = clampf(fminf(e, dorsH - e) * 1.1f, 0.0f, 1.0f);
          float tt = e / (dorsH + 1e-3f);
          float alpha = aaD * (0.62f - 0.28f * tt);
          float k = (0.78f + 0.30f * tt) * rayU;
          if (tt > 0.76f) k *= (1.0f - (tt - 0.76f) * 3.6f);
          blendPxA(x, y, rgb565((int)(fd.fr * k), (int)(fd.fg * k), (int)(fd.fb * k)),
                   (uint8_t)(alpha * 255.0f));
          continue;
        }
      }
      if (analH > 0.05f && dy > edgeBotY) {
        float e = dy - edgeBotY;
        if (e < analH) {
          float aaD = clampf(fminf(e, analH - e) * 1.1f, 0.0f, 1.0f);
          float tt = e / (analH + 1e-3f);
          float alpha = aaD * (0.58f - 0.26f * tt);
          float k = (0.76f + 0.30f * tt) * rayUa;
          if (tt > 0.78f) k *= (1.0f - (tt - 0.78f) * 3.6f);
          blendPxA(x, y, rgb565((int)(fd.fr * k), (int)(fd.fg * k), (int)(fd.fb * k)),
                   (uint8_t)(alpha * 255.0f));
          continue;
        }
      }
    }
  }
}

/* ================= 海龟 ================= */

struct Turtle {
  float x, y;      /* 屏幕比例坐标 */
  float dir;       /* 1 朝右, -1 朝左 */
  float phase;
  float vx;
};
static Turtle turtle;

static void initTurtle() {
  turtle.x = 0.62f;
  turtle.y = 0.42f;
  turtle.dir = -1.0f;
  turtle.phase = 0.0f;
  turtle.vx = -0.050f;
}

static void updateTurtle(float t, float dt) {
  turtle.phase += dt * 2.3f;
  turtle.x += turtle.vx * dt;
  if (turtle.x < 0.13f) { turtle.x = 0.13f; turtle.vx = fabsf(turtle.vx); }
  if (turtle.x > 0.87f) { turtle.x = 0.87f; turtle.vx = -fabsf(turtle.vx); }
  turtle.dir = (turtle.vx >= 0) ? 1.0f : -1.0f;
  turtle.y = 0.46f + sinf(t * 0.52f) * 0.075f + sinf(t * 0.29f + 1.3f) * 0.035f;
}

/* 填充软边椭圆（海龟的鳍、头、水母的生殖腺用） */
static void fillEllipse(float cx, float cy, float rx, float ry, uint16_t c, uint8_t a) {
  if (rx < 0.4f || ry < 0.4f) return;
  int x0 = (int)floorf(cx - rx), x1 = (int)ceilf(cx + rx);
  int y0 = (int)floorf(cy - ry), y1 = (int)ceilf(cy + ry);
  if (x0 < 0) x0 = 0;
  if (x1 >= SCR_W) x1 = SCR_W - 1;
  if (y0 < 0) y0 = 0;
  if (y1 >= SCR_H) y1 = SCR_H - 1;
  float irx = 1.0f / rx, iry = 1.0f / ry;
  for (int y = y0; y <= y1; y++) {
    float dy = ((float)y - cy) * iry;
    float dy2 = dy * dy;
    for (int x = x0; x <= x1; x++) {
      float dx = ((float)x - cx) * irx;
      float r2 = dx * dx + dy2;
      if (r2 > 1.0f) continue;
      uint8_t aa = a;
      if (r2 > 0.82f) {
        float e = 1.0f - (r2 - 0.82f) / 0.18f;
        if (e < 0.0f) e = 0.0f;
        aa = (uint8_t)((float)a * e);
      }
      if (aa > 0) blendPxA(x, y, c, aa);
    }
  }
}

static void drawTurtle(const Turtle &tg, float t) {
  float cx = tg.x * SCR_W;
  float cy = tg.y * SCR_H;
  float d = tg.dir;
  float swim = sinf(tg.phase * 2.2f);         /* 前鳍划水 */
  float swim2 = sinf(tg.phase * 2.2f + 1.1f); /* 后鳍 */

  uint16_t colFinD = rgb565(60, 92, 58);
  uint16_t colFin  = rgb565(88, 124, 80);
  uint16_t colSkin = rgb565(102, 134, 88);
  uint16_t colHi   = rgb565(146, 172, 112);

  /* --- 远侧鳍（先画，垫在后面） --- */
  fillEllipse(cx - d * 22.0f, cy + 8.0f + swim2 * 3.0f, 12.0f, 4.8f, colFinD, 240);
  fillEllipse(cx + d * 12.0f, cy + 9.0f + swim * 4.0f, 10.0f, 4.6f, colFinD, 240);

  /* --- 龟壳 --- */
  {
    const float A = 30.0f, B = 20.0f;
    int x0 = (int)(cx - A), x1 = (int)(cx + A);
    int y0 = (int)(cy - B), y1 = (int)(cy + B);
    if (x0 < 0) x0 = 0;
    if (x1 >= SCR_W) x1 = SCR_W - 1;
    if (y0 < 0) y0 = 0;
    if (y1 >= SCR_H) y1 = SCR_H - 1;
    float ia = 1.0f / A, ib = 1.0f / B;
    for (int y = y0; y <= y1; y++) {
      float ey = ((float)y - cy) * ib;
      for (int x = x0; x <= x1; x++) {
        float ex = ((float)x - cx) * ia;
        float r2 = ex * ex + ey * ey;
        if (r2 > 1.0f) continue;

        /* 底色：上亮下暗 */
        float sh = 1.0f - ey * 0.26f;
        float r = 58.0f * sh, g = 102.0f * sh, b = 62.0f * sh;

        /* 斜向甲片条带 */
        int band = (int)(ex * 2.3f + ey * 1.6f + 6.0f);
        if (band & 1) { r *= 0.74f; g *= 0.78f; b *= 0.74f; }

        /* 背甲中央深色脊线 */
        if (ey > -0.16f && ey < 0.02f && ex > -0.85f && ex < 0.85f) {
          r *= 0.80f; g *= 0.80f; b *= 0.80f;
        }

        /* 腹甲浅黄（下缘） */
        if (ey > 0.44f && r2 < 0.80f) {
          float q = (ey - 0.44f) / 0.56f;
          if (q > 1.0f) q = 1.0f;
          r += (208.0f - r) * q * 0.60f;
          g += (186.0f - g) * q * 0.60f;
          b += (116.0f - b) * q * 0.60f;
        }

        /* 顶部高光 */
        float hx = ex + 0.28f, hy = ey + 0.46f;
        float h2 = hx * hx + hy * hy;
        if (h2 < 0.10f) {
          float q = 1.0f - h2 / 0.10f;
          r += 80.0f * q; g += 76.0f * q; b += 46.0f * q;
        }

        /* 边缘压暗 */
        if (r2 > 0.80f) {
          float e = (r2 - 0.80f) / 0.20f;
          float k = 1.0f - 0.58f * e;
          r *= k; g *= k; b *= k;
        }
        blendPxA(x, y, rgb565((int)r, (int)g, (int)b), 255);
      }
    }
  }

  /* --- 脖子 + 头 --- */
  fillEllipse(cx + d * 30.0f, cy - 1.0f, 8.0f, 7.0f, colSkin, 255);
  fillEllipse(cx + d * 39.0f, cy - 6.0f, 9.0f, 8.0f, colSkin, 255);
  fillEllipse(cx + d * 37.0f, cy - 9.5f, 4.5f, 3.0f, colHi, 150);

  /* 眼睛 */
  fillEllipse(cx + d * 42.5f, cy - 7.5f, 2.0f, 2.0f, rgb565(10, 12, 10), 255);
  fillEllipse(cx + d * 43.2f, cy - 8.3f, 0.75f, 0.75f, rgb565(240, 248, 240), 230);

  /* --- 近侧大前鳍（最后画，盖住壳的前下角） --- */
  fillEllipse(cx + d * 10.0f, cy + 12.0f + swim * 5.0f, 16.0f, 6.2f, colFin, 250);
  fillEllipse(cx + d * 21.0f, cy + 15.5f + swim * 8.0f, 9.0f, 4.2f, colFin, 250);
  fillEllipse(cx + d * 12.0f, cy + 10.5f + swim * 5.0f, 9.0f, 2.6f, colHi, 70);

  /* --- 近侧后鳍 --- */
  fillEllipse(cx - d * 24.0f, cy + 10.0f + swim2 * 3.0f, 10.0f, 4.4f, colFin, 250);
}

/* ================= 水母 ================= */

struct Jelly {
  float x, y, phase, size;
  int r, g, b;
};
#define JELLY_N 3
static Jelly jellies[JELLY_N];

static void initJellies() {
  jellies[0].x = 0.20f; jellies[0].y = 0.42f; jellies[0].size = 1.00f;
  jellies[0].r = 238; jellies[0].g = 128; jellies[0].b = 220; jellies[0].phase = 0.0f;
  jellies[1].x = 0.72f; jellies[1].y = 0.58f; jellies[1].size = 0.86f;
  jellies[1].r = 112; jellies[1].g = 212; jellies[1].b = 255; jellies[1].phase = 2.1f;
  jellies[2].x = 0.46f; jellies[2].y = 0.74f; jellies[2].size = 0.72f;
  jellies[2].r = 186; jellies[2].g = 156; jellies[2].b = 255; jellies[2].phase = 4.0f;
}

static void updateJellies(float t, float dt) {
  for (int i = 0; i < JELLY_N; i++) {
    Jelly &j = jellies[i];
    j.phase += dt * (1.50f + (float)i * 0.16f);
    float pulse = sinf(j.phase);
    if (pulse < 0.0f) pulse = 0.0f;
    /* 伞盖收缩时向上蹿一下，舒张时慢慢下沉/漂浮 */
    j.y -= dt * (0.030f + 0.115f * pulse);
    j.x += dt * sinf(t * 0.42f + (float)i * 2.3f) * 0.026f;
    if (j.x < 0.10f) j.x = 0.10f;
    if (j.x > 0.90f) j.x = 0.90f;
    if (j.y < -0.18f) {
      j.y = 1.22f + rnd01() * 0.10f;
      j.x = 0.14f + rnd01() * 0.72f;
      j.phase = rnd01() * 6.28f;
    }
  }
}

static void drawJelly(const Jelly &j, int idx, float t) {
  float R = 15.0f * j.size;
  float pulse = sinf(j.phase);
  float contract = pulse > 0.0f ? pulse : 0.0f;
  float rx = R * (1.08f - 0.20f * contract);
  float ry = R * (0.82f + 0.20f * contract);
  float cx = j.x * SCR_W + sinf(t * 1.1f + (float)idx * 2.0f) * 1.5f;
  float cy = j.y * SCR_H;

  uint16_t cBody  = rgb565(j.r, j.g, j.b);
  uint16_t cLight = rgb565(j.r / 2 + 132, j.g / 2 + 132, j.b / 2 + 132);

  /* --- 触须（垂下，随风摆动） --- */
  const int nT = 5;
  for (int k = 0; k < nT; k++) {
    float fx = ((float)k - (float)(nT - 1) * 0.5f) / ((float)(nT - 1) * 0.5f);
    float bx = cx + fx * rx * 0.62f;
    float len = R * (1.50f + 0.55f * (0.5f + 0.5f * sinf((float)k * 1.7f + (float)idx)));
    int steps = (int)len;
    for (int s = 0; s <= steps; s++) {
      float u = (float)s / len;
      float yy = cy + ry * 0.10f + (float)s;
      float xx = bx + sinf((float)s * 0.17f + t * 2.8f + (float)k * 1.4f + (float)idx) * (2.0f + (float)s * 0.26f);
      uint8_t a = (uint8_t)((1.0f - u) * (1.0f - u) * 195.0f + 16.0f);
      blendPxA((int)xx, (int)yy, cLight, a);
      blendPxA((int)xx + 1, (int)yy, cBody, (uint8_t)(a * 0.55f));
    }
  }

  /* --- 中间两条口腕（更粗、更亮） --- */
  for (int k = 0; k < 2; k++) {
    float bx = cx + ((k == 0) ? -0.22f : 0.22f) * rx;
    float len = R * 1.15f;
    int steps = (int)len;
    for (int s = 0; s <= steps; s++) {
      float u = (float)s / len;
      float yy = cy + ry * 0.12f + (float)s;
      float xx = bx + sinf((float)s * 0.22f + t * 2.2f + (float)k * 2.0f + (float)idx) * (1.5f + (float)s * 0.12f);
      uint8_t a = (uint8_t)((1.0f - u) * 150.0f + 30.0f);
      blendPxA((int)xx - 1, (int)yy, cLight, a);
      blendPxA((int)xx,     (int)yy, cLight, a);
      blendPxA((int)xx + 1, (int)yy, cBody, (uint8_t)(a * 0.7f));
    }
  }

  /* --- 伞盖（半透明发光） --- */
  int x0 = (int)(cx - rx - 1), x1 = (int)(cx + rx + 1);
  if (x0 < 0) x0 = 0;
  if (x1 >= SCR_W) x1 = SCR_W - 1;
  float irx = 1.0f / rx, iry = 1.0f / ry;
  for (int x = x0; x <= x1; x++) {
    float ex = ((float)x - cx) * irx;
    float ex2 = ex * ex;
    if (ex2 > 1.0f) continue;
    float eyTop = -sqrtf(1.0f - ex2);
    float edgeY = 0.08f + 0.10f * sinf((float)x * 0.42f + t * 3.2f + (float)idx * 1.7f);
    int ya = (int)ceilf(cy + eyTop * ry);
    int yb = (int)floorf(cy + edgeY * ry);
    if (ya < 0) ya = 0;
    if (yb >= SCR_H) yb = SCR_H - 1;
    for (int y = ya; y <= yb; y++) {
      float ey = ((float)y - cy) * iry;
      float r2 = ex2 + ey * ey;
      if (r2 > 1.0f) continue;

      float rim = (r2 > 0.70f) ? 1.0f : 0.50f;
      float glow = rim * 0.72f - ey * 0.30f + 0.22f;
      if (glow > 1.0f) glow = 1.0f;
      if (glow < 0.0f) glow = 0.0f;
      int r = j.r + (int)(44.0f * glow);
      int g = j.g + (int)(44.0f * glow);
      int b = j.b + (int)(44.0f * glow);
      uint8_t a = (uint8_t)(110.0f + 140.0f * glow);
      blendPxA(x, y, rgb565(r, g, b), a);

      /* 左上高光条 */
      if (ey < -0.25f && ex > -0.64f && ex < -0.22f && r2 < 0.86f) {
        blendPxA(x, y, rgb565(255, 250, 255), 120);
      }
    }
  }

  /* --- 伞盖内三个发光生殖腺 --- */
  fillEllipse(cx - rx * 0.26f, cy - ry * 0.22f, rx * 0.16f, ry * 0.20f, cLight, 96);
  fillEllipse(cx,              cy - ry * 0.30f, rx * 0.16f, ry * 0.20f, cLight, 96);
  fillEllipse(cx + rx * 0.26f, cy - ry * 0.22f, rx * 0.16f, ry * 0.20f, cLight, 96);
}

/* ================= 玻璃反光 ================= */

static void drawGlass(float t) {
  for (int y = 0; y < SCR_H; y++) {
    float fade = 1.0f - (float)y / (SCR_H * 1.15f);
    float c1 = 24.0f + (float)y * 0.42f + sinf((float)y * 0.02f + t * 0.4f) * 3.0f;
    int xa = (int)(c1 - 17.0f);
    if (xa < 0) xa = 0;
    int xb = (int)(c1 + 17.0f);
    if (xb >= SCR_W) xb = SCR_W - 1;
    float q = ((float)xa - c1) / 17.0f;
    float qs = 3.0f / 17.0f;
    float fb = fade * 2.8f;
    for (int x = xa; x <= xb; x += 3, q += qs) {
      float f = 1.0f - fabsf(q);
      if (f <= 0.0f) continue;
      f = f * f * fb;
      addLight(x, y, (int)(8.0f * f), (int)(13.0f * f), (int)(14.0f * f));
    }
    float c2 = 58.0f + (float)y * 0.42f;
    int x2a = (int)(c2 - 5.0f), x2b = (int)(c2 + 5.0f);
    for (int x = x2a; x <= x2b; x++) {
      if ((unsigned)x >= SCR_W) continue;
      float f = 1.0f - fabsf((float)x - c2) / 5.0f;
      if (f <= 0.0f) continue;
      f = f * f * fade;
      addLight(x, y, (int)(22.0f * f), (int)(34.0f * f), (int)(36.0f * f));
    }
  }
}

/* ================= 每帧渲染 ================= */

static void updateWorld(float t, float dt) {
  updateTurtle(t, dt);
  updateJellies(t, dt);
  updateFish(t, dt);
  updateBubbles(dt);
}

static uint32_t prof[10];
#define PROF_MARK(k) { uint32_t _n = micros(); prof[k] += _n - _pt; _pt = _n; }

static void renderFrame(float t) {
  uint32_t _pt = micros();
  memcpy(fb, bg, (size_t)SCR_W * SCR_H * 2);
  PROF_MARK(0)

  drawSurface(t);
  PROF_MARK(1)
  drawGodRays(t);
  PROF_MARK(2)
  drawCaustics(t);
  drawPlankton(t);
  PROF_MARK(3)

  for (int i = 0; i < BLADE_N; i++) {
    if (!blade[i].front) drawBlade(blade[i], t);
  }
  PROF_MARK(4)

  drawBubbles(t);
  PROF_MARK(5)

  drawTurtle(turtle, t);
  for (int i = 0; i < JELLY_N; i++) drawJelly(jellies[i], i, t);
  for (int i = 0; i < FISH_N; i++) drawFish(fishes[i], t);
  PROF_MARK(6)

  for (int i = 0; i < BLADE_N; i++) {
    if (blade[i].front) drawBlade(blade[i], t);
  }
  PROF_MARK(7)

  drawGlass(t);
  PROF_MARK(8)
}

/* ================= 屏幕自救 & 心跳 ================= */

/*
 * 面板跑飞/被噪声带进休眠时，画面会定格在最后一帧（MCU 还在正常出帧）。
 * 这里每秒重发一次「退出休眠 + 显示开 + 反色 + 扫描方向」，面板正常时这些都是空操作，
 * 不会闪屏；一旦面板真的睡过去了，下一秒就会被叫醒并立刻补上新画面。
 */
static uint32_t wakeT = 0, dispT = 0, hardT = 0;

static void panelSelfHeal(unsigned long now) {
  /* 兜底：每 15 秒给面板一次硬复位 + 快速重初始化，卡死也不超过 15 秒就活过来。
     不走库的 init()（里面有两个 120~150ms 的长延时），黑色时间压到 ~150ms。 */
  if (now - hardT >= 15000UL) {
    hardT = (uint32_t)now;
    digitalWrite(PIN_RST, LOW);
    delay(6);
    digitalWrite(PIN_RST, HIGH);
    delay(20);
    tft.sendCommand(0x11);                 /* SLPOUT 退出休眠 */
    delay(110);
    tft.sendCommand(0x3A, (const uint8_t *)"\x55", 1);  /* COLMOD 16bit */
    tft.sendCommand(0x21);                 /* INVON  反色（IPS 面板必须） */
    tft.sendCommand(0x13);                 /* NORON  正常显示模式 */
    tft.sendCommand(0x34);                 /* PTLOFF 关闭部分显示 */
    tft.setRotation(3);                    /* MADCTL 扫描方向 */
    tft.sendCommand(0x29);                 /* DISPON */
    wakeT = (uint32_t)now;
    dispT = 0;
    return;
  }

  /* 平常：每 1 秒重发「退出休眠 + 反色 + 16位色 + 正常模式 + 显示开 + 扫描方向」。
     面板正常时这些都是空操作，不会闪屏；一旦被噪声带进休眠/部分显示等状态，
     下一秒就会被拉回来并立刻补上新画面。 */
  if (now - wakeT >= 1000UL) {
    wakeT = (uint32_t)now;
    tft.sendCommand(0x11);                 /* SLPOUT */
    tft.sendCommand(0x21);                 /* INVON */
    tft.sendCommand(0x3A, (const uint8_t *)"\x55", 1);  /* COLMOD 16bit */
    tft.sendCommand(0x13);                 /* NORON */
    tft.sendCommand(0x34);                 /* PTLOFF */
    tft.setRotation(3);                    /* 重写 MADCTL，纠正被写乱的扫描方向 */
    dispT = (uint32_t)now;                 /* 150ms 后再发 DISPON */
  }
  if (dispT && (uint32_t)now - dispT >= 150) {
    dispT = 0;
    tft.sendCommand(0x29);                 /* DISPON */
  }
}

/* 板载 RGB 保持熄灭（上电时清一次即可，之后不再刷新） */

/* ================= setup / loop ================= */

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println();
  Serial.println("3D fishtank booting...");

  SPI.begin(PIN_SCK, PIN_MISO, PIN_MOSI, PIN_CS);
  /* 面板原生是 240x320 竖装；先按原生尺寸初始化，再由 setRotation(1) 变成 320x240 逻辑横屏 */
  tft.init(240, 320, SPI_MODE0);
  tft.setSPISpeed(20000000);   // 40MHz 在面包板杜邦线上仍会丢帧/画面定格，降到 20MHz 保稳
  tft.setRotation(3);   // 横屏（1 和 3 相差 180°，上下反了就用 3）
  tft.fillScreen(ST77XX_BLACK);
  hardT = millis();
  wakeT = hardT;

  rgb.begin();
  rgb.clear();
  rgb.show();

  size_t bytes = (size_t)SCR_W * SCR_H * 2;
  bg = (uint16_t *)ps_malloc(bytes);
  if (!bg) bg = (uint16_t *)heap_caps_malloc(bytes, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  Serial.printf("fb=%p bg=%p\n", (void *)fb, (void *)bg);
  if (!bg) {
    Serial.println("background buffer alloc failed!");
    while (true) delay(1000);
  }

  uint32_t t0 = millis();
  buildBg();
  initFish();
  initTurtle();
  initJellies();
  initPlants();
  initBubbles();
  initPlankton();
  Serial.printf("bg built in %lu ms\n", (unsigned long)(millis() - t0));
}

void loop() {
  static uint32_t lastMs = 0;
  static uint32_t fpsT = 0;
  static uint32_t fcnt = 0;
  static uint32_t accUpd = 0, accRen = 0, accPush = 0;
  static uint32_t totalFrames = 0;

  uint32_t now = millis();
  float dt = (float)(now - lastMs) / 1000.0f;
  if (lastMs == 0 || dt > 0.12f || dt <= 0.0f) dt = 0.016f;
  lastMs = now;
  float t = (float)now * 0.001f;

  uint32_t t0 = micros();
  updateWorld(t, dt);
  uint32_t t1 = micros();
  renderFrame(t);
  uint32_t t2 = micros();

  tft.startWrite();
  tft.setAddrWindow(0, 0, SCR_W, SCR_H);
  tft.writePixels(fb, (uint32_t)SCR_W * SCR_H);
  tft.endWrite();
  uint32_t t3 = micros();

  /* 出帧之后再做：看门狗补唤醒 */
  panelSelfHeal(now);

  accUpd += t1 - t0;
  accRen += t2 - t1;
  accPush += t3 - t2;

  fcnt++;
  totalFrames++;
  if (fpsT == 0) fpsT = now;
  if (now - fpsT >= 3000) {
    float n = (float)fcnt;
    Serial.printf("fps=%.1f up=%lus frames=%lu upd=%.1f ren=%.1f push=%.1f ms\n",
                  n * 1000.0f / (float)(now - fpsT),
                  (unsigned long)(now / 1000), (unsigned long)totalFrames,
                  accUpd / 1000.0f / n, accRen / 1000.0f / n, accPush / 1000.0f / n);
    Serial.printf("  bg=%.1f surf=%.1f ray=%.1f cau=%.1f midp=%.1f bub=%.1f fish=%.1f frp=%.1f gls=%.1f\n",
                  prof[0] / 1000.0f / n, prof[1] / 1000.0f / n, prof[2] / 1000.0f / n,
                  prof[3] / 1000.0f / n, prof[4] / 1000.0f / n, prof[5] / 1000.0f / n,
                  prof[6] / 1000.0f / n, prof[7] / 1000.0f / n, prof[8] / 1000.0f / n);
    for (int i = 0; i < 10; i++) prof[i] = 0;
    fcnt = 0;
    accUpd = accRen = accPush = 0;
    fpsT = now;
  }
  yield();   /* 让出 CPU，避免饿死系统任务 */
}
