"""前端虚拟化渲染的静态/接线自测：保证长谱窗口化结构与资源在位。

真实滚动行为（DOM 上限、长音跨屏标签、等待改谱时滚动、失败保位）由
tests 外的 Playwright 脚本实测；这里用 Flask 测试客户端守住交付物的
关键结构，避免后续改动把虚拟化退化成全量 DOM。
"""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))

import server


@pytest.fixture()
def client():
    server.STATE = None
    server.app.config["TESTING"] = True
    with server.app.test_client() as c:
        yield c


def test_index_contains_virtual_board_structure(client):
    html = client.get("/").get_data(as_text=True)
    for marker in [
        'id="scoreScroll"',
        'id="scoreCanvas"',
        'id="laneA"',
        'id="laneB"',
        'id="laneTicks"',
        'id="laneWords"',
        'id="btnDemoLong"',
        'id="jumpGrid"',
        "/static/app.js",
        "/static/style.css",
    ]:
        assert marker in html, f"对位页缺少虚拟化结构标记: {marker}"


def test_app_js_implements_windowed_rendering():
    js = (Path(__file__).resolve().parent.parent / "app" / "static" / "app.js").read_text(encoding="utf-8")
    # 固定格距 + 缓冲窗口 + rAF 滚动调度 + 二分找相交音符
    assert "const PITCH = 30" in js
    assert "const BUFFER = 6" in js
    assert "requestAnimationFrame" in js
    assert "addEventListener(\"scroll\"" in js
    assert "lowerBoundStart" in js
    # 成功路径只消费响应 state，失败路径不 render
    assert "render(r.state)" in js
    assert "改谱失败" in js
    # 旧的全量网格构造（repeat(T, ...) 每格一个轨道列）不应再出现
    assert "gridTemplateColumns" not in js
    assert "repeat(${T}" not in js


def test_stylesheet_has_virtual_board_rules():
    css = (Path(__file__).resolve().parent.parent / "app" / "static" / "style.css").read_text(encoding="utf-8")
    assert ".score-scroll" in css and "overflow-x: auto" in css
    assert ".word-chip" in css and ".word-chip.locked" in css
    assert ".lock-badge" in css  # 字体无关的锁定角标
    assert "::-webkit-scrollbar" in css
