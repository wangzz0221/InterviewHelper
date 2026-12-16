"""只看本场新定稿的本地判题器；临时字幕仅更新静默时钟，译文不参与判题。"""

import asyncio
import re
import time
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from shida_core import models as m

_GREETING = re.compile(
    r"^(?:嗯|啊|哦|好的?|明白了?|知道了|谢谢你?|多谢|你好|您好|喂|"
    r"试音|测试一下|(?:请问)?(?:可以)?(?:能)?听[到见](?:我|声音|我的声音)?吗|听得见吗|"
    r"声音清楚吗|辛苦了|再见)+$"
)
_UNFINISHED = re.compile(
    r"(?:…+|\.{2,}|你刚刚提到|比如说|关于这个|然后就是|我想问一下)$"
)
_QUESTION = re.compile(
    r"[?？]|什么|为什么|怎么|如何|哪[些个种里]|多少|能否|是否|有没有|"
    r"能不能|可不可以|[吗呢]$|区别是|原因是|自我介绍|讲讲|说说|谈谈|"
    r"^(?:请|麻烦)?(?:你|您)?(?:先|简单|具体|详细|简要|来)?介绍|"
    r"请(?:你)?(?:解释|描述|分析|设计|实现|写|比较)|解释一下|举个例子|"
    r"聊聊|聊一聊|聊下|分享(?:一下|下)?|谈一谈|谈下|讲一讲|讲下|说一说|说下|"
    r"展开(?:说说|讲讲|聊聊)?|分析(?:一下|下)?|评估(?:一下|下)?|怎么看|什么看法|"
    r"你的看法|你的理解|你的思路|应对思路|解决方案|(?:怎么|如何)(?:解决|处理|排查)|"
    r"优缺点|优势和不足|难点|痛点|亮点|挑战|收获|改进点|"
    r"([\u4e00-\u9fff])不\1|有没(?:有)?|做没做过|用没用过|熟不熟|"
    r"\b(?:what|why|how|which|could you|can you|would you|tell me|walk me through|describe|explain)\b",
    re.IGNORECASE,
)
_FOLLOW = re.compile(
    r"^(?:那(?:么|如果|这个|你|要是|再|线上)?|如果|假如|线上怎么|刚才|你刚刚|这个|它|还有呢|具体呢)"
)
_INTRO = re.compile(
    r"自我介绍|介绍(?:一下|下)?(?:你|您)?自己|介绍一下你本人|introduce yourself",
    re.IGNORECASE,
)


def classify(text: str, has_parent: bool = False) -> m.QuestionKind:
    """自我介绍与介绍项目必须分开；无正式父题时不能凭空建立追问关系。"""
    if _INTRO.search(text):
        return "intro"
    if has_parent and _FOLLOW.search(text.strip()):
        return "followup"
    if re.search("代码|编程|写一个|算法题", text):
        return "coding"
    if re.search("系统设计|架构|扩容|高并发", text):
        return "system_design"
    if re.search("负责|项目|模块|经历|实习", text):
        return "project"
    if re.search("沟通|协作|团队冲突", text):
        return "behavioral"
    if re.search("原理|区别|为什么|机制", text):
        return "principle"
    return "general"


@dataclass(frozen=True)
class Detection:
    """只传递系统声原句坐标，背景字幕不变成用户提问或外发文本。"""

    session_id: str
    text: str
    segment_ids: list[str]
    mode: m.TriggerMode
    blocked: bool
    candidate_only: bool = False


class QuestionDetector:
    """合并窗有独立代次；切换模式会废弃尚未提交的判题和异步候选预览。"""

    def __init__(
        self,
        deliver: Callable[[Detection], Awaitable[None]],
        merge_seconds: float = 0.3,
    ) -> None:
        """投递回调由协调器提供；测试可缩短窗口，生产默认 300 毫秒。"""
        self.deliver = deliver
        self.merge_seconds = merge_seconds
        self.window: deque[m.TranscriptSegment] = deque(maxlen=40)
        self._pending: list[m.TranscriptSegment] = []
        self.generation = 0
        self._timer: asyncio.Task[None] | None = None
        self._jobs: set[asyncio.Task[None]] = set()
        self._blocked = False
        self.statement_seconds = 0.8
        self._partial: dict[str, float] = {}
        self._consumed: set[str] = set()
        self._question = False
        self._started = 0.0

    def note_partial(self, sid: str) -> None:
        """只记录同场系统声的最近活动，不存放或消费未定稿原文。"""
        self._partial[sid] = time.monotonic()

    def reset(self) -> None:
        """会话边界清除历史；模式切换不能走此路径。"""
        self.abort_pending()
        self.window.clear()
        self._consumed.clear()

    def abort_pending(self) -> None:
        """取消未提交的话轮与异步预览，不重放历史、不清除已消费标记。"""
        self.generation += 1
        self._pending.clear()
        self._partial.clear()
        self._timer = None
        self._blocked = False
        for task in self._jobs:
            task.cancel()

    async def close(self) -> None:
        """关闭前等待预览和定时器清理完毕，避免访问已释放的连接。"""
        self.reset()
        await asyncio.gather(*self._jobs, return_exceptions=True)

    def _has_context(self) -> bool:
        """短指代须有对话背景。最近十句权重为二，更早需至少两条实质背景。"""
        weight = 0
        for age, prior in enumerate(reversed(self.window)):
            if len(prior.text.strip()) >= 4 and not _GREETING.fullmatch(
                prior.text.strip("。？！ ")
            ):
                weight += 2 if age < 10 else 1
            if weight >= 2:
                return True
        return False

    @staticmethod
    def _usable(text: str) -> bool:
        """过滤寒暄和明显未说完的半句话，不能让它们触发保底候选。"""
        compact = re.sub(r"[\s,，。！!？?、]", "", text)
        return bool(
            compact and not _GREETING.fullmatch(compact)
            and not _UNFINISHED.search(compact)
        )

    def _lead_in(self, segment: m.TranscriptSegment) -> list[m.TranscriptSegment]:
        """只沿紧邻陈述向前追两句，不跨过麦克风、寒暄或已消费的问题。"""
        result = []
        for prior in reversed(self.window):
            gap = segment.start_ms - prior.end_ms
            if (
                prior.session_id != segment.session_id or prior.source != "system"
                or prior.segment_id in self._consumed or not 0 <= gap <= 2500
                or not self._usable(prior.text) or _QUESTION.search(prior.text)
                or _INTRO.search(prior.text)
            ):
                break
            result.insert(0, prior)
            segment = prior
            if len(result) == 2:
                break
        return result

    def feed(
        self, segment: m.TranscriptSegment, mode: m.TriggerMode, busy: bool
    ) -> None:
        """陈述先等 800ms；问句出现后改为短窗，防止后续连续字幕无限重置。"""
        if not segment.is_final:
            return
        sid = segment.session_id
        if segment.source == "system":
            self._partial.pop(sid, None)
        text = segment.text.strip()
        eligible = segment.source == "system" and mode != "manual" and self._usable(text)
        question = eligible and bool(
            _INTRO.search(text) or _QUESTION.search(text.rstrip("。！! "))
            or (text == "具体点" and self._has_context())
        )
        lead = self._lead_in(segment) if question else []
        self.window.append(segment)
        if not eligible:
            return
        if self._pending and self._pending[0].session_id != sid:
            self.abort_pending()
        if self._pending and segment.start_ms - self._pending[-1].end_ms > 2500:
            # ASR 可能一次补送两段相隔很久的定稿。不能只看本机到达时间拼接话轮。
            if self._timer:
                self._timer.cancel()
            self._dispatch(mode)
        if self._pending:
            self._pending.append(segment)
            self._blocked |= busy
            if self._question or not question:
                return
            # 从候选窗升级为明确提问；仍使用首句的总时限。
            if self._timer:
                self._timer.cancel()
        else:
            self._pending = [*lead, segment]
            self._started = time.monotonic()
            self._blocked = busy
        self._question = question
        self._timer = asyncio.create_task(self._flush(mode))
        self._jobs.add(self._timer)
        self._timer.add_done_callback(self._jobs.discard)

    def protect_manual(self) -> None:
        """用户在合并窗内主动提问，即使很快结束也不能再静默发送旧候选。"""
        if self._pending:
            self._blocked = True

    async def _flush(self, mode: m.TriggerMode) -> None:
        """只让当前合并器摘走批次；预览期间到达的新定稿独立计时。"""
        deadline = self._started + 5.0
        delay = self.merge_seconds if self._question else self.statement_seconds
        await asyncio.sleep(min(delay, max(0, deadline - time.monotonic())))
        while asyncio.current_task() is self._timer:
            sid = self._pending[0].session_id
            now = time.monotonic()
            silence = now - self._partial.get(sid, float("-inf"))
            if silence >= 0.85 or now >= deadline:
                break
            await asyncio.sleep(min(0.2, deadline - now, 0.85 - silence))
        else:
            return
        job = self._dispatch(mode)
        if job:
            await job

    def _dispatch(self, mode: m.TriggerMode) -> asyncio.Task[None] | None:
        """同步摘取已经结束的批次，预览仍注册到可取消任务集合。"""
        batch, self._pending = self._pending, []
        self._timer = None
        text = " ".join(item.text.strip() for item in batch)
        # 只允许明确提问走自动付费通道。短陈述可被下一次提问吸附，不能提前标记消费。
        candidate_only = not self._question and not _QUESTION.search(text)
        if candidate_only and sum(char.isalnum() for char in text) < 12:
            return
        ids = [item.segment_id for item in batch]
        self._consumed.update(ids)
        detection = Detection(
            batch[0].session_id, text[:32768], ids, mode, self._blocked, candidate_only
        )
        job = asyncio.create_task(self.deliver(detection))
        self._jobs.add(job)
        job.add_done_callback(self._jobs.discard)
        return job
