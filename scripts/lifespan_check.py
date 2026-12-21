"""用标准库 zoneinfo 独立核对寿命倒计时的时间戳与固定时刻差值。

运行：python3 scripts/lifespan_check.py
"""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

SHANGHAI = ZoneInfo("Asia/Shanghai")
BIRTH = datetime(1995, 7, 25, 0, 0, 0, tzinfo=SHANGHAI)
TARGET = datetime(2075, 7, 25, 0, 0, 0, tzinfo=SHANGHAI)


def remaining(now: datetime):
    """整年从 now 出发按周年日数，余量按天/时/分/秒拆分；到达目标时刻后返回 None。"""
    if now >= TARGET:
        return None
    years = 0
    while now.replace(year=now.year + years + 1) <= TARGET:
        years += 1
    rest = TARGET - now.replace(year=now.year + years)
    return years, rest.days, rest.seconds // 3600, rest.seconds % 3600 // 60, rest.seconds % 60


# IANA 时区库算出的时刻必须与规格给出的 epoch 一致
assert int(BIRTH.timestamp()) == 806601600, BIRTH.timestamp()
assert int(TARGET.timestamp()) == 3331209600, TARGET.timestamp()

leap_days = sum(
    1
    for y in range(BIRTH.year + 1, TARGET.year + 1)
    if datetime(y, 3, 1, tzinfo=SHANGHAI) - datetime(y, 2, 28, tzinfo=SHANGHAI) == timedelta(days=2)
)
assert (TARGET - BIRTH).days == (TARGET.year - BIRTH.year) * 365 + leap_days
assert remaining(BIRTH) == (80, 0, 0, 0, 0), remaining(BIRTH)

print(f"birth={int(BIRTH.timestamp())} target={int(TARGET.timestamp())} leap_days={leap_days}")
for now in (
    datetime(2026, 12, 21, 0, 0, 0, tzinfo=SHANGHAI),
    datetime(2026, 12, 21, 17, 30, 45, tzinfo=SHANGHAI),
    TARGET - timedelta(seconds=1),
    TARGET - timedelta(days=1),
):
    years, days, hours, minutes, seconds = remaining(now)
    print(f"now={now.isoformat()} -> {years} 年 {days} 天 {hours:02d}:{minutes:02d}:{seconds:02d}")
print(f"now=target -> {remaining(TARGET)}")
