#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AI 事件生成器（问答的流式事件流）。

从 main.py 抽出 —— 这里只管「把一次 AI 请求变成一串事件」，
⛔ 不管 HTTP 响应怎么写、不管进程主循环。

⚠ 出题走的是同一个 _ask_events，只是 system 参数不同 ——
  曾经的专用出题事件流已删除（2026-11-20）。
"""


import ai_core.client as ai
from ai_core import context
from ai_core.log import _log


# ★ 数据模块一律从 context 取（core 注入 db_client 的代理）——
#   ⛔ 不要直接 import graphdb / source：
#      graphdb.get_code 内部会 `_open(root)` —— 在 core 里再开一次图库，
#      就和 db worker 抢同一个 LadybugDB 文件了。
def _gdb():
    return context.db("graphdb")


def _src():
    return context.db("snapshot")
# ★★ 问答和出题都走 chat_with_tools，都需要工具集与执行器。
#   ⛔ 上一轮删死代码时误删了这条 import —— 表现为「NameError: READ_TOOLS」。
from ai_core.tools import READ_TOOLS, _make_tool_executor, node_snippet



def _snippet_of(project, node: dict) -> tuple[str, str]:
    """出题预读：和 read_file 用**同一份**实现（line→line_end + 截断标注）。

    给的是初始窗口（120 行）；若节点更长，正文会带「截断 + offset」提示，
    模型可以继续用 read_file 工具续读后半段。
    """
    lang = ""
    try:
        lang = str(_src().read(project["data"], node.get("rel_path") or "").get("lang") or "")
    except Exception:  # noqa: BLE001
        pass
    return node_snippet(project["root"], node, 120, 0), lang



def build_ask_context(project, vid: int, question: str, system: str = "ask") -> list[dict]:
    """★ 在 **core 进程**里准备问答上下文（它有 IO 授权）。

    AI 进程不查库：core 查好 node / snippet，组装 messages，再发给 ai worker。
    """
    node = _gdb().get_code(project["data"], vid)
    if not node:
        _log("questions: node NOT FOUND vid=", vid)
        raise ValueError("节点不存在")
    _log("questions: node=", node.get("kind"), node.get("name"),
         "@", node.get("rel_path"))
    q = str(question or "").strip()
    if not q:
        raise ValueError("问题不能为空")
    if system == "questions":
        snippet, lang = _snippet_of(project, node)
    else:
        snippet, lang = "", ""
    return ai.build_ask_messages(node, snippet, lang, [], [], [], q, system=system)


def _ask_events(project, vid: int, question: str, system: str = "ask"):
    """旧版：本地直接跑问答（保留给单进程/测试用）。

    ★ 正常运行走 core.build_ask_context → ai worker.op_chat（工具经 core 中转）。
    """
    messages = build_ask_context(project, vid, question, system=system)
    # ★★ 建取消令牌，并把 token 作为第一个事件告诉前端
    #   （所有者 2026-11-19：「openwebui应该都可以的吧？这是标准配置吧？」）
    token, cancel_evt = ai.new_cancel_token()
    try:
        yield {"event": "started", "token": token}
        # ★ 允许模型顺着图谱再读几个节点（⛔ 只读，停止时立刻断 LLM 连接）
        yield from ai.chat_with_tools(
            messages,
            READ_TOOLS,
            _make_tool_executor(project),
            # ★★ 推理模型（DeepSeek R1 等）的思考也占 completion tokens：
            #   800 会被思考吃光、正文一个字都出不来（用户看到"思考到一半就没了"）
            max_tokens=4000,
            cancel=cancel_evt,
        )
    except ai.CancelledError:
        # 用户主动停止：不往前端抛错误，悄悄结束
        yield {"event": "cancelled"}
    finally:
        ai.unregister_token(token)


