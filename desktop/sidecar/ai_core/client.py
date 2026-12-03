#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ AI 接入：**OpenAI 兼容协议**（云端服务商 + 本地 Ollama）

## 所有者原话（逐字）

> 「注意不要写出漏洞，把用户的云端key泄露了，刷爆别人的token，
>   还有缓存命中率想办法高一点，减少token消耗。」

## 三条铁律

```
① Key 不泄露
   · 存 ASTROLABE_DATA_DIR/ai.json（⛔ 不在项目目录 ⇒ 不会被 git 带走）
   · 文件权限 600
   · 对外只返回打码（sk-****ab12）
   · 任何异常/日志出海前都过一遍 redact() —— 有的 SDK 会把请求头打进异常

② 不刷爆 token
   · 只在用户点按钮时调一次
   · ★ 重试交给 SDK：max_retries=2，只在「请求未被受理」时重试
     （408 / 409 / 429 / 5xx / 连接失败）；一旦开始 yield chunk 就不再重试，
     ⛔ 不存在「重试导致重复计费」。详见 provider.get_client()
   · max_tokens 由调用方封顶
   · ⛔ 不做「批量给所有节点生成」

③ 缓存命中率高
   · prompt 前缀固定：system → 节点静态信息 → 易变内容最后
   · ⛔ 不往 prompt 里塞时间戳 / 随机 id（会让前缀缓存全部失效）
```

## 为什么只支持 OpenAI 兼容协议

DeepSeek / Kimi / GLM / 通义 / OpenAI / **Ollama（`/v1`）** 都说同一套协议，
一个 client 通吃。Anthropic 走 `/v1/messages`，是不同的协议（所有者 2026-11-15：
「Claude 那兼容可以先不做，外网访问慢不说，还限制中文」）。
"""

from __future__ import annotations

import json
import threading
import queue
import time
import urllib.error
import urllib.request


from ai_core.prompts import (  # noqa: E402 —— 提示词集中在 prompts.py
    ASK_SYSTEM,
    BASE_SYSTEM,
    COMPLETE_SYSTEM,
    QUESTIONS_SYSTEM,
    TITLE_SYSTEM,
)
from ai_core.path_prompts import RECOMMEND_SYSTEM, SCORE_SYSTEM  # 学习路径
from ai_core.path_score import score_evidence, LEVEL_LABEL  # 学习路径打分
from openai import OpenAI, Timeout

from ai_core import provider  # ★ SDK 传输层（2026-11-30）
from ai_core.settings import (  # noqa: F401 —— 兼容旧调用（main.py 用 ai.public/save/redact）
    DEFAULT_ACTIVE,
    PRESETS,
    active,
    config_path,
    load,
    mask,
    public,
    redact,
    save,
)



# ============================================================================
# 管理类 HTTP（模型列表 / 本地连通探测）
# ============================================================================
# ⚠ 这里故意仍用标准库（2026-11-30 换 SDK 时保留），两个调用方：
#   · list_models()：`models.list()` 会做严格校验，各家兼容层的怪异返回
#     会抛 ValidationError；手写的这版只取 `id`，宽容得多。
#   · probe() 的本地分支：`GET /models` 毫秒返回，问的是「Ollama 活着吗」。
#   ⛔ 不要因为「统一用 SDK」把它们换掉。
def _call(url: str, payload: dict | None, key: str, timeout: float) -> dict:
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST" if data else "GET")
    req.add_header("Content-Type", "application/json")
    if key:
        req.add_header("Authorization", f"Bearer {key}")
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
        body = resp.read().decode("utf-8", "replace")
    return json.loads(body) if body.strip() else {}


def list_models(provider_id: str = "") -> dict:
    """拉取该服务商的模型列表（`GET {base}/models`）。

    ★ 覆盖：Ollama 的 `/v1/models`、DeepSeek / Kimi / GLM / 通义 / OpenAI
      都实现了这个端点。拉不到不算错误 —— 前端仍可手输模型名。
    ⛔ 不缓存：模型列表会因为本地 `ollama pull` 而变，几秒的请求不值得缓存。
    """
    cfg = load()
    pid = provider_id if provider_id in PRESETS else cfg["active"]
    p = cfg["providers"].get(pid) or {}
    preset = PRESETS.get(pid) or {}
    base = (p.get("base_url") or preset.get("base_url") or "").rstrip("/")
    if not base:
        return {"ok": False, "models": [], "detail": "没有填地址"}

    key = (p.get("api_key") or "").strip()
    if preset.get("needs_key") and not key:
        return {"ok": False, "models": [], "detail": "还没有填 API Key"}

    try:
        data = _call(f"{base}/models", None, key, 12)
    except urllib.error.HTTPError as exc:
        detail = f"HTTP {exc.code}"
        try:
            detail += f" {exc.read().decode('utf-8', 'replace')[:160]}"
        except Exception:  # noqa: BLE001
            pass
        return {"ok": False, "models": [], "detail": redact(detail)}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "models": [], "detail": redact(str(exc))}

    models: list[str] = []
    items = data.get("data") if isinstance(data, dict) else None
    for it in items or []:
        if isinstance(it, dict):
            mid = it.get("id") or it.get("name")
            if mid:
                models.append(str(mid))
    models.sort()
    return {"ok": True, "models": models, "detail": ""}


def probe(provider_id: str = "") -> dict:
    """连通性测试。

    · 本地：`GET {base}/models`（Ollama 没启动会直接连不上）
    · 云端：`POST {base}/chat/completions`，`max_tokens=1`（最便宜的验证方式）
    """
    cfg = load()
    pid = provider_id if provider_id in PRESETS else cfg["active"]
    p = cfg["providers"].get(pid) or {}
    preset = PRESETS.get(pid) or {}
    base = (p.get("base_url") or preset.get("base_url") or "").rstrip("/")
    if not base:
        return {"ok": False, "provider": pid, "detail": "没有 base_url", "latency_ms": 0}

    key = (p.get("api_key") or "").strip()
    if preset.get("needs_key") and not key:
        return {"ok": False, "provider": pid, "detail": "还没有填 API Key", "latency_ms": 0}

    t0 = time.time()
    model = p.get("model") or preset.get("model") or ""
    try:
        # ★★ 本地 / 云端探测方式不同（所有者 2026-11-30）：
        #   · 本地 Ollama → `GET /models`：毫秒级，问的就是「服务活着吗」。
        #     ⛔ 绝不能发 chat 补全：7B 冷启动要 10~60 秒把权重读进内存，
        #     探测超时后用户会被告知「连不上」，而模型其实正在加载。
        #   · 云端 → 一次 1-token 补全：验证 key / 模型名 / 配额都对。
        if pid == "local":
            _call(f"{base}/models", None, key, 8)
        else:
            # ⚠ 临时 client（不进程池）：探测的是「指定的 pid」，
            #   而 client 池只缓存「当前 active」。
            probe_client = OpenAI(
                base_url=base,
                api_key=key or "not-needed",
                timeout=Timeout(connect=10, read=20, write=10, pool=10),
                max_retries=0,  # 探测要立刻出结果，⛔ 不重试
            )
            try:
                probe_client.chat.completions.create(
                    model=model,
                    messages=[{"role": "user", "content": "hi"}],
                    max_tokens=1,
                    stream=False,
                )
            finally:
                try:
                    probe_client.close()
                except Exception:  # noqa: BLE001
                    pass
        return {
            "ok": True,
            "provider": pid,
            "detail": "",
            "latency_ms": int((time.time() - t0) * 1000),
        }
    except Exception as exc:  # noqa: BLE001
        # 本地分支走标准库（urllib），云端走 SDK —— 两类异常统一成一句话
        if isinstance(exc, urllib.error.HTTPError):
            msg = f"HTTP {exc.code}"
            try:
                msg += f" {exc.read().decode('utf-8', 'replace')[:200]}"
            except Exception:  # noqa: BLE001
                pass
        else:
            msg = str(provider.map_error(exc))
        # ⚠ 本地连不上时把「怎么启动」说清楚，⛔ 不要只说 connection refused
        if pid == "local":
            # ★ 地址不是本机 ⇒ 是局域网里另一台机器，提示要换（不是「先 ollama serve」）
            remote = ("localhost" not in base) and ("127.0.0.1" not in base)
            low = msg.lower()
            if remote:
                msg = (
                    f"连不上 {base}：{msg}。"
                    "对方机器需以 OLLAMA_HOST=0.0.0.0 启动，并放行 11434 端口"
                )
            elif "refused" in low or "connect" in low:
                msg = "连不上 Ollama：先在终端运行 `ollama serve`（或确认 11434 端口）"
        return {
            "ok": False,
            "provider": pid,
            "detail": redact(msg),
            "latency_ms": int((time.time() - t0) * 1000),
        }


# ============================================================================
# 小结草稿：prompt 组装（顺序 = 缓存命中率）
# ============================================================================
# ★ 草稿和问答**共用同一个 system 开头**：
#   前缀越一致，provider 的前缀缓存命中率越高（DeepSeek / OpenAI 都按前缀计价）


MAX_NEIGHBORS = 8
MAX_SAMPLES = 2
MAX_SAMPLE_CHARS = 120


def _context_block(
    node: dict,
    snippet: str,
    lang: str,
    upstream: list[dict],
    downstream: list[dict],
    samples: list[dict],
) -> str:
    """节点上下文：**只给类型、名字、路径**。

    所有者原话（2026-11-18）：
    「你这还是加了签名，甚至还在明说目录暗示ai，不让ai自己根据传入的类型
      自行判断要读哪些节点信息。」

    ## 所以这里什么都不判断

    不给签名、不给源码、不说「这是目录」「这是空文件」——
    类型已经在第一行写着了（dir / file / function / method…），
    模型自己知道该不该读源码、该用 cypher 查什么。

    ⚠ 后面那些参数保留只为兼容调用方，内容一律不用。
    """
    kind = str(node.get("kind") or "").lower()
    # ★ rel_path 对**所有**节点都是相对路径（dir 也一样），⛔ 不再回退 qname
    path = str(node.get("rel_path") or "").strip()
    return "\n".join(
        [
            f"[节点] {kind} {node.get('name') or ''}",
            f"[路径] {path}",
        ]
    )


def build_ask_messages(
    node: dict,
    snippet: str,
    lang: str,
    upstream: list[dict],
    downstream: list[dict],
    samples: list[dict],
    question: str,
    system: str = "ask",
) -> list[dict]:
    """组装**问答**的 prompt。

    ★ 上下文段与草稿逐字相同 ⇒ 先让草稿跑过一次的项目，
      再问问题能命中前缀缓存（便宜约 10 倍）。
    """
    ctx = _context_block(node, snippet, lang, upstream, downstream, samples)
    q = str(question or "").strip()
    # ★★ 提示词要**完全分开**：这是两件不同的事，不只是 system 不同
    #   所有者原话（2026-11-20）：「提示词要分开，这是在做两件不同的事」
    #   · ask       → 用户提问，期待对这个问题的回答
    #   · questions → 系统出题，期待符合格式的问题清单
    if system == "questions":
        sys_text = QUESTIONS_SYSTEM
        # ⛔ 不写「【问题】用户原话」——这一轮根本没有用户问题，
        #   只有节点本身；出题指令全在 system 里
        user_text = f"{ctx}\n【任务】按 system 的要求，对这个节点出题。"
    else:
        sys_text = ASK_SYSTEM
        user_text = f"{ctx}\n【问题】{q}\n（只答这个问题，不要写小结。）"
    return [
        {"role": "system", "content": sys_text},
        {"role": "user", "content": user_text},
    ]




# ★★ 补全的「心理状态」要跟着标签走 —— 所有者原话：
#   「补全的心理状态也要符合选中的标签，写在提示词里」
#   ⚠ 「质疑」与「困惑」的区别来自 kindMeta.ts 里的既有定义：
#     质疑 = 有立场（觉得该那样写）；困惑 = 没立场、只是缺信息。
KIND_HINTS = {
    "flash": (
        "这条笔记是「灵光一闪」：作者刚想通一点东西，心情是兴奋但还没组织好。"
        "顺着这个念头往下推半步，说清「突然明白了什么」就够了，"
        "⛔ 不要展开成论证或正式总结。"
    ),
    "question": (
        "这条笔记是「质疑」：作者认为应该有别的写法，心里是有立场的。"
        "把「那样写为什么更好」的理据说出来，形成一句追问；"
        "⛔ 不要退回去解释被质疑的那段代码。"
    ),
    "confuse": (
        "这条笔记是「困惑」：作者没看懂，只是缺信息，还没有立场。"
        "说清「卡在哪一步、哪个词不明白」，用疑问的口吻；"
        "⛔ 不要直接把答案写出来 —— 那会跳过「发现自己不懂」这一步。"
    ),
    "pitfall": (
        "这条笔记是「踩坑」：作者踩到过问题，想留住教训。"
        "说清「什么情况下会出错、错成什么样」，⛔ 不要写成普适的总结。"
    ),
    "summary": (
        "这条笔记是「小结」：作者在把一片知识串起来。"
        "平实地陈述它做什么、为什么这么写，这里可以比其它类型稍微展开。"
    ),
}


def build_complete_messages(
    node: dict,
    snippet: str,
    lang: str,
    upstream: list[dict],
    downstream: list[dict],
    doc: str,
    before: str,
    kind: str = "",
) -> list[dict]:
    """行内补全的 prompt：由「作者正在写的半句」续写十几个字。

    ★ 带上**整篇已写内容**（学语气），但⛔ 不要求模仿思维方式 ——
      提示词里只说「顺着用词和语气」，并允许更清楚的表述。
    ★ 上下文段与问答/（原）草稿共用，前缀保持稳定，能吃 provider 缓存。
    """
    ctx = _context_block(node, snippet, lang, upstream, downstream, [])
    # ★★ 以「光标向上的文字」为基础 —— 所有者原话：
    #   「应该光标在哪里，就以光标向上的文字为基础补全」
    #   ⛔ 不能只看当前段落：上一段说过什么，决定了下一句该往哪写。
    #   tail = 紧前的半句（接续用）；head = 更早的内容（学用词和语气）
    text = (before or doc or "").strip()
    tail = text[-300:]
    head = text[:-300].strip()[-600:]
    parts = [ctx]
    if head:
        parts.append(f"【作者已经写的内容（学它的用词和语气，不要照抄）】\n{head}")
    if tail:
        parts.append(f"【作者刚写到】\n{tail}")
    hint = KIND_HINTS.get(str(kind or "").strip())
    if hint:
        parts.append(f"【这条笔记的语气】\n{hint}")
    parts.append(
        "【任务】接着上面往下写**最要紧的那半句**（十几个字，一眼能看完），"
        "让作者知道下一句往哪写；⛔ 不要一次讲完所有细节。直接给出文字，不要解释。"
    )
    return [
        {"role": "system", "content": COMPLETE_SYSTEM},
        {"role": "user", "content": "\n\n".join(parts)},
    ]


# ============================================================================
# 流式对话（SSE）
# ============================================================================
# ============================================================================
# 起标题（正文够，⛔ 不需要节点上下文 —— 省一截 token）
# ============================================================================
KIND_LABELS = {
    "flash": "灵光一闪",
    "question": "质疑",
    "confuse": "困惑",
    "pitfall": "踩坑",
    "summary": "小结",
}



def build_recommend_messages(learned: list[dict], candidates: list[dict]) -> list[dict]:
    """
    学习路径：从候选里挑下一个该学的节点。

    @param learned    [{name, qname, summary}] —— 已学节点 + 用户小结摘要
    @param candidates [{vid, name, qname, rel_path, line, line_end, snippet}]
    """
    parts: list[str] = []

    # ★ 前缀固定：已学（可能很长）在前，易变的候选在后 —— 保住缓存命中率
    if learned:
        parts.append("【已学过的节点】")
        for n in learned[:40]:
            name = str(n.get("name") or n.get("qname") or "?")
            sm = " ".join(str(n.get("summary") or "").split())[:160]
            parts.append(f"· {name}" + (f" —— 小结：{sm}" if sm else ""))
    else:
        parts.append("【已学过的节点】无 —— 这是第一个要学的")

    parts.append("\n【候选节点（只从这些里选）】")
    for i, c in enumerate(candidates[:12]):
        parts.append(
            f"\n--- 候选 {i + 1} ---\n"
            f"vid: {c.get('vid')}\n"
            f"name: {c.get('name') or ''}  (qname: {c.get('qname') or ''})\n"
            f"file: {c.get('rel_path') or ''}:{c.get('line') or 0}-{c.get('line_end') or 0}\n"
            f"源码:\n{c.get('snippet') or '(读不到源码)'}"
        )
    parts.append("\n【任务】按 system 要求，从上面的候选里选一个，输出 JSON。")

    return [
        {"role": "system", "content": RECOMMEND_SYSTEM},
        {"role": "user", "content": "\n".join(parts)},
    ]


def build_score_messages(body_text: str, snippet: str, name: str = "") -> list[dict]:
    """学习路径：读小结 + 源码，输出 4 个证据布尔（分数由系统算）。"""
    parts = [
        f"【节点】{str(name or '').strip()[:120]}",
        f"【用户写的小结】\n{str(body_text or '').strip()[:1200]}",
        f"【该节点的源码】\n{str(snippet or '').strip()[:2000]}",
        "【任务】按 system 要求输出证据锚点 JSON。",
    ]
    return [
        {"role": "system", "content": SCORE_SYSTEM},
        {"role": "user", "content": "\n\n".join(parts)},
    ]


def _extract_json(text: str) -> dict:
    """从可能带前后缀/```围栏的文本里提取第一个 JSON 对象。"""
    import json
    raw = str(text or "").strip()
    # ① 直接解析
    try:
        o = json.loads(raw)
        return o if isinstance(o, dict) else {}
    except Exception:
        pass
    # ② 找第一个 { 到最后一个 }（模型常在前面写「好的」或在后面写说明）
    a, b = raw.find("{"), raw.rfind("}")
    if a >= 0 and b > a:
        try:
            o = json.loads(raw[a:b + 1])
            return o if isinstance(o, dict) else {}
        except Exception:
            pass
    return {}


def parse_recommend(text: str, valid_vids: list[int]) -> dict:
    """解析推荐输出：必须是合法候选 vid，否则视为 null（本地校验）。"""
    obj = _extract_json(text)
    if not obj:
        # ★ 把原始输出前 160 字带回来，方便定位是截断还是格式问题
        snippet = " ".join(str(text or "").split())[:160]
        return {"vid": None, "reason": f"(AI 输出不是合法 JSON: {snippet})"}
    try:
        vid = int(obj.get("vid"))
    except (TypeError, ValueError):
        return {"vid": None, "reason": str(obj.get("reason") or "")[:200]}
    if vid not in valid_vids:
        return {"vid": None, "reason": "(AI 选了非候选节点，已拒绝)"}
    return {"vid": vid, "reason": str(obj.get("reason") or "")[:300]}


def parse_score(text: str) -> dict:
    """解析打分输出：4 个布尔 + comment，再按固定权重算分。"""
    obj = _extract_json(text)
    ev = {
        "covers_what": bool(obj.get("covers_what")),
        "covers_how": bool(obj.get("covers_how")),
        "has_concrete": bool(obj.get("has_concrete")),
        "has_boundary": bool(obj.get("has_boundary")),
    }
    score, level = score_evidence(ev)
    return {
        "score": score,
        "level": level,
        "label": LEVEL_LABEL[level],
        "comment": str(obj.get("comment") or "")[:80],
        "evidence": ev,
    }


def build_title_messages(body_text: str, kind: str = "") -> list[dict]:
    """起标题的 prompt。★ 只用正文，⛔ 不塞源码/邻居（标题不该由代码决定）。"""
    parts: list[str] = []
    label = KIND_LABELS.get(str(kind or "").strip())
    if label:
        parts.append(f"【这条笔记的类型】{label}")
    parts.append(f"【正文】\n{str(body_text or '').strip()[:600]}")
    parts.append("【任务】起一个标题，直接输出标题本身。")
    return [
        {"role": "system", "content": TITLE_SYSTEM},
        {"role": "user", "content": "\n\n".join(parts)},
    ]


def clean_title(text: str) -> str:
    """清掉模型可能带的引号/书名号/句号，⛔ 不按句读截断（标题本来就短）。"""
    t = str(text or "").strip().replace("\n", " ")
    for ch in "《》\"'“”「」『』":
        t = t.replace(ch, "")
    t = t.strip().rstrip("。.，,；;：:")
    # ★ 模型有时仍带「小结：」「灵光一闪：」前缀 —— prompt 说了但它不一定听
    for label in KIND_LABELS.values():
        for sep in ("：", ":"):
            if t.startswith(label + sep):
                t = t[len(label) + 1 :].strip()
    return t[:40].strip()


# ============================================================================
# 节点思考题：带上下文出题 + 联系已学笔记
# ============================================================================
# ★★ 不同类型的节点，值得追问的东西完全不同
#
# 所有者原话（2026-11-17）：
# 「节点有好几种类型的，你要分类写提示语呀。」
#
# ⚠ 这里只给**关注方向**，不写死具体问题；
#   格式（陷阱/优化/背景）由前端解析，保持统一。
KIND_FOCUS = {
    "function": "参数前提、返回值约定、错误路径；它和调用者的分工是否清楚",
    "method": "它依赖对象的哪些状态、这些状态会不会不一致；和同类其它方法的关系",
    "class": "职责边界、状态由谁维护、要扩展时该改哪里",
    "interface": "这个接口承诺了什么、实现方要满足哪些隐含前提",
    "struct": "字段谁写谁读、内存布局与对齐、生命周期",
    "union": "同一块内存被当成几种类型用，谁负责记住当前是哪种",
    "enum": "取值是否穷尽、默认分支怎么处理",
    "typedef": "它想隐藏什么细节、别名会不会掩盖真实类型",
    "record": "字段的可变性、相等性语义",
    "macro": "展开后的真实行为、参数求值次数、作用域泄漏",
    "module": "对外暴露什么、内部依赖谁",
    "package": "包的分层、哪些是公开 API",
    "variable": "作用域、生命周期、谁修改它",
    "constant": "值是怎么定的、改了会影响谁",
    "field": "由谁维护、何时变化",
    "type": "它表达什么约束、和运行时类型的差距",
    "file": "这个文件的职责、和同目录其它文件怎么分工、为什么这样切",
    "dir": "为什么这样分目录、层与层的依赖方向、放错的代价",
}




def build_questions_messages(pack: dict, learned: list[dict] | None = None) -> list[dict]:
    """出题 prompt：**只给节点名字和类型**，其余让模型自己用工具查。

    所有者原话（2026-11-18）：
    「不要发送信息了，让ai自己去查吧。你定死在代码里的发送格式几容易出纰漏，
      还不如让ai根据实际需要自己用工具查，开始就给ai发送节点名字和类型就行。」

    ## 为什么只给这么点

    代码里拼的每一样东西（源码截断、邻居排序、可疑点正则、文件语义表）
    都是一次**猜测**：猜模型需要什么、猜截多少行合适、猜哪个邻居更重要。
    猜错就是纰漏（比如目录节点被套上「源码」框、一句转发被硬凑三个问题）。

    ⇒ 改成：只告诉它「哪个节点」，怎么看由它自己决定 ——
      read_file 读源码、cypher 查上下游、read_notes / search_notes 看作者的笔记。

    ⚠ `learned` 参数保留只为不破坏调用方，内容不再渲染（模型自己查得到）。
    """
    node = pack.get("node") or {}
    kind = str(node.get("kind") or "").lower()
    name = str(node.get("name") or "")

    parts = [
        f"[节点] {kind} {name}",
        # 路径只是定位标识（同名节点多），不是内容。
        # rel_path 对所有节点都是相对路径，⛔ 不需要 qname 兜底
        f"[路径] {node.get('rel_path') or ''}",
        "",
        # ⛔ 不点名任何工具：说了「read_file 看内容」就等于规定第一步，
        #   而目录这类节点根本没有对应的代码片段
        "[任务] 按 system 的格式出题，或者给出简评。",
    ]
    return [
        {"role": "system", "content": QUESTIONS_SYSTEM},
        {"role": "user", "content": "\n".join(parts)},
    ]


def parse_questions(text: str) -> dict:
    """把模型输出解析成 `{items: [{type, text}], next: [{name, why}]}`。

    ★ 三条策略：
      ① 优先认固定前缀（陷阱 / 优化 / 背景 / 下一步 / 简评）
      ② 认不出的行**不丢**，留着当兜底
      ③ 一条都没认出来、但模型确实说了话 ⇒ 整段当「简评」返回

    ⚠ 第 ③ 条是为了对面现实：模型经常直接写一段判断（「这个类没什么可问」），
      不按格式来。丢掉它会让界面显示「检查 AI 设置」——那是误导。
    """
    items: list[dict] = []
    nxt: list[dict] = []
    note = ""
    plain: list[str] = []

    for raw in str(text or "").splitlines():
        line = raw.strip().lstrip("-·•* 　").strip()
        if not line:
            continue
        hit = False

        # 1) 简评
        for sep in ("：", ":"):
            if line.startswith("简评" + sep):
                note = line[3:].strip()
                hit = True
                break
        if hit:
            continue

        # 2) 三类问题
        for label in ("陷阱", "优化", "背景"):
            for sep in ("：", ":"):
                if line.startswith(label + sep):
                    body = line[len(label) + 1 :].strip()
                    if body:
                        items.append({"type": label, "text": body})
                    hit = True
                    break
            if hit:
                break
        if hit:
            continue

        # 3) 下一步
        for sep in ("：", ":"):
            if line.startswith("下一步" + sep):
                rest = line[4:].strip()
                name, _, why = rest.partition("——")
                if not why:
                    name, _, why = rest.partition("-")
                nxt.append({"name": name.strip(), "why": why.strip()})
                hit = True
                break
        if hit:
            continue

        # 4) 认不出：先留着（⛔ 不要丢）
        plain.append(line)

    # ★ 兜底：一个好的问题都没解析出来，但模型说了话
    if not items:
        fallback = note or " ".join(plain)
        if fallback.strip():
            items.append({"type": "简评", "text": fallback.strip()[:300]})

    # ★ 最多留 5 条：允许模型出「两个陷阱 + 一个优化」这种组合，
    #   ⛔ 不要卡在 3 条——那会把第 4、5 条直接丢掉（用户看到的就是"少了"）
    return {"items": items[:5], "next": nxt[:2]}


# ★★ 多轮工具上下文预算（字符数，约 4 字符 = 1 token）
#
# 所有者原话（2026-11-20）：「对，可以，省token，不要让模型截断历史记录就行。」
#
# ## 为什么需要
# 每轮工具结果最多 4000 字符，每轮全量重发 convo。十几轮下来就是几万字符，
# 超出模型上下文窗口后服务商通常**从最前面截** —— system 和早期工具结果
# 一起丢掉，模型反而"忘了自己是谁、前面读过什么"，丢得比主动压缩更狠。
#
# ## 压什么 / 不压什么
# · ⛔ system / 用户问题 / assistant 的 tool_calls **永远不动**
#   （丢了模型就不知道自己是谁、问的是什么、调过什么）
# · 只压**早期** tool 结果的正文：留工具名、行数、字数这些元信息，
#   正文换成一句「内容省略」。最近 KEEP_RECENT 条全文保留（模型正在用）。
# · 没超预算时**一字不动** —— 绝大多数问答只有 2-3 轮，根本触发不了。
CONTEXT_BUDGET = 24_000   # 约 6000 token；超过才压
KEEP_RECENT_TOOLS = 3     # 最近 3 条工具结果保持全文


def _convo_size(convo: list[dict]) -> int:
    """粗估会话字符数（只算会发出去的内容）。"""
    total = 0
    for m in convo:
        total += len(str(m.get("content") or ""))
        for tc in (m.get("tool_calls") or []):
            fn = tc.get("function") or {}
            total += len(str(fn.get("arguments") or ""))
    return total


def _compact_tool_results(convo: list[dict]) -> list[dict]:
    """压缩早期的 tool 结果正文；返回新列表，⛔ 不原地改 convo。

    只改 role=tool 的 content；id / tool_call_id / 其它字段全部照旧，
    保证 OpenAI 兼容协议里 assistant.tool_calls 与 tool 结果仍然一一对应。
    """
    if _convo_size(convo) <= CONTEXT_BUDGET:
        return convo

    # 从后往前数，最近 KEEP_RECENT_TOOLS 条不动
    keep = set()
    for i in range(len(convo) - 1, -1, -1):
        if convo[i].get("role") == "tool":
            keep.add(i)
            if len(keep) >= KEEP_RECENT_TOOLS:
                break

    out = []
    for i, m in enumerate(convo):
        if m.get("role") == "tool" and i not in keep:
            body = str(m.get("content") or "")
            # 已经压过就不再压（避免每轮都重写成更短的无意义句子）
            if body.startswith("["):
                out.append(m)
                continue
            lines = body.count("\n") + 1
            short = (
                f"[已读内容省略：{lines} 行 / {len(body)} 字。"
                "需要细节请重新用工具读取。]"
            )
            out.append({**m, "content": short})
        else:
            out.append(m)
    return out


def chat_with_tools(
    messages: list[dict],
    tools: list[dict],
    executor,
    max_rounds: int | None = None,
    max_tokens: int = 800,
    deadline_s: float = 180.0,
    cancel: threading.Event | None = None,
):
    """带**只读工具**的多轮流式对话。

    所有者原话（2026-11-18）：
    「工具调用不要设限制了，ai读不到，列出的问题太莫名其妙了。」

    ⇒ 默认**不限轮数**（`max_rounds=None`）。只保留两条安全阀，
      它们都不是「限制 AI 思考」，而是防止真的转死：

    ```
    ① 同一组「工具 + 参数」第二次出现 ⇒ 立刻收尾
       模型原地打转时再跑下去只是烧钱，读不到就是读不到
    ② 总时长超过 deadline_s（默认 180 秒）⇒ 收尾
       本地小模型偶尔会连续吐 tool_calls，要有个兜底
    ```

    ⚠ 上面的循环用 `while`；每轮都重发完整历史，轮数越多 token 越多，
      但**这是使用者自己要的**（宁可多读，也不要瞎问）。
    """
    convo = list(messages)
    t0 = time.time()
    seen: set[str] = set()
    rnd = 0

    while True:
        rnd += 1
        if max_rounds is not None and rnd > max_rounds:
            break
        if time.time() - t0 > deadline_s:
            break

        pending: dict[int, dict] = {}
        text_acc: list[str] = []

        # ★ 发请求前压缩早期工具结果：不让服务商替我们截历史
        convo = _compact_tool_results(convo)
        for evt in stream_chat(convo, max_tokens=max_tokens, cancel=cancel, tools=tools):
            kind = evt.get("event")
            if kind == "delta":
                text_acc.append(str(evt.get("text") or ""))
                yield evt
            elif kind == "tool":
                idx = int(evt.get("index") or 0)
                slot = pending.setdefault(idx, {"id": "", "name": "", "args": ""})
                if evt.get("id"):
                    slot["id"] = str(evt["id"])
                fn = evt.get("function") or {}
                if isinstance(fn, dict):
                    if fn.get("name"):
                        slot["name"] = str(fn["name"])
                    if fn.get("arguments"):
                        slot["args"] += str(fn["arguments"])
            else:
                yield evt

        if not pending:
            return

        calls = []
        for idx in sorted(pending):
            slot = pending[idx]
            calls.append(
                {
                    "id": slot["id"] or f"call_{idx}",
                    "type": "function",
                    "function": {"name": slot["name"], "arguments": slot["args"] or "{}"},
                }
            )

        # ★ 安全阀 ①：同样的调用重复出现 ⇒ 它读不到了，别再转
        signature = "|".join(f"{c['function']['name']}::{c['function']['arguments']}" for c in calls)
        if signature in seen:
            yield {
                "event": "step",
                "round": rnd,
                "note": "重复的读取请求，已停止（读不到就是读不到，不必再试）",
            }
            break
        seen.add(signature)

        convo.append(
            {"role": "assistant", "content": "".join(text_acc) or None, "tool_calls": calls}
        )

        for c in calls:
            fname = str(c["function"]["name"] or "")
            try:
                args = json.loads(c["function"]["arguments"] or "{}")
                if not isinstance(args, dict):
                    args = {}
            except Exception:  # noqa: BLE001
                args = {}
            try:
                res = executor(fname, args)
            except Exception as exc:  # noqa: BLE001
                res = f"工具 {fname} 执行失败：{redact(str(exc))}"
            # ⚠ 工具可能返回空串（如 read_file 对没有行号范围的节点）
            #   部分服务商不接受空的 tool content ⇒ 用「（空）」占位
            text_res = str(res)[:4000] or "（空）"
            convo.append(
                {"role": "tool", "tool_call_id": c["id"], "content": text_res}
            )
            # ★★ 把「调了哪个工具、回来多少」报给前端：
            #   用户要能判断 AI 有没有走偏（所有者 2026-11-19）
            yield {
                "event": "tool_use",
                "name": fname,
                "chars": len(text_res),
                "lines": text_res.count("\n") + 1,
            }

        yield {"event": "step", "round": rnd}

    # 到这里说明撞上了安全阀：让它只用已看到的作答
    convo.append(
        {
            "role": "user",
            "content": "（读取已结束。请只根据上面看到的内容回答，不要再请求工具。）",
        }
    )
    convo = _compact_tool_results(convo)  # 收尾那次也压，别在最后一步超窗口
    for evt in stream_chat(convo, max_tokens=max_tokens, cancel=cancel):
        # ★ 收尾轮也要透出 think / truncated：
        #   think 让前端知道「还在想」，truncated 让用户知道收尾回答被截断
        #   （⛔ 原来只转发 delta/usage ⇒ 收尾被截断时前端看不到任何提示）
        if evt.get("event") in ("delta", "usage", "think", "truncated"):
            yield evt


def brief(text: str, limit: int = 24, after: str = "") -> str:
    """把完整补全截成「一眼能看完」的开头（最多 24 字，且回退到最近的句读）。

    ★ 显示给用户的必须是**十几个字**的提示 —— 一次显示好几句就变成代写了，
      和作者「自己写」的初衷冲突。模型话痨时由这里兜底。
    ★ `after` = 作者已经写出的尾部：模型经常把它再抄一遍
      （写「这个方」，它输出「这个方向下…」），这里从最长匹配开始剥掉，
      否则界面上会出现「这个方这个方向下」。
    """
    t = str(text or "").strip().replace("\n", " ").strip()
    a = str(after or "").strip()
    # ★ 先试完整 after，再逐级缩短 —— 漏掉「等长」会切不掉整句重复
    for n in [len(a), 40, 30, 20, 12, 8, 6, 5, 4, 3, 2]:
        if 0 < n <= len(a) and t.startswith(a[-n:]):
            t = t[len(a[-n:]) :].lstrip("，,。.、；;：: ")
            break
    if len(t) <= limit:
        return t
    head = t[:limit]
    for i in range(len(head) - 1, 0, -1):
        if head[i] in "。！？；，、 ":
            return head[:i].rstrip()
    return head.rstrip()


def chat_once(
    messages: list[dict],
    max_tokens: int = 120,
    *,
    deadline_s: float = 120,
    cancel: threading.Event | None = None,
) -> str:
    """一次性拿完整文本（补全 / 起标题用）：内部仍走 stream_chat，把片段拼起来。

    ★ 补全只要十几个字，流式反而闪；调用方拿到整段直接显示成浅色提示。
    ★★ `deadline_s` / `cancel` 暴露给调用方（2026-12-03）：
       VS Code 的做法是「新请求取消旧请求」—— 补全这种短任务
       不该一口气挂 120 秒占住 worker 槽位。
    """
    parts: list[str] = []
    for evt in stream_chat(
        messages, max_tokens=max_tokens, deadline_s=deadline_s, cancel=cancel
    ):
        if evt.get("event") == "delta":
            parts.append(str(evt.get("text") or ""))
    return "".join(parts).strip()


# ★★ 取消令牌表：一次回答（一个 chat_with_tools 调用）对应一个 Event。
#
# 所有者原话（2026-11-19）：「后端不会立刻停吗？openwebui应该都可以的吧？
# 这是这类工具的标准配置吧？」
#
# ⚠ 前端 AbortController 只能断浏览器 → 边车这条连接，
#   边车 → LLM 的请求还在跑（照样烧 token）。要真停，得让边车主动关掉
#   那个 urllib 连接。这里用 threading.Event 做线程安全的取消令牌：
#   /ai/cancel/ 收到请求就把对应 Event 置位，读取循环每块检查一次。

_cancel_lock = threading.Lock()
_cancel_tokens: dict[str, threading.Event] = {}
_cancel_seq = 0


def new_cancel_token(token: str = "") -> tuple[str, threading.Event]:
    """登记一次回答，返回 (token, event)。调用方用完后一定 unregister。

    ⚠ 非流式接口（如浮窗出题）没法中途发 started 事件，所以前端会
      先取 token、再带着它来调 —— 这里允许调用方指定 token。
    """
    global _cancel_seq
    with _cancel_lock:
        if token:
            ev = threading.Event()
            _cancel_tokens[token] = ev
            return token, ev
        _cancel_seq += 1
        token = f"q{_cancel_seq}"
        ev = threading.Event()
        _cancel_tokens[token] = ev
        return token, ev


def token_event(token: str) -> threading.Event | None:
    """按 token 取回 Event（非流式出题用）。"""
    with _cancel_lock:
        return _cancel_tokens.get(str(token or ""))


def cancel_token(token: str) -> bool:
    """前端点「停止」时调用：置位对应 Event。返回是否找到。"""
    with _cancel_lock:
        ev = _cancel_tokens.get(str(token or ''))
        if ev is None:
            return False
    ev.set()
    return True


def unregister_token(token: str) -> None:
    with _cancel_lock:
        _cancel_tokens.pop(str(token or ''), None)


class CancelledError(RuntimeError):
    """用户主动停止（不算错误，前端别弹提示）。"""


def stream_chat(
    messages: list[dict],
    max_tokens: int = 600,
    deadline_s: float = 120,
    tools: list[dict] | None = None,
    cancel: threading.Event | None = None,
):
    """逐块 yield `{"event":"delta"|"think","text":...}`，末尾可能有 `usage`。

    ★ 传输交给 OpenAI SDK（`provider.py`），这里只管：
      · 取消（cancel Event）
      · 总时长（deadline_s，SDK 的 timeout 只管单次）
      · 「一个字都没出」必须报错（⛔ 不静默返回空）
      · finish_reason == "length" 要显式告诉前端（回答被截断了）
    """
    act = active()
    if act["needs_key"] and not act["api_key"]:
        raise RuntimeError("还没有填 API Key（设置 → AI）")
    if not act["base_url"] or not act["model"]:
        raise RuntimeError("AI 配置不完整（缺 base_url 或 model）")

    pid = str(act.get("id") or "")
    try:
        client = provider.get_client(act)
    except RuntimeError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise provider.map_error(exc) from None

    kwargs: dict = {
        "model": act["model"],
        "messages": messages,
        "max_tokens": int(max_tokens),
        "temperature": 0.3,
        "stream": True,
    }
    # ★ 不加 stream_options 就完全拿不到 usage（本地 Ollama 可能忽略 ⇒ 查表决定）
    opts = provider.include_usage(pid)
    if opts:
        kwargs["stream_options"] = opts
    if tools:
        kwargs["tools"] = tools
        kwargs["tool_choice"] = "auto"

    t0 = time.time()
    got = 0          # 正文片段数
    got_think = 0    # 思考片段数（★ 推理模型可能只吐 think 不吐正文）
    got_tool = False
    truncated = False

    try:
        stream = client.chat.completions.create(**kwargs)
    except Exception as exc:  # noqa: BLE001
        raise provider.map_error(exc) from None

    # ★★ 取消：本地模型首 token 可能要 30 秒，而 `for chunk in stream` 会一直
    #    阻塞在 socket read 上 —— close() 从别的线程调**打断不了**这个 read
    #    （实测：服务端 5 秒后才出字，close 之后仍等满 5 秒）。
    #    ⇒ 用 pump 线程喂队列，主线程每 0.2 秒就能响应 cancel / deadline。
    chunk_q: queue.Queue = queue.Queue()
    STREAM_DONE = object()

    def _pump() -> None:
        try:
            for ch in stream:
                chunk_q.put(ch)
        except BaseException as exc:  # noqa: BLE001 —— 原样交给主线程翻译
            chunk_q.put(exc)
        finally:
            chunk_q.put(STREAM_DONE)

    threading.Thread(target=_pump, daemon=True, name="ai-stream-pump").start()

    try:
        while True:
            try:
                item = chunk_q.get(timeout=0.2)
            except queue.Empty:
                # ★ 没有新 chunk 的这段空闲期，才是「停止 / 超时」真正能生效的地方
                if cancel is not None and cancel.is_set():
                    raise CancelledError("已停止")
                if time.time() - t0 > deadline_s:
                    raise RuntimeError("生成超时")
                continue

            if item is STREAM_DONE:
                break
            if isinstance(item, BaseException):
                raise item

            chunk = item

            for ev in provider.chunk_events(chunk):
                if ev["event"] == "delta":
                    got += 1
                elif ev["event"] == "think":
                    # ★ 思考也算「模型开始了」：推理模型会把 max_tokens 全吃在思考上，
                    #   只吐 think 不吐正文；这种情况 ⛔ 不能报「没有返回任何内容」
                    got_think += 1
                yield ev

            # ★ 工具调用：流式下是增量分片（同一 index 的 arguments 一段段来），
            #   这里只透出片段，累积交给 chat_with_tools（保持原协议不变）
            for tc in provider.delta_tool_calls(chunk):
                got_tool = True
                fn = getattr(tc, "function", None)
                yield {
                    "event": "tool",
                    "index": getattr(tc, "index", 0) or 0,
                    "id": getattr(tc, "id", None),
                    "function": {
                        "name": getattr(fn, "name", None) if fn is not None else None,
                        "arguments": getattr(fn, "arguments", None) if fn is not None else None,
                    },
                }

            fr = provider.finish_reason(chunk)
            if fr == "length":
                truncated = True

            # usage 只在最后一个 chunk（choices 为 []）
            if not getattr(chunk, "choices", None):
                ue = provider.usage_event(getattr(chunk, "usage", None))
                if ue:
                    yield ue

    except (CancelledError, RuntimeError):
        raise
    except Exception as exc:  # noqa: BLE001
        # 看门狗关流会抛读错误 —— 那是「用户点了停止」，⛔ 不是真的失败
        if cancel is not None and cancel.is_set():
            raise CancelledError("已停止") from None
        raise provider.map_error(exc) from None
    finally:
        try:
            stream.close()
        except Exception:  # noqa: BLE001
            pass

    if got == 0 and got_think == 0 and not got_tool:
        raise RuntimeError(
            "模型没有返回任何内容。常见原因：模型名不对、该模型不支持 chat 补全，"
            "或 max_tokens 被思考吃光（推理模型可先关掉思考）。"
        )
    # ★★ 只出思考、不出正文：think 已经 yield 给前端了，⛔ 不能抛错
    #    （抛错会让前端丢掉已显示的思考），但也 ⛔ 不能静默当成功 ——
    #    复用 truncated 事件说明原因（不新增协议）
    if got == 0 and got_think > 0:
        yield {
            "event": "truncated",
            "text": "模型只输出了思考过程，没有给出正文（max_tokens 可能太小，或该模型需要先关掉思考）",
        }
    # ★ 被 max_tokens 截断：内容已部分产出，⛔ 不能抛错，但要告诉前端
    #   ⚠ elif：与「只出思考」同时成立时说前者更准确，⛔ 不要连发两条
    elif truncated:
        yield {"event": "truncated", "text": "输出达到 max_tokens 上限，可能不完整"}
