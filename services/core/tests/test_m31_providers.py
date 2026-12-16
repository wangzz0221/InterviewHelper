"""M3.1 服务边界回归：回环握手、脱敏、隔离下载和按授权分批向量化。"""

import asyncio
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pytest
import test_asr
from fastapi.testclient import TestClient
from m3_support import Chunks, wait
from test_m3_vectors import write_tiny_onnx

from shida_core.providers.secrets import mask_secret
from shida_core.rag import downloader
from shida_core.rag.embeddings import CloudOpenAiEmbedding, EmbeddingConfig
from shida_core.rag.downloader import ModelDownloader

asr = test_asr.asr
PROBE = "/v1/providers/asr/probe"
DOWNLOAD = "/v1/providers/embedding/download"


def test_asr_probe_unconfigured(client: TestClient) -> None:
    """未配置时不尝试建连。"""
    assert client.post(PROBE).json() == {"ok": False, "message": "未配置语音识别密钥"}
    assert client.get("/v1/providers/asr").json()["silenceDurationMs"] == 800


def test_asr_probe_live_connection(client: TestClient, sid: str, asr: test_asr.LocalAsr) -> None:
    """保持原系统声音轨活动，探测只交换创建和关闭两条协议消息。"""
    test_asr.start(client, sid, "system")
    active = asr.ready(0)
    with ThreadPoolExecutor(max_workers=1) as pool:
        job = pool.submit(client.post, PROBE)
        peer = asr.peer(1, silence_duration_ms=800)
        asr.emit(peer, "session.created")
        assert job.result(3).json() == {"ok": True, "message": "豆包语音服务可用"}
        wait(lambda: peer.disconnected)
        assert [msg["type"] for msg in peer.messages] == ["session.create", "session.close"]
        assert not peer.frames and not active.disconnected
        job = pool.submit(client.post, PROBE)
        denied = asr.peer(2)
        asr.emit(denied, "error", error={"code": "401", "message": "private"})
        result = job.result(3).json()
        assert not result["ok"] and "鉴权" in result["message"] and "private" not in str(result)


@pytest.mark.parametrize("slot", ["asr", "llm", "embedding"])
def test_masks_and_invalid_values(client: TestClient, slot: str) -> None:
    """三槽统一展示末四位，掩码回传不能改变原配置。"""
    assert mask_secret("") is None
    path = "/v1/providers/" + slot
    body = {} if slot != "embedding" else {
        "mode": "cloud", "baseUrl": "https://test.invalid", "model": "vec"
    }
    for key, mask in [("1234", "••••••••"), ("abc-1234", "••••••••1234")]:
        response = client.put(path, json={**body, "apiKey": key})
        assert response.json()["maskedKey"] == mask
    for invalid in ["••••••••1234", "abc•def", "bad\nheader", "密码", "key\x7f"]:
        assert client.put(path, json={**body, "apiKey": invalid}).status_code == 400
        assert client.get(path).json()["maskedKey"] == "••••••••1234"


def _install(client: TestClient, tmp_path: Path, handler) -> ModelDownloader:
    """将模型路径、响应内容和哈希全部限定在当前测试目录。"""
    directory = tmp_path / "model"
    response = client.put("/v1/providers/embedding", json={
        "mode": "local", "localModelDir": str(directory),
    })
    assert response.json()["localModelDir"] == str(directory)
    library = client.app.state.core.library
    write_tiny_onnx(tmp_path)
    files = {
        name: (remote, hashlib.sha256((tmp_path / name).read_bytes()).hexdigest())
        for name, (remote, _) in downloader._FILES.items()
    }
    library.downloader = ModelDownloader(
        library.index, files_override=files, transport=httpx.MockTransport(handler)
    )
    return library.downloader


def test_download_mirror_reuse_and_hot_activation(
    client: TestClient, tmp_path: Path
) -> None:
    """验证主源错误后切换，第二次启动复用已校验文件且不访问网络。"""
    calls = []

    def reply(request: httpx.Request) -> httpx.Response:
        """主源不可用，镜像按文件名分片返回可校验内容。"""
        calls.append(request.url.host)
        if request.url.host == "huggingface.co":
            return httpx.Response(503)
        data = (tmp_path / request.url.path.split("/")[-1]).read_bytes()
        return httpx.Response(200, stream=Chunks(data[:2], data[2:]))

    job = _install(client, tmp_path, reply)
    assert client.get(DOWNLOAD).json()["state"] == "idle"
    for _ in range(2):
        assert client.post(DOWNLOAD).json()["state"] == "downloading"
        wait(lambda: job.job.done())
        progress = client.get(DOWNLOAD).json()
        assert progress["state"] == "completed"
        assert progress["downloadedBytes"] == progress["totalBytes"] > 0
        assert job.index.adapter is job.index.local and job.index.local.ready
    assert calls == ["huggingface.co", "hf-mirror.com"] * 2
    assert asyncio.run(job.index.local.embed("test")) == pytest.approx([0.6, 0.8])


def test_download_reject_hash_cancel_conflict(client: TestClient, tmp_path: Path) -> None:
    """坏哈希或取消不能覆盖原文件；同一时间只接受一份任务。"""
    paused = False

    def reply(request: httpx.Request) -> httpx.Response:
        """第二轮在首帧后停顿以便验证进度和取消。"""
        return httpx.Response(200, stream=Chunks(b"bad", 20.0 if paused else 0.0))

    job = _install(client, tmp_path, reply)
    directory = tmp_path / "model"
    directory.mkdir()
    old = directory / "tokenizer.json"
    old.write_bytes(b"keep")
    client.post(DOWNLOAD)
    wait(lambda: job.job.done())
    assert client.get(DOWNLOAD).json()["state"] == "failed"
    paused = True
    client.post(DOWNLOAD)
    wait(lambda: client.get(DOWNLOAD).json()["downloadedBytes"] == 3)
    assert client.post(DOWNLOAD).status_code == 409
    assert client.post(DOWNLOAD + "/cancel").json()["state"] == "cancelled"
    assert list(directory.iterdir()) == [old] and old.read_bytes() == b"keep"


def test_cloud_batch_order_and_size() -> None:
    """乱序响应必须复位；超过每批许可规模时不发送。"""
    calls = []

    def reply(request: httpx.Request) -> httpx.Response:
        """返回与请求相反的顺序。"""
        calls.append(json.loads(request.content)["input"])
        return httpx.Response(200, json={"data": [
            {"index": 1, "embedding": [0, 1]}, {"index": 0, "embedding": [1, 0]},
        ]})

    cloud = CloudOpenAiEmbedding(
        EmbeddingConfig(mode="cloud", base_url="https://v.invalid", model="test", api_key="fake"),
        transport=httpx.MockTransport(reply),
    )
    assert asyncio.run(cloud.embed_batch(["a", "b"])) == [[1, 0], [0, 1]]
    with pytest.raises(ValueError):
        asyncio.run(cloud.embed_batch(["x"] * 17))
    assert calls == [["a", "b"]]
