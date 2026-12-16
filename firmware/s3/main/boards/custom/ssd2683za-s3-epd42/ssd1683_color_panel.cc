#include "ssd1683_color_panel.h"

#include <algorithm>
#include <cstring>

#include <driver/gpio.h>
#include <esp_heap_caps.h>
#include <esp_log.h>

#include "epaper_bus_lock.h"

namespace {
constexpr char kTag[] = "Ssd1683B";
// 三色全刷波形 20~30 s（温度越低越长），给到 45 s。
constexpr uint32_t kRefreshTimeoutMs = 45000;
// BUSY 全程不翻转时的盲等时长：按最慢波形等满再返回。
constexpr uint32_t kBlindWaitMs = 26000;
// 复位后等面板自检结束（本座部分批次根本不拉 BUSY，超时不算失败）。
constexpr uint32_t kResetIdleTimeoutMs = 3000;
}  // namespace

std::atomic<bool> Ssd1683ColorPanel::refreshing_{false};

Ssd1683ColorPanel::Ssd1683ColorPanel(std::function<bool()> other_panel_busy,
                                     gpio_num_t cs_pin, gpio_num_t busy_pin)
    : other_panel_busy_(std::move(other_panel_busy)),
      cs_pin_(cs_pin),
      busy_pin_(busy_pin) {
    mutex_ = xSemaphoreCreateMutex();
    dma_buffer_ = static_cast<uint8_t*>(
        heap_caps_malloc(kDmaChunkBytes, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL));
    if (!mutex_ || !dma_buffer_) {
        ESP_LOGE(kTag, "Failed to allocate driver resources");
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
        ESP_LOGI(kTag, "SPI clock %d Hz, CS=GPIO%d BUSY=GPIO%d", EPD_SPI_CLOCK_HZ,
                 cs_pin_, busy_pin_);
    }
}

Ssd1683ColorPanel::~Ssd1683ColorPanel() {
    if (spi_) spi_bus_remove_device(spi_);
    if (mutex_) vSemaphoreDelete(mutex_);
    if (dma_buffer_) heap_caps_free(dma_buffer_);
    if (scratch_bw_) heap_caps_free(scratch_bw_);
    if (scratch_red_) heap_caps_free(scratch_red_);
}

void Ssd1683ColorPanel::WaitForOtherPanelIdle() {
    if (!other_panel_busy_ || !other_panel_busy_()) return;
    ESP_LOGI(kTag, "Shared RST: waiting for the other panel to finish");
    const TickType_t start = xTaskGetTickCount();
    while (other_panel_busy_() &&
           (xTaskGetTickCount() - start) * portTICK_PERIOD_MS < 30000) {
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

void Ssd1683ColorPanel::HardwareReset() {
    WaitForOtherPanelIdle();
    gpio_set_level(EPD_RST_PIN, 0);
    vTaskDelay(pdMS_TO_TICKS(20));
    gpio_set_level(EPD_RST_PIN, 1);
    // 复位自检期间面板忙，落在这一段的命令会被丢弃。等它释放（超时也照发，
    // 因为本座面板可能压根不驱动 BUSY）。
    const TickType_t t0 = xTaskGetTickCount();
    const bool idle = WaitBusyIdle(kResetIdleTimeoutMs);
    ESP_LOGI(kTag, "复位后等待 %lu ms，BUSY %s（GPIO%d=%d）",
             static_cast<unsigned long>((xTaskGetTickCount() - t0) *
                                        portTICK_PERIOD_MS),
             idle ? "已释放" : "未释放（继续盲发）", busy_pin_,
             gpio_get_level(busy_pin_));
    NoteSharedReset();
    reset_epoch_ = SharedResetEpoch();
}

bool Ssd1683ColorPanel::WaitBusyIdle(uint32_t timeout_ms) {
    const TickType_t start = xTaskGetTickCount();
    while (gpio_get_level(busy_pin_) == busy_active_level_) {
        if ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS >= timeout_ms) {
            return false;
        }
        vTaskDelay(pdMS_TO_TICKS(2));
    }
    return true;
}

bool Ssd1683ColorPanel::WaitBusy(uint32_t timeout_ms) {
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

bool Ssd1683ColorPanel::WaitBusyAssert(uint32_t timeout_ms) {
    const TickType_t start = xTaskGetTickCount();
    while (gpio_get_level(busy_pin_) != busy_active_level_) {
        if ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS >= timeout_ms) {
            return false;
        }
        vTaskDelay(pdMS_TO_TICKS(2));
    }
    return true;
}

void Ssd1683ColorPanel::SendCommandRaw(uint8_t command) {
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

void Ssd1683ColorPanel::SendDataRaw(const uint8_t* data, size_t length) {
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

void Ssd1683ColorPanel::SendCommandOnly(uint8_t command) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    gpio_set_level(cs_pin_, 1);
}

void Ssd1683ColorPanel::SendCommandWithByte(uint8_t command, uint8_t value) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    SendDataRaw(&value, 1);
    gpio_set_level(cs_pin_, 1);
}

void Ssd1683ColorPanel::SendCommandWithBuffer(uint8_t command,
                                              const uint8_t* data,
                                              size_t length) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    SendDataRaw(data, length);
    gpio_set_level(cs_pin_, 1);
}

void Ssd1683ColorPanel::SendDataStream(const uint8_t* data, size_t length) {
    gpio_set_level(EPD_DC_PIN, 1);
    gpio_set_level(cs_pin_, 0);
    SendDataRaw(data, length);
    gpio_set_level(cs_pin_, 1);
}

bool Ssd1683ColorPanel::InitializePanel() {
    if (!spi_) return false;
    HardwareReset();
    busy_active_level_ = 0;

    // 序列取自 GxEPD2 SSD1683 驱动（GxEPD2_420c_GDEY042Z98 /
    // GxEPD2_579c_GDEY0579Z93）：
    //   0x12 SWRESET → 0x01 驱动输出(行数) → 0x3C 边框 → 0x18 内置温度
    //   → 0x11 数据入口 → 0x44/0x45 窗口 → 0x4E/0x4F 光标
    SendCommandOnly(0x12);  // SWRESET
    vTaskDelay(pdMS_TO_TICKS(10));

    const uint8_t driver_output[] = {
        static_cast<uint8_t>((kHeight - 1) % 256),
        static_cast<uint8_t>((kHeight - 1) / 256), 0x00};
    SendCommandWithBuffer(0x01, driver_output, sizeof(driver_output));

    SendCommandWithByte(0x3C, 0x05);  // BorderWaveform：白边框
    SendCommandWithByte(0x18, 0x80);  // 读内置温度传感器
    SendCommandWithByte(0x11, 0x03);  // X/Y 递增

    const uint8_t ram_x[] = {0x00, static_cast<uint8_t>((kWidth - 1) / 8)};
    SendCommandWithBuffer(0x44, ram_x, sizeof(ram_x));
    const uint8_t ram_y[] = {0x00, 0x00, static_cast<uint8_t>((kHeight - 1) % 256),
                            static_cast<uint8_t>((kHeight - 1) / 256)};
    SendCommandWithBuffer(0x45, ram_y, sizeof(ram_y));
    SendCommandWithByte(0x4E, 0x00);
    const uint8_t ram_y_cnt[] = {0x00, 0x00};
    SendCommandWithBuffer(0x4F, ram_y_cnt, sizeof(ram_y_cnt));

    panel_awake_ = true;
    ESP_LOGI(kTag,
             "SSD1683 3-color initialized: %dx%d (stride %u, plane %u B), "
             "BUSY active=LOW, CS=GPIO%d BUSY=GPIO%d (idle=%d)",
             kWidth, kHeight, static_cast<unsigned>(kStride),
             static_cast<unsigned>(kPlaneBytes), cs_pin_, busy_pin_,
             gpio_get_level(busy_pin_));
    return true;
}

bool Ssd1683ColorPanel::SendPlanes(const uint8_t* bw, const uint8_t* red) {
    SendCommandOnly(0x24);  // B/W RAM：1 = 白
    SendDataStream(bw, kPlaneBytes);

    // RED RAM 前把光标复位到 (0,0)，否则第二个平面会接着上一个平面继续写。
    SendCommandWithByte(0x4E, 0x00);
    const uint8_t ram_y_cnt[] = {0x00, 0x00};
    SendCommandWithBuffer(0x4F, ram_y_cnt, sizeof(ram_y_cnt));

    SendCommandOnly(0x26);  // RED RAM
#if EPD_S1683_RED_INVERT
    // 个别模组 RED RAM 是 0 = 红，需要按位取反后再下发。
    size_t remain = kPlaneBytes;
    const uint8_t* src = red;
    while (remain > 0) {
        const size_t chunk = std::min(remain, kDmaChunkBytes);
        if (src == nullptr) {
            std::memset(dma_buffer_, 0x00, chunk);
        } else {
            for (size_t i = 0; i < chunk; ++i) {
                dma_buffer_[i] = static_cast<uint8_t>(~src[i]);
            }
        }
        spi_transaction_t transaction = {};
        transaction.length = chunk * 8;
        transaction.tx_buffer = dma_buffer_;
        gpio_set_level(EPD_DC_PIN, 1);
        spi_device_polling_transmit(spi_, &transaction);
        if (src != nullptr) src += chunk;
        remain -= chunk;
    }
#else
    if (red != nullptr) {
        SendDataStream(red, kPlaneBytes);
    } else {
        static const uint8_t kNoRed[kDmaChunkBytes] = {0};
        size_t remain = kPlaneBytes;
        while (remain > 0) {
            const size_t chunk = std::min(remain, kDmaChunkBytes);
            SendDataStream(kNoRed, chunk);
            remain -= chunk;
        }
    }
#endif

    SendCommandWithByte(0x22, 0xF7);  // 全刷序列
    SendCommandOnly(0x20);            // Master Activation
    ESP_LOGI(kTag, "0x20 sent: BUSY=%d, waiting full refresh (~23 s)",
             gpio_get_level(busy_pin_));

    if (WaitBusyAssert(3000)) {
        const bool ok = WaitBusy(kRefreshTimeoutMs);
        if (ok) ESP_LOGI(kTag, "SSD1683 3-color refresh complete");
        return ok;
    }

    // BUSY 3 s 内没拉低：本座部分批次面板根本不驱动 BUSY。命令已经全部发完，
    // 按最慢波形等满，并统计电平翻转次数，把「没收到命令」和「没接 BUSY」分开。
    ESP_LOGW(kTag, "BUSY 3 s 内未拉低（GPIO%d=%d）：盲发已完成，按 %lu s 等满",
             busy_pin_, gpio_get_level(busy_pin_),
             static_cast<unsigned long>(kBlindWaitMs / 1000));
    int edges = 0;
    int low_samples = 0;
    int last = gpio_get_level(busy_pin_);
    const TickType_t start = xTaskGetTickCount();
    int samples = 0;
    while ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS < kBlindWaitMs) {
        vTaskDelay(pdMS_TO_TICKS(100));
        ++samples;
        const int level = gpio_get_level(busy_pin_);
        if (level != last) {
            ++edges;
            last = level;
        }
        if (level == 0) ++low_samples;
    }
    ESP_LOGW(kTag, "盲等结束：翻转 %d 次，低电平采样 %d/%d，末值 %d", edges,
             low_samples, samples, gpio_get_level(busy_pin_));
    // 返回 true：命令已完整下发，波形是否跑完无法从 BUSY 判断，交给画面验收。
    return true;
}

bool Ssd1683ColorPanel::ShowFrame(const uint8_t* bw, const uint8_t* red) {
    if (!spi_ || bw == nullptr) return false;
    if (refreshing_.exchange(true)) {
        ESP_LOGW(kTag, "refresh already in progress");
        return false;
    }
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);

    bool ok = InitializePanel();
    if (ok) ok = SendPlanes(bw, red);
    if (panel_awake_) SleepPanel();
    xSemaphoreGive(mutex_);
    refreshing_.store(false);
    return ok;
}

bool Ssd1683ColorPanel::ShowTestPattern() {
    if (scratch_bw_ == nullptr) {
        scratch_bw_ = static_cast<uint8_t*>(
            heap_caps_malloc(kPlaneBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        scratch_red_ = static_cast<uint8_t*>(
            heap_caps_malloc(kPlaneBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    }
    if (!scratch_bw_ || !scratch_red_) {
        ESP_LOGE(kTag, "selftest: PSRAM alloc failed");
        return false;
    }
    // 三条横带：上 1/3 黑、中 1/3 红、下 1/3 白。
    const int band = kHeight / 3;
    for (int row = 0; row < kHeight; ++row) {
        uint8_t bw_value;
        uint8_t red_value;
        if (row < band) {          // 黑
            bw_value = 0x00;
            red_value = 0x00;
        } else if (row < band * 2) {  // 红
            bw_value = 0x00;
            red_value = 0xFF;
        } else {                   // 白
            bw_value = 0xFF;
            red_value = 0x00;
        }
        std::memset(scratch_bw_ + row * kStride, bw_value, kStride);
        std::memset(scratch_red_ + row * kStride, red_value, kStride);
    }
    ESP_LOGI(kTag, "selftest: black/red/white bands");
    return ShowFrame(scratch_bw_, scratch_red_);
}

void Ssd1683ColorPanel::SleepPanel() {
    SendCommandWithByte(0x22, 0xC3);  // 深睡，保留画面
    SendCommandOnly(0x20);
    WaitBusy(10000);
    panel_awake_ = false;
}

bool Ssd1683ColorPanel::Init() {
    if (!spi_ || !mutex_ || !dma_buffer_) return false;
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);
    const bool ok = InitializePanel();
    if (ok) SleepPanel();
    available_ = ok;
    xSemaphoreGive(mutex_);
    ESP_LOGI(kTag, "FPC2 3-color probe %s (CS=%d BUSY=%d)",
             available_ ? "passed" : "failed", cs_pin_, busy_pin_);
    return available_;
}

void Ssd1683ColorPanel::Sleep() {
    if (!spi_ || !mutex_) return;
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);
    if (panel_awake_) SleepPanel();
    xSemaphoreGive(mutex_);
}
