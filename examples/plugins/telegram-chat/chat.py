"""Personal Telegram session for the BP Studio desktop/CLI extension."""
import asyncio
from contextlib import closing
from getpass import getpass
import json
import os
from pathlib import Path
import sqlite3
import sys

try:
    from telethon import TelegramClient
except ModuleNotFoundError:
    sys.exit("请使用已安装 requirements.txt 依赖的 Python 解释器。")


async def interact(client, username, text, timeout):
    if not await client.is_user_authorized():
        raise ValueError("账号授权已失效，请重新运行 chat.py login。")
    if (await client.get_me()).bot:
        raise ValueError("当前会话属于 Bot，请使用个人账号登录。")
    peer = await client.get_entity(username)
    if not getattr(peer, "bot", False):
        raise ValueError("目标用户不是 Telegram Bot。")
    async with client.conversation(peer, timeout=timeout) as conversation:
        sent = await conversation.send_message(text, parse_mode=None)
        try:
            reply = await conversation.get_response(sent)
        except asyncio.TimeoutError:
            raise ValueError("消息已发送，等待 Bot 回复超时。") from None
        return {"reply": reply.raw_text or "", "messageId": reply.id}


async def main(args):
    login = args == ["login"]
    if not login and (len(args) != 5 or args[0] != "ask"):
        raise ValueError("用法：python chat.py login")
    root = (Path.home() if login else Path(args[1])) / ".bpstudio-telegram"
    config = root / "app.json"
    session = root / "account.session"
    if not login and not (config.is_file() and session.is_file()):
        raise ValueError("请先在终端运行 chat.py login 登录 Telegram。")
    root.mkdir(mode=0o700, exist_ok=True)
    # One active exchange per local account, including across BP Studio processes.
    with closing(sqlite3.connect(root / "busy.sqlite", timeout=0)) as lock:
        try:
            lock.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as err:
            raise ValueError("账号正忙或会话目录不可写，请稍后重试。") from err
        if login and not config.exists():
            api_id = int(input("Telegram api_id: ").strip())
            api_hash = getpass("Telegram api_hash: ").strip()
            if api_id < 1 or not api_hash:
                raise ValueError("请填写有效的 api_id 和 api_hash。")
            temporary = config.with_suffix(".tmp")
            temporary.write_text(json.dumps({"api_id": api_id, "api_hash": api_hash}), encoding="utf-8")
            temporary.replace(config)
        credentials = json.loads(config.read_text(encoding="utf-8"))
        client = TelegramClient(str(session), **credentials, flood_sleep_threshold=0)
        try:
            if login:
                await client.start(phone=lambda: input("个人账号手机号（含国家码）: ").strip())
                if (await client.get_me()).bot:
                    await client.log_out()
                    raise ValueError("请使用个人账号的手机号登录。")
                print("Telegram 个人账号已授权。")
            else:
                await client.connect()
                result = await interact(client, args[2], args[3], int(args[4]))
                print(json.dumps(result))
        finally:
            await client.disconnect()


if __name__ == "__main__":
    os.umask(0o077)
    try:
        asyncio.run(main(sys.argv[1:]))
    except (ValueError, OSError) as exc:
        sys.exit(str(exc))
    except Exception as exc:
        sys.exit(f"Telegram 请求失败（{type(exc).__name__}）。请检查账号状态和网络。")
