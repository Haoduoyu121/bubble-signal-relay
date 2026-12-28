# Bubble Signal Relay

[![CI](https://github.com/Haoduoyu121/bubble-signal-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/Haoduoyu121/bubble-signal-relay/actions/workflows/ci.yml)

泡泡信号个人 1v1 云端中继：每个用户部署自己的服务，通过官方微信 ClawBot/iLink 个人单聊通道，用泡泡信号自己的抽卡、回复和角色信号引擎与角色聊天。

- 一个实例只使用一个角色、一个微信 ClawBot；
- 核心回复不调用 LLM；
- 支持文字、图片、表情包（以图片形式发送）；
- 微信端聊天记录单向镜像到本地泡泡信号，本地只读；
- 云端修改角色、字卡、图片后同步回本地；
- 数据保存在用户自己的服务器。

## 快速开始

要求：Linux、Docker Engine、Docker Compose v2。

```bash
git clone https://github.com/Haoduoyu121/bubble-signal-relay.git
cd bubble-signal-relay
chmod +x scripts/install.sh
./scripts/install.sh
```

脚本会生成 `.env`、随机初始化口令，构建并启动服务。然后在浏览器打开：

```text
http://<服务器公网IP>:8787
```

初始化向导流程：

1. 输入 `.env` 中的 `SETUP_TOKEN` 和管理密码；
2. 上传泡泡信号 `.heartbox` 备份，选择当前角色；
3. 点击“生成绑定二维码”，用手机微信扫码并确认；
4. 复制“中继地址”和“镜像配对码”；
5. 在本地泡泡信号“设置 → 云端镜像”填入；
6. 用“测试回复引擎”确认字卡已正确导入。

首次使用仍然需要扫码绑定 ClawBot；一键部署无法替代微信授权。

## 当前已实现

### 云端中继

- SQLite 元数据/消息/字卡存储；
- 图片媒体文件存储；
- 管理密码、管理 Token、镜像配对码；
- 初始化向导；
- 角色/字卡/图片上传和筛选，只保留选中角色和自己的字卡、图片；
- 角色设置、字卡编辑 API；
- 只读镜像快照 API；
- 管理台测试回复。

### 泡泡信号引擎

已迁移到服务端的核心路径：

- 文字/表情/拍一拍/图片/表情包字卡抽卡；
- 字卡权重、发送时段、隐藏/删除状态、所属卡组禁用；
- 回复条数、回复延迟、多条回复；
- 读不回（静默/系统提示）；
- 复述用户上一句；
- 角色偶尔请求用户重说；
- 文字回复偶发引用用户消息（iLink ref_msg）；
- 拼字卡（从角色/公共文字卡片段拼成一句话）并可学习片段；
- 空卡池兜底回复；
- 图片/表情包媒体组；
- 角色信号计算；
- 角色信号自动调整；
- 抽卡使用次数/最近使用时间记录；
- 可选 TTS：OpenAI 兼容语音合成，文字回复可附带音频文件；
- 不调用任何 LLM 决定回复。

### 微信通道

直接使用腾讯官方 iLink Bot API（与官方 ClawBot 插件相同协议）：

- 二维码登录；
- 数字验证码流程；
- 微信 long-poll 收取消息；
- 发送文字；
- 发送图片（包括表情包卡按图片发送）；
- 接收微信图片并保存到中继媒体库；
- 用户上下文 token 持久化；
- 微信消息去重；
- 服务重启后恢复账号和同步缓冲。

> 本项目核心模式直接使用官方 iLink 通道，因此不需要 OpenClaw 或 LLM。OpenClaw/ClawBot 官方插件仍可用于其他扩展场景；不要把本项目与腾讯官方插件混淆。

OpenClaw 的官方镜像作为**可选 sidecar**放在 `docker-compose.openclaw.yml` 中，详见 [docs/OPENCLAW.md](docs/OPENCLAW.md)。默认一键部署不会启动它，也不会让任何模型参与核心回复。

### 本地镜像

本地泡泡信号新增“设置 → 云端镜像”：

- 填入中继地址和镜像配对码；
- 每 8 秒拉取一次云端快照；
- 同步角色、设置、字卡组、字卡、媒体组、消息、图片；
- 云端角色对应的本地聊天变成只读；
- 本地输入框被替换为只读提示；
- 不发送本地消息，不触发本地回复；
- 云端角色/字卡/图片变化会覆盖本地对应数据。

镜像时只替换当前云端角色拥有的字符/记忆字卡组和字卡；公共字卡默认做增量更新，不删除本地其它角色的数据。

## 目录

```text
src/
  index.ts                   Express API、管理端、镜像端、微信运行时
  db.ts                      SQLite 和媒体存储
  importer.ts                .heartbox 包筛选/导入
  types.ts                   角色、字卡、消息、镜像类型
  engine/
    replyEngine.ts           抽卡、回复、媒体组、读不回
    cardSendTime.ts          字卡发送时段
    roleSignal.ts            角色信号计算
  wechat/
    ilink.ts                 官方 iLink QR 登录/收发/图片上传
    runtime.ts               微信 long-poll 和消息路由
public/
  index.html                 初始化向导
  setup.js                   向导逻辑
  styles.css                 向导样式
scripts/install.sh           一键部署
tests/run.ts                 引擎和导入测试
```

## 本地开发

```bash
npm install
npm run typecheck
npm test
npm run dev
```

默认数据目录 `./data`。开发时可用：

```bash
DATA_DIR=./data-test PORT=8787 npm run dev
```

## 部署 API 摘要

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| GET | `/api/setup/status` | 初始化状态 |
| POST | `/api/setup/init` | 首次初始化 |
| POST | `/api/setup/login` | 管理台登录 |
| GET | `/api/admin/status` | 当前角色、字卡、微信状态 |
| POST | `/api/admin/import` | 导入 `.heartbox` 中的选定角色 |
| GET | `/api/admin/cards` | 列出字卡 |
| PUT | `/api/admin/cards/:id` | 修改字卡 |
| POST | `/api/admin/cards` | 新增字卡 |
| DELETE | `/api/admin/cards/:id` | 删除字卡 |
| PUT | `/api/admin/character` | 修改角色和设置 |
| POST | `/api/admin/wechat/qr` | 生成微信绑定二维码 |
| GET | `/api/admin/wechat/qr/:sessionKey` | 轮询绑定状态 |
| POST | `/api/admin/wechat/qr/:sessionKey/verify` | 提交数字验证码 |
| POST | `/api/admin/wechat/logout` | 解除微信绑定 |
| POST | `/api/admin/wechat/reconnect` | 重启微信连接 |
| POST | `/api/admin/test-reply` | 仅测试云端引擎，不发送微信 |
| GET | `/api/admin/tts` | 读取 TTS 配置（Key 脱敏） |
| PUT | `/api/admin/tts` | 保存 TTS 配置 |
| POST | `/api/admin/tts/test` | 测试语音合成 |
| GET | `/api/mirror/snapshot` | 本地镜像快照 |
| GET | `/api/mirror/events` | 镜像事件（预留给后续增量同步） |
| GET | `/api/mirror/blob/:id` | 镜像图片/媒体 |

管理接口使用 `Authorization: Bearer <adminToken>`，镜像接口使用 `X-Mirror-Token`。

## 数据与隐私

- 数据默认保存在 `./data/relay.sqlite` 和 `./data/blobs/`；
- 不向中心服务器上传角色、字卡或聊天记录；
- 每个用户部署自己的实例，自己的 Key 和数据只在自己的服务器；
- 不要把 `data/`、`.env` 或微信绑定 token 提交到公开仓库。

## 当前限制 / 后续路线

这是第一版可用核心：

- 只支持一个当前角色、一个微信 ClawBot、一个用户；
- 不支持群聊、公众号、企业微信；
- 表情包按图片形式发送，不保证微信原生表情包；
- TTS 已支持 OpenAI 兼容合成并以音频文件发送；微信原生语音气泡暂不保证；
- 参考原版回复引擎的撤回、自动改字卡等扩展功能尚未迁移；
- 本地镜像当前使用快照轮询，事件增量同步接口已预留；
- 官方 OpenClaw/ClawBot 通道可直接使用官方插件；本项目核心模式使用官方 iLink 直连，避免无关 LLM 参与；
- 需要在真实微信 ClawBot 环境中验证扫码、图片和长轮询的账号权限。

## License

MIT
