#include "uc8179_color_panel.h"

#include <algorithm>
#include <cstring>

#include <driver/gpio.h>
#include <esp_heap_caps.h>
#include <esp_log.h>

#include "epaper_bus_lock.h"

namespace {
constexpr char kTag[] = "Uc8179B";
// 三色全刷 23 s 量级（GxEPD2 对 GDEW0583Z83 实测 22.1 s），给到 60 s 覆盖低温。
constexpr uint32_t kRefreshTimeoutMs = 60000;
// PON 本身只有 ~150 ms；只要不在第一次采样前结束就能等到 BUSY 回落。
constexpr uint32_t kPowerOnTimeoutMs = 30000;
}  // namespace

std::atomic<bool> Uc8179ColorPanel::refreshing_{false};

Uc8179ColorPanel::Uc8179ColorPanel(std::function<bool()> other_panel_busy,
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
        ESP_LOGI(kTag, "SPI clock %d Hz, CS=GPIO%d BUSY=GPIO%d",
                 EPD_SPI_CLOCK_HZ, cs_pin_, busy_pin_);
    }
}

Uc8179ColorPanel::~Uc8179ColorPanel() {
    if (spi_) spi_bus_remove_device(spi_);
    if (mutex_) vSemaphoreDelete(mutex_);
    if (dma_buffer_) heap_caps_free(dma_buffer_);
    if (scratch_bw_) heap_caps_free(scratch_bw_);
    if (scratch_red_) heap_caps_free(scratch_red_);
}

void Uc8179ColorPanel::WaitForOtherPanelIdle() {
    if (!other_panel_busy_ || !other_panel_busy_()) return;
    ESP_LOGI(kTag, "Shared RST: waiting for the other panel to finish");
    const TickType_t start = xTaskGetTickCount();
    while (other_panel_busy_() &&
           (xTaskGetTickCount() - start) * portTICK_PERIOD_MS < 30000) {
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

void Uc8179ColorPanel::HardwareReset() {
    WaitForOtherPanelIdle();
    // 佳显要求 RST 低/高各至少 10 ms。
    gpio_set_level(EPD_RST_PIN, 0);
    vTaskDelay(pdMS_TO_TICKS(10));
    gpio_set_level(EPD_RST_PIN, 1);
    vTaskDelay(pdMS_TO_TICKS(10));
    // 关键：RST 释放后模组要自检，BUSY 会持续拉低几百毫秒。落在这一段里的
    // SPI 命令会被面板直接丢弃——旧写法固定 20 ms 就往下发初始化序列，于是
    // 出现"面板活着、复位有反应、但一条命令都没生效"的现象。
    const TickType_t t0 = xTaskGetTickCount();
    const bool idle = WaitBusyIdle(EPD_RESET_IDLE_TIMEOUT_MS);
    ESP_LOGI(kTag, "复位后等待 %lu ms，BUSY %s（GPIO%d=%d）",
             static_cast<unsigned long>((xTaskGetTickCount() - t0) *
                                        portTICK_PERIOD_MS),
             idle ? "已释放" : "仍未释放", busy_pin_,
             gpio_get_level(busy_pin_));
    NoteSharedReset();
}

bool Uc8179ColorPanel::WaitBusyIdle(uint32_t timeout_ms) {
    const TickType_t start = xTaskGetTickCount();
    while (gpio_get_level(busy_pin_) == busy_active_level_) {
        if ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS >= timeout_ms) {
            return false;
        }
        vTaskDelay(1);  // 100 Hz tick: pdMS_TO_TICKS(2)==0 会变成不等待
    }
    return true;
}

bool Uc8179ColorPanel::WaitBusy(uint32_t timeout_ms) {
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

bool Uc8179ColorPanel::WaitBusyAssert(uint32_t timeout_ms) {
    const TickType_t start = xTaskGetTickCount();
    while (gpio_get_level(busy_pin_) != busy_active_level_) {
        if ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS >= timeout_ms) {
            ESP_LOGE(kTag, "BUSY did not assert after DRF (GPIO%d=%d)",
                     busy_pin_, gpio_get_level(busy_pin_));
            return false;
        }
        vTaskDelay(1);  // 100 Hz tick: pdMS_TO_TICKS(2)==0 会变成不等待
    }
    return true;
}

void Uc8179ColorPanel::SendCommandRaw(uint8_t command) {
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

void Uc8179ColorPanel::SendDataRaw(const uint8_t* data, size_t length) {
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

// 0x13（RED RAM）按 0 = 红 的约定下发，所以把调用方的 1 = 红 逐块取反。
void Uc8179ColorPanel::SendInvertedData(const uint8_t* data, size_t length) {
    gpio_set_level(EPD_DC_PIN, 1);
    while (length > 0) {
        const size_t chunk = std::min(length, kDmaChunkBytes);
        if (data == nullptr) {
            std::memset(dma_buffer_, 0xFF, chunk);  // 无红：全 1
        } else {
            for (size_t i = 0; i < chunk; ++i) {
                dma_buffer_[i] = static_cast<uint8_t>(~data[i]);
            }
        }
        spi_transaction_t transaction = {};
        transaction.length = chunk * 8;
        transaction.tx_buffer = dma_buffer_;
        const esp_err_t err = spi_device_polling_transmit(spi_, &transaction);
        if (err != ESP_OK) {
            ESP_LOGE(kTag, "SPI red-plane transfer failed: %s",
                     esp_err_to_name(err));
            break;
        }
        if (data != nullptr) data += chunk;
        length -= chunk;
    }
}

void Uc8179ColorPanel::SendCommandOnly(uint8_t command) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    gpio_set_level(cs_pin_, 1);
}

void Uc8179ColorPanel::SendCommandWithByte(uint8_t command, uint8_t value) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    SendDataRaw(&value, 1);
    gpio_set_level(cs_pin_, 1);
}

void Uc8179ColorPanel::SendCommandWithBuffer(uint8_t command,
                                             const uint8_t* data,
                                             size_t length) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    SendDataRaw(data, length);
    gpio_set_level(cs_pin_, 1);
}

void Uc8179ColorPanel::SendDataStream(const uint8_t* data, size_t length) {
    gpio_set_level(EPD_DC_PIN, 1);
    gpio_set_level(cs_pin_, 0);
    SendDataRaw(data, length);
    gpio_set_level(cs_pin_, 1);
}

bool Uc8179ColorPanel::InitializePanel() {
    if (!spi_) return false;
    HardwareReset();

    // 忙=低写死。复位刚结束时模组正在自检，采到的是忙电平；靠"复位后采样空闲
    // 电平再取反"会把极性判反，PON 之后一直等不到回落（历史故障：A/B 全黑）。
    busy_active_level_ = 0;

    // 序列完全按佳显 GDEY0583Z31 官方 Arduino 示例（A32-GDEY0583Z31）：
    //   复位 → 0x04 POWER ON →（只等 BUSY）→ 0x10/0x13 写平面 → 0x12 刷新
    //
    // 关键差异：PSR(0x00) / TRES(0x61) / VCOM(0x50) / TCON(0x60) 一条都不写。
    // 佳显把 648x480 三色的波形与扫描参数烧在面板 OTP 里，上电即按 OTP 生效。
    // 之前照着 GxEPD2 的 GD7965 序列补写 0x00=0x0F、0x61=648x480、0x50、0x60，
    // 等于用别家面板的参数覆盖掉 OTP，波形选错 → 命令能送进去但 DRF 后 BUSY
    // 一动不动（两次实机日志都是这个现象）。
#if EPD_UC8179_PSR != 0
    // 只有确认 OTP 不是三色模式时才手动指定（KWR = 0x2F）。
    SendCommandWithByte(0x00, EPD_UC8179_PSR);
    ESP_LOGW(kTag, "PSR 手动覆盖为 0x%02X（默认应留 0 走面板 OTP）",
             EPD_UC8179_PSR);
#endif

    SendCommandOnly(0x04);  // PON
    // PON 可能在第一次采样前就结束，WaitBusy 立刻返回 true 属正常，不判失败。
    if (!WaitBusy(kPowerOnTimeoutMs)) {
        ESP_LOGE(kTag, "PON 超时：GPIO%d 一直为忙，检查 CS=GPIO%d 那一座的 FPC 是否插到位",
                 busy_pin_, cs_pin_);
        return false;
    }

    // PON 之后 300 ms 内采样，用来区分"上电真的执行了"和"BUSY 线根本没接"。
    // 正常面板在这段里会短暂拉低（升压）；全程为高说明 0x04 没被接受。
    int low_samples = 0;
    constexpr int kProbeSamples = 30;
    for (int i = 0; i < kProbeSamples; ++i) {
        if (gpio_get_level(busy_pin_) == 0) ++low_samples;
        vTaskDelay(pdMS_TO_TICKS(10));
    }

    ESP_LOGI(kTag,
             "UC8179 3-color initialized: %dx%d (stride %u, plane %u B), "
             "BUSY active=LOW, CS=GPIO%d BUSY=GPIO%d, PON 后低电平 %d/%d",
             kWidth, kHeight, static_cast<unsigned>(kStride),
             static_cast<unsigned>(kPlaneBytes), cs_pin_, busy_pin_, low_samples,
             kProbeSamples);
    return true;
}

bool Uc8179ColorPanel::SendPlanes(const uint8_t* bw, const uint8_t* red) {
    SendCommandOnly(0x10);  // DTM1：黑白平面（1 = 白，与后端约定一致，直接下发）
    SendDataStream(bw, kPlaneBytes);
    SendCommandOnly(0x13);  // DTM2：红色平面
#if EPD_UC8179_RED_INVERT
    // UC8179 的 RED RAM 是 0 = 红，而后端给的是 1 = 红 → 取反。
    SendInvertedData(red, kPlaneBytes);
#else
    SendDataStream(red, kPlaneBytes);
#endif
    SendCommandOnly(0x12);  // DRF
    // 佳显示例在 0x12 后固定 delay 1 ms 再查 BUSY：命令刚发出时 BUSY 还没被
    // 拉低，立刻采样会误判成"没反应"。
    vTaskDelay(1);  // 100 Hz tick: pdMS_TO_TICKS(2)==0 会变成不等待
    ESP_LOGI(kTag, "DRF sent: BUSY=%d, waiting full refresh (~23 s)",
             gpio_get_level(busy_pin_));
    if (WaitBusyAssert(3000)) {
        const bool ok = WaitBusy(kRefreshTimeoutMs);
        if (ok) {
            failure_streak_ = 0;
            ESP_LOGI(kTag, "UC8179 3-color refresh complete");
        }
        return ok;
    }

    // BUSY 3 s 内没拉低。这有两种可能：面板根本没收到命令（BUSY 线悬空，
    // 内部上拉读到 1），或者收到了但 BUSY 没接到这颗 GPIO。
    ++failure_streak_;
    if (failure_streak_ >= 2) {
        // 连续两次都没有忙窗 = 这块面板不在座/没供电。再等满超时毫无意义，
        // 只会让每次双屏刷新多花二十多秒，把整机节拍拖垮。
        ESP_LOGE(kTag,
                 "连续 %d 次 DRF 后无忙窗（GPIO%d=%d）：判定该座面板未接或未供电，"
                 "本次不再等超时；插好屏重新上电即恢复",
                 failure_streak_, busy_pin_, gpio_get_level(busy_pin_));
        return false;
    }
    // 第一次仍给满 25 s：排除"首帧升压慢"这类偶发。
    ESP_LOGW(kTag, "BUSY 3 s 内未拉低（GPIO%d=%d）：按固定 25 s 等完并采样",
             busy_pin_, gpio_get_level(busy_pin_));
    int edges = 0;
    int low_samples = 0;
    int last = gpio_get_level(busy_pin_);
    const TickType_t start = xTaskGetTickCount();
    while ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS < 25000) {
        vTaskDelay(pdMS_TO_TICKS(100));
        const int level = gpio_get_level(busy_pin_);
        if (level != last) {
            ++edges;
            last = level;
        }
        if (level == 0) ++low_samples;
    }
    ESP_LOGW(kTag, "固定等待结束：翻转 %d 次，低电平采样 %d/250，末值 %d",
             edges, low_samples, gpio_get_level(busy_pin_));
    return false;
}

bool Uc8179ColorPanel::ShowFrame(const uint8_t* bw, const uint8_t* red) {
    if (!spi_ || bw == nullptr) return false;
    // 连续两次拿不到忙窗：这块面板基本判定不在座，之后直接跳过，连复位和
    // 传图都不做，避免每次双屏刷新多花两三秒。
    if (failure_streak_ >= 2) return false;
    if (refreshing_.exchange(true)) {
        ESP_LOGW(kTag, "refresh already in progress");
        return false;
    }
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);

    bool ok = InitializePanel();
    if (ok) {
        ok = SendPlanes(bw, red);
        if (ok) panel_awake_ = true;
    }
    if (panel_awake_) SleepPanel();
    xSemaphoreGive(mutex_);
    refreshing_.store(false);
    return ok;
}

bool Uc8179ColorPanel::ShowTestPattern() {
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
            red_value = 0x00;      // 无红
        } else if (row < band * 2) {  // 红
            bw_value = 0x00;
            red_value = 0xFF;      // 1 = 红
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

void Uc8179ColorPanel::SleepPanel() {
    // 佳显 EPD_DeepSleep 的完整步骤，少一步都会折寿或留下残影：
    //   0x50 = 0xF7（三色模式，显示后 VBD 浮空）→ 0x02 POF → 等 BUSY
    //   → 100 ms → 0x07 = 0xA5 进深睡。深睡之后必须重新完整初始化。
    SendCommandWithByte(0x50, 0xF7);
    SendCommandOnly(0x02);  // POF
    WaitBusy(10000);
    vTaskDelay(pdMS_TO_TICKS(100));
    SendCommandWithByte(0x07, 0xA5);  // deep sleep
    panel_awake_ = false;
}

bool Uc8179ColorPanel::Init() {
    if (!spi_ || !mutex_ || !dma_buffer_) return false;
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);
    const bool ok = InitializePanel();
    if (ok) {
        panel_awake_ = true;
        SleepPanel();
    }
    available_ = ok;
    xSemaphoreGive(mutex_);
    ESP_LOGI(kTag, "FPC2 3-color probe %s (CS=%d BUSY=%d)",
             available_ ? "passed" : "failed", cs_pin_, busy_pin_);
    return available_;
}

void Uc8179ColorPanel::Sleep() {
    if (!spi_ || !mutex_) return;
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);
    if (panel_awake_) SleepPanel();
    xSemaphoreGive(mutex_);
}
