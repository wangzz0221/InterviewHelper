"""将交错 PCM16 流转换为带时间坐标的固定长度单声道帧。"""

import math
import threading
from array import array
from collections import deque
from dataclasses import dataclass

RATE = 16000
FRAME_MS = 60
SAMPLES = RATE * FRAME_MS // 1000
FRAME_BYTES = SAMPLES * 2


@dataclass(frozen=True)
class Frame:
    """时间从本次采集第一帧起算，队列丢帧不压缩时间轴。"""

    pcm: bytes
    level: float
    start_ms: int


class AudioPipeline:
    """单生产者在采集线程处理信号，消费者只短暂持有队列锁。"""

    def __init__(
        self, sample_rate: int, channels: int, capacity: int = 50
    ) -> None:
        if min(sample_rate, channels, capacity) <= 0:
            raise ValueError("音频格式或容量无效")
        self._rate = sample_rate
        self._channels = channels
        self._frames: deque[Frame] = deque(maxlen=capacity)
        self._lock = threading.Lock()
        self._samples = array("h")
        self._previous = 0
        self._phase = RATE
        self._next_ms = 0
        self._gap: tuple[int, int] | None = None
        self._closed = False

    def feed(self, pcm: bytes) -> None:
        """按整数相位跨块插值，避免每块独立取整造成长录音漂移。"""
        if len(pcm) % (2 * self._channels):
            raise ValueError("输入必须按声道对齐")
        # Windows 的 PortAudio 提供本机小端有符号 PCM16。
        data = memoryview(pcm).cast("h")
        for index in range(0, len(data), self._channels):
            value = (
                data[index]
                if self._channels == 1
                else round(
                    sum(data[index : index + self._channels]) / self._channels
                )
            )
            # 相位以输出采样率为分母；首个样本直接取当前值，不补前导静音。
            while self._phase <= RATE:
                sample = self._previous + round(
                    (value - self._previous) * self._phase / RATE
                )
                self._samples.append(sample)
                if len(self._samples) == SAMPLES:
                    self._enqueue()
                self._phase += self._rate
            self._phase -= RATE
            self._previous = value

    def finish(self) -> None:
        """仅正常结束时由生产者补齐最后不足一帧的音频，不裁掉尾音。"""
        if self._samples:
            self._samples.extend([0] * (SAMPLES - len(self._samples)))
            self._enqueue()

    def _enqueue(self) -> None:
        """静音同样入队；过载时只合并连续丢失区间，不积压通知。"""
        rms = math.sqrt(sum(x * x for x in self._samples) / SAMPLES)
        frame = Frame(self._samples.tobytes(), rms / 32768, self._next_ms)
        self._samples = array("h")
        self._next_ms += FRAME_MS
        with self._lock:
            if self._closed:
                return
            if len(self._frames) == self._frames.maxlen:
                lost = self._frames.popleft()
                start = self._gap[0] if self._gap else lost.start_ms
                self._gap = (start, lost.start_ms + FRAME_MS)
            self._frames.append(frame)

    def pop(self) -> tuple[Frame | None, tuple[int, int] | None]:
        """原子取出下一个帧及其之前的缺口，空队列不会阻塞事件循环。"""
        with self._lock:
            gap, self._gap = self._gap, None
            return (self._frames.popleft() if self._frames else None), gap

    def close(self) -> None:
        """关轨时同时拒绝尚未返回的采集回调。"""
        with self._lock:
            self._closed = True
            self._frames.clear()
            self._gap = None
