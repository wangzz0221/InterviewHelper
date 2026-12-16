"""通过真实子进程验证握手时机、回环监听、异常恢复和信号退出。"""

from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
import signal
import subprocess
import sys

import httpx
import pytest
from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect


@contextmanager
def running_core(
    directory: Path,
) -> Iterator[tuple[subprocess.Popen, httpx.Client, dict]]:
    """限时等待 stdout 首行；即使握手失败也回收子进程。"""
    token = secrets.token_hex(32)
    flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
    with (
        subprocess.Popen(
            [
                sys.executable,
                "-m",
                "shida_core",
                "--data-dir",
                str(directory),
                "--port",
                "0",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env={**os.environ, "SHIDA_CORE_TOKEN": token},
            creationflags=flags,
        ) as child,
        ThreadPoolExecutor(max_workers=1) as pool,
    ):
        try:
            assert child.stdout
            line = pool.submit(child.stdout.readline).result(timeout=15)
            assert line and token not in line
            ready = json.loads(line)
            assert set(ready) == {
                "event",
                "host",
                "port",
                "protocolVersion",
                "serviceEpoch",
                "schemaVersion",
            }
            assert ready["event"] == "ready" and ready["host"] == "127.0.0.1"
            assert 0 < ready["port"] <= 65535
            with httpx.Client(
                base_url=f"http://127.0.0.1:{ready['port']}",
                headers={"Authorization": f"Bearer {token}"},
                trust_env=False,
            ) as client:
                yield child, client, ready
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)


def stop(child: subprocess.Popen) -> None:
    """Windows 的 terminate 会直接杀进程，改向独立进程组发控制台中断。"""
    child.send_signal(
        signal.CTRL_BREAK_EVENT if os.name == "nt" else signal.SIGTERM
    )
    assert child.wait(timeout=10) == 0
    assert child.stdout and child.stdout.read() == ""


def test_handshake_and_shutdown(tmp_path: Path) -> None:
    """首行就绪后无需重试即可鉴权访问；真实 WS 在升级前拒绝匿名连接。"""
    with running_core(tmp_path) as (child, client, ready):
        response = client.get("/v1/runtime")
        assert response.status_code == 200
        runtime = response.json()
        for key in ("serviceEpoch", "schemaVersion", "protocolVersion"):
            assert runtime[key] == ready[key]
        assert runtime["status"] == "ready"
        with pytest.raises(InvalidStatus) as error:
            with connect(
                f"ws://127.0.0.1:{ready['port']}/v1/events", proxy=None
            ):
                pytest.fail("未授权连接不应升级")
        assert error.value.response.status_code == 401
        stop(child)


def test_real_crash_recovery(tmp_path: Path) -> None:
    """REC-01：直接杀进程，再启动同一目录，不依赖正常关闭回调。"""
    with running_core(tmp_path) as (child, client, ready):
        start = client.post(
            "/v1/commands",
            json={
                "commandId": "start",
                "type": "Session.Start",
                "payload": {},
            },
        ).json()
        sid = start["sessionId"]
        ask = {
            "commandId": "ask",
            "type": "Question.Ask",
            "sessionId": sid,
            "payload": {"text": "本地测试", "mock": {"delayMs": 60000}},
        }
        original = client.post("/v1/commands", json=ask).json()
        assert original["result"]["status"] == "running"
        child.kill()
        child.wait(timeout=5)
    with running_core(tmp_path) as (child, client, restarted):
        assert restarted["serviceEpoch"] != ready["serviceEpoch"]
        path = f"/v1/sessions/{sid}/snapshot"
        snap = client.get(path).json()
        assert snap["status"] == "interrupted"
        answer = snap["questions"][0]["versions"][0]["answers"][0]
        assert answer["status"] == "interrupted" and answer["sourceText"] == ""
        assert client.post("/v1/commands", json=ask).json() == original
        assert client.get(path).json() == snap
        with connect(
            f"ws://127.0.0.1:{restarted['port']}/v1/events?sessionId={sid}"
            f"&afterSeq={snap['committedSeq']}&serviceEpoch={ready['serviceEpoch']}",
            additional_headers={
                "Authorization": client.headers["Authorization"]
            },
            proxy=None,
        ) as ws:
            notice = json.loads(ws.recv(timeout=5))
            assert notice["type"] == "Snapshot.Required"
            assert notice["payload"]["reason"] == "epochChanged"
        stop(child)
