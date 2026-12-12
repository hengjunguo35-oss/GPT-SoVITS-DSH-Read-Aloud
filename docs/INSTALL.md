# 安装指南（发行版）

> 发行版包含：插件代码 + GPT-SoVITS 推理代码 + Python 运行时（共约 9 GB）。
> **不包含任何模型文件**，模型需要你自行训练或从官方渠道获取。

## 第 0 步：确认环境

- Windows 10/11 64 位
- 支持 CUDA 的 NVIDIA 显卡（推荐 8 GB 显存以上；纯 CPU 可运行，但很慢）
- 推理服务常驻约 6–7 GB 显存

## 第 1 步：解压

解压到不含中文与空格的路径，例如 `D:\tools\GPT-SoVITS-DSH-Read-Aloud`。解压后就是插件目录本身：

```
GPT-SoVITS-DSH-Read-Aloud/
├── index.js / client.js / lib/ ...     # 插件代码
├── engine/                             # 推理引擎（含 Python 运行时，缺模型）
├── docs/                               # 技术文档（本文件在这里）
├── RESOURCES.txt                       # 官方资源地址
└── DISCLAIMER.txt                      # 免责声明
```

## 第 2 步：放置模型（必需）

按 [MODELS.md](MODELS.md) 把 GPT-SoVITS 的基础模型放进：

```
engine/GPT_SoVITS/pretrained_models/
```

然后在插件目录执行自检：

```powershell
cd D:\tools\GPT-SoVITS-DSH-Read-Aloud
node scripts/package-check.mjs
```

- `运行时：4/4 就绪` → 引擎可用
- `模型：11/11 就绪` → 模型齐全（缺失不影响运行，但朗读会提示"缺少模型或参考音频"）

## 第 3 步：安装插件

在 DSH 中执行：

```
plugin_manager install_bundle  target=D:\tools\GPT-SoVITS-DSH-Read-Aloud  enabled=true
```

或把 `GPT-SoVITS-DSH-Read-Aloud/` 放到 DSH 的本地插件目录并启用。插件默认使用**同目录下的 `engine/`**，
无需额外配置。

## 第 4 步：首次配置

1. 打开 **设置 → 朗读**。
2. 点「启动引擎」，等待 40–90 秒（首次加载模型，日志见 `engine/logs/api.log`）。
3. 默认音色是**零样本**：`s1v3.ckpt` + `gsv-v4-pretrained/s2Gv4.pth` +
   `engine/refs/reference.wav`。放一段 3–10 秒的干净中文人声到 `engine/refs/reference.wav`，
   把它的文本填进「参考文本」，即可试听。
4. 想获得稳定音色：导入你自己训练的音色（GPT `.ckpt` + SoVITS `.pth` + 参考音频），
   导入时会自动校验版本与底模。

## 第 5 步：验证

- 设置页点「试听」应能听到声音。
- 对话里任意回答下方点「朗读」；侧边栏底部可开启「自动朗读」。

## 常见问题

| 现象 | 原因与处理 |
|---|---|
| 插件未出现 | 未启用；或目录层级不对（插件根目录应含 `package.json`） |
| 引擎启动超时 | 模型未放全或显存不足；查看 `engine/logs/api.log` |
| `缺少模型或参考音频：…` | 按 MODELS.md 放置；默认音色需要 `refs/reference.wav` |
| `权重不匹配` | GPT 与 SoVITS 不是同一代，或缺少该版本底模 |
| 首次朗读没声音/极短 | 引擎刚启动还在预热，再点一次 |
| 声音不像目标角色 | 零样本只模仿参考音频；建议训练自己的音色 |

模型、训练与调优的完整步骤以官方文档为准（见 `RESOURCES.txt`）。
