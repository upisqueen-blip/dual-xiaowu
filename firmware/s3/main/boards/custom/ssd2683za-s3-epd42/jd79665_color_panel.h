#pragma once

#include <atomic>
#include <functional>

#include <driver/spi_master.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>

#include "config.h"

// JD79665CA 四色（B/W/R/Y）屏驱动，用于 B 座（FPC2）换成 5.83" 648x480 四色屏。
//
// GDEY0583F41 是 648x480 的四色 JD79665CA 面板；其规格和 7.5" JD79665
// 变体不同，按可见区 648x480 写入，每行 162 字节、总帧 77760 字节。
//
// 帧格式：2bpp packed，648/4 = 162 字节/行，MSB 先左，码表 0=黑 1=白 2=黄 3=红，
// 与 PackInkSightFourColor() 的输出、以及 SSD2683ZA 完全一致，故 board 侧不需
// 要按 IC 分支打包。
class Jd79665ColorPanel {
public:
    static constexpr int kWidth = FPC2_WIDTH;
    static constexpr int kHeight = FPC2_HEIGHT;
    static constexpr size_t kFrameBytes = kWidth * kHeight / 4;

    // 控制器 RAM 宽度。可通过编译宏覆盖，用于不同的 JD79665 模组变体。
#ifndef JD79665_RAM_WIDTH
#define JD79665_RAM_WIDTH 800
#endif
    static constexpr int kRamWidth = JD79665_RAM_WIDTH;
    static constexpr size_t kRamStride = kRamWidth / 4;  // 200
    static constexpr size_t kRamBytes = kRamStride * kHeight;

    explicit Jd79665ColorPanel(
        std::function<bool()> other_panel_busy,
        gpio_num_t cs_pin = EPD_COLOR_CS_PIN,
        gpio_num_t busy_pin = EPD_COLOR_BUSY_PIN);
    ~Jd79665ColorPanel();

    bool Init();
    bool Available() const { return available_; }
    bool ShowFrame(const uint8_t* packed_frame);
    void Sleep();
    void ForceAvailable() { available_ = true; }
    static bool IsRefreshing() { return refreshing_.load(); }

private:
    static constexpr size_t kDmaChunkBytes = 4096;
    // JD79665CA 的内部 RAM/源线固定为 800x480，不是可视区 648x480。
    // GDEY0583F41 的 bonding 从 source 2 开始，因此图像从 RAM x=2 写入。
    // 若实机画面整体偏左/偏右 2px，用 -DJD79665_SHIFT_PX=0 覆盖即可。
#ifndef JD79665_SHIFT_PX
#define JD79665_SHIFT_PX 2
#endif
    static constexpr int kShiftPx = JD79665_SHIFT_PX;
    static constexpr int kShiftY = 0;

    spi_device_handle_t spi_ = nullptr;
    SemaphoreHandle_t mutex_ = nullptr;
    uint8_t* dma_buffer_ = nullptr;
    uint8_t* ram_buffer_ = nullptr;  // 重排成面板 RAM 尺寸的 2bpp 输出缓冲
    std::function<bool()> other_panel_busy_;
    gpio_num_t cs_pin_ = EPD_COLOR_CS_PIN;
    gpio_num_t busy_pin_ = EPD_COLOR_BUSY_PIN;
    bool available_ = false;
    bool panel_awake_ = false;
    int busy_active_level_ = 0;  // JD79665CA 忙=低（与 C3 固件一致），写死不自适应

    static std::atomic<bool> refreshing_;

    void WaitForOtherPanelIdle();
    void HardwareReset();
    bool WaitBusyIdle(uint32_t timeout_ms);
    bool WaitBusy(uint32_t timeout_ms);
    bool WaitBusyAssert(uint32_t timeout_ms);
    bool InitializePanel();
    void BuildRamFrame(const uint8_t* packed_frame);
    void SendCommandRaw(uint8_t command);
    void SendDataRaw(const uint8_t* data, size_t length);
    void SendCommandOnly(uint8_t command);
    void SendDataByte(uint8_t value);
    void SendCommandWithByte(uint8_t command, uint8_t value);
    void SendCommandWithBuffer(uint8_t command, const uint8_t* data,
                               size_t length);
    void SendDataStream(const uint8_t* data, size_t length);
    void SleepPanel();
};
