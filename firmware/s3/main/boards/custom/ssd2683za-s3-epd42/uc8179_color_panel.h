#pragma once

#include <atomic>
#include <functional>

#include <driver/spi_master.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>

#include "config.h"

// UC8179 / GD7965 三色（B/W/R）5.83" 648x480 面板驱动，用于 B 座（FPC2）。
//
// 与同座的 JD79665CA 四色屏电气兼容（24pin，共用 DIN/CLK/DC/RST，独立 CS/BUSY），
// 但上屏协议完全不同：
//   - 四色 JD79665 是 2bpp packed 单平面（0x10 一次写完）；
//   - 三色 UC8179 是两平面：0x10 写黑白、0x13 写红，两个平面各 kPlaneBytes。
//
// 帧约定（与后端 ConvertJpegToBwrPlanes 一致）：
//   bw  平面 1 = 白、0 = 黑；
//   red 平面 1 = 红、0 = 非红。
// 注意 UC8179 的 RED RAM 约定是 **0 = 红**，所以 0x13 这一路要按位取反后下发
// （GxEPD2 GxEPD2_583c_Z83 的 _transfer(~data) 同一约定）。漏了取反会得到
// 反色的红——本该红的整片变白、本该白的地方泛红。
//
// 时序：全刷约 23 s（GxEPD2 实测 22.1 s），远慢于四色 JD79665 的快刷；
// 这里给 60 s 超时，覆盖低温/低压下波形拉长。
class Uc8179ColorPanel {
public:
    static constexpr int kWidth = FPC2_WIDTH;
    static constexpr int kHeight = FPC2_HEIGHT;
    static constexpr size_t kStride = (kWidth + 7) / 8;
    static constexpr size_t kPlaneBytes = kStride * kHeight;

    explicit Uc8179ColorPanel(
        std::function<bool()> other_panel_busy = nullptr,
        gpio_num_t cs_pin = EPD_COLOR_CS_PIN,
        gpio_num_t busy_pin = EPD_COLOR_BUSY_PIN);
    ~Uc8179ColorPanel();

    // 复位 + 初始化 + PON 探测；面板不在座时 BUSY 不会翻转。
    bool Init();
    bool Available() const { return available_; }

    // 全刷一帧：bw 1=白/0=黑，red 1=红/0=非红，两平面各 kPlaneBytes 字节。
    // red 允许传 nullptr，按"无红"处理。
    bool ShowFrame(const uint8_t* bw, const uint8_t* red);

    // 自检图案：上黑、中红、下白三条横带。用于点亮验证，不依赖后端。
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
    // 连续「DRF 后没有忙窗」的次数。连 2 次就判定这块面板没在座（或没供电），
    // 之后刷新只发命令不再等满超时——否则每次双屏刷新都要白等二十多秒，
    // 会把整机刷新节拍拖垮。插好屏后重新上电即清零。
    int failure_streak_ = 0;
    // UC8179 的 BUSY 低有效（忙=0、闲=1），写死不自适应：复位刚结束时模组正在
    // 自检，采样到的是忙电平，靠"采样取反"推断极性会把极性判反。
    int busy_active_level_ = 0;

    static std::atomic<bool> refreshing_;

    void WaitForOtherPanelIdle();
    void HardwareReset();
    // 等 BUSY 回到空闲（忙=低，所以等到高）。复位后必须过这一关再发命令。
    bool WaitBusyIdle(uint32_t timeout_ms);
    bool WaitBusy(uint32_t timeout_ms);
    bool WaitBusyAssert(uint32_t timeout_ms);
    bool InitializePanel();
    bool SendPlanes(const uint8_t* bw, const uint8_t* red);
    void SendCommandRaw(uint8_t command);
    void SendDataRaw(const uint8_t* data, size_t length);
    void SendInvertedData(const uint8_t* data, size_t length);
    void SendCommandOnly(uint8_t command);
    void SendCommandWithByte(uint8_t command, uint8_t value);
    void SendCommandWithBuffer(uint8_t command, const uint8_t* data,
                               size_t length);
    void SendDataStream(const uint8_t* data, size_t length);
    void SleepPanel();
};
