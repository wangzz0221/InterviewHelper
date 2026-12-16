"""仅由用户主动启动的 BGE 下载器；完整性、推理自检通过后才更新本地模型。"""

import asyncio
import hashlib
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx

from shida_core import models as m
from shida_core.rag.embeddings import LocalOnnxBgeEmbedding
from shida_core.rag.index import VectorIndex

_FILES = {
    "tokenizer.json": (
        "tokenizer.json",
        "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
    ),
    "model.onnx": (
        "onnx/model.onnx",
        "69a0b846f4f116b5e6aabf9546ea6754d02264f3211a13a1bd69b31b8040749a",
    ),
}
_HOSTS = ("huggingface.co", "hf-mirror.com")


def _valid(path: Path, expected: str) -> bool:
    """已有文件也必须逐字节核验，不能把半截文件当成已下载。"""
    if not path.is_file():
        return False
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == expected


async def _secure(request: httpx.Request) -> None:
    """主站会定向到签名文件 CDN，禁止重定向降级到明文传输。"""
    host = request.url.host
    allowed = (*_HOSTS, "hf.co")
    if (
        request.url.scheme != "https"
        or request.url.userinfo
        or request.url.port not in (None, 443)
        or not any(host == root or host.endswith("." + root) for root in allowed)
    ):
        raise ValueError("下载地址无效")


class ModelDownloader:
    """一份知识库至多一个在途下载。测试清单和传输层只允许构造时注入。"""

    def __init__(
        self,
        index: VectorIndex,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        files_override: dict[str, tuple[str, str]] | None = None,
    ) -> None:
        self.index = index
        self.transport = transport
        self.files = files_override or _FILES
        self.progress = m.ModelDownloadStatus()
        self.job: asyncio.Task[None] | None = None

    def start(self) -> m.ModelDownloadStatus:
        """先占用任务槽再返回，不接受请求体中的路径、源站或校验值。"""
        if self.job and not self.job.done():
            raise m.CommandError(m.ErrorCode.CONFLICT, "模型正在下载")
        self.progress = m.ModelDownloadStatus(state="downloading", message="正在校验本地文件")
        directory = self.index.local.directory
        self.job = asyncio.create_task(self._run(directory))
        return self.progress

    async def cancel(self) -> m.ModelDownloadStatus:
        """等待临时文件释放再确认取消，覆盖任务尚未首次调度的竞态。"""
        job = self.job
        if job and not job.done():
            if not job.cancelling():
                job.cancel()
            await asyncio.gather(job, return_exceptions=True)
            if self.job is job and self.progress.state == "downloading":
                self.progress.state = "cancelled"
                self.progress.message = "下载已取消"
        return self.progress

    async def _fetch(
        self, client: httpx.AsyncClient, target: Path, remote: str, expected: str
    ) -> None:
        """失败回退时清零当前文件的计数，绝不把两个站点的字节拼接。"""
        part = target.with_suffix(target.suffix + ".part")
        status = self.progress
        base = status.downloaded_bytes
        for host in _HOSTS:
            status.downloaded_bytes = status.total_bytes = base
            status.message = "正在下载：" + host
            url = f"https://{host}/Xenova/bge-small-zh-v1.5/resolve/main/{remote}"
            digest = hashlib.sha256()
            try:
                async with client.stream("GET", url) as response:
                    response.raise_for_status()
                    status.total_bytes += int(response.headers.get("content-length", "0"))
                    with part.open("wb") as stream:
                        async for chunk in response.aiter_bytes():
                            if status.downloaded_bytes - base + len(chunk) > 128 * 1024 * 1024:
                                raise ValueError("文件过大")
                            stream.write(chunk)
                            digest.update(chunk)
                            status.downloaded_bytes += len(chunk)
                            status.total_bytes = max(status.total_bytes, status.downloaded_bytes)
                            await asyncio.sleep(0)
                if digest.hexdigest() != expected:
                    raise ValueError("SHA-256 校验失败")
                part.replace(target)
                return
            except (httpx.HTTPError, ValueError):
                part.unlink(missing_ok=True)
        raise ValueError("下载或校验失败")

    async def _run(self, directory: Path) -> None:
        """同盘暂存；失败只清理本次私有目录，绝不删除用户此前的模型。"""
        status = self.progress
        try:
            directory.mkdir(parents=True, exist_ok=True)
            with TemporaryDirectory(dir=directory, prefix=".bge-") as temp:
                stage = Path(temp)
                changed = []
                async with httpx.AsyncClient(
                    follow_redirects=True, trust_env=False, timeout=30,
                    transport=self.transport, event_hooks={"request": [_secure]},
                ) as client:
                    for name, (remote, digest) in self.files.items():
                        status.current_file = name
                        current = directory / name
                        if await asyncio.to_thread(_valid, current, digest):
                            status.downloaded_bytes += current.stat().st_size
                            status.total_bytes = status.downloaded_bytes
                            continue
                        await self._fetch(client, stage / name, remote, digest)
                        changed.append(name)

                def initialize() -> LocalOnnxBgeEmbedding:
                    """只在部分更新时复制另一份已验证文件，保证自检针对完整的一对。"""
                    if changed:
                        for name in self.files.keys() - set(changed):
                            shutil.copyfile(directory / name, stage / name)
                    return LocalOnnxBgeEmbedding(str(stage if changed else directory))

                status.message = "正在执行本地推理自检"
                worker = asyncio.create_task(asyncio.to_thread(initialize))
                try:
                    local = await asyncio.shield(worker)
                except asyncio.CancelledError:
                    # 后台原生加载不能强杀，先等它释放文件再删除暂存目录。
                    await asyncio.gather(worker, return_exceptions=True)
                    raise
                # 即使自定义传输吞掉 CancelledError，已取消的任务也不能发布新模型。
                if self.job and self.job.cancelling():
                    raise asyncio.CancelledError
                if not local.ready:
                    raise ValueError("推理自检失败")
                if directory != self.index.local.directory:
                    raise ValueError("本地目录已变化")
                for name in changed:
                    (stage / name).replace(directory / name)
                local.directory = directory
                self.index.local = local
                if self.index.cloud is None:
                    self.index.cancel_rebuild()
                    self.index.adapter = local
                    self.index.invalidate()
            status.state = "completed"
            status.total_bytes = status.downloaded_bytes
            status.message = "模型校验与本地推理自检通过"
        except asyncio.CancelledError:
            status.state = "cancelled"
            status.message = "下载已取消"
        except Exception:
            # 底层异常可能含本机路径或重定向签名，不进入接口或日志。
            status.state = "failed"
            status.message = "下载、SHA-256 校验或本地推理自检失败，请检查网络和目录"
