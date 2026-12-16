"""音轨区间先落库，设备启停留给提交后执行。"""

from shida_core import models as m
from shida_core.sessions.effects import Context, PostCommit


def handle(
    ctx: Context, cmd: m.TrackStartCommand | m.TrackStopCommand | m.TranscriptionCommand
) -> tuple[m.TrackState, PostCommit]:
    """设备断开保留明确原因；结束收尾过程中不能再启动。"""
    sid, epoch = cmd.session_id, ctx.epoch
    if isinstance(cmd, m.TrackStopCommand) or (
        isinstance(cmd, m.TranscriptionCommand)
        and not cmd.payload.enabled
    ):
        stop_tracks = [cmd.payload.source]
        lost = (
            isinstance(cmd, m.TrackStopCommand)
            and cmd.payload.reason == "device_lost"
        )
        result = ctx.tracks.plan_stop(
            sid,
            cmd.payload.source,
            epoch,
            "音频设备已断开" if lost else None,
        )
        return result, PostCommit(stop_tracks=stop_tracks)
    if ctx.ending:
        raise m.CommandError(
            m.ErrorCode.CONFLICT, "会话正在结束"
        )
    start_track = ctx.tracks.plan_start(sid, cmd.payload)
    return start_track, PostCommit(
        start_track=start_track,
        track_mock=isinstance(cmd, m.TrackStartCommand) and cmd.payload.mock_mode,
    )
