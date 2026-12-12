# 模型准备（发布版不含任何模型）

本仓库**不附带任何模型权重**。发行版只提供推理代码与 Python 运行时；模型需要你
**自行训练**或从 GPT-SoVITS 官方渠道获取。

官方入口见仓库根目录 [`RESOURCES.txt`](../RESOURCES.txt)，其中：

- 原项目仓库（持续更新）：<https://github.com/RVC-Boss/GPT-SoVITS>
- 教程（整合包 / 云端 / Mac / 报错合集）：<https://yuque.com/baicaigongchang1145haoyuangong/ib3g1e>
- 宣发视频：<https://www.bilibili.com/video/av836354039>

> 以上地址均由原项目作者官方提供，所有权归原作者；本仓库仅做推荐，不对其内容负责。

## 一、目录约定

模型放在推理引擎目录下（发行版为 `engine/`，源码方式为你自己的 GPT-SoVITS 目录）：

```
engine/
├── GPT_SoVITS/
│   └── pretrained_models/          # 基础模型
├── GPT_weights_v2ProPlus/          # 你训练出来的 GPT 模型（示例目录名）
├── SoVITS_weights_v2ProPlus/       # 你训练出来的 SoVITS 模型
└── refs/                           # 参考音频
```

插件里所有路径都相对于引擎目录，例如 `GPT_weights_v2ProPlus/我的音色-e50.ckpt`。

## 二、基础模型文件清单

以下文件缺失时，对应版本无法合成。版本与文件的对应关系：

| 版本 | 必需文件（相对 `GPT_SoVITS/pretrained_models/`） |
|---|---|
| 通用 | `chinese-hubert-base/`（整个目录）、`chinese-roberta-wwm-ext-large/`（整个目录） |
| 语言检测（可选） | `fast_langdetect/lid.176.bin` |
| v1 | `s1bert25hz-2kh-longer-epoch=68e-step=50232.ckpt`、`s2G488k.pth` |
| v2 | `gsv-v2final-pretrained/s1bert25hz-5kh-longer-epoch=12-step=369668.ckpt`、`gsv-v2final-pretrained/s2G2333k.pth` |
| v3 | `s1v3.ckpt`、`s2Gv3.pth` |
| v4（LoRA） | `s1v3.ckpt`、`gsv-v4-pretrained/s2Gv4.pth`、`gsv-v4-pretrained/vocoder.pth` |
| v2Pro | `s1v3.ckpt`、`v2Pro/s2Gv2Pro.pth` |
| v2ProPlus | `s1v3.ckpt`、`v2Pro/s2Gv2ProPlus.pth` |
| 音色相似度（可选） | `sv/pretrained_eres2netv2w24s4ep4.ckpt` |
| 24k 声码器（可选） | `models--nvidia--bigvgan_v2_24khz_100band_256x/`（整目录） |

获取方式：从官方仓库的 Releases / 整合包中复制上述文件，或在使用官方 WebUI 训练时
保留其自动下载的 `pretrained_models` 目录。

## 三、参考音频

每个音色都需要一段参考音频，插件用它来约束音色与韵律：

- 时长 **3–10 秒**，单人、无背景音乐、无明显噪声
- 采样率 16 kHz 以上，单/双声道均可（WAV / MP3 / FLAC / OGG）
- 建议提供对应的**参考文本**（默认可留空）

放置位置：`engine/refs/<文件名>.wav`，在「设置 → 朗读 → 导入模型」里选择即可，
插件会复制到该目录。

## 四、训练自己的音色

1. 按官方教程准备数据（切片 → 降噪 → ASR 标注）。
2. 在 GPT-SoVITS WebUI 中训练 SoVITS 与 GPT，得到 `.pth` 与 `.ckpt`。
3. 在 DSH 的「设置 → 朗读 → 导入模型」里成对导入这两个文件（+ 参考音频）。

**版本必须成对**：GPT 权重与 SoVITS 权重应属于同一代（v1/v2 与 v3/v4/v2Pro 不能混用）。
插件在导入时会读取 SoVITS 版本头与 GPT 的训练底模名做校验，不匹配会直接拒绝并说明原因。

## 五、检查环境

```bash
node scripts/package-check.mjs
```

逐项报告推理入口、Python 运行时、各版本基础模型、参考音频是否存在，缺失会给出提示。

## 七、可选的增强模型

以下模型发布会**不包含**，缺失时自动降级，不会报错：

| 模型 | 作用 | 缺失后果 |
|---|---|---|
| `GPT_SoVITS/text/G2PWModel/g2pW.onnx` | 多音字消歧 | 回退到分词读音，个别多音字可能读错 |
| `tools/AP_BWE_main/24kto48k/g_24kto48k.zip` | 24k → 48k 超分 | 输出保持 24k/32k，不做超分 |

需要时从官方仓库获取并放回对应位置；G2PW 还需把 `chinese2.py` 的 `is_g2pw` 改为 `True`。

## 八、常见问题

- **启动报 `找不到引擎运行时`**：发行版应含 `engine/runtime/python.exe`；源码方式请在
  「设置 → 朗读 → 高级」把引擎目录指向正确的 GPT-SoVITS 目录。
- **合成报 `权重不匹配`**：GPT 与 SoVITS 不是同一代，或缺少该版本底模（见上表）。
- **合成报 `参考音频不存在`**：`engine/refs/` 里缺少该音色的参考音频。
- **首次朗读很慢**：引擎首次加载模型需要 40–90 秒，之后会常驻。
