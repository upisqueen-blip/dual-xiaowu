#pragma once

#include <atomic>
#include <functional>

#include <driver/spi_master.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>

#include "config.h"

// SSD1683 / UC8176 三色（B/W/R）面板驱动，用于 CS9/BUSY12 座（原理图 FPC2）。
//
// 这台 S3 双屏板在这个座上有过两种三色屏：
//   1) UC8179 / GD7965 同族（0x10/0x13 双平面 + 0x12 DRF），见 uc8179_color_panel；
//   2) SSD1683 同族（0x24/0x26 双平面 + 0x22/0x20 主激活），即本文件。
// 两者电气兼容（共用 DIN/CLK/DC/RST，独立 CS/BUSY），但命令集完全不同：
// 用错协议时面板既不出图、BUSY 也可能一动不动，无法从日志区分。
//
// 帧约定（与后端 ConvertJpegToBwrPlanes 一致）：
//   bw  平面 1 = 白、0 = 黑     → 直接写 0x24（SSD1683 同样 1 = 白）
//   red 平面 1 = 红、0 = 非红   → 直接写 0x26（SSD1683 的 RED RAM 1 = 红）
// 注意与 UC8179 相反：UC8179 的 RED RAM 是 0 = 红，那边必须按位取反。
// 若实机红色与白色互易，把 config.h 的 EPD_S1683_RED_INVERT 置 1。
//
// 盲刷：本座面板在部分批次上复位/激活期间完全不驱动 BUSY（实测纯 RST 脉冲后
// BUSY 翻转 0 次）。因此本驱动把 BUSY 只当诊断信号——3 s 内没拉低也照常把命令
// 发完并等满固定时长，不因 BUSY 静默而放弃刷新。
class Ssd1683ColorPanel {
public:
    static constexpr int kWidth = FPC2_WIDTH;
    static constexpr int kHeight = FPC2_HEIGHT;
    static constexpr size_t kStride = (kWidth + 7) / 8;
    static constexpr size_t kPlaneBytes = kStride * kHeight;

    explicit Ssd1683ColorPanel(
        std::function<bool()> other_panel_busy = nullptr,
        gpio_num_t cs_pin = EPD_COLOR_CS_PIN,
        gpio_num_t busy_pin = EPD_COLOR_BUSY_PIN);
    ~Ssd1683ColorPanel();

    // 复位 + 初始化；面板不在座时 BUSY 不会翻转，但初始化仍返回 true
    // （命令已下发，是否成像由刷新结果判断）。
    bool Init();
    bool Available() const { return available_; }

    // 全刷一帧：bw 1=白/0=黑，red 1=红/0=非红，两平面各 kPlaneBytes 字节。
    // red 允许传 nullptr，按「无红」处理。
    bool ShowFrame(const uint8_t* bw, const uint8_t* red);

    // 自检图案：上黑、中红、下白三条横带。红白互易即说明极性配置反了。
    bool ShowTestPattern();

    void Sleep();
    void ForceAvailable() { available_ = true; }

    static bool IsRefreshing() { return refreshing_.load(); }

private:
    static constexpr size_t kDmaChunkBytes = 4096;

    spi_device_handle_t spi_ = nullptr;
    SemaphoreHandle_t mutex_ = nullptr;
    uint8_t* dma_buffer_ = nullptr;
    uint8_t* scratch_bw_ = nullptr;   // 自检图案用（PSRAM）
    uint8_t* scratch_red_ = nullptr;
    std::function<bool()> other_panel_busy_;
    gpio_num_t cs_pin_ = EPD_COLOR_CS_PIN;
    gpio_num_t busy_pin_ = EPD_COLOR_BUSY_PIN;
    bool available_ = false;
    bool panel_awake_ = false;
    // SSD1683 的 BUSY 低有效（忙=0、闲=1），写死不自适应：复位刚结束时面板正在
    // 自检，采样到的是忙电平，靠「采样取反」推断极性会把极性判反。
    int busy_active_level_ = 0;
    unsigned reset_epoch_ = 0;

    static std::atomic<bool> refreshing_;

    void WaitForOtherPanelIdle();
    void HardwareReset();
    bool WaitBusyIdle(uint32_t timeout_ms);
    bool WaitBusy(uint32_t timeout_ms);
    bool WaitBusyAssert(uint32_t timeout_ms);
    bool InitializePanel();
    bool SendPlanes(const uint8_t* bw, const uint8_t* red);
    void SendCommandRaw(uint8_t command);
    void SendDataRaw(const uint8_t* data, size_t length);
    void SendCommandOnly(uint8_t command);
    void SendCommandWithByte(uint8_t command, uint8_t value);
    void SendCommandWithBuffer(uint8_t command, const uint8_t* data,
                               size_t length);
    void SendDataStream(const uint8_t* data, size_t length);
    void SleepPanel();
};
