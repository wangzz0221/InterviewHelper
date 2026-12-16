"""WASAPI 与模拟采集源；专属线程管理设备生命周期，驱动回调只负责供帧。"""

import asyncio
import queue
import threading
from abc import ABC, abstractmethod
from collections.abc import Callable
from concurrent.futures import Future
from contextlib import suppress
from typing import Any, TypeVar

from shida_core import models as m
from shida_core.audio.pipeline import FRAME_BYTES, FRAME_MS, RATE, AudioPipeline

_T = TypeVar("_T")
_Callback = Callable[[bytes | None, int, dict[str, float], int], tuple[None, int]]

_DRIVER_ERRORS = (
    OSError,
    RuntimeError,
    ValueError,
    LookupError,
    TypeError,
    AttributeError,
    OverflowError,
    ImportError,
)


class DeviceError(RuntimeError):
    """可直接展示的设备故障，不传递驱动错误或本机路径。"""


class AudioSource(ABC):
    """每次连接使用独立实例，禁止跨代次重用队列或设备。"""

    def __init__(self, device: m.AudioDevice) -> None:
        self.device = device
        self.pipeline = AudioPipeline(device.sample_rate, device.channels)
        self.stopped = threading.Event()
        self.failed = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._ready = threading.Event()

    async def start(self) -> None:
        """设备确认打开后才进入运行态，等待期间可紧停。"""
        self._thread.start()
        while not self._ready.is_set():
            if self.failed.is_set():
                raise DeviceError("音频设备打开失败，请检查设备和权限")
            await asyncio.sleep(0.01)

    def stop(self) -> None:
        """先作废队列再退出读取循环，不在主线程等待阻塞的驱动。"""
        self.stopped.set()
        self.pipeline.close()

    def finish(self) -> None:
        """正常停止只关闭输入，保留已采集的尾帧给发送端。"""
        self.stopped.set()

    @property
    def finished(self) -> bool:
        """生产者退出后不会再写入新的尾帧。"""
        return not self._thread.is_alive()

    async def released(self) -> None:
        """等待正常工作的采集线程退出，驱动失响应时仍允许服务退出。"""
        if self._thread.is_alive():
            await asyncio.to_thread(self._thread.join, 0.3)

    def _run(self) -> None:
        """隔离原生驱动异常，通知对应轨道而非终止整个进程。"""
        try:
            self._capture()
            self.pipeline.finish()
        except _DRIVER_ERRORS:
            if not self.stopped.is_set():
                self.failed.set()

    @abstractmethod
    def _capture(self) -> None:
        """仅向自身管线供帧，不触碰事件循环和 SQLite。"""


class MockAudioSource(AudioSource):
    """以真实节奏提供可区分的两路样本，不申请任何物理设备。"""

    def __init__(self, source: m.TrackSource) -> None:
        self._frame = (b"\x00\x10" if source == "system" else b"\x00\x20") * (
            FRAME_BYTES // 2
        )
        super().__init__(
            m.AudioDevice(
                device_id="mock-" + source,
                name="模拟音轨 " + source,
                kind="loopback" if source == "system" else "input",
                is_default=True,
                sample_rate=RATE,
                channels=1,
            )
        )

    def _capture(self) -> None:
        self._ready.set()
        while not self.stopped.wait(FRAME_MS / 1000):
            self.pipeline.feed(self._frame)


def _devices(audio: Any, api: int) -> list[m.AudioDevice]:
    """仅枚举 WASAPI 输入端，回环不可作为麦克风选择。"""
    host = audio.get_host_api_info_by_type(api)
    default_loop = None
    with suppress(OSError, LookupError, ValueError):
        default_loop = audio.get_default_wasapi_loopback()["index"]
    devices = []
    for index in range(audio.get_device_count()):
        item = audio.get_device_info_by_index(index)
        if item["hostApi"] != host["index"] or item["maxInputChannels"] < 1:
            continue
        loopback = item["isLoopbackDevice"]
        default = default_loop if loopback else host["defaultInputDevice"]
        devices.append(
            m.AudioDevice(
                device_id=str(index),
                name=item["name"],
                kind="loopback" if loopback else "input",
                is_default=index == default,
                sample_rate=int(item["defaultSampleRate"]),
                channels=item["maxInputChannels"],
            )
        )
    return devices


def _identity(device: m.AudioDevice) -> tuple[str, str, str, int, int]:
    """默认标记是系统偏好，不属于设备身份或采集格式。"""
    return (
        device.device_id,
        device.name,
        device.kind,
        device.sample_rate,
        device.channels,
    )


class _PortAudioHost:
    """串行管理进程级 PortAudio 状态，固定 WASAPI 操作所在的 COM 线程。"""

    def __init__(self) -> None:
        self._jobs: queue.Queue[Callable[[], None] | None] = queue.Queue()
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        # 只有宿主线程接触原生对象；各轨的等待和音频回调不占用宿主线程。
        self._audio: Any = None
        self._streams: dict[AudioSource, Any] = {}

    def _run(self) -> None:
        """逐个执行短操作，空闲等待时不持有上一条任务的回调或音轨。"""
        while True:
            job = self._jobs.get()
            try:
                if job is None:
                    return
                job()
            finally:
                del job
                self._jobs.task_done()

    def _execute(self, operation: Callable[[], _T]) -> _T:
        """纯枚举、开流失败或最后一轨关闭后释放实例，下次按新设备表初始化。"""
        try:
            return operation()
        finally:
            # 已打开但还未启动的流也持有实例，不能按 is_active 判断。
            if not self._streams and self._audio is not None:
                audio, self._audio = self._audio, None
                audio.terminate()

    def _call(self, operation: Callable[[], _T]) -> _T:
        """懒启动唯一宿主；驱动异常只回传给提交该操作的调用方。"""
        future: Future[_T] = Future()

        def dispatch() -> None:
            """宿主不吞掉异常，也不能让异常退出循环而挂住其他等待者。"""
            try:
                result = self._execute(operation)
            except BaseException as error:
                future.set_exception(error)
            else:
                future.set_result(result)

        with self._lock:
            if self._thread is None:
                self._thread = threading.Thread(
                    target=self._run, name="PortAudioHost", daemon=True
                )
                self._thread.start()
            self._jobs.put(dispatch)
        return future.result()

    def reset_for_tests(self) -> None:
        """仅供测试隔离：排空已提交操作，拒绝在仍有流时拆除宿主。"""
        with self._lock:
            if self._thread is None:
                return
            self._jobs.join()
            if self._streams:
                raise RuntimeError("音频流尚未释放")
            self._jobs.put(None)
            self._thread.join()
            self._thread = None

    def _devices(self) -> list[m.AudioDevice]:
        """仅在宿主线程初始化，已有流时枚举和开流复用同一设备表。"""
        import pyaudiowpatch as pa

        if self._audio is None:
            self._audio = pa.PyAudio()
        return _devices(self._audio, pa.paWASAPI)

    def enumerate_devices(self) -> list[m.AudioDevice]:
        """将预检枚举与双轨的设备操作串行化。"""
        return self._call(self._devices)

    def open_stream(self, source: AudioSource, callback: _Callback) -> None:
        """在同一次派发内复核身份并开流，防止设备索引被热插拔复用。"""

        def open_device() -> None:
            import pyaudiowpatch as pa

            device = source.device
            if source.stopped.is_set():
                return
            if _identity(device) not in map(_identity, self._devices()):
                raise DeviceError("音频设备已变化")
            if not source.stopped.is_set():
                self._streams[source] = self._audio.open(
                    format=pa.paInt16,
                    channels=device.channels,
                    rate=device.sample_rate,
                    input=True,
                    input_device_index=int(device.device_id),
                    frames_per_buffer=max(1, device.sample_rate // 50),
                    start=False,
                    stream_callback=callback,
                )

        self._call(open_device)

    def start_stream(self, source: AudioSource) -> None:
        """排队期间若已紧停，不再启动设备。"""

        def start() -> None:
            if not source.stopped.is_set():
                self._streams[source].start_stream()

        self._call(start)

    def is_active(self, source: AudioSource) -> bool:
        """查询也必须留在原 COM 线程。"""
        return self._call(lambda: self._streams[source].is_active())

    def close_stream(self, source: AudioSource) -> None:
        """即使启动或停流失败也尝试关流，不影响另一轨。"""

        def close() -> None:
            stream = self._streams.pop(source, None)
            if stream is not None:
                try:
                    stream.stop_stream()
                finally:
                    stream.close()

        self._call(close)


_PORT_AUDIO_HOST = _PortAudioHost()


class PyAudioWPatchSource(AudioSource):
    """使用设备原生采样率和声道，重采样不依赖驱动的格式转换。"""

    @staticmethod
    def enumerate_devices() -> m.AudioDevices:
        """缺少可选模块、驱动或声卡不影响纯文字练习。"""
        try:
            devices = _PORT_AUDIO_HOST.enumerate_devices()
        except ImportError:
            return m.AudioDevices(
                devices=[], message="未安装 Windows 音频采集组件"
            )
        except _DRIVER_ERRORS:
            return m.AudioDevices(
                devices=[], message="WASAPI 不可用，请检查声卡或驱动"
            )
        return m.AudioDevices(
            devices=devices,
            message=None if devices else "未找到可用的回环或麦克风设备",
        )

    @classmethod
    def select(
        cls, source: m.TrackSource, device_id: str | None
    ) -> "PyAudioWPatchSource":
        """显式选择的设备消失时拒绝偷偷切换到其他输入。"""
        result = cls.enumerate_devices()
        kind = "loopback" if source == "system" else "input"
        for device in result.devices:
            if device.kind == kind and (
                device.device_id == device_id
                if device_id is not None
                else device.is_default
            ):
                return cls(device)
        raise DeviceError(result.message or "指定音频设备不可用，请重新选择")

    def _capture(self) -> None:
        import pyaudiowpatch as pa

        def callback(
            in_data: bytes | None,
            frame_count: int,
            time_info: dict[str, float],
            status: int,
        ) -> tuple[None, int]:
            """溢出标志只说明此前有丢样，不应丢掉本次可用的输入。"""
            del frame_count, time_info, status
            if self.stopped.is_set():
                return None, pa.paComplete
            if in_data:
                try:
                    self.pipeline.feed(in_data)
                except _DRIVER_ERRORS:
                    # PyAudio 会把未捕获的回调异常转抛到主线程，必须在此隔离。
                    self.failed.set()
                    return None, pa.paAbort
            return None, pa.paContinue

        host = _PORT_AUDIO_HOST
        host.open_stream(self, callback)
        try:
            host.start_stream(self)
            if self.stopped.is_set():
                return
            self._ready.set()
            # 静音时可能没有回调；仅本轨线程等待，宿主仍能立即处理另一轨。
            while not self.stopped.wait(0.05):
                if self.failed.is_set() or not host.is_active(self):
                    raise DeviceError("音频设备已断开")
        finally:
            # 停止回调后再由 _run 补齐正常收尾的残帧。
            host.close_stream(self)
