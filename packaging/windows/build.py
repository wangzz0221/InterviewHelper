"""从已验收的 ZIP 生成精确文件清单，使用 NSIS Unicode 编译当前用户安装包。"""

from hashlib import sha256
from pathlib import Path, PureWindowsPath
import subprocess
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "release/Shida-M4.5.1-win-x64.zip"
OUTPUT = ROOT / "release/Shida-Setup-M4.5.1-x64.exe"
TEMP = ROOT / ".smoke"


def digest(path: Path) -> str:
    """逐段校验，避免将整份离线安装包载入内存。"""
    h = sha256()
    with path.open("rb") as stream:
        for part in iter(lambda: stream.read(1048576), b""):
            h.update(part)
    return h.hexdigest()


def build(compiler: str) -> None:
    """只收录归档中的发布文件，避免将本机运行产生的文件带入安装程序。"""
    if digest(SOURCE) != Path(str(SOURCE) + ".sha256").read_text().split()[0]:
        raise ValueError("便携包校验失败")
    TEMP.mkdir(exist_ok=True)
    with ZipFile(SOURCE) as archive:
        files = sorted(PureWindowsPath(p).relative_to(SOURCE.stem) for p in archive.namelist())
    install, remove, dirs = [], [], set()
    last = None
    for path in files:
        if path.anchor or ".." in path.parts or any(c in str(path) for c in '$"*?'):
            raise ValueError("文件名不安全")
        if path.parent != last:
            last = path.parent
            install.append('SetOutPath "$INSTDIR' + (f'\\{last}' if last.parts else '') + '"')
        install.append(f'File "..\\..\\release\\{SOURCE.stem}\\{path}"')
        remove.append(f'Delete "$INSTDIR\\{path}"')
        dirs.update(path.parents)
        if path.suffix == ".py":
            # 内置 Python 3.11 可能在运行时创建模块缓存，只清理已发布模块对应的文件。
            cache = path.parent / "__pycache__"
            dirs.add(cache)
            remove.append(f'Delete "$INSTDIR\\{cache}\\{path.stem}.cpython-311.pyc"')
    for folder in sorted(dirs, key=lambda d: (-len(d.parts), str(d))):
        if folder.parts:
            remove.append(f'RMDir "$INSTDIR\\{folder}"')
    for name, lines in (("install", install), ("uninstall", remove)):
        (TEMP / f"{name}-files.nsh").write_text("\n".join(lines) + "\n", encoding="utf-8-sig")
    subprocess.run([compiler, "/V2", "/INPUTCHARSET", "UTF8", str(Path(__file__).with_name("Shida.nsi"))],
                   check=True)
    Path(str(OUTPUT) + ".sha256").write_text(f"{digest(OUTPUT)}  {OUTPUT.name}\n")


if __name__ == "__main__":
    build(sys.argv[1])
