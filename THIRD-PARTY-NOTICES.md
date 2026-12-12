# 第三方组件声明

本项目的自有代码以 [MIT](LICENSE) 授权。运行时依赖下列第三方组件，其著作权与授权条款归各自作者所有。

## 依赖清单

| 组件 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| [@wasm-audio-decoders/ogg-vorbis](https://github.com/eshaz/wasm-audio-decoders) | 0.1.20 | MIT | Ogg Vorbis 解码 |
| [@wasm-audio-decoders/common](https://github.com/eshaz/wasm-audio-decoders) | 9.0.7 | MIT | 上述解码器的公共运行时 |
| [mpg123-decoder](https://github.com/eshaz/wasm-audio-decoders) | 1.0.3 | MIT | MPEG Layer I/II/III 解码 |
| [codec-parser](https://github.com/eshaz/codec-parser) | 2.5.0 | **LGPL-3.0-or-later** | 音频容器解析 |
| [@eshaz/web-worker](https://github.com/eshaz/wasm-audio-decoders) | 1.2.2 | Apache-2.0 | Web Worker 适配 |
| [simple-yenc](https://github.com/eshaz/simple-yenc) | 1.0.4 | MIT | 二进制编码工具 |

## 关于 LGPL 组件

`codec-parser` 采用 **GNU 宽通用公共许可证第 3 版或更新版本（LGPL-3.0-or-later）**。

LGPL 与 GPL 不同：它**允许专有程序使用该库**，不要求使用者的代码以相同许可开源。履行的条件是：

1. **保留版权与许可声明**（本文件即为该声明）。
2. **以动态方式使用该库**——本项目通过 Node 的模块加载机制引用它，未将其源码合并进自有文件。
3. **未修改其源码**。本项目未对 `codec-parser` 作任何改动。
4. **允许替换**：依赖由 npm 正常安装，使用者可自行升级或替换为其他实现。

若需要 LGPL 组件的完整源码，可从 npm 包内获取，或在 <https://github.com/eshaz/codec-parser> 查看。

## 说明

本项目不包含上述组件的修改版本。所有依赖通过标准的 `dependencies` 声明安装，不随本仓库的源码分发副本一同打包。
