#pragma once

// 单座面板 bring-up 深度诊断（只在调试固件里开，EPD_PANEL_BRINGUP）。
//
// 三步给出确定结论，避免继续靠猜协议：
//   A 在座检测：BUSY 线上/下拉各读一次 —— 悬空的线会被电阻拉走，被面板推挽
//     输出的线两种配置读到同一电平。这是唯一不依赖协议的在座判据。
//   B 复位响应：RST 拉低/拉高两个状态采样 BUSY。
//   C 协议试探：UC8179 只发 PON ×3 种 SPI 时序、UC8179 完整参数、SSD1683 软复位、
//     JD79665 上电+全刷。任何 UC81xx 收到 0x04 都会拉低 BUSY ~150 ms。
//
// 全部无忙窗 + BUSY 悬空 = 面板没接触到 / 没供电 / 已损坏，改驱动无意义。
void RunPanelBringUpProbe();

// 在独立任务里延迟 4 s 后跑一次，避免日志落在开机头几百毫秒被截断，
// 也避免和刷新任务抢共用 RST。
void StartPanelBringUpProbeTask();
