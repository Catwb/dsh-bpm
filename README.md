# dsh-bpm

**简体中文** · [English](README.en.md)

给 DeepSeek Harness 用的音频测速插件，只做一件事：**在你动手画谱之前，把准确的 BPM 和 offset 给你。**

单值 BPM 信息量很低。真问题是「这首歌变没变速、变在哪」，所以输出是一条 BPM 曲线加分段结果，再加上谱面文件真正需要的两个数：**BPM** 与**第一拍 offset**。

## 能做什么

- 解码 `.ogg` / `.oga` / `.wav`（wav 是手写 RIFF 解析，覆盖 PCM 8/16/24/32-bit 与 float）
- 谱通量起音包络 → 自相关（抛物线插值细化峰）→ 滑窗 BPM 曲线 → 分段分类
- 判定 `constant`（匀速）/ `harmonic-variant`（同速但有 3:2 或 2:1 拍感变体）/ `changes`（真变速），并给出分段与边界
- 给出**带理由的置信度**：测不准就说测不准，不硬报一个确定的数
- 生成自包含 HTML 报告：阶梯曲线、波形、分段表、相位诊断
- 可选取 ADOFAI 谱面**事后**核对；谱面绝不参与测量

## 安装

作为 Harness bundle 装：

```
Plugins → Add plugin → 选择本目录（或已发布的 npm 包）
```

## 用法

把音频交给 agent，由它调用 `bpm_analyze`：

| 参数 | 必填 | 含义 |
|---|---|---|
| `path` | 是 | 音频路径，绝对路径或相对会话工作目录 |
| `out` | 否 | HTML 报告路径；默认写到工作目录下的 `<曲名>-bpm.html` |
| `chart` | 否 | `.adofai` 谱面，**只**用于事后核对相位 |
| `windowSec` | 否 | 滑窗长度，默认 12 秒 |
| `stepSec` | 否 | 滑窗步长，默认 2 秒 |
| `tolerance` | 否 | 判定「同速」的相对容差，默认 0.035 |
| `maxSeconds` | 否 | 分析上限，默认 1200 秒；超长会截断并写明 |
| `phase` | 否 | 是否测相位与命中质量，默认开 |

## 怎么看这份报告

最上面那块就是交付物：BPM、offset、第一个可听音的位置。下面是一张**拍感层表**，列出所有能套住同一条脉冲的网格：

```
| BPM | 关系 | offset | 首个音偏差 | 对齐 |
```

**每一行都有自己的 offset。** 不同间距的网格不共享起点，所以绝不能用 A 行的 offset 配 B 行的 BPM。粗体那行是推荐网格——依据是它的拍点压在音乐上最准。

两个数要小心读：

- **「对齐」**——这层网格上的能量比其它地方高多少倍。它只证明**有规律**，不证明**锁对了位置**。
- **「p85」**——拍点与最近起音偏差的 85 分位。必须和命中率一起读：把起音门槛降低会同时抬高命中率、恶化 p85，看着像变准了，其实不是。

## 已知限制（据实说明）

- **只解 `.ogg` / `.wav`。** `.mp3` 会被明确拒绝并说明原因：现成解码器带 copyleft 会传染整个分发物，而手写 Layer III 解码器最坏的失败方式是「听着正常、频谱偏了」。**转成 wav**（无损），不要转 ogg（二次有损）。
- 短于 15 秒的变速会被丢弃。宁可漏报，也不乱报。
- 渐变变速（accelerando / ritardando）不适用。
- 八度折叠会抹平真正的 2:1 变速：88 → 176 折叠后都是 88。
- 低频带相位精度受 FFT 窗长（约 23 ms）限制，比全频带差约六倍。

## 开发

```
npm run smoke -- <音频> [--chart level.adofai] [--out 报告.html] [--text]
npm run batch -- <目录> [--json out.json]
npm run check-schema
```

- `smoke`：走工具用的同一条入口，渲染报告，并检查工具返回值能否通过 lossless JSON 往返（曾经有个字段的 `-0` 让每次调用都失败）。
- `batch`：遍历一个曲库，只挑出**需要复核**的曲目，顺手对照音频旁的 `level.adofai`。
- `check-schema`：用假 ctx 注册插件，检查有没有严格 provider 会拒收的字符串——描述里的裸双引号会让某些 provider 整轮失败，而宽松 provider 完全不报。

`DESIGN.md` 记录了测过什么、否决过什么、为什么。它是工作文档，不是宣传材料。

## 发布

**首次必须手动发**：npm 是在首次 `publish` 时创建包的，而 trusted publishing 只能给已经存在的包配置。

**1. 首次发布（本地）**

```bash
npm whoami        # 确认登录的是包的所有者
npm login         # 没登录就登录
npm publish       # 首次不要加 --provenance
```

> **注意源**：本机 npm 的 `registry` 指向 `registry.npmmirror.com`，那是只读镜像、不接受发布。`package.json` 里的 `publishConfig` 已经把发布目标钉在 `registry.npmjs.org`，所以直接 `npm publish` 会走对地方——不确定时用 `npm publish --dry-run` 看输出的 `Publishing to …`。

**2. 包存在之后**，在 npmjs.com → `dsh-bpm` → Settings → Trusted Publisher 填：

- Repository: `Catwb/dsh-bpm`
- Workflow filename: `publish.yml`

**3. 以后每次发版**

```bash
npm version patch        # 或 minor / major
git push --follow-tags   # v* tag 触发 .github/workflows/publish.yml
```

CI 通过 OIDC 带 provenance 发布，仓库里不存任何凭据。

**版本规则**：存储格式要迁移 → minor 起；工具参数或配置键增删改名 → minor；用户可感知的行为变化 → minor；纯 bug 修复、文案、样式 → patch；工具参数与报告格式冻结后才到 1.0.0。

## 首次发布前的检查

- **包名** `dsh-bpm`，无 scope。2026-12-08 查过 npm registry 未被占用（返回 404）。
- **`private` 必须保持移除状态**——它已从 `package.json` 删除；加回去会让 `npm publish` 直接报错。
- **许可证**：MIT，见 `LICENSE`。随包分发的 ogg 解码器也是 MIT。
- **`files`** 已排除开发脚本；首次发布前用 `npm pack --dry-run` 再核对一次打包清单。
- **改名已安装的包必须重装**：profile 按包名记录依赖，改 `name` 就得 remove 再 install，然后重启。

## 许可证

MIT，见 [LICENSE](LICENSE)。
