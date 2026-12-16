#pragma once

#include <atomic>
#include <functional>

#include <driver/spi_master.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>

#include "config.h"

// UC8159 / UC8179C 黑白快刷 5.83"（648x480）驱动，用于 A 座（FPC1，CS=GPIO39
// BUSY=GPIO40）。
//
// 与上一版最大的区别：不再把「只发 0x00 PSR + 0x50 + 0x04 PON」当成唯一答案。
// UC8159 的 OTP 里往往只有波形，PWR / TRES / TCON 这些是**空的或零值**，
// 结果就是 PON 有忙窗、DRF 也有忙窗（几十~几百 ms），但栅极 / 源极根本没
// 驱动电压出来，玻璃一动不动。本版把各家（佳显 T81、微雪 5.83 V2、pimoroni
// uc8159）都在用的完整序列补齐，并做成可运行时切换的 5 个变体。
//
// 帧格式：1bpp，行优先、MSB 在左，1 = 白、0 = 黑（与 InkSightClient 拉下来的
// BMP 帧一致）。下发前按 LabConfig 转换成面板要的格式：
//   bpp = 1  → 直接下发（81 B/行）
//   bpp = 4  → 每字节两个像素、4bit/像素（324 B/行，UC8159 原生彩色帧格式）
//   invert = 1 → 逐字节取反（面板若是「0 = 白」就开这个）
class Uc8179Display {
public:
    static constexpr int kWidth = FPC1_WIDTH;
    static constexpr int kHeight = FPC1_HEIGHT;
    static constexpr size_t kStride = (kWidth + 7) / 8;
    static constexpr size_t kFrameBytes = kStride * kHeight;
    // 4bpp：每个像素 4 bit，每字节两个像素
    static constexpr size_t kFrame4BppBytes = (kWidth / 2) * kHeight;

    // 面板实验台参数。全部可在运行时改（MCP self.epd.*），并写入 NVS 持久化。
    struct LabConfig {
        // variant = 消融序号（见 .cc 里的 kVariants 表）：
        // 0 OTP极简 / 1 PWR / 2 TRES / 3 TCON / 4 PWR+TRES
        // 5 PWR+TRES+TCON / 6 完整+PON前置 / 7 完整+TRES800 / 8 完整+低压12V
        // 9 完整+BTST / 10 完整+双平面 / 11 OTP+双平面
        int variant = 5;
        int bpp = 1;     // 1 / 4
        int invert = 0;  // 0 / 1
        int psr = 0x1F;  // 0x1F = BWOTP，0x3F = KW，0x0F = BWROTP，0x2F = KWR
    };

    explicit Uc8179Display(
        std::function<bool()> other_panel_busy = nullptr,
        gpio_num_t cs_pin = EPD_CS_PIN,
        gpio_num_t busy_pin = EPD_BUSY_PIN);
    ~Uc8179Display();

    bool Init();
    bool Available() const { return available_; }

    // 全刷一帧（阻塞到刷新完成）。frame 为 kFrameBytes 字节的 1bpp 帧。
    bool ShowFrame(const uint8_t* frame);

    void Sleep();
    void ForceAvailable() { available_ = true; }

    // ---- 实验台 ----
    void LoadLabConfig();
    void SaveLabConfig();
    LabConfig lab() const { return lab_; }
    void SetLabConfig(const LabConfig& cfg) { lab_ = cfg; }

    // 按住某种测试图刷一帧。pattern: 0 全黑 1 全白 2 四带 3 棋盘 4 边框
    bool ShowTestPattern(int pattern);

    // 跑完整消融矩阵（kVariants 全表，bpp=1），每帧停留 hold_ms。
    // 返回「忙窗 ≥200 ms」（= 波形真的在跑）的组合数。
    int LabSweep(int hold_ms);
    static int VariantCount();
    static const char* VariantName(int index);

    // 黑白交替连刷 seconds 秒，给万用表量 PREVGH / PREVGL 用。
    void LabHvProbe(int seconds);

    uint32_t last_busy_ms() const { return last_busy_ms_; }

    static bool IsRefreshing() { return refreshing_.load(); }

private:
    static constexpr size_t kDmaChunkBytes = 4096;

    spi_device_handle_t spi_ = nullptr;
    SemaphoreHandle_t mutex_ = nullptr;
    uint8_t* dma_buffer_ = nullptr;
    uint8_t* pattern_buf_ = nullptr;  // 1bpp 测试图
    uint8_t* payload_buf_ = nullptr;  // 转换后真正下发的负载

    std::function<bool()> other_panel_busy_;
    gpio_num_t cs_pin_ = EPD_CS_PIN;
    gpio_num_t busy_pin_ = EPD_BUSY_PIN;
    bool available_ = false;
    bool panel_awake_ = false;
    int busy_active_level_ = 0;
    uint8_t psr_ = 0x1F;
    uint32_t last_busy_ms_ = 0;
    LabConfig lab_;

    static std::atomic<bool> refreshing_;

    void WaitForOtherPanelIdle();
    void HardwareReset();
    bool WaitBusy(uint32_t timeout_ms);
    bool WaitBusyAssert(uint32_t timeout_ms);
    bool InitializePanel();
    bool ConfigureUc8159(uint8_t psr, int variant);
    bool RefreshUc8159(const uint8_t* frame);
    size_t BuildPayload(const uint8_t* frame);
    void FillPattern(int pattern);
    void SendCommandRaw(uint8_t command);
    void SendDataRaw(const uint8_t* data, size_t length);
    void SendCommandOnly(uint8_t command);
    void SendCommandWithByte(uint8_t command, uint8_t value);
    void SendCommandWithBuffer(uint8_t command, const uint8_t* data,
                               size_t length);
    void SendDataStream(const uint8_t* data, size_t length);
    void FillData(uint8_t value, size_t length);
    void SleepPanel();
};
