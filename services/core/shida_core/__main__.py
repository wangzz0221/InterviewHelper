"""仅通过私有环境接收凭据，通过标准输出向主进程宣告就绪。"""

import argparse
import json
import os
import socket
import threading
from pathlib import Path
from types import FrameType

import uvicorn
from fastapi import FastAPI

from shida_core import models
from shida_core.api.app import create_app

_HOST = "127.0.0.1"


class CoreServer(uvicorn.Server):
    """在应用完成恢复且套接字真正监听后再握手，避免端口探测竞争。"""

    async def startup(self, sockets: list[socket.socket] | None = None) -> None:
        """就绪包不含数据目录、令牌或用户内容。"""
        await super().startup(sockets)
        if self.started:
            # 仅向父进程宣告实际完成迁移的 Core 实例，不能从应用工厂猜测代次。
            app = self.config.app
            if not isinstance(app, FastAPI):
                raise RuntimeError("本地服务实例无效")
            # Windows 直接终止 uv 不一定会终止其 Python 子进程。仅在桌面托管
            # 模式监听父进程管道，正常退出和父进程异常关闭都走同一清理路径。
            if os.environ.get("SHIDA_CORE_WATCH_STDIN") == "1":
                threading.Thread(target=self._watch_parent, daemon=True).start()
            port = self.servers[0].sockets[0].getsockname()[1]
            print(
                json.dumps(
                    {
                        "event": "ready",
                        "host": _HOST,
                        "port": port,
                        "protocolVersion": models.PROTOCOL_VERSION,
                        "serviceEpoch": app.state.core.epoch,
                        "schemaVersion": models.SCHEMA_VERSION,
                    }
                ),
                flush=True,
            )

    def _watch_parent(self) -> None:
        """私有管道不传业务数据；收到退出信号或读到 EOF 即排空请求。"""
        try:
            os.read(0, 1)
        except OSError:
            # 父进程离开时 Windows 也可能报告管道已断开。
            pass
        self.should_exit = True

    def handle_exit(self, sig: int, frame: FrameType | None) -> None:
        """交由 Uvicorn 主循环排空请求和执行生命周期清理，不在退出后重抛信号。"""
        self.should_exit = True


def main() -> None:
    """禁止指定外部监听地址，关闭可能记录完整 URL 的访问日志。"""
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--data-dir", type=Path, default=Path.home() / ".shida")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("端口超出有效范围")
    try:
        app = create_app(args.data_dir)
    except ValueError:
        parser.error("需要设置有效的 SHIDA_CORE_TOKEN")
    config = uvicorn.Config(
        app,
        host=_HOST,
        port=args.port,
        access_log=False,
        log_level="critical",
        proxy_headers=False,
        lifespan="on",
    )
    CoreServer(config).run()


if __name__ == "__main__":
    main()
