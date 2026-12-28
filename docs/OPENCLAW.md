# 可选 OpenClaw / ClawBot 集成

本项目默认使用腾讯官方微信 **iLink Bot API** 直连，原因是个人 1v1 的核心回复完全由泡泡信号自己的抽卡、回复和角色信号引擎决定，不需要 LLM，也不需要让 OpenClaw 的智能体决定回复。

因此默认部署包不会启动 OpenClaw；中继服务本身也不依赖 OpenClaw 或任何模型 Key。

如果你仍然希望在同一台机器上运行 OpenClaw，使用官方 ClawBot 插件或后续接入自己的 AI Agent，可以额外启动：

```bash
OPENCLAW_GATEWAY_TOKEN=change-me \
  docker compose -f docker-compose.openclaw.yml up -d
```

或者进入初始化向导：

```bash
docker compose -f docker-compose.openclaw.yml run --rm openclaw-gateway openclaw onboard
```

注意：

- 官方 OpenClaw 镜像和插件版本会持续更新，请以 OpenClaw 官方文档为准；
- OpenClaw 的模型配置不会自动接入泡泡信号的核心抽卡/回复/角色信号引擎；
- 同一个微信 ClawBot 不要同时绑定到直连 iLink 中继和 OpenClaw 微信插件，避免重复消费消息；
- 如果你要运行 OpenClaw 并使用官方 ClawBot 插件，请先停止中继的微信绑定，或使用另一个微信 Bot 账号；
- 本项目的核心确定性模式不需要 OpenAI 兼容接口或 Key。

基于当前实现，最稳妥的个人使用方式是：

1. 只启动默认中继服务；
2. 在初始化向导里扫码绑定自己的 ClawBot；
3. 核心回复由泡泡信号引擎完成；
4. 如果以后需要 AI 语音或其他外部能力，再将 OpenClaw 或模型服务作为旁路接入。
