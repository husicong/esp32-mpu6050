/*
 * MPU6050 实时监听程序（加强版）—— 自己移动，自己看数据
 *
 * 接线（与 OLED 共用 I2C 总线）：
 *   MPU6050 VCC -> ESP32 3V3
 *   MPU6050 GND -> ESP32 GND
 *   MPU6050 SCL -> ESP32 GPIO9
 *   MPU6050 SDA -> ESP32 GPIO8
 *
 * 串口输出（约 33 次/秒），用 Arduino IDE 串口监视器（115200）看：
 *   ax  ay  az   : 三轴加速度，单位 g（1g ≈ 重力）
 *   gx  gy  gz   : 三轴角速度，单位 度/秒（转动速度）
 *   pitch roll   : 俯仰角 / 横滚角，单位 度（静态姿态角）
 *
 * 特点：
 *   1. 上电先自动校准 1 秒（请保持模块静止放平）
 *   2. 角速度已扣除零偏，静止时 gx/gy/gz 接近 0
 *   3. 加速度已做零偏校正
 */

#include <Wire.h>
#include <math.h>

#define PIN_SDA 8
#define PIN_SCL 9

#define MPU_ADDR 0x68

#define REG_PWR_MGMT_1  0x6B
#define REG_ACCEL_XOUT  0x3B
#define REG_GYRO_XOUT   0x43

#define GYRO_SENS 131.0f    /* 满量程 ±250°/s 时，1 LSB = 1/131 °/s */
#define ACCEL_SENS 16384.0f /* 满量程 ±2g 时，1 LSB = 1/16384 g */

float gx_bias = 0, gy_bias = 0, gz_bias = 0;
float ax_bias = 0, ay_bias = 0, az_bias = 0;

/* 从寄存器读 6 字节（大端合成 int16） */
void readMPU(uint8_t reg, int16_t *out)
{
    Wire.beginTransmission(MPU_ADDR);
    Wire.write(reg);
    Wire.endTransmission(false);
    Wire.requestFrom(MPU_ADDR, (uint8_t)6);
    if (Wire.available() >= 6)
    {
        out[0] = (int16_t)((Wire.read() << 8) | Wire.read());
        out[1] = (int16_t)((Wire.read() << 8) | Wire.read());
        out[2] = (int16_t)((Wire.read() << 8) | Wire.read());
    }
}

void setup(void)
{
    Serial.begin(115200);
    Wire.begin(PIN_SDA, PIN_SCL);
    Wire.setClock(400000);

    /* 唤醒 MPU6050（退出睡眠模式） */
    Wire.beginTransmission(MPU_ADDR);
    Wire.write(REG_PWR_MGMT_1);
    Wire.write(0x00);
    Wire.endTransmission();

    delay(100);

    /* ---- 上电自动校准：采 200 次求平均作为零偏 ---- */
    Serial.println("Calibrating... keep still !!!");
    int16_t raw[3];
    long gxs = 0, gys = 0, gzs = 0;
    long axs = 0, ays = 0, azs = 0;

    for (int i = 0; i < 200; i++)
    {
        readMPU(REG_GYRO_XOUT, raw);
        gxs += raw[0]; gys += raw[1]; gzs += raw[2];

        readMPU(REG_ACCEL_XOUT, raw);
        axs += raw[0]; ays += raw[1]; azs += raw[2];
        delay(5);
    }

    gx_bias = gxs / 200.0f;
    gy_bias = gys / 200.0f;
    gz_bias = gzs / 200.0f;
    ax_bias = axs / 200.0f;
    ay_bias = ays / 200.0f;
    az_bias = azs / 200.0f - ACCEL_SENS; /* Z 轴减掉 1g 重力 */

    Serial.println("Calibration done!");
    Serial.println("-----------------------------------------------");
    Serial.println(" ax    ay    az   |  gx    gy    gz  | pitch  roll");
    Serial.println("-----------------------------------------------");
}

void loop(void)
{
    int16_t raw[3];

    /* 读加速度 */
    readMPU(REG_ACCEL_XOUT, raw);
    float axg = (raw[0] - ax_bias) / ACCEL_SENS;
    float ayg = (raw[1] - ay_bias) / ACCEL_SENS;
    float azg = (raw[2] - az_bias) / ACCEL_SENS;

    /* 读角速度 */
    readMPU(REG_GYRO_XOUT, raw);
    float gx = (raw[0] - gx_bias) / GYRO_SENS;
    float gy = (raw[1] - gy_bias) / GYRO_SENS;
    float gz = (raw[2] - gz_bias) / GYRO_SENS;

    /* 用加速度算静态姿态角（俯仰 / 横滚） */
    float pitch = atan2(-axg, sqrt(ayg * ayg + azg * azg)) * 180.0f / PI;
    float roll  = atan2( ayg, azg) * 180.0f / PI;

    /* 格式化输出，便于阅读 */
    Serial.print(axg, 2); Serial.print(" ");
    Serial.print(ayg, 2); Serial.print(" ");
    Serial.print(azg, 2); Serial.print("  | ");

    Serial.print(gx, 1); Serial.print(" ");
    Serial.print(gy, 1); Serial.print(" ");
    Serial.print(gz, 1); Serial.print("  | ");

    Serial.print(pitch, 1); Serial.print("  ");
    Serial.println(roll, 1);

    delay(30);   /* 约 33Hz，3D 飞船需要流畅实时 */
}
