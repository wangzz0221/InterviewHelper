"""回环 HTTP 和 WebSocket 适配层；密钥只保存在工厂闭包中。"""

import asyncio
import hmac
import os
import sqlite3
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response
from pydantic import ValidationError
from starlette.requests import HTTPConnection

from shida_core import models as m
from shida_core.api.management import mount_management
from shida_core.audio.capture import PyAudioWPatchSource
from shida_core.providers.doubao_asr import AsrConfig, AsrError, DoubaoRealtimeAsrAdapter
from shida_core.sessions.coordinator import SessionCoordinator


def _error(
    status: int, code: m.ErrorCode, message: str, command_id: str | None = None
) -> JSONResponse:
    """不转发原始输入、数据库错误或校验栈。"""
    error = m.ErrorResponse(code=code, message=message, command_id=command_id)
    headers = {"WWW-Authenticate": "Bearer"} if status == 401 else {}
    return JSONResponse(error.wire(), status_code=status, headers=headers)


def create_app(data_dir: Path, token: str | None = None) -> FastAPI:
    """创建单进程服务；未配置启动凭据时拒绝启动。

    Args:
        data_dir: 由主进程管理的本地数据目录。
        token: 测试或主进程注入的临时凭据，缺省读取私有环境变量。

    Returns:
        不开放文档页或跨域访问的应用。
    """
    secret = os.environ.get("SHIDA_CORE_TOKEN") if token is None else token
    if (
        not secret
        or not secret.isascii()
        or not secret.isprintable()
        or " " in secret
    ):
        raise ValueError("缺少有效启动凭据")
    expected = f"Bearer {secret}".encode("ascii")

    def authorized(conn: HTTPConnection) -> bool:
        """重复认证头也拒绝，查询参数和 Cookie 不能替代凭据。"""
        headers = conn.headers.getlist("authorization")
        return len(headers) == 1 and hmac.compare_digest(
            headers[0].encode("latin1"), expected
        )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        """在处理请求的同一线程完成迁移、恢复和资源回收。"""
        core = SessionCoordinator(data_dir)
        app.state.core = core
        try:
            yield
        finally:
            await core.close()

    app = FastAPI(
        lifespan=lifespan, openapi_url=None, docs_url=None, redoc_url=None
    )

    @app.middleware("http")
    async def guard(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        """先认证后解析请求体，防止匿名请求从校验错误探测协议。"""
        if not authorized(request):
            return _error(401, m.ErrorCode.UNAUTHORIZED, "启动凭据无效")
        try:
            return await call_next(request)
        except m.CommandError as exc:
            return _error(exc.status, exc.code, str(exc))
        except sqlite3.Error:
            return _error(500, m.ErrorCode.INTERNAL_ERROR, "本地存储不可用")

    @app.get("/v1/runtime")
    async def runtime() -> dict:
        """只公开运行代次、版本和能力。"""
        return m.RuntimeInfo(service_epoch=app.state.core.epoch).wire()

    @app.get("/v1/audio/devices")
    async def audio_devices() -> dict:
        """慢驱动枚举不能阻塞紧急停止或事件循环。"""
        return (
            await asyncio.to_thread(PyAudioWPatchSource.enumerate_devices)
        ).wire()

    @app.get("/v1/providers/asr")
    async def asr_status() -> dict:
        """只返回可展示的状态。"""
        return app.state.core.tracks.config.status().wire()

    @app.post("/v1/providers/asr/probe")
    async def probe_asr() -> dict:
        """临时连接不注册到音轨，不打开设备，也绝不把握手头或网络异常返回前端。"""
        config = app.state.core.tracks.config
        if not config.status().configured:
            return {"ok": False, "message": "未配置语音识别密钥"}
        adapter = DoubaoRealtimeAsrAdapter(config)
        try:
            async with asyncio.timeout(8):
                await adapter.open()
                await adapter.finish()
                await adapter.close()
            return {"ok": True, "message": "豆包语音服务可用"}
        except AsrError as exc:
            return {"ok": False, "message": str(exc)}
        except TimeoutError:
            return {"ok": False, "message": "语音识别连接超时"}
        except Exception:
            return {"ok": False, "message": "语音服务连接失败，请检查网络与配置"}
        finally:
            adapter.abort()

    @app.put("/v1/providers/asr")
    async def configure_asr(request: Request) -> Response:
        """凭据绕过命令回执与事件存储，校验失败也不回显输入。"""
        try:
            config = AsrConfig.model_validate_json(
                await request.body(), strict=True, by_alias=True, by_name=False
            )
        except ValidationError:
            return _error(400, m.ErrorCode.INVALID_ARGUMENT, "语音配置无效")
        manager = app.state.core.tracks
        if manager.active:
            return _error(
                409, m.ErrorCode.CONFLICT, "请先停止音轨再更换语音配置"
            )
        manager.config = config
        return JSONResponse(config.status().wire())

    @app.post("/v1/commands")
    async def commands(request: Request) -> Response:
        """只接受共享契约声明的线上字段，不回显无效请求体。"""
        try:
            command = m.CommandEnvelope.model_validate_json(
                await request.body(), strict=True, by_alias=True, by_name=False
            ).root
        except ValidationError:
            return _error(
                400, m.ErrorCode.INVALID_ARGUMENT, "命令格式或参数无效"
            )
        try:
            return JSONResponse((await app.state.core.dispatch(command)).wire())
        except m.CommandError as exc:
            return _error(exc.status, exc.code, str(exc), command.command_id)

    @app.get("/v1/sessions")
    async def sessions() -> list[dict]:
        """返回不含回答正文的会话列表。"""
        return [item.wire() for item in app.state.core.store.sessions()]

    @app.get("/v1/sessions/{session_id}/snapshot")
    async def snapshot(session_id: str) -> dict:
        """按场次恢复状态和同一时点的提交序号。"""
        return app.state.core.snapshot(session_id).wire()

    @app.websocket("/v1/events")
    async def events(ws: WebSocket) -> None:
        """握手阶段拒绝未授权订阅，断线时主动回收等待中的推送协程。"""
        if not authorized(ws):
            if "websocket.http.response" in ws.scope.get("extensions", {}):
                await ws.send_denial_response(
                    _error(401, m.ErrorCode.UNAUTHORIZED, "启动凭据无效")
                )
            else:
                await ws.close(code=1008, reason="UNAUTHORIZED")
            return
        core: SessionCoordinator = app.state.core
        sid = ws.query_params.get("sessionId", "")
        epoch = ws.query_params.get("serviceEpoch", core.epoch)
        try:
            cursor = int(ws.query_params.get("afterSeq", "0"))
            core.store.info(sid)
        except (ValueError, m.CommandError):
            await ws.close(code=1008, reason="INVALID_ARGUMENT")
            return
        await ws.accept()

        async def send_events() -> None:
            """断号提示后关闭，要求客户端用新快照的游标重新订阅。"""
            async for event in core.events(sid, cursor, epoch):
                await ws.send_json(event.wire())
            await ws.close()

        async def receive_disconnect() -> None:
            """即便当前场次空闲，也能感知连接已经释放。"""
            while (await ws.receive())["type"] != "websocket.disconnect":
                pass

        tasks = [
            asyncio.create_task(send_events()),
            asyncio.create_task(receive_disconnect()),
        ]
        try:
            done, _ = await asyncio.wait(
                tasks, return_when=asyncio.FIRST_COMPLETED
            )
            for task in done:
                task.result()
        except WebSocketDisconnect:
            pass
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    mount_management(app)
    return app
