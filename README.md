# dsh-bpm

**简体中文** · [English](README.en.md)

给你的 DeepSeek Harness 加一个音频测速工具：**画谱之前，先把准确的 BPM 和 offset 定下来。**

```
## Until Debut!.ogg
**175** · offset **103 ms** · 第一个音 93 ms
判定：同速 · 置信度 **高** · p85 5.1 ms · 5:23 / ogg

| BPM | 关系 | offset | 首个音偏差 | 对齐 |
| 87.5   | 主读数 | 442 | 337 | 6.17 |
| 116.66 | 4:3    | 443 | 164 | 6.80 |
| 131.25 | 3:2    | 214 | -121 | 2.96 |
| **175** | 2:1   | 106 | **-13** | **8.43** |
```

## 安装

Plugins → Add plugin → 选择本目录（或装 npm 上的 `dsh-bpm`）。

## 用法

把音频丢给 agent，说「测一下这首的 BPM」。也可以直接：

```
bpm_analyze path="D:\音乐\track.ogg"
```

可选参数：`out`（报告路径）、`chart`（`.adofai` 或 Phigros `.json`，仅事后核对）、`windowSec`、`stepSec`、`maxSeconds`。

## 它给什么

- **BPM 与 offset**，直接填进谱面
- 这首歌**有没有变速、变在哪**，以及分段边界
- 同一脉冲的多个**拍感层**——每层有自己单独测出的 offset 和对齐质量
- **带理由的置信度**：测不准就明说，不硬给一个确定的数

BPM 不是「曲子多快」的声明，而是**网格的旋钮**：一格 = 60 / BPM 秒。同一段脉冲填 90、135、180 声音完全一样，区别只在格子粗细——表里每行就是不同的选法。

## 限制

- 只解 `.ogg` / `.wav`。mp3 请先转 **wav**（无损），不要转 ogg（二次有损）
- 短于 15 秒的变速会漏；渐变变速（accelerando）不支持
- 八度折叠会抹平真正的 2:1 变速

详细读法见 [`docs/DETAIL.md`](docs/DETAIL.md)，设计取舍与实测数据见 [`DESIGN.md`](DESIGN.md)。

想看实际效果？[**示例报告**](docs/example-report.html)（下载后用浏览器打开，单文件、不联网）。

## 许可证

MIT。
