#include "jd79665_color_panel.h"

#include <algorithm>
#include <cstring>

#include <driver/gpio.h>
#include <esp_heap_caps.h>
#include <esp_log.h>

#include "epaper_bus_lock.h"

namespace {
constexpr char kTag[] = "Jd79665B";
// 648x480 四色刷新可能持续几十秒；给到 60 s 覆盖低电压/低温场景。
constexpr uint32_t kBusyTimeoutMs = 60000;
}  // namespace

std::atomic<bool> Jd79665ColorPanel::refreshing_{false};

Jd79665ColorPanel::Jd79665ColorPanel(std::function<bool()> other_panel_busy,
                                     gpio_num_t cs_pin, gpio_num_t busy_pin)
    : other_panel_busy_(std::move(other_panel_busy)),
      cs_pin_(cs_pin),
      busy_pin_(busy_pin) {
    mutex_ = xSemaphoreCreateMutex();
    dma_buffer_ = static_cast<uint8_t*>(
        heap_caps_malloc(kDmaChunkBytes, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL));
    // 整屏重排缓冲放 PSRAM，且只在刷新时访问。
    ram_buffer_ = static_cast<uint8_t*>(
        heap_caps_malloc(kRamBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (!mutex_ || !dma_buffer_ || !ram_buffer_) {
        ESP_LOGE(kTag, "Failed to allocate driver resources (ram=%u)",
                 static_cast<unsigned>(kRamBytes));
        return;
    }

    gpio_config_t outputs = {};
    outputs.pin_bit_mask = 1ULL << cs_pin_;
    outputs.mode = GPIO_MODE_OUTPUT;
    ESP_ERROR_CHECK(gpio_config(&outputs));
    gpio_set_level(cs_pin_, 1);

    gpio_config_t busy = {};
    busy.pin_bit_mask = 1ULL << busy_pin_;
    busy.mode = GPIO_MODE_INPUT;
    busy.pull_up_en = GPIO_PULLUP_ENABLE;
    ESP_ERROR_CHECK(gpio_config(&busy));

    spi_device_interface_config_t device = {};
    device.clock_speed_hz = EPD_SPI_CLOCK_HZ;
    device.mode = 0;
    device.spics_io_num = -1;
    device.queue_size = 2;
    const esp_err_t err = spi_bus_add_device(EPD_SPI_NUM, &device, &spi_);
    if (err != ESP_OK) {
        spi_ = nullptr;
        ESP_LOGE(kTag, "spi_bus_add_device failed: %s", esp_err_to_name(err));
    } else {
        ESP_LOGI(kTag, "SPI clock %d Hz, CS=GPIO%d BUSY=GPIO%d",
                 EPD_SPI_CLOCK_HZ, cs_pin_, busy_pin_);
    }
}

Jd79665ColorPanel::~Jd79665ColorPanel() {
    if (spi_) spi_bus_remove_device(spi_);
    if (mutex_) vSemaphoreDelete(mutex_);
    if (dma_buffer_) heap_caps_free(dma_buffer_);
    if (ram_buffer_) heap_caps_free(ram_buffer_);
}

void Jd79665ColorPanel::WaitForOtherPanelIdle() {
    if (!other_panel_busy_ || !other_panel_busy_()) return;
    ESP_LOGI(kTag, "Shared RST: waiting for the other panel to finish");
    const TickType_t start = xTaskGetTickCount();
    while (other_panel_busy_() &&
           (xTaskGetTickCount() - start) * portTICK_PERIOD_MS < 30000) {
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

void Jd79665ColorPanel::HardwareReset() {
    WaitForOtherPanelIdle();
    gpio_set_level(EPD_RST_PIN, 0);
    vTaskDelay(pdMS_TO_TICKS(20));
    gpio_set_level(EPD_RST_PIN, 1);
    // RST 释放后模组自检期间 BUSY 一直为低，这时发下去的命令会被丢弃。
    // 必须等它回到空闲（高）再发初始化序列。
    const TickType_t t0 = xTaskGetTickCount();
    const bool idle = WaitBusyIdle(EPD_RESET_IDLE_TIMEOUT_MS);
    ESP_LOGI(kTag, "复位后等待 %lu ms，BUSY %s（GPIO%d=%d）",
             static_cast<unsigned long>((xTaskGetTickCount() - t0) *
                                        portTICK_PERIOD_MS),
             idle ? "已释放" : "仍未释放", busy_pin_,
             gpio_get_level(busy_pin_));
    NoteSharedReset();
}

bool Jd79665ColorPanel::WaitBusyIdle(uint32_t timeout_ms) {
    const TickType_t start = xTaskGetTickCount();
    while (gpio_get_level(busy_pin_) == busy_active_level_) {
        if ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS >= timeout_ms) {
            return false;
        }
        vTaskDelay(1);  // 100 Hz tick: pdMS_TO_TICKS(2)==0 会变成不等待
    }
    return true;
}

bool Jd79665ColorPanel::WaitBusy(uint32_t timeout_ms) {
    const TickType_t start = xTaskGetTickCount();
    while (gpio_get_level(busy_pin_) == busy_active_level_) {
        if ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS >= timeout_ms) {
            ESP_LOGE(kTag, "BUSY timeout after %lu ms (GPIO%d=%d)",
                     static_cast<unsigned long>(timeout_ms), busy_pin_,
                     gpio_get_level(busy_pin_));
            return false;
        }
        TickType_t poll_ticks = pdMS_TO_TICKS(10);
        if (poll_ticks == 0) poll_ticks = 1;
        vTaskDelay(poll_ticks);
    }
    return true;
}

bool Jd79665ColorPanel::WaitBusyAssert(uint32_t timeout_ms) {
    const TickType_t start = xTaskGetTickCount();
    while (gpio_get_level(busy_pin_) != busy_active_level_) {
        if ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS >= timeout_ms) {
            ESP_LOGE(kTag, "BUSY did not assert after refresh (GPIO%d=%d)",
                     busy_pin_, gpio_get_level(busy_pin_));
            return false;
        }
        vTaskDelay(1);  // 100 Hz tick: pdMS_TO_TICKS(2)==0 会变成不等待
    }
    return true;
}

void Jd79665ColorPanel::SendCommandRaw(uint8_t command) {
    gpio_set_level(EPD_DC_PIN, 0);
    spi_transaction_t transaction = {};
    transaction.length = 8;
    transaction.tx_buffer = &command;
    const esp_err_t err = spi_device_polling_transmit(spi_, &transaction);
    if (err != ESP_OK) {
        ESP_LOGE(kTag, "SPI command 0x%02X failed: %s", command,
                 esp_err_to_name(err));
    }
}

void Jd79665ColorPanel::SendDataRaw(const uint8_t* data, size_t length) {
    gpio_set_level(EPD_DC_PIN, 1);
    while (length > 0) {
        const size_t chunk = std::min(length, kDmaChunkBytes);
        std::memcpy(dma_buffer_, data, chunk);
        spi_transaction_t transaction = {};
        transaction.length = chunk * 8;
        transaction.tx_buffer = dma_buffer_;
        const esp_err_t err = spi_device_polling_transmit(spi_, &transaction);
        if (err != ESP_OK) {
            ESP_LOGE(kTag, "SPI data transfer failed: %s", esp_err_to_name(err));
            break;
        }
        data += chunk;
        length -= chunk;
    }
}

void Jd79665ColorPanel::SendCommandOnly(uint8_t command) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    gpio_set_level(cs_pin_, 1);
}

void Jd79665ColorPanel::SendDataByte(uint8_t value) {
    gpio_set_level(cs_pin_, 0);
    SendDataRaw(&value, 1);
    gpio_set_level(cs_pin_, 1);
}

void Jd79665ColorPanel::SendCommandWithByte(uint8_t command, uint8_t value) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    SendDataRaw(&value, 1);
    gpio_set_level(cs_pin_, 1);
}

void Jd79665ColorPanel::SendCommandWithBuffer(uint8_t command,
                                              const uint8_t* data,
                                              size_t length) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    SendDataRaw(data, length);
    gpio_set_level(cs_pin_, 1);
}

void Jd79665ColorPanel::SendDataStream(const uint8_t* data, size_t length) {
    gpio_set_level(EPD_DC_PIN, 1);
    gpio_set_level(cs_pin_, 0);
    SendDataRaw(data, length);
    gpio_set_level(cs_pin_, 1);
}

bool Jd79665ColorPanel::InitializePanel() {
    if (!spi_ || !ram_buffer_) return false;
    HardwareReset();

    // JD79665CA 的 BUSY 也是低有效：忙=0，闲=1（C3 固件 EPD_PANEL_583_JD79665
    // 同样按 LOW 判忙）。上一版"复位后采样空闲电平再取反"的写法是错的：
    // 复位刚结束时模组正在自检，采到的是忙电平，极性被判反，PON 之后把空闲
    // 当忙（日志：did not assert BUSY after PON, GPIO40=1, active=0）。
    busy_active_level_ = 0;

    // 序列来自 JD79665AA 参考实现（C3 固件 EPD_PANEL_583_JD79665，实机验证）。
    constexpr uint8_t psr[] = {0x0F, 0x29};
    SendCommandWithBuffer(0x00, psr, sizeof(psr));

    constexpr uint8_t booster[] = {0x0F, 0x8B, 0x93, 0xA1};
    SendCommandWithBuffer(0x06, booster, sizeof(booster));

    SendCommandWithByte(0x41, 0x00);  // TSE 温度传感器使能
    SendCommandWithByte(0x50, 0x37);  // CDI

    constexpr uint8_t tcon[] = {0x02, 0x02};
    SendCommandWithBuffer(0x60, tcon, sizeof(tcon));

    // TRES 必须写控制器实际 RAM 尺寸 800x480；可视区仍为 648x480。
    const uint8_t resolution[] = {
        static_cast<uint8_t>(kRamWidth / 256),
        static_cast<uint8_t>(kRamWidth % 256),
        static_cast<uint8_t>(kHeight / 256),
        static_cast<uint8_t>(kHeight % 256)};
    SendCommandWithBuffer(0x61, resolution, sizeof(resolution));

    constexpr uint8_t power_waveform[] = {0x98, 0x98, 0x98, 0x75,
                                          0xCA, 0xB2, 0x98, 0x7E};
    SendCommandWithBuffer(0x62, power_waveform, sizeof(power_waveform));

    // GSST 必须为 0，否则控制器只扫部分行，整屏不更新。
    constexpr uint8_t scan[] = {0x00, 0x00, 0x00, 0x00};
    SendCommandWithBuffer(0x65, scan, sizeof(scan));

    SendCommandWithByte(0xE7, 0x1C);
    SendCommandWithByte(0xE3, 0x00);
    SendCommandWithByte(0xE9, 0x01);
    SendCommandWithByte(0x30, 0x08);

    SendCommandOnly(0x04);  // PON
    // PON 期间 BUSY 会被拉低；如果它在第一次采样前就结束，WaitBusy 直接返回
    // true，属于正常情况（不能像上一版那样判成"没响应"）。
    if (!WaitBusy(30000)) {
        ESP_LOGE(kTag, "PON 超时：GPIO%d 一直为忙，检查 FPC2 是否插到位", busy_pin_);
        return false;
    }

    ESP_LOGI(kTag,
             "JD79665CA initialized: visible %dx%d, RAM %dx%d, BUSY active=LOW, "
             "CS=GPIO%d BUSY=GPIO%d (idle=%d)",
             kWidth, kHeight, kRamWidth, kHeight, cs_pin_, busy_pin_,
             gpio_get_level(busy_pin_));
    return true;
}

void Jd79665ColorPanel::BuildRamFrame(const uint8_t* packed_frame) {
    constexpr size_t kVisibleRowBytes = kWidth / 4;  // 162
    // 0x55 = 每个像素 01 = 白，作为整行的默认底色。
    std::memset(ram_buffer_, 0x55, kRamBytes);
    for (int row = 0; row < kHeight; ++row) {
        const int source_row = row - kShiftY;
        if (source_row < 0 || source_row >= kHeight) continue;
        const uint8_t* in = packed_frame + source_row * kVisibleRowBytes;
        uint8_t* out = ram_buffer_ + row * kRamStride;
        auto px_color = [in](int px) {
            return static_cast<uint8_t>(
                (in[px / 4] >> (6 - (px % 4) * 2)) & 0x03);
        };
        auto put = [out](int ram_px, uint8_t color) {
            const int byte_idx = ram_px / 4;
            const int shift = 6 - (ram_px % 4) * 2;
            out[byte_idx] = static_cast<uint8_t>(
                (out[byte_idx] & ~(0x03 << shift)) | (color << shift));
        };
        for (int px = 0; px < kWidth; ++px) put(px + kShiftPx, px_color(px));
        // 两侧 overscan 都铺「最近的可见列」，不再留白色 padding。
        //
        // 之前只在图像右侧多写 4 个像素，其余 RAM（x >= 648+shift）保持 0x55 白。
        // 实机在这一段露出来就是屏幕最右边一道没内容的白条——面板实际扫到的
        // source 比 648 多一点，白 padding 就被画成了白条。改成整行铺满：左侧
        // 补首列颜色、右侧补末列颜色，无论面板边界落在哪个 source 上都不会露白。
        const uint8_t first = px_color(0);
        const uint8_t last = px_color(kWidth - 1);
        for (int ram_px = 0; ram_px < kShiftPx && ram_px < kRamWidth; ++ram_px) {
            put(ram_px, first);
        }
        for (int ram_px = kShiftPx + kWidth; ram_px < kRamWidth; ++ram_px) {
            put(ram_px, last);
        }
    }
}

void Jd79665ColorPanel::SleepPanel() {
    SendCommandWithByte(0x02, 0x00);
    WaitBusy(10000);
    panel_awake_ = false;
}

bool Jd79665ColorPanel::Init() {
    if (!spi_ || !mutex_ || !dma_buffer_ || !ram_buffer_) return false;
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);
    const bool ok = InitializePanel();
    if (ok) {
        panel_awake_ = true;
        SleepPanel();
    }
    available_ = ok;
    xSemaphoreGive(mutex_);
    ESP_LOGI(kTag, "FPC2 4-color probe %s (CS=%d BUSY=%d)",
             available_ ? "passed" : "failed", cs_pin_, busy_pin_);
    return available_;
}

bool Jd79665ColorPanel::ShowFrame(const uint8_t* packed_frame) {
    if (!packed_frame || !spi_ || !ram_buffer_) return false;
    if (refreshing_.exchange(true)) {
        ESP_LOGW(kTag, "refresh already in progress");
        return false;
    }
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);

    bool ok = InitializePanel();
    if (ok) {
        BuildRamFrame(packed_frame);
        SendCommandOnly(0x10);  // DTM: 写 648x480 全 RAM
        SendDataStream(ram_buffer_, kRamBytes);
        SendCommandWithByte(0x50, 0x37);
        SendCommandOnly(0x12);  // DRF
        SendDataByte(0x00);  // JD79665 刷新参数
        if (WaitBusyAssert(3000)) {
            ok = WaitBusy(kBusyTimeoutMs);
            if (ok) {
                panel_awake_ = true;
                ESP_LOGI(kTag, "FPC2 JD79665 refresh complete (%u bytes RAM)",
                         static_cast<unsigned>(kRamBytes));
            }
        } else {
            // 同 Uc8179ColorPanel：BUSY 没动过就别急着放弃，等满固定时长并
            // 统计电平翻转，把「面板没响应」和「BUSY 线没接」分开。
            ESP_LOGW(kTag, "BUSY 3 s 内未拉低（GPIO%d=%d）：按固定 30 s 等完并采样",
                     busy_pin_, gpio_get_level(busy_pin_));
            int edges = 0;
            int low_samples = 0;
            int last = gpio_get_level(busy_pin_);
            const TickType_t start = xTaskGetTickCount();
            while ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS < 30000) {
                vTaskDelay(pdMS_TO_TICKS(100));
                const int level = gpio_get_level(busy_pin_);
                if (level != last) {
                    ++edges;
                    last = level;
                }
                if (level == 0) ++low_samples;
            }
            ESP_LOGW(kTag, "固定等待结束：翻转 %d 次，低电平采样 %d/300，末值 %d",
                     edges, low_samples, gpio_get_level(busy_pin_));
            ok = false;
        }
    }
    if (panel_awake_) SleepPanel();
    xSemaphoreGive(mutex_);
    refreshing_.store(false);
    return ok;
}

void Jd79665ColorPanel::Sleep() {
    if (!spi_ || !mutex_) return;
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);
    if (panel_awake_) SleepPanel();
    xSemaphoreGive(mutex_);
}
