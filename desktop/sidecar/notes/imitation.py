#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★★ **仿写文件**（用户用别的语言重写某个节点）

## 为什么单独一个文件，不和 notefile.py 合并

· 笔记 = `no-标题.md`（Markdown + front-matter，有固定结构）
· 仿写 = `no-用户起的名字.任意后缀`（**后缀决定语言**，内容完全是代码）

两者唯一的共同点只有「编号前缀保证不重名」，其余规则完全不同：

| | 笔记 | 仿写 |
|---|---|---|
| 后缀 | 固定 `.md` | 用户写（`.go` / `.py` / `.rs`…） |
| 内容 | front-matter + 正文 | 纯代码，⛔ 不加任何包装 |
| 读数 | 解析 front-matter | 原样返回 |

## 目录

```
<源码目录>/.astrolabe/imitations/
├── 0001-main.go
└── 0002-main.c
```

⚠ 文件名 = `编号-安全名`：
  · 编号**永不复用**（`store.next_imitation_no`），所以名字再撞也不会覆盖；
  · 编号前缀还顺手避开了 Windows 保留名（`CON.txt` 不合法，`0001-CON.txt` 合法）。
"""

from __future__ import annotations

import os
import re

# ★ 和 notefile 同一套禁用字符（Windows 最严：\ / : * ? " < > |）
_BAD = re.compile(r'[\\/:*?"<>|\x00-\x1f]')

# Windows 保留名（不带扩展名时也会被拒）：CON PRN AUX NUL COM1-9 LPT1-9
_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}

_STEM_MAX = 60
_EXT_MAX = 12


def safe_file_name(name: str) -> str:
    """用户起的文件名 → 可用于磁盘的片段。

    ★ 和 `notefile.safe_name` 的关键差别：**分开截断主名和后缀**。
      直接 `[:40]` 会把 `very_long_name_here.go` 的 `.go` 切掉，
      语言高亮就丢了（后缀是仿写唯一的语言来源）。
    """
    s = _BAD.sub("_", (name or "").strip())
    s = re.sub(r"\s+", "_", s).strip("._")
    if not s:
        return "main.txt"

    stem, dot, ext = s.rpartition(".")
    if not dot or not stem:
        # 没有后缀（或名字本身以点开头）⇒ 整体截断
        return (s or "main")[:_STEM_MAX]

    stem = stem[:_STEM_MAX] or "main"
    ext = re.sub(r"[^A-Za-z0-9]", "", ext)[:_EXT_MAX] or "txt"
    return f"{stem}.{ext}"


def ext_of(name: str) -> str:
    """只取扩展名（含点）；没有扩展名时用 .txt。"""
    fn = safe_file_name(str(name or "main.txt"))
    stem, dot, ext = fn.rpartition(".")
    return f".{ext}" if dot and stem and ext else ".txt"


def file_name(ref: str, name: str) -> str:
    """`<12位hex>.go` —— 文件名只暴露公开 ref，不暴露顺序号/用户标题。"""
    return f"{str(ref or '')}{ext_of(name)}"


def dir_path(data_dir: str) -> str:
    """`<数据目录>/imitations`（数据目录就是项目的 `.astrolabe`）"""
    return os.path.join(data_dir, "imitations")


def abs_path(data_dir: str, ref: str, name: str) -> str:
    return os.path.join(dir_path(data_dir), file_name(ref, name))


def rel_path(ref: str, name: str) -> str:
    """相对数据目录的路径（存进 SQLite；`/` 分隔，跨平台一致）"""
    return f"imitations/{file_name(ref, name)}"


def read(path: str) -> str:
    """读整份仿写（原样返回，⛔ 不解析、不加包装）"""
    with open(path, "rb") as f:
        raw = f.read()
    for enc in ("utf-8", "utf-8-sig", "gbk", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


def write(path: str, text: str) -> int:
    """写整份仿写，返回字节数（空文本也建文件 —— 用户可能就是先占个位）。

    ★★ **原子写**：先写 `.tmp` 再 `os.replace`（同一文件系统内是原子的）
       ⛔ 不能直接覆盖 —— 写到一半崩溃/断电 ⇒ 文件半截，用户的代码就毁了。
       和 notefile.write_file 同一个口径。
    """
    os.makedirs(os.path.dirname(path), exist_ok=True)
    data = str(text if text is not None else "").encode("utf-8")
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)
    return len(data)


def rename(old_path: str, new_path: str) -> bool:
    """改名（编号不变，只换后半段）。

    ★ 用 `os.replace` 而不是「读出来再写新文件」：
      改名要保住原文件的编码/换行，绕一圈解码反而可能改坏内容。
    """
    os.makedirs(os.path.dirname(new_path), exist_ok=True)
    os.replace(old_path, new_path)
    return True


def delete(path: str) -> bool:
    """删文件（不存在也算成功 —— 索引和目录不一致时不该报错）"""
    try:
        os.remove(path)
        return True
    except FileNotFoundError:
        return False


def scan(data_dir: str) -> list[dict]:
    """扫目录拿回所有仿写（重建索引 / 索引丢失时用）。

    返回 `[{no, name, rel_path, size, mtime}]`，按编号排序。
    ⚠ 文件名必须是 `数字-名字`；不符合的（用户手塞进来的）跳过 ——
      它们没有编号，无法保证唯一性，也不算「仿写」。
    """
    d = dir_path(data_dir)
    if not os.path.isdir(d):
        return []
    out: list[dict] = []
    for fn in os.listdir(d):
        m = re.match(r"^(\d{1,9})-(.+)$", fn)
        if not m:
            continue
        p = os.path.join(d, fn)
        if not os.path.isfile(p):
            continue
        try:
            st = os.stat(p)
        except OSError:
            continue
        out.append(
            {
                "no": int(m.group(1)),
                "name": m.group(2),
                "rel_path": f"imitations/{fn}",
                "size": int(st.st_size),
                "mtime": float(st.st_mtime),
            }
        )
    out.sort(key=lambda x: x["no"])
    return out


def lang_of(name: str) -> str:
    """从文件名后缀推断语言（⛔ 不引入外部依赖，够用即可）。"""
    ext = (name.rsplit(".", 1)[-1] if "." in name else "").lower()
    return {
        "py": "python", "pyi": "python",
        "js": "javascript", "jsx": "javascript", "mjs": "javascript",
        "ts": "typescript", "tsx": "typescript",
        "go": "go", "rs": "rust", "java": "java",
        "c": "c", "h": "c", "cc": "cpp", "cpp": "cpp", "hpp": "cpp", "cxx": "cpp",
        "cs": "csharp", "rb": "ruby", "php": "php", "kt": "kotlin", "swift": "swift",
        "sql": "sql", "json": "json", "yml": "yaml", "yaml": "yaml",
        "md": "markdown", "html": "html", "css": "css", "sh": "shell",
    }.get(ext, "")
