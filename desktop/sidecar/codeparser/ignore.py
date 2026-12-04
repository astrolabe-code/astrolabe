"""Astrolabe · `.gitignore` 过滤（2026-11-05）

## 为什么需要它

```
`codeparser/scanner.py` 已**硬编码**排除一批常见目录（node_modules / build / dist /
vendor / venv / __pycache__ / .git …）—— 所以"白扫 node_modules"这个担心**不成立**。

真正漏掉的是**项目自定义**的生成物/目录：
  · `generated/`、`out/`、`target/`、`scripts/_build/` 这类自定义目录
  · `parser.tab.c`、`*_pb2.py`、`*.pyi` 这类生成文件
  · 各项目 .gitignore 里明确声明过"这不是源码"的东西

⇒ `.gitignore` 是**项目自己声明过什么不是源码**的权威信号，
  比硬编码列表更准，也比"让用户手填排除目录"更省事。
```

`codeparser/scanner.py` 早就留了两个可插拔钩子（`accept_dir` / `accept_file`），
注释里写的就是"个人版用它接 `.gitignore`"——这里把实现补上，**网页版与个人版共用同一份**。

## 支持的语法（够用，且**明确写出不支持的部分**）

```
支持： 注释(#) · 空行 · 取反(!) · 目录限定(foo/) · 根锚定(/foo)
       * ? [abc] · **（跨目录）
不支持：嵌套 .gitignore（每个子目录一份）、.git/info/exclude、core.excludesFile
       ⇒ 只读**项目根目录**的 .gitignore（⚠ 这是刻意的范围控制）
```

## 安全约束（这几条比功能更重要）

```
① 文件大小上限 256 KB、规则数上限 1000 —— 防止有人塞一个畸形文件拖垮 worker
② 任何异常 ⇒ **不过滤**（fail-open）：宁可多扫，也不能因为一个坏文件让解析报错
③ 匹配用预编译正则，逐路径短字符串匹配，成本与"文件数 × 规则数"线性相关
```

## 语义细节（与 git 对齐的部分）

```
· 不含 `/` 的模式匹配**任意层级**的文件名/目录名（如 `*.log`、`build`）
· 含 `/` 的模式相对**项目根**锚定（如 `docs/*.md`）
· 目录被忽略 ⇒ 其下所有内容一并忽略（实现方式是逐段检查祖先目录）
· 后面的规则覆盖前面的（`!` 可以重新纳入）—— 与 git 一致
· ⚠ 已知差异：git 要求"父目录被忽略时，必须先 `!` 父目录才能重新纳入子文件"；
  这里做了简化（子文件 `!` 直接生效），因为扫描场景下这更符合直觉
"""

from __future__ import annotations

import logging
import re
from pathlib import Path

logger = logging.getLogger("astrolabe.ignore")

#: `.gitignore` 文件大小上限（字节）
MAX_FILE_BYTES = 256 * 1024
#: 规则条数上限
MAX_RULES = 1000


def _translate(glob: str) -> str:
    """★ 把 gitignore 的通配符翻成正则（支持 `**` / `*` / `?` / `[abc]`）⚠"""
    out: list[str] = []
    i = 0
    n = len(glob)
    while i < n:
        ch = glob[i]
        if ch == "*":
            if glob[i : i + 3] == "**/":
                out.append("(?:.*/)?")  # `**/` 可以匹配零层目录
                i += 3
            elif glob[i : i + 2] == "**":
                out.append(".*")
                i += 2
            else:
                out.append("[^/]*")
                i += 1
        elif ch == "?":
            out.append("[^/]")
            i += 1
        elif ch == "[":
            end = glob.find("]", i + 1)
            if end == -1:
                out.append(re.escape(ch))
                i += 1
            else:
                body = glob[i + 1 : end]
                if body.startswith("!"):
                    body = "^" + body[1:]
                out.append("[" + body + "]")
                i = end + 1
        else:
            out.append(re.escape(ch))
            i += 1
    return "".join(out)


class _Rule:
    """一条规则"""

    __slots__ = ("raw", "negate", "dir_only", "has_slash", "regex")

    def __init__(self, raw: str, negate: bool, dir_only: bool, has_slash: bool, regex):
        self.raw = raw
        self.negate = negate
        self.dir_only = dir_only
        self.has_slash = has_slash
        self.regex = regex

    def matches(self, path: str, is_dir: bool) -> bool:
        if self.dir_only and not is_dir:
            return False
        if self.has_slash:
            return bool(self.regex.fullmatch(path))
        # 不含 `/` ⇒ 只比最后一段
        base = path.rsplit("/", 1)[-1]
        return bool(self.regex.fullmatch(base))

    def __repr__(self) -> str:  # pragma: no cover
        return f"_Rule({self.raw!r})"


class GitIgnore:
    """★ 一份 `.gitignore` 的匹配器（不可变，线程安全）"""

    def __init__(self, rules: list[_Rule], source: str = ""):
        self._rules = rules
        self.source = source

    # ---------------------------------------------------------------- 解析

    @classmethod
    def parse(cls, text: str, source: str = "<string>") -> "GitIgnore":
        rules: list[_Rule] = []
        for line in text.splitlines():
            raw = line.strip()
            if not raw or raw.startswith("#"):
                continue

            negate = raw.startswith("!")
            body = raw[1:].strip() if negate else raw
            if not body:
                continue

            dir_only = body.endswith("/")
            if dir_only:
                body = body[:-1]
            if not body:
                continue

            # 前导 `/` ⇒ 锚定根目录；去掉后若仍含 `/` 也视为锚定
            anchored = body.startswith("/")
            if anchored:
                body = body[1:]
            if not body:
                continue

            has_slash = anchored or ("/" in body)
            try:
                regex = re.compile(_translate(body))
            except re.error:  # pragma: no cover —— 坏模式直接跳过
                logger.warning("忽略无法解析的 gitignore 规则：%r", raw)
                continue

            rules.append(_Rule(raw=body, negate=negate, dir_only=dir_only, has_slash=has_slash, regex=regex))
            if len(rules) >= MAX_RULES:
                logger.warning("gitignore 规则超过 %d 条，后面的忽略", MAX_RULES)
                break

        return cls(rules, source=source)

    @classmethod
    def load(cls, path: Path | str) -> "GitIgnore | None":
        """★ 读取并解析；**文件不存在/太大/读失败 ⇒ 返回 None**（不过滤）"""
        p = Path(path)
        try:
            if not p.is_file():
                return None
            size = p.stat().st_size
            if size > MAX_FILE_BYTES:
                logger.warning("gitignore 太大（%d 字节）⇒ 忽略它：%s", size, p)
                return None
            text = p.read_text(encoding="utf-8", errors="replace")
        except Exception as exc:  # pragma: no cover —— 读不到就当没有
            logger.warning("读取 gitignore 失败（%s）：%s", p, exc)
            return None

        gi = cls.parse(text, source=str(p))
        return gi if gi._rules else None

    # ---------------------------------------------------------------- 匹配

    @property
    def rules(self) -> tuple[str, ...]:
        return tuple(r.raw for r in self._rules)

    def ignored(self, rel: str, *, is_dir: bool) -> bool:
        """★★ 这个相对路径是否被忽略（* 逐段检查祖先目录）⚠

        Args:
            rel: POSIX 相对路径（不带前导 `./`、不带结尾 `/`）
            is_dir: 它是不是目录
        """
        if not self._rules:
            return False

        path = rel.strip("/")
        if not path:
            return False

        parts = path.split("/")
        state = False
        for i in range(1, len(parts) + 1):
            sub = "/".join(parts[:i])
            # 除了最后一段，中间的都是目录
            sub_is_dir = (i < len(parts)) or is_dir
            for rule in self._rules:  # ⚠ 顺序很重要：后面的覆盖前面的
                if rule.matches(sub, sub_is_dir):
                    state = not rule.negate
            if state:
                # ⚠ 目录一旦被判忽略，其子路径也应是忽略的；
                #   但后面可能有 `!` 规则要重新纳入，所以**继续往下走**，不提前返回
                continue
        return state


def make_acceptors(root: Path | str) -> tuple:
    """★★ 给 `scanner.scan_and_parse` 用的两个钩子（* 没有 .gitignore ⇒ (None, None)）⚠

    Returns:
        `(accept_dir, accept_file)` —— 都返回 True 表示"保留"

    ⚠ 钩子里**不允许抛异常**：任何意外一律按"保留"处理（fail-open），
      否则一个坏规则会让整个解析作业失败。
    """
    gi = GitIgnore.load(Path(root) / ".gitignore")
    if gi is None:
        return None, None

    def accept_dir(rel: str) -> bool:
        try:
            return not gi.ignored(rel, is_dir=True)
        except Exception:  # pragma: no cover
            return True

    def accept_file(rel: str) -> bool:
        try:
            return not gi.ignored(rel, is_dir=False)
        except Exception:  # pragma: no cover
            return True

    return accept_dir, accept_file
