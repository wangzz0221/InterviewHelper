"""事务内只形成计划，提交后协调器按确定顺序执行外部副作用。"""

from dataclasses import dataclass, field
from typing import Literal

from shida_core import models as m
from shida_core.audio.manager import TrackManager
from shida_core.interview.live import LiveAnswerBuffer
from shida_core.packages.manager import PackageManager
from shida_core.providers.registry import ProviderRegistry
from shida_core.storage.db import SQLiteWriter


@dataclass(frozen=True)
class Context:
    """仅提供本次事务需要的依赖，不暴露调度器和代次写入口。"""

    store: SQLiteWriter
    epoch: str
    live: LiveAnswerBuffer
    tracks: TrackManager
    packages: PackageManager
    providers: ProviderRegistry
    ending: bool


@dataclass
class PostCommit:
    """每个命令独享一份计划；只登记的任务也需要建立内存坐标。"""

    cancel_tasks: list[str] = field(default_factory=list)
    stop_tracks: list[m.TrackSource] = field(default_factory=list)
    start_track: m.TrackState | None = None
    start_mock: m.MockStream | None = None
    track_mock: bool = False
    visual: m.VisualSubmission | None = field(default=None, repr=False)
    schedule_generation: bool = False
    register: m.TaskInfo | None = None
    reset_detection: Literal["none", "abort_pending", "reset"] = "none"
    reset_translation: bool = False
    begin_session: bool = False
    protect_manual: bool = False
    new_epoch: str | None = None
