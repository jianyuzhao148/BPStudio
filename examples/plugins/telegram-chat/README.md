# Telegram Bot 对话扩展

## 以自己的 Bot 身份收发消息、图片与审批按钮

在「工具 → Agent / 服务 → 扩展插件」里重新扫描并启用本扩展，将 BotFather 提供的 Token 填到 **BotFather Bot Token** 字段，建议同时填写 **允许的聊天 ID 白名单**（如自己的 chatId），保存并点击「检测 Bot Token 连通性」确认可用。插件由 Node.js 加载，Bot API 模式只需配置 Token。个人账号模式另需 Python 与 Telethon。

### 自动触发（消息 + 审批按钮 + 用户回传图片）

在桌面版添加「Telegram 用户消息触发」（`telegram.on-message` / `bp.onTelegramMessage`），点击蓝图的「开启监听」：

- 同时监听普通文本/图片消息（`eventType = "message"`，含 `replyToMessageId` 便于按回复消息反查任务上下文）以及内联审批按钮点击（`eventType = "callback"`，自动应答停止转圈并在 `callbackData` 输出回调值）；
- 当用户在 Telegram 回传图片（如手机涂鸦圈注后的截图）时，触发器自动下载高清图保存到工作区产物目录并输出到 `image: Image` 引脚，可直接接入多模态 `ai.agent`；
- 默认以 **`parallel` 并发多实例模式（4 并发）**运行，按钮审批回调与新消息互不阻塞，也可在节点属性切换为 **`keyed`（按 `chatId` 分组并发、同会话保序）**、**`queue`（串行排队）** 或 **`skip`（忙时跳过）**。超过并发上限的事件按到达顺序在内存队列补位执行；停止监听会清空待运行队列。同一 Bot 同时只开启一个收信实例，且不能同时启用 webhook。

### 发送节点一览

- **Bot 发送文本**（`telegram.send-message` / `bp.telegramSendMessage`）：支持可选 `parseMode`（纯文本 / HTML / MarkdownV2）与 `buttons`（内联按钮 JSON，例如 `[[["✅ 通过","approve:task_1"],["✏️ 未通过","reject:task_1"]]]`）。
- **Bot 发送图片**（`telegram.send-photo` / `bp.telegramSendPhoto`）：上传本地工作区 `Image`，支持说明文案与内联审批按钮。
- **Bot 发送图片组**（`telegram.send-media-group` / `bp.telegramSendMediaGroup`）：一次上传 1–10 张 `Image[]` 作为 Telegram 相册（传入 1 张时自动平滑回退为 `sendPhoto`）。
- **Bot 更新或清除按钮**（`telegram.edit-buttons` / `bp.telegramEditButtons`）：审批通过/驳回后更新或清空指定 `messageId` 的旧内联按钮，防止重复点击。
- **Bot 接收用户消息**（`telegram.receive-message` / `bp.telegramReceiveMessage`）：单次长轮询读取并确认一条消息或按钮回调。

## 用个人账号与其他 Bot 对话

在 BP Studio 桌面版或 CLI 中，用 `telegram.ask-bot`（`bp.telegramAskBot`）以个人 Telegram 账号向已有 Bot 发送文本或命令，等待该私聊中的第一条新回复。输出包含回复文本（媒体消息取说明）和消息 ID。多轮对话可串联多个节点。同一账号一次执行一个请求。

## 首次登录（Windows PowerShell）

在本扩展目录打开终端。以下命令把依赖装入当前用户的独立环境。

```powershell
python -m venv "$env:LOCALAPPDATA\BPStudio\telegram-venv"
$telegramPython = "$env:LOCALAPPDATA\BPStudio\telegram-venv\Scripts\python.exe"
& $telegramPython -m pip install -r requirements.txt
& $telegramPython -I -X utf8 chat.py login
```

按提示输入自己应用的 api_id、api_hash、手机号和 Telegram 验证码；若开启两步验证，还需输入密码。应用凭据和已授权会话保存在当前用户目录的 `.bpstudio-telegram`，其中的 session 文件可用于登录账号，请妥善保管。可在 Telegram 的设备管理里撤销授权。登录后，在插件设置的「已安装 Telethon 的 Python 解释器」填入上面的 `$telegramPython` 对应路径。[Telegram 应用凭据申请说明](https://core.telegram.org/api/obtaining_api_id)

可从仓库根目录运行 `bp verify-plugin examples/plugins/telegram-chat` 验证加载和节点注册。
