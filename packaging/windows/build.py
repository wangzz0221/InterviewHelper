"""从已验收的 ZIP 生成精确文件清单，使用 NSIS Unicode 编译当前用户安装包。"""

from hashlib import sha256
from pathlib import Path, PureWindowsPath
import shutil
import subprocess
from tempfile import TemporaryDirectory
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "release/Shida-v1.2-win-x64.zip"
OUTPUT = ROOT / "release/Shida-Setup-v1.2-x64.exe"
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
    TEMP.mkdir(exist_ok=True)
    # 每次构建独占空目录，异常退出也清理；校验后不再打开外部发布文件。
    with TemporaryDirectory(dir=TEMP, prefix="staging-") as directory:
        staging = Path(directory)
        snapshot = staging / "source.zip"
        shutil.copyfile(SOURCE, snapshot)
        if digest(snapshot) != Path(str(SOURCE) + ".sha256").read_text().split()[0]:
            raise ValueError("便携包校验失败")
        files: set[PureWindowsPath] = set()
        with ZipFile(snapshot) as archive:
            for member in archive.infolist():
                name = member.orig_filename
                path = PureWindowsPath(name)
                if (path.anchor or not path.parts or path.parts[0] != SOURCE.stem
                        or any(ord(c) < 32 or c in '$"*?:<>|\\' for c in name)
                        or any(p.endswith((" ", ".")) or PureWindowsPath(p).is_reserved()
                               for p in name.removesuffix("/").split("/") if p)
                        or "//" in name):
                    raise ValueError("文件名不安全")
                if not member.is_dir():
                    relative = path.relative_to(SOURCE.stem)
                    if not relative.parts or relative in files:
                        raise ValueError("文件名重复或为空")
                    files.add(relative)
            archive.extractall(staging)
        _compile(compiler, staging / SOURCE.stem, sorted(files))


def _compile(compiler: str, root: Path, files: list[PureWindowsPath]) -> None:
    """安装与卸载清单共用已验证的相对路径。"""
    install, remove, dirs = [], [], set()
    last = None
    for path in files:
        if path.parent != last:
            last = path.parent
            install.append('SetOutPath "$INSTDIR' + (f'\\{last}' if last.parts else '') + '"')
        install.append(f'File "{root / path}"')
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
