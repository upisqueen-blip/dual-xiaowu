#include "panel_probe.h"

#include <algorithm>
#include <cstring>

#include <driver/gpio.h>
#include <driver/spi_master.h>
#include <esp_heap_caps.h>
#include <esp_log.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>

#include "config.h"
#include "epaper_bus_lock.h"

// 单座深度诊断（bring-up 用）。
//
// 背景：一块 5.83" 三色屏先后插在 A 座（CS39/BUSY40，配 JD79665 四色屏已实测
// 能正常出图的那一座）和 B 座（CS9/BUSY12），两块座表现完全一样：
//   PON 后低电平 0/30、DRF 后 25 s 内 0 次翻转、BUSY 恒为 1。
// 也就是说这块屏和「座上什么都没插」在电学上无法区分。
//
// 本探针分三步，一步比一步更硬：
//   Phase A【决定性】BUSY 线到底有没有被面板驱动。
//        把 BUSY 配成输入 + 上拉读一次，再配成输入 + 下拉读一次。
//        · 悬空的线：上拉读到 1、下拉读到 0（被电阻拉走）
//        · 面板推挽输出的线：两种配置读到同一个电平（面板把线顶住了）
//        这是唯一不依赖任何协议、也不依赖面板是否响应的「在座检测」。
//   Phase B  RST 拉低 / 拉高两个状态采样 BUSY，看复位有没有引起变化。
//   Phase C  6 种协议各发一遍（UC8179 单发 PON ×3 种 SPI 时序、SSD1683 软复位、
//        JD79665 上电、UC8179 完整参数）。任何 UC81xx 收到 0x04 都会把 BUSY
//        拉低约 150 ms，所以这一层只考「命令有没有进 IC」，与波形无关。
//
// 注意 tick：CONFIG_FREERTOS_HZ=100，pdMS_TO_TICKS(2) == 0，旧的 2 ms 采样
// 实际是「不等待」，150 ms 的 PON 忙窗会被整段漏掉。这里统一用至少 1 tick
// （10 ms），保证采样真的覆盖了时间。

namespace {

constexpr char kTag[] = "PanelProbe";

constexpr int kWidth = 648;
constexpr int kHeight = 480;
constexpr size_t kChunk = 4096;

spi_device_handle_t g_spi_m0 = nullptr;    // mode 0, EPD_SPI_CLOCK_HZ
spi_device_handle_t g_spi_m3 = nullptr;    // mode 3, EPD_SPI_CLOCK_HZ
spi_device_handle_t g_spi_slow = nullptr;  // mode 0, 200 kHz
spi_device_handle_t g_cur = nullptr;       // 当前测试用的句柄
uint8_t* g_dma = nullptr;

// 100 Hz tick 下 pdMS_TO_TICKS(1..9) 都是 0，会变成「不等待」。至少给 1 tick。
void SleepMs(uint32_t ms) {
    TickType_t ticks = pdMS_TO_TICKS(ms);
    if (ticks == 0) ticks = 1;
    vTaskDelay(ticks);
}

bool AddDevice(int mode, int clock_hz, spi_device_handle_t* out) {
    spi_device_interface_config_t dev = {};
    dev.clock_speed_hz = clock_hz;
    dev.mode = mode;
    dev.spics_io_num = -1;
    dev.queue_size = 2;
    const esp_err_t err = spi_bus_add_device(EPD_SPI_NUM, &dev, out);
    if (err != ESP_OK) {
        ESP_LOGE(kTag, "spi_bus_add_device(mode=%d, %d Hz) 失败: %s", mode,
                 clock_hz, esp_err_to_name(err));
        *out = nullptr;
        return false;
    }
    return true;
}

bool EnsureReady() {
    if (g_spi_m0 == nullptr) {
        AddDevice(0, EPD_SPI_CLOCK_HZ, &g_spi_m0);
        AddDevice(3, EPD_SPI_CLOCK_HZ, &g_spi_m3);
        AddDevice(0, 200 * 1000, &g_spi_slow);
    }
    if (g_dma == nullptr) {
        g_dma = static_cast<uint8_t*>(
            heap_caps_malloc(kChunk, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL));
    }
    g_cur = g_spi_m0;
    if (g_spi_m0 == nullptr || g_dma == nullptr) {
        ESP_LOGE(kTag, "SPI 设备或 DMA 缓冲创建失败（m0=%p dma=%p），探针无法运行",
                 g_spi_m0, g_dma);
        return false;
    }
    return true;
}

void Cmd(gpio_num_t cs, uint8_t command) {
    gpio_set_level(EPD_DC_PIN, 0);
    gpio_set_level(cs, 0);
    spi_transaction_t t = {};
    t.length = 8;
    t.tx_buffer = &command;
    spi_device_polling_transmit(g_cur, &t);
    gpio_set_level(cs, 1);
}

void CmdData(gpio_num_t cs, uint8_t command, const uint8_t* data, size_t length) {
    gpio_set_level(EPD_DC_PIN, 0);
    gpio_set_level(cs, 0);
    spi_transaction_t t = {};
    t.length = 8;
    t.tx_buffer = &command;
    spi_device_polling_transmit(g_cur, &t);
    gpio_set_level(EPD_DC_PIN, 1);
    while (length > 0) {
        const size_t chunk = std::min(length, kChunk);
        std::memcpy(g_dma, data, chunk);
        spi_transaction_t d = {};
        d.length = chunk * 8;
        d.tx_buffer = g_dma;
        spi_device_polling_transmit(g_cur, &d);
        data += chunk;
        length -= chunk;
    }
    gpio_set_level(cs, 1);
}

void CmdByte(gpio_num_t cs, uint8_t command, uint8_t value) {
    CmdData(cs, command, &value, 1);
}

// ---- Phase A：在座检测 ----

struct LineState {
    int with_pullup = 1;
    int with_pulldown = 1;
};

int ReadWithPull(gpio_num_t pin, bool pullup) {
    gpio_config_t io = {};
    io.pin_bit_mask = 1ULL << pin;
    io.mode = GPIO_MODE_INPUT;
    io.pull_up_en = pullup ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE;
    io.pull_down_en = pullup ? GPIO_PULLDOWN_DISABLE : GPIO_PULLDOWN_ENABLE;
    if (gpio_config(&io) != ESP_OK) return -1;
    SleepMs(10);  // 让内部上下拉把线拉稳
    int ones = 0;
    for (int i = 0; i < 6; ++i) {
        if (gpio_get_level(pin)) ++ones;
        SleepMs(10);
    }
    return ones >= 3 ? 1 : 0;
}

LineState ProbeLine(gpio_num_t pin) {
    LineState st;
    st.with_pullup = ReadWithPull(pin, true);
    st.with_pulldown = ReadWithPull(pin, false);
    return st;
}

const char* LineVerdict(const LineState& st) {
    if (st.with_pullup == 1 && st.with_pulldown == 0) return "悬空（没有东西在驱动这根线）";
    if (st.with_pullup == 1 && st.with_pulldown == 1) return "被顶在高（面板在驱动）";
    if (st.with_pullup == 0 && st.with_pulldown == 0) return "被压在低（面板在驱动）";
    if (st.with_pullup < 0 || st.with_pulldown < 0) return "引脚配置失败";
    return "电平跳动（异常）";
}

void RestoreBusyInput(gpio_num_t pin) {
    gpio_config_t io = {};
    io.pin_bit_mask = 1ULL << pin;
    io.mode = GPIO_MODE_INPUT;
    io.pull_up_en = GPIO_PULLUP_ENABLE;
    gpio_config(&io);
}

// ---- 采样 ----

struct BusyStat {
    int edges = 0;
    int lows = 0;
    int samples = 0;
    int last = 1;
};

BusyStat SampleBusy(gpio_num_t busy, uint32_t duration_ms) {
    BusyStat stat;
    int last = gpio_get_level(busy);
    stat.last = last;
    for (uint32_t elapsed = 0; elapsed < duration_ms; elapsed += 10) {
        SleepMs(10);
        const int level = gpio_get_level(busy);
        if (level != last) {
            ++stat.edges;
            last = level;
        }
        if (level == 0) ++stat.lows;
        ++stat.samples;
    }
    stat.last = last;
    return stat;
}

void ResetPanel() {
    gpio_set_level(EPD_RST_PIN, 0);
    SleepMs(20);
    gpio_set_level(EPD_RST_PIN, 1);
    SleepMs(20);
}

enum class Case {
    kUc8179PonOnly,
    kUc8179PonOnlyMode3,
    kUc8179PonOnlySlow,
    kUc8179Full,
    kSsd1683,
    kJd79665,
};

const char* CaseName(Case c) {
    switch (c) {
        case Case::kUc8179PonOnly: return "UC8179 只发PON(mode0 1MHz)";
        case Case::kUc8179PonOnlyMode3: return "UC8179 只发PON(mode3 1MHz)";
        case Case::kUc8179PonOnlySlow: return "UC8179 只发PON(mode0 200kHz)";
        case Case::kUc8179Full: return "UC8179 完整参数+PON";
        case Case::kSsd1683: return "SSD1683 软复位(0x12)";
        case Case::kJd79665: return "JD79665 上电+全刷";
    }
    return "?";
}

void PowerDown(gpio_num_t cs, Case c) {
    // 只管把 IC 送回睡眠，避免一次诊断把面板留在升压态。
    switch (c) {
        case Case::kSsd1683:
            CmdByte(cs, 0x22, 0x03);
            Cmd(cs, 0x20);
            break;
        case Case::kUc8179PonOnly:
        case Case::kUc8179PonOnlyMode3:
        case Case::kUc8179PonOnlySlow:
        case Case::kUc8179Full:
            CmdByte(cs, 0x50, 0xF7);
            Cmd(cs, 0x02);
            CmdByte(cs, 0x07, 0xA5);
            break;
        case Case::kJd79665:
            CmdByte(cs, 0x02, 0x00);
            break;
    }
}

bool RunCase(gpio_num_t cs, gpio_num_t busy, Case c, BusyStat* out,
             uint32_t* reset_busy_ms) {
    if (c == Case::kUc8179PonOnlyMode3) {
        g_cur = g_spi_m3;
    } else if (c == Case::kUc8179PonOnlySlow) {
        g_cur = g_spi_slow;
    } else {
        g_cur = g_spi_m0;
    }
    if (g_cur == nullptr) return false;

    gpio_set_level(cs, 1);
    ResetPanel();

    // 复位释放后模组的自检窗口：正常面板会在这里拉低 BUSY。
    const BusyStat after_reset = SampleBusy(busy, 300);
    *reset_busy_ms = static_cast<uint32_t>(after_reset.lows) * 10;

    switch (c) {
        case Case::kUc8179PonOnly:
        case Case::kUc8179PonOnlyMode3:
        case Case::kUc8179PonOnlySlow:
            Cmd(cs, 0x04);  // PON：UCK81xx 必然拉低 BUSY ~150 ms
            break;
        case Case::kUc8179Full: {
            CmdByte(cs, 0x00, 0x0F);
            const uint8_t tres[4] = {0x02, 0x88, 0x01, 0xE0};  // 648 x 480
            CmdData(cs, 0x61, tres, sizeof(tres));
            CmdByte(cs, 0x50, 0x97);
            CmdByte(cs, 0x60, 0x22);
            Cmd(cs, 0x04);
            break;
        }
        case Case::kSsd1683: {
            Cmd(cs, 0x12);  // SW Reset：IC 内部 OTP 装载，BUSY 会动
            const uint8_t tres[3] = {0x01, 0xDF, 0x01};  // 479
            CmdData(cs, 0x01, tres, sizeof(tres));
            CmdByte(cs, 0x3C, 0x05);
            CmdByte(cs, 0x18, 0x80);
            CmdByte(cs, 0x11, 0x03);
            const uint8_t xr[2] = {0x00, 0x50};
            CmdData(cs, 0x44, xr, sizeof(xr));
            const uint8_t yr[4] = {0x00, 0x00, 0xDF, 0x01};
            CmdData(cs, 0x45, yr, sizeof(yr));
            break;
        }
        case Case::kJd79665: {
            Cmd(cs, 0x04);
            const uint8_t tres[4] = {0x02, 0x88, 0x01, 0xE0};
            CmdData(cs, 0x61, tres, sizeof(tres));
            for (int i = 0; i < 2; ++i) {
                Cmd(cs, i == 0 ? 0x10 : 0x13);
                for (int p = 0; p < 2; ++p) {
                    std::memset(g_dma, 0xFF, kChunk);
                    gpio_set_level(EPD_DC_PIN, 1);
                    gpio_set_level(cs, 0);
                    spi_transaction_t d = {};
                    d.length = kChunk * 8;
                    d.tx_buffer = g_dma;
                    spi_device_polling_transmit(g_cur, &d);
                    gpio_set_level(cs, 1);
                }
            }
            Cmd(cs, 0x12);
            break;
        }
    }

    // PON 忙窗 150 ms、DRF 首帧更久，2 s 足够判定「有没有反应」。
    *out = SampleBusy(busy, 2000);
    PowerDown(cs, c);
    return true;
}

void ProbeTask(void*) {
    // 挪到开机 4 s 之后再跑：构造函数里跑的话，日志落在串口刚起来的头几百毫秒，
    // 抓日志时最容易被截掉（上一版就是这样，看不到任何输出）。
    vTaskDelay(pdMS_TO_TICKS(4000));
    RunPanelBringUpProbe();
    vTaskDelete(nullptr);
}

}  // namespace

void StartPanelBringUpProbeTask() {
    ESP_LOGW(kTag, "开机 4 s 后自动运行单座深度诊断：CS=GPIO%d BUSY=GPIO%d",
             EPD_CS_PIN, EPD_BUSY_PIN);
    xTaskCreate(ProbeTask, "panel_probe", 8192, nullptr, 3, nullptr);
}

void RunPanelBringUpProbe() {
    const gpio_num_t cs = EPD_CS_PIN;
    const gpio_num_t busy = EPD_BUSY_PIN;
    const gpio_num_t other_busy = EPD_COLOR_BUSY_PIN;

    ESP_LOGW(kTag, "==== 单座深度诊断开始：CS=GPIO%d BUSY=GPIO%d（约 35 s，不需要联网）====",
             cs, busy);
    ESP_LOGW(kTag,
             "座子标准 24pin 脚序（网表逐脚核对）：9=BUSY 10=RST 11=DC 12=CS "
             "13=CLK 14=DIN 15/16=VDD3V3 8/17=GND 2=GDR 3=RESE 21=PREVGH 23=PREVGL");

    if (!EnsureReady()) return;
    EpaperBusGuard bus_guard;

    // ---------- Phase A：BUSY 线到底有没有人驱动 ----------
    // 这一步不碰 SPI、不依赖协议，是纯粹的「面板在不在座、有没有供电」。
    const LineState main_line = ProbeLine(busy);
    ESP_LOGW(kTag, "[PhaseA 在座检测] BUSY=GPIO%d：上拉读 %d，下拉读 %d → %s", busy,
             main_line.with_pullup, main_line.with_pulldown, LineVerdict(main_line));
    const bool main_driven = !(main_line.with_pullup == 1 && main_line.with_pulldown == 0);

    if (other_busy != busy) {
        const LineState other_line = ProbeLine(other_busy);
        ESP_LOGI(kTag, "[PhaseA 对照] 另一座 BUSY=GPIO%d：上拉读 %d，下拉读 %d → %s",
                 other_busy, other_line.with_pullup, other_line.with_pulldown,
                 LineVerdict(other_line));
        RestoreBusyInput(other_busy);
    }
    RestoreBusyInput(busy);

    // ---------- Phase A2：复位瞬间再测一次 ----------
    // 睡眠中的面板可能把 BUSY 置成高阻，PhaseA 会误判成「悬空」。但复位释放后
    // 的几百毫秒里 IC 在自检，会把 BUSY 主动拉住。所以这时候用「上拉读」再看
    // 一眼：读到 0 就证明面板在座并且活着。
    gpio_set_level(EPD_DC_PIN, 1);
    gpio_set_level(cs, 1);
    gpio_set_level(EPD_RST_PIN, 0);
    SleepMs(20);
    gpio_set_level(EPD_RST_PIN, 1);
    const int rst_release_pullup = ReadWithPull(busy, true);
    ESP_LOGW(kTag, "[PhaseA2 复位瞬间] RST 释放后用上拉读 GPIO%d = %d → %s", busy,
             rst_release_pullup,
             rst_release_pullup == 0 ? "面板把 BUSY 拉低了（在座且活着）"
                                     : "没拉动（在座检测仍为悬空）");
    RestoreBusyInput(busy);

    // ---------- Phase B：复位前后 BUSY 有没有变化 ----------
    gpio_set_level(EPD_RST_PIN, 0);
    const BusyStat rst_low = SampleBusy(busy, 300);
    gpio_set_level(EPD_RST_PIN, 1);
    const BusyStat rst_high = SampleBusy(busy, 800);
    ESP_LOGW(kTag,
             "[PhaseB 复位] RST=0: 翻转=%d 低=%d/%d 末值=%d；RST=1: 翻转=%d 低=%d/%d 末值=%d",
             rst_low.edges, rst_low.lows, rst_low.samples, rst_low.last,
             rst_high.edges, rst_high.lows, rst_high.samples, rst_high.last);

    // ---------- Phase C：6 种协议 ----------
    constexpr int kCaseCount = 6;
    const Case cases[kCaseCount] = {
        Case::kUc8179PonOnly,     Case::kUc8179PonOnlyMode3,
        Case::kUc8179PonOnlySlow, Case::kUc8179Full,
        Case::kSsd1683,           Case::kJd79665,
    };
    bool any = false;
    for (int i = 0; i < kCaseCount; ++i) {
        BusyStat stat;
        uint32_t reset_busy_ms = 0;
        if (!RunCase(cs, busy, cases[i], &stat, &reset_busy_ms)) continue;
        const bool responded = stat.lows > 0 || stat.edges > 0;
        any |= responded;
        ESP_LOGW(kTag,
                 "[%d/%d] %-26s 复位忙=%lu ms | 采样 翻转=%d 低=%d/%d 末值=%d => %s",
                 i + 1, kCaseCount, CaseName(cases[i]),
                 static_cast<unsigned long>(reset_busy_ms), stat.edges, stat.lows,
                 stat.samples, stat.last, responded ? "有响应" : "无响应");
    }

    // ---------- 结论 ----------
    if (any) {
        ESP_LOGW(kTag, "==== 诊断结束：有 case 拿到忙窗 —— 面板是活的，按「有响应」那一行的协议配驱动 ====");
    } else if (!main_driven && rst_release_pullup != 0) {
        ESP_LOGE(kTag, "==== 诊断结束：BUSY(GPIO%d) 悬空 + 6 个 case 全无忙窗 ====", busy);
        ESP_LOGE(kTag, "结论：面板的 BUSY 输出没有接到这颗 GPIO —— FPC 没接触到、插反了面，或屏没供电。");
        ESP_LOGE(kTag, "这属于硬件链路，改驱动不可能点亮。同一座换四色屏可正常出图，说明座子本身是好的。");
        ESP_LOGE(kTag, "下一步（断电操作）：① 对比两块屏 FPC 金手指的「触点面」是否同向（上接/下接）；"
                       "② 数脚数与间距；③ 插到底并压紧压条后重新上电看本日志。");
    } else {
        ESP_LOGE(kTag, "==== 诊断结束：BUSY 有驱动、但 6 个 case 全无忙窗 ====");
        ESP_LOGE(kTag, "结论：面板上电了，但没有接受任何一套初始化命令 —— 可能是别的 IC 型号，"
                       "或这块屏已损坏。请把这块屏的型号丝印/背面标签拍给我，我按型号换序列。");
    }
    ESP_LOGW(kTag, "==== 诊断结束，随后按正常流程开机 ====");
}
