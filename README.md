# ESP32-S3 三轴姿态 → 深空穿越 3D 游戏

用一块 ESP32-S3 + MPU6050，把开发板当游戏手柄：**倾斜/翻动物理板子，浏览器里的 3D 深空飞碟就跟着动**。
纯前端 Three.js（本地 `three.min.js`，无需联网），Python 一个脚本做串口→本地 HTTP 桥。

> 外加一个彩蛋：同一块板子 + ST7789 屏的「赛博鱼缸」`firmware/esp32_fishtank/`。

---

## 目录结构

```
.
├── index.html              # 游戏页面（HUD / 菜单 / 说明）
├── game3d.js               # 游戏主引擎（Three.js 场景、物理、道具系统）
├── three.min.js            # Three.js r128 本地副本
├── server.py               # 串口 COM4 → http://localhost:8765/data + 静态文件服务
├── docs/
│   └── wiring.svg          # 接线示意图（GitHub 上直接看）
└── firmware/
    ├── esp32_mpu6050_monitor/   # 姿态数据固件（游戏必需）
    └── esp32_fishtank/          # 赛博鱼缸固件（ST7789 240x320）
```

## 硬件清单

| 器件 | 型号 / 说明 |
|---|---|
| 主控 | ESP32-S3 开发板 N16R8（16MB Flash + 8MB OPI PSRAM，CH343 串口桥） |
| 姿态传感器 | MPU6050（I2C 地址 0x68） |
| 小屏（可选） | 0.96" OLED SSD1306（I2C 地址 0x3C） |
| 彩屏（鱼缸用） | ST7789 240×320 SPI 8 针模块 |
| 面包板 + 杜邦线 | 若干 |

## 接线

![接线示意](docs/wiring.svg)

### 1. I2C 总线（MPU6050 与 OLED 共用）

| 模块引脚 | ESP32-S3 |
|---|---|
| MPU6050 VCC | 3V3 |
| MPU6050 GND | GND |
| MPU6050 SDA | GPIO8 |
| MPU6050 SCL | GPIO9 |
| OLED VCC | 3V3 |
| OLED GND | GND |
| OLED SDA | GPIO8 |
| OLED SCL | GPIO9 |

### 2. ST7789 彩屏（SPI，鱼缸用）

| 屏幕引脚 | ESP32-S3 | 说明 |
|---|---|---|
| VCC | 3V3 | **只能接 3.3V，别接 5V** |
| GND | GND | 共地 |
| SCL | GPIO12 | SPI SCK |
| SDA | GPIO11 | SPI MOSI |
| RES | GPIO21 | 复位 |
| DC | GPIO14 | 数据/命令 |
| CS | GPIO10 | 片选 |
| BLK | 3V3 | 背光常亮 |

### 3. 板载

| 器件 | 引脚 |
|---|---|
| WS2812 RGB | GPIO48（内置，无需接线） |

> 面包板接线注意：断电接线；TFT 的 `SCL/SDA` 线尽量短（≤8cm），旁边并一根 GND 抗干扰；`BLK` 接 3V3 即常亮。

## 运行

### 1) 给 ESP32 烧姿态固件

Arduino IDE 打开 `firmware/esp32_mpu6050_monitor/esp32_mpu6050_monitor.ino`，开发板选 ESP32S3 Dev Module，烧录配置：

```
Flash Size: 16MB
PSRAM: OPI PSRAM
Flash Mode: QIO
Partition Scheme: Default
USB-CDC On Boot: Default
```

上电后保持板子静置 1 秒自动校准，串口 115200 会以 ~33Hz 输出 `ax ay az / gx gy gz / pitch roll`。

### 2) 启动数据桥

```bash
pip install pyserial
python server.py
```

- 默认串口 `COM4`（在 `server.py` 顶部改 `SERIAL_PORT`）
- 起一个本地服务：静态文件 + `GET /data` 返回最新姿态 JSON
- 校验：浏览器访问 <http://localhost:8765/data> 应看到 `"ok": true`

### 3) 打开游戏

浏览器访问 <http://localhost:8765/>，点击开始即可。

## 操作

| 操作 | 说明 |
|---|---|
| 倾斜 / 翻动开发板 | 控制飞碟转向（板子先放平，按 `C` 校准零位） |
| `W A S D` / 方向键 | 键盘备用操控 |
| `C` | 校准当前姿态为零位 |
| `X` / `Y` | 反转 X / Y 轴 |
| `-` / `=` | 降低 / 提高灵敏度 |
| 空格 | 暂停 |
| `R` | 重开 |
| `M` | 静音 |
| `H` | 帮助 |

## 游戏内容

- 深空穿越大场景：两侧星球、星云、陨石带、彗星、空间站、2600+ 星点
- 敌人：红色无人机编队、飞碟、外星人、母舰
- 道具（碰到即生效，HUD 有状态条倒计时）：

| 道具 | 外观 | 效果 |
|---|---|---|
| 超速 | 青色菱形 | 6 秒加速，得分 ×2 |
| 护盾 | 蓝色多面体 | 护盾 +1（上限 5 格） |
| 减速 | 橙色尖刺 | 5 秒航速降到 55% |
| 缠缚 | 紫色多面体 + 双环 | 2.4 秒完全锁操控（紫色能量网 + 火花） |

## 串口数据格式

`server.py` 从 `esp32_mpu6050_monitor` 读取行，例如：

```
ax=-0.02 ay=0.01 az=1.00 | gx=0.4 gy=-0.2 gz=0.0 | pitch=1.2 roll=-0.8
```

`/data` 返回：

```json
{ "ok": true, "ax": 0.0, "ay": 0.0, "az": 1.0, "gx": 0.0, "gy": 0.0, "gz": 0.0, "pitch": 0.0, "roll": 0.0 }
```

## 鱼缸彩蛋（可选）

`firmware/esp32_fishtank/esp32_fishtank.ino`：320×240 横屏赛博鱼缸，海龟 + 3 只水母 + 1 条小丑鱼 + 34 根水草 + 气泡 + 光柱，全屏 RGB565 帧缓冲 + PSRAM 预渲染背景，约 9 fps。接线见上方 `ST7789 彩屏` 一节。

## License

MIT
