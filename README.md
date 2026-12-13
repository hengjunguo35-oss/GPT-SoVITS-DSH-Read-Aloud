# GPT-SoVITS DSH Read Aloud（朗读）

> **基于 GPT-SoVITS 重新封装的 DeepSeek Harness 插件** —— 让 AI 用你自己的音色朗读回答。
> 本仓库**不是** GPT-SoVITS 官方项目，**不附带任何模型权重**，模型需自行训练或从官方渠道获取。

---

## ⭐ 官方支持与资源（原项目作者提供）

| 用途 | 地址 |
|---|---|
| **原项目 / 技术支持 / 持续更新** | **<https://github.com/RVC-Boss/GPT-SoVITS>** |
| **教程**（整合包 / 云端 / Mac / 报错合集） | **<https://yuque.com/baicaigongchang1145haoyuangong/ib3g1e>** |
| **宣发视频** | **<https://www.bilibili.com/video/av836354039>** |

训练、推理、报错处理请以原项目与上述官方教程为准。

> 以上地址均由 **GPT-SoVITS 原项目作者官方提供**，所有权与解释权归原作者所有。
> 本仓库只做推荐与索引，**不对地址内容、可用性或后续变更负责**。

---

## ⚠️ 免责声明（摘要，全文见 [DISCLAIMER.txt](DISCLAIMER.txt)）

- 本项目是**第三方封装**，与 GPT-SoVITS 官方无关，未获官方背书。
- 插件运行时不联网，只与本机 `127.0.0.1` 上的推理服务通信。
- 原作者与本仓库作者对程序在你设备上的运行**没有任何操控权**。
- **使用者对自己的一切行为负责**（合成内容、音色授权、传播行为）。
- 若不同意本声明，**不得使用本仓库的任何代码及代码片段**。

---

## 界面

**设置 → 朗读**（音色已打码）：

![设置页](docs/images/settings-panel.png)

**每条回答下方的朗读控制**（播放中会显示进度并切换为「停止」）：

![朗读按钮](docs/images/read-button.png)

**侧边栏底部的自动朗读开关**：

![自动朗读开关](docs/images/sidebar-toggle.png)
## 性能与韵律调优（v0.2.0）

- **预加载引擎**：插件加载后自动启动引擎并预热，首次朗读不再等 40–90 秒（可在设置里关闭）。
- **引擎内并行**：parallel_infer 默认开启，长文本合成更快；显存紧张时可关闭。
- **合并短句**：短于 12 字的碎片会并入相邻句，减少引擎调用次数，也减少段首的换气声。
- **更稳的采样参数**：温度 0.7、Top-K 8、Top-P 0.9、重复惩罚 1.3，显著减少莫名叹气/换气。
- **停顿默认 40 ms**（原 60 ms），段间衔接更自然。

音色参数面板新增「温度 / Top-K / Top-P / 重复惩罚 / 合并短句阈值」滑块，可按音色微调。
## 特性

- **本地推理**：自带 GPT-SoVITS 推理代码与 Python 运行时，断网可用，不调用任何在线 API。
- **文本清洗**：去掉 Markdown、表格线、Emoji 与排版空格，把符号 / 货币 / 百分比 / 端口 / 路径 / 网址改写成中文读音，再按语言分段合成，避免引擎把英文误读成日语或韩语。
- **流式播放**：按语言段合成，第一段出来就开始播；支持停止、重新朗读、自动朗读开关。
- **音色管理**：设置页「朗读」可切换音色、成对导入 GPT（`.ckpt`）+ SoVITS（`.pth`）模型、导入参考音频，导入时校验版本与底模。
- **音频索引**：按「回答 + 音色」建立索引，A 音色生成过、切到 B 再切回 A 直接复用，不重复合成。
- **自动清理**：启动时清理超期音频与未被引用的模型文件；分段临时音频 60 秒后自动删除。
- **停止时机**：发送新请求、切换会话、关闭开关、点停止 —— 都会立即静音。

## 安装

### 方式一：发行版（推荐，含推理运行时）

1. 解压 `GPT-SoVITS-DSH-Read-Aloud-full-<版本>.zip`。
2. 按 [docs/MODELS.md](docs/MODELS.md) 放置 GPT-SoVITS 的**基础模型**（本发行版不附带任何模型文件）。
3. 在 DSH 里安装：

   ```
   plugin_manager install_bundle  target=<解压目录>/GPT-SoVITS-DSH-Read-Aloud  enabled=true
   ```

4. 重启 DSH（或重新启用插件），打开 **设置 → 朗读**，选择音色即可。

安装细节与故障排查见 [docs/INSTALL.md](docs/INSTALL.md)。

### 方式二：源码（不含引擎）

源码包只有插件代码；需要你自己准备一份 GPT-SoVITS 环境：

1. 克隆 <https://github.com/RVC-Boss/GPT-SoVITS> 并按官方文档安装。
2. 把插件放到 DSH 本地插件目录并安装（同上）。
3. 在 **设置 → 朗读 → 高级** 里把「引擎目录」指向你的 GPT-SoVITS 目录，端口与 `api_v2.py` 保持一致。

## 模型必须自己准备

本仓库**不包含任何模型权重**（`.ckpt` / `.pth` / `.onnx` / `.zip` 模型归档均未包含）。你需要：

1. 使用 GPT-SoVITS 官方发布的基础模型，或
2. 用 GPT-SoVITS 训练你自己的音色。

所需文件清单、放置位置与训练入口见 [docs/MODELS.md](docs/MODELS.md)；
官方仓库与教程见 [RESOURCES.txt](RESOURCES.txt)。

> 发布版关闭了 G2PW 多音字消歧，并移除了 24k→48k 超分模型；两者缺失时会自动降级，
> 补回方式见 MODELS.md 的「可选的增强模型」。

## 技术文档

架构、文本处理流程、接口、索引结构、安全模型、打包与测试见 [docs/TECHNICAL.md](docs/TECHNICAL.md)。

## 目录结构

```
GPT-SoVITS-DSH-Read-Aloud/
├── index.js              # Host 端：路由、引擎管理、合成、索引
├── client.js             # Client 端：设置页、自动朗读、播放器、悬浮指示
├── cordis.patch.yml      # DSH bundle patch
├── lib/
│   ├── tn.js             # 文本规范化（符号/路径/网址/数字 → 口语）
│   ├── synth.js          # 分段、缓存、流式合成
│   ├── voices.js         # 音色注册表
│   ├── audiostore.js     # 音频索引与清理
│   ├── settings.js       # 设置持久化
│   └── version.js        # 权重版本识别与配对校验
├── skills/read-aloud/    # 配套 Skill
├── locale/               # 插件元信息（中/英）
├── scripts/              # 自检脚本
├── docs/                 # 技术文档、模型说明
├── engine/               # （仅发行版）GPT-SoVITS 推理代码与运行时，不含模型
├── LICENSE               # MIT
├── NOTICE                # 第三方组件与来源
├── RESOURCES.txt         # 官方资源地址
└── DISCLAIMER.txt        # 免责声明
```

## 许可证

本插件代码以 **MIT** 发布，见 [LICENSE](LICENSE)。

推理引擎与算法来自 GPT-SoVITS（MIT），其依赖（PyTorch、Gradio 等）遵循各自许可证，详见 [NOTICE](NOTICE)。
**模型权重不在本仓库范围内**，其许可证由模型发布者决定。
