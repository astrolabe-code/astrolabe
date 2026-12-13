#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""打印 PyInstaller 单文件产物里真正包含的 TOC / PYZ 模块。

由 package-win.bat 调用。脚本不会修改任何文件；输出直接追加到构建报告。
PyInstaller 6+ 的 archive API 可用时，会尽力列出 PYZ 内部模块；
如果 API 不可用，则退回调用 pyi-archive_viewer -l。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile


def section(title: str) -> None:
    print()
    print("=" * 72)
    print(title)
    print("=" * 72)


def fmt_entry(info: object) -> str:
    if isinstance(info, (tuple, list)):
        typecode = info[5] if len(info) > 5 else ""
        compressed = info[2] if len(info) > 2 else ""
        uncompressed = info[3] if len(info) > 3 else ""
        return f"type={typecode!s:>2} compressed={compressed!s:>10} uncompressed={uncompressed!s:>10}"
    return f"info={info!r}"


def dump_with_pyinstaller_api(exe: str) -> bool:
    try:
        from PyInstaller.archive.readers import CArchiveReader, ZlibArchiveReader
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] PyInstaller archive API unavailable: {exc!r}")
        return False

    try:
        archive = CArchiveReader(exe)
        toc = getattr(archive, "toc", {}) or {}

        section("PyInstaller CArchive entries (files / binaries / datas / PYZ)")
        for name in sorted(toc.keys(), key=lambda x: str(x).lower()):
            print(f"{name}\t{fmt_entry(toc[name])}")

        pyz_names = [
            name
            for name in toc.keys()
            if str(name).upper().startswith("PYZ") or str(name).lower().endswith(".pyz")
        ]

        with tempfile.TemporaryDirectory(prefix="astrolabe-pyi-") as tmp:
            for pyz_name in pyz_names:
                extracted = os.path.join(tmp, os.path.basename(str(pyz_name)))
                section(f"PyInstaller PYZ modules: {pyz_name}")
                try:
                    # PyInstaller 6.22 CArchiveReader.extract(name) returns bytes
                    # (it does NOT take a destination path).
                    try:
                        data = archive.extract(pyz_name)
                        if isinstance(data, (bytes, bytearray)):
                            with open(extracted, "wb") as fh:
                                fh.write(data)
                        elif isinstance(data, str):
                            with open(extracted, "wb") as fh:
                                fh.write(data.encode("utf-8"))
                        elif data is None:
                            # Very old versions may have written to cwd.
                            candidate = os.path.basename(str(pyz_name))
                            if os.path.exists(candidate):
                                os.replace(candidate, extracted)
                    except TypeError:
                        # Fallback for API variants that accept a destination.
                        archive.extract(pyz_name, extracted)

                    if not os.path.exists(extracted):
                        print(f"[warn] PYZ entry not extracted: {pyz_name}")
                        continue

                    pyz = ZlibArchiveReader(extracted)
                    ztoc = getattr(pyz, "toc", {}) or {}
                    names = ztoc.keys() if isinstance(ztoc, dict) else ztoc
                    for module in sorted(names, key=lambda x: str(x).lower()):
                        print(str(module))
                except Exception as exc:  # noqa: BLE001
                    print(f"[warn] cannot inspect {pyz_name}: {exc!r}")
        return True
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] CArchiveReader failed: {exc!r}")
        return False


def dump_with_cli(exe: str) -> None:
    section("PyInstaller archive viewer fallback")
    viewer = shutil.which("pyi-archive_viewer")
    if not viewer:
        candidate = os.path.join(
            os.path.dirname(sys.executable),
            "pyi-archive_viewer.exe" if os.name == "nt" else "pyi-archive_viewer",
        )
        if os.path.exists(candidate):
            viewer = candidate
    if not viewer:
        print("[warn] pyi-archive_viewer not found; cannot list archive TOC")
        return

    proc = subprocess.run(
        [viewer, "-l", exe],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.stdout:
        print(proc.stdout.rstrip())
    print(f"[info] pyi-archive_viewer exit={proc.returncode}")


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: inspect_pyinstaller_archive.py <astrolabe-sidecar.exe>")
        return 2
    exe = sys.argv[1]
    section(f"PyInstaller archive audit: {exe}")
    if not os.path.isfile(exe):
        print(f"[error] file not found: {exe}")
        return 1

    ok = dump_with_pyinstaller_api(exe)
    if not ok:
        dump_with_cli(exe)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
