#ifndef _BOARD_CONFIG_H_
#define _BOARD_CONFIG_H_

#include <driver/gpio.h>
#include <driver/spi_master.h>
#include <hal/adc_types.h>

#define AUDIO_INPUT_SAMPLE_RATE  24000
#define AUDIO_OUTPUT_SAMPLE_RATE 24000

// ES8311 + NS4150B pins from 8311_main_1.
#if !CONFIG_SSD2683ZA_AUDIO_MAX98357_ICS43434
#define AUDIO_CODEC_I2C_SDA_PIN GPIO_NUM_13
#define AUDIO_CODEC_I2C_SCL_PIN GPIO_NUM_14
#define AUDIO_I2S_GPIO_MCLK     GPIO_NUM_21
#define AUDIO_I2S_GPIO_BCLK     GPIO_NUM_18
#define AUDIO_I2S_GPIO_WS       GPIO_NUM_16
#define AUDIO_I2S_GPIO_DOUT     GPIO_NUM_15
#define AUDIO_I2S_GPIO_DIN      GPIO_NUM_17
// PA (NS4150B CTRL) is connected to GPIO38 and pulled down by R27=100k.
// GPIO38 is a usable GPIO on ESP32-S3R8; Octal PSRAM uses GPIO33-GPIO37.
// Keep PA control outside esp_codec_dev and hold it high continuously. This
// matches the standalone board test and avoids the codec input state toggling
// the amplifier while WakeNet keeps the ADC open.
#define AUDIO_CODEC_PA_CTRL_PIN GPIO_NUM_38
#define AUDIO_CODEC_PA_PIN      GPIO_NUM_NC
#define AUDIO_CODEC_PA_VOLTAGE  3.3f
#define AUDIO_CODEC_ES8311_ADDR ES8311_CODEC_DEFAULT_ADDR
#elif CONFIG_SSD2683ZA_AUDIO_MAX98357_ICS43434
// MAX98357A speaker + ZTS6216/ICS-43434 digital microphone from 98357_main_3.
// The speaker and microphone use independent clocks/controllers. The
// microphone LR pin is tied low, selecting its left I2S slot.
#define AUDIO_SPK_I2S_GPIO_BCLK GPIO_NUM_15
#define AUDIO_SPK_I2S_GPIO_WS   GPIO_NUM_16
#define AUDIO_SPK_I2S_GPIO_DOUT GPIO_NUM_14
#define AUDIO_SPK_SD_MODE_PIN   GPIO_NUM_13
#define AUDIO_MIC_I2S_GPIO_SCK  GPIO_NUM_21
#define AUDIO_MIC_I2S_GPIO_WS   GPIO_NUM_17
#define AUDIO_MIC_I2S_GPIO_DIN  GPIO_NUM_18
#else
#error "Select one SSD2683ZA audio hardware configuration"
#endif

#define KEY_UP_GPIO       GPIO_NUM_0
#define KEY_DOWN_GPIO     GPIO_NUM_46
#define KEY_OK_GPIO       GPIO_NUM_45
#define BOOT_BUTTON_GPIO  KEY_UP_GPIO

// VBAT 经分压电阻网络采样到 GPIO7 = ADC1_CH6。
// 电池电压 = ADC引脚电压 * (上电阻 + 下电阻) / 下电阻
//   - 100k / 100k -> 2:1（4.2V 满电时引脚 2.1V）
//   - 200k / 100k -> 3:1（4.2V 满电时引脚 1.4V，更省电、更安全）
// 若实际板子用 200k 上电阻，把 BATTERY_UPPER_RESISTOR 改成 200.0f 即可。
// 开机后可看 BatteryAdc 日志（ADC pin=xxmV -> battery=xxmV -> xx%）核对。
#define BATTERY_ADC_UNIT       ADC_UNIT_1
#define BATTERY_ADC_CHANNEL    ADC_CHANNEL_6
#define BATTERY_UPPER_RESISTOR 100.0f
#define BATTERY_LOWER_RESISTOR 100.0f

// 24-pin e-paper connector mapping from the board schematic:
//   DIN  (MOSI) -> GPIO6
//   CLK  (SCK)  -> GPIO8
//   CS2 (FPC1)  -> GPIO39
//   DC          -> GPIO10
//   RST         -> GPIO11
//   BUSY2 (FPC1)-> GPIO40
//
// 双排座（docs/eda/Netlist_schematic_main_1_2026-09-15.net）：
//   两个 24pin 座共享 DIN/CLK/DC/RST，CS 与 BUSY 独立：
//     FPC1: CS2=GPIO39, BUSY2=GPIO40  -> 黑白快刷屏 SSD1619（对话信息屏）
//     FPC2: CS1=GPIO9,  BUSY1=GPIO12  -> 彩色屏（menuconfig 选 3-color SSD1683
//                                      BWR 或 4-color SSD2683ZA BWRY；相册/InkSight）
//   每路座子各配独立 GDR/RESE 升压泵（面板驱动芯片自管理，无需 MCU 控制）。
// GPIO6/8/9/10/11/12 and the PA control on GPIO38 are available GPIOs on
// this ESP32-S3R8 board configuration.
#define EPD_SPI_NUM   SPI3_HOST
#define EPD_MOSI_PIN  GPIO_NUM_6
#define EPD_SCK_PIN   GPIO_NUM_8
#define EPD_DC_PIN    GPIO_NUM_10
#define EPD_RST_PIN   GPIO_NUM_11

// 墨水屏 SPI 时钟。5.83" 模组的 FPC 比 4.2" 长得多，4 MHz 在长排线上容易出现
// 边沿塌陷 → 命令位被采错，症状是"面板上电、复位有反应，但一条命令都不生效"。
// 点亮阶段先降到 1 MHz；确认能出图后再逐档往上调（1 → 2 → 4 MHz）。
#ifndef EPD_SPI_CLOCK_HZ
#define EPD_SPI_CLOCK_HZ (1 * 1000 * 1000)
#endif

// 复位后等面板自检结束的上限。模组 RST 释放后会把 BUSY 拉低几百毫秒，这段
// 时间发的命令会被丢弃；必须等它回到空闲再发初始化序列。
#ifndef EPD_RESET_IDLE_TIMEOUT_MS
#define EPD_RESET_IDLE_TIMEOUT_MS 3000
#endif

// ---- A 座：主信息屏（对话 + 学习）用的那一套 CS/BUSY ----
// 这里只表达「A 座驱动挂在哪两根脚上」，默认值是原理图 FPC2（CS1/BUSY1 =
// GPIO9/GPIO12）。实际插屏位置会随 EPD_PANEL_SOCKET_SWAP 对调，见下方说明。
// 共用 DIN=GPIO6 CLK=GPIO8 DC=GPIO10 RST=GPIO11。
#define EPD_CS_PIN    GPIO_NUM_9
#define EPD_BUSY_PIN  GPIO_NUM_12

// ---- B 座：彩色图像屏（menuconfig 选 3-color SSD1683 BWR 或 4-color SSD2683ZA
//      BWRY；相册 / InkSight，驱动随 FPC2_PANEL_COLORS 切换）----
#define EPD_COLOR_CS_PIN   GPIO_NUM_39
#define EPD_COLOR_BUSY_PIN GPIO_NUM_40

// ---- 座号对调（bring-up 交叉验证用）----
// 1 = 把「A 座驱动」挪到 CS39/BUSY40，「B 座驱动」挪到 CS9/BUSY12。
//
// 用途：CS39/BUSY40 这一座配 JD79665 已经实测能点亮四色屏，是硬件上唯一
// 「确定没问题的座」。把三色屏插到这一座，就能把故障域一分为二：
//   · 三色屏在这里能点亮 → UC8179 驱动 + 面板都正常，问题在 CS9/12 座子链路
//     （FPC 排线、连接器、升压网络）；
//   · 三色屏在这里仍然全无反应 → 问题在面板本体或 UC8179 的初始化参数，
//     与座子无关，不必再折腾 FPC2。
//
// 只改 GPIO 归属，不改「哪个座用什么协议」——EPD_A_PANEL_IC / EPD_B_PANEL_IC
// 保持不变，所以所有 #if 分支和编译期校验都不用动。
#ifndef EPD_PANEL_SOCKET_SWAP
// 0 = 按原理图固定：A 座（黑白）→ CS=GPIO9 / BUSY=GPIO12（原理图 FPC2）；
//     B 座（彩色）→ CS=GPIO39 / BUSY=GPIO40（原理图 FPC1）。
//     当前实物即此接法（E042A255 黑白 + SSD2683ZA 四色），不要再对调。
// 1 = 两座对调，仅用于把一块屏插到另一个座交叉验证排线/座子链路。
#define EPD_PANEL_SOCKET_SWAP 0  // 交叉验证已结束，恢复按原理图接线
#endif

#if EPD_PANEL_SOCKET_SWAP
#undef EPD_CS_PIN
#undef EPD_BUSY_PIN
#undef EPD_COLOR_CS_PIN
#undef EPD_COLOR_BUSY_PIN
#define EPD_CS_PIN         GPIO_NUM_39
#define EPD_BUSY_PIN       GPIO_NUM_40
#define EPD_COLOR_CS_PIN   GPIO_NUM_9
#define EPD_COLOR_BUSY_PIN GPIO_NUM_12
#endif

// ---- 空座开关：1 = 彩色图像屏那座没有插屏 ----
// 置 1 时跳过多屏刷新里的 B 座取图与全刷：那块屏不在座，驱动拿不到任何忙窗，
// 每轮都要白等 30 s，还会把日志刷满"BUSY did not assert"。驱动对象照旧创建，
// 但不再向其发刷新命令。插回屏幕后改回 0。
#ifndef EPD_COLOR_SOCKET_EMPTY
// 0 = B 座插着 4.2" 四色 SSD2683ZA，正常初始化并刷新；
// 1 = B 座空置（只验单屏时用），板级不会向该座发任何命令。
#define EPD_COLOR_SOCKET_EMPTY 0  // 当前实物：B 座有四色屏
#endif

// ---- 两个 24pin 座的唯一真值（S3双屏幕_PCB_Main_1_2026-11-01.net 逐脚核对）----
//   共用：DIN=GPIO6(U7-11)  CLK=GPIO8(U7-13)  DC=GPIO10(U7-15)  RST=GPIO11(U7-16)
//   原理图 FPC1：CS2=U7-44=GPIO39，BUSY2=U7-45=GPIO40  ← 四色屏常驻这个座
//   原理图 FPC2：CS1=U7-14=GPIO9， BUSY1=U7-17=GPIO12  ← 黑白/三色屏常驻这个座
// 注意：下面 *_FPC1 / *_FPC2 两个别名是历史命名，和原理图座号相反（*_FPC1 实际是
// 原理图 FPC2），只因为 ssd1619_display 的探测逻辑按旧顺序取用，暂不改名。
// 判断"哪块屏在哪个座"一律看 GPIO 号，不看座号。
#ifndef EPD_CS_PIN_FPC1
#define EPD_CS_PIN_FPC1    EPD_CS_PIN
#endif
#ifndef EPD_BUSY_PIN_FPC1
#define EPD_BUSY_PIN_FPC1  EPD_BUSY_PIN
#endif
#ifndef EPD_CS_PIN_FPC2
#define EPD_CS_PIN_FPC2    EPD_COLOR_CS_PIN
#endif
#ifndef EPD_BUSY_PIN_FPC2
#define EPD_BUSY_PIN_FPC2  EPD_COLOR_BUSY_PIN
#endif

// A 座（EPD_CS_PIN/EPD_BUSY_PIN，默认 CS=GPIO9 / BUSY=GPIO12，即原理图 FPC2）
// 插什么面板：2 / 3 / 4 对应
//   2 = SSD1619 黑白快刷（1bpp BMP，本地 LVGL 快刷）
//   3 = UC1679 / SSD1683 三色 BWR（两平面，全刷 20~30 s）
//   4 = SSD2683ZA 四色 BWRY（2bpp packed，全刷）
// 后台「屏幕规格 → A 屏面板色彩」独立选择，两者必须与实物一致：
// 后台决定按几色出图，这个宏决定用哪个驱动把帧送上玻璃。
// 换屏只改这一个数字，三种驱动代码都在。
#ifndef EPD_A_PANEL_COLORS
#  if defined(CONFIG_FPC1_PANEL_583)
// 仅当 menuconfig 把 FPC1 选成 5.83" 时进入：FPC1 换 5.83" 黑白快刷屏 UC8159
//   （648x480，1bpp）。此时取 2，配合 EPD_A_PANEL_IC = EPD_IC_UC8179，
//   走板级里那条 "5.83\" 黑白快刷（UC8159C/IL0371 兼容）" 分支 → Uc8179Display。
//   4.2" 实物（E042A255 黑白）走下面的 #else，即 SSD1619 单色路径。
//   换回四色 JD79665CA 时把这里改回 4；换回三色 UC8179 时改 3。
#    define EPD_A_PANEL_COLORS 2
#  else
#    define EPD_A_PANEL_COLORS 2
#  endif
#endif
#if EPD_A_PANEL_COLORS != 2 && EPD_A_PANEL_COLORS != 3 && EPD_A_PANEL_COLORS != 4
#error "EPD_A_PANEL_COLORS 只能是 2 / 3 / 4"
#endif

// 双屏配置开关：1 = FPC1 快刷屏 + FPC2 SSD2683ZA 四色屏同时驱动；
// 0 = 仅快刷屏（旧行为，三色屏代码不初始化）。
#ifndef EPD_ENABLE_COLOR_SCREEN
// 注意：这个开关并不是"只关彩屏驱动"——置 0 会连带把板级里 dual_mode_ /
// power_mode_ 等一整批声明一起 #if 掉，直接编译不过。要保持彩屏不刷新，
// 应在板级初始化处拦截，而不是关这个宏。
#define EPD_ENABLE_COLOR_SCREEN 1
#endif

// 保留历史选项：1 = 在面板不支持黄色时把黄色标记映射到红色；
// SSD2683ZA BWRY 驱动保留黄/红区别，不使用此降级开关。
#ifndef EPD_YELLOW_AS_RED
#define EPD_YELLOW_AS_RED 1
#endif
//
// Display and TF card use separate SPI hosts.
#define EPD_SPI_BUS_MAX_SZ 8192
// SSD1619A drives BUSY high while an operation is in progress.
#define EPD_BUSY_LEVEL 1

// XKTF-015-G microSD socket, verified from both schematic and PCB PAD_NET.
// The socket is wired for SDSPI (DAT1/DAT2 are intentionally unused).
#define SD_SPI_NUM   SPI2_HOST
#define SD_CS_PIN    GPIO_NUM_1
#define SD_MISO_PIN  GPIO_NUM_2
#define SD_SCK_PIN   GPIO_NUM_4
#define SD_MOSI_PIN  GPIO_NUM_5

// ---- 双屏面板尺寸（menuconfig 可选 4.2" / 5.83"，FPC1 与 FPC2 独立）----
// FPC1：黑白快刷信息屏 SSD1619（主屏，对话 + 学习）；
// FPC2：彩色图像屏（menuconfig 选 3-color SSD1683 / 4-color SSD2683ZA；相册 / InkSight）。
#if defined(CONFIG_FPC1_PANEL_583)
#define FPC1_WIDTH  648
#define FPC1_HEIGHT 480
#else
#define FPC1_WIDTH  400
#define FPC1_HEIGHT 300
#endif

#if defined(CONFIG_FPC2_PANEL_583)
#define FPC2_WIDTH  648
#define FPC2_HEIGHT 480
#else
#define FPC2_WIDTH  400
#define FPC2_HEIGHT 300
#endif

#if defined(CONFIG_FPC2_PANEL_COLORS_3)
#define FPC2_COLOR_COUNT 3
#else
#define FPC2_COLOR_COUNT 4
#endif

// ---- 面板控制器编号 ----
// 每个座子由「尺寸 + 色数」唯一确定控制器，绝大多数情况不需要手改：
//   A 座（FPC1）：4.2" → SSD1619（黑白快刷）；5.83" → JD79665CA（四色）
//   B 座（FPC2）：4.2" → SSD2683ZA（四色）/ UC1679（三色）
//                 5.83" → JD79665CA（四色）/ UC8179（三色，本轮新接）
#define EPD_IC_SSD1619   0  // 4.2" 黑白快刷（旧主屏）
#define EPD_IC_UC8179    1  // 5.83" UC8179 / GD7965 同族
#define EPD_IC_JD79665   2  // 5.83" JD79665CA 四色
#define EPD_IC_SSD2683ZA 3  // 4.2" 四色
#define EPD_IC_UC1679    4  // 4.2" 三色（SSD1683 / UC8176）
#define EPD_IC_SSD1683   5  // 三色 SSD1683 独立驱动（0x24/0x26 + 0x22/0x20）

// ---- A 座黑白面板型号（决定初始化细节，不只是注释）----
// E042A255 = SEEKINK 4.2" 400x300 纯黑白，SSD1683 系控制器：
//   · 波形与升压全部固化在面板 OTP 里（规格书 "Waveform stored in On-chip OTP"），
//     全刷走 0x22=0xF7 由控制器自己装载 OTP 波形；
//   · 板上有 TSCL/TSDA，可接外部温度传感器，但 OTP 波形已按内部传感器补偿，
//     固件统一用 0x18=0x80 选内部传感器，不需要读外部器件；
//   · 引脚含 VSH2（Red），那是同族三色座位的复用脚，本屏按纯黑白驱动即可。
//
// 换面板时改这一个宏即可，下面的编译期校验会拦住「宏与实物不符」的组合。
#define EPD_A_PANEL_MODEL_E042A255 1  // SEEKINK 4.2" 黑白（当前实物）
#define EPD_A_PANEL_MODEL_LEGACY   0  // 旧 4.2" 黑白（SSD1619 参考升压参数）

#ifndef EPD_A_PANEL_MODEL
#define EPD_A_PANEL_MODEL EPD_A_PANEL_MODEL_E042A255
#endif

// 1 = 不写 0x0C（Booster Soft Start），升压/驱动电压完全交给面板 OTP。
//   E042A255 属于这一类：它的 DC-DC 参数由厂商标定，写 SSD1619 的
//   {0xD7,0xD6,0x9D} 在 SSD1683 上寄存器位定义不同，写错会直接导致
//   「命令都 ACK、BUSY 照翻、玻璃不动」或出图极淡。
// 0 = 沿用旧面板的 SSD1619 参考值（仅当换回早期 4.2" 黑白屏时使用）。
#ifndef EPD_A_PANEL_OTP_ANALOG
#define EPD_A_PANEL_OTP_ANALOG \
    (EPD_A_PANEL_MODEL == EPD_A_PANEL_MODEL_E042A255 ? 1 : 0)
#endif


// SSD1683 三色的 RED RAM 极性：0 = 直接下发（1 = 红），1 = 按位取反（0 = 红）。
// 自检时红色带跑到最下面那条（白变红、红变白）就把它改成 1。
#ifndef EPD_S1683_RED_INVERT
#define EPD_S1683_RED_INVERT 0
#endif

#ifndef EPD_A_PANEL_IC
#  if defined(CONFIG_FPC1_PANEL_583)
// CS9/BUSY12 座（原理图 FPC2）5.83" 三色屏 = 佳显 GDEY0583Z31（UC8179）。
// 序列按佳显官方 Arduino 示例（A32-GDEY0583Z31）实现：RST → 0x04 上电 →
// 0x10/0x13 写两个平面 → 0x12 刷新。PSR/TRES/VCOM/TCON 全部走面板 OTP，
// 一条参数命令都不写——这几个寄存器写错正是之前"帧送进去了却不出图"的原因。
#    define EPD_A_PANEL_IC EPD_IC_UC8179
#  else
#    define EPD_A_PANEL_IC EPD_IC_SSD1619
#  endif
#endif

// UC8179 三色的面板设置（PSR 0x00）。0 = 不写，用面板 OTP 里的配置（佳显示例的
// 做法，默认）。只有确认 OTP 里不是三色模式时才需要手动指定：
//   KW=0x3F  KWR=0x2F（黑/白/红）  BWROTP=0x0F  BWOTP=0x1F
#ifndef EPD_UC8179_PSR
#define EPD_UC8179_PSR 0x00
#endif

// UC8179 的 RED RAM（0x13）极性：1 = 把调用方的「1 = 红」取反成「0 = 红」
// （UC8179 datasheet 与 GxEPD2 的约定），0 = 直接下发。
// 自检若出现「红带变白、白带泛红」就把它改成 0。
#ifndef EPD_UC8179_RED_INVERT
#define EPD_UC8179_RED_INVERT 1
#endif

// ---- 5.83" 黑白快刷（UC8179C，648x480）PSR 选择 ----
// 序列固定为量产固件的最短版本：0x00 PSR → 0x50(11 07) → 0x04 PON → 0x12。
// 不写 0x01/0x06/0x61/0x20 —— 这些默认值都由面板 OTP 提供。
// 0 = 先试 PSR 0x1F（BWOTP，纯黑白屏），忙窗 <600 ms 自动换 0x0F 再刷一次（默认）。
// 1 = 先试 PSR 0x0F（BWROTP，三色屏走 OTP 波形），失败同样自动换 0x1F。
// 2 = 与 0 相同，但额外保留 BUSY 高有效探针分支的顺序不变（无副作用）。
#ifndef EPD_UC8159_TUNE
#define EPD_UC8159_TUNE 0
#endif

// A 座 UC8159 开机自动消融：把「PWR / TRES / TCON / 顺序 / 电压」拆成单变量，
// 开机后自动串刷 12 个变体（每帧停 3.5 s，约 70 s），串口逐个打印编号与忙窗。
// 目的是把「哪条命令让波形失效」一次定位，不再一轮一轮改代码重烧。
// 点亮后设回 0，否则每次开机都会先跑一遍实验。
#ifndef EPD_A_PANEL_ABLATE
// 0 = 正常启动（当前）：A 座是 E042A255 黑白屏，走 SSD1619 单色路径，
//     UC8159 的消融实验与这块屏无关，开着只会白占一次启动流程。
// 1 = 仅在调试 5.83" UC8159 黑白屏时打开。
#define EPD_A_PANEL_ABLATE 0
#endif

// B 座控制器由色数推导：5.83" 四色 = JD79665CA、三色 = UC8179；
// 4.2" 四色 = SSD2683ZA、三色 = UC1679。色数来自 menuconfig 的 FPC2_PANEL_COLORS。
#if defined(CONFIG_FPC2_PANEL_583)
#  if FPC2_COLOR_COUNT == 4
#    define EPD_B_PANEL_IC EPD_IC_JD79665
#  else
#    define EPD_B_PANEL_IC EPD_IC_UC8179
#  endif
#else
#  if FPC2_COLOR_COUNT == 4
#    define EPD_B_PANEL_IC EPD_IC_SSD2683ZA
#  else
#    define EPD_B_PANEL_IC EPD_IC_UC1679
#  endif
#endif

// 控制器与色数必须匹配，否则烧进去只会得到一块配不出图的面板——在编译期拦住。

// 面板型号 / 尺寸 / 色数 / 控制器四者必须自洽。E042A255 是 4.2" 400x300 纯黑白，
// 由 SSD1683 系命令集驱动（板级里对应 EPD_IC_SSD1619 这条单色路径，两者
// 0x01/0x11/0x44/0x45/0x24/0x26/0x22 语义一致）。
// 尺寸选错会让 0x01 的 MUX 与 RAM 窗口对不上：下半屏重叠、出图撕裂或整屏不刷。
#if EPD_A_PANEL_MODEL == EPD_A_PANEL_MODEL_E042A255
#  if defined(CONFIG_FPC1_PANEL_583)
#    error "E042A255 是 4.2 寸 400x300：请把 menuconfig 的 FPC1 panel size 选回 4.2 inch"
#  endif
#  if EPD_A_PANEL_IC != EPD_IC_SSD1619
#    error "E042A255 是纯黑白屏，应走 EPD_IC_SSD1619 单色路径；若用 UC8179/SSD1683 彩色驱动，请改 EPD_A_PANEL_MODEL"
#  endif
#  if EPD_A_PANEL_COLORS != 2
#    error "E042A255 是纯黑白屏：请把 EPD_A_PANEL_COLORS 设为 2"
#  endif
#endif

#if EPD_A_PANEL_IC == EPD_IC_JD79665 && EPD_A_PANEL_COLORS != 4
#error "A 座 JD79665CA 只支持四色：请把 EPD_A_PANEL_COLORS 设为 4"
#endif
#if EPD_A_PANEL_IC == EPD_IC_UC8179 && EPD_A_PANEL_COLORS != 2 && \
    EPD_A_PANEL_COLORS != 3
#error "A 座 UC8179: 2=黑白快刷(Uc8179Display)、3=三色(Uc8179ColorPanel)，其它值不支持"
#endif
#if EPD_A_PANEL_IC == EPD_IC_SSD1683 && EPD_A_PANEL_COLORS != 3
#error "A 座 SSD1683: 只支持三色（黑白红），请把 EPD_A_PANEL_COLORS 设为 3"
#endif
#if EPD_B_PANEL_IC == EPD_IC_JD79665 && FPC2_COLOR_COUNT != 4
#error "B 座 JD79665CA 只支持四色：请在 menuconfig 选 FPC2 panel colors = 4-color"
#endif
#if EPD_B_PANEL_IC == EPD_IC_UC8179 && FPC2_COLOR_COUNT != 3
#error "B 座 UC8179 只支持三色（黑白红）：请在 menuconfig 选 FPC2 panel colors = 3-color"
#endif

// 主屏 = FPC1（黑白快刷），保持现有 DISPLAY_* 宏语义不变，现有 UI / SSD1619
// 代码无需改动（默认 4.2" 时 DISPLAY == 400x300，与改动前完全一致）。
#define DISPLAY_WIDTH  FPC1_WIDTH
#define DISPLAY_HEIGHT FPC1_HEIGHT

// FPC2 彩色屏衍生尺寸宏（相册 / InkSight / 色彩打包使用，避免与 FPC1 耦合）。
#define FPC2_STRIDE        ((FPC2_WIDTH + 7) / 8)
#define FPC2_PLANE_BYTES   (FPC2_STRIDE * FPC2_HEIGHT)   // 1bpp 平面
#define FPC2_FRAME_BYTES   (FPC2_WIDTH * FPC2_HEIGHT / 4) // 2bpp 彩色帧

// ---------------------------------------------------------------------------
// 本地联调后端覆盖（可选文件，由仓库根目录的 device-env.bat 生成，
// 已被 .gitignore 忽略，不进版本库）。
//
// 文件内容形如：
//   #define INKSIGHT_DEFAULT_SERVER_URL  "http://192.168.1.7:8104"
//   #define INKSIGHT_SERVER_CANDIDATES   "http://192.168.1.7:8104,https://..."
//
// 下面的 `#ifndef` 守卫意味着这里定义的值会覆盖本文件末尾的默认值；
// 删掉该文件即恢复出厂默认（纯线上域名），不需要改任何源码。
// ---------------------------------------------------------------------------
#if __has_include("local_server.h")
#  include "local_server.h"
#endif

// ---------------------------------------------------------------------------
// InkSight /api/render 后端地址（默认走线上域名，免手动配置）。
// 设备联网后按以下顺序确定后端（见 InkSightClient::ResolveServerUrl）：
//   1) NVS 手工覆盖（KEY- 配网 / MCP set_inksight_server 写入的 server_url）：
//      仅当该地址当前可达时才优先使用；
//   2) 编译期候选列表 INKSIGHT_SERVER_CANDIDATES：依次 GET /health 探测，
//      第一个返回 2xx 的胜出；
//   3) 兜底：INKSIGHT_PRODUCTION_SERVER_URL。
// 线上后端由门户域名反代到 FastAPI：/health 与 /api/render 均已实测可用
// （https://dual.xiaowuai.vip/backend/health → 200）。
// 本地联调时把 http://<电脑 LAN IP>:8092 临时加到候选列表最前面即可；
// 出厂固件不再内置任何内网地址，避免开机在离线网段白等探测超时。
// ---------------------------------------------------------------------------
#ifndef INKSIGHT_DEFAULT_SERVER_URL
#  define INKSIGHT_DEFAULT_SERVER_URL  "https://dual.xiaowuai.vip/backend"
#endif

// 候选后端（逗号分隔）。出厂只保留线上域名；本地联调示例：
//   "http://192.168.1.4:8092,https://dual.xiaowuai.vip/backend"
#ifndef INKSIGHT_SERVER_CANDIDATES
#  define INKSIGHT_SERVER_CANDIDATES  "https://dual.xiaowuai.vip/backend"
#endif

// 生产环境单一域名（正式出货最终落点）。
#ifndef INKSIGHT_PRODUCTION_SERVER_URL
#  define INKSIGHT_PRODUCTION_SERVER_URL  "https://dual.xiaowuai.vip/backend"
#endif

// ---------------------------------------------------------------------------
// 屏幕点亮自检（仅验收用）。
// 1 = 首次连上网络后，A 屏刷一条黑/黄/红/白四色带、B 屏刷一条黑/红/白三色带，
//     用来肉眼确认「驱动能点亮玻璃」以及颜色码表顺序；正常双屏刷新随后覆盖它。
// 出货固件必须置 0。
// ---------------------------------------------------------------------------
#ifndef EPD_PANEL_SELFTEST
#define EPD_PANEL_SELFTEST 0  // 验收彩带已验完：量产态必须为 0，否则开机先闪一屏色带
#endif

// 自检刷哪一块：1 = 只刷 A 座（三色屏用的那座），2 = 只刷 B 座（彩色图像屏那座），
// 3 = 两座都刷，0 = 都不刷（直接显示正常内容）。
// 两座共用 RST，刷 A 会把 B 的初始化打掉（反之亦然）；所以只验一块。
// 本轮交叉验证：三色屏在 CS39/BUSY40 座、由 A 座驱动负责 → 取 1。
#ifndef EPD_SELFTEST_PANEL
#define EPD_SELFTEST_PANEL 1
#endif


// 开机「单座深度诊断」（panel_probe.cc）：不联网、约 16 s，只考 A 座
// （EPD_CS_PIN / EPD_BUSY_PIN）这一座，回答「这块屏到底有没有被驱动」：
//   Phase0  RST 拉低/拉高两种状态下采样 BUSY —— 恒为高说明 BUSY 线没人在拉；
//   Phase1  只发 0x04，换 SPI mode0 1MHz / mode3 1MHz / mode0 200kHz 三种时序；
//   Phase2  换 UC8179 完整参数、SSD1683、JD79665 三套初始化，排除型号不对。
// 出货固件必须置 0。历史上那版「两座×两协议矩阵」已被本版取代。
#ifndef EPD_PANEL_BRINGUP
#define EPD_PANEL_BRINGUP 0  // 诊断已完成（三色屏在座检测判为 BUSY 悬空），关掉
#endif

// Restricted credential accepted only by the product backend's LightAcade
// ticket endpoint. Set this at build time; never put the Partner API key here.
#ifndef LIGHTACADE_PROXY_TOKEN
#  define LIGHTACADE_PROXY_TOKEN "lap_23f7e4f23e1c9c2cd47d7aa0345c80847b77540d"
#endif

#endif
