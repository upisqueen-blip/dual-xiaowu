#include "uc8179_display.h"

#include <algorithm>
#include <cstring>

#include <driver/gpio.h>
#include <esp_heap_caps.h>
#include <esp_log.h>

#include "epaper_bus_lock.h"
#include "settings.h"

namespace {
constexpr char kTag[] = "Uc8159A";
// 5.83" 全刷：黑白快刷模组 0.5~2.5 s，三色 20~28 s；45 s 只是兜底。
constexpr uint32_t kBusyTimeoutMs = 45000;
// 忙窗低于这个值基本可以判定「波形没跑起来」——面板被真的驱动时不可能这么短。
constexpr uint32_t kRealRefreshMs = 200;

// ── 消融开关 ────────────────────────────────────────────
// 一次性加三个寄存器（PWR/TRES/TCON）时忙窗从 500 ms 掉到 50 ms，无法判断是
// 谁把波形弄没了。这里拆成单变量：每个变体只比基准多一个（或一组）寄存器，
// 跑一遍就能定位到具体是哪条命令在坏事。
enum : uint32_t {
    kCfgPwr = 1u << 0,       // 0x01 = 07 07 3F 3F（或低压 03 03 3F 3F）
    kCfgTres = 1u << 1,      // 0x61 = HRES/VERS
    kCfgTcon = 1u << 2,      // 0x60 = 0x22
    kCfgBtst = 1u << 3,      // 0x06 = 17 17 17
    kCfgPonFirst = 1u << 4,  // 先 0x04 PON 再写配置（微雪顺序）
    kCfgLowVgh = 1u << 5,    // PWR 用 03（VGH 12V），试升压带不动的情况
    kCfgTres800 = 1u << 6,   // TRES 按 800x480（RAM 800 宽）
    kCfgOldData = 1u << 7,   // 额外写 0x13 旧数据平面（KWR 波形需要）
};

struct VariantDef {
    const char* name;
    uint32_t flags;
};

const VariantDef kVariants[] = {
    {"OTP极简", 0},
    {"PWR", kCfgPwr},
    {"TRES", kCfgTres},
    {"TCON", kCfgTcon},
    {"PWR+TRES", kCfgPwr | kCfgTres},
    {"PWR+TRES+TCON", kCfgPwr | kCfgTres | kCfgTcon},
    {"完整+PON前置", kCfgPwr | kCfgTres | kCfgTcon | kCfgPonFirst},
    {"完整+TRES800", kCfgPwr | kCfgTres | kCfgTcon | kCfgTres800},
    {"完整+低压12V", kCfgPwr | kCfgTres | kCfgTcon | kCfgLowVgh},
    {"完整+BTST", kCfgPwr | kCfgTres | kCfgTcon | kCfgBtst},
    {"完整+双平面", kCfgPwr | kCfgTres | kCfgTcon | kCfgOldData},
    {"OTP+双平面", kCfgOldData},
};
constexpr int kNumVariants = sizeof(kVariants) / sizeof(kVariants[0]);
constexpr int kDefaultVariant = 5;

uint32_t VariantFlags(int index) {
    if (index < 0 || index >= kNumVariants) return kVariants[kDefaultVariant].flags;
    return kVariants[index].flags;
}
}  // namespace

int Uc8179Display::VariantCount() { return kNumVariants; }

const char* Uc8179Display::VariantName(int index) {
    if (index < 0 || index >= kNumVariants) return "未知";
    return kVariants[index].name;
}

std::atomic<bool> Uc8179Display::refreshing_{false};

Uc8179Display::Uc8179Display(std::function<bool()> other_panel_busy,
                             gpio_num_t cs_pin, gpio_num_t busy_pin)
    : other_panel_busy_(std::move(other_panel_busy)),
      cs_pin_(cs_pin),
      busy_pin_(busy_pin) {
    mutex_ = xSemaphoreCreateMutex();
    dma_buffer_ = static_cast<uint8_t*>(
        heap_caps_malloc(kDmaChunkBytes, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL));
    pattern_buf_ = static_cast<uint8_t*>(
        heap_caps_malloc(kFrameBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    const size_t payload_bytes = std::max(kFrameBytes, kFrame4BppBytes);
    payload_buf_ = static_cast<uint8_t*>(
        heap_caps_malloc(payload_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (!mutex_ || !dma_buffer_ || !pattern_buf_ || !payload_buf_) {
        ESP_LOGE(kTag, "驱动内存分配失败（pattern/payload 需要 PSRAM）");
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
    device.clock_speed_hz = 4 * 1000 * 1000;
    device.mode = 0;
    device.spics_io_num = -1;
    device.queue_size = 2;
    const esp_err_t err = spi_bus_add_device(EPD_SPI_NUM, &device, &spi_);
    if (err != ESP_OK) {
        spi_ = nullptr;
        ESP_LOGE(kTag, "spi_bus_add_device failed: %s", esp_err_to_name(err));
    }
}

Uc8179Display::~Uc8179Display() {
    if (spi_) spi_bus_remove_device(spi_);
    if (mutex_) vSemaphoreDelete(mutex_);
    if (dma_buffer_) heap_caps_free(dma_buffer_);
    if (pattern_buf_) heap_caps_free(pattern_buf_);
    if (payload_buf_) heap_caps_free(payload_buf_);
}

void Uc8179Display::LoadLabConfig() {
    Settings s("epd", false);
    lab_.variant = s.GetInt("lab_variant", lab_.variant);
    lab_.bpp = s.GetInt("lab_bpp", lab_.bpp);
    lab_.invert = s.GetInt("lab_invert", lab_.invert);
    lab_.psr = s.GetInt("lab_psr", lab_.psr);
    if (lab_.variant < 0 || lab_.variant >= kNumVariants) lab_.variant = kDefaultVariant;
    if (lab_.bpp != 4) lab_.bpp = 1;
    if (lab_.invert != 0) lab_.invert = 1;
    ESP_LOGI(kTag, "实验台配置：#%d(%s) bpp=%d invert=%d psr=0x%02X",
             lab_.variant, VariantName(lab_.variant), lab_.bpp, lab_.invert,
             lab_.psr);
}

void Uc8179Display::SaveLabConfig() {
    Settings s("epd", /*read_write=*/true);
    s.SetInt("lab_variant", lab_.variant);
    s.SetInt("lab_bpp", lab_.bpp);
    s.SetInt("lab_invert", lab_.invert);
    s.SetInt("lab_psr", lab_.psr);
}

void Uc8179Display::WaitForOtherPanelIdle() {
    if (!other_panel_busy_ || !other_panel_busy_()) return;
    ESP_LOGI(kTag, "共用 RST：等另一块屏刷完");
    const TickType_t start = xTaskGetTickCount();
    while (other_panel_busy_() &&
           (xTaskGetTickCount() - start) * portTICK_PERIOD_MS < 30000) {
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

void Uc8179Display::HardwareReset() {
    WaitForOtherPanelIdle();
    gpio_set_level(EPD_RST_PIN, 0);
    vTaskDelay(pdMS_TO_TICKS(10));
    gpio_set_level(EPD_RST_PIN, 1);
    // 复位释放后模组会读 OTP（典型 60~150 ms），这期间 SPI 命令会被吞掉。
    const TickType_t start = xTaskGetTickCount();
    uint32_t waited_ms = 0;
    while (gpio_get_level(busy_pin_) != 0) {
        waited_ms = (xTaskGetTickCount() - start) * portTICK_PERIOD_MS;
        if (waited_ms >= 300) break;
        vTaskDelay(pdMS_TO_TICKS(2));
    }
    const uint32_t selfcheck_ms = waited_ms;
    while (gpio_get_level(busy_pin_) == 0) {
        waited_ms = (xTaskGetTickCount() - start) * portTICK_PERIOD_MS;
        if (waited_ms >= 3000) break;
        vTaskDelay(pdMS_TO_TICKS(5));
    }
    ESP_LOGI(kTag, "复位后 %lu ms 见到自检忙窗，%lu ms 释放，BUSY(GPIO%d)=%d",
             static_cast<unsigned long>(selfcheck_ms),
             static_cast<unsigned long>(waited_ms), busy_pin_,
             gpio_get_level(busy_pin_));
}

bool Uc8179Display::WaitBusy(uint32_t timeout_ms) {
    const TickType_t start = xTaskGetTickCount();
    while (gpio_get_level(busy_pin_) == busy_active_level_) {
        if ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS >= timeout_ms) {
            ESP_LOGE(kTag, "BUSY 超时 %lu ms (GPIO%d=%d)",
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

bool Uc8179Display::WaitBusyAssert(uint32_t timeout_ms) {
    const TickType_t start = xTaskGetTickCount();
    while (gpio_get_level(busy_pin_) != busy_active_level_) {
        if ((xTaskGetTickCount() - start) * portTICK_PERIOD_MS >= timeout_ms) {
            return false;
        }
        vTaskDelay(1);  // 100 Hz tick：pdMS_TO_TICKS(2)==0 会变成不等待
    }
    return true;
}

void Uc8179Display::SendCommandRaw(uint8_t command) {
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

void Uc8179Display::SendDataRaw(const uint8_t* data, size_t length) {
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

void Uc8179Display::SendCommandOnly(uint8_t command) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    gpio_set_level(cs_pin_, 1);
}

void Uc8179Display::SendCommandWithByte(uint8_t command, uint8_t value) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    SendDataRaw(&value, 1);
    gpio_set_level(cs_pin_, 1);
}

void Uc8179Display::SendCommandWithBuffer(uint8_t command, const uint8_t* data,
                                          size_t length) {
    gpio_set_level(cs_pin_, 0);
    SendCommandRaw(command);
    SendDataRaw(data, length);
    gpio_set_level(cs_pin_, 1);
}

void Uc8179Display::SendDataStream(const uint8_t* data, size_t length) {
    gpio_set_level(EPD_DC_PIN, 1);
    gpio_set_level(cs_pin_, 0);
    SendDataRaw(data, length);
    gpio_set_level(cs_pin_, 1);
}

void Uc8179Display::FillData(uint8_t value, size_t length) {
    if (length == 0) return;
    std::memset(dma_buffer_, value, kDmaChunkBytes);
    gpio_set_level(EPD_DC_PIN, 1);
    gpio_set_level(cs_pin_, 0);
    while (length > 0) {
        const size_t chunk = std::min(length, kDmaChunkBytes);
        spi_transaction_t transaction = {};
        transaction.length = chunk * 8;
        transaction.tx_buffer = dma_buffer_;
        const esp_err_t err = spi_device_polling_transmit(spi_, &transaction);
        if (err != ESP_OK) {
            ESP_LOGE(kTag, "SPI fill transfer failed: %s", esp_err_to_name(err));
            break;
        }
        length -= chunk;
    }
    gpio_set_level(cs_pin_, 1);
}

// ───────────────────────── UC8159 初始化 ─────────────────────────
// 上一版只写 0x00 PSR + 0x50 + 0x04 PON（佳显 Z31 官方示例的极简写法），
// 结果 PON 有忙窗、DRF 也有 500 ms 忙窗，但玻璃一动不动。原因是那颗 IC 的
// OTP 里只有波形，PWR（升压电压）/ TRES（分辨率）/ TCON 是零值或缺省值：
// 芯片照样走完时序、照样拉 BUSY，只是源极栅极没有电压，像素不会翻转。
//
// 本版补齐微雪 5.83 V2（UC8179）/ 佳显 T81 都在用的完整序列，并保留变体开关：
//   PWR(0x01) = 07 07 3F 3F   → VGH 20V / VGL -20V / VDH 15V / VDL -15V
//   BTST(0x06) = 17 17 17     → 升压软启动
//   TRES(0x61) = 02 88 01 E0  → 648 x 480
//   CDI(0x50) = 11 07         → VCOM + 数据间隔
//   TCON(0x60) = 22           → 栅极/源极输出模式（这三位不写，屏就是不动）
bool Uc8179Display::ConfigureUc8159(uint8_t psr, int variant) {
    psr_ = psr;
    const uint32_t flags = VariantFlags(variant);
    const uint16_t ram_w = (flags & kCfgTres800) ? 800 : static_cast<uint16_t>(kWidth);

    // VDH/VGL：03 = 12V（升压带不动 20V 时的降级方案），07 = 20V
    const uint8_t vgh = (flags & kCfgLowVgh) ? 0x03 : 0x07;
    const uint8_t pwr[] = {vgh, vgh, 0x3F, 0x3F};
    const uint8_t btst[] = {0x17, 0x17, 0x17};
    const uint8_t cdi[] = {0x11, 0x07};
    const uint8_t tres[] = {static_cast<uint8_t>(ram_w >> 8),
                            static_cast<uint8_t>(ram_w & 0xFF),
                            static_cast<uint8_t>(kHeight >> 8),
                            static_cast<uint8_t>(kHeight & 0xFF)};

    auto write_config = [&]() {
        SendCommandWithByte(0x00, psr);
        if (flags & kCfgTres) {
            SendCommandWithBuffer(0x61, tres, sizeof(tres));
        }
        SendCommandWithBuffer(0x50, cdi, sizeof(cdi));
        if (flags & kCfgTcon) {
            SendCommandWithByte(0x60, 0x22);
        }
    };

    if (flags & kCfgPwr) {
        SendCommandWithBuffer(0x01, pwr, sizeof(pwr));
        if (flags & kCfgBtst) {
            SendCommandWithBuffer(0x06, btst, sizeof(btst));
        }
    }

    bool pon_busy = false;
    if (flags & kCfgPonFirst) {
        SendCommandOnly(0x04);  // 微雪顺序：先上电，再配 PSR/TRES/CDI/TCON
        pon_busy = WaitBusyAssert(1500);
        if (pon_busy) WaitBusy(15000);
        write_config();
    } else {
        write_config();
        SendCommandOnly(0x04);
        pon_busy = WaitBusyAssert(1500);
        if (pon_busy) WaitBusy(15000);
    }

    ESP_LOGI(kTag,
             "初始化 #%d(%s) flags=0x%02lX PSR=0x%02X TRES=%ux%u VGH=%u PON忙窗=%s",
             variant, VariantName(variant), static_cast<unsigned long>(flags), psr,
             ram_w, kHeight, static_cast<unsigned>(vgh > 7 ? 20 : (vgh == 0x03 ? 12 : 20)),
             pon_busy ? "有" : "无");
    return pon_busy;
}

// ───────────────────────── 帧负载转换 ─────────────────────────
// 1bpp（81 B/行）或 4bpp（324 B/行，UC8159 原生格式：0=黑 1=白）。
size_t Uc8179Display::BuildPayload(const uint8_t* frame) {
    const bool invert = lab_.invert != 0;
    if (lab_.bpp != 4) {
        const size_t n = kFrameBytes;
        if (invert) {
            for (size_t i = 0; i < n; ++i) payload_buf_[i] = frame[i] ^ 0xFF;
        } else {
            std::memcpy(payload_buf_, frame, n);
        }
        return n;
    }
    size_t out = 0;
    for (int y = 0; y < kHeight; ++y) {
        const uint8_t* row = frame + static_cast<size_t>(y) * kStride;
        for (int x = 0; x < kWidth; x += 2) {
            uint8_t packed = 0;
            for (int k = 0; k < 2; ++k) {
                const int px = x + k;
                bool white =
                    (row[px / 8] & (0x80 >> (px % 8))) != 0;
                if (invert) white = !white;
                packed |= static_cast<uint8_t>((white ? 0x01 : 0x00) << (4 - k * 4));
            }
            payload_buf_[out++] = packed;
        }
    }
    return out;
}

void Uc8179Display::FillPattern(int pattern) {
    if (!pattern_buf_) return;
    const size_t n = kFrameBytes;
    switch (pattern) {
        case 0:  // 全黑
            std::memset(pattern_buf_, 0x00, n);
            break;
        case 1:  // 全白
            std::memset(pattern_buf_, 0xFF, n);
            break;
        case 3: {  // 32px 棋盘
            for (int y = 0; y < kHeight; ++y) {
                uint8_t* row = pattern_buf_ + static_cast<size_t>(y) * kStride;
                std::memset(row, 0x00, kStride);
                for (int x = 0; x < kWidth; ++x) {
                    const bool white = (((x / 32) + (y / 32)) & 1) != 0;
                    if (white) row[x / 8] |= static_cast<uint8_t>(0x80 >> (x % 8));
                }
            }
            break;
        }
        case 4: {  // 40px 黑边框 + 白底
            for (int y = 0; y < kHeight; ++y) {
                uint8_t* row = pattern_buf_ + static_cast<size_t>(y) * kStride;
                std::memset(row, 0xFF, kStride);
                const bool edge_row = (y < 40) || (y >= kHeight - 40);
                if (edge_row) {
                    std::memset(row, 0x00, kStride);
                    continue;
                }
                for (int x = 0; x < 40; ++x) {
                    row[x / 8] &= static_cast<uint8_t>(~(0x80 >> (x % 8)));
                    const int rx = kWidth - 1 - x;
                    row[rx / 8] &= static_cast<uint8_t>(~(0x80 >> (rx % 8)));
                }
            }
            break;
        }
        default: {  // 2 = 黑/白/黑/白 四带
            const int band = kHeight / 4;
            for (int y = 0; y < kHeight; ++y) {
                const bool dark = ((y / band) & 1) == 0;
                std::memset(pattern_buf_ + static_cast<size_t>(y) * kStride,
                            dark ? 0x00 : 0xFF, kStride);
            }
            break;
        }
    }
}

bool Uc8179Display::RefreshUc8159(const uint8_t* frame) {
    const size_t payload = BuildPayload(frame);
    const uint32_t flags = VariantFlags(lab_.variant);
    // DTM1（0x10）= 新画面。黑白模组的 DTM2（0x13）是红/彩色平面，默认不写；
    // 只有明确要试「KWR 类波形」的变体才把同一份数据也写进 0x13。
    SendCommandOnly(0x10);
    SendDataStream(payload_buf_, payload);
    if (flags & kCfgOldData) {
        SendCommandOnly(0x13);
        SendDataStream(payload_buf_, payload);
    }
    vTaskDelay(pdMS_TO_TICKS(10));

    SendCommandOnly(0x12);  // DRF
    const TickType_t t0 = xTaskGetTickCount();
    const bool ok = WaitBusyAssert(3000) && WaitBusy(kBusyTimeoutMs);
    last_busy_ms_ = (xTaskGetTickCount() - t0) * portTICK_PERIOD_MS;
    if (!ok) {
        ESP_LOGE(kTag, "刷新超时（BUSY 未释放）");
        return false;
    }
    if (last_busy_ms_ < kRealRefreshMs) {
        ESP_LOGW(kTag, "#%d(%s) 忙窗只有 %lu ms：时序走完但像素没被驱动",
                 lab_.variant, VariantName(lab_.variant),
                 static_cast<unsigned long>(last_busy_ms_));
    } else {
        ESP_LOGI(kTag, "#%d(%s) 刷新完成：bpp=%d invert=%d 忙窗 %lu ms",
                 lab_.variant, VariantName(lab_.variant), lab_.bpp, lab_.invert,
                 static_cast<unsigned long>(last_busy_ms_));
    }
    panel_awake_ = true;
    return true;
}

bool Uc8179Display::InitializePanel() {
    if (!spi_) return false;
    busy_active_level_ = 0;

    HardwareReset();
    if (ConfigureUc8159(static_cast<uint8_t>(lab_.psr), lab_.variant)) {
        ESP_LOGI(kTag, "A 座 UC8159 就绪：%dx%d CS=GPIO%d BUSY=GPIO%d",
                 kWidth, kHeight, cs_pin_, busy_pin_);
        return true;
    }

    // 少数批次模组 BUSY 高有效：翻极性再来一次，一次烧录把极性因素排掉。
    ESP_LOGW(kTag, "PON 无忙窗 → 按 BUSY 高有效再试一次");
    busy_active_level_ = 1;
    HardwareReset();
    if (ConfigureUc8159(static_cast<uint8_t>(lab_.psr), lab_.variant)) {
        ESP_LOGW(kTag, "识别为 UC8159（BUSY 高有效）");
        return true;
    }
    ESP_LOGE(kTag, "两种极性都没有 PON 忙窗：面板没供电/没接触");
    return false;
}

void Uc8179Display::SleepPanel() {
    SendCommandOnly(0x02);  // POF：断电，RAM 与画面保留
    WaitBusy(10000);
    panel_awake_ = false;
}

bool Uc8179Display::Init() {
    if (!spi_ || !mutex_ || !dma_buffer_ || !pattern_buf_ || !payload_buf_) {
        return false;
    }
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);
    const bool ok = InitializePanel();
    if (ok) {
        panel_awake_ = true;
        SleepPanel();
    }
    available_ = ok;
    xSemaphoreGive(mutex_);
    ESP_LOGI(kTag, "FPC1 黑白屏探测 %s (CS=%d BUSY=%d)",
             available_ ? "通过" : "失败", cs_pin_, busy_pin_);
    return available_;
}

bool Uc8179Display::ShowFrame(const uint8_t* frame) {
    if (!spi_ || !frame) return false;
    if (refreshing_.exchange(true)) {
        ESP_LOGW(kTag, "上一帧还没刷完");
        return false;
    }
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);
    const bool ok = InitializePanel() && RefreshUc8159(frame);
    if (panel_awake_) SleepPanel();
    xSemaphoreGive(mutex_);
    refreshing_.store(false);
    return ok;
}

bool Uc8179Display::ShowTestPattern(int pattern) {
    if (!pattern_buf_) return false;
    FillPattern(pattern);
    return ShowFrame(pattern_buf_);
}

int Uc8179Display::LabSweep(int hold_ms) {
    if (!pattern_buf_) return 0;
    FillPattern(2);  // 四带：一动就能在屏幕上认出来
    const LabConfig saved = lab_;
    int driven = 0;
    int best_variant = -1;
    uint32_t best_busy = 0;

    ESP_LOGW(kTag, "==== 消融开始：%d 个变体 × bpp=1，每帧停 %d ms ====",
             kNumVariants, hold_ms);
    for (int variant = 0; variant < kNumVariants; ++variant) {
        lab_.variant = variant;
        lab_.bpp = 1;
        lab_.invert = 0;
        ESP_LOGW(kTag, "---- #%d %s ----", variant, VariantName(variant));
        const bool ok = ShowFrame(pattern_buf_);
        if (ok && last_busy_ms_ >= kRealRefreshMs) ++driven;
        if (last_busy_ms_ > best_busy) {
            best_busy = last_busy_ms_;
            best_variant = variant;
        }
        ESP_LOGW(kTag, "---- #%d %s：ok=%d 忙窗 %lu ms ----", variant,
                 VariantName(variant), ok ? 1 : 0,
                 static_cast<unsigned long>(last_busy_ms_));
        vTaskDelay(pdMS_TO_TICKS(hold_ms));
    }

    ESP_LOGW(kTag, "==== 消融结果：%d/%d 个变体忙窗 ≥%lu ms；最长 #%d %s %lu ms ====",
             driven, kNumVariants, static_cast<unsigned long>(kRealRefreshMs),
             best_variant, best_variant >= 0 ? VariantName(best_variant) : "-",
             static_cast<unsigned long>(best_busy));

    // 忙窗最长的那个再用 4bpp 跑一次：如果面板是 UC8159 原生彩色帧格式，
    // 1bpp 数据会被解释成乱码，4bpp 才是它认的。
    if (best_variant >= 0) {
        lab_.variant = best_variant;
        lab_.bpp = 4;
        ESP_LOGW(kTag, "---- #%d %s + 4bpp ----", best_variant,
                 VariantName(best_variant));
        ShowFrame(pattern_buf_);
        ESP_LOGW(kTag, "---- #%d + 4bpp 忙窗 %lu ms ----", best_variant,
                 static_cast<unsigned long>(last_busy_ms_));
        vTaskDelay(pdMS_TO_TICKS(hold_ms));
    }

    lab_ = saved;
    FillPattern(2);

    // 如果某个变体真的跑出了全刷级别的忙窗（≥1.5 s），说明波形确实被选中了，
    // 直接把它固化下来，省掉手动 lab_set 这一步。
    if (best_variant >= 0 && best_busy >= 1500) {
        LabConfig cfg = saved;
        cfg.variant = best_variant;
        cfg.bpp = 1;
        cfg.invert = 0;
        lab_ = cfg;
        SaveLabConfig();
        ESP_LOGW(kTag, "已自动采用 #%d %s（忙窗 %lu ms）并写入 NVS", best_variant,
                 VariantName(best_variant),
                 static_cast<unsigned long>(best_busy));
    }
    return driven;
}

void Uc8179Display::LabHvProbe(int seconds) {
    if (!pattern_buf_) return;
    const TickType_t end = xTaskGetTickCount() + pdMS_TO_TICKS(seconds * 1000);
    int round = 0;
    while (xTaskGetTickCount() < end) {
        FillPattern((round++ & 1) ? 1 : 0);
        ShowFrame(pattern_buf_);
        vTaskDelay(pdMS_TO_TICKS(1200));
    }
    ESP_LOGW(kTag, "HV 探测结束（%d 轮）", round);
}

void Uc8179Display::Sleep() {
    if (!spi_ || !mutex_) return;
    EpaperBusGuard bus_guard;
    xSemaphoreTake(mutex_, portMAX_DELAY);
    if (panel_awake_) SleepPanel();
    xSemaphoreGive(mutex_);
}
