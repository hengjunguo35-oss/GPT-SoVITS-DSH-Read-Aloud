# 技术文档 — GPT-SoVITS DSH Read Aloud

本文档面向二次开发与维护者，说明插件的结构、数据流、接口与设计取舍。

- 上游项目：**GPT-SoVITS** <https://github.com/RVC-Boss/GPT-SoVITS>（MIT）
- 本项目定位：基于 GPT-SoVITS 的 **DSH 插件封装**，负责文本口语化、分段合成、
  流式播放、音色与音频管理；不修改也不重训上游算法。
- 发布形态：**不含任何模型权重**，模型需自行训练或从官方渠道获取（见 `MODELS.md`）。

---

## 1. 架构

```
┌────────────────────────── DSH Web / Desktop ───────────────────────────┐
│  Client 插件 (client.js)                                                │
│  ├─ 设置页「朗读」(settings.section)                                     │
│  ├─ 侧边栏自动朗读开关 (sidebar.footer.action)                            │
│  ├─ 每条回答的「朗读/停止」按钮 (conversation.chat.assistant-actions)     │
│  ├─ 自动朗读观察者 (conversation.input.right / chat.turnTail)            │
│  └─ 播放队列 + 悬浮指示 (shell.overlay)                                  │
└───────────────▲─────────────────────────────────────────────────────────┘
                │ HTTP（同源，回环）
┌───────────────┴─────────────────────────────────────────────────────────┐
│  Host 插件 (index.js)                                                    │
│  ├─ 路由：/config /speak /read-message(-stream) /voices* /audio* /engine*│
│  ├─ 文本管道 (lib/tn.js)                                                 │
│  ├─ 合成与缓存 (lib/synth.js)                                            │
│  ├─ 音色注册表 (lib/voices.js) + 版本校验 (lib/version.js)                │
│  ├─ 音频索引与清理 (lib/audiostore.js)                                    │
│  └─ 引擎生命周期（启动/探测/权重切换/日志）                                 │
└───────────────▲──────────────────────────────────────────────────────────┘
                │ HTTP 127.0.0.1:<port>
┌───────────────┴──────────────────────────────────────────────────────────┐
│  GPT-SoVITS 推理服务 api_v2.py（engine/，随发行版分发，不含模型）           │
│  /set_gpt_weights /set_sovits_weights /tts                               │
└───────────────────────────────────────────────────────────────────────────┘
```

- Host 与 Client 通过 DSH 的 bundle 机制加载；`cordis.patch.yml` 声明 `dsh.bundle`/`dsh.client`。
- 所有路由都由 Host 注入到 DSH 的 Web 服务器前缀 `/dsh-read-aloud-gpt-sovits` 下。

## 2. 读一条回答的完整链路

1. Client 点击「朗读」→ `POST /read-message-stream { sessionId, messageId }`。
2. Host 通过 `ctx.agents` 读取会话，找到该 messageId 对应的助手消息文本
   （只接受 `turn/end` 收尾的回合，避免读到半截回答）。
3. 计算 `textHash` 与 `signature`（音色 + 参考音频 + 参考文本 + 语速 + 停顿 + 格式规则）。
4. 若索引里存在同 `signature` 的音频文件 → 直接返回 `done(replayed:true)`，不启动引擎。
5. 否则进入串行合成锁：
   - 确保引擎在线（必要时启动并等待就绪 + 预热）；
   - 必要时切换 GPT/SoVITS 权重；
   - `tn.js` 清洗文本 → 分段（按语言与标点）；
   - 逐段请求 `/tts`，每段落盘并立刻通过 NDJSON 推给 Client；
   - 全部分段合成后拼接为完整 WAV，写入索引，推送 `done`。
6. Client 收到 `clip` 事件即入队播放；收到 `done` 后记录总数，进度显示 `已播/总数`。
7. 分段临时文件在 60 秒后被删除；完整音频保留到清理策略命中。

## 3. 文本处理管道（`lib/tn.js`）

按顺序执行，目标是"能读出来"，不追求与原文逐字对应：

| 阶段 | 处理 | 示例 |
|---|---|---|
| 去 Markdown | 标题/列表/引用/代码块/表格线/强调符号 | `## 结论` → `结论` |
| 去 Emoji | 移除表情与符号图标 | `✅` → 删除 |
| 路径口语化 | 盘符 + 目录 + 文件名 | `E:\work\x.yaml` → `E 盘 work 目录下的 x 配置文件` |
| 网址口语化 | 域名/端口/路径分段读出 | `127.0.0.1:9880` → `本机九八八零端口` |
| 符号读音 | `-`/`_`/`/`/`&`/`+`/`=` 等按设置读法 | `GPT-SoVITS` → `GPT SoVITS` 或 `GPT 横杠 SoVITS` |
| 数字与单位 | 百分比、货币、速率 | `30%` → `百分之三十`；`¥0.02/分钟` → `零点零二元每分钟` |
| 换行与列表 | 换行变句号，序号转口语 | `1.` → `第一，` |
| 空格压缩 | 去掉排版空格，保留中英边界 | `a b c` → `a b c`（保留边界） |
| 分段 | 按中/英脚本与标点切段 | 中英各段分别合成 |

分段后每段带显式 `text_lang`（`zh` / `en`），**不使用 `auto`** —— 上游的自动语种检测
会把 `sm_120`、IP、英文缩写误判成日语/韩语。

## 4. 流式协议

`POST /read-message-stream` 返回 `application/x-ndjson`，每行一个 JSON：

```json
{"type":"clip","id":"<key>s0","url":"/dsh-read-aloud-gpt-sovits/audio/<key>s0.wav","index":0,"total":6,"durationSec":2.1,"messageId":"..."}
{"type":"done","id":"<key>","url":"/dsh-read-aloud-gpt-sovits/audio/<key>.wav","durationSec":27.06,"cached":false,"segments":6,"messageId":"..."}
{"type":"error","error":"引擎返回 400: ...","messageId":"..."}
```

- Client 侧维护 `epoch`：停止/切换会话/新请求都会递增并 `abort()` 正在进行的流，
  过期流推来的片段一律丢弃。
- 合成失败时 `error` 行给出可读原因（引擎 400 的 body 会被截断展示）。

## 5. 音频索引（`audio/index.json`）

```json
{
  "version": 2,
  "lastCleanupAt": 1700000000000,
  "items": {
    "<messageId>": {
      "<signature>": {
        "id": "<clipId>",
        "textHash": "<sha1>",
        "signature": "<sha1>",
        "createdAt": 1700000000000,
        "durationSec": 27.06,
        "spoken": "实际朗读的文本",
        "voice": "<voiceId>"
      }
    }
  }
}
```

- **一个回答可以有多份音频**，每个签名一份：A 音色生成过、切到 B、再切回 A 直接命中。
- 旧版（v1，一条回答一份）在读取时自动迁移。
- 命中条件：文件存在且 `textHash` 相同且签名相同。
- 清理：启动时按保留天数删除旧 WAV，并剔除失效索引；`/audio/clear` 清空全部。
- 分段临时文件（`<key>sN.wav`）不进索引，合成结束 60 秒后删除。

## 6. 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/config` | 设置、默认值、音色、引擎状态、音频统计 |
| POST | `/config` | 保存设置 |
| GET | `/health` | 引擎健康检查 |
| POST | `/engine/start｜stop｜warmup` | 引擎控制 |
| GET | `/engine/status` | 引擎状态与 PID |
| POST | `/voices` | 注册音色（校验版本/底模，返回 400 + 原因） |
| GET | `/voices` | 音色列表与当前选择 |
| POST | `/voices/select｜delete｜upload` | 选择 / 删除 / 流式上传权重 |
| POST | `/speak` | 合成任意文本（工具与试听共用） |
| GET | `/last-answer` | 最近一条完成的回答 |
| POST | `/read-message` | 非流式朗读一条回答 |
| POST | `/read-message-stream` | 流式朗读（NDJSON） |
| GET | `/audio/stats｜cleanup｜clear` | 音频统计 / 清理 / 清空 |
| GET | `/audio/<clipId>.wav` | 音频文件 |
| GET | `/debug/auto` | 最近的客户端/服务端遥测（排查用） |

同源校验：要求 `Sec-Fetch-Site` 为 `same-origin`/`none`，且 `Origin`（若存在）与 Host 一致；
跨源网页请求一律 403。

## 7. 引擎管理（Host）

- **按需启动**：`ensureEngine()` 先探测，不可达则 `spawn(runtime/python.exe api_v2.py -a 127.0.0.1 -p <port>)`，
  `cwd` 为引擎目录，日志写入 `engine/logs/api.log`。
- **就绪等待**：轮询 `/docs` 直到 200，最长 150 秒；随后做一次预热推理，
  避免首次请求返回 1 秒/16 kHz 的占位音频。
- **权重切换**：`loadedWeights` 缓存当前权重对，变化时调用 `/set_gpt_weights`、`/set_sovits_weights`。
- **串行锁**：合成任务排队执行，防止两个音色并发切换权重造成串音。
- **停止语义**：只终止插件自己启动的子进程；若端口被外部进程占用，返回 `external:true` 并提示。

## 8. 安全与隐私

- 插件运行时不访问互联网，只与本机 `127.0.0.1:<port>` 通信。
- 路由做同源校验，防止任意网页跨源调用本地合成接口。
- 音频、索引、设置全部保存在本机（DSH 数据目录与插件目录），不上传。
- 发布包不含任何模型、日志、音色与参考音频；源码中的示例路径均为占位符。

> 注意：本机其他进程仍可直接访问回环端口，这是本机信任边界的一部分；
> 如需对外暴露，请自行加反向代理与鉴权。

### 调优参数（v0.2.0）

| 参数 | 默认 | 作用 |
|---|---|---|
| preloadEngine | true | 插件加载即启动引擎并预热 |
| parallelInfer | true | 一次请求内并行合成多句 |
| mergeShortChars | 12 | 短于该字数的段并入相邻段 |
| 	emperature | 0.7 | 降低随机性，减少换气/叹气 |
| 	opK / 	opP | 8 / 0.9 | 同上 |
| epetitionPenalty | 1.3 | 抑制重复音节 |
| gapMs | 40 | 段间静音长度 |

这些字段同时参与音频缓存键：改动后会重新合成，避免播放旧参数的音频。
## 9. 打包与发布

| 包 | 内容 | 用途 |
|---|---|---|
| `GPT-SoVITS-DSH-Read-Aloud-src-*.zip` | 插件源码 + 文档（无引擎、无模型） | 开发者，配合已有 GPT-SoVITS |
| `GPT-SoVITS-DSH-Read-Aloud-full-*.zip` | 源码 + 引擎代码 + Python 运行时（**无任何模型**） | 开箱安装，按 `MODELS.md` 放模型 |

构建检查：

```bash
node --check index.js client.js lib/*.js
node scripts/package-check.mjs     # 报告运行时与各版本基础模型是否齐全
```

发布前需确认：无 `.ckpt/.pth/.pt/.bin` 等权重、无 `voices.json`、无 `audio/`、
无个人路径与训练日志。

## 10. 已知限制

- 仅在 Web / 桌面 GUI 可听；CLI 与 IM 通道没有音频输出。
- 中英混排会拆成多段请求，段数越多越慢；缓存命中后即时返回。
- 朗读内容与原文不逐字对应（符号读成词、路径口语化），这是刻意的设计取舍。
- 版本校验依赖 SoVITS 文件头与 GPT 的训练底模名；极老、无版本标记的权重会被拒绝导入。
- 服务端错误文案目前为中文。

## 11. 致谢

- 语音合成算法、推理服务与训练流程：**GPT-SoVITS**（<https://github.com/RVC-Boss/GPT-SoVITS>，MIT）。
- 文本口语化规则参考了中文 TTS 前端的常见做法（RMB/百分数/端口/路径读法）。
- 官方资源与教程链接见仓库根目录 `RESOURCES.txt`。
